# dsh-starmap · AGENT 版说明

> 给「要接手这份代码的 agent」看的。读完能直接改、能跑测试、不会踩我们已经踩过的坑。
> 人类向的浅显说明在 [`starmap-guide.md`](starmap-guide.md)；逐日技术日志在 [`devlog.md`](devlog.md)（900+ 行，含设计稿与全部踩坑原文）。

---

## 0. 三十秒速览

| 项 | 值 |
|---|---|
| 包名 / 版本 | `dsh-starmap` / **0.10.0** |
| 类型 | DSH Host 插件（bundle，带 `cordis.patch.yml`），另带一个 Web 客户端模块 |
| 入口 | `lib/index.js` → `export const name / inject / apply` |
| 工具 | **15 个** `starmap_*`（测试钉死这个数） |
| 数据 | `<DSH_HOME>/starmap/graph.json`（物化视图）+ `events/<sid>.jsonl`（每会话日志）+ `autoimport.json`（自动导入账本） |
| 测试 | `node test/run.mjs` → **92 条断言**，全绿才算完 |
| 运行时依赖 | **零**。仅两个可选 import（`dsh-tools` / `dsh-llm`），失败只 warn |

---

## 1. 五分钟上手

```bash
cd dsh-starmap
node test/run.mjs              # 92/92 才算绿
node test/preview.mjs          # 用真实全局库渲染 demo/preview-real.html（.gitignore 挡住，不会误传）
cp -a lib/. ~/.dsh/profiles/desktop/node_modules/dsh-starmap/lib/   # 部署
```

改完代码**必须**做这一步，否则跑的还是旧副本（`inject` 模式下的 `node_modules` 是**拷贝**不是软链）：

1. `cp -a lib/. <profile>/node_modules/dsh-starmap/lib/`
2. 让插件热重载：`plugin_manager set_plugin include:starmap false` → `true`

**入口 id 是 `include:starmap`**，传 `starmap` 会 `unknown-plugin`。
`galaxy.js / app.js / page.js` 是每请求现读（改它不用重载）；`index.js / client.js / graph.js / layout.js` 改了必须重载。

---

## 2. 模块分层（19 个文件）

```
lib/
  emotion.js         PAD 情绪词表 → 光晕云（raw + spread + z）；批量解析
  text.js            中文二元组、Jaccard、确定性 PRNG、分位数
  store.js           原子写、损坏恢复、journal 重放、老布局迁移
  journal.js         每会话 append-only 日志（events/<sid>.jsonl）
  graph.js           节点/边/簇/幂律衰减/簇熵/topicalScore/addEdge/calibrateGraph
  gates.js           三道闸（心境阻尼 / 阻力入选 / 吸收壁）+ 三级心境 + 三层人格
  recall.js          归一化扩散 + Gumbel 采样 + 消融
  segment.js         事件切分（模型优先，本地「预测-误差」回退）
  llm.js             模型流封装（认 text / text-delta / content-delta；捕获 usage）
  session-import.js  自动导入账本（开关/去重/屏蔽/跳过/成本）
  catalog.js         工作区/会话目录：路径身份、节点计数、待导入判定
  importer.js        批量导入选谁：未归档、非子 agent、非无头、图里没有、账本没导过
  layout.js          确定性 3D 布局（host 算好，浏览器只投影）
  galaxy.js          WebGL2 引擎（星/尘/星云/边/流光/泛光/相机/拾取）
  app.js             页面交互（HUD、标签、时间轴、信息卡、存图）
  page.js            HTML 外壳 + CSS + 内联/外链
  client.js          DSH 浮窗（✦ / iframe / 自动导入开关按钮）
  viz.js             数据面 + 自包含 HTML 导出
  index.js           apply()：15 个工具 + 钩子 + 路由
```

依赖方向单向：`index → {recall,gates,graph,viz,store,session-import} → {emotion,text}`，**没有循环**。

---

## 3. 工具面（15 个）

| 工具 | 用途 |
|---|---|
| `starmap_write` | 记一件事（重复写会合并） |
| `starmap_recall` | 按线索想起 top-k（扩散 + 采样） |
| `starmap_state` | 体检：规模/簇熵/阻力/阈值/心境 |
| `starmap_sweep` | 维护：回归、重分簇、衰减、升级判定（零 token） |
| `starmap_ablate` | 承重测试：删掉它答案会变吗 |
| `starmap_bridges` | 桥候选（顿悟）：光晕像、无边、3–5 跳 |
| `starmap_relink` | 按边预算全图重连（导入后必跑，O(N²) 本地） |
| `starmap_reglow` | 模型补情绪（不动文本/权重） |
| `starmap_import` | 批量导历史会话（默认模型切分）；`allWorkspaces` / `workspace` / `session` 三种范围 |
| `starmap_autoimport` | **自动导入开关**：status/on/off/trigger/now/forget |
| `starmap_absorb` | 把一段材料切成事件写入（模型切分，失败不写） |
| `starmap_expand` | 展开归档摘要星，把 children 放回召回 |
| `starmap_viz` | 导出自包含 HTML |

---

## 4. 钩子与自动导入

**DSH 只有 `agent/*` 事件**（`dsh-agent/src/runtime-types.ts` 是唯一权威）：

```
agent/created        serial   会话建立 → 维护（心境回归/重分簇/衰减/升级）+ 心境简报
agent/turn-stopping  emit     每轮结束 → 自动导入本会话（默认 trigger=turn）
agent/disposed       emit     agent 卸载 → 收尾导入
```

> ⚠️ 老代码挂的 `agent/session-start` **在 DSH 里不存在**（安装目录 6995 个文件 0 命中），
> 那个钩子从未触发过。测试现在会断言它**不许再出现**。

自动导入流水线（`runSessionImport`）：

```
开关/trigger/去重表 → 读会话 readSession → 三路屏蔽（标题/路径/正文特征）
→ minChars 门槛 → segment()（模型切分，失败不写、记 pending 重试）
→ scoreEvents()（切分后打分，只读事实轨）→ addNode(w0/silent/salience) → commit → 记账
```

账本在 `autoimport.json`：`enabled`（默认 false）、`trigger`（默认 turn）、
`imported{}`、`blocked[]`、`cost{calls,input,output,total}`、`lastRun`。
浮窗按钮走 `GET /api/dsh-starmap/autoimport?action=toggle`。

---

## 4.5 视图上下文（0.9.5 起，别改回去）

- **工具侧**：`execute(args, exec)` 的 `exec.agent.session` 带 `id` 与 `header.cwd`。`register()` 用 `AsyncLocalStorage` 把它包进本次调用；`open()` 只读这份上下文，读不到才回落模块级 `activeCwd/activeSessionId`。**并发工具调用不会互相覆盖。**
- **Web 侧**：client 注入 `sessions` / `uiSession`，把当前主会话的 `session` 与 `cwd` 放进 iframe URL；页面 boot 里的 `context` 再带给 JSON 接口；host 路由优先用 query，缺失时才回落 `workspaceRoot`。
- **路径身份**：workspace 视图优先按 `scope.wp`（绝对路径）匹配；旧节点没有 `wp` 时用会话 id 查 `listSessions` 的 `cwd` 补位；只有请求真的只给了 basename 时才允许 `scope.w === basename` 兜底。`C:\...\default-workspace` 与 `D:\...\default-workspace` 必须分开。
- **目录/补导入**：`GET /api/dsh-starmap/catalog` 汇总工作区/会话/待导入；`POST /api/dsh-starmap/import` 串行补导入（工作区/单会话）。`autoimport.json` 的 `imported / blocked / skipped` 三个账本都要参与「待导入」判定：节点全被合并的会话也不能被反复问。
- **硬规矩**：没有 `sessionId` 的 session 视图必须是空，不许匹配 `scope.s === null`；没有 `workspaceId` 的 workspace 视图同理（`filterView` 有守卫）。
- **回归**：`test/run.mjs` 的「视图上下文」「路径同名隔离」「目录/补导入」「页面选项栏」四组断言 + 文档口径守卫；线上可用
  `curl /api/dsh-starmap/catalog` 看工作区计数，`curl /api/dsh-starmap/view?view=workspace&workspace=<绝对路径>` 看路径过滤。

---

## 5. 十条坑（全量见 devlog §5）

1. `defineTool` 里写 `required: false` → **整个 bundle failed**（只准 `true` 或省略）
2. 模型流分片是 `text-delta`，不是 `text`
3. 视图接口**不许重算簇**：会换簇 id，界面全跳
4. 簇阈值作用在「主题+时段分」，**不是边强度 s**
5. 加边一律走 `addEdge()`；重建跳边要 `rebuildSkip:true`
6. 模型对流水账明确回 0 → 打 `glow.asked`，否则反复花钱重问
7. 内嵌 JSON 只转义 `<`，别转义 `/`
8. 相对 cwd 必须相对会话工作区解析；无基准**拒写**
9. **钩子名/路由名必须找到声明处**，别凭直觉拼（`agent/session-start` 是假的）
10. 自动导入失败**不许阻断会话**：钩子外层一律 try/catch + `logger.warn`

另有三颗只在 `action:'now'` 路径上才炸的雷（devlog §5.13）：
会话 id 可能在 `header.id`；`open()` 是 `registerTools` 的闭包；重载后 `activeSessionId` 为空。

---

## 6. 成本口径（实测，别信估算）

| 场景 | 调用 | tokens | 事件 |
|---|---|---|---|
| 短样本 555 字 | 1 | 输入 488 / 输出 1488 = **2104** | 7（≈300/事件） |
| 真实会话（分 2 窗） | 2 | 输入 4279 / 输出 6367 = **10902** | 21（≈519/事件） |

- 输出恒为输入的 ~3 倍（结构化 JSON）
- 长会话单位成本更高：每窗都要带上下文
- `usage` 缺失时**留 null**，绝不拿字符数冒充 token

---

## 7. 改代码的规矩

- **先写会红的断言，再补实现**（`test/run.mjs` 的 DSL 守卫就是被 bug 挣来的）
- 区块明细不标「各几条」——那种数字写完就过时，总数以实际输出为准
- 任何新坑写进 devlog §5，**带症状**（下一个人只会搜症状）
- 数据位置变更 = 数据迁移事件，必须同一次提交里做完

---

## 8. 已知边界

- 情绪词表是唯一人定的东西（59 词，四维 PAD）
- 三级心境已拆（`session / workspace / global`，半衰期 2h / 30h / 720h）；`recall` 按 `view` 取对应层，`graph.mood` 是 `moods.global` 的镜像
- 合并是硬阈值，不是概率模型
- 视频切分没做（按用户要求跳过）
- ✦ 浮窗按钮与「每轮钩子」未经过真实人工验证（`now` 手动路径已验证）
