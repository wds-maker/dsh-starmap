/**
 * dsh-starmap —— 记忆星图插件。
 *
 * 骨架（用户的方向稿）：
 *   权重 = 事件本身的属性；影响 = 边 × 激活（流量，不是存量）；
 *   调色盘 = 下一次回忆的原点；光晕 = 情绪的数字化，是一团云不是一颗点。
 *
 * 本插件补的三道闸：
 *   一 心境阻尼     —— 情绪不能自己把自己越推越极端
 *   二 阻力入选     —— 累积时间阻力挂在入选闸门上，不挂在更新律上
 *   三 吸收壁       —— 随机性只作用于选择，升级必须 k-of-n + 真实召回
 *
 * 设计约束：
 * - 任何钩子失败都只 warn，绝不阻断会话启动；
 * - 记忆默认落在全局库 <DSH_HOME>/starmap/；globalStore:false 才回落到工作区 .dshstarmap/；
 * - 事实永远不进星图做覆盖：这里的文本只当「解读层」，不当账本。
 *
 * @module dsh-starmap
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { glowOf, parseGlowBatch, spreadFromConf } from './emotion.js';
import {
  addNode,
  assignClusters,
  calibrateGraph,
  clusterEntropy,
  decayGraph,
  filterView,
  findBridges,
  linkSkipEdges,
  maybeMerge,
  recordBridges,
  relinkAll,
  resistanceInput,
  topByWeight,
} from './graph.js';
import {
  advanceMood,
  advancePersona,
  applyPromotions,
  biasGain,
  ensureMoods,
  MOOD_LEVELS,
  MOOD_LEVEL_HALF_LIVES,
  promotionThreshold,
  resistance,
} from './gates.js';
import { layout3d } from './layout.js';
import { askModel } from './llm.js';
import { buildCatalog } from './catalog.js';
import { pickImportTargets } from './importer.js';
import { ablate, recall } from './recall.js';
import { archiveClusters, expandArchive } from './archive.js';
import { embedConfig, embedTexts, ensureNodeVectors, loadEmbeddings } from './embed.js';
import { GATE, describeScore, localScore, scoreEvents } from './salience.js';
import { resolveMode, segment as segmentContent } from './segment.js';
import { commitGraph, emptyGraph, homeOf, loadGraph, loadLexicon } from './store.js';
import { defaultWorldDir, ingestWorldInto } from './world-bridge.js';
import { clip, parseKeysBatch } from './text.js';
import { addEntity, entitySearch, findByName, linkMention, loadEntities, saveEntities, storeStats, emptyStore } from './entities.js';
import { resolveMentions, judgeBatch } from './entity-resolve.js';
import { senseOf, entityEmotionPrior } from './emotion-prior.js';
import { buildClusters, renderHtml } from './viz.js';
import { renderPage } from './page.js';
import {
  DEFAULT_AUTO,
  addCost,
  alreadyImported,
  archivedSessionIds,
  buildSessionText,
  buildSessionTurns,
  alignSpeaker,
  costLine,
  loadState,
  looksHeadless,
  saveState,
  triggerMatches,
} from './session-import.js';

let defineTool;
let defineToolError;
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'));
} catch (error) {
  defineToolError = error instanceof Error ? error.message : String(error);
}

let createUserMessage;
let llmError;
try {
  ({ createUserMessage } = await import('@deepseek-ai/dsh-llm'));
} catch (error) {
  llmError = error instanceof Error ? error.message : String(error);
}

export const name = 'dsh-starmap';
// llm / agentDefaultModel 用于事件切分：DSH 的 ctx 是严格 getter，
// 没写进 inject 的服务读一下就会抛，所以必须显式声明。
export const inject = ['tools', 'llm', 'agentDefaultModel'];

const DEFAULTS = {
  home: '.dshstarmap',
  // 相对 cwd 的解析基准；会话钩子触发后会优先用会话工作区
  workspaceRoot: '',
  decay: 0.5,
  tau: 0.5,
  resistanceMax: 1,
  resistanceK: 0.35,
  promoteBase: 0.55,
  edgeBudget: 8,
  clusterThreshold: 0.40,
  confirmNeeded: 3,
  seedGamma: 10,
  edgeGamma: 1.6,
  // 预训练场节点在召回里的权重（方案 C）：它们不是真实经历，默认压到 0.3；设 1 关闭降权
  worldPenalty: 0.3,
  moodHalfLifeHours: 30,
  moodClamp: 0.85,
  mood: {},
  injectMood: true,
  skipBudget: 2,
  mergeMaxPairs: 4,
  segmentTimeoutMs: 90000,
  // 写入打分（v0.10）：hybrid=本地先算、模糊带才问模型；local=零 token；model=全问模型
  score: 'hybrid',
  scoreTimeoutMs: 60000,
  // 混合召回：默认关；开了就用本地 Ollama 的 qwen3-embedding
  embed: { enabled: false, baseUrl: 'http://127.0.0.1:11434', model: 'qwen3-embedding:8b', timeoutMs: 15000, keepAlive: '2m', numCtx: 512 },
  // 批量导入硬闸：一次最多几场会话，免得一口气烧掉十几万 token
  maxSessionsPerRun: 3,
  // 归档压缩：同簇旧弱节点收成摘要星
  archive: { minNodes: 4, maxW: 0.25, minAgeDays: 90 },
  // 自动导入：默认关；trigger=turn 表示每轮结束增量导入（用户 2026-11-27 拍板）
  autoImport: { ...DEFAULT_AUTO },
};

/**
 * 最近一次会话的兜底值。**只用于没有调用方上下文的路径**（老客户端、热重载后的
 * 第一次请求）。工具调用和 Web 视图都必须优先使用各自的 exec/session，否则多标签、
 * 微信后台、子 agent 会互相覆盖（2026-11-28 的 Downloads 串台事故）。
 */
let activeCwd = null;
/** 兜底会话 id；同上，不是「当前是谁」的唯一真相。 */
let activeSessionId = null;
/** 当前会话的委派深度：子 agent 会话不导、不注入。 */
let activeDelegationDepth = 0;

/** 每次工具调用自己的上下文（并发安全，不用模块级可变量）。 */
const toolContext = new AsyncLocalStorage();

/** 从 DSH 的 exec 上取调用方会话：agent.session 同时带 id 与 header.cwd。 */
function execSessionOf(exec) {
  try {
    const session = exec?.agent?.session;
    if (!session) return {};
    const cwd = typeof session.header?.cwd === 'string' ? session.header.cwd : undefined;
    const sessionId = typeof session.id === 'string' ? session.id : undefined;
    return { cwd, sessionId };
  } catch {
    return {};
  }
}

/**
 * 解析工作区路径。
 * 顺序：绝对路径 → 调用方 baseCwd（工具上下文/请求参数）→ 最近会话兜底 → 配置的 workspaceRoot。
 * 都没有就返回 null —— **宁可报错，也不许默默写进宿主的工作目录**（曾经把数据写进 profile）。
 */
function resolveCwd(explicit, opts, baseCwd = activeCwd) {
  const base = baseCwd ?? (opts?.workspaceRoot ? resolve(opts.workspaceRoot) : null);
  if (explicit === undefined || explicit === null || explicit === '') return base;
  if (isAbsolute(explicit)) return explicit;
  return base ? resolve(base, explicit) : null;
}

function graphOpts(opts) {
  return {
    edgeBudget: opts.edgeBudget,
    d: opts.decay,
    tau: opts.tau,
  };
}

function gateOpts(opts, entropy) {
  return {
    entropy,
    confirmNeeded: opts.confirmNeeded,
    promoteBase: opts.promoteBase,
    resistanceMax: opts.resistanceMax,
    resistanceK: opts.resistanceK,
  };
}

/** 写入时的心境更新：快变量跟得紧，慢变量跟得极慢；并维护正负沉浸起点。 */
function observeMood(graph, raw, ts, fast = 0.25, slow = 0.02) {
  graph.mood ??= { mu: [0, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: ts };
  const mu0 = graph.mood.mu0 ?? [0, 0, 0, 0];
  const mu = graph.mood.mu ?? [0, 0, 0, 0];
  graph.mood.mu = mu.map((x, i) => x + ((raw[i] ?? 0) - x) * fast);
  graph.mood.mu0 = mu0.map((x, i) => x + ((raw[i] ?? 0) - x) * slow);
  graph.mood.persona ??= graph.mood.mu0.slice();
  graph.mood.updatedAt = ts;

  const v = graph.mood.mu[0] - graph.mood.mu0[0];
  if (v < 0) {
    graph.mood.negSince ??= ts;
    graph.mood.posSince = null;
  } else if (v > 0) {
    graph.mood.posSince ??= ts;
    graph.mood.negSince = null;
  } else {
    graph.mood.negSince = null;
    graph.mood.posSince = null;
  }
}

/** 把一条会话消息里的文本片段拼起来（兼容 data.content 与 data.message.content）。 */
function textOfMessage(message) {
  if (typeof message === 'string') return message.trim();
  const content = message?.message?.content ?? message?.content;
  if (typeof content === 'string') return content.trim();
  const parts = Array.isArray(content) ? content : [];
  return parts
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** 清理一条用户发言：去代码块、去工具调用残渣、压空白。 */
function cleanUtterance(raw) {
  let text = String(raw ?? '');
  if (text.length === 0) return '';
  // 代码块整段丢掉（里面没有叙事）
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`[^`]{0,200}`/g, ' ');
  // 工具调用/终端残渣所在的行整行丢弃
  text = text
    .split('\n')
    .filter((line) => !/^\s*(pwsh|bash|npm|pnpm|curl|git |exit code|\[exit code|stdout|stderr|Traceback)/i.test(line))
    .filter((line) => !/^\s*[[{<]/.test(line))
    .join('\n');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length < 6) return '';
  // 单条发言太长就截断，避免一条消息吃掉整个会话预算
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

function moodWord(v) {
  if (v > 0.12) return '偏正';
  if (v < -0.12) return '偏负';
  return '平和';
}

function glowText(raw) {  return `效价 ${raw[0].toFixed(2)} / 唤醒 ${raw[1].toFixed(2)} / 支配 ${raw[2].toFixed(2)} / 紧张 ${raw[3].toFixed(2)}`;
}

/** 遗留导出：旧版按空行/句子的粗切；模型不可用时的回退已改由 segment.js 的 segmentLocal 承担，这里没有调用点。 */
export function splitBlocks(text, opts = {}) {
  const max = opts.maxEvents ?? 60;
  const source = String(text ?? '');
  const blocks = source
    .split(/\n\s*\n/)
    .flatMap((block) => (block.length > 800 ? block.split(/(?<=[。！？!?])/) : [block]))
    .map((block) => block.replace(/^[-*#>\s]+/, '').trim())
    .filter((block) => block.length >= 4);
  return blocks.slice(0, max);
}

/** 会话开始时的简报：短、且明确说「不作事实依据」。 */
function briefOf(graph, opts) {
  if (graph.nodes.length === 0) return null;
  const entropy = clusterEntropy(graph);
  const f = resistance(entropy, opts);
  const threshold = promotionThreshold(entropy, opts);
  const top = topByWeight(graph, 3);
  const mu = graph.mood?.mu ?? [0, 0, 0, 0];
  const mu0 = graph.mood?.mu0 ?? [0, 0, 0, 0];
  const load = Math.hypot(...mu.map((x, i) => (x - mu0[i]) / (graph.cal.sd[i] || 1)));

  // 未点燃的桥：心里一直有个疙瘩
  const openBridge = (graph.bridges ?? []).find((row) => !row.lit);

  const lines = [
    '## 星图速览（插件生成 · 只影响语气与取舍，不作事实依据）',
    `此刻心境：${moodWord(mu[0])}（效价 ${mu[0].toFixed(2)}，负载 ${load.toFixed(2)}${load > (opts.moodClamp ?? 0.85) ? '，已夹紧' : ''}）`,
    `记忆 ${graph.nodes.length} 个事件 / ${graph.edges.length} 条关联 / 簇熵 ${entropy.toFixed(2)}（累积阻力 ${f.toFixed(2)}，入选阈值 ${threshold.toFixed(2)}）`,
    top.length > 0 ? `最亮的：${top.map((n) => clip(n.text, 26)).join('；')}` : '',
    openBridge
      ? `心里有个疙瘩没想通：${clip(openBridge.aText, 16)} ↔ ${clip(openBridge.bText, 16)}（只是觉得像，别硬编因果）`
      : '',
    '（需要细节就用 starmap_recall 去查；这条只是心境，不是证据。）',
  ].filter(Boolean);

  return lines.join('\n');
}

/** 渲染引擎源码：每次现读（50 KB 的文件，读一次比整包重载便宜得多）。 */
let galaxyCache = null;
function galaxySource() {
  try {
    galaxyCache = readFileSync(new URL('./galaxy.js', import.meta.url), 'utf8');
  } catch {
    /* 读不到就退回上次的副本 */
  }
  return galaxyCache ?? '';
}

/**
 * 批量导入：本工作区 / 指定工作区 / 全机 / 单场会话。
 *
 * 与自动导入的区别：
 *   - 默认本地切分（不花 token），只有显式 mode=model 才调模型
 *   - 一次 commit，不在每场会话后落盘
 *   - 去重看「图里有没有这场会话的节点」，比 autoimport.json 的账本可靠
 *
 * @param {object} ctx 插件上下文
 * @param {object} opts 合并后的配置
 * @param {{workspacePath?:string,cwd?:string,baseCwd?:string,allWorkspaces?:boolean,
 *          sessionId?:string,includeArchived?:boolean,mode?:string,maxChars?:number,
 *          limit?:number,minChars?:number,dryRun?:boolean,journalSessionId?:string}} args
 */
async function importSessions(ctx, opts, args = {}) {
  let query = null;
  try {
    query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : null;
  } catch {
    query = null;
  }
  if (!query || typeof query.listSessions !== 'function' || typeof query.readSession !== 'function') {
    return { ok: false, imported: 0, detail: '会话服务不可用（sessionQuery），导不了。' };
  }

  const requested = args.workspacePath ?? args.cwd ?? null;
  const baseCwd = requested ? resolveCwd(requested, opts, args.baseCwd ?? null) : (args.baseCwd ?? null);
  if (!baseCwd && opts.globalStore === false) {
    return { ok: false, imported: 0, detail: '没有工作区路径，且 globalStore=false，拒写。' };
  }
  const home = homeOf(baseCwd ?? '', opts);
  const { graph } = loadGraph(home);
  const state = loadState(home);
  const all = (await query.listSessions()) ?? [];
  const archived = archivedSessionIds();
  const targets = pickImportTargets(graph, all, {
    allWorkspaces: args.allWorkspaces === true,
    workspacePath: args.workspacePath ?? (args.allWorkspaces ? null : baseCwd),
    workspaceId: args.workspaceId,
    sessionId: args.sessionId,
    includeArchived: args.includeArchived === true,
    archived,
    skip: [...state.blocked, ...(state.skipped ?? []), ...Object.keys(state.imported)],
  });

  const limit = Math.max(1, Math.min(400, Number(args.limit) || 100));
  const chosen = targets.slice(0, limit);
  const mode = resolveMode(args);
  const maxChars = Math.max(400, Math.min(20000, Number(args.maxChars) || 4000));
  const minChars = Math.max(0, Number(args.minChars ?? 12) || 0);
  // 每轮最多导入几场：模型切分 + 打分都要花 token，一口气导 100 场不划算
  const perRun = Math.max(1, Math.min(50, Number(args.maxSessions ?? opts.maxSessionsPerRun) || 3));
  const batch = chosen.slice(0, perRun);
  const rest = chosen.length - batch.length;

  if (chosen.length === 0) {
    return {
      ok: true,
      imported: 0,
      detail: `没有需要导入的会话（候选 ${targets.length} 场）。可能都已入图、已归档，或被判为微信/无头。`,
    };
  }

  if (args.dryRun === true) {
    const lines = [];
    for (const [index, item] of batch.entries()) {
      let text = '';
      try {
        const loaded = await query.readSession(item.id);
        text = buildSessionText(loaded?.events, {
          clean: cleanUtterance,
          textOf: textOfMessage,
          maxChars,
        });
      } catch {
        /* 读不出来的也算候选，只是报 0 字 */
      }
      lines.push(`${index + 1}. ${clip(item.title || item.id, 30)} · ${text.length} 字`);
    }
    return {
      ok: true,
      imported: 0,
      detail: [
        `会导入 ${batch.length} 场会话（候选 ${targets.length}，模式 ${mode}，每场上限 ${maxChars} 字）`,
        rest > 0 ? `另有 ${rest} 场留到下一轮（maxSessionsPerRun=${perRun}，防止一次烧太多 token）` : '',
        ...lines.slice(0, 20),
        lines.length > 20 ? `…还有 ${lines.length - 20} 场` : '',
      ]
        .filter(Boolean)
        .join('\\n'),
    };
  }

  const lines = [];
  let imported = 0;
  let eventsTotal = 0;
  let droppedTotal = 0;
  let mergedTotal = 0;
  let charsTotal = 0;
  let pendingCount = 0;
  const touchedAll = [];
  const skipped = { headless: 0, short: 0, failed: 0, blocked: 0 };

  for (const [index, item] of batch.entries()) {
    if (state.blocked.includes(item.id)) {
      skipped.blocked += 1;
      continue;
    }
    let loaded = null;
    try {
      loaded = await query.readSession(item.id);
    } catch {
      skipped.failed += 1;
      continue;
    }
    const header = loaded?.header ?? item.header ?? {};
    // 说话人只做元数据，不进正文：事实轨一个字都不改
    const built = buildSessionTurns(loaded?.events, {
      clean: cleanUtterance,
      textOf: textOfMessage,
      maxChars,
    });
    const text = built.text;
    const blockedWhy = looksHeadless({
      title: header.title ?? item.title,
      cwd: header.cwd ?? item.cwd,
      text,
    });
    if (blockedWhy) {
      state.blocked = [...new Set([...state.blocked, item.id])];
      skipped.headless += 1;
      lines.push(`${index + 1}. ${clip(item.title || item.id, 26)} → 跳过（微信/无头：${blockedWhy}）`);
      continue;
    }
    if (text.trim().length < minChars) {
      state.skipped = [...new Set([...(state.skipped ?? []), item.id])];
      skipped.short += 1;
      lines.push(`${index + 1}. ${clip(item.title || item.id, 26)} → 跳过（只有 ${text.trim().length} 字）`);
      continue;
    }

    const cut = await segmentContent(ctx, { text, mode, timeoutMs: opts.segmentTimeoutMs });
    if (!cut.events || cut.events.length === 0) {
      const why = cut.reason ?? cut.note ?? 'unknown';
      const tries = (state.pending ?? []).find((row) => row.id === item.id)?.tries ?? 0;
      if (cut.mode !== 'failed') {
        state.skipped = [...new Set([...(state.skipped ?? []), item.id])];
        skipped.failed += 1;
        lines.push(`${index + 1}. ${clip(item.title || item.id, 26)} → 跳过（切出 0 段）`);
      } else if (tries + 1 >= 2) {
        state.skipped = [...new Set([...(state.skipped ?? []), item.id])];
        skipped.failed += 1;
        lines.push(`${index + 1}. ${clip(item.title || item.id, 26)} → 连续两次切分失败（${why}），已跳过`);
      } else {
        state.pending = [
          ...(state.pending ?? []).filter((row) => row.id !== item.id),
          { id: item.id, at: Date.now(), tries: tries + 1, why },
        ];
        pendingCount += 1;
        lines.push(`${index + 1}. ${clip(item.title || item.id, 26)} → 模型切分失败（${why}），未写入，下轮重试`);
      }
      continue;
    }

    // 事实轨已定稿：切分之后才打分，打分只读事件（不改 text/raw/spread）
    const eventsWithSpeaker = cut.events.map((event) => ({
      ...event,
      speaker: alignSpeaker(event.text, built.turns),
    }));    let gated = null;
    try {
      gated = await scoreEvents(ctx, graph, eventsWithSpeaker, {
        mode: opts.score,
        timeoutMs: opts.scoreTimeoutMs,
      });
    } catch {
      gated = null;
    }
    const scoredItems =
      gated?.items ?? eventsWithSpeaker.map((event) => ({ event, score: localScore(graph, event) }));

    const sessionPath = resolve(header.cwd ?? item.cwd ?? baseCwd ?? '');
    const sessionWorkspace = sessionPath ? basename(sessionPath) : (args.workspaceId ?? '');
    const sessionTs = Number(item.at || header.createdAt) || Date.now();
    let merged = 0;
    let dropped = 0;
    for (const [i, row] of scoredItems.entries()) {
      const { event, score } = row;
      // 噪声档不建节点，只留在会话日志里可追溯
      if (score.action === 'drop') {
        dropped += 1;
        continue;
      }
      const ts = Number.isFinite(event.ts) ? event.ts : sessionTs + i * 1000;
      const raw = Array.isArray(event.raw) ? event.raw : glowOf(event.text, undefined).raw;
      const spread = Number.isFinite(event.spread) ? event.spread : 0.35;
      const out = addNode(
        graph,
        {
          text: event.text,
          ts,
          ctx: item.id,
          raw,
          spread,
          w0: score.w0,
          silent: score.silent,
          salience: score.sal,
          speaker: event.speaker ?? null,
          segMode: cut.mode,
          // 模型切分给的关键实体必须落库（手动导入这条路也不能漏）
          keys: event.keys,
          scope: { w: sessionWorkspace, wp: sessionPath || undefined, s: item.id },
        },
        graphOpts(opts),
      );
      if (out.merged) merged += 1;
      touchedAll.push(out.node);
    }
    imported += 1;
    eventsTotal += cut.events.length - dropped;
    droppedTotal += dropped;
    mergedTotal += merged;
    charsTotal += text.length;
    state.imported[item.id] = {
      at: Date.now(),
      events: cut.events.length,
      chars: text.length,
      mode: cut.mode,
      dropped,
      score: gated?.mode ?? 'local',
    };
    addCost(state, cut.usage);
    if (gated?.usage) addCost(state, gated.usage);
    lines.push(
      `${index + 1}. ${clip(item.title || item.id, 26)} → ${cut.events.length} 段（${cut.mode}${dropped > 0 ? `，丢弃 ${dropped}` : ''}）`,
    );
  }

  const changed =
    imported > 0 ||
    skipped.headless > 0 ||
    skipped.blocked > 0 ||
    skipped.short > 0 ||
    skipped.failed > 0 ||
    pendingCount > 0 ||
    (rest > 0 && imported > 0);
  let embedNote = '';
  if (imported > 0) {
    assignClusters(graph, { clusterThreshold: opts.clusterThreshold });

    if (opts.entityResolve !== false) {
      try {
        await resolvePendingEntities(ctx, { home, graph, sessionId: args.journalSessionId ?? 'anon', limit: 40 });
      } catch {
        /* 实体消解失败不影响导入 */
      }
    }
    commitGraph(home, graph, args.journalSessionId ?? 'anon');
    embedNote = await embedNewNodes(home, graph, opts, touchedAll);
  }
  if (changed) saveState(home, state);

  return {
    ok: true,
    imported,
    events: eventsTotal,
    merged: mergedTotal,
    chars: charsTotal,
    home,
    detail: [
      `导入完成：${imported} 场会话 → ${eventsTotal} 段（新建 ${eventsTotal - mergedTotal} / 并入 ${mergedTotal}${droppedTotal > 0 ? ` / 丢弃 ${droppedTotal}` : ''}）`,
      rest > 0 ? `还有 ${rest} 场没导（本轮上限 ${perRun} 场），再跑一次继续` : '',
      `跳过：微信/无头 ${skipped.headless} · 太短 ${skipped.short} · 读失败 ${skipped.failed} · 黑名单 ${skipped.blocked}` +
        (imported === 0 ? '' : ` · 共 ${charsTotal} 字`),
      `现在的图：${graph.nodes.length} 个事件 / ${graph.edges.length} 条关联 / 簇熵 ${clusterEntropy(graph).toFixed(2)}`,
      embedNote,
      ...lines.slice(0, 15),
      lines.length > 15 ? `…还有 ${lines.length - 15} 场` : '',
    ]
      .filter(Boolean)
      .join('\\n'),
  };
}

export function apply(ctx, config = {}) {
  const opts = { ...DEFAULTS, ...(config ?? {}) };
  // 测试注入缝：脱离 DSH 运行时也能验证「工具面有没有搭起来」。
  const factory = config.defineToolOverride ?? defineTool;

  if (typeof factory !== 'function') {
    ctx.logger?.warn?.(`dsh-starmap: @deepseek-ai/dsh-tools 不可用（${defineToolError ?? 'unknown'}）；工具未注册`);
  } else {
    registerTools(ctx, opts, factory);
  }

  if (typeof ctx.on === 'function') {
    // ⚠️ DSH 的钩子只有 agent/*（见 dsh-agent/src/runtime-types.ts）。
    // 老代码挂的 `agent/session-start` 在安装目录里 0 命中 —— 那个钩子从来没触发过。
    ctx.on('agent/created', async (payload) => {
      try {
        const session = payload?.agent?.session;
        const cwd = session?.header?.cwd;
        if (!cwd) return;
        // 子 agent 不得覆盖顶层会话的兜底上下文（它们常常在别的工作区创建）。
        const depth = session?.header?.delegationDepth ?? 0;
        if (depth > 0) return;
        activeCwd = cwd;
        activeSessionId = session.id ?? null;
        activeDelegationDepth = 0;

        const home = homeOf(cwd, opts);
        const { graph, recovered, backup } = loadGraph(home);
        if (recovered) {
          ctx.logger?.warn?.(`dsh-starmap: 图文件损坏，已备份到 ${backup}，从空图继续`);
        }
        if (graph.nodes.length === 0) return;

        const now = Date.now();
        // 三级心境各自推进：会话短、工作区中、全局长
        const moods = ensureMoods(graph, now);
        assignClusters(graph);
        const entropy = resistanceInput(graph);
        const f = resistance(entropy, gateOpts(opts, entropy));
        const fr = Math.min(1, f / Math.max(1e-9, opts.resistanceMax));
        for (const level of MOOD_LEVELS) {
          let m = advanceMood(moods[level], now, {
            halfLifeNegHours: MOOD_LEVEL_HALF_LIVES[level],
            ...(opts.mood ?? {}),
          });
          m = advancePersona(m, now, { resistance: fr });
          moods[level] = m;
        }
        graph.mood = moods.global;
        decayGraph(graph, now, { d: opts.decay, tau: opts.tau });
        const promoted = applyPromotions(graph, gateOpts(opts, entropy), now);
        commitGraph(home, graph, session.id ?? null);
        if (promoted.length > 0) {
          ctx.logger?.info?.(`dsh-starmap: ${promoted.length} 个事件升级为 ${promoted.map((p) => p.to).join('/')}`);
        }

        if (opts.injectMood && payload?.source !== 'compaction' && typeof createUserMessage === 'function') {
          const brief = briefOf(graph, opts);
          if (brief) {
            payload.agent.inject(
              createUserMessage({
                content: [{ type: 'text', text: brief }],
                source: { kind: `plugin:${name}` },
              }),
              session,
            );
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-starmap: 会话开始维护失败 ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    // 自动导入的两个触发点：每轮结束（默认 turn）与 agent 卸载（dispose 收尾）。
    // 无论哪个失败都不许阻断会话——这是 devlog §7 的硬规矩。
    const autoHook = (kind) => async (payload) => {
      try {
        await runSessionImport(ctx, opts, kind, payload);
      } catch (error) {
        ctx.logger?.warn?.(`dsh-starmap: 自动导入(${kind})失败 ${error instanceof Error ? error.message : String(error)}`);
      }
      // 世界 → 记忆：每轮结束顺手收一次。游标保证幂等，没有世界就跳过。
      try {
        const result = ingestWorldInto({
          home: homeOf(activeCwd, opts),
          worldDir: opts.worldStore ?? defaultWorldDir(),
          opts: graphOpts(opts),
        });
        if (result.added > 0 || result.merged > 0) {
          ctx.logger?.info?.(`dsh-starmap: 世界摄入 +${result.added}（合并 ${result.merged}）`);
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-starmap: 世界摄入失败 ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    ctx.on('agent/turn-stopping', autoHook('turn'));
    ctx.on('agent/disposed', autoHook('dispose'));
  }

  // ── 给 DSH 内部可视化用的只读接口 ──────────────────────────────
  // 两个路由：
  //   /api/dsh-starmap/view        数据（json）或整页（format=html）
  //   /api/dsh-starmap/galaxy.js   渲染引擎（浮窗与导出页共用同一份）
  // 浮窗用 iframe 指向 format=html，于是「DSH 里看到的」和「导出的」是同一份实现，
  // 不会出现两边各改一半的漂移。
  //
  // 视图上下文优先取 URL 上的 session/cwd（客户端传当前会话），其次配置
  // workspaceRoot。**不再用模块级 activeSessionId 兜底请求**：它可能是别的
  // 标签/微信后台/子 agent 的会话，会把「本会话」过滤成别人的空图。
  const lookupSessionCwd = async (sessionId) => {
    if (!sessionId) return null;
    try {
      const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : null;
      if (!query || typeof query.listSessions !== 'function') return null;
      const rows = (await query.listSessions()) ?? [];
      const row = rows.find((item) => {
        const header = item?.header ?? item?.session ?? {};
        return (item?.id ?? header.id) === sessionId;
      });
      if (!row) return null;
      const header = row.header ?? row.session ?? {};
      return typeof header.cwd === 'string' ? header.cwd : null;
    } catch {
      return null;
    }
  };

  /** 会话目录缓存：一次 listSessions 给视图、目录、导入三个入口共用。 */
  let sessionRowsCache = { at: 0, rows: null };
  const loadSessionRows = async () => {
    const now = Date.now();
    if (sessionRowsCache.rows && now - sessionRowsCache.at < 1500) return sessionRowsCache.rows;
    try {
      const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : null;
      if (!query || typeof query.listSessions !== 'function') return sessionRowsCache.rows ?? [];
      const rows = (await query.listSessions()) ?? [];
      sessionRowsCache = { at: now, rows };
      return rows;
    } catch {
      return sessionRowsCache.rows ?? [];
    }
  };
  const sessionCwdMap = (rows) => {
    const map = new Map();
    for (const row of rows ?? []) {
      const header = row?.header ?? row?.session ?? {};
      const id = row?.id ?? header.id;
      if (id && typeof header.cwd === 'string' && header.cwd) map.set(id, header.cwd);
    }
    return map;
  };

  const looksLikePath = (value) => typeof value === 'string' && (/[\\/]/.test(value) || /^[a-zA-Z]:/.test(value));

  const resolveViewScope = async (url) => {
    const wantedSession = url.searchParams.get('session') || null;
    const wantedWorkspace = url.searchParams.get('workspace') || null;
    let wsCwd = url.searchParams.get('cwd') || null;
    // workspace 既可以是路径，也可以是旧的 basename；是路径时优先于 cwd。
    if (wantedWorkspace && looksLikePath(wantedWorkspace)) wsCwd = wantedWorkspace;
    if (!wsCwd && wantedSession) wsCwd = await lookupSessionCwd(wantedSession);
    if (!wsCwd) wsCwd = opts.workspaceRoot || activeCwd || null;
    const workspacePath = wsCwd ? resolve(wsCwd) : null;
    const workspaceId =
      wantedWorkspace && !looksLikePath(wantedWorkspace)
        ? wantedWorkspace
        : opts.workspaceId || (workspacePath ? basename(workspacePath) : null);
    return {
      sessionId: wantedSession,
      workspaceId,
      workspacePath,
      workspaceExplicit: Boolean(url.searchParams.get('cwd') || (wantedWorkspace && looksLikePath(wantedWorkspace))),
      cwd: workspacePath,
      source: wantedSession || wantedWorkspace || wsCwd ? 'request' : 'fallback',
    };
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: '/api/dsh-starmap/view',
            handler: async (request, response) => {
              const url = new URL(request.url ?? '/', 'http://localhost');
              const view = url.searchParams.get('view') ?? 'global';
              const format = url.searchParams.get('format') ?? 'json';

              const scopeCtx = await resolveViewScope(url);
              if (format === 'html') {
                try {
                  const html = renderPage({
                    title: '记忆星图 · 意识海',
                    view: view === 'workspace' || view === 'session' ? view : 'global',
                    live: {
                      api: '/api/dsh-starmap/view',
                      galaxyUrl: '/api/dsh-starmap/galaxy.js',
                      catalog: '/api/dsh-starmap/catalog',
                      importApi: '/api/dsh-starmap/import',
                    },
                    context: { sessionId: scopeCtx.sessionId, cwd: scopeCtx.cwd },
                  });
                  response.writeHead(200, {
                    'content-type': 'text/html; charset=utf-8',
                    'cache-control': 'no-store',
                  });
                  response.end(html);
                } catch (error) {
                  response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
                  response.end(String(error?.message ?? error));
                }
                return;
              }

              const send = (code, body) => {
                response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify(body));
              };
              try {
                const home = homeOf(scopeCtx.cwd, opts);
                const { graph } = loadGraph(home);
                // 上下文已经在 resolveViewScope 里按 URL 参数/配置解析；
                // 不再回退到 activeSessionId（它可能是别的标签的会话）。
                const workspaceId = scopeCtx.workspaceId;
                const wantedSession = scopeCtx.sessionId;
                const sessionCwds = sessionCwdMap(await loadSessionRows());
                const filtered = filterView(graph, view, {
                  workspaceId,
                  workspacePath: scopeCtx.workspacePath,
                  sessionId: wantedSession,
                  sessionCwds,
                  // 请求只给了 basename（或没给）时保留旧口径；显式给路径时按路径精确过滤。
                  legacyBasenameFallback: !scopeCtx.workspaceExplicit,
                });
                // 只在节点确实没有簇号时才补算。热重算会换掉簇 id，
                // 界面上簇标签、簇色、布局锚点会跟着跳；读接口必须是只读的。
                if (filtered.nodes.some((node) => node.cluster == null)) {
                  assignClusters(filtered, { clusterThreshold: opts.clusterThreshold });
                }
                const pos = layout3d(filtered);
                const emptyReason =
                  filtered.nodes.length > 0
                    ? null
                    : view === 'workspace' && !workspaceId
                      ? 'no-workspace'
                      : view === 'session' && !wantedSession
                        ? 'no-session'
                        : 'no-events';
                send(200, {
                  ok: true,
                  view,
                  activeSession: wantedSession,
                  sessionId: wantedSession,
                  workspaceId,
                  workspacePath: scopeCtx.workspacePath,
                  contextSource: scopeCtx.source,
                  emptyReason,
                  stats: {
                    nodes: filtered.nodes.length,
                    edges: filtered.edges.length,
                    total: graph.nodes.length,
                    mood: graph.mood?.mu ?? [0, 0, 0, 0],
                    mu0: graph.mood?.mu0 ?? [0, 0, 0, 0],
                    decay: { d: opts.decay, tau: opts.tau },
                  },
                  clusters: buildClusters(filtered),
                  nodes: filtered.nodes.map((node) => ({
                    id: node.id,
                    text: String(node.text ?? '').slice(0, 200),
                    glow: node.glow.raw,
                    z: node.glow.z,
                    spread: node.glow.spread,
                    w: node.w,
                    w0: node.w0 ?? node.w,
                    t0: node.t0,
                    touched: node.touched ?? node.t0,
                    level: node.level,
                    cluster: node.cluster,
                    recalls: node.recalls ?? 0,
                    merged: Boolean(node.mergedInto),
                    scope: node.scope ?? {},
                    p: pos.get(node.id) ?? { x: 0, y: 0, z: 0 },
                  })),
                  edges: filtered.edges.map((edge) => ({ a: edge.a, b: edge.b, s: edge.s, kind: edge.kind ?? 'link' })),
                  bridges: (graph.bridges ?? []).filter((row) => !row.lit).slice(0, 5),
                });
              } catch (error) {
                send(500, { ok: false, error: String(error?.message ?? error) });
              }
            },
          }),
        'dsh-starmap: view api',
      );

      // 目录接口：工作区 / 会话 / 各有多少事件 / 哪些还没入图。
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: '/api/dsh-starmap/catalog',
            handler: async (request, response) => {
              const url = new URL(request.url ?? '/', 'http://localhost');
              const send = (code, body) => {
                response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify(body));
              };
              try {
                const scopeCtx = await resolveViewScope(url);
                const home = homeOf(scopeCtx.cwd ?? opts.workspaceRoot ?? activeCwd ?? '', opts);
                const { graph } = loadGraph(home);
                const rows = await loadSessionRows();
                const state = loadState(home);
                send(200, {
                  ok: true,
                  ...buildCatalog(graph, rows, {
                    skip: [...state.blocked, ...(state.skipped ?? [])],
                    imported: Object.keys(state.imported),
                    archived: archivedSessionIds(),
                  }),
                  current: {
                    sessionId: scopeCtx.sessionId,
                    workspaceId: scopeCtx.workspaceId,
                    workspacePath: scopeCtx.workspacePath,
                  },
                });
              } catch (error) {
                send(500, { ok: false, error: String(error?.message ?? error) });
              }
            },
          }),
        'dsh-starmap: catalog api',
      );

      // 补导入接口：UI 在空视图里点「导入」时走这里。串行执行，避免两次点击并发写图。
      let importChain = Promise.resolve();
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: '/api/dsh-starmap/import',
            handler: async (request, response) => {
              const url = new URL(request.url ?? '/', 'http://localhost');
              const send = (code, body) => {
                response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                response.end(JSON.stringify(body));
              };
              let body = {};
              if (request.method === 'POST') {
                try {
                  let raw = '';
                  for await (const chunk of request) raw += chunk;
                  body = raw ? JSON.parse(raw) : {};
                } catch {
                  body = {};
                }
              }
              try {
                const scopeCtx = await resolveViewScope(url);
                const rawWorkspace =
                  body.workspace || body.cwd || url.searchParams.get('workspace') || url.searchParams.get('cwd') || null;
                const workspacePath = rawWorkspace
                  ? looksLikePath(rawWorkspace)
                    ? resolve(rawWorkspace)
                    : resolveCwd(rawWorkspace, opts, scopeCtx.cwd)
                  : null;
                const session = body.session || url.searchParams.get('session') || null;
                const all = body.all === true || url.searchParams.get('all') === '1';
                if (!workspacePath && !session && !all) {
                  send(400, { ok: false, error: '需要 workspace / session / all 之一。' });
                  return;
                }
                const run = importChain.then(() =>
                  importSessions(ctx, opts, {
                    workspacePath,
                    allWorkspaces: all,
                    sessionId: session,
                    baseCwd: workspacePath ?? scopeCtx.workspacePath ?? activeCwd,
                    mode: body.mode ?? url.searchParams.get('mode') ?? 'local',
                    maxChars: body.maxChars,
                    limit: body.limit,
                    journalSessionId: scopeCtx.sessionId ?? activeSessionId ?? 'anon',
                  }),
                );
                importChain = run.catch(() => {});
                const result = await run;
                sessionRowsCache = { at: 0, rows: null };
                send(200, { ok: result.ok !== false, ...result });
              } catch (error) {
                send(500, { ok: false, error: String(error?.message ?? error) });
              }
            },
          }),
        'dsh-starmap: import api',
      );

      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: '/api/dsh-starmap/galaxy.js',
            handler: async (request, response) => {
              response.writeHead(200, {
                'content-type': 'application/javascript; charset=utf-8',
                'cache-control': 'no-cache',
              });
              response.end(galaxySource());
            },
          }),
        'dsh-starmap: galaxy engine',
      );

      // 浮窗按钮用的开关接口（读/写 autoimport.json）。
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: '/api/dsh-starmap/autoimport',
            handler: async (request, response) => {
              const url = new URL(request.url ?? '/', 'http://localhost');
              const home = homeOf(opts.workspaceRoot || activeCwd || '', opts);
              const state = loadState(home);
              const action = url.searchParams.get('action') ?? 'status';
              if (action === 'on') state.enabled = true;
              else if (action === 'off') state.enabled = false;
              else if (action === 'toggle') state.enabled = !state.enabled;
              if (action === 'on' || action === 'off' || action === 'toggle') saveState(home, state);
              response.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              });
              response.end(
                JSON.stringify({
                  ok: true,
                  enabled: state.enabled,
                  trigger: state.trigger ?? DEFAULT_AUTO.trigger,
                  imported: Object.keys(state.imported).length,
                  blocked: state.blocked.length,
                  cost: state.cost,
                }),
              );
            },
          }),
        'dsh-starmap: autoimport toggle',
      );
    });
  }

  if (typeof createUserMessage !== 'function') {
    ctx.logger?.warn?.(`dsh-starmap: @deepseek-ai/dsh-llm 不可用（${llmError ?? 'unknown'}）；会话简报关闭`);
  }
}

/**
 * 导入一场会话（自动或手动）：读会话 → 屏蔽判定 → 去重 → 切分 → 写图 → 记账。
 *
 * 失败一律返回结构化原因，绝不抛（钩子层还要再兜一层）。
 * @param {object} ctx 插件上下文
 * @param {object} opts 合并后的配置
 * @param {'turn'|'dispose'|'manual'} kind 触发类型
 * @param {object|null} payload 钩子载荷（manual 时为 null）
 */
async function runSessionImport(ctx, opts, kind, payload) {
  const auto = { ...DEFAULT_AUTO, ...(opts.autoImport ?? {}) };
  const session = payload?.agent?.session;
  const cwd = session?.header?.cwd ?? activeCwd ?? resolveCwd(null, opts);
  if (!cwd) return { ok: false, detail: '没有工作区基准，拒写（见 devlog 5.8）。' };
  if ((session?.header?.delegationDepth ?? activeDelegationDepth) > 0) {
    return { ok: true, detail: '子 agent 会话不导。' };
  }

  let query = null;
  try {
    query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : null;
  } catch {
    query = null;
  }
  if (!query || typeof query.readSession !== 'function') {
    return { ok: false, detail: '会话服务不可用（sessionQuery）。' };
  }

  // 手动导入时常常拿不到 activeSessionId（插件多半是会话中途重载的），
  // 这时退化成「本工作区最近的一场会话」——总比什么都不导强。
  let sessionId = session?.id ?? activeSessionId;
  let diag = '';
  if (!sessionId && typeof query.listSessions === 'function') {
    const target = resolve(cwd);
    const rows = (await query.listSessions()) ?? [];
    const sameWs = rows.filter(
      (row) => typeof (row?.header ?? row?.session ?? {}).cwd === 'string' && resolve((row.header ?? row.session).cwd) === target,
    );
    const newest = sameWs
      .filter((row) => {
        const header = row?.header ?? row?.session ?? {};
        if ((header.delegationDepth ?? 0) > 0 || header.archived === true) return false;
        return true;
      })
      .sort(
        (a, b) =>
          Number((b.header ?? b.session)?.createdAt ?? 0) - Number((a.header ?? a.session)?.createdAt ?? 0),
      );
    const top = newest[0];
    const topHeader = top?.header ?? top?.session ?? {};
    // 会话 id 可能在 record.id，也可能在 header.id —— 两处都认
    sessionId = top?.id ?? topHeader.id ?? null;
    const first = rows[0] ? (rows[0].header ?? rows[0].session ?? {}) : {};
    diag = ` | target=${target} | 候选=${rows.length} | 同工作区=${sameWs.length} | 可用=${newest.length} | 首个cwd=${first.cwd ?? '(无)'}`;
  }
  if (!sessionId) return { ok: false, detail: `找不到可导入的会话（没有活动会话，候选里也没有本工作区的）。${diag}` };

  const home = homeOf(cwd, opts);
  const state = loadState(home);
  if (kind !== 'manual' && !triggerMatches(state, auto, kind)) {
    return { ok: true, detail: `自动导入未开启（trigger=${state.trigger ?? auto.trigger}），跳过。` };
  }
  if (alreadyImported(state, sessionId)) {
    return { ok: true, detail: '这场会话已在去重表里，跳过。' };
  }

  const loaded = await query.readSession(sessionId);
  const header = loaded?.header ?? session?.header ?? {};
  const built = buildSessionTurns(loaded?.events, {
    clean: cleanUtterance,
    textOf: textOfMessage,
    maxChars: auto.maxChars,
  });
  const text = built.text;

  const blockedWhy = looksHeadless({ title: header.title, cwd: header.cwd ?? cwd, text });
  if (blockedWhy) {
    state.blocked = [...new Set([...state.blocked, sessionId])];
    saveState(home, state);
    return { ok: true, detail: `判为微信/无头会话（命中 ${blockedWhy}），已拉黑，不进图。` };
  }
  if (text.trim().length < auto.minChars) {
    state.skipped = [...new Set([...(state.skipped ?? []), sessionId])];
    saveState(home, state);
    return { ok: true, detail: `会话只有 ${text.trim().length} 字，低于阈值 ${auto.minChars}，不导。` };
  }

  const { graph } = loadGraph(home);
  const workspacePath = resolve(cwd);
  const workspaceId = basename(workspacePath);
  const lexicon = loadLexicon(home) ?? undefined;
  const cut = await segmentContent(ctx, {
    text,
    mode: auto.mode ?? 'model',
    timeoutMs: opts.segmentTimeoutMs,
  });
  if (!cut.events || cut.events.length === 0) {
    const why = cut.reason ?? cut.note ?? 'unknown';
    const tries = (state.pending ?? []).find((row) => row.id === sessionId)?.tries ?? 0;
    if (cut.mode !== 'failed' || tries + 1 >= 2) {
      state.skipped = [...new Set([...(state.skipped ?? []), sessionId])];
      saveState(home, state);
      return { ok: false, detail: `切分失败（${cut.mode} · ${why}），已跳过，不写图。` };
    }
    state.pending = [
      ...(state.pending ?? []).filter((row) => row.id !== sessionId),
      { id: sessionId, at: Date.now(), tries: tries + 1, why },
    ];
    saveState(home, state);
    return { ok: false, detail: `模型切分不可用（${why}），本轮不写图；已记入待重试（第 ${tries + 1}/2 次）。` };
  }

  // 切分之后才打分：事实轨（text/raw/spread）已经定稿，打分只读
  const eventsWithSpeaker = cut.events.map((event) => ({
    ...event,
    speaker: alignSpeaker(event.text, built.turns),
  }));
  let gated = null;
  try {
    gated = await scoreEvents(ctx, graph, eventsWithSpeaker, {
      mode: opts.score,
      timeoutMs: opts.scoreTimeoutMs,
    });
  } catch {
    gated = null;
  }
  const scoredItems = gated?.items ?? eventsWithSpeaker.map((event) => ({ event, score: localScore(graph, event) }));

  const base = Date.now() - cut.events.length * 60000;
  let created = 0;
  let merged = 0;
  let dropped = 0;
  const touched = [];
  scoredItems.forEach((row, index) => {
    const { event, score } = row;
    if (score.action === 'drop') {
      dropped += 1;
      return;
    }
    const ts = Number.isFinite(event.ts) ? event.ts : base + index * 60000;
    const fallback = glowOf(event.text, lexicon);
    const raw = Array.isArray(event.raw) && event.raw.length === 4 ? event.raw : fallback.raw;
    const spread = Number.isFinite(event.spread) ? event.spread : fallback.spread;
    const out = addNode(
      graph,
      {
        text: event.text,
        ts,
        ctx: sessionId,
        raw,
        spread,
        w0: score.w0,
        silent: score.silent,
        salience: score.sal,
        speaker: event.speaker ?? null,
        segMode: cut.mode,
        // 模型切分给的关键实体必须落库：这就是实体消解的原始材料
        keys: event.keys,
        scope: { w: workspaceId, wp: workspacePath, s: sessionId },
      },
      graphOpts(opts),
    );
    if (out.merged) merged += 1;
    else created += 1;
    touched.push(out.node);
    observeMood(graph, raw, ts);
  });
  assignClusters(graph);
  commitGraph(home, graph, sessionId);

  if (opts.entityResolve !== false) {
    try {
      await resolvePendingEntities(ctx, { home, graph, sessionId: sessionId ?? 'anon', limit: 40 });
    } catch {
      /* 实体消解失败不影响导入 */
    }
  }
  const embedNote = await embedNewNodes(home, graph, opts, touched);

  state.imported[sessionId] = { at: Date.now(), events: cut.events.length, chars: text.length, mode: cut.mode, dropped };
  addCost(state, cut.usage);
  if (gated?.usage) addCost(state, gated.usage);
  state.lastRun = { at: Date.now(), sessionId, kind, events: cut.events.length, mode: cut.mode, usage: cut.usage ?? null };
  saveState(home, state);

  return {
    ok: true,
    detail: [
      `自动导入（${kind}）：${cut.mode === 'model' ? '模型切分' : '本地切分'} · 打分 ${gated?.mode ?? 'local'}`,
      `吸收 ${cut.events.length} 个事件：新建 ${created}，并入 ${merged}${dropped > 0 ? `，丢弃 ${dropped}` : ''}`,
      costLine(cut.usage, cut.model),
      embedNote,
      `累计：${Object.keys(state.imported).length} 场会话 · ${state.cost.total} tokens`,
    ].join('\n'),
  };
}

/** 批量打情绪的提示词：只认 JSON，四维 -1..1，不许硬凑。 */
const GLOW_SYSTEM = [  '你是情绪标注器。给每个编号的「事件」打四维情绪分，范围 -1..1：',
  'v 效价（负=难受，正=舒服）、a 唤醒（-1 平静 .. 1 激动）、d 支配感（-1 被牵着走 .. 1 掌控）、t 紧张度。',
  '另外给 c 置信度（0..1）：事件语气明确、你有把握就给 0.8–1；含糊、只有半句、只能猜就给 0.2–0.5。',
  '规则：',
  '1. 只依据事件本身的语气与处境判断；技术流水账通常接近 0。',
  '2. 没有明显倾向就给 0，不要硬凑，也不要用 0.5 这种「保险分」敷衍；中性的 c 照样可以高。',
  '3. 只输出 JSON，不要解释、不要代码块围栏。',
  '4. 输入是 [{"i":0,"text":"..."}]，输出必须是 {"items":[{"i":0,"v":0,"a":0,"d":0,"t":0,"c":0.8}]}，条数与 i 一一对应。',
].join('\n');

/** 实体抽取：实体消解的原料，只抽名词短语，不编、不抽情绪词。 */
const KEYS_SYSTEM = [
  '你是实体抽取器。给每个编号的「事件」抽 1–5 个关键实体（人、物、系统、项目、地点、命令名）。',
  '规则：',
  '1. 只抽文本里真实出现或明确指代的名词短语，不要编造。',
  '2. 不抽情绪词、虚词，也不抽「本鱼/我/你」这类纯指代。',
  '3. 没有实体就给空数组，不要硬凑。',
  '4. 只输出 JSON：{"items":[{"i":0,"keys":["实体1","实体2"]}]}，条数与 i 一一对应。',
].join('\n');

/** 向量服务熔断：一次失败后 60 秒内不再重试，免得每次写入都白等超时。 */
let embedDownUntil = 0;
const EMBED_COOLDOWN_MS = 60000;

/** 给新节点补向量：默认关，失败只回一行提示，绝不阻断写入。 */
async function embedNewNodes(home, graph, opts, nodes = null) {
  const cfg = embedConfig(opts);
  if (!cfg.enabled) return '';
  if (Date.now() < embedDownUntil) return '';
  const target = Array.isArray(nodes) ? { nodes } : graph;
  try {
    const out = await ensureNodeVectors(home, target, cfg);
    if (out.failed > 0) embedDownUntil = Date.now() + EMBED_COOLDOWN_MS;
    if (out.note) return `向量：${out.note}`;
    if (out.added > 0) return `向量：补了 ${out.added} 条（${cfg.model}）`;
    return '';
  } catch (error) {
    embedDownUntil = Date.now() + EMBED_COOLDOWN_MS;
    return `向量：暂不可用（${error instanceof Error ? error.message : String(error)}）`;
  }
}

function registerTools(ctx, opts, factory) {
  const SIMPLE = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        detail: { type: 'string', required: true },
      },
    },
    render: (_args, value) => [{ type: 'text', text: value.detail }],
  };

  const register = (spec) =>
    ctx.tools.register(
      factory({
        ...spec,
        // 每次调用把 DSH 的 exec.agent.session 变成异步上下文；
        // 工具内部（open/write/commit）只读这份，不再读会被覆盖的模块级变量。
        execute: (args, exec) => toolContext.run(execSessionOf(exec), () => spec.execute(args)),
      }),
    );

  const open = (cwd, view) => {
    const ambient = toolContext.getStore();
    // 有调用方上下文就只用它：cwd 缺失时回落到配置 workspaceRoot，
    // 绝不借用上一个会话的 activeCwd。
    const baseCwd = ambient ? (ambient.cwd ?? null) : activeCwd;
    // exec 存在但没 session 时，宁可空，也不要借上一个会话的 id。
    const sessionId = ambient ? (ambient.sessionId ?? null) : activeSessionId;
    const resolved = resolveCwd(cwd, opts, baseCwd);
    if (!resolved) {
      throw new Error(
        '没有可信的工作区路径：请传绝对路径，或在插件配置里设置 workspaceRoot。' +
          '（拒绝回退到宿主进程目录——那会把记忆写进 DSH 的 profile）',
      );
    }
    const home = homeOf(resolved, opts);
    const { graph, recovered, backup } = loadGraph(home);

    // 老布局（每工作区一份 .dshstarmap）→ 全局库：首次读到就搬过来。
    // 否则切到全局库那天，之前的记忆会「凭空消失」——那是数据事故，不是升级。
    let migrated = 0;
    if (graph.nodes.length === 0 && opts.globalStore !== false) {
      const legacyHome = resolve(resolved, opts.home ?? '.dshstarmap');
      if (resolve(legacyHome) !== resolve(home)) {
        const legacy = loadGraph(legacyHome);
        if (legacy.graph.nodes.length > 0) {
          Object.assign(graph, legacy.graph);
          migrated = legacy.graph.nodes.length;
        }
      }
    }
    if (migrated > 0) commitGraph(home, graph, sessionId);

    const workspaceId = opts.workspaceId || basename(resolved);
    const workspacePath = resolved;
    const viewName = view === 'workspace' || view === 'session' ? view : 'global';
    const viewGraph = filterView(graph, viewName, {
      workspaceId,
      workspacePath,
      sessionId,
      // 工具视图仍然允许按 basename 兜底：旧节点没有 wp，但调用方就是当前工作区。
      legacyBasenameFallback: true,
    });
    return { home, graph, view: viewGraph, viewName, workspaceId, workspacePath, sessionId, resolved, recovered, backup };
  };

  /**
   * 文本里出现的最强实体先验（词汇情绪感知的层 2–4）：
   * 按别名表做「包含」匹配，取命中别名最长的实体，再用它的历史情绪均值当先验。
   * 返回 null 表示文本里没有已知实体——调用方退回纯词表（层 1），行为不变。
   */
  const entityPriorOfText = (text, store, graph) => {
    const source = String(text ?? '').toLowerCase();
    if (source.length === 0) return null;
    const index = store?.aliasIndex ?? {};
    let best = null;
    for (const key of Object.keys(index)) {
      if (key.length < 2) continue;
      if (!source.includes(key)) continue;
      if (best === null || key.length > best.alias.length) {
        best = { alias: key, entity: store.entities?.[index[key]] };
      }
    }
    if (!best?.entity) return null;
    const prior = entityEmotionPrior(store, graph, best.entity.id);
    return prior ? { entity: best.entity, prior } : null;
  };

  /** 把本地图片交给宿主附件服务，拿到可用于模型的引用。 */
  const admitImages = async (paths) => {
    const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.length > 0) : [];
    if (list.length === 0) return { refs: [], note: '' };

    let sink = null;
    try {
      sink = typeof ctx.get === 'function' ? ctx.get('attachments') : null;
    } catch {
      sink = null;
    }
    if (!sink || typeof sink.saveImages !== 'function') {
      return { refs: [], note: '附件服务不可用，图片已跳过（只切了文本）' };
    }

    const payload = [];
    for (const file of list.slice(0, 6)) {
      try {
        const bytes = readFileSync(file);
        const ext = file.toLowerCase().split('.').pop();
        const mediaType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
        payload.push({ data: new Uint8Array(bytes), mediaType });
      } catch {
        /* 读不到的图直接跳过 */
      }
    }
    if (payload.length === 0) return { refs: [], note: '图片都读不出来，已跳过' };

    try {
      const refs = await sink.saveImages(payload);
      const refsOk = (refs ?? []).filter(Boolean);
      return { refs: refsOk, note: refsOk.length === payload.length ? '' : `只送进 ${refsOk.length}/${payload.length} 张图` };
    } catch (error) {
      return { refs: [], note: `附件落盘失败：${error instanceof Error ? error.message : String(error)}` };
    }
  };

  /* ── 写入 ─────────────────────────────────────────────────────── */
  register({
    name: 'starmap_write',
    description:
      '记一件事进星图。事件是「一件有起止、有情绪的事」，不是每条消息。同一件事重复写入会合并（命中数上升），不会膨胀。返回节点 id 与它的光晕。',
    parameters: {
      text: { type: 'string', required: true, description: '事件文本：发生了什么，用一两句写清楚。' },
      when: { type: 'string', description: '发生时间，ISO 字符串或毫秒时间戳；缺省为现在。' },
      ctx: { type: 'string', description: '情境标签（会话 id 或场景名），默认为空。' },
      domain: { type: 'string', description: '差量来源：world（外部事件，默认）| self（自己的思考）| interaction（交互）。' },
      agency: { type: 'string', description: '谁造成的：observed（看到，默认）| caused（自己造成）| imagined（想象/虚构）。' },
      worldline: { type: 'string', description: '世界线：real（真实，默认）| fiction（预训练场，默认不参与召回）。' },
      layer: { type: 'string', description: '证据层：fact（事实，默认）| hypothesis（假设）；self/imagined 缺省落在 hypothesis。' },
      thinkingMode: { type: 'string', description: '思考轨迹分类：broad（泛思考）| narrow（狭思考）。' },
      flipFrom: { type: 'string', description: '跃迁起点节点 id：从那段思考收束到这段时填它，会留一条 flip 边。' },
      cwd: { type: 'string', description: '工作区路径，缺省用当前会话工作区。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, workspaceId, workspacePath, sessionId } = open(args.cwd, 'global');
      const text = String(args.text ?? '').trim();
      if (text.length === 0) return { ok: false, detail: '空文本，没记。' };
      const ts = args.when ? Number(args.when) || Date.parse(args.when) || Date.now() : Date.now();
      const lexicon = loadLexicon(home) ?? undefined;
      // 层1 词表打底；文本里有已知实体时叠加层3/4 的实体先验（词汇情绪感知）
      const store = loadEntities(home);
      const priorInfo = entityPriorOfText(text, store, graph);
      const glow = priorInfo
        ? senseOf(text, { lexicon, hintOf: () => ({ entity: priorInfo.entity, prior: priorInfo.prior }) })
        : glowOf(text, lexicon);
      // 显式写入是用户意图：不丢弃、不静默；打分只决定「出生时有多重」。
      const sig = localScore(graph, { text, raw: glow.raw, spread: glow.spread });
      // 闸门结论在这里被显式写入覆盖：仍按分数调 w0，但动作固定为「写」
      const writeScore = { ...sig, action: 'write', silent: false, w0: 0.75 + 0.25 * sig.sal };

      const trace = args.thinkingMode || args.flipFrom
        ? { mode: args.thinkingMode === 'broad' ? 'broad' : 'narrow', flipFrom: args.flipFrom ?? null, conf: 0.4 }
        : null;
      const { node, merged } = addNode(
        graph,
        {
          text,
          ts,
          ctx: args.ctx ?? '',
          raw: glow.raw,
          spread: glow.spread,
          w0: 0.75 + 0.25 * sig.sal,
          silent: false,
          salience: sig.sal,
          segMode: 'explicit',
          domain: args.domain,
          agency: args.agency,
          worldline: args.worldline,
          layer: args.layer,
          trace,
          scope: { w: workspaceId, wp: workspacePath, ...(sessionId ? { s: sessionId } : {}) },
        },
        graphOpts(opts),
      );
      // 虚构不驱动心境：预训练场里的天气不该改写真实的主基调。
      if ((args.worldline ?? 'real') !== 'fiction') observeMood(graph, glow.raw, ts);
      assignClusters(graph);
      commitGraph(home, graph, sessionId ?? 'anon');

      // 流式增量：新节点立刻消解实体（失败不阻断这次写入）
      if (opts.entityResolve !== false) {
        try {
          await resolvePendingEntities(ctx, { home, graph, sessionId: sessionId ?? 'anon', limit: 40 });
        } catch {
          /* 实体消解失败不影响写入 */
        }
      }
      const embedNote = await embedNewNodes(home, graph, opts, [node]);

      return {
        ok: true,
        detail: [
          `${merged ? '并入了既有节点' : '新建节点'} ${node.id}（${node.level}·簇#${node.cluster}）`,
          `光晕：${glowText(glow.raw)}（糊度 ${glow.spread.toFixed(2)}）`,
          `情绪词：${glow.hits.join('、') || '无（这段没读出情绪，会更靠词面被想起）'}`,
          `写入分量：${describeScore(writeScore)}`,
          `当前：${graph.nodes.length} 个事件 / ${graph.edges.length} 条关联${embedNote ? ` · ${embedNote}` : ''}`,
        ].join('\n'),
      };
    },
  });

  /* ── 召回 ─────────────────────────────────────────────────────── */
  register({
    name: 'starmap_recall',
    description:
      '按当前线索从星图里想起几件事：直接匹配优先，再沿边扩散；结果是「这次情境下想起来的东西」，同情境同线索可复现。会顺带加固被想起的节点。',
    parameters: {
      query: { type: 'string', required: true, description: '线索：一句话、一个念头、一个情绪。' },
      k: { type: 'number', description: '想起几件，默认 5。' },
      ctx: { type: 'string', description: '当前情境标识；换情境就会想起不同的东西。' },
      view: { type: 'string', description: '视图：global（默认）| workspace | session。' },
      includeFiction: { type: 'boolean', description: '是否把虚构层（预训练场）也召回，默认 false。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, view, viewName, sessionId, resolved } = open(args.cwd, args.view);
      if (view.nodes.length === 0) {
        return { ok: true, detail: `${viewName} 视图里还没有事件（全库 ${graph.nodes.length} 条）。先 starmap_write 记几件事，或换个视图。` };
      }
      // 混合召回：开了 Ollama 就先给线索算向量；失败退回纯词面，不阻断
      const embCfg = embedConfig(opts);
      const emb = loadEmbeddings(home);
      // 线索的情绪：层1 词表打底，线索里提到已知实体时叠加该实体的情绪先验（层3/4）
      const queryText = String(args.query ?? '');
      const cueStore = loadEntities(home);
      const cuePrior = entityPriorOfText(queryText, cueStore, graph);
      const cue = cuePrior
        ? senseOf(queryText, { lexicon: loadLexicon(home) ?? undefined, hintOf: () => ({ entity: cuePrior.entity, prior: cuePrior.prior }) })
        : null;
      let queryVec = null;
      let embNote = '';
      if (embCfg.enabled && Date.now() >= embedDownUntil) {
        try {
          const [vec] = await embedTexts({ ...embCfg, timeoutMs: Math.min(embCfg.timeoutMs, 5000) }, [
            String(args.query ?? ''),
          ]);
          queryVec = Array.isArray(vec) && vec.length > 0 ? vec : null;
        } catch (error) {
          embedDownUntil = Date.now() + EMBED_COOLDOWN_MS;
          embNote = `向量不可用（${error instanceof Error ? error.message : String(error)}），本次只用词面`;
        }
      }
      const out = recall(
        view,
        {
          query: String(args.query ?? ''),
          queryVec,
          k: args.k ?? 5,
          ctx: args.ctx ?? `cwd:${resolved}`,
          gamma: opts.seedGamma,
          level: viewName,
        },
        {
          halfLifeNegHours: opts.moodHalfLifeHours,
          clamp: opts.moodClamp,
          worldPenalty: Number.isFinite(opts.worldPenalty) ? opts.worldPenalty : 0.3,
          ...(opts.mood ?? {}),
          includeFiction: args.includeFiction === true,
          emb,
          cue: cue ?? undefined,
        },
      );
      // view 是浅拷贝：把这次召回写下的状态搬回全图再落盘
      graph.lastRecall = view.lastRecall;
      graph.mood = view.mood;
      commitGraph(home, graph, sessionId ?? 'anon');

      const header = `心境 ${moodWord(out.mood[0])}（${out.mood[0].toFixed(2)}）· 偏置 ×${out.scale} · 抗逆 ${out.counter} · 种子 ${out.seed} · 视图 ${viewName}${embNote ? ` · ${embNote}` : ''}`;
      const rows = out.hits.map((hit, i) => {
        const hop = hit.hops === null ? '联想' : hit.hops === 0 ? '直接' : `${hit.hops} 跳`;
        const flag = hit.state === 'deja_vu' ? ' ← 只有味道，说不出是哪件' : '';
        const layer = hit.layer === 'hypothesis' ? ' · 假设' : '';
        return `${i + 1}. [${hit.state} · ${hop} · w=${hit.w}${layer}] ${clip(hit.text, 80)}${flag}`;
      });
      return { ok: true, detail: [header, ...rows].join('\n') };
    },
  });

  /* ── 状态 ─────────────────────────────────────────────────────── */
  register({
    name: 'starmap_state',
    description: '看星图的体检报告：规模、簇熵（=年龄）、累积阻力、入选阈值、心境与基线、最亮的几颗星。',
    parameters: {
      view: { type: 'string', description: '视图：global（默认）| workspace | session。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { view: graph, graph: fullGraph, viewName } = open(args.cwd, args.view);
      if (graph.nodes.length === 0) {
        const label =
          viewName === 'session' ? '本会话还没有事件' : viewName === 'workspace' ? '本工作区还没有事件' : '空图。还没有记忆';
        return { ok: true, detail: `${label}（全库 ${fullGraph.nodes.length} 条）。` };
      }
      const entropy = clusterEntropy(graph);
      const mu = graph.mood.mu;
      const mu0 = graph.mood.mu0;
      const persona = graph.mood.persona ?? mu0;
      const load = Math.hypot(...mu.map((x, i) => (x - mu0[i]) / (graph.cal.sd[i] || 1)));
      const bias = biasGain(graph.mood, graph.cal, opts.moodClamp, { now: Date.now() });
      const levels = graph.nodes.reduce((acc, n) => {
        acc[n.level] = (acc[n.level] ?? 0) + 1;
        return acc;
      }, {});
      const top = topByWeight(graph, 3);
      const clusters = new Set(graph.nodes.map((n) => n.cluster)).size;
      const gate = graph.nodes.reduce(
        (acc, n) => {
          if (n.archived) {
            acc.archived += 1;
            return acc;
          }
          if (!Number.isFinite(n.salience)) acc.unknown += 1;
          else if (n.salience >= GATE.hi) acc.write += 1;
          else if (n.salience >= GATE.lo) acc.silent += 1;
          else acc.drop += 1;
          if (n.silent) acc.silentFlag += 1;
          return acc;
        },
        { write: 0, silent: 0, drop: 0, unknown: 0, archived: 0, silentFlag: 0 },
      );

      return {
        ok: true,
        detail: [
          `事件 ${graph.nodes.length} · 关联 ${graph.edges.length} · 簇 ${clusters} · 簇熵 ${entropy.toFixed(2)}`,
          `层级：短时 ${levels.short ?? 0} / 长期 ${levels.long ?? 0} / 永久 ${levels.perm ?? 0}`,
          `写入分量：正常 ${gate.write} / 静默 ${gate.silent}（实际 silent ${gate.silentFlag}）/ 噪声 ${gate.drop} / 未打分 ${gate.unknown}`,
          `归档：${gate.archived} 个旧节点（可 expand 还原）`,
          `累积阻力 F=${resistance(entropy, opts).toFixed(2)} → 入选阈值 ${promotionThreshold(entropy, opts).toFixed(2)}`,
          `心境 ${moodWord(mu[0])}：效价 ${mu[0].toFixed(3)}（基线 ${mu0[0].toFixed(3)}）· 负载 ${load.toFixed(2)} · 抗逆 ${bias.counter.toFixed(2)}`,
          `近期自我 π 效价 ${persona[0].toFixed(3)} · 基线偏移 ${Math.hypot(...persona.map((x, i) => x - mu0[i])).toFixed(2)}`,
          `最亮的：${top.map((n) => `[w=${n.w.toFixed(2)}] ${clip(n.text, 30)}`).join(' | ')}`,
          '（闸：心境自动回归；阻力只抬入选门槛，不动既有权重；升级要 k 次真实召回。）',
        ].join('\n'),
      };
    },
  });

  /* ── 夜间：衰减 + 分簇 + 升级 ─────────────────────────────────── */
  register({
    name: 'starmap_sweep',
    description: '跑一遍维护：心境回归、重算分簇、幂律衰减、按闸门判定谁能升级。纯算法，不调模型、不花 token。',
    parameters: {
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, args.view);
      if (graph.nodes.length === 0) return { ok: true, detail: '空图，无事可做。' };
      const now = Date.now();
      const moods = ensureMoods(graph, now);
      const clusters = assignClusters(graph);
      const entropy = resistanceInput(graph);
      const f = resistance(entropy, gateOpts(opts, entropy));
      const fr = Math.min(1, f / Math.max(1e-9, opts.resistanceMax));
      for (const level of MOOD_LEVELS) {
        let m = advanceMood(moods[level], now, {
          halfLifeNegHours: MOOD_LEVEL_HALF_LIVES[level],
          ...(opts.mood ?? {}),
        });
        m = advancePersona(m, now, { resistance: fr });
        moods[level] = m;
      }
      graph.mood = moods.global;
      const stats = decayGraph(graph, now, { d: opts.decay, tau: opts.tau });
      const skips = linkSkipEdges(graph, { skipBudget: opts.skipBudget ?? 2 });
      const merged = maybeMerge(graph, { mergeMaxPairs: opts.mergeMaxPairs ?? 4 });
      assignClusters(graph);
      const found = findBridges(graph, { maxBridges: 3 });
      if (found.bridges.length > 0) recordBridges(graph, found.bridges);
      const promoted = applyPromotions(graph, gateOpts(opts, entropy), now);
      // 归档压缩：同簇旧弱节点收成摘要星，原文只标 archived 不删
      let archived = { created: [], groups: 0, note: '' };
      try {
        archived = archiveClusters(graph, now, opts.archive ?? {});
      } catch {
        archived = { created: [], groups: 0, note: '归档失败' };
      }
      commitGraph(home, graph, sessionId ?? 'anon');
      const embedNote = await embedNewNodes(home, graph, opts);

      const lines = [
        `衰减完成：平均权重 ${stats.mean.toFixed(3)}`,
        `分簇 ${clusters} 个 · 簇熵 ${entropy.toFixed(2)} → 入选阈值 ${promotionThreshold(entropy, opts).toFixed(2)}`,
        `跳动溯洄：新建 ${skips} 条跳边 · 合并 ${merged.merged} 对（父子节点，未删原文）`,
        `桥候选：${found.bridges.length} 条（候选 ${found.scanned}）`,
        `归档：${archived.created.length} 颗摘要星（候选 ${archived.groups} 组${archived.note ? ` · ${archived.note}` : ''}）`,
      ];
      if (promoted.length === 0) lines.push('本轮没有事件够格升级（多数时候应该是这样：升级是稀的）。');
      else lines.push(...promoted.map((p) => `升级：${p.id} → ${p.to}（score ${p.score.toFixed(2)}）`));
      if (embedNote) lines.push(embedNote);
      return { ok: true, detail: lines.join('\n') };
    },
  });

  /* ── 消融：它到底是不是承重的 ─────────────────────────────────── */
  register({
    name: 'starmap_ablate',
    description:
      '承重测试：删掉某颗星之后，同一个线索的答案会不会变。不变的那几颗就是装饰品——这是唯一能证明星图「真的在用」的测试。',
    parameters: {
      query: { type: 'string', required: true, description: '用来测的线索。' },
      k: { type: 'number', description: '看前几名，默认 5。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { view: graph } = open(args.cwd, args.view);
      if (graph.nodes.length === 0) return { ok: true, detail: '空图。' };
      const out = ablate(
        graph,
        { query: String(args.query ?? ''), k: args.k ?? 5, ctx: `ablate:${args.query}` },
        { halfLifeNegHours: opts.moodHalfLifeHours, ...(opts.mood ?? {}) },
      );
      const lines = [
        `基准答案：${out.base.join(',') || '(空)'}`,
        out.loadBearing.length > 0
          ? `承重（删掉就变）：${out.loadBearing.map((r) => `${r.id} ${clip(r.text, 24)}`).join(' | ')}`
          : '承重：一个都没有 —— 这张图目前是装饰品，或者线索太泛。',
        out.decorative.length > 0
          ? `装饰（删掉不变）：${out.decorative.map((r) => r.id).join(', ')}`
          : '',
      ].filter(Boolean);
      return { ok: true, detail: lines.join('\n') };
    },
  });

  /* ── 桥候选：顿悟的离线预计算 ─────────────────────────────────── */
  register({
    name: 'starmap_bridges',
    description:
      '扫桥候选：找出「光晕极像、却没有直接边、图距 3–5 跳」的跨簇节点对——这是顿悟的来源（1–2 跳是常识，6 跳以上是巧合）。扫描本身不花 token，纯图算法。',
    parameters: {
      limit: { type: 'number', description: '最多几条，默认 5。' },
      keep: { type: 'boolean', description: '是否写进候选队列（写进去会出现在下次会话的「疙瘩」提示里），默认 true。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, args.view);
      if (graph.nodes.length < 3) return { ok: true, detail: '图太小，还扫不出桥（至少要几个不同簇）。' };
      assignClusters(graph);
      const limit = Math.max(1, Math.min(20, args.limit ?? 5));
      const found = findBridges(graph, { maxBridges: limit });
      if (args.keep !== false && found.bridges.length > 0) recordBridges(graph, found.bridges);
      commitGraph(home, graph, sessionId ?? 'anon');

      if (found.bridges.length === 0) {
        return {
          ok: true,
          detail: `扫了 ${found.scanned} 个候选，没有够格的桥（阈值 ${found.threshold}）。同类的东西会直接连边，不会隔空相望。`,
        };
      }
      const rows = found.bridges.map(
        (row, i) => `${i + 1}. [${row.hops}跳 · 像${row.sim} · 分${row.score}] ${clip(row.aText, 22)} ↔ ${clip(row.bText, 22)}`,
      );
      return {
        ok: true,
        detail: [
          `扫出 ${found.bridges.length} 条桥（候选 ${found.scanned}，相似度阈值 ${found.threshold} 自动校准）`,
          ...rows,
          '两端同时被召回时才算「想通了」，否则一直挂着。',
        ].join('\n'),
      };
    },
  });

  /* ── 全图重连（导入后必做）──────────────────────────────────── */
  register({
    name: 'starmap_relink',
    description:
      '按新的边预算把整张图重连一遍。增量建边会让后来的节点挤不进满员的邻居，图越导越散——导入完必须跑一次。开销是 O(N²) 的相似度计算，纯本地不花 token。',
    parameters: {
      budget: { type: 'number', description: '每个节点保留几条边，默认用配置的 edgeBudget。' },
      clusterThreshold: { type: 'number', description: '聚簇阈值，作用在「主题+时段分」（0.6×词面 + 0.4×时间邻近）上，默认 0.40。注意：不是边强度 s —— 情绪相似度参与 s，用它聚簇会把整张图缝成一团。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, 'global');
      if (graph.nodes.length < 2) return { ok: true, detail: '节点太少，不用重连。' };
      const budget = Math.max(2, Math.min(16, args.budget ?? opts.edgeBudget));
      const clusterThreshold = Number.isFinite(args.clusterThreshold) ? args.clusterThreshold : opts.clusterThreshold;
      const before = {
        edges: graph.edges.length,
        clusters: new Set(graph.nodes.map((node) => node.cluster)).size,
      };
      const made = relinkAll(graph, { edgeBudget: budget, rebuildSkip: true });
      const clusters = assignClusters(graph, { clusterThreshold });
      const entropy = clusterEntropy(graph);
      const skips = linkSkipEdges(graph, { skipBudget: opts.skipBudget ?? 2 });
      commitGraph(home, graph, sessionId ?? 'anon');
      return {
        ok: true,
        detail: [
          `重连完成：边预算 ${budget} · 边 ${before.edges} → ${made.edges}`,
          `簇 ${before.clusters} → ${clusters} · 簇熵 ${entropy.toFixed(2)}`,
          `新增跳边 ${skips} 条`,
          '（簇熵才是「年龄」，簇数掉了说明事件真的连成一团了）',
        ].join('\n'),
      };
    },
  });

  /* ── 模型补色：给没有情绪向量的事件补上 v/a/d/t ───────────────── */
  register({
    name: 'starmap_reglow',
    description:
      '给「没有情绪向量」的事件补上模型判读的四维情绪（v/a/d/t），然后重算校准快照并重连边。只加颜色：不动文本、不动权重、不删节点、不重切事件。',
    parameters: {
      cwd: { type: 'string', description: '工作区路径。' },
      batch: { type: 'number', description: '每次模型调用塞几条事件，默认 12（4–24）。' },
      limit: { type: 'number', description: '最多补多少条，默认全部。' },
      force: { type: 'boolean', description: '连已有情绪值的节点也重算。' },
      dryRun: { type: 'boolean', description: '只报告待补条数，不调模型、不写盘。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, 'global');
      const force = Boolean(args.force);
      const batch = Math.max(4, Math.min(24, Math.trunc(args.batch ?? 12)));
      const pending = graph.nodes.filter((node) => {
        if (force) return true;
        // 新写入的节点可能有情绪、但没有置信度（切分路径只给 v/a/d/t）：
        // 这类要补，否则 spread 永远是默认值。
        if (!Number.isFinite(node?.glow?.conf)) return true;
        // 已经问过模型、结果就是「中性 0」的，不要再花钱重问
        if (node?.glow?.asked) return false;
        const raw = Array.isArray(node?.glow?.raw) ? node.glow.raw : [];
        return !raw.some((v) => Math.abs(Number(v) || 0) > 1e-9);
      });
      if (pending.length === 0) {
        return { ok: true, detail: `所有 ${graph.nodes.length} 条事件都已有情绪向量，不用补。` };
      }
      const plannedCalls = Math.ceil(pending.length / batch);
      if (args.dryRun) {
        return {
          ok: true,
          detail: `待补 ${pending.length} / ${graph.nodes.length} 条；batch=${batch}，预计 ${plannedCalls} 次模型调用（dryRun，没动任何东西）。`,
        };
      }

      // 宿主/测试可以塞 ctx.__starmapModel 覆盖真实模型调用
      const callModel = typeof ctx?.__starmapModel === 'function' ? ctx.__starmapModel : askModel;
      const limit = Math.max(1, Math.min(pending.length, Math.trunc(args.limit ?? pending.length)));
      const queue = pending.slice(0, limit);
      let done = 0;
      let failed = 0;
      let used = 0;
      let lastReason = '';

      for (let at = 0; at < queue.length; at += batch) {
        const chunk = queue.slice(at, at + batch);
        const payload = chunk.map((node, i) => ({ i, text: clip(String(node.text ?? ''), 220) }));
        used += 1;
        let answer;
        try {
          answer = await callModel(ctx, {
            system: GLOW_SYSTEM,
            user: JSON.stringify(payload),
            temperature: 0.1,
            timeoutMs: opts.segmentTimeoutMs,
          });
        } catch (error) {
          answer = { ok: false, reason: String(error?.message ?? error) };
        }
        if (!answer || !answer.ok) {
          failed += chunk.length;
          lastReason = (answer && answer.reason) || 'unknown';
          continue;
        }
        const rows = parseGlowBatch(answer.text, chunk.length);
        if (!rows) {
          failed += chunk.length;
          lastReason = 'unparsable';
          continue;
        }
        chunk.forEach((node, i) => {
          const row = rows[i];
          if (!row) {
            failed += 1;
            return;
          }
          if (!node.glow || typeof node.glow !== 'object') {
            node.glow = { raw: [0, 0, 0, 0], spread: 0.35, z: [0, 0, 0, 0] };
          }
          // 前四维是情绪；第五维是模型置信度，决定这条记忆「有多算数」。
          const conf = Number.isFinite(Number(row[4])) ? Math.max(0, Math.min(1, Number(row[4]))) : 0.5;
          node.glow.raw = row.slice(0, 4).map((v) => Math.max(-1, Math.min(1, v)));
          node.glow.conf = conf;
          node.glow.spread = spreadFromConf(conf);
          // 中性也是结论：打上「问过了」，免得每轮都去重问同一批流水账
          node.glow.asked = true;
          done += 1;
        });
      }

      if (done === 0) {
        return {
          ok: false,
          detail: `一条都没补上（${used} 次调用，失败 ${failed}${lastReason ? `，最后原因：${lastReason}` : ''}）。图没动。`,
        };
      }

      // raw 整体变了 → 旧 z 与旧边强度一起失效，重算校准后立刻重连
      const cal = calibrateGraph(graph);
      const relinked = relinkAll(graph, { edgeBudget: Math.max(2, Math.min(16, opts.edgeBudget)), rebuildSkip: true });
      const clusters = assignClusters(graph, { clusterThreshold: opts.clusterThreshold });
      const skips = linkSkipEdges(graph, { skipBudget: opts.skipBudget ?? 2 });
      commitGraph(home, graph, sessionId ?? 'anon');
      return {
        ok: true,
        detail: [
          `补色完成：${done} 条（${used} 次调用，失败 ${failed}${lastReason ? ` · ${lastReason}` : ''}）`,
          `校准重算：μ=[${cal.mu.map((v) => v.toFixed(2)).join(', ')}] σ=[${cal.sd.map((v) => v.toFixed(2)).join(', ')}] · revision ${cal.revision}`,
          `重连：边 ${relinked.edges} · 簇 ${clusters} · 跳边 ${skips}`,
          '（现在颜色能读了：冷蓝=负效价，暖橙=正效价）',
        ].join('\n'),
      };
    },
  });

  /* ── 补关键实体（实体消解的原料）────────────────────────────────── */
  register({
    name: 'starmap_keys',
    description:
      '给事件补关键实体（entity keys）：模型从事件文本抽 1–5 个名词短语写进 node.keys。只加 keys——不动文本、不动情绪、不重切事件、不加边。老节点没带 keys 时用它回填。',
    parameters: {
      cwd: { type: 'string', description: '工作区路径。' },
      batch: { type: 'number', description: '每次模型调用塞几条事件，默认 24（8–32）。' },
      limit: { type: 'number', description: '最多补多少条，默认全部。' },
      force: { type: 'boolean', description: '连已有 keys 的节点也重抽。' },
      dryRun: { type: 'boolean', description: '只报告待补条数，不调模型、不写盘。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, 'global');
      const force = Boolean(args.force);
      const batch = Math.max(8, Math.min(32, Math.trunc(args.batch ?? 24)));
      const pending = graph.nodes.filter((node) => {
        if (force) return true;
        // 抽过就算数：模型明确说「没有实体」也是结论，别再花钱重问
        if (Number.isFinite(node.keysAt)) return false;
        return !Array.isArray(node.keys) || node.keys.length === 0;
      });
      if (pending.length === 0) {
        return { ok: true, detail: `所有 ${graph.nodes.length} 条事件都有关键实体，不用补。` };
      }
      const plannedCalls = Math.ceil(pending.length / batch);
      if (args.dryRun) {
        return {
          ok: true,
          detail: `待补 ${pending.length} / ${graph.nodes.length} 条；batch=${batch}，预计 ${plannedCalls} 次模型调用（dryRun，没动任何东西）。`,
        };
      }

      const callModel = typeof ctx?.__starmapModel === 'function' ? ctx.__starmapModel : askModel;
      const limit = Math.max(1, Math.min(pending.length, Math.trunc(args.limit ?? pending.length)));
      const queue = pending.slice(0, limit);
      let done = 0;
      let failed = 0;
      let used = 0;
      let lastReason = '';

      for (let at = 0; at < queue.length; at += batch) {
        const chunk = queue.slice(at, at + batch);
        const payload = chunk.map((node, i) => ({ i, text: clip(String(node.text ?? ''), 220) }));
        used += 1;
        let answer;
        try {
          answer = await callModel(ctx, {
            system: KEYS_SYSTEM,
            user: JSON.stringify(payload),
            temperature: 0.1,
            timeoutMs: opts.segmentTimeoutMs,
          });
        } catch (error) {
          answer = { ok: false, reason: String(error?.message ?? error) };
        }
        if (!answer || !answer.ok) {
          failed += chunk.length;
          lastReason = (answer && answer.reason) || 'unknown';
          continue;
        }
        const rows = parseKeysBatch(answer.text, chunk.length);
        if (!rows) {
          failed += chunk.length;
          lastReason = 'unparsable';
          continue;
        }
        chunk.forEach((node, i) => {
          const row = rows[i];
          if (!row) {
            failed += 1;
            return;
          }
          // 抽到空数组也算结论：标一个 keysAt 免得每次都要重问（force 才会重抽）
          node.keys = row;
          node.keysAt = Date.now();
          done += 1;
        });
      }

      if (done === 0) {
        return {
          ok: false,
          detail: `一条实体都没抽到（${used} 次调用，失败 ${failed}${lastReason ? `，最后原因：${lastReason}` : ''}）。图没动。`,
        };
      }

      commitGraph(home, graph, sessionId ?? 'anon');
      return {
        ok: true,
        detail: [
          `抽实体完成：${done} 条（${used} 次调用，失败 ${failed}${lastReason ? ` · ${lastReason}` : ''}）`,
          `覆盖：${graph.nodes.filter((node) => Array.isArray(node.keys) && node.keys.length > 0).length} / ${graph.nodes.length} 条有关键实体`,
        ].join('\n'),
      };
    },
  });

  /**
   * 实体消解（两阶段）：先按向量建库，再回写 node.entities。
   * 工具和写入钩子共用同一条路径；只处理「还没有 entities」的节点（force 可重做）。
   */
  const resolvePendingEntities = async (runCtx, { home, graph, sessionId, limit = null, force = false, batch = 16, dryRun = false }) => {
    const store = loadEntities(home);

    // 只收「像实体」的提及：单字符、纯数值、纯版本号是抽取噪声，不该进实体库
    const usableMention = (raw) => {
      const text = String(raw ?? '').trim();
      if (text.length < 2) return false;
      if (/^[\d.\s]+$/.test(text)) return false;
      if (/^v?\d+(\.\d+)*(?:[-+][\w.]+)?$/i.test(text)) return false;
      if (/^[\d.\-_+]+$/.test(text)) return false;
      return true;
    };

    const targets = graph.nodes.filter(
      (node) =>
        (force === true || !Array.isArray(node.entities) || node.entities.length === 0) &&
        Array.isArray(node.keys) &&
        node.keys.length > 0,
    );
    const cap = Math.max(1, Math.min(targets.length, Math.trunc(limit ?? targets.length)));
    const queue = targets.slice(0, cap);
    const mentionSet = new Set();
    for (const node of queue) for (const key of node.keys) if (usableMention(key)) mentionSet.add(String(key).trim());
    const mentions = [...mentionSet];
    if (mentions.length === 0) {
      return { ok: true, detail: `没有待消解的实体（节点 ${queue.length} 个，可用的提及为 0）。` };
    }

    if (dryRun) {
      return {
        ok: true,
        detail: `待消解：${queue.length} 个节点 / ${mentions.length} 个唯一提及；实体库现有 ${storeStats(store).entities} 个（dryRun，没动任何东西）。`,
      };
    }

    // 1) 批量向量：一次算够，别每个节点重新调 embedding
    const cfg = embedConfig(opts);
    const vecOf = new Map();
    const notes = [];
    if (cfg.enabled) {
      for (let at = 0; at < mentions.length; at += 32) {
        const chunk = mentions.slice(at, at + 32);
        try {
          const vecs = await embedTexts({ ...cfg, timeoutMs: 60000 }, chunk);
          chunk.forEach((mention, i) => {
            const vec = vecs[i];
            if (Array.isArray(vec) && vec.length > 0) vecOf.set(mention, vec);
          });
        } catch (error) {
          notes.push(`向量批次失败：${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
    } else {
      notes.push('embed 未启用：只按别名匹配，新提及建库但不参与向量检索');
    }

    // 2) 阶段一：按向量建库（别名命中 → 高置信挂接 → 低置信新建 → 中间带攒批）
    const thresholds = { autoLink: 0.95, newEntity: 0.78, margin: 0.02, batch: Math.max(4, Math.min(32, Math.trunc(batch ?? 16))) };
    const middle = [];
    let linked = 0;
    let created = 0;
    for (const mention of mentions) {
      const known = findByName(store, mention);
      if (known) {
        // 别名命中：只补别名，不重复计数（节点挂接在阶段二统一做）
        linkMention(store, { entityId: known.id, alias: mention, nodeId: null });
        linked += 1;
        continue;
      }
      const vec = vecOf.get(mention);
      if (!vec) {
        // 没有向量（embed 未启用/失败）也要建库：别名表是纯文本的，先能用起来
        addEntity(store, { name: mention, aliases: [mention], nodeId: null });
        created += 1;
        continue;
      }
      const hits = entitySearch(store, vec, 8);
      const top1 = hits[0] ?? null;
      const top2 = hits[1] ?? null;
      const gap = top2 ? top1.cos - top2.cos : Infinity;
      if (!top1 || top1.cos < thresholds.newEntity) {
        addEntity(store, { name: mention, aliases: [mention], vec, nodeId: null });
        created += 1;
        continue;
      }
      if (top1.cos >= thresholds.autoLink && gap >= thresholds.margin) {
        linkMention(store, { entityId: top1.id, alias: mention, nodeId: null });
        linked += 1;
        continue;
      }
      middle.push({ mention, vec, hits });
    }

    // 3) 阶段一（中间带）：批量问模型
    let llmCalls = 0;
    let llmLinked = 0;
    let llmCreated = 0;
    for (let at = 0; at < middle.length; at += thresholds.batch) {
      const chunk = middle.slice(at, at + thresholds.batch);
      const items = chunk.map((row, i) => ({
        i,
        mention: row.mention,
        context: '',
        candidates: row.hits.map((hit) => {
          const entity = store.entities?.[hit.id];
          const nodeIds = Array.isArray(entity?.nodeIds) ? entity.nodeIds : [];
          return {
            id: hit.id,
            name: entity?.name ?? '',
            aliases: entity?.aliases ?? [],
            count: entity?.count ?? 0,
            // 图结构辅助：候选实体关联的节点越多，越可能被提及过；只作参考，不单独定论
            overlap: Math.min(1, nodeIds.length / 20),
          };
        }),
      }));
      let verdict = null;
      try {
        verdict = await judgeBatch(runCtx, { items, store, opts: { batch: thresholds.batch } });
      } catch {
        verdict = null;
      }
      llmCalls += 1;
      if (!verdict) {
        // 整批失败：这些提及先不建，留给下一轮（宁可漏，不许错切）
        continue;
      }
      for (const row of verdict.items) {
        const src = chunk[row.i];
        if (!src) continue;
        if (typeof row.entityId === 'string' && store.entities?.[row.entityId]) {
          linkMention(store, { entityId: row.entityId, alias: src.mention, nodeId: null });
          llmLinked += 1;
        } else {
          addEntity(store, { name: src.mention, aliases: [src.mention], vec: src.vec, type: row.type ?? null, nodeId: null });
          llmCreated += 1;
        }
      }
    }

    // 4) 阶段二：把每个节点的提及挂到实体上（nodeIds 去重，不重复计数）
    let attached = 0;
    for (const node of queue) {
      const ids = [];
      for (const key of node.keys ?? []) {
        if (!usableMention(key)) continue;
        const hit = findByName(store, String(key).trim());
        if (!hit) continue;
        ids.push(hit.id);
        if (!Array.isArray(hit.nodeIds)) hit.nodeIds = [];
        if (!hit.nodeIds.includes(node.id)) hit.nodeIds.push(node.id);
      }
      if (ids.length > 0) {
        node.entities = [...new Set(ids)];
        attached += 1;
      }
    }

    saveEntities(home, store);
    commitGraph(home, graph, sessionId ?? 'anon');

    const s = storeStats(store);
    return {
      ok: true,
      detail: [
        `实体消解完成：提及 ${mentions.length} 个 → 实体库 ${s.entities} 个（新建 ${created + llmCreated} · 挂接 ${linked + llmLinked}）`,
        `LLM 裁决：${llmCalls} 批 · 中间带 ${middle.length} 条`,
        `节点挂接：${attached} / ${queue.length}`,
        notes.length > 0 ? `注意：${notes.join('；')}` : '无降级',
      ].filter(Boolean).join('\n'),
    };
  };


  /* ── 实体库：建库 / 挂接 / 合并（实体消解 P0）──────────────────── */
  register({
    name: 'starmap_entities',
    description:
      '实体库管理：status 看统计；resolve 把事件的关键实体消解成实体（两阶段：先按向量建库，再回写 node.entities；只有中间带才花 token）；merge 合并两个实体；reset 清库。固定 95% 高置信、78% 以下新建，中间带问模型。',
    parameters: {
      action: { type: 'string', description: 'status（默认）| resolve | merge | reset | list。' },
      cwd: { type: 'string', description: '工作区路径。' },
      limit: { type: 'number', description: 'resolve 时最多处理多少个事件节点，默认全部。' },
      force: { type: 'boolean', description: 'resolve 时连已有 entities 的节点也重做。' },
      dryRun: { type: 'boolean', description: '只报告，不写盘、不调模型。' },
      from: { type: 'string', description: 'merge：被并入的实体 id。' },
      into: { type: 'string', description: 'merge：保留的实体 id。' },
      batch: { type: 'number', description: 'LLM 裁决批量，默认 16（4–32）。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, 'global');
      const action = String(args.action ?? 'status');
      const store = loadEntities(home);
      const dir = args.cwd ? resolveCwd(args.cwd, opts, null) : null;

      // 只收「像实体」的提及：单字符、纯数值、纯版本号是抽取噪声，不该进实体库
      const usableMention = (raw) => {
        const text = String(raw ?? '').trim();
        if (text.length < 2) return false;
        if (/^[\d.\s]+$/.test(text)) return false;
        if (/^v?\d+(\.\d+)*(?:[-+][\w.]+)?$/i.test(text)) return false; // 0.2.1-rc.2 / v1.2.3
        if (/^[\d.\-_+]+$/.test(text)) return false;
        return true;
      };

      if (action === 'status' || action === 'list') {
        const s = storeStats(store);
        const nodes = graph.nodes;
        const withKeys = nodes.filter((node) => Array.isArray(node.keys) && node.keys.length > 0).length;
        const withEntities = nodes.filter((node) => Array.isArray(node.entities) && node.entities.length > 0).length;
        if (action === 'list') {
          const rows = Object.values(store.entities)
            .sort((a, b) => Number(b.count ?? 0) - Number(a.count ?? 0))
            .slice(0, 30)
            .map((e) => `${e.id} · ${e.name} · x${e.count ?? 0} · ${(e.aliases ?? []).slice(0, 3).join('/')}`);
          return { ok: true, detail: [`实体 ${s.entities} 个 / 别名 ${s.aliases} 条 / 带向量 ${s.withVec}`, ...rows].join('\n') };
        }
        return {
          ok: true,
          detail: [
            `实体 ${s.entities} 个 · 别名 ${s.aliases} 条 · 带向量 ${s.withVec} · dim ${s.dim}`,
            `节点：有关键实体 ${withKeys} / ${nodes.length}，已挂实体 ${withEntities} / ${nodes.length}`,
            s.entities === 0 ? '实体库还空着：跑 starmap_entities action=resolve 建库。' : '用 action=list 看出现最多的实体。',
          ].join('\n'),
        };
      }

      if (action === 'reset') {
        if (args.dryRun) {
          return { ok: true, detail: `会清空实体库（${storeStats(store).entities} 个实体）并抹掉节点的 entities 字段；dryRun 未写盘。` };
        }
        saveEntities(home, emptyStore());
        let cleared = 0;
        for (const node of graph.nodes) {
          if (Array.isArray(node.entities) && node.entities.length > 0) {
            delete node.entities;
            cleared += 1;
          }
        }
        commitGraph(home, graph, sessionId ?? 'anon');
        return { ok: true, detail: `实体库已清空；${cleared} 个节点的 entities 已抹掉。` };
      }

      if (action === 'merge') {
        const fromId = String(args.from ?? '');
        const intoId = String(args.into ?? '');
        if (!store.entities[fromId] || !store.entities[intoId]) {
          return { ok: false, detail: 'merge 需要 from 和 into 两个都在实体库里。' };
        }
        const from = store.entities[fromId];
        const into = store.entities[intoId];
        const aliases = new Set([...(into.aliases ?? []), from.name, ...(from.aliases ?? [])]);
        into.aliases = [...aliases].filter(Boolean);
        into.nodeIds = [...new Set([...(into.nodeIds ?? []), ...(from.nodeIds ?? [])])];
        into.count = Number(into.count ?? 0) + Number(from.count ?? 0);
        into.firstSeen = Math.min(Number(into.firstSeen ?? Infinity), Number(from.firstSeen ?? Infinity));
        into.lastSeen = Math.max(Number(into.lastSeen ?? 0), Number(from.lastSeen ?? 0));
        into.updatedAt = Date.now();
        for (const key of Object.keys(store.aliasIndex)) {
          if (store.aliasIndex[key] === fromId) store.aliasIndex[key] = intoId;
        }
        delete store.entities[fromId];
        for (const node of graph.nodes) {
          if (Array.isArray(node.entities)) {
            node.entities = [...new Set(node.entities.map((id) => (id === fromId ? intoId : id)))];
          }
        }
        saveEntities(home, store);
        commitGraph(home, graph, sessionId ?? 'anon');
        return { ok: true, detail: `${fromId} 已并入 ${intoId}（${into.name}）；别名 ${into.aliases.length} 条，节点 ${into.nodeIds.length} 个。` };
      }

      if (action !== 'resolve') {
        return { ok: false, detail: `未知 action「${action}」：status | resolve | merge | reset | list。` };
      }

      /* ── resolve：两阶段建库 + 回写 ─────────────────────────── */
      return resolvePendingEntities(ctx, {
        home,
        graph,
        sessionId,
        limit: args.limit ?? null,
        force: args.force === true,
        batch: args.batch,
        dryRun: args.dryRun === true,
      });
    },
  });

  /* ── 批量导入历史会话 ─────────────────────────────────────────── */
  register({
    name: 'starmap_import',
    description:
      '把历史会话批量导入星图：默认本工作区；allWorkspaces=true 导全机所有工作区；workspace=绝对路径导指定工作区；session=会话 id 只导一场。默认模型切分（失败不写、下轮重试）；每轮最多导 maxSessionsPerRun 场。已入图/已归档/子 agent/微信无头会话会被跳过。',
    parameters: {
      limit: { type: 'number', description: '最多导入多少场会话，默认 100（上限 400）。' },
      mode: { type: 'string', description: 'model（默认）| local（仅调试，不花 token）。' },
      maxSessions: { type: 'number', description: '本轮实际导入几场，默认取配置 maxSessionsPerRun=3。' },
      maxChars: { type: 'number', description: '每场会话最多取多少字，默认 4000。' },
      dryRun: { type: 'boolean', description: '只报告会导入什么，不写盘。' },
      cwd: { type: 'string', description: '当前工作区路径（缺省用调用方会话）。' },
      workspace: { type: 'string', description: '指定工作区绝对路径（与 cwd 二选一）。' },
      session: { type: 'string', description: '只导入这一场会话。' },
      allWorkspaces: { type: 'boolean', description: 'true=导全机所有工作区的未归档会话。' },
    },
    output: SIMPLE,
    async execute(args) {
      const ambient = toolContext.getStore();
      const baseCwd = resolveCwd(args.cwd, opts, ambient?.cwd ?? activeCwd);
      const qualified = args.workspace
        ? resolveCwd(args.workspace, opts, ambient?.cwd ?? activeCwd ?? opts.workspaceRoot)
        : baseCwd;
      if (!qualified && args.allWorkspaces !== true) {
        return { ok: false, detail: '没有可信的工作区路径：请传 workspace/cwd 绝对路径，或设置 workspaceRoot。' };
      }
      const result = await importSessions(ctx, opts, {
        workspacePath: args.workspace ? qualified : (args.allWorkspaces === true ? null : qualified),
        allWorkspaces: args.allWorkspaces === true,
        sessionId: args.session ?? null,
        baseCwd: qualified,
        mode: args.mode,
        maxChars: args.maxChars,
        maxSessions: args.maxSessions,
        limit: args.limit,
        dryRun: args.dryRun === true,
        journalSessionId: ambient?.sessionId ?? activeSessionId ?? 'anon',
      });
      return { ok: result.ok !== false, detail: result.detail };
    },
  });

  /* ── 整段吸收：模型切分（文本+图像），失败不写 ─────────────────── */
  register({
    name: 'starmap_absorb',
    description:
      '把一段材料（文本，可选附图）切成事件并写入星图。默认走模型切分：图和文一起交给模型，一次返回事件边界、每段情绪与关键实体；模型不可用时**不写图**，稍后重试（local 仅调试用）。切分之后按六维打分决定写入分量。',
    parameters: {
      text: { type: 'string', description: '要吸收的整段文本（可留空，只图也行）。' },
      images: { type: 'array', items: { type: 'string' }, description: '附图路径列表（png/jpeg/webp/gif）。' },
      mode: { type: 'string', description: 'model（默认）| local；local 强制用本地预测-误差切分（仅调试）。' },
      ctx: { type: 'string', description: '情境标签。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, workspaceId, workspacePath, sessionId } = open(args.cwd, 'global');
      const lexicon = loadLexicon(home) ?? undefined;

      const admitted = await admitImages(ctx, args.images);
      const cut = await segmentContent(ctx, {
        text: String(args.text ?? ''),
        images: admitted.refs,
        mode: args.mode,
        timeoutMs: opts.segmentTimeoutMs,
      });
      if (cut.events.length === 0) {
        return {
          ok: false,
          detail:
            cut.mode === 'failed'
              ? `模型切分不可用（${cut.reason ?? 'unknown'}），本次不写图；模型恢复后重试即可（不会回退本地切分）。`
              : `切出来 0 个事件（${cut.mode}）。${cut.note ?? ''}`,
        };
      }

      // 切分之后才打分：只读事件，不改 text/raw/spread
      const eventsWithSpeaker = cut.events.map((event) => ({
        ...event,
        speaker: alignSpeaker(event.text, []),
      }));
      let gated = null;
      try {
        gated = await scoreEvents(ctx, graph, eventsWithSpeaker, {
          mode: opts.score,
          timeoutMs: opts.scoreTimeoutMs,
        });
      } catch {
        gated = null;
      }
      const scoredItems =
        gated?.items ?? eventsWithSpeaker.map((event) => ({ event, score: localScore(graph, event) }));

      const base = Date.now() - cut.events.length * 60000;
      let merged = 0;
      let dropped = 0;
      const created = [];
      const touched = [];
      scoredItems.forEach((row, i) => {
        const { event, score } = row;
        if (score.action === 'drop') {
          dropped += 1;
          return;
        }
        const ts = Number.isFinite(event.ts) ? event.ts : base + i * 60000;
        const raw = Array.isArray(event.raw) ? event.raw : glowOf(event.text, lexicon).raw;
        const spread = Number.isFinite(event.spread) ? event.spread : (Array.isArray(event.raw) ? 0.25 : glowOf(event.text, lexicon).spread);
        const out = addNode(
          graph,
          {
            text: event.text,
            ts,
            ctx: args.ctx ?? '',
            raw,
            spread,
            w0: score.w0,
            silent: score.silent,
            salience: score.sal,
            speaker: event.speaker ?? null,
            segMode: cut.mode,
            keys: event.keys,
            scope: { w: workspaceId, wp: workspacePath, ...(sessionId ? { s: sessionId } : {}) },
          },
          graphOpts(opts),
        );
        out.node.channels = event.channels ?? ['text'];
        // keys 已由 addNode 统一落库（含合并并集），这里不再手动覆盖
        observeMood(graph, raw, ts);
        if (out.merged) merged += 1;
        else created.push(out.node.id);
        touched.push(out.node);
      });
      assignClusters(graph);
      commitGraph(home, graph, sessionId ?? 'anon');

      // 流式增量：新节点立刻消解实体（失败不阻断这次写入）
      if (opts.entityResolve !== false) {
        try {
          await resolvePendingEntities(ctx, { home, graph, sessionId: sessionId ?? 'anon', limit: 40 });
        } catch {
          /* 实体消解失败不影响写入 */
        }
      }
      const embedNote = await embedNewNodes(home, graph, opts, touched);

      const lines = [
        `切分方式：${cut.mode === 'model' ? '模型（文本+图像）' : '本地预测-误差'}${cut.note ? ` · ${cut.note}` : ''} · 打分 ${gated?.mode ?? 'local'}`,
        `吸收 ${cut.events.length - dropped} 个事件：新建 ${created.length}，并入 ${merged}${dropped > 0 ? `，丢弃 ${dropped}` : ''}`,
      ];
      if (cut.mode === 'model') {
        const src = cut.model ? `${cut.model.provider}/${cut.model.model}` : '模型未知';
        const u = cut.usage;
        if (!u || u.reported !== true) lines.push(`模型成本：调用 ${u?.calls ?? 1} 次 · 宿主未返回 usage（${src}）`);
        else lines.push(`模型成本：调用 ${u.calls} 次 · 输入 ${u.input} / 输出 ${u.output} tokens（合计 ${u.total}）· ${src}`);
      }
      if (admitted.note) lines.push(`图像：${admitted.note}`);
      if (embedNote) lines.push(embedNote);
      lines.push(`现在的图：${graph.nodes.length} 个事件 / ${graph.edges.length} 条关联 / 簇熵 ${clusterEntropy(graph).toFixed(2)}`);
      return { ok: true, detail: lines.join('\n') };
    },
  });

  /* ── 展开归档：可逆的那一步 ───────────────────────────────────── */
  register({
    name: 'starmap_expand',
    description: '展开一颗归档摘要星：把 children 里的原节点放回召回候选。归档只标 archived、不删原文，所以这是可逆操作。',
    parameters: {
      id: { type: 'string', required: true, description: '摘要星节点 id。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const { home, graph, sessionId } = open(args.cwd, 'global');
      const out = expandArchive(graph, String(args.id ?? ''));
      if (!out.ok) return { ok: false, detail: out.note ?? '这颗星没有 children，无法展开。' };
      assignClusters(graph);
      commitGraph(home, graph, sessionId ?? 'anon');
      const list = out.children.slice(0, 10).join('、');
      return {
        ok: true,
        detail: `已展开 ${out.restored} 个节点，回到召回候选：${list}${out.children.length > 10 ? ' …' : ''}`,
      };
    },
  });

  /* ── 可视化 ───────────────────────────────────────────────────── */
  register({
    name: 'starmap_viz',
    description:
      '把星图导出成一个自包含的 HTML（双击就开）：光晕颜色=情绪、亮度=权重、晕大=记得糊、连线=关联。view=global/workspace/session；workspace 指定工作区路径；session 指定会话 id。',
    parameters: {
      cwd: { type: 'string', description: '工作区路径。' },
      view: { type: 'string', description: 'global（默认）| workspace | session。' },
      workspace: { type: 'string', description: '指定工作区绝对路径（view=workspace 时）。' },
      session: { type: 'string', description: '指定会话 id（view=session 时）。' },
    },
    output: SIMPLE,
    async execute(args) {
      let viewName = args.view === 'workspace' || args.view === 'session' ? args.view : 'global';
      if (args.session) viewName = 'session';
      else if (args.workspace && viewName === 'global') viewName = 'workspace';

      const base = open(args.workspace ?? args.cwd, 'global');
      if (viewName === 'session' && !args.session) {
        return { ok: false, detail: 'view=session 时必须给 session=<会话 id>。' };
      }

      let sessionCwds = null;
      if (viewName === 'workspace' || viewName === 'session') {
        try {
          const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : null;
          const rows = query && typeof query.listSessions === 'function' ? (await query.listSessions()) ?? [] : [];
          sessionCwds = new Map();
          for (const row of rows) {
            const header = row?.header ?? row?.session ?? {};
            const id = row?.id ?? header.id;
            if (id && typeof header.cwd === 'string') sessionCwds.set(id, header.cwd);
          }
        } catch {
          sessionCwds = null;
        }
      }

      const graph = filterView(base.graph, viewName, {
        workspaceId: base.workspaceId,
        workspacePath: base.workspacePath,
        sessionId: args.session ?? base.sessionId,
        sessionCwds,
        legacyBasenameFallback: true,
      });
      if (graph.nodes.length === 0) return { ok: false, detail: '这个视图里没有东西可画。' };

      const suffix =
        viewName === 'workspace'
          ? `-workspace-${String(base.workspaceId ?? 'x').replace(/[^\w.-]+/g, '-')}`
          : viewName === 'session'
            ? `-session-${String(args.session ?? '').slice(-8).replace(/[^\w.-]+/g, '-')}`
            : '';
      const file = `${base.home}/starmap${suffix}.html`;
      const { writeFileSync } = await import('node:fs');
      const title =
        viewName === 'workspace'
          ? `记忆星图 · ${base.workspaceId}`
          : viewName === 'session'
            ? `记忆星图 · 会话 ${String(args.session ?? '').slice(-8)}`
            : '记忆星图';
      writeFileSync(file, renderHtml(graph, { title, decay: { d: opts.decay, tau: opts.tau } }), 'utf8');
      return {
        ok: true,
        detail:
          `已导出：${file}（${viewName} · ${graph.nodes.length} 事件）\n` +
          '双击打开（自包含，不联网）。拖拽旋转 · 滚轮推进 · 右键平移 · 双击飞过去；' +
          '点星看细节，再点一颗看最短路径；H 纯净 · S 存图 · 空格自转 · 1/2/3 切视图。',
      };
    },
  });
  /* ── 自动导入的开关、手动入口、清历史遗留 ─────────────────────── */
  register({
    name: 'starmap_autoimport',
    description:
      '自动导入的开关与手动入口：status 看开关/去重表/累计 token；on/off 改开关；trigger 改触发方式（turn 每轮 | dispose 退出 | both | manual）；now 立刻把当前会话导一次；forget 按文本正则删节点（先备份，dryRun 可预览）。默认关。',
    parameters: {
      action: { type: 'string', description: 'status（默认）| on | off | trigger | now | forget。' },
      trigger: { type: 'string', description: 'action=trigger 时生效：turn | dispose | both | manual。' },
      pattern: { type: 'string', description: 'action=forget 时的文本正则（不区分大小写）；给了 ctx 时可省略。' },
      ctx: { type: 'string', description: 'action=forget 时按 ctx 精确匹配（比如清掉某次探针）。' },
      dryRun: { type: 'boolean', description: 'action=forget 时只报告会删多少，不写盘。' },
      cwd: { type: 'string', description: '工作区路径。' },
    },
    output: SIMPLE,
    async execute(args) {
      const ambient = toolContext.getStore();
      const base = resolveCwd(args.cwd, opts, ambient?.cwd ?? activeCwd) ?? args.cwd ?? '';
      const home = homeOf(base, opts);
      const action = typeof args.action === 'string' && args.action.length > 0 ? args.action : 'status';
      const state = loadState(home);

      if (action === 'on' || action === 'off') {
        state.enabled = action === 'on';
        saveState(home, state);
        return {
          ok: true,
          detail: `自动导入已${state.enabled ? '开启' : '关闭'}（trigger=${state.trigger ?? DEFAULT_AUTO.trigger}）。`,
        };
      }

      if (action === 'trigger') {
        const next = String(args.trigger ?? '').trim();
        if (!['turn', 'dispose', 'both', 'manual'].includes(next)) {
          return { ok: false, detail: 'trigger 只能是 turn | dispose | both | manual。' };
        }
        state.trigger = next;
        saveState(home, state);
        return { ok: true, detail: `触发方式已改为 ${next}。` };
      }

      if (action === 'now') {
        const ambient = toolContext.getStore();
        const current = ambient?.sessionId
          ? {
              agent: {
                session: {
                  id: ambient.sessionId,
                  header: { cwd: ambient.cwd, delegationDepth: 0 },
                },
              },
            }
          : null;
        return runSessionImport(ctx, opts, 'manual', current);
      }

      if (action === 'forget') {
        const pattern = String(args.pattern ?? '').trim();
        const onlyCtx = typeof args.ctx === 'string' && args.ctx.trim().length > 0 ? args.ctx.trim() : null;
        if (!onlyCtx && pattern.length < 2) {
          return { ok: false, detail: 'pattern 太短；也可以改用 ctx 精确指定要清哪批节点。' };
        }
        let re = null;
        if (pattern.length > 0) {
          try {
            re = new RegExp(pattern, 'i');
          } catch (error) {
            return { ok: false, detail: `正则无效：${error instanceof Error ? error.message : String(error)}` };
          }
        }
        const { graph, sessionId } = open(args.cwd, 'global');
        const hit = graph.nodes.filter(
          (node) => (onlyCtx === null || String(node.ctx ?? '') === onlyCtx) && (re === null || re.test(String(node.text ?? ''))),
        );
        const scopeText = [onlyCtx ? `ctx=${onlyCtx}` : '', re ? `/${pattern}/` : ''].filter(Boolean).join(' + ');
        if (hit.length === 0) return { ok: true, detail: `没有节点命中 ${scopeText || '（空条件）'}。` };
        if (args.dryRun === true) {
          return {
            ok: true,
            detail: `会删 ${hit.length} 个节点（占 ${((hit.length / Math.max(1, graph.nodes.length)) * 100).toFixed(1)}%），试运行未写盘。\n示例：${clip(hit[0].text, 40)}`,
          };
        }
        const { writeFileSync } = await import('node:fs');
        writeFileSync(`${home}/graph.backup-forget-${Date.now()}.json`, JSON.stringify(graph), 'utf8');
        const ids = new Set(hit.map((node) => node.id));
        graph.nodes = graph.nodes.filter((node) => !ids.has(node.id));
        graph.edges = graph.edges.filter((edge) => !ids.has(edge.a) && !ids.has(edge.b));
        if (Array.isArray(graph.bridges)) {
          graph.bridges = graph.bridges.filter((row) => !ids.has(row.a) && !ids.has(row.b));
        }
        assignClusters(graph);
        commitGraph(home, graph, sessionId ?? 'anon');
        return {
          ok: true,
          detail: `已删除 ${hit.length} 个节点及其边（${scopeText}）；剩 ${graph.nodes.length} 节点 / ${graph.edges.length} 边。备份已存。`,
        };
      }

      return {
        ok: true,
        detail: [
          `自动导入：${state.enabled ? '开' : '关'} · 触发 ${state.trigger ?? DEFAULT_AUTO.trigger}`,
          `已导会话 ${Object.keys(state.imported).length} 场 · 拉黑 ${state.blocked.length} 场 · 跳过（太短/空）${(state.skipped ?? []).length} 场 · 待重试 ${(state.pending ?? []).length} 场`,
          `累计成本：${state.cost.calls} 次调用 · 输入 ${state.cost.input} / 输出 ${state.cost.output} tokens（合计 ${state.cost.total}）`,
          state.lastRun
            ? `最近一次：${new Date(state.lastRun.at).toLocaleString()} · ${state.lastRun.events} 事件 · ${state.lastRun.mode}`
            : '还没有跑过',
        ].join('\n'),
      };
    },
  });
}

export { emptyGraph };
