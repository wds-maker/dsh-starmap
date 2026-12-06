/**
 * 实体情绪先验 + 词汇情绪感知（把层 3/4 的先验接回层 1 的词表）。
 *
 * 层 1（lib/emotion.js）是一张没人情味的表：同一个词永远是同一个向量。
 * 可「服务器炸了」和「炸鸡真香」里的「炸」根本不是一种情绪。
 * 这里只做一件事：把「这个词在某个实体上下文里通常是什么情绪」
 * 以 1/4 的权重掺进**这个词自己的分量**，再和其他命中词一起聚合成云。
 *
 * 关键：必须逐词掺。若先把整段聚合成云再掺一次，两个方向相反的「炸」
 * 会被平均成一块没有信息的中间色——那正是要避免的东西。
 *
 * 纯本地：不调模型、不联网、零依赖。
 *
 * @module dsh-starmap/emotion-prior
 */

import { LEXICON, glowOf, norm } from './emotion.js';

/** 先验掺入权重：1/4 足以扭转方向，又不至于让一次提及盖掉整句话。 */
export const PRIOR_WEIGHT = 0.25;

/** spread 收缩上限：先验再确定也只敢收 30%，云不能假装自己变成了点。 */
export const SPREAD_SHRINK = 0.3;

/** 「全零」判据：四维都小于它，就当这条信号不存在。 */
const ZERO_EPS = 1e-6;

/* 下面三条规则必须与 lib/emotion.js 的 glowOf 同源：
 * 程度副词怎么放大、否定词怎么翻转，决定了「同一个词在不同语境下能否算出不同结果」。
 * 它们没有 export，只能在这里复刻；测试用「先验等于该词自己的分量时，
 * senseOf 必须与 glowOf 一致」把两份实现锁在一起——谁单方面改了另一边都会红。 */
const NEGATORS = new Set(['不', '没', '别', '无', '非', '未', '莫']);
const INTENSIFIERS = ['非常', '特别', '超级', '极其', '十分', '相当', '巨', '太', '很', '超'];
const NEGATOR_MARKS = /非常|特别|超级|极其|十分|相当/g;

/**
 * 实体情绪先验：该实体关联节点 glow.raw 的均值。
 *
 * 直觉：一个东西反复出现在同一种情绪里，它本身就带上那个情绪；
 * 再提到它时，词表里那点中性字义应该被它自己的历史染一下。
 * 没有节点、没有任何 raw、或均值四维全零（等于没信号）都返回 null——
 * 调用方拿到 null 就该老实退化成纯词表，而不是把它当成「中性」。
 *
 * @param {{entities?: object}} store 实体库（A 模块的 store 结构）
 * @param {{nodes?: Array|object}} graph 星图
 * @param {string} entityId
 * @returns {number[]|null} [valence, arousal, dominance, tension]，四舍五入到 4 位
 */
export function entityEmotionPrior(store, graph, entityId) {
  const entity = store?.entities?.[entityId];
  const ids = entity?.nodeIds;
  if (!Array.isArray(ids) || ids.length === 0) return null;

  const index = nodeIndex(graph);
  if (index === null) return null;

  const rows = [];
  const seen = new Set();
  for (const id of ids) {
    const key = String(id);
    if (seen.has(key)) continue; // 同一节点被挂两次不该算两票
    seen.add(key);
    const raw = index.get(key)?.glow?.raw;
    if (isVec(raw)) rows.push([raw[0], raw[1], raw[2], raw[3]]);
  }
  if (rows.length === 0) return null;

  const mean = [0, 0, 0, 0];
  for (const raw of rows) {
    for (let i = 0; i < 4; i += 1) mean[i] += raw[i] / rows.length;
  }
  if (isZeroVec(mean)) return null;
  return mean.map((x) => round(x));
}

/**
 * 词-实体修正：把一个词的光晕往该实体的先验拉 1/4。
 *
 * 只在 baseGlow.hits 里真的出现过 mention 时才动——没出现过的词不该被
 * 某个实体的先验「隔空」影响。prior 为空（null / 形状不对 / 四维全零）
 * 同样不应用：全零先验不是「中性」，是「没信息」，掺进去只会把原始情绪稀释掉。
 *
 * @param {{raw:number[], spread:number, hits:string[]}} baseGlow glowOf 的结果
 * @param {{mention:string, entity?:object|null, prior:number[]|null}} adjust
 *   entity 只是调用方给的上下文（谁修正的），计算不依赖它。
 * @returns {{raw:number[], spread:number, applied:boolean, delta:number[]}}
 *   delta[i] = 修正后 - 修正前（正数表示往正方向走）
 */
export function wordEntityAdjust(baseGlow, { mention, entity, prior } = {}) {
  const rawIn = baseGlow?.raw;
  const hits = baseGlow?.hits;
  const spreadIn = Number.isFinite(baseGlow?.spread) ? baseGlow.spread : 0.5;

  const usable =
    isVec(rawIn) &&
    Array.isArray(hits) &&
    typeof mention === 'string' &&
    hits.includes(mention) &&
    isVec(prior) && // prior 为 null / 形状不对：不应用
    !isZeroVec(prior); // prior 全零：没信息，不掺

  if (!usable) {
    // applied=false 也要给副本：调用方改返回值不该污染传进来的 glow。
    return {
      raw: isVec(rawIn) ? rawIn.slice(0, 4) : [0, 0, 0, 0],
      spread: spreadIn,
      applied: false,
      delta: [0, 0, 0, 0],
    };
  }

  const raw = blend(rawIn, prior, PRIOR_WEIGHT);
  // 先验越确定（四维越长），云收得越紧：norm(prior) 到 1 就收满 30%。
  const spread = spreadIn * (1 - SPREAD_SHRINK * Math.min(1, norm(prior)));
  const delta = raw.map((x, i) => x - rawIn[i]);
  return { raw, spread, applied: true, delta };
}

/**
 * 词汇情绪感知：静态词表打底，实体先验逐词修正。
 *
 * hintOf(mention) 返回 { entity, prior } 或 null；同一个词只问一次
 * （hintOf 只吃词，吃不到位置，问多次没有新信息）。
 * 没有任何 hint（或 hint 全为 null / 全零）时，结果必须与 glowOf 逐字一致；
 * 所以缺 hintOf 时直接走 glowOf，不重算——少一份会漂移的副本。
 *
 * @param {string} text
 * @param {{lexicon?: object, hintOf?: (mention:string) => ({entity?:object|null, prior?:number[]|null}|null)}} opts
 * @returns {{raw:number[], spread:number, hits:string[], used:string[]}}
 *   used：真正被先验修正过的 mention（按 hits 顺序去重）
 */
export function senseOf(text, { lexicon, hintOf } = {}) {
  const lex = lexicon ?? LEXICON;
  const source = String(text ?? '');

  // 没有实体提示就是纯层 1：逐字复用 glowOf。
  if (typeof hintOf !== 'function') {
    const base = glowOf(source, lex);
    return { raw: base.raw, spread: base.spread, hits: base.hits, used: [] };
  }

  const points = lexiconPoints(source, lex);
  if (points.length === 0) return { raw: [0, 0, 0, 0], spread: 1, hits: [], used: [] };

  const hints = new Map(); // mention -> hint
  const used = [];
  const adjusted = points.map((point) => {
    if (!hints.has(point.mention)) hints.set(point.mention, hintOf(point.mention));
    const prior = hints.get(point.mention)?.prior;
    if (!isVec(prior) || isZeroVec(prior)) return point; // 这一票保持原样
    if (!used.includes(point.mention)) used.push(point.mention);
    return { vec: blend(point.vec, prior, PRIOR_WEIGHT), weight: point.weight, mention: point.mention };
  });

  const shape = cloud(adjusted);
  if (shape === null) return { raw: [0, 0, 0, 0], spread: 1, hits: [], used: [] };
  return {
    raw: shape.mean.map((x) => round(x)),
    spread: round(shape.spread),
    hits: points.map((p) => p.mention),
    used,
  };
}

/* ── 内部件 ──────────────────────────────────────────────────────── */

/** graph.nodes 现行是数组；顺手兼容以 id 为键的对象表，省得调用方先转一遍。 */
function nodeIndex(graph) {
  const nodes = graph?.nodes;
  if (Array.isArray(nodes)) {
    const map = new Map();
    for (const node of nodes) if (node && node.id != null) map.set(String(node.id), node);
    return map;
  }
  if (nodes && typeof nodes === 'object') {
    const map = new Map();
    for (const [key, node] of Object.entries(nodes)) {
      if (node && typeof node === 'object') map.set(String(node.id ?? key), node);
    }
    return map;
  }
  return null;
}

/**
 * 逐词抽取：把文本里每个词表命中变成一个分量。
 * 这段循环与 glowOf 一一对应（词长降序、indexOf 逐个找、前 3 字判程度与否定），
 * 唯一多出来的信息是 mention——修正只作用于「这个词自己的那一票」。
 */
function lexiconPoints(source, lexicon) {
  const points = [];
  const words = Object.keys(lexicon ?? {}).sort((a, b) => b.length - a.length);

  for (const word of words) {
    const base = lexicon[word];
    let from = 0;
    for (;;) {
      const at = source.indexOf(word, from);
      if (at < 0) break;
      from = at + word.length;
      if (!Array.isArray(base) || base.length !== 4) continue;
      const before = source.slice(Math.max(0, at - 3), at);
      points.push({ vec: wordVec(base, before), weight: 1, mention: word });
    }
  }
  return points;
}

/** 单个出现处的四维分量：程度副词放大向量本身，否定翻转效价并压低唤醒。 */
function wordVec(base, before) {
  let [v, a, d, t] = base;
  if (INTENSIFIERS.some((mark) => before.endsWith(mark))) {
    v = clamp1(v * 1.35);
    a = clamp1(a * 1.35);
    d = clamp1(d * 1.35);
    t = clamp1(t * 1.35);
  }
  // 先把程度副词剥掉，否则「非常」的「非」会被当成否定词（与 glowOf 同源）。
  const bare = before.replace(NEGATOR_MARKS, '');
  if ([...bare].some((ch) => NEGATORS.has(ch))) {
    v = -v * 0.7;
    a *= 0.8;
  }
  return [v, a, d, t];
}

/** 加权均值与加权离散度。与 emotion.js 的 cloud 同式。 */
function cloud(points) {
  const total = points.reduce((sum, p) => sum + p.weight, 0);
  if (total <= 0) return null;
  const mean = [0, 0, 0, 0];
  for (const p of points) for (let i = 0; i < 4; i += 1) mean[i] += p.vec[i] * (p.weight / total);
  let variance = 0;
  for (const p of points) {
    let d2 = 0;
    for (let i = 0; i < 4; i += 1) {
      const delta = p.vec[i] - mean[i];
      d2 += delta * delta;
    }
    variance += Math.sqrt(d2) * (p.weight / total);
  }
  // 归一化到 [0,1]：2.0 是四维单位立方体对角线的量级
  return { mean, spread: Math.min(1, variance / 2) };
}

/** 往先验方向拉 w：raw[i] = raw[i]*(1-w) + prior[i]*w。 */
function blend(raw, prior, w) {
  const out = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) out[i] = raw[i] * (1 - w) + prior[i] * w;
  return out;
}

/** 四维数组且四维都是有限数才算可用。 */
function isVec(value) {
  if (!Array.isArray(value) || value.length < 4) return false;
  for (let i = 0; i < 4; i += 1) if (!Number.isFinite(value[i])) return false;
  return true;
}

/** 四维都小于阈值 = 没有情绪信号（不是「中性」，是「没信息」）。 */
function isZeroVec(vec) {
  for (let i = 0; i < 4; i += 1) if (Math.abs(vec[i]) >= ZERO_EPS) return false;
  return true;
}

/** 与 glowOf 同精度：4 位之后没有信息，只会让 JSON 变脏。 */
function round(x, digits = 4) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function clamp1(x) {
  return Math.max(-1, Math.min(1, x));
}
