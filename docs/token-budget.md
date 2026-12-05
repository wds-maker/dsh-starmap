# 省 token 的用法（写给下载这个插件的人）

这套记忆系统的 **bundle 默认是「能省则省」**：自动导入默认关、边预算 4。
但从 **0.10.0** 起有一条硬变化：**模型切分是唯一写入路径**——写入就会花 token；本地切分只在显式 `mode=local` 时可用，不再自动兜底。作者本机为了效果把边预算调到 8，下载后不必照抄。

---

## 1. 钱花在哪：切分 + 打分

写入链路上有两个花钱点：

1. **模型切分**：`starmap_absorb` 每个窗口一次请求（>6000 字自动分窗），`starmap_import` 每场会话一次（长会话分窗）。实测 300–520 tokens/事件。
2. **写入打分**（0.10.0）：`score: hybrid` 只把落在模糊带（0.28–0.58）的事件**批量**问模型一次，通常 +200~600 tokens/会话；`score: local` 纯规则、零 token；`score: model` 全问。

```yaml
score: hybrid    # 默认：本地先算，只有模糊带才问模型
score: local     # 省钱：完全不问模型
mode: model      # 切分默认
mode: local      # 仅调试：零 token，但写入质量不保证
```

- **本地切分完全免费**，但 0.10.0 起不再兜底：它不理解语义，只会在「话题突然拐弯」处切。适合离线调试，不建议当正式写入路径。
- **嵌入不花 token**：向量走本机 Ollama（`qwen3-embedding:8b`），只吃显存和电，不产生 API 费用。

```js
starmap_import({ dryRun: true, limit: 200 })   // 先看规模
starmap_import({ mode: "model", maxSessions: 3 })  // 正式导入（默认就是 model）
starmap_absorb({ text })                        // 单条精修
```

**省钱的正确姿势（0.10.0）**：`score: local` + `maxSessionsPerRun: 1` + 只导你真正在意的会话，而不是退回本地切分。

---

## 2. 别每次对话都调模型

`starmap_absorb` 默认是**手动**工具；0.9.2 起另有**自动导入**（每轮/退出增量导），但**默认关**，要你在 ✦ 浮窗里点 `○` 才会开启。只有显式调用或显式开启才花 token；`starmap_recall` / `state` / `sweep` / `bridges` / `relink` 全是本地算法，一分钱不花（`recall` 若开了 Ollama 向量也只是本机算力）。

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

先看清会导入多少场、每场多少字；再决定 `maxSessions`。
注意：**本轮默认最多导 3 场**（`maxSessionsPerRun`），剩余的下一轮继续——这是硬闸，防止一口气烧掉十几万 token。
`limit` 是候选上限，`maxSessions` 是真正动手的数量，两个别混。

---

## 5. 召回不会随库变大而变贵

召回是 top-k + 扩散预算（`hops` × `breadth`），**成本和库大小无关**。
库从 100 条涨到 10000 条，每次召回的开销基本不变。
所以不用担心"记得越多越贵"——真正贵的是**入库**（切分），不是**取用**。

---

## 6. 一份参考配置

```yaml
# 效果优先（作者本机用这套，不是 bundle 默认）
edgeBudget: 8
skipBudget: 2
mode: model
score: hybrid
segmentTimeoutMs: 90000

# 省钱优先（注意：0.10.0 起不能再靠 local 切分正式写入）
edgeBudget: 4
skipBudget: 1
mode: model
score: local          # 打分不问模型
maxSessionsPerRun: 1  # 一次只导一场
```

---

## 7. 什么时候值得花 token

- 用户纠正、偏好、决定密集的会话 → `mode: model`（默认）
- 结构化材料（会议记录、复盘）→ `mode: model`
- 一次性日志/流水账 → 先 `dryRun`，再决定导不导；噪声事件会被闸门丢弃，不会白写
- 想省钱 → `score: local` + `maxSessionsPerRun: 1` + 只导最近几十场；**不要**退回 `mode: local` 当正式路径
