/** Default OpenCode inference API root (OpenAI-compatible Chat Completions). */
export const DEFAULT_OPENCODE_BASE_URL = 'https://opencode.ai/inference/openai/v1';

/** OpenCode Go subscription inference API root (OpenAI-compatible Chat Completions). */
export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';

/** Header OpenCode uses to correlate requests within a client session. */
export const OPENCODE_SESSION_HEADER = 'x-opencode-session';

const TRAILING_ENDPOINT_PATTERN = /\/(?:chat\/completions|responses|embeddings|models|images\/generations)$/i;

/**
 * Normalize a user-supplied OpenCode base URL into an OpenAI-compatible `/v1` root.
 *
 * OpenCode's docs list short plan roots (`https://opencode.ai/inference` for
 * Balance/pay-as-you-go and `https://opencode.ai/inference/go` for Go) and full
 * endpoint examples (`.../openai/v1/chat/completions`). This accepts any of
 * those forms — as well as `https://opencode.ai/zen` or custom proxies — and
 * returns the exact base URL expected by the OpenAI SDK and `/models` / `/embeddings`.
 */
export function normalizeOpenCodeBaseUrl(rawUrl?: string): string {
	const trimmed = (rawUrl ?? '').trim().replace(/\/+$/, '');
	if (!trimmed) return DEFAULT_OPENCODE_BASE_URL;

	const stripped = trimmed.replace(TRAILING_ENDPOINT_PATTERN, '').replace(/\/+$/, '');
	try {
		const parsed = new URL(stripped);
		const host = parsed.hostname.toLowerCase();
		if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
			const pathname = parsed.pathname.replace(/\/+$/, '');
			if (/^\/inference(?:\/go)?$/i.test(pathname)) {
				parsed.pathname = `${pathname}/openai/v1`;
				return parsed.toString().replace(/\/+$/, '');
			}
			if (/^\/inference(?:\/go)?\/openai$/i.test(pathname)) {
				parsed.pathname = `${pathname}/v1`;
				return parsed.toString().replace(/\/+$/, '');
			}
			if (/^\/zen$/i.test(pathname)) {
				parsed.pathname = `${pathname}/v1`;
				return parsed.toString().replace(/\/+$/, '');
			}
		}
		return stripped;
	} catch {
		return stripped || DEFAULT_OPENCODE_BASE_URL;
	}
}

export interface OpenCodeClientConfig {
	apiKey: string;
	baseUrl?: string;
	model?: string;
	defaultHeaders?: Record<string, string>;
	/** Optional fixed session identifier; generated per client when omitted. */
	sessionId?: string;
}

/** Generate a session id for the `x-opencode-session` header. */
export function createOpenCodeSessionId(): string {
	if (typeof globalThis.crypto?.randomUUID === 'function') {
		try {
			return `gemini-scribe-${globalThis.crypto.randomUUID()}`;
		} catch {
			// Fall through to the non-crypto fallback.
		}
	}
	return `gemini-scribe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
