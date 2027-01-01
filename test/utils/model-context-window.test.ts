import { describe, expect, it } from 'vitest';
import {
	extractContextWindowFromCatalogEntry,
	inferKnownFamilyContextWindow,
	resolveCatalogContextWindow,
} from '../../src/utils/model-context-window';

describe('model-context-window', () => {
	describe('extractContextWindowFromCatalogEntry', () => {
		it('reads common top-level and nested limit fields', () => {
			expect(extractContextWindowFromCatalogEntry({ id: 'm', context_length: 262_144 })).toBe(262_144);
			expect(extractContextWindowFromCatalogEntry({ id: 'm', context_window: 200_000 })).toBe(200_000);
			expect(extractContextWindowFromCatalogEntry({ id: 'm', max_input_tokens: 131_072 })).toBe(131_072);
			expect(extractContextWindowFromCatalogEntry({ id: 'm', max_model_len: 65_536 })).toBe(65_536);
			expect(extractContextWindowFromCatalogEntry({ id: 'm', limit: { context: 400_000 } })).toBe(400_000);
			expect(extractContextWindowFromCatalogEntry({ id: 'm', limits: { max_input_tokens: 300_000 } })).toBe(300_000);
		});

		it('ignores missing, zero, negative, or implausibly small values', () => {
			expect(extractContextWindowFromCatalogEntry(null)).toBeUndefined();
			expect(extractContextWindowFromCatalogEntry({ id: 'm' })).toBeUndefined();
			expect(extractContextWindowFromCatalogEntry({ id: 'm', context_length: 0 })).toBeUndefined();
			expect(extractContextWindowFromCatalogEntry({ id: 'm', context_length: 512 })).toBeUndefined();
			expect(extractContextWindowFromCatalogEntry({ id: 'm', context_length: -10000 })).toBeUndefined();
			expect(extractContextWindowFromCatalogEntry({ id: 'm', context_length: '200000' })).toBeUndefined();
		});
	});

	describe('inferKnownFamilyContextWindow', () => {
		it('infers repo-verified families with or without provider prefix', () => {
			expect(inferKnownFamilyContextWindow('gpt-5.6-luna')).toBe(922_000);
			expect(inferKnownFamilyContextWindow('openai/gpt-6-luna')).toBe(922_000);
			expect(inferKnownFamilyContextWindow('gpt-6.2-sol')).toBe(922_000);
			expect(inferKnownFamilyContextWindow('claude-haiku-5-5')).toBe(200_000);
			expect(inferKnownFamilyContextWindow('anthropic/claude-sonnet-4-5')).toBe(200_000);
			expect(inferKnownFamilyContextWindow('gemini-2.5-pro')).toBe(1_000_000);
			expect(inferKnownFamilyContextWindow('google/gemini-3-flash')).toBe(1_000_000);
		});

		it('returns undefined for unverified model families instead of guessing', () => {
			expect(inferKnownFamilyContextWindow('deepseek-v4.1-flash')).toBeUndefined();
			expect(inferKnownFamilyContextWindow('qwen3.8-max')).toBeUndefined();
			expect(inferKnownFamilyContextWindow('kimi-k3')).toBeUndefined();
			expect(inferKnownFamilyContextWindow('')).toBeUndefined();
		});
	});

	describe('resolveCatalogContextWindow', () => {
		it('prefers endpoint metadata over curated and family fallbacks', () => {
			expect(resolveCatalogContextWindow({ id: 'gpt-5.6-luna', context_length: 500_000 }, 922_000)).toBe(500_000);
			expect(resolveCatalogContextWindow({ id: 'custom-model' }, 256_000)).toBe(256_000);
			expect(resolveCatalogContextWindow({ id: 'gpt-6-luna' })).toBe(922_000);
			expect(resolveCatalogContextWindow({ id: 'deepseek-v4.1-flash' })).toBeUndefined();
		});
	});
});
