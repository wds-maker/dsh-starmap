/**
 * 向量层：把节点文本换成向量，给混合召回当第二路。
 *
 * 四条硬规矩：
 * 1. 只认本机 Ollama（qwen3-embedding）：数据不出机，不读环境变量、不写日志。
 * 2. 零依赖：fetch 与 AbortSignal.timeout 都是 Node 自带的。
 * 3. 存盘是 int8 量化 + base64：一条向量压成几十字节，JSON 不会被浮点撑爆。
 * 4. 一路挂掉不拖垮整件事：批量接口不行就逐条回退；补不上只记 note，不抛。
 *
 * @module dsh-starmap/embed
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const EMBED_FILE = 'embeddings.json';

/**
 * 缺省全关：没明说要开，就不许碰网络。
 *
 * keepAlive 给短值：嵌入模型只是来打下手，打完就放显存。
 * 显存不够时 Ollama 会自己卸载最久没用的模型——也就是「谁的任务更新谁留下」。
 */
export const DEFAULT_EMBED = {
  enabled: false,
  baseUrl: 'http://127.0.0.1:11434',
  model: 'qwen3-embedding:8b',
  timeoutMs: 15000,
  keepAlive: '2m',
  // 嵌入只喂短事件，不需要 40k 上下文。Ollama 默认按模型元数据开到 40960，
  // 实测吃 11.3GB 显存；压到 512 后只要 4.7GB，把卡让给生成模型。
  numCtx: 512,
};

/** 一次最多喂 32 条：Ollama 在本地是串行的，批太大只会把超时拖长。 */
const BATCH = 32;

/** 认识的六个键。别的字段（storeRoot 之类）一律不掺进配置。 */
const EMBED_KEYS = ['enabled', 'baseUrl', 'model', 'timeoutMs', 'keepAlive', 'numCtx'];

/** 空 store：文件不在、读坏了、还没补过，都长这一样。 */
function emptyStore() {
  return { version: 1, model: '', dim: 0, items: {} };
}

function messageOf(error) {
  const raw = String(error?.message ?? error ?? '未知错误');
  return raw.length > 200 ? `${raw.slice(0, 199)}…` : raw;
}

/**
 * 归一化配置。三种形状都认：
 * - 整份插件配置：`{ embed: {...}, recall: { embed: {...} }, storeRoot: ... }`
 * - 裸的 embed 片段：`{ enabled: true, model: '...' }`
 * - 上一轮 embedConfig 的输出（自己喂自己也不出错）
 * 优先级：裸片段 > recall.embed > 缺省。enabled 只认字面量 true。
 */
function tune(input) {
  const base = input && typeof input === 'object' ? input : {};
  const nested = base.recall?.embed && typeof base.recall.embed === 'object' ? base.recall.embed : {};
  const source = base.embed && typeof base.embed === 'object' ? base.embed : base;

  const flat = {};
  for (const key of EMBED_KEYS) {
    if (source[key] !== undefined) flat[key] = source[key];
  }

  const merged = { ...DEFAULT_EMBED, ...nested, ...flat };
  const timeout = Number(merged.timeoutMs);

  return {
    // 字符串 'true' 不算：开不开必须是真的布尔
    enabled: merged.enabled === true,
    baseUrl: String(merged.baseUrl || DEFAULT_EMBED.baseUrl).replace(/\/+$/, ''),
    model: String(merged.model || DEFAULT_EMBED.model),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_EMBED.timeoutMs,
    keepAlive: String(merged.keepAlive ?? DEFAULT_EMBED.keepAlive),
    numCtx: Math.max(128, Math.min(32768, Math.round(Number(merged.numCtx) || DEFAULT_EMBED.numCtx))),
  };
}

export function embedConfig(opts = {}) {
  return tune(opts);
}

/** 一个 POST，超时靠 AbortSignal.timeout；非 2xx 也当错误抛，让上层决定要不要回退。 */
async function postJson(url, body, timeoutMs) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status}${detail ? `：${detail.slice(0, 120)}` : ''}`);
  }

  return response.json();
}

/** 单条向量校验：必须是「非空数组且每项都是有限数」。不合格返回 null。 */
function toVector(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = new Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const value = Number(raw[i]);
    if (!Number.isFinite(value)) return null;
    out[i] = value;
  }
  return out;
}

/** 批量向量校验：条数对不上或有一条不合格，整批判废（交给逐条回退）。 */
function toVectors(raw, expected) {
  if (!Array.isArray(raw) || raw.length !== expected) return null;
  const out = [];
  for (const item of raw) {
    const vec = toVector(item);
    if (!vec) return null;
    out.push(vec);
  }
  return out;
}

/**
 * 把一批文本换成向量。与 texts 等长、同序。
 *
 * 主路是 Ollama 的 `/api/embed`（一次一批）；
 * 非 2xx 或 `embeddings` 结构不对，就逐条回退老的 `/api/embeddings`。
 * 两条都不成，throw 一个带原因的 Error——调用方要能讲清楚为什么没补上。
 */
export async function embedTexts(cfg, texts) {
  const conf = tune(cfg);
  const list = Array.isArray(texts) ? texts.map((text) => String(text ?? '')) : [];
  if (list.length === 0) return [];

  const reasons = [];

  try {
    const data = await postJson(
      `${conf.baseUrl}/api/embed`,
      { model: conf.model, input: list, keep_alive: conf.keepAlive, options: { num_ctx: conf.numCtx } },
      conf.timeoutMs,
    );
    const vectors = toVectors(data?.embeddings, list.length);
    if (vectors) return vectors;
    reasons.push(`/api/embed 返回结构不对（应给 ${list.length} 条数字数组）`);
  } catch (error) {
    reasons.push(`/api/embed 失败：${messageOf(error)}`);
  }

  // 回退：老接口一次只能一条，串行走，稳当优先
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    try {
      const data = await postJson(
        `${conf.baseUrl}/api/embeddings`,
        { model: conf.model, prompt: list[i], keep_alive: conf.keepAlive, options: { num_ctx: conf.numCtx } },
        conf.timeoutMs,
      );
      const vec = toVector(data?.embedding);
      if (!vec) throw new Error('embedding 不是非空数字数组');
      out.push(vec);
    } catch (error) {
      reasons.push(`第 ${i + 1}/${list.length} 条：${messageOf(error)}`);
      throw new Error(`Ollama 取向量失败（${conf.baseUrl}，模型 ${conf.model}）：${reasons.join('；')}`);
    }
  }

  return out;
}

/**
 * 量化成 int8 + base64：`scale = maxAbs / 127`（全零向量取 1，免得除成 NaN），
 * `q = round(x / scale)` 夹到 [-127, 127]。误差上限是 scale 的一半。
 */
export function quantize(vec) {
  const list = Array.isArray(vec) ? vec : [];
  let maxAbs = 0;
  for (const value of list) {
    const abs = Math.abs(Number(value) || 0);
    if (abs > maxAbs) maxAbs = abs;
  }

  const scale = maxAbs / 127 || 1;
  const bytes = new Int8Array(list.length);
  for (let i = 0; i < list.length; i += 1) {
    const q = Math.round((Number(list[i]) || 0) / scale);
    bytes[i] = Math.max(-127, Math.min(127, q));
  }

  return { d: Buffer.from(bytes.buffer).toString('base64'), s: scale };
}

/** 反量化：int8 × scale。坏字段退回空数组，不抛（读旧文件时常见）。 */
export function dequantize(item) {
  const scale = Number(item?.s);
  const safe = Number.isFinite(scale) && scale !== 0 ? scale : 1;
  const encoded = String(item?.d ?? '');
  if (!encoded) return [];

  const buffer = Buffer.from(encoded, 'base64');
  const bytes = new Int8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const out = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = bytes[i] * safe;
  return out;
}

/**
 * 余弦相似度。维度取两边较短的那截（换模型后旧向量对不上时也不至于抛）；
 * 任一为零向量就返回 0——「没有方向」和任何方向都不像。
 */
export function cosine(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  const n = Math.min(left.length, right.length);
  if (n === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i += 1) {
    const x = Number(left[i]) || 0;
    const y = Number(right[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;

  const value = dot / Math.sqrt(normA * normB);
  return Math.max(-1, Math.min(1, value));
}

/** FNV-1a（32 位）→ 8 位 hex。只用来判断「这段文本有没有变过」，不做安全用途。 */
export function hashText(text) {
  const source = String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** 读向量库。文件不在、JSON 坏了、items 形状不对，一律给空 store（不抛）。 */
export function loadEmbeddings(home) {
  const file = join(String(home), EMBED_FILE);
  if (!existsSync(file)) return emptyStore();

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const items = parsed?.items;
    if (!items || typeof items !== 'object' || Array.isArray(items)) return emptyStore();

    return {
      version: 1,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      dim: Number.isFinite(parsed.dim) ? parsed.dim : 0,
      items,
    };
  } catch {
    return emptyStore();
  }
}

/** 原子写：先 .tmp 再 rename。目录不在就自己建（调用方不该为这个报错）。 */
export function saveEmbeddings(home, store) {
  const dir = String(home);
  mkdirSync(dir, { recursive: true });

  const file = join(dir, EMBED_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store ?? emptyStore()), 'utf8');
  renameSync(tmp, file);
  return file;
}

/**
 * 给 live 节点补向量。
 *
 * - 只要 `!node.archived && node.state !== 'dead'` 的节点；空文本跳过。
 * - 「没有向量」或「hash 变了」才补，其余记 skipped。
 * - 并发度 1：Ollama 本地串行更稳；每批 ≤ 32 条。
 * - 任何失败只记 note、不抛；真补上了才落盘。
 * - 换了模型 → 旧向量整批作废（坐标原点变了，留着只会算成噪声）。
 *
 * @param {string} home 数据目录
 * @param {{nodes?: Array<object>}} graph 星图
 * @param {object} cfg 插件配置（读 cfg.embed / cfg.recall.embed）
 * @param {{batchSize?: number}} [opts]
 * @returns {Promise<{added: number, skipped: number, failed: number, note: string}>}
 */
export async function ensureNodeVectors(home, graph, cfg, opts = {}) {
  const result = { added: 0, skipped: 0, failed: 0, note: '' };
  const conf = tune(cfg);

  if (!conf.enabled) {
    result.note = '未启用：embed.enabled 不为 true，未连 Ollama';
    return result;
  }

  const store = loadEmbeddings(home);
  const notes = [];

  if (store.model && store.model !== conf.model) {
    store.items = {};
    store.dim = 0;
    notes.push(`模型从 ${store.model} 换成 ${conf.model}，旧向量作废重来`);
  }
  store.model = conf.model;

  // 先挑目标：没有向量、或文本变过的 live 节点
  const targets = [];
  for (const node of Array.isArray(graph?.nodes) ? graph.nodes : []) {
    if (!node?.id) continue;
    if (node.archived || node.state === 'dead') continue;

    const text = String(node.text ?? '');
    if (!text.trim()) {
      result.skipped += 1;
      continue;
    }

    const hash = hashText(text);
    const item = store.items[node.id];
    if (item?.d && item.h === hash) {
      result.skipped += 1;
      continue;
    }
    targets.push({ id: node.id, text, hash });
  }

  const size = Number.isFinite(opts?.batchSize) && opts.batchSize > 0
    ? Math.min(BATCH, Math.floor(opts.batchSize))
    : BATCH;

  for (let start = 0; start < targets.length; start += size) {
    const slice = targets.slice(start, start + size);
    let vectors;
    try {
      vectors = await embedTexts(conf, slice.map((entry) => entry.text));
    } catch (error) {
      result.failed += slice.length;
      notes.push(messageOf(error));
      continue;
    }

    for (let i = 0; i < slice.length; i += 1) {
      const vec = toVector(vectors?.[i]);
      if (!vec) {
        result.failed += 1;
        continue;
      }

      const dim = store.dim || vec.length;
      if (vec.length !== dim) {
        result.failed += 1;
        notes.push(`维度不一致：期望 ${dim}，拿到 ${vec.length}`);
        continue;
      }
      store.dim = dim;

      // 只存 d/s/h：模型、维度在顶层，文本不重复存
      store.items[slice[i].id] = { ...quantize(vec), h: slice[i].hash };
      result.added += 1;
    }
  }

  if (result.added > 0) {
    try {
      saveEmbeddings(home, store);
    } catch (error) {
      notes.push(`存盘失败：${messageOf(error)}`);
    }
  }

  const summary = `补 ${result.added} 条，跳过 ${result.skipped} 条，失败 ${result.failed} 条`;
  result.note = notes.length > 0 ? `${summary}；${notes.join('；')}` : summary;
  return result;
}
