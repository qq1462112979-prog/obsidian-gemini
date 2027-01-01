import { describe, expect, it } from 'vitest';
import type { CachedMetadata } from 'obsidian';
import {
	extractRagMetadata,
	isRagMetadataEligible,
	isRagPathEligible,
	matchesRagPattern,
	normalizeRagTag,
	resolveMaxIndexableChars,
} from '../../src/services/local-rag/rag-filter';

describe('rag-filter', () => {
	describe('normalizeRagTag', () => {
		it('strips leading hashes, trims whitespace, and lowercases', () => {
			expect(normalizeRagTag('#Archive')).toBe('archive');
			expect(normalizeRagTag('  ##Clippings/Web  ')).toBe('clippings/web');
			expect(normalizeRagTag('draft')).toBe('draft');
		});
	});

	describe('matchesRagPattern', () => {
		it('matches basename globs, suffix shortcuts, and nested path globs case-insensitively', () => {
			expect(matchesRagPattern('00 收件箱/常用尺寸代码.univer.md', '*.univer.md')).toBe(true);
			expect(matchesRagPattern('00 收件箱/常用尺寸代码.UNIVER.MD', '.univer.md')).toBe(true);
			expect(matchesRagPattern('drawings/a.excalidraw.md', '*.excalidraw.md')).toBe(true);
			expect(matchesRagPattern('notes/DRAFT-01.md', 'draft-*.md')).toBe(true);
			expect(matchesRagPattern('drafts/sub/a.md', 'drafts/**')).toBe(true);
			expect(matchesRagPattern('a/temp/b.md', '**/temp/*.md')).toBe(true);
			expect(matchesRagPattern('temp/b.md', '**/temp/*.md')).toBe(true);
			expect(matchesRagPattern('notes/normal.md', '*.univer.md')).toBe(false);
		});
	});

	describe('isRagPathEligible', () => {
		const baseCtx = {
			configDir: '.obsidian',
			historyFolder: 'gemini-scribe',
			ragIndexing: {
				excludeFolders: ['00 收件箱'],
				includeFolders: [] as string[],
				excludePatterns: ['*.univer.md', '*.excalidraw.md', '*.canvas.md'],
			},
		};

		it('rejects non-md, system folders, excludeFolders, and excludePatterns', () => {
			expect(isRagPathEligible('docs/guide.pdf', baseCtx)).toBe(false);
			expect(isRagPathEligible('.obsidian/plugins/a.md', baseCtx)).toBe(false);
			expect(isRagPathEligible('gemini-scribe/history.md', baseCtx)).toBe(false);
			expect(isRagPathEligible('00 收件箱/note.md', baseCtx)).toBe(false);
			expect(isRagPathEligible('docs/sheet.univer.md', baseCtx)).toBe(false);
			expect(isRagPathEligible('docs/guide.md', baseCtx)).toBe(true);
		});

		it('enforces whitelist includeFolders while keeping exclusions higher priority', () => {
			const ctx = {
				...baseCtx,
				ragIndexing: {
					excludeFolders: ['10 知识库/归档'],
					includeFolders: ['10 知识库', '20 专题'],
					excludePatterns: ['*.univer.md'],
				},
			};

			expect(isRagPathEligible('10 知识库/总布置.md', ctx)).toBe(true);
			expect(isRagPathEligible('20 专题/配平.md', ctx)).toBe(true);
			expect(isRagPathEligible('30 杂项/草稿.md', ctx)).toBe(false);
			// Exclusions win over whitelist
			expect(isRagPathEligible('10 知识库/归档/旧版.md', ctx)).toBe(false);
			expect(isRagPathEligible('10 知识库/数据.univer.md', ctx)).toBe(false);
		});
	});

	describe('extractRagMetadata & isRagMetadataEligible', () => {
		it('honors frontmatter rag: false and exclude_from_rag: true', () => {
			expect(isRagMetadataEligible({ frontmatter: { rag: false } }, [])).toBe(false);
			expect(isRagMetadataEligible({ frontmatter: { rag: 'false' } }, [])).toBe(false);
			expect(isRagMetadataEligible({ frontmatter: { exclude_from_rag: true } }, [])).toBe(
				false
			);
			expect(isRagMetadataEligible({ frontmatter: { rag: true } }, [])).toBe(true);
		});

		it('matches frontmatter tags, inline tags, and nested subtags', () => {
			const cache = {
				tags: [{ tag: '#Archive/2026' }],
				frontmatter: { tags: ['Ship', 'clippings'] },
			} as unknown as CachedMetadata;

			expect(extractRagMetadata(cache).tags).toEqual(['archive/2026', 'ship', 'clippings']);
			expect(isRagMetadataEligible(cache, ['#archive'])).toBe(false);
			expect(isRagMetadataEligible(cache, ['Clippings'])).toBe(false);
			expect(isRagMetadataEligible(cache, ['#private'])).toBe(true);
			expect(isRagMetadataEligible(null, ['#archive'])).toBe(true);
		});
	});

	describe('resolveMaxIndexableChars', () => {
		it('treats 0 as unlimited, positive KB as KB*1024, and undefined as default 200 KB', () => {
			expect(resolveMaxIndexableChars(0)).toBe(Number.POSITIVE_INFINITY);
			expect(resolveMaxIndexableChars(50)).toBe(50 * 1024);
			expect(resolveMaxIndexableChars(undefined)).toBe(200 * 1024);
		});
	});
});
