/**
 * 世界 → 记忆 的桥：把 dsh-world 的 deltas.jsonl 批量摄进星图。
 *
 * 三个硬要求：
 * 1. 幂等：游标按字节记，重读不会重复记账；
 * 2. 可追溯：节点带 evidence（source:'sim'）与 `world:<env>` 的 ctx；
 * 3. 抗重建：文件被截断/重建时 offset 失效，从头来，不崩。
 *
 * 世界只写 delta，记忆决定收不收——桥不做判断，只搬字段。
 *
 * @module dsh-starmap/world-bridge
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { addNode, assignClusters } from './graph.js';
import { commitGraph, loadGraph } from './store.js';

const DEFAULT_LIMIT = 500;

/**
 * 摄入增量。
 *
 * @param {object} graph 星图（就地修改）
 * @param {{file:string, cursorPath?:string, opts?:object, limit?:number}} args
 * @returns {{added:number, merged:number, skipped:number, nextOffset:number, missing?:boolean}}
 */
export function ingestDeltas(graph, { file, cursorPath, opts = {}, limit = DEFAULT_LIMIT } = {}) {
  if (!file || !existsSync(file)) {
    return { added: 0, merged: 0, skipped: 0, nextOffset: 0, missing: true };
  }

  const buf = readFileSync(file);
  let offset = 0;
  if (cursorPath && existsSync(cursorPath)) {
    try {
      const cursor = JSON.parse(readFileSync(cursorPath, 'utf8'));
      offset = Number(cursor.offset ?? 0) || 0;
    } catch {
      offset = 0;
    }
  }
  if (offset < 0 || offset > buf.length) offset = 0; // 文件被重建过

  const slice = buf.subarray(offset).toString('utf8');
  const lines = slice.split('\n');
  lines.pop(); // 末行可能是半行：留到下次，绝不吞半截
  const usable = lines.filter(Boolean).slice(0, limit);

  let added = 0;
  let merged = 0;
  let skipped = 0;
  for (const line of usable) {
    let delta;
    try {
      delta = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (!delta || !delta.text) {
      skipped += 1;
      continue;
    }
    const result = addNode(
      graph,
      {
        text: String(delta.text),
        ts: Number(delta.at) || Date.now(),
        ctx: delta.ctx ?? `world:${delta.envId ?? 'unknown'}`,
        domain: delta.domain ?? 'world',
        agency: delta.agency ?? 'observed',
        worldline: delta.worldline ?? 'real',
        layer: delta.layer ?? 'fact',
        red: Boolean(delta.red),
        evidence: Array.isArray(delta.evidence) ? delta.evidence : [],
        env: delta.env ?? (delta.envId ? { id: delta.envId, kind: 'near' } : null),
        objects: Array.isArray(delta.objects) ? delta.objects : [],
      },
      opts,
    );
    if (result.merged) merged += 1;
    else added += 1;
  }

  const consumed = usable.length > 0 ? `${usable.join('\n')}\n` : '';
  const nextOffset = offset + Buffer.byteLength(consumed, 'utf8');
  if (cursorPath) {
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(cursorPath, JSON.stringify({ offset: nextOffset, at: Date.now() }), 'utf8');
  }
  return { added, merged, skipped, nextOffset };
}

/** 默认世界目录：<DSH_HOME>/world。 */
export function defaultWorldDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'world');
}

/**
 * 把世界 delta 摄入指定记忆 home——turn-stopping hook 用的就是它。
 * 没有世界目录就静默跳过：不是每个环境都开着预训练场。
 */
export function ingestWorldInto({ home, worldDir = defaultWorldDir(), opts = {} } = {}) {
  const file = join(worldDir, 'deltas.jsonl');
  if (!existsSync(file)) return { added: 0, merged: 0, skipped: 0, nextOffset: 0, missing: true };
  const { graph } = loadGraph(home);
  const result = ingestDeltas(graph, { file, cursorPath: join(worldDir, 'ingest-cursor.json'), opts });
  if (result.added + result.merged > 0) {
    assignClusters(graph);
    commitGraph(home, graph, null);
  }
  return result;
}
