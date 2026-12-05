/**
 * 归档层：给「淡掉的旧事」一个体面的出口。
 *
 * sweep 会让旧节点越压越淡，但淡不等于没发生。同簇里又旧又弱、从没被召回过的节点，
 * 就地收成一颗**摘要星**：原节点标 archived、退出召回候选，**边和原文都不删**——
 * 想还原就 expandArchive，原件还在原处。
 *
 * 四条底线：
 * 1. 零 token：摘要文本是模板拼出来的，不调模型。
 * 2. 不抛异常：一组失败不影响下一组，失败写进 note。
 * 3. 幂等：已归档的组不会再打包一次（排除 archived；带 archiveOf 的也不参与）。
 * 4. 整组才动：组里只要还剩一件「重要的事」（perm / 高 salience / 反复发生 / 还年轻），
 *    整组原样留着——半打包比不打包更糟，展开时对不上。
 *
 * @module dsh-starmap/archive
 */

import { addNode, zOf } from './graph.js';
import { atoms, clip, jaccard } from './text.js';

const DAY = 86400000;

/** 摘要星用的情境标签：一眼认得出「这是打包的，不是新发生的事」。 */
export const ARCHIVE_CTX = '__archive__';

/** 归档闸门的默认值；每一项都能被 opts 覆盖。 */
export const ARCHIVE_DEFAULTS = {
  minNodes: 4,
  maxW: 0.25,
  minAgeDays: 90,
  maxSalience: 0.8,
  silentHits: 3,
  maxText: 120,
  /**
   * 一件事只承认一颗摘要星：已经被某颗摘要 children 引用过的节点不再参与打包。
   * 否则「展开 → 再淡掉 → 再打包」会造出第二颗摘要，原摘要的 children 变成悬空指针
   * （展开它会把已经属于新摘要的节点放出来）。
   */
  respectClaims: true,
  /** 展开过的节点，至少再晾这么久才允许重新打包（否则 sweep 每轮都重新打包一次）。 */
  respectReopened: true,
  /** 光晕离散度的两两 Jaccard 上限样本量：整组几百个时不做全量 O(n²)。 */
  maxPairs: 64,
};

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 取四维原始 PAD；缺了补 0，绝不猜。 */
function toRaw(node) {
  const raw = Array.isArray(node?.glow?.raw) ? node.glow.raw : [];
  const out = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) out[i] = clamp(num(raw[i], 0), -1, 1);
  return out;
}

/** 最后一次发生的时间；老节点没有 lastAt 时退回 t0，不补造历史。 */
function lastAtOf(node) {
  const last = Number(node?.lastAt);
  if (Number.isFinite(last) && last > 0) return last;
  const t0 = Number(node?.t0);
  return Number.isFinite(t0) && t0 > 0 ? t0 : 0;
}

/** salience 是可选的：没有就是 null，不是 0（0 会骗人说「量过，不重要」）。 */
function salienceOf(node) {
  const value = node?.salience;
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toksOf(node) {
  if (Array.isArray(node?.tok) && node.tok.length > 0) return node.tok;
  return atoms(node?.text);
}

function idOf(node) {
  return String(node?.id ?? '');
}

function clusterKey(node) {
  return String(node?.cluster ?? 0);
}

/* ── 闸门 ───────────────────────────────────────────────────────── */

/**
 * 这个节点能不能进打包。
 * @returns {string|null} 不能进的原因（给 note 用），能进就是 null
 */
function blockedBy(node, now, conf) {
  const w = num(node.w, 1);
  if (!(w < conf.maxW)) return '还有重量';
  if (num(node.recalls, 0) > 0) return '被召回过';
  if (now - lastAtOf(node) < conf.minAgeDays * DAY) return '还不够旧';
  if (node.level === 'perm') return '永久层';
  const salience = salienceOf(node);
  if (salience !== null && salience >= conf.maxSalience) return '高显著度';
  // silent === false 才是「真的反复发生」；silent 为 true/缺失的只算「安静地来过几次」。
  if (node.silent === false && num(node.hits, 1) >= conf.silentHits) return '反复发生';
  if (conf.respectReopened && Number.isFinite(Number(node.reopenedAt))) {
    if (now - Number(node.reopenedAt) < conf.minAgeDays * DAY) return '刚被展开过';
  }
  return null;
}

/** 已经被某颗摘要星认领的节点 id。 */
function claimedIds(graph) {
  const claimed = new Set();
  for (const node of graph.nodes ?? []) {
    if (!Array.isArray(node?.children)) continue;
    for (const id of node.children) {
      if (id) claimed.add(String(id));
    }
  }
  return claimed;
}

/** 按簇分组：候选只收「活着、没归档、没被别的摘要认领、自己也不是摘要」的节点。 */
function candidatesByCluster(graph, conf) {
  const claimed = conf.respectClaims ? claimedIds(graph) : null;
  const groups = new Map();
  for (const node of graph.nodes ?? []) {
    if (!node || typeof node !== 'object') continue;
    if (node.archived) continue;
    if (node.state === 'dead') continue;
    // 已经属于某颗摘要星的，别再套一层——摘要套摘要会变成黑盒，展开一次只能提一层。
    if (node.archiveOf) continue;
    // 摘要星本身（有 children）不参与打包。
    if (Array.isArray(node.children) && node.children.length > 0) continue;
    // 一件事只进一颗摘要：还原过的事件也不许再被第二颗摘要认领。
    if (claimed && claimed.has(String(node.id))) continue;
    const key = clusterKey(node);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  return groups;
}

function keyOrder(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}

/* ── 摘要星 ─────────────────────────────────────────────────────── */

/** 摘要文本：模板拼装，零 token。取最近发生的两件当门面。 */
function summaryText(cluster, members, conf) {
  const ordered = [...members].sort(
    (a, b) => lastAtOf(b) - lastAtOf(a) || idOf(a).localeCompare(idOf(b)),
  );
  const head = ordered
    .slice(0, 2)
    .map((node) => clip(node.text, 18))
    .join('；');
  let text = `归档｜簇#${cluster}：${head}…（共 ${members.length} 件旧事）`;
  if (text.length > conf.maxText) {
    text = `${text.slice(0, Math.max(0, conf.maxText - 1))}…`;
  }
  return text;
}

/** 平均两两 Jaccard：组内文本越不像，光晕越散。 */
function averageJaccard(members, conf) {
  const cap = Math.max(2, num(conf.maxPairs, ARCHIVE_DEFAULTS.maxPairs));
  const sets = members.slice(0, cap).map(toksOf);
  if (sets.length < 2) return 0;
  let sum = 0;
  let pairs = 0;
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      sum += jaccard(sets[i], sets[j]);
      pairs += 1;
    }
  }
  return pairs > 0 ? sum / pairs : 0;
}

/** 按 w0 加权的 PAD 均值；权重全 0 时退化成算术平均。 */
function weightedRaw(members) {
  const weights = members.map((node) => clamp(num(node.w0, 0), 0, 1));
  const total = weights.reduce((sum, w) => sum + w, 0);
  const out = [0, 0, 0, 0];
  members.forEach((node, index) => {
    const raw = toRaw(node);
    const share = total > 0 ? weights[index] / total : 1 / members.length;
    for (let i = 0; i < 4; i += 1) out[i] += raw[i] * share;
  });
  return out.map((x) => clamp(x, -1, 1));
}

function calOf(graph) {
  const cal = graph?.cal ?? {};
  const mu = Array.isArray(cal.mu) && cal.mu.length >= 4 ? cal.mu : [0, 0, 0, 0];
  const sd = Array.isArray(cal.sd) && cal.sd.length >= 4 ? cal.sd : [1, 1, 1, 1];
  return { mu, sd };
}

/** 把一整组收成摘要星；建不动就返回原因，绝不留半成品。 */
function makeSummary(graph, members, cluster, now, conf) {
  const text = summaryText(cluster, members, conf);
  const built = addNode(graph, { text, ts: now, ctx: ARCHIVE_CTX });
  const node = built?.node;
  if (!node) return { ok: false, why: 'addNode 没有返回节点' };

  // addNode 会对「同文本 + 同情境」或 7 天内高相似的老节点做合并。
  // 合并到「正好是同一组」的旧摘要星（典型场景：展开后又淡掉）就复用那颗，别造第二颗；
  // 合并到别的节点说明我们手里这个不是新节点，覆盖字段会污染既有记忆——放弃，下一轮再说。
  let reused = false;
  if (built.merged) {
    const existing = Array.isArray(node.children) ? [...node.children].map(String).sort() : null;
    const wanted = members.map(idOf).sort();
    const same = Boolean(existing)
      && existing.length === wanted.length
      && existing.every((id, i) => id === wanted[i]);
    if (!same) return { ok: false, why: '与既有节点合并了（不是同一组，不覆盖）' };
    reused = true;
  }

  const ids = members.map(idOf);
  const w0 = Math.max(...members.map((m) => clamp(num(m.w0, 0), 0, 1)));
  const raw = weightedRaw(members);
  const spread = clamp(0.6 + 0.4 * (1 - averageJaccard(members, conf)), 0, 1);
  const saliences = members.map(salienceOf).filter((v) => v !== null);

  node.children = ids;
  node.w0 = w0;
  node.w = w0;
  node.hits = members.reduce((sum, m) => sum + num(m.hits, 0), 0);
  node.glow = { raw, spread, z: zOf(raw, calOf(graph)) };
  node.archived = false;
  node.salience = saliences.length > 0
    ? saliences.reduce((sum, v) => sum + v, 0) / saliences.length
    : null;
  // 归属原簇：否则摘要星掉进 overflow 簇，按簇看时光看到「簇 0 里有个簇 7 的摘要」。
  node.cluster = cluster;
  if (reused) delete node.expandedAt;

  for (const member of members) {
    member.archived = true;
    member.archiveOf = node.id;
  }
  return { ok: true, id: node.id, reused };
}

/* ── 对外 ───────────────────────────────────────────────────────── */

/**
 * 把「同簇里又旧又弱、从没被召回过」的一组节点收成摘要星。
 *
 * @param {object} graph
 * @param {number} now
 * @param {object} opts 覆盖 {@link ARCHIVE_DEFAULTS} 的任一字段
 * @returns {{created: string[], groups: number, note: string}}
 *   created=新建摘要星 id；groups=真正过闸并尝试打包的组数；note=给人看的一句话
 */
export function archiveClusters(graph, now = Date.now(), opts = {}) {
  const created = [];
  const lines = [];
  let groups = 0;
  try {
    const conf = { ...ARCHIVE_DEFAULTS, ...(opts ?? {}) };
    const at = Number.isFinite(now) ? now : Date.now();
    if (!graph || !Array.isArray(graph.nodes)) {
      return { created, groups, note: '图里没有节点，跳过' };
    }

    const buckets = candidatesByCluster(graph, conf);
    let blocked = 0;
    let packed = 0;

    for (const key of [...buckets.keys()].sort(keyOrder)) {
      const members = buckets.get(key);
      if (members.length < Math.max(2, num(conf.minNodes, ARCHIVE_DEFAULTS.minNodes))) continue;
      const reasons = members
        .map((node) => ({ node, why: blockedBy(node, at, conf) }))
        .filter((row) => row.why !== null);
      if (reasons.length > 0) {
        // 整组都要满足才动：一件重要的事就足以让整组留原样。
        blocked += 1;
        continue;
      }

      members.sort((a, b) => idOf(a).localeCompare(idOf(b)));
      const cluster = Number.isFinite(Number(members[0].cluster)) ? Number(members[0].cluster) : key;
      groups += 1;
      try {
        const result = makeSummary(graph, members, cluster, at, conf);
        if (!result.ok) {
          lines.push(`簇#${key}：${result.why}`);
          continue;
        }
        packed += members.length;
        if (result.reused) {
          lines.push(`簇#${key}：复用 ${result.id}（${members.length} 件）`);
        } else {
          created.push(result.id);
          lines.push(`簇#${key}：${members.length} 件 → ${result.id}`);
        }
      } catch (err) {
        lines.push(`簇#${key}：创建失败（${err?.message ?? err}）`);
      }
    }

    const head = lines.slice(0, 6).join('；');
    let note = lines.length === 0
      ? `没有可归档的簇（${buckets.size} 组候选都不够格）`
      : `${head}${lines.length > 6 ? '…' : ''}（共 ${packed} 件）`;
    if (blocked > 0) note += `；${blocked} 组因保留规则跳过`;
    if (note.length > 300) note = `${note.slice(0, 299)}…`;
    return { created, groups, note };
  } catch (err) {
    return { created, groups, note: `归档中断：${err?.message ?? err}` };
  }
}

/**
 * 展开一颗摘要星：children 全部退回召回候选，原文一条不动。
 *
 * @param {object} graph
 * @param {string} id 摘要星 id
 * @param {object} opts `{ now?, respectReopened? }`
 * @returns {{ok: boolean, restored: number, children: string[], note?: string}}
 */
export function expandArchive(graph, id, opts = {}) {
  const fail = (note) => ({ ok: false, restored: 0, children: [], note });
  try {
    const nodes = graph?.nodes;
    if (!Array.isArray(nodes)) return fail('图里没有节点');
    const node = nodes.find((row) => row && row.id === id);
    if (!node) return fail(`找不到节点 ${id}`);
    const children = Array.isArray(node.children) ? node.children.filter(Boolean) : [];
    if (children.length === 0) return fail('这个节点没有 children，不是摘要星');

    const at = Number.isFinite(opts?.now) ? opts.now : Date.now();
    const respectReopened = opts?.respectReopened ?? ARCHIVE_DEFAULTS.respectReopened;
    const index = new Map(nodes.map((row) => [row?.id, row]));
    let restored = 0;
    let missing = 0;
    for (const childId of children) {
      const child = index.get(childId);
      if (!child) {
        missing += 1;
        continue;
      }
      if (child.archived) restored += 1;
      child.archived = false;
      if ('archiveOf' in child) delete child.archiveOf;
      // 记一笔「用户亲手放出来的」：下一轮 sweep 不该立刻又把它打包——那就不是出口，是循环。
      if (respectReopened) child.reopenedAt = at;
    }

    node.expandedAt = at;
    const notes = [`展开 ${restored} 件`];
    if (missing > 0) notes.push(`缺 ${missing} 件`);
    if (restored === 0) notes.push('它们本来就没归档');
    return { ok: true, restored, children, note: notes.join('；') };
  } catch (err) {
    return fail(`展开失败：${err?.message ?? err}`);
  }
}
