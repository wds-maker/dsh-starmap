/**
 * 批量导入的「选谁」逻辑：纯函数，方便测试，也避免工具与 HTTP 路由各写一份。
 *
 * 规则：
 *   - 默认只导**未归档**会话；显式点名某一场时允许归档（用户已经选了）
 *   - 子 agent 不导（委派会话不是你的生活）
 *   - 微信/无头会话不导（由 session-import 的三路判定）
 *   - 图里已有该会话的任何事件就跳过（比去重表更可靠，表会丢）
 *
 * @module dsh-starmap/importer
 */

import { basename } from 'node:path';
import { normPath } from './graph.js';
import { looksHeadless } from './session-import.js';

function headerOf(row) {
  return row?.header ?? row?.session ?? {};
}

/**
 * @param {object} graph 星图（只看 node.scope.s 做去重）
 * @param {Array<object>} rows sessionQuery.listSessions()
 * @param {{
 *   allWorkspaces?: boolean,
 *   workspacePath?: string,
 *   workspaceId?: string,
 *   sessionId?: string,
 *   includeArchived?: boolean,
 * }} [args]
 * @returns {Array<{id:string, header:object, cwd:string, title:string, at:number}>}
 */
export function pickImportTargets(graph, rows, args = {}) {
  const allWorkspaces = args.allWorkspaces === true;
  const includeArchived = args.includeArchived === true;
  const wantedPath = args.workspacePath ? normPath(args.workspacePath) : '';
  const wantedName =
    args.workspaceId ||
    (args.workspacePath && wantedPath ? basename(String(args.workspacePath).replace(/[\\/]+$/, '')) : '');
  const wantedSession = args.sessionId || null;

  const inGraph = new Set(
    (Array.isArray(graph?.nodes) ? graph.nodes : [])
      .map((node) => node?.scope?.s)
      .filter((sid) => typeof sid === 'string' && sid.length > 0),
  );
  const skip = args.skip instanceof Set ? args.skip : new Set(Array.isArray(args.skip) ? args.skip : []);
  const archived = args.archived instanceof Set ? args.archived : new Set(Array.isArray(args.archived) ? args.archived : []);

  const picked = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const header = headerOf(row);
    const id = row?.id ?? header.id;
    if (!id || inGraph.has(id) || skip.has(id)) continue;

    const cwd = typeof header.cwd === 'string' ? header.cwd : '';
    const title = String(header.title ?? '');

    if (wantedSession) {
      if (id !== wantedSession) continue;
    } else {
      if (!includeArchived && (header.archived === true || archived.has(id))) continue;
      if ((Number(header.delegationDepth ?? 0) || 0) > 0) continue;
      if (looksHeadless({ title, cwd })) continue;
      if (!allWorkspaces) {
        if (wantedPath) {
          if (normPath(cwd) !== wantedPath) continue;
        } else if (wantedName) {
          if (!cwd || basename(cwd) !== wantedName) continue;
        }
      }
    }

    picked.push({ id, header, cwd, title, at: Number(header.createdAt ?? 0) });
  }

  picked.sort((a, b) => a.at - b.at);
  return picked;
}
