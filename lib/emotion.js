/**
 * 情绪词表 → 光晕向量（PAD 四维：效价 / 唤醒 / 支配 / 紧张）。
 *
 * 这一层是整套系统里 **唯一人定的东西**。词表可被 `.dshstarmap/lexicon.json`
 * 覆盖；覆盖后必须重新校准（calibration 快照换版本），否则新旧节点的 z 不同源。
 *
 * 光晕不是「一个点」，是「一团云」：
 *   raw    四维均值（绝对坐标）
 *   spread 这团云的离散度，来自文本里多个情绪词的分歧
 *   z      相对冻结校准的标准化坐标（跨节点可比）
 * 点会塌缩（所有节点余弦都挤在 0.95~0.999），云至少还留着「糊度」这一维。
 *
 * @module dsh-starmap/emotion
 */

export const DIMS = ['valence', 'arousal', 'dominance', 'tension'];

/** 默认词表：词 -> [效价, 唤醒, 支配, 紧张]，每维 [-1, 1]。 */
export const LEXICON = {
  // —— 正效价、低唤醒 ——
  安心: [0.5, -0.05, 0.55, -0.25],
  平静: [0.18, -0.5, 0.5, -0.5],
  放松: [0.42, -0.45, 0.55, -0.55],
  舒服: [0.55, -0.25, 0.5, -0.35],
  温暖: [0.6, -0.1, 0.45, -0.2],
  满足: [0.65, 0.15, 0.6, 0.0],
  轻松: [0.5, -0.3, 0.5, -0.4],
  // —— 正效价、中高唤醒 ——
  开心: [0.8, 0.5, 0.6, 0.15],
  高兴: [0.8, 0.5, 0.6, 0.1],
  快乐: [0.85, 0.5, 0.6, 0.15],
  愉快: [0.75, 0.35, 0.55, 0.1],
  兴奋: [0.7, 0.9, 0.65, 0.4],
  激动: [0.6, 0.9, 0.5, 0.55],
  期待: [0.6, 0.6, 0.5, 0.35],
  喜欢: [0.65, 0.35, 0.5, 0.1],
  爱: [0.85, 0.4, 0.45, 0.0],
  感动: [0.65, 0.35, 0.3, 0.15],
  感激: [0.75, 0.3, 0.2, -0.15],
  佩服: [0.6, 0.4, 0.15, 0.2],
  得意: [0.6, 0.6, 0.8, 0.1],
  骄傲: [0.6, 0.5, 0.75, 0.1],
  好笑: [0.6, 0.65, 0.35, -0.3],
  笑: [0.7, 0.55, 0.5, -0.25],
  哈哈: [0.75, 0.65, 0.45, -0.35],
  // —— 中性 ——
  好奇: [0.35, 0.5, 0.45, 0.2],
  惊讶: [0.1, 0.6, 0.2, 0.35],
  困惑: [-0.15, 0.35, 0.15, 0.4],
  无奈: [-0.45, -0.15, 0.05, 0.3],
  羡慕: [-0.05, 0.35, 0.1, 0.35],
  尴尬: [-0.35, 0.4, 0.05, 0.5],
  后悔: [-0.6, 0.2, 0.15, 0.45],
  // —— 负效价、低唤醒 ——
  无聊: [-0.3, -0.55, 0.2, -0.1],
  疲惫: [-0.4, -0.5, 0.1, 0.1],
  累: [-0.45, -0.45, 0.1, 0.15],
  困: [-0.2, -0.7, 0.1, -0.1],
  难过: [-0.75, -0.3, 0.2, 0.3],
  伤心: [-0.85, -0.2, 0.15, 0.3],
  沮丧: [-0.75, -0.35, 0.15, 0.35],
  失落: [-0.6, -0.3, 0.2, 0.25],
  孤独: [-0.6, -0.25, 0.1, 0.25],
  失望: [-0.7, -0.1, 0.2, 0.3],
  压抑: [-0.65, -0.2, 0.05, 0.5],
  // —— 负效价、中高唤醒 ——
  烦: [-0.6, 0.5, 0.25, 0.5],
  烦躁: [-0.65, 0.6, 0.25, 0.6],
  焦虑: [-0.55, 0.65, 0.15, 0.7],
  紧张: [-0.45, 0.7, 0.15, 0.75],
  担心: [-0.45, 0.5, 0.2, 0.55],
  害怕: [-0.7, 0.75, 0.05, 0.8],
  恐惧: [-0.8, 0.85, 0.0, 0.85],
  委屈: [-0.6, 0.3, 0.1, 0.5],
  生气: [-0.6, 0.65, 0.6, 0.5],
  愤怒: [-0.75, 0.8, 0.65, 0.6],
  恼火: [-0.65, 0.6, 0.5, 0.55],
  不爽: [-0.55, 0.35, 0.4, 0.4],
  内疚: [-0.6, 0.25, 0.15, 0.55],
  羞愧: [-0.65, 0.45, 0.1, 0.6],
  嫉妒: [-0.45, 0.5, 0.3, 0.45],
  讨厌: [-0.7, 0.35, 0.4, 0.35],
  抱歉: [-0.4, 0.15, 0.1, 0.4],
  崩溃: [-0.85, 0.6, 0.0, 0.8],
  想哭: [-0.75, 0.2, 0.05, 0.45],
  哭: [-0.75, 0.35, 0.05, 0.45],
  // —— 正效价、高支配 ——
  佩服x: [0.6, 0.4, 0.15, 0.2],
};

const NEGATORS = new Set(['不', '没', '别', '无', '非', '未', '莫']);
const INTENSIFIERS = ['非常', '特别', '超级', '极其', '十分', '相当', '巨', '太', '很', '超'];

/** 加权均值与加权离散度。 */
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

/**
 * 从文本抽光晕云。
 * @param {string} text
 * @param {object} [lexicon] 覆盖词表
 * @returns {{raw:number[], spread:number, hits:string[]}}
 */
export function glowOf(text, lexicon = LEXICON) {
  const source = String(text ?? '');
  const points = [];
  const hits = [];
  const words = Object.keys(lexicon).sort((a, b) => b.length - a.length);

  for (const word of words) {
    let from = 0;
    for (;;) {
      const at = source.indexOf(word, from);
      if (at < 0) break;
      from = at + word.length;
      const before = source.slice(Math.max(0, at - 3), at);
      const base = lexicon[word];
      if (!Array.isArray(base) || base.length !== 4) continue;

      let [v, a, d, t] = base;
      // 程度副词：直接放大向量本身，而不是放大权重。
      // 放大权重在归一化之后会被约掉，等于什么都没干。
      if (INTENSIFIERS.some((mark) => before.endsWith(mark))) {
        v = clamp1(v * 1.35);
        a = clamp1(a * 1.35);
        d = clamp1(d * 1.35);
        t = clamp1(t * 1.35);
      }
      // 否定：翻转效价，压一点唤醒（"不开心"不是"愤怒"）。
      // 必须先把程度副词剥掉，否则"非常"的"非"会被当成否定词。
      const bare = before.replace(/非常|特别|超级|极其|十分|相当/g, '');
      if ([...bare].some((ch) => NEGATORS.has(ch))) {
        v = -v * 0.7;
        a *= 0.8;
      }
      points.push({ vec: [v, a, d, t], weight: 1 });
      hits.push(word);
    }
  }

  const shape = cloud(points);
  if (shape === null) return { raw: [0, 0, 0, 0], spread: 1, hits: [] };
  return { raw: shape.mean.map((x) => round(x)), spread: round(shape.spread), hits };
}

function clamp1(x) {
  return Math.max(-1, Math.min(1, x));
}

function round(x, digits = 4) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

export function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

export function norm(a) {
  return Math.sqrt(dot(a, a));
}

/** 余弦；任一侧为零向量则返回 0（不是 1，也不是 NaN）。 */
export function cosine(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (na < 1e-9 || nb < 1e-9) return 0;
  return Math.max(-1, Math.min(1, dot(a, b) / (na * nb)));
}

/** 用离散度做收缩：越糊的记忆，向量越短，说话越不算数。 */
export function shrink(z, spread) {
  const k = 1 / (1 + Math.max(0, spread ?? 0.5) * 1.5);
  return z.map((x) => x * k);
}

/**
 * 置信度 → spread。模型说「很确定」就给小 spread（锐利），
 * 说「猜的」就给大 spread（糊）——正是「越糊的记忆越不算数」的反向。
 * c=1 → 0.08，c=0 → 0.30，缺省 0.5 → 0.19（接近旧写死的 0.18）。
 */
export function spreadFromConf(conf) {
  const n = Number(conf);
  const c = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.5;
  return round(Math.max(0.08, Math.min(0.30, 0.30 - 0.22 * c)));
}

/**
 * 解析「批量打情绪」的模型输出。
 *
 * 模型常见花样：带 ```json 围栏、前后废话、缺 i 字段、只回一部分、给超范围值。
 * 这里一律宽容：按 i（缺省按出现顺序）对齐到 count 长度，越界夹到 [-1,1]，
 * 没给的条目留 null。整体不可解析就返回 null，让调用方决定「这批算失败」。
 *
 * @param {string} text 模型原文
 * @param {number} count 请求了多少条
 * @returns {Array<number[]|null>|null} 每条 [v,a,d,t,c]，c 是 0..1 置信度（缺省 0.5）
 */
export function parseGlowBatch(text, count) {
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
  const list = Array.isArray(parsed) ? parsed : (parsed?.items ?? parsed?.events ?? parsed?.data);
  if (!Array.isArray(list) || list.length === 0) return null;

  const out = new Array(size).fill(null);
  let filled = 0;
  list.forEach((item, position) => {
    if (!item || typeof item !== 'object') return;
    const rawIndex = item.i ?? item.index ?? item.id;
    const index = Number.isFinite(Number(rawIndex)) && rawIndex !== null ? Math.trunc(Number(rawIndex)) : position;
    if (!Number.isInteger(index) || index < 0 || index >= size) return;
    const dim = (x) => {
      const n = Number(x);
      if (!Number.isFinite(n)) return 0;
      return Math.max(-1, Math.min(1, n));
    };
    // 置信度：模型没给就按半信 0.5；给歪了（负数、>1、非数字）一律夹/兜底，
    // 绝不让 NaN 漏进 spread（shrink 会把它变成 NaN 向量）。
    const conf = (x) => {
      const n = Number(x);
      if (!Number.isFinite(n)) return 0.5;
      return Math.max(0, Math.min(1, n));
    };
    out[index] = [
      dim(item.v ?? item.valence),
      dim(item.a ?? item.arousal),
      dim(item.d ?? item.dominance),
      dim(item.t ?? item.tension),
      conf(item.c ?? item.conf ?? item.confidence),
    ];
    filled += 1;
  });
  return filled > 0 ? out : null;
}
