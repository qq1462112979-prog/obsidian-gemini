/**
 * Soft length guard and optional 1-based line slicing for text-reading tools
 * (`read_file`, `activate_skill` resource reads). Keeps single tool responses
 * from overflowing the model context window while allowing progressive
 * line-range reads when the full file is needed.
 */

export const DEFAULT_MAX_TEXT_READ_CHARS = 40_000;

export interface TextReadGuardOptions {
	startLine?: number;
	endLine?: number;
	maxChars?: number;
	/** Tool-specific hint appended when output is truncated. */
	continuationHint?: string;
}

export interface TextReadSliceResult {
	content: string;
	/** True when caller requested an explicit line range. */
	sliced: boolean;
	/** True when output was shortened by the character cap. */
	truncated: boolean;
	totalChars: number;
	totalLines: number;
	returnedStartLine: number;
	returnedEndLine: number;
	truncationNotice?: string;
}

function normalizePositiveInt(value: number | undefined): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
	const rounded = Math.floor(value);
	return rounded >= 1 ? rounded : 1;
}

/**
 * Slice a text payload by optional 1-based inclusive line bounds and enforce a
 * character ceiling (`DEFAULT_MAX_TEXT_READ_CHARS`).
 *
 * When neither `startLine` nor `endLine` is specified and `content.length <= maxChars`,
 * returns `sliced: false, truncated: false` with the untouched `content` so callers
 * can preserve their exact default response shape.
 */
export function sliceTextForToolRead(content: string, options: TextReadGuardOptions = {}): TextReadSliceResult {
	const maxChars =
		typeof options.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars > 0
			? Math.floor(options.maxChars)
			: DEFAULT_MAX_TEXT_READ_CHARS;

	const hasExplicitRange = options.startLine !== undefined || options.endLine !== undefined;
	const totalChars = content.length;

	if (!hasExplicitRange && totalChars <= maxChars) {
		const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
		return {
			content,
			sliced: false,
			truncated: false,
			totalChars,
			totalLines,
			returnedStartLine: totalLines > 0 ? 1 : 0,
			returnedEndLine: totalLines,
		};
	}

	const lines = content.length === 0 ? [] : content.split(/\r?\n/);
	const totalLines = lines.length;

	if (totalLines === 0) {
		return {
			content: '',
			sliced: hasExplicitRange,
			truncated: false,
			totalChars: 0,
			totalLines: 0,
			returnedStartLine: 0,
			returnedEndLine: 0,
		};
	}

	const requestedStart = Math.min(normalizePositiveInt(options.startLine) ?? 1, totalLines);
	const requestedEndRaw = normalizePositiveInt(options.endLine) ?? totalLines;
	const requestedEnd = Math.min(Math.max(requestedEndRaw, requestedStart), totalLines);

	const selectedLines = lines.slice(requestedStart - 1, requestedEnd);
	const joined = selectedLines.join('\n');

	if (joined.length <= maxChars) {
		return {
			content: joined,
			sliced: hasExplicitRange,
			truncated: false,
			totalChars,
			totalLines,
			returnedStartLine: requestedStart,
			returnedEndLine: requestedEnd,
		};
	}

	// Enforce maxChars, preferring a clean line boundary when possible.
	const keptLines: string[] = [];
	let accLen = 0;
	for (let i = 0; i < selectedLines.length; i++) {
		const line = selectedLines[i];
		const addition = i === 0 ? line.length : line.length + 1;
		if (accLen + addition > maxChars) {
			if (keptLines.length === 0) {
				// Single giant line (e.g. minified JSON / .univer.md dump) — hard-cap by chars.
				keptLines.push(line.slice(0, maxChars));
			}
			break;
		}
		keptLines.push(line);
		accLen += addition;
	}

	const returnedStartLine = requestedStart;
	const returnedEndLine = requestedStart + keptLines.length - 1;
	const outContent = keptLines.join('\n');
	const nextLine = Math.min(returnedEndLine + 1, totalLines);
	const hint =
		options.continuationHint ??
		`Re-read with startLine=${nextLine} and endLine to inspect further lines, or use search_file_contents to locate specific terms.`;

	return {
		content: outContent,
		sliced: hasExplicitRange,
		truncated: true,
		totalChars,
		totalLines,
		returnedStartLine,
		returnedEndLine,
		truncationNotice: `Output truncated at ${outContent.length.toLocaleString()} of ${totalChars.toLocaleString()} chars (showing lines ${returnedStartLine}-${returnedEndLine} of ${totalLines}). ${hint}`,
	};
}
