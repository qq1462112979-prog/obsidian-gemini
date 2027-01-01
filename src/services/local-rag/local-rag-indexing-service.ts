/**
 * Service wrapper around the standalone LocalRagEngine that persists the index
 * in the plugin state folder and keeps it in sync with the Obsidian vault.
 *
 * The serialized index lives in `<pluginDir>/local-rag-index.json` via the
 * vault adapter so `data.json` stays small. An empty `features.rag.model`
 * selects pure-local BM25 mode (zero network calls); a non-empty embedding
 * model selects hybrid BM25 + OpenAI-compatible embeddings mode.
 */

import { normalizePath, type TFile } from 'obsidian';
import type { ObsidianGemini } from '../../types/plugin';
import { featureModel, localRagProviderOf, type LocalRagProvider } from '../../api/feature-routing';
import { DEFAULT_OPENAI_BASE_URL } from '../../api/providers/openai/config';
import { DEFAULT_OLLAMA_BASE_URL } from '../../api/providers/ollama/config';
import {
	OPENCODE_SESSION_HEADER,
	createOpenCodeSessionId,
	normalizeOpenCodeBaseUrl,
} from '../../api/providers/opencode/config';
import { isPathInFolder } from '../../utils/file-utils';
import { getRawErrorMessage } from '../../utils/error-utils';
import type { IndexProgress, IndexResult } from '../rag-types';
import { stateFolderPath } from '../state-folder';
import { LocalRagEngine } from './local-rag-engine';
import type {
	LocalRagEngineOptions,
	LocalRagMode,
	LocalRagSearchOptions,
	LocalRagSearchResult,
	LocalRagStats,
} from './local-rag-engine';
import type { EmbeddingConfig } from './embeddings';

export const LOCAL_RAG_INDEX_FILE = 'local-rag-index.json';
/** Compound Markdown extensions used by Obsidian spreadsheet/drawing plugins that store opaque JSON blobs. */
const EXCLUDED_NON_PROSE_SUFFIXES = ['.univer.md', '.excalidraw.md', '.canvas.md'] as const;
/** Upper bound for single-note text length indexed by Local RAG (~200 KB of prose) to block giant data dumps. */
const MAX_INDEXABLE_NOTE_CHARS = 200_000;
const MODIFY_DEBOUNCE_MS = 3000;
const PERSIST_DEBOUNCE_MS = 2000;

export interface LocalRagSearchReport {
	results: LocalRagSearchResult[];
	configuredMode: LocalRagMode;
	effectiveMode: LocalRagMode;
	degraded: boolean;
	fallbackReason?: string;
	indexedFiles: number;
	chunkCount: number;
	vectorCount: number;
	embeddingModel: string | null;
}

export class LocalRagIndexingService {
	private plugin: ObsidianGemini;
	private engine: LocalRagEngine | null = null;
	private initialized = false;
	private knownPaths = new Set<string>();
	private persistChain: Promise<void> = Promise.resolve();
	private persistTimer: number | null = null;
	private pendingPersist = false;
	private modifyTimers = new Map<string, number>();
	private fileOpChains = new Map<string, Promise<void>>();
	private readonly opencodeSessionId = createOpenCodeSessionId();

	constructor(plugin: ObsidianGemini) {
		this.plugin = plugin;
	}

	/** Path of the persisted local RAG index JSON inside the plugin state folder. */
	get indexPath(): string {
		return stateFolderPath(this.plugin.settings, LOCAL_RAG_INDEX_FILE);
	}

	/** Resolve the active local RAG provider and embedding model from settings. */
	get configuredProvider(): LocalRagProvider | null {
		return localRagProviderOf(this.plugin.settings);
	}

	get configuredModel(): string {
		return featureModel(this.plugin.settings, 'rag').trim();
	}

	async initialize(): Promise<void> {
		const embedding = this.resolveEmbeddingConfig();
		const mode: LocalRagMode = embedding ? 'hybrid' : 'bm25';
		const options: LocalRagEngineOptions = embedding ? { mode, embedding } : { mode };
		this.engine = new LocalRagEngine(options);
		this.initialized = false;
		this.knownPaths.clear();

		try {
			const adapter = this.plugin.app.vault.adapter;
			if (await adapter.exists(this.indexPath)) {
				const raw = await adapter.read(this.indexPath);
				if (raw && raw.trim().length > 0) {
					try {
						this.engine.deserialize(raw);
						this.rebuildKnownPaths();
						if (this.engine.wasLoadedFromLegacyFormat) {
							this.schedulePersist();
						}
					} catch (error) {
						this.plugin.logger.warn('Local RAG: persisted index is invalid, starting fresh:', error);
						this.engine = new LocalRagEngine(options);
					}
				}
			}
		} catch (error) {
			this.plugin.logger.warn('Local RAG: failed to load persisted index:', error);
		}

		this.initialized = true;
	}

	isReady(): boolean {
		return this.initialized && this.engine !== null;
	}

	getStats(): LocalRagStats {
		if (this.engine) {
			return this.engine.getStats();
		}
		return {
			mode: this.resolveEmbeddingConfig() ? 'hybrid' : 'bm25',
			fileCount: 0,
			chunkCount: 0,
			vectorCount: 0,
			vocabularySize: 0,
		};
	}

	getIndexedFileCount(): number {
		return this.getStats().fileCount;
	}

	async search(query: string, topK = 5, options?: LocalRagSearchOptions): Promise<LocalRagSearchResult[]> {
		const report = await this.searchWithMeta(query, topK, options);
		return report.results;
	}

	/**
	 * Search the local index and return truthful runtime metadata (effective mode,
	 * degradation flag/reason, and index counts) so callers never silently mask
	 * empty indexes or embedding fallbacks.
	 */
	async searchWithMeta(query: string, topK = 5, options?: LocalRagSearchOptions): Promise<LocalRagSearchReport> {
		const stats = this.getStats();
		const embeddingModel = this.engine?.embeddingModelName ?? (this.configuredModel || null);
		const baseReport = {
			configuredMode: stats.mode,
			indexedFiles: stats.fileCount,
			chunkCount: stats.chunkCount,
			vectorCount: stats.vectorCount,
			embeddingModel,
		};

		if (!this.engine || !this.initialized) {
			return {
				...baseReport,
				results: [],
				effectiveMode: stats.mode,
				degraded: false,
				fallbackReason: 'Local RAG indexing service is not ready.',
			};
		}

		const limit = Math.max(0, Math.floor(topK));
		if (limit === 0 || !query || query.trim().length === 0) {
			return {
				...baseReport,
				results: [],
				effectiveMode: stats.mode,
				degraded: false,
			};
		}

		if (stats.chunkCount === 0) {
			return {
				...baseReport,
				results: [],
				effectiveMode: stats.mode,
				degraded: false,
				fallbackReason:
					'Local RAG index is empty (0 indexed files). Run vault indexing in Settings -> Vault search index.',
			};
		}

		if (this.engine.currentMode === 'bm25') {
			return {
				...baseReport,
				results: this.engine.searchBm25(query, limit, options),
				effectiveMode: 'bm25',
				degraded: false,
			};
		}

		if (stats.vectorCount === 0) {
			const fallbackReason =
				'Hybrid mode is configured but 0 embedding vectors are indexed; fell back to BM25. Re-index the vault to build vectors.';
			this.plugin.logger.warn(`Local RAG: ${fallbackReason}`);
			return {
				...baseReport,
				results: this.engine.searchBm25(query, limit, options),
				effectiveMode: 'bm25',
				degraded: true,
				fallbackReason,
			};
		}

		try {
			const results = await this.engine.search(query, limit, options);
			return {
				...baseReport,
				results,
				effectiveMode: 'hybrid',
				degraded: false,
			};
		} catch (error) {
			const detail = getRawErrorMessage(error);
			const fallbackReason = `Embedding search failed (${detail}); fell back to BM25.`;
			this.plugin.logger.warn(`Local RAG: ${fallbackReason}`, error);
			return {
				...baseReport,
				results: this.engine.searchBm25(query, limit, options),
				effectiveMode: 'bm25',
				degraded: true,
				fallbackReason,
			};
		}
	}

	async indexVault(progressCallback?: (progress: IndexProgress) => void): Promise<IndexResult> {
		return this.runSync(progressCallback);
	}

	async syncChanges(progressCallback?: (progress: IndexProgress) => void): Promise<IndexResult> {
		return this.runSync(progressCallback);
	}

	private async runSync(progressCallback?: (progress: IndexProgress) => void): Promise<IndexResult> {
		const startTime = Date.now();
		const result: IndexResult = { indexed: 0, skipped: 0, failed: 0, duration: 0 };
		if (!this.isReady() || !this.engine) {
			throw new Error('Local RAG indexing service is not ready');
		}

		const files = this.plugin.app.vault.getMarkdownFiles().filter((file) => this.isEligiblePath(file.path));
		const currentPaths = new Set(files.map((file) => file.path));
		let changed = false;

		for (const existing of [...this.knownPaths]) {
			if (!currentPaths.has(existing)) {
				if (this.engine.removeFile(existing)) {
					changed = true;
				}
				this.knownPaths.delete(existing);
			}
		}

		const total = files.length;
		let current = 0;
		for (const file of files) {
			current++;
			progressCallback?.({ current, total, currentFile: file.path });
			try {
				const content = await this.plugin.app.vault.read(file);
				if (content.length > MAX_INDEXABLE_NOTE_CHARS) {
					this.plugin.logger.warn(
						`Local RAG: skipping oversized file ${file.path} (${content.length} chars > ${MAX_INDEXABLE_NOTE_CHARS})`
					);
					if (this.engine.removeFile(file.path)) {
						this.knownPaths.delete(file.path);
						changed = true;
					}
					result.skipped++;
					continue;
				}
				const indexed = await this.engine.indexFile(file.path, content);
				if (indexed.skipped) {
					result.skipped++;
				} else {
					result.indexed++;
					this.knownPaths.add(file.path);
					changed = true;
				}
			} catch (error) {
				result.failed++;
				this.plugin.logger.warn(`Local RAG: failed to index ${file.path}:`, error);
			}
		}

		if (changed) {
			this.cancelScheduledPersist();
			await this.persistIndex();
		}
		result.duration = Date.now() - startTime;
		return result;
	}

	async clearIndex(): Promise<void> {
		this.clearPendingModifyTimers();
		this.cancelScheduledPersist();
		this.engine?.clear();
		this.knownPaths.clear();
		try {
			const adapter = this.plugin.app.vault.adapter;
			if (await adapter.exists(this.indexPath)) {
				await adapter.remove(this.indexPath);
			}
		} catch (error) {
			this.plugin.logger.warn('Local RAG: failed to remove persisted index:', error);
		}
	}

	async destroy(): Promise<void> {
		this.clearPendingModifyTimers();
		if (this.pendingPersist) {
			this.cancelScheduledPersist();
			void this.persistIndex();
		}
		try {
			await Promise.allSettled(Array.from(this.fileOpChains.values()));
			await this.persistChain;
		} catch {
			// Persist errors are already logged by the chain.
		}
		this.initialized = false;
		this.engine = null;
		this.knownPaths.clear();
		this.fileOpChains.clear();
	}

	// ==================== File event handlers ====================

	onFileCreate(file: TFile): void {
		this.enqueueFileOp(file.path, () => this.upsertFile(file), `created file ${file.path}`);
	}

	onFileModify(file: TFile): void {
		if (!this.plugin.settings.ragIndexing.autoSync || !this.isReady() || !this.isEligiblePath(file.path)) return;
		const existing = this.modifyTimers.get(file.path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.modifyTimers.delete(file.path);
			this.enqueueFileOp(file.path, () => this.upsertFile(file), `modified file ${file.path}`);
		}, MODIFY_DEBOUNCE_MS);
		this.modifyTimers.set(file.path, timer);
	}

	onFileDelete(file: TFile): void {
		const pendingTimer = this.modifyTimers.get(file.path);
		if (pendingTimer !== undefined) {
			window.clearTimeout(pendingTimer);
			this.modifyTimers.delete(file.path);
		}
		if (!this.plugin.settings.ragIndexing.autoSync || !this.engine) return;
		if (!this.knownPaths.has(file.path) && !this.isEligiblePath(file.path)) return;
		if (this.engine.removeFile(file.path)) {
			this.knownPaths.delete(file.path);
			this.schedulePersist();
		}
	}

	onFileRename(file: TFile, oldPath: string): void {
		const pendingTimer = this.modifyTimers.get(oldPath);
		if (pendingTimer !== undefined) {
			window.clearTimeout(pendingTimer);
			this.modifyTimers.delete(oldPath);
		}
		if (!this.plugin.settings.ragIndexing.autoSync || !this.engine) return;
		if (this.engine.removeFile(oldPath)) {
			this.knownPaths.delete(oldPath);
			this.schedulePersist();
		}
		this.enqueueFileOp(file.path, () => this.upsertFile(file), `renamed file ${file.path}`);
	}

	private enqueueFileOp(path: string, op: () => Promise<void>, label: string): void {
		const prev = this.fileOpChains.get(path) ?? Promise.resolve();
		const next = prev
			.then(op)
			.catch((error) => {
				this.plugin.logger.warn(`Local RAG: failed to index ${label}:`, error);
			})
			.finally(() => {
				if (this.fileOpChains.get(path) === next) {
					this.fileOpChains.delete(path);
				}
			});
		this.fileOpChains.set(path, next);
	}

	private async upsertFile(file: TFile): Promise<void> {
		if (!this.plugin.settings.ragIndexing.autoSync || !this.isReady() || !this.engine) return;
		if (!this.isEligiblePath(file.path)) return;
		const content = await this.plugin.app.vault.read(file);
		if (content.length > MAX_INDEXABLE_NOTE_CHARS) {
			this.plugin.logger.warn(
				`Local RAG: skipping oversized file ${file.path} (${content.length} chars > ${MAX_INDEXABLE_NOTE_CHARS})`
			);
			if (this.engine.removeFile(file.path)) {
				this.knownPaths.delete(file.path);
				this.schedulePersist();
			}
			return;
		}
		const result = await this.engine.indexFile(file.path, content);
		if (result.skipped) return;
		this.knownPaths.add(file.path);
		this.schedulePersist();
	}

	// ==================== Helpers ====================

	private resolveEmbeddingConfig(): EmbeddingConfig | null {
		const provider = localRagProviderOf(this.plugin.settings);
		const model = this.configuredModel;
		if (!provider || !model) {
			return null;
		}
		const settings = this.plugin.settings;
		switch (provider) {
			case 'opencode':
				return {
					baseUrl: normalizeOpenCodeBaseUrl(settings.opencodeBaseUrl),
					apiKey: this.plugin.opencodeApiKey,
					model,
					headers: { [OPENCODE_SESSION_HEADER]: this.opencodeSessionId },
				};
			// eslint-disable-next-line no-restricted-syntax -- local RAG embedding config owns provider endpoint wiring
			case 'openai':
				return {
					baseUrl: settings.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL,
					apiKey: this.plugin.openaiApiKey,
					model,
				};
			// eslint-disable-next-line no-restricted-syntax -- local RAG embedding config owns provider endpoint wiring
			case 'ollama': {
				const trimmed = (settings.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL).trim().replace(/\/+$/, '');
				const baseUrl = /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
				return {
					baseUrl,
					apiKey: this.plugin.ollamaApiKey ?? '',
					model,
				};
			}
		}
	}

	private isEligiblePath(filePath: string): boolean {
		const lowerPath = filePath.toLowerCase();
		if (!lowerPath.endsWith('.md')) return false;
		if (EXCLUDED_NON_PROSE_SUFFIXES.some((suffix) => lowerPath.endsWith(suffix))) return false;
		const settings = this.plugin.settings;
		const configDir = this.plugin.app.vault.configDir;
		if (configDir && isPathInFolder(filePath, configDir)) return false;
		if (settings.historyFolder && isPathInFolder(filePath, normalizePath(settings.historyFolder))) return false;
		for (const folder of settings.ragIndexing.excludeFolders ?? []) {
			const trimmed = folder.trim();
			if (trimmed && isPathInFolder(filePath, normalizePath(trimmed))) return false;
		}
		return true;
	}

	private rebuildKnownPaths(): void {
		this.knownPaths.clear();
		if (!this.engine) return;
		for (const filePath of this.engine.getIndexedFilePaths()) {
			this.knownPaths.add(filePath);
		}
	}

	private clearPendingModifyTimers(): void {
		for (const timer of this.modifyTimers.values()) {
			window.clearTimeout(timer);
		}
		this.modifyTimers.clear();
	}

	private cancelScheduledPersist(): void {
		if (this.persistTimer !== null) {
			window.clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		this.pendingPersist = false;
	}

	private schedulePersist(): void {
		this.pendingPersist = true;
		if (this.persistTimer !== null) return;
		this.persistTimer = window.setTimeout(() => {
			this.persistTimer = null;
			this.pendingPersist = false;
			void this.persistIndex();
		}, PERSIST_DEBOUNCE_MS);
	}

	private persistIndex(): Promise<void> {
		const run = async (): Promise<void> => {
			if (!this.engine) return;
			try {
				const adapter = this.plugin.app.vault.adapter;
				const serialized = this.engine.serialize();
				await this.ensureParentFolder();
				await adapter.write(this.indexPath, serialized);
			} catch (error) {
				this.plugin.logger.error('Local RAG: failed to persist index:', error);
			}
		};
		this.persistChain = this.persistChain.then(run, run);
		return this.persistChain;
	}

	private async ensureParentFolder(): Promise<void> {
		const adapter = this.plugin.app.vault.adapter;
		const path = this.indexPath;
		const slash = path.lastIndexOf('/');
		if (slash <= 0) return;
		const folder = path.slice(0, slash);
		if (await adapter.exists(folder)) return;
		await adapter.mkdir(folder);
	}
}
