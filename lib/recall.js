/**
 * 召回层（v2）：归一化扩散 + 宽度预算 + 跳跃溯洄 + 对抗性偏置。
 *
 * 一句话：**影响是流量，不是存量。**
 *
 * v2 相对 v1 的三个硬改动：
 * 1. BFS 累加 → **带重启的归一化扩散**：每跳重归一化，总质量恒为 1，
 *    图再密也不会"越扩散越多"；`(1−ρ)a₀` 的重启项天然压住逆向回音。
 * 2. 每跳只保留 top-B 个节点（**宽度预算**），"传播太广"是硬限制，不靠调参。
 * 3. 负向情绪沉浸够久时，加**对抗性偏置**：偏向召回"和当前心情相反"的事。
 *
 * @module dsh-starmap/recall
 */

import { cosine, glowOf, shrink } from './emotion.js';
import { lightBridges, reinforce } from './graph.js';
import { biasGain, advanceMood } from './gates.js';
import { atoms, jaccard, mulberry32, seedFrom } from './text.js';
import { dequantize } from './embed.js';

const DEFAULT_RECALL = {
  k: 5,
  hops: 3,
  seeds: 4,
  rho: 0.55, // 每跳保留度（damping）
  breadth: 6, // 每跳最多保留多少个节点
  seedBoost: 3,
  glowWeight: 0.6,
  directWeight: 0.6, // 直接匹配在最终分数里的占比（凸组合，不是加法）
  gamma: 10,
  reinforce: true,
  halfLifeNegHours: 30,
  clamp: 0.85,
  counterGain: 1.2,
  includeFiction: false, // 虚构层（预训练场）默认不参与召回
  hypothesisWeight: 0.85, // 假设层可见，但压不过事实
  silentPenalty: 0.62, // 静默节点降权：只在最终分数上乘，不改变可见性
  worldPenalty: 0.3, // 预训练场节点降权：它们不是「真实经历」，不该占普通召回的位子
  vecWeight: 0.45, // 有向量时，向量相似度在文本一路里的占比
  archivedVisible: false, // 归档节点默认不可见
  layers: ['fact', 'hypothesis'],
};

/**
 * 预训练场节点：world 桥写入时 ctx 带 `world:<env>`。
 * 只认 ctx 前缀，不看 domain —— absorb 写入的外部事件 domain 也叫 world，不能误伤。
 */
export function isWorldNode(node) {
  return typeof node?.ctx === 'string' && node.ctx.startsWith('world:');
}

/** 可见性：不可见的节点既不进种子，也不进打分。 */
function visibleNode(node, conf) {  if (node.archived) return false;
  if ((node.worldline ?? 'real') === 'fiction' && !conf.includeFiction) return false;
  const layers = Array.isArray(conf.layers) ? conf.layers : ['fact', 'hypothesis'];
  return layers.includes(node.layer ?? 'fact');
}

/** 四种回忆状态。既视感不是 bug，是「有味道但说不清」。 */
export function classifyHit(glowSim, textSim, opts = {}) {
  const glowT = opts.glowThreshold ?? 0.65;
  const textT = opts.textThreshold ?? 0.18;
  if (glowSim > glowT && textSim > textT) return 'recollected';
  if (glowSim > glowT) return 'deja_vu';
  if (textSim > textT) return 'named_only';
  return 'no_anchor';
}

function adjacency(graph) {
  const map = new Map();
  for (const edge of graph.edges) {
    if (!map.has(edge.a)) map.set(edge.a, []);
    if (!map.has(edge.b)) map.set(edge.b, []);
    map.get(edge.a).push({ to: edge.b, s: edge.s, kind: edge.kind ?? 'link' });
    map.get(edge.b).push({ to: edge.a, s: edge.s, kind: edge.kind ?? 'link' });
  }
  return map;
}

function gumbel(rand) {
  const u = Math.max(1e-9, Math.min(1 - 1e-9, rand()));
  return -Math.log(-Math.log(u));
}

function normalizeMap(map) {
  let total = 0;
  for (const v of map.values()) total += Math.max(0, v);
  if (total <= 1e-12) return null;
  const out = new Map();
  for (const [k, v] of map) if (v > 0) out.set(k, v / total);
  return out;
}

/**
 * 归一化扩散（带重启 + 宽度预算）。
 * 导出的原因是：消融测试与可视化都要能复用同一套传播。
 *
 * @returns {Map<string, number>} 归一化后的激活分布
 */
export function propagate(graph, seeds, opts = {}) {
  const conf = { ...DEFAULT_RECALL, ...(opts ?? {}) };
  const rho = Math.max(0.05, Math.min(0.95, conf.rho));
  const breadth = Math.max(1, conf.breadth | 0);
  const hops = Math.max(0, Math.min(8, conf.hops | 0));

  const a0 = normalizeMap(new Map(seeds));
  if (a0 === null) return new Map();

  let a = new Map(a0);
  let frontier = [...a.keys()];
  const usedSkip = new Set();
  const adj = adjacency(graph);

  for (let hop = 1; hop <= hops; hop += 1) {
    const next = new Map();
    // 重启项：把种子按 (1−ρ) 注回去，压住回流
    for (const [id, v] of a0) next.set(id, (next.get(id) ?? 0) + (1 - rho) * v);

    for (const id of frontier) {
      const from = a.get(id) ?? 0;
      if (from <= 0) continue;
      const damp = usedSkip.has(id) ? rho * rho : rho; // 跳过跳边之后，衰减加倍
      for (const { to, s, kind } of adj.get(id) ?? []) {
        if (s <= 0) continue;
        next.set(to, (next.get(to) ?? 0) + from * s * damp);
        if (kind === 'skip') usedSkip.add(to);
      }
    }

    const normed = normalizeMap(next);
    if (normed === null) break;
    const kept = [...normed.entries()].sort((x, y) => y[1] - x[1]).slice(0, breadth);
    a = new Map(kept);
    frontier = kept.map((row) => row[0]);
  }
  return a;
}

export function recall(graph, params = {}, opts = {}) {
  const conf = { ...DEFAULT_RECALL, ...(opts ?? {}) };
  const now = Number.isFinite(params.now) ? params.now : Date.now();
  const k = Math.max(1, Math.min(50, params.k ?? conf.k));
  const ctx = String(params.ctx ?? '');
  const query = String(params.query ?? '');
  const gamma = Number.isFinite(params.gamma) ? params.gamma : conf.gamma;

  const seed = seedFrom(ctx, query);
  const rand = mulberry32(seed);

  const level = params.level === 'session' || params.level === 'workspace' ? params.level : 'global';
  const source = graph.moods?.[level] ?? graph.mood;
  const mood = advanceMood(source, now, conf);
  const bias = biasGain(mood, graph.cal, conf.clamp, { ...conf, now });
  const cal = graph.cal;
  const shifted = bias.z.map((x) => x * bias.scale);

  if (graph.nodes.length === 0) {
    return { hits: [], seed, mood: mood.mu, load: bias.load, scale: bias.scale, counter: bias.counter, empty: true };
  }

  // 线索的情绪向量：纯词表打底；调用方可以传「带实体先验修正」的 cue（词汇情绪感知，层3/4）。
  // 层1 永远在场，层3/4 只是叠加——没有实体就不用，结果与纯词表逐字一致。
  const cue = opts?.cue && Array.isArray(opts.cue.raw) && opts.cue.raw.length === 4 ? opts.cue : glowOf(query);
  const zCue = cue.raw.map((x, i) => (x - cal.mu[i]) / (cal.sd[i] || 1));
  const deltaCue = zCue.map((x, i) => x - shifted[i]);
  const cueVec = shrink(deltaCue, cue.spread);

  const queryTokens = atoms(query);
  const direct = new Map();
  const glowSims = new Map();
  const textSims = new Map();
  const vecSims = new Map();
  const opposition = new Map();

  // 心境方向（去偏之后剩下的那点"朝向"），用于对抗性偏置
  const moodDir = bias.z.slice();

  // 向量第一遍：先算原始余弦，再减掉这批候选的均值（对比式归一化）。
  // 为什么要减：同一段语料里，无关文本的余弦基线常年在 0.4–0.5；
  // 不减均值，语义分就只是一个常数偏移，反而把词面信号稀释掉。
  const rawVec = new Map();
  if (Array.isArray(params.queryVec)) {
    for (const node of graph.nodes) {
      if (!visibleNode(node, conf)) continue;
      const item = opts.emb?.items?.[node.id];
      if (item == null) continue;
      rawVec.set(node.id, cosine(params.queryVec, dequantize(item)));
    }
  }
  const vecMean =
    rawVec.size >= 4
      ? [...rawVec.values()].reduce((sum, x) => sum + x, 0) / rawVec.size
      : null;
  const centered = (cos) =>
    vecMean === null ? cos : Math.max(0, Math.min(1, 0.5 + 2 * (cos - vecMean)));

  for (const node of graph.nodes) {
    if (!visibleNode(node, conf)) continue;
    const deltaNode = node.glow.z.map((x, i) => x - shifted[i]);
    const nodeVec = shrink(deltaNode, node.glow.spread);
    const glowSim = cosine(cueVec, nodeVec);
    // 文本相似度 = 词面（jaccard）+ 向量（中心化余弦）的混合；没向量就只用词面。
    const hasVec = rawVec.has(node.id);
    const vecSim = hasVec ? centered(rawVec.get(node.id)) : 0;
    const rawText = jaccard(queryTokens, node.tok ?? []);
    const textSim = hasVec ? (1 - conf.vecWeight) * rawText + conf.vecWeight * vecSim : rawText;
    glowSims.set(node.id, glowSim);
    textSims.set(node.id, rawText); // 四态分类要用词面，不是混合值
    vecSims.set(node.id, vecSim);
    direct.set(node.id, conf.seedBoost * textSim + conf.glowWeight * Math.max(0, glowSim));

    // 和当前心境方向相反的程度（0..1）
    const cosMood = cosine(nodeVec, moodDir);
    opposition.set(node.id, Math.max(0, -cosMood));
  }

  const seedRows = [...direct.entries()]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(1, conf.seeds));

  const activation = propagate(graph, seedRows, conf);

  // 最终分数 = 扩散流量 + 直接匹配 + 对抗性偏置
  const maxDirect = Math.max(1e-9, ...direct.values());
  const hopOf = new Map(seedRows.map(([id]) => [id, 0]));
  for (const [id] of activation) if (!hopOf.has(id)) hopOf.set(id, 1);

  const scored = [];
  for (const node of graph.nodes) {
    if (!visibleNode(node, conf)) continue;
    const flow = activation.get(node.id) ?? 0;
    const dir = (direct.get(node.id) ?? 0) / maxDirect;
    const counter = bias.counter > 0 ? bias.counter * (opposition.get(node.id) ?? 0) * conf.counterGain * 0.1 : 0;
    // 凸组合：流量与直接匹配同尺度，直接匹配强时不会被联想压住
    // 假设层可以想起来，但要排在事实后面（乘 0.85），不许平起平坐。
    const layerWeight = (node.layer ?? 'fact') === 'hypothesis' ? conf.hypothesisWeight : 1;
    // 静默节点降权：乘在最终分数上，只影响排序，不影响「看得见」。
    const score = (flow * (1 - conf.directWeight) + conf.directWeight * dir + counter) * layerWeight * (node.silent ? conf.silentPenalty : 1) * (isWorldNode(node) ? conf.worldPenalty : 1);
    if (score <= 0) continue;
    scored.push({ id: node.id, score });
  }

  if (scored.length === 0) {
    return { hits: [], seed, mood: mood.mu.map((x) => Number(x.toFixed(4))), load: bias.load, scale: bias.scale, counter: Number(bias.counter.toFixed(3)), empty: false };
  }

  const maxScore = Math.max(...scored.map((row) => row.score));
  const minScore = Math.min(...scored.map((row) => row.score));
  const span = maxScore - minScore;

  const ranked = scored
    .map((row) => {
      const norm = span > 1e-9 ? (row.score - minScore) / span : 0;
      // 温度：γ × 归一化分数 + Gumbel。写成 分数/γ 就是把温度拧反了。
      return { ...row, draw: gamma * norm + gumbel(rand) };
    })
    .sort((a, b) => b.draw - a.draw)
    .slice(0, k);

  const hits = ranked.map((row) => {
    const node = graph.nodes.find((n) => n.id === row.id);
    const glowSim = glowSims.get(row.id) ?? 0;
    const textSim = textSims.get(row.id) ?? 0;
    return {
      id: row.id,
      text: node.text,
      glow: node.glow.z,
      w: Number(node.w.toFixed(3)),
      level: node.level,
      cluster: node.cluster,
      hops: activation.has(row.id) ? hopOf.get(row.id) : null,
      score: Number(row.score.toFixed(4)),
      state: classifyHit(glowSim, textSim),
      glowSim: Number(glowSim.toFixed(3)),
      textSim: Number(textSim.toFixed(3)),
      vecSim: Number((vecSims.get(row.id) ?? 0).toFixed(3)),
      counter: Number(((opposition.get(row.id) ?? 0) * (bias.counter > 0 ? 1 : 0)).toFixed(2)),
      silent: Boolean(node.silent),
      domain: node.domain ?? 'world',
      worldline: node.worldline ?? 'real',
      layer: node.layer ?? 'fact',
      times: Array.isArray(node.dates) && node.dates.length > 0 ? node.dates.length : 1,
      lastAt: Number(node.lastAt ?? node.t0 ?? 0),
    };
  });

  if (conf.reinforce && params.reinforce !== false) {
    for (const hit of hits) {
      reinforce(graph, hit.id, now);
      const node = graph.nodes.find((n) => n.id === hit.id);
      if (node) hit.w = Number(node.w.toFixed(3));
    }
  }

  graph.counters ??= { seq: 0, recall: 0 };
  graph.counters.recall += 1;
  graph.lastRecall = { at: now, query, seed, ctx, hits: hits.map((hit) => hit.id), level };
  if (graph.moods) {
    graph.moods[level] = mood;
    if (level === 'global') graph.mood = mood;
  } else {
    graph.mood = mood;
  }

  // 桥的两端同时被召回 = 点燃：这一刻就是「突然想通了」
  const lit = lightBridges(graph, hits.map((hit) => hit.id), now);
  graph.lastRecall.litBridges = lit;

  return {
    hits,
    seed,
    mood: mood.mu.map((x) => Number(x.toFixed(4))),
    load: Number(bias.load.toFixed(3)),
    scale: Number(bias.scale.toFixed(3)),
    counter: Number(bias.counter.toFixed(3)),
    empty: false,
  };
}

/** 消融：删掉某节点后，同一个 cue 的答案会不会变。不变就是装饰品。 */
export function ablate(graph, params = {}, opts = {}) {
  const base = recall(graph, { ...params, reinforce: false }, opts);
  const baseIds = base.hits.map((h) => h.id);
  const candidates = base.hits.slice(0, params.k ?? 5);
  const rows = [];

  for (const hit of candidates) {
    const clone = {
      ...graph,
      nodes: graph.nodes.filter((n) => n.id !== hit.id),
      edges: graph.edges.filter((e) => e.a !== hit.id && e.b !== hit.id),
    };
    const after = recall(clone, { ...params, reinforce: false }, opts);
    const afterIds = after.hits.map((h) => h.id);
    const changed = afterIds.join(',') !== baseIds.filter((id) => id !== hit.id).join(',');
    rows.push({ id: hit.id, text: hit.text, changed, after: afterIds });
  }

  return {
    base: baseIds,
    loadBearing: rows.filter((r) => r.changed),
    decorative: rows.filter((r) => !r.changed),
    rows,
  };
}
