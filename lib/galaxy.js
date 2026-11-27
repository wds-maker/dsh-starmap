/**
 * dsh-starmap · 意识海渲染引擎（WebGL2，零依赖）
 *
 * 这一层只做「画」，不做「算」：节点权重、情绪、时间轴都由页面侧喂进来。
 * 页面拿到它要的三样东西：
 *   1. 一帧一帧的画面（自带 rAF 循环）
 *   2. 每颗星在屏幕上的位置（labels 与拾取都用这一份，不会两边算出偏差）
 *   3. 交互回调（onPick / onHover / onFrame）
 *
 * 为什么重写：旧版是 Canvas2D 手写投影，星与晕都是一次次 createRadialGradient，
 * 到 600 个节点就只能在 25–30fps 徘徊，而且没法做真泛光（只能叠半透明圆）。
 * 现在星、尘、边、流都上 GPU，泛光走降采样 + 高斯 ping-pong，
 * 帧预算基本压在「一次全屏合成」上。
 *
 * 用法：
 *   const engine = StarMapGalaxy.create(canvas, { onFrame, onPick, onHover });
 *   engine.setData(payload);          // API 返回的那份 JSON
 *   engine.setTime(Date.now());       // 时间轴游标（ms），权重按幂律衰减现算
 *
 * 没有 WebGL2 时返回 null，页面自己降级（不要在这里塞 Canvas2D 兜底，
 * 两份渲染会越来越难对齐——降级就该是明确的降级，不是第二套实现）。
 */
(function (global) {
  'use strict';

  const VERSION = '0.9.0';

  /* ── 数学 ─────────────────────────────────────────────────────── */

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  function perspective(out, fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    out[0] = f / aspect; out[1] = 0; out[2] = 0; out[3] = 0;
    out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0;
    out[8] = 0; out[9] = 0; out[10] = (far + near) / (near - far); out[11] = -1;
    out[12] = 0; out[13] = 0; out[14] = (2 * far * near) / (near - far); out[15] = 0;
    return out;
  }

  function lookAt(out, eye, target, up) {
    let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
    let zl = Math.hypot(zx, zy, zz) || 1;
    zx /= zl; zy /= zl; zz /= zl;
    let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
    let xl = Math.hypot(xx, xy, xz) || 1;
    xx /= xl; xy /= xl; xz /= xl;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
    out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
    out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
    out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
    out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
    out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
    out[15] = 1;
    return out;
  }

  function multiply(out, a, b) {
    for (let c = 0; c < 4; c += 1) {
      for (let r = 0; r < 4; r += 1) {
        out[c * 4 + r] =
          a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
      }
    }
    return out;
  }

  /** 情绪色：冷（负）→ 淡紫白（平）→ 暖（正）。深空底色上三段都要能分得开。 */
  const TONE_STOPS = [
    [-1.0, 26, 104, 255],
    [-0.42, 58, 206, 255],
    [0.0, 186, 194, 255],
    [0.42, 255, 172, 86],
    [1.0, 255, 96, 72],
  ];

  function hashInt(value) {
    const text = String(value);
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function tone(v) {
    const t = clamp(Number.isFinite(v) ? v : 0, -1, 1);
    for (let i = 1; i < TONE_STOPS.length; i += 1) {
      const b = TONE_STOPS[i];
      if (t <= b[0] || i === TONE_STOPS.length - 1) {
        const a = TONE_STOPS[i - 1];
        const k = clamp((t - a[0]) / (b[0] - a[0] || 1), 0, 1);
        return [lerp(a[1], b[1], k) / 255, lerp(a[2], b[2], k) / 255, lerp(a[3], b[3], k) / 255];
      }
    }
    return [0.7, 0.77, 1];
  }

  /* ── 着色器 ───────────────────────────────────────────────────── */

  const VS_QUAD = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
out vec2 vUv;

void main() {
  vUv = aCorner * 0.5 + 0.5;
  gl_Position = vec4(aCorner, 0.0, 1.0);
}`;

  const VS_STAR = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPos;   // xyz, 半径(px)
layout(location = 2) in vec4 aCol;   // rgb, 相位
layout(location = 3) in vec4 aMeta;  // 透明度, 晕扩散, 权重, 选中

uniform mat4 uVP;
uniform vec2 uRes;
uniform float uTime;
uniform float uPixel;
uniform float uDepth;

out vec2 vUv;
out vec3 vColor;
out float vAlpha;
out float vGlow;

void main() {
  vec4 clip = uVP * vec4(aPos.xyz, 1.0);
  float breathe = 1.0 + 0.09 * sin(uTime * 1.25 + aCol.w * 6.2831);
  float grow = 1.0 + aMeta.w * 0.55;
  float radius = aPos.w * breathe * grow * uPixel;
  clip.xy += aCorner * (2.0 * radius / uRes) * clip.w;
  gl_Position = clip;
  vUv = aCorner;
  vColor = aCol.rgb;
  // 深处的星压暗一档：不给深度线索的话 600 颗星会糊成一张平面海报
  vAlpha = aMeta.x * clamp(1.45 - clip.w * uDepth, 0.34, 1.0);
  vGlow = aMeta.y;
}`;

  const FS_STAR = `#version 300 es
precision highp float;
in vec2 vUv;
in vec3 vColor;
in float vAlpha;
in float vGlow;
out vec4 frag;

void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  float core = exp(-r * r * 34.0);
  float halo = exp(-r * 3.4) * (0.10 + vGlow * 0.24);
  float a = (core * 1.18 + halo) * vAlpha;
  vec3 col = mix(vColor, vec3(1.0), core * 0.42) * (0.88 + core * 1.30);
  frag = vec4(col * a, a);
}`;

  const VS_DUST = `#version 300 es
precision highp float;
layout(location = 0) in vec4 aSeed;   // 方向 xyz, 半径
layout(location = 1) in vec4 aTrait;  // 大小, 相位, 速度, 暖度

uniform mat4 uVP;
uniform float uTime;
uniform float uScale;
uniform float uPixel;

out float vAlpha;
out vec3 vColor;

void main() {
  float t = uTime * (0.018 + aTrait.z * 0.026);
  float c = cos(t);
  float s = sin(t);
  vec3 p = aSeed.xyz;
  vec3 q = vec3(p.x * c - p.z * s, p.y + sin(uTime * 0.3 + aTrait.y * 6.2831) * 2.4, p.x * s + p.z * c);
  q *= aSeed.w * uScale;
  vec4 clip = uVP * vec4(q, 1.0);
  gl_Position = clip;
  float dist = max(60.0, clip.w);
  gl_PointSize = clamp(aTrait.x * 420.0 * uPixel / dist, 1.0, 3.0 * uPixel);
  float twinkle = 0.55 + 0.45 * sin(uTime * 1.6 + aTrait.y * 12.566);
  vAlpha = (0.11 + 0.27 * twinkle) * clamp(220.0 / dist, 0.12, 1.0);
  vColor = mix(vec3(0.40, 0.58, 1.0), vec3(1.0, 0.84, 0.62), aTrait.w);
}`;

  const FS_DUST = `#version 300 es
precision highp float;
in float vAlpha;
in vec3 vColor;
out vec4 frag;

void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  if (r > 1.0) discard;
  float fall = exp(-r * r * 2.6);
  float a = fall * vAlpha;
  frag = vec4(vColor * a, a);
}`;

  const VS_NEBULA = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aInfo;   // xyz, 半径
layout(location = 2) in vec4 aTint;   // rgb, 相位

uniform mat4 uVP;
uniform vec2 uRes;

out vec2 vUv;
out vec3 vColor;
out float vSeed;

void main() {
  vec4 clip = uVP * vec4(aInfo.xyz, 1.0);
  clip.xy += aCorner * (2.0 * aInfo.w / uRes) * clip.w;
  gl_Position = clip;
  vUv = aCorner;
  vColor = aTint.rgb;
  vSeed = aTint.w;
}`;

  const FS_NEBULA = `#version 300 es
precision highp float;
in vec2 vUv;
in vec3 vColor;
in float vSeed;
uniform float uTime;
uniform float uIntensity;
out vec4 frag;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    v += amp * noise(p);
    p *= 2.02;
    amp *= 0.5;
  }
  return v;
}

void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  float edge = smoothstep(1.0, 0.15, r);
  vec2 uv = vUv * 1.9 + vec2(vSeed * 10.0, vSeed * 4.0);
  float cloud = fbm(uv * 1.6 + uTime * 0.02) * 0.7 + fbm(uv * 3.4 - uTime * 0.014) * 0.3;
  float a = edge * pow(cloud, 2.6) * uIntensity;
  frag = vec4(vColor * a, a);
}`;

  const VS_EDGE = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec4 aTint;  // rgb, alpha

uniform mat4 uVP;
uniform vec2 uRes;
uniform float uDepth;

out vec3 vColor;
out float vAlpha;

void main() {
  gl_Position = uVP * vec4(aPos, 1.0);
  vColor = aTint.rgb;
  vAlpha = aTint.w * clamp(1.45 - gl_Position.w * uDepth, 0.10, 1.0);
}`;

  const FS_EDGE = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
out vec4 frag;

void main() {
  frag = vec4(vColor * vAlpha, vAlpha);
}`;

  const VS_PULSE = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aA;
layout(location = 1) in vec3 aB;
layout(location = 2) in vec3 aC;
layout(location = 3) in vec4 aMeta;  // 大小, 相位, 速度, 强度

uniform mat4 uVP;
uniform float uTime;
uniform float uPixel;

out float vAlpha;
out vec3 vColor;

void main() {
  float t = fract(uTime * (0.10 + aMeta.z * 0.14) + aMeta.y);
  float it = 1.0 - t;
  vec3 p = aA * (it * it) + aC * (2.0 * it * t) + aB * (t * t);
  vec4 clip = uVP * vec4(p, 1.0);
  gl_Position = clip;
  float dist = max(60.0, clip.w);
  gl_PointSize = clamp(aMeta.x * 620.0 * uPixel / dist, 1.0, 4.5 * uPixel);
  float fade = smoothstep(0.0, 0.10, t) * smoothstep(1.0, 0.90, t);
  vAlpha = fade * aMeta.w;
  vColor = mix(vec3(0.62, 0.82, 1.0), vec3(1.0, 0.92, 0.72), clamp(t * 1.3, 0.0, 1.0));
}`;

  const FS_PULSE = `#version 300 es
precision highp float;
in float vAlpha;
in vec3 vColor;
out vec4 frag;

void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  if (r > 1.0) discard;
  float a = exp(-r * r * 3.2) * vAlpha;
  frag = vec4(vColor * a, a);
}`;

  const FS_DOWN = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uThreshold;
out vec4 frag;

void main() {
  vec3 sum = vec3(0.0);
  sum += texture(uTex, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  sum += texture(uTex, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  sum += texture(uTex, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  sum += texture(uTex, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  sum *= 0.25;
  vec3 bright = max(sum - uThreshold, 0.0) * 1.4;
  frag = vec4(bright, 1.0);
}`;

  const FS_BLUR = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uDir;      // 像素步长（已带方向）
out vec4 frag;

void main() {
  vec3 sum = texture(uTex, vUv).rgb * 0.2270270270;
  sum += texture(uTex, vUv + uDir * 1.3846153846).rgb * 0.3162162162;
  sum += texture(uTex, vUv - uDir * 1.3846153846).rgb * 0.3162162162;
  sum += texture(uTex, vUv + uDir * 3.2307692308).rgb * 0.0702702703;
  sum += texture(uTex, vUv - uDir * 3.2307692308).rgb * 0.0702702703;
  frag = vec4(sum, 1.0);
}`;

  const FS_COMPOSITE = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uBloomA;
uniform sampler2D uBloomB;
uniform vec2 uRes;
uniform float uTime;
uniform float uExposure;
uniform float uBloomAmp;
out vec4 frag;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

void main() {
  vec3 scene = texture(uScene, vUv).rgb;
  vec3 bloom = texture(uBloomA, vUv).rgb * 0.85 + texture(uBloomB, vUv).rgb * 0.65;
  vec3 col = scene + bloom * uBloomAmp;

  // 曝光 + 柔和 tonemap（避免星核叠成纯白一块）
  col *= uExposure;
  col = vec3(1.0) - exp(-col * 1.35);

  // 暗角
  vec2 q = (vUv - 0.5) * vec2(1.0, 0.94);
  float vig = smoothstep(0.86, 0.22, length(q));
  col *= mix(0.62, 1.0, vig);

  // 轻微冷调提升 + 颗粒（深空里纯平的暗部会显得脏）
  col += vec3(0.006, 0.009, 0.020) * (1.0 - vig);
  float grain = hash(vUv * uRes + uTime * 37.0) - 0.5;
  col += grain * 0.012;

  frag = vec4(max(col, 0.0), 1.0);
}`;

  /* ── 程序编译 ─────────────────────────────────────────────────── */

  function compile(gl, type, source) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) || '(no log)';
      gl.deleteShader(sh);
      throw new Error('shader compile failed: ' + log + '\n---\n' + source.slice(0, 400));
    }
    return sh;
  }

  function program(gl, vsSource, fsSource) {
    const vs = compile(gl, gl.VERTEX_SHADER, vsSource);
    const fs = compile(gl, gl.FRAGMENT_SHADER, fsSource);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) || '(no log)';
      gl.deleteProgram(prog);
      throw new Error('program link failed: ' + log);
    }
    const uniforms = new Map();
    const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i += 1) {
      const info = gl.getActiveUniform(prog, i);
      if (info) uniforms.set(info.name.replace(/\[0\]$/, ''), gl.getUniformLocation(prog, info.name));
    }
    return { prog, u: uniforms };
  }

  function target(gl, width, height, filter) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, width, height };
  }

  function destroyTarget(gl, t) {
    if (!t) return;
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fbo);
  }

  /* ── 引擎 ─────────────────────────────────────────────────────── */

  function create(canvas, options) {
    const opts = options || {};
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true, // 截图（S 键）要能拿到像素
      powerPreference: 'high-performance',
    });
    if (!gl) return null;

    let programs;
    try {
      programs = {
        star: program(gl, VS_STAR, FS_STAR),
        dust: program(gl, VS_DUST, FS_DUST),
        nebula: program(gl, VS_NEBULA, FS_NEBULA),
        edge: program(gl, VS_EDGE, FS_EDGE),
        pulse: program(gl, VS_PULSE, FS_PULSE),
        down: program(gl, VS_QUAD, FS_DOWN),
        blur: program(gl, VS_QUAD, FS_BLUR),
        composite: program(gl, VS_QUAD, FS_COMPOSITE),
      };
    } catch (error) {
      return { error: String(error && error.message ? error.message : error) };
    }

    const state = {
      data: null,
      nodes: [],
      edges: [],
      byId: new Map(),
      screen: [],
      selected: null,
      hovered: null,
      path: new Set(),
      pathOrder: [],
      pure: false,
      timeCursor: Date.now(),
      decay: { d: 0.5, tau: 0.5 },
      mood: [0, 0, 0, 0],
      fitRadius: 300,
      dirtyMeta: true,
      running: true,
      frames: 0,
      fps: 0,
      lastFpsAt: 0,
      errors: [],
      tune: { exposure: 1.10, bloomAmp: 0.92, threshold: 0.30, nebula: 0.50 },
    };

    const cam = {
      yaw: 0.62,
      pitch: 0.26,
      dist: 720,
      target: [0, 0, 0],
      vYaw: 0,
      vPitch: 0,
      wantDist: 720,
      auto: false,
      fly: null,
      tween: null,
    };

    /* ── 缓冲 ── */

    const quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    const dustVao = gl.createVertexArray();
    const dustSeed = gl.createBuffer();
    const dustTrait = gl.createBuffer();
    const DUST_COUNT = 26000;

    const starVao = gl.createVertexArray();
    const starPos = gl.createBuffer();
    const starCol = gl.createBuffer();
    const starMeta = gl.createBuffer();

    const nebVao = gl.createVertexArray();
    const nebInfo = gl.createBuffer();
    const nebTint = gl.createBuffer();

    const edgeVao = gl.createVertexArray();
    const edgePos = gl.createBuffer();
    const edgeTint = gl.createBuffer();
    let edgeVertexCount = 0;

    const pulseVao = gl.createVertexArray();
    const pulseA = gl.createBuffer();
    const pulseB = gl.createBuffer();
    const pulseC = gl.createBuffer();
    const pulseMeta = gl.createBuffer();
    let pulseCount = 0;

    let scene = null;
    let bloomA = null; // half
    let bloomB = null; // quarter
    let tmpA = null;
    let tmpB = null;

    function buildDust() {
      const seeds = new Float32Array(DUST_COUNT * 4);
      const traits = new Float32Array(DUST_COUNT * 4);
      let s = 20240917;
      const rnd = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
      for (let i = 0; i < DUST_COUNT; i += 1) {
        // 球壳偏心率：中间稀、外层密，中间留给「核」
        const u = rnd() * 2 - 1;
        const phi = rnd() * Math.PI * 2;
        const rxy = Math.sqrt(Math.max(0, 1 - u * u));
        const shell = 0.55 + Math.pow(rnd(), 0.65) * 1.45;
        seeds[i * 4] = rxy * Math.cos(phi);
        seeds[i * 4 + 1] = u;
        seeds[i * 4 + 2] = rxy * Math.sin(phi);
        seeds[i * 4 + 3] = shell;
        traits[i * 4] = 0.6 + rnd() * 1.5;
        traits[i * 4 + 1] = rnd();
        traits[i * 4 + 2] = rnd();
        traits[i * 4 + 3] = rnd() < 0.12 ? 0.55 + rnd() * 0.45 : rnd() * 0.16;
      }
      gl.bindVertexArray(dustVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, dustSeed);
      gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, dustTrait);
      gl.bufferData(gl.ARRAY_BUFFER, traits, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
    }

    function buildNebula() {
      const count = 5;
      const info = new Float32Array(count * 4);
      const tint = new Float32Array(count * 4);
      const cold = [0.16, 0.30, 0.66];
      const warm = [0.42, 0.28, 0.16];
      let s = 7717;
      const rnd = () => {
        s = (s * 1103515245 + 12345) >>> 0;
        return s / 4294967296;
      };
      for (let i = 0; i < count; i += 1) {
        const theta = rnd() * Math.PI * 2;
        const r = 240 + rnd() * 320;
        info[i * 4] = Math.cos(theta) * r;
        info[i * 4 + 1] = (rnd() - 0.5) * 260;
        info[i * 4 + 2] = Math.sin(theta) * r;
        info[i * 4 + 3] = 520 + rnd() * 300;
        const mixv = i === count - 1 ? 1 : rnd() * 0.35;
        tint[i * 4] = lerp(cold[0], warm[0], mixv);
        tint[i * 4 + 1] = lerp(cold[1], warm[1], mixv);
        tint[i * 4 + 2] = lerp(cold[2], warm[2], mixv);
        tint[i * 4 + 3] = rnd();
      }
      gl.bindVertexArray(nebVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, nebInfo);
      gl.bufferData(gl.ARRAY_BUFFER, info, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, nebTint);
      gl.bufferData(gl.ARRAY_BUFFER, tint, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(2, 1);
      gl.bindVertexArray(null);
      state.nebulaCount = count;
    }

    /* ── 数据落盘 → GPU ── */

    function setData(payload) {
      const nodes = Array.isArray(payload && payload.nodes) ? payload.nodes : [];
      const edges = Array.isArray(payload && payload.edges) ? payload.edges : [];
      state.data = payload || null;
      state.nodes = nodes.map((n) => ({
        id: n.id,
        text: n.text || '',
        p: [Number(n.p && n.p.x) || 0, Number(n.p && n.p.y) || 0, Number(n.p && n.p.z) || 0],
        w0: Number(n.w0 ?? n.w ?? 1),
        w: Number(n.w ?? 1),
        t0: Number(n.t0) || Date.now(),
        spread: clamp(Number(n.spread) || 0, 0, 2.5),
        glow: Array.isArray(n.glow) ? n.glow : [0, 0, 0, 0],
        cluster: n.cluster,
        level: n.level,
        recalls: Number(n.recalls) || 0,
        rgb: tone(Array.isArray(n.glow) ? n.glow[0] : 0),
        radius: 7.2 + clamp(Number(n.w ?? 1), 0.05, 1.6) * 15.4,
        jitter: 0.93 + ((hashInt(n.id) % 1000) / 1000) * 0.17,
        alpha: 1,
      }));
      state.byId = new Map(state.nodes.map((n) => [n.id, n]));
      state.decay = (payload && payload.stats && payload.stats.decay) || state.decay;
      state.mood = (payload && payload.stats && payload.stats.mood) || [0, 0, 0, 0];
      state.selected = null;
      state.path = new Set();
      state.pathOrder = [];

      // 自动取景：布局半径随视图变化（3 个节点 vs 600 个节点）
      let cx = 0, cy = 0, cz = 0;
      for (const n of state.nodes) { cx += n.p[0]; cy += n.p[1]; cz += n.p[2]; }
      const count = Math.max(1, state.nodes.length);
      cx /= count; cy /= count; cz /= count;
      let maxR = 0;
      for (const n of state.nodes) {
        n.p[0] -= cx; n.p[1] -= cy; n.p[2] -= cz;
        maxR = Math.max(maxR, Math.hypot(n.p[0], n.p[1], n.p[2]));
      }
      state.fitRadius = Math.max(90, maxR);
      cam.target = [0, 0, 0];
      cam.dist = state.fitRadius * 2.15 + 140;
      cam.wantDist = cam.dist;
      cam.yaw = 0.62;
      cam.pitch = 0.26;
      cam.vYaw = 0;
      cam.vPitch = 0;
      cam.fly = null;
      cam.tween = null;

      // 星：实例化四边形
      const n = state.nodes.length;
      const pos = new Float32Array(Math.max(1, n) * 4);
      const col = new Float32Array(Math.max(1, n) * 4);
      const meta = new Float32Array(Math.max(1, n) * 4);
      if (n > 0) {
        for (let i = 0; i < n; i += 1) {
          const node = state.nodes[i];
          pos[i * 4] = node.p[0];
          pos[i * 4 + 1] = node.p[1];
          pos[i * 4 + 2] = node.p[2];
          pos[i * 4 + 3] = node.radius;
          col[i * 4] = node.rgb[0];
          col[i * 4 + 1] = node.rgb[1];
          col[i * 4 + 2] = node.rgb[2];
          col[i * 4 + 3] = (i * 0.6180339887) % 1;
          meta[i * 4] = 1;
          meta[i * 4 + 1] = node.spread;
          meta[i * 4 + 2] = node.w;
          meta[i * 4 + 3] = 0;
        }
        gl.bindVertexArray(starVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, starPos);
        gl.bufferData(gl.ARRAY_BUFFER, pos, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(1, 1);
        gl.bindBuffer(gl.ARRAY_BUFFER, starCol);
        gl.bufferData(gl.ARRAY_BUFFER, col, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(2, 1);
        gl.bindBuffer(gl.ARRAY_BUFFER, starMeta);
        gl.bufferData(gl.ARRAY_BUFFER, meta, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(3, 1);
        gl.bindVertexArray(null);
      }
      state.background = { pos, col, meta };

      // 边：烘成微微弯曲的多段线（直边在 3D 里像蜘蛛网，弯一点才像神经）
      const SEG = 7;
      const curves = [];
      let seed = 91;
      const rnd = () => {
        seed = (seed * 22695477 + 1) >>> 0;
        return seed / 4294967296;
      };
      for (const edge of edges) {
        const a = state.byId.get(edge.a);
        const b = state.byId.get(edge.b);
        if (!a || !b) continue;
        const dx = b.p[0] - a.p[0];
        const dy = b.p[1] - a.p[1];
        const dz = b.p[2] - a.p[2];
        const len = Math.max(1, Math.hypot(dx, dy, dz));
        const ux = dx / len, uy = dy / len, uz = dz / len;
        const refy = Math.abs(uy) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        let px = uy * refy[2] - uz * refy[1];
        let py = uz * refy[0] - ux * refy[2];
        let pz = ux * refy[1] - uy * refy[0];
        const pl = Math.hypot(px, py, pz) || 1;
        px /= pl; py /= pl; pz /= pl;
        const bend = (rnd() - 0.5) * Math.min(len * 0.42, 70);
        const cx2 = (a.p[0] + b.p[0]) / 2 + px * bend;
        const cy2 = (a.p[1] + b.p[1]) / 2 + py * bend;
        const cz2 = (a.p[2] + b.p[2]) / 2 + pz * bend;
        curves.push([edge.a, edge.b, [cx2, cy2, cz2], Math.abs(edge.s ?? 0), Number(edge.s ?? 0), edge.kind ?? 'link']);
      }

      // 顶点流：每条边烘 SEG 段折线，两两成 LINE
      const edgePosArr = new Float32Array((edges.length * SEG * 2) * 3);
      const edgeTintArr = new Float32Array((edges.length * SEG * 2) * 4);
      let k = 0;
      for (const curve of curves) {
        const a = state.byId.get(curve[0]);
        const b = state.byId.get(curve[1]);
        const control = curve[2];
        const strength = curve[3];
        const s = curve[4];
        const kind = curve[5];
        const base = kind === 'skip' ? [0.58, 0.42, 1.0] : s >= 0 ? [0.34, 0.58, 1.0] : [1.0, 0.42, 0.44];
        const alpha = clamp(0.012 + strength * 0.10, 0.008, 0.13);
        for (let i = 0; i < SEG; i += 1) {
          const t0 = i / SEG;
          const t1 = (i + 1) / SEG;
          for (const t of [t0, t1]) {
            const it = 1 - t;
            edgePosArr[k * 3] = a.p[0] * it * it + control[0] * 2 * it * t + b.p[0] * t * t;
            edgePosArr[k * 3 + 1] = a.p[1] * it * it + control[1] * 2 * it * t + b.p[1] * t * t;
            edgePosArr[k * 3 + 2] = a.p[2] * it * it + control[2] * 2 * it * t + b.p[2] * t * t;
            const taper = Math.sin(Math.PI * t) * 0.55 + 0.45;
            edgeTintArr[k * 4] = base[0];
            edgeTintArr[k * 4 + 1] = base[1];
            edgeTintArr[k * 4 + 2] = base[2];
            edgeTintArr[k * 4 + 3] = alpha * taper;
            k += 1;
          }
        }

      }
      edgeVertexCount = k;
      gl.bindVertexArray(edgeVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, edgePos);
      gl.bufferData(gl.ARRAY_BUFFER, edgePosArr.subarray(0, k * 3), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, edgeTint);
      gl.bufferData(gl.ARRAY_BUFFER, edgeTintArr.subarray(0, k * 4), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);

      // 流光：只有够强的边才跑粒子，否则满地乱窜像故障
      const pulses = curves.filter((c) => c[3] > 0.18);
      pulseCount = pulses.length;
      if (pulseCount > 0) {
        const A = new Float32Array(pulseCount * 3);
        const B = new Float32Array(pulseCount * 3);
        const C = new Float32Array(pulseCount * 3);
        const M = new Float32Array(pulseCount * 4);
        pulses.forEach((curve, i) => {
          const a = state.byId.get(curve[0]);
          const b = state.byId.get(curve[1]);
          A[i * 3] = a.p[0]; A[i * 3 + 1] = a.p[1]; A[i * 3 + 2] = a.p[2];
          B[i * 3] = b.p[0]; B[i * 3 + 1] = b.p[1]; B[i * 3 + 2] = b.p[2];
          C[i * 3] = curve[2][0]; C[i * 3 + 1] = curve[2][1]; C[i * 3 + 2] = curve[2][2];
          M[i * 4] = 1.0 + curve[3] * 1.6;
          M[i * 4 + 1] = (i * 0.6180339887) % 1;
          M[i * 4 + 2] = curve[3];
          M[i * 4 + 3] = clamp(0.10 + curve[3] * 0.28, 0.07, 0.48);
        });
        gl.bindVertexArray(pulseVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, pulseA);
        gl.bufferData(gl.ARRAY_BUFFER, A, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, pulseB);
        gl.bufferData(gl.ARRAY_BUFFER, B, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, pulseC);
        gl.bufferData(gl.ARRAY_BUFFER, C, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, pulseMeta);
        gl.bufferData(gl.ARRAY_BUFFER, M, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
      }

      state.dirtyMeta = true;
      recomputeWeights();
      return state;
    }

    /** 时间轴：w(t) = w0 · (1 + age/τ)^-d，和 lib/graph.js 里那条一模一样。 */
    function weightAt(node, nowMs) {
      const ageDays = Math.max(0, (nowMs - node.t0) / 86400000);
      const tau = Math.max(0.05, state.decay.tau || 0.5);
      const d = state.decay.d || 0.5;
      return node.w0 * Math.pow(1 + ageDays / tau, -d);
    }

    let metaBuf = null;
    function recomputeWeights() {
      const n = state.nodes.length;
      if (!n) return;
      if (!state.background) return;
      if (!metaBuf || metaBuf.length !== n * 4) metaBuf = new Float32Array(n * 4);
      const now = state.timeCursor;
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        const node = state.nodes[i];
        node.w = weightAt(node, now);
        sum += node.w;
        const isSel = state.selected === node.id;
        const isPath = state.path.has(node.id);
        const dim = state.pathOrder.length > 1 && !isPath && !isSel;
        const ageDays = Math.max(0, (now - node.t0) / 86400000);
        const recency = clamp(1.06 - ageDays / 46, 0.56, 1.06);
        const alpha = dim ? 0.20 : recency * (0.82 + Math.min(0.16, node.w * 0.16));
        metaBuf[i * 4] = alpha;
        metaBuf[i * 4 + 1] = node.spread;
        metaBuf[i * 4 + 2] = node.w;
        metaBuf[i * 4 + 3] = (isSel ? 1 : 0) + (isPath ? 0.4 : 0);
        node.radius = (7.2 + clamp(node.w, 0.05, 1.6) * 15.4) * (node.jitter || 1);
      }
      state.meanW = sum / n;
      gl.bindBuffer(gl.ARRAY_BUFFER, starMeta);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, metaBuf);
      // 半径在 pos 缓冲里，权重变了要同步
      const posBuf = state.background.pos;
      for (let i = 0; i < n; i += 1) {
        posBuf[i * 4 + 3] = state.nodes[i].radius;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, starPos);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, posBuf);
      state.dirtyMeta = false;
    }

    /* ── 相机 ── */

    const viewMat = new Float32Array(16);
    const projMat = new Float32Array(16);
    const vpMat = new Float32Array(16);

    function cameraEye() {
      const cp = Math.cos(cam.pitch);
      return [
        cam.target[0] + cam.dist * cp * Math.cos(cam.yaw),
        cam.target[1] + cam.dist * Math.sin(cam.pitch),
        cam.target[2] + cam.dist * cp * Math.sin(cam.yaw),
      ];
    }

    function fastPick(x, y) {
      let best = null;
      let bestScore = Infinity;
      for (const s of state.screen) {
        if (!s.visible) continue;
        const dx = s.x - x;
        const dy = s.y - y;
        const dist = Math.hypot(dx, dy);
        const limit = Math.max(12, s.r + 8);
        if (dist > limit) continue;
        const score = dist / limit + s.depth * 0.00002;
        if (score < bestScore) {
          bestScore = score;
          best = s;
        }
      }
      return best;
    }

    /* ── 交互 ── */

    const drag = { active: false, button: 0, x: 0, y: 0, moved: 0 };
    let lastPointer = { x: 0, y: 0 };
    let pinch = null;

    function localPoint(event) {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    function onPointerDown(event) {
      if (event.button === 0) {
        const p = localPoint(event);
        drag.active = true;
        drag.button = 0;
        drag.x = p.x;
        drag.y = p.y;
        drag.moved = 0;
        cam.fly = null;
        cam.tween = null;
        canvas.setPointerCapture?.(event.pointerId);
      } else if (event.button === 1 || event.button === 2) {
        drag.active = true;
        drag.button = 1;
        const p = localPoint(event);
        drag.x = p.x;
        drag.y = p.y;
        drag.moved = 0;
      }
    }

    function panBy(dx, dy) {
      const eye = cameraEye();
      const fx0 = cam.target[0] - eye[0];
      const fy0 = cam.target[1] - eye[1];
      const fz0 = cam.target[2] - eye[2];
      const fl = Math.hypot(fx0, fy0, fz0) || 1;
      const fx = fx0 / fl;
      const fy = fy0 / fl;
      const fz = fz0 / fl;

      // right = normalize(cross(forward, worldUp))；forward 竖直向上时退化，直接给 (1,0,0)
      let rx = -fz;
      let ry = 0;
      let rz = fx;
      const rl = Math.hypot(rx, ry, rz);
      if (rl < 1e-4) {
        rx = 1;
        rz = 0;
      } else {
        rx /= rl;
        rz /= rl;
      }
      // up = cross(right, forward)
      const ux = ry * fz - rz * fy;
      const uy = rz * fx - rx * fz;
      const uz = rx * fy - ry * fx;

      const k = cam.dist * 0.0016;
      cam.target[0] += (-dx * rx + dy * ux) * k;
      cam.target[1] += (-dx * ry + dy * uy) * k;
      cam.target[2] += (-dx * rz + dy * uz) * k;
    }

    function onPointerMove(event) {
      const p = localPoint(event);
      lastPointer = p;
      if (!drag.active) {
        if (state.nodes.length) {
          const hit = fastPick(p.x, p.y);
          const id = hit ? hit.id : null;
          if (id !== state.hovered) {
            state.hovered = id;
            canvas.style.cursor = id ? 'pointer' : 'grab';
            if (opts.onHover) opts.onHover(id, hit ? { x: hit.x, y: hit.y } : null);
          }
        }
        return;
      }
      const dx = p.x - drag.x;
      const dy = p.y - drag.y;
      drag.moved += Math.abs(dx) + Math.abs(dy);
      if (drag.button === 0) {
        cam.yaw += dx * 0.0062;
        cam.pitch = clamp(cam.pitch + dy * 0.0052, -1.35, 1.35);
        cam.vYaw = dx * 0.0062;
        cam.vPitch = dy * 0.0052;
      } else {
        panBy(dx, dy);
      }
      drag.x = p.x;
      drag.y = p.y;
    }

    function onPointerUp(event) {
      if (!drag.active) return;
      const moved = drag.moved;
      const wasLeft = drag.button === 0;
      drag.active = false;
      canvas.releasePointerCapture?.(event.pointerId);
      if (wasLeft && moved < 6) {
        const p = localPoint(event);
        const hit = fastPick(p.x, p.y);
        select(hit ? hit.id : null, hit);
      }
    }

    function onWheel(event) {
      event.preventDefault();
      cam.fly = null;
      cam.wantDist = clamp(cam.wantDist * Math.exp(event.deltaY * 0.0011), 120, 3200);
    }

    function onDblClick(event) {
      const p = localPoint(event);
      const hit = fastPick(p.x, p.y);
      if (hit) flyTo(hit.id);
      else resetView();
    }

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    function select(id, hit) {
      state.selected = id;
      recomputeWeights();
      if (opts.onPick) opts.onPick(id, hit ? { x: hit.x, y: hit.y } : null);
    }

    function flyTo(id) {
      const node = state.byId.get(id);
      if (!node) return;
      cam.tween = {
        t: 0,
        from: {
          yaw: cam.yaw,
          pitch: cam.pitch,
          dist: cam.dist,
          target: cam.target.slice(),
        },
        to: {
          yaw: cam.yaw,
          pitch: clamp(cam.pitch, -0.9, 0.9),
          dist: Math.max(180, state.fitRadius * 0.55),
          target: node.p.slice(),
        },
        dur: 900,
      };
    }

    function resetView() {
      cam.tween = {
        t: 0,
        from: { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, target: cam.target.slice() },
        to: { yaw: 0.62, pitch: 0.26, dist: state.fitRadius * 2.15 + 140, target: [0, 0, 0] },
        dur: 700,
      };
      cam.wantDist = state.fitRadius * 2.15 + 140;
      cam.vYaw = 0;
      cam.vPitch = 0;
    }

    /* ── 尺寸 ── */

    let dpr = 1;
    let cw = 1;
    let ch = 1;
    let deviceW = 1;
    let deviceH = 1;

    function resize() {
      dpr = Math.min(2, global.devicePixelRatio || 1);
      cw = Math.max(1, canvas.clientWidth);
      ch = Math.max(1, canvas.clientHeight);
      deviceW = Math.max(1, Math.round(cw * dpr));
      deviceH = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== deviceW || canvas.height !== deviceH) {
        canvas.width = deviceW;
        canvas.height = deviceH;
      }
      destroyTarget(gl, scene); destroyTarget(gl, bloomA); destroyTarget(gl, bloomB);
      destroyTarget(gl, tmpA); destroyTarget(gl, tmpB);
      const half = Math.max(1, Math.round(deviceW / 2));
      const halfH = Math.max(1, Math.round(deviceH / 2));
      scene = target(gl, deviceW, deviceH, gl.LINEAR);
      bloomA = target(gl, half, halfH, gl.LINEAR);
      tmpA = target(gl, half, halfH, gl.LINEAR);
      const quarter = Math.max(1, Math.round(deviceW / 4));
      const quarterH = Math.max(1, Math.round(deviceH / 4));
      bloomB = target(gl, quarter, quarterH, gl.LINEAR);
      tmpB = target(gl, quarter, quarterH, gl.LINEAR);
    }

    const resizer = new ResizeObserver(() => resize());
    resizer.observe(canvas);
    resize();
    buildDust();
    buildNebula();

    /* ── 绘制 ── */

    function bindProgram(p, uniforms) {
      gl.useProgram(p.prog);
      for (const [name, value] of Object.entries(uniforms)) {
        const loc = p.u.get(name);
        if (!loc) continue;
        if (typeof value === 'number') gl.uniform1f(loc, value);
        else if (value.length === 2) gl.uniform2fv(loc, value);
        else if (value.length === 3) gl.uniform3fv(loc, value);
        else if (value.length === 4) gl.uniform4fv(loc, value);
        else if (value.length === 16) gl.uniformMatrix4fv(loc, false, value);
      }
    }

    let startTime = performance.now();

    function drawScene(time) {
      const eye = cameraEye();
      lookAt(viewMat, eye, cam.target, [0, 1, 0]);
      perspective(projMat, (52 * Math.PI) / 180, cw / Math.max(1, ch), 5, 9000);
      multiply(vpMat, projMat, viewMat);

      gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fbo);
      gl.viewport(0, 0, scene.width, scene.height);
      gl.clearColor(0.012, 0.017, 0.038, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);

      const res = [deviceW, deviceH];
      const pureFade = state.pure ? 0.45 : 1;

      // 星云
      gl.useProgram(programs.nebula.prog);
      gl.uniformMatrix4fv(programs.nebula.u.get('uVP'), false, vpMat);
      gl.uniform2fv(programs.nebula.u.get('uRes'), res);
      gl.uniform1f(programs.nebula.u.get('uTime'), time);
      gl.uniform1f(programs.nebula.u.get('uIntensity'), state.tune.nebula * pureFade);
      gl.bindVertexArray(nebVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, state.nebulaCount || 0);

      // 尘
      gl.useProgram(programs.dust.prog);
      gl.uniformMatrix4fv(programs.dust.u.get('uVP'), false, vpMat);
      gl.uniform1f(programs.dust.u.get('uTime'), time);
      gl.uniform1f(programs.dust.u.get('uScale'), state.fitRadius * 1.55);
      gl.uniform1f(programs.dust.u.get('uPixel'), dpr);
      gl.bindVertexArray(dustVao);
      gl.drawArrays(gl.POINTS, 0, DUST_COUNT);

      // 边
      if (edgeVertexCount > 0) {
        gl.useProgram(programs.edge.prog);
        gl.uniformMatrix4fv(programs.edge.u.get('uVP'), false, vpMat);
        gl.uniform2fv(programs.edge.u.get('uRes'), res);
        gl.uniform1f(programs.edge.u.get('uDepth'), 1 / (state.fitRadius * 3.4));
        gl.bindVertexArray(edgeVao);
        gl.drawArrays(gl.LINES, 0, edgeVertexCount);
      }

      // 流光
      if (pulseCount > 0) {
        gl.useProgram(programs.pulse.prog);
        gl.uniformMatrix4fv(programs.pulse.u.get('uVP'), false, vpMat);
        gl.uniform1f(programs.pulse.u.get('uTime'), time);
        gl.uniform1f(programs.pulse.u.get('uPixel'), dpr);
        gl.bindVertexArray(pulseVao);
        gl.drawArrays(gl.POINTS, 0, pulseCount);
      }

      // 星
      if (state.nodes.length > 0) {
        gl.useProgram(programs.star.prog);
        gl.uniformMatrix4fv(programs.star.u.get('uVP'), false, vpMat);
        gl.uniform2fv(programs.star.u.get('uRes'), res);
        gl.uniform1f(programs.star.u.get('uTime'), time);
        gl.uniform1f(programs.star.u.get('uPixel'), dpr);
        gl.uniform1f(programs.star.u.get('uDepth'), 1 / (state.fitRadius * 3.4));
        gl.bindVertexArray(starVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, state.nodes.length);
      }

      gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    function postProcess(time) {
      // 亮部下采样
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
      gl.viewport(0, 0, bloomA.width, bloomA.height);
      gl.disable(gl.BLEND);
      gl.useProgram(programs.down.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, scene.tex);
      gl.uniform1i(programs.down.u.get('uTex'), 0);
      gl.uniform2fv(programs.down.u.get('uTexel'), [1 / scene.width, 1 / scene.height]);
      gl.uniform1f(programs.down.u.get('uThreshold'), state.tune.threshold);
      gl.bindVertexArray(quadVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // 半分辨率两趟高斯
      blurPass(bloomA, tmpA, [1 / bloomA.width, 0]);
      blurPass(tmpA, bloomA, [0, 1 / bloomA.height]);

      // 四分之一分辨率
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomB.fbo);
      gl.viewport(0, 0, bloomB.width, bloomB.height);
      gl.useProgram(programs.down.prog);
      gl.bindTexture(gl.TEXTURE_2D, bloomA.tex);
      gl.uniform1i(programs.down.u.get('uTex'), 0);
      gl.uniform2fv(programs.down.u.get('uTexel'), [1 / bloomA.width, 1 / bloomA.height]);
      gl.uniform1f(programs.down.u.get('uThreshold'), 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      blurPass(bloomB, tmpB, [1 / bloomB.width, 0]);
      blurPass(tmpB, bloomB, [0, 1 / bloomB.height]);

      // 合成
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, deviceW, deviceH);
      gl.useProgram(programs.composite.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, scene.tex);
      gl.uniform1i(programs.composite.u.get('uScene'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, bloomA.tex);
      gl.uniform1i(programs.composite.u.get('uBloomA'), 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, bloomB.tex);
      gl.uniform1i(programs.composite.u.get('uBloomB'), 2);
      gl.uniform2fv(programs.composite.u.get('uRes'), [deviceW, deviceH]);
      gl.uniform1f(programs.composite.u.get('uTime'), time);
      gl.uniform1f(programs.composite.u.get('uExposure'), state.tune.exposure * (state.pure ? 0.92 : 1));
      gl.uniform1f(programs.composite.u.get('uBloomAmp'), state.tune.bloomAmp * (state.pure ? 0.72 : 1));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
    }

    function blurPass(from, to, dir) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
      gl.viewport(0, 0, to.width, to.height);
      gl.useProgram(programs.blur.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, from.tex);
      gl.uniform1i(programs.blur.u.get('uTex'), 0);
      gl.uniform2fv(programs.blur.u.get('uDir'), dir);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    /* ── 屏幕坐标表（labels / 拾取共用） ── */

    function updateScreen() {
      state.screen.length = 0;
      const n = state.nodes.length;
      for (let i = 0; i < n; i += 1) {
        const node = state.nodes[i];
        const p = node.p;
        const cx = vpMat[0] * p[0] + vpMat[4] * p[1] + vpMat[8] * p[2] + vpMat[12];
        const cy = vpMat[1] * p[0] + vpMat[5] * p[1] + vpMat[9] * p[2] + vpMat[13];
        const cz = vpMat[2] * p[0] + vpMat[6] * p[1] + vpMat[10] * p[2] + vpMat[14];
        const cwc = vpMat[3] * p[0] + vpMat[7] * p[1] + vpMat[11] * p[2] + vpMat[15];
        const behind = cwc <= 1;
        const inv = behind ? 1 : 1 / cwc;
        const sx = (cx * inv * 0.5 + 0.5) * cw;
        const sy = (1 - (cy * inv * 0.5 + 0.5)) * ch;
        const persp = behind ? 0 : clamp(820 / Math.max(60, cwc), 0.35, 2.6);
        const visible = !behind && sx > -120 && sx < cw + 120 && sy > -120 && sy < ch + 120;
        state.screen.push({
          id: node.id,
          node,
          x: sx,
          y: sy,
          k: persp,
          depth: cwc,
          r: node.radius * persp,
          visible,
        });
      }
    }

    /* ── 主循环 ── */

    let last = performance.now();
    let simTime = 0;

    function frame(now) {
      if (!state.running) return;
      const dt = Math.min(64, now - last);
      last = now;
      simTime = (now - startTime) / 1000;

      // 相机缓动
      if (cam.tween) {
        cam.tween.t += dt;
        const k = clamp(cam.tween.t / cam.tween.dur, 0, 1);
        const e = easeInOut(k);
        cam.yaw = lerp(cam.tween.from.yaw, cam.tween.to.yaw, e);
        cam.pitch = lerp(cam.tween.from.pitch, cam.tween.to.pitch, e);
        cam.dist = lerp(cam.tween.from.dist, cam.tween.to.dist, e);
        cam.target[0] = lerp(cam.tween.from.target[0], cam.tween.to.target[0], e);
        cam.target[1] = lerp(cam.tween.from.target[1], cam.tween.to.target[1], e);
        cam.target[2] = lerp(cam.tween.from.target[2], cam.tween.to.target[2], e);
        if (k >= 1) {
          cam.wantDist = cam.dist;
          cam.tween = null;
        }
      } else {
        if (!drag.active && (Math.abs(cam.vYaw) > 0.00002 || Math.abs(cam.vPitch) > 0.00002)) {
          cam.yaw += cam.vYaw;
          cam.pitch = clamp(cam.pitch + cam.vPitch, -1.35, 1.35);
          cam.vYaw *= 0.93;
          cam.vPitch *= 0.93;
        }
        if (cam.auto) cam.yaw += dt * 0.00012;
        cam.dist += (cam.wantDist - cam.dist) * Math.min(1, dt * 0.012);
      }

      if (state.dirtyMeta) recomputeWeights();

      drawScene(simTime);
      postProcess(simTime);
      updateScreen();

      state.frames += 1;
      if (now - state.lastFpsAt > 500) {
        state.fps = Math.round((state.frames * 1000) / (now - state.lastFpsAt));
        state.frames = 0;
        state.lastFpsAt = now;
      }
      if (opts.onFrame) {
        opts.onFrame({
          screen: state.screen,
          width: cw,
          height: ch,
          time: simTime,
          fps: state.fps,
          selected: state.selected,
          hovered: state.hovered,
        });
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);

    /* ── 对外 API ── */

    return {
      version: VERSION,
      setData,
      setTime(ms) {
        state.timeCursor = Number(ms) || Date.now();
        state.dirtyMeta = true;
      },
      setFocus(id) {
        state.selected = id || null;
        state.dirtyMeta = true;
      },
      setPath(ids) {
        state.pathOrder = Array.isArray(ids) ? ids.slice() : [];
        state.path = new Set(state.pathOrder);
        state.dirtyMeta = true;
      },
      setPure(v) {
        state.pure = Boolean(v);
      },
      setAuto(v) {
        cam.auto = Boolean(v);
      },
      /** 视觉参数微调（深空这层靠肉眼调，留个不用重开页面的旋钮） */
      tune(patch) {
        Object.assign(state.tune, patch || {});
        return { ...state.tune };
      },
      flyTo,
      resetView,
      select,
      project(id) {
        const row = state.screen.find((s) => s.id === id);
        return row ? { x: row.x, y: row.y, k: row.k, visible: row.visible } : null;
      },
      stats() {
        return {
          fps: state.fps,
          stars: state.nodes.length,
          edges: edgeVertexCount / 2,
          pulses: pulseCount,
          dust: DUST_COUNT,
          fitRadius: Math.round(state.fitRadius),
          gl: gl.getParameter(gl.VERSION),
        };
      },
      paused(v) {
        state.running = !v;
        if (!v) requestAnimationFrame(frame);
      },
      dispose() {
        state.running = false;
        resizer.disconnect();
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('pointercancel', onPointerUp);
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('dblclick', onDblClick);
        destroyTarget(gl, scene); destroyTarget(gl, bloomA); destroyTarget(gl, bloomB);
        destroyTarget(gl, tmpA); destroyTarget(gl, tmpB);
      },
    };
  }

  global.StarMapGalaxy = { create, version: VERSION };
})(typeof window !== 'undefined' ? window : globalThis);
