/**
 * Markdown-aware chunker for the local RAG engine.
 *
 * Splits a note by ATX headings (# .. ######) and paragraphs into overlapping
 * chunks sized roughly 600-900 characters with ~100 characters of overlap.
 * Headings inside fenced code blocks are ignored so code samples stay intact.
 */

export interface RagChunk {
	filePath: string;
	heading: string;
	chunkIndex: number;
	text: string;
	contentHash: string;
}

export interface ChunkOptions {
	/** Hard upper bound for a chunk's length in characters. Defaults to 900. */
	maxChars?: number;
	/** Soft minimum used to merge a tiny trailing chunk with its predecessor. Defaults to 600. */
	minChars?: number;
	/** Number of trailing characters carried into the next chunk. Defaults to 100. */
	overlapChars?: number;
}

export const DEFAULT_MAX_CHUNK_CHARS = 900;
export const DEFAULT_MIN_CHUNK_CHARS = 600;
export const DEFAULT_CHUNK_OVERLAP_CHARS = 100;

/**
 * Stable, synchronous, non-cryptographic content hash (cyrb53-style 53-bit
 * hash rendered as hex). Used for change detection only, never for security.
 */
export function hashContent(text: string): string {
	let h1 = 0xdeadbeef ^ text.length;
	let h2 = 0x41c6ce57 ^ text.length;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	const value = 4294967296 * (2097151 & h2) + (h1 >>> 0);
	return value.toString(16);
}

interface Section {
	heading: string;
	body: string;
}

const FENCE_RE = /^\s*(```|~~~)/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

function normalizeContent(content: string): string {
	return content.replace(/\r\n?/g, '\n');
}

function splitSections(content: string): Section[] {
	const lines = content.split('\n');
	const sections: Section[] = [];
	let heading = '';
	let bodyLines: string[] = [];
	let inFence = false;
	let fenceMarker = '';

	const flush = (): void => {
		sections.push({ heading, body: bodyLines.join('\n') });
		bodyLines = [];
	};

	for (const line of lines) {
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!inFence) {
				inFence = true;
				fenceMarker = marker;
			} else if (marker === fenceMarker) {
				inFence = false;
				fenceMarker = '';
			}
			bodyLines.push(line);
			continue;
		}

		if (!inFence) {
			const headingMatch = HEADING_RE.exec(line);
			if (headingMatch) {
				flush();
				heading = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
				continue;
			}
		}
		bodyLines.push(line);
	}
	flush();
	return sections;
}

/** Split an oversized paragraph into pieces no longer than `maxPiece` characters. */
function splitOversizedText(text: string, maxPiece: number): string[] {
	if (text.length <= maxPiece) {
		return [text];
	}
	const pieces: string[] = [];
	let start = 0;
	while (start < text.length) {
		const hardEnd = Math.min(start + maxPiece, text.length);
		let end = hardEnd;
		if (hardEnd < text.length) {
			const minBreak = start + Math.floor(maxPiece * 0.5);
			let breakAt = -1;
			// Prefer a newline, then sentence-ending punctuation, then whitespace.
			for (let i = hardEnd; i > minBreak; i--) {
				if (text.charAt(i) === '\n') {
					breakAt = i;
					break;
				}
			}
			if (breakAt < 0) {
				for (let i = hardEnd; i > minBreak; i--) {
					const ch = text.charAt(i - 1);
					if (
						ch === '。' ||
						ch === '！' ||
						ch === '？' ||
						ch === '.' ||
						ch === '!' ||
						ch === '?' ||
						ch === '；' ||
						ch === ';'
					) {
						breakAt = i;
						break;
					}
				}
			}
			if (breakAt < 0) {
				for (let i = hardEnd; i > minBreak; i--) {
					if (/\s/.test(text.charAt(i - 1))) {
						breakAt = i;
						break;
					}
				}
			}
			if (breakAt > start) {
				end = breakAt;
			}
		}
		const piece = text.slice(start, end).trim();
		if (piece.length > 0) {
			pieces.push(piece);
		}
		if (end >= text.length) {
			break;
		}
		start = end;
		while (start < text.length && /\s/.test(text.charAt(start))) {
			start++;
		}
	}
	return pieces;
}

/** Take up to `maxTail` characters from the end of `text`, preferring a word boundary. */
function overlapTail(text: string, maxTail: number): string {
	if (maxTail <= 0 || text.length === 0) {
		return '';
	}
	if (text.length <= maxTail) {
		return text.trim();
	}
	let tail = text.slice(text.length - maxTail);
	// Advance past a partial leading word when the text is whitespace-delimited.
	const firstWhitespace = tail.search(/\s/);
	if (firstWhitespace > 0 && firstWhitespace < tail.length - 1) {
		const candidate = tail.slice(firstWhitespace + 1).trim();
		if (candidate.length > 0) {
			tail = candidate;
		}
	}
	return tail.trim();
}

/** Chunk a section body into overlapping strings, each at most `maxChars` long. */
function chunkSectionBody(body: string, maxChars: number, minChars: number, overlapChars: number): string[] {
	const trimmedBody = body.trim();
	if (trimmedBody.length === 0) {
		return [];
	}

	const paragraphBlocks = trimmedBody
		.split(/\n\s*\n+/)
		.map((p) => p.trim())
		.filter((p) => p.length > 0);

	const maxPiece = Math.max(1, maxChars - overlapChars);
	const pieces: string[] = [];
	for (const block of paragraphBlocks) {
		for (const piece of splitOversizedText(block, maxPiece)) {
			pieces.push(piece);
		}
	}

	const chunks: string[] = [];
	let buffer = '';
	for (const piece of pieces) {
		if (buffer.length === 0) {
			buffer = piece;
			continue;
		}
		const candidate = `${buffer}\n\n${piece}`;
		if (candidate.length <= maxChars) {
			buffer = candidate;
			continue;
		}
		chunks.push(buffer);
		const availableOverlap = Math.max(0, Math.min(overlapChars, maxChars - piece.length - 2));
		const tail = overlapTail(buffer, availableOverlap);
		buffer = tail.length > 0 ? `${tail}\n\n${piece}` : piece;
		if (buffer.length > maxChars) {
			buffer = buffer.slice(buffer.length - maxChars);
		}
	}
	if (buffer.length > 0) {
		chunks.push(buffer);
	}

	// Fold a tiny trailing chunk into its predecessor when it still fits.
	if (chunks.length > 1) {
		const last = chunks[chunks.length - 1];
		const previous = chunks[chunks.length - 2];
		if (last.length < minChars && previous.length + 2 + last.length <= maxChars) {
			chunks[chunks.length - 2] = `${previous}\n\n${last}`;
			chunks.pop();
		}
	}
	return chunks;
}

/**
 * Chunk a markdown document into overlapping chunks with heading/position
 * metadata. `contentHash` is the hash of the full file content (shared by all
 * chunks of the file) so unchanged files can be skipped during indexing.
 */
export function chunkMarkdown(filePath: string, content: string, options: ChunkOptions = {}): RagChunk[] {
	const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHUNK_CHARS);
	const minChars = Math.min(maxChars, Math.max(0, options.minChars ?? DEFAULT_MIN_CHUNK_CHARS));
	const overlapChars = Math.max(0, Math.min(options.overlapChars ?? DEFAULT_CHUNK_OVERLAP_CHARS, maxChars - 1));

	const normalized = normalizeContent(content);
	const contentHash = hashContent(content);
	const sections = splitSections(normalized);

	const chunks: RagChunk[] = [];
	for (const section of sections) {
		const sectionChunks = chunkSectionBody(section.body, maxChars, minChars, overlapChars);
		for (const text of sectionChunks) {
			chunks.push({
				filePath,
				heading: section.heading,
				chunkIndex: chunks.length,
				text,
				contentHash,
			});
		}
	}
	return chunks;
}
