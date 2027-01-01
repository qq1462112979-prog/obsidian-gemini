/**
 * Pure filtering rules for Local RAG vault indexing.
 *
 * All rules here affect ONLY what enters the Local RAG search index — they
 * never restrict chat/agent file reading tools (`read_file`, etc.).
 */

import { normalizePath, type CachedMetadata } from 'obsidian';
import {
	DEFAULT_RAG_EXCLUDE_PATTERNS,
	DEFAULT_RAG_MAX_FILE_SIZE_KB,
	type RagIndexingSettings,
} from '../../types/settings';
import { isPathInFolder } from '../../utils/file-utils';

export interface RagPathFilterContext {
	configDir?: string;
	historyFolder?: string;
	ragIndexing: Pick<RagIndexingSettings, 'excludeFolders' | 'includeFolders' | 'excludePatterns'>;
}

export interface RagMetadataSummary {
	ragDisabled: boolean;
	tags: string[];
}

/** Normalize a tag for case-insensitive comparison without leading `#`. */
export function normalizeRagTag(raw: string): string {
	return raw.trim().replace(/^#+/, '').toLowerCase();
}

/**
 * Compile a user-supplied glob or suffix pattern into a case-insensitive RegExp.
 * Supports `*` (any chars except `/`), `**` (any path segments), `?` (single char).
 */
function globToRegExp(pattern: string): RegExp {
	let regex = '^';
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === '*') {
			if (pattern[i + 1] === '*') {
				// Collapse optional trailing slash after `**` so `**/foo` also matches root `foo`
				if (pattern[i + 2] === '/') {
					regex += '(?:.*/)?';
					i += 2;
				} else {
					regex += '.*';
					i += 1;
				}
			} else {
				regex += '[^/]*';
			}
		} else if (ch === '?') {
			regex += '[^/]';
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += '$';
	return new RegExp(regex, 'i');
}

/**
 * Match a vault-relative file path against a user pattern:
 * - Leading `.` (e.g. `.univer.md`) matches as a case-insensitive suffix.
 * - Patterns without `/` (e.g. `*.univer.md`, `DRAFT-*.md`) match the file's
 *   basename (or full path), so users don't need to prepend `** /`.
 * - Patterns containing `/` match against the full normalized path.
 */
export function matchesRagPattern(filePath: string, rawPattern: string): boolean {
	const pattern = rawPattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
	if (!pattern) return false;

	const normalizedPath = filePath.replace(/\\/g, '/');
	const lowerPath = normalizedPath.toLowerCase();

	if (pattern.startsWith('.') && !pattern.includes('*') && !pattern.includes('?') && !pattern.includes('/')) {
		return lowerPath.endsWith(pattern.toLowerCase());
	}

	const re = globToRegExp(pattern);
	if (!pattern.includes('/')) {
		const slash = normalizedPath.lastIndexOf('/');
		const basename = slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath;
		return re.test(basename) || re.test(normalizedPath);
	}
	return re.test(normalizedPath);
}

/**
 * Evaluate path-level eligibility for Local RAG indexing:
 * 1. Must be a `.md` file.
 * 2. System folders (`configDir`, `historyFolder`) are always excluded.
 * 3. `excludeFolders` and `excludePatterns` always take priority over whitelist.
 * 4. If `includeFolders` is non-empty, the path must reside in at least one listed folder.
 */
export function isRagPathEligible(filePath: string, ctx: RagPathFilterContext): boolean {
	const lowerPath = filePath.toLowerCase();
	if (!lowerPath.endsWith('.md')) return false;

	if (ctx.configDir && isPathInFolder(filePath, ctx.configDir)) return false;
	if (ctx.historyFolder && isPathInFolder(filePath, normalizePath(ctx.historyFolder))) return false;

	const excludeFolders = ctx.ragIndexing.excludeFolders ?? [];
	for (const folder of excludeFolders) {
		const trimmed = folder.trim();
		if (trimmed && isPathInFolder(filePath, normalizePath(trimmed))) return false;
	}

	const excludePatterns = ctx.ragIndexing.excludePatterns ?? DEFAULT_RAG_EXCLUDE_PATTERNS;
	for (const pattern of excludePatterns) {
		if (matchesRagPattern(filePath, pattern)) return false;
	}

	const includeFolders = (ctx.ragIndexing.includeFolders ?? []).map((f) => f.trim()).filter((f) => f.length > 0);
	if (includeFolders.length > 0) {
		const matched = includeFolders.some((folder) => isPathInFolder(filePath, normalizePath(folder)));
		if (!matched) return false;
	}

	return true;
}

/** Extract normalized tags and frontmatter RAG opt-out flags from Obsidian's metadata cache. */
export function extractRagMetadata(cache: CachedMetadata | null | undefined): RagMetadataSummary {
	if (!cache) return { ragDisabled: false, tags: [] };

	const fm: Record<string, unknown> | undefined = cache.frontmatter;
	let ragDisabled = false;
	if (fm) {
		const ragVal = fm.rag;
		if (ragVal === false || (typeof ragVal === 'string' && ragVal.trim().toLowerCase() === 'false')) {
			ragDisabled = true;
		}
		const excludeFlag = fm.exclude_from_rag ?? fm['rag-exclude'];
		if (excludeFlag === true || (typeof excludeFlag === 'string' && excludeFlag.trim().toLowerCase() === 'true')) {
			ragDisabled = true;
		}
	}

	const tagSet = new Set<string>();
	if (Array.isArray(cache.tags)) {
		for (const entry of cache.tags) {
			if (typeof entry?.tag === 'string') {
				const norm = normalizeRagTag(entry.tag);
				if (norm) tagSet.add(norm);
			}
		}
	}

	const fmTagsRaw = fm?.tags ?? fm?.tag;
	if (Array.isArray(fmTagsRaw)) {
		for (const item of fmTagsRaw) {
			if (typeof item === 'string') {
				const norm = normalizeRagTag(item);
				if (norm) tagSet.add(norm);
			}
		}
	} else if (typeof fmTagsRaw === 'string') {
		for (const part of fmTagsRaw.split(/[,\s]+/)) {
			const norm = normalizeRagTag(part);
			if (norm) tagSet.add(norm);
		}
	}

	return { ragDisabled, tags: Array.from(tagSet) };
}

/**
 * Evaluate Obsidian metadata eligibility (frontmatter `rag: false` opt-out and
 * `excludeTags`). Excluding `#archive` also excludes nested subtags like
 * `#archive/2025`.
 */
export function isRagMetadataEligible(
	cache: CachedMetadata | null | undefined,
	excludeTags: readonly string[] | undefined
): boolean {
	const meta = extractRagMetadata(cache);
	if (meta.ragDisabled) return false;

	const normalizedExcludes = (excludeTags ?? []).map(normalizeRagTag).filter((t) => t.length > 0);
	if (normalizedExcludes.length === 0 || meta.tags.length === 0) return true;

	for (const fileTag of meta.tags) {
		for (const excluded of normalizedExcludes) {
			if (fileTag === excluded || fileTag.startsWith(`${excluded}/`)) {
				return false;
			}
		}
	}
	return true;
}

/**
 * Resolve the maximum single-note character count from `maxFileSizeKB`.
 * `0` means unlimited (`Infinity`); missing/invalid values fall back to
 * `DEFAULT_RAG_MAX_FILE_SIZE_KB` (200 KB).
 */
export function resolveMaxIndexableChars(maxFileSizeKB: number | undefined): number {
	if (maxFileSizeKB === 0) return Number.POSITIVE_INFINITY;
	if (typeof maxFileSizeKB === 'number' && Number.isFinite(maxFileSizeKB) && maxFileSizeKB > 0) {
		return Math.floor(maxFileSizeKB * 1024);
	}
	return DEFAULT_RAG_MAX_FILE_SIZE_KB * 1024;
}
