/**
 * 存储层：一个 JSON 就是整张星图。
 *
 * 三条硬规矩：
 * 1. 原子写：先写 .tmp 再 rename，断了也不会留下半个图。
 * 2. 损坏不致命：读不出来就把原文件改成 .bak，然后从空图继续。
 * 3. 校准快照随图一起存：`cal` 一旦冻结，新增节点不许悄悄改它，
 *    否则老的 z 和新 z 不同源，历史边全部失效。
 *
 * @module dsh-starmap/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendRecord, applyRecord, diff, fingerprint, readRecords } from './journal.js';

export const GRAPH_FILE = 'graph.json';
export const LEXICON_FILE = 'lexicon.json';

/** 上一次 loadGraph 时的指纹：commit 靠它算增量。工具是串行的，所以模块级够用。 */
let lastFingerprint = null;

/** 全局库位置：<DSH_HOME>/starmap。默认所有事件都进这里。 */
export function globalHome() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'starmap');
}

/**
 * 数据目录解析。
 * 默认是**全局库**（用户要求：插件默认对全局事件生效）；
 * 配置 `globalStore: false` 才回落到每个工作区各自的目录。
 */
export function homeOf(cwd, config = {}) {
  if (config.storeRoot) return resolve(config.storeRoot);
  if (config.globalStore === false && cwd) return resolve(cwd, config.home ?? '.dshstarmap');
  return globalHome();
}

export function graphPath(home) {
  return join(home, GRAPH_FILE);
}

/** 空图。cal 是「先验」不是「数据」：冷启动就有一组中性均值和尺度。 */
export function emptyGraph(now = Date.now()) {
  return {
    version: 1,
    createdAt: now,
    cal: {
      mu: [0, 0, 0, 0],
      sd: [0.45, 0.45, 0.45, 0.55],
      frozenAt: now,
      lexiconHash: '',
      revision: 1,
    },
    mood: {
      mu: [0, 0, 0, 0],
      mu0: [0, 0, 0, 0],
      updatedAt: now,
    },
    nodes: [],
    edges: [],
    counters: { seq: 0, recall: 0 },
  };
}

export function ensureHome(home) {
  if (!existsSync(home)) mkdirSync(home, { recursive: true });
  return home;
}

export function loadGraph(home) {
  ensureHome(home);
  const file = graphPath(home);
  if (!existsSync(file)) return { graph: emptyGraph(), recovered: false };

  try {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges) || !parsed.cal) {
      throw new Error('shape mismatch');
    }
    parsed.mood ??= { mu: [0, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: Date.now() };
    parsed.counters ??= { seq: parsed.nodes.length, recall: 0 };

    // 重放：视图之后别的会话追加的记录，也要并进来（不许谁写的都不丢）
    const records = readRecords(home, Number(parsed.journalAt ?? 0));
    for (const record of records) applyRecord(parsed, record);
    if (records.length > 0) parsed.journalAt = records[records.length - 1].at;

    lastFingerprint = fingerprint(parsed);
    return { graph: parsed, recovered: false, replayed: records.length };
  } catch (error) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${file}.${stamp}.bak`;
    try {
      renameSync(file, backup);
    } catch {
      /* 备份失败也不能挡住继续 */
    }
    return { graph: emptyGraph(), recovered: true, backup, error: String(error?.message ?? error) };
  }
}

export function saveGraph(home, graph) {
  ensureHome(home);
  const file = graphPath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(graph), 'utf8');
  renameSync(tmp, file);
  return file;
}

/**
 * 提交：先追加增量日志，再刷物化视图。
 *
 * 顺序很重要——日志在前，视图在后。中间断了最多是视图落后，
 * 下次 loadGraph 会把落后那部分重放回来；反过来就会丢变更。
 */
export function commitGraph(home, graph, sessionId = 'anon') {
  const at = Date.now();
  let appended = 0;
  try {
    const delta = diff(graph, lastFingerprint);
    if (delta.nodes.length > 0 || delta.edges.length > 0) {
      appended = appendRecord(home, sessionId, {
        v: 1,
        at,
        sid: sessionId ?? 'anon',
        nodes: delta.nodes,
        edges: delta.edges,
        moods: graph.moods,
        mood: graph.mood,
        bridges: graph.bridges,
      });
    }
  } catch {
    /* 日志写失败不能挡住视图落盘：数据还在，最多退化成旧行为 */
  }
  graph.journalAt = at;
  saveGraph(home, graph);
  lastFingerprint = fingerprint(graph);
  return { appended, at };
}

export function loadLexicon(home) {
  const file = join(home, LEXICON_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
