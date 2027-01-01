import { Tool, ToolResult, ToolExecutionContext } from './types';
import { ToolCategory } from '../types/agent';
import { ToolClassification } from '../types/tool-policy';
import { runGroundingTool } from './grounding-tool-runner';
import { featureModel } from '../api/feature-routing';
import { resolveGenerateContentModel } from '../models';
import { resolveWebSearchEngine, searchWithDuckDuckGo, searchWithTavily } from '../services/web-search-backends';
import { DEFAULT_WEB_SEARCH_ENGINE, type WebSearchEngine } from '../types/settings';
import { getRawErrorMessage } from '../utils/error-utils';

function engineLabelFor(engine: WebSearchEngine): string {
	switch (engine) {
		case 'tavily':
			return 'Tavily';
		case 'duckduckgo':
			return 'DuckDuckGo';
		default:
			return 'Google';
	}
}

/**
 * Web Search tool. Routes to Gemini Search Grounding (default), Tavily Search API,
 * or DuckDuckGo HTML based on `settings.webSearchEngine`.
 */
export class GoogleSearchTool implements Tool {
	name = 'google_search';
	displayName: string;
	category = ToolCategory.READ_ONLY;
	classification = ToolClassification.EXTERNAL;
	description: string;
	private readonly engineLabel: string;

	parameters: {
		type: 'object';
		properties: {
			query: {
				type: 'string';
				description: string;
			};
		};
		required: string[];
	};

	constructor(engine: WebSearchEngine = DEFAULT_WEB_SEARCH_ENGINE) {
		const label = engineLabelFor(engine);
		this.engineLabel = label;
		this.displayName = `${label} Search`;
		this.description = `Search ${label} for current, up-to-date information from the web. Returns an answer with inline citations and source links. Use this for quick factual lookups, recent news, statistics, or information that may have changed since training. The query you provide is used as the core search input — keep queries focused and specific for best results.`;
		this.parameters = {
			type: 'object' as const,
			properties: {
				query: {
					type: 'string' as const,
					description: `The search query to send to ${label}`,
				},
			},
			required: ['query'],
		};
	}

	getProgressDescription(params: { query: string }): string {
		if (params.query) {
			// Truncate long queries
			const query = params.query.length > 30 ? params.query.substring(0, 27) + '...' : params.query;
			return `Searching ${this.engineLabel} for "${query}"`;
		}
		return `Searching ${this.engineLabel}`;
	}

	async execute(params: { query: string }, context: ToolExecutionContext): Promise<ToolResult> {
		const plugin = context.plugin;
		const engine = resolveWebSearchEngine(plugin.settings);

		if (engine === 'none') {
			return {
				success: false,
				error: 'Web search is disabled in settings.',
			};
		}

		if (engine === 'tavily') {
			try {
				const data = await searchWithTavily(params.query, plugin.tavilyApiKey);
				return { success: true, data };
			} catch (error) {
				return {
					success: false,
					error: `Tavily search failed: ${getRawErrorMessage(error)}`,
				};
			}
		}

		if (engine === 'duckduckgo') {
			try {
				const data = await searchWithDuckDuckGo(params.query);
				return { success: true, data };
			} catch (error) {
				return {
					success: false,
					error: `DuckDuckGo search failed: ${getRawErrorMessage(error)}`,
				};
			}
		}

		return runGroundingTool(plugin, {
			query: params.query,
			model: resolveGenerateContentModel(featureModel(plugin.settings, 'webSearch')),
			groundingTool: { googleSearch: {} },
			// Web-search evidence lives on `chunk.web`. `snippet` isn't in the SDK's
			// GroundingChunkWeb type but the API returns it, so read it via a narrow cast.
			getChunkCitation: (chunk) => ({
				uri: chunk.web?.uri,
				title: chunk.web?.title,
				snippet: (chunk.web as { snippet?: string } | undefined)?.snippet,
			}),
			promptPrefix: 'Please search for the following and provide a comprehensive answer based on current web results: ',
			errorPrefix: 'Google search failed: ',
			operationName: 'GoogleSearchTool.generateContent',
		});
	}
}
