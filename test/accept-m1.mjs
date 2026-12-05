/**
 * M1 验收脚本：走真实工具面（starmap_write / starmap_recall），用临时工作区，
 * 不碰生产库。只证明「工具层真的按新契约工作」，模块层由 run.mjs 第 12 节覆盖。
 *
 * 跑：node test/accept-m1.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push([name, true]);
  } catch (error) {
    results.push([name, false, String(error?.message ?? error)]);
  }
};

const entry = await import(new URL('../lib/index.js', import.meta.url).href);
const specs = new Map();
const workspace = mkdtempSync(join(tmpdir(), 'starmap-accept-'));
entry.apply(
  { tools: { register: (spec) => specs.set(spec.name, spec) }, on() {}, logger: { warn() {}, info() {} } },
  { defineToolOverride: (spec) => spec, globalStore: false },
);

const call = async (tool, args) => {
  const spec = specs.get(tool);
  assert.ok(spec, `工具 ${tool} 没注册`);
  const result = await spec.execute({ ...args, cwd: workspace });
  assert.equal(result.ok, true, `${tool} 失败：${result.detail}`);
  return String(result.detail ?? '');
};

const idOf = (detail) => {
  const m = detail.match(/e_\d{4,}/);
  assert.ok(m, `没从返回里解析出节点 id：${detail}`);
  return m[0];
};

try {
  /* 1. 自我思考写回 → 假设层 */
  const broad = await call('starmap_write', {
    text: '泛想：记忆的基点也许不是事件，而是差量',
    domain: 'self',
    thinkingMode: 'broad',
  });
  const broadId = idOf(broad);

  /* 2. 狭思考收束并留跃迁边 */
  const narrow = await call('starmap_write', {
    text: '收束：先做记忆域扩展，再写世界架构',
    domain: 'self',
    thinkingMode: 'narrow',
    flipFrom: broadId,
  });
  const narrowId = idOf(narrow);

  /* 3. 虚构与真实同文本：不合并，默认召回看不到虚构 */
  const realDetail = await call('starmap_write', { text: '早上在食堂喝了豆浆' });
  const fictionDetail = await call('starmap_write', {
    text: '虚构：早上在食堂喝了豆浆',
    worldline: 'fiction',
    agency: 'imagined',
  });

  // 先读图再召回：召回会 reinforce，把 hits 一起加掉——别拿它当"写入合并"的证据。
  const graph = JSON.parse(readFileSync(join(workspace, '.dshstarmap', 'graph.json'), 'utf8'));

  const recallDefault = await call('starmap_recall', { query: '记忆 差量 豆浆', k: 6 });
  const recallFiction = await call('starmap_recall', { query: '豆浆', k: 6, includeFiction: true });
  const broadNode = graph.nodes.find((n) => n.id === broadId);
  const narrowNode = graph.nodes.find((n) => n.id === narrowId);
  const fictionNode = graph.nodes.find((n) => n.worldline === 'fiction');

  check('写入：自我思考落在假设层', () => {
    assert.equal(broadNode?.domain, 'self');
    assert.equal(broadNode?.layer, 'hypothesis');
    assert.equal(broadNode?.trace?.mode, 'broad');
    assert.equal(narrowNode?.trace?.mode, 'narrow');
  });

  check('写入：跃迁边 flip 已建立', () => {
    const flip = graph.edges.find(
      (e) =>
        e.kind === 'flip' &&
        ((e.a === broadId && e.b === narrowId) || (e.a === narrowId && e.b === broadId)),
    );
    assert.ok(flip, '没找到 flip 边');
  });

  check('写入：虚构节点独立存在，没并进真实节点', () => {
    assert.ok(fictionNode, '虚构节点不见了');
    assert.equal(fictionDetail.includes('并入了既有节点'), false, '虚构写到了真实节点上');
    assert.equal(realDetail.includes('并入了既有节点'), false, '真实那条自己也被合并了');
    const realNode = graph.nodes.find((n) => n.text === '早上在食堂喝了豆浆');
    assert.equal(realNode?.hits, 1, `真实节点被虚构碰过：hits=${realNode?.hits}`);
  });

  check('召回：默认结果带「假设」标记', () => {
    assert.ok(recallDefault.includes('假设'), `默认召回里没有假设标记：\n${recallDefault}`);
    assert.ok(recallDefault.includes('记忆'), '默认召回没命中自我思考');
  });

  check('召回：虚构默认不可见，显式打开才出现', () => {
    assert.equal(recallDefault.includes('虚构'), false, '虚构漏进了默认召回');
    assert.ok(recallFiction.includes('虚构'), `includeFiction 也没召回虚构：\n${recallFiction}`);
  });

  check('状态：节点数对得上（泛想/收束/真实/虚构 = 4）', () => {
    assert.equal(graph.nodes.length, 4, `实际 ${graph.nodes.length}`);
  });
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

const failed = results.filter(([, pass]) => !pass);
for (const [name, pass, why] of results) console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : `  ← ${why}`}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
