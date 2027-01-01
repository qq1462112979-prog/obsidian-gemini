/**
 * Pure helpers for resolving model context windows across heterogeneous
 * `/models` catalogs (OpenCode, OpenAI-compatible gateways, etc.) without
 * pulling service or settings dependencies into leaf modules.
 */

const MIN_PLAUSIBLE_CONTEXT_WINDOW = 1_024;
const GPT56_AND_6_INPUT_TOKEN_LIMIT = 922_000;
const GEMINI_DEFAULT_CONTEXT_WINDOW = 1_000_000;
const CLAUDE_CONSERVATIVE_CONTEXT_WINDOW = 200_000;

function positiveContextInt(value: unknown): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
	const rounded = Math.floor(value);
	return rounded >= MIN_PLAUSIBLE_CONTEXT_WINDOW ? rounded : undefined;
}

/**
 * Extract a model's input context window from common `/models` entry shapes
 * returned by OpenAI-compatible gateways (OpenRouter, LiteLLM, vLLM, LM Studio,
 * SiliconFlow, OpenCode, Anthropic, etc.).
 */
export function extractContextWindowFromCatalogEntry(entry: unknown): number | undefined {
	if (!entry || typeof entry !== 'object') return undefined;
	const obj = entry as Record<string, unknown>;

	const directCandidates = [
		obj.context_length,
		obj.context_window,
		obj.max_input_tokens,
		obj.max_model_len,
		obj.input_token_limit,
		obj.max_context_length,
		obj.contextWindow,
	];
	for (const candidate of directCandidates) {
		const valid = positiveContextInt(candidate);
		if (valid !== undefined) return valid;
	}

	const limitObj = (obj.limit ?? obj.limits) as Record<string, unknown> | undefined;
	if (limitObj && typeof limitObj === 'object') {
		for (const candidate of [limitObj.context, limitObj.context_length, limitObj.max_input_tokens, limitObj.input]) {
			const valid = positiveContextInt(candidate);
			if (valid !== undefined) return valid;
		}
	}

	return undefined;
}

/**
 * Infer a conservative, repo-verified context window from a well-known model
 * family prefix when a third-party `/models` endpoint omits window metadata.
 *
 * Deliberately limited to families whose input ceiling is already verified in
 * this codebase (GPT-5.6/6 -> 922K, Gemini 2/3/4 -> 1M, Claude -> 200K floor).
 * Unverified families return `undefined` so the user's explicit override or the
 * provider fallback stays in control instead of guessing.
 */
export function inferKnownFamilyContextWindow(modelId: string | null | undefined): number | undefined {
	if (!modelId) return undefined;
	const trimmed = modelId.trim().toLowerCase();
	if (!trimmed) return undefined;
	const bare = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;

	if (/^gpt-(5\.6|6(\.\d+)?)(?:[-.]|$)/.test(bare)) {
		return GPT56_AND_6_INPUT_TOKEN_LIMIT;
	}
	if (/^gemini-(2|3|4)(?:\.\d+)?(?:[-.]|$)/.test(bare)) {
		return GEMINI_DEFAULT_CONTEXT_WINDOW;
	}
	if (/^claude-/.test(bare)) {
		return CLAUDE_CONSERVATIVE_CONTEXT_WINDOW;
	}
	return undefined;
}

/**
 * Resolve a catalog entry's context window using the priority:
 * 1. Explicit metadata reported by the `/models` endpoint.
 * 2. Curated per-model metadata (when provided by the caller).
 * 3. Conservative verified family fallback (GPT-5.6/6, Gemini 2+, Claude).
 */
export function resolveCatalogContextWindow(
	entry: { id: string } & Record<string, unknown>,
	curatedWindow?: number
): number | undefined {
	return (
		extractContextWindowFromCatalogEntry(entry) ??
		positiveContextInt(curatedWindow) ??
		inferKnownFamilyContextWindow(entry.id)
	);
}
