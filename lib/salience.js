/**
 * 写入打分：把「切分出来的事件」折成一个 salience，再决定 写 / 静默 / 丢。
 *
 * 两条硬约束（比算法细节更重要）：
 *   1. **只读**。打分不许改 event 的 text / raw / spread —— 事实轨只有切分层能动，
 *      这一层只允许在旁边说「这条值不值得记」。
 *   2. **绝不抛**。模型挂了、输出是垃圾、参数给了 undefined，一律降级成结构化结果，
 *      原因写进 note。记忆系统不能因为一次打分把会话卡死。
 *
 * 五个维度（权重和为 1，动权重就等于换了刻度，历史 sal 不可比）：
 *   ei  情绪强度   0.55|v| + 0.85|a| + 0.25(1−spread)
 *   ur  用户相关性 说话人底分，再被 自我参照 / 指令 / 纠正 三组正则抬升
 *   nov 新颖度     1 − 与已有节点最像的 jaccard（空图 = 1）
 *   ru  可复用性   偏好/流程词 > 中性陈述 > 纯聊天 > 噪声
 *   im  重要性     本地默认 0.5，模糊带才交给模型给 1–5
 *
 * 三档不是三态：silent 是「在，但想不起来」，drop 才是「不留」。
 *
 * @module dsh-starmap/salience
 */

import { glowOf } from './emotion.js';
import { atoms, clip, jaccard } from './text.js';
import { askModel } from './llm.js';

/** 闸门常数。weights 之和必须为 1。 */
export const GATE = {
  weights: { ei: 0.34, ur: 0.24, im: 0.22, nov: 0.12, ru: 0.08 },
  hi: 0.58, // ≥ 它：写
  lo: 0.28, // ≥ 它：静默（在，但想不起来）
  floor: 0.85, // 硬保护的下限
  cap: 0.15, // 噪声的上限
  band: [0.28, 0.58], // 模糊带：只补「还没到写」的那些；已经够写的不用再问模型花钱
  modelMax: 30, // 一次模型调用最多问多少条
};

const DIMS = ['ei', 'ur', 'im', 'nov', 'ru'];
const ACTION_LABEL = { write: '写', silent: '静默', drop: '丢' };
const SPEAKER_BASE = { user: 0.6, assistant: 0.15, mixed: 0.4 };
const SPEAKER_LABEL = { user: '用户发言', assistant: '助手发言', mixed: '混合发言' };

/**
 * 正则表。三组「硬规则」既是 UR 的抬升，也是 protected 的判据：
 * 自我参照 / 个人信息 → 0.8，指令 → 0.85，纠正 → 0.9。
 */
const RE = {
  selfRef: /我(?:不?喜欢|讨厌|习惯|每天|通常|一般|叫|住|在|的|要|想)/,
  personal: /我的(?:电脑|手机|密码|账号|帐号|生日|年龄|工作|公司|地址|邮箱|电话)/,
  directive: /记住|记一下|别忘|以后都|以后别|必须|一定要|不要|帮我|给我|替我/,
  correction: /不是|不对|错了|应该|改成|纠正|其实/,
  reuse: /喜欢|偏好|习惯|以后|规则|流程|步骤|配置|路径|命令|密码|决定|约定/,
  noise: /^(?:好|好的|嗯|收到|明白|ok|okay|行|可以)[。！!]?$/i,
  noiseMark: /已记账|保持安静|气泡已出现/,
  chat: /^(?:哈+|嗯+|哦+|啊+|呀+|嘿+|在吗|你好|早上好|晚上好|晚安)/,
};

const SYSTEM = '你是记忆系统的打分器。只输出 JSON 数组，不要解释、不要代码围栏。';

/* ── 对外：同步本地打分 ─────────────────────────────────────────── */

/**
 * 同步本地打分。纯函数：不读也不写 event 以外的任何东西，event 原样不动。
 *
 * @param {object} graph 星图（只读 `graph.nodes[].tok`）
 * @param {{text?:string, raw?:number[], spread?:number, speaker?:string}} event
 * @param {object} [opts] 预留（当前无选项）
 * @returns {{ei:number, ur:number, nov:number, ru:number, im:number,
 *            sal:number, action:string, w0:number, silent:boolean,
 *            protected:boolean, why:string[]}}
 */
export function localScore(graph, event, opts = {}) {
  void opts;
  try {
    return publicOf(evaluate(graph, event));
  } catch (error) {
    // 打分坏了不能连累写入流程：退化成「还行的弱记忆」，原因挂在 why 上
    return publicOf(blankEval(`本地打分异常：${reasonOf(error)}`));
  }
}

/* ── 对外：批量打分（本地 → 模糊带问模型） ──────────────────────── */

/**
 * 批量打分。本地先算全量，只有「模糊带里、非硬保护、非噪声」的才问模型。
 *
 * @param {object} ctx 插件上下文（askModel 用）
 * @param {object} graph 星图
 * @param {object[]} events 事件数组（原样保留在 items[].event 里）
 * @param {{mode?:'local'|'hybrid'|'model', timeoutMs?:number}} [opts]
 * @returns {Promise<{items:Array<{event:object, score:object}>, mode:string,
 *                    usage:object, note:string}>}
 */
export async function scoreEvents(ctx, graph, events, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const note = [];
  const requested = ['local', 'hybrid', 'model'].includes(options.mode) ? options.mode : 'hybrid';
  if (options.mode !== undefined && options.mode !== requested) {
    note.push(`未知 mode「${String(options.mode)}」，按 hybrid 处理`);
  }

  let list = [];
  if (Array.isArray(events)) list = events;
  else note.push('events 不是数组，按空批处理');

  // ── 1. 本地全量先算：任何一条炸了都只影响它自己 ──
  const rows = list.map((event) => {
    try {
      const ev = evaluate(graph, event);
      return { event, ev, score: publicOf(ev) };
    } catch (error) {
      const ev = blankEval(`本地打分异常：${reasonOf(error)}`);
      return { event, ev, score: publicOf(ev) };
    }
  });
  const collect = () => rows.map(({ event, score }) => ({ event, score }));

  // mode 报「实际生效的那条路」：请求了 model/hybrid 但模型没参与，就如实写 local
  let mode = 'local';
  let usage = emptyUsage();

  if (rows.length === 0) {
    return { items: [], mode, usage, note: [...note, '没有事件可打分'].join('；') };
  }
  if (requested === 'local') {
    return { items: collect(), mode, usage, note: [...note, 'mode=local：只走本地打分'].join('；') };
  }

  // ── 2. 挑出真正需要模型的那批 ──
  const pool = requested === 'model' ? rows : rows.filter(isFuzzyRow);
  const batch = pool.slice(0, GATE.modelMax);
  if (pool.length > batch.length) {
    note.push(`待问 ${pool.length} 条超过 GATE.modelMax=${GATE.modelMax}，只问前 ${batch.length} 条，其余保持本地`);
  }
  if (batch.length === 0) {
    note.push(requested === 'model' ? '没有事件可问模型' : '没有落在模糊带的事件，未调模型');
    return { items: collect(), mode, usage, note: note.join('；') };
  }

  // ── 3. 一次调用（失败不抛，整批回退本地） ──
  const reply = await askBatchSafe(ctx, batch, options);
  // 调过就要记账：哪怕后面整批回退，这次调用也已经花出去了
  usage = usageOf(reply.usage);
  if (!reply.ok) {
    note.push(`模型未生效（${reply.reason}），全部保持本地`);
    return { items: collect(), mode, usage, note: note.join('；') };
  }

  // ── 4. 融合并重算：硬规则仍要重新夹逼 ──
  let touched = 0;
  for (const [index, verdict] of reply.items) {
    const row = batch[index];
    if (!row) continue;
    const dims = row.ev.dims;
    dims.im = clamp01((verdict.im - 1) / 4);
    // 模型只拿到一半话语权：规则的 ru 来自本地正则，模型的 ru 负责微调
    dims.ru = verdict.ru === null ? row.ev.rule.ru : clamp01(0.5 * row.ev.rule.ru + 0.5 * verdict.ru);
    row.ev.hard = finalize(dims, row.ev.flags);
    row.ev.why.push(
      `模型 im=${verdict.im}（${fix(dims.im)}）${verdict.ru === null ? 'ru 未给，照规则' : `ru 融合 ${fix(dims.ru)}`}`,
    );
    if (verdict.why) row.ev.why.push(`模型理由：${verdict.why}`);
    if (row.ev.hard.clamp === 'floor') row.ev.why.push(`硬保护：sal 抬到 ≥${GATE.floor}`);
    if (row.ev.hard.clamp === 'cap') row.ev.why.push(`噪声：sal 压到 ≤${GATE.cap}`);
    row.ev.why.push(`模型后 sal ${fix(row.ev.hard.sal)} → ${ACTION_LABEL[row.ev.hard.action]}`);
    row.score = publicOf(row.ev);
    touched += 1;
  }

  if (touched === 0) {
    note.push('模型没有给出可用条目，全部保持本地');
    return { items: collect(), mode, usage, note: note.join('；') };
  }

  mode = requested === 'model' ? 'model' : 'hybrid';
  note.push(`模型打分 ${touched}/${batch.length} 条`);
  return { items: collect(), mode, usage, note: note.join('；') };
}

/* ── 对外：一行中文摘要 ─────────────────────────────────────────── */

/**
 * 把一份打分压成一行中文，供工具输出用。
 * 例：`sal 0.71 · 写 · EI0.6 UR0.6 IM0.5 NOV1.0 RU0.4`
 *
 * @param {object} score localScore/scoreEvents 给出的打分
 * @returns {string}
 */
export function describeScore(score) {
  if (!score || typeof score !== 'object') return '未打分';
  const label = ACTION_LABEL[score.action] ?? String(score.action ?? '?');
  const f1 = (x) => (Number.isFinite(Number(x)) ? Number(x).toFixed(1) : '-');
  const f2 = (x) => (Number.isFinite(Number(x)) ? Number(x).toFixed(2) : '-');
  const tail = `EI${f1(score.ei)} UR${f1(score.ur)} IM${f1(score.im)} NOV${f1(score.nov)} RU${f1(score.ru)}`;
  const mark = score.protected ? '（硬保护）' : '';
  return `sal ${f2(score.sal)} · ${label}${mark} · ${tail}`;
}

/* ── 内部：一次完整评估 ─────────────────────────────────────────── */

/**
 * 算五个维度 + 夹逼 + 三档。返回内部结构，供本地打分与模型融合共用。
 * 只读 graph 与 event。
 */
function evaluate(graph, event) {
  const ev = event && typeof event === 'object' ? event : {};
  const text = String(ev.text ?? '');
  const source = text.trim();
  const why = [];

  // —— EI 情绪强度 ——
  // 有 raw 用 raw；没 raw（或没 spread）才回头问词表，避免白算一遍
  const rawIn = Array.isArray(ev.raw) && ev.raw.length >= 2 ? ev.raw : null;
  const spreadIn = Number.isFinite(Number(ev.spread)) && ev.spread !== null && ev.spread !== undefined
    ? Number(ev.spread)
    : null;
  const glow = rawIn !== null && spreadIn !== null ? null : glowOf(text);
  const raw = rawIn ?? glow.raw;
  const v = Math.abs(num(raw?.[0]));
  const a = Math.abs(num(raw?.[1]));
  const spread = clamp01(spreadIn ?? glow?.spread ?? 1);
  const ei = clamp01(0.55 * v + 0.85 * a + 0.25 * (1 - spread));
  why.push(`情绪 EI${fix(ei)}（|v|${fix(v)} |a|${fix(a)} 散${fix(spread)}）`);

  // —— 三组硬规则 ——
  const hits = {
    selfRef: RE.selfRef.test(source),
    personal: RE.personal.test(source),
    directive: RE.directive.test(source),
    correction: RE.correction.test(source),
  };
  const protectedFlag = hits.selfRef || hits.personal || hits.directive || hits.correction;
  const hitNames = [
    hits.selfRef ? '自我参照' : '',
    hits.personal ? '个人信息' : '',
    hits.directive ? '指令' : '',
    hits.correction ? '纠正' : '',
  ].filter(Boolean);

  // —— UR 用户相关性：底分 + 抬升（取最大，不叠加，避免堆到离谱） ——
  const speaker = typeof ev.speaker === 'string' ? ev.speaker : '';
  let ur = Number.isFinite(SPEAKER_BASE[speaker]) ? SPEAKER_BASE[speaker] : 0.15;
  if (hits.correction) ur = Math.max(ur, 0.9);
  if (hits.directive) ur = Math.max(ur, 0.85);
  if (hits.selfRef || hits.personal) ur = Math.max(ur, 0.8);
  const who = SPEAKER_LABEL[speaker] ?? '无说话人';
  why.push(`用户相关 UR${fix(ur)}：${who}${hitNames.length > 0 ? ` + ${hitNames.join('/')}` : ''}`);

  // —— NOV 新颖度 ——
  const fresh = noveltyOf(graph, text);
  why.push(`新颖 NOV${fix(fresh.nov)}：${fresh.size === 0 ? '空图' : `最像 ${fix(fresh.best)}`}`);

  // —— RU 可复用性 ——
  const noiseHit = isNoise(source);
  const reuseHit = RE.reuse.test(source);
  const chatHit = RE.chat.test(source);
  const ru = reuseHit ? 0.8 : noiseHit ? 0.1 : chatHit ? 0.4 : 0.5;
  const ruLabel = reuseHit ? '偏好/流程/事实词' : noiseHit ? '噪声' : chatHit ? '纯聊天语气' : '中性陈述';
  why.push(`可复用 RU${fix(ru)}：${ruLabel}`);

  // —— IM 重要性：本地先给中位，模糊带才由模型细调 ——
  const im = 0.5;
  why.push(`重要 IM${fix(im)}：本地默认`);

  const dims = { ei, ur, im, nov: fresh.nov, ru };
  const flags = { protected: protectedFlag, noise: noiseHit, speaker, hits };
  const hard = finalize(dims, flags);
  if (hard.clamp === 'floor') why.push(`硬保护：sal 抬到 ≥${GATE.floor}`);
  if (hard.clamp === 'cap') why.push(`噪声：sal 压到 ≤${GATE.cap}`);
  why.push(`sal ${fix(hard.sal)} → ${ACTION_LABEL[hard.action]}`);

  return { text, dims, flags, hard, why, rule: { im, ru } };
}

/** 只读：与已有节点最像的那条的 jaccard，取 1−max。 */
function noveltyOf(graph, text) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  if (nodes.length === 0) return { nov: 1, best: 0, size: 0 };
  const mine = new Set(atoms(text));
  let best = 0;
  for (const node of nodes) {
    if (!node) continue;
    const sim = jaccard(mine, new Set(node?.tok ?? []));
    if (sim > best) best = sim;
  }
  return { nov: clamp01(1 - best), best, size: nodes.length };
}

/** 是不是「纯确认」噪声。命中任一条即算。 */
function isNoise(source) {
  return RE.noise.test(source) || RE.noiseMark.test(source);
}

/**
 * 夹逼 + 三档 + w0。本地与模型融合后都走这里，保证硬规则只写一份。
 * 顺序：硬保护 > 噪声 > 阈值分档。
 */
function finalize(dims, flags) {
  let sal = 0;
  for (const key of DIMS) sal += GATE.weights[key] * clamp01(num(dims?.[key], 0));
  sal = clamp01(sal);

  let action;
  let clamp = '';
  if (flags?.protected) {
    // 用户的纠正 / 指令 / 个人信息：写得进，不留不下都属于事故
    if (sal < GATE.floor) clamp = 'floor';
    sal = Math.max(sal, GATE.floor);
    action = 'write';
  } else if (flags?.noise) {
    if (sal > GATE.cap) clamp = 'cap';
    sal = Math.min(sal, GATE.cap);
    action = 'drop';
  } else if (sal >= GATE.hi) {
    action = 'write';
  } else if (sal >= GATE.lo) {
    action = 'silent';
  } else {
    // 低分段不是删除名单：弱记忆也留在图里，只是暂时想不起来
    action = 'silent';
  }

  const rounded = round(sal, 4);
  const w0 = action === 'write' ? 0.55 + 0.45 * rounded : action === 'silent' ? 0.35 + 0.25 * rounded : 0;
  return { sal: rounded, action, w0: round(w0, 4), silent: action === 'silent', clamp };
}

/** 内部结构 → 对外打分对象（字段顺序就是文档顺序）。 */
function publicOf(ev) {
  return {
    ei: round(num(ev.dims.ei), 4),
    ur: round(num(ev.dims.ur), 4),
    nov: round(num(ev.dims.nov), 4),
    ru: round(num(ev.dims.ru), 4),
    im: round(num(ev.dims.im), 4),
    sal: ev.hard.sal,
    action: ev.hard.action,
    w0: ev.hard.w0,
    silent: ev.hard.silent,
    protected: Boolean(ev.flags.protected),
    why: [...ev.why],
  };
}

/** 兜底评估：连正则都炸了的时候，给一份「弱但安全」的打分。 */
function blankEval(reason) {
  const dims = { ei: 0, ur: 0.15, im: 0.5, nov: 1, ru: 0.5 };
  const flags = { protected: false, noise: false, speaker: '', hits: {} };
  return { text: '', dims, flags, hard: finalize(dims, flags), why: [reason], rule: { im: 0.5, ru: 0.5 } };
}

/* ── 内部：模型那一侧 ───────────────────────────────────────────── */

/** 模糊带 + 非硬保护 + 非噪声，才值得花一次模型调用。 */
function isFuzzyRow(row) {
  const { hard, flags } = row.ev;
  return !flags.protected && !flags.noise && hard.sal >= GATE.band[0] && hard.sal <= GATE.band[1];
}

/**
 * 一次模型调用。任何失败都返回结构化原因，**不抛**。
 * @returns {Promise<{ok:boolean, items?:Map<number,object>, reason?:string, usage?:object}>}
 */
async function askBatchSafe(ctx, batch, options) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 60000;
  const user = buildPrompt(batch);
  let reply;
  try {
    reply = await askModel(ctx, { system: SYSTEM, user, temperature: 0, timeoutMs });
  } catch (error) {
    return { ok: false, reason: `askModel 抛错：${reasonOf(error)}` };
  }
  if (!reply || reply.ok !== true) {
    return { ok: false, reason: String(reply?.reason ?? 'unknown'), usage: reply?.usage ?? null };
  }
  const parsed = parseVerdict(reply.text, batch.length);
  if (parsed.error) return { ok: false, reason: parsed.error, usage: reply.usage ?? null };
  return { ok: true, items: parsed.items, usage: reply.usage ?? null };
}

function buildPrompt(batch) {
  const lines = batch.map((row, index) => {
    const who = SPEAKER_LABEL[row.ev.flags.speaker] ?? '无说话人';
    return `${index}. [${who}] ${clip(row.ev.text, 160) || '（空）'}`;
  });
  return [
    '下面每条是一段对话事件。请为每条给两个判断：',
    'im：重要性 1-5 的整数（1=随口一说；3=有点用；5=以后一定会用到）',
    'ru：可复用性 0-1 的小数（1=规则/偏好/流程/事实；0=一次性闲聊）',
    '只输出 JSON 数组，形如：[{"i":0,"im":3,"ru":0.5,"why":"简短理由"}]',
    '不要代码围栏，不要多余解释。',
    '',
    ...lines,
  ].join('\n');
}

/**
 * 严格解析模型输出：必须是 JSON 数组，每条 im ∈ [1,5]；ru 缺失允许（照规则分），
 * im 缺失或越界就只丢这一条。整体不可用时返回 error，调用方整批回退本地。
 */
function parseVerdict(text, count) {
  const source = String(text ?? '').replace(/```[a-zA-Z]*/g, '').trim();
  const start = source.indexOf('[');
  const end = source.lastIndexOf(']');
  if (start < 0 || end <= start) return { error: '模型输出里没有 JSON 数组' };
  let parsed;
  try {
    parsed = JSON.parse(source.slice(start, end + 1));
  } catch (error) {
    return { error: `模型输出 JSON 解析失败：${reasonOf(error)}` };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { error: '模型输出不是非空数组' };

  const out = new Map();
  parsed.forEach((item, position) => {
    if (!item || typeof item !== 'object') return;
    const rawIndex = item.i ?? item.index ?? item.id;
    const index = rawIndex === undefined || rawIndex === null ? position : Math.trunc(num(rawIndex, Number.NaN));
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    const im = Number(item.im ?? item.importance);
    if (!Number.isFinite(im) || im < 1 || im > 5) return;
    const ruRaw = Number(item.ru ?? item.reuse);
    out.set(index, {
      im,
      ru: Number.isFinite(ruRaw) ? clamp01(ruRaw) : null,
      why: typeof item.why === 'string' ? clip(item.why, 80) : '',
    });
  });
  if (out.size === 0) return { error: '模型输出里没有一条带合法 i/im' };
  return { items: out };
}

function emptyUsage() {
  return { calls: 0, input: null, output: null, total: null };
}

/** 调过一次模型就记一次账；宿主没回 token 就留 null，不拿字符数冒充。 */
function usageOf(raw) {
  const pick = (key) => {
    const value = raw?.[key];
    if (value === null || value === undefined) return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
  };
  return { calls: 1, input: pick('input'), output: pick('output'), total: pick('total') };
}

/* ── 内部：小工具 ───────────────────────────────────────────────── */

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}

/** 四舍五入到 digits 位，和 emotion.js 的口径一致。 */
function round(x, digits = 4) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** 写给人看的两位小数。 */
function fix(x) {
  return round(num(x), 2).toFixed(2);
}

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}
