import { Tool } from './types';
import { GoogleSearchTool } from './google-search-tool';
import { GoogleMapsTool } from './google-maps-tool';
import { WebFetchTool } from './web-fetch-tool';
import { DeepResearchTool } from './deep-research-tool';
import type { WebSearchEngine } from '../types/settings';

/**
 * Get the `webSearch`-gated tools: Web Search (Gemini / Tavily / DuckDuckGo) and URL fetch.
 * Maps and Deep Research have their own gating and their own accessors below
 * (settings redesign §2.7 — the old single `'web'` tool source is split three
 * ways).
 */
export function getWebTools(engine?: WebSearchEngine): Tool[] {
	return [new GoogleSearchTool(engine), new WebFetchTool()];
}

/** Google Maps grounding — provider-bound (gated on the Gemini provider being configured), not a routed feature. */
export function getMapsTools(): Tool[] {
	return [new GoogleMapsTool()];
}

/** Deep Research — gated on the `deepResearch` feature. */
export function getDeepResearchTools(): Tool[] {
	return [new DeepResearchTool()];
}
