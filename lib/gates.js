/**
 * 三把闸（v2）。
 *
 * 闸一 情绪阻尼：不是对称指数回归，是有状态的**非对称调节**。
 *   负向：dμ/dt = −[λ_neg + r(τ)]·(μ−μ0)，τ 是沉浸时长，r 从负面之初就存在并随时间增强。
 *   正向：同样的结构，但 λ_pos ≈ λ_neg/3（开心散得慢），r_pos ≈ 0.3×r_neg（趋向平静，不过冲）。
 *   「自然想起相反的事」不靠 μ 越界实现，而是由 recall 的**对抗性召回偏置**实现（见 recall.js）。
 *
 * 闸二 阻力：挂入选闸门，不动已有权重。
 *
 * 闸三 吸收壁：随机只作用于选择；升级要 k-of-n + 至少一次真实召回。
 *
 * 新增：三层人格（μ / π / μ0），见 advancePersona()。
 *
 * @module dsh-starmap/gates
 */

const HOUR = 3600000;

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function norm4(v) {
  return Array.isArray(v) && v.length === 4 ? v : [0, 0, 0, 0];
}

/* ── 三级心境 ───────────────────────────────────────────────────── */

export const MOOD_LEVELS = ['session', 'workspace', 'global'];

/** 三级各自的半衰期（小时）：会话短、工作区中、全局长。 */
export const MOOD_LEVEL_HALF_LIVES = { session: 2, workspace: 30, global: 720 };

function cloneMood(mood) {
  return JSON.parse(JSON.stringify(mood));
}

/**
 * 保证三级心境存在。旧图只有一个 mood —— 迁移时把它当全局的，
 * 另外两级从同一基线起步（历史不可追，就不假装追得回来）。
 */
export function ensureMoods(graph, now = Date.now()) {
  if (graph.moods && typeof graph.moods === 'object' && graph.moods.global) return graph.moods;
  const base = graph.mood ?? { mu: [0, 0, 0, 0], mu0: [0, 0, 0, 0], updatedAt: now };
  graph.moods = {
    global: base,
    workspace: cloneMood(base),
    session: cloneMood(base),
  };
  return graph.moods;
}

/* ── 闸一：非对称情绪调节 ───────────────────────────────────────── */

export const MOOD_DEFAULTS = {
  halfLifeNegHours: 30, // 负向基础半衰期
  lambdaNeg: 0, // 0 = 由 halfLifeNegHours 推导
  positiveSlowdown: 3, // λ_pos = λ_neg / 3
  restorativeMaxNeg: 3, // 抗逆强度上限（相对 λ_neg 的倍数）
  restorativeStartNeg: 0.2, // 负面之初就有的抗逆（倍数）
  restorativeTauHours: 24, // 抗逆的增长时间常数
  restorativeMaxPos: 0.3, // ≈ 0.3 × 负向
  restorativeStartPos: 0.1,
  restorativeTauPosHours: 48,
};

function lambdaNegOf(opts) {
  const half = opts.halfLifeNegHours ?? MOOD_DEFAULTS.halfLifeNegHours;
  return (opts.lambdaNeg > 0 ? opts.lambdaNeg : Math.LN2 / Math.max(1e-6, half));
}

/**
 * 推进心境（有状态）。
 *
 * @param {object} mood {mu, mu0, persona?, updatedAt, negSince?, posSince?}
 * @param {number} now
 * @param {object} opts
 * @returns {object} 新的 mood（不修改入参）
 */
export function advanceMood(mood, now, opts = {}) {
  const conf = { ...MOOD_DEFAULTS, ...(opts ?? {}) };
  const mu0 = norm4(mood?.mu0);
  let mu = norm4(mood?.mu);
  const updatedAt = Number.isFinite(mood?.updatedAt) ? mood.updatedAt : now;
  const hours = (now - updatedAt) / HOUR;

  let negSince = Number.isFinite(mood?.negSince) ? mood.negSince : null;
  let posSince = Number.isFinite(mood?.posSince) ? mood.posSince : null;

  if (hours > 0) {
    const v = mu[0] - mu0[0];
    let lam;
    if (v < 0) {
      // 沉浸时长：从这段负向开始算
      if (negSince === null) negSince = updatedAt;
      posSince = null;
      const immersionH = Math.max(0, (now - negSince) / HOUR);
      const growth = 1 - Math.exp(-immersionH / Math.max(1e-6, conf.restorativeTauHours));
      const lamNeg = lambdaNegOf(conf);
      const r = lamNeg * (conf.restorativeStartNeg + (conf.restorativeMaxNeg - conf.restorativeStartNeg) * growth);
      lam = lamNeg + r;
    } else if (v > 0) {
      if (posSince === null) posSince = updatedAt;
      negSince = null;
      const immersionH = Math.max(0, (now - posSince) / HOUR);
      const growth = 1 - Math.exp(-immersionH / Math.max(1e-6, conf.restorativeTauPosHours));
      const lamPos = lambdaNegOf(conf) / Math.max(1, conf.positiveSlowdown);
      const r = lamPos * (conf.restorativeStartPos + (conf.restorativeMaxPos - conf.restorativeStartPos) * growth);
      lam = lamPos + r;
    } else {
      negSince = null;
      posSince = null;
      lam = lambdaNegOf(conf);
    }
    const keep = Math.exp(-lam * hours);
    mu = mu.map((x, i) => mu0[i] + (x - mu0[i]) * keep);
  }

  return {
    mu,
    mu0,
    persona: norm4(mood?.persona ?? mu0),
    updatedAt: now,
    negSince,
    posSince,
  };
}

/** 沉浸了多少小时（负向 / 正向各自）。 */
export function immersionOf(mood, now) {
  const neg = Number.isFinite(mood?.negSince) ? Math.max(0, (now - mood.negSince) / HOUR) : 0;
  const pos = Number.isFinite(mood?.posSince) ? Math.max(0, (now - mood.posSince) / HOUR) : 0;
  return { neg, pos };
}

/**
 * 召回偏置的增益。
 * 负载超过阈值后饱和回落；负向沉浸够久时，额外给出一个**对抗性偏置**，
 * 让被召回的对象偏向「和当前心情相反」——这就是「自然想起相反的事」。
 */
export function biasGain(mood, cal, clampValue = 0.85, opts = {}) {
  const conf = { ...MOOD_DEFAULTS, ...(opts ?? {}) };
  const sd = cal?.sd ?? [1, 1, 1, 1];
  const mu = norm4(mood?.mu);
  const mu0 = norm4(mood?.mu0);
  const z = mu.map((x, i) => (x - mu0[i]) / (sd[i] || 1));
  const load = Math.hypot(...z);
  const excess = Math.max(0, load - clampValue);
  const scale = 1 / (1 + excess * 0.35);

  // 对抗性偏置：只在负向沉浸达到时间常数之后才真正起来
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const { neg } = immersionOf(mood, now);
  const v = mu[0] - mu0[0];
  let counter = 0;
  if (v < 0 && neg > 0) {
    const growth = 1 - Math.exp(-neg / Math.max(1e-6, conf.restorativeTauHours));
    const depth = Math.min(1, Math.abs(v) / Math.max(1e-6, sd[0] || 1));
    counter = 0.55 * growth * depth;
  }

  return { scale, load, excess, z, counter };
}

/* ── 闸一之五：三层人格 ─────────────────────────────────────────── */

export const PERSONA_DEFAULTS = {
  personaAlphaPerHour: 1 / (7 * 24), // 接近一周的跟随
  driftTheta: 0.6, // |π − μ0| 超过才谈漂移
  driftMinHours: 14 * 24, // 持续这么久才算「长期强扰动」
  driftKappa: 0.35, // 单次最多移动 35%
};

/**
 * 三层人格推进：μ（心境）→ π（近期自我）→ μ0（人格基线）。
 * 短时尖峰只动 π；长时强扰动才动 μ0，而且被累积阻力压住。
 *
 * @param {object} mood advanceMood 的产物
 * @param {number} now
 * @param {object} opts 含 resistance（闸二的 F 值，0..1）与 PERSONA_DEFAULTS 覆盖
 * @returns {object} 新的 mood（带 persona / driftFor）
 */
export function advancePersona(mood, now, opts = {}) {
  const conf = { ...PERSONA_DEFAULTS, ...(opts ?? {}) };
  const mu = norm4(mood.mu);
  const mu0 = norm4(mood.mu0);
  const persona = norm4(mood.persona ?? mu0);
  const updatedAt = Number.isFinite(mood.updatedAt) ? mood.updatedAt : now;
  const hours = Math.max(0, (now - updatedAt) / HOUR);

  const alpha = 1 - Math.exp(-conf.personaAlphaPerHour * hours);
  const nextPersona = persona.map((x, i) => x + (mu[i] - x) * alpha);
  const nextMu0 = mu0.slice();

  const dev = nextPersona.map((x, i) => x - mu0[i]);
  const magnitude = Math.hypot(...dev);
  let driftFor = Number.isFinite(mood?.driftFor) ? mood.driftFor : 0;

  if (magnitude > conf.driftTheta) {
    driftFor += hours;
    if (driftFor >= conf.driftMinHours) {
      // 越老越难漂：阻力越高，κ 越小
      const f = clamp(opts.resistance ?? 0, 0, 1);
      const kappa = conf.driftKappa * (1 - f) * Math.min(1, hours / 24);
      for (let i = 0; i < 4; i += 1) nextMu0[i] = nextMu0[i] + (nextPersona[i] - nextMu0[i]) * kappa;
      driftFor = 0; // 触发后重新计时，防连续漂移
    }
  } else {
    driftFor = 0;
  }

  return {
    mu,
    mu0: nextMu0,
    persona: nextPersona,
    updatedAt: now,
    negSince: mood.negSince ?? null,
    posSince: mood.posSince ?? null,
    driftFor,
  };
}

/* ── 闸二：阻力在入选闸门 ───────────────────────────────────────── */

/** 累积时间阻力 F(x) = F_max · (1 - e^(-kx))，饱和、单调、有界。 */
export function resistance(x, opts = {}) {
  const max = opts.resistanceMax ?? 1;
  const k = opts.resistanceK ?? 0.35;
  const value = Math.max(0, x) * k;
  return max * (1 - Math.exp(-value));
}

/** 入选阈值：年轻低、年高、封顶。只影响「能不能进去」。 */
export function promotionThreshold(x, opts = {}) {
  const base = opts.promoteBase ?? 0.55;
  const max = opts.resistanceMax ?? 1;
  const f = resistance(x, opts) / Math.max(1e-9, max);
  return clamp(base + (1 - base) * 0.6 * f, 0, 0.98);
}

export function promotionScore(node) {
  const w = Number(node?.w ?? 0);
  const hits = Math.min(Number(node?.hits ?? 0), 8);
  return clamp(w * (1 + 0.12 * hits), 0, 1.4);
}

/* ── 闸三：k-of-n + 真实召回 ────────────────────────────────────── */

export function confirmGate(node, opts = {}) {
  const needed = opts.confirmNeeded ?? 3;
  const hits = Number(node?.hits ?? 0);
  const confirms = Array.isArray(node?.confirms) ? node.confirms.length : 0;
  if (hits < 1) return { ok: false, reason: 'no real cue yet (hits=0)', confirms, needed };
  if (confirms < needed) return { ok: false, reason: `confirm ${confirms}/${needed}`, confirms, needed };
  return { ok: true, reason: 'ok', confirms, needed };
}

export function shouldPromote(node, entropy, opts = {}) {
  const gate = confirmGate(node, opts);
  if (!gate.ok) return { promote: false, to: null, why: gate.reason };

  const score = promotionScore(node);
  const threshold = promotionThreshold(entropy, opts);
  if (score < threshold) {
    return { promote: false, to: null, why: `score ${score.toFixed(2)} < ${threshold.toFixed(2)}`, score, threshold };
  }
  if (node.level === 'short') return { promote: true, to: 'long', score, threshold };
  if (node.level === 'long') {
    const hard = promotionThreshold(entropy + 2, opts) + 0.1;
    const permGate = confirmGate(node, { ...opts, confirmNeeded: (opts.confirmNeeded ?? 3) * 2 });
    if (permGate.ok && score >= hard) return { promote: true, to: 'perm', score, threshold: hard };
    return { promote: false, to: null, why: `perm needs ${permGate.reason} / ≥${hard.toFixed(2)}` };
  }
  return { promote: false, to: null, why: 'already permanent' };
}

/** 随机舍入：以概率 p 走整步、否则不动；保均值。 */
export function stochasticRound(delta, step, rand = Math.random()) {
  if (!Number.isFinite(delta) || step <= 0) return 0;
  const direction = Math.sign(delta);
  const q = Math.abs(delta) / step;
  const whole = Math.floor(q);
  const frac = q - whole;
  const bump = rand < frac ? 1 : 0;
  return direction * step * (whole + bump);
}

export function applyPromotions(graph, opts = {}, now = Date.now()) {
  const x = opts.entropy ?? 0;
  const changed = [];
  for (const node of graph.nodes) {
    const verdict = shouldPromote(node, x, opts);
    if (verdict.promote) {
      node.level = verdict.to;
      node.touched = now;
      changed.push({ id: node.id, to: verdict.to, score: verdict.score });
    }
  }
  return changed;
}

/** 兼容旧名：内部按新机制推进（无状态调用方拿到的是"立刻推进到 now"）。 */
export function revertMood(mood, now, halfLifeHours = 30) {
  return advanceMood(mood, now, { halfLifeNegHours: halfLifeHours });
}
