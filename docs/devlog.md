# dsh-starmap · 开发日志（给接手的 agent 读）

> 面向：下一个要改这份代码的 agent。
> 读完这一份，应该能直接上手改，并且**不会踩我们已经踩过的坑**。
> 人类向的说明在 `docs/starmap-guide.md`，两者不重复。
>
> **校订（2026-11-28）**：本文是逐日日志，历史段落保留当时口径；**当前能力以 `README.md` / `docs/guide-for-agent.md` 为准**。已对齐：桥候选已落地、事件切分双路（模型 + 本地）、三道闸为 v2（非对称调节 + 三级心境 + 三层人格）；视频/语音切分仍未做。

---

## 0. 三十秒速览

| 项 | 值 |
|---|---|
| 插件名 | `dsh-starmap` |
| 类型 | DSH Host 插件（bundle，带 `cordis.patch.yml`） |
| 入口 | `lib/index.js` → `export const name / inject / apply` |
| 版本 | 0.9.1（工作区 `lib/*.js` 与 profile 安装副本 **16 个文件哈希一致**——跑的就是这份） |
| 工具 | **12 个**：`write / recall / state / sweep / ablate / bridges / relink / reglow / import / autoimport / absorb / viz` |
| 数据 | 全局库 `<DSH_HOME>/starmap/graph.json`（物化视图，原子写）+ `events/<sid>.jsonl`（每会话 append-only）+ `autoimport.json`（自动导入的开关/去重表/成本账） |
| 测试 | `node test/run.mjs` → **85 条断言**（2026-11-28 实测 85/85），全绿才算完 |
| 演示 | `node test/demo.mjs` → `demo/starmap.html`（自包含） |
| 依赖 | **零运行时依赖**。只有两个可选 import：`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`，失败也只 warn |

---

## 1. 模块分层

```
lib/                                （17 个 .js，2026-11-27 实测）
  emotion.js   PAD 情绪词表 → 光晕云（均值 + 离散度 + z 分数）；余弦/收缩；批量解析
  text.js      中文二元组、Jaccard、确定性 PRNG(mulberry32)、分位数
  store.js     原子写、损坏恢复、校准快照持久化；存档时 diff → journal 追加增量
  journal.js   每会话 append-only 日志（events/<sid>.jsonl）+ 读图时重放
  session-import.js  自动导入的账本：开关 / 去重表 / 屏蔽判定 / 成本累计
  graph.js     节点/边/簇/幂律衰减/簇熵/topicalScore/addEdge/桥候选/calibrateGraph
  gates.js     三道闸（心境阻尼 / 阻力入选 / 吸收壁）+ 三级心境 / 三层人格
  recall.js    扩散激活 + Gumbel 采样 + 消融
  segment.js   事件切分（模型优先，本地「预测-误差」回退）
  llm.js       模型流封装（认得 text / text-delta / content-delta 三种分片）
  layout.js    确定性 3D 布局（host 端算好，浏览器只做投影）
  galaxy.js    浏览器 IIFE：WebGL2 引擎（星/尘/星云/边/流光/泛光/相机/拾取）
  app.js       浏览器：页面交互（HUD、标签排版、时间轴、信息卡、存图）
  page.js      宿主：HTML 外壳 + CSS + 内联或外链上面两份
  client.js    DSH 浮窗：右下角 ✦ → iframe 指向实时页（不再自己画）
  viz.js       数据面(vizData/buildClusters) + 自包含 HTML 导出
  index.js     apply()：注册 12 个工具 + 会话开始维护（agent/created）+ 自动导入钩子
```

依赖方向严格单向：`index → {recall, gates, graph, viz, store} → {emotion, text}`。
**没有循环依赖**，`graph.js` 只向下依赖 `emotion/text`。

---

## 2. 数据模型

```jsonc
{
  "version": 1,
  "cal": { "mu":[4], "sd":[4], "frozenAt", "lexiconHash", "revision" },  // 冻结的标准化快照
  "mood": { "mu":[4], "mu0":[4], "updatedAt" },                            // 快变量 / 慢变量
  "nodes": [{
    "id":"e_0001", "t0", "t1", "text", "ctx", "tok":[二元组],
    "glow": { "raw":[4], "spread", "z":[4] },
    "w0", "w", "hits", "recalls", "confirms":[ts], "touched",
    "cluster", "level":"short|long|perm", "silent": false
  }],
  "edges": [{ "key","a","b","s": [-1,1], "created","lastHit" }],
  "counters": { "seq", "recall" },
  "lastRecall": { "at", "query", "seed", "ctx", "hits":[id] }   // 可视化回放用
}
```

**校准快照（`cal`）是冻结的**。新增节点一律用 `cal` 算 `z`，绝不用实时统计量。
理由：`z` 一旦随库增长而漂移，历史边全部失效。要重算就显式 `recalibrate` 并重建边。

---

## 3. 核心公式

```js
// 权重：幂律衰减（Rubin & Wenzel 1996 的实证形式），永不为负、永不归零
w(t) = w0 · (1 + ageDays/τ)^(-d)          d≈0.5, τ≈0.5d

// 影响是流量不是存量
F_ij(t) = s_ij · a_j(t)                    s 落盘，a 现算

// 光晕相似度：相对当前心境的偏移，再按离散度收缩
δ_i = z_i − μ(t)/sd                        cos(shrink(δ_i,spread_i), shrink(δ_j,spread_j))

// 召回：直接匹配 + 扩散
A_i = seedBoost·textSim + 0.6·max(0,glowSim) + Σ_j s_ji·A_j·hopDecay^hop·0.5

// 采样：温度必须乘在归一化分数上（⚠️ 见 5.2）
draw = γ · normalize(A) + Gumbel()

// 闸一：心境向基线回归 + 负载饱和
μ ← μ0 + (μ−μ0)·2^(−Δt/halfLife)
scale = 1/(1 + max(0, load−clamp)·0.35)

// 闸二：阻力挂在入选阈门上，不动权重
F(x) = Fmax·(1−e^(−kx))                    x = 簇熵（=「年龄」）
θ = base + (1−base)·0.6·F/Fmax              base=0.55
升级需 score ≥ θ 且 confirmGate 通过

// 闸三：随机舍入保均值
Δw = sign(d)·step·(floor(q) + [rand<frac])
```

---

## 4. 三个关键设计决定（改了会连锁崩）

### 4.1 影响是「流量」，不是「存量」
边 `s_ij` 落盘（慢变），激活 `a_j` 每次现算（快变）。
把 `F` 存下来 = 每次检索都改图 = 不可回滚、不可调试。**这条不能退让。**

### 4.2 光晕是「云」不是「点」
存 `raw + spread + z` 三份。`spread` 做收缩（越糊向量越短），也做「既视感」判据。
只用点、只做全局标准化，余弦会退化成常数（实测所有节点挤在 0.95~0.999）。

### 4.3 累积阻力挂在「入选闸门」，不挂在更新律
原来的写法 `F=e^x` 让可塑性在 x=20 时变 2e-9，人格冻死。
挪到闸门上之后：**已有权重一个都不动，只是「什么算人生大事」的门槛越来越高**。
测试 `闸二 阻力不改已有权重` 就是钉死这条的。

---

## 5. 踩过的坑（症状 / 根因 / 修法 / 防复发）

### 5.1 `required: false` 让整个 bundle 变 failed —— 最贵的一次
- **症状**：插件页显示异常，`list_plugins` 里 `fiberPhase: "failed"`，
  `diagnostic: "unsupported JSON schema: parameters.when.required must be true when present"`。
  **不是坏一个工具，是整个包一个工具都没注册。**
- **根因**：DSH 的 `defineTool` 参数 DSL 里，可选参数必须**直接省略** `required`，
  写 `false` 直接抛错。白名单只有
  `type/required/description/title/default/examples/enum/items/properties/additionalProperties/oneOf`。
- **修法**：全部删除 `required: false`。
- **防复发**：`test/run.mjs` 里的 *DSL 守卫* 断言会遍历所有工具规格，
  发现 `required !== true` 就红。**别删这条测试。**

### 5.2 温度写反了
- **症状**：`seedGamma` 调到 60 和 0.5，结果几乎没差别；top1 命中率像随机。
- **根因**：写成 `score / gamma`，γ 越大越随机——与「越稳」完全相反。
- **修法**：`gamma * normalize(score) + Gumbel()`，归一化用候选池的 min/max。
- **防复发**：断言「直接命中要压住纯联想（seedBoost）」——写反了这条必红。

### 5.3 簇名是汉字二元组碎片
- **症状**：自动标签出现 `赌徒·徒破`、`养的·的多`、`边预·算卡`。
- **根因**：没有分词器，`atoms()` 只出二元组，「赌徒破产」被切成「赌徒/徒破/破产」。
- **修法**：三条一起上——含虚词字判死（`的/了/是/在/把…`）、共字去重（两个词共用字只留分高的）、
  IDF 压泛词；单节点簇**不打标签**。
- **残余**：三字以上词仍会被切（`边预算`→`边预/算卡`）。这是无分词器的固有代价，接受。

### 5.4 pnpm 的 `file:` 依赖是拷贝，不是软链
- **症状**：改了工作区代码，运行中的插件行为不变。
- **根因**：profile 用 `inject` 模式，`node_modules/dsh-starmap` 是**复制**进去的。
- **修法**：改完必须 `cp -a lib/. <profile>/node_modules/dsh-starmap/lib/`，
  然后 `plugin_manager set_plugin` 对 `include:starmap` 做 disable→enable 触发热重载。
- **注意**：`include:starmap` 才是 entryId，传 `starmap` 会 `unknown-plugin`。

### 5.5 安装时文件锁会清空注入依赖
- **症状**：`pnpm install` 报 `failed to remove existing directory ... os error 32`，
  之后 `node_modules/dsh-wxbot` 变成空目录。
- **根因**：DSH 正在运行，持有目录句柄。
- **修法**：关掉 DSH 再 install；或从工作区把该包内容拷回去（本包无依赖，整包拷贝即可）。
  装完务必逐个 `require.resolve(<pkg>/package.json)` 验证 30 个依赖都在。

### 5.6 灰尘粒子贴镜头会变成灰色大方块
- **症状**：画面上出现几十像素的灰方块。
- **根因**：透视投影 `k = fov/depth`，粒子飘到 depth≈40 时尺寸爆炸。
- **修法**：`if (k > 9) continue;` 且 `size = min(2.4, ...)`。

---

### 5.7 模型流的字段名是 `text-delta`，不是 `text`
- **症状**：`llm.stream()` 跑完不报错，但拿到的文本是空，reason 是 `empty-completion`。
- **根因**：这个宿主版本的分片类型是 `block-start / reasoning-delta / text-delta / block-end / usage / finish`。
  照抄 `chunk.type === 'text'` 会一个字都收不到。
- **排查手法**：在失败 reason 里带上分片类型统计，一次就能看见：
  `empty-completion[block-start×2,reasoning-delta×231,text-delta×141,...]`
- **修法**：三种都认——`text | text-delta | content-delta`，字段依次取 `delta / text / content / value`。

### 5.8 相对 cwd 解析到了宿主进程目录，把数据写进 profile
- **症状**：测试时传 `cwd: "dsh-starmap/.tmp-absorb4"`，结果图文件出现在
  `~/.dsh/profiles/desktop/dsh-starmap/.tmp-absorb4/.dshstarmap/`。
- **根因**：插件的 `resolveCwd` 直接用了 `process.cwd()`——那是**宿主进程**的目录（profile），
  不是会话工作区。热重载的插件还拿不到 `agent/session-start` 给的 `activeCwd`。
- **修法**：解析顺序 = 绝对路径 → 会话工作区 → 配置的 `workspaceRoot`；**三者都没有就抛错拒写**。
  宁可让用户看到一条明确报错，也不许把记忆写进 DSH 的 profile。
- **配置**：profile 的 `cordis.patch.yml` 里给 `id: starmap` 加 `workspaceRoot`。

### 5.9 PPR 之后"直接匹配被联想压住"又回来了
- **症状**：query `尴尬 演示` 命中一条几乎逐字的记忆，但它排第 3。
- **根因**：v1 用 `seedBoost` 乘法拉开差距；v2 换成归一化扩散后，
  分数改成 `flow + 0.35×dir`，flow 的量级（0.2~0.5）盖过了 `0.35×dir`。
- **修法**：改成**凸组合** `flow×(1−w) + w×dir`，`w = 0.6`。
  流量和直接匹配被拉回同一尺度，直接匹配强的时候不会再被联想淹没。
- **防复发**：新增断言「部分线索也要压住联想」（用 `焦虑 排查` 这种不完整线索）。

---

### 5.10 全屏 overlay 只有一个关闭按钮 = 可能永久卡死
- **症状**：点 ✦ 能进星图，但关不掉，只能强杀 DSH 进程。
- **根因**：面板写成 `position:fixed; inset:0`，整个应用被盖住，唯一出口是右上角那个 ✕。
  一旦层级/事件/渲染出任何问题（`shell.overlay` 层的 `pointer-events`、被别的浮层压住、
  组件重挂导致状态错乱），就没有第二条路。
- **修法（四条退路，缺一不可）**：
  1. 右上角 ✕；2. `Esc`；3. 点遮罩；4. 再点一次 ✦（开关式，图标变 ✕）。
  面板本身从全屏改成**有边界的浮窗**（`min(92vw,1080px) × min(84vh,720px)`），
  并在遮罩和窗口上都显式 `pointerEvents:'auto'`，不吃 overlay 层的继承。
- **规矩**：任何盖住整个应用的 UI，必须至少有两条互相独立的退出路径。

### 5.11 换成全局库那天，旧的工作区库「凭空消失」
- **症状**：界面显示 0 事件。
- **根因**：`homeOf` 默认改成 `<DSH_HOME>/starmap` 之后，老布局的 `<工作区>/.dshstarmap/graph.json`
  再也没人读。不是数据丢了，是没人去搬。
- **修法**：`open()` 里做一次懒迁移——全局库为空、且工作区旧库存在、且两边不是同一个目录时，
  把旧图整份接过来并落盘。只搬一次，之后以全局库为准。
- **教训**：**改存储位置 = 数据迁移事件**，必须在同一次提交里做，不能等用户发现。

---

### 5.12 挂了半年的钩子其实不存在：`agent/session-start`
- **症状**：`starmap_state` 里心境永远是 `0.000`、簇从没在会话开始时自动重算；可代码里明明写着会话开始的维护与心境简报。
- **根因**：`ctx.on('agent/session-start', …)` 这个事件名是**猜的**。把安装目录（`app.asar`，6995 个 .js/.md/.ts/.json）
  全量搜了一遍，`agent/session-start` **0 命中**。DSH 的真实词表只有 `agent/*` 十二个
  （`created / disposed / status / turn-stopping / pre-step / request / assistant-stream / error / inbox/*`），
  声明在 `dsh-agent/src/runtime-types.ts`。
- **修法**：会话开始改用 `agent/created`（payload 同样是 `{agent, source, signal}`，`agent.session.header.cwd` 照旧可用）。
- **防复发**：测试断言三个真钩子都在，并且 **`agent/session-start` 不许再挂**。
- **教训**：**钩子名 / 路由名这类字符串，必须找到声明处再写，不能凭直觉拼。**

### 5.13 手动导入踩的三颗地雷（`action:'now'` 这条路径）
1. **会话 id 不一定在 `record.id`**：`listSessions()` 的记录里 id 可能在 `record.id`，也可能只挂在 `header.id`。
   只取前者 → `sessionId=undefined` → 报「找不到可导入的会话」，而候选其实有 144 场。
   修：`record.id ?? header.id`；并把「候选 / 同工作区 / 可用」计数打进错误信息（这次就是靠它定位的）。
2. **`open()` 是 `registerTools` 里的闭包**，模块级函数调不到 → `open is not defined`。
   修：钩子/自动导入路径直接用 `loadGraph(home)` + `basename(cwd)`，**不要复制 `open()`**（里面还有老布局迁移逻辑）。
3. **插件中途重载后 `activeSessionId` 为空**：手动导入必须能退化到「本工作区最近一场会话」，
   否则「点一下就导当前对话」在新进程里永远失败。

---

## 6. 测试

```bash
node test/run.mjs     # 85 条（2026-11-28 实测 85/85）
```

覆盖矩阵：

| 区块 | 覆盖点 |
|---|---|
| 入口导出 | `name / inject / apply` 存在；`inject` = `['tools','llm','agentDefaultModel']` |
| 情绪层 | 否定翻转、程度副词放大向量、糊度、零向量余弦=0；批量解析宽容/夹紧 |
| 文本层 | 二元组相似度、确定性种子、PRNG 同序列 |
| 存储层 | 原子写、损坏→备份→空图、journal 重放 |
| 图结构 | 合并、**边预算**、分簇（只认主题+时段）、簇熵、幂律不为负、`addEdge` 去重 |
| 三道闸 | 回归/饱和、阻力不动权重、随机舍入保均值、k-of-n 拒绝 |
| 召回 | 四种状态、同情境可复现、换情境换种子、seedBoost |
| 可视化 | 数据面、八条交互钩子、布局两条（散成云 / 大簇占更大空间）、浮窗四条退路 |
| 插件面 | mock ctx 注册工具（**当前断言只要求 `>= 6` 且含 6 个具名，没钉住 11**）、DSL 守卫 |
| 端到端 | write→recall→state→ablate→viz 全通 |

> 不标“每块各几条”——那种数字写完就过时，还互相打架。**总数以 `node test/run.mjs` 输出为准**（当前 79/79）。

**规矩：先写会红的断言，再补实现。** 上面 5.1/5.2 两个 bug 都是测试挣来的。

---

## 7. 插件契约备忘

- `apply(ctx, config)`：`ctx.tools.register(defineTool(spec))`、`ctx.on('agent/created', fn)`（**不是** `agent/session-start`，见 5.12）。
- **`inject = ['tools', 'llm', 'agentDefaultModel']`**：DSH 的 ctx 是严格 getter，
  没写进 inject 的服务读一下就会抛异常（不是返回 undefined）。
- 调模型：`const sel = ctx.agentDefaultModel.currentSelection()` 拿 provider/model，
  `ctx.llm.stream({provider, model, sessionId, messages, system, temperature, signal})` 收流。
- 图片：`ctx.get('attachments').saveImages([{data: Uint8Array, mediaType}])` → 引用，
  再作为 `{type:'image', attachment: ref}` 放进消息 content。
- `config.defineToolOverride` 是**测试缝**，生产不传。
- `inject` 只有三个：`['tools', 'llm', 'agentDefaultModel']`（DSH 的 ctx 是严格 getter，漏写一个读它就抛，不是 undefined）。
- 所有钩子必须 `try/catch` + `logger.warn`，**任何失败都不许阻断会话启动**。
- 会话开始做：心境回归 → 重分簇 → 衰减 → 升级判定 → 落盘 →（可选）注入 200 字心境简报。
  简报里必须写「不作事实依据」，这是叙事轨/事实轨隔离的硬要求。

---

## 8. 性能

- 单帧渲染 ≈ 1.2 ms（28 节点 / 1372 粒子 / 67 边）。
- 浏览器把后台标签页限流时 HUD 会掉到 8~30 fps，**不代表代码慢**——先测 `render()` 耗时再优化。
- 规模上限（未做）：节点 > 2000 时应收敛为空间分桶 + 边采样；当前每帧 O(N + E)。

---

## 9. 未完成 / 下一步

> 下面大部分已经有了**完整设计稿**，见第 10 节。先读 10，再动手；10.8 的冲突清单会咬人。

1. ~~**桥候选（顿悟）**~~ —— **已落地（0.9.x）**：`starmap_bridges` 离线扫「光晕像、无边、跨簇、3–5 跳」的节点对，写进 `graph.bridges`，会话开始时出现在「疙瘩」提示里（`keep:false` 只扫不记）。
2. ~~**真正的事件切分**~~ —— **已落地（0.9.x）**：`segment.js` 双路——模型（文本+图像）优先，失败回退本地「预测-误差」；`starmap_import` 默认本地。
3. **召回历史**：`lastRecall` 只存最近一次；要做「回忆轨迹」得存一个 ring buffer。
4. **触屏双指**（第 9 条）、**录 GIF**（第 10 条）。
5. **recalibrate 独立工具**：`graph.js · calibrateGraph()` 早已存在（`relink` / `reglow` 都在用），只是还没包成单独的工具。
6. 可视化在 > 2000 节点时的降级策略。

---

## 10. v2 实现记录（已落地）

> **状态：已实现并上线（0.3.0）。** 59 条断言全绿。
> 这一节既是施工图，也是"实现时跟设计稿哪里不一样"的交代。
> 视频切分按用户要求**没做**；文本+图像切分走模型；正负情绪都带抗逆，正向更弱更慢。

### 10.0 实现时改掉的三处（设计稿 → 实际）

1. **切分默认调模型**（设计稿里是零成本 n-gram）。用户拍板"先完成功能性"，所以：
   模型可用就走模型，不可用自动回退本地预测-误差，`note` 里写明原因。
2. **正向也有抗逆项**（设计稿写的是"无抗逆"）。用户补充"正向也该趋向归于平静"，
   于是 `Rmax_pos = 0.3 × Rmax_neg`、`R0_pos > 0`，但 `λ_pos = λ_neg / 3`——开心依然散得慢。
3. **合并阈值实现为硬阈值**，不是公式里的 σ(...) 概率。理由：可解释、可测；
   概率版等有真实数据再换。

---

## 10bis. 设计稿（保留原文，便于对照）

> 以下是实现前的设计稿。已实现的部分见上一节；未实现的是 10.1 的视频通道。

### 10.1 事件切分：预测-比较误差 + 多模态融合

**问题**（写设计稿时；现已由 `segment.js` 双路实现取代）：当时的 `segment()` 按空行/句子切，是占位实现，不是切分。

**理论**：事件切分 ≈ 预测编码——在"预测失败"的地方切一刀（Zacks 的事件切分理论）。

**零成本的落地路线**（不能调模型，否则打破「不花 token」这个不变量）：

```
在线 n-gram 预测器 M 当"预期"，逐块算惊讶度：
    S_t = (1/|c_t|) · Σ_{x∈c_t} −log P_M(x | 前文)
    θ_seg = Q_p(S)                      分位数自校准
    边界条件：S_t > θ_seg 且 S_{t-1} > θ_seg    （迟滞，防抖）
M 随读随学（在线更新），不需要预训练
```

**多模态协同**——判据是**边界是否重合**，不是语义像不像：

| 关系 | 判据 | 建法 |
|---|---|---|
| 紧密关联 | 两模态边界时间差 < Δ_t **且** 内容相似 | 合并为**一个节点**，通道写入 `channels:["text","audio"]`，共享一份光晕 |
| 松散关联 | 只有语义相似，边界不重合 | **不合并**，建弱跨模态边 `s≈0.3`，靠反复共激活再升格 |

语音通道出边界：静音段长度 + 音高/能量的一阶差分突变。
视频通道出边界：镜头差分（帧间直方图距离）。
融合是**分数加权**（`S = Σ g_m S_m`），不是强行对齐——强行对齐会把松散关系错判成紧密。

**关键**：切分和相似度用同一把尺子。

```
sim(i,j) = exp( −H(c_i | M_j) )      用同一个预测模型算"给对方多少意外"
```

切分看**边界处**的误差，相似度看**跨事件**的误差。合并判据因此也就有了。

- 落点：`text.js` 新增 `NgramPredictor`；`index.js` 的 `segment()` 重写；schema 加 `channels`
- 风险：中文二元组的 n-gram 对长句的惊讶度不敏感，可能需要 3-gram 混合

### 10.2 传播受限：归一化扩散 + 宽度预算

**问题**：现在的 BFS 有两个毛病——每条路径都累加（图越密越爆炸），且波会顺着桥**回流**到源头（"逆向回音"）。

**换成带重启的归一化扩散（PPR 形式）**：

```
a⁰ = 归一化的种子激活
a ← normalize( ρ · D⁻¹W · a + (1−ρ) · a⁰ )
每跳只保留 top-B 个节点，其余丢弃                ← 宽度预算，硬限制
```

- **总质量恒为 1** → 无论图多密，活跃量有上界，不可能"越扩散越多"
- `(1−ρ)a⁰` 的重启项天然压制回流，逆向回音自己就衰减了
- `B` 就是"传播太广"的解，而且是**硬**约束，不靠调参

**距离别用跳数**：跳数不知道中间是宽路还是窄路。用等效电阻 `R_eff`：

```
κ(d) = exp(−λ·d),   d = R_eff(i,j)
λ 用两两 R_eff 的中位数标定一次，不要手拍
```

高权重簇的距离衰减问题由此消解：稠密簇内部 `R_eff` 天然小，不需要单独给"高权重簇"设一个系数。

- 落点：`recall.js` 的 `recall()` 核心（替换 BFS 那段）+ `graph.js` 加 `laplacian()`/`effectiveResistance()`
- 风险：**所有召回排序会变**，`seedGamma` 必须重标定

### 10.3 合并：父子节点 + 否决项

**规则**：

```
P_merge = σ( a·sim − b·distinct + c·ln(1+Δt/τ) − d·(recalls_i + recalls_j) )
```

- `Δt` 项：时间越久越容易合并（用户方向）
- **`recalls` 项（本项目补的）**：被反复想起来的事**反而更清晰**，不会因为老就糊。
  没有这一项会退化成"越久越糊 → 什么都合并"
- `distinct` **否决**：`max_k |g_ik − g_jk| / σ_k`（四维情绪 + 实体/数字/专名），
  任一维显著不同 → **无条件拒绝合并**。这是用户要求的"单一特征值明显不同则拒绝"
- **合并方式：不删节点，建父子**
  - 新建 meta node，`children` 保留（事实轨一个字节不动）
  - `meta.spread ↑`（糊度就是合并的痕迹）
  - `meta.w = max(children.w)`，`children.w *= 0.4`
  - `meta.derived_from` 指向全部子节点的原始出处

这样"叙事轨越久越合并、双轨误差越大"是**结构性产生**的，不需要单独维护一个误差量。

- 落点：`graph.js` 新增 `maybeMerge()`；schema 加 `parent / children / mergedInto`
- **副作用**：合并会改变节点数与簇熵（=「年龄」），闸二的阈值跟着动 —— 这是耦合，必须联动测

### 10.4 情绪抗逆性（非对称调节）

**问题**：现在的 `revertMood()` 是对称指数回归，太糙。人不是这样。

**用户给的机制**：
- 正向情绪持续得久（趋利避害，会主动想开心的事）
- 负向沉浸超限后，会**自然想起相反的事**把自己拉回正向
- **抗逆性从负面之初就存在**，时间越长越显著
- 情绪回归不是自然发生的，是被更深层机制调控的

**模型**（带状态）：

```
正向 (v > 0)：  dμ/dt = −λ_pos · (μ − μ0)
负向 (v < 0)：  dμ/dt = −[λ_neg + r(τ)] · (μ − μ0)·sign
                r(τ) = R₀ + (R_max − R₀)(1 − e^(−τ/τ_r))
                τ = 沉浸时长 = now − negSince
```

- `R₀ > 0`：抗逆性**从负面之初就存在**（不能从 0 起）
- `r(τ)` 随时间增长：越沉浸，反向拉力越强
- 外加**对抗性召回偏置**：负向沉浸超阈时，召回分数加 `+β·(1 − cos(δ_i, μ))`
  —— 它开始**主动想反的事**。只改 μ 的数值做不到这一点

**已确认的默认（用户拍板）**：`λ_pos ≈ λ_neg / 3`，**正向不设抗逆项**。
理由：趋利避害，开心的事就该散得慢；正向没有"自救"的需求。

需要新增状态：`mood.negSince`（连续负效价起点）、`mood.immersion`。
`revertMood()` → `advanceMood(state, now, opts)`，变成有状态推进。

- 落点：`gates.js` 的闸一整体替换；`recall.js` 的 `biasGain` 加 counter-bias 项
- **代价**：闸一现有 3 条断言全部要重写（见 10.8）

### 10.5 人格三层积分器

**用户要求**：有一个人格基线；短时强扰动 → 短时人格变化 → 回归；长时强扰动 → 长期漂移甚至基线改变；显著超阈才触发漂移。

**三层**：

```
μ    心境      (小时)   ← 现在的快变量
π    近期自我   (周)     π ← π + α(μ − π),  α ≈ 1/7d
μ0   人格基线   (月)     仅当 |π − μ0| > θ_d 持续 > T_d:
                            μ0 ← μ0 + κ·(π − μ0)
                            κ ∝ 1/(1 + F(x))        ← 复用闸二的累积阻力
```

- **短时强扰动**：π 动，μ0 不动；μ 一回落，π 跟着回落 → "短时人格变化，最终回归基线"
- **长时强扰动**：π 持续偏离 → 触发 μ0 更新 → "人格基线改变"
- **越老越难漂**：κ 被 F(x) 压住 —— 不用另外发明"人格稳定性"参数，阻力就是那个参数

- 落点：`gates.js` 新增 `advancePersona()`；`resistance()` 需要对外暴露给 mood 层
- 风险：μ / π / μ0 三层的时间常数如果不拉开一个数量级，会出现"人格追着心情跑"

### 10.6 跳跃溯洄（skip edge）

**用户要求**：高度相似的簇可越过中间节点直接共振；但子节点流量衰减加快；子节点扩散上限受母节点与相似簇整体权重限制。

```
建边：跨簇、无直连边、光晕相似 top-2、图距 3–5
强度：s_skip = cos_glow² · w_src · mean(w_簇j) · θ_skip
代价：走过 skip 边后，后续衰减用 ρ²          ← 子节点流量衰减加快
预算：每个波最多 2 条，且禁止连续两次跳     ← 防连锁跳跃
```

配合 10.2 的质量守恒：跳边**不增加总流量**，只是换条路走。否则跳边一多就爆。

这条同时就是「桥候选」的运行时实现——桥是**离线找**的，溯洄是**在线走**的，共用同一批边。

- 落点：`graph.js` 建边时加 `kind:"skip"`；`recall.js` 传播时区分边类型与衰减

### 10.7 已确认的决策

| # | 决策 | 谁定的 |
|---|---|---|
| 1 | 本轮不改代码，只写进 devlog | 用户 |
| 2 | 正向情绪 `λ_pos ≈ λ_neg / 3`，无抗逆项，`R₀ > 0` | 用户 |
| 3 | 传播用**质量守恒 + 宽度预算**，不用调参去压 | 本鱼，待用户复核 |
| 4 | 合并**不删节点**，建父子，事实轨不动 | 本鱼，待用户复核 |
| 5 | 人格漂移的 κ 复用闸二的 `F(x)` | 本鱼，待用户复核 |

### 10.8 会打架的地方（必须一起改）

| 冲突 | 怎么处理 |
|---|---|
| **闸一的断言要重写** | 现在「两个半衰期剩 1/4」是对称衰减的断言。有状态系统必须改成**序列测试**（连续推进 N 天，看负向是否比正向回得快） |
| **闸二要借出去** | 10.5 让阻力去管人格漂移，`resistance()` 必须暴露；否则「记性变固执」和「人格乱漂」互相矛盾 |
| **守恒会改所有排序** | 10.2 一上，`seedGamma` 全部失效，要重标定；「直接命中压住联想」那条断言**可能先红**，别急着调 γ，先确认是路径变了还是分数尺度变了 |
| **合并会改簇熵** | 节点数变了 → 簇熵（=年龄）变 → 闸二阈值变。10.3 和闸二必须联动测 |
| **切分依赖多模态** | 现在只有文本通道。语音/视频要先有 pipeline 才能谈「紧密/松散」 |

### 10.9 建议的落地顺序

```
1. 10.2 传播守恒      ← 独立、可单测、不依赖其它改动
2. 10.4 情绪抗逆      ← 独立、纯数学，但要重写闸一断言
3. 10.5 三层人格      ← 依赖 10.4 的状态机
4. 10.6 跳跃溯洄      ← 依赖 10.2 的守恒律
5. 10.1 事件切分      ← 需要新写 NgramPredictor，影响 segment()
6. 10.3 合并          ← 依赖 10.1 的相似度，且会动闸二
```

每一步的验收线：

- 10.2：同一 cue 跑 200 次，`Σa` 恒等；稠密图上不再出现"人人都在前 5"
- 10.4：负向情绪在 `τ > τ_r` 后回归速度显著快于正向（序列测试）
- 10.5：短时尖峰后 π 回到 μ0 的 90% 以内；长时偏离后 μ0 确实移动
- 10.6：跳边触发的路径长度 ≥3 跳，且总流量不增
- 10.1：切出来的块**大多内含完整起伏**（人评），不是单句
- 10.3：合并后事实轨字节不变，叙事轨 spread 上升

### 10.10 仍未定

1. **正向情绪的抗逆性**——本轮按"无抗逆"实现，但人开心久了会不会也主动去找平静？未验证。
2. **`τ_r` 与 `R_max` 的量纲**——是"小时"还是"事件数"？沉浸该按墙钟时间还是按被唤醒次数计？倾向后者，但没数据。
3. **合并的阈值 `σ_k`**——情绪四维的尺度不同，`σ_k` 用校准快照的 `sd` 还是另算，待定。
4. **多模态的 `g_m` 权重**——三个模态的边界可靠性谁高？需要真实数据。
5. **跳跃预算 2 条**是拍的，需要在线看"顿悟命中率"再调。

---

## 11. 多级记忆（会话 / 工作区 / 全局）——已落地

> 用户提出三级星图，并给了三个方案。下面先说结论，再说为什么三个方案都绕了远路。

### 12.1 三个方案共同的前提是错的

三个方案都隐含一个假设：**"视图"和"副本"是一回事**。

- 方案一（参数激活）：怕全局权重被其它工作区污染 → 所以要"提取、重新切分、单独绘图"。
- 方案二（全局单图）：怕 token 随事件增长 → 所以要"衡量增幅"。
- 方案三（会话级）：要"按时间戳对齐、重新拆散、叠加" → 才得到上一级。

一旦把"视图"当成"副本"，这三个成本全是自找的。

### 12.2 提议：一份事件库，三个视图（单库多视图）

```
数据层：一张事件库（append-only），节点带 scope
    node.scope = { s: sessionId | null, w: workspaceId, g: 'global' }

视图层：三个过滤器，不改数据
    session    → 只看本会话创建的节点
    workspace  → 只看 scope.w === 当前工作区
    global     → 全看

氛围层：三级各有自己的情绪状态（唯一必须独立的东西）
    moods.session   半衰期 ~2h      （一场对话的心情）
    moods.workspace 半衰期 ~30h     （这个项目的心情）
    moods.global    半衰期 ~30d     （长期底色）
```

**为什么三个担心自动消失：**

| 用户的担心 | 单库下为什么不存在 |
|---|---|
| 全局权重被别的工作区污染 | 节点权重只由**自己的衰减和召回**决定，跨区节点只有你允许跨区连边时才参与。视图只过滤候选，不改权重。 |
| 要重新切分、代价大 | 切分属于**数据层**，只做一次。视图不碰数据。 |
| token 随事件增长 | 召回是 top-k，成本与库大小无关（工程上靠 ANN 索引 + 传播宽度预算）。增长的是**入库成本**（每次 absorb 的切分），不是每次对话的成本。 |
| 时间戳对齐 / 重新拆散 / 叠加 | 只有把视图当副本才需要对。单库里同一时刻多个事件天然共存。 |

### 12.3 三级之间怎么联动（三条规定）

1. **传播单向**：session 的节点可以向 workspace "提名"（贡献权重），workspace 可以提名 global；
   **上层永远不能反向改写下层**。这和「叙事轨不许覆盖事实轨」是同一条规矩。
2. **情绪不共享**：三套状态各自推进、各有半衰期。用全局的心情去解读一次会话，是错位的。
3. **身份不复制**：同一件事只存一份，靠 `scope` 决定"在哪些视图里出现"，
   而不是"在每个视图里各存一份"。跨工作区的相似事件用**跳边/桥候选**识别为 twin，
   在 global 视图里聚类显示——不合并数据。

### 12.4 唯一真正的难题：并发写

单库的最大风险不是架构，是**多个会话同时写同一个文件**。

方案：**每会话一个 append-only 日志，全局是物化视图**。

```
<DSH_HOME>/starmap/
    events/<sessionId>.jsonl     ← 每个会话只追加，天然无冲突
    view.global.json             ← 定期（session-start / sweep）物化合并
    view.workspace.<id>.json     ← 同上
```

- 写：只追加自己的日志，永不加锁。
- 读：读物化视图；视图落后最多一次 sweep。
- 冲突：不存在——同一个事件只可能由一个会话创建。

这就是 event sourcing：**事实是日志，视图是缓存**。

### 12.5 改造清单（约 300 行 + 迁移）

| 文件 | 改什么 |
|---|---|
| `store.js` | 增加 `events/<sid>.jsonl` 追加器 + `materialize()` 合并到视图 |
| `graph.js` | 节点加 `scope`；`addNode` 从当前会话取 scope |
| `recall.js` | `recall(..., {view})` 过滤候选 |
| `gates.js` | `mood` → `moods.{session,workspace,global}`，各自推进 |
| `index.js` | 12 个工具都加 `view` 参数（默认 workspace）；会话开始（`agent/created`）推进三套情绪 |
| 迁移 | 现有 `graph.json` 全部节点打 `scope.w = 当前工作区`、`scope.s = null`（历史不可追溯，如实标注） |

### 12.6 对用户三个方案的裁决

- **方案一**"单独重算某工作区的图作为可选补充" —— 在单库里就是「过滤 + 重新分簇」，成本极低，
  可以做成一个可选视图，但不该是主路径。
- **方案二**"只用全局" —— 方向对（全面），但"token 会涨"的担心错位了；真正该控制的是召回预算。
- **方案三**"会话级为主、再叠加" —— 概念上最接近，但"对齐/拆散/叠加"是把视图当副本才需要的动作。
  采纳它的"会话级"作为**最小写入单元**，驳回它的"叠加合成"。

**结论：做成第四个方案——单库多视图 + 每会话日志 + 物化视图。**

---

### 11.7 实现记录（0.5.0 已落地部分）

| 做了 | 落点 |
|---|---|
| 全局库（默认） | `store.js: globalHome() / homeOf()`，`<DSH_HOME>/starmap/graph.json` |
| 节点带 scope | `graph.js: addNode(scope)`，写入时带 `{w: 工作区, s: 会话}` |
| 三视图过滤 | `graph.js: filterView()`，只过滤候选、共享节点引用 |
| 工具 `view` 参数 | `recall` / `state`，默认 `global` |
| 只读 HTTP 接口 | `GET /api/dsh-starmap/view?view=...`（`ctx.inject(['webServer'])`） |
| DSH 内置界面 | `lib/client.js` → `slots.inject('shell.overlay')`，右下角 ✦，三个视图按钮 |
| 布局下沉到 host | `lib/layout.js: layout3d()`（确定性，无随机） |

**后来补上了**（0.9.x，已不是设计稿）：每会话 append-only 日志 + 物化视图已是现实——
`lib/journal.js`（161 行）按会话写 `events/<sid>.jsonl`；`store.js` 存档时 `diff()` 出增量、
`appendRecord()` 追加，读图时 `readRecords()` 重放视图之后的记录，于是 last-writer-wins 变成「谁写的都不丢」。
**已补上**（0.9.x）：三级心境（`session / workspace / global`，半衰期 2h / 30h / 720h），`recall` 按 `view` 取对应层；`graph.mood` 是 `moods.global` 的镜像。

**客户端插件的接法**（下次别再摸一遍）：
```js
window.__ModuleLoader__.load({ id, factory: require => { const React = require('react'); ...
  return { inject: ['slots'], apply(ctx) {
    ctx.slots.inject('shell.overlay', function* () {
      yield ctx.slots.register({ name: 'shell.overlay', id: 'starmap', order: 1200 }, Component)
    })
  }}})
```
`package.json` 要同时给 `exports['./client']` 和 `dsh.client = { platform:'web', inject:[...] }`。
可用 slot 名（从已装插件里扒到的）：`shell.overlay`、`settings.section`、`shell.leading`、
`sidebar.panellist`、`sidebar.right.pane.tab`、`conversation.composer.dock`、`main`。

**验证边界**：host 接口用 `curl` 验过（200 + 正常 JSON）；
客户端界面**没能在自动化浏览器里验**——GUI 有 token 鉴权，ego 浏览器是未登录会话，
只能看到 `dsh web authentication required`。要确认 ✦ 按钮，得刷新自己的 DSH 窗口。

---

## 12. 给接手者的顺序建议

1. 先跑 `node test/run.mjs`，确认绿。
2. 读 `gates.js`（三道闸是最容易被后续优化改坏的部分）。
3. 读 `recall.js` 的 `recall()`，特别注意温度那两行。
4. 改完代码：跑测试 → `cp` 到 profile → 对 `include:starmap` disable/enable → 用 `starmap_state` 验证。
5. 任何新坑，写进这份第 5 节，带**症状**，因为下一个人只会搜症状。

---

## 13. 0.9.0 · 意识海（渲染层整体重写）

> 用户给了两条参考：一条是「3D 可自由环视的意识海」，一条是「粒子 + 泛光 + 流光的记忆星图」。
> 旧界面是 Canvas2D 手写投影：600 个节点只能跑到 25–30fps，发光只能靠叠半透明圆，
> 而且 `viz.js` 和 `client.js` **各有一份渲染**，改一处忘一处。

### 13.1 新分层（一份实现，三种交付）

```
lib/galaxy.js  浏览器 IIFE：WebGL2 引擎（星/尘/星云/边/流光/泛光/相机/拾取）
lib/app.js     浏览器：页面交互（HUD 文案、标签排版、时间轴、信息卡、存图）
lib/page.js    宿主：HTML 外壳 + CSS + 把上面两份内联或外链
lib/client.js  DSH 浮窗：右下角 ✦ → iframe 指向实时页（不再自己画）
```

- **导出**（`starmap_viz`）：数据、引擎、应用层全部内联 → 双击就开，不联网
- **实时**：`/api/dsh-starmap/view?format=html` 出页面，`/api/dsh-starmap/galaxy.js` 出引擎
- **浮窗**：`iframe src="/api/dsh-starmap/view?format=html&view=global"`

三条路径是同一份页面代码，所以「导出的样子」和「DSH 里看到的样子」不会再漂移。

### 13.2 引擎要点

- 星与星云走 `drawArraysInstanced`（实例化四边形），尘与流光走 `POINTS`
- 边**烘成 7 段二次贝塞尔折线**：直边在 3D 里像蜘蛛网，弯一点才像神经；流光点用同一组控制点
- 泛光：亮部阈值 → 1/2 分辨率两趟 9-tap 高斯 → 1/4 分辨率再两趟 → 合成时相加
- **深度雾**：`alpha *= clamp(1.45 - clip.w/uFit, 0.10, 1)`；没有深度线索时 600 颗星会糊成一张海报
- 权重不落盘到 GPU 之外：`w(t)=w0·(1+age/τ)^-d` 在时间轴拖动时重算 meta 缓冲
- 情绪色五段：`深蓝 → 青 → 淡紫白 → 琥珀 → 珊瑚`（中性值必须留一个「淡紫白」，否则满屏黑白）
- 调参旋钮：`engine.tune({exposure, bloomAmp, threshold, nebula})`，改完立刻生效，不用重开页面

### 13.3 这一轮踩的坑（症状 / 根因 / 修法）

1. **`program link failed: FRAGMENT varying vUv does not match any VERTEX varying`**
   后处理全屏三角形沿用了旧的 `VS_QUAD`，它没输出 `vUv`；`FS_DOWN / FS_BLUR / FS_COMPOSITE` 都在读它。修：`vUv = aCorner*0.5+0.5`。

2. **600 个节点串成十几条「项链」**
   布局的簇内抖动是 `((index*k)%997)/997`，三个轴用不同 k → 同一簇的点落在一条锯齿曲线上。
   修：换成 `hash01(index,salt)` 的球壳取样（仍是确定性的）。测试 `布局：同簇节点散成云` 钉住这条。

3. **视图接口把簇重算了**
   `/api/view` 里 `assignClusters(filtered)` 用了默认阈值 → 簇数 108 变成 548，簇 id 全换，
   界面上的簇标签、簇色、布局锚点跟着跳。修：只在节点确实没有 `cluster` 时才补算。
   **读接口必须是只读的**，这条以后别再犯。

4. **工作区视图永远是空的**
   路由里 `workspaceId = activeCwd ? basename(activeCwd) : null`；热重载后 `activeCwd` 是 null，
   于是 `view=workspace` 过滤出 0 条。修：回落到 `opts.workspaceRoot`，并支持 `?workspace=` 显式指定。

5. **内嵌 JSON 别转义 `/`**
   `embedJson` 顺手把 `/` 转成 `\/`，结果 `<script>` 里的 `/api/...` 变成了 `\/api\/...`，
   测试里 `html.includes('/api/dsh-starmap/view')` 直接红。只转义 `<` 与行分隔符就够了。

6. **截图里那条「幽灵状态条」**（不要再去追一天）
   现象：标题右边压着半透明药丸「正在展开「全局」意识海…」。
   查证：DOM 里该节点已被 `removeChild`，`body.innerText` 也不含这段字；**强制 repaint 一次就消失**。
   结论：自动化浏览器的合成器缓存了加载时那一帧，不是页面 bug。真机上有持续重绘，看不到。

### 13.4 验收方式

```bash
cd dsh-starmap
node test/run.mjs                      # 85 条
node test/preview.mjs                  # 用真实全局库渲 demo/preview-real.html（.gitignore 挡住）
# 实时页（不需要 GUI 登录态）：
#   http://127.0.0.1:<port>/api/dsh-starmap/view?format=html&view=global
```

### 13.5 已知限制（诚实版）

- （**0.9.0 当时的快照**；当前 2026-11-28：526 节点 / 486 有非零情绪，见 README）库里 **19/596** 个节点有非零情绪向量（导入走的是本地切分）。所以星图那时几乎全是一片中性紫白，
  暖色只是零星几颗。想要「冷暖分明」必须重导（`starmap_import({mode:"model"})`）——
  **渲染端不替数据造假**：没有情绪值就是没有，不会按字数或哈希去伪造颜色。
- 596 节点 / 2681 边在 1256×808 下稳定 240fps（自动化浏览器，无 vsync）；真实窗口受屏幕刷新率限制。
- 空视图（会话/工作区没事件）会显示「这个视图还没有事件」提示，不再是一片黑。

---

## 14. 0.9.1 · 模型补色（reglow）与「簇到底该按什么结群」

> 用户把 ✦ 浮窗验过了，同意「为了颜色分明可以跑模型」。
> 结论先说：**新增 `starmap_reglow` 就地补色**（不清库、不重切），
> 顺手挖出三个早就存在的结构性问题。

### 14.1 为什么不是「清库 model 重导」

原计划是清空 `~/.dsh/starmap` 后用 `mode:"model"` 重导 143 个会话（15–30 分钟、143 次调用），
代价是**所有事件会被重新切分**：旧 id、旧权重、旧召回痕迹全丢。
而「颜色不对」的根因只是 596 个节点的 `glow.raw` 是零向量——文本还在，重新问模型打分即可。
于是走了加法路线：`starmap_reglow` 拿现有文本分批判情绪，写回 `glow.raw`，再重算校准、重连边。
实测 **69 次模型调用 / 失败 0**，全程不删节点。

### 14.2 新工具 `starmap_reglow`

```
starmap_reglow({ batch=12, limit?, force?, dryRun?, cwd? })
  → 待补的节点 = 没有非零 glow.raw 且没被问过（glow.asked）
  → 每批把 [{i, text(≤220字)}] 发给模型，要回 {"items":[{i,v,a,d,t}]}
  → 写回 raw（越界夹到 ±1）+ spread=0.18 + asked=true
  → calibrateGraph() 重算 μ/σ 与所有 z
  → relinkAll({rebuildSkip:true}) + assignClusters + linkSkipEdges + 原子提交
```

配套：
- `emotion.js · parseGlowBatch(text, count)`：宽容解析（带围栏/缺 i/超范围/只回一部分都能吃）
- `graph.js · calibrateGraph(graph)`：唯一允许重算冻结快照的场合，重算完必须立刻重连
- `graph.js · topicalScore(a,b)`：**簇**用的「主题+时段分」= 0.6×词面 + 0.4×时间邻近

`glow.asked` 是这次踩出来的：模型对技术流水账会**明确回 0**，而 0 又等于「还没问过」，
于是同一批中性事件会被反复重问、反复花钱。现在中性也是结论，问过就打标。
（这条有测试：`重复补色应无待补` + `已问过的中性节点不许重问`）

### 14.3 三个结构性 bug

1. **补完色，596 个节点连成 1 簇**
   边强度 `s = 0.55·glowSim + 0.3·textSim + 0.15·temporal`。情绪一进来，这一项把 s 整体抬到
   中位 0.63、p10 0.53——固定阈值怎么调都切不开（0.70 还有 415 簇最大 124，0.76 才 536 簇）。
   根因不是阈值，是**「簇」的定义被情绪绑架了**：簇是「同一段时间在说同一件事」（标签由词定），
   情绪该体现在边的强弱、颜色和桥候选上。现在簇按 `topicalScore` 合，共 **138 簇 / 簇熵 5.03**。
   测试：`簇只认主题+时段：情绪再像也不许把无关事件缝成一簇`。

2. **跳边重复且只增不减**
   596 节点攒出 **707 条 skip、其中 35 条 key 重复**——两次重建各加一条，传播时同一份影响算两遍。
   修：`graph.js · addEdge()` 成为唯一加边入口（同 key 拒绝）；`relinkAll({rebuildSkip:true})`
   连跳边一起清空按当前预算重建（`skipBudget` 2→1）。现在 **2678 link + 239 skip，唯一 key 2917**。
   测试：`加边去重：同一对节点只留一条边`。

3. **布局把大簇挤成白核**
   簇内散布原来对所有簇都是 [34,96]。240 个节点的大簇也占这么点地方 → 中心烧成一块白。
   现在按成员数 `min(3.2, 0.6+0.5·log2(n+1))` 放大散布区间。
   测试：`布局：成员多的簇占更大空间`。

### 14.4 视觉收尾

- app 按规模自适应曝光/泛光：>400 条 `exposure .96 / bloom .66 / threshold .40`，
  120–400 条更亮，小图最亮（大图不调会把核心烧白）
- 边透明度压到 `0.012 + 0.10·|s|`（上限 0.13），深度雾更陡
- 默认取景 `2.15·fitRadius + 140`（原来 1.9，补色后图变大，贴近会溢出画框）

### 14.5 结果与诚实的缺口

- 情绪覆盖：**524 / 596**（88%）。剩下 72 条是模型明确判为中性 0 —— 不重问、不伪造
- `spread` 统一 0.18：模型一条事件只给一个向量，拿不到「内部分歧」。
  想让「晕大=记得糊」重新有区分度，得让模型额外回一个 `conf`（下一轮可以加）
- 一次性开销：69 次调用，约 3 分钟；`dryRun` 可先看条数
- **`glow.asked` 的口径已查清（2026-11-27 实测）**：它只由 `reglow` 写（`index.js:899`），且与 `spread=0.18` 成对写入（`:897`）——
  所以「0.18 但没 asked」只可能是**早期那遍补色**留下的（当时字段还不存在）。596 的构成：有情绪 524 = 346（早期）+ 159（带 asked）+ 19（导入路径默认 spread 0.35，`index.js:1019`）；
  另有 72 条中性已打标；asked 合计 231 = 159 + 72。**它不是覆盖率指标，别拿它算“多少条问过模型”。**
- 备份：动手前存了 `~/.dsh/starmap/graph.backup-<时间戳>.json`（1 MB），要回滚直接覆盖

### 14.6 顺带确认的事

- 补色**没有**动：文本、t0、w0/w、hits、recalls、三道闸、召回公式、渲染层参数
- `cal` 从 revision 1 走到 6，每次都是「重算→立刻重连」成对出现，没有留下 z 与 s 对不上的中间态

---

## 15. 0.9.2 · 自动导入、成本可见、微信清场

### 15.1 钩子修正
见 5.12：`agent/created` 接管会话开始，`agent/turn-stopping` 管每轮增量，`agent/disposed` 管退出收尾。

### 15.2 自动导入的流水线

```
agent/turn-stopping ─┐
agent/disposed ──────┴─→ runSessionImport(ctx, opts, kind, payload)
   1. 读 autoimport.json：开关关 / trigger 不匹配 / 去重表命中 → 一句话跳过（不花钱）
   2. sessionQuery.readSession(id) → 抓 user/assistant 消息拼文本（≤ maxChars 12000）
   3. 三路屏蔽：标题 / 路径 / 正文特征（≥4 次运营播报）→ 命中就把 sid 写进 blocked
   4. 字数 < minChars(600) → 不导（不为碎片付钱）
   5. segment()：模型优先，失败回退本地「预测-误差」
   6. addNode → assignClusters → commitGraph
   7. 记账：imported[sid] / cost 累计 / lastRun
```

开关默认**关**；真值在 `autoimport.json`，DSH 浮窗里 `○/●` 按钮通过
`GET /api/dsh-starmap/autoimport?action=toggle` 翻转它。工具 `starmap_autoimport` 提供
`status / on / off / trigger / now / forget` 六个动作。

### 15.3 成本实测（1 次真实调用 · deepseek-account/deepseek-flash）

| 项 | 值 |
|---|---|
| 输入材料 | 555 字 |
| 调用 | 1 次（未分窗） |
| tokens | 输入 **488** / 输出 **1488** / 合计 **2104** |
| 切出 | 7 个事件（均值 79 字/条） |

推论：**约 300 tokens/事件**，成本由事件条数决定；输出约为输入 3 倍（模型要回结构化 JSON）。
系统提示词（约 427 字）是计入计费的。

**真实会话导入（2026-11-27 22:30，`starmap_autoimport { action:'now' }`）**：

| 项 | 值 |
|---|---|
| 调用 | **2 次**（会话文本 > 6000 字，自动分窗） |
| tokens | 输入 **4279** / 输出 **6367** / 合计 **10902** |
| 切出 | **21 个事件**（≈519 tokens/事件，比短样本贵——长会话的上下文更长） |
| 图变化 | 505 → 526 节点 / 2475 边 / 164 簇 |
| 再点一次 | 去重表命中，「已在去重表里，跳过」，**零成本** |

结论：**长会话的单位成本比短样本高**（第 N 窗要带上更多上下文），按每轮增量导入时，
一场 20 轮的对话累计会明显高于「一次性切 12000 字」。

### 15.4 微信清场
用 `starmap_autoimport { action:'forget' }` 按正则删掉 **91 条**（15.1%）运营播报节点：
**603 → 512 节点 / 2944 → 2315 边 / 146 簇**，残留复检 **0**。备份 `graph.backup-forget-<时间戳>.json`。
之后所有会话在新屏蔽规则下不会再漏进来（标题/路径/正文三路 + 拉黑表）。

### 15.5 已知取舍（用户已拍板）
- **每轮导 = 每轮一次模型调用**。长会话会被反复计费，用户认为「再贵也比长线任务的零头便宜」。
- `minChars: 600` 只挡碎片会话，挡不住「每轮都超 600 字」的场景；要省就把 `trigger` 换成 `dispose`。
- 进程被强杀时那一轮可能没导（`turn-stopping` 在轮次关闭前跑，正常情况下不丢）。

---

## 16. 0.9.3 · 文档口径统一（无行为变更）

- 起因：DSH 安装副本里的 README 还是 0.9.1 的——只列 7 个工具、写着桥候选「没做」、切分「按空行/句子」、闸一还是旧的「双时间尺度」。代码早已是 0.9.2 的实现，简介没跟上。
- 动作：README 的「三道闸」重写为 v2 口径（非对称调节 + 三级心境 + `μ → π → μ0` 三层人格 + 饱和回落 + 对抗性偏置）；工具面补到 12 个；配置区分 bundle 默认与代码兜底默认；情绪快照更新为 526/486；双击行为写准（星=飞过去，空白=回正）。
- 文档：`guide-for-agent.md` / `starmap-guide.md` / `token-budget.md` / 本日志同步；`package.json` 简介加入双路切分与桥候选。
- 守卫：`test/run.mjs` 新增「文档口径」断言（83 条），旧句再出现就红。

---

## 17. 0.9.4 · 视图串台事故：工作区/会话都显示空

### 症状
- DSH 浮窗切「工作区 / 会话」都是空；「全局」有 526 条。
- `GET /api/dsh-starmap/view?view=workspace` 返回 `workspaceId=Downloads`、`activeSession=session-9d320407-...`、`stats.nodes=0`，但全库确实是 526。
- `starmap_state view=workspace` 不传 `cwd` 也空；传绝对 `cwd=D:/Documents/deepseek-harness/default-workspace` 立刻恢复 526。

### 根因（四个叠在一起）
1. **模块级单例**：`activeCwd/activeSessionId` 被 `agent/created` 谁最后创建谁覆盖。一个 `Downloads` 的后台会话把「当前」改掉了；工具与 Web 路由都拿它当真相。
2. **子 agent 也写全局**：旧代码先写 `activeCwd/activeSessionId`，再判断 `delegationDepth > 0` 并 return——子 agent 在别的工作区创建时照样覆盖。
3. **写路径没带 scope**：`starmap_write` 调 `addNode` 时没传 `scope`，`addNode` 默认 `{}`。手动写入的事件在 workspace/session 视图里永远不可见。
4. **过滤把 null 当匹配**：`filterView` 用 `s.w === workspaceId`；当 `workspaceId/sessionId` 为 null 时，会命中 `scope` 里显式为 null 的节点。
5. **Web 客户端只传 view**：浮窗 iframe 不带当前 session/cwd，host 只能猜。

### 修法
- **工具**：`register()` 用 `AsyncLocalStorage` 包住每次 `execute(args, exec)` 的 `exec.agent.session`；`open()` 从 ALS 取 `cwd/sessionId`，读不到才回落模块级；所有 `commitGraph` 用本次 `sessionId`。
- **写入**：`starmap_write`/`starmap_absorb` 都写 `scope: { w: workspaceId, s: sessionId }`（无 session 时不写 s）。
- **钩子**：子 agent 在写全局前直接 return；`agent/created` 提交用局部 `session.id`。
- **路由**：优先 `?session=` / `?cwd=`；只有 session 时查 `sessionQuery` 的 `header.cwd`；仍无则配置 `workspaceRoot`；**session 不回落 `activeSessionId`**。
- **客户端**：client 注入 `sessions` / `uiSession`，把当前主会话 id + cwd 放进 iframe URL；页面 boot 里的 `context` 再带给 JSON 接口。
- **过滤**：`filterView` 缺 `workspaceId/sessionId` 时直接 false。

### 复现与验证（方便下一个人）
修复前：
```bash
curl http://127.0.0.1:<port>/api/dsh-starmap/view?view=workspace
# {"workspaceId":"Downloads","activeSession":"session-9d32...","stats":{"nodes":0,...}}
```
修复后：
```bash
curl 'http://127.0.0.1:<port>/api/dsh-starmap/view?view=workspace&cwd=D:/Documents/deepseek-harness/default-workspace'
# workspaceId=default-workspace, nodes=526
curl 'http://127.0.0.1:<port>/api/dsh-starmap/view?view=session&session=<当前会话id>&cwd=<当前cwd>'
# 只返回该会话；没有事件时 nodes=0 且 emptyReason=no-events
```
测试：`node test/run.mjs` → **85/85**。新增两条断言：① 无 id 时不许匹配 null 归属；② A/B 两会话 + 两工作区写入/读取隔离，且全局兜底被 B 覆盖后 A 的工具调用仍正确，写入节点必须带正确 `scope`。把新测试放到修复前的 HEAD 上跑是 **83/85**（这两条红），修复后 85/85 绿。

回滚：`git revert <提交>`；`graph.json` 格式未变，旧图无需迁移。
