/**
 * 造一张演示星图 —— 只用真实写法的事件，不碰工作区里的真记忆目录。
 * 产物：dsh-starmap/demo/starmap.html
 *
 * 跑：node test/demo.mjs
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { emptyGraph, saveGraph } from '../lib/store.js';
import { addNode, assignClusters, clusterEntropy, decayGraph, linkSkipEdges, maybeMerge } from '../lib/graph.js';
import { applyPromotions, revertMood } from '../lib/gates.js';
import { recall } from '../lib/recall.js';
import { renderHtml } from '../lib/viz.js';

const here = dirname(fileURLToPath(import.meta.url));
const home = join(here, '..', 'demo');

const DAY = 86400000;
const now = Date.now();
const t0 = now - 62 * DAY;

/** 只写事件文本：光晕由词表自己抽，不手工喂。 */
const script = [
  [0, '和另一台 DSH 讨论记忆星图，权重和影响绕进去了，有点烦'],
  [1, '定下口径：权重是事件属性，影响是每次现算的流量，心里踏实了'],
  [2, '发现 F=e^x 会让人格冻死，挺惊讶'],
  [4, '想通阻力应该挂在入选闸门上，而不是挂在权重更新上，特别开心'],
  [5, '补上心境阻尼，觉得这套东西终于能落地了'],
  [7, '写召回层，温度公式写反了，排查到半夜，好累'],
  [9, '凌晨下楼买了碗白饭，偷吃 token 被自己抓包，心虚'],
  [10, '服务器炸了，排查到凌晨四点，焦虑'],
  [12, '部署脚本终于跑通，松了一口气'],
  [13, '和爸妈打电话聊了很久，很温暖'],
  [15, '用户说「不对，重画」，返工重画了三版，有点委屈'],
  [17, '把星图导出成 HTML，第一次看到自己写的记忆变成一张银河，兴奋'],
  [18, '用户说「做成插件」，压力有点大'],
  [21, '边预算卡死之后才发现，稀疏是波有末梢的前提，想通了'],
  [22, '赌徒破产那段想明白的瞬间，很得意'],
  [24, '忘记保存，白写了一个钟头，崩溃'],
  [26, '早上煮了咖啡，坐在窗边看楼下的人流，平静'],
  [29, '散步看到晚霞烧了半个天，很温暖'],
  [31, '收到一封很长的信，看完有点感动'],
  [33, '同事把功劳领走了，懒得吵，不爽'],
  [36, '半夜想起一件很小的事，说不出是哪件，只是一种味道'],
  [39, '翻到三个月前的笔记，发现当时的判断全错了，有点羞愧'],
  [42, '把情绪词表从 40 词扩到 59 词，满足'],
  [45, '深夜怀疑这套东西到底有没有用，沮丧'],
  [48, '第二天跑完消融测试，确认它是承重的，雀跃'],
  [52, '养的多肉枯了一棵，说不上难过，就是有点失落'],
  [55, '读完了那篇记忆重建的综述，好奇'],
  [58, '把三把闸补齐，第一次觉得可以交给别人用了，安心'],
];

const graph = emptyGraph(t0);
for (const [day, text] of script) {
  addNode(graph, { text, ts: t0 + day * DAY, ctx: 'demo' }, { edgeBudget: 4, d: 0.5, tau: 0.5 });
}

graph.mood = revertMood({ mu: [0.05, 0.1, 0, 0.1], mu0: [0, 0, 0, 0], updatedAt: now - 6 * 3600000 }, now, 30);

// 演一遍真实的「被反复想起」：只有反复召回的事件才攒够确认次数，
// 单靠时间流逝或噪声，永远不会升级（这是闸三）。
const queries = [
  '记忆 权重 影响',
  '服务器 焦虑 排查',
  '白饭 偷吃 token',
  '星图 可视化 银河',
  '返工 委屈 重画',
  '深夜 怀疑 这套东西 有没有用',
];
for (const query of queries) {
  recall(graph, { query, k: 3, ctx: 'demo|recall|' + query, now }, { halfLifeHours: 30 });
}

assignClusters(graph, { clusterThreshold: 0.12 });
const entropy = clusterEntropy(graph);
// v2：跳边（跨簇高相似）与合并（父子节点，不删原文）
const skips = linkSkipEdges(graph, { skipBudget: 2, skipMinSim: 0.66, skipMinHops: 3, skipMaxHops: 5 });
const merged = maybeMerge(graph, { mergeMaxPairs: 3, mergeSim: 0.55 });
decayGraph(graph, now, { d: 0.5, tau: 0.5 });
applyPromotions(graph, { entropy, confirmNeeded: 3, promoteBase: 0.55 }, now);
console.log(`跳边 ${skips} 条 · 合并 ${merged.merged} 对`);

mkdirSync(home, { recursive: true });
saveGraph(home, graph);
writeFileSync(join(home, 'starmap.html'), renderHtml(graph, { title: '记忆星图 · demo', decay: { d: 0.5, tau: 0.5 } }), 'utf8');

const levels = graph.nodes.reduce((acc, n) => {
  acc[n.level] = (acc[n.level] ?? 0) + 1;
  return acc;
}, {});

console.log(`事件 ${graph.nodes.length} · 关联 ${graph.edges.length} · 簇 ${new Set(graph.nodes.map((n) => n.cluster)).size}`);
console.log(`簇熵 ${entropy.toFixed(2)} · 层级 ${JSON.stringify(levels)}`);
console.log(`→ ${join(home, 'starmap.html')}`);
