# 实体消解契约（P0，2026-12-06 拍板）

> 三个模块并行开发，接口必须严格按本文件。谁想改签名，先停下来问主会话。

## 文件分工（互不重叠）

| 模块 | 文件 | 测试 |
|---|---|---|
| A 实体库 + 暴力 ANN | `lib/entities.js` | `test/entities.test.mjs` |
| B 消解决策树 + LLM 裁决 | `lib/entity-resolve.js` | `test/entity-resolve.test.mjs` |
| C 实体情绪先验 + 词汇情绪 | `lib/emotion-prior.js` | `test/emotion-prior.test.mjs` |

**不许修改** `lib/emotion.js`、`lib/graph.js`、`lib/index.js`、`lib/embed.js`、`lib/text.js`、`test/run.mjs`（主会话负责集成）。

## 实体库 schema：`<home>/entities.json`

```json
{
  "version": 1,
  "dim": 4096,
  "model": "qwen3-embedding:8b",
  "entities": {
    "ent_0001": {
      "id": "ent_0001",
      "name": "DSH",
      "aliases": ["dsh", "deepseek harness"],
      "vec": { "d": "<base64 int8>", "s": 0.031 },
      "type": "system",
      "nodeIds": ["e_0855"],
      "count": 26,
      "firstSeen": 1795000000000,
      "lastSeen": 1796000000000,
      "emotionPrior": null,
      "createdAt": 1795000000000,
      "updatedAt": 1796000000000
    }
  },
  "aliasIndex": { "dsh": "ent_0001", "deepseek harness": "ent_0001" }
}
```

- 向量复用 `lib/embed.js` 的 `quantize(vec)` / `dequantize(item)`（int8 + scale）
- `type` ∈ `system | project | tool | person | place | concept`，未知为 `null`
- `nextId` 放 store 顶层：`"nextId": 2`

## 接口（严格一致）

### A. `lib/entities.js`

```js
export const ENTITIES_FILE = 'entities.json';
export function emptyStore();                              // {version,dim,model,nextId,entities,aliasIndex}
export function loadEntities(home);                        // 读盘；坏文件返回 emptyStore()
export function saveEntities(home, store);                 // 原子写（tmp + rename）
export function normalizeName(raw);                        // 小写、去首尾空格、全角转半角、合并连续空白
export function entitySearch(store, vec, k = 8);           // 暴力扫描 → [{id, cos}] 降序，cos 用 cosine()
export function findByName(store, raw);                    // normalizeName → aliasIndex → entity|null
export function addEntity(store, { name, aliases = [], vec, type = null, nodeId = null, at = Date.now() });
                                                           // 分配 ent_XXXX，写 aliasIndex，返回 entity
export function linkMention(store, { entityId, alias, nodeId = null, at = Date.now() });
                                                           // 别名并集、nodeIds 去重、count+1、lastSeen 更新；返回 entity|null
export function storeStats(store);                         // {entities, aliases, withVec, dim, nextId}
```

### B. `lib/entity-resolve.js`

> 并行开发期 A 模块可能还没写完：B **不得静态 import `./entities.js`**，
> 一律通过 `opts.findByName / opts.search` 注入；缺省时才动态 import（try/catch 兜底）。

```js
export const RESOLVE_THRESHOLDS = {
  autoLink: 0.90,   // top1 余弦 ≥ 此值且 margin 够 → 直接挂接，不调模型
  newEntity: 0.72,  // top1 余弦 < 此值 → 直接新建，不调模型
  margin: 0.04,     // top1 与 top2 的最小差距
  batch: 16,        // LLM 裁决批量
};

/**
 * 纯逻辑：不写盘；中间带会调 judgeBatch。
 * @returns {{results: Array<{mention, action:'link'|'new'|'llm-link'|'llm-new'|'skip', entityId?:string|null, candidate?:object|null, confidence:number, reason:string}>, llm:{calls:number, judged:number}}}
 */
export async function resolveMentions(ctx, {
  mentions,          // string[] 去重后的提及
  store,             // 实体库（A 的 store 结构）
  embed,             // async (texts:string[]) => number[][]  主会话传真实向量函数
  context = '',      // 当前节点文本，给 LLM 裁决做上下文
  opts = {},         // { thresholds, overlapOf(entityId) => 0..1, callModel,
                     //   findByName(store, raw), search(store, vec, k) }
});

export async function judgeBatch(ctx, { items, store, opts });
// items: [{ i, mention, context, candidates:[{id,name,aliases,count,overlap}] }]
// 返回 { items: [{ i, entityId: string|null, type: string|null }], usage }
// 模型输出必须宽容解析：{"items":[{"i":0,"entityId":"ent_0001","type":"tool"}]}；坏输出整批判失败返回 null
```

判定顺序：规范化命中（findByName）→ ANN top8 → 高置信挂接 / 低置信新建 / 中间带 LLM。
图结构辅助：`opts.overlapOf` 只填进候选字段和置信度加权（`confidence = 0.7*cos + 0.3*overlap` 仅用于排序参考），**不单独决定 action**。

### C. `lib/emotion-prior.js`

```js
/**
 * 实体情绪先验：关联节点 glow.raw 的均值。没节点或全零返回 null。
 */
export function entityEmotionPrior(store, graph, entityId);

/**
 * 词-实体修正：baseGlow 是 glowOf 的结果。
 * 仅当 mention 出现在 baseGlow.hits 里、且 prior 非零时应用。
 * 偏移权重 0.25：raw[i] = raw[i]*(1-w) + prior[i]*w
 * spread 收缩：spread_new = spread * (1 - 0.3*min(1, norm(prior)))
 * 返回 { raw, spread, applied, delta }
 */
export function wordEntityAdjust(baseGlow, { mention, entity, prior });

/**
 * 词汇情绪感知：在静态词表（层1）之上接入实体先验（层3/4）。
 * hintOf(mention) => { entity, prior } | null
 * 文本里每个词表命中处，如果该词同时是某实体 mention，就按该实体的先验修正该词的分量。
 * 不调模型、不改 hits 的顺序；返回 { raw, spread, hits, used:[mention] }
 */
export function senseOf(text, { lexicon, hintOf });
```

`senseOf` 必须逐个词做修正（不是整段平均），因为「炸」在「服务器炸了」和「炸鸡」里修正方向不同——这正是用户要的「词汇情绪感知」。

## 硬约束

- ESM、相对路径 import、**零外部依赖**
- 复用 `lib/embed.js` 的 `quantize/dequantize`、`lib/emotion.js` 的 `cosine/norm`、`lib/text.js` 的 `atoms`
- 每个测试文件可独立跑：`node test/entities.test.mjs`，退出码 0 = 通过
- 中文注释，短句、解释「为什么」，和现有风格一致
- 不碰别的模块的文件；不新增 npm 依赖；不联网
