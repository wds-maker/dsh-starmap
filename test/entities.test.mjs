/**
 * A 模块（实体库 + 暴力 ANN）自测：`node test/entities.test.mjs`，退出码 0 = 通过。
 *
 * 只用 node:assert / node:fs / node:os，不联网、不改别的模块的文件。
 * 每个小节用独立的 store / 临时目录，互不污染 —— 一个断言挂了不会连累后面的结论。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dequantize } from '../lib/embed.js';
import { cosine } from '../lib/emotion.js';
import {
  ENTITIES_FILE,
  addEntity,
  emptyStore,
  entitySearch,
  findByName,
  linkMention,
  loadEntities,
  normalizeEntity,
  normalizeName,
  saveEntities,
  storeStats,
  stripQuantifiers,
} from '../lib/entities.js';

let checked = 0;

const eq = (actual, expected, msg) => {
  checked += 1;
  assert.equal(actual, expected, msg);
};
const deepEq = (actual, expected, msg) => {
  checked += 1;
  assert.deepEqual(actual, expected, msg);
};
const near = (actual, expected, tol, msg) => {
  checked += 1;
  assert.ok(Math.abs(actual - expected) <= tol, `${msg}（实际 ${actual}，期望 ${expected} ±${tol}）`);
};
const ok = (cond, msg) => {
  checked += 1;
  assert.ok(cond, msg);
};

const section = (title) => console.log(`\n## ${title}`);

// 造两个临时 home：一个给容错用，一个给往返用，最后统一清掉
const homeBroken = mkdtempSync(join(tmpdir(), 'dsh-entities-broken-'));
const homeRound = mkdtempSync(join(tmpdir(), 'dsh-entities-round-'));

try {
  section('空库与坏文件容错');
  {
    // 文件不在：空库，且形状要能被上层直接当 store 用
    deepEq(loadEntities(homeBroken), emptyStore(), '文件不在 → 空库');
    eq(emptyStore().version, 1, 'emptyStore 带 version');

    // 半截 JSON：绝不能抛，这是「手滑编辑一次插件就全挂」的唯一防线
    writeFileSync(join(homeBroken, ENTITIES_FILE), '{ "entities": { 半截', 'utf8');
    deepEq(loadEntities(homeBroken), emptyStore(), '坏 JSON → 空库不抛');

    // 形状不对（entities 是数组）：照样退回空库
    writeFileSync(join(homeBroken, ENTITIES_FILE), JSON.stringify({ entities: [] }), 'utf8');
    deepEq(loadEntities(homeBroken), emptyStore(), 'entities 不是对象 → 空库');

    // 只有 entities、没有 aliasIndex：读盘时按实体重建索引，findByName 仍可用
    writeFileSync(
      join(homeBroken, ENTITIES_FILE),
      JSON.stringify({
        version: 1,
        dim: 4,
        model: 'x',
        nextId: 2,
        entities: { ent_0001: { id: 'ent_0001', name: 'DSH', aliases: ['deepseek harness'] } },
      }),
      'utf8',
    );
    const repaired = loadEntities(homeBroken);
    eq(findByName(repaired, 'DeepSeek Harness')?.id, 'ent_0001', '缺 aliasIndex 时按实体重建');
  }

  section('normalizeName');
  {
    eq(normalizeName('  DSH  '), 'dsh', '小写 + 去首尾空白');
    eq(normalizeName('ＤＳＨ　深度'), 'dsh 深度', '全角字母 + 全角空格转半角');
    eq(normalizeName('A\tB\n  C'), 'a b c', '连续空白压成一个');
    eq(normalizeName(null), '', 'null → 空串');
    eq(normalizeName('   '), '', '纯空白 → 空串');
  }

  section('addEntity / findByName');
  {
    const store = emptyStore();
    const dsh = addEntity(store, {
      name: 'DSH',
      aliases: ['DeepSeek Harness', 'dsh', 'deepseek  HARNESS'],
      vec: [1, 0, 0, 0],
      type: 'system',
      nodeId: 'e_0001',
      at: 1000,
    });

    eq(dsh.id, 'ent_0001', '首个 id 是 ent_0001（4 位补齐）');
    eq(store.nextId, 2, 'nextId 递增到 2');
    deepEq(dsh.aliases, ['deepseek harness', 'dsh'], '别名归一化并去重');
    eq(dsh.count, 1, '新建即算一次提及');
    eq(dsh.firstSeen, 1000, 'firstSeen 取传入的 at');
    eq(dsh.emotionPrior, null, 'emotionPrior 留空位');

    eq(findByName(store, 'DSH')?.id, 'ent_0001', '按 name 命中');
    eq(findByName(store, 'deepseek   harness')?.id, 'ent_0001', '按别名命中（空白已压平）');
    eq(findByName(store, '  ＤＳＨ ')?.id, 'ent_0001', '全角输入也能命中');
    eq(findByName(store, '没这个名字'), null, '查不到返回 null');

    // 未知类型不许混进 type：后面按 type 过滤时会全乱
    const weird = addEntity(store, { name: '怪东西', type: 'alien' });
    eq(weird.type, null, '未知 type 落成 null');
    eq(weird.vec, null, '没给向量就不造零向量');
    eq(weird.id, 'ent_0002', 'id 继续递增');

    // 同名规范名必须合并，不许建第二个 —— 真实库里「显存 14.8 GB」和「显存」
    // 各建一个实体的 bug 就是这么来的
    const beforeCount = storeStats(store).entities;
    const merged = addEntity(store, { name: 'dsh', aliases: ['DSH'], nodeId: 'e_0002', at: 2000 });
    eq(merged.id, 'ent_0001', '同名规范名合到已有实体，不新建');
    eq(storeStats(store).entities, beforeCount, '合并后实体数不变');
    eq(store.nextId, 3, '合并不消耗 id');
    eq(merged.count, 2, '合并也算一次提及');
    deepEq(merged.nodeIds, ['e_0001', 'e_0002'], '合并时 nodeIds 并入');
    eq(merged.lastSeen, 2000, '合并时 lastSeen 前移');
    eq(findByName(store, 'dsh')?.id, 'ent_0001', '名字仍指向同一实体');
  }

  section('entitySearch');
  {
    const store = emptyStore();
    addEntity(store, { name: '甲', vec: [1, 0, 0, 0] });
    addEntity(store, { name: '乙', vec: [1, 1, 0, 0] });
    addEntity(store, { name: '丙', vec: [0, 0, 1, 0] });
    addEntity(store, { name: '无向量', vec: null });

    const hits = entitySearch(store, [1, 0, 0, 0]);
    eq(hits.length, 3, '没向量的实体不参与召回');
    eq(hits[0].id, 'ent_0001', 'top1 是与查询同向的实体');
    near(hits[0].cos, 1, 1e-6, '同向量余弦为 1');
    near(hits[1].cos, Math.SQRT1_2, 0.01, '45 度余弦 ≈ 0.707');
    ok(hits[2].cos <= hits[1].cos, '结果按 cos 降序');
    ok(hits.every((hit) => typeof hit.cos === 'number' && hit.id), '每项都是 {id, cos} 形状');

    const top2 = entitySearch(store, [1, 0, 0, 0], 2);
    eq(top2.length, 2, 'k 截断到前 2 条');
    deepEq(
      top2.map((hit) => hit.id),
      ['ent_0001', 'ent_0002'],
      'k 截断保留排序最前的两条',
    );

    eq(entitySearch(store, [1, 0, 0, 0], 0).length, 0, 'k=0 返回空');
    deepEq(entitySearch(emptyStore(), [1, 0, 0, 0]), [], '空库返回 []');
    deepEq(entitySearch(store, []), [], '空查询返回 []');
  }

  section('linkMention');
  {
    const store = emptyStore();
    const entity = addEntity(store, { name: 'DSH', aliases: ['dsh'], vec: [1, 0, 0, 0], nodeId: 'e_1', at: 1000 });

    const linked = linkMention(store, {
      entityId: 'ent_0001',
      alias: 'DeepSeek Harness',
      nodeId: 'e_2',
      at: 2000,
    });
    eq(linked, entity, '返回同一个实体对象');
    eq(entity.count, 2, 'count +1');
    eq(entity.nodeIds.length, 2, 'nodeIds 追加新节点');
    eq(entity.lastSeen, 2000, 'lastSeen 更新到 at');
    ok(entity.aliases.includes('deepseek harness'), '新别名并进 aliases');
    eq(findByName(store, 'DeepSeek Harness')?.id, 'ent_0001', '新别名进别名索引');

    // 同一别名换个空白再挂一次：别名与 nodeIds 都不能重复
    linkMention(store, { entityId: 'ent_0001', alias: 'deepseek  HARNESS', nodeId: 'e_2', at: 3000 });
    eq(entity.aliases.filter((alias) => alias === 'deepseek harness').length, 1, '别名并集去重');
    eq(entity.nodeIds.length, 2, 'nodeIds 去重');
    eq(entity.count, 3, '每次挂接都 +1');
    eq(entity.lastSeen, 3000, 'lastSeen 再次前移');

    eq(linkMention(store, { entityId: 'ent_9999', alias: 'x' }), null, '实体不存在返回 null');
  }

  section('save / load 往返');
  {
    const store = emptyStore();
    const source = [0.9, -0.4, 0.12, 0];
    const created = addEntity(store, {
      name: '往返',
      aliases: ['roundTrip'],
      vec: source,
      type: 'concept',
      nodeId: 'e_9',
      at: 5000,
    });
    linkMention(store, { entityId: created.id, alias: 'RT', nodeId: 'e_10', at: 6000 });

    const file = saveEntities(homeRound, store);
    ok(existsSync(file), '落盘文件存在');
    eq(readdirSync(homeRound).filter((name) => name.endsWith('.tmp')).length, 0, '原子写不留 .tmp');

    const back = loadEntities(homeRound);
    eq(back.nextId, 2, 'nextId 往返一致');
    eq(back.dim, 4, 'dim 随实际向量长度');
    eq(back.entities.ent_0001.name, '往返', 'name 往返一致');
    deepEq(back.entities.ent_0001.aliases, ['roundtrip', 'rt'], 'aliases 往返一致');
    eq(back.entities.ent_0001.count, 2, 'count 往返一致');
    eq(back.entities.ent_0001.type, 'concept', 'type 往返一致');
    deepEq(back.entities.ent_0001.nodeIds, ['e_9', 'e_10'], 'nodeIds 往返一致');
    eq(findByName(back, 'RoundTrip')?.id, 'ent_0001', 'aliasIndex 往返后仍可查');

    // int8 量化的误差上限就是 scale / 2，超出说明量化写错了
    const decoded = dequantize(back.entities.ent_0001.vec);
    const scale = back.entities.ent_0001.vec.s;
    eq(decoded.length, source.length, '向量长度保住');
    ok(scale > 0 && scale < 0.1, 'scale 是合理的正小数');
    for (let i = 0; i < source.length; i += 1) {
      near(decoded[i], source[i], scale / 2 + 1e-9, `第 ${i} 维量化误差 ≤ scale/2`);
    }
    // int8 量化后方向会有 ~1e-5 的固有偏差（本例实测 0.9999956），容差留到 1e-4
    near(cosine(decoded, source), 1, 1e-4, '去量化后与原向量几乎同向');
  }

  section('storeStats');
  {
    const store = emptyStore();
    addEntity(store, { name: '甲', aliases: ['a1'], vec: [1, 0, 0, 0] });
    addEntity(store, { name: '乙', vec: [0, 1, 0, 0] });
    addEntity(store, { name: '丙', vec: [0, 0, 1, 0] });
    addEntity(store, { name: '无向量' });

    const stats = storeStats(store);
    eq(stats.entities, 4, '实体数正确');
    eq(stats.aliases, 5, '别名索引项数正确（甲的名字 + a1，乙、丙、无向量各一个）');
    eq(stats.withVec, 3, '带向量数正确');
    eq(stats.dim, 4, 'dim 跟实际向量');
    eq(stats.nextId, 5, 'nextId 指向下一个可用号');

    const empty = storeStats(emptyStore());
    eq(empty.entities, 0, '空库实体数 0');
    eq(empty.withVec, 0, '空库带向量数 0');
  }

  section('stripQuantifiers / normalizeEntity');
  {
    // 数值快照必须剥掉：不然同一实体的每个版本都要各建一个实体，几千个垃圾
    eq(stripQuantifiers('AstrBot v4.29.3'), 'AstrBot', '版本号 v4.29.3 被剥离');
    eq(stripQuantifiers('累积阻力 0.88'), '累积阻力', '尾部小数被剥离');
    eq(stripQuantifiers('显存 14.76 GB'), '显存', '数值和单位一起剥离');
    eq(stripQuantifiers('Python 3.12.16'), 'Python', '多段版本号被剥离');
    eq(stripQuantifiers('置信度 0.988'), '置信度', '剥完露出可比的名字');

    // 整串本身就是快照时不许剥空：宁可留脏，也不能变成 ''
    eq(stripQuantifiers('B 站'), 'B 站', '剥到只剩 1 个字就保留原样');
    eq(stripQuantifiers('2.2'), '2.2', '纯小数保留原样');
    eq(stripQuantifiers('v1'), 'v1', '纯版本号保留原样');
    eq(stripQuantifiers('Vue 3'), 'Vue', '剩下的名字够长才剥');

    // 同一实体的不同快照必须塌成同一个索引键
    eq(normalizeEntity('AstrBot v4.29.3'), normalizeEntity('AstrBot v4.29'), '版本快照同键');
    eq(normalizeEntity('累积阻力 0.88'), normalizeEntity('累积阻力 0.89'), '数值快照同键');
    eq(normalizeEntity('Python 3.12.16'), 'python', '规范化后是小写名');
  }

  section('数值快照口径一致');
  {
    const store = emptyStore();
    const entity = addEntity(store, { name: 'AstrBot', aliases: ['AstrBot v4.29.3'] });

    eq(findByName(store, 'AstrBot v4.29.3')?.id, entity.id, '带快照的提及命中同一实体');
    // 注意：AstrBot 的小写是 astrbot（astr + bot），别写成 astrobot
    eq(findByName(store, 'astrbot')?.id, entity.id, '不带快照的名字也命中同一实体');
    eq(findByName(store, 'AstrBot v4.29')?.id, entity.id, '别的版本快照也命中');

    // 挂接也用同一口径，否则别名表会被快照慢慢塞满
    linkMention(store, { entityId: entity.id, alias: 'AstrBot v4.30.1' });
    eq(entity.aliases.filter((alias) => alias === 'astrbot').length, 1, '快照别名收成一个键');
    eq(storeStats(store).aliases, 1, '索引口径一致：只留一个键');
  }

  section('同名规范名必须合并（真实数据 bug）');
  {
    const store = emptyStore();
    const vram = addEntity(store, { name: '显存 14.8 GB', nodeId: 'e_1' });
    eq(normalizeEntity('显存 14.8 GB'), '显存', '快照先被剥成同一个键');

    const same = addEntity(store, { name: '显存', nodeId: 'e_2', at: 7000 });
    eq(same.id, vram.id, '同一规范名不建第二个实体');
    deepEq(same.aliases, ['显存'], '新名字并进别名');
    deepEq(same.nodeIds, ['e_1', 'e_2'], 'nodeIds 去重合并');
    eq(storeStats(store).entities, 1, '库里只有一个实体');
    eq(storeStats(store).aliases, 1, '别名索引没有多出第二个键');
    eq(findByName(store, '显存 14.9 GB')?.id, vram.id, '别的快照也命中同一实体');

    // 真实库里同类的「目录 1.5 / 目录」「turbo 8 步 / turbo」两组
    addEntity(store, { name: '目录 1.5' });
    addEntity(store, { name: '目录' });
    eq(storeStats(store).entities, 2, '「目录」组合并成一个');
    addEntity(store, { name: 'turbo 8 步' });
    addEntity(store, { name: 'turbo' });
    eq(storeStats(store).entities, 3, '「turbo」组合并成一个');

    // 不同名的照旧新建，别把合并做成「全都塞进第一个实体」
    const bash = addEntity(store, { name: 'bash' });
    eq(storeStats(store).entities, 4, '不同名照旧新建');
    ok(bash.id !== vram.id, '新实体拿到自己的 id');
  }

  console.log(`\n${checked} 条断言全部通过 ✓`);
} finally {
  rmSync(homeBroken, { recursive: true, force: true });
  rmSync(homeRound, { recursive: true, force: true });
}
