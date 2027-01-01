/**
 * Non-Gemini Web Search backends (Tavily API and DuckDuckGo HTML).
 *
 * Uses Obsidian's `requestUrlWithRetry` so requests run cleanly on desktop and
 * mobile without browser CORS issues or external binaries.
 */

import { requestUrlWithRetry } from '../utils/proxy-fetch';
import { decodeHtmlEntities } from '../utils/html-entities';
import { getRawErrorMessage } from '../utils/error-utils';
import { DEFAULT_WEB_SEARCH_ENGINE, type WebSearchEngine } from '../types/settings';

export type { WebSearchEngine };

export interface WebSearchCitation {
	title: string;
	url: string;
	snippet: string;
}

export interface WebSearchBackendResult {
	query: string;
	engine: 'tavily' | 'duckduckgo';
	answer: string;
	originalAnswer: string;
	citations: WebSearchCitation[];
}

export interface WebSearchEngineSlice {
	webSearchEngine?: WebSearchEngine;
	features?: {
		webSearch?: {
			provider?: string;
		};
	};
}

const VALID_ENGINES: readonly WebSearchEngine[] = [DEFAULT_WEB_SEARCH_ENGINE, 'tavily', 'duckduckgo', 'none'];
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const DUCKDUCKGO_HTML_URL = 'https://html.duckduckgo.com/html/';
const DEFAULT_MAX_RESULTS = 5;

/**
 * Resolve the effective Web Search engine from settings.
 * Legacy settings without `webSearchEngine` preserve their existing Gemini/Off
 * routing (`features.webSearch.provider === 'none'` -> `'none'`, else `'gemini'`).
 */
export function resolveWebSearchEngine(settings: WebSearchEngineSlice | null | undefined): WebSearchEngine {
	const raw = settings?.webSearchEngine;
	if (raw && (VALID_ENGINES as readonly string[]).includes(raw)) {
		return raw;
	}
	if (settings?.features?.webSearch?.provider === 'none') {
		return 'none';
	}
	return DEFAULT_WEB_SEARCH_ENGINE;
}

function formatCitationsBlock(citations: WebSearchCitation[]): string {
	return citations
		.map((c, idx) => {
			const header = `[${idx + 1}] ${c.title} (${c.url})`;
			return c.snippet ? `${header}\n${c.snippet}` : header;
		})
		.join('\n\n');
}

function stripHtmlTags(html: string): string {
	return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Unwrap DuckDuckGo redirect links (`//duckduckgo.com/l/?uddg=<encoded>`)
 * into their real destination URL. Returns null for internal/ad redirects.
 */
function unwrapDuckDuckGoUrl(rawHref: string): string | null {
	const decoded = decodeHtmlEntities(rawHref).trim();
	if (!decoded) return null;

	// Skip DuckDuckGo ad redirects
	if (decoded.includes('duckduckgo.com/y.js') || decoded.includes('ad_domain=')) {
		return null;
	}

	const normalized = decoded.startsWith('//')
		? `https:${decoded}`
		: decoded.startsWith('/')
			? `https://duckduckgo.com${decoded}`
			: decoded;

	try {
		const parsed = new URL(normalized);
		if (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname.startsWith('/l/')) {
			const target = parsed.searchParams.get('uddg');
			if (!target) return null;
			const targetUrl = new URL(target);
			return ['http:', 'https:'].includes(targetUrl.protocol) ? targetUrl.toString() : null;
		}
		return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : null;
	} catch {
		return null;
	}
}

interface TavilyApiResultItem {
	title?: unknown;
	url?: unknown;
	content?: unknown;
}

interface TavilyApiResponse {
	answer?: unknown;
	results?: TavilyApiResultItem[];
	detail?: { error?: string } | string;
	error?: string;
}

/**
 * Query Tavily Search API (`POST https://api.tavily.com/search`).
 * Requires a Tavily API key (free tier: 1,000 searches/month at tavily.com).
 */
export async function searchWithTavily(
	query: string,
	apiKey: string,
	maxResults = DEFAULT_MAX_RESULTS
): Promise<WebSearchBackendResult> {
	const trimmedQuery = query.trim();
	if (!trimmedQuery) {
		throw new Error('Search query cannot be empty.');
	}
	const trimmedKey = apiKey.trim();
	if (!trimmedKey) {
		throw new Error('Tavily API key is not configured. Set it under Settings -> Features -> Web search.');
	}

	const limit = Math.min(Math.max(Math.floor(maxResults), 1), 10);
	const response = await requestUrlWithRetry({
		url: TAVILY_SEARCH_URL,
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${trimmedKey}`,
		},
		body: JSON.stringify({
			api_key: trimmedKey,
			query: trimmedQuery,
			search_depth: 'basic',
			include_answer: true,
			max_results: limit,
		}),
		throw: false,
	});

	if (response.status === 401 || response.status === 403) {
		throw new Error(`Tavily authentication failed (HTTP ${response.status}). Check your Tavily API key.`);
	}
	if (response.status === 429) {
		throw new Error('Tavily rate limit or monthly quota exceeded (HTTP 429).');
	}
	if (response.status < 200 || response.status >= 300) {
		let detail = '';
		try {
			const errBody = response.json as TavilyApiResponse | undefined;
			if (typeof errBody?.detail === 'string') detail = errBody.detail;
			else if (errBody?.detail && typeof errBody.detail.error === 'string') detail = errBody.detail.error;
			else if (typeof errBody?.error === 'string') detail = errBody.error;
		} catch {
			// Fall back to plain response text below.
		}
		throw new Error(`Tavily search failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
	}

	let parsed: TavilyApiResponse;
	try {
		parsed = (response.json ?? JSON.parse(response.text || '{}')) as TavilyApiResponse;
	} catch (error) {
		throw new Error(`Tavily returned invalid JSON: ${getRawErrorMessage(error)}`);
	}

	const citations: WebSearchCitation[] = [];
	if (Array.isArray(parsed.results)) {
		for (const item of parsed.results.slice(0, limit)) {
			const url = typeof item?.url === 'string' ? item.url.trim() : '';
			if (!url) continue;
			const title = typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : url;
			const snippet = typeof item?.content === 'string' ? item.content.replace(/\s+/g, ' ').trim() : '';
			citations.push({ title, url, snippet });
		}
	}

	const directAnswer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
	const sourcesBlock = formatCitationsBlock(citations);
	const originalAnswer = directAnswer || sourcesBlock || 'No web search results found.';
	const answer = directAnswer && sourcesBlock ? `${directAnswer}\n\nSources:\n${sourcesBlock}` : originalAnswer;

	return {
		query: trimmedQuery,
		engine: 'tavily',
		answer,
		originalAnswer,
		citations,
	};
}

/**
 * Parse organic search results from a DuckDuckGo HTML response (`html.duckduckgo.com/html/`).
 * Exported for unit testing.
 */
export function parseDuckDuckGoHtml(html: string, maxResults = DEFAULT_MAX_RESULTS): WebSearchCitation[] {
	const limit = Math.min(Math.max(Math.floor(maxResults), 1), 10);
	const citations: WebSearchCitation[] = [];
	const seenUrls = new Set<string>();

	// Split by result link anchors; each organic result block contains one `result__a`
	// followed optionally by a `result__snippet` before the next `result__a`.
	const linkRegex = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
	const matches: Array<{ href: string; titleHtml: string; endIndex: number; startIndex: number }> = [];
	let match: RegExpExecArray | null;
	while ((match = linkRegex.exec(html)) !== null) {
		matches.push({
			href: match[1],
			titleHtml: match[2],
			startIndex: match.index,
			endIndex: linkRegex.lastIndex,
		});
	}

	for (let i = 0; i < matches.length && citations.length < limit; i++) {
		const current = matches[i];
		const url = unwrapDuckDuckGoUrl(current.href);
		if (!url || seenUrls.has(url)) continue;

		const title = stripHtmlTags(current.titleHtml) || url;
		const nextStart = i + 1 < matches.length ? matches[i + 1].startIndex : html.length;
		const blockAfterLink = html.slice(current.endIndex, Math.min(nextStart, current.endIndex + 2500));
		const snippetMatch =
			/<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(
				blockAfterLink
			);
		const snippet = snippetMatch ? stripHtmlTags(snippetMatch[1]) : '';

		seenUrls.add(url);
		citations.push({ title, url, snippet });
	}

	return citations;
}

function isDuckDuckGoBotChallenge(status: number, html: string): boolean {
	if (status === 202 || status === 403 || status === 429) return true;
	const lower = html.toLowerCase();
	return (
		lower.includes('anomaly-modal') ||
		lower.includes('challenge-form') ||
		lower.includes('bots use duckduckgo too') ||
		lower.includes('please complete the following challenge')
	);
}

/**
 * Query DuckDuckGo HTML endpoint (`https://html.duckduckgo.com/html/`).
 * Free and requires no API key, though occasional bot-challenge rate limits can occur.
 */
export async function searchWithDuckDuckGo(
	query: string,
	maxResults = DEFAULT_MAX_RESULTS
): Promise<WebSearchBackendResult> {
	const trimmedQuery = query.trim();
	if (!trimmedQuery) {
		throw new Error('Search query cannot be empty.');
	}

	const response = await requestUrlWithRetry({
		url: DUCKDUCKGO_HTML_URL,
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			'User-Agent':
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			Accept: 'text/html,application/xhtml+xml',
			'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
		},
		body: `q=${encodeURIComponent(trimmedQuery)}&kl=`,
		throw: false,
	});

	const html = response.text || '';
	if (isDuckDuckGoBotChallenge(response.status, html)) {
		throw new Error(
			'DuckDuckGo temporarily rate-limited or challenged this request (anti-bot gate). Retry later or switch Web Search engine to Tavily.'
		);
	}
	if (response.status < 200 || response.status >= 300) {
		throw new Error(`DuckDuckGo search failed (HTTP ${response.status}).`);
	}

	const citations = parseDuckDuckGoHtml(html, maxResults);
	const formatted = formatCitationsBlock(citations);
	const answer = formatted || 'No web search results found on DuckDuckGo.';

	return {
		query: trimmedQuery,
		engine: 'duckduckgo',
		answer,
		originalAnswer: answer,
		citations,
	};
}
