/**
 * OpenAI-compatible `/embeddings` client built on Obsidian's `requestUrl`
 * (CORS-free on desktop and mobile). Works with OpenCode inference, OpenAI,
 * Ollama, LM Studio, and any server exposing `POST {baseUrl}/embeddings`.
 */

import { requestUrl } from 'obsidian';
import { withTimeout } from '../../utils/timeout';

export interface EmbeddingConfig {
	/** Base URL such as `https://opencode.ai/inference/openai/v1` or `http://localhost:11434/v1`. */
	baseUrl: string;
	/** Bearer API key. May be empty for keyless local servers (e.g. Ollama). */
	apiKey: string;
	/** Embedding model name, e.g. `bge-m3` or `text-embedding-3-small`. */
	model: string;
	/** Extra headers merged into the request (can override Authorization/Content-Type). */
	headers?: Record<string, string>;
	/** Inputs sent per HTTP request. Defaults to 24. */
	batchSize?: number;
	/** Per-batch request timeout in milliseconds. Defaults to 20000. */
	timeoutMs?: number;
}

export const DEFAULT_EMBEDDING_BATCH_SIZE = 24;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 20000;

/** Resolve the embeddings endpoint URL from a base URL (or a full endpoint URL). */
export function resolveEmbeddingsUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (trimmed.length === 0) {
		throw new Error('Embedding configuration requires a non-empty baseUrl');
	}
	if (/\/embeddings$/i.test(trimmed)) {
		return trimmed;
	}
	return `${trimmed}/embeddings`;
}

function describeEmbeddingError(body: unknown, fallbackText?: string): string {
	if (body && typeof body === 'object') {
		const record = body as Record<string, unknown>;
		const error = record.error;
		if (typeof error === 'string' && error.trim().length > 0) {
			return error.trim();
		}
		if (error && typeof error === 'object') {
			const message = (error as Record<string, unknown>).message;
			if (typeof message === 'string' && message.trim().length > 0) {
				return message.trim();
			}
		}
		if (typeof record.message === 'string' && record.message.trim().length > 0) {
			return record.message.trim();
		}
		if (typeof record.detail === 'string' && record.detail.trim().length > 0) {
			return record.detail.trim();
		}
	}
	if (typeof body === 'string' && body.trim().length > 0) {
		return body.trim().slice(0, 300);
	}
	if (typeof fallbackText === 'string' && fallbackText.trim().length > 0) {
		return fallbackText.trim().slice(0, 300);
	}
	return '';
}

function readResponseBody(response: { json?: unknown; text?: string }): unknown {
	try {
		const json = response.json;
		if (json !== undefined && json !== null) {
			return json;
		}
	} catch {
		// Non-JSON body: fall through to raw text parsing.
	}
	try {
		const text = response.text;
		if (typeof text === 'string' && text.trim().length > 0) {
			try {
				return JSON.parse(text) as unknown;
			} catch {
				return text;
			}
		}
	} catch {
		// Unreadable body; treat as empty.
	}
	return null;
}

interface EmbeddingResponseItem {
	embedding?: unknown;
	index?: unknown;
}

function parseEmbeddingBatchResponse(body: unknown, expectedCount: number): number[][] {
	if (!body || typeof body !== 'object' || !Array.isArray((body as Record<string, unknown>).data)) {
		throw new Error('Embeddings response is missing a data array');
	}
	const items = (body as { data: unknown[] }).data;
	if (items.length !== expectedCount) {
		throw new Error(`Embeddings response returned ${items.length} vectors for ${expectedCount} inputs`);
	}
	const validItems: EmbeddingResponseItem[] = items.map((item, i) => {
		if (!item || typeof item !== 'object') {
			throw new Error(`Embeddings response item ${i} is not an object`);
		}
		return item;
	});
	if (validItems.every((item) => typeof item.index === 'number')) {
		validItems.sort((a, b) => (a.index as number) - (b.index as number));
	}
	return validItems.map((item, i) => {
		if (!Array.isArray(item.embedding)) {
			throw new Error(`Embeddings response item ${i} is missing an embedding array`);
		}
		const vector: number[] = [];
		for (const value of item.embedding) {
			if (typeof value !== 'number' || !Number.isFinite(value)) {
				throw new Error(`Embeddings response item ${i} contains a non-numeric vector value`);
			}
			vector.push(value);
		}
		return vector;
	});
}

async function requestEmbeddingBatch(
	url: string,
	config: EmbeddingConfig,
	batch: string[],
	batchIndex: number,
	batchCount: number
): Promise<number[][]> {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
	};
	if (config.apiKey && config.apiKey.trim().length > 0) {
		headers.Authorization = `Bearer ${config.apiKey}`;
	}
	if (config.headers) {
		for (const key of Object.keys(config.headers)) {
			headers[key] = config.headers[key];
		}
	}

	const timeoutMs =
		typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
			? config.timeoutMs
			: DEFAULT_EMBEDDING_TIMEOUT_MS;
	let response: { status: number; json?: unknown; text?: string };
	try {
		response = await withTimeout(
			requestUrl({
				url,
				method: 'POST',
				headers,
				body: JSON.stringify({ model: config.model, input: batch }),
				throw: false,
			}),
			timeoutMs,
			`Embeddings request (${url})`
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Embeddings request to ${url} failed: ${message}`);
	}

	const body = readResponseBody(response);
	if (response.status < 200 || response.status >= 300) {
		const detail = describeEmbeddingError(body, response.text);
		const batchSuffix = batchCount > 1 ? ` (batch ${batchIndex + 1}/${batchCount})` : '';
		throw new Error(
			`Embeddings request failed with HTTP ${response.status}${batchSuffix}${detail ? `: ${detail}` : ''}`
		);
	}

	try {
		return parseEmbeddingBatchResponse(body, batch.length);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const batchSuffix = batchCount > 1 ? ` (batch ${batchIndex + 1}/${batchCount})` : '';
		throw new Error(`${message}${batchSuffix}`);
	}
}

/**
 * Fetch embeddings for `texts` in batches, preserving input order.
 * Returns one vector per input text.
 */
export async function fetchEmbeddings(texts: string[], config: EmbeddingConfig): Promise<number[][]> {
	if (!texts || texts.length === 0) {
		return [];
	}
	if (!config || typeof config.baseUrl !== 'string' || config.baseUrl.trim().length === 0) {
		throw new Error('Embedding configuration requires a non-empty baseUrl');
	}
	if (typeof config.model !== 'string' || config.model.trim().length === 0) {
		throw new Error('Embedding configuration requires a non-empty model');
	}
	const url = resolveEmbeddingsUrl(config.baseUrl);
	const requestedBatchSize =
		typeof config.batchSize === 'number' ? Math.floor(config.batchSize) : DEFAULT_EMBEDDING_BATCH_SIZE;
	const batchSize = Math.max(1, requestedBatchSize);
	const batches: string[][] = [];
	for (let i = 0; i < texts.length; i += batchSize) {
		batches.push(texts.slice(i, i + batchSize));
	}

	const vectors: number[][] = [];
	for (let i = 0; i < batches.length; i++) {
		const batchVectors = await requestEmbeddingBatch(url, config, batches[i], i, batches.length);
		for (const vector of batchVectors) {
			vectors.push(vector);
		}
	}
	return vectors;
}

/** Cosine similarity between two equal-length vectors; returns 0 for zero vectors. */
export function cosineSimilarity(a: number[], b: number[]): number {
	if (a.length !== b.length) {
		throw new Error(
			`Cannot compute cosine similarity for vectors of different dimensions (${a.length} vs ${b.length})`
		);
	}
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		const av = a[i];
		const bv = b[i];
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	if (normA === 0 || normB === 0) {
		return 0;
	}
	const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
	return Math.max(-1, Math.min(1, similarity));
}
