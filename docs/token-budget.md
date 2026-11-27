# 省 token 的用法（写给下载这个插件的人）

这套记忆系统的 **bundle 默认是「能省则省」**：自动导入默认关、边预算 4；只有你显式调用 `starmap_absorb` / `starmap_import mode=model`（或手动开启自动导入）才会花 token。作者本机为了效果把边预算调到 8，下载后不必照抄。
如果你跑在按量计费上，或者只是想要个安静的索引，照下面这几条调，能把 token 花销压到接近零。

---

## 1. 切分：模型 → 本地

事件切分是**唯一会花 token 的地方**：`starmap_absorb` 每个窗口一次请求（>6000 字自动分窗），`starmap_import mode=model` 每个会话一次请求（长会话分窗）。

```yaml
# 默认
mode: auto       # 有模型就用；失败自动回退本地

# 省钱
mode: local      # 强制本地「预测-误差」切分：n-gram 预测下一句，惊讶度高的地方切一刀
```

本地切分**完全免费**，质量差一档：它不会理解语义，只会在"话题突然拐弯"的地方切。
适合当索引；重要的会话再单独用模型重切。

```js
starmap_import({ mode: "local" })          // 批量导入：0 token
starmap_absorb({ text, mode: "model" })    // 单条精修：少量 token
```

**混合策略（推荐）**：先 `mode: local` 全量导入建立骨架，再用 `mode: model` 只精修最近/最重要的几十个会话。

---

## 2. 别每次对话都调模型

`starmap_absorb` 默认是**手动**工具；0.9.2 起另有**自动导入**（每轮/退出增量导），但**默认关**，要你在 ✦ 浮窗里点 `○` 才会开启。只有显式调用或显式开启才花 token；`starmap_recall` / `state` / `sweep` / `bridges` / `relink` **全是本地算法**，一分钱不花。

---

## 3. 边预算：宽 → 窄

```yaml
edgeBudget: 8    # 作者本机（效果优先）：同一件事连 8 条，簇更成团
edgeBudget: 4    # bundle 默认（省钱/省内存）：图更稀疏，簇更碎
```

边预算只影响**建图的计算量**，不影响 token。但它决定图有多"像人"：
预算越小，越容易得到"一颗星一个簇"的散沙图。

机器弱、节点多（>2000）时，把预算调到 3–4 并用 `starmap_relink` 收敛一次。

---

## 4. 批量导入前先 dry-run

```js
starmap_import({ dryRun: true, limit: 200 })
```

先看清会导入多少个会话、每个多少字，再决定用 local 还是 model。
`limit` 是硬上限——第一次别开满。

---

## 5. 召回不会随库变大而变贵

召回是 top-k + 扩散预算（`hops` × `breadth`），**成本和库大小无关**。
库从 100 条涨到 10000 条，每次召回的开销基本不变。
所以不用担心"记得越多越贵"——真正贵的是**入库**（切分），不是**取用**。

---

## 6. 一份参考配置

```yaml
# 效果优先（原作者本机用这套，不是 bundle 默认）
edgeBudget: 8
skipBudget: 2
mode: model
segmentTimeoutMs: 90000

# 省钱优先（bundle 默认的边预算就是 4；skipBudget 代码兜底 2，可再压到 1）
edgeBudget: 4
skipBudget: 1
mode: local
```

---

## 7. 什么时候值得花 token

- 你最在意的那几十个会话（长期人格的来源）→ `mode: model`
- 结构化材料（会议记录、复盘）→ `mode: model`
- 一次性日志、批量历史 → `mode: local`
- 任何时候想省钱又不确定效果 → 先 local，看图，不满意再局部 model 重切
