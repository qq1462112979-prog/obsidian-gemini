# Obsidian Gemini Scribe — 个人 Fork 开发与维护手册

> 本文件为个人 Fork（`qq1462112979-prog/obsidian-gemini`）的长期维护参考手册。
> 动态进展、当前基线与待办路线图见 [`docs/PROGRESS.md`](./PROGRESS.md)；上游通用开发规范见 [`AGENTS.md`](../AGENTS.md)。
>
> **放置说明**：本文件与 `docs/PROGRESS.md` 位于 `docs/` 根目录，不在 `scripts/generate-help-references.mjs` 的扫描范围（`docs/guide/`、`docs/reference/`）内，不会影响插件内置帮助或构建产物，且与上游文件零冲突。

---

## 1. 仓库与分支拓扑

| 项目                                     | 值                                                                                           |
| :--------------------------------------- | :------------------------------------------------------------------------------------------- |
| 本地开发仓库                             | `F:\MyRepo\obsidian-gemini`                                                                  |
| 生产 Vault 部署目录                      | `E:\总布置笔记\.obsidian\plugins\gemini-scribe`                                              |
| 个人远程 (`origin`)                      | `https://github.com/qq1462112979-prog/obsidian-gemini.git`                                   |
| 上游远程 (`upstream`)                    | `https://github.com/allenhutchison/obsidian-gemini.git`（已设置 `pushurl = no_push` 防误推） |
| 上游镜像分支 (`master`)                  | 严格保持与 `upstream/master` 一致，**不在 `master` 上直接提交个人改动**                      |
| 个人功能分支 (`feat/opencode-local-rag`) | 承载全部个人定制功能，跟踪 `origin/feat/opencode-local-rag`                                  |

---

## 2. 相对上游的功能增量地图

上游基线：`allenhutchison/obsidian-gemini` `v4.15.0`（commit `3f2a1cf62`）。

### 2.1 原生 OpenCode Provider 与免 CORS 流式请求

- **核心文件**：
  - `src/api/providers/opencode/config.ts` / `client.ts`：支持按量付费（`https://opencode.ai/inference`）、Go（`https://opencode.ai/inference/go`）、Zen（`https://opencode.ai/zen`）及完整粘贴端点归一化（`normalizeOpenCodeBaseUrl`）。
  - `src/services/opencode-models-service.ts`：拉取 `/models` 并做 24h TTL 持久化缓存（`settings.providerModelCache.opencode`）。
  - `src/utils/proxy-fetch.ts`：`streamingProxyFetch` 在桌面端走 Node `http`/`https` 原生流式请求（支持跨协议重定向、跨源清理认证头、10s 响应头超时），异常时自动回退到 Obsidian `requestUrl`。
- **接入点**：`registry.ts`、`factory.ts`、`provider-credentials.ts`、`provider-status.ts`、`model-manager.ts`、`main.ts`、`types/*`、`ui/settings/*`、全部 21 个 `src/i18n/*.ts` 语言包、`AGENTS.md`、`.claude/guidelines/invariants.md`。

### 2.2 本地混合 RAG 检索引擎（BM25 + Embedding RRF）

- **核心目录**：`src/services/local-rag/`
  - `tokenizer.ts`（中英文 CJK 分词）、`chunker.ts`（Markdown 分块与内容哈希）、`bm25.ts`、`embeddings.ts`（OpenCode / OpenAI 兼容 / Ollama Embedding 调用）、`local-rag-engine.ts`（`bm25` 与 `hybrid` RRF 融合检索）、`local-rag-indexing-service.ts`（防抖增量同步与持久化至 `[state-folder]/local-rag-index.json`）。
- **接入点**：`src/tools/rag-search-tool.ts`（`executeLocalSearch` 截断前 folder/tag 过滤）、`src/ui/settings/page-vault-index.ts`、`src/ui/settings/page-features.ts`、`src/api/feature-routing.ts`。

### 2.3 启动防“假加载”与模型选择器增强

- `main.ts`：`syncModels()` 与 `initializeRagIndexing()` 非阻塞启动 + 超时保护，避免网络不可达阻塞 Obsidian 插件 `onload()`。
- `src/ui/settings/model-picker-modal.ts`：支持手动输入自定义模型 ID，不局限于 `/models` 返回列表。

---

## 3. 本地开发、验证与 Repo Deployer 部署

### 3.1 常用开发与验证命令

```powershell
npm run lint                 # ESLint（含 obsidianmd 规则，如 window.setTimeout）
npm run typecheck:test       # 检查 test/ 目录类型（npm run build 不覆盖 test/）
npm run build                # 生成引用 + tsc + esbuild 输出根目录 main.js
npx vitest run test/api/provider-docs-sync.test.ts test/api/factory.test.ts test/services/local-rag.test.ts
```

### 3.2 Repo Deployer (`.deployer.json`) 规范

`.deployer.json` 已通过 `.git/info/exclude` 排除在 Git 之外（不污染提交历史）。若重装环境或迁移仓库，参考配置如下：

```json
{
	"name": "obsidian-gemini",
	"deploy_strategy": "build_then_sync",
	"build_cmd": "npm run build",
	"target_dir": "E:\\总布置笔记\\.obsidian\\plugins\\gemini-scribe",
	"mode": "safe",
	"backup": true,
	"use_gitignore": false,
	"source_includes": ["/manifest.json", "/main.js", "/styles.css"],
	"target_preserves": ["data.json", ".hotreload", "local-rag-index.json", "*.log", "data/**"]
}
```

关键设计原因：

- **`use_gitignore: false` 必填**：`main.js` 位于 `.gitignore` 中，Repo Deployer 的 `SourceFilter` 在 `use_gitignore: true` 时即使设置了 `source_includes` 也会忽略它。
- **`source_includes` 必须根目录锚定（带前导 `/`）**：防止递归扫入 `node_modules` 或子目录中的同名文件。
- **部署流程**：先 `rdp_deploy(target="obsidian-gemini", dry_run=true)` 预览，确认仅替换 `main.js` / `styles.css` / `manifest.json` 后再执行正式部署；若异常可用 `rdp_snapshots` / `rdp_rollback` 一键回滚。

---

## 4. 上游同步与冲突处理 SOP

```powershell
# 1. 更新本地 master 镜像（只快进，不产生分叉）
git checkout master
git fetch upstream
git merge --ff-only upstream/master
git push origin master

# 2. 切回个人分支并合入上游更新（长期分支优先用 merge，配合 rerere 复用冲突解法）
git checkout feat/opencode-local-rag
git merge master

# 3. 冲突解决后回归验证并推送
npm run lint
npm run build
npx vitest run test/api/provider-docs-sync.test.ts test/services/local-rag.test.ts
```

### 高频冲突热点与排障清单

1. **高频冲突文件**：`src/api/providers/registry.ts`、`src/api/factory.ts`、`src/main.ts`、`src/i18n/*.ts`、`AGENTS.md`（Provider 链路图必须与 `registry.ts` 完全一致，否则 `provider-docs-sync.test.ts` 会失败）。
2. **已开启 `git config rerere.enabled true`**：解决过一次的同类合并冲突会被 Git 记住并在后续自动复用。
3. **Windows CRLF 已知问题（重要）**：
   - `npm run generate-refs` 在 Windows 下可能仅因行尾符（LF/CRLF）改写 `src/services/generated-help-references.ts`。提交前若 `git diff -w` 无实质内容，执行 `git checkout -- src/services/generated-help-references.ts` 避免提交无意义噪音。
   - 上游 `test/agent/session-history.test.ts` 有 2 条用例在 Windows `core.autocrlf=true` 下存在既有 CRLF 断言失败，会导致 `.husky/pre-push`（运行 `npm run build && npm test`）拦截推送。解决方式：先手动跑完 `npm run build` + `npm run lint` + 相关单测，再用 `git push --no-verify` 推送。
4. **文档防冲突原则**：不要把个人维护说明写入上游的 `README.md`、`CONTRIBUTING.md` 或 `docs/guide/`、`docs/reference/`，所有个人文档仅维护在 `docs/FORK_DEV.md` 和 `docs/PROGRESS.md`。
