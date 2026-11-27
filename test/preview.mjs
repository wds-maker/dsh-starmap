/**
 * 本地预览：拿真实记忆库渲一张自包含 HTML，用来在浏览器里肉眼验收视觉。
 * 用法：node test/preview.mjs [输出路径]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadGraph, globalHome } from '../lib/store.js';
import { renderHtml } from '../lib/viz.js';

const out = process.argv[2] ?? new URL('../demo/preview-real.html', import.meta.url).pathname.replace(/^\//, '');
const home = globalHome();
const { graph } = loadGraph(home);
const html = renderHtml(graph, { title: '意识海 · 全库' });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html, 'utf8');
console.log(
  JSON.stringify({
    out,
    bytes: html.length,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    clusters: new Set(graph.nodes.map((n) => n.cluster)).size,
  }),
);
