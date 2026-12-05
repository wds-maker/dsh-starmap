/**
 * 图结构层：节点、边、簇。
 *
 * 四个决定，都在这里落地：
 * 1. 节点是「事件」，不是消息、也不是整场会话；（同一件事重复写入会合并命中）
 * 2. 边是**存量**（慢变、稀疏、有向可正可负），召回时算出来的是**流量**；
 * 3. 边预算必须小——稀疏是「波有末梢」的前提，稠密图里波只在核心里来回荡；
 * 4. 权重用幂律衰减（Rubin & Wenzel 1996），不用指数——指数会让人格冻死。
 *
 * @module dsh-starmap/graph
 */

import { basename } from 'node:path';
import { cosine, glowOf, shrink } from './emotion.js';
import { atoms, jaccard, quantile } from './text.js';

/** 路径比较口径：斜杠归一、去尾部分隔符、Windows 大小写不敏感。 */
export function normPath(value) {
  return String(value ?? '')
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+/g, '\\')
    .replace(/\\$/g, '')
    .toLowerCase();
}

export const DEFAULT_OPTS = {
  edgeBudget: 4,
  d: 0.5,
  tau: 0.5, // 天
  mergeSim: 0.85,
  clusterThreshold: 0.40,
};

const DAY = 86400000;

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

/** 原始 PAD → 标准分（用冻结的校准快照，绝不用实时统计量）。 */
export function zOf(raw, cal) {
  return raw.map((x, i) => (x - cal.mu[i]) / (cal.sd[i] || 1));
}

/**
 * 重算校准快照（μ / σ）并同步所有节点的 z。
 *
 * 校准快照平时是**冻结**的：新增节点一律用旧快照算 z，否则历史边全部失效。
 * 唯一允许重算的场合是「整库的 raw 被系统性改过」（例如用模型补上情绪向量）——
 * 那时旧 z 已经没有意义，重算完必须立刻把边重连一遍，否则 s 值与 z 对不上。
 *
 * @param {object} graph
 * @returns {{mu:number[], sd:number[], revision:number}}
 */
export function calibrateGraph(graph) {
  const rows = (graph.nodes ?? [])
    .map((node) => node?.glow?.raw)
    .filter((raw) => Array.isArray(raw) && raw.length >= 4);
  const n = Math.max(1, rows.length);
  const mu = [0, 0, 0, 0];
  const sd = [0, 0, 0, 0];
  for (const raw of rows) {
    for (let i = 0; i < 4; i += 1) mu[i] += (Number(raw[i]) || 0) / n;
  }
  for (const raw of rows) {
    for (let i = 0; i < 4; i += 1) {
      const delta = (Number(raw[i]) || 0) - mu[i];
      sd[i] += (delta * delta) / n;
    }
  }
  for (let i = 0; i < 4; i += 1) sd[i] = Math.max(0.12, Math.sqrt(sd[i]));
  const revision = Number(graph.cal?.revision ?? 0) + 1;
  graph.cal = {
    mu,
    sd,
    frozenAt: Date.now(),
    lexiconHash: graph.cal?.lexiconHash ?? '',
    revision,
  };
  for (const node of graph.nodes ?? []) {
    if (!node || !node.glow) continue;
    node.glow.z = zOf(Array.isArray(node.glow.raw) ? node.glow.raw : [0, 0, 0, 0], graph.cal);
  }
  return { mu, sd, revision };
}

/** 幂律遗忘：w = w0 · (1 + 年龄/τ)^(-d)。d≈0.5，永不为负，也永不归零。 */
export function decayed(w0, ageDays, d = 0.5, tau = 0.5) {
  return w0 * (1 + Math.max(0, ageDays) / Math.max(1e-6, tau)) ** -d;
}

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * 唯一的加边入口：同一对节点只允许一条边。
 *
 * 之前各处直接 `graph.edges.push(...)`，于是「跳边」和「普通边」可能撞同一对节点，
 * 两次重建也可能各加一条——实测 596 个节点里攒出 35 条重复 key，
 * 传播时同一份影响被算两遍，界面上也会看到叠在一起的线。
 *
 * @returns {boolean} 真的加进去了才返回 true
 */
export function addEdge(graph, edge) {
  if (!graph || !Array.isArray(graph.edges)) return false;
  if (!edge || !edge.key) return false;
  if (graph.edges.some((row) => row.key === edge.key)) return false;
  graph.edges.push(edge);
  return true;
}

/** 两节点之间的关联强度 s ∈ [-1,1]：光晕像不像 + 词面像不像 + 离得近不近。 */
export function affinity(a, b) {
  const glowSim = cosine(shrink(a.glow.z, a.glow.spread), shrink(b.glow.z, b.glow.spread));
  const textSim = jaccard(new Set(a.tok ?? []), new Set(b.tok ?? []));
  const hours = Math.abs((a.t0 ?? 0) - (b.t0 ?? 0)) / 3600000;
  const temporal = Math.exp(-hours / 72);
  return clamp(0.55 * glowSim + 0.3 * textSim + 0.15 * temporal, -1, 1);
}

/**
 * 主题 + 时段分 ∈ [0,1]：词面像 + 时间挨得近。
 *
 * 为什么簇不用 `s`：`s` 里有 0.55 的情绪相似度，模型补完情绪之后这一项
 * 会把整张图推成一个大团（实测 596 个节点连成 1 簇，边强度中位数 0.63）。
 * 簇本来就不是「情绪群」，是「同一段时间在说同一件事」——标签也是拿词种的。
 * 情绪该表现的地方是边的强弱、颜色、以及桥（顿悟）候选，不是户口本。
 */
export function topicalScore(a, b) {
  const textSim = jaccard(new Set(a?.tok ?? []), new Set(b?.tok ?? []));
  const hours = Math.abs((a?.t0 ?? 0) - (b?.t0 ?? 0)) / 3600000;
  return clamp(0.6 * textSim + 0.4 * Math.exp(-hours / 72), 0, 1);
}

/** 找一个可能代表同一件事的既有节点。 */
function findTwin(nodes, tok, ts, opts) {
  let best = null;
  let bestSim = 0;
  for (const node of nodes) {
    const sim = jaccard(new Set(node.tok ?? []), new Set(tok));
    if (sim < opts.mergeSim) continue;
    const days = Math.abs((node.t0 ?? 0) - ts) / DAY;
    if (days > 7) continue;
    if (sim > bestSim) {
      bestSim = sim;
      best = node;
    }
  }
  return best;
}

function nextId(graph) {
  graph.counters ??= { seq: 0, recall: 0 };
  graph.counters.seq += 1;
  return `e_${String(graph.counters.seq).padStart(4, '0')}`;
}

/**
 * 写入一个事件节点。重复写入会合并（hits 上升、w0 向 1 靠近），不会无限膨胀。
 * @returns {{node: object, merged: boolean}}
 */
/** 一个节点最多记多少次「又发生了」——再长就不是记忆，是台账。 */
const DATES_CAP = 120;

function rememberDate(node, ts) {
  if (!Array.isArray(node.dates)) node.dates = [];
  node.dates.push(ts);
  if (node.dates.length > DATES_CAP) node.dates.splice(0, node.dates.length - DATES_CAP);
  node.lastAt = Math.max(Number(node.lastAt ?? 0), ts);
}

/** 合并同一件事的又一次发生：权重向 1 渐近，日期追加。 */
/** 关键实体合并：同一件事重复写入时，实体集合取并集（不覆盖、不丢）。 */
function mergeKeys(node, keys) {
  if (!Array.isArray(keys) || keys.length === 0) return;
  const merged = new Set(Array.isArray(node.keys) ? node.keys : []);
  for (const k of keys) if (typeof k === 'string' && k.trim().length > 0) merged.add(k);
  node.keys = [...merged].slice(0, 12);
}

function mergeInto(node, ts, conf) {
  node.hits += 1;
  node.w0 = clamp(node.w0 + 0.15 * (1 - node.w0), 0, 1);
  node.touched = Math.max(node.touched, ts);
  node.w = decayed(node.w0, 0, conf.d, conf.tau);
  rememberDate(node, ts);
}

/**
 * 写下一条记忆。同一个节点可以承载「一件事发生过很多次」：
 * 同文本 + 同情境 = 同一件事又发生了一次（跨月也合并）；
 * 模糊相似仍受 7 天窗口约束（findTwin）。
 * @returns {{node: object, merged: boolean}}
 */
export function addNode(graph, event, opts = {}) {
  const conf = { ...DEFAULT_OPTS, ...(opts ?? {}) };
  const ts = Number.isFinite(event.ts) ? event.ts : Date.now();
  const text = String(event.text ?? '').trim();
  const tok = atoms(text);
  // 记忆域（v2）：同一条「差量」可以是外部事件、自己的思考、或交互。
  // 思考默认进假设层——没被行为验证过的东西，不该和事实平起平坐。
  const domain = event.domain ?? 'world';
  const agency = event.agency ?? 'observed';
  const worldline = event.worldline ?? 'real';
  const layer = event.layer ?? (domain === 'self' || agency === 'imagined' ? 'hypothesis' : 'fact');
  const ctx = event.ctx ?? '';
  // 没给光晕就自己从文本抽：模块要能独立用，不能指望调用方一定算好。
  const inferred = Array.isArray(event.raw) ? null : glowOf(text, event.lexicon);
  const raw = Array.isArray(event.raw) ? event.raw : inferred.raw;
  const spread = Number.isFinite(event.spread) ? event.spread : (inferred?.spread ?? 0.6);

  const same = graph.nodes.find(
    (n) =>
      n.text === text &&
      (n.worldline ?? 'real') === worldline &&
      (n.layer ?? 'fact') === layer &&
      (n.ctx ?? '') === ctx,
  );
  if (same) {
    mergeInto(same, ts, conf);
    mergeKeys(same, event.keys);
    return { node: same, merged: true };
  }

  const twin = findTwin(graph.nodes, tok, ts, conf);
  // 只和同世界线、同证据层的节点合并：虚构不许并进真实，假设不许并进事实。
  if (twin && (twin.worldline ?? 'real') === worldline && (twin.layer ?? 'fact') === layer) {
    mergeInto(twin, ts, conf);
    mergeKeys(twin, event.keys);
    return { node: twin, merged: true };
  }

  // 初始权重：调用方可以给一个更小的起点（0.02..1），否则从 1 开始。
  // w 与 w0 同值——w0 是起点，w 是之后会被衰减/强化的当前值。
  const w0 = Number.isFinite(event.w0) && event.w0 > 0 ? clamp(event.w0, 0.02, 1) : 1;

  const node = {
    id: nextId(graph),
    t0: ts,
    t1: ts,
    dates: [ts],
    lastAt: ts,
    text,
    ctx,
    tok: tok.slice(0, 400),
    glow: {
      raw: raw.map((x) => clamp(x, -1, 1)),
      spread: clamp(spread, 0, 1),
      z: zOf(raw, graph.cal),
    },
    w0,
    w: w0,
    hits: 1,
    recalls: 0,
    confirms: [],
    touched: ts,
    cluster: 0,
    level: 'short',
    silent: Boolean(event.silent),
    salience: Number.isFinite(event.salience) ? clamp(event.salience, 0, 1) : null,
    speaker: event.speaker ?? null,
    segMode: event.segMode ?? null,
    scope: event.scope ?? {},
    domain,
    agency,
    worldline,
    layer,
    state: 'live',
    red: Boolean(event.red),
    evidence: Array.isArray(event.evidence) ? event.evidence : [],
    env: event.env ?? null,
    objects: Array.isArray(event.objects) ? event.objects : [],
    trace: event.trace ?? null,
    dust: event.dust ?? null,
    // 模型切分给的关键实体：实体消解的原始材料，缺失就是空数组（老节点没有这个字段）
    keys: Array.isArray(event.keys)
      ? [...new Set(event.keys.filter((k) => typeof k === 'string' && k.trim().length > 0))].slice(0, 12)
      : [],
  };

  graph.nodes.push(node);
  linkNode(graph, node, conf);
  linkFlip(graph, node, event);
  return { node, merged: false };
}

/**
 * 按天查：那一天发生过什么。
 * 旧节点没有 dates 时退回 t0，不补造历史。
 * @param {object} graph
 * @param {string} day 'YYYY-MM-DD'（UTC）
 */
export function nodesOnDay(graph, day) {
  const key = String(day);
  const out = [];
  for (const node of graph.nodes ?? []) {
    const dates = Array.isArray(node.dates) && node.dates.length > 0 ? node.dates : [node.t0 ?? 0];
    const count = dates.filter((ts) => new Date(ts).toISOString().slice(0, 10) === key).length;
    if (count === 0) continue;
    out.push({
      id: node.id,
      text: node.text,
      times: dates.length,
      count,
      lastAt: Number(node.lastAt ?? node.t0 ?? 0),
    });
  }
  return out;
}

/** 给一个新节点连边：预算内最相关的若干个 + 一个时间上的前驱。 */
export function linkNode(graph, node, opts = {}) {
  const conf = { ...DEFAULT_OPTS, ...(opts ?? {}) };
  // 边预算是硬上限：没有上限，「末梢事件群归于平静」就永远发生不了，
  // 波会在核心里来回荡——稠密图是随机性失效、也是共振失控的根源。
  const maxDegree = conf.edgeBudget + 1;
  const degrees = degreeMap(graph);
  const room = (id) => (degrees.get(id) ?? 0) < maxDegree;

  const others = graph.nodes.filter((n) => n.id !== node.id && room(n.id));
  if (others.length === 0) return [];

  const scored = others
    .map((other) => ({ other, s: affinity(node, other) }))
    .sort((a, b) => Math.abs(b.s) - Math.abs(a.s))
    .slice(0, Math.max(1, conf.edgeBudget));

  // 相反光晕也要留一条边：没有负边，抑制就无从传播，人格只会越卷越单一。
  const mostNegative = others
    .map((other) => ({ other, s: affinity(node, other) }))
    .filter((x) => x.s < -0.3)
    .sort((a, b) => a.s - b.s)[0];

  const picks = [...scored];
  if (mostNegative && !picks.some((p) => p.other.id === mostNegative.other.id)) {
    picks.push(mostNegative);
  }

  // 时间前驱：不相关也要连着，这是「上下文顺序」，不是「意义相关」
  const predecessor = others
    .slice()
    .sort((a, b) => Math.abs(a.t0 - node.t0) - Math.abs(b.t0 - node.t0))[0];
  if (predecessor && !picks.some((p) => p.other.id === predecessor.id)) {
    picks.push({ other: predecessor, s: clamp(affinity(node, predecessor), -1, 1) });
  }

  const made = [];
  for (const pick of picks.slice(0, maxDegree)) {
    const key = pairKey(node.id, pick.other.id);
    if (graph.edges.some((edge) => edge.key === key)) continue;
    const edge = {
      key,
      a: node.id < pick.other.id ? node.id : pick.other.id,
      b: node.id < pick.other.id ? pick.other.id : node.id,
      s: Number(pick.s.toFixed(4)),
      tp: Number(topicalScore(node, pick.other).toFixed(4)),
      kind: 'link',
      created: node.t0,
      lastHit: null,
    };
    graph.edges.push(edge);
    made.push(edge);
  }
  return made;
}

/**
 * 跃迁边：把「收束」和它出发的那段「泛想」连起来——跃迁本身就是一条记忆。
 * 目标节点不存在时静默跳过：写坏了不能把整次写入带崩。
 */
function linkFlip(graph, node, event) {
  const fromId = event?.trace?.flipFrom;
  if (!fromId) return false;
  const from = graph.nodes.find((n) => n.id === fromId && n.id !== node.id);
  if (!from) return false;
  const a = node.id < from.id ? node.id : from.id;
  const b = node.id < from.id ? from.id : node.id;
  const key = `${a}|${b}`;
  const existing = graph.edges.find((e) => e.key === key);
  if (existing) {
    // 同一对只留一条边：普通连边升级成跃迁边，不叠第二条。
    if (existing.kind === 'link') existing.kind = 'flip';
    existing.s = Math.max(existing.s, clamp(affinity(node, from), 0.1, 1));
    return true;
  }
  return addEdge(graph, {
    key,
    a,
    b,
    s: clamp(affinity(node, from), 0.1, 1),
    tp: Number(topicalScore(node, from).toFixed(4)),
    kind: 'flip',
    created: node.t0,
    lastHit: null,
  });
}

export function degreeOf(graph, id) {
  return graph.edges.filter((edge) => edge.a === id || edge.b === id).length;
}

/** 一次性的度数表，连线时用来守边预算。 */
function degreeMap(graph) {
  const map = new Map();
  for (const edge of graph.edges) {
    map.set(edge.a, (map.get(edge.a) ?? 0) + 1);
    map.set(edge.b, (map.get(edge.b) ?? 0) + 1);
  }
  return map;
}

/** 并查集分簇：正关联 > 阈值的节点归为同一个「根群」。 */
export function assignClusters(graph, opts = {}) {
  const conf = { ...DEFAULT_OPTS, ...(opts ?? {}) };
  const parent = new Map(graph.nodes.map((n) => [n.id, n.id]));

  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const edge of graph.edges) {
    const score = Number.isFinite(edge.tp) ? edge.tp : edge.s;
    if (score > conf.clusterThreshold && parent.has(edge.a) && parent.has(edge.b)) {
      union(edge.a, edge.b);
    }
  }

  const roots = new Map();
  let index = 0;
  for (const node of graph.nodes) {
    const root = find(node.id);
    if (!roots.has(root)) {
      roots.set(root, index);
      index += 1;
    }
    node.cluster = roots.get(root);
  }
  return roots.size;
}

/** 簇熵（bits）。这就是「年龄」：事件越多样，熵越大。 */
export function clusterEntropy(graph) {
  const sizes = new Map();
  for (const node of graph.nodes) sizes.set(node.cluster, (sizes.get(node.cluster) ?? 0) + 1);
  const total = graph.nodes.length;
  if (total === 0) return 0;
  let entropy = 0;
  for (const size of sizes.values()) {
    const p = size / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** 阻力函数的输入量 x：读图自身的簇熵，不读外部时钟。 */
export function resistanceInput(graph) {
  return clusterEntropy(graph);
}

/** 全员按幂律衰减。 */
export function decayGraph(graph, now, opts = {}) {
  const conf = { ...DEFAULT_OPTS, ...(opts ?? {}) };
  let sum = 0;
  for (const node of graph.nodes) {
    const ageDays = (now - (node.touched ?? node.t0)) / DAY;
    node.w = clamp(decayed(node.w0, ageDays, conf.d, conf.tau), 0, 1);
    sum += node.w;
  }
  return { mean: graph.nodes.length === 0 ? 0 : sum / graph.nodes.length };
}

/** 召回时加固：w0 向 1 渐近，不会一步封顶。 */
export function reinforce(graph, id, now, eta = 0.18) {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node) return null;
  node.w0 = clamp(node.w0 + eta * (1 - node.w0), 0, 1);
  node.w = clamp(decayed(node.w0, 0, DEFAULT_OPTS.d, DEFAULT_OPTS.tau), 0, 1);
  node.hits += 1;
  node.recalls = (node.recalls ?? 0) + 1;
  node.touched = now;
  node.silent = false;
  if (!Array.isArray(node.confirms)) node.confirms = [];
  node.confirms.push(now);
  return node;
}

/** 每个节点的权重排名（给「最亮的三颗星」用）。 */
export function topByWeight(graph, k = 3) {
  return graph.nodes
    .slice()
    .sort((a, b) => b.w - a.w)
    .slice(0, k)
    .map((node) => ({ id: node.id, text: node.text, w: node.w, level: node.level, cluster: node.cluster }));
}

/* ── 跳跃溯洄：跨簇的「跳边」──────────────────────────────────────
 * 人能从一件事直接跳到很远的、但情绪极像的另一件事（弱细节的跳跃联想）。
 * 代价是：走跳边之后，后续衰减加倍（recall.js 里用 ρ² 实现）。
 * 强度受母节点权重与目标簇整体权重共同限制（用户要求）。
 */

function bfsDistance(graph, fromId, maxHops, opts = {}) {
  const ignoreSkip = opts.ignoreSkip === true;
  const adj = new Map();
  for (const edge of graph.edges) {
    if (ignoreSkip && (edge.kind ?? 'link') === 'skip') continue;
    if (!adj.has(edge.a)) adj.set(edge.a, []);
    if (!adj.has(edge.b)) adj.set(edge.b, []);
    adj.get(edge.a).push(edge.b);
    adj.get(edge.b).push(edge.a);
  }
  const dist = new Map([[fromId, 0]]);
  let frontier = [fromId];
  for (let hop = 1; hop <= maxHops; hop += 1) {
    const next = [];
    for (const id of frontier) {
      for (const to of adj.get(id) ?? []) {
        if (dist.has(to)) continue;
        dist.set(to, hop);
        next.push(to);
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }
  dist.delete(fromId);
  return dist;
}

/**
 * 建跳边：跨簇、无直连、光晕极像、图距 3–5。
 * @returns {number} 新建了多少条
 */
export function linkSkipEdges(graph, opts = {}) {
  const conf = {
    skipBudget: 2,
    skipMinSim: 0.72,
    skipMinHops: 3,
    skipMaxHops: 5,
    maxNodes: 400,
    ...(opts ?? {}),
  };

  const clusterWeight = new Map();
  for (const node of graph.nodes) {
    const row = clusterWeight.get(node.cluster) ?? { sum: 0, n: 0 };
    row.sum += node.w ?? 0;
    row.n += 1;
    clusterWeight.set(node.cluster, row);
  }
  const meanWeight = (cluster) => {
    const row = clusterWeight.get(cluster);
    return row && row.n > 0 ? row.sum / row.n : 0;
  };

  const existing = new Set(graph.edges.map((edge) => edge.key));
  const taken = new Map();
  const candidates = [];
  const queued = new Set();

  for (const src of graph.nodes.slice(0, conf.maxNodes)) {
    const dist = bfsDistance(graph, src.id, conf.skipMaxHops);
    for (const node of graph.nodes) {
      if (node.id === src.id) continue;
      if (node.cluster === src.cluster) continue;
      const hops = dist.get(node.id);
      if (hops === undefined || hops < conf.skipMinHops || hops > conf.skipMaxHops) continue;
      const key = pairKey(src.id, node.id);
      if (existing.has(key) || queued.has(key)) continue;
      const sim = cosine(shrink(src.glow.z, src.glow.spread), shrink(node.glow.z, node.glow.spread));
      if (sim < conf.skipMinSim) continue;
      // 强度：光晕像² × 母节点权重 × 目标簇整体权重
      const strength = clamp(sim * sim * (src.w ?? 1) * meanWeight(node.cluster), 0, 1);
      if (strength < 0.05) continue;
      queued.add(key);
      candidates.push({ key, a: src.id, b: node.id, s: strength, order: strength });
    }
  }

  candidates.sort((x, y) => y.s - x.s);
  let made = 0;
  for (const row of candidates) {
    const ca = taken.get(row.a) ?? 0;
    const cb = taken.get(row.b) ?? 0;
    if (ca >= conf.skipBudget || cb >= conf.skipBudget) continue;
    taken.set(row.a, ca + 1);
    taken.set(row.b, cb + 1);
    const skipA = graph.nodes.find((node) => node.id === row.a);
    const skipB = graph.nodes.find((node) => node.id === row.b);
    if (!addEdge(graph, {
      key: row.key,
      a: row.a < row.b ? row.a : row.b,
      b: row.a < row.b ? row.b : row.a,
      s: Number(row.s.toFixed(4)),
      tp: Number(topicalScore(skipA, skipB).toFixed(4)),
      kind: 'skip',
      created: Date.now(),
      lastHit: null,
    })) continue;
    made += 1;
  }
  return made;
}

/**
 * 全图重连：清掉普通边，按新的边预算重新连一遍。
 *
 * 增量建边有个死穴——后进的节点挤不进已经满员的邻居，图会越导越散
 * （实测 596 个事件切出 584 个簇）。导入完必须重连一次。
 */
export function relinkAll(graph, opts = {}) {
  const conf = { edgeBudget: 6, keepSkip: true, rebuildSkip: false, maxNodes: 2000, ...(opts ?? {}) };
  // rebuildSkip：连跳边一起清空，由调用方按当前的 skipBudget 重新生成。
  // 否则跳边只增不减（预算调小了也不会少），越跑越像一张网。
  graph.edges = conf.rebuildSkip ? [] : conf.keepSkip ? graph.edges.filter((edge) => edge.kind === 'skip') : [];
  const nodes = graph.nodes.filter((node) => !node.mergedInto).slice(0, conf.maxNodes);
  const degrees = new Map();
  const maxDegree = conf.edgeBudget + 1;

  for (const node of nodes) {
    const scored = [];
    for (const other of nodes) {
      if (other.id === node.id) continue;
      if ((degrees.get(other.id) ?? 0) >= maxDegree) continue;
      scored.push({ other, s: affinity(node, other) });
    }
    scored.sort((a, b) => Math.abs(b.s) - Math.abs(a.s));
    let made = 0;
    for (const pick of scored) {
      if (made >= conf.edgeBudget) break;
      if ((degrees.get(node.id) ?? 0) >= maxDegree) break;
      if (graph.edges.some((edge) => edge.key === pairKey(node.id, pick.other.id))) continue;
      addEdge(graph, {
        key: pairKey(node.id, pick.other.id),
        a: node.id < pick.other.id ? node.id : pick.other.id,
        b: node.id < pick.other.id ? pick.other.id : node.id,
        s: Number(pick.s.toFixed(4)),
        tp: Number(topicalScore(node, pick.other).toFixed(4)),
        kind: 'link',
        created: node.t0,
        lastHit: null,
      });
      degrees.set(node.id, (degrees.get(node.id) ?? 0) + 1);
      degrees.set(pick.other.id, (degrees.get(pick.other.id) ?? 0) + 1);
      made += 1;
    }
  }
  return { edges: graph.edges.length, nodes: nodes.length, budget: conf.edgeBudget };
}

/* ── 视图过滤（单库多视图）──────────────────────────────────────
 * 记忆只存一份，节点带 scope；视图只是**候选集滤镜**，不改任何数据。
 * 返回的节点/边与全图共享对象引用，所以在视图上做的加固/唤醒会写回全图。
 */
export function filterView(graph, view, scope = {}) {
  if (!view || view === 'global') return graph;
  const { workspaceId, workspacePath, sessionId, sessionCwds, legacyBasenameFallback } = scope ?? {};
  const wantedPath = workspacePath ? normPath(workspacePath) : '';
  const wantedName = workspaceId || (wantedPath ? basename(String(workspacePath)) : '');
  const keep = (node) => {
    const s = node.scope ?? {};
    // 没有 workspaceId/sessionId 时不能匹配 s.w === null / s.s === null 的节点：
    // 那会把「不知道当前是谁」误判成「这些无归属节点都属于当前」。
    if (view === 'workspace') {
      if (wantedPath) {
        // 新节点带全路径；旧节点按会话 cwd 补位；再不行才按唯一的 basename 兜底。
        if (typeof s.wp === 'string' && s.wp) return normPath(s.wp) === wantedPath;
        if (s.s && sessionCwds && typeof sessionCwds.get === 'function') {
          const mapped = sessionCwds.get(s.s);
          if (mapped) return normPath(mapped) === wantedPath;
        }
        if (legacyBasenameFallback && wantedName) return s.w === wantedName;
        return false;
      }
      return Boolean(wantedName) && s.w !== undefined && s.w === wantedName;
    }
    if (view === 'session') return Boolean(sessionId) && s.s !== undefined && s.s === sessionId;
    return true;
  };
  const nodes = graph.nodes.filter(keep);
  const ids = new Set(nodes.map((node) => node.id));
  return {
    ...graph,
    nodes,
    edges: graph.edges.filter((edge) => ids.has(edge.a) && ids.has(edge.b)),
  };
}

/* ── 桥候选（顿悟的离线预计算）────────────────────────────────────
 * 定义：两个不同的簇之间，两个节点「光晕极像、却没有直接边」，且图距 3–5。
 * 1–2 跳是已知关联（不算顿悟），6 跳以上基本是随机撞上的巧合。
 * 这层只**离线找**、写进候选队列；什么时候"点燃"由召回决定（两端同时被唤起）。
 */

/**
 * @returns {{bridges:object[], scanned:number, fresh:number}}
 */
export function findBridges(graph, opts = {}) {
  const conf = {
    minHops: 3,
    maxHops: 5,
    minSimFloor: 0.22, // 绝对下限；真正的门槛由分位数自校准
    simQuantile: 0.85, // 取跨簇相似度的前 15%
    minWeight: 0.1, // 「一件大事和一件小事像」也该算桥，别只看大权重
    maxBridges: 6,
    maxNodes: 400,
    cooldownDays: 7,
    ...(opts ?? {}),
  };

  const now = Date.now();
  const cooldown = conf.cooldownDays * 86400000;
  const seen = new Set(
    (graph.bridgesSeen ?? [])
      .filter((row) => now - (row.at ?? 0) < cooldown)
      .map((row) => row.key),
  );
  const existing = new Set(
    graph.edges.filter((edge) => (edge.kind ?? 'link') !== 'skip').map((edge) => edge.key),
  );
  const candidates = [];

  const pool = graph.nodes
    .filter((node) => (node.w ?? 0) >= conf.minWeight)
    .sort((a, b) => b.w - a.w)
    .slice(0, conf.maxNodes);

  for (const src of pool) {
    // 结构距离走「普通关联图」：跳边不算通路，否则桥自己把自己的距离压成 1
    const dist = bfsDistance(graph, src.id, conf.maxHops, { ignoreSkip: true });
    for (const node of pool) {
      if (node.id === src.id) continue;
      if (node.cluster === src.cluster) continue;
      const hops = dist.get(node.id);
      if (hops === undefined || hops < conf.minHops || hops > conf.maxHops) continue;
      const key = pairKey(src.id, node.id);
      if (existing.has(key) || seen.has(key)) continue;
      const sim = cosine(shrink(src.glow.z, src.glow.spread), shrink(node.glow.z, node.glow.spread));
      // 距离偏离「4 跳」越远越弱；两端都要够重
      const distanceFit = Math.exp(-Math.abs(hops - 4) / 2);
      candidates.push({
        key,
        a: src.id,
        b: node.id,
        aText: clipText(src.text, 40),
        bText: clipText(node.text, 40),
        hops,
        sim,
        wa: src.w ?? 0,
        wb: node.w ?? 0,
        distanceFit,
      });
    }
  }

  // 阈值自校准：光晕相似度的绝对尺度因库而异，定死一定错
  const threshold = Math.max(conf.minSimFloor, quantile(candidates.map((row) => row.sim), conf.simQuantile));

  const picked0 = [];
  for (const row of candidates) {
    if (row.sim < threshold) continue;
    if ((row.wa ?? 0) < conf.minWeight || (row.wb ?? 0) < conf.minWeight) continue;
    const score = clamp(row.sim ** 2 * row.wa * row.wb * row.distanceFit, 0, 1);
    if (score < 0.02) continue;
    picked0.push({
      key: row.key,
      a: row.a,
      b: row.b,
      aText: row.aText,
      bText: row.bText,
      hops: row.hops,
      sim: Number(row.sim.toFixed(3)),
      score: Number(score.toFixed(4)),
    });
  }

  picked0.sort((x, y) => y.score - x.score);
  const picked = [];
  const used = new Set();
  for (const row of picked0) {
    if (picked.length >= conf.maxBridges) break;
    if (used.has(row.a) || used.has(row.b)) continue;
    used.add(row.a);
    used.add(row.b);
    picked.push({ ...row, at: now, lit: false });
  }

  return { bridges: picked, scanned: candidates.length, fresh: picked.length, threshold: Number(threshold.toFixed(3)) };
}

function clipText(text, limit) {
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  return body.length <= limit ? body : `${body.slice(0, limit - 1)}…`;
}

/** 把候选写进图，并记录冷却表（同一对 N 天内不重复冒出来）。 */
export function recordBridges(graph, bridges, now = Date.now()) {
  graph.bridgesSeen ??= [];
  graph.bridges = bridges;
  for (const row of bridges) {
    graph.bridgesSeen.push({ key: row.key, at: now });
  }
  // 只留最近 200 条冷却记录
  if (graph.bridgesSeen.length > 200) {
    graph.bridgesSeen = graph.bridgesSeen.slice(-200);
  }
  return graph.bridges.length;
}

/** 召回时两端同时亮起 = 点燃：这一刻就是「突然想通了」。 */
export function lightBridges(graph, ids, now = Date.now()) {
  const hit = new Set(ids);
  let lit = 0;
  for (const bridge of graph.bridges ?? []) {
    if (bridge.lit) continue;
    if (hit.has(bridge.a) && hit.has(bridge.b)) {
      bridge.lit = true;
      bridge.litAt = now;
      lit += 1;
    }
  }
  return lit;
}

/**
 * 把两个节点合成一个「父节点」。
 * 子节点保留（事实轨不动），只降权；父节点 spread 变大（糊度就是合并的痕迹）。
 */
function mergePair(graph, a, b, opts) {
  const conf = { ...DEFAULT_OPTS, ...(opts ?? {}) };
  const id = nextId(graph);
  const meanRaw = a.glow.raw.map((x, i) => (x + b.glow.raw[i]) / 2);
  const meanZ = a.glow.z.map((x, i) => (x + b.glow.z[i]) / 2);
  const parent = {
    id,
    t0: Math.min(a.t0, b.t0),
    t1: Math.max(a.t1 ?? a.t0, b.t1 ?? b.t0),
    text: a.text.length <= b.text.length ? a.text : b.text,
    ctx: a.ctx ?? '',
    tok: [...new Set([...(a.tok ?? []), ...(b.tok ?? [])])].slice(0, 400),
    glow: {
      raw: meanRaw.map((x) => clamp(x, -1, 1)),
      spread: clamp(Math.max(a.glow.spread, b.glow.spread) + 0.2, 0, 1),
      z: meanZ.map((x) => clamp(x, -4, 4)),
    },
    w0: Math.max(a.w0, b.w0),
    w: Math.max(a.w, b.w),
    hits: (a.hits ?? 0) + (b.hits ?? 0),
    recalls: 0,
    confirms: [],
    touched: Math.max(a.touched ?? a.t0, b.touched ?? b.t0),
    cluster: a.cluster,
    level: 'long',
    silent: false,
    children: [a.id, b.id],
    mergedFrom: [a.id, b.id],
  };

  a.mergedInto = id;
  b.mergedInto = id;
  a.w0 = clamp(a.w0 * 0.4, 0, 1);
  b.w0 = clamp(b.w0 * 0.4, 0, 1);
  a.w = clamp(a.w * 0.4, 0, 1);
  b.w = clamp(b.w * 0.4, 0, 1);

  graph.nodes.push(parent);
  linkNode(graph, parent, conf);
  return parent;
}

/**
 * 合并判定。规则见 devlog 10.3：
 *   P ∝ sim − distinct + log(1+Δt) − recalls
 * 这里用硬阈值实现（可解释、可测），任何一个条件不满足就不合并。
 *
 * @returns {{merged:number, pairs:object[]}}
 */
export function maybeMerge(graph, opts = {}) {
  const conf = {
    mergeSim: 0.62,
    mergeDistinctMax: 0.9,
    mergeMaxRecalls: 1,
    mergeMaxPairs: 8,
    ...(opts ?? {}),
  };

  const byCluster = new Map();
  for (const node of graph.nodes) {
    if (node.mergedInto) continue;
    if (!byCluster.has(node.cluster)) byCluster.set(node.cluster, []);
    byCluster.get(node.cluster).push(node);
  }

  const pairs = [];
  for (const members of byCluster.values()) {
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const a = members[i];
        const b = members[j];
        if (a.mergedInto || b.mergedInto) continue;
        // 被反复想起的事不该被"糊掉"
        if ((a.recalls ?? 0) + (b.recalls ?? 0) > conf.mergeMaxRecalls) continue;
        const textSim = jaccard(new Set(a.tok ?? []), new Set(b.tok ?? []));
        const glowSim = Math.max(0, cosine(shrink(a.glow.z, a.glow.spread), shrink(b.glow.z, b.glow.spread)));
        const sim = 0.5 * textSim + 0.5 * glowSim;
        if (sim < conf.mergeSim) continue;
        // 单一特征值明显不同 → 一票否决
        let distinct = 0;
        for (let d = 0; d < 4; d += 1) distinct = Math.max(distinct, Math.abs(a.glow.z[d] - b.glow.z[d]));
        if (distinct > conf.mergeDistinctMax) continue;
        pairs.push({ a, b, sim, distinct });
      }
    }
  }

  pairs.sort((x, y) => y.sim - x.sim);
  const done = new Set();
  const mergedPairs = [];
  for (const pair of pairs) {
    if (mergedPairs.length >= conf.mergeMaxPairs) break;
    if (done.has(pair.a.id) || done.has(pair.b.id)) continue;
    const parent = mergePair(graph, pair.a, pair.b, conf);
    done.add(pair.a.id);
    done.add(pair.b.id);
    mergedPairs.push({ parent: parent.id, children: [pair.a.id, pair.b.id], sim: Number(pair.sim.toFixed(3)) });
  }
  return { merged: mergedPairs.length, pairs: mergedPairs };
}
