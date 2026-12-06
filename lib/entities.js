/**
 * 实体库：把「同一个东西的不同叫法」收进一张表，给消解与召回当底座。
 *
 * 四条硬规矩：
 * 1. 零依赖、不联网：读写只用 node:fs / node:path。
 * 2. 读盘永不抛：文件不在、JSON 坏了、形状不对，一律回到 emptyStore()。
 *    ——它每回合都被读一次，不能因为一次手滑编辑就让整张星图打不开。
 * 3. 写盘原子：先 .tmp 再 rename。半截 JSON 比没有文件更坏。
 * 4. 向量直接复用 embed 层的 int8 量化：4096 维 float 写成 JSON 会撑爆文件。
 *
 * @module dsh-starmap/entities
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { dequantize, quantize } from './embed.js';
import { cosine } from './emotion.js';

export const ENTITIES_FILE = 'entities.json';

/** 只认这六类：模型随手编的类型写进来，后面按 type 过滤就全乱套。 */
const TYPES = new Set(['system', 'project', 'tool', 'person', 'place', 'concept']);

/** qwen3-embedding:8b 是 4096 维。dim 只是提示，真值以实际向量长度为准。 */
const DEFAULT_DIM = 4096;
const DEFAULT_MODEL = 'qwen3-embedding:8b';

/** 纯对象判定：数组和 null 都不算，它们进不了 entities / aliasIndex。 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 时间戳兜底：外部传了 NaN / 字符串就退回当下，别把脏值写进 firstSeen。 */
function timeOf(at) {
  const value = Number(at);
  return Number.isFinite(value) ? value : Date.now();
}

/**
 * 空库。文件不在、读坏了、还没建过，都长这一样。
 * dim/model 先按缺省填上，等真加进带向量的实体再跟着实际长度走。
 */
export function emptyStore() {
  return {
    version: 1,
    dim: DEFAULT_DIM,
    model: DEFAULT_MODEL,
    nextId: 1,
    entities: {},
    aliasIndex: {},
  };
}

/**
 * 全角 ASCII 与全角空格转半角。
 * 中文输入法打出来的全角字符和全角空格肉眼分不出，不在这里抹平，
 * 「DSH」和「ＤＳＨ」就会长成两个实体。
 */
function toHalfWidth(text) {
  return text
    // 全角 ASCII 区整体平移 0xFEE0，一个正则覆盖 ！到 ～ 全部字符
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    // 只换 U+3000 不够：\s 也吃它，但先换掉更直观
    .replace(/\u3000/g, ' ');
}

/**
 * 统一口径：全角转半角 → 小写 → 连续空白压成一个空格 → 去首尾空白。
 * 这是「名字比较」的基础层，不含快照剥离；实体索引请用 normalizeEntity。
 */
export function normalizeName(raw) {
  if (raw === null || raw === undefined) return '';
  return toHalfWidth(String(raw)).toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 数字快照本体：v4.29.3 / 3.12.16 / 0.88 / 2.2 —— 只认「v + 数字 + 点」这一种结构。 */
const NUMBER_TOKEN = /^(?:v)?[0-9]+(?:\.[0-9]+)*$/;

/**
 * 认识的单位用白名单，不用「任意英文字母」。
 * 原因：`macOS 14 Sonoma` 里的 Sonoma 是名字不是单位，泛化匹配会把它当单位剥掉。
 */
const UNIT_TOKENS = new Set([
  'b', 'kb', 'mb', 'gb', 'tb', 'kib', 'mib', 'gib',
  'k', 'm', 'g', 't', 'ms', 'us', 'ns', 's', 'sec', 'secs', 'min', 'mins', 'h', 'hr', 'hrs',
  'fps', 'tps', 'tok', 'toks', 'token', 'tokens', 'char', 'chars', 'word', 'words',
  'step', 'steps', 'it', 'pt', 'pts', 'px', 'em', 'rem',
  '次', '个', '条', '项', '帧', '遍', '倍', '分', '秒', '毫秒', '微秒', '纳秒',
  '分钟', '小时', '天', '周', '年', '月', '日', '元', '块', '字', '字符',
  '维', '层', '轮', '步', '档', '篇', '行', '页', '万', '亿', '千', '百',
]);

/** 单位判定：GB、ms、GB/s（速率）都算，大小写不敏感。 */
function isUnitToken(token) {
  const lower = String(token).toLowerCase();
  if (UNIT_TOKENS.has(lower)) return true;

  const [head, tail] = lower.split('/');
  return Boolean(tail) && UNIT_TOKENS.has(head) && UNIT_TOKENS.has(tail);
}

/** 一个 token 能不能当「快照数值」：纯数字、带 %、或数字紧贴单位（14.76GB / 3次）。 */
function isQuantifierValue(token) {
  if (NUMBER_TOKEN.test(token)) return true;

  if (token.endsWith('%')) return NUMBER_TOKEN.test(token.slice(0, -1));

  const matched = /^(?:v)?[0-9]+(?:\.[0-9]+)*(.+)$/.exec(token);
  return Boolean(matched) && isUnitToken(matched[1]);
}

/**
 * 剥离实体名尾部的「快照量」：版本号、带单位数值、小数。
 *
 * 为什么需要：『Python 3.12.16』↔『Python 3.12.7』余弦 0.973，它们是同一个实体。
 * 不剥，实体库就会为每个数值快照建一个实体，几千条垃圾，召回全是近亲互斗。
 *
 * 剥完为空或只剩一个字符就退回原样：『B 站』『2.2』『v1』本身就是名字，
 * 剥成空串等于把它们从库里抹掉。
 */
export function stripQuantifiers(raw) {
  if (raw === null || raw === undefined) return '';

  const text = toHalfWidth(String(raw)).trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  // 只有一个 token 就没有「主体 + 快照」的结构，动它只会把名字本身吃掉
  if (tokens.length <= 1) return text;

  let end = tokens.length;
  while (end > 0) {
    const last = tokens[end - 1];
    if (isQuantifierValue(last)) {
      end -= 1;
      continue;
    }
    // 数字后面跟单位（14.76 GB）：单位本身不是数字，得连着前面那个数一起剥
    if (isUnitToken(last) && end >= 2 && isQuantifierValue(tokens[end - 2])) {
      end -= 2;
      continue;
    }
    break;
  }

  const kept = tokens.slice(0, end).join(' ');
  if (kept.replace(/\s+/g, '').length <= 1) return text;
  return kept;
}

/**
 * 实体索引口径：先剥快照，再规范化。
 *
 * addEntity / linkMention / findByName / aliasIndex 必须共用这一个函数 ——
 * 写入用一种口径、查询用另一种，索引就永远查不中。
 */
export function normalizeEntity(raw) {
  return normalizeName(stripQuantifiers(raw));
}

/** 一个实体该占哪些索引键：规范名 + 全部别名，去重去空。 */
function indexKeys(entity) {
  const keys = [];
  const add = (raw) => {
    const key = normalizeEntity(raw);
    if (key && !keys.includes(key)) keys.push(key);
  };

  add(entity?.name);
  for (const alias of Array.isArray(entity?.aliases) ? entity.aliases : []) add(alias);
  return keys;
}

/** 从已有 id 倒推 nextId：手改过的库没有 nextId 时，总不能从 1 重来撞号。 */
function derivedNextId(entities) {
  let max = 0;
  for (const id of Object.keys(entities)) {
    const matched = /^ent_(\d+)$/.exec(id);
    if (matched) max = Math.max(max, Number(matched[1]));
  }
  return max + 1;
}

/** 重建别名索引：旧文件缺 aliasIndex 时按「后来者覆盖」补回来。 */
function rebuildAliasIndex(entities) {
  const index = {};
  for (const entity of Object.values(entities)) {
    for (const key of indexKeys(entity)) index[key] = entity.id;
  }
  return index;
}

/**
 * 把 store 补齐成可用形状（就地改，返回同一个对象）。
 * 外来的 store 可能少字段，函数里到处判空会很难读，统一在这一处抹平。
 */
function ensureStore(store) {
  if (!isPlainObject(store)) return emptyStore();

  if (!isPlainObject(store.entities)) store.entities = {};
  if (!isPlainObject(store.aliasIndex)) store.aliasIndex = rebuildAliasIndex(store.entities);
  if (!Number.isFinite(store.nextId) || store.nextId < 1) store.nextId = derivedNextId(store.entities);
  if (!Number.isFinite(store.dim)) store.dim = 0;
  if (typeof store.model !== 'string') store.model = DEFAULT_MODEL;
  if (!Number.isFinite(store.version)) store.version = 1;
  return store;
}

/**
 * 读实体库。文件不在、JSON 坏了、entities 形状不对，一律给空 store（不抛）。
 * 上层每回合都要读它，这里抛一次就等于整个插件不可用。
 */
export function loadEntities(home) {
  const file = join(String(home), ENTITIES_FILE);
  if (!existsSync(file)) return emptyStore();

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.entities)) return emptyStore();

    return ensureStore({
      version: 1,
      dim: Number.isFinite(parsed.dim) ? parsed.dim : 0,
      model: typeof parsed.model === 'string' ? parsed.model : DEFAULT_MODEL,
      nextId: Number.isFinite(parsed.nextId) ? Math.floor(parsed.nextId) : derivedNextId(parsed.entities),
      entities: parsed.entities,
      aliasIndex: isPlainObject(parsed.aliasIndex) ? parsed.aliasIndex : null,
    });
  } catch {
    return emptyStore();
  }
}

/**
 * 原子写：先 .tmp 再 rename。目录不在就自己建（调用方不该为这个报错）。
 * 直接覆盖原文件的话，写到一半被打断就只剩半截 JSON —— 那比没有文件更坏。
 */
export function saveEntities(home, store) {
  const dir = String(home);
  mkdirSync(dir, { recursive: true });

  const file = join(dir, ENTITIES_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store ?? emptyStore()), 'utf8');
  renameSync(tmp, file);
  return file;
}

/**
 * 暴力 ANN：把带向量的实体全扫一遍，算余弦，降序取前 k。
 *
 * 为什么不做索引：实体库是几百到几千的规模，线性扫一遍是毫秒级，
 * 建 HNSW 只会多一份要维护、要对齐、会过期的结构。
 *
 * @returns {Array<{id: string, cos: number}>}
 */
export function entitySearch(store, vec, k = 8) {
  const query = Array.isArray(vec) ? vec : [];
  const limit = Number.isFinite(Number(k)) ? Math.floor(Number(k)) : 0;
  if (query.length === 0 || limit < 1) return [];

  const entities = isPlainObject(store?.entities) ? store.entities : {};
  const hits = [];

  for (const [key, entity] of Object.entries(entities)) {
    const item = entity?.vec;
    // 没向量就不参与召回 —— 拿零向量去算余弦只会得到一堆 0，污染排序
    if (!item || typeof item.d !== 'string' || item.d === '') continue;

    const decoded = dequantize(item);
    if (decoded.length === 0) continue;

    hits.push({ id: entity.id ?? key, cos: cosine(decoded, query) });
  }

  // 同分时按 id 升序：实体库是对象，遍历顺序不该决定召回顺序，否则线上结果会飘
  hits.sort((a, b) => {
    if (b.cos !== a.cos) return b.cos - a.cos;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  });

  return hits.slice(0, limit);
}

/** 按名字找实体：剥快照 + 规范化后查索引，查不到 / 指向坏 id 都给 null。 */
export function findByName(store, raw) {
  const key = normalizeEntity(raw);
  if (!key) return null;

  const index = isPlainObject(store?.aliasIndex) ? store.aliasIndex : {};
  const id = index[key];
  if (!id) return null;

  const entity = store?.entities?.[id];
  return isPlainObject(entity) ? entity : null;
}

/** 分配下一个 id：撞号就往后挪，别让手改过的库把老实体覆盖掉。 */
function nextEntityId(store) {
  let n = Number.isFinite(store.nextId) && store.nextId > 0 ? Math.floor(store.nextId) : 1;
  let id = `ent_${String(n).padStart(4, '0')}`;
  while (store.entities[id]) {
    n += 1;
    id = `ent_${String(n).padStart(4, '0')}`;
  }

  store.nextId = n + 1;
  return id;
}

/**
 * 把一次「本该新建」并进已有实体：别名并集、nodeIds 去重、count+1、时间戳前移。
 *
 * 为什么不干脆丢掉这次调用：调用方给的 name 和别名是真实的叫法证据，
 * 丢了下次还得重新学一遍；count 又是「见过几次」的唯一账本。
 */
function mergeInto(target, entity, { key, aliases, nodeKey, now }) {
  const list = Array.isArray(entity.aliases) ? entity.aliases : [];
  const addAlias = (raw) => {
    const normalized = normalizeEntity(raw);
    if (!normalized) return;
    if (!list.some((item) => normalizeEntity(item) === normalized)) list.push(normalized);
    // 索引不抢别人的键（和 linkMention 同一套规矩），否则 findByName 会随挂接顺序漂移
    const owner = target.aliasIndex[normalized];
    if (!owner || owner === entity.id) target.aliasIndex[normalized] = entity.id;
  };

  addAlias(key);
  for (const raw of aliases) addAlias(raw);
  entity.aliases = list;

  const nodeIds = Array.isArray(entity.nodeIds) ? entity.nodeIds : [];
  if (nodeKey && !nodeIds.includes(nodeKey)) nodeIds.push(nodeKey);
  entity.nodeIds = nodeIds;

  entity.count = (Number.isFinite(entity.count) ? entity.count : 0) + 1;
  entity.lastSeen = now;
  entity.updatedAt = now;
  return entity;
}

/**
 * 新建实体：分配 ent_XXXX、量化向量、写索引（name 和全部 aliases 都进）。
 *
 * 规范名已经属于另一个实体时**不新建**，而是并进去。真实库里「显存 14.8 GB」
 * 和「显存」曾各占一个 id：aliasIndex 一个键只能指一个，另一个永远查不中，
 * 几千条同义实体就是这么攒出来的。
 *
 * @returns {object} 新建的实体，或合并进去的那个已有实体
 */
export function addEntity(store, { name, aliases = [], vec, type = null, nodeId = null, at = Date.now() } = {}) {
  const target = ensureStore(store);
  const now = timeOf(at);
  const nodeKey = nodeId === null || nodeId === undefined ? '' : String(nodeId);

  // 别名统一存规范后的样子（含剥快照）：显示名留在 name 里，别名只管匹配
  const rawAliases = Array.isArray(aliases) ? aliases : aliases === null || aliases === undefined ? [] : [aliases];

  const key = normalizeEntity(name);
  if (key) {
    const ownerId = target.aliasIndex[key];
    const owner = ownerId ? target.entities[ownerId] : null;
    // 命中且实体还在 → 合并；指向不存在的 id（脏索引）→ 照旧新建，顺手把脏键覆盖掉
    if (isPlainObject(owner)) return mergeInto(target, owner, { key, aliases: rawAliases, nodeKey, now });
  }

  const id = nextEntityId(target);

  const aliasList = [];
  for (const raw of rawAliases) {
    const aliasKey = normalizeEntity(raw);
    if (aliasKey && !aliasList.includes(aliasKey)) aliasList.push(aliasKey);
  }

  const vector = Array.isArray(vec) && vec.length > 0 ? quantize(vec) : null;
  // 维度跟着真向量走：换过模型就说明旧 dim 已经不代表这批数据了
  if (Array.isArray(vec) && vec.length > 0) target.dim = vec.length;

  const entity = {
    id,
    name: String(name ?? '').trim(),
    aliases: aliasList,
    vec: vector,
    type: TYPES.has(type) ? type : null,
    nodeIds: nodeKey ? [nodeKey] : [],
    // 建库的那次提及也算一次，否则 count 从 0 起会让人误以为没挂过
    count: 1,
    firstSeen: now,
    lastSeen: now,
    emotionPrior: null,
    createdAt: now,
    updatedAt: now,
  };

  target.entities[id] = entity;
  for (const indexKey of indexKeys(entity)) target.aliasIndex[indexKey] = id;
  return entity;
}

/**
 * 挂一次提及：别名并集去重、nodeIds 去重、count+1、lastSeen 更新。
 * 实体不存在返回 null（调用方据此决定是不是要新建）。
 *
 * @returns {object|null}
 */
export function linkMention(store, { entityId, alias, nodeId = null, at = Date.now() } = {}) {
  const target = ensureStore(store);
  const entity = target.entities?.[entityId];
  if (!isPlainObject(entity)) return null;

  const now = timeOf(at);
  const key = normalizeEntity(alias);

  if (key) {
    const aliases = Array.isArray(entity.aliases) ? entity.aliases : [];
    // 比较也走同一口径：手改过的库可能留着「AstrBot v4.29.3」这种带快照别名，
    // 不能跟已有的 astrobot 并存成两条
    if (!aliases.some((item) => normalizeEntity(item) === key)) aliases.push(key);
    entity.aliases = aliases;

    // 索引只在「没人占」或「本来就是它」时写。同名已指向更新的实体时抢过来，
    // 会让 findByName 的结果跟着挂接顺序漂移，比没更新更糟。
    const owner = target.aliasIndex[key];
    if (!owner || owner === entity.id) target.aliasIndex[key] = entity.id;
  }

  const nodeIds = Array.isArray(entity.nodeIds) ? entity.nodeIds : [];
  const nodeKey = nodeId === null || nodeId === undefined ? '' : String(nodeId);
  if (nodeKey && !nodeIds.includes(nodeKey)) nodeIds.push(nodeKey);
  entity.nodeIds = nodeIds;

  entity.count = (Number.isFinite(entity.count) ? entity.count : 0) + 1;
  entity.lastSeen = now;
  entity.updatedAt = now;
  return entity;
}

/** 体检数字：多少实体、多少别名、多少带向量、维度、下一个 id。 */
export function storeStats(store) {
  const entities = isPlainObject(store?.entities) ? store.entities : {};
  const aliasIndex = isPlainObject(store?.aliasIndex) ? store.aliasIndex : {};

  let withVec = 0;
  for (const entity of Object.values(entities)) {
    const item = entity?.vec;
    if (item && typeof item.d === 'string' && item.d !== '') withVec += 1;
  }

  return {
    entities: Object.keys(entities).length,
    aliases: Object.keys(aliasIndex).length,
    withVec,
    dim: Number.isFinite(store?.dim) ? store.dim : 0,
    nextId: Number.isFinite(store?.nextId) ? store.nextId : 1,
  };
}
