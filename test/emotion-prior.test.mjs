/**
 * 模块 C：实体情绪先验 + 词汇情绪感知。
 *
 * 纪律：先写会红的断言，再补实现。这里最要紧的一条是「同一个词在两种语境下
 * 修正方向相反」——如果哪天有人把逐词修正改成整段平均，这条会立刻红。
 *
 * 跑：node test/emotion-prior.test.mjs   （退出码 0 = 通过）
 */

import assert from 'node:assert/strict';
import { LEXICON, glowOf, norm } from '../lib/emotion.js';
import { PRIOR_WEIGHT, SPREAD_SHRINK, entityEmotionPrior, senseOf, wordEntityAdjust } from '../lib/emotion-prior.js';

const results = [];

function ok(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, why: String(error?.message ?? error) });
  }
}

/** 浮点比较：四维逐维容差，比 deepEqual 适合数值结果。 */
function closeVec(actual, expected, eps = 1e-4) {
  assert.ok(Array.isArray(actual), '结果不是数组');
  assert.equal(actual.length, expected.length, `维度不一致: ${actual} vs ${expected}`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= eps,
      `第 ${i} 维 ${actual[i]} 与期望 ${expected[i]} 差了 ${Math.abs(actual[i] - expected[i])}`,
    );
  }
}

/* ── 夹具：实体库 + 星图 ─────────────────────────────────────────── */

const store = {
  entities: {
    ent_server: { id: 'ent_server', name: '服务器', nodeIds: ['e_1', 'e_2'] },
    ent_food: { id: 'ent_food', name: '炸鸡', nodeIds: ['e_3'] },
    ent_empty: { id: 'ent_empty', name: '空壳', nodeIds: [] },
    ent_ghost: { id: 'ent_ghost', name: '查无此节点', nodeIds: ['e_404'] },
    ent_zero: { id: 'ent_zero', name: '零光晕', nodeIds: ['z_1'] },
    ent_noglow: { id: 'ent_noglow', name: '没光晕', nodeIds: ['n_1'] },
    ent_dup: { id: 'ent_dup', name: '重复挂接', nodeIds: ['e_1', 'e_1', 'e_3'] },
  },
};

const graph = {
  nodes: [
    { id: 'e_1', glow: { raw: [-0.6, 0.7, 0.2, 0.6], spread: 0.4 } },
    { id: 'e_2', glow: { raw: [-0.4, 0.5, 0.0, 0.8], spread: 0.3 } },
    { id: 'e_3', glow: { raw: [0.7, 0.2, 0.6, -0.2], spread: 0.2 } },
    { id: 'z_1', glow: { raw: [0, 0, 0, 0], spread: 0.5 } },
    { id: 'n_1', glow: { spread: 0.5 } },
  ],
};

/* ── 1. entityEmotionPrior ───────────────────────────────────────── */

ok('entityEmotionPrior：两个节点的 raw 取均值', () => {
  const prior = entityEmotionPrior(store, graph, 'ent_server');
  closeVec(prior, [-0.5, 0.6, 0.1, 0.7], 1e-9);
});

ok('entityEmotionPrior：没有节点 / 实体不存在 / 节点查无此 id → null', () => {
  assert.equal(entityEmotionPrior(store, graph, 'ent_empty'), null); // nodeIds: []
  assert.equal(entityEmotionPrior(store, graph, 'ent_ghost'), null); // 节点不在图里
  assert.equal(entityEmotionPrior(store, graph, 'ent_missing'), null); // 实体不存在
  assert.equal(entityEmotionPrior(store, graph, 'ent_noglow'), null); // 节点没有 glow.raw
  assert.equal(entityEmotionPrior(null, graph, 'ent_server'), null);
  assert.equal(entityEmotionPrior(store, null, 'ent_server'), null);
});

ok('entityEmotionPrior：均值四维全零 → null（全零不是中性，是没信息）', () => {
  assert.equal(entityEmotionPrior(store, graph, 'ent_zero'), null);
});

ok('entityEmotionPrior：重复挂接的同一节点只算一票', () => {
  // e_1 + e_1 + e_3 → 去重后是 e_1 与 e_3 的均值
  closeVec(entityEmotionPrior(store, graph, 'ent_dup'), [(0.7 - 0.6) / 2, (0.7 + 0.2) / 2, (0.2 + 0.6) / 2, (0.6 - 0.2) / 2], 1e-9);
});

ok('entityEmotionPrior：graph.nodes 是对象表也能按 id 找', () => {
  const asObject = { nodes: { e_1: graph.nodes[0], e_2: graph.nodes[1], e_3: graph.nodes[2] } };
  closeVec(entityEmotionPrior(store, asObject, 'ent_server'), [-0.5, 0.6, 0.1, 0.7], 1e-9);
});

/* ── 2. wordEntityAdjust ─────────────────────────────────────────── */

// 效价很小的词：负先验一掺就能把它压成负数，方向看得最清楚。
const LEX_FLIP = { 翻: [0.2, 0.4, 0.3, 0.2] };
const flipGlow = glowOf('翻车了', LEX_FLIP);
const NEG_PRIOR = [-0.9, 0.8, 0.1, 0.7];

ok('wordEntityAdjust：hits 命中 + 先验为负 → 效价翻到负数', () => {
  const out = wordEntityAdjust(flipGlow, { mention: '翻', entity: { id: 'ent_x' }, prior: NEG_PRIOR });
  assert.equal(out.applied, true);
  assert.ok(out.raw[0] < 0, `valence=${out.raw[0]} 应该被压成负数`);
  closeVec(out.raw, [
    0.2 * (1 - PRIOR_WEIGHT) + -0.9 * PRIOR_WEIGHT,
    0.4 * (1 - PRIOR_WEIGHT) + 0.8 * PRIOR_WEIGHT,
    0.3 * (1 - PRIOR_WEIGHT) + 0.1 * PRIOR_WEIGHT,
    0.2 * (1 - PRIOR_WEIGHT) + 0.7 * PRIOR_WEIGHT,
  ], 1e-12);
});

ok('wordEntityAdjust：delta 是「修正后 - 修正前」的逐维差', () => {
  const out = wordEntityAdjust(flipGlow, { mention: '翻', prior: NEG_PRIOR });
  for (let i = 0; i < 4; i += 1) assert.equal(out.delta[i], out.raw[i] - flipGlow.raw[i]);
  assert.ok(out.delta[0] < 0, '负先验应当把效价往下拉');
  assert.ok(out.delta[1] > 0, '高唤醒先验应当把唤醒往上推');
});

ok('wordEntityAdjust：hits 里没有 mention → 不应用，原样返回副本', () => {
  const out = wordEntityAdjust(flipGlow, { mention: '炸', prior: NEG_PRIOR });
  assert.equal(out.applied, false);
  assert.deepEqual(out.raw, flipGlow.raw);
  assert.notEqual(out.raw, flipGlow.raw, '应当返回副本，不能把内部数组递出去');
  assert.equal(out.spread, flipGlow.spread);
  assert.deepEqual(out.delta, [0, 0, 0, 0]);
});

ok('wordEntityAdjust：prior 为 null / 全零 / 形状不对 → 不应用', () => {
  assert.equal(wordEntityAdjust(flipGlow, { mention: '翻', prior: null }).applied, false);
  assert.equal(wordEntityAdjust(flipGlow, { mention: '翻', prior: [0, 0, 0, 0] }).applied, false);
  assert.equal(wordEntityAdjust(flipGlow, { mention: '翻', prior: [0.1, 0.2] }).applied, false);
  assert.deepEqual(wordEntityAdjust(flipGlow, { mention: '翻', prior: null }).raw, flipGlow.raw);
});

ok('wordEntityAdjust：spread 按 norm(prior) 收缩，最多收 30%', () => {
  const base = glowOf('很开心但很累', LEXICON);
  const prior = [-0.8, 0.2, 0.1, 0.5];
  const out = wordEntityAdjust(base, { mention: '开心', prior });
  const expected = base.spread * (1 - SPREAD_SHRINK * Math.min(1, norm(prior)));
  assert.equal(out.applied, true);
  assert.equal(out.spread, expected);
  assert.ok(out.spread < base.spread, 'shrink 之后应当比原来紧');
  assert.ok(out.spread > base.spread * 0.7, '最多只能收 30%');
});

ok('wordEntityAdjust：不改动传入的 baseGlow', () => {
  const before = { raw: flipGlow.raw.slice(), spread: flipGlow.spread, hits: flipGlow.hits.slice() };
  wordEntityAdjust(flipGlow, { mention: '翻', prior: NEG_PRIOR });
  assert.deepEqual(flipGlow.raw, before.raw);
  assert.equal(flipGlow.spread, before.spread);
  assert.deepEqual(flipGlow.hits, before.hits);
});

/* ── 3. senseOf ──────────────────────────────────────────────────── */

const TEXTS = ['今天好开心', '非常不开心', '开心很开心', '崩溃了很不爽', '无聊很无聊', '没什么情绪的一句', ''];

ok('senseOf：没有 hintOf 时与 glowOf 逐字一致（raw + spread + hits）', () => {
  for (const text of TEXTS) {
    const a = senseOf(text, { lexicon: LEXICON });
    const b = glowOf(text, LEXICON);
    assert.deepEqual(a.raw, b.raw, `raw 不一致: ${text}`);
    assert.equal(a.spread, b.spread, `spread 不一致: ${text}`);
    assert.deepEqual(a.hits, b.hits, `hits 不一致: ${text}`);
    assert.deepEqual(a.used, []);
  }
});

ok('senseOf：hintOf 全返回 null 时也与 glowOf 一致', () => {
  for (const text of TEXTS) {
    const a = senseOf(text, { lexicon: LEXICON, hintOf: () => null });
    const b = glowOf(text, LEXICON);
    assert.deepEqual(a.raw, b.raw, `raw 不一致: ${text}`);
    assert.equal(a.spread, b.spread, `spread 不一致: ${text}`);
    assert.deepEqual(a.hits, b.hits, `hits 不一致: ${text}`);
    assert.deepEqual(a.used, []);
  }
});

/**
 * 恒等先验：把「该词在这段语境里自己的分量」当成先验。
 * 修正 1/4 权重不该把结果推离原值——这正好用来锁住否定/程度副词的复刻是否与 glowOf 同源。
 */
function identityHint(text, lex, word) {
  const at = text.indexOf(word);
  const window = text.slice(Math.max(0, at - 3), at) + word;
  const prior = glowOf(window, { [word]: lex[word] }).raw;
  return () => ({ entity: { id: 'ent_self' }, prior });
}

ok('senseOf：恒等先验 → 与 glowOf 一致（否定、程度副词都算）', () => {
  const cases = [
    ['非常不开心', '开心'],
    ['很不开心', '开心'],
    ['今天太开心了', '开心'],
    ['有点累', '累'],
    ['崩溃了', '崩溃'],
  ];
  for (const [text, word] of cases) {
    const a = senseOf(text, { lexicon: LEXICON, hintOf: identityHint(text, LEXICON, word) });
    const b = glowOf(text, LEXICON);
    closeVec(a.raw, b.raw, 1e-3);
    assert.ok(Math.abs(a.spread - b.spread) < 1e-3, `${text}: spread ${a.spread} vs ${b.spread}`);
    assert.deepEqual(a.hits, b.hits, text);
  }
});

ok('senseOf：多词文本 + 逐词恒等先验 = glowOf', () => {
  const hint = (word) => (LEXICON[word] ? { entity: { id: 'ent_self' }, prior: LEXICON[word] } : null);
  const a = senseOf('开心但累', { lexicon: LEXICON, hintOf: hint });
  const b = glowOf('开心但累', LEXICON);
  closeVec(a.raw, b.raw, 1e-3);
  assert.ok(Math.abs(a.spread - b.spread) < 1e-3);
  assert.deepEqual(a.used, ['开心', '累']);
});

/* 关键场景：同一个「炸」在两种语境里修正方向相反。默认词表里没有「炸」，
 * 正好用自定义词表说明「词表是静态的，语境修正才是动态的那一层」。 */
const LEX_DEMO = {
  炸: [-0.55, 0.75, 0.2, 0.6], // 字面：出事、爆掉 —— 偏负、高唤醒
  香: [0.6, 0.3, 0.5, -0.2],
};
const SERVER_PRIOR = [-0.9, 0.8, 0.0, 0.75]; // 服务器出事：更负、更紧张
const FOOD_PRIOR = [0.8, 0.4, 0.5, 0.1]; // 炸鸡：正效价、有支配感
const serverHint = (word) => (word === '炸' ? { entity: { id: 'ent_server' }, prior: SERVER_PRIOR } : null);
const foodHint = (word) => (word === '炸' ? { entity: { id: 'ent_food' }, prior: FOOD_PRIOR } : null);

ok('senseOf：同一个「炸」在「服务器炸了」与「炸鸡真香」里修正方向相反', () => {
  const brokenBase = glowOf('服务器炸了', LEX_DEMO);
  const broken = senseOf('服务器炸了', { lexicon: LEX_DEMO, hintOf: serverHint });
  const foodBase = glowOf('炸鸡真香', LEX_DEMO);
  const food = senseOf('炸鸡真香', { lexicon: LEX_DEMO, hintOf: foodHint });

  assert.ok(broken.raw[0] < brokenBase.raw[0], `服务器：${broken.raw[0]} 应比 ${brokenBase.raw[0]} 更负`);
  assert.ok(food.raw[0] > foodBase.raw[0], `炸鸡：${food.raw[0]} 应比 ${foodBase.raw[0]} 更正`);
  assert.ok(broken.raw[0] < 0 && food.raw[0] > 0, '同一句话的效价应该落在符号的两边');
  closeVec(broken.raw, [-0.6375, 0.7625, 0.15, 0.6375]);
  closeVec(food.raw, [0.1938, 0.4813, 0.3875, 0.1375]);
  assert.deepEqual(broken.used, ['炸']);
  assert.deepEqual(food.used, ['炸'], '「香」没有 hint，不该进 used');
});

ok('senseOf：两词各被自己的先验修正，互不串味', () => {
  const P_HAPPY = [-0.9, -0.3, 0.1, 0.4]; // 这里的「开心」历史上其实偏负面
  const P_TIRED = [0.8, 0.5, 0.6, 0.0]; // 这里的「累」历史上其实偏正面
  const hint = (word) => {
    if (word === '开心') return { entity: { id: 'ent_a' }, prior: P_HAPPY };
    if (word === '累') return { entity: { id: 'ent_b' }, prior: P_TIRED };
    return null;
  };
  const out = senseOf('开心但累', { lexicon: LEXICON, hintOf: hint });

  // 手工算：开心 → P_HAPPY、累 → P_TIRED，各自掺 1/4，再等权取均值。
  const happy = [0.8, 0.5, 0.6, 0.15];
  const tired = [-0.45, -0.45, 0.1, 0.15];
  const adjHappy = happy.map((x, i) => x * (1 - PRIOR_WEIGHT) + P_HAPPY[i] * PRIOR_WEIGHT);
  const adjTired = tired.map((x, i) => x * (1 - PRIOR_WEIGHT) + P_TIRED[i] * PRIOR_WEIGHT);
  const expected = adjHappy.map((x, i) => (x + adjTired[i]) / 2);

  closeVec(out.raw, expected, 2e-4);
  assert.deepEqual(out.used, ['开心', '累']);
  assert.deepEqual(out.hits, glowOf('开心但累', LEXICON).hits);

  // 串味判据：若把「开心」的先验套到两个字上，结果会明显不同——逐词必须各用各的。
  const allHappy = senseOf('开心但累', {
    lexicon: LEXICON,
    hintOf: () => ({ entity: { id: 'ent_a' }, prior: P_HAPPY }),
  });
  assert.ok(Math.abs(out.raw[0] - allHappy.raw[0]) > 0.05, '把一个词先验套到另一个词上，均值会明显不同');
});

ok('senseOf：只给一个词 hint 时，另一个词的分量保持原样', () => {
  const P_HAPPY = [-0.9, -0.3, 0.1, 0.4];
  const out = senseOf('开心但累', {
    lexicon: LEXICON,
    hintOf: (word) => (word === '开心' ? { entity: { id: 'ent_a' }, prior: P_HAPPY } : null),
  });
  const happy = [0.8, 0.5, 0.6, 0.15].map((x, i) => x * (1 - PRIOR_WEIGHT) + P_HAPPY[i] * PRIOR_WEIGHT);
  const tired = [-0.45, -0.45, 0.1, 0.15]; // 没被修正
  closeVec(out.raw, happy.map((x, i) => (x + tired[i]) / 2), 2e-4);
  assert.deepEqual(out.used, ['开心'], '「累」没有 hint，不该被记进 used');

  // 与「整段掺一次」的错误实现对照：那种写法会把先验渗到没 hint 的「累」上。
  const globalBlend = glowOf('开心但累', LEXICON).raw.map((x, i) => x * (1 - PRIOR_WEIGHT) + P_HAPPY[i] * PRIOR_WEIGHT);
  assert.ok(Math.abs(out.raw[0] - globalBlend[0]) > 0.05, '先验不该渗到没有 hint 的词上');
});

ok('senseOf：同一个词出现两次，used 只记一次', () => {
  const out = senseOf('炸了又炸', { lexicon: LEX_DEMO, hintOf: serverHint });
  assert.deepEqual(out.hits, ['炸', '炸']);
  assert.deepEqual(out.used, ['炸']);
});

ok('senseOf：全零先验视同没 hint', () => {
  const out = senseOf('很开心但很累', { lexicon: LEXICON, hintOf: () => ({ entity: { id: 'x' }, prior: [0, 0, 0, 0] }) });
  const base = glowOf('很开心但很累', LEXICON);
  assert.deepEqual(out.raw, base.raw);
  assert.equal(out.spread, base.spread);
  assert.deepEqual(out.used, []);
});

ok('senseOf：空文本/无命中 → 零光晕 + spread=1', () => {
  assert.deepEqual(
    senseOf('', { lexicon: LEXICON, hintOf: () => ({ entity: null, prior: [0.5, 0.5, 0.5, 0.5] }) }),
    { raw: [0, 0, 0, 0], spread: 1, hits: [], used: [] },
  );
  assert.deepEqual(senseOf('完全没有任何情绪词', { lexicon: LEXICON, hintOf: () => null }), {
    raw: [0, 0, 0, 0],
    spread: 1,
    hits: [],
    used: [],
  });
});

ok('senseOf：有 hint 时 hits 顺序与 glowOf 一致', () => {
  const out = senseOf('崩溃了很不爽', { lexicon: LEXICON, hintOf: () => ({ entity: { id: 'x' }, prior: [-0.5, 0.5, 0.2, 0.6] }) });
  assert.deepEqual(out.hits, glowOf('崩溃了很不爽', LEXICON).hits);
});

/* ── 汇总 ────────────────────────────────────────────────────────── */

const failed = results.filter((r) => !r.pass);
for (const r of results) console.log(`${r.pass ? 'ok  ' : 'FAIL'} ${r.name}${r.pass ? '' : `\n       ${r.why}`}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
