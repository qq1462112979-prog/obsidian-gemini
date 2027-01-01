import type { Mock } from 'vitest';
import { requestUrl } from 'obsidian';
import { PROVIDER_IDS, PROVIDERS, providerSupports } from '../../src/api/providers/registry';
import { OpenCodeClient } from '../../src/api/providers/opencode/client';
import {
	DEFAULT_OPENCODE_BASE_URL,
	OPENCODE_GO_BASE_URL,
	OPENCODE_SESSION_HEADER,
	normalizeOpenCodeBaseUrl,
} from '../../src/api/providers/opencode/config';
import { OpenCodeModelsService } from '../../src/services/opencode-models-service';
import { streamingProxyFetch } from '../../src/utils/proxy-fetch';
import { ModelPickerModal, type ModelPickerOption } from '../../src/ui/components/model-picker-modal';

const { openaiCalls } = vi.hoisted(() => {
	const openaiCalls: { ctorOpts: any[] } = { ctorOpts: [] };
	return { openaiCalls };
});

vi.mock('openai', () => ({
	default: vi.fn().mockImplementation(function (this: any, opts: any) {
		openaiCalls.ctorOpts.push(opts);
		this.chat = { completions: { create: vi.fn() } };
		this.images = { generate: vi.fn() };
	}),
}));

const mockedRequestUrl = requestUrl as unknown as Mock;

const mockLogger = { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

function buildPlugin(overrides: Record<string, unknown> = {}) {
	return {
		logger: mockLogger,
		settings: {
			opencodeBaseUrl: DEFAULT_OPENCODE_BASE_URL,
			providerModelCache: undefined,
			userName: 'Tester',
			ragIndexing: { enabled: false },
		},
		opencodeApiKey: 'oc-test-key',
		saveData: vi.fn(async () => {}),
		...overrides,
	} as any;
}

describe('OpenCode provider', () => {
	it('is registered with the expected capabilities', () => {
		expect(PROVIDER_IDS).toContain('opencode');
		expect(PROVIDERS.opencode.labelKey).toBe('settings.general.providerOptionOpencode');
		for (const feature of ['chat', 'summary', 'completions', 'rewrite', 'imageGen', 'rag'] as const) {
			expect(providerSupports('opencode', feature), feature).toBe(true);
		}
		expect(providerSupports('opencode', 'webSearch')).toBe(false);
		expect(providerSupports('opencode', 'deepResearch')).toBe(false);
	});

	it('normalizes OpenCode Balance, Go, Zen, and full endpoint URLs', () => {
		expect(normalizeOpenCodeBaseUrl('')).toBe(DEFAULT_OPENCODE_BASE_URL);
		expect(normalizeOpenCodeBaseUrl(undefined)).toBe(DEFAULT_OPENCODE_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference')).toBe(DEFAULT_OPENCODE_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference/')).toBe(DEFAULT_OPENCODE_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference/go')).toBe(OPENCODE_GO_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference/go/')).toBe(OPENCODE_GO_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference/go/openai')).toBe(OPENCODE_GO_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference/go/openai/v1')).toBe(OPENCODE_GO_BASE_URL);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/inference/go/openai/v1/chat/completions')).toBe(
			OPENCODE_GO_BASE_URL
		);
		expect(normalizeOpenCodeBaseUrl('https://opencode.ai/zen')).toBe('https://opencode.ai/zen/v1');
		expect(normalizeOpenCodeBaseUrl('https://proxy.example.com/v1/chat/completions')).toBe(
			'https://proxy.example.com/v1'
		);
	});

	it('creates an OpenCode client with the session header and streaming proxy transport', () => {
		openaiCalls.ctorOpts.length = 0;

		new OpenCodeClient(
			{
				apiKey: 'oc-test-key',
				model: 'custom/model',
				sessionId: 'session-123',
			},
			undefined,
			buildPlugin()
		);

		expect(openaiCalls.ctorOpts).toHaveLength(1);
		expect(openaiCalls.ctorOpts[0]).toMatchObject({
			apiKey: 'oc-test-key',
			baseURL: DEFAULT_OPENCODE_BASE_URL,
			fetch: streamingProxyFetch,
			defaultHeaders: expect.objectContaining({
				[OPENCODE_SESSION_HEADER]: 'session-123',
			}),
		});
	});

	it('generates a session id header when none is supplied', () => {
		openaiCalls.ctorOpts.length = 0;

		new OpenCodeClient({ apiKey: 'oc-test-key', model: 'custom/model' }, undefined, buildPlugin());

		const headers = openaiCalls.ctorOpts[0].defaultHeaders as Record<string, string>;
		expect(headers[OPENCODE_SESSION_HEADER]).toMatch(/^gemini-scribe-/);
	});

	it('persists the discovered catalog in providerModelCache.opencode', async () => {
		mockedRequestUrl.mockReset();
		mockedRequestUrl.mockResolvedValue({
			status: 200,
			json: { data: [{ id: 'opencode/model-a' }, { id: 'opencode/model-b' }] },
		});
		const plugin = buildPlugin();
		const service = new OpenCodeModelsService(plugin);

		const models = await service.getModels();

		expect(models.map((m) => m.value)).toEqual(['opencode/model-a', 'opencode/model-b']);
		expect(models.every((m) => m.provider === 'opencode' && m.capabilitiesUnknown)).toBe(true);
		expect(plugin.settings.providerModelCache.opencode).toMatchObject({
			models: expect.arrayContaining([expect.objectContaining({ value: 'opencode/model-a', provider: 'opencode' })]),
			endpoint: expect.stringContaining(DEFAULT_OPENCODE_BASE_URL),
		});
		expect(typeof plugin.settings.providerModelCache.opencode.timestamp).toBe('number');
		expect(plugin.saveData).toHaveBeenCalledWith(plugin.settings);
	});

	it('refreshes persisted cache when its TTL has expired', async () => {
		mockedRequestUrl.mockReset();
		mockedRequestUrl.mockResolvedValue({
			status: 200,
			json: { data: [{ id: 'opencode/fresh-model' }] },
		});
		const plugin = buildPlugin();
		const service = new OpenCodeModelsService(plugin);
		// Seed first to capture the exact endpoint fingerprint, then backdate timestamp by 48h.
		await service.getModels();
		plugin.settings.providerModelCache.opencode.models = [
			{ value: 'opencode/stale-model', label: 'opencode/stale-model', provider: 'opencode', capabilitiesUnknown: true },
		];
		plugin.settings.providerModelCache.opencode.timestamp = Date.now() - 48 * 60 * 60 * 1000;

		const freshService = new OpenCodeModelsService(plugin);
		const models = await freshService.getModels(false);
		expect(models.map((m) => m.value)).toEqual(['opencode/fresh-model']);
	});

	it('offers a custom model id suggestion when the query matches no existing value', () => {
		const options: ModelPickerOption[] = [
			{ value: '', label: 'Default for this provider' },
			{ value: 'vendor/model-1', label: 'Vendor Model 1' },
		];
		const modal = new ModelPickerModal({} as never, options, vi.fn());

		const suggestions = modal.getSuggestions('  my-gateway/custom-id  ');

		expect(suggestions[suggestions.length - 1]?.item).toEqual({
			value: 'my-gateway/custom-id',
			label: 'Use custom model: my-gateway/custom-id',
		});
	});

	it('does not add a custom suggestion for an exact case-insensitive match or blank query', () => {
		const options: ModelPickerOption[] = [
			{ value: '', label: 'Default for this provider' },
			{ value: 'vendor/model-1', label: 'Vendor Model 1' },
		];
		const modal = new ModelPickerModal({} as never, options, vi.fn());

		expect(modal.getSuggestions('  VENDOR/MODEL-1  ').some((s) => s.item.value === 'VENDOR/MODEL-1')).toBe(false);
		expect(modal.getSuggestions('   ')).toEqual([]);
	});
});
