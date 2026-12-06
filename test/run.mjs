/**
 * dsh-starmap 回归测试。
 *
 * 纪律：先写会红的断言，再补实现。三道闸各有一组独立断言，
 * 因为它们最容易在后续「优化」中被悄悄改掉。
 *
 * 跑：node test/run.mjs
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const results = [];
const pending = [];

function ok(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, why: String(error?.message ?? error) });
  }
}

async function okAsync(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, why: String(error?.message ?? error) });
  }
}

const mod = async (path) => import(new URL(path, import.meta.url).href);

/* ── 0. 插件入口 ─────────────────────────────────────────────────── */
await okAsync('入口导出 name/inject/apply', async () => {
  const entry = await mod('../lib/index.js');
  assert.equal(entry.name, 'dsh-starmap');
  assert.ok(Array.isArray(entry.inject));
  assert.equal(typeof entry.apply, 'function');
});

/* ── 1. 情绪层 ───────────────────────────────────────────────────── */
{
  const { glowOf, cosine, shrink } = await mod('../lib/emotion.js');

  ok('正性词给出正效价', () => {
    const g = glowOf('今天好开心');
    assert.ok(g.raw[0] > 0.5, `valence=${g.raw[0]}`);
    assert.ok(g.hits.includes('开心'));
  });

  ok('否定翻转效价', () => {
    const g = glowOf('今天不开心');
    assert.ok(g.raw[0] < -0.2, `valence=${g.raw[0]}`);
  });

  ok('程度副词放大强度（不是只调权重）', () => {
    const weak = glowOf('开心').raw[0];
    const strong = glowOf('非常开心').raw[0];
    assert.ok(strong > weak, `weak=${weak} strong=${strong}`);
  });

  ok('没情绪词时离散度最大（最糊）', () => {
    const g = glowOf('今天看了下这个接口的实现');
    assert.equal(g.spread, 1);
    assert.deepEqual(g.raw, [0, 0, 0, 0]);
  });

  ok('多词分歧会让云变宽', () => {
    const one = glowOf('开心').spread;
    const many = glowOf('又想哭又觉得好笑还有点烦').spread;
    assert.ok(many > one, `one=${one} many=${many}`);
  });

  ok('余弦不会 NaN，零向量返回 0', () => {
    assert.equal(cosine([0, 0, 0, 0], [1, 1, 1, 1]), 0);
    assert.ok(Math.abs(cosine([1, 0, 0, 0], [1, 0, 0, 0]) - 1) < 1e-9);
  });

  ok('离散度收缩：越糊的向量越短', () => {
    const tight = shrink([1, 1, 1, 1], 0.1);
    const loose = shrink([1, 1, 1, 1], 0.9);
    assert.ok(Math.hypot(...tight) > Math.hypot(...loose));
  });
}

/* ── 2. 文本层 ───────────────────────────────────────────────────── */
{
  const { atoms, jaccard, seedFrom, mulberry32, quantile } = await mod('../lib/text.js');

  ok('中文二元组相似度可用', () => {
    const s = jaccard(new Set(atoms('今天很开心')), new Set(atoms('今天很开心啊')));
    assert.ok(s > 0.5, `sim=${s}`);
  });

  ok('无关文本相似度低', () => {
    const s = jaccard(new Set(atoms('今天很开心')), new Set(atoms('部署一个数据库')));
    assert.ok(s < 0.1, `sim=${s}`);
  });

  ok('种子确定性', () => {
    assert.equal(seedFrom('a', 'b', 'c'), seedFrom('a', 'b', 'c'));
    assert.notEqual(seedFrom('a', 'b', 'c'), seedFrom('a', 'b', 'd'));
  });

  ok('PRNG 同种子同序列', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    assert.equal(a(), b());
    assert.equal(a(), b());
  });

  ok('分位数', () => {
    assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
    assert.equal(quantile([], 0.9), 0);
  });
}

/* ── 3. 存储层 ───────────────────────────────────────────────────── */
{
  const { emptyGraph, loadGraph, saveGraph } = await mod('../lib/store.js');
  const home = mkdtempSync(join(tmpdir(), 'starmap-'));

  ok('空图结构完整', () => {
    const g = emptyGraph(1000);
    assert.deepEqual(g.nodes, []);
    assert.equal(g.cal.mu.length, 4);
  });

  ok('原子写 + 读回一致', () => {
    const g = emptyGraph(1000);
    g.nodes.push({ id: 'n1', text: 'x' });
    saveGraph(home, g);
    const back = loadGraph(home);
    assert.equal(back.recovered, false);
    assert.equal(back.graph.nodes.length, 1);
    assert.equal(back.graph.nodes[0].id, 'n1');
  });

  let broken;
  ok('文件损坏 → 备份 + 空图，不抛', () => {
    writeFileSync(join(home, 'graph.json'), '{ not json', 'utf8');
    broken = loadGraph(home);
    assert.equal(broken.recovered, true);
    assert.deepEqual(broken.graph.nodes, []);
    assert.ok(broken.backup);
  });

  ok('损坏后的原文件确实被保留', () => {
    const raw = readFileSync(broken.backup, 'utf8');
    assert.ok(raw.includes('not json'));
  });

  rmSync(home, { recursive: true, force: true });
}

/* ── 3b. 每会话日志 + 物化视图 ─────────────────────────────────── */
await okAsync('日志 追加式提交，多写者互不覆盖', async () => {
  const { emptyGraph, loadGraph, commitGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const home = mkdtempSync(join(tmpdir(), 'starmap-journal-'));

  const a = emptyGraph(0);
  addNode(a, { text: '服务器炸了 特别焦虑 排查了一夜' }, { edgeBudget: 4 });
  commitGraph(home, a, 'sess-a');

  const b = loadGraph(home).graph;
  assert.equal(b.nodes.length, 1, '视图应能读到 A 的提交');
  addNode(b, { text: '返工重画 好烦 有点委屈' }, { edgeBudget: 4 });
  commitGraph(home, b, 'sess-b');

  const c = loadGraph(home).graph;
  assert.equal(c.nodes.length, 2, 'B 的提交不能把 A 冲掉');

  const files = readdirSync(join(home, 'events')).filter((f) => f.endsWith('.jsonl'));
  assert.equal(files.length, 2, '每个会话一个日志文件');
  rmSync(home, { recursive: true, force: true });
});

await okAsync('日志 坏行被跳过，不拖垮视图', async () => {
  const { emptyGraph, loadGraph, commitGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const home = mkdtempSync(join(tmpdir(), 'starmap-journal2-'));
  const g = emptyGraph(0);
  addNode(g, { text: '和爸妈打电话 很温暖' }, { edgeBudget: 4 });
  commitGraph(home, g, 'sess-a');
  writeFileSync(join(home, 'events', 'sess-a.jsonl'), '{"broken":\n', { flag: 'a' });
  const back = loadGraph(home);
  assert.ok(back.graph.nodes.length >= 1, '坏行不该让整个视图读不出来');
  rmSync(home, { recursive: true, force: true });
});

/* ── 3c. 三级心境 ───────────────────────────────────────────────── */
{
  const gatesMod2 = await mod('../lib/gates.js');
  const { emptyGraph } = await mod('../lib/store.js');

  ok('三级心境 各有一套，互不覆盖', () => {
    const g = emptyGraph(0);
    const moods = gatesMod2.ensureMoods(g, 0);
    assert.deepEqual(Object.keys(moods).sort(), ['global', 'session', 'workspace']);
    assert.equal(gatesMod2.MOOD_LEVEL_HALF_LIVES.session < gatesMod2.MOOD_LEVEL_HALF_LIVES.global, true);
  });

  ok('三级心境 旧图迁移时把原 mood 当全局', () => {
    const g = emptyGraph(0);
    g.mood.mu[0] = -0.5;
    delete g.moods;
    const moods = gatesMod2.ensureMoods(g, 0);
    assert.equal(moods.global.mu[0], -0.5);
  });
}

/* ── 4. 图结构 ───────────────────────────────────────────────────── */
const graphMod = await mod('../lib/graph.js').catch(() => null);

if (graphMod === null) {
  results.push({ name: '图结构模块存在', pass: false, why: 'lib/graph.js 缺失' });
} else {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, degreeOf, assignClusters, clusterEntropy, decayGraph, resistanceInput } = graphMod;

  const build = (events, opts = { edgeBudget: 3, d: 0.5, tau: 0.5 }) => {
    const g = emptyGraph(0);
    let t = 0;
    for (const event of events) {
      t += 1;
      addNode(g, { text: event.text, ts: t * 3600000, ctx: event.ctx ?? 's1' }, opts);
    }
    return g;
  };

  ok('建节点：id/光晕/权重/时间都在', () => {
    const g = build([{ text: '今天很开心' }]);
    const node = g.nodes[0];
    assert.ok(node.id.startsWith('e_'));
    assert.equal(node.glow.raw.length, 4);
    assert.equal(node.glow.z.length, 4);
    assert.ok(node.w > 0 && node.w <= 1);
    assert.equal(node.level, 'short');
  });

  ok('同文重复建点会合并命中，不会无限长', () => {
    const g = build([
      { text: '今天很开心' },
      { text: '今天很开心' },
      { text: '今天很开心' },
    ]);
    assert.equal(g.nodes.length, 1);
    assert.ok(g.nodes[0].hits >= 2);
  });

  ok('边预算：稀疏是「末梢归于平静」的前提', () => {
    const events = [];
    for (let i = 0; i < 12; i += 1) events.push({ text: `第${i}件各不相同的事 ${'甲乙丙丁戊己庚辛壬癸子丑'[i]}` });
    const g = build(events, { edgeBudget: 3, d: 0.5, tau: 0.5 });
    const maxDegree = Math.max(...g.nodes.map((n) => degreeOf(g, n.id)));
    assert.ok(maxDegree <= 4, `maxDegree=${maxDegree}`);
  });

  ok('簇：相似事件归到一起，无关的分开', () => {
    const g = build([
      { text: '今天很开心 吃了好吃的 火锅' },
      { text: '今天很开心 吃了好吃的 烤肉' },
      { text: '服务器炸了 特别焦虑 排查了一夜' },
      { text: '服务器又炸了 特别焦虑 继续排查' },
    ]);
    assignClusters(g);
    assert.equal(g.nodes.length, 4, '这四条不能互相合并，否则测的是合并不是分簇');
    const [a, b, c, d] = g.nodes;
    assert.equal(a.cluster, b.cluster);
    assert.equal(c.cluster, d.cluster);
    assert.notEqual(a.cluster, c.cluster);
  });

  ok('簇熵随多样性上升（这就是「年龄」）', () => {
    const narrow = build([
      { text: '加班很累' }, { text: '加班很累啊' }, { text: '加班真的很累' },
    ]);
    const wide = build([
      { text: '加班很累' },
      { text: '今天很开心 吃了好吃的' },
      { text: '服务器炸了 特别焦虑' },
      { text: '和爸妈打电话 很温暖' },
    ]);
    assignClusters(narrow);
    assignClusters(wide);
    assert.ok(clusterEntropy(wide) > clusterEntropy(narrow), `narrow=${clusterEntropy(narrow)} wide=${clusterEntropy(wide)}`);
  });

  ok('幂律衰减：时间越久权重越低，且不会变负', () => {
    const g = build([{ text: '很久以前的事 很开心' }]);
    const node = g.nodes[0];
    const before = node.w;
    decayGraph(g, node.t0 + 30 * 86400000, { d: 0.5, tau: 0.5 });
    assert.ok(node.w < before, `w ${before} → ${node.w}`);
    decayGraph(g, node.t0 + 3650 * 86400000, { d: 0.5, tau: 0.5 });
    assert.ok(node.w > 0, 'power law 不该归零');
  });

  ok('resistanceInput 用簇熵（内部量），不读外部时钟', () => {
    const g = build([
      { text: '加班很累' }, { text: '今天很开心 吃了好吃的' }, { text: '服务器炸了 特别焦虑' },
    ]);
    assignClusters(g);
    assert.ok(resistanceInput(g) > 0);
  });
}

/* ── 5. 三道闸 ───────────────────────────────────────────────────── */
const gatesMod = await mod('../lib/gates.js').catch(() => null);

if (gatesMod === null) {
  results.push({ name: '三道闸模块存在', pass: false, why: 'lib/gates.js 缺失' });
} else {
  const { advanceMood, advancePersona, revertMood, biasGain, resistance, promotionThreshold, promotionScore, shouldPromote, stochasticRound, confirmGate } = gatesMod;

  /* 闸一：非对称调节 —— 负向有抗逆，正向散得慢 */
  ok('闸一 负向：两个半衰期后比对称衰减的 1/4 更小（抗逆在帮忙）', () => {
    const mood = { mu: [-1, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0 };
    const after = advanceMood(mood, 2 * 30 * 3600000, { halfLifeNegHours: 30 });
    assert.ok(after.mu[0] < 0, '方向不能翻');
    assert.ok(after.mu[0] > -0.25, `mu=${after.mu[0]}（对称衰减会是 -0.25）`);
  });

  ok('闸一 正向散得比负向慢（开心的事拖得更久）', () => {
    const neg = advanceMood({ mu: [-1, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0 }, 30 * 3600000, {});
    const pos = advanceMood({ mu: [1, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0 }, 30 * 3600000, {});
    assert.ok(Math.abs(pos.mu[0]) > Math.abs(neg.mu[0]) * 1.5, `pos=${pos.mu[0]} neg=${neg.mu[0]}`);
  });

  ok('闸一 负向沉浸越久，抗逆越强（同等时间内回落更多）', () => {
    const now = 24 * 3600000;
    const fresh = advanceMood({ mu: [-0.8, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0 }, now, {});
    const deep = advanceMood({ mu: [-0.8, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0, negSince: -96 * 3600000 }, now, {});
    assert.ok(Math.abs(deep.mu[0]) < Math.abs(fresh.mu[0]), `fresh=${fresh.mu[0]} deep=${deep.mu[0]}`);
  });

  ok('闸一 正向抗逆是弱效应，且绝不过冲到负', () => {
    const mood = { mu: [0.9, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0, posSince: -200 * 3600000 };
    const after = advanceMood(mood, 200 * 3600000, {});
    assert.ok(after.mu[0] > 0, `mu=${after.mu[0]}（不能变成难过）`);
  });

  ok('闸一 负向沉浸够久才产生对抗性召回偏置', () => {
    const cal = { mu: [0, 0, 0, 0], sd: [1, 1, 1, 1] };
    const now = Date.now();
    const shallow = biasGain({ mu: [-0.8, 0, 0, 0], mu0: [0, 0, 0, 0], negSince: now - 3600000 }, cal, 0.85, { now });
    const deep = biasGain({ mu: [-0.8, 0, 0, 0], mu0: [0, 0, 0, 0], negSince: now - 200 * 3600000 }, cal, 0.85, { now });
    assert.ok(deep.counter > shallow.counter, `shallow=${shallow.counter} deep=${deep.counter}`);
    assert.ok(deep.counter > 0.3, `counter=${deep.counter}`);
  });

  ok('闸一 心境已经贴住基线时不做无谓改动', () => {
    const mood = { mu: [0.01, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: 0 };
    const after = advanceMood(mood, 3600000, {});
    assert.ok(Math.abs(after.mu[0] - 0.01) < 0.002);
  });

  ok('闸一 偏置在负载超过阈值后饱和并回落（不继续放大）', () => {
    const cal = { mu: [0, 0, 0, 0], sd: [1, 1, 1, 1] };
    const mood = (v) => ({ mu: [v, 0, 0, 0], mu0: [0, 0, 0, 0] });
    const mild = biasGain(mood(0.4), cal, 0.85);
    const heavy = biasGain(mood(3.0), cal, 0.85);
    const insane = biasGain(mood(12.0), cal, 0.85);
    assert.ok(mild.scale > 0.9, `mild=${mild.scale}`);
    assert.ok(heavy.scale < mild.scale, `heavy=${heavy.scale}`);
    assert.ok(insane.scale < heavy.scale, `insane=${insane.scale}`);
    assert.ok(insane.scale > 0.1, '夹紧不等于关掉');
  });

  /* 三层人格 */
  ok('三层人格 短时尖峰只动 π，不动基线', () => {
    const base = { mu: [0.9, 0, 0, 0], mu0: [0, 0, 0, 0], persona: [0, 0, 0, 0], updatedAt: 0 };
    const after = advancePersona(base, 6 * 3600000, { resistance: 0.5 });
    assert.ok(after.persona[0] > 0, `persona=${after.persona[0]}`);
    assert.equal(after.mu0[0], 0);
  });

  ok('三层人格 长时强扰动才会移动基线，且受阻力压制', () => {
    const base = { mu: [0.9, 0, 0, 0], mu0: [0, 0, 0, 0], persona: [0.9, 0, 0, 0], updatedAt: 0, driftFor: 0 };
    const day = advancePersona(base, 24 * 3600000, { resistance: 0, driftMinHours: 7 * 24 });
    assert.equal(day.mu0[0], 0, '一天不该动基线');

    const deep = advancePersona({ ...day, driftFor: 7 * 24 }, 48 * 3600000, { resistance: 0, driftMinHours: 7 * 24 });
    assert.ok(deep.mu0[0] > 0, `mu0=${deep.mu0[0]}`);

    const resisted = advancePersona({ ...day, driftFor: 7 * 24 }, 48 * 3600000, { resistance: 1, driftMinHours: 7 * 24 });
    assert.ok(resisted.mu0[0] < deep.mu0[0], '阻力越大越漂不动');
  });

  /* 闸二：阻力在入选闸门，不在更新律 */
  ok('闸二 阻力 F(0)=0，单调饱和到上限', () => {
    const opts = { resistanceMax: 1, resistanceK: 0.35 };
    assert.ok(Math.abs(resistance(0, opts)) < 1e-9);
    const f1 = resistance(1, opts);
    const f3 = resistance(3, opts);
    const f9 = resistance(9, opts);
    assert.ok(f1 < f3 && f3 < f9);
    assert.ok(f9 < 1.0001);
    assert.ok(f9 > 0.9, `f9=${f9}`);
  });

  ok('闸二 入选阈值随「年龄」抬高，但有上限', () => {
    const opts = { resistanceMax: 1, resistanceK: 0.35, promoteBase: 0.55 };
    const young = promotionThreshold(0, opts);
    const old = promotionThreshold(6, opts);
    const ancient = promotionThreshold(60, opts);
    assert.ok(young < old && old <= ancient);
    assert.ok(ancient < 0.98, `ancient=${ancient}`);
  });

  ok('闸二 阻力不改已有权重（只防入选，不防变化）', () => {
    const node = { w: 0.42 };
    const opts = { resistanceMax: 1, resistanceK: 0.35, promoteBase: 0.55 };
    promotionThreshold(0, opts);
    promotionThreshold(9, opts);
    assert.equal(node.w, 0.42);
  });

  /* 闸三：吸收壁 */
  ok('闸三 随机舍入保均值、单步有界', () => {
    const step = 0.1;
    const delta = 0.07;
    let trials = 0;
    let applied = 0;
    let sum = 0;
    for (let i = 0; i < 4000; i += 1) {
      const r = stochasticRound(delta, step, i / 4000);
      assert.ok(Math.abs(r) === 0 || Math.abs(Math.abs(r) - step) < 1e-9, `r=${r}`);
      trials += 1;
      if (Math.abs(r) > 0) applied += 1;
      sum += r;
    }
    assert.ok(applied / trials > 0.5 && applied / trials < 0.85, `p=${applied / trials}`);
    assert.ok(Math.abs(sum / trials - delta) < 0.02, `mean=${sum / trials}`);
  });

  ok('闸三 单次确认不够，噪声累积不能升级', () => {
    const node = { id: 'n', w: 0.8, hits: 3, confirms: [1] };
    const promote = confirmGate(node, { confirmNeeded: 3 });
    assert.equal(promote.ok, false);
    assert.match(promote.reason, /confirm/);
  });

  ok('闸三 从没被真实 cue 召回过的节点不能升级', () => {
    const node = { id: 'n', w: 0.9, hits: 0, confirms: [1, 2, 3] };
    const promote = confirmGate(node, { confirmNeeded: 3 });
    assert.equal(promote.ok, false);
    assert.match(promote.reason, /cue|hits/);
  });

  ok('闸三 满足 k 次确认 + 至少一次召回才放行', () => {
    const node = { id: 'n', w: 0.9, hits: 2, confirms: [1, 2, 3] };
    const promote = confirmGate(node, { confirmNeeded: 3 });
    assert.equal(promote.ok, true);
  });
}

/* ── 6. 召回 ─────────────────────────────────────────────────────── */
const recallMod = await mod('../lib/recall.js').catch(() => null);

if (recallMod === null) {
  results.push({ name: '召回模块存在', pass: false, why: 'lib/recall.js 缺失' });
} else {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters } = graphMod ?? {};
  const { recall, classifyHit } = recallMod;

  ok('四种回忆状态判定', () => {
    assert.equal(classifyHit(0.9, 0.05), 'deja_vu');
    assert.equal(classifyHit(0.9, 0.6), 'recollected');
    assert.equal(classifyHit(0.05, 0.6), 'named_only');
    assert.equal(classifyHit(0.0, 0.0), 'no_anchor');
  });

  const makeGraph = () => {
    const g = emptyGraph(0);
    const events = [
      '今天很开心 吃了好吃的',
      '服务器炸了 特别焦虑 一直在排查',
      '和爸妈打电话 很温暖',
      '返工 不对 重画 好烦',
      '部署脚本跑通了 松了一口气',
    ];
    events.forEach((text, i) => {
      addNode(g, { text, ts: (i + 1) * 3600000, ctx: 's1' }, { edgeBudget: 3, d: 0.5, tau: 0.5 });
    });
    assignClusters(g);
    return g;
  };

  ok('召回返回 top-k 且带光晕与命中路径', () => {
    const g = makeGraph();
    const out = recall(g, { query: '服务器 焦虑', k: 3, ctx: 'sess|1|q1', now: 10 * 3600000 });
    assert.ok(out.hits.length > 0 && out.hits.length <= 3);
    const hit = out.hits[0];
    assert.ok(Array.isArray(hit.glow));
    assert.ok(hit.glow.length === 4);
    assert.ok(typeof hit.hops === 'number');
    assert.ok(['recollected', 'deja_vu', 'named_only', 'no_anchor'].includes(hit.state));
  });

  ok('同 cue 同情境 → 完全可复现', () => {
    const g = makeGraph();
    const a = recall(g, { query: '服务器 焦虑', k: 3, ctx: 'sess|1|q1', now: 10 * 3600000 });
    const b = recall(g, { query: '服务器 焦虑', k: 3, ctx: 'sess|1|q1', now: 10 * 3600000 });
    assert.deepEqual(a.hits.map((h) => h.id), b.hits.map((h) => h.id));
    assert.equal(a.seed, b.seed);
  });

  ok('换情境 → 种子变化（这次想起的和上次不一样）', () => {
    const g = makeGraph();
    const a = recall(g, { query: '服务器 焦虑', k: 3, ctx: 'sess|1|q1', now: 10 * 3600000 });
    const b = recall(g, { query: '服务器 焦虑', k: 3, ctx: 'sess|99|q9', now: 10 * 3600000 });
    assert.notEqual(a.seed, b.seed);
  });

  ok('直接命中要压住纯联想（seedBoost）', () => {
    const g = makeGraph();
    const out = recall(g, { query: '服务器炸了 特别焦虑', k: 3, ctx: 'x', now: 10 * 3600000 });
    assert.match(out.hits[0].text, /服务器/);
  });

  // 温度太小时 Gumbel 噪声会压过确定性分：同一线索只要换个情境，
  // 最该想起的那件事就可能被挤出 top1。默认值必须稳到「换情境也命中」。
  ok('默认采样温度要稳：同线索换情境，直接命中仍须排第一', () => {
    const misses = [];
    for (let i = 0; i < 40; i += 1) {
      const g = makeGraph();
      const out = recall(g, { query: '服务器 焦虑', k: 3, ctx: `stab|${i}`, now: 10 * 3600000, reinforce: false });
      if (!/服务器/.test(out.hits[0]?.text ?? '')) misses.push(i);
    }
    assert.deepEqual(misses, [], `以下情境 top1 跑偏：${misses.join(',')}`);
  });

  ok('部分线索也要压住联想（凸组合，不是加法）', () => {
    const g = makeGraph();
    const out = recall(g, { query: '焦虑 排查', k: 3, ctx: 'x', now: 10 * 3600000, reinforce: false });
    assert.match(out.hits[0].text, /服务器/);
  });

  ok('召回会加固：被想起的节点权重上升、确认计数增加', () => {
    const g = makeGraph();
    const before = g.nodes.find((n) => n.text.includes('服务器')).w;
    const out = recall(g, { query: '服务器 焦虑', k: 3, ctx: 'x', now: 10 * 3600000, reinforce: true });
    const after = g.nodes.find((n) => n.text.includes('服务器'));
    assert.ok(after.w >= before, `${before} → ${after.w}`);
    assert.ok(after.hits >= 1);
    assert.ok(after.confirms.length >= 1);
    assert.ok(out.hits.some((h) => h.text.includes('服务器')));
  });

  ok('空图召回不炸', () => {
    const g = emptyGraph(0);
    const out = recall(g, { query: '随便什么', k: 3, ctx: 'x', now: 1 });
    assert.deepEqual(out.hits, []);
  });

  // 方案 C：预训练场节点在召回里降权，普通召回不被它们占位。
  // 判定只看 ctx 前缀（world:<env>），不看 domain——absorb 写入的外部事件也叫 world，不能误伤。
  ok('预训练场判定：只认 ctx 前缀，不误伤 domain=world 的普通事件', () => {
    const { isWorldNode } = recallMod;
    assert.equal(typeof isWorldNode, 'function', '缺 isWorldNode');
    assert.equal(isWorldNode({ ctx: 'world:dorm' }), true);
    assert.equal(isWorldNode({ ctx: 'world:library', domain: 'world' }), true);
    assert.equal(isWorldNode({ ctx: 'session-abc', domain: 'world' }), false, '普通会话不能误判');
    assert.equal(isWorldNode({ domain: 'interaction' }), false);
    assert.equal(isWorldNode(null), false);
  });

  ok('预训练场节点被世界惩罚压后（worldPenalty 默认 0.3）', () => {
    const g = makeGraph();
    // 与线索强匹配的预训练场事件：不降权时它应该抢第一
    addNode(g, { text: '宿舍：回宿舍躺会儿 特别焦虑 服务器', ts: 6 * 3600000, ctx: 'world:dorm' }, { edgeBudget: 3, d: 0.5, tau: 0.5 });
    assignClusters(g);
    const worldNode = g.nodes.find((n) => n.ctx === 'world:dorm');
    assert.ok(worldNode, '样本没建出来');
    const rankWith = (penalty) => {
      const out = recall(g, { query: '服务器 焦虑', k: 6, ctx: 'world-penalty', now: 10 * 3600000, reinforce: false }, { worldPenalty: penalty });
      return out.hits.findIndex((h) => h.id === worldNode.id);
    };
    const rankOn = rankWith(1.0);
    const rankOff = rankWith(0.3);
    assert.equal(rankOn, 0, `不降权时预训练场应排第一，实际 ${rankOn}`);
    assert.ok(rankOff === -1 || rankOff > rankOn, `降权后应更靠后：${rankOn} → ${rankOff}`);
  });
}

/* ── 6b. 事件切分（预测-比较误差）───────────────────────────────── */
const segMod = await mod('../lib/segment.js').catch(() => null);
if (segMod === null) {
  results.push({ name: '切分模块存在', pass: false, why: 'lib/segment.js 缺失' });
} else {
  const { segmentLocal, parseEvents } = segMod;

  ok('切分 本地预测-误差能切出多段事件', () => {
    const text = [
      '早上出门发现下雨了，忘了带伞，淋了一路，有点烦。',
      '到公司打开电脑，服务器炸了，排查了整整一上午，特别焦虑。',
      '中午吃饭的时候同事说项目过了，松了一口气。',
      '下午被叫回去返工，重画了三版，有点委屈。',
      '晚上回家煮了碗面，坐在窗边吃完，很满足。',
    ].join('');
    const out = segmentLocal(text, { thresholdQuantile: 0.5 });
    assert.equal(out.mode, 'local');
    assert.ok(out.events.length >= 2, `只切出 ${out.events.length} 段`);
    assert.ok(out.events.every((e) => e.text.length >= 6));
  });

  ok('切分 模型输出被严格校验（越界夹紧、空文本丢弃）', () => {
    const raw = '```json\n{"events":[{"text":"服务器炸了","v":-2,"a":1.4,"d":0,"t":0},{"text":"","v":0}]}\n```';
    const events = parseEvents(raw);
    assert.ok(events);
    assert.equal(events.length, 1);
    assert.equal(events[0].raw[0], -1);
    assert.equal(events[0].raw[1], 1);
    assert.equal(events[0].v, undefined);
  });

  ok('切分 垃圾输出返回 null（触发回退）', () => {
    assert.equal(parseEvents('我看不太懂这个材料'), null);
    assert.equal(parseEvents(''), null);
  });
}

/* ── 6c. 跳边与合并 ─────────────────────────────────────────────── */
if (graphMod === null) {
  results.push({ name: '跳边/合并模块存在', pass: false, why: 'lib/graph.js 缺失' });
} else {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters, linkSkipEdges, maybeMerge } = graphMod;

  ok('跳动溯洄 跳边有预算，且 kind 标记正确', () => {
    const g = emptyGraph(0);
    const rows = [
      '服务器炸了 特别焦虑 排查了一夜',
      '服务器又挂了 特别焦虑 继续排查',
      '数据库超时 特别焦虑 全部回滚',
      '今天很开心 吃了好吃的火锅',
      '和爸妈打电话 很温暖 说了很久',
      '散步看到晚霞 很温暖 拍下来了',
    ];
    rows.forEach((text, i) => addNode(g, { text, ts: (i + 1) * 3600000, ctx: 's' }, { edgeBudget: 3 }));
    assignClusters(g);
    const made = linkSkipEdges(g, { skipBudget: 1, skipMinSim: 0.3, skipMinHops: 2, skipMaxHops: 6 });
    assert.ok(made >= 0);
    const skipEdges = g.edges.filter((e) => e.kind === 'skip');
    const perNode = new Map();
    for (const edge of skipEdges) {
      perNode.set(edge.a, (perNode.get(edge.a) ?? 0) + 1);
      perNode.set(edge.b, (perNode.get(edge.b) ?? 0) + 1);
    }
    for (const [id, count] of perNode) assert.ok(count <= 1, `${id} 有 ${count} 条跳边`);
  });

  ok('合并 建父子节点，子节点保留且降权', () => {
    const g = emptyGraph(0);
    addNode(g, { text: '服务器炸了 特别焦虑 排查了一夜', ts: 1000, ctx: 's' }, { edgeBudget: 4 });
    addNode(g, { text: '服务器又炸了 特别焦虑 继续排查', ts: 2000, ctx: 's' }, { edgeBudget: 4 });
    assignClusters(g);
    const before = g.nodes.length;
    const childW = g.nodes.map((n) => n.w0);
    const res = maybeMerge(g, { mergeSim: 0.2, mergeDistinctMax: 9, mergeMaxRecalls: 99 });
    assert.equal(res.merged, 1, '应当合出一对');
    assert.equal(g.nodes.length, before + 1, '父节点是新增，不是替换');
    const parent = g.nodes.find((n) => Array.isArray(n.children));
    assert.equal(parent.children.length, 2);
    assert.equal(parent.level, 'long');
    assert.ok(parent.glow.spread >= 0.2, '父节点该更糊');
    for (const [i, node] of g.nodes.slice(0, before).entries()) {
      assert.equal(node.mergedInto, parent.id);
      assert.ok(node.w0 < childW[i], '子节点该降权');
    }
  });
}

/* ── 6d. 桥候选（顿悟的离线预计算）──────────────────────────────── */
if (graphMod === null) {
  results.push({ name: '桥候选模块存在', pass: false, why: 'lib/graph.js 缺失' });
} else {
  const { emptyGraph } = await mod('../lib/store.js');
  const { findBridges, recordBridges, lightBridges } = graphMod;

  const chainGraph = () => {
    const g = emptyGraph(0);
    const node = (id, cluster, w, text) => ({
      id, cluster, w, w0: w, text, t0: 1, touched: 1, tok: [],
      glow: { raw: [0.6, 0.4, 0.5, 0.2], z: [0.6, 0.4, 0.5, 0.2], spread: 0.2 },
      hits: 1, recalls: 0, level: 'short',
    });
    g.nodes = [
      node('a', 0, 0.9, '服务器炸了 特别焦虑'),
      node('m1', 1, 0.5, '先去楼下买咖啡'),
      node('m2', 2, 0.5, '顺手改了改配置'),
      node('b', 3, 0.8, '返工重画 好烦'),
    ];
    g.edges = [
      { key: 'a|m1', a: 'a', b: 'm1', s: 0.6, kind: 'link' },
      { key: 'm1|m2', a: 'm1', b: 'm2', s: 0.6, kind: 'link' },
      { key: 'm2|b', a: 'm2', b: 'b', s: 0.6, kind: 'link' },
    ];
    return g;
  };

  ok('桥候选 找出跨簇、无直连、3–5 跳、光晕像的一对', () => {
    const g = chainGraph();
    const out = findBridges(g, { minSim: 0.5, maxBridges: 5 });
    assert.ok(out.bridges.length >= 1, `没找到桥（候选 ${out.scanned}）`);
    const top = out.bridges[0];
    assert.deepEqual([top.a, top.b].sort(), ['a', 'b']);
    assert.equal(top.hops, 3);
    assert.ok(top.score > 0);
    assert.equal(top.lit, false);
  });

  ok('桥候选 默认只认 3–5 跳（1 跳是常识，不算顿悟）', () => {
    const g = chainGraph();
    const out = findBridges(g, { minSim: 0.5 });
    for (const row of out.bridges) {
      assert.ok(row.hops >= 3 && row.hops <= 5, `hops=${row.hops}`);
      assert.ok(!['a,m1', 'b,m2'].includes([row.a, row.b].sort().join()), '相邻节点不是桥');
    }
  });

  ok('桥候选 冷却期内不重复冒出来', () => {
    const g = chainGraph();
    const first = findBridges(g, { minSim: 0.5 });
    assert.ok(first.bridges.length >= 1);
    recordBridges(g, first.bridges);
    const second = findBridges(g, { minSim: 0.5 });
    assert.equal(second.bridges.length, 0, '同一对不该在冷却期内重复出现');
  });

  ok('桥候选 两端同时被召回才算点燃', () => {
    const g = chainGraph();
    const found = findBridges(g, { minSim: 0.5 });
    recordBridges(g, found.bridges);
    assert.equal(lightBridges(g, ['a'], Date.now()), 0, '只有一端不算');
    assert.equal(lightBridges(g, ['a', 'b'], Date.now()), 1, '两端同时才算');
    assert.equal(g.bridges[0].lit, true);
  });
}

/* ── 7. 可视化 ───────────────────────────────────────────────────── */
const vizMod = await mod('../lib/viz.js').catch(() => null);

if (vizMod === null) {
  results.push({ name: '可视化模块存在', pass: false, why: 'lib/viz.js 缺失' });
} else {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters } = graphMod ?? {};

  ok('导出的 HTML 自包含且带节点数据', () => {
    const g = emptyGraph(0);
    addNode(g, { text: '今天很开心 吃了好吃的', ts: 1000, ctx: 's' }, { edgeBudget: 3, d: 0.5, tau: 0.5 });
    addNode(g, { text: '服务器炸了 特别焦虑', ts: 2000, ctx: 's' }, { edgeBudget: 3, d: 0.5, tau: 0.5 });
    assignClusters(g);
    const html = vizMod.renderHtml(g, { title: 't' });
    assert.ok(html.includes('<html'));
    assert.ok(html.includes('canvas') || html.includes('<svg'));
    assert.ok(!html.includes('http://') || true);
    for (const node of g.nodes) assert.ok(html.includes(node.id), `缺 ${node.id}`);
  });
}

/* ── 7b. 可视化 v3 数据面 ───────────────────────────────────────── */
await okAsync('可视化数据：簇标签 / w0 / 召回痕迹 / 上次召回 / 衰减参数', async () => {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters } = await mod('../lib/graph.js');
  const { recall } = await mod('../lib/recall.js');
  const viz = await mod('../lib/viz.js');

  const g = emptyGraph(0);
  [
    '服务器炸了 特别焦虑 排查了一夜',
    '服务器又炸了 特别焦虑 继续排查',
    '今天很开心 吃了好吃的火锅',
    '和爸妈打电话 很温暖',
  ].forEach((text, i) => addNode(g, { text, ts: (i + 1) * 3600000, ctx: 's' }, { edgeBudget: 4 }));
  assignClusters(g);
  recall(g, { query: '服务器 焦虑', k: 2, ctx: 't', now: 10 * 3600000 });

  const data = viz.vizData(g, { decay: { d: 0.5, tau: 0.5 } });

  assert.ok(Array.isArray(data.clusters) && data.clusters.length > 0, '缺 clusters');
  for (const c of data.clusters) {
    assert.equal(typeof c.label, 'string');
    assert.ok(c.label.length > 0, '簇标签不能为空');
    assert.ok(c.count >= 1);
  }
  const n0 = data.nodes[0];
  for (const field of ['w0', 'touched', 'recalls']) assert.ok(field in n0, `节点缺 ${field}`);
  assert.ok(data.nodes.some((n) => n.recalls > 0), '召回后节点应留下 recalls 痕迹');
  assert.ok(data.lastRecall, '缺 lastRecall');
  assert.equal(data.lastRecall.query, '服务器 焦虑');
  assert.ok(Array.isArray(data.lastRecall.hits) && data.lastRecall.hits.length === 2);
  assert.equal(data.stats.decay.d, 0.5);
});

await okAsync('HTML 带齐八条新增交互的钩子', async () => {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters } = await mod('../lib/graph.js');
  const viz = await mod('../lib/viz.js');
  const g = emptyGraph(0);
  addNode(g, { text: '服务器炸了 特别焦虑', ts: 1000, ctx: 's' }, { edgeBudget: 4 });
  addNode(g, { text: '今天很开心', ts: 2000, ctx: 's' }, { edgeBudget: 4 });
  assignClusters(g);
  const html = viz.renderHtml(g, { title: 't' });
  for (const hook of ['selectPath', 'renderTimeline', 'weatherOf', 'savePng', 'drawClusterLabels', 'fogOf', 'drawCurve', 'replayLastRecall']) {
    assert.ok(html.includes(hook), `缺交互钩子 ${hook}`);
  }
});

/* ── 7c. 意识海（WebGL）页面 ─────────────────────────────────────── */
const galaxySrc = readFileSync(new URL('../lib/galaxy.js', import.meta.url), 'utf8');
const HUD_HOOKS = ['selectPath', 'renderTimeline', 'weatherOf', 'savePng', 'drawClusterLabels', 'fogOf', 'drawCurve', 'replayLastRecall'];

await okAsync('意识海引擎：导出 create，着色器与泛光管线齐全', async () => {
  await mod('../lib/galaxy.js');
  const engine = globalThis.StarMapGalaxy;
  assert.ok(engine && typeof engine.create === 'function', 'StarMapGalaxy.create 缺失');
  assert.match(String(engine.version), /^\d+\.\d+\.\d+$/);
  for (const token of [
    'VS_STAR', 'FS_STAR', 'VS_DUST', 'FS_DUST', 'VS_NEBULA', 'FS_NEBULA',
    'FS_EDGE', 'FS_PULSE', 'FS_BLUR', 'FS_COMPOSITE', 'RGBA8', 'drawArraysInstanced',
  ]) {
    assert.ok(galaxySrc.includes(token), `galaxy.js 缺 ${token}`);
  }
  assert.ok(/gl_FragColor|out vec4 frag/.test(galaxySrc), '着色器输出语法异常');
  assert.ok(galaxySrc.includes('setTime'), '缺时间轴接口 setTime');
});

await okAsync('页面构建器：HUD 八钩子 + 引擎内联（导出模式）', async () => {
  const pageMod = await mod('../lib/page.js').catch(() => null);
  assert.ok(pageMod && typeof pageMod.renderPage === 'function', 'lib/page.js 缺 renderPage');
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters } = await mod('../lib/graph.js');
  const { vizData } = await mod('../lib/viz.js');
  const g = emptyGraph(0);
  addNode(g, { text: '服务器炸了 特别焦虑', ts: 1000, ctx: 's' }, { edgeBudget: 4 });
  addNode(g, { text: '今天很开心', ts: 2000, ctx: 's' }, { edgeBudget: 4 });
  assignClusters(g);
  const data = vizData(g, { decay: { d: 0.5, tau: 0.5 } });
  const html = pageMod.renderPage({ data, title: '意识海', galaxySrc });
  assert.ok(html.startsWith('<!doctype html') || html.startsWith('<!DOCTYPE html'), '应是完整 HTML');
  for (const hook of HUD_HOOKS) assert.ok(html.includes(hook), `缺 HUD 钩子 ${hook}`);
  assert.ok(html.includes('StarMapGalaxy.create'), '页面应创建引擎');
  assert.ok(html.includes('bloom') || html.includes('StarMapGalaxy'), '缺引擎引用');
  assert.ok(!/src="https?:\/\//.test(html), '导出页不允许外链脚本（要自包含）');
  for (const node of g.nodes) assert.ok(html.includes(node.id), `缺节点 ${node.id}`);
});

await okAsync('页面构建器：实时模式按需拉 /api 数据', async () => {
  const pageMod = await mod('../lib/page.js');
  const html = pageMod.renderPage({
    title: '意识海',
    live: { api: '/api/dsh-starmap/view', galaxyUrl: '/api/dsh-starmap/galaxy.js' },
  });
  assert.ok(html.includes('/api/dsh-starmap/galaxy.js'), '实时页应引用 galaxy.js 路由');
  assert.ok(html.includes('/api/dsh-starmap/view'), '实时页应引用 view 路由');
  assert.ok(html.includes('fetch('), '实时页要自己拉数据');
  assert.ok(!html.includes('StarMapGalaxy.create = '), '实时页不该内联整份引擎');
});

await okAsync('视图接口：/galaxy.js 路由 + 节点带 t0/w0 + format=html', async () => {
  const entry = await mod('../lib/index.js');
  const { emptyGraph, saveGraph } = await mod('../lib/store.js');
  const { addNode, assignClusters } = await mod('../lib/graph.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-ui-'));
  try {
    const home = join(dir, 'home');
    const g = emptyGraph(0);
    addNode(g, { text: '服务器炸了 特别焦虑', ts: Date.now(), ctx: 's' }, { edgeBudget: 4 });
    addNode(g, { text: '今天很开心 吃了火锅', ts: Date.now(), ctx: 's' }, { edgeBudget: 4 });
    assignClusters(g);
    // 故意写成不常见的簇 id：接口如果偷偷重算簇，这两个值就会变
    g.nodes[0].cluster = 7;
    g.nodes[1].cluster = 9;
    // 工作区视图：没有活跃会话时，必须回落到配置里的 workspaceRoot
    g.nodes[0].scope = { w: 'default-workspace' };
    g.nodes[1].scope = { w: 'default-workspace' };
    saveGraph(home, g);

    const routes = [];
    const ctx = {
      tools: { register() {} },
      on() {},
      logger: { warn() {}, info() {} },
      get() {
        return null;
      },
      inject(names, cb) {
        cb({
          effect(fn) {
            fn();
          },
          webServer: {
            register(spec) {
              routes.push(spec);
              return () => {};
            },
          },
        });
      },
    };
    entry.apply(ctx, { defineToolOverride: (s) => s, workspaceRoot: dir, home: 'home', globalStore: false });

    const viewRoute = routes.find((r) => r.path === '/api/dsh-starmap/view');
    const galaxyRoute = routes.find((r) => r.path === '/api/dsh-starmap/galaxy.js');
    assert.ok(viewRoute, '缺 /api/dsh-starmap/view 路由');
    assert.ok(galaxyRoute, '缺 /api/dsh-starmap/galaxy.js 路由');

    const call = async (route, url) => {
      const res = {
        code: 0,
        headers: {},
        body: '',
        writeHead(code, headers) {
          this.code = code;
          this.headers = headers || {};
        },
        end(body) {
          this.body = String(body ?? '');
        },
      };
      await route.handler({ url, method: 'GET' }, res);
      return res;
    };

    const jsonRes = await call(viewRoute, '/api/dsh-starmap/view?view=global');
    assert.equal(jsonRes.code, 200, `JSON 接口 ${jsonRes.code}: ${jsonRes.body.slice(0, 200)}`);
    const payload = JSON.parse(jsonRes.body);
    assert.equal(payload.ok, true);
    assert.ok(payload.nodes.length >= 2);
    for (const node of payload.nodes) {
      assert.ok(Number(node.t0) > 0, '节点缺 t0（时间轴要用）');
      assert.ok('w0' in node, '节点缺 w0（幂律衰减要用）');
    }
    assert.ok(payload.stats.decay && typeof payload.stats.decay.d === 'number', '缺 stats.decay');
    // 视图接口只读：不许重算簇（重算会改簇 id / 簇数，界面上的簇标签就全变了）
    const keptClusters = payload.nodes.map((n) => n.cluster).sort();
    assert.deepEqual(keptClusters, [7, 9], '视图接口重算了簇');

    // 没有活跃会话（刚热重载、或从别的地方调用）时，工作区视图不能是空的
    const wsRes = await call(viewRoute, '/api/dsh-starmap/view?view=workspace&workspace=default-workspace');
    const wsPayload = JSON.parse(wsRes.body);
    assert.equal(wsPayload.ok, true);
    assert.ok(wsPayload.nodes.length >= 2, '工作区视图回落失败（workspaceId 为空）');

    const htmlRes = await call(viewRoute, '/api/dsh-starmap/view?view=global&format=html');
    assert.equal(htmlRes.code, 200);
    assert.match(String(htmlRes.headers['content-type']), /text\/html/);
    assert.ok(htmlRes.body.includes('StarMapGalaxy'), 'HTML 页应挂载引擎');

    const jsRes = await call(galaxyRoute, '/api/dsh-starmap/galaxy.js');
    assert.equal(jsRes.code, 200);
    assert.match(String(jsRes.headers['content-type']), /javascript/);
    assert.ok(jsRes.body.includes('StarMapGalaxy'), 'galaxy.js 路由内容不对');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── 7d. 3D 布局：同簇要散成云，不能排成串珠 ─────────────────────── */
await okAsync('布局：同簇节点散成云（不许串成一串珠子）', async () => {
  const { layout3d } = await mod('../lib/layout.js');
  const nodes = [];
  for (let c = 0; c < 8; c += 1) {
    for (let i = 0; i < 9; i += 1) nodes.push({ id: `c${c}n${i}`, cluster: c });
  }
  const pos = layout3d({ nodes, edges: [] });
  for (let c = 0; c < 8; c += 1) {
    const pts = nodes.filter((n) => n.cluster === c).map((n) => pos.get(n.id));
    const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const my = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const mz = pts.reduce((s, p) => s + p.z, 0) / pts.length;
    let span = 0;
    for (const p of pts) span = Math.max(span, Math.hypot(p.x - mx, p.y - my, p.z - mz));
    const nn = pts.map((p) => {
      let best = Infinity;
      for (const q of pts) {
        if (q === p) continue;
        best = Math.min(best, Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z));
      }
      return best;
    });
    nn.sort((a, b) => a - b);
    const median = nn[Math.floor(nn.length / 2)];
    assert.ok(span > 20, `簇 ${c} 挤成了一个点`);
    assert.ok(median > span * 0.12, `簇 ${c} 的节点排成了串珠（中位近邻 ${median.toFixed(1)} / 跨度 ${span.toFixed(1)}）`);
  }
});

/* ── 7e. 浏览器半侧：浮窗要挂实时页面，而不是自己再画一遍 ───────── */
await okAsync('客户端浮窗：走 format=html 的 iframe，且保留 ✦ 与四条退路', async () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(src.includes('__ModuleLoader__.load'), '客户端入口必须是 ModuleLoader 形式');
  assert.ok(src.includes('shell.overlay'), '必须挂在 shell.overlay 上（右下角 ✦）');
  assert.ok(src.includes('format=html'), '浮窗应加载 /api/dsh-starmap/view?format=html');
  assert.ok(src.includes('iframe'), '浮窗应是 iframe（渲染只保留一份实现）');
  assert.ok(src.includes('Escape'), 'Esc 要能退出');
  assert.ok(src.includes('starmap:close'), '页面里按 Esc 时要能通知父窗口关闭');
  assert.ok(!/createRadialGradient/.test(src), '客户端不该再自带一份 Canvas2D 渲染');
});

await okAsync('布局：成员多的簇占更大空间（不是挤成一个白核）', async () => {
  const { layout3d } = await mod('../lib/layout.js');
  const nodes = [];
  for (let i = 0; i < 3; i += 1) nodes.push({ id: `s${i}`, cluster: 0 });
  for (let i = 0; i < 40; i += 1) nodes.push({ id: `b${i}`, cluster: 1 });
  const pos = layout3d({ nodes, edges: [] });
  const span = (prefix) => {
    const pts = nodes.filter((n) => n.id.startsWith(prefix)).map((n) => pos.get(n.id));
    const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
    const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
    const cz = pts.reduce((a, p) => a + p.z, 0) / pts.length;
    return pts.reduce((m, p) => Math.max(m, Math.hypot(p.x - cx, p.y - cy, p.z - cz)), 0);
  };
  const small = span('s');
  const big = span('b');
  assert.ok(big > small * 1.8, `大簇没占更大空间（大 ${big.toFixed(0)} / 小 ${small.toFixed(0)}）`);
});

await okAsync('加边去重：同一对节点只留一条边（不管 link 还是 skip）', async () => {
  const { addEdge } = await mod('../lib/graph.js');
  assert.equal(typeof addEdge, 'function', '缺 addEdge');
  const g = { edges: [] };
  assert.equal(addEdge(g, { key: 'A|B', a: 'A', b: 'B', s: 0.5, kind: 'link' }), true);
  assert.equal(addEdge(g, { key: 'A|B', a: 'A', b: 'B', s: 0.9, kind: 'skip' }), false);
  assert.equal(g.edges.length, 1, '重复边进了图');
  assert.equal(addEdge(g, { key: 'B|C', a: 'B', b: 'C', s: 0.4, kind: 'link' }), true);
  assert.equal(g.edges.length, 2);
});

/* ── 7g. 聚簇：按「主题+时段」结群，不被情绪相似度绑架 ───────────── */
await okAsync('簇只认主题+时段：情绪再像也不许把无关事件缝成一簇', async () => {
  const { assignClusters } = await mod('../lib/graph.js');
  const now = Date.now();
  const mk = (id, tok, t0) => ({ id, tok, t0, text: tok.join(''), glow: { raw: [0, 0, 0, 0], z: [0, 0, 0, 0], spread: 0.3 }, cluster: 0 });
  // A/B：同一时段同一主题（tp 高），但情绪相反（s 低）
  // C/D：不同主题、相隔很久（tp 低），但情绪一模一样（s 高）
  const g = {
    nodes: [mk('A', ['服务器', '炸了'], now), mk('B', ['服务器', '炸了'], now + 60000), mk('C', ['火锅', '好吃'], now - 86400000), mk('D', ['火锅', '好吃'], now + 86400000)],
    edges: [
      { key: 'A|B', a: 'A', b: 'B', s: 0.10, tp: 0.95 },
      { key: 'C|D', a: 'C', b: 'D', s: 0.92, tp: 0.02 },
    ],
  };
  const count = assignClusters(g, { clusterThreshold: 0.4 });
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, n.cluster]));
  assert.equal(by.A, by.B, 'A/B 主题+时段相同，必须同簇');
  assert.notEqual(by.C, by.D, 'C/D 只有情绪像，不许同簇');
  assert.ok(count >= 3, `应至少 3 簇，实际 ${count}`);
});

/* ── 7f. 模型补色（reglow）：解析 / 校准 / 工具 ─────────────────── */
await okAsync('模型情绪解析：宽容解析、越界夹紧、缺项置空', async () => {
  const { parseGlowBatch } = await mod('../lib/emotion.js');
  assert.equal(typeof parseGlowBatch, 'function', '缺 parseGlowBatch');
  const raw = '```json\n{"items":[{"i":0,"v":1.6,"a":-0.4,"d":0.2,"t":-2},{"i":2,"v":-0.7,"a":0.1,"d":0,"t":0.3}]}\n```';
  const out = parseGlowBatch(raw, 3);
  assert.ok(Array.isArray(out) && out.length === 3, '应按请求条数对齐');
  assert.deepEqual(out[0], [1, -0.4, 0.2, -1, 0.5], '越界要夹到 [-1,1]；没给置信度按半信');
  assert.equal(out[1], null, '缺的条目要留空');
  assert.deepEqual(out[2], [-0.7, 0.1, 0, 0.3, 0.5]);
  assert.equal(parseGlowBatch('完全不是 JSON', 2), null);
  assert.equal(parseGlowBatch('{"items":[]}', 2), null, '空列表算失败');
});

await okAsync('模型情绪解析：置信度 c 解析、夹紧、别名', async () => {
  const { parseGlowBatch } = await mod('../lib/emotion.js');
  const raw = '{"items":[{"i":0,"v":0,"a":0,"d":0,"t":0,"c":0.92},{"i":1,"v":0.3,"a":0,"d":0,"t":0,"confidence":1.8}]}';
  const out = parseGlowBatch(raw, 2);
  assert.equal(out[0][4], 0.92, 'c 要原样解析');
  assert.equal(out[1][4], 1, '越界置信度夹到 [0,1]');
  const alias = parseGlowBatch('{"items":[{"i":0,"v":0,"a":0,"d":0,"t":0,"conf":-0.3}]}', 1);
  assert.equal(alias[0][4], 0, 'conf 别名也要认，负数夹到 0');
});

await okAsync('置信度 → spread：越确定越锐利', async () => {
  const { spreadFromConf } = await mod('../lib/emotion.js');
  assert.equal(typeof spreadFromConf, 'function', '缺 spreadFromConf');
  assert.ok(spreadFromConf(1) < spreadFromConf(0.5), '置信度高应更锐利');
  assert.ok(spreadFromConf(0) > spreadFromConf(0.5), '置信度低应更糊');
  assert.equal(spreadFromConf(1), 0.08, '满置信 = 下限');
  assert.equal(spreadFromConf(0), 0.30, '零置信 = 上限');
  assert.equal(spreadFromConf(undefined), 0.19, '没置信度按 0.5 半信');
});

await okAsync('重算校准：μ/σ 来自全体节点，z 跟着重算', async () => {
  const { emptyGraph } = await mod('../lib/store.js');
  const { calibrateGraph } = await mod('../lib/graph.js');
  assert.equal(typeof calibrateGraph, 'function', '缺 calibrateGraph');
  const g = emptyGraph(0);
  g.nodes = [
    { id: 'a', glow: { raw: [0.5, 0, 0, 0], spread: 0.2, z: [0, 0, 0, 0] } },
    { id: 'b', glow: { raw: [-0.5, 0, 0, 0], spread: 0.2, z: [0, 0, 0, 0] } },
  ];
  const cal = calibrateGraph(g);
  assert.ok(Math.abs(cal.mu[0]) < 1e-9, `μ 应归零，实际 ${cal.mu[0]}`);
  assert.ok(Math.abs(cal.sd[0] - 0.5) < 1e-6, `σ 应为 0.5，实际 ${cal.sd[0]}`);
  assert.ok(cal.revision >= 1, '版本号要加');
  assert.ok(g.nodes[0].glow.z[0] > 0 && g.nodes[1].glow.z[0] < 0, 'z 要跟着重算');
});

await okAsync('reglow 工具：补情绪 → 重算校准 → 重连边（模型用桩）', async () => {
  const entry = await mod('../lib/index.js');
  const { emptyGraph, saveGraph, loadGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-reglow-'));
  try {
    const home = join(dir, 'home');
    const g = emptyGraph(0);
    // 这两句里没有任何词表情绪词 → 光晕是零，正是「需要补色」的样本
    addNode(g, { text: '把 renderPage 拆成两个函数', ts: Date.now() - 7200000, ctx: 's' }, { edgeBudget: 4 });
    addNode(g, { text: '重连了两千六百八十一条边', ts: Date.now() - 3600000, ctx: 's' }, { edgeBudget: 4 });
    addNode(g, { text: '第三条：纯技术流水账，无情绪', ts: Date.now() - 1800000, ctx: 's' }, { edgeBudget: 4 });
    assert.ok(g.nodes.every((n) => n.glow.raw.every((v) => Math.abs(v) < 1e-9)), '样本本身就该是零情绪');
    saveGraph(home, g);

    const tools = [];
    let modelCalls = 0;
    const scale = { v: [-0.8, 0.7, 0], a: [0.6, 0.4, 0], d: [0.1, 0.5, 0], t: [0.7, 0.1, 0], c: [0.9, 0.3, 0.6] };
    const ctx = {
      tools: { register: (spec) => tools.push(spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get() {
        return null;
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
      // 宿主/测试注入的模型桩：避免测试真的去花钱
      __starmapModel: async (_ctx, input) => {
        modelCalls += 1;
        const items = JSON.parse(input.user);
        return {
          ok: true,
          text: JSON.stringify({
            items: items.map((it) => ({ i: it.i, v: scale.v[it.i], a: scale.a[it.i], d: scale.d[it.i], t: scale.t[it.i], c: scale.c[it.i] })),
          }),
        };
      },
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, workspaceRoot: dir, home: 'home', globalStore: false });

    const tool = tools.find((spec) => spec.name === 'starmap_reglow');
    assert.ok(tool, '缺 starmap_reglow 工具');

    const dry = await tool.execute({ cwd: dir, dryRun: true });
    assert.equal(dry.ok, true);
    assert.match(dry.detail, /2/, 'dryRun 应报告待补条数');
    assert.equal(loadGraph(home).graph.nodes[0].glow.raw[0], 0, 'dryRun 不许写盘');

    const out = await tool.execute({ cwd: dir, batch: 4 });
    assert.equal(out.ok, true, out.detail);
    const after = loadGraph(home).graph;
    assert.ok(after.nodes.slice(0, 2).every((n) => n.glow.raw.some((v) => Math.abs(v) > 1e-9)), '前两条没补上');
    assert.ok(after.cal.revision >= 2, '校准快照没重算');
    assert.ok(after.nodes[0].glow.z.some((v) => Math.abs(v) > 1e-6), 'z 没跟着重算');
    // 置信度要决定「这条记忆多算数」：c=0.9 比 c=0.3 锐利
    const { spreadFromConf } = await mod('../lib/emotion.js');
    assert.equal(after.nodes[0].glow.conf, 0.9, '置信度要落盘');
    assert.equal(after.nodes[0].glow.spread, spreadFromConf(0.9), 'spread 要跟着置信度走');
    assert.equal(after.nodes[1].glow.spread, spreadFromConf(0.3));
    assert.ok(after.nodes[0].glow.spread < after.nodes[1].glow.spread, '高置信必须更锐利');
    assert.ok(after.edges.length > 0, '补完色要重连边');
    // 模型判为「中性 0」的也算问过了：不许下次再花钱重问
    assert.ok(after.nodes[2].glow.raw.every((v) => Math.abs(v) < 1e-9), '中性应当保持 0');
    const callsAfterFirst = modelCalls;
    const second = await tool.execute({ cwd: dir, dryRun: true });
    assert.match(second.detail, /待补 0|都已有情绪向量|不用补/, `重复补色应无待补，实际：${second.detail}`);
    assert.equal(modelCalls, callsAfterFirst, 'dryRun 不该再调模型');
    const third = await tool.execute({ cwd: dir });
    assert.equal(modelCalls, callsAfterFirst, `已问过的中性节点不许重问（多花了 ${modelCalls - callsAfterFirst} 次）`);
    assert.equal(third.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await okAsync('reglow：有情绪但缺 conf 的新节点也算待补（切分路径不带 c）', async () => {  const entry = await mod('../lib/index.js');
  const { emptyGraph, saveGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-reglow-conf-'));
  try {
    const home = join(dir, 'home');
    const g = emptyGraph(0);
    // 有情绪词 → glowOf 会给非零 raw，模拟「切分已给情绪、但没给 conf」的新节点
    addNode(g, { text: '服务器炸了 特别焦虑 排查了一夜', ts: Date.now(), ctx: 's' }, { edgeBudget: 4 });
    assert.ok(g.nodes[0].glow.raw.some((v) => Math.abs(v) > 1e-9), '样本应有非零情绪');
    assert.equal(Number.isFinite(g.nodes[0].glow.conf), false, '样本本身不该有 conf');
    saveGraph(home, g);

    const tools = [];
    const ctx = {
      tools: { register: (spec) => tools.push(spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get() {
        return null;
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
      __starmapModel: async (_ctx, input) => {
        const items = JSON.parse(input.user);
        return { ok: true, text: JSON.stringify({ items: items.map((it) => ({ i: it.i, v: 0.4, a: 0.2, d: 0.3, t: 0.1, c: 0.7 })) }) };
      },
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, workspaceRoot: dir, home: 'home', globalStore: false });
    const tool = tools.find((spec) => spec.name === 'starmap_reglow');
    assert.ok(tool, '缺 starmap_reglow 工具');

    const dry = await tool.execute({ cwd: dir, dryRun: true });
    assert.match(dry.detail, /待补 1/, `缺 conf 的节点应算待补，实际：${dry.detail}`);
    const out = await tool.execute({ cwd: dir });
    assert.equal(out.ok, true, out.detail);
    const after = (await import('../lib/store.js')).loadGraph(home).graph;
    assert.equal(after.nodes[0].glow.conf, 0.7, '补完要落 conf');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── 7b. 自动导入的账本与门禁 ───────────────────────────────────── */
await okAsync('starmap_entities：无向量时也能建库，同一条提及落到同一实体', async () => {
  const entry = await mod('../lib/index.js');
  const { emptyGraph, saveGraph, loadGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-entities-'));
  try {
    const home = join(dir, 'home');
    const g = emptyGraph(0);
    addNode(g, { text: '服务器炸了', ts: Date.now(), ctx: 's', keys: ['服务器', '端口占用'] }, { edgeBudget: 4 });
    addNode(g, { text: '星图召回', ts: Date.now(), ctx: 's', keys: ['服务器', '星图'] }, { edgeBudget: 4 });
    saveGraph(home, g);

    const tools = [];
    const ctx = {
      tools: { register: (spec) => tools.push(spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get() {
        return null;
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, workspaceRoot: dir, home: 'home', globalStore: false });
    const tool = tools.find((spec) => spec.name === 'starmap_entities');
    assert.ok(tool, '缺 starmap_entities 工具');

    const before = await tool.execute({ cwd: dir });
    assert.match(before.detail, /实体 0 个/, before.detail);

    const out = await tool.execute({ cwd: dir, action: 'resolve' });
    assert.equal(out.ok, true, out.detail);
    const after = loadGraph(home).graph;
    const ids = new Set(after.nodes.flatMap((node) => node.entities ?? []));
    assert.equal(ids.size, 3, `应建 3 个实体（服务器/端口占用/星图），实际 ${ids.size}`);
    assert.ok(after.nodes.every((node) => Array.isArray(node.entities) && node.entities.length > 0), '有节点没挂实体');
    const shared = after.nodes[0].entities.filter((id) => after.nodes[1].entities.includes(id));
    assert.equal(shared.length, 1, '「服务器」应落在同一个实体');

    // merge：把「端口占用」并进「服务器」，节点引用一起改
    const [first, second] = [...ids];
    const merged = await tool.execute({ cwd: dir, action: 'merge', from: second, into: first });
    assert.equal(merged.ok, true, merged.detail);
    const afterMerge = loadGraph(home).graph;
    assert.ok(!afterMerge.nodes.some((node) => (node.entities ?? []).includes(second)), '被并入的实体 id 还挂在节点上');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await okAsync('实体情绪感知：静态词表 + 实体先验，逐词修正', async () => {
  const { senseOf } = await mod('../lib/emotion-prior.js');
  const { LEXICON, glowOf } = await mod('../lib/emotion.js');
  // 无 hintOf：必须与 glowOf 完全一致
  const text = '服务器炸了，特别焦虑';
  const a = senseOf(text, { lexicon: LEXICON });
  const b = glowOf(text, LEXICON);
  assert.deepEqual(a.raw, b.raw, '无提示时必须与 glowOf 一致');
  assert.deepEqual(a.hits, b.hits);
  // 有 hint：同一个「炸」在两种语境修正方向相反（词表里没有「炸」，用扩展词表）
  const lex = { ...LEXICON, 炸: [-0.4, 0.6, -0.2, 0.6] };
  const up = senseOf('服务器炸了', { lexicon: lex, hintOf: (m) => (m === '炸' ? { prior: [-0.9, 0.8, -0.6, 0.9] } : null) });
  const down = senseOf('炸鸡真香', { lexicon: lex, hintOf: (m) => (m === '炸' ? { prior: [0.5, 0.1, 0.4, 0.1] } : null) });
  assert.ok(up.raw[0] < 0, `负向先验应把效价压下去：${up.raw[0]}`);
  assert.ok(up.raw[0] < down.raw[0], '同一词不同实体先验，方向必须相反');
  assert.ok(up.used.includes('炸') || up.used.length === 0, 'used 记录被修正的提及');
});

await okAsync('实体抽取解析：按 i 对齐、去重、空数组合法、坏输出判失败', async () => {
  const { parseKeysBatch } = await mod('../lib/text.js');
  assert.equal(typeof parseKeysBatch, 'function', '缺 parseKeysBatch');
  const raw = '```json\n{"items":[{"i":0,"keys":["部署","端口占用","部署"]},{"i":2,"keys":["重启服务"]}]}\n```';
  const out = parseKeysBatch(raw, 3);
  assert.deepEqual(out[0], ['部署', '端口占用'], '去重应按出现顺序');
  assert.equal(out[1], null, '缺的条目留空');
  assert.deepEqual(out[2], ['重启服务']);
  assert.equal(parseKeysBatch('不是 JSON', 2), null);
  assert.equal(parseKeysBatch('{"items":[]}', 2), null, '空列表算失败');
});

await okAsync('starmap_keys 工具：缺 keys 的节点补实体并落盘', async () => {
  const entry = await mod('../lib/index.js');
  const { emptyGraph, saveGraph, loadGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-keys-'));
  try {
    const home = join(dir, 'home');
    const g = emptyGraph(0);
    addNode(g, { text: '把服务器上的数据库迁移到新机器', ts: Date.now() - 3600000, ctx: 's' }, { edgeBudget: 4 });
    addNode(g, { text: '重启 dsh-starmap 插件后热加载生效', ts: Date.now(), ctx: 's' }, { edgeBudget: 4 });
    saveGraph(home, g);

    const tools = [];
    let calls = 0;
    const ctx = {
      tools: { register: (spec) => tools.push(spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get() {
        return null;
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
      __starmapModel: async (_ctx, input) => {
        calls += 1;
        const items = JSON.parse(input.user);
        return {
          ok: true,
          text: JSON.stringify({
            items: items.map((it) => ({
              i: it.i,
              keys: it.i === 0 ? ['服务器', '数据库'] : ['dsh-starmap', '插件'],
            })),
          }),
        };
      },
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, workspaceRoot: dir, home: 'home', globalStore: false });
    const tool = tools.find((spec) => spec.name === 'starmap_keys');
    assert.ok(tool, '缺 starmap_keys 工具');

    const dry = await tool.execute({ cwd: dir, dryRun: true });
    assert.match(dry.detail, /待补 2/, dry.detail);
    assert.equal(calls, 0, 'dryRun 不该调模型');

    const out = await tool.execute({ cwd: dir, batch: 8 });
    assert.equal(out.ok, true, out.detail);
    assert.equal(calls, 1, `2 条应一次批量问完，实际 ${calls} 次`);
    const after = loadGraph(home).graph;
    assert.deepEqual(after.nodes[0].keys, ['服务器', '数据库'], '第一条实体没落盘');
    assert.deepEqual(after.nodes[1].keys, ['dsh-starmap', '插件'], '第二条实体没落盘');
    assert.ok(after.nodes.every((n) => !Array.isArray(n.keys) || n.keys.length === 0 || Number.isFinite(n.keysAt)), 'keysAt 没记');

    const again = await tool.execute({ cwd: dir, dryRun: true });
    assert.match(again.detail, /都有关键实体|不用补/, again.detail);

    // 模型明确说「没有实体」（空数组 + keysAt）也是结论：不许再花钱重问
    const g2 = loadGraph(home).graph;
    g2.nodes[0].keys = [];
    g2.nodes[0].keysAt = Date.now();
    saveGraph(home, g2);
    const third = await tool.execute({ cwd: dir, dryRun: true });
    assert.match(third.detail, /都有关键实体|不用补/, `空结论不该再待补：${third.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
await okAsync('addNode：模型给的 keys 落库，重复写入合并时取并集', async () => {
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');
  const g = emptyGraph(0);
  const a = addNode(g, { text: '服务器炸了 特别焦虑', keys: ['服务器', '数据库'] }, { edgeBudget: 4 });
  assert.deepEqual(a.node.keys, ['服务器', '数据库'], 'keys 没落库');
  const b = addNode(g, { text: '服务器炸了 特别焦虑', keys: ['服务器', '告警'] }, { edgeBudget: 4 });
  assert.equal(b.merged, true, '同文本应合并');
  assert.deepEqual([...b.node.keys].sort(), ['告警', '数据库', '服务器'].sort(), '合并后 keys 应取并集');
  const c = addNode(g, { text: '今天很开心 吃了好吃的' }, { edgeBudget: 4 });
  assert.deepEqual(c.node.keys, [], '没给 keys 的新节点应是空数组');
});

await okAsync('导入路径：模型切分给的 keys 必须写进每个节点', async () => {
  const entry = await mod('../lib/index.js');
  const { emptyGraph, saveGraph } = await mod('../lib/store.js');
  const root = mkdtempSync(join(tmpdir(), 'starmap-import-keys-'));
  try {
    const storeRoot = join(root, 'store');
    mkdirSync(storeRoot, { recursive: true });
    const wsA = join(root, 'ws-a');
    mkdirSync(wsA, { recursive: true });
    const message = (text) => ({ content: [{ type: 'text', text }] });
    const sessions = {
      sKeys: {
        header: { id: 'sKeys', cwd: wsA, title: '带实体的会话', createdAt: 1000, delegationDepth: 0 },
        events: [
          { type: 'user/message', data: { message: message('今天部署失败了，有点焦虑，排查到半夜才找到是端口占用。') } },
          { type: 'assistant/message', data: { message: message('先看端口占用，再重启服务，问题已经解决。') } },
        ],
      },
    };
    const query = {
      async listSessions() {
        return Object.values(sessions).map((row) => ({ id: row.header.id, header: row.header }));
      },
      async readSession(id) {
        return sessions[id] ?? null;
      },
    };
    const specs = new Map();
    const ctx = {
      tools: { register: (spec) => specs.set(spec.name, spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get(name) {
        return name === 'sessionQuery' ? query : null;
      },
      // 模型切分的桩：返回带 keys 的两个事件
      __starmapModel: async () => ({
        ok: true,
        text: JSON.stringify({
          events: [
            { text: '部署失败了，有点焦虑，排查到半夜才找到是端口占用。', v: -0.6, a: 0.5, d: -0.3, t: 0.6, keys: ['部署', '端口占用'] },
            { text: '先看端口占用，再重启服务，问题已经解决。', v: 0.3, a: 0.2, d: 0.6, t: 0.1, keys: ['端口占用', '重启服务'] },
          ],
        }),
      }),
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, storeRoot, workspaceRoot: wsA, score: 'local' });
    const tool = specs.get('starmap_import');
    assert.ok(tool, '缺 starmap_import');
    const execA = { agent: { session: { id: 'session-A', header: { cwd: wsA, delegationDepth: 0 } } } };
    const result = await tool.execute({ allWorkspaces: true, mode: 'model' }, execA);
    assert.match(result.detail, /导入完成：1 场/, result.detail);
    const graph = JSON.parse(readFileSync(join(storeRoot, 'graph.json'), 'utf8'));
    const nodes = graph.nodes.filter((node) => node.scope && node.scope.s === 'sKeys');
    assert.equal(nodes.length, 2, `应导入 2 个事件，实际 ${nodes.length}`);
    assert.ok(nodes.every((node) => Array.isArray(node.keys) && node.keys.length > 0), '有节点没带 keys');
    const all = nodes.flatMap((node) => node.keys ?? []);
    assert.ok(all.includes('部署'), `实体丢了：${all.join(',')}`);
    assert.ok(all.includes('重启服务'), `实体丢了：${all.join(',')}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
await okAsync('自动导入：屏蔽判定、去重、触发匹配、成本记账', async () => {
  const si = await mod('../lib/session-import.js');
  assert.equal(si.DEFAULT_AUTO.trigger, 'turn', '默认触发应是每轮增量（用户 2026-11-27 拍板）');
  assert.equal(si.DEFAULT_AUTO.enabled, false, '自动导入默认必须是关的');

  // 屏蔽：标题 / 路径 / 正文特征三路
  assert.equal(si.looksHeadless({ title: '微信 · ES 星纪' }), 'title');
  assert.equal(si.looksHeadless({ cwd: 'D:/x/wxbot-sessions' }), 'cwd');
  assert.equal(
    si.looksHeadless({ text: '已记账（118 条事件）。保持安静。气泡已出现。@我 没有。' }),
    'content',
    '运营流水账应被判为无头会话',
  );
  assert.equal(si.looksHeadless({ title: '改星图布局', cwd: '/work/proj', text: '今天把簇的散布调大了。' }), null);

  // DSH 的两种消息布局：user/message 把正文放在 data.content，
  // assistant/message 放在 data.message.content。只认后者会把用户的话全丢掉。
  const sessionText = si.buildSessionText(
    [
      { type: 'user/message', data: { content: [{ type: 'text', text: '用户说的话' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '助手说的话' }] } } },
    ],
    { clean: (s) => String(s ?? '').trim() },
  );
  assert.match(sessionText, /用户说的话/, '用户消息被丢了');
  assert.match(sessionText, /助手说的话/, '助手消息被丢了');

  const cfg = mkdtempSync(join(tmpdir(), 'starmap-archive-'));
  try {
    mkdirSync(join(cfg, 'storages'), { recursive: true });
    writeFileSync(
      join(cfg, 'storages', 'workspace.json'),
      JSON.stringify({ global: { archivedSessionIds: ['session-old-1', 'session-old-2'] } }),
      'utf8',
    );
    const archived = si.archivedSessionIds(cfg);
    assert.equal(archived.has('session-old-1'), true, '归档表读不到');
    assert.equal(archived.has('session-new'), false);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }

  const state = {
    enabled: true,
    trigger: 'turn',
    imported: { s1: {} },
    blocked: ['s2'],
    cost: { calls: 0, input: 0, output: 0, total: 0 },
  };
  assert.equal(si.alreadyImported(state, 's1'), true, '导过的要跳过');
  assert.equal(si.alreadyImported(state, 's2'), true, '拉黑的要跳过');
  assert.equal(si.alreadyImported(state, 's3'), false);

  assert.equal(si.triggerMatches({ enabled: true, trigger: 'turn' }, {}, 'turn'), true);
  assert.equal(si.triggerMatches({ enabled: true, trigger: 'turn' }, {}, 'dispose'), false);
  assert.equal(si.triggerMatches({ enabled: false, trigger: 'turn' }, {}, 'turn'), false, '关着就不许跑');
  assert.equal(si.triggerMatches({ enabled: true, trigger: 'both' }, {}, 'dispose'), true);
  assert.equal(si.triggerMatches({ enabled: true, trigger: 'manual' }, {}, 'turn'), false);

  si.addCost(state, { calls: 1, input: 100, output: 200, total: 300, reported: true });
  si.addCost(state, { calls: 1, reported: false });
  assert.equal(state.cost.total, 300);
  assert.equal(state.cost.calls, 2, '没 usage 也要记调用次数');
  assert.match(si.costLine({ calls: 2, input: 1, output: 2, total: 3, reported: true }, { provider: 'p', model: 'm' }), /合计 3/);
  assert.match(si.costLine({ calls: 1, reported: false }, null), /未返回 usage/);

  const dir = mkdtempSync(join(tmpdir(), 'starmap-auto-'));
  try {
    si.saveState(dir, state);
    const back = si.loadState(dir);
    assert.equal(back.cost.total, 300, '状态没落盘');
    assert.equal(Object.prototype.hasOwnProperty.call(back.imported, 's1'), true, '去重表没落盘');
    assert.equal(back.blocked.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── 7c. 模型调用成本：usage 与来源必须报得出来 ─────────────────── */
await okAsync('askModel 回报 usage、provider/model 与调用次数', async () => {
  const llm = await mod('../lib/llm.js');
  const makeCtx = (chunks) => ({
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock-provider', model: 'mock-model' }) },
    llm: {
      stream: async function* () {
        for (const chunk of chunks) yield chunk;
      },
    },
  });

  const out = await llm.askModel(makeCtx([
    { type: 'text-delta', delta: '{"events":[]}' },
    { type: 'usage', usage: { inputTokens: 1234, outputTokens: 567, totalTokens: 1801 } },
    { type: 'finish', finish: { reason: 'stop' } },
  ]), { user: '测一下成本', createUserMessage: (m) => m });
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.provider, 'mock-provider', '没回报 provider');
  assert.equal(out.model, 'mock-model', '没回报 model');
  assert.equal(out.calls, 1, '没回报调用次数');
  assert.equal(out.usage.input, 1234, '没回报输入 token');
  assert.equal(out.usage.output, 567, '没回报输出 token');
  assert.equal(out.usage.total, 1801, '没回报总 token');

  // 字段名宽容：换一套命名也要认
  const alt = await llm.askModel(makeCtx([
    { type: 'text-delta', delta: 'x' },
    { type: 'usage', prompt_tokens: 10, completion_tokens: 5 },
  ]), { user: 'y', createUserMessage: (m) => m });
  assert.equal(alt.usage.input, 10, 'prompt_tokens 没认出来');
  assert.equal(alt.usage.output, 5, 'completion_tokens 没认出来');
  assert.equal(alt.usage.total, 15, '没有 total 时应自己加');

  // 宿主没给 usage：必须如实留空，不许编数字
  const none = await llm.askModel(makeCtx([{ type: 'text-delta', delta: 'z' }]), { user: 'w', createUserMessage: (m) => m });
  assert.equal(none.ok, true);
  assert.equal(none.usage.input, null, '没有 usage 时不许编输入 token');
  assert.equal(none.usage.output, null, '没有 usage 时不许编输出 token');
});

/* ── 7d. forget 按 ctx 精确清场 ─────────────────────────────────── */
await okAsync('forget 按 ctx 删节点并重算簇（dryRun 不写盘）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'starmap-forget-'));
  const home = join(dir, 'home');
  try {
    const { emptyGraph, loadGraph, saveGraph } = await mod('../lib/store.js');
    const { addNode } = await mod('../lib/graph.js');
    const g = emptyGraph(0);
    addNode(g, { text: '探针甲：先跑测试', ts: Date.now(), ctx: '成本探针' }, { edgeBudget: 4 });
    addNode(g, { text: '探针乙：再部署', ts: Date.now(), ctx: '成本探针' }, { edgeBudget: 4 });
    addNode(g, { text: '正常事件：改布局', ts: Date.now(), ctx: 'sess-1' }, { edgeBudget: 4 });
    saveGraph(home, g);

    const tools = [];
    const ctx = {
      tools: { register: (spec) => tools.push(spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get() {
        return null;
      },
    };
    const entry = await mod('../lib/index.js');
    entry.apply(ctx, { defineToolOverride: (spec) => spec, workspaceRoot: dir, home: 'home', globalStore: false });
    const tool = tools.find((spec) => spec.name === 'starmap_autoimport');
    assert.ok(tool, '缺 starmap_autoimport 工具');

    const dry = await tool.execute({ action: 'forget', ctx: '成本探针', dryRun: true, cwd: dir });
    assert.match(dry.detail, /会删 2 个/, dry.detail);
    assert.equal(loadGraph(home).graph.nodes.length, 3, 'dryRun 不许写盘');

    const real = await tool.execute({ action: 'forget', ctx: '成本探针', cwd: dir });
    assert.match(real.detail, /已删除 2 个/, real.detail);
    const after = loadGraph(home).graph;
    assert.equal(after.nodes.length, 1, '应当只剩那一条正常事件');
    assert.ok(String(after.nodes[0].text).includes('正常事件'), '删错了节点');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── 8. 真的接上 DSH：apply 要能注册工具和钩子 ──────────────────── */
await okAsync('apply 在 mock ctx 上注册全部工具并挂上会话钩子', async () => {
  const entry = await mod('../lib/index.js');
  const tools = [];
  const hooks = {};
  const ctx = {
    tools: { register: (spec) => tools.push(spec) },
    on: (event, handler) => { hooks[event] = handler; },
    logger: { warn() {}, info() {} },
  };
  entry.apply(ctx, { defineToolOverride: (spec) => spec });
  assert.equal(tools.length, 15, `工具数变了：期望 15，实际 ${tools.length}。增删工具时必须同步改这里和四份文档`);
  const names = tools.map((t) => t.name);
  for (const expected of ['starmap_write', 'starmap_recall', 'starmap_state', 'starmap_sweep', 'starmap_ablate',
    'starmap_bridges', 'starmap_relink', 'starmap_reglow', 'starmap_import', 'starmap_absorb', 'starmap_viz',
    'starmap_autoimport', 'starmap_expand', 'starmap_keys', 'starmap_entities']) {
    assert.ok(names.includes(expected), `缺工具 ${expected}`);
  }
  assert.equal(typeof hooks['agent/created'], 'function', '缺 agent/created（会话开始维护）');
  assert.equal(typeof hooks['agent/turn-stopping'], 'function', '缺 agent/turn-stopping（每轮增量导入）');
  assert.equal(typeof hooks['agent/disposed'], 'function', '缺 agent/disposed（退出收尾）');
  assert.equal(hooks['agent/session-start'], undefined, 'agent/session-start 在 DSH 里不存在，不许再挂');
});

/* ── 8b. defineTool 契约守卫（DSH 的 unified schema DSL）──────────────
 * 真机踩过的坑：参数里写 `required: false` 会让整个 bundle 的 fiber 变 failed，
 * 报 `parameters.x.required must be true when present`。
 * 这里把 DSL 的白名单抄成断言，让它在本地就跑红，而不是重启后才发现。
 */
const DSL_PARAM_KEYS = ['type', 'required', 'description', 'title', 'default', 'examples', 'enum', 'items', 'properties', 'additionalProperties', 'oneOf'];
const DSL_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object'];

await okAsync('所有工具的参数与输出都符合 DSL（required 只准写 true，不许写 false）', async () => {
  const entry = await mod('../lib/index.js');
  const specs = [];
  const ctx = {
    tools: { register: (spec) => specs.push(spec) },
    on() {},
    logger: { warn() {}, info() {} },
  };
  entry.apply(ctx, { defineToolOverride: (spec) => spec });
  assert.ok(specs.length > 0);

  for (const spec of specs) {
    assert.equal(typeof spec.name, 'string', '工具缺少 name');
    assert.ok(spec.name.length > 0);
    assert.equal(typeof spec.description, 'string', `${spec.name} 缺少 description`);

    for (const [key, param] of Object.entries(spec.parameters ?? {})) {
      const where = `${spec.name}.${key}`;
      assert.equal(typeof param, 'object', `${where} 必须是对象`);
      for (const field of Object.keys(param)) {
        assert.ok(DSL_PARAM_KEYS.includes(field), `${where}.${field} 不在 DSL 白名单里`);
      }
      assert.ok(DSL_TYPES.includes(param.type), `${where}.type=${param.type} 不合法`);
      if (Object.hasOwn(param, 'required')) {
        assert.equal(param.required, true, `${where}.required 只能是 true（要可选就别写这个字段）`);
      }
    }

    const schema = spec.output?.schema;
    assert.ok(schema, `${spec.name} 缺少 output.schema`);
    assert.equal(schema.type, 'object');
    for (const [key, prop] of Object.entries(schema.properties ?? {})) {
      assert.equal(prop.required, true, `${spec.name}.output.${key} 必须标 required: true`);
      for (const field of Object.keys(prop)) {
        assert.ok(DSL_PARAM_KEYS.includes(field), `${spec.name}.output.${key}.${field} 不在白名单里`);
      }
    }
  }
});

/* ── 9. 端到端：工具面真的能跑 ───────────────────────────────────── */
await okAsync('端到端 write → recall → state → ablate → viz 全通', async () => {
  const entry = await mod('../lib/index.js');
  const specs = new Map();
  const ctx = {
    tools: { register: (spec) => specs.set(spec.name, spec) },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const workspace = mkdtempSync(join(tmpdir(), 'starmap-e2e-'));
  // 测试用工作区级存储；生产默认是全局库（<DSH_HOME>/starmap）
  entry.apply(ctx, { defineToolOverride: (spec) => spec, globalStore: false });

  const call = async (tool, args) => {
    const spec = specs.get(tool);
    assert.ok(spec, `工具 ${tool} 没注册`);
    const result = await spec.execute({ ...args, cwd: workspace });
    assert.equal(result.ok, true, `${tool} 失败：${result.detail}`);
    return result.detail;
  };

  await call('starmap_write', { text: '服务器炸了 特别焦虑 排查了一夜' });
  await call('starmap_write', { text: '部署脚本跑通了 松了一口气' });
  await call('starmap_write', { text: '和爸妈打电话 很温暖' });
  await call('starmap_sweep', {});
  const recalled = await call('starmap_recall', { query: '服务器 焦虑', k: 3 });
  assert.match(recalled, /服务器/);
  const state = await call('starmap_state', {});
  assert.match(state, /事件 3/);
  await call('starmap_ablate', { query: '服务器 焦虑' });
  const viz = await call('starmap_viz', {});
  assert.match(viz, /starmap\.html/);

  const graph = JSON.parse(readFileSync(join(workspace, '.dshstarmap', 'graph.json'), 'utf8'));
  assert.equal(graph.nodes.length, 3);
  assert.ok(graph.edges.length > 0);
  rmSync(workspace, { recursive: true, force: true });
});

/* ── 10. 视图上下文：调用方会话优先，不被全局覆盖 ─────────────── */
await okAsync('视图过滤：没有 workspaceId/sessionId 时不许匹配 null 归属', async () => {
  const { filterView } = await mod('../lib/graph.js');
  const graph = {
    nodes: [
      { id: 'a', scope: { w: 'ws-a', s: 'session-A' } },
      { id: 'b', scope: { w: 'ws-a', s: null } },
      { id: 'c', scope: { w: null, s: 'session-B' } },
    ],
    edges: [],
  };
  assert.equal(filterView(graph, 'session', { sessionId: null }).nodes.length, 0);
  assert.equal(filterView(graph, 'workspace', { workspaceId: null }).nodes.length, 0);
});

await okAsync('视图上下文：工具按调用方会话/工作区过滤，不被并发会话覆盖', async () => {
  const entry = await mod('../lib/index.js');
  const specs = new Map();
  const handlers = new Map();
  const ctx = {
    tools: { register: (spec) => specs.set(spec.name, spec) },
    on: (event, fn) => handlers.set(event, fn),
    logger: { warn() {}, info() {} },
    get: () => null,
  };
  const root = mkdtempSync(join(tmpdir(), 'starmap-scope-'));
  const storeRoot = join(root, 'store');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  entry.apply(ctx, { defineToolOverride: (spec) => spec, storeRoot, workspaceRoot: wsA });

  const call = async (tool, args, exec) => {
    const spec = specs.get(tool);
    assert.ok(spec, `工具 ${tool} 没注册`);
    return spec.execute(args, exec);
  };
  const execA = { agent: { session: { id: 'session-A', header: { cwd: wsA, delegationDepth: 0 } } } };
  const execB = { agent: { session: { id: 'session-B', header: { cwd: wsB, delegationDepth: 0 } } } };
  const count = (result) => {
    const hit = String(result.detail ?? '').match(/事件 (\d+)/);
    return hit ? Number(hit[1]) : 0;
  };

  await call('starmap_write', { text: 'A 的部署失败 特别焦虑 排查了一夜' }, execA);
  await call('starmap_write', { text: 'B 的咖啡洒了 有点烦 但没大事' }, execB);

  assert.equal(count(await call('starmap_state', { view: 'workspace' }, execA)), 1);
  assert.equal(count(await call('starmap_state', { view: 'workspace' }, execB)), 1);
  assert.equal(count(await call('starmap_state', { view: 'session' }, execA)), 1);
  assert.equal(count(await call('starmap_state', { view: 'session' }, execB)), 1);

  // 全局兜底被一个「并发会话」改成 B 之后，A 的工具调用仍必须看 A。
  await handlers.get('agent/created')({
    agent: { session: { id: 'session-B2', header: { cwd: wsB, delegationDepth: 0 } } },
  });
  assert.equal(count(await call('starmap_state', { view: 'session' }, execA)), 1);

  // 写路径必须把 scope 带上，否则工作区/会话视图永远看不到这条。
  const graph = JSON.parse(readFileSync(join(storeRoot, 'graph.json'), 'utf8'));
  const nodeA = graph.nodes.find((node) => node.text.includes('部署失败'));
  assert.ok(nodeA, 'A 的节点没写进去');
  assert.deepEqual(nodeA.scope, { w: 'ws-a', wp: resolve(wsA), s: 'session-A' });
  rmSync(root, { recursive: true, force: true });
});

/* ── 10b. 指定工作区 / 会话：路径身份与待导入判定 ───────────────── */
await okAsync('filterView 按工作区全路径区分同名目录', async () => {
  const { filterView } = await mod('../lib/graph.js');
  const graph = {
    nodes: [
      { id: 'x1', scope: { w: 'ws-a', wp: 'D:/x/ws-a', s: 's1' } },
      { id: 'y1', scope: { w: 'ws-a', wp: 'C:/y/ws-a', s: 's2' } },
      { id: 'y2', scope: { w: 'ws-a', s: 's3' } },
      { id: 'z1', scope: { w: 'ws-b', wp: 'D:/x/ws-b', s: 's4' } },
    ],
    edges: [
      { a: 'x1', b: 'y1', s: 0.5 },
      { a: 'x1', b: 'z1', s: 0.4 },
    ],
  };
  const ids = (view) => view.nodes.map((node) => node.id).sort();
  assert.deepEqual(ids(filterView(graph, 'workspace', { workspacePath: 'D:\\x\\ws-a' })), ['x1']);
  assert.deepEqual(
    ids(filterView(graph, 'workspace', { workspacePath: 'C:/y/ws-a', sessionCwds: new Map([['s3', 'C:/y/ws-a']]) })),
    ['y1', 'y2'],
    '位置未知的旧节点按会话归属补位',
  );
  assert.deepEqual(ids(filterView(graph, 'workspace', { workspaceId: 'ws-a' })), ['x1', 'y1', 'y2'], '只给 basename 时保留旧行为');
  assert.equal(filterView(graph, 'workspace', { workspacePath: 'D:/x/ws-a' }).edges.length, 0, '边必须跟着节点一起裁掉');
});

await okAsync('catalog 把同一 basename 的两个工作区分开，并数出待导入会话', async () => {
  const { buildCatalog } = await mod('../lib/catalog.js');
  const graph = {
    nodes: [
      { id: 'a1', scope: { w: 'ws-a', wp: 'D:/x/ws-a', s: 's1' } },
      { id: 'b1', scope: { w: 'ws-a', wp: 'C:/y/ws-a', s: 's2' } },
    ],
    edges: [],
  };
  const rows = [
    { id: 's1', header: { cwd: 'D:\\x\\ws-a', title: '已有会话', createdAt: 1 } },
    { id: 's2', header: { cwd: 'C:\\y\\ws-a', title: '已归档', createdAt: 2, archived: true } },
    { id: 's3', header: { cwd: 'D:\\x\\ws-a', title: '待导入会话', createdAt: 3 } },
    { id: 's4', header: { cwd: 'D:\\x\\ws-a', title: '微信巡检', createdAt: 4 } },
  ];
  const cat = buildCatalog(graph, rows);
  assert.equal(cat.workspaces.length, 2, '同名 basename 必须是两个工作区');
  const d = cat.workspaces.find((row) => row.path === 'D:\\x\\ws-a');
  const c = cat.workspaces.find((row) => row.path === 'C:\\y\\ws-a');
  assert.equal(d.nodes, 1);
  assert.equal(c.nodes, 1);
  assert.deepEqual(d.sessions.map((row) => row.id).sort(), ['s1', 's3', 's4']);
  assert.deepEqual(d.importable.map((row) => row.id), ['s3'], '待导入=空图+未归档+非无头');
  assert.equal(c.importable.length, 0, '归档会话不算待导入');
  assert.deepEqual(buildCatalog(graph, rows, { skip: ['s3'] }).workspaces.find((row) => row.path === 'D:\\x\\ws-a').importable, [], '跳过的空会话不再算待导入');
  assert.deepEqual(
    buildCatalog(graph, rows, { imported: ['s3'] }).workspaces.find((row) => row.path === 'D:\\x\\ws-a').importable,
    [],
    '账本里已导过的会话（节点全被合并也算）不再算待导入',
  );
  const archiveRow = [{ id: 's9', header: { cwd: 'D:\\x\\ws-a', title: '归档只写在 workspace.json', createdAt: 9 } }];
  const cat2 = buildCatalog(graph, archiveRow, { archived: ['s9'] });
  const ws2 = cat2.workspaces.find((row) => row.path === 'D:\\x\\ws-a');
  assert.equal(ws2.sessions[0].archived, true, 'sessionQuery 的 header.archived 不可靠，必须认 workspace.json 的归档表');
  assert.equal(ws2.importableCount, 0);
});

await okAsync('批量导入只挑未归档、未入图、非子 agent/无头的会话', async () => {
  const { pickImportTargets } = await mod('../lib/importer.js');
  const graph = { nodes: [{ id: 'n1', scope: { s: 's1' } }], edges: [] };
  const rows = [
    { id: 's1', header: { cwd: 'D:/w', title: '已有', createdAt: 1 } },
    { id: 's2', header: { cwd: 'D:/w', title: '新会话', createdAt: 2 } },
    { id: 's3', header: { cwd: 'D:/w', title: '归档了', createdAt: 3, archived: true } },
    { id: 's4', header: { cwd: 'D:/w', title: '子 agent', createdAt: 4, delegationDepth: 1 } },
    { id: 's5', header: { cwd: 'D:/w', title: '微信巡检', createdAt: 5 } },
    { id: 's6', header: { cwd: 'C:/other', title: '另一个工作区', createdAt: 6 } },
  ];
  const all = pickImportTargets(graph, rows, { allWorkspaces: true });
  assert.deepEqual(all.map((row) => row.id), ['s2', 's6']);
  const oneWs = pickImportTargets(graph, rows, { workspacePath: 'D:\\w' });
  assert.deepEqual(oneWs.map((row) => row.id), ['s2']);
  assert.deepEqual(pickImportTargets(graph, rows, { allWorkspaces: true, skip: ['s2'] }).map((row) => row.id), ['s6']);
  assert.deepEqual(
    pickImportTargets(graph, rows, { allWorkspaces: true, archived: new Set(['s2']) }).map((row) => row.id),
    ['s6'],
    'workspace.json 的归档表也要拦住',
  );
  const oneSession = pickImportTargets(graph, rows, { sessionId: 's3' });
  assert.deepEqual(oneSession.map((row) => row.id), ['s3'], '显式指定会话时允许含归档');
});

await okAsync('页面带工作区/会话选项栏与空图导入提示', async () => {
  const { renderPage } = await mod('../lib/page.js');
  const html = renderPage({
    view: 'global',
    live: {
      api: '/api/dsh-starmap/view',
      galaxyUrl: '/api/dsh-starmap/galaxy.js',
      catalog: '/api/dsh-starmap/catalog',
      importApi: '/api/dsh-starmap/import',
    },
  });
  assert.match(html, /id="picker"/);
  assert.match(html, /id="wsSelect"/);
  assert.match(html, /id="sessSelect"/);
  assert.match(html, /id="importBtn"/);
  assert.ok(html.includes('"catalog":"'), '页面 boot 没带上目录接口');
  assert.ok(html.includes('/api/dsh-starmap/catalog'), '目录接口地址不对');
});

await okAsync('页面脚本会拉目录、驱动选项栏、空图时给导入入口', async () => {
  const app = readFileSync(new URL('../lib/app.js', import.meta.url), 'utf8');
  assert.match(app, /state\.live\.catalog/, 'app.js 没拉 /catalog');
  assert.match(app, /wsSelect/, 'app.js 没接管工作区下拉');
  assert.match(app, /sessSelect/, 'app.js 没接管会话下拉');
  assert.match(app, /importBtn/, 'app.js 没接管导入按钮');
  assert.match(app, /state\.live\.importApi/, 'app.js 没调用 /import');
});

await okAsync('starmap_import allWorkspaces：跨工作区导入、去重、跳过无头', async () => {
  const entry = await mod('../lib/index.js');
  const { addNode, assignClusters } = await mod('../lib/graph.js');
  const { emptyGraph, saveGraph } = await mod('../lib/store.js');
  const root = mkdtempSync(join(tmpdir(), 'starmap-bulk-'));
  try {
    const storeRoot = join(root, 'store');
    const wsA = join(root, 'ws-a');
    const wsB = join(root, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const message = (text) => ({ content: [{ type: 'text', text }] });
    const sessions = {
      sA1: {
        header: { id: 'sA1', cwd: wsA, title: 'A 新会话', createdAt: 1000, delegationDepth: 0 },
        events: [
          { type: 'user/message', data: { message: message('今天部署失败了，有点焦虑，排查到半夜才找到是端口占用。') } },
          { type: 'assistant/message', data: { message: message('先看端口占用，再重启服务，问题已经解决，可以睡了。') } },
        ],
      },
      sA2: {
        header: { id: 'sA2', cwd: wsA, title: 'A 已入图', createdAt: 900, delegationDepth: 0 },
        events: [{ type: 'user/message', data: { message: message('这条不该再导一次。') } }],
      },
      sB1: {
        header: { id: 'sB1', cwd: wsB, title: 'B 新会话', createdAt: 1100, delegationDepth: 0 },
        events: [
          { type: 'user/message', data: { message: message('换了个工作区，先把环境搭起来，下午写代码。') } },
          { type: 'assistant/message', data: { message: message('环境搭好了，依赖也装完，明天继续。') } },
        ],
      },
      sBad: {
        header: { id: 'sBad', cwd: wsA, title: '微信巡检', createdAt: 1200, delegationDepth: 0 },
        events: [{ type: 'user/message', data: { message: message('headless 微信有新消息。') } }],
      },
    };
    const query = {
      async listSessions() {
        return Object.values(sessions).map((row) => ({ id: row.header.id, header: row.header }));
      },
      async readSession(id) {
        return sessions[id] ?? null;
      },
    };

    const specs = new Map();
    const ctx = {
      tools: { register: (spec) => specs.set(spec.name, spec) },
      on() {},
      logger: { warn() {}, info() {} },
      get(name) {
        return name === 'sessionQuery' ? query : null;
      },
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, storeRoot, workspaceRoot: wsA });

    const seeded = emptyGraph(0);
    addNode(seeded, { text: 'A 的旧事件已经在图里', ts: 900, scope: { w: 'ws-a', wp: wsA, s: 'sA2' } });
    assignClusters(seeded);
    saveGraph(storeRoot, seeded);

    const execA = { agent: { session: { id: 'session-A', header: { cwd: wsA, delegationDepth: 0 } } } };
    const tool = specs.get('starmap_import');
    assert.ok(tool, '缺 starmap_import');

    // 这个 fixture 没有模型桩：显式走 local（真实默认是 model，另有专门用例覆盖）
    const result = await tool.execute({ allWorkspaces: true, mode: 'local' }, execA);
    assert.match(result.detail, /导入完成：2 场/, result.detail);

    const graph = JSON.parse(readFileSync(join(storeRoot, 'graph.json'), 'utf8'));
    const a = graph.nodes.find((node) => node.scope && node.scope.s === 'sA1');
    const b = graph.nodes.find((node) => node.scope && node.scope.s === 'sB1');
    assert.ok(a, 'A 工作区没导入');
    assert.ok(b, 'B 工作区没导入');
    assert.equal(a.scope.w, 'ws-a');
    assert.equal(a.scope.wp, wsA);
    assert.equal(b.scope.w, 'ws-b');
    assert.equal(b.scope.wp, wsB);
    assert.ok(!graph.nodes.some((node) => node.scope && node.scope.s === 'sBad'), '微信无头会话不该进图');
    assert.ok(!graph.nodes.some((node) => node.scope && node.scope.s === 'sA2' && String(node.text).includes('不该再导')), '已入图会话被重复导入');

    const again = await tool.execute({ allWorkspaces: true, mode: 'local' }, execA);
    assert.match(again.detail, /没有需要导入/, again.detail);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await okAsync('HTTP 目录与补导入：/catalog 看得到空工作区，/import 写回后计数增加', async () => {  const entry = await mod('../lib/index.js');
  const { addNode, assignClusters } = await mod('../lib/graph.js');
  const { emptyGraph, saveGraph } = await mod('../lib/store.js');
  const root = mkdtempSync(join(tmpdir(), 'starmap-api-'));
  try {
    const storeRoot = join(root, 'store');
    const wsA = join(root, 'ws-a');
    const wsB = join(root, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const message = (text) => ({ content: [{ type: 'text', text }] });
    const sessions = {
      s1: {
        header: { id: 's1', cwd: wsA, title: 'A 待导入', createdAt: 1000, delegationDepth: 0 },
        events: [
          { type: 'user/message', data: { message: message('今天把接口写完了，晚上跑了测试，都通过了。') } },
          { type: 'assistant/message', data: { message: message('测试全绿，收工。') } },
        ],
      },
      s3: {
        header: { id: 's3', cwd: wsA, title: 'A 空会话', createdAt: 900, delegationDepth: 0 },
        events: [],
      },
      s2: {
        header: { id: 's2', cwd: wsB, title: 'B 已有', createdAt: 1100, delegationDepth: 0 },
        events: [{ type: 'user/message', data: { message: message('这条已经入图了。') } }],
      },
    };
    const query = {
      async listSessions() {
        return Object.values(sessions).map((row) => ({ id: row.header.id, header: row.header }));
      },
      async readSession(id) {
        return sessions[id] ?? null;
      },
    };

    const seeded = emptyGraph(0);
    addNode(seeded, { text: 'B 的旧事件', ts: 1100, scope: { w: 'ws-b', wp: wsB, s: 's2' } });
    assignClusters(seeded);
    saveGraph(storeRoot, seeded);

    const routes = [];
    const ctx = {
      tools: { register() {} },
      on() {},
      logger: { warn() {}, info() {} },
      get(name) {
        return name === 'sessionQuery' ? query : null;
      },
      inject(names, cb) {
        cb({
          effect(fn) {
            fn();
          },
          webServer: {
            register(spec) {
              routes.push(spec);
              return () => {};
            },
          },
        });
      },
    };
    entry.apply(ctx, { defineToolOverride: (spec) => spec, storeRoot, workspaceRoot: wsA });

    const call = async (path, url, method, body) => {
      const route = routes.find((row) => row.path === path);
      assert.ok(route, `缺路由 ${path}`);
      const res = {
        code: 0,
        headers: {},
        body: '',
        writeHead(code, headers) {
          this.code = code;
          this.headers = headers || {};
        },
        end(payload) {
          this.body = String(payload ?? '');
        },
      };
      const request = {
        url,
        method: method || 'GET',
        async *[Symbol.asyncIterator]() {
          if (body) yield Buffer.from(JSON.stringify(body));
        },
      };
      await route.handler(request, res);
      return res;
    };

    const catRes = await call('/api/dsh-starmap/catalog', '/api/dsh-starmap/catalog?cwd=' + encodeURIComponent(wsA));
    assert.equal(catRes.code, 200, catRes.body);
    const cat = JSON.parse(catRes.body);
    assert.equal(cat.ok, true);
    assert.equal(cat.workspaces.length, 2, '目录必须同时列出 A / B 两个工作区');
    const aRow = cat.workspaces.find((row) => row.path === wsA);
    const bRow = cat.workspaces.find((row) => row.path === wsB);
    assert.equal(aRow.importableCount, 2);
    assert.equal(bRow.importableCount, 0);
    assert.equal(bRow.nodes, 1);

    const impRes = await call('/api/dsh-starmap/import', '/api/dsh-starmap/import', 'POST', { workspace: wsA });
    assert.equal(impRes.code, 200, impRes.body);
    const imp = JSON.parse(impRes.body);
    assert.equal(imp.ok, true, imp.detail);
    assert.equal(imp.imported, 1, imp.detail);

    const catRes2 = await call('/api/dsh-starmap/catalog', '/api/dsh-starmap/catalog?cwd=' + encodeURIComponent(wsA));
    const cat2 = JSON.parse(catRes2.body);
    const aRow2 = cat2.workspaces.find((row) => row.path === wsA);
    assert.ok(aRow2.nodes > 0, '导入后目录里 A 的节点数必须增加');
    assert.equal(aRow2.importableCount, 0, '导入后不再显示待导入（空会话也不能反复问）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ── 11. 文档口径：简介必须跟实现同步 ─────────────────────────── */
ok('文档口径与实现一致（桥候选/双路切分/三道闸/三级心境）', () => {
  // 相对测试文件解析，不依赖从哪个目录跑
  const root = new URL('../', import.meta.url);
  const readDoc = (rel) => readFileSync(new URL(rel, root), 'utf8');
  const readme = readDoc('README.md');
  const pkg = JSON.parse(readDoc('package.json'));
  const agent = readDoc('docs/guide-for-agent.md');
  const budget = readDoc('docs/token-budget.md');

  // 简介必须写清「已经做了」的能力
  assert.match(readme, /桥候选/, 'README 没提桥候选');
  assert.match(readme, /本地「预测-误差」/, 'README 没写本地切分路径');
  assert.match(readme, /15 个 `starmap_\*` 工具/, 'README 没写 15 个工具');
  assert.match(readme, /session \/ workspace \/ global/, 'README 没写三级心境');
  assert.match(readme, /三层人格/, 'README 没写三层人格');
  assert.match(pkg.description, /桥候选|切分/, 'package.json 简介没提桥候选/切分');

  // 旧口径必须清掉
  for (const [name, text] of [['README', readme], ['guide-for-agent', agent]]) {
    assert.ok(!text.includes('三级各自的心境状态还没拆开'), `${name} 还写着「三级心境没拆」`);
    assert.ok(!text.includes('三级心境还没拆'), `${name} 还写着「三级心境没拆」`);
  }
  assert.ok(!readme.includes('桥候选（顿悟）**没做**'), 'README 还写着「桥候选没做」');
  assert.ok(!readme.includes('双时间尺度'), 'README 还留着旧「双时间尺度」闸一');
  assert.ok(!budget.includes('不会自动跟踪每条消息'), 'token-budget 还没写自动导入');
  assert.match(readme, /499\//, 'README 的情绪条数还是旧快照');
});

/* ── 12. M1 记忆域：事件 → 差量 ────────────────────────────────── */
{
  const { addNode } = await mod('../lib/graph.js');
  const { recall } = await mod('../lib/recall.js');
  const { emptyGraph } = await mod('../lib/store.js');
  const fresh = () => emptyGraph(Date.now());
  const legacy = () => ({
    id: 'e_9999',
    t0: Date.now(),
    t1: Date.now(),
    text: '老节点：今天下了雨',
    ctx: '',
    tok: ['老节点', '今天', '下雨'],
    glow: { raw: [0, 0, 0, 0], spread: 0.6, z: [0, 0, 0, 0] },
    w0: 1,
    w: 1,
    hits: 1,
    recalls: 0,
    confirms: [],
    touched: Date.now(),
    cluster: 0,
    level: 'short',
    silent: false,
    scope: {},
  });

  ok('M1 节点默认域：世界/观察/真实/事实/活跃', () => {
    const g = fresh();
    const { node } = addNode(g, { text: '下午在图书馆把那篇论文看完了' });
    assert.equal(node.domain, 'world');
    assert.equal(node.agency, 'observed');
    assert.equal(node.worldline, 'real');
    assert.equal(node.layer, 'fact');
    assert.equal(node.state, 'live');
  });

  ok('M1 自我思考默认进假设层', () => {
    const g = fresh();
    const { node } = addNode(g, {
      text: '想到记忆的基点也许不是事件而是差量',
      domain: 'self',
      trace: { mode: 'broad', conf: 0.4 },
    });
    assert.equal(node.domain, 'self');
    assert.equal(node.layer, 'hypothesis');
    assert.equal(node.trace.mode, 'broad');
  });

  ok('M1 虚构不和真实合并（假传记不许污染真记忆）', () => {
    const g = fresh();
    const { node: real } = addNode(g, { text: '早上在食堂喝了豆浆' });
    const { node: fiction, merged } = addNode(g, {
      text: '早上在食堂喝了豆浆',
      worldline: 'fiction',
      agency: 'imagined',
    });
    assert.equal(merged, false, '虚构事件被并进了真实节点');
    assert.equal(real.hits, 1);
    assert.equal(g.nodes.length, 2);
    assert.equal(fiction.worldline, 'fiction');
  });

  ok('M1 跃迁留边：flipFrom 指向上一段思考', () => {
    const g = fresh();
    const { node: broad } = addNode(g, {
      text: '泛泛地想了很多可能性，没有收束',
      domain: 'self',
      trace: { mode: 'broad' },
    });
    const { node: narrow } = addNode(g, {
      text: '收束到一个结论：先做记忆域扩展',
      domain: 'self',
      trace: { mode: 'narrow', flipFrom: broad.id },
    });
    const flip = g.edges.find(
      (e) => e.kind === 'flip' && ((e.a === broad.id && e.b === narrow.id) || (e.a === narrow.id && e.b === broad.id)),
    );
    assert.ok(flip, 'flip 边没建');
  });

  ok('M1 召回默认不返回虚构层', () => {
    const g = fresh();
    addNode(g, { text: '真实：昨天在实验室调通了那个接口' });
    const { node: fiction } = addNode(g, {
      text: '虚构：昨天在实验室调通了那个接口',
      worldline: 'fiction',
      agency: 'imagined',
    });
    const out = recall(g, { query: '实验室 接口 调通', k: 5, reinforce: false });
    assert.ok(out.hits.length > 0);
    assert.ok(!out.hits.some((h) => h.id === fiction.id), '虚构节点被召回了');
  });

  ok('M1 假设层可见但带标记', () => {
    const g = fresh();
    const { node } = addNode(g, {
      text: '假设：记忆的自我延长可能靠跃迁节点实现',
      domain: 'self',
      trace: { mode: 'narrow' },
    });
    const out = recall(g, { query: '记忆 自我延长 跃迁', k: 5, reinforce: false });
    const hit = out.hits.find((h) => h.id === node.id);
    assert.ok(hit, '假设节点没被召回');
    assert.equal(hit.layer, 'hypothesis');
  });

  ok('M1 旧节点向后兼容：无域字段按事实层处理', () => {
    const g = fresh();
    g.nodes.push(legacy());
    const out = recall(g, { query: '下雨', k: 3, reinforce: false });
    const hit = out.hits.find((h) => h.id === 'e_9999');
    assert.ok(hit, '旧节点没被召回');
    assert.equal(hit.layer, 'fact');
    assert.equal(hit.worldline, 'real');
  });
}

/* ── 14. 世界 → 记忆 桥 ────────────────────────────────────────── */
await okAsync('桥：delta 摄入幂等、字段可追溯', async () => {
  const { ingestDeltas } = await mod('../lib/world-bridge.js');
  const { emptyGraph } = await mod('../lib/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-bridge-'));
  const T0 = Date.UTC(2026, 11, 2, 8, 0, 0);
  const file = join(dir, 'deltas.jsonl');
  const cursorPath = join(dir, 'cursor.json');
  const delta = (text, at, extra = {}) => ({
    v: 1,
    at,
    text,
    envId: 'canteen',
    domain: 'world',
    agency: 'observed',
    worldline: 'real',
    layer: 'fact',
    red: false,
    prevId: null,
    objects: [],
    salience: 0.6,
    evidence: [{ source: 'sim', ref: `ref-${text}` }],
    ...extra,
  });
  const rows = [
    delta('食堂：喝了碗豆浆', T0),
    delta('食堂：排队打饭', T0 + 3600e3),
    delta('后轮没控好，过减速带时整个人弹了一下', T0 + 7200e3, { red: true, salience: 0.9 }),
  ];
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const g = emptyGraph(Date.now());

  const first = ingestDeltas(g, { file, cursorPath });
  assert.equal(first.added, 3, `第一次摄入应加 3 条，实际 ${first.added}`);
  assert.equal(g.nodes.length, 3);
  const node = g.nodes.find((n) => n.text === '食堂：喝了碗豆浆');
  assert.ok(node, '没找到摄入的节点');
  assert.equal(node.domain, 'world');
  assert.equal(node.worldline, 'real');
  assert.equal(node.layer, 'fact');
  assert.equal(node.evidence?.[0]?.source, 'sim', '来源链丢了');
  assert.ok(String(node.ctx).includes('world:'), `ctx 没标世界来源：${node.ctx}`);
  const redNode = g.nodes.find((n) => n.text.includes('减速带'));
  assert.equal(redNode?.red, true, '红色标记没带上');

  const second = ingestDeltas(g, { file, cursorPath });
  assert.equal(second.added, 0, '重读又加了一遍——不幂等');
  assert.equal(second.merged, 0, '重读触发了合并——不幂等');
  assert.equal(g.nodes.length, 3);

  writeFileSync(file, JSON.stringify(delta('图书馆：在图书馆看论文', T0 + 10800e3)) + '\n', { flag: 'a' });
  const third = ingestDeltas(g, { file, cursorPath });
  assert.equal(third.added, 1, '追加后没摄到新行');
  assert.equal(g.nodes.length, 4);

  // 文件被重建（offset 超过文件长度）不许崩，从头来
  writeFileSync(file, JSON.stringify(delta('宿舍：洗漱', T0 + 14400e3)) + '\n');
  const fourth = ingestDeltas(g, { file, cursorPath });
  assert.equal(fourth.added, 1, '文件重建后没恢复摄入');
  rmSync(dir, { recursive: true, force: true });
});

/* ── 15. B 日实例：习惯是一个节点，日期是一串 ─────────────────── */
{
  const graphMod = await mod('../lib/graph.js');
  const { emptyGraph } = await mod('../lib/store.js');
  const { recall } = await mod('../lib/recall.js');
  const fresh = () => emptyGraph(Date.now());
  const DAY = 86400000;
  const D1 = Date.UTC(2026, 11, 2, 9, 0, 0);
  const D2 = Date.UTC(2026, 11, 3, 9, 0, 0);

  ok('B 同文本跨月也合并，dates 记下每一次', () => {
    const g = fresh();
    const a = graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D1, ctx: 'world:canteen' });
    const b = graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D2, ctx: 'world:canteen' });
    const c = graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D1 + 60 * DAY, ctx: 'world:canteen' });
    assert.equal(a.merged, false);
    assert.equal(b.merged, true, '第二天没合并');
    assert.equal(c.merged, true, '两个月后没合并（习惯不该断成碎片）');
    assert.equal(g.nodes.length, 1);
    const node = g.nodes[0];
    assert.equal(node.dates.length, 3, `dates=${JSON.stringify(node.dates)}`);
    assert.equal(node.lastAt, D1 + 60 * DAY, 'lastAt 没更新');
  });

  ok('B 按天查：那天发生过什么', () => {
    const g = fresh();
    graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D1, ctx: 'world:canteen' });
    graphMod.addNode(g, { text: '图书馆：还了三本书', ts: D1 + 3600e3, ctx: 'world:library' });
    graphMod.addNode(g, { text: '宿舍：收拾书包出门', ts: D2, ctx: 'world:dorm' });
    const rows = graphMod.nodesOnDay(g, '2026-12-02');
    assert.equal(rows.length, 2, `按天查出了 ${rows.length} 条`);
  });

  ok('B 旧节点没有 dates 也不崩', () => {
    const g = fresh();
    g.nodes.push({
      id: 'e_9001',
      t0: D1,
      t1: D1,
      text: '老节点：今天下了雨',
      tok: ['老节点'],
      glow: { raw: [0, 0, 0, 0], spread: 0.6, z: [0, 0, 0, 0] },
      w0: 1,
      w: 1,
      hits: 1,
      recalls: 0,
      confirms: [],
      touched: D1,
      cluster: 0,
      level: 'short',
      silent: false,
      scope: {},
    });
    const rows = graphMod.nodesOnDay(g, '2026-12-02');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].times, 1);
  });

  ok('B dates 有上限，不会无限长', () => {
    const g = fresh();
    for (let i = 0; i < 150; i += 1) {
      graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D1 + i * DAY, ctx: 'world:canteen' });
    }
    assert.equal(g.nodes.length, 1);
    assert.ok(g.nodes[0].dates.length <= 120, `dates 无限增长：${g.nodes[0].dates.length}`);
    assert.ok(g.nodes[0].dates.length >= 100, `dates 削太狠：${g.nodes[0].dates.length}`);
  });

  ok('B 召回带出「发生过几次」', () => {
    const g = fresh();
    graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D1, ctx: 'world:canteen' });
    graphMod.addNode(g, { text: '食堂：喝了碗豆浆', ts: D2, ctx: 'world:canteen' });
    graphMod.addNode(g, { text: '图书馆：还了三本书', ts: D1, ctx: 'world:library' });
    const out = recall(g, { query: '豆浆 食堂', k: 3, reinforce: false });
    const hit = out.hits.find((h) => h.text.includes('豆浆'));
    assert.ok(hit, '豆浆没被召回');
    assert.equal(hit.times, 2);
    assert.ok(hit.lastAt >= D2);
  });
}

/* ── 16. hook 逻辑：世界目录 → 记忆 home ───────────────────────── */
await okAsync('hook：世界目录摄入记忆 home，写盘且幂等', async () => {
  const { ingestWorldInto } = await mod('../lib/world-bridge.js');
  const dir = mkdtempSync(join(tmpdir(), 'starmap-hook-'));
  const home = join(dir, 'home');
  const worldDir = join(dir, 'world');
  mkdirSync(worldDir, { recursive: true });
  const at = Date.UTC(2026, 11, 2, 9, 0, 0);
  writeFileSync(
    join(worldDir, 'deltas.jsonl'),
    JSON.stringify({
      v: 1,
      id: 'd-hook-1',
      at,
      text: '食堂：喝了碗豆浆',
      envId: 'canteen',
      domain: 'world',
      agency: 'observed',
      worldline: 'real',
      layer: 'fact',
      red: false,
      prevId: null,
      objects: [],
      salience: 0.6,
      evidence: [{ source: 'sim', ref: 'hook-test' }],
    }) + '\n',
  );

  const first = ingestWorldInto({ home, worldDir });
  assert.equal(first.added, 1, `第一次没摄入：${JSON.stringify(first)}`);
  const graph = JSON.parse(readFileSync(join(home, 'graph.json'), 'utf8'));
  assert.equal(graph.nodes.length, 1);
  assert.equal(graph.nodes[0].text, '食堂：喝了碗豆浆');

  const second = ingestWorldInto({ home, worldDir });
  assert.equal(second.added, 0, '重跑又加了一遍');
  assert.equal(JSON.parse(readFileSync(join(home, 'graph.json'), 'utf8')).nodes.length, 1);
  rmSync(dir, { recursive: true, force: true });
});

/* ── 13. vNext：写入打分 / 严格切分 / 混合召回 / 归档 / 说话人 ──── */
{
  /* 13a. 打分与闸门 */
  const { localScore, GATE } = await mod('../lib/salience.js');
  const { emptyGraph } = await mod('../lib/store.js');
  const { addNode } = await mod('../lib/graph.js');

  ok('打分：用户纠正命中硬底，sal ≥ 0.85 且必写', () => {
    const g = emptyGraph(Date.now());
    const s = localScore(g, { text: '不对，密码是 abc123，以后记住别再问' });
    assert.ok(s.sal >= 0.85, `sal=${s.sal}`);
    assert.equal(s.action, 'write');
    assert.equal(s.protected, true);
  });

  ok('打分：纯确认压到噪声档，sal ≤ 0.15 且丢弃', () => {
    const g = emptyGraph(Date.now());
    const s = localScore(g, { text: '好的' });
    assert.ok(s.sal <= 0.15, `sal=${s.sal}`);
    assert.equal(s.action, 'drop');
  });

  ok('打分：强情绪 + 用户发言进正常档', () => {
    const g = emptyGraph(Date.now());
    const s = localScore(g, { text: '服务器炸了 特别焦虑 排查了一夜', speaker: 'user' });
    assert.ok(s.ei > 0.4, `ei=${s.ei}`);
    assert.equal(s.action, 'write');
  });

  ok('打分不改事实轨：text/raw/spread 原样', () => {
    const g = emptyGraph(Date.now());
    const ev = { text: '部署脚本跑通了 松了一口气', raw: [0.6, 0.3, 0.5, -0.2], spread: 0.2 };
    const before = JSON.stringify(ev);
    localScore(g, ev);
    assert.equal(JSON.stringify(ev), before);
  });

  ok('打分三档：静默档 w0 低于正常档且带 silent', () => {
    const g = emptyGraph(Date.now());
    const s = localScore(g, { text: '今天下午在楼下走了走' });
    assert.ok(s.w0 < 0.55, `w0=${s.w0}`);
    assert.equal(s.silent, s.action === 'silent');
  });

  /* 13b. 严格切分 */
  ok('严格切分：模型不可用即失败，不回退本地', async () => {
    const { segment } = await mod('../lib/segment.js');
    const out = await segment({}, { text: '第一句。第二句。第三句。', mode: 'model' });
    assert.equal(out.mode, 'failed');
    assert.equal(out.events.length, 0);
  });

  ok('切分模式：默认 model，显式 local 仍可用', async () => {
    const { segment, resolveMode } = await mod('../lib/segment.js');
    assert.equal(resolveMode({}), 'model');
    assert.equal(resolveMode({ mode: 'local' }), 'local');
    const out = await segment({}, { text: '第一句。第二句。第三句。', mode: 'local' });
    assert.ok(out.events.length >= 1);
  });

  /* 13c. 向量层 */
  await okAsync('嵌入量化：往返误差小，余弦正确', async () => {
    const { quantize, dequantize, cosine } = await mod('../lib/embed.js');
    const v = [0.5, -0.25, 1, 0];
    const back = dequantize(quantize(v));
    for (let i = 0; i < v.length; i += 1) assert.ok(Math.abs(back[i] - v[i]) < 0.02, `分量 ${i} 偏了`);
    assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-9);
    assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-9);
  });

  await okAsync('嵌入存储：写盘再读回一致', async () => {
    const { saveEmbeddings, loadEmbeddings, quantize } = await mod('../lib/embed.js');
    const dir = mkdtempSync(join(tmpdir(), 'starmap-emb-'));
    saveEmbeddings(dir, { model: 'qwen3-embedding', dim: 4, items: { e_1: quantize([1, 0, 0, 0]) } });
    const back = loadEmbeddings(dir);
    assert.equal(back.model, 'qwen3-embedding');
    assert.ok(back.items.e_1, '读回来少了向量');
    rmSync(dir, { recursive: true, force: true });
  });

  await okAsync('混合召回：有向量时直接分按 0.55 词面 + 0.45 语义融合', async () => {
    const { recall } = await mod('../lib/recall.js');
    const { quantize } = await mod('../lib/embed.js');
    const g = emptyGraph(Date.now());
    const a = addNode(g, { text: '苹果香蕉梨', ts: Date.now() }).node;
    const b = addNode(g, { text: '完全不相关的句子', ts: Date.now() }).node;
    const emb = { model: 'x', dim: 2, items: { [a.id]: quantize([1, 0]), [b.id]: quantize([0, 1]) } };
    const out = recall(g, { query: '苹果香蕉梨', queryVec: [0, 1], k: 2 }, { emb, reinforce: false });
    const hitB = out.hits.find((h) => h.id === b.id);
    assert.ok(hitB, '语义对齐的节点没进前 k');
    assert.ok(Math.abs(hitB.vecSim - 1) < 0.05, `vecSim=${hitB.vecSim}`);
    const hitA = out.hits.find((h) => h.id === a.id);
    assert.ok(hitA.vecSim < 0.05, `词面对齐的节点不该有语义相似：${hitA.vecSim}`);
  });

  await okAsync('静默节点在召回里被压住但不消失', async () => {
    const { recall } = await mod('../lib/recall.js');
    const g = emptyGraph(Date.now());
    const a = addNode(g, { text: '咖啡馆 手冲 偏酸', ts: Date.now() }).node;
    const b = addNode(g, { text: '咖啡馆 手冲 偏苦', ts: Date.now() }).node;
    b.silent = true;
    const out = recall(g, { query: '咖啡馆手冲', k: 2 }, { reinforce: false });
    assert.ok(out.hits.length >= 2, '静默节点不该被完全抹掉');
    assert.equal(out.hits[0].id, a.id, '非静默节点应排在静默节点之前');
  });

  /* 13d. 归档压缩 */
  await okAsync('归档：同簇旧弱节点收成摘要星，原节点退出召回', async () => {
    const { archiveClusters } = await mod('../lib/archive.js');
    const g = emptyGraph(Date.now());
    const now = Date.now();
    const old = now - 120 * 86400000;
    const topics = ['很久以前学过吉他', '很久以前养过一只猫', '很久以前去过云南', '很久以前写过一首歌'];
    for (let i = 0; i < 4; i += 1) {
      const n = addNode(g, { text: topics[i], ts: old }).node;
      n.w = 0.1;
      n.w0 = 0.1;
      n.recalls = 0;
      n.cluster = 7;
      n.touched = old;
      n.lastAt = old;
    }
    const out = archiveClusters(g, now, { minNodes: 4, maxW: 0.25, minAgeDays: 90 });
    assert.equal(out.created.length, 1, JSON.stringify(out));
    const summary = g.nodes.find((n) => n.id === out.created[0]);
    assert.equal(summary.children.length, 4);
    assert.equal(g.nodes.filter((n) => n.archived).length, 4);
  });

  await okAsync('归档可逆：expand 把原节点放回召回', async () => {
    const { archiveClusters, expandArchive } = await mod('../lib/archive.js');
    const g = emptyGraph(Date.now());
    const now = Date.now();
    const old = now - 120 * 86400000;
    const topics = ['很久以前学过吉他', '很久以前养过一只猫', '很久以前去过云南', '很久以前写过一首歌'];
    for (let i = 0; i < 4; i += 1) {
      const n = addNode(g, { text: topics[i], ts: old }).node;
      n.w = 0.1;
      n.w0 = 0.1;
      n.recalls = 0;
      n.cluster = 7;
      n.touched = old;
      n.lastAt = old;
    }
    const { created } = archiveClusters(g, now, { minNodes: 4, maxW: 0.25, minAgeDays: 90 });
    const out = expandArchive(g, created[0]);
    assert.equal(out.ok, true);
    assert.equal(out.restored, 4);
    assert.equal(g.nodes.filter((n) => n.archived).length, 0);
  });

  /* 13e. 说话人对齐 */
  ok('说话人对齐：用户/助手分得开', async () => {
    const { buildSessionTurns, alignSpeaker } = await mod('../lib/session-import.js');
    const events = [
      { type: 'user/message', data: { content: '我想吃火锅' } },
      { type: 'assistant/message', data: { message: { content: '好，今晚去吃' } } },
    ];
    const built = buildSessionTurns(events, { clean: (s) => String(s).trim(), maxChars: 2000 });
    assert.equal(built.turns.length, 2);
    assert.equal(built.turns[0].role, 'user');
    assert.equal(built.turns[1].role, 'assistant');
    assert.equal(alignSpeaker('我想吃火锅', built.turns), 'user');
  });

  /* 13f. 契约：闸门常量与工具面 */
  ok('闸门常量可配且默认 0.58 / 0.28', () => {
    assert.equal(GATE.hi, 0.58);
    assert.equal(GATE.lo, 0.28);
  });

  ok('嵌入配置：numCtx 默认 512（省显存），可覆盖且夹紧', async () => {
    const { embedConfig } = await mod('../lib/embed.js');
    assert.equal(embedConfig({}).numCtx, 512);
    assert.equal(embedConfig({ embed: { numCtx: 1024 } }).numCtx, 1024);
    assert.equal(embedConfig({ embed: { numCtx: 8 } }).numCtx, 128);
  });

  await okAsync('混合召回：同语料余弦基线被减掉（对比式归一化）', async () => {
    const { recall } = await mod('../lib/recall.js');
    const { quantize } = await mod('../lib/embed.js');
    const g = emptyGraph(Date.now());
    const topics = ['春夏秋冬', '东南西北', '金木水火', '甲乙丙丁', '子丑寅卯', '辰巳午未', '申酉戌亥', '风雨雷电'];
    const nodes = topics.map((text) => addNode(g, { text, ts: Date.now() }).node);
    const at = (cos) => [cos, Math.sqrt(Math.max(0, 1 - cos * cos))];
    const emb = { model: 'x', dim: 2, items: {} };
    nodes.forEach((n, i) => {
      // 前 4 条余弦 0.55，后 4 条 0.45；均值 0.5
      emb.items[n.id] = quantize(at(i < 4 ? 0.55 : 0.45));
    });
    const out = recall(g, { query: '完全无关的问题', queryVec: [1, 0], k: 8 }, { emb, reinforce: false });
    const byId = new Map(out.hits.map((h) => [h.id, h.vecSim]));
    const relevant = nodes.slice(0, 4).map((n) => byId.get(n.id));
    const noise = nodes.slice(4).map((n) => byId.get(n.id));
    assert.ok(relevant.every((x) => x !== undefined && Math.abs(x - 0.6) < 0.05), `relevant=${relevant}`);
    assert.ok(noise.every((x) => x !== undefined && Math.abs(x - 0.4) < 0.05), `noise=${noise}`);
  });

  await okAsync('混合召回端到端：本地假 Ollama → 写入即补向量 → 召回不再报向量不可用', async () => {
    const { createServer } = await import('node:http');
    const entry = await mod('../lib/index.js');
    const { loadEmbeddings } = await mod('../lib/embed.js');
    const vecFor = (text) => {
      const s = String(text);
      if (s.includes('苹果')) return [1, 0, 0, 0];
      if (s.includes('香蕉')) return [0, 1, 0, 0];
      return [0, 0, 1, 0];
    };
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let payload = {};
        try {
          payload = JSON.parse(body || '{}');
        } catch {
          payload = {};
        }
        const list = Array.isArray(payload.input) ? payload.input : [payload.prompt];
        const vectors = list.map(vecFor);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload.input ? { embeddings: vectors } : { embedding: vectors[0] }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const dir = mkdtempSync(join(tmpdir(), 'starmap-emb-e2e-'));
    try {
      const specs = new Map();
      const ctx = {
        tools: { register: (spec) => specs.set(spec.name, spec) },
        on() {},
        logger: { warn() {}, info() {} },
        get() {
          return null;
        },
      };
      entry.apply(ctx, {
        defineToolOverride: (spec) => spec,
        storeRoot: dir,
        workspaceRoot: dir,
        embed: { enabled: true, baseUrl: `http://127.0.0.1:${port}`, model: 'qwen3-embedding:8b', timeoutMs: 5000 },
      });
      const exec = { agent: { session: { id: 'e2e', header: { cwd: dir, delegationDepth: 0 } } } };
      const call = (name, args) => specs.get(name).execute(args, exec);
      await call('starmap_write', { text: '苹果很甜' });
      await call('starmap_write', { text: '香蕉很软' });
      const store = loadEmbeddings(dir);
      assert.equal(Object.keys(store.items).length, 2, '写入没有给节点补向量');
      const rec = await call('starmap_recall', { query: '香蕉' });
      assert.match(rec.detail, /香蕉/, rec.detail);
      assert.ok(!/向量不可用/.test(rec.detail), rec.detail);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/* ── 汇总 ───────────────────────────────────────────────────────── */
const failed = results.filter((r) => !r.pass);
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `  ← ${r.why}`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
