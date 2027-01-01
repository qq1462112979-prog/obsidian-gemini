import type { GeminiModel, ModelProvider } from '../models';
import type { FeatureRoutes, ProviderModelMemory } from './features';
import type { ToolPolicySettings } from './tool-policy';
import type { MCPServerConfig } from '../mcp/types';

export type WebSearchEngine = 'gemini' | 'tavily' | 'duckduckgo' | 'none';
export const DEFAULT_WEB_SEARCH_ENGINE: WebSearchEngine = 'gemini';

/** Default filename/path glob patterns skipped by Local RAG indexing (non-prose plugin dumps). */
export const DEFAULT_RAG_EXCLUDE_PATTERNS: readonly string[] = ['*.univer.md', '*.excalidraw.md', '*.canvas.md'];
/** Default maximum single-note size in KB indexed by Local RAG (0 = unlimited). */
export const DEFAULT_RAG_MAX_FILE_SIZE_KB = 200;

export interface RagIndexingSettings {
	enabled: boolean;
	fileSearchStoreName: string | null;
	excludeFolders: string[];
	autoSync: boolean;
	includeAttachments: boolean;
	/** Optional whitelist folders for Local RAG (empty = index entire vault; exclusions take priority). */
	includeFolders?: string[];
	/** Glob/suffix patterns excluded from Local RAG indexing (defaults to non-prose plugin dumps). */
	excludePatterns?: string[];
	/** Tags excluded from Local RAG indexing (matches frontmatter tags and inline #tags). */
	excludeTags?: string[];
	/** Maximum single-note size in KB for Local RAG indexing (default 200; 0 = unlimited). */
	maxFileSizeKB?: number;
}

export interface ObsidianGeminiSettings {
	/**
	 * Provider used by any feature not explicitly routed elsewhere. Always a
	 * real provider (never `'none'`) — features that are deliberately off
	 * store that on their own route, not here.
	 */
	defaultProvider: ModelProvider;
	/**
	 * Per-feature provider + model routing (settings redesign; successor to
	 * `provider` + `providerOverrides`). Total over `FeatureId` — every feature
	 * has an entry, `'none'` meaning "not routed, feature is off". A feature is
	 * only ever served by the provider stored in its own route; nothing
	 * substitutes a different one for a route that can't serve it (see
	 * `api/feature-routing.ts`), so enabling a cloud feature under a local
	 * default provider is always a deliberate per-feature choice.
	 */
	features: FeatureRoutes;
	/**
	 * Last model picked for each (provider, feature) pair. Never read when
	 * building a request — it exists only so re-routing a feature away from a
	 * provider and back restores the previous choice (#1077 / #1298).
	 */
	providerModelMemory: ProviderModelMemory;
	/** Base URL for the Ollama HTTP API. Only used when Ollama serves some feature. */
	ollamaBaseUrl: string;
	/**
	 * SecretStorage key holding an optional Ollama API key. Required by Ollama
	 * Cloud (`https://ollama.com`); a local daemon needs none (#1764).
	 */
	ollamaApiKeySecretName: string;
	/** Optional custom base URL to override the default Google Gemini API endpoint. */
	customBaseUrl: string;
	apiKeySecretName: string;
	/**
	 * Base URL for the OpenAI Chat Completions API. Defaults to
	 * `DEFAULT_OPENAI_BASE_URL` (api.openai.com); overridden to target an
	 * OpenAI-compatible local server (LM Studio, MLX, ...).
	 */
	openaiBaseUrl: string;
	/** SecretStorage key holding the OpenAI API key, mirroring `apiKeySecretName`. */
	openaiApiKeySecretName: string;
	/** SecretStorage key holding the Anthropic API key, mirroring `apiKeySecretName`. */
	anthropicApiKeySecretName: string;
	/** SecretStorage key holding the OpenRouter API key, mirroring `apiKeySecretName`. */
	openrouterApiKeySecretName: string;
	/** Base URL for the OpenCode inference API (OpenAI-compatible). */
	opencodeBaseUrl: string;
	/** SecretStorage key holding the OpenCode API key, mirroring `apiKeySecretName`. */
	opencodeApiKeySecretName: string;
	/** Search backend for web search & URL fetch (`gemini`, `tavily`, `duckduckgo`, or `none`). */
	webSearchEngine: WebSearchEngine;
	/** SecretStorage key holding the Tavily Search API key when `webSearchEngine === 'tavily'`. */
	tavilyApiKeySecretName: string;
	/**
	 * Persisted last-known model lists for non-Gemini providers, keyed by
	 * provider id. `endpoint` is a non-secret fingerprint of the base URL and
	 * key the list was fetched from.
	 */
	providerModelCache?: Partial<Record<ModelProvider, { models: GeminiModel[]; endpoint: string; timestamp: number }>>;
	summaryFrontmatterKey: string;
	userName: string;
	chatHistory: boolean;
	historyFolder: string;
	debugMode: boolean;
	fileLogging: boolean;
	stopOnToolError: boolean;
	// Tool policy settings
	toolPolicy: ToolPolicySettings;
	// Version tracking for update notifications
	lastSeenVersion: string;
	// RAG Indexing settings
	ragIndexing: RagIndexingSettings;
	// MCP server settings
	mcpServers: MCPServerConfig[];
	// Context management
	contextCompactionThreshold: number;
	/** Optional manual context window override in tokens (0 = auto-detect from model/provider). */
	contextWindowOverride: number;
	showTokenUsage: boolean;
	// Diff review
	alwaysShowDiffView: boolean;
	// Tool execution logging
	logToolExecution: boolean;
	// Scheduled task catch-up
	autoRunCatchUp: boolean;
	// Lifecycle hooks (opt-in: AI runs triggered by vault events)
	hooksEnabled: boolean;
	// Last Gemini model list fetched from ListModels (managed by GeminiModelsService);
	// served as the fallback when the API can't be reached
	// (endpoint: non-secret base-URL + key-hash fingerprint the list came from)
	remoteModelCache?: { models: GeminiModel[]; timestamp: number; endpoint?: string };
	/**
	 * Schema version for the settings-field shape, keyed off by
	 * `migrateToFeatureRouting` (`src/utils/settings-migrations.ts`). `1` is
	 * implied for any `data.json` without it. New installs are seeded `2`.
	 */
	settingsSchemaVersion: number;
}
