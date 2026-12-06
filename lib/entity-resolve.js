/**
 * 实体消解：把一条「提及」落到实体库里已有的实体，或者判它是个新实体。
 *
 * 依据 `docs/entity-resolution-contract.md` 的 B 段。两条设计约束（为什么这么写）：
 *
 * 1. **不静态 import `./entities.js`**：A 模块并行开发，静态依赖会让 B 的测试在 A
 *    还没写完时直接挂掉。默认走 `opts.findByName / opts.search` 注入，缺省时才
 *    动态 import 兜底——加载失败就当「没有候选」，消解本身照常跑完。
 * 2. **模型只在中间带出现**：高置信直接挂接、低置信直接新建，这两条都不花 token。
 *    只有 0.72 ≤ top1 < 0.90（或者 top1 够了但第二名贴太近）才值得问模型。
 *
 * @module dsh-starmap/entity-resolve
 */

import { askModel } from './llm.js';
import { clip } from './text.js';

/** 决策阈值：契约锁定，改数值要在主会话拍板。 */
export const RESOLVE_THRESHOLDS = {
  autoLink: 0.90, // top1 余弦 ≥ 此值且 margin 够 → 直接挂接，不调模型
  newEntity: 0.72, // top1 余弦 < 此值 → 直接新建，不调模型
  margin: 0.04, // top1 与 top2 的最小差距
  batch: 16, // LLM 裁决批量
};

/** 契约里的实体类型；模型给歪了就按 null 处理，不硬塞分类。 */
const ENTITY_TYPES = new Set(['system', 'project', 'tool', 'person', 'place', 'concept']);

const ANN_K = 8; // 契约：top8 够用。候选再多，中间带只会更糊
const CONTEXT_LIMIT = 400; // 塞进 prompt 的上下文上限：够判断指代即可，别整段节点
const DEFAULT_JUDGE_TIMEOUT_MS = 60000; // 单次裁决的硬超时，别把整轮导入卡死

/** 裁决提示词：只认 JSON，判不准宁可新建。 */
const JUDGE_SYSTEM = [
  '你是实体消解器。每个条目给一个「提及」和若干「候选实体」，判断这个提及指的是哪个候选实体。',
  '规则：',
  '1. 只依据给出的证据（提及原文、上下文、候选的名字/别名/出现次数/图结构重叠度）判断，不要引入外部知识。',
  '2. 候选里有一个明显是同一个东西（含别名、缩写、同一系统的不同叫法）就选它，entityId 填它的 id。',
  '3. 都不像就判新建：entityId 填 null，不要为了凑答案硬选一个。',
  '4. 拿不准时宁可判新建——错挂到别的实体比新建一个更糟（会把两个东西的记忆搅在一起）。',
  '5. 只输出 JSON，不要解释、不要代码块围栏。',
  '6. 输入是 {"items":[{"i":0,"mention":"...","context":"...","candidates":[{"id":"ent_0001","name":"...","aliases":[],"count":26,"overlap":0.4}]}]}，',
  '   输出必须是 {"items":[{"i":0,"entityId":"ent_0001","type":"tool"}]}，条数与 i 一一对应；entityId 为 null 表示新建。',
  '7. type 只在选中/新建时给：system | project | tool | person | place | concept，判断不了就 null。',
].join('\n');

/* ── 小工具 ─────────────────────────────────────────────── */

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/**
 * 置信度：0.7*余弦 + 0.3*图结构重叠。**只用于排序参考**，不参与 action 判定——
 * 图结构是「这两颗星是否常被一起想起」，它能把排序往前推，但不能替向量说「是同一个东西」。
 */
function confidenceOf(cos, overlap) {
  const n = Number(cos);
  const c = Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
  return Math.round((0.7 * c + 0.3 * clamp01(overlap)) * 10000) / 10000;
}

/** 注入的函数来路不明，抛错不能带崩整轮消解；出错就当没命中。 */
function safeCall(fn, args, fallback = null) {
  if (typeof fn !== 'function') return fallback;
  try {
    return fn(...args);
  } catch {
    return fallback;
  }
}

/** 阈值：契约给默认值，调用方可以按场景覆盖；batch 夹到 1..64，防止 0 或 1e9 这类输入。 */
function normalizeThresholds(raw) {
  const merged = { ...RESOLVE_THRESHOLDS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  return {
    autoLink: num(merged.autoLink, RESOLVE_THRESHOLDS.autoLink),
    newEntity: num(merged.newEntity, RESOLVE_THRESHOLDS.newEntity),
    margin: Math.max(0, num(merged.margin, RESOLVE_THRESHOLDS.margin)),
    batch: Math.max(1, Math.min(64, Math.trunc(num(merged.batch, RESOLVE_THRESHOLDS.batch)))),
  };
}

let entitiesModule;
let entitiesLoaded = false;

/**
 * 动态加载 A 模块（`lib/entities.js`）。并行开发期它可能还不存在，所以：
 * 找不到就返回 null，绝不抛；失败结果也缓存，免得每次消解重试一遍 ENOENT 刷日志。
 */
async function loadEntitiesModule() {
  if (!entitiesLoaded) {
    entitiesLoaded = true;
    try {
      entitiesModule = await import('./entities.js');
    } catch {
      entitiesModule = null;
    }
  }
  return entitiesModule;
}

/**
 * 取 findByName / search：优先用注入的，缺哪个补哪个，都没有才动态 import。
 * 两个都注入时**完全不碰** `./entities.js`，测试因此完全可控。
 */
async function resolveHelpers(options) {
  const findByName = typeof options?.findByName === 'function' ? options.findByName : null;
  const search = typeof options?.search === 'function' ? options.search : null;
  if (findByName && search) return { findByName, search };
  const module = await loadEntitiesModule();
  return {
    findByName: findByName ?? (typeof module?.findByName === 'function' ? module.findByName : null),
    search: search ?? (typeof module?.entitySearch === 'function' ? module.entitySearch : null),
  };
}

/** 候选摘要：给模型看的那几项证据，别把整颗实体丢进 prompt。 */
function briefOf(store, entityId, overlap = 0) {
  const entity = store && typeof store === 'object' ? (store.entities?.[entityId] ?? null) : null;
  return {
    id: entityId,
    name: typeof entity?.name === 'string' && entity.name !== '' ? entity.name : String(entityId),
    aliases: Array.isArray(entity?.aliases)
      ? entity.aliases.filter((alias) => typeof alias === 'string' && alias !== '').slice(0, 8)
      : [],
    count: Number.isFinite(Number(entity?.count)) ? Number(entity.count) : 0,
    type: ENTITY_TYPES.has(entity?.type) ? entity.type : null,
    overlap: clamp01(overlap),
  };
}

/**
 * 候选规范化：只要 {id, cos}，按余弦降序、截到 top8。
 * 注入的 search 可能来自别处，字段名/类型不全，这里一律宽容——坏行直接丢，
 * 绝不让 NaN 余弦混进决策（NaN 比较永远 false，会把中间带搞成随机行为）。
 */
function normalizeCandidates(raw) {
  if (!Array.isArray(raw)) return [];
  const rows = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item : item?.id;
    const cos = Number(item?.cos);
    if (typeof id !== 'string' || id === '' || !Number.isFinite(cos)) continue;
    rows.push({ id, cos: Math.max(-1, Math.min(1, cos)) });
  }
  rows.sort((a, b) => b.cos - a.cos);
  return rows.slice(0, ANN_K);
}

function makeResult({ mention, action, reason, entityId = null, candidate = null, confidence = 0, type = null }) {
  return {
    mention,
    action,
    entityId: entityId ?? null,
    candidate: candidate ?? null,
    confidence: Number.isFinite(Number(confidence)) ? Number(confidence) : 0,
    reason: String(reason ?? ''),
    // 契约结果里没列 type，但 judgeBatch 判出来的类型是「建新实体」要用的信息，
    // 这里如实带出去，免得主会话为了拿 type 再问一次模型。
    type: type ?? null,
  };
}

/* ── LLM 裁决 ──────────────────────────────────────────── */

function pickCallModel(ctx, options) {
  if (typeof options?.callModel === 'function') return options.callModel;
  // 宿主/测试可以塞 ctx.__starmapModel 覆盖真实模型调用（和 reglow 一个口径）
  if (typeof ctx?.__starmapModel === 'function') return ctx.__starmapModel;
  return askModel;
}

function judgeTimeout(options) {
  const raw = Number(options?.judgeTimeoutMs ?? options?.resolveTimeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS);
  if (!Number.isFinite(raw)) return DEFAULT_JUDGE_TIMEOUT_MS;
  return Math.max(1000, Math.min(180000, Math.trunc(raw)));
}

/** 模型给的 id 花样很多：null / "null" / "none" / "new" / "新建" 都等于「新建」。 */
function normalizeEntityId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === '') return null;
  const lower = text.toLowerCase();
  if (['null', 'none', 'new', 'undefined', '-', '新建', '无', '未知'].includes(lower)) return null;
  return text;
}

function normalizeType(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return ENTITY_TYPES.has(text) ? text : null;
}

/**
 * 宽容解析裁决输出。
 *
 * 模型常见花样：带 ```json 围栏、前后废话、缺 i 字段、只回一部分、把实体 id 塞进 id 字段。
 * 这里按 i 对齐（缺省按出现顺序），越界的 i 丢掉；整体不可解析返回 null，
 * 让调用方把**整批**记成失败——半批数据比整批失败更危险（会把提及错配到别的实体）。
 *
 * 注意：i 只认 item.i / item.index，**不认 item.id**——输出里的 id 很可能是实体 id，
 * 拿它当数组下标会错位（这是和 parseGlowBatch 的关键区别）。
 *
 * @param {string} text 模型原文
 * @param {number} count 请求了多少条
 * @returns {Array<{i:number, entityId:string|null, type:string|null}>|null}
 */
function parseJudgeBatch(text, count) {
  const size = Math.max(0, Math.floor(Number(count) || 0));
  const source = String(text ?? '');
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(source.slice(start, end + 1));
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : (parsed?.items ?? parsed?.data);
  if (!Array.isArray(list) || list.length === 0) return null;

  const out = new Array(size).fill(null);
  let filled = 0;
  list.forEach((row, position) => {
    if (!row || typeof row !== 'object') return;
    const rawIndex = row.i ?? row.index;
    const index = Number.isFinite(Number(rawIndex)) && rawIndex !== null ? Math.trunc(Number(rawIndex)) : position;
    if (!Number.isInteger(index) || index < 0 || index >= size) return;
    if (out[index]) return; // 同一个 i 出现两次只认第一条
    out[index] = {
      i: index,
      entityId: normalizeEntityId(row.entityId ?? row.entity ?? row.entity_id),
      type: normalizeType(row.type ?? row.kind ?? row.category),
    };
    filled += 1;
  });
  return filled > 0 ? out.filter(Boolean) : null;
}

/**
 * 批量裁决：一批提及交给模型判断「指哪个候选 / 都不像就新建」。
 *
 * @param {object} ctx 插件上下文
 * @param {{items:Array<{i:number, mention:string, context?:string, candidates:object[]}>, store?:object, opts?:object}} input
 * @returns {Promise<{items:Array<{i:number, entityId:string|null, type:string|null}>, usage:object|null}|null>}
 *          坏输出/调用失败/超时一律返回 null（整批失败），不抛。
 */
export async function judgeBatch(ctx, { items = [], store = null, opts = {} } = {}) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : [];
  if (list.length === 0) return { items: [], usage: null };
  const options = opts && typeof opts === 'object' ? opts : {};
  const callModel = pickCallModel(ctx, options);
  if (typeof callModel !== 'function') return null;

  // 只喂证据：id/名字/别名/出现次数/图结构重叠。余弦不喂——省 token，
  // 也给模型留出「向量觉得像、但语义其实不是」的翻盘空间。
  const payload = {
    items: list.map((item, position) => ({
      i: Number.isInteger(item.i) ? item.i : position,
      mention: clip(item.mention, 200),
      context: clip(item.context, CONTEXT_LIMIT),
      candidates: (Array.isArray(item.candidates) ? item.candidates : [])
        .map((candidate) => ({
          id: String(candidate?.id ?? ''),
          name: clip(candidate?.name, 80),
          aliases: (Array.isArray(candidate?.aliases) ? candidate.aliases : [])
            .slice(0, 8)
            .map((alias) => clip(alias, 40)),
          count: Number.isFinite(Number(candidate?.count)) ? Number(candidate.count) : 0,
          overlap: clamp01(candidate?.overlap),
        }))
        .filter((candidate) => candidate.id !== ''),
    })),
  };

  let answer;
  try {
    answer = await callModel(ctx, {
      system: JUDGE_SYSTEM,
      user: JSON.stringify(payload),
      temperature: 0.1,
      timeoutMs: judgeTimeout(options),
    });
  } catch {
    return null; // 调用方（含注入的桩）抛了，整批算失败
  }
  if (!answer || !answer.ok) return null;
  // 解析上界取「请求条数」和「最大 i + 1」的较大者：调用方可能传稀疏下标，
  // 拿条数当上界会把合法结果判成越界，整批白问一次（还会被调用方当成模型不听话）。
  let size = payload.items.length;
  for (const item of payload.items) {
    if (Number.isInteger(item.i) && item.i + 1 > size) size = item.i + 1;
  }
  const rows = parseJudgeBatch(answer.text, size);
  if (!rows) return null;
  return { items: rows, usage: answer.usage ?? null };
}

/* ── 主流程 ────────────────────────────────────────────── */

/**
 * 纯逻辑消解：不写盘。中间带会调 judgeBatch（可能要几秒）。
 *
 * 决策顺序（每个提及）：
 *   a. findByName 命中 → link / alias
 *   b. 批量 embed → search top8
 *   c. top1 ≥ autoLink 且 (top1-top2) ≥ margin → link / ann
 *   d. 无候选 或 top1 < newEntity → new / ann
 *   e. 其余（中间带）→ judgeBatch → llm-link / llm-new（失败 skip）
 *
 * @param {object} ctx 插件上下文
 * @param {{mentions:string[], store:object, embed:Function, context?:string, opts?:object}} input
 * @returns {Promise<{results:Array<object>, llm:{calls:number, judged:number}}>}
 */
export async function resolveMentions(ctx, { mentions = [], store = null, embed = null, context = '', opts = {} } = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const thresholds = normalizeThresholds(options.thresholds);
  const contextText = clip(context, CONTEXT_LIMIT);
  const helpers = await resolveHelpers(options);
  const overlapOf = typeof options.overlapOf === 'function' ? options.overlapOf : null;
  const overlapFor = (entityId) => (overlapOf ? clamp01(safeCall(overlapOf, [entityId], 0)) : 0);

  // 提及去重：契约说调用方已经去过重，这里再兜一层——重复的提及会重复烧同一批 token。
  const list = [];
  const seen = new Set();
  for (const raw of Array.isArray(mentions) ? mentions : []) {
    const mention = String(raw ?? '').trim();
    if (mention === '') continue;
    const key = mention.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(mention);
  }

  const results = new Array(list.length).fill(null);
  const pending = [];

  // ① 别名命中：最便宜也最准，命中就不必算向量
  for (let at = 0; at < list.length; at += 1) {
    const mention = list[at];
    const hit = safeCall(helpers.findByName, [store, mention], null);
    const entityId = typeof hit === 'string' ? hit : hit?.id;
    if (typeof entityId === 'string' && entityId !== '') {
      const candidate = { ...briefOf(store, entityId, 0), cos: 1, confidence: 1 };
      results[at] = makeResult({
        mention,
        action: 'link',
        reason: 'alias',
        entityId,
        candidate,
        confidence: 1,
        type: candidate.type,
      });
      continue;
    }
    pending.push({ at, mention });
  }

  // ② 剩下的一次批量算向量：一条一次往返会把导入拖成几分钟
  let vectors = [];
  if (pending.length > 0 && typeof embed === 'function') {
    try {
      const out = await embed(pending.map((entry) => entry.mention));
      if (Array.isArray(out)) vectors = out;
    } catch {
      vectors = []; // 向量服务炸了 → 当作没有候选，后面按「新建」处理
    }
  }

  const middle = []; // 攒中间带，最后按 batch 分批问模型

  pending.forEach((entry, position) => {
    const vector = vectors[position];
    const found =
      Array.isArray(vector) && vector.length > 0 ? safeCall(helpers.search, [store, vector, ANN_K], []) : [];
    const candidates = normalizeCandidates(found).map((item) => {
      const overlap = overlapFor(item.id);
      return { ...briefOf(store, item.id, overlap), cos: item.cos, confidence: confidenceOf(item.cos, overlap) };
    });
    const mention = entry.mention;

    // 无候选（没向量 / search 没给 / 空库）→ 直接新建
    if (candidates.length === 0) {
      results[entry.at] = makeResult({ mention, action: 'new', reason: 'ann', confidence: 0 });
      return;
    }

    const top1 = candidates[0];
    const top2 = candidates[1] ?? null;
    const gap = top2 ? top1.cos - top2.cos : Infinity;

    // ③ 高置信 + 第二名够远：直接挂接，不花 token
    if (top1.cos >= thresholds.autoLink && gap >= thresholds.margin) {
      results[entry.at] = makeResult({
        mention,
        action: 'link',
        reason: 'ann',
        entityId: top1.id,
        candidate: top1,
        confidence: top1.confidence,
        type: top1.type,
      });
      return;
    }

    // ④ 连最低门槛都不到：直接新建，不花 token
    if (top1.cos < thresholds.newEntity) {
      results[entry.at] = makeResult({
        mention,
        action: 'new',
        reason: 'ann',
        confidence: top1.confidence,
        candidate: top1, // 带上是哪个最近邻，方便调用方排查「为什么判新」
        type: top1.type,
      });
      return;
    }

    // ⑤ 中间带：交给模型
    middle.push({ at: entry.at, mention, candidates });
  });

  /* ⑥ 中间带批量裁决 */
  const llm = { calls: 0, judged: 0 };
  const batchSize = thresholds.batch;
  for (let start = 0; start < middle.length; start += batchSize) {
    const chunk = middle.slice(start, start + batchSize);
    const items = chunk.map((entry, i) => ({
      i,
      mention: entry.mention,
      context: contextText,
      candidates: entry.candidates,
    }));

    llm.calls += 1;
    let verdict = null;
    try {
      verdict = await judgeBatch(ctx, { items, store, opts: options });
    } catch {
      verdict = null; // judgeBatch 契约上不抛；真抛了也不能带崩整轮
    }
    const batchOk = Boolean(verdict && Array.isArray(verdict.items));
    const byIndex = new Map();
    if (batchOk) {
      for (const judged of verdict.items) {
        if (judged && Number.isInteger(judged.i)) byIndex.set(judged.i, judged);
      }
    }

    chunk.forEach((entry, i) => {
      const judged = byIndex.get(i) ?? null;
      if (!judged) {
        // 整批坏输出 / 该条模型漏了：记 skip，别猜
        results[entry.at] = makeResult({
          mention: entry.mention,
          action: 'skip',
          reason: batchOk ? 'llm-missing' : 'llm-failed',
          confidence: 0,
        });
        return;
      }

      if (judged.entityId === null || judged.entityId === undefined) {
        results[entry.at] = makeResult({
          mention: entry.mention,
          action: 'llm-new',
          reason: 'llm',
          confidence: 0,
          type: judged.type ?? null,
        });
        llm.judged += 1;
        return;
      }

      const entityId = String(judged.entityId);
      const chosen = entry.candidates.find((candidate) => candidate.id === entityId) ?? null;
      if (chosen === null) {
        // 模型给了个不在候选里的 id：大概率幻觉，宁可不挂
        results[entry.at] = makeResult({
          mention: entry.mention,
          action: 'skip',
          reason: 'llm-bad-id',
          confidence: 0,
        });
        return;
      }
      results[entry.at] = makeResult({
        mention: entry.mention,
        action: 'llm-link',
        reason: 'llm',
        entityId,
        candidate: chosen,
        confidence: chosen.confidence,
        type: judged.type ?? chosen.type ?? null,
      });
      llm.judged += 1;
    });
  }

  return {
    results: results.map(
      (row) => row ?? makeResult({ mention: '', action: 'skip', reason: 'unresolved', confidence: 0 }),
    ),
    llm,
  };
}
