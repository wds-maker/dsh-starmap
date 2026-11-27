/**
 * dsh-starmap · 可视化数据面
 *
 * 这里只做「给页面准备数据」，不再自己画：
 *   - buildClusters：簇起名（用簇内高频且相对独特的二元组）
 *   - vizData：节点 + 边 + 簇 + 上次召回 + 3D 坐标
 *   - renderHtml：交给 lib/page.js 拼页面（引擎走 lib/galaxy.js）
 *
 * 曾经这里有一份 900 行的 Canvas2D 渲染，和 lib/client.js 里那份各画各的，
 * 改一处忘一处。现在渲染只有一份实现（galaxy），布局只有一份实现（layout3d），
 * 这个文件退化成纯数据层。
 *
 * @module dsh-starmap/viz
 */

import { atoms } from './text.js';
import { layout3d } from './layout.js';
import { renderPage } from './page.js';

const STOPWORDS = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '和', '在', '就', '也', '都', '很', '不', '有',
  '这', '那', '个', '上', '下', '里', '着', '过', '把', '被', '让', '给', '说', '要', '会', '能',
  '还', '又', '再', '但', '是', '因为', '所以', '然后', '已经', '现在', '今天', '时候', '一件',
  '一个', '事情', '有点', '觉得', '特别', '真的', '还是', '没有', '什么', '怎么', '这样', '那样',
  '一下', '一直', '开始', '自己', '这个', '那个', '可以', '不是', '就是', '感觉', '起来',
]);

/** 含这些字的二元组基本都是跨词碎片（"养的"、"的多"、"事把"），直接判死。 */
const STOP_CHARS = new Set([...'的了是我你他她它在就有也很不有个上里着过把被让给说要是能还又再但所已经现今天时候件点觉特真没么怎这样那般们吧呢吗啊对从向于之其和与']);

function usableToken(token) {
  if (token.length < 2) return false;
  if (STOPWORDS.has(token)) return false;
  if (/^\d+$/.test(token)) return false;
  for (const ch of token) if (STOP_CHARS.has(ch)) return false;
  return true;
}

/** 用簇内高频、且在本簇相对独特的二元组给「主根事件群」起名。 */
export function buildClusters(graph) {
  const byCluster = new Map();
  for (const node of graph.nodes) {
    if (!byCluster.has(node.cluster)) byCluster.set(node.cluster, []);
    byCluster.get(node.cluster).push(node);
  }

  // 先统计每个 token 在全局出现多少次，用来压掉「到处都是」的泛词
  const globalFreq = new Map();
  for (const node of graph.nodes) {
    for (const token of new Set(atoms(node.text ?? ''))) {
      if (!usableToken(token)) continue;
      globalFreq.set(token, (globalFreq.get(token) ?? 0) + 1);
    }
  }
  const totalNodes = Math.max(1, graph.nodes.length);

  const out = [];
  for (const [cluster, members] of byCluster) {
    const freq = new Map();
    for (const node of members) {
      for (const token of new Set(atoms(node.text ?? ''))) {
        if (!usableToken(token)) continue;
        freq.set(token, (freq.get(token) ?? 0) + 1);
      }
    }
    const ranked = [...freq.entries()]
      .map(([token, count]) => {
        const spread = globalFreq.get(token) ?? 1;
        const idf = Math.log(1 + totalNodes / (1 + spread));
        const lengthBonus = 1 + 0.18 * (token.length - 2);
        return { token, score: count * lengthBonus * (0.35 + idf) };
      })
      .sort((a, b) => b.score - a.score);

    // 两个词只要共用一个字，就只留分高的那个（"赌徒" 和 "徒破" 不同时出现）
    const picked = [];
    for (const item of ranked) {
      if (picked.length >= 2) break;
      const chars = new Set([...item.token]);
      const overlaps = picked.some((p) => [...p.token].some((ch) => chars.has(ch)));
      if (overlaps) continue;
      picked.push(item);
    }

    const weight = members.reduce((sum, node) => sum + (node.w ?? 0), 0) / members.length;
    out.push({
      id: cluster,
      count: members.length,
      label: picked.length > 0 ? picked.map((p) => p.token).join('·') : `簇 ${cluster}`,
      weight: Number(weight.toFixed(3)),
    });
  }
  return out.sort((a, b) => b.count - a.count);
}

/**
 * 页面要的数据：和 /api/dsh-starmap/view 返回同一个形状，这样两条路径共用一套页面代码。
 * 3D 坐标在这里一次算好（确定性），页面只管画。
 */
export function vizData(graph, opts = {}) {
  const decay = { d: opts.decay?.d ?? 0.5, tau: opts.decay?.tau ?? 0.5 };
  const pos = layout3d({
    nodes: graph.nodes,
    edges: graph.edges.map((edge) => ({ a: edge.a, b: edge.b, s: edge.s })),
  });
  return {
    title: opts.title ?? '记忆星图',
    generatedAt: Date.now(),
    view: 'global',
    stats: {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      total: graph.nodes.length,
      mood: graph.mood?.mu ?? [0, 0, 0, 0],
      mu0: graph.mood?.mu0 ?? [0, 0, 0, 0],
      decay,
    },
    clusters: buildClusters(graph),
    lastRecall: graph.lastRecall ?? null,
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      text: String(node.text ?? '').slice(0, 300),
      glow: node.glow.raw,
      z: node.glow.z,
      spread: node.glow.spread,
      w: node.w,
      w0: node.w0 ?? node.w,
      t0: node.t0,
      touched: node.touched ?? node.t0,
      hits: node.hits,
      recalls: node.recalls ?? 0,
      level: node.level,
      cluster: node.cluster,
      scope: node.scope ?? {},
      p: pos.get(node.id) ?? { x: 0, y: 0, z: 0 },
    })),
    edges: graph.edges.map((edge) => ({ a: edge.a, b: edge.b, s: edge.s, kind: edge.kind ?? 'link' })),
    bridges: (graph.bridges ?? []).filter((row) => !row.lit).slice(0, 5),
  };
}

/** 自包含 HTML：数据、引擎、应用层全部内联。 */
export function renderHtml(graph, opts = {}) {
  const data = vizData(graph, opts);
  if (opts.title) data.title = opts.title;
  return renderPage({ data, title: opts.title ?? '记忆星图 · 意识海', galaxySrc: opts.galaxySrc });
}
