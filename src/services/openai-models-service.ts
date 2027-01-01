import { requestUrl } from 'obsidian';
import type { ObsidianGemini } from '../types/plugin';
import { GeminiModel, ModelRole } from '../models';
import { DEFAULT_OPENAI_BASE_URL, isOpenAIHostedEndpoint } from '../api/providers/openai/config';
import { CachedModelCatalog, joinBaseUrl, type CatalogEndpoint } from './remote-model-catalog';
import { resolveCatalogContextWindow } from '../utils/model-context-window';
import { withTimeout } from '../utils/timeout';

interface OpenAIModelMetadata {
	contextWindow?: number;
	supportsVision: boolean;
	defaultForRoles?: ModelRole[];
	supportsImageGeneration?: boolean;
	capabilitiesUnknown?: boolean;
}

/**
 * `/v1/models` reports no capability metadata at all — only id, created, and
 * owned_by — so context windows have to be curated here. All three GPT-5.6
 * models share one input limit, measured against the live API by submitting an
 * over-limit request and reading the ceiling back out of the
 * `context_length_exceeded` error ("Input tokens exceed the configured limit of
 * 922000 tokens"). Re-measure that way rather than trusting published figures;
 * the marketing "1M" does not match what the endpoint enforces.
 */
const GPT56_INPUT_TOKEN_LIMIT = 922_000;

/**
 * GPT-6 family input limit, from OpenAI's model cards (1,050,000 context minus
 * 128,000 output; the gpt-6.2 cards list 922,000 max input). Not yet measured
 * against the live API the way GPT56_INPUT_TOKEN_LIMIT was.
 */
const GPT6_INPUT_TOKEN_LIMIT = 922_000;

/**
 * Curated metadata for known OpenAI-hosted models, keyed by the model id
 * returned from `/v1/models`. Unknown ids — OpenAI-compatible local servers
 * (LM Studio, MLX, ...) whose catalog we have no curated data for — fall back
 * to `UNKNOWN_MODEL_DEFAULTS` in `toGeminiModel`.
 */
const KNOWN_OPENAI_MODELS: Record<string, OpenAIModelMetadata> = {
	// Current flagship family — the supported set on api.openai.com. Older
	// families (gpt-5.1, gpt-4o, ...) are still reachable via a custom base URL
	// but aren't offered here; see SUPPORTED_OPENAI_HOSTED_MODELS.
	'gpt-5.6-sol': { contextWindow: GPT56_INPUT_TOKEN_LIMIT, supportsVision: true, defaultForRoles: ['chat'] },
	'gpt-5.6-terra': { contextWindow: GPT56_INPUT_TOKEN_LIMIT, supportsVision: true, defaultForRoles: ['summary'] },
	'gpt-5.6-luna': { contextWindow: GPT56_INPUT_TOKEN_LIMIT, supportsVision: true, defaultForRoles: ['completions'] },
	// GPT-6 / GPT-6.1 / GPT-6.2 (#1755, #1797). Offered for chat, summary,
	// rewrite and completions, but not as defaults. OpenAI's model cards give
	// every one of them a 1,050,000-token context window with 128,000 output
	// tokens, so the same 922,000 input limit as GPT-5.6 (the gpt-6.2 cards
	// state that input limit outright). On Chat Completions, gpt-6-sol/luna
	// take tools only with reasoning off, and gpt-6.1-*, gpt-6.2-* and
	// gpt-6-astra take no tools at all; OpenAIClient applies both.
	'gpt-6-sol': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	'gpt-6-luna': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	'gpt-6-astra': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	'gpt-6.1-sol': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	'gpt-6.1-terra': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	'gpt-6.2-sol': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	'gpt-6.2-astra': { contextWindow: GPT6_INPUT_TOKEN_LIMIT, supportsVision: true },
	// Dedicated Images API models. Flare is the everyday default; Sunburst is
	// available when editing precision and maximum fidelity matter more.
	'gpt-image-2.5-flare': {
		supportsVision: false,
		defaultForRoles: ['image'],
		supportsImageGeneration: true,
	},
	'gpt-image-2.5-sunburst': {
		supportsVision: false,
		supportsImageGeneration: true,
	},
	// Images 2.6 (#1797). Offered alongside 2.5; 2.5 Flare stays the default.
	'gpt-image-2.6-flare': {
		supportsVision: false,
		supportsImageGeneration: true,
	},
	'gpt-image-2.6-sunburst': {
		supportsVision: false,
		supportsImageGeneration: true,
	},
};

/**
 * The models offered when the base URL is api.openai.com. The endpoint
 * advertises ~90 ids, most of which this Chat Completions client can't drive
 * usefully (Responses-only, audio, embeddings, legacy families); rather than
 * filter that catalog by heuristic, we allowlist the models actually validated
 * against this client. A custom base URL is unaffected — a compatible server's
 * catalog is whatever it advertises.
 */
const SUPPORTED_OPENAI_HOSTED_MODELS = new Set(Object.keys(KNOWN_OPENAI_MODELS));

/** Applied to a model id absent from {@link KNOWN_OPENAI_MODELS}. */
const UNKNOWN_MODEL_DEFAULTS: OpenAIModelMetadata = {
	contextWindow: 128_000,
	supportsVision: false,
	capabilitiesUnknown: true,
};

interface OpenAIModelListEntry {
	id: string;
	[key: string]: unknown;
}

interface OpenAIModelListResponse {
	data?: OpenAIModelListEntry[];
}

interface OpenAIEndpoint extends CatalogEndpoint {
	baseUrl: string;
	apiKey: string;
}

/**
 * Fetches the list of models available from an OpenAI-compatible `/models`
 * endpoint (api.openai.com or a custom base URL — LM Studio, MLX, ...) and
 * returns them as `GeminiModel` entries that can be merged into the global
 * model list.
 *
 * Uses Obsidian's `requestUrl` so the call works on both desktop and mobile
 * without CORS preflight issues. Caching mirrors `OllamaModelsService`, keyed
 * on base URL *and* API key — unlike Ollama's unauthenticated daemon, a
 * changed key must not keep serving the previous key's model list.
 */
const PERSISTED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export class OpenAIModelsService {
	private plugin: ObsidianGemini;
	private readonly catalog: CachedModelCatalog<OpenAIEndpoint>;
	private liveModels: GeminiModel[] | null = null;
	private restoredModels: GeminiModel[] | null = null;
	private hasFetched = false;

	constructor(plugin: ObsidianGemini) {
		this.plugin = plugin;
		this.catalog = new CachedModelCatalog({
			logger: () => this.plugin.logger,
			logPrefix: '[OpenAIModelsService]',
			endpoint: () => {
				const baseUrl = this.plugin.settings.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL;
				const apiKey = this.plugin.openaiApiKey;
				// Identity spans the key as well as the base URL: unlike Ollama's
				// unauthenticated daemon, a changed key must not keep serving the
				// previous key's catalog. JSON-encoded rather than concatenated so no
				// base URL can forge the boundary between the two halves.
				return { key: JSON.stringify([baseUrl, apiKey]), label: baseUrl, baseUrl, apiKey };
			},
			load: ({ baseUrl, apiKey }) => this.fetchModels(baseUrl, apiKey),
		});
	}

	/**
	 * Outcome of the most recent /models fetch; `null` until the first fetch or
	 * after `invalidate()`. Lets the settings UI tell "not checked yet" from a
	 * failed refresh, since `getModels` never rejects.
	 */
	get lastProbe(): 'reachable' | 'unreachable' | null {
		return this.catalog.lastProbe ?? (this.restoredModels ? 'reachable' : null);
	}

	/**
	 * Returns the cached model list if available, otherwise fetches fresh.
	 * Cache is invalidated when the base URL or API key changes.
	 */
	async getModels(forceRefresh = false): Promise<GeminiModel[]> {
		const baseUrl = this.plugin.settings.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL;
		if (!this.plugin.openaiApiKey && isOpenAIHostedEndpoint(baseUrl)) {
			// api.openai.com rejects every keyless request, so there is nothing to
			// learn — and a provider the user hasn't set up gets no traffic at all.
			// A custom base URL is still probed: local servers often need no key.
			return [];
		}
		const cacheKey = endpointFingerprint(baseUrl, this.plugin.openaiApiKey);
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
			const currentKey = endpointFingerprint(
				this.plugin.settings.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL,
				this.plugin.openaiApiKey
			);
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

	/**
	 * Drop the cache (e.g. when the base URL or API key changes, or the user
	 * clicks "Refresh").
	 */
	invalidate(): void {
		this.catalog.reset();
		this.liveModels = null;
		this.restoredModels = null;
		this.hasFetched = false;
		this.clearPersisted();
	}

	/**
	 * Fetches and maps the endpoint's `/models` catalog, restricting to
	 * {@link SUPPORTED_OPENAI_HOSTED_MODELS} only on api.openai.com. Throws on an
	 * unreachable endpoint, a non-200 status, or an unexpected response shape; the
	 * shared catalog turns any of those into the identity-aware cache fallback.
	 */
	private async fetchModels(baseUrl: string, apiKey: string): Promise<GeminiModel[]> {
		const response = await withTimeout(
			requestUrl({
				url: joinBaseUrl(baseUrl, '/models'),
				method: 'GET',
				headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
				throw: false,
			}),
			10000,
			'OpenAI /models'
		);

		if (response.status !== 200) {
			throw new Error(`OpenAI /models returned HTTP ${response.status}`);
		}

		const data = response.json as OpenAIModelListResponse;
		if (!data || !Array.isArray(data.data)) {
			throw new Error('Invalid /models response shape');
		}

		const restrictToSupported = isOpenAIHostedEndpoint(baseUrl);
		return data.data
			.filter((m) => !restrictToSupported || SUPPORTED_OPENAI_HOSTED_MODELS.has(m.id))
			.map((m) => this.toGeminiModel(m));
	}

	private toGeminiModel(entry: OpenAIModelListEntry): GeminiModel {
		const id = entry.id;
		const known = KNOWN_OPENAI_MODELS[id];
		const meta = known ?? UNKNOWN_MODEL_DEFAULTS;
		const contextWindow = resolveCatalogContextWindow(entry, known?.contextWindow) ?? meta.contextWindow;
		return {
			value: id,
			label: id,
			// eslint-disable-next-line no-restricted-syntax -- data tag stamping the provider onto models this service discovered
			provider: 'openai',
			supportsVision: meta.supportsVision,
			...(contextWindow !== undefined && { contextWindow }),
			...(meta.supportsImageGeneration && { supportsImageGeneration: true }),
			...(meta.capabilitiesUnknown && { capabilitiesUnknown: true }),
			...(meta.defaultForRoles && { defaultForRoles: [...meta.defaultForRoles] }),
		};
	}

	private readPersisted(endpoint: string, allowStale: boolean): GeminiModel[] | null {
		const cache = this.plugin.settings?.providerModelCache?.openai;
		if (!cache || cache.endpoint !== endpoint || !Array.isArray(cache.models)) return null;
		if (!allowStale && typeof cache.timestamp === 'number' && Date.now() - cache.timestamp > PERSISTED_CACHE_TTL_MS) {
			return null;
		}
		return cache.models;
	}

	private async persist(models: GeminiModel[], endpoint: string): Promise<void> {
		const existing = this.plugin.settings.providerModelCache?.openai;
		if (existing?.endpoint === endpoint && JSON.stringify(existing.models) === JSON.stringify(models)) return;
		this.plugin.settings.providerModelCache = {
			...(this.plugin.settings.providerModelCache ?? {}),
			openai: { models, endpoint, timestamp: Date.now() },
		};
		const saveData = (this.plugin as { saveData?: (data: unknown) => Promise<void> }).saveData;
		if (typeof saveData !== 'function') return;
		try {
			await saveData.call(this.plugin, this.plugin.settings);
		} catch (error) {
			this.plugin.logger.warn('[OpenAIModelsService] Failed to persist model list:', error);
		}
	}

	private clearPersisted(): void {
		const cache = this.plugin.settings?.providerModelCache;
		// eslint-disable-next-line no-restricted-syntax -- this service owns the persisted OpenAI catalog cache slot
		if (!cache || !('openai' in cache)) return;
		const next = { ...cache };
		delete next.openai;
		this.plugin.settings.providerModelCache = next;
	}
}

/** Non-secret endpoint fingerprint (base URL + key hash) used for cache identity. */
function endpointFingerprint(baseUrl: string, apiKey: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < apiKey.length; i++) {
		hash ^= apiKey.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${baseUrl}#${hash.toString(16)}`;
}
