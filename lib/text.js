/**
 * 文本层：中文没有分词器也要能算相似度。
 * 用「CJK 二元组 + 拉丁词」当原子，Jaccard 当距离。够糙，但确定、无依赖、可复现。
 *
 * @module dsh-starmap/text
 */

const CJK = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const LATIN = /[a-z0-9_]+/gi;

/** 抽原子：CJK 二元组 + 拉丁/数字词。 */
export function atoms(text) {
  const source = String(text ?? '').toLowerCase();
  const out = new Set();

  for (const word of source.match(LATIN) ?? []) {
    if (word.length >= 2 && !/^\d+$/.test(word)) out.add(word);
  }

  const chars = [...source];
  let run = [];
  const flush = () => {
    if (run.length === 1) out.add(run[0]);
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run[i] + run[i + 1]);
    run = [];
  };
  for (const ch of chars) {
    if (CJK.test(ch)) run.push(ch);
    else flush();
  }
  flush();

  return [...out];
}

export function jaccard(a, b) {
  const left = a instanceof Set ? a : new Set(a ?? []);
  const right = b instanceof Set ? b : new Set(b ?? []);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const item of left) if (right.has(item)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** 确定性 32 位 PRNG：同一个种子，永远同样的回忆。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 把上下文字符串折叠成种子：可复现，但换个情境自然就换一批回忆。 */
export function seedFrom(...parts) {
  const text = parts.map((part) => String(part ?? '')).join('\u0001');
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return h1 >>> 0;
}

/** 简单分位：p ∈ [0,1]。用于阈值自校准（不靠人拍脑袋定常数）。 */
export function quantile(values, p) {
  const list = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (list.length === 0) return 0;
  const at = Math.min(list.length - 1, Math.max(0, Math.round((list.length - 1) * p)));
  return list[at];
}
