/**
 * Standalone local RAG engine supporting:
 *  - `bm25`: pure local full-text search, zero API calls.
 *  - `hybrid`: BM25 + OpenAI-compatible embedding vectors fused with
 *    Reciprocal Rank Fusion (1 / (rrfK + rank), default rrfK = 60).
 *
 * Indexing is incremental per file path + content hash: unchanged files are
 * skipped, changed files replace their old chunks/vectors atomically, and the
 * whole engine can be serialized to JSON and restored later.
 */

import { chunkMarkdown, hashContent } from './chunker';
import type { RagChunk } from './chunker';
import { BM25Index } from './bm25';
import type { SerializedBM25Index } from './bm25';
import { cosineSimilarity, fetchEmbeddings } from './embeddings';
import type { EmbeddingConfig } from './embeddings';
import { tokenize } from './tokenizer';

export const LOCAL_RAG_SERIALIZED_VERSION = 2;
const LEGACY_LOCAL_RAG_SERIALIZED_VERSION = 1;
export const DEFAULT_RRF_K = 60;
export const DEFAULT_SNIPPET_CHARS = 240;

export type LocalRagMode = 'bm25' | 'hybrid';
export type LocalRagMatchedBy = 'bm25' | 'vector' | 'hybrid';

export interface LocalRagEngineOptions {
	mode?: LocalRagMode;
	/** Required when mode is `'hybrid'`. */
	embedding?: EmbeddingConfig;
	/** Max characters per chunk. Defaults to 900. */
	chunkSize?: number;
	/** Overlap characters carried between chunks. Defaults to 100. */
	chunkOverlap?: number;
	/** RRF constant. Defaults to 60. */
	rrfK?: number;
}

export interface IndexFileResult {
	filePath: string;
	indexedChunks: number;
	skipped: boolean;
}

export interface LocalRagSearchResult {
	filePath: string;
	heading: string;
	snippet: string;
	score: number;
	matchedBy: LocalRagMatchedBy;
	chunkIndex: number;
}

export interface LocalRagStats {
	mode: LocalRagMode;
	fileCount: number;
	chunkCount: number;
	vectorCount: number;
	vocabularySize: number;
}

export interface LocalRagSearchOptions {
	/** Optional file-path predicate evaluated before top-K truncation. */
	filter?: (filePath: string) => boolean;
}

/** Stored inside BM25 metadata without duplicating the chunk body text. */
type CompactChunkMetadata = Omit<RagChunk, 'text'> & { text?: string };

export interface SerializedLocalRagEngine {
	version: number;
	mode: LocalRagMode;
	/** Embedding model used to build the stored vectors (never includes secrets). */
	embeddingModel: string | null;
	bm25: SerializedBM25Index<CompactChunkMetadata>;
	/** Legacy v1 uncompressed JSON float arrays (accepted on deserialize for backwards compatibility). */
	vectors?: Record<string, number[]>;
	/** Compact v2 per-vector symmetric int8-quantized vectors encoded as base64 (4-byte LE Float32 scale + Int8 dims). */
	vectorsQ8?: Record<string, string>;
	fileHashes: Record<string, string>;
	fileChunkIds: Record<string, string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCompactChunkMetadata(value: unknown): value is CompactChunkMetadata {
	if (!isRecord(value)) {
		return false;
	}
	return (
		typeof value.filePath === 'string' &&
		typeof value.heading === 'string' &&
		typeof value.chunkIndex === 'number' &&
		typeof value.contentHash === 'string' &&
		(value.text === undefined || typeof value.text === 'string')
	);
}

function compactMetadataFor(chunk: RagChunk): CompactChunkMetadata {
	return {
		filePath: chunk.filePath,
		heading: chunk.heading,
		chunkIndex: chunk.chunkIndex,
		contentHash: chunk.contentHash,
	};
}

function restoreChunk(docText: string, meta: CompactChunkMetadata): RagChunk {
	let text: string;
	if (typeof meta.text === 'string') {
		text = meta.text;
	} else if (meta.heading.length > 0 && docText.startsWith(`${meta.heading}\n`)) {
		text = docText.slice(meta.heading.length + 1);
	} else {
		text = docText;
	}
	return {
		filePath: meta.filePath,
		heading: meta.heading,
		chunkIndex: meta.chunkIndex,
		text,
		contentHash: meta.contentHash,
	};
}

function encodeBytesBase64(bytes: Uint8Array): string {
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

function decodeBytesBase64(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

/**
 * Pack a float vector as `[Float32 scale (LE), Int8[dim]]` and base64-encode it.
 * Shrinks 1024-dim JSON vectors by ~15x while preserving cosine ranking fidelity.
 */
function encodeVectorQ8(vector: number[]): string {
	let maxAbs = 0;
	for (let i = 0; i < vector.length; i++) {
		const abs = Math.abs(vector[i]);
		if (abs > maxAbs) maxAbs = abs;
	}
	const scale = maxAbs > 0 ? maxAbs / 127 : 0;
	const bytes = new Uint8Array(4 + vector.length);
	const view = new DataView(bytes.buffer);
	view.setFloat32(0, scale, true);
	if (scale > 0) {
		for (let i = 0; i < vector.length; i++) {
			const q = Math.max(-127, Math.min(127, Math.round(vector[i] / scale)));
			view.setInt8(4 + i, q);
		}
	}
	return encodeBytesBase64(bytes);
}

function decodeVectorQ8(encoded: string, id: string): number[] {
	let bytes: Uint8Array;
	try {
		bytes = decodeBytesBase64(encoded);
	} catch {
		throw new Error(`Invalid serialized Local RAG index: vector for ${id} is not valid base64`);
	}
	if (bytes.length < 4) {
		throw new Error(`Invalid serialized Local RAG index: vector for ${id} is truncated`);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const scale = view.getFloat32(0, true);
	if (!Number.isFinite(scale) || scale < 0) {
		throw new Error(`Invalid serialized Local RAG index: vector for ${id} has invalid scale`);
	}
	const dim = bytes.length - 4;
	const vector = new Array<number>(dim);
	for (let i = 0; i < dim; i++) {
		vector[i] = view.getInt8(4 + i) * scale;
	}
	return vector;
}

function recordFromMap<V>(map: Map<string, V>): Record<string, V> {
	const out: Record<string, V> = Object.create(null) as Record<string, V>;
	map.forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

function chunkIdFor(filePath: string, chunkIndex: number): string {
	return `${filePath}#${chunkIndex}`;
}

function indexedTextFor(chunk: RagChunk): string {
	return chunk.heading.length > 0 ? `${chunk.heading}\n${chunk.text}` : chunk.text;
}

function compareIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Build a ~240-char snippet centered on the first query match when available. */
export function buildSnippet(text: string, query: string, maxChars: number = DEFAULT_SNIPPET_CHARS): string {
	const normalized = text.replace(/\s+/g, ' ').trim();
	if (normalized.length <= maxChars) {
		return normalized;
	}
	const lower = normalized.toLowerCase();
	const trimmedQuery = query.trim().toLowerCase();
	let matchIndex = trimmedQuery.length > 0 ? lower.indexOf(trimmedQuery) : -1;
	if (matchIndex < 0) {
		const terms = tokenize(query).sort((a, b) => b.length - a.length);
		for (const term of terms) {
			const idx = lower.indexOf(term);
			if (idx >= 0) {
				matchIndex = idx;
				break;
			}
		}
	}
	let start = 0;
	if (matchIndex >= 0) {
		start = Math.max(0, matchIndex - Math.floor(maxChars / 4));
		if (start + maxChars > normalized.length) {
			start = Math.max(0, normalized.length - maxChars);
		}
	}
	const end = Math.min(normalized.length, start + maxChars);
	const prefix = start > 0 ? '…' : '';
	const suffix = end < normalized.length ? '…' : '';
	return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}

export class LocalRagEngine {
	private readonly mode: LocalRagMode;
	private readonly embedding?: EmbeddingConfig;
	private readonly chunkSize?: number;
	private readonly chunkOverlap?: number;
	private readonly rrfK: number;
	private bm25: BM25Index<CompactChunkMetadata>;
	private readonly chunks = new Map<string, RagChunk>();
	private readonly vectors = new Map<string, number[]>();
	private readonly fileHashes = new Map<string, string>();
	private readonly fileChunkIds = new Map<string, string[]>();
	private loadedLegacyFormat = false;

	constructor(options: LocalRagEngineOptions = {}) {
		const mode = options.mode ?? 'bm25';
		if (mode !== 'bm25' && mode !== 'hybrid') {
			throw new Error(`Unsupported Local RAG mode: ${String(mode)}`);
		}
		if (mode === 'hybrid') {
			const embedding = options.embedding;
			if (
				!embedding ||
				!embedding.baseUrl ||
				!embedding.baseUrl.trim() ||
				!embedding.model ||
				!embedding.model.trim()
			) {
				throw new Error('Hybrid mode requires an embedding configuration with baseUrl and model');
			}
		}
		this.mode = mode;
		this.embedding = options.embedding;
		this.chunkSize = options.chunkSize;
		this.chunkOverlap = options.chunkOverlap;
		const rrfK = options.rrfK ?? DEFAULT_RRF_K;
		this.rrfK = Number.isFinite(rrfK) && rrfK > 0 ? rrfK : DEFAULT_RRF_K;
		this.bm25 = new BM25Index<CompactChunkMetadata>();
	}

	get currentMode(): LocalRagMode {
		return this.mode;
	}

	/** True when the most recent `deserialize()` loaded a legacy v1 uncompressed snapshot. */
	get wasLoadedFromLegacyFormat(): boolean {
		return this.loadedLegacyFormat;
	}

	/** Configured embedding model name, or null in BM25-only mode. */
	get embeddingModelName(): string | null {
		return this.embedding ? this.embedding.model : null;
	}

	/**
	 * Index a markdown file. Returns `{ skipped: true }` when the file's content
	 * hash matches the already-indexed version. In hybrid mode, embeddings are
	 * fetched before the old chunks are replaced so a failure leaves the
	 * previous index intact.
	 */
	async indexFile(filePath: string, content: string): Promise<IndexFileResult> {
		const contentHash = hashContent(content);
		const previousHash = this.fileHashes.get(filePath);
		const existingIds = this.fileChunkIds.get(filePath);
		if (previousHash === contentHash && existingIds !== undefined) {
			return { filePath, indexedChunks: 0, skipped: true };
		}

		const chunks = chunkMarkdown(filePath, content, {
			maxChars: this.chunkSize,
			overlapChars: this.chunkOverlap,
		});

		let newVectors: number[][] = [];
		if (this.mode === 'hybrid' && chunks.length > 0) {
			if (!this.embedding) {
				throw new Error('Hybrid mode requires an embedding configuration');
			}
			newVectors = await fetchEmbeddings(
				chunks.map((chunk) => indexedTextFor(chunk)),
				this.embedding
			);
			if (newVectors.length !== chunks.length) {
				throw new Error(`Embedding count mismatch: expected ${chunks.length}, received ${newVectors.length}`);
			}
		}

		if (existingIds) {
			for (const id of existingIds) {
				this.bm25.removeDocument(id);
				this.chunks.delete(id);
				this.vectors.delete(id);
			}
		}

		const newIds: string[] = [];
		for (let i = 0; i < chunks.length; i++) {
			const chunk = chunks[i];
			const id = chunkIdFor(filePath, chunk.chunkIndex);
			this.chunks.set(id, chunk);
			this.bm25.addDocument({ id, text: indexedTextFor(chunk), metadata: compactMetadataFor(chunk) });
			if (this.mode === 'hybrid') {
				this.vectors.set(id, newVectors[i]);
			}
			newIds.push(id);
		}
		this.fileChunkIds.set(filePath, newIds);
		this.fileHashes.set(filePath, contentHash);
		return { filePath, indexedChunks: chunks.length, skipped: false };
	}

	/** Remove all chunks/vectors for a file. Returns true when the file was indexed. */
	removeFile(filePath: string): boolean {
		const existed = this.fileHashes.has(filePath) || this.fileChunkIds.has(filePath);
		const ids = this.fileChunkIds.get(filePath);
		if (ids) {
			for (const id of ids) {
				this.bm25.removeDocument(id);
				this.chunks.delete(id);
				this.vectors.delete(id);
			}
		}
		this.fileChunkIds.delete(filePath);
		this.fileHashes.delete(filePath);
		return existed;
	}

	clear(): void {
		this.bm25.clear();
		this.chunks.clear();
		this.vectors.clear();
		this.fileHashes.clear();
		this.fileChunkIds.clear();
	}

	getIndexedFilePaths(): string[] {
		const paths = new Set<string>(this.fileChunkIds.keys());
		for (const filePath of this.fileHashes.keys()) {
			paths.add(filePath);
		}
		return Array.from(paths);
	}

	getStats(): LocalRagStats {
		return {
			mode: this.mode,
			fileCount: this.fileHashes.size,
			chunkCount: this.chunks.size,
			vectorCount: this.vectors.size,
			vocabularySize: this.bm25.vocabularySize,
		};
	}

	/** Synchronous BM25-only search over the already-loaded index (used as zero-cost fallback). */
	searchBm25(query: string, topK = 5, options?: LocalRagSearchOptions): LocalRagSearchResult[] {
		const limit = Math.max(0, Math.floor(topK));
		if (limit === 0 || !query || query.trim().length === 0 || this.chunks.size === 0) {
			return [];
		}
		const filter = options?.filter;
		const bm25Filter = filter
			? (doc: { metadata?: CompactChunkMetadata }) => !!doc.metadata && filter(doc.metadata.filePath)
			: undefined;
		const results = this.bm25.search(query, limit, bm25Filter);
		const out: LocalRagSearchResult[] = [];
		for (const result of results) {
			const item = this.buildResult(result.id, result.score, 'bm25', query);
			if (item) {
				out.push(item);
			}
		}
		return out;
	}

	/**
	 * Search the index. `bm25` mode runs full-text BM25 only; `hybrid` combines
	 * BM25 and vector rankings with RRF.
	 */
	async search(query: string, topK = 5, options?: LocalRagSearchOptions): Promise<LocalRagSearchResult[]> {
		const limit = Math.max(0, Math.floor(topK));
		if (limit === 0 || !query || query.trim().length === 0 || this.chunks.size === 0) {
			return [];
		}

		if (this.mode === 'bm25') {
			return this.searchBm25(query, limit, options);
		}

		if (!this.embedding) {
			throw new Error('Hybrid mode requires an embedding configuration');
		}

		const filter = options?.filter;
		const bm25Filter = filter
			? (doc: { metadata?: CompactChunkMetadata }) => !!doc.metadata && filter(doc.metadata.filePath)
			: undefined;
		const candidateLimit = Math.max(limit * 4, 20);
		const bm25Results = this.bm25.search(query, candidateLimit, bm25Filter);

		const embedded = await fetchEmbeddings([query], this.embedding);
		if (embedded.length !== 1 || !Array.isArray(embedded[0])) {
			throw new Error('Failed to embed search query');
		}
		const queryVector = embedded[0];

		const vectorScores: Array<{ id: string; similarity: number }> = [];
		this.vectors.forEach((vector, id) => {
			const chunk = this.chunks.get(id);
			if (!chunk || vector.length !== queryVector.length) {
				return;
			}
			if (filter && !filter(chunk.filePath)) {
				return;
			}
			const similarity = cosineSimilarity(queryVector, vector);
			if (similarity > 0) {
				vectorScores.push({ id, similarity });
			}
		});
		vectorScores.sort((a, b) => b.similarity - a.similarity || compareIds(a.id, b.id));
		const vectorTop = vectorScores.slice(0, candidateLimit);

		const bm25Ranks = new Map<string, number>();
		bm25Results.forEach((result, index) => {
			bm25Ranks.set(result.id, index + 1);
		});
		const vectorRanks = new Map<string, number>();
		vectorTop.forEach((result, index) => {
			vectorRanks.set(result.id, index + 1);
		});

		const fusedScores = new Map<string, number>();
		bm25Ranks.forEach((rank, id) => {
			fusedScores.set(id, (fusedScores.get(id) ?? 0) + 1 / (this.rrfK + rank));
		});
		vectorRanks.forEach((rank, id) => {
			fusedScores.set(id, (fusedScores.get(id) ?? 0) + 1 / (this.rrfK + rank));
		});

		const fused: Array<{ id: string; score: number }> = [];
		fusedScores.forEach((score, id) => {
			fused.push({ id, score });
		});
		fused.sort((a, b) => b.score - a.score || compareIds(a.id, b.id));

		const out: LocalRagSearchResult[] = [];
		for (const entry of fused.slice(0, limit)) {
			const inBm25 = bm25Ranks.has(entry.id);
			const inVector = vectorRanks.has(entry.id);
			const matchedBy: LocalRagMatchedBy = inBm25 && inVector ? 'hybrid' : inVector ? 'vector' : 'bm25';
			const item = this.buildResult(entry.id, entry.score, matchedBy, query);
			if (item) {
				out.push(item);
			}
		}
		return out;
	}

	/** Serialize the full index (chunks, BM25 state, quantized vectors, hashes) to JSON. */
	serialize(): string {
		const vectorsQ8: Record<string, string> = Object.create(null) as Record<string, string>;
		this.vectors.forEach((vector, id) => {
			vectorsQ8[id] = encodeVectorQ8(vector);
		});
		const data: SerializedLocalRagEngine = {
			version: LOCAL_RAG_SERIALIZED_VERSION,
			mode: this.mode,
			embeddingModel: this.embedding ? this.embedding.model : null,
			bm25: this.bm25.toJSON(),
			vectorsQ8,
			fileHashes: recordFromMap(this.fileHashes),
			fileChunkIds: recordFromMap(this.fileChunkIds),
		};
		this.loadedLegacyFormat = false;
		return JSON.stringify(data);
	}

	/** Replace the current index with the contents of a serialized snapshot (v1 or v2). */
	deserialize(serialized: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(serialized) as unknown;
		} catch (error) {
			throw new Error(
				`Failed to parse serialized Local RAG index: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		if (!isRecord(parsed)) {
			throw new Error('Invalid serialized Local RAG index: expected a JSON object');
		}
		const isLegacyV1 = parsed.version === LEGACY_LOCAL_RAG_SERIALIZED_VERSION;
		if (parsed.version !== LOCAL_RAG_SERIALIZED_VERSION && !isLegacyV1) {
			throw new Error(
				`Unsupported serialized Local RAG index version: ${String(parsed.version)} (expected ${LOCAL_RAG_SERIALIZED_VERSION})`
			);
		}
		if (parsed.mode !== 'bm25' && parsed.mode !== 'hybrid') {
			throw new Error(`Invalid serialized Local RAG index: unknown mode ${String(parsed.mode)}`);
		}

		const nextBm25 = BM25Index.fromJSON<CompactChunkMetadata>(parsed.bm25 as SerializedBM25Index<CompactChunkMetadata>);
		const nextChunks = new Map<string, RagChunk>();
		for (const doc of nextBm25.getDocuments()) {
			if (!isCompactChunkMetadata(doc.metadata)) {
				throw new Error(`Invalid serialized Local RAG index: chunk metadata missing for ${doc.id}`);
			}
			const chunk = restoreChunk(doc.text, doc.metadata);
			nextChunks.set(doc.id, chunk);
		}

		const nextVectors = new Map<string, number[]>();
		if (isRecord(parsed.vectorsQ8)) {
			for (const id of Object.keys(parsed.vectorsQ8)) {
				const raw = parsed.vectorsQ8[id];
				if (typeof raw !== 'string') {
					throw new Error(`Invalid serialized Local RAG index: vector for ${id} is not a base64 string`);
				}
				if (!nextChunks.has(id)) {
					continue;
				}
				nextVectors.set(id, decodeVectorQ8(raw, id));
			}
		} else if (parsed.vectorsQ8 !== undefined) {
			throw new Error('Invalid serialized Local RAG index: vectorsQ8 must be an object');
		} else if (isRecord(parsed.vectors)) {
			for (const id of Object.keys(parsed.vectors)) {
				const raw = parsed.vectors[id];
				if (!Array.isArray(raw)) {
					throw new Error(`Invalid serialized Local RAG index: vector for ${id} is not an array`);
				}
				if (!nextChunks.has(id)) {
					continue;
				}
				const vector: number[] = [];
				for (const value of raw) {
					if (typeof value !== 'number' || !Number.isFinite(value)) {
						throw new Error(`Invalid serialized Local RAG index: vector for ${id} contains a non-numeric value`);
					}
					vector.push(value);
				}
				nextVectors.set(id, vector);
			}
		} else if (parsed.vectors !== undefined) {
			throw new Error('Invalid serialized Local RAG index: vectors must be an object');
		}

		let nextFileHashes = new Map<string, string>();
		if (isRecord(parsed.fileHashes)) {
			for (const filePath of Object.keys(parsed.fileHashes)) {
				const hash = parsed.fileHashes[filePath];
				if (typeof hash !== 'string') {
					throw new Error(`Invalid serialized Local RAG index: hash for ${filePath} is not a string`);
				}
				nextFileHashes.set(filePath, hash);
			}
		} else if (parsed.fileHashes !== undefined) {
			throw new Error('Invalid serialized Local RAG index: fileHashes must be an object');
		}

		const nextFileChunkIds = new Map<string, string[]>();
		if (isRecord(parsed.fileChunkIds)) {
			for (const filePath of Object.keys(parsed.fileChunkIds)) {
				const ids = parsed.fileChunkIds[filePath];
				if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
					throw new Error(`Invalid serialized Local RAG index: chunk ids for ${filePath} must be strings`);
				}
				nextFileChunkIds.set(filePath, ids.slice() as string[]);
			}
		} else if (parsed.fileChunkIds !== undefined) {
			throw new Error('Invalid serialized Local RAG index: fileChunkIds must be an object');
		}

		// Switching embedding model invalidates stored vectors; force re-embedding
		// unchanged files on their next indexFile call.
		const serializedModel = typeof parsed.embeddingModel === 'string' ? parsed.embeddingModel : null;
		if (this.mode === 'hybrid' && this.embedding && serializedModel !== this.embedding.model) {
			nextVectors.clear();
			nextFileHashes = new Map<string, string>();
		}

		this.bm25 = nextBm25;
		this.chunks.clear();
		nextChunks.forEach((chunk, id) => this.chunks.set(id, chunk));
		this.vectors.clear();
		nextVectors.forEach((vector, id) => this.vectors.set(id, vector));
		this.fileHashes.clear();
		nextFileHashes.forEach((hash, filePath) => this.fileHashes.set(filePath, hash));
		this.fileChunkIds.clear();
		nextFileChunkIds.forEach((ids, filePath) => this.fileChunkIds.set(filePath, ids));
		this.loadedLegacyFormat = isLegacyV1;
	}

	private buildResult(
		id: string,
		score: number,
		matchedBy: LocalRagMatchedBy,
		query: string
	): LocalRagSearchResult | null {
		const chunk = this.chunks.get(id);
		if (!chunk) {
			return null;
		}
		return {
			filePath: chunk.filePath,
			heading: chunk.heading,
			snippet: buildSnippet(chunk.text, query),
			score,
			matchedBy,
			chunkIndex: chunk.chunkIndex,
		};
	}
}
