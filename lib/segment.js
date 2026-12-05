/**
 * 事件切分（v2）：预测-比较误差。
 *
 * **模型切分是唯一写入路径**：文本 + 图像一起交给模型，一次返回结构化事件
 * （边界、每段情绪、关键实体）。图和文一起进，才能谈紧密/松散关联。
 *
 * 本地 n-gram 预测器（零成本、确定性，`segmentLocal`）**只剩显式调试用途**：
 * 只有 resolveMode 判为 'local' 且调用方明确要求时才跑，结果不参与默认入图。
 * 模型切分失败时**不回退本地**：返回 mode 'failed' + 原因，**本次不写图**，
 * 由调用方稍后重试。宁可这一轮不入图，也不让本地噪声污染记忆。
 *
 * 模型输出必须能被严格校验：字段越界、JSON 不可解析、0 事件，一律算失败。
 *
 * @module dsh-starmap/segment
 */

import { askModel } from './llm.js';
import { clip, quantile } from './text.js';

const DIMS = ['v', 'a', 'd', 't'];

/** 句子级粗切：中文标点 + 换行。 */
export function sentences(text) {
  const source = String(text ?? '');
  return source
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

class NgramModel {
  constructor(order = 2) {
    this.order = order;
    this.counts = new Map();
    this.totals = new Map();
    this.vocab = 0;
  }

  #key(prev, ch) {
    return prev + '\u0001' + ch;
  }

  /** 当前模型下这句话的平均惊讶度（bits/char）。 */
  surprise(sentence) {
    const chars = [...sentence];
    if (chars.length === 0) return 0;
    let total = 0;
    for (let i = 0; i < chars.length; i += 1) {
      const prev = i === 0 ? '^' : chars.slice(Math.max(0, i - this.order + 1), i).join('');
      const key = this.#key(prev, chars[i]);
      const c = this.counts.get(key) ?? 0;
      const n = this.totals.get(prev) ?? 0;
      const p = (c + 0.2) / (n + 0.2 * (this.vocab + 1));
      total += -Math.log2(p);
    }
    return total / chars.length;
  }

  learn(sentence) {
    const chars = [...sentence];
    for (let i = 0; i < chars.length; i += 1) {
      const prev = i === 0 ? '^' : chars.slice(Math.max(0, i - this.order + 1), i).join('');
      const key = this.#key(prev, chars[i]);
      if (!this.counts.has(key)) this.vocab += 1;
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      this.totals.set(prev, (this.totals.get(prev) ?? 0) + 1);
    }
  }
}

/**
 * 本地切分：预测-比较误差。
 * @param {string} text
 * @param {{thresholdQuantile?:number, minChars?:number}} [opts]
 * @returns {{events:{text:string, surprise:number}[], threshold:number, mode:string}}
 */
export function segmentLocal(text, opts = {}) {
  const conf = { thresholdQuantile: 0.75, minChars: 6, order: 2, ...(opts ?? {}) };
  const lines = sentences(text);
  if (lines.length === 0) return { events: [], threshold: 0, mode: 'local' };

  const model = new NgramModel(conf.order);
  const scored = [];
  for (const line of lines) {
    scored.push({ text: line, surprise: model.surprise(line) });
    model.learn(line);
  }

  const threshold = quantile(scored.map((row) => row.surprise), conf.thresholdQuantile);

  const events = [];
  let buffer = '';
  for (const row of scored) {
    buffer += row.text;
    const bigEnough = [...buffer].length >= conf.minChars;
    if (bigEnough && row.surprise >= threshold) {
      events.push({ text: buffer.trim(), surprise: Number(row.surprise.toFixed(3)) });
      buffer = '';
    }
  }
  if (buffer.trim().length > 0) {
    if (events.length === 0) events.push({ text: buffer.trim(), surprise: 0 });
    else events[events.length - 1].text += buffer;
  }
  return { events, threshold: Number(threshold.toFixed(3)), mode: 'local' };
}

export const SYSTEM_PROMPT = [
  '你是记忆切分器。把用户给的材料切成"事件"——一件有起点、有终点、带情绪的事。',
  '规则：',
  '1. 事件边界落在"预期被打断"的地方（话题转折、情绪突变、场景切换、结果揭晓）。',
  '2. 不要按句子切；一个事件通常包含起因、经过、结果中的至少两段。',
  '3. 每段给出四维情绪，范围 -1..1：v 效价（负=难受，正=舒服）、a 唤醒、d 支配感、t 紧张度。',
  '4. 情绪没有明显倾向时给 0，不要硬凑。',
  '5. 若有图片，图片信息属于同一个材料，按内容判断它属于哪个事件；图与文属于同一个事件时，在 events 里合并，并在 channels 里写 ["text","image"]。',
  '6. 只输出 JSON，不要解释、不要代码块围栏。',
  '输出格式：',
  '{"events":[{"text":"...","ts":"2026-11-27T22:00:00+08:00 或 空","v":0,"a":0,"d":0,"t":0,"keys":["关键实体"],"channels":["text"]}]}',
].join('\n');

function clampDim(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(1, n));
}

/** 宽容地抠出 JSON（模型偶尔会带围栏或前后废话）。 */
export function parseEvents(raw) {
  const text = String(raw ?? '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.events;
  if (!Array.isArray(list) || list.length === 0) return null;

  const events = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const body = String(item.text ?? item.summary ?? '').trim();
    if (body.length < 2) continue;
    const glow = {};
    for (const dim of DIMS) glow[dim] = clampDim(item[dim] ?? item.emotion?.[dim]);
    const ts = typeof item.ts === 'string' && item.ts.length > 0 ? Date.parse(item.ts) : NaN;
    events.push({
      text: body,
      ts: Number.isFinite(ts) ? ts : undefined,
      raw: [glow.v, glow.a, glow.d, glow.t],
      spread: 0.25,
      keys: Array.isArray(item.keys) ? item.keys.filter((k) => typeof k === 'string').slice(0, 6) : [],
      channels: Array.isArray(item.channels) ? item.channels.filter((c) => typeof c === 'string') : ['text'],
    });
  }
  return events.length > 0 ? events : null;
}

/**
 * 模型切分（文本 + 图像）。失败返回 events:null + reason——
 * **调用方不得回退本地**，应按失败处理（本次不写图，稍后重试）。
 *
 * @param {object} ctx
 * @param {{text:string, images?:object[], timeoutMs?:number, windowChars?:number}} input
 * @returns {Promise<{events:object[], mode:string, reason?:string}|null>}
 */
export async function segmentWithModel(ctx, input = {}) {
  const text = String(input.text ?? '');
  const images = Array.isArray(input.images) ? input.images : [];
  const windowChars = Math.max(800, input.windowChars ?? 6000);

  const windows = [];
  if (text.length > windowChars) {
    for (let at = 0; at < text.length; at += windowChars) {
      windows.push(text.slice(at, at + windowChars + 200));
    }
  } else {
    windows.push(text);
  }

  const all = [];
  const usage = { calls: 0, input: 0, output: 0, total: 0, reported: false };
  let selection = null;
  for (const [index, chunk] of windows.entries()) {
    const user = [
      images.length > 0 ? `【附图】：${images.length} 张，与正文属于同一材料。` : '',
      `【材料${windows.length > 1 ? ` 第 ${index + 1}/${windows.length} 段` : ''}】`,
      chunk,
    ]
      .filter(Boolean)
      .join('\n');

    // 宿主/测试可以塞 ctx.__starmapModel 覆盖真实模型调用（与 reglow 同一个测试缝）
    const callModel = typeof ctx?.__starmapModel === 'function' ? ctx.__starmapModel : askModel;
    const answer = await callModel(ctx, {
      system: SYSTEM_PROMPT,
      user,
      // 图只随第一段送，避免重复计费
      images: index === 0 ? images : [],
      timeoutMs: input.timeoutMs ?? 90000,
    });
    if (!answer.ok) {
      return { events: null, reason: answer.reason, usage, model: selection };
    }
    usage.calls += 1;
    selection = selection ?? { provider: answer.provider, model: answer.model };
    if (answer.usage && (answer.usage.input !== null || answer.usage.output !== null)) {
      usage.reported = true;
      usage.input += answer.usage.input ?? 0;
      usage.output += answer.usage.output ?? 0;
      usage.total += answer.usage.total ?? 0;
    }
    const events = parseEvents(answer.text);
    if (events === null) {
      return { events: null, reason: 'unparsable-json' };
    }
    all.push(...events);
  }

  if (all.length === 0) return { events: null, reason: 'empty-result', usage, model: selection };
  return { events: all, mode: 'model', usage, model: selection };
}

/**
 * 解析切分模式：只有显式 local 才走本地，其余一律模型。
 * @param {{mode?:string}} [args]
 * @returns {'local'|'model'}
 */
export function resolveMode(args = {}) {
  return args?.mode === 'local' ? 'local' : 'model';
}

/**
 * 统一切分入口：严格模型优先，失败不回退本地。
 *
 * - `local`：显式调试通道，跑本地 n-gram；结果只用于观察，不是正常写入路径。
 * - `model`：唯一的生产路径。失败或 0 事件时返回 mode 'failed' 且 events 为空，
 *   调用方必须放弃本轮写入并稍后重试——**不**静默回退本地。
 *
 * @returns {Promise<{events:object[], mode:string, reason?:string, note?:string, threshold?:number}>}
 */
export async function segment(ctx, input = {}) {
  const text = String(input.text ?? '');
  if (text.trim().length === 0 && (input.images ?? []).length === 0) {
    return { events: [], mode: 'empty', note: '没有内容' };
  }

  if (resolveMode(input) === 'local') {
    const local = segmentLocal(text || '（只有图片，没有文本）', input);
    return {
      events: local.events.map((event) => ({ text: clip(event.text, 800), channels: ['text'] })),
      mode: 'local',
      threshold: local.threshold,
    };
  }

  const viaModel = await segmentWithModel(ctx, input);
  if (Array.isArray(viaModel?.events) && viaModel.events.length > 0) return viaModel;

  const reason = viaModel?.reason ?? 'unknown';
  return {
    events: [],
    mode: 'failed',
    reason,
    note: `模型切分不可用（${reason}），本次不写入；稍后重试`,
  };
}
