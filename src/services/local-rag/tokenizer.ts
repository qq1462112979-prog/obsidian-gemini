/**
 * Bilingual (English + CJK) tokenizer shared by the local BM25 index and the
 * hybrid engine.
 *
 * English/Latin words are lowercased and split on punctuation/whitespace.
 * Chinese/CJK runs are emitted as both unigrams and bigrams, which lets
 * technical phrases such as "总布置", "纵倾调整" and "船体配平" match
 * accurately without a dictionary-based segmenter.
 */

/** Whether a code unit is a CJK ideograph/kana/Hangul character. */
function isCjkChar(code: number): boolean {
	return (
		(code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
		(code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
		(code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
		(code >= 0x3040 && code <= 0x30ff) || // Hiragana + Katakana
		(code >= 0xac00 && code <= 0xd7af) // Hangul Syllables
	);
}

/** Whether a lowercased code unit belongs to a word token (Latin/Greek/Cyrillic/digits). */
function isWordChar(code: number): boolean {
	return (
		(code >= 0x30 && code <= 0x39) || // 0-9
		(code >= 0x61 && code <= 0x7a) || // a-z
		(code >= 0x00c0 && code <= 0x024f) || // Latin-1 Supplement + Extended
		(code >= 0x0370 && code <= 0x04ff) // Greek + Cyrillic
	);
}

/**
 * Tokenize mixed English/CJK text into an ordered token list.
 *
 * - English words are lowercased, punctuation is stripped, and hyphenated /
 *   underscored terms split into separate tokens (e.g. `bge-m3` -> `bge`, `m3`).
 * - Each contiguous CJK run yields all single-character tokens followed by all
 *   adjacent two-character tokens (bigrams).
 */
export function tokenize(text: string): string[] {
	const tokens: string[] = [];
	if (!text) {
		return tokens;
	}

	const lower = text.toLowerCase();
	let word = '';
	let cjkRun = '';

	const flushWord = (): void => {
		if (word.length > 0) {
			tokens.push(word);
			word = '';
		}
	};

	const flushCjk = (): void => {
		if (cjkRun.length === 0) {
			return;
		}
		for (let i = 0; i < cjkRun.length; i++) {
			tokens.push(cjkRun.charAt(i));
		}
		for (let i = 0; i + 1 < cjkRun.length; i++) {
			tokens.push(cjkRun.slice(i, i + 2));
		}
		cjkRun = '';
	};

	for (let i = 0; i < lower.length; i++) {
		const code = lower.charCodeAt(i);
		if (isCjkChar(code)) {
			flushWord();
			cjkRun += lower.charAt(i);
		} else if (isWordChar(code)) {
			flushCjk();
			word += lower.charAt(i);
		} else {
			flushWord();
			flushCjk();
		}
	}

	flushWord();
	flushCjk();
	return tokens;
}
