import { requestUrl } from 'obsidian';
import type { ObsidianGemini } from '../types/plugin';
import type { GeminiModel } from '../models';
import { normalizeOpenCodeBaseUrl } from '../api/providers/opencode/config';
import { CachedModelCatalog, joinBaseUrl, type CatalogEndpoint } from './remote-model-catalog';
import { resolveCatalogContextWindow } from '../utils/model-context-window';
import { withTimeout } from '../utils/timeout';

interface OpenCodeModelListEntry {
	id: string;
	[key: string]: unknown;
}

interface OpenCodeModelListResponse {
	data?: OpenCodeModelListEntry[];
}

interface OpenCodeEndpoint extends CatalogEndpoint {
	baseUrl: string;
	apiKey: string;
}

/** Persisted model catalogs expire after 24 hours so newly released models are discovered automatically. */
const PERSISTED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Non-secret endpoint fingerprint (base URL + key hash) used for cache identity. */
function endpointFingerprint(baseUrl: string, apiKey: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < apiKey.length; i++) {
		hash ^= apiKey.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${baseUrl}#${hash.toString(16)}`;
}

/**
 * Fetches the OpenCode inference gateway's `/models` catalog via Obsidian's
 * `requestUrl` and maps entries to `GeminiModel`s tagged for the `opencode`
 * provider. The gateway does not report capability metadata, so every model is
 * marked `capabilitiesUnknown` and can be selected for both chat and image use.
 * Results are cached in memory and persisted in `settings.providerModelCache.opencode`.
 */
export class OpenCodeModelsService {
	private plugin: ObsidianGemini;
	private readonly catalog: CachedModelCatalog<OpenCodeEndpoint>;
	private liveModels: GeminiModel[] | null = null;
	private restoredModels: GeminiModel[] | null = null;
	private hasFetched = false;

	constructor(plugin: ObsidianGemini) {
		this.plugin = plugin;
		this.catalog = new CachedModelCatalog({
			logger: () => this.plugin.logger,
			logPrefix: '[OpenCodeModelsService]',
			endpoint: () => {
				const baseUrl = normalizeOpenCodeBaseUrl(this.plugin.settings.opencodeBaseUrl);
				const apiKey = this.plugin.opencodeApiKey;
				return { key: JSON.stringify([baseUrl, apiKey]), label: baseUrl, baseUrl, apiKey };
			},
			load: ({ baseUrl, apiKey }) => this.fetchModels(baseUrl, apiKey),
		});
	}

	/** Outcome of the most recent fetch; `null` until the first fetch or after `invalidate()`. */
	get lastProbe(): 'reachable' | 'unreachable' | null {
		return this.catalog.lastProbe ?? (this.restoredModels ? 'reachable' : null);
	}

	async getModels(forceRefresh = false): Promise<GeminiModel[]> {
		const baseUrl = normalizeOpenCodeBaseUrl(this.plugin.settings.opencodeBaseUrl);
		const apiKey = this.plugin.opencodeApiKey;
		if (!apiKey) {
			this.invalidate();
			return [];
		}

		const cacheKey = endpointFingerprint(baseUrl, apiKey);
		if (!forceRefresh && !this.hasFetched) {
			const restored = this.readPersisted(cacheKey, false);
			if (restored) {
				this.restoredModels = restored;
				return restored;
			}
		}

		const models = await this.catalog.get(forceRefresh);
		this.hasFetched = true;
		if (this.catalog.lastProbe === 'reachable') {
			this.liveModels = models;
			this.restoredModels = null;
			const currentBaseUrl = normalizeOpenCodeBaseUrl(this.plugin.settings.opencodeBaseUrl);
			const currentKey = endpointFingerprint(currentBaseUrl, this.plugin.opencodeApiKey);
			if (currentKey === cacheKey) await this.persist(models, cacheKey);
			return models;
		}

		if (!this.liveModels) {
			const persisted = this.readPersisted(cacheKey, true);
			if (persisted) {
				this.restoredModels = persisted;
				return persisted;
			}
		}
		return models;
	}

	/** Drop the cache (when key/base URL changes, or the user clicked "Refresh"). */
	invalidate(): void {
		this.catalog.reset();
		this.liveModels = null;
		this.restoredModels = null;
		this.hasFetched = false;
		this.clearPersisted();
	}

	/** Fetch `/models`; throws on non-200, unreachable endpoint, or unexpected shape. */
	private async fetchModels(baseUrl: string, apiKey: string): Promise<GeminiModel[]> {
		const response = await withTimeout(
			requestUrl({
				url: joinBaseUrl(baseUrl, '/models'),
				method: 'GET',
				headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
				throw: false,
			}),
			10000,
			'OpenCode /models'
		);

		if (response.status !== 200) {
			throw new Error(`OpenCode /models returned HTTP ${response.status}`);
		}

		const data = response.json as OpenCodeModelListResponse;
		if (!data || !Array.isArray(data.data)) {
			throw new Error('Invalid /models response shape');
		}

		return data.data
			.filter((m): m is OpenCodeModelListEntry => typeof m?.id === 'string' && m.id !== '')
			.map((m) => this.toGeminiModel(m));
	}

	private toGeminiModel(entry: OpenCodeModelListEntry): GeminiModel {
		const contextWindow = resolveCatalogContextWindow(entry);
		return {
			value: entry.id,
			label: entry.id,
			provider: 'opencode',
			capabilitiesUnknown: true,
			...(contextWindow !== undefined && { contextWindow }),
		};
	}

	private readPersisted(endpoint: string, allowStale: boolean): GeminiModel[] | null {
		const cache = this.plugin.settings?.providerModelCache?.opencode;
		if (!cache || cache.endpoint !== endpoint || !Array.isArray(cache.models)) return null;
		if (!allowStale && typeof cache.timestamp === 'number' && Date.now() - cache.timestamp > PERSISTED_CACHE_TTL_MS) {
			return null;
		}
		return cache.models;
	}

	private async persist(models: GeminiModel[], endpoint: string): Promise<void> {
		const existing = this.plugin.settings.providerModelCache?.opencode;
		if (existing?.endpoint === endpoint && JSON.stringify(existing.models) === JSON.stringify(models)) return;
		this.plugin.settings.providerModelCache = {
			...(this.plugin.settings.providerModelCache ?? {}),
			opencode: { models, endpoint, timestamp: Date.now() },
		};
		const saveData = (this.plugin as { saveData?: (data: unknown) => Promise<void> }).saveData;
		if (typeof saveData !== 'function') return;
		try {
			await saveData.call(this.plugin, this.plugin.settings);
		} catch (error) {
			this.plugin.logger.warn('[OpenCodeModelsService] Failed to persist model list:', error);
		}
	}

	private clearPersisted(): void {
		const cache = this.plugin.settings?.providerModelCache;
		if (!cache || !('opencode' in cache)) return;
		const next = { ...cache };
		delete next.opencode;
		this.plugin.settings.providerModelCache = next;
	}
}
