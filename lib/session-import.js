/**
 * 会话自动导入的「账本」与「门禁」。
 *
 * 三件事，都不碰图本身（图由 index.js 的编排层写）：
 *   1. 开关与去重表：<home>/autoimport.json —— 谁导过、累计花了多少 token
 *   2. 屏蔽判定：微信/无头会话不该进图（标题、路径、正文特征三路）
 *   3. 会话正文提取：把 session 事件流里的问答拼成一段可切分的文本
 *
 * @module dsh-starmap/session-import
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
 * 把会话事件流拼成一段文本（只要用户与助手的叙述，去掉工具噪声）。
 * @param {Array<{type:string,data?:any}>} events
 * @param {{clean?:(s:string)=>string, textOf?:(m:any)=>string, maxChars?:number}} io
 */
export function buildSessionText(events, io = {}) {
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
  const maxChars = Number.isFinite(io.maxChars) ? io.maxChars : DEFAULT_AUTO.maxChars;
  const parts = [];
  for (const event of events ?? []) {
    if (event?.type !== 'user/message' && event?.type !== 'assistant/message') continue;
    // user/message 把正文放在 data.content；assistant/message 放在 data.message.content。
    const body = clean(textOf(event.data?.message ?? event.data));
    if (body) parts.push(body);
  }
  return parts.join('\n').slice(0, Math.max(400, maxChars));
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
