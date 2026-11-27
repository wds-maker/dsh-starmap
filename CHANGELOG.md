# 改动史（Changelog）

本文件只记**能改变行为或数据**的改动。逐日细节在 [`docs/devlog.md`](docs/devlog.md)。

版本号遵循 `0.MINOR.PATCH`：MINOR 常来自「用户拍板的新机制」，PATCH 来自 bug 与口径修正。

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
- 三把闸：心境阻尼 / 阻力入选 / 吸收壁。
- 权重幂律衰减 `w(t)=w0·(1+age/τ)^-d`，影响是流量不是存量。
- 簇名用汉字二元组 + 虚词判死 + IDF 压泛词。
