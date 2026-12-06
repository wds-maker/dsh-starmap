# 改动史（Changelog）

本文件只记**能改变行为或数据**的改动。逐日细节在 [`docs/devlog.md`](docs/devlog.md)。

版本号遵循 `0.MINOR.PATCH`：MINOR 常来自「用户拍板的新机制」，PATCH 来自 bug 与口径修正。

---

## 0.11.0 — 2026-12-06

**主题：记忆里的东西开始有「身份」了。**

### 新增
- **实体库与实体消解**（`lib/entities.js` / `lib/entity-resolve.js` / `lib/emotion-prior.js`，新文件 `entities.json`）：
  - 存储：规范名 / 别名 / int8 向量 / 关联节点 / 情绪先验；原子写、坏文件容错；`normalizeEntity` 剥尾部快照（`AstrBot v4.29.3` → `astrbot`）。
  - 候选：暴力 ANN（`entitySearch`，接口留 HNSW 替换位）——当前规模毫秒级；实体数 > 5 万或 P95 > 20ms 再换。
  - 裁决：别名命中 / 高置信（0.95）直接挂接 / 低置信（0.78 以下）新建 / 中间带交模型；图结构重叠度只作置信度加权，不单独当证据。
  - 流式增量：absorb / import / write 提交后自动消解新节点的 keys，失败不阻断写入（`entityResolve: false` 可关）。
  - `starmap_keys`（补关键实体）+ `starmap_entities`（status/resolve/merge/reset/list）两个新工具，工具数 13 → 15。
  - `addEntity` 同名规范名强制合并：`显存 14.8 GB` 与 `显存` 不会变成两个实体。
- **词汇情绪感知**：`senseOf(text, { lexicon, hintOf })` 在静态词表（层1）之上逐词叠加实体情绪先验（层3/4）；接入 `starmap_write` 与 `starmap_recall` 的线索情绪（不传 hint 时与纯词表逐字一致）。
- **关键实体全链路落库**：模型切分给的 `keys` 进 `node.keys`（合并时取并集）；历史 733 条回填 719 条。

### 变更
- **预训练场召回降权**：`worldPenalty: 0.3`（ctx 前缀 `world:` 判定），预训练场不再占普通召回的名额。
- **召回采样温度** `seedGamma` 3 → 10：γ=3 时 Gumbel 噪声会把最高语义匹配挤出 top1（40 个情境里 16 次跑偏），10 起稳定。
- **补色带置信度**：模型输出第 5 维 `c`，`spreadFromConf(c)` 0.30→0.08；`reglow` 的 pending 认「缺 conf」的节点。
- **嵌入请求 `num_ctx=512`**：默认 40960 会吃 11.3G 显存，压到 512 后 ~4.7G。
- `starmap_recall` 新增 `opts.cue`（内部）：线索情绪可带实体先验。

### 测试
- 新增 3 个测试文件：`test/entities.test.mjs`（104 断言）、`test/entity-resolve.test.mjs`（20 用例）、`test/emotion-prior.test.mjs`（22 用例）；主套件 136 条。

---

## 0.10.0 — 2026-12-05

**主题：写入有闸，回忆有语义，旧事能归档。**

### 新增
- **写入打分闸门**（`lib/salience.js`）：切分**之后**按六维打分——情绪强度 EI、用户相关性 UR、重要性 IM、新颖度 NOV、可复用性 RU（重复度走既有合并）。`sal = 0.34·EI + 0.24·UR + 0.22·IM + 0.12·NOV + 0.08·RU`，三档：≥0.58 正常写、0.28–0.58 静默写（`silent:true`，存在但不主动浮现）、<0.28 且命中噪声规则才丢弃。用户纠正 / 明确指令 / 「记住」 / 密码路径配置 → 硬抬到 0.85。打分只读事实轨，`text/raw/spread` 一个字节不改。
- **`score` 配置**：`hybrid`（默认，模糊带才问模型一次）/ `local`（零 token）/ `model`。
- **混合召回**（`lib/embed.js`）：接本地 Ollama `qwen3-embedding`（默认 `:8b`），直接分改为 `词面 0.55 + 语义 0.45`；语义余弦先减掉本批候选的均值（对比式归一化，避免 0.4–0.5 的语料基线把差异吃掉）；向量 int8 量化存 `embeddings.json`，增量补；Ollama 不可用回退纯词面。嵌入请求带短 `keep_alive`，显存不足时由 Ollama 按 LRU 让「最新任务的模型」优先。
- **归档压缩**（`lib/archive.js`）：同簇 ≥4 件、`w<0.25`、`recalls=0`、≥90 天、非永久层、无硬保护的旧节点收成摘要星；原节点标 `archived`，不删文本不删边。
- **`starmap_expand`**：展开摘要星的 children，放回召回（归档可逆）。工具数 12 → 13。
- **说话人对齐**（`lib/session-import.js`）：`buildSessionTurns` 保留角色区间，事件切出后用 `alignSpeaker` 对齐，给节点加只读 `speaker`；文本本身不改。

### 变更（不兼容）
- **模型切分成为唯一写入路径**：`segment()` 失败返回 `mode:'failed'`，**不再静默回退本地**。`starmap_import` 默认 `model`；`local` 降级为显式调试参数。自动导入失败记 `pending`（最多重试 2 次），不再标记 `skipped`。
- **批量导入限流**：`maxSessionsPerRun`（默认 3）+ 新增 `maxSessions` 参数，剩余会话下一轮继续。
- **`starmap_write`** 不再无条件 `w0=1`：显式写入仍有保底（`w0 = 0.75+0.25·sal`，永不丢弃/静默）。
- **`starmap_state`** 增加写入分量分布与归档计数；**`starmap_sweep`** 增加归档一步。

### 测试
- 新增 17 条：严格切分、打分硬规则/三档/事实轨不变、量化与存储、混合召回（含均值中心化与假 Ollama 端到端）、silent 惩罚、归档与展开、说话人对齐、闸门常量。全套 123 条。

---

## 0.9.5 — 2026-11-28

**主题：按路径看指定工作区 / 指定会话；空图能就地补导入。**

### 新增
- **工作区 / 会话选项栏**：意识海页面顶部新增两级下拉，工作区列出本机全部工作区（事件数 / 待导入数），选中后列出该工作区全部会话（事件数 / 归档标记）。再也不用靠「当前会话」猜。
- **`GET /api/dsh-starmap/catalog`**：目录接口，按工作区/会话汇总节点数与可导入会话；`lib/catalog.js` 是纯函数，可直接测。
- **`POST /api/dsh-starmap/import`**：空视图里的「导入」按钮走这里；工作区空图导该工作区、会话空图只导这一场，两次点击确认，本地切分不花 token。
- **`starmap_import` 扩参**：`allWorkspaces:true` 导全机所有工作区；`workspace=<绝对路径>` 指定工作区；`session=<id>` 只导一场；已入图/已归档/子 agent/微信无头/空会话自动跳过。
- **`starmap_viz` 扩参**：`view=global/workspace/session` + `workspace` / `session`，导出对应视图的 HTML（并修掉 `args.view` 未声明的老 bug）。
- **路径身份**：节点 `scope` 增加 `wp`（工作区全路径）；`filterView` 优先按 `wp` 精确匹配，旧节点按会话 `cwd` 补位。同名目录（`C:\...\default-workspace` 与 `D:\...\default-workspace`）不再串台。
- **`autoimport.json` 增加 `skipped`**：太短/空会话只问一次，不再反复显示「待导入」。账本里已导过的会话即使事件全被合并（节点数为 0）也不再算待导入。

### 修复
- **归档判定不可靠**：`sessionQuery` 返回的 `header.archived` 实测拿不到归档标记；改读 `<DSH_HOME>/storages/workspace.json` 的 `global.archivedSessionIds`。不做这一步会把 64 场（含 135 场里的归档）都当成「未归档」。
- **用户消息被整段丢掉**：`user/message` 的正文在 `data.content`，老代码只读 `data.message.content`（那是 assistant 的位置），导致只导进助手叙述。`buildSessionText` / `textOfMessage` 现在同时认两种布局。
- **空会话反复问**：导入时把太短/空会话记进 `skipped`；目录与选会话都跳过它。
- **视图接口的旧节点**：显式按路径过滤时用会话 `cwd` 补位；只有请求 basename 时才保留旧口径兜底。

### 数据
- 本机一次性补导入：190 场会话中 135 场归档、19 场微信/无头、若干空 seed；最终 15 场入图（99 段，新建 93 / 合并 6），全局图 630 节点 / 2965 边 / 110 场会话。其余零字会话记入 `skipped`。
- `graph.json` schema 只增 `scope.wp`，旧节点不迁移也能被会话 `cwd` 映射。

### 测试
- 85 → **92** 条：路径同名隔离、目录待导入、选会话规则、HTTP catalog/import、空会话 skip、页面选项栏与脚本守卫、消息双布局。

---

## 0.9.4 — 2026-11-28

**主题：修视图串台——工作区/会话视图按「调用方自己的」上下文过滤。**

### 修复
- **工具上下文**：`register()` 用 `AsyncLocalStorage` 包住每次 `execute(args, exec)` 的 `exec.agent.session`；`open()` 优先读本次调用的 `cwd/sessionId`，模块级 `activeCwd/activeSessionId` 只做无上下文兜底。并发工具不再互相覆盖。
- **子 agent**：`agent/created` 在 `delegationDepth > 0` 时直接 return，不再先写全局；提交用局部 `session.id`。
- **写路径**：`starmap_write` / `starmap_absorb` 补 `scope: { w, s }`；此前 `starmap_write` 不传 scope，手动写入的事件在 workspace/session 视图里永远不可见。
- **过滤**：`filterView` 在缺少 `workspaceId/sessionId` 时直接判 false，不再匹配 `scope` 里显式为 null 的节点。
- **Web 路由**：`?session=` / `?cwd=` 优先；只有 session 时查 `sessionQuery` 的 `header.cwd`；再回落配置 `workspaceRoot`；**session 不再回落 `activeSessionId`**（那可能是别的标签/微信后台）。空视图返回 `emptyReason`。
- **客户端**：浮窗注入 `sessions` / `uiSession`，把当前主会话 id 与 cwd 带进 iframe；页面 boot 的 `context` 再传给 JSON 接口。

### 数据
- 无 schema 变更，`graph.json` 格式未变；旧节点若 `scope` 为空仍只在全局视图可见（不做数据迁移）。

### 测试
- 83 → **85** 条：新增「无 id 不许匹配 null 归属」与「A/B 会话/工作区隔离 + 全局覆盖后仍正确 + 写入带 scope」。

---

## 0.9.3 — 2026-11-28

**主题：统一口径——简介、文档与实际功能对齐（无行为变更）。**

### 文档
- **桥候选**：README 写清「已实现、离线扫、跨簇、3–5 跳、相似度分位数自校准、结果进 `graph.bridges`、会话开始出现在『疙瘩』提示」；删掉旧「没做」。
- **事件切分**：写清两条路——模型（文本+图像，一次拿边界/情绪/实体，>6000 字分窗）与本地「预测-误差」（n-gram 惊讶度上分位切）；模型失败自动回退，`starmap_import` 默认本地。
- **三道闸**：闸一按当前实现重写（非对称调节 + 三级心境 session/workspace/global + `μ → π → μ0` 三层人格 + 饱和回落 + 对抗性偏置）；闸二补 `F(x)` 与簇熵口径、长期→永久的双倍确认；闸三说明随机只作用于选择、当前升级只改 `level` 不动权重。
- **配置**：区分 `cordis.patch.yml` 的 bundle 默认与 `lib/index.js` 的代码兜底默认；补 `home/globalStore/resistance/edgeGamma/injectMood`。
- **交互**：双击星=飞过去，双击空白=回正；不再是含糊的「双击回正」。
- **数据快照**：本机情绪覆盖从旧的 524/596 更新为 2026-11-28 的 486/526（331 无 `asked` 标记 + 155 带 asked；40 条中性）。

### 测试
- 新增「文档口径守卫」：README 必须写到桥候选/本地切分/12 工具/三级心境/三层人格；旧句「三级心境没拆」「桥候选没做」「双时间尺度」不许再出现。82 → **83** 条。

### 兼容性
- 无代码行为变更；`graph.json` 格式未变。

---

## 0.9.2 — 2026-11-27

**主题：让记忆自己长进来，并且知道花了多少钱。**

### 新增
- **自动导入**（`starmap_autoimport` 第 12 个工具）：`agent/turn-stopping` 每轮增量 + `agent/disposed` 收尾；默认**关**，由 DSH ✦ 浮窗的 `○/●` 按钮或 `GET /api/dsh-starmap/autoimport?action=toggle` 控制。
  - 去重表 `imported{}`：同一场会话永不重复导
  - `trigger` 可切 `turn / dispose / both / manual`
  - `minChars: 600`：碎片会话不导
  - 模型切分失败**自动回退**本地「预测-误差」
- **成本可见**：`llm.js` 捕获 `usage` 分片，回报 `provider/model/calls/usage`；导入与 `absorb` 都会打印一行
  `模型成本：调用 N 次 · 输入 X / 输出 Y tokens · provider/model`。`usage` 缺失时留 `null`，绝不编数字。
- **`forget` 支持按 `ctx` 精确清理**（先自动备份 `graph.backup-forget-*.json`，`dryRun` 可预览）。

### 修复
- **`agent/session-start` 不存在**：这个钩子名是猜的，安装目录全量搜索 0 命中，意味着「会话开始维护 + 心境简报」从来没跑过。改用真实的 `agent/created`。测试现在禁止再挂该事件。
- **手动导入的三颗雷**：会话 id 可能在 `header.id`；`open()` 是 `registerTools` 闭包（模块级调不到）；插件重载后 `activeSessionId` 为空 → 现在会退化到「本工作区最近一场会话」。

### 数据
- 微信/无头会话默认屏蔽（标题 / 路径 / 正文特征三路 + 拉黑表），并清掉 **91 条**历史遗留（603 → 512 节点）。
- 首次真实会话导入：2 次调用 / **10902 tokens** / 21 事件；去重表 `imported=1`。

### 兼容性
- 无破坏性 schema 变更；`graph.json` 格式未变。
- 测试从 79 → **82** 条。

---

## 0.9.1 — 2026-11-27

**主题：让颜色回来，并顺手拆掉三个结构性 bug。**

- 新增 `starmap_reglow`：就地给零情绪事件补 v/a/d/t（69 次调用、失败 0），不删节点、不动文本。
- 新增 `glow.asked`：模型判「中性 0」也是结论，打标防重问（否则反复花钱）。
- 修 **簇被情绪绑架**：边强度 `s` 含 0.55 情绪相似度，用它聚簇会把全图缝成一团（596 节点 → 1 簇）。簇改用 `topicalScore`（0.6 词面 + 0.4 时段），阈值 0.16 → 0.40。
- 修 **跳边重复只增不减**：`addEdge()` 成为唯一加边入口，`relinkAll({rebuildSkip:true})` 连跳边一起重建（`skipBudget` 2 → 1）。
- 修 **大簇挤成白核**：布局散布按成员数 `min(3.2, 0.6+0.5·log2(n+1))` 放大。
- 新增 `starmap_relink`、`starmap_import`。

---

## 0.9.0 — 2026-11-27

**主题：意识海——渲染层整体重写。**

- 旧界面是 Canvas2D 手写投影（600 节点 25–30fps），`viz.js` 与 `client.js` 各有一份渲染。
- 新分层：`galaxy.js`（WebGL2 引擎）+ `app.js`（页面交互）+ `page.js`（外壳）+ `client.js`（浮窗 iframe）。
  **一份实现，三种交付**：导出 HTML / 实时页 `/api/dsh-starmap/view?format=html` / DSH 浮窗。
- 引擎要点：实例化四边形画星、7 段贝塞尔弯边、两级泛光、深度雾、情绪五段配色。
- 修：`vUv` 未声明导致 program link 失败；簇内抖动让 600 节点串成「项链」；视图接口误重算簇。

---

## 0.5.0 — 2026-11-

**主题：多级记忆（会话 / 工作区 / 全局）。**

- 默认改成**全局库** `<DSH_HOME>/starmap/graph.json`；节点带 `scope:{w,s}`，视图只过滤、不改数据。
- 新增 `lib/journal.js`：每会话 append-only 日志 + 读图时重放 → 并发写从 last-writer-wins 变成「谁写的都不丢」。
- 新增只读 HTTP 接口 `GET /api/dsh-starmap/view`。
- 新增 DSH 浮窗（`shell.overlay`，右下角 ✦）与 `layout3d()`（确定性布局下沉到 host）。
- 老布局（每工作区一份 `.dshstarmap`）首次读取时**自动迁移**到全局库。

---

## 0.3.0 — 2026-11-

**主题：v2 机制落地。**

- 事件切分默认**调模型**（不可用回退本地「预测-误差」）。
- 召回换成**归一化扩散（PPR 形式）+ Gumbel 采样**，质量守恒、宽度预算。
- 情绪改成**非对称调节**：负向有抗逆力（`R₀>0`、越沉浸越强），正向散得慢（`λ_pos ≈ λ_neg/3`）。
- 新增合并（父子节点，原文不删）与跳边（跨簇 3–5 跳）。
- 修温度写反（`score/gamma` → `gamma*normalize+Gumbel`）。

---

## 0.x 基线（版本号未记录）

- 节点=事件、边=关联、光晕=四维 PAD 云（`raw + spread + z`）。
- 三道闸：心境阻尼 / 阻力入选 / 吸收壁。
- 权重幂律衰减 `w(t)=w0·(1+age/τ)^-d`，影响是流量不是存量。
- 簇名用汉字二元组 + 虚词判死 + IDF 压泛词。
