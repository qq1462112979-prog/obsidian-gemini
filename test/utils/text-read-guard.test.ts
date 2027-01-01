import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_TEXT_READ_CHARS, sliceTextForToolRead } from '../../src/utils/text-read-guard';

describe('sliceTextForToolRead', () => {
	it('returns normal text untouched with sliced=false and truncated=false', () => {
		const res = sliceTextForToolRead('line1\nline2\nline3');
		expect(res.content).toBe('line1\nline2\nline3');
		expect(res.sliced).toBe(false);
		expect(res.truncated).toBe(false);
		expect(res.totalLines).toBe(3);
		expect(res.truncationNotice).toBeUndefined();
	});

	it('truncates oversized multi-line content on a clean line boundary', () => {
		const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(20)}`);
		const text = lines.join('\n');
		const res = sliceTextForToolRead(text, { maxChars: 200 });

		expect(res.truncated).toBe(true);
		expect(res.sliced).toBe(false);
		expect(res.content.length).toBeLessThanOrEqual(200);
		expect(res.returnedStartLine).toBe(1);
		expect(res.returnedEndLine).toBeGreaterThan(1);
		expect(res.returnedEndLine).toBeLessThan(100);
		expect(res.truncationNotice).toContain('Output truncated');
		expect(res.truncationNotice).toContain(`startLine=${res.returnedEndLine + 1}`);
	});

	it('hard-caps a single giant minified line (e.g. .univer.md JSON dump)', () => {
		const giantLine = 'a'.repeat(DEFAULT_MAX_TEXT_READ_CHARS + 5000);
		const res = sliceTextForToolRead(giantLine);

		expect(res.truncated).toBe(true);
		expect(res.content.length).toBe(DEFAULT_MAX_TEXT_READ_CHARS);
		expect(res.totalLines).toBe(1);
		expect(res.returnedStartLine).toBe(1);
		expect(res.returnedEndLine).toBe(1);
	});

	it('supports 1-based inclusive startLine and endLine paging', () => {
		const text = ['L1', 'L2', 'L3', 'L4', 'L5'].join('\n');
		const res = sliceTextForToolRead(text, { startLine: 2, endLine: 4 });

		expect(res.sliced).toBe(true);
		expect(res.truncated).toBe(false);
		expect(res.content).toBe('L2\nL3\nL4');
		expect(res.returnedStartLine).toBe(2);
		expect(res.returnedEndLine).toBe(4);
		expect(res.totalLines).toBe(5);
	});
});
