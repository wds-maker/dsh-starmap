/**
 * 实体消解测试：`node test/entity-resolve.test.mjs`，退出码 0 = 通过。
 *
 * 原则：全部用假 store + 注入的 findByName/search/embed/callModel，
 * 不碰磁盘、不联网、不依赖 lib/entities.js（A 模块此时可能还没写完）。
 * 也**故意不测**「动态 import 兜底」——A 模块一旦落地，那条路径的结果会随 A 变，
 * 把它写死成断言只会制造假失败。
 */

import assert from 'node:assert/strict';
import { RESOLVE_THRESHOLDS, resolveMentions, judgeBatch } from '../lib/entity-resolve.js';

/* ── 测试脚手架 ─────────────────────────────────────────── */

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
  }
}

/** 符合契约 schema 的假实体库（vec 用 null：这里只走注入的 search）。 */
function baseStore() {
  return {
    version: 1,
    dim: 4,
    model: 'test-embed',
    nextId: 3,
    entities: {
      ent_0001: {
        id: 'ent_0001',
        name: 'DSH',
        aliases: ['dsh', 'deepseek harness'],
        vec: null,
        type: 'system',
        nodeIds: ['e_1'],
        count: 26,
        firstSeen: 1,
        lastSeen: 2,
        emotionPrior: null,
        createdAt: 1,
        updatedAt: 2,
      },
      ent_0002: {
        id: 'ent_0002',
        name: 'Kuroinu',
        aliases: ['kuro'],
        vec: null,
        type: 'tool',
        nodeIds: ['e_2'],
        count: 4,
        firstSeen: 1,
        lastSeen: 2,
        emotionPrior: null,
        createdAt: 1,
        updatedAt: 2,
      },
    },
    aliasIndex: { dsh: 'ent_0001', 'deepseek harness': 'ent_0001', kuroinu: 'ent_0002' },
  };
}

/** findByName 桩：只认 aliasIndex，顺带计数。 */
function makeFindByName() {
  let calls = 0;
  const fn = (store, raw) => {
    calls += 1;
    const key = String(raw ?? '').trim().toLowerCase();
    const id = store.aliasIndex[key];
    return id ? (store.entities[id] ?? null) : null;
  };
  fn.count = () => calls;
  return fn;
}

/** search 桩：按向量引用查表（embed 返回的数组是同一个引用，所以这里能精确对上）。 */
function makeSearch() {
  const table = new WeakMap();
  let calls = 0;
  const fn = (store, vec, k = 8) => {
    calls += 1;
    return (table.get(vec) ?? []).slice(0, k).map((row) => ({ id: row.id, cos: row.cos }));
  };
  fn.forVec = (vec, rows) => {
    table.set(vec, rows);
    return vec;
  };
  fn.count = () => calls;
  return fn;
}

/** embed 桩：文本 → 预置向量；返回**同一个数组引用**，WeakMap 查表才成立。 */
function makeEmbed(vecByText) {
  let calls = 0;
  const fn = async (texts) => {
    calls += 1;
    return texts.map((text) => vecByText.get(text) ?? [0, 0, 0, 1]);
  };
  fn.count = () => calls;
  return fn;
}

/** 模型桩：记录调用次数与入参。 */
function makeModel(handler) {
  let calls = 0;
  const prompts = [];
  const fn = async (ctx, input) => {
    calls += 1;
    prompts.push(input);
    return handler(input, calls);
  };
  fn.count = () => calls;
  fn.prompts = prompts;
  return fn;
}

let vecSeed = 0;
function newVec() {
  vecSeed += 1;
  return [vecSeed, 1, 0, 0];
}

function middleBandSearch(search, mentionVec, options = {}) {
  // 0.80：够过 newEntity(0.72)、够不着 autoLink(0.90) → 中间带
  search.forVec(mentionVec, [
    { id: 'ent_0001', cos: options.top ?? 0.8 },
    { id: 'ent_0002', cos: options.second ?? 0.6 },
  ]);
}

const ctx = {};

/* ── 用例 ───────────────────────────────────────────────── */

console.log('实体消解测试（test/entity-resolve.test.mjs）');

await test('契约阈值默认值没被改', () => {
  assert.equal(RESOLVE_THRESHOLDS.autoLink, 0.9);
  assert.equal(RESOLVE_THRESHOLDS.newEntity, 0.72);
  assert.equal(RESOLVE_THRESHOLDS.margin, 0.04);
  assert.equal(RESOLVE_THRESHOLDS.batch, 16);
});

await test('别名命中：link/alias，且不调模型、不算向量', async () => {
  const store = baseStore();
  const findByName = makeFindByName();
  const search = makeSearch();
  const embed = makeEmbed(new Map());
  const model = makeModel(() => ({ ok: true, text: '{"items":[]}' }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: ['DSH'],
    store,
    embed,
    opts: { findByName, search, callModel: model },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].action, 'link');
  assert.equal(results[0].reason, 'alias');
  assert.equal(results[0].entityId, 'ent_0001');
  assert.equal(results[0].candidate.name, 'DSH');
  assert.equal(model.count(), 0);
  assert.equal(embed.count(), 0);
  assert.equal(search.count(), 0);
  assert.equal(llm.calls, 0);
  assert.equal(llm.judged, 0);
});

await test('高置信 ANN：直接挂接，不调模型', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = 'dsh 插件运行时'; // 不在 aliasIndex 里，走 ANN
  const vec = newVec();
  search.forVec(vec, [
    { id: 'ent_0001', cos: 0.95 },
    { id: 'ent_0002', cos: 0.8 },
  ]);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({ ok: true, text: '{"items":[]}' }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'link');
  assert.equal(results[0].reason, 'ann');
  assert.equal(results[0].entityId, 'ent_0001');
  // 0.7*0.95 + 0.3*0 = 0.665
  assert.ok(Math.abs(results[0].confidence - 0.665) < 1e-9);
  assert.equal(model.count(), 0);
  assert.equal(llm.calls, 0);
});

await test('低置信 ANN：直接新建，不调模型', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '烤鱼摊';
  const vec = newVec();
  search.forVec(vec, [{ id: 'ent_0001', cos: 0.4 }]);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({ ok: true, text: '{"items":[]}' }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'new');
  assert.equal(results[0].reason, 'ann');
  assert.equal(results[0].entityId, null);
  assert.equal(model.count(), 0);
  assert.equal(llm.calls, 0);
});

await test('无候选（search 给空）：判新建，不调模型', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '从没见过的东西';
  const vec = newVec();
  search.forVec(vec, []);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({ ok: true, text: '{"items":[]}' }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'new');
  assert.equal(results[0].reason, 'ann');
  assert.equal(results[0].confidence, 0);
  assert.equal(model.count(), 0);
  assert.equal(llm.calls, 0);
});

await test('margin 不够：top1 够高但第二名贴太近 → 交给模型', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '模糊的甲';
  const vec = newVec();
  search.forVec(vec, [
    { id: 'ent_0001', cos: 0.95 },
    { id: 'ent_0002', cos: 0.93 }, // 差 0.02 < margin 0.04
  ]);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({
    ok: true,
    text: '{"items":[{"i":0,"entityId":"ent_0001","type":"system"}]}',
  }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'llm-link');
  assert.equal(results[0].entityId, 'ent_0001');
  assert.equal(model.count(), 1);
  assert.equal(llm.calls, 1);
  assert.equal(llm.judged, 1);
});

await test('中间带：模型选中候选 → llm-link，提示词与载荷结构正确', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = 'DeepSeek 运行时';
  const vec = newVec();
  middleBandSearch(search, vec);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({
    ok: true,
    text: '{"items":[{"i":0,"entityId":"ent_0001","type":"system"}]}',
  }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    context: 'DSH 插件的运行时崩了',
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'llm-link');
  assert.equal(results[0].entityId, 'ent_0001');
  assert.equal(results[0].reason, 'llm');
  assert.equal(results[0].confidence, 0.56); // 0.7*0.8 + 0.3*0

  const prompt = model.prompts[0];
  assert.ok(prompt.system.includes('判新建'), 'system 必须交代「都不像就判新建」');
  assert.equal(prompt.temperature, 0.1);
  const payload = JSON.parse(prompt.user);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].i, 0);
  assert.equal(payload.items[0].mention, mention);
  assert.equal(payload.items[0].context, 'DSH 插件的运行时崩了');
  assert.equal(payload.items[0].candidates[0].id, 'ent_0001');
  assert.equal(payload.items[0].candidates[0].overlap, 0); // 没注入 overlapOf 时默认 0
});

await test('中间带：模型判新建 → llm-new，type 透传', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '一个全新的鱼缸';
  const vec = newVec();
  middleBandSearch(search, vec);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({
    ok: true,
    text: '```json\n{"items":[{"i":0,"entityId":null,"type":"concept"}]}\n```',
  }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'llm-new');
  assert.equal(results[0].entityId, null);
  assert.equal(results[0].type, 'concept');
  assert.equal(llm.judged, 1);
});

await test('批量：16 条中间带只调 1 次模型', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mentions = Array.from({ length: 16 }, (_, i) => `批量甲-${i}`);
  const table = new Map();
  for (const mention of mentions) {
    const vec = newVec();
    table.set(mention, vec);
    middleBandSearch(search, vec);
  }
  const embed = makeEmbed(table);
  const model = makeModel((input) => {
    const payload = JSON.parse(input.user);
    return {
      ok: true,
      text: JSON.stringify({
        items: payload.items.map((item) => ({ i: item.i, entityId: 'ent_0001', type: 'system' })),
      }),
    };
  });

  const { results, llm } = await resolveMentions(ctx, {
    mentions,
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(mentions.length, 16);
  assert.equal(llm.calls, 1);
  assert.equal(model.count(), 1);
  assert.equal(llm.judged, 16);
  assert.equal(results.length, 16);
  assert.ok(results.every((row) => row.action === 'llm-link'));
  assert.equal(results[15].entityId, 'ent_0001');
});

await test('批量：17 条中间带切成 2 次模型调用', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mentions = Array.from({ length: 17 }, (_, i) => `批量乙-${i}`);
  const table = new Map();
  for (const mention of mentions) {
    const vec = newVec();
    table.set(mention, vec);
    middleBandSearch(search, vec);
  }
  const embed = makeEmbed(table);
  const model = makeModel((input) => {
    const payload = JSON.parse(input.user);
    return {
      ok: true,
      text: JSON.stringify({
        items: payload.items.map((item) => ({ i: item.i, entityId: null, type: 'tool' })),
      }),
    };
  });

  const { results, llm } = await resolveMentions(ctx, {
    mentions,
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(llm.calls, 2);
  assert.equal(model.count(), 2);
  assert.equal(llm.judged, 17);
  assert.ok(results.every((row) => row.action === 'llm-new'));
});

await test('坏输出（非 JSON）：该批记 skip，不崩', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '会炸的模型';
  const vec = newVec();
  middleBandSearch(search, vec);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({ ok: true, text: '抱歉，我不能判断这个。' }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].action, 'skip');
  assert.equal(results[0].reason, 'llm-failed');
  assert.equal(results[0].entityId, null);
  assert.equal(llm.calls, 1);
  assert.equal(llm.judged, 0);
});

await test('模型调用抛错：同样记 skip，不崩', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '抛错的模型';
  const vec = newVec();
  middleBandSearch(search, vec);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => {
    throw new Error('boom');
  });

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'skip');
  assert.equal(results[0].reason, 'llm-failed');
  assert.equal(llm.calls, 1);
});

await test('图结构辅助只抬 confidence，不改 action（低余弦 → 仍新建）', async () => {
  async function run(overlap) {
    const store = baseStore();
    const search = makeSearch();
    const mention = `低余弦-${overlap}`;
    const vec = newVec();
    search.forVec(vec, [{ id: 'ent_0001', cos: 0.5 }]); // 0.5 < 0.72 → 新建
    const embed = makeEmbed(new Map([[mention, vec]]));
    const model = makeModel(() => ({ ok: true, text: '{"items":[]}' }));
    const out = await resolveMentions(ctx, {
      mentions: [mention],
      store,
      embed,
      opts: {
        findByName: makeFindByName(),
        search,
        callModel: model,
        overlapOf: () => overlap,
      },
    });
    return { row: out.results[0], model };
  }

  const low = await run(0);
  const high = await run(1);

  assert.equal(low.row.action, 'new');
  assert.equal(high.row.action, 'new'); // overlap 拉满也还是新建
  assert.equal(low.row.confidence, 0.35); // 0.7*0.5
  assert.equal(high.row.confidence, 0.65); // 0.7*0.5 + 0.3*1
  assert.ok(high.row.confidence > low.row.confidence);
  assert.equal(low.model.count(), 0);
  assert.equal(high.model.count(), 0);
});

await test('图结构辅助只抬 confidence，不改 action（高 overlap 高 confidence 仍走 LLM）', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '重叠高但余弦差一点';
  const vec = newVec();
  search.forVec(vec, [
    { id: 'ent_0001', cos: 0.88 }, // < autoLink 0.90
    { id: 'ent_0002', cos: 0.4 },
  ]);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({
    ok: true,
    text: '{"items":[{"i":0,"entityId":"ent_0001","type":"system"}]}',
  }));

  const { results, llm } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model, overlapOf: () => 1 },
  });

  // confidence = 0.7*0.88 + 0.3*1 = 0.916 > autoLink，但 action 由余弦决定
  assert.ok(Math.abs(results[0].confidence - 0.916) < 1e-9);
  assert.notEqual(results[0].action, 'link');
  assert.equal(results[0].action, 'llm-link');
  assert.equal(llm.calls, 1);
});

await test('模型给了候选外的 id：记 skip/llm-bad-id，不乱挂', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '幻觉候选';
  const vec = newVec();
  search.forVec(vec, [{ id: 'ent_0002', cos: 0.8 }]);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({
    ok: true,
    text: '{"items":[{"i":0,"entityId":"ent_9999","type":"tool"}]}',
  }));

  const { results } = await resolveMentions(ctx, {
    mentions: [mention],
    store,
    embed,
    opts: { findByName: makeFindByName(), search, callModel: model },
  });

  assert.equal(results[0].action, 'skip');
  assert.equal(results[0].reason, 'llm-bad-id');
  assert.equal(results[0].entityId, null);
});

await test('ctx.__starmapModel 测试缝生效', async () => {
  const store = baseStore();
  const search = makeSearch();
  const mention = '测试缝';
  const vec = newVec();
  middleBandSearch(search, vec);
  const embed = makeEmbed(new Map([[mention, vec]]));
  const model = makeModel(() => ({
    ok: true,
    text: '{"items":[{"i":0,"entityId":"ent_0001","type":"system"}]}',
  }));

  const { results } = await resolveMentions(
    { __starmapModel: model },
    {
      mentions: [mention],
      store,
      embed,
      opts: { findByName: makeFindByName(), search }, // 不给 opts.callModel
    },
  );

  assert.equal(model.count(), 1);
  assert.equal(results[0].action, 'llm-link');
});

await test('提及去重 + 空提及过滤', async () => {
  const store = baseStore();
  const { results } = await resolveMentions(ctx, {
    mentions: ['DSH', ' DSH ', '', 'dsh'],
    store,
    embed: makeEmbed(new Map()),
    opts: { findByName: makeFindByName(), search: makeSearch() },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].mention, 'DSH');
  assert.equal(results[0].action, 'link');
});

await test('judgeBatch：宽容解析围栏输出，"null" 字符串按新建处理', async () => {
  const model = makeModel(() => ({
    ok: true,
    text: '好的，结果如下：\n```json\n{"items":[{"i":0,"entityId":"ent_0001","type":"tool"},{"i":1,"entityId":"null"}]}\n```',
  }));

  const verdict = await judgeBatch(ctx, {
    items: [
      { i: 0, mention: '甲', context: '', candidates: [{ id: 'ent_0001', name: '甲系统', aliases: [], count: 3, overlap: 0.2 }] },
      { i: 1, mention: '乙', context: '', candidates: [{ id: 'ent_0002', name: '乙系统', aliases: [], count: 1, overlap: 0 }] },
    ],
    store: baseStore(),
    opts: { callModel: model },
  });

  assert.ok(verdict);
  assert.equal(verdict.items.length, 2);
  assert.equal(verdict.items[0].entityId, 'ent_0001');
  assert.equal(verdict.items[0].type, 'tool');
  assert.equal(verdict.items[1].entityId, null);
});

await test('judgeBatch：i 不从 0 开始时也能对齐（稀疏下标）', async () => {
  const model = makeModel(() => ({
    ok: true,
    text: '{"items":[{"i":5,"entityId":"ent_0001","type":"system"}]}',
  }));

  const verdict = await judgeBatch(ctx, {
    items: [{ i: 5, mention: '甲', context: '', candidates: [{ id: 'ent_0001', name: '甲系统' }] }],
    store: baseStore(),
    opts: { callModel: model },
  });

  assert.ok(verdict, '稀疏 i 不该让整批变成 null');
  assert.equal(verdict.items.length, 1);
  assert.equal(verdict.items[0].i, 5);
  assert.equal(verdict.items[0].entityId, 'ent_0001');
});

await test('judgeBatch：坏输出返回 null，空条目直接返回空', async () => {
  const model = makeModel(() => ({ ok: true, text: 'not json at all' }));
  const bad = await judgeBatch(ctx, {
    items: [{ i: 0, mention: '甲', candidates: [{ id: 'ent_0001' }] }],
    opts: { callModel: model },
  });
  assert.equal(bad, null);

  const empty = await judgeBatch(ctx, { items: [], opts: { callModel: model } });
  assert.deepEqual(empty, { items: [], usage: null });
  assert.equal(model.count(), 1); // 空条目不该再调一次模型
});

/* ── 汇总 ───────────────────────────────────────────────── */

console.log('');
if (failures.length === 0) {
  console.log(`全部通过：${passed} 个用例`);
  process.exitCode = 0;
} else {
  console.log(`${passed} 通过 / ${failures.length} 失败`);
  for (const { name, error } of failures) {
    console.error(`\n✗ ${name}\n${error?.stack ?? error}`);
  }
  process.exitCode = 1;
}
