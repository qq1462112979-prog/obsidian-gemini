import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	parseDuckDuckGoHtml,
	resolveWebSearchEngine,
	searchWithDuckDuckGo,
	searchWithTavily,
} from '../../src/services/web-search-backends';
import { GoogleSearchTool } from '../../src/tools/google-search-tool';
import { WebFetchTool } from '../../src/tools/web-fetch-tool';
import type { ToolExecutionContext } from '../../src/tools/types';
import { featureStatus } from '../../src/api/provider-status';
import { buildPlugin } from '../ui/settings/fixtures';

vi.mock('../../src/utils/proxy-fetch', () => ({
	requestUrlWithRetry: vi.fn(),
}));

import { requestUrlWithRetry } from '../../src/utils/proxy-fetch';

const mockedRequestUrlWithRetry = requestUrlWithRetry as unknown as Mock;

beforeEach(() => {
	mockedRequestUrlWithRetry.mockReset();
});

describe('resolveWebSearchEngine', () => {
	it('falls back to gemini or none for legacy settings without webSearchEngine', () => {
		expect(resolveWebSearchEngine({ features: { webSearch: { provider: 'gemini' } } })).toBe('gemini');
		expect(resolveWebSearchEngine({ features: { webSearch: { provider: 'none' } } })).toBe('none');
		expect(resolveWebSearchEngine(undefined)).toBe('gemini');
	});

	it('honors explicit webSearchEngine choices', () => {
		expect(resolveWebSearchEngine({ webSearchEngine: 'tavily' })).toBe('tavily');
		expect(resolveWebSearchEngine({ webSearchEngine: 'duckduckgo' })).toBe('duckduckgo');
		expect(resolveWebSearchEngine({ webSearchEngine: 'none' })).toBe('none');
	});
});

describe('searchWithTavily', () => {
	it('returns Tavily answer and normalized citations', async () => {
		mockedRequestUrlWithRetry.mockResolvedValueOnce({
			status: 200,
			json: {
				answer: 'Obsidian 1.12 is the latest release.',
				results: [
					{
						title: 'Obsidian Changelog',
						url: 'https://obsidian.md/changelog/',
						content: 'Release notes for Obsidian.',
					},
					{
						title: 'GitHub Releases',
						url: 'https://github.com/obsidianmd/obsidian-releases/releases',
						content: 'Download the latest installer.',
					},
				],
			},
			text: '',
		});

		const result = await searchWithTavily('Obsidian latest version', 'tvly-test-key', 5);
		expect(result.engine).toBe('tavily');
		expect(result.citations).toHaveLength(2);
		expect(result.citations[0]).toEqual({
			title: 'Obsidian Changelog',
			url: 'https://obsidian.md/changelog/',
			snippet: 'Release notes for Obsidian.',
		});
		expect(result.answer).toContain('Obsidian 1.12 is the latest release.');
		expect(result.answer).toContain('https://obsidian.md/changelog/');

		const call = mockedRequestUrlWithRetry.mock.calls[0][0] as { url: string; method: string; body: string };
		expect(call.url).toBe('https://api.tavily.com/search');
		expect(call.method).toBe('POST');
		expect(JSON.parse(call.body)).toMatchObject({
			api_key: 'tvly-test-key',
			query: 'Obsidian latest version',
			include_answer: true,
			max_results: 5,
		});
	});

	it('throws actionable errors on missing key, 401, and 429', async () => {
		await expect(searchWithTavily('test', '')).rejects.toThrow(/Tavily API key is not configured/);

		mockedRequestUrlWithRetry.mockResolvedValueOnce({ status: 401, json: { error: 'bad key' }, text: '' });
		await expect(searchWithTavily('test', 'bad')).rejects.toThrow(/authentication failed/i);

		mockedRequestUrlWithRetry.mockResolvedValueOnce({ status: 429, json: {}, text: '' });
		await expect(searchWithTavily('test', 'tvly-key')).rejects.toThrow(/429/);
	});
});

describe('DuckDuckGo HTML search', () => {
	const SAMPLE_HTML = `
		<html><body>
			<div class="result">
				<a class="result__a" href="//duckduckgo.com/y.js?ad_domain=spam.example">Sponsored Ad</a>
			</div>
			<div class="result">
				<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fobsidian.md%2Fchangelog%2F&amp;rut=abc">Obsidian &amp; Changelog</a>
				<a class="result__snippet">Latest <b>stable</b> releases for Obsidian.</a>
			</div>
			<div class="result">
				<a class="result__a" href="https://github.com/obsidianmd/obsidian-releases">Obsidian Releases</a>
				<div class="result__snippet">Official GitHub release tracker.</div>
			</div>
		</body></html>
	`;

	it('parses organic results, unwraps uddg redirects, and skips ads', () => {
		const citations = parseDuckDuckGoHtml(SAMPLE_HTML, 5);
		expect(citations).toEqual([
			{
				title: 'Obsidian & Changelog',
				url: 'https://obsidian.md/changelog/',
				snippet: 'Latest stable releases for Obsidian.',
			},
			{
				title: 'Obsidian Releases',
				url: 'https://github.com/obsidianmd/obsidian-releases',
				snippet: 'Official GitHub release tracker.',
			},
		]);
	});

	it('surfaces a clear error when DuckDuckGo serves an anti-bot challenge', async () => {
		mockedRequestUrlWithRetry.mockResolvedValueOnce({
			status: 202,
			text: '<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>',
		});

		await expect(searchWithDuckDuckGo('test query')).rejects.toThrow(/anti-bot|rate-limited/i);
	});

	it('returns formatted citations on HTTP 200', async () => {
		mockedRequestUrlWithRetry.mockResolvedValueOnce({
			status: 200,
			text: SAMPLE_HTML,
		});

		const result = await searchWithDuckDuckGo('obsidian changelog');
		expect(result.engine).toBe('duckduckgo');
		expect(result.citations).toHaveLength(2);
		expect(result.answer).toContain('https://obsidian.md/changelog/');
	});
});

describe('GoogleSearchTool & WebFetchTool non-Gemini routing', () => {
	function makeContext(overrides: Record<string, unknown>): ToolExecutionContext {
		return {
			plugin: {
				apiKey: '',
				tavilyApiKey: '',
				settings: {
					features: { webSearch: { provider: 'none', model: '' } },
					webSearchEngine: 'duckduckgo',
				},
				logger: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
				...overrides,
			},
			session: {
				id: 's1',
				type: 'agent-session',
				context: { contextFiles: [], contextDepth: 2, enabledTools: [], requireConfirmation: [] },
			},
		} as unknown as ToolExecutionContext;
	}

	it('routes GoogleSearchTool to Tavily without needing a Gemini API key', async () => {
		mockedRequestUrlWithRetry.mockResolvedValueOnce({
			status: 200,
			json: {
				answer: 'Direct Tavily answer.',
				results: [{ title: 'Source A', url: 'https://example.com/a', content: 'Snippet A' }],
			},
			text: '',
		});

		const ctx = makeContext({
			tavilyApiKey: 'tvly-live-key',
			settings: { webSearchEngine: 'tavily', features: { webSearch: { provider: 'none', model: '' } } },
		});
		const result = await new GoogleSearchTool().execute({ query: 'automotive packaging' }, ctx);
		expect(result.success).toBe(true);
		expect((result.data as { engine: string; citations: unknown[] }).engine).toBe('tavily');
		expect((result.data as { citations: unknown[] }).citations).toHaveLength(1);
	});

	it('routes WebFetchTool to direct local Turndown Markdown without calling Gemini', async () => {
		mockedRequestUrlWithRetry.mockResolvedValueOnce({
			status: 200,
			text: '<html><head><title>SAE J1100</title><script>evil()</script></head><body><h1>Dimensions</h1><p>H-Point definition.</p></body></html>',
		});

		const ctx = makeContext({
			settings: { webSearchEngine: 'duckduckgo', features: { webSearch: { provider: 'none', model: '' } } },
		});
		const result = await new WebFetchTool().execute(
			{ url: 'https://example.com/j1100', query: 'extract H-point' },
			ctx
		);
		expect(result.success).toBe(true);
		const data = result.data as { directFetch: boolean; title: string; content: string };
		expect(data.directFetch).toBe(true);
		expect(data.title).toBe('SAE J1100');
		expect(data.content).toContain('# Dimensions');
		expect(data.content).toContain('H-Point definition.');
		expect(data.content).not.toContain('evil()');
	});

	it('computes featureStatus for Tavily and DuckDuckGo independently of Gemini credentials', () => {
		const ddgPlugin = buildPlugin({ webSearchEngine: 'duckduckgo' });
		expect(featureStatus(ddgPlugin, 'webSearch')).toBe('ok');

		const tavilyNoKey = buildPlugin({ webSearchEngine: 'tavily', tavilyApiKeySecretName: '' });
		expect(featureStatus(tavilyNoKey, 'webSearch')).toBe('unconfigured');

		const tavilyWithKey = buildPlugin({ webSearchEngine: 'tavily', tavilyApiKeySecretName: 'tavily-key' });
		expect(featureStatus(tavilyWithKey, 'webSearch')).toBe('ok');

		const offPlugin = buildPlugin({ webSearchEngine: 'none' });
		expect(featureStatus(offPlugin, 'webSearch')).toBe('off');
	});
});
