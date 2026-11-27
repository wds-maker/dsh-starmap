/**
 * 每会话 append-only 日志。
 *
 * 事实是日志，视图是缓存：
 *   events/<sessionId>.jsonl   每个会话只追加自己的变更，写永不加锁
 *   graph.json                 物化视图（读的快照）
 *
 * 并发场景下多个会话各写各的日志；读的时候把「视图之后」的记录重放一遍，
 * 于是 last-writer-wins 变成了「谁写的都不丢」。
 *
 * 记录只存**增量**（变更过的节点/边 + 心境），不存全图。
 *
 * @module dsh-starmap/journal
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const EVENTS_DIR = 'events';

function dirOf(home) {
  return join(home, EVENTS_DIR);
}

function safeSessionId(sessionId) {
  const raw = String(sessionId ?? 'anon').replace(/[^a-zA-Z0-9._-]/g, '_');
  return raw.length > 0 ? raw.slice(0, 80) : 'anon';
}

/** 只取「会影响视图」的字段做指纹，变更判定又快又稳。 */
function nodeSig(node) {
  return [
    Number(node.w ?? 0).toFixed(4),
    Number(node.w0 ?? 0).toFixed(4),
    Number(node.touched ?? 0),
    node.level ?? '',
    Number(node.hits ?? 0),
    Number(node.recalls ?? 0),
    node.mergedInto ?? '',
    Number(node.cluster ?? 0),
    node.silent ? 1 : 0,
  ].join('|');
}

function edgeSig(edge) {
  return `${Number(edge.s ?? 0).toFixed(4)}|${edge.lastHit ?? ''}`;
}

/** 给整张图拍一份轻量指纹（不复制数据，只记签名）。 */
export function fingerprint(graph) {
  const nodes = new Map();
  for (const node of graph.nodes) nodes.set(node.id, nodeSig(node));
  const edges = new Map();
  for (const edge of graph.edges) edges.set(edge.key ?? `${edge.a}|${edge.b}`, edgeSig(edge));
  return { nodes, edges };
}

/** 对比指纹，产出增量。 */
export function diff(graph, fp) {
  const nodes = [];
  for (const node of graph.nodes) {
    if (fp?.nodes?.get(node.id) !== nodeSig(node)) nodes.push(node);
  }
  const edges = [];
  for (const edge of graph.edges) {
    const key = edge.key ?? `${edge.a}|${edge.b}`;
    if (fp?.edges?.get(key) !== edgeSig(edge)) edges.push(edge);
  }
  return { nodes, edges };
}

/** 追加一条增量记录。 */
export function appendRecord(home, sessionId, record) {
  const dir = dirOf(home);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const line = JSON.stringify(record);
  appendFileSync(join(dir, `${safeSessionId(sessionId)}.jsonl`), `${line}\n`, 'utf8');
  return line.length;
}

/** 读所有会话日志里 at > since 的记录，按时间排序。 */
export function readRecords(home, since = 0) {
  const dir = dirOf(home);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.jsonl')) continue;
    let text = '';
    try {
      text = readFileSync(join(dir, file), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const body = line.trim();
      if (body.length === 0) continue;
      let record;
      try {
        record = JSON.parse(body);
      } catch {
        continue; // 半行（写到一半断电）直接跳过，日志本身不该让视图崩
      }
      if (!record || typeof record.at !== 'number' || record.at <= since) continue;
      out.push(record);
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/** 把一条增量应用到图上（id 覆盖，key 覆盖）。 */
export function applyRecord(graph, record) {
  let changed = 0;
  if (Array.isArray(record.nodes)) {
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    for (const node of record.nodes) {
      if (!node || typeof node.id !== 'string') continue;
      const existing = byId.get(node.id);
      if (existing) Object.assign(existing, node);
      else {
        graph.nodes.push(node);
        byId.set(node.id, node);
      }
      changed += 1;
    }
  }
  if (Array.isArray(record.edges)) {
    const byKey = new Map(graph.edges.map((edge) => [edge.key ?? `${edge.a}|${edge.b}`, edge]));
    for (const edge of record.edges) {
      if (!edge || !edge.a || !edge.b) continue;
      const key = edge.key ?? `${edge.a}|${edge.b}`;
      const existing = byKey.get(key);
      if (existing) Object.assign(existing, edge);
      else {
        graph.edges.push(edge);
        byKey.set(key, edge);
      }
      changed += 1;
    }
  }
  if (record.moods && typeof record.moods === 'object') graph.moods = record.moods;
  if (record.mood && typeof record.mood === 'object') graph.mood = record.mood;
  if (record.bridges) graph.bridges = record.bridges;
  return changed;
}

/** 统计一下日志规模（体检用）。 */
export function journalStats(home) {
  const dir = dirOf(home);
  if (!existsSync(dir)) return { files: 0, records: 0 };
  let records = 0;
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  for (const file of files) {
    try {
      records += readFileSync(join(dir, file), 'utf8').split('\n').filter((line) => line.trim().length > 0).length;
    } catch {
      /* ignore */
    }
  }
  return { files: files.length, records };
}
