import type { Mock } from 'vitest';
import { requestUrl, type App } from 'obsidian';
import { RagSearchTool } from '../../src/tools/rag-search-tool';
import type { ToolExecutionContext } from '../../src/tools/types';
import { LocalRagIndexingService } from '../../src/services/local-rag/local-rag-indexing-service';
import { GEMINI_MODELS, setGeminiModels, type GeminiModel } from '../../src/models';
import { featuresPage } from '../../src/ui/settings/page-features';
import { featureRowDisplay, modelOptions } from '../../src/ui/settings/display-values';
import type { SettingsContext } from '../../src/ui/settings/context';
import type { SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
import { buildApp, buildPlugin } from '../ui/settings/fixtures';

const mockedRequestUrl = requestUrl as unknown as Mock;

function vectorFor(text: string): number[] {
	if (text.includes('纵倾') || text.includes('配平') || text.includes('trim')) {
		return [1, 0, 0];
	}
	if (text.includes('总布置') || text.includes('layout')) {
		return [0, 1, 0];
	}
	return [0, 0, 1];
}

function mockEmbeddings(): void {
	mockedRequestUrl.mockImplementation((opts: { body?: string }) => {
		const body = JSON.parse(opts.body ?? '{}') as { input: string[] };
		return Promise.resolve({
			status: 200,
			json: { data: body.input.map((text, index) => ({ index, embedding: vectorFor(text) })) },
		});
	});
}

function makePlugin(
	files: Record<string, string>,
	rag: { provider: string; model: string },
	fileTags: Record<string, string[]> = {}
) {
	const stored = new Map<string, string>();
	const folders = new Set<string>();
	const fileObjects = Object.keys(files).map((path) => ({ path }));
	const fileMap = new Map(fileObjects.map((f) => [f.path, f]));
	const adapter = {
		exists: vi.fn(async (path: string) => stored.has(path) || folders.has(path)),
		read: vi.fn(async (path: string) => stored.get(path) ?? ''),
		write: vi.fn(async (path: string, data: string) => {
			stored.set(path, data);
		}),
		remove: vi.fn(async (path: string) => {
			stored.delete(path);
		}),
		mkdir: vi.fn(async (path: string) => {
			folders.add(path);
		}),
	};
	const vault = {
		configDir: '.obsidian',
		adapter,
		getMarkdownFiles: vi.fn(() => fileObjects),
		getAbstractFileByPath: vi.fn((path: string) => fileMap.get(path) ?? null),
		read: vi.fn(async (file: { path: string }) => files[file.path]),
	};
	const metadataCache = {
		getFileCache: vi.fn((file: { path: string }) => {
			const tags = fileTags[file.path];
			if (!tags) return null;
			return { tags: tags.map((tag) => ({ tag: tag.startsWith('#') ? tag : `#${tag}` })) };
		}),
	};
	const plugin = {
		app: { vault, metadataCache },
		settings: {
			historyFolder: 'gemini-scribe',
			features: {
				chat: { provider: 'opencode', model: 'opencode-big' },
				rag,
			},
			ragIndexing: {
				enabled: true,
				fileSearchStoreName: null,
				excludeFolders: [],
				autoSync: true,
				includeAttachments: false,
			},
			opencodeBaseUrl: 'https://opencode.ai/inference/openai/v1',
			openaiBaseUrl: 'https://api.openai.com/v1',
			ollamaBaseUrl: 'http://localhost:11434',
		},
		opencodeApiKey: 'test-key',
		openaiApiKey: 'test-key',
		ollamaApiKey: '',
		ragIndexing: null,
		localRagIndexing: null as LocalRagIndexingService | null,
		logger: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	};
	return { plugin, stored };
}

function contextFor(plugin: unknown): ToolExecutionContext {
	return {
		plugin,
		session: {
			id: 's',
			type: 'agent-session',
			context: { contextFiles: [], contextDepth: 2, enabledTools: [], requireConfirmation: [] },
		},
	} as unknown as ToolExecutionContext;
}

describe('LocalRagIndexingService + RagSearchTool', () => {
	beforeEach(() => {
		mockedRequestUrl.mockReset();
	});

	it('indexes and searches the vault in zero-API BM25 mode', async () => {
		const { plugin, stored } = makePlugin(
			{
				'docs/trim.md': '# 纵倾调整\n\n纵倾调整通过压载水舱实现，船体配平计算。',
				'docs/layout.md': '# 总布置\n\n船舶总布置设计包括舱室划分。',
			},
			{ provider: 'opencode', model: '' }
		);
		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();

		const indexed = await service.indexVault();
		expect(indexed.indexed).toBe(2);
		expect(service.getStats()).toMatchObject({ mode: 'bm25', fileCount: 2, vectorCount: 0 });
		expect(stored.get('gemini-scribe/local-rag-index.json')).toBeTruthy();
		expect(service.getStats().mode).toBe('bm25');

		const result = await new RagSearchTool().execute({ query: '纵倾调整' }, contextFor(plugin));
		expect(result.success).toBe(true);
		const data = result.data as {
			results: Array<{ filePath: string; heading: string; score: number; matchedBy: string; excerpt: string }>;
		};
		expect(data.results.length).toBeGreaterThan(0);
		expect(data.results[0].filePath).toBe('docs/trim.md');
		expect(data.results[0].heading).toBe('纵倾调整');
		expect(data.results[0].score).toBeGreaterThan(0);
		expect(data.results[0].matchedBy).toBe('bm25');
		expect(data.results[0].excerpt).toContain('船体配平');
		expect(mockedRequestUrl).not.toHaveBeenCalled();
	});

	it('uses hybrid BM25 + embedding mode when an embedding model is configured', async () => {
		mockEmbeddings();
		const { plugin } = makePlugin(
			{
				'docs/trim.md': '# 纵倾调整\n\n纵倾调整通过压载水舱实现，船体配平计算。',
				'docs/layout.md': '# 总布置\n\n船舶总布置设计包括舱室划分。',
			},
			{ provider: 'opencode', model: 'bge-m3' }
		);
		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();
		await service.indexVault();
		expect(service.getStats()).toMatchObject({ mode: 'hybrid', fileCount: 2, vectorCount: 2 });
		expect(mockedRequestUrl).toHaveBeenCalled();

		const result = await new RagSearchTool().execute({ query: '纵倾调整' }, contextFor(plugin));
		expect(result.success).toBe(true);
		const data = result.data as {
			mode: string;
			results: Array<{ filePath: string; heading: string; score: number; matchedBy: string }>;
		};
		expect(data.mode).toBe('hybrid');
		expect(data.results[0].filePath).toBe('docs/trim.md');
		expect(data.results[0].heading).toBe('纵倾调整');
		expect(data.results[0].matchedBy).toBe('hybrid');
	});

	it('falls back to BM25 results when the embedding query call fails', async () => {
		mockEmbeddings();
		const { plugin } = makePlugin(
			{ 'docs/trim.md': '# 纵倾调整\n\n纵倾调整通过压载水舱实现，船体配平计算。' },
			{ provider: 'openai', model: 'text-embedding-3-small' }
		);
		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();
		await service.indexVault();

		mockedRequestUrl.mockResolvedValueOnce({ status: 500, json: { error: 'embedding down' }, text: '' });
		const result = await new RagSearchTool().execute({ query: '纵倾调整' }, contextFor(plugin));
		expect(result.success).toBe(true);
		const data = result.data as {
			mode: string;
			configuredMode: string;
			degraded?: boolean;
			warning?: string;
			message: string;
			indexStats?: { indexedFiles: number; chunkCount: number; vectorCount: number; embeddingModel: string | null };
			results: Array<{ filePath: string; matchedBy: string }>;
		};
		expect(data.mode).toBe('bm25');
		expect(data.configuredMode).toBe('hybrid');
		expect(data.degraded).toBe(true);
		expect(data.warning).toContain('Embedding search failed');
		expect(data.message).toContain('Embedding search failed');
		expect(data.indexStats).toEqual({
			indexedFiles: 1,
			chunkCount: 1,
			vectorCount: 1,
			embeddingModel: 'text-embedding-3-small',
		});
		expect(data.results[0].filePath).toBe('docs/trim.md');
		expect(data.results[0].matchedBy).toBe('bm25');
		expect(plugin.logger.warn).toHaveBeenCalled();
	});

	it('reports an explicit warning when the local index is empty', async () => {
		const { plugin } = makePlugin({}, { provider: 'openai', model: 'BAAI/bge-m3' });
		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();

		const result = await new RagSearchTool().execute({ query: '总布置' }, contextFor(plugin));
		expect(result.success).toBe(true);
		const data = result.data as {
			mode: string;
			totalMatches: number;
			warning?: string;
			message: string;
			indexStats?: { indexedFiles: number; vectorCount: number };
		};
		expect(data.totalMatches).toBe(0);
		expect(data.warning).toContain('empty');
		expect(data.message).toContain('empty');
		expect(data.indexStats?.indexedFiles).toBe(0);
	});

	it('skips non-prose compound extensions (.univer.md, .excalidraw.md) and oversized data dumps', async () => {
		const hugeDump = '# 数据\n\n' + 'x'.repeat(210_000);
		const { plugin } = makePlugin(
			{
				'00 收件箱/常用尺寸代码.univer.md': '{"sheets":{"sheet-01":{"cellData":{}}}}',
				'00 收件箱/草图.excalidraw.md': '# Drawing\n```json\n{}\n```',
				'00 收件箱/超大原始数据.md': hugeDump,
				'docs/trim.md': '# 纵倾调整\n\n船舶纵倾调整与配平说明。',
			},
			{ provider: 'opencode', model: '' }
		);
		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();

		const indexed = await service.indexVault();
		expect(indexed.indexed).toBe(1);
		expect(indexed.skipped).toBe(1);
		expect(service.getStats().fileCount).toBe(1);

		const result = await new RagSearchTool().execute({ query: '纵倾调整' }, contextFor(plugin));
		expect(result.success).toBe(true);
		const data = result.data as { results: Array<{ filePath: string }> };
		expect(data.results.map((r) => r.filePath)).toEqual(['docs/trim.md']);
	});

	it('filters by folder and tags before applying maxResults truncation', async () => {
		const files: Record<string, string> = {
			'other/a.md': '# 纵倾调整\n\n纵倾调整 纵倾调整 纵倾调整',
			'other/b.md': '# 纵倾调整\n\n纵倾调整 纵倾调整',
			'other/c.md': '# 纵倾调整\n\n纵倾调整 纵倾调整',
			'projects/ship/note.md': '# 配平\n\n纵倾调整参考资料。',
			'projects/ship/untagged.md': '# 配平\n\n纵倾调整未打标签笔记。',
		};
		const { plugin } = makePlugin(
			files,
			{ provider: 'opencode', model: '' },
			{ 'projects/ship/note.md': ['#hull', '#trim'] }
		);
		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();
		await service.indexVault();

		const byFolder = await new RagSearchTool().execute(
			{ query: '纵倾调整', folder: 'projects/ship', maxResults: 1 },
			contextFor(plugin)
		);
		expect(byFolder.success).toBe(true);
		const folderData = byFolder.data as { results: Array<{ filePath: string }> };
		expect(folderData.results).toHaveLength(1);
		expect(folderData.results[0].filePath).toMatch(/^projects\/ship\//);

		const byTag = await new RagSearchTool().execute(
			{ query: '纵倾调整', folder: 'projects/ship', tags: ['trim'], maxResults: 5 },
			contextFor(plugin)
		);
		expect(byTag.success).toBe(true);
		const tagData = byTag.data as { results: Array<{ filePath: string }> };
		expect(tagData.results.map((r) => r.filePath)).toEqual(['projects/ship/note.md']);
	});
});

describe('RAG provider settings UI', () => {
	let previousModels: GeminiModel[];
	beforeEach(() => {
		previousModels = [...GEMINI_MODELS];
		vi.restoreAllMocks();
	});
	afterEach(() => {
		setGeminiModels(previousModels);
	});

	function ragPage(ctx: SettingsContext) {
		const groups = featuresPage(ctx).items as { items?: SettingDefinitionItem[] }[];
		return groups
			.flatMap((group) => group.items ?? [])
			.find((item) => (item as { name?: string }).name === 'Vault search index') as {
			items: SettingDefinitionItem[];
		};
	}

	function makeCtx(provider: 'gemini' | 'opencode' | 'openai' | 'ollama', model: string): SettingsContext {
		const plugin = buildPlugin();
		plugin.settings.features.rag = { provider, model };
		plugin.settings.ragIndexing.enabled = true;
		setGeminiModels([
			{ value: 'bge-m3', label: 'bge-m3', provider: 'opencode', capabilitiesUnknown: true },
			{
				value: 'text-embedding-3-small',
				label: 'text-embedding-3-small',
				provider: 'openai',
				capabilitiesUnknown: true,
			},
			{ value: 'nomic-embed-text', label: 'nomic-embed-text', provider: 'ollama', capabilitiesUnknown: true },
			...previousModels,
		]);
		const tab = { update: vi.fn(), refreshDomState: vi.fn(), setControlValue: vi.fn(async () => {}) };
		return { plugin, app: buildApp() as unknown as App, tab };
	}

	it('offers Gemini, OpenCode, OpenAI, Ollama, and Off as RAG providers', () => {
		const ctx = makeCtx('opencode', '');
		const providerRow = ragPage(ctx).items.find(
			(item) => 'control' in item && (item as { control?: { key?: string } }).control?.key === 'features.rag.provider'
		) as { control: { options: Record<string, string> } };
		expect(Object.keys(providerRow.control.options)).toEqual(
			expect.arrayContaining(['gemini', 'opencode', 'openai', 'ollama', 'none'])
		);
		expect(providerRow.control.options.gemini).toBe('Google Gemini (cloud)');
		expect(providerRow.control.options.none).toBe('Off');
	});

	it('shows the read-only Google File Search row for Gemini and the embedding picker for local providers', () => {
		const geminiCtx = makeCtx('gemini', '');
		const geminiRows = ragPage(geminiCtx).items;
		const geminiModelRow = geminiRows.find(
			(item) => (item as { name?: string }).name === 'Model'
		) as SettingDefinitionRender;
		expect(geminiModelRow.desc).toBe('Google File Search');
		expect((geminiModelRow.visible as () => boolean)()).toBe(true);
		const geminiPicker = geminiRows.find(
			(item) => (item as { name?: string }).name === 'Embedding model (optional)'
		) as SettingDefinitionRender;
		expect((geminiPicker.visible as () => boolean)()).toBe(false);

		const localCtx = makeCtx('opencode', '');
		const localRows = ragPage(localCtx).items;
		const readOnly = localRows.find((item) => (item as { name?: string }).name === 'Model') as SettingDefinitionRender;
		expect((readOnly.visible as () => boolean)()).toBe(false);
		const picker = localRows.find(
			(item) => (item as { name?: string }).name === 'Embedding model (optional)'
		) as SettingDefinitionRender;
		expect((picker.visible as () => boolean)()).toBe(true);
		expect(modelOptions(localCtx, 'rag')['']).toBe('Local Full-Text Only (BM25, no API)');
		expect(modelOptions(localCtx, 'rag')['bge-m3']).toBe('bge-m3');
	});

	it('shows BM25 and hybrid summaries on the feature row for local providers', () => {
		expect(featureRowDisplay(makeCtx('opencode', ''), 'rag')).toBe('OpenCode · BM25 local full-text');
		expect(featureRowDisplay(makeCtx('opencode', 'bge-m3'), 'rag')).toBe('OpenCode · bge-m3 (hybrid index)');
		expect(featureRowDisplay(makeCtx('openai', 'text-embedding-3-small'), 'rag')).toBe(
			'OpenAI · text-embedding-3-small (hybrid index)'
		);
		expect(featureRowDisplay(makeCtx('ollama', ''), 'rag')).toBe('Ollama · BM25 local full-text');
	});

	it('applies whitelist, excludePatterns, excludeTags, rag:false, and maxFileSizeKB in LocalRagIndexingService', async () => {
		const { plugin } = makePlugin(
			{
				'10 知识/keep.md': '# 保留\n\n核心总布置规范内容。',
				'10 知识/table.univer.md': '# 表格\n\n大量表格数据。',
				'10 知识/archived.md': '# 归档\n\n旧版本内容。',
				'10 知识/optout.md': '# 跳过\n\n不希望进入索引。',
				'10 知识/huge.md': `# 超大\n\n${'A'.repeat(4000)}`,
				'99 杂物/other.md': '# 杂物\n\n不在白名单目录内。',
			},
			{ provider: 'opencode', model: '' },
			{ '10 知识/archived.md': ['#archive/2025'] }
		);
		(plugin.app.metadataCache.getFileCache as Mock).mockImplementation((file: { path: string }) => {
			if (file.path === '10 知识/archived.md') return { tags: [{ tag: '#archive/2025' }] };
			if (file.path === '10 知识/optout.md') return { frontmatter: { rag: false } };
			return null;
		});
		Object.assign(plugin.settings.ragIndexing, {
			includeFolders: ['10 知识'],
			excludePatterns: ['*.univer.md'],
			excludeTags: ['#archive'],
			maxFileSizeKB: 2,
		});

		const service = new LocalRagIndexingService(plugin as never);
		plugin.localRagIndexing = service;
		await service.initialize();

		const res = await service.indexVault();
		expect(res.indexed).toBe(1);
		expect(res.skipped).toBe(1); // huge.md skipped by 2 KB cap
		expect(service.getStats().fileCount).toBe(1);

		// Narrowing excludePatterns + syncing prunes previously indexed keep.md
		(plugin.settings.ragIndexing as { excludePatterns?: string[] }).excludePatterns = ['*.univer.md', 'keep.md'];
		await service.syncChanges();
		expect(service.getStats().fileCount).toBe(0);
	});
});
