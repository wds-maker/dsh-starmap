/**
 * 会话自动导入的「账本」与「门禁」。
 *
 * 三件事，都不碰图本身（图由 index.js 的编排层写）：
 *   1. 开关与去重表：<home>/autoimport.json —— 谁导过、累计花了多少 token
 *   2. 屏蔽判定：微信/无头会话不该进图（标题、路径、正文特征三路）
 *   3. 会话正文提取：把 session 事件流里的问答拼成一段可切分的文本，
 *      并保留每段的说话人区间（供事件归属说话人用）
 *
 * @module dsh-starmap/session-import
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { atoms } from './text.js';

export const STATE_FILE = 'autoimport.json';

/** 自动导入的默认值（config 里 autoImport 可覆盖）。 */
export const DEFAULT_AUTO = {
  enabled: false, // 默认关：钩子不擅自花钱
  trigger: 'turn', // turn=每轮结束增量导（2026-11-27 用户拍板）；另有 dispose / both / manual
  minChars: 600, // 太短的会话不值得切分
  maxChars: 12000,
};

const HEADLESS_TITLE = /微信|wechat|wxbot|headless|无头/i;
const HEADLESS_PATH = /wechat|wxbot|dsh-im|ldwechat/i;
// 微信机器人运营播报的特征词：出现 4 次以上基本可以判死
const OPS_TEXT = /已记账|保持安静|气泡已出现|ldw_watch_ack|事件已|ack 全部|@我|群「|未触发 PAUSED/g;

export function statePath(home) {
  return join(home, STATE_FILE);
}

/**
 * DSH 的归档表在 <DSH_HOME>/storages/workspace.json，**不在** session header 里。
 * sessionQuery 的 header.archived 实测拿不到，不能拿它当「未归档」。
 * @param {string} [dshHome]
 * @returns {Set<string>}
 */
export function archivedSessionIds(dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  try {
    const file = join(dshHome, 'storages', 'workspace.json');
    if (!existsSync(file)) return new Set();
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = parsed?.global?.archivedSessionIds;
    return new Set(Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function emptyState() {
  return {
    enabled: DEFAULT_AUTO.enabled,
    trigger: null,
    imported: {},
    blocked: [],
    skipped: [],
    lastRun: null,
    cost: { calls: 0, input: 0, output: 0, total: 0 },
  };
}

export function loadState(home) {
  const file = statePath(home);
  try {
    if (!existsSync(file)) return emptyState();
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const base = emptyState();
    return {
      enabled: parsed.enabled === true,
      trigger: typeof parsed.trigger === 'string' && parsed.trigger.length > 0 ? parsed.trigger : null,
      imported: parsed.imported && typeof parsed.imported === 'object' ? parsed.imported : {},
      blocked: Array.isArray(parsed.blocked) ? parsed.blocked.filter((x) => typeof x === 'string') : [],
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped.filter((x) => typeof x === 'string') : [],
      lastRun: parsed.lastRun ?? null,
      cost: {
        calls: Number(parsed.cost?.calls ?? base.cost.calls),
        input: Number(parsed.cost?.input ?? 0),
        output: Number(parsed.cost?.output ?? 0),
        total: Number(parsed.cost?.total ?? 0),
      },
    };
  } catch {
    return emptyState();
  }
}

export function saveState(home, state) {
  mkdirSync(home, { recursive: true });
  const target = statePath(home);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, target);
}

/**
 * 是不是「不该进图」的会话。
 * @returns {null|'title'|'cwd'|'content'} 命中原因，null = 正常会话
 */
export function looksHeadless({ title, cwd, text } = {}) {
  if (HEADLESS_TITLE.test(String(title ?? ''))) return 'title';
  if (HEADLESS_PATH.test(String(cwd ?? ''))) return 'cwd';
  const sample = String(text ?? '');
  if (sample.length > 0) {
    const hits = (sample.match(OPS_TEXT) ?? []).length;
    if (hits >= 4) return 'content';
  }
  return null;
}

/** 去重判定：导过的、被拉黑的，都跳过。 */
export function alreadyImported(state, sessionId) {
  if (!sessionId) return false;
  if (state.blocked.includes(sessionId)) return true;
  return Object.prototype.hasOwnProperty.call(state.imported, sessionId);
}

/**
 * 会话事件流 → 带说话人的段落。user/message 与 assistant/message 各算一段，
 * 工具事件与空正文一律丢掉。
 * @param {Array<{type:string,data?:any}>} events
 * @param {{clean?:(s:string)=>string, textOf?:(m:any)=>string}} io
 * @returns {Array<{role:'user'|'assistant', text:string}>}
 */
function sessionParts(events, io) {
  const clean = typeof io.clean === 'function' ? io.clean : (s) => String(s ?? '').trim();
  const textOf =
    typeof io.textOf === 'function'
      ? io.textOf
      : (message) => {
          // 兼容两种布局：user/message 的 data.content，
          // assistant/message 的 data.message.content。
          const content = message?.message?.content ?? message?.content;
          if (typeof content === 'string') return content;
          if (!Array.isArray(content)) return '';
          return content
            .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n');
        };
  const parts = [];
  for (const event of events ?? []) {
    const type = event?.type;
    if (type !== 'user/message' && type !== 'assistant/message') continue;
    // user/message 把正文放在 data.content；assistant/message 放在 data.message.content。
    const body = clean(textOf(event.data?.message ?? event.data));
    if (body) parts.push({ role: type === 'user/message' ? 'user' : 'assistant', text: body });
  }
  return parts;
}

/**
 * 会话事件流 → 一段文本 + 每个 turn 的字符区间。
 *
 * 取值逻辑与 buildSessionText 完全相同（parts 用 '\n' 连接）；start/end 是**该段正文
 * 在最终 text 里的字符区间**，按 text.length 计（不是字节）。maxChars 截断后：完全
 * 落在截断线之外的 turn 丢掉，跨界的夹到边界——所以每次 text.slice(start,end) === turn.text。
 *
 * @param {Array<{type:string,data?:any}>} events
 * @param {{clean?:(s:string)=>string, textOf?:(m:any)=>string, maxChars?:number}} io
 * @returns {{text:string, turns:Array<{start:number,end:number,role:'user'|'assistant',text:string}>}}
 */
export function buildSessionTurns(events, io = {}) {
  const parts = sessionParts(events, io);
  const maxChars = Number.isFinite(io.maxChars) ? io.maxChars : DEFAULT_AUTO.maxChars;
  const limit = Math.max(400, maxChars);

  // 按 '\n' 连接，等价于 parts.map(p => p.text).join('\n')，同时记下每段区间
  let text = '';
  const spans = [];
  for (const part of parts) {
    if (text.length > 0) text += '\n';
    const start = text.length;
    text += part.text;
    spans.push({ start, end: text.length, role: part.role });
  }

  const final = text.slice(0, limit);
  const turns = [];
  for (const span of spans) {
    if (span.start >= final.length) continue; // 完全在截断线之外：丢掉
    const end = Math.min(span.end, final.length); // 跨界的夹到边界
    turns.push({ start: span.start, end, role: span.role, text: final.slice(span.start, end) });
  }
  return { text: final, turns };
}

/**
 * 把会话事件流拼成一段文本（只要用户与助手的叙述，去掉工具噪声）。
 * 行为与旧实现逐字一致——它就是 buildSessionTurns(...).text。
 * @param {Array<{type:string,data?:any}>} events
 * @param {{clean?:(s:string)=>string, textOf?:(m:any)=>string, maxChars?:number}} io
 */
export function buildSessionText(events, io = {}) {
  return buildSessionTurns(events, io).text;
}

/**
 * 把一段事件文本归到最可能的说话角色。
 *
 * 用 ./text.js 的 atoms 算「事件文本的原子被某个 turn 覆盖的比例」，取最高者：
 * - 最高 < minCoverage(默认 0.3) → null（判不出来，宁可不标）
 * - 前两名角色不同且差值 < margin(默认 0.1) → 'mixed'（两边都像，别硬指）
 * - 否则返回该 turn 的 role
 *
 * @param {string} text 事件正文
 * @param {Array<{role?:string,text?:string}>} turns buildSessionTurns 的 turns
 * @param {{minCoverage?:number, margin?:number}} [opts]
 * @returns {null|'mixed'|string}
 */
export function alignSpeaker(text, turns, opts = {}) {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const minCoverage = Number.isFinite(opts?.minCoverage) ? opts.minCoverage : 0.3;
  const margin = Number.isFinite(opts?.margin) ? opts.margin : 0.1;

  const eventAtoms = atoms(text);
  const scored = turns.map((turn) => {
    const turnAtoms = new Set(atoms(turn?.text));
    let hit = 0;
    for (const atom of eventAtoms) if (turnAtoms.has(atom)) hit += 1;
    return {
      role: typeof turn?.role === 'string' ? turn.role : '',
      score: eventAtoms.length === 0 ? 0 : hit / eventAtoms.length,
    };
  });
  scored.sort((a, b) => b.score - a.score);

  const top = scored[0];
  if (top.score < minCoverage) return null;
  const second = scored[1];
  if (second && second.role !== top.role && top.score - second.score < margin) return 'mixed';
  return top.role;
}

/** 把一次切分的 usage 记进累计账本。 */
export function addCost(state, usage) {
  if (!usage || usage.reported !== true) {
    state.cost.calls += Number(usage?.calls ?? 1);
    return state.cost;
  }
  state.cost.calls += Number(usage.calls ?? 1);
  state.cost.input += Number(usage.input ?? 0);
  state.cost.output += Number(usage.output ?? 0);
  state.cost.total += Number(usage.total ?? 0);
  return state.cost;
}

/** 一行成本文案：有 usage 就报数字，没有就如实说没有。 */
export function costLine(usage, model) {
  const src = model ? `${model.provider}/${model.model}` : '模型未知';
  if (!usage || usage.reported !== true) {
    return `模型成本：调用 ${usage?.calls ?? 1} 次 · 宿主未返回 usage（${src}）`;
  }
  return `模型成本：调用 ${usage.calls} 次 · 输入 ${usage.input} / 输出 ${usage.output} tokens（合计 ${usage.total}）· ${src}`;
}

/** 钩子该不该跑：只看开关与触发类型。 */
export function triggerMatches(state, auto, kind) {
  const trigger = state.trigger ?? auto?.trigger ?? DEFAULT_AUTO.trigger;
  if (state.enabled !== true) return false;
  if (trigger === 'manual') return false;
  if (trigger === 'both') return kind === 'turn' || kind === 'dispose';
  return trigger === kind;
}
