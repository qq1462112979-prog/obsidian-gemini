import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestUrl } from 'obsidian';
import {
	BM25Index,
	LocalRagEngine,
	buildSnippet,
	chunkMarkdown,
	cosineSimilarity,
	fetchEmbeddings,
	hashContent,
	resolveEmbeddingsUrl,
	tokenize,
} from '../../src/services/local-rag';

const mockedRequestUrl = requestUrl as unknown as Mock;

interface CapturedCall {
	url: string;
	headers: Record<string, string>;
	body: { model: string; input: string[] };
}

function mockEmbeddings(
	embed: (text: string) => number[],
	captured?: CapturedCall[],
	options: { reverseIndex?: boolean } = {}
): void {
	mockedRequestUrl.mockImplementation((opts: { url: string; headers?: Record<string, string>; body?: string }) => {
		const body = JSON.parse(opts.body ?? '{}') as { model: string; input: string[] };
		if (captured) {
			captured.push({ url: opts.url, headers: opts.headers ?? {}, body });
		}
		const items = body.input.map((text, index) => ({
			index,
			embedding: embed(text),
		}));
		if (options.reverseIndex !== false) {
			// Return reversed `data` to prove the client reorders by `index`.
			items.reverse();
		}
		return Promise.resolve({ status: 200, json: { data: items } });
	});
}

/** Deterministic fake semantic vectors: [1,0,0]=trim, [0,1,0]=layout, [0,0,1]=other. */
function categoryVector(text: string): number[] {
	if (text.includes('词汇表') || text.includes('glossary')) {
		return [0, 0, 1];
	}
	if (text.includes('纵倾') || text.includes('配平') || text.includes('inclination') || text.includes('ballast')) {
		return [1, 0, 0];
	}
	if (text.includes('总布置') || text.includes('舱室') || text.includes('layout')) {
		return [0, 1, 0];
	}
	return [0, 0, 1];
}

const HYBRID_CONFIG = {
	baseUrl: 'https://opencode.ai/inference/openai/v1',
	apiKey: 'super-secret-key',
	model: 'bge-m3',
};

beforeEach(() => {
	mockedRequestUrl.mockReset();
});

describe('tokenize', () => {
	it('lowercases English words and strips punctuation', () => {
		const tokens = tokenize('Ship-Hull TRIM, Adjustment_test (BGE-M3)!');
		expect(tokens).toEqual(expect.arrayContaining(['ship', 'hull', 'trim', 'adjustment', 'test', 'bge', 'm3']));
		expect(tokens).not.toContain('ship-hull');
		expect(tokens).not.toContain('adjustment_test');
	});

	it('emits unigrams and bigrams for Chinese technical terms', () => {
		const tokens = tokenize('船舶总布置与纵倾调整及船体配平');
		expect(tokens).toEqual(
			expect.arrayContaining([
				'总',
				'布',
				'置',
				'总布',
				'布置',
				'纵',
				'倾',
				'调',
				'整',
				'纵倾',
				'倾调',
				'调整',
				'船',
				'体',
				'配',
				'平',
				'船体',
				'体配',
				'配平',
			])
		);
	});

	it('does not build bigrams across punctuation or mixed-script boundaries', () => {
		const tokens = tokenize('纵倾调整，船体配平 BGE-M3 纵倾');
		expect(tokens).not.toContain('整船');
		expect(tokens).not.toContain('平bge');
		expect(tokens).not.toContain('m3纵');
		expect(tokens).toEqual(expect.arrayContaining(['纵倾', '调整', '船体', '配平', 'bge', 'm3']));
	});

	it('returns an empty array for empty or punctuation-only input', () => {
		expect(tokenize('')).toEqual([]);
		expect(tokenize('   ... --- !!! ')).toEqual([]);
	});
});

describe('chunkMarkdown', () => {
	it('splits by markdown headings and preserves metadata', () => {
		const markdown = [
			'前言内容介绍',
			'',
			'# 总布置',
			'船舶总布置设计包括舱室划分。',
			'',
			'## 纵倾调整',
			'纵倾调整通过压载水舱实现。',
			'',
			'### 船体配平',
			'船体配平计算需要考虑载重。',
			'',
			'```md',
			'# 这不是标题',
			'代码内容',
			'```',
		].join('\n');

		const chunks = chunkMarkdown('notes/ship.md', markdown);
		expect(chunks.map((c) => c.heading)).toEqual(['', '总布置', '纵倾调整', '船体配平']);
		expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2, 3]);
		expect(chunks[0].text).toContain('前言内容介绍');
		expect(chunks[1].text).toContain('船舶总布置设计');
		expect(chunks[2].text).toContain('纵倾调整通过压载水舱实现');
		expect(chunks[3].text).toContain('# 这不是标题');
		for (const chunk of chunks) {
			expect(chunk.filePath).toBe('notes/ship.md');
			expect(chunk.contentHash).toBe(hashContent(markdown));
			expect(chunk.contentHash.length).toBeGreaterThan(0);
		}
	});

	it('produces overlapping chunks within size bounds for long sections', () => {
		const sentences: string[] = [];
		for (let i = 0; i < 60; i++) {
			sentences.push(`第${i}节说明船舶压载系统与纵倾调整方法。`);
		}
		const markdown = `# 纵倾调整\n\n${sentences.join(' ')}`;
		const chunks = chunkMarkdown('notes/long.md', markdown);

		expect(chunks.length).toBeGreaterThanOrEqual(2);
		for (const chunk of chunks) {
			expect(chunk.heading).toBe('纵倾调整');
			expect(chunk.text.length).toBeLessThanOrEqual(900);
			expect(chunk.text.length).toBeGreaterThan(0);
		}
		const tailOfFirst = chunks[0].text.slice(-50);
		const overlapPosition = chunks[1].text.indexOf(tailOfFirst);
		expect(overlapPosition).toBeGreaterThanOrEqual(0);
		expect(overlapPosition).toBeLessThan(100);
	});

	it('respects custom chunk size and overlap options', () => {
		const body = Array.from({ length: 30 }, (_, i) => `word${i} 船舶压载`).join(' ');
		const chunks = chunkMarkdown('notes/custom.md', `# 测试\n\n${body}`, {
			maxChars: 120,
			overlapChars: 20,
		});
		expect(chunks.length).toBeGreaterThan(2);
		for (const chunk of chunks) {
			expect(chunk.text.length).toBeLessThanOrEqual(120);
		}
	});

	it('returns no chunks for empty or whitespace-only content', () => {
		expect(chunkMarkdown('empty.md', '')).toEqual([]);
		expect(chunkMarkdown('blank.md', '   \n\n  ')).toEqual([]);
	});

	it('hashContent is stable for identical input and changes for different input', () => {
		expect(hashContent('船舶压载')).toBe(hashContent('船舶压载'));
		expect(hashContent('船舶压载')).not.toBe(hashContent('船舶纵倾'));
	});
});

describe('BM25Index', () => {
	const docs = [
		{ id: 'layout', text: '船舶总布置设计包括舱室划分与通道布置', metadata: { title: 'layout' } },
		{ id: 'trim', text: '纵倾调整通过压载水舱实现，船体配平计算用于总体平衡', metadata: { title: 'trim' } },
		{ id: 'english', text: 'Ship hull trim adjustment using ballast water tanks', metadata: { title: 'english' } },
	];

	it('exposes default BM25 parameters in serialized form', () => {
		const index = new BM25Index();
		const json = index.toJSON();
		expect(json.k1).toBe(1.5);
		expect(json.b).toBe(0.75);
		expect(json.version).toBe(1);
	});

	it('ranks exact English terms accurately', () => {
		const index = new BM25Index<{ title: string }>();
		for (const doc of docs) {
			index.addDocument(doc);
		}
		const results = index.search('HULL ballast', 5);
		expect(results[0].id).toBe('english');
		expect(results[0].metadata).toEqual({ title: 'english' });
		expect(results[0].score).toBeGreaterThan(0);
	});

	it('ranks Chinese technical terms accurately', () => {
		const index = new BM25Index<{ title: string }>();
		for (const doc of docs) {
			index.addDocument(doc);
		}
		const trimResults = index.search('纵倾调整', 5);
		expect(trimResults[0].id).toBe('trim');
		expect(trimResults.every((r) => r.id === 'trim')).toBe(true);

		const layoutResults = index.search('总布置', 5);
		expect(layoutResults[0].id).toBe('layout');
		expect(layoutResults[0].score).toBeGreaterThan(layoutResults[1]?.score ?? 0);
	});

	it('supports incremental add, replace, and remove', () => {
		const index = new BM25Index<{ title: string }>();
		for (const doc of docs) {
			index.addDocument(doc);
		}
		expect(index.size).toBe(3);
		expect(index.hasDocument('trim')).toBe(true);

		index.addDocument({ id: 'trim', text: '完全无关的文本内容', metadata: { title: 'trim-new' } });
		expect(index.size).toBe(3);
		expect(index.getDocument('trim')?.text).toBe('完全无关的文本内容');
		expect(index.search('纵倾调整', 5).some((r) => r.id === 'trim')).toBe(false);

		expect(index.removeDocument('layout')).toBe(true);
		expect(index.removeDocument('layout')).toBe(false);
		expect(index.size).toBe(2);
		expect(index.search('总布置', 5)).toEqual([]);
	});

	it('returns topK results sorted by descending score', () => {
		const index = new BM25Index();
		index.addDocument({ id: 'a', text: '船舶总布置设计' });
		index.addDocument({ id: 'b', text: '船舶总布置设计 船舶总布置设计 总布置' });
		index.addDocument({ id: 'c', text: '船舶压载系统' });
		const results = index.search('总布置', 2);
		expect(results).toHaveLength(2);
		expect(results[0].score).toBeGreaterThanOrEqual(results[1].score);
		expect(results[0].id).toBe('b');
	});

	it('serializes and deserializes a JSON roundtrip with identical ranking', () => {
		const index = new BM25Index<{ title: string }>();
		for (const doc of docs) {
			index.addDocument(doc);
		}
		const serialized = index.serialize();
		const restored = BM25Index.deserialize<{ title: string }>(serialized);
		expect(restored.size).toBe(index.size);
		expect(restored.vocabularySize).toBe(index.vocabularySize);
		const before = index.search('纵倾调整 hull', 5);
		const after = restored.search('纵倾调整 hull', 5);
		expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
		expect(after[0].metadata).toEqual(before[0].metadata);
		for (let i = 0; i < before.length; i++) {
			expect(after[i].score).toBeCloseTo(before[i].score, 10);
		}
	});

	it('throws a clear error for malformed serialized data', () => {
		expect(() => BM25Index.deserialize('not-json')).toThrow(/Failed to parse serialized BM25 index/);
		expect(() => BM25Index.deserialize(JSON.stringify({ k1: 1.5 }))).toThrow(/missing documents array/);
	});
});

describe('embeddings client', () => {
	const config = { baseUrl: 'https://opencode.ai/inference/openai/v1', apiKey: 'secret', model: 'bge-m3' };

	it('returns an empty array without making a request for empty input', async () => {
		expect(await fetchEmbeddings([], config)).toEqual([]);
		expect(mockedRequestUrl).not.toHaveBeenCalled();
	});

	it('resolves the embeddings endpoint URL correctly', () => {
		expect(resolveEmbeddingsUrl('https://opencode.ai/inference/openai/v1/')).toBe(
			'https://opencode.ai/inference/openai/v1/embeddings'
		);
		expect(resolveEmbeddingsUrl('http://localhost:11434/v1/embeddings')).toBe('http://localhost:11434/v1/embeddings');
		expect(() => resolveEmbeddingsUrl('   ')).toThrow(/baseUrl/);
	});

	it('batches inputs, sends auth/custom headers, and reorders by index', async () => {
		const calls: CapturedCall[] = [];
		mockEmbeddings((text) => [text.length, 1], calls);
		const texts = Array.from({ length: 30 }, (_, i) => `text-${i}`);
		const vectors = await fetchEmbeddings(texts, {
			...config,
			headers: { 'X-Custom': 'yes' },
			batchSize: 16,
		});

		expect(vectors).toHaveLength(30);
		expect(vectors[0]).toEqual([6, 1]);
		expect(vectors[29]).toEqual([7, 1]);
		expect(calls).toHaveLength(2);
		expect(calls[0].url).toBe('https://opencode.ai/inference/openai/v1/embeddings');
		expect(calls[0].headers.Authorization).toBe('Bearer secret');
		expect(calls[0].headers['X-Custom']).toBe('yes');
		expect(calls[0].body.model).toBe('bge-m3');
		expect(calls[0].body.input).toHaveLength(16);
		expect(calls[1].body.input).toHaveLength(14);
		expect(calls[1].body.input[13]).toBe('text-29');
	});

	it('omits Authorization for keyless local servers', async () => {
		const calls: CapturedCall[] = [];
		mockEmbeddings((text) => [text.length], calls);
		await fetchEmbeddings(['abc'], { ...config, apiKey: '' });
		expect(calls[0].headers.Authorization).toBeUndefined();
	});

	it('reports HTTP errors with status and server message', async () => {
		mockedRequestUrl.mockResolvedValue({
			status: 401,
			json: { error: { message: 'invalid api key' } },
			text: '',
		});
		await expect(fetchEmbeddings(['hello'], config)).rejects.toThrow(/HTTP 401.*invalid api key/);
	});

	it('reports network failures cleanly', async () => {
		mockedRequestUrl.mockRejectedValue(new Error('ECONNREFUSED'));
		await expect(fetchEmbeddings(['hello'], config)).rejects.toThrow(/Embeddings request to .* failed: ECONNREFUSED/);
	});

	it('rejects malformed responses and missing config fields', async () => {
		mockedRequestUrl.mockResolvedValue({ status: 200, json: { data: [] }, text: '' });
		await expect(fetchEmbeddings(['a', 'b'], config)).rejects.toThrow(/returned 0 vectors for 2 inputs/);

		mockedRequestUrl.mockResolvedValue({ status: 200, json: { notData: true }, text: '' });
		await expect(fetchEmbeddings(['a'], config)).rejects.toThrow(/missing a data array/);

		await expect(fetchEmbeddings(['a'], { ...config, model: '' })).rejects.toThrow(/model/);
		await expect(fetchEmbeddings(['a'], { ...config, baseUrl: '' })).rejects.toThrow(/baseUrl/);
	});

	it('computes cosine similarity correctly', () => {
		expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
		expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
		expect(cosineSimilarity([1, 0], [-1, 0])).toBe(-1);
		expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
		expect(() => cosineSimilarity([1, 2], [1])).toThrow(/different dimensions/);
	});
});

describe('LocalRagEngine (bm25 mode)', () => {
	it('indexes incrementally by path + content hash and updates changed files', async () => {
		const engine = new LocalRagEngine();
		const original = '# 纵倾调整\n\n纵倾调整通过压载水舱实现。';
		const first = await engine.indexFile('notes/trim.md', original);
		expect(first).toEqual({ filePath: 'notes/trim.md', indexedChunks: 1, skipped: false });
		expect(engine.getStats().fileCount).toBe(1);
		expect(engine.getStats().chunkCount).toBe(1);
		expect(engine.getStats().vectorCount).toBe(0);

		const second = await engine.indexFile('notes/trim.md', original);
		expect(second.skipped).toBe(true);
		expect(second.indexedChunks).toBe(0);
		expect(engine.getStats().chunkCount).toBe(1);

		const updated = await engine.indexFile('notes/trim.md', '# 纵倾调整\n\n船体配平与纵倾调整密切相关。');
		expect(updated.skipped).toBe(false);
		const results = await engine.search('纵倾调整', 5);
		expect(results).toHaveLength(1);
		expect(results[0].filePath).toBe('notes/trim.md');
		expect(results[0].heading).toBe('纵倾调整');
		expect(results[0].matchedBy).toBe('bm25');
		expect(results[0].snippet).toContain('船体配平');
		expect(results[0].score).toBeGreaterThan(0);

		const oldTermResults = await engine.search('压载水舱', 5);
		expect(oldTermResults).toEqual([]);
	});

	it('tracks empty files and skips them when unchanged', async () => {
		const engine = new LocalRagEngine();
		const first = await engine.indexFile('empty.md', '');
		expect(first).toEqual({ filePath: 'empty.md', indexedChunks: 0, skipped: false });
		expect(engine.getStats().fileCount).toBe(1);
		expect(engine.getStats().chunkCount).toBe(0);
		const second = await engine.indexFile('empty.md', '');
		expect(second.skipped).toBe(true);
		expect(engine.removeFile('empty.md')).toBe(true);
	});

	it('removes files and clears the index', async () => {
		const engine = new LocalRagEngine();
		await engine.indexFile('a.md', '# 总布置\n\n船舶总布置设计包括舱室划分。');
		await engine.indexFile('b.md', '# 纵倾调整\n\n纵倾调整通过压载水舱实现。');
		expect(engine.getStats().fileCount).toBe(2);

		expect(engine.removeFile('a.md')).toBe(true);
		expect(engine.removeFile('a.md')).toBe(false);
		expect(engine.getStats().fileCount).toBe(1);
		expect(await engine.search('总布置', 5)).toEqual([]);
		expect((await engine.search('纵倾调整', 5))[0].filePath).toBe('b.md');

		engine.clear();
		expect(engine.getStats()).toEqual({
			mode: 'bm25',
			fileCount: 0,
			chunkCount: 0,
			vectorCount: 0,
			vocabularySize: 0,
		});
		expect(await engine.search('纵倾调整', 5)).toEqual([]);
	});

	it('returns empty results for empty queries or zero topK', async () => {
		const engine = new LocalRagEngine();
		await engine.indexFile('a.md', '# 总布置\n\n船舶总布置设计。');
		expect(await engine.search('', 5)).toEqual([]);
		expect(await engine.search('   ', 5)).toEqual([]);
		expect(await engine.search('总布置', 0)).toEqual([]);
	});

	it('serializes and deserializes the bm25 engine roundtrip', async () => {
		const engine = new LocalRagEngine();
		await engine.indexFile('a.md', '# 总布置\n\n船舶总布置设计包括舱室划分。');
		await engine.indexFile('b.md', '# 纵倾调整\n\n纵倾调整通过压载水舱实现，船体配平。');
		const before = await engine.search('纵倾调整', 5);
		const serialized = engine.serialize();

		const restored = new LocalRagEngine();
		restored.deserialize(serialized);
		expect(restored.getStats()).toEqual(engine.getStats());
		const after = await restored.search('纵倾调整', 5);
		expect(after.map((r) => r.filePath)).toEqual(before.map((r) => r.filePath));
		expect(after[0].score).toBeCloseTo(before[0].score, 10);
		expect(after[0].matchedBy).toBe('bm25');

		const skipped = await restored.indexFile('a.md', '# 总布置\n\n船舶总布置设计包括舱室划分。');
		expect(skipped.skipped).toBe(true);
		expect(restored.removeFile('a.md')).toBe(true);
		expect(restored.getStats().fileCount).toBe(1);
	});

	it('rejects malformed serialized engine snapshots without wiping state', async () => {
		const engine = new LocalRagEngine();
		await engine.indexFile('a.md', '# 总布置\n\n船舶总布置设计。');
		const statsBefore = engine.getStats();
		expect(() => engine.deserialize('not-json')).toThrow(/Failed to parse serialized Local RAG index/);
		expect(() => engine.deserialize(JSON.stringify({ version: 999 }))).toThrow(/Unsupported serialized/);
		expect(() => engine.deserialize(JSON.stringify({ version: 1, mode: 'bm25', bm25: null }))).toThrow(
			/missing documents array/
		);
		expect(engine.getStats()).toEqual(statsBefore);
	});
});

describe('LocalRagEngine (hybrid mode)', () => {
	const trimDoc = '# 纵倾调整\n\n纵倾调整通过压载水舱实现，船体配平计算用于总体平衡。';
	const glossaryDoc = '# 术语\n\n纵倾调整词汇表与符号说明。';
	const semanticDoc = '# 压载系统\n\nUse ballast water tanks for inclination control.';
	const layoutDoc = '# 总布置\n\n船舶总布置设计包括舱室划分。';
	const embeddingConfig = HYBRID_CONFIG;

	it('requires embedding configuration in hybrid mode', () => {
		expect(() => new LocalRagEngine({ mode: 'hybrid' })).toThrow(/Hybrid mode requires an embedding configuration/);
		expect(
			() =>
				new LocalRagEngine({
					mode: 'hybrid',
					embedding: { ...embeddingConfig, model: '' },
				})
		).toThrow(/Hybrid mode requires an embedding configuration/);
	});

	it('fuses BM25 and vector rankings with RRF and labels matchedBy', async () => {
		const calls: CapturedCall[] = [];
		mockEmbeddings(categoryVector, calls);
		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });

		await engine.indexFile('docs/trim.md', trimDoc);
		await engine.indexFile('docs/glossary.md', glossaryDoc);
		await engine.indexFile('docs/semantic.md', semanticDoc);
		await engine.indexFile('docs/layout.md', layoutDoc);
		expect(calls).toHaveLength(4);
		expect(engine.getStats()).toEqual({
			mode: 'hybrid',
			fileCount: 4,
			chunkCount: 4,
			vectorCount: 4,
			vocabularySize: expect.any(Number),
		});

		const results = await engine.search('纵倾调整', 5);
		expect(results[0].filePath).toBe('docs/trim.md');
		expect(results[0].heading).toBe('纵倾调整');
		expect(results[0].matchedBy).toBe('hybrid');
		expect(results[0].snippet).toContain('纵倾调整');

		const glossaryResult = results.find((r) => r.filePath === 'docs/glossary.md');
		expect(glossaryResult?.matchedBy).toBe('bm25');

		const semanticResult = results.find((r) => r.filePath === 'docs/semantic.md');
		expect(semanticResult?.matchedBy).toBe('vector');

		expect(results.some((r) => r.filePath === 'docs/layout.md')).toBe(false);

		// trim.md is BM25 rank 1 (heading + body) and vector rank 2
		expect(results[0].score).toBeCloseTo(1 / (60 + 1) + 1 / (60 + 2), 10);
		// glossary.md is BM25 rank 2 only (its vector has zero similarity)
		expect(glossaryResult?.score).toBeCloseTo(1 / (60 + 2), 10);
		// semantic.md is vector rank 1 only
		expect(semanticResult?.score).toBeCloseTo(1 / (60 + 1), 10);
		expect(results.map((r) => r.filePath)).toEqual(['docs/trim.md', 'docs/semantic.md', 'docs/glossary.md']);

		const topTwo = await engine.search('纵倾调整', 2);
		expect(topTwo).toHaveLength(2);
		expect(topTwo[0].filePath).toBe('docs/trim.md');
	});

	it('supports vector-only queries with no lexical overlap', async () => {
		mockEmbeddings(categoryVector);
		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		await engine.indexFile('docs/trim.md', trimDoc);
		await engine.indexFile('docs/layout.md', layoutDoc);

		const results = await engine.search('inclination control', 5);
		expect(results.length).toBeGreaterThan(0);
		expect(results[0].filePath).toBe('docs/trim.md');
		expect(results[0].matchedBy).toBe('vector');
	});

	it('skips embedding calls for unchanged files and re-embeds changed files', async () => {
		const calls: CapturedCall[] = [];
		mockEmbeddings(categoryVector, calls);
		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });

		await engine.indexFile('docs/trim.md', trimDoc);
		expect(calls).toHaveLength(1);
		const skipped = await engine.indexFile('docs/trim.md', trimDoc);
		expect(skipped.skipped).toBe(true);
		expect(calls).toHaveLength(1);

		const updated = '# 纵倾调整\n\n新增压载泵控制逻辑，船体配平更精确。';
		const indexed = await engine.indexFile('docs/trim.md', updated);
		expect(indexed.skipped).toBe(false);
		expect(calls).toHaveLength(2);
		expect(engine.getStats().fileCount).toBe(1);
		expect(engine.getStats().chunkCount).toBe(1);
		expect(engine.getStats().vectorCount).toBe(1);
		const results = await engine.search('压载泵', 5);
		expect(results[0].snippet).toContain('压载泵');
	});

	it('does not commit partial state when embedding fails during indexing', async () => {
		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		mockEmbeddings(categoryVector);
		await engine.indexFile('docs/trim.md', trimDoc);
		const statsBefore = engine.getStats();

		mockedRequestUrl.mockResolvedValueOnce({ status: 500, json: { error: 'boom' }, text: '' });
		await expect(engine.indexFile('docs/trim.md', '# 纵倾调整\n\n更新后的内容。')).rejects.toThrow(/HTTP 500/);
		expect(engine.getStats()).toEqual(statsBefore);
		const results = await engine.search('纵倾调整', 5);
		expect(results[0].filePath).toBe('docs/trim.md');
	});

	it('roundtrips hybrid vectors through serialize/deserialize without leaking secrets', async () => {
		mockEmbeddings(categoryVector);
		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		await engine.indexFile('docs/trim.md', trimDoc);
		await engine.indexFile('docs/semantic.md', semanticDoc);
		const before = await engine.search('纵倾调整', 5);
		const serialized = engine.serialize();
		expect(serialized).not.toContain('super-secret-key');
		expect((JSON.parse(serialized) as { embeddingModel: string }).embeddingModel).toBe('bge-m3');

		const restored = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		restored.deserialize(serialized);
		expect(restored.getStats()).toEqual(engine.getStats());
		const after = await restored.search('纵倾调整', 5);
		expect(after.map((r) => r.filePath)).toEqual(before.map((r) => r.filePath));
		expect(after[0].matchedBy).toBe('hybrid');
		expect(after[0].score).toBeCloseTo(before[0].score, 10);
	});

	it('serializes high-dimensional vectors compactly with Q8 and loads legacy v1 snapshots', async () => {
		const highDimVector = (seed: number) =>
			Array.from({ length: 1024 }, (_, idx) => Math.sin(seed * 13.7 + idx * 0.11) * 0.08);
		const vecA = highDimVector(1);
		const vecB = highDimVector(2);
		mockEmbeddings((text) => (text.includes('纵倾') ? vecA : vecB));

		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		await engine.indexFile('docs/trim.md', trimDoc);
		await engine.indexFile('docs/layout.md', layoutDoc);

		const serializedV2 = engine.serialize();
		const parsedV2 = JSON.parse(serializedV2) as {
			version: number;
			vectorsQ8?: Record<string, string>;
			vectors?: Record<string, number[]>;
		};
		expect(parsedV2.version).toBe(2);
		expect(parsedV2.vectors).toBeUndefined();
		expect(Object.keys(parsedV2.vectorsQ8 ?? {})).toHaveLength(2);
		// 2x 1024-dim uncompressed JSON float arrays exceed 40 KB; Q8 base64 keeps the whole payload < 4 KB.
		expect(serializedV2.length).toBeLessThan(4500);

		const restoredV2 = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		restoredV2.deserialize(serializedV2);
		expect(restoredV2.wasLoadedFromLegacyFormat).toBe(false);
		const resultsV2 = await restoredV2.search('纵倾', 2);
		expect(resultsV2[0].filePath).toBe('docs/trim.md');
		expect(resultsV2[0].matchedBy).toBe('hybrid');

		// Legacy v1 payload with plain number[] vectors still deserializes cleanly and flags legacy migration.
		const legacyV1 = JSON.stringify({
			...parsedV2,
			version: 1,
			vectorsQ8: undefined,
			vectors: { 'docs/trim.md#0': vecA, 'docs/layout.md#0': vecB },
		});
		const restoredV1 = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		restoredV1.deserialize(legacyV1);
		expect(restoredV1.wasLoadedFromLegacyFormat).toBe(true);
		expect(restoredV1.getStats().vectorCount).toBe(2);
		const resultsV1 = await restoredV1.search('纵倾', 2);
		expect(resultsV1[0].filePath).toBe('docs/trim.md');
	});

	it('drops vectors and forces re-embedding when the embedding model changes', async () => {
		mockEmbeddings(categoryVector);
		const engine = new LocalRagEngine({ mode: 'hybrid', embedding: embeddingConfig });
		await engine.indexFile('docs/trim.md', trimDoc);
		await engine.indexFile('docs/layout.md', layoutDoc);
		const serialized = engine.serialize();

		const otherModel = new LocalRagEngine({
			mode: 'hybrid',
			embedding: { ...embeddingConfig, model: 'other-embedding-model' },
		});
		otherModel.deserialize(serialized);
		expect(otherModel.getStats().chunkCount).toBe(2);
		expect(otherModel.getStats().vectorCount).toBe(0);
		expect(otherModel.getStats().fileCount).toBe(0);

		const reindexed = await otherModel.indexFile('docs/trim.md', trimDoc);
		expect(reindexed.skipped).toBe(false);
		expect(reindexed.indexedChunks).toBe(1);
		expect(otherModel.getStats().vectorCount).toBe(1);
		expect(otherModel.getStats().chunkCount).toBe(2);
	});
});

describe('buildSnippet', () => {
	it('returns short text unchanged and centers snippets on matches', () => {
		expect(buildSnippet('短文本 纵倾调整', '纵倾调整')).toBe('短文本 纵倾调整');
		const longText = `${'甲'.repeat(300)} 纵倾调整 ${'乙'.repeat(300)}`;
		const snippet = buildSnippet(longText, '纵倾调整', 100);
		expect(snippet).toContain('纵倾调整');
		expect(snippet.startsWith('…')).toBe(true);
		expect(snippet.endsWith('…')).toBe(true);
		expect(snippet.length).toBeLessThanOrEqual(102);
	});
});
