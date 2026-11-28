/**
 * 目录：把「本机有哪些工作区 / 每场会话有没有星图」整理成 UI 能直接吃的结构。
 *
 * 星图仍然只存一份：工作区/会话视图是**滤镜**，不是另开的库。
 * 这里只做三件事：
 *   1. 路径身份：同名 basename 的工作区必须分开（C:\...\default-workspace ≠ D:\...\default-workspace）
 *   2. 计数：每个工作区/会话有多少事件，哪些会话还没入图
 *   3. 待导入判定：未归档、非子 agent、非微信/无头、图里还没有它的事件
 *
 * @module dsh-starmap/catalog
 */

import { basename } from 'node:path';
import { normPath } from './graph.js';
import { looksHeadless } from './session-import.js';

function headerOf(row) {
  return row?.header ?? row?.session ?? {};
}

/**
 * @param {object} graph 星图
 * @param {Array<object>} rows sessionQuery.listSessions() 的记录
 * @returns {{
 *   generatedAt: number,
 *   workspaces: Array<object>,
 *   totals: { workspaces:number, sessions:number, nodes:number, importableSessions:number },
 * }}
 */
export function buildCatalog(graph, rows = [], opts = {}) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const skip = new Set(Array.isArray(opts?.skip) ? opts.skip : []);
  const ledger = new Set(Array.isArray(opts?.imported) ? opts.imported : []);
  const archived = opts?.archived instanceof Set ? opts.archived : new Set(Array.isArray(opts?.archived) ? opts.archived : []);

  const sessionRows = [];
  const byId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const header = headerOf(row);
    const id = row?.id ?? header.id;
    if (!id || byId.has(id)) continue;
    const cwd = typeof header.cwd === 'string' ? header.cwd : '';
    const title = String(header.title ?? '');
    const archivedFlag = header.archived === true || archived.has(id);
    const delegationDepth = Number(header.delegationDepth ?? 0) || 0;
    const blocked = looksHeadless({ title, cwd });
    const entry = {
      id,
      title,
      cwd,
      createdAt: Number(header.createdAt ?? 0),
      archived: archivedFlag,
      delegationDepth,
      blocked,
      nodes: 0,
      imported: ledger.has(id),
      importable: false,
      skipped: skip.has(id),
    };
    byId.set(id, entry);
    sessionRows.push(entry);
  }

  const sessionCwd = new Map(sessionRows.map((row) => [row.id, row.cwd]));

  // 工作区桶：key=规范化路径；空路径的遗留节点另开桶，避免被塞进任意一个同名工作区。
  const buckets = new Map();
  const bucketOf = (path, name) => {
    const key = path ? `p:${normPath(path)}` : `n:${String(name ?? '')}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        path: path || '',
        name: name || basename(path) || '(未登记)',
        nodes: 0,
        sessions: [],
        importable: [],
        legacy: !path,
      });
    }
    return buckets.get(key);
  };

  // 先按会话登记工作区，保证「一场都没入图」的工作区也出现在目录里。
  for (const row of sessionRows) {
    const bucket = bucketOf(row.cwd, row.cwd ? basename(row.cwd) : '');
    bucket.sessions.push(row);
  }

  const nameCount = new Map();
  for (const bucket of buckets.values()) {
    if (!bucket.path) continue;
    const name = String(bucket.name).toLowerCase();
    nameCount.set(name, (nameCount.get(name) ?? 0) + 1);
  }

  const orphan = bucketOf('', '(未归属)');
  for (const node of nodes) {
    const scope = node?.scope ?? {};
    let bucket = null;
    if (scope.wp) bucket = bucketOf(scope.wp, basename(scope.wp));
    else if (scope.s && sessionCwd.has(scope.s)) {
      const cwd = sessionCwd.get(scope.s);
      bucket = cwd ? bucketOf(cwd, basename(cwd)) : null;
    }
    if (!bucket && scope.w && nameCount.get(String(scope.w).toLowerCase()) === 1) {
      for (const candidate of buckets.values()) {
        if (candidate.path && String(candidate.name).toLowerCase() === String(scope.w).toLowerCase()) {
          bucket = candidate;
          break;
        }
      }
    }
    if (!bucket) bucket = scope.w ? bucketOf('', scope.w) : orphan;
    bucket.nodes += 1;
    if (scope.s && byId.has(scope.s)) {
      const row = byId.get(scope.s);
      row.nodes += 1;
      row.imported = true;
    }
  }

  for (const row of sessionRows) {
    row.importable = row.nodes === 0 && !row.imported && !row.archived && row.delegationDepth === 0 && !row.blocked && !row.skipped;
    if (!row.importable) continue;
    const bucket = buckets.get(`p:${normPath(row.cwd)}`);
    if (bucket) bucket.importable.push(row);
  }

  const workspaces = [...buckets.values()]
    .filter((bucket) => bucket.path || bucket.nodes > 0 || bucket.sessions.length > 0)
    .map((bucket) => ({
      ...bucket,
      sessions: bucket.sessions.slice().sort((a, b) => b.createdAt - a.createdAt),
      importable: bucket.importable
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((row) => ({ id: row.id, title: row.title, createdAt: row.createdAt })),
      sessionCount: bucket.sessions.length,
      importableCount: bucket.importable.length,
    }))
    .sort((a, b) => b.nodes - a.nodes || a.path.localeCompare(b.path));

  const importableSessions = workspaces.reduce((sum, row) => sum + row.importableCount, 0);
  return {
    generatedAt: Date.now(),
    workspaces,
    totals: {
      workspaces: workspaces.filter((row) => row.path).length,
      sessions: sessionRows.length,
      nodes: nodes.length,
      importableSessions,
    },
  };
}
