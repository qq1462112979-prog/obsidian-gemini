# Obsidian Gemini Scribe Fork 开发进度与避坑记录

> 动态滚动状态板（严格控制在 150 行以内，长期手册见 [`docs/FORK_DEV.md`](./FORK_DEV.md)）。
> 新对话启动时先读本文件，快速恢复当前状态、待办优先级与已确立的约束。

## 1. 当前状态

- **当前阶段**：P2（P2-A 上下文治理闭环 + P2-B Local RAG 可配置精细筛选规则）全部完成并部署；`DeepResearch` 去 Gemini 化已登记为本地待办（MyProjects Issue + 下方路线图），当前暂缓。
- **下一步动作**：日常使用验证 P2-A/P2-B；按需开启客户端 DeepResearch 或上游同步。
- **当前阻塞项**：无。

## 2. 模块进度与演进路线图

### 已完成（v4.15.0 Fork 基线）

- [x] 原生 `opencode` Provider（Balance / Go / Zen 归一化、24h 模型缓存、自定义模型 ID）
- [x] `streamingProxyFetch` 桌面端免 CORS 流式请求（含重定向与安全回退）
- [x] Local RAG 本地混合引擎（CJK BM25 + OpenCode/OpenAI/Ollama Embedding RRF）
- [x] 启动防“假加载”非阻塞初始化与超时保护
- [x] Repo Deployer（`.deployer.json`）一键构建部署 + GitHub Fork 同步工作流 + Fork 维护文档建档

### 规划中（基于实测日志与源码审视收敛）

- [x] **P1 · Local RAG 可观测性与体积治理**：
  - `vault_semantic_search` 通过 `searchWithMeta` 返回真实 `mode`（`effectiveMode`）、`configuredMode`、`degraded`、`warning` 与 `indexStats`，消除静默降级与空索引黑盒。
  - 默认跳过 `.univer.md` / `.excalidraw.md` / `.canvas.md` 及 >200 KB 数据转储；向量持久化升级为 v2 Q8 量化 Base64（向后兼容 v1，重启加载旧索引自动后台压缩落盘，免重调 Embedding API）。
- [x] **P1 · WebSearch & WebFetch 去 Gemini 化（Tavily + DuckDuckGo）**：
  - `Features → 网络搜索` 新增 `搜索引擎` 切换（`Google Gemini` / `Tavily` / `DuckDuckGo（免密钥）` / `关闭`），Tavily 密钥存 Obsidian `SecretStorage`。
  - 选 Tavily 或 DuckDuckGo 时，`google_search` 走独立后端，`fetch_url` 自动走内置 `requestUrl + Turndown` 直出 Markdown，完全脱离 Gemini 额度。
- [ ] **Backlog（暂缓 · 已记入 MyProjects Issue）· 客户端 DeepResearch 去 Gemini 化**：
  - 基于已落地的通用 WebSearch（Tavily/DuckDuckGo）+ 本地直连 WebFetch + Local RAG，用任意对话模型编排多轮研究报告（支持 `vault_only` / `web_only` / `both` 与 `background: true` 后台落盘）。当前使用频率低，挂起待按需启动。
- [x] **P2-B · RAG 可配置精细筛选规则**：
  - 新增纯函数过滤引擎 `src/services/local-rag/rag-filter.ts`，在「仓库搜索索引 → 索引内容」开放白名单目录（`includeFolders`）、通配符/后缀排除（`excludePatterns`，默认 `*.univer.md`/`*.excalidraw.md`/`*.canvas.md`）、标签排除（`excludeTags`，含子标签）+ Frontmatter `rag: false` 跳过、以及单篇大小上限（`maxFileSizeKB`，默认 200 KB，`0` 不限）。
  - 严格仅作用于索引流程，不影响对话工具读笔记；修改规则后同步索引或保存笔记自动剔除不再合规的旧分块。
- [x] **P2-A · 上下文治理闭环（窗口识别 + Token 校准防污染 + 大文本读保护）**：
  - 上下文窗口三层解析：高级设置页 `contextWindowOverride`（默认 `0` 自动）> `/models` 元数据字段提取（`context_length`/`max_input_tokens`/`limit.context` 等）> 仓库已核实家族兜底（GPT-5.6/6 922K、Gemini 2+ 1M、Claude 200K）。
  - `ContextManager` 非 Gemini 估算改用未截断 `measureContentsCharLength`（仍折叠 `inlineData`），`chars/token` 校准钳位在 `[1.0, 6.0]`，杜绝大工具返回拉垮比率触发提前压缩风暴。
  - `read_file` 与 `activate_skill` 读资源接入 40,000 字符软上限与 1-based 分页参数（`startLine`/`endLine`、`start_line`/`end_line`）。
- [ ] **P3 · 体验补齐（按需）**：
  - `stopOnToolError` 对只读/参数错误更温和（当前已在 Vault 配置设为 `false` 缓解）。
  - 按需支持非官方模型自定义上下文窗口覆盖（当前 DeepSeek 128K 与默认 `128_000` 一致，不急）。
  - Gemini 云端 RAG `custom_metadata` 256 字符/字节截断（仅影响旧云端模式，可只给上游提 Issue）。

## 3. 关键踩坑与不可逆决策（铁律）

| 涉及模块 / 环境        | 踩坑现象或限制                                                                     | 已确立的固定方案（禁止改回）                                                                                                                 |
| :--------------------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| Repo Deployer          | `main.js` 在 `.gitignore` 内导致同步被静默跳过                                     | `.deployer.json` 必须 `use_gitignore: false` 且 `source_includes` 带前导 `/` 锚定根目录；`.deployer.json` 留在 `.git/info/exclude` 不入库    |
| ESLint / Obsidian 规则 | `setTimeout` 触发 `obsidianmd/prefer-window-timers`                                | 定时器统一用 `window.setTimeout` / `window.clearTimeout`（返回 `number`）                                                                    |
| Provider 架构图校验    | 新增 Provider 未同步文档会导致 `provider-docs-sync.test.ts` 挂掉                   | 变更 `ModelProvider` 时必须同步更新 `AGENTS.md` 与 `.claude/guidelines/invariants.md` 链路图                                                 |
| Fork 文档零冲突        | 修改上游 `README.md`/`docs/guide/`/`docs/reference/` 会引发同步冲突并污染内置 Help | 个人文档只放 `docs/FORK_DEV.md` 和 `docs/PROGRESS.md`（不在 `generate-help-references.mjs` 扫描范围内）                                      |
| Windows 行尾符         | `session-history.test.ts` 有 2 条上游既有 CRLF 失败拦截 `pre-push`                 | 推送前手动跑 `npm run build` + `npm run lint` + 定向单测，再用 `git push --no-verify`；`generated-help-references.ts` 若仅 CRLF 变动直接还原 |
| Vault 内 `.opencode/`  | 含 `@opencode-ai/plugin` 与 `node_modules`，是 OpenCode CLI 在库目录运行生成的     | 与 `gemini-scribe` 插件完全无关；不用 OpenCode CLI 时可直接删除                                                                              |
| OpenCode Go 搜索       | 实测 `/inference/go/openai/v1/responses` 静默忽略 `tools:[{type:"web_search"}]`    | 不可依赖网关原生搜索（DeepSeek 甚至会编造假版本号）；WebSearch 统一走 Tavily / DuckDuckGo 独立后端                                           |

## 4. 近期里程碑

- `2027-01-02`：完成 P2-B Local RAG 可配置精细筛选规则（白名单目录、通配符排除、标签/`rag: false` 排除、单文件 KB 上限）并部署。
- `2027-01-02`：完成 P2-A 上下文治理闭环（三层窗口识别 + `contextWindowOverride` + Token 校准防污染 + 40K 大文本分段读保护）与搜索工具动态展示名修复并部署。
- `2027-01-02`：实测排除 OpenCode Go 服务端 `web_search`，完成 WebSearch（Tavily + DuckDuckGo）与 WebFetch 本地直连去 Gemini 化并部署。
- `2027-01-01`：完成 P1 Local RAG 可观测性（`searchWithMeta` 真实模式/告警）与体积治理（v2 Q8 向量压缩 + 跳过 `.univer.md`/超大文件），并通过 `rdp` 部署生产库。
- `2027-01-01`：完成首轮 Fork 功能全量提交（`03b8d38b1`）、GitHub Fork 推送、`rdp` 规范部署、实测日志审视与 `docs/FORK_DEV.md` / `docs/PROGRESS.md` 建档。
