/**
 * dsh-starmap · 意识海页面应用层（浏览器侧，vanilla JS）
 *
 * 这里只管三件事：
 *   1. 从路由/内联数据拿到一份星图，喂给 StarMapGalaxy 引擎
 *   2. 把引擎每帧算好的屏幕坐标画成标签、光环、路径（叠在 GL 画布上一层 2D 画布）
 *   3. HUD 的交互：视图切换、时间轴、信息卡、纯净模式、存图
 *
 * 为什么标签不用 DOM：600 颗星逐个改 transform 会让合成器排队，
 * 而标签本身是「跟着星星走的一次性文字」，2D 画布画完就丢，更便宜也更好做碰撞规避。
 */
(function () {
  'use strict';

  var BOOT = window.__STARMAP_BOOT__ || {};
  window.addEventListener('error', function (event) {
    window.__starmapError = String((event && event.message) || 'unknown error');
  });
  var $ = function (id) {
    return document.getElementById(id);
  };
  var clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  var state = {
    live: BOOT.live || null,
    view: BOOT.view || 'global',
    context: BOOT.context || {},
    defaultContext: BOOT.context || {},
    catalog: null,
    importing: false,
    data: BOOT.data || null,
    engine: null,
    byId: Object.create(null),
    adjacency: Object.create(null),
    selected: null,
    hovered: null,
    firstPick: null,
    path: [],
    nowMs: Date.now(),
    span: { min: Date.now() - 86400000 * 30, max: Date.now() },
    pure: false,
    labels: true,
    auto: false,
    width: 1,
    height: 1,
    dpr: 1,
    fps: 0,
    frameTick: 0,
    labelCache: new Map()
  };

  /* ── 颜色与文字 ─────────────────────────────────────────────── */

  function tone(v) {
    var t = clamp(Number(v) || 0, -1, 1);
    var stops = [
      [-1, 34, 86, 255],
      [-0.45, 78, 176, 255],
      [0, 178, 196, 255],
      [0.45, 255, 186, 104],
      [1, 255, 116, 78]
    ];
    for (var i = 1; i < stops.length; i += 1) {
      var b = stops[i];
      if (t <= b[0] || i === stops.length - 1) {
        var a = stops[i - 1];
        var k = clamp((t - a[0]) / (b[0] - a[0] || 1), 0, 1);
        return [
          Math.round(a[1] + (b[1] - a[1]) * k),
          Math.round(a[2] + (b[2] - a[2]) * k),
          Math.round(a[3] + (b[3] - a[3]) * k)
        ];
      }
    }
    return [178, 196, 255];
  }

  function weatherOf(mood) {
    var v = (mood && mood[0]) || 0;
    var a = (mood && mood[1]) || 0;
    if (v < -0.12 && a > 0.25) return { kind: 'rain', label: '细雨', sub: '压抑又紧绷' };
    if (v > 0.12 && a > 0.25) return { kind: 'rise', label: '上浮', sub: '兴奋、想动' };
    if (v < -0.12) return { kind: 'sink', label: '缓沉', sub: '低落、安静' };
    if (v > 0.12) return { kind: 'bloom', label: '微光', sub: '松弛的愉快' };
    return { kind: 'orbit', label: '漂浮', sub: '没什么波动' };
  }

  function fogOf(node) {
    if ((node.recalls || 0) > 0) return 0;
    return 0.5 + 0.25 * (1 - Math.min(1, node.w || 0));
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function num(v, digits) {
    var n = Number(v) || 0;
    return n.toFixed(digits == null ? 2 : digits);
  }

  function pad(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function fmtDate(ms) {
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function shortDate(ms) {
    var d = new Date(ms);
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /* ── 画布 ───────────────────────────────────────────────────── */

  var glCanvas = $('gl');
  var fx = $('fx');
  var ctx = fx.getContext('2d');

  function resizeFx() {
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    state.dpr = dpr;
    var w = Math.max(1, window.innerWidth);
    var h = Math.max(1, window.innerHeight);
    state.width = w;
    state.height = h;
    if (fx.width !== Math.round(w * dpr) || fx.height !== Math.round(h * dpr)) {
      fx.width = Math.round(w * dpr);
      fx.height = Math.round(h * dpr);
    }
    fx.style.width = w + 'px';
    fx.style.height = h + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', resizeFx);
  resizeFx();

  /* ── 图数据 ─────────────────────────────────────────────────── */

  function indexGraph() {
    state.byId = Object.create(null);
    state.adjacency = Object.create(null);
    var nodes = (state.data && state.data.nodes) || [];
    for (var i = 0; i < nodes.length; i += 1) {
      state.byId[nodes[i].id] = nodes[i];
      state.adjacency[nodes[i].id] = [];
    }
    var edges = (state.data && state.data.edges) || [];
    for (var j = 0; j < edges.length; j += 1) {
      var e = edges[j];
      if (!state.adjacency[e.a] || !state.adjacency[e.b]) continue;
      state.adjacency[e.a].push({ id: e.b, s: e.s, kind: e.kind });
      state.adjacency[e.b].push({ id: e.a, s: e.s, kind: e.kind });
    }
  }

  function spanOf() {
    var nodes = (state.data && state.data.nodes) || [];
    var min = Infinity;
    for (var i = 0; i < nodes.length; i += 1) {
      var t = Number(nodes[i].t0) || 0;
      if (t > 0 && t < min) min = t;
    }
    if (!isFinite(min)) min = Date.now() - 86400000 * 7;
    state.span = { min: min, max: Date.now() };
  }

  /* ── 最短路径（BFS，边的强度做次级排序） ────────────────────── */

  function selectPath(fromId, toId) {
    if (!fromId || !toId) return [];
    if (fromId === toId) return [fromId];
    var prev = Object.create(null);
    var seen = Object.create(null);
    seen[fromId] = true;
    var queue = [fromId];
    for (var i = 0; i < queue.length; i += 1) {
      var cur = queue[i];
      if (cur === toId) break;
      var next = state.adjacency[cur] || [];
      next = next.slice().sort(function (a, b) {
        return Math.abs(b.s || 0) - Math.abs(a.s || 0);
      });
      for (var k = 0; k < next.length; k += 1) {
        var id = next[k].id;
        if (seen[id]) continue;
        seen[id] = true;
        prev[id] = cur;
        queue.push(id);
      }
    }
    if (!seen[toId]) return [toId];
    var out = [toId];
    var walk = toId;
    while (walk !== fromId && prev[walk]) {
      walk = prev[walk];
      out.push(walk);
    }
    return out.reverse();
  }

  /* ── HUD ───────────────────────────────────────────────────── */

  function renderStats() {
    var d = state.data;
    if (!d) return;
    var clusters = (d.clusters || []).length;
    var engineStats = state.engine && state.engine.stats ? state.engine.stats() : null;
    var parts = [
      '<b>' + (d.stats && d.stats.nodes ? d.stats.nodes : (d.nodes || []).length) + '</b> 事件',
      '<b>' + (d.stats && d.stats.edges ? d.stats.edges : (d.edges || []).length) + '</b> 关联',
      '<b>' + clusters + '</b> 簇'
    ];
    if (engineStats) parts.push('<span class="fps">' + engineStats.dust + ' 粒子 · ' + engineStats.fps + ' fps</span>');
    $('stats').innerHTML = parts.join('<i>·</i>');
  }

  function renderMood() {
    var mood = (state.data && state.data.stats && state.data.stats.mood) || [0, 0, 0, 0];
    var weather = weatherOf(mood);
    var rgb = tone(mood[0]);
    $('moodLabel').textContent = weather.label;
    $('moodSub').textContent = weather.sub + ' · 效价 ' + num(mood[0], 2);
    $('mood').style.setProperty('--mood-rgb', rgb[0] + ',' + rgb[1] + ',' + rgb[2]);

    var c = $('compass');
    if (!c) return;
    var g = c.getContext('2d');
    var w = c.width;
    var h = c.height;
    g.clearRect(0, 0, w, h);
    g.strokeStyle = 'rgba(150,180,240,0.28)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(w / 2, 4);
    g.lineTo(w / 2, h - 4);
    g.moveTo(4, h / 2);
    g.lineTo(w - 4, h / 2);
    g.stroke();
    g.strokeStyle = 'rgba(150,180,240,0.14)';
    g.beginPath();
    g.arc(w / 2, h / 2, w / 2 - 6, 0, Math.PI * 2);
    g.stroke();
    var v = clamp(mood[0] || 0, -1, 1);
    var a = clamp(mood[1] || 0, -1, 1);
    var px = w / 2 + v * (w / 2 - 8);
    var py = h / 2 - a * (h / 2 - 8);
    var grad = g.createRadialGradient(px, py, 0, px, py, 9);
    grad.addColorStop(0, 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')');
    grad.addColorStop(1, 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',0)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(px, py, 9, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#fff';
    g.beginPath();
    g.arc(px, py, 1.8, 0, Math.PI * 2);
    g.fill();
  }

  function drawCurve(node) {
    var decay = (state.data && state.data.stats && state.data.stats.decay) || { d: 0.5, tau: 0.5 };
    var t0 = Number(node.t0) || Date.now();
    var w0 = Number(node.w0 != null ? node.w0 : node.w) || 1;
    var days = 30;
    var points = [];
    var peak = 0.0001;
    for (var i = 0; i <= 48; i += 1) {
      var ageDays = Math.max(0, (Date.now() - t0) / 86400000) + (i / 48) * days;
      var w = w0 * Math.pow(1 + ageDays / Math.max(0.05, decay.tau), -decay.d);
      peak = Math.max(peak, w);
      points.push(w);
    }
    var W = 244;
    var H = 46;
    var path = '';
    var area = '';
    for (var j = 0; j < points.length; j += 1) {
      var x = (j / (points.length - 1)) * W;
      var y = H - (points[j] / peak) * (H - 6) - 3;
      path += (j === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      area += (j === 0 ? 'M0 ' + H + ' L' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1) + ' ';
    }
    area += 'L' + W + ' ' + H + ' Z';
    var rgb = tone(node.glow ? node.glow[0] : 0);
    var stroke = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
    var nowX = ((Date.now() - t0) / 86400000) / days;
    nowX = clamp(nowX, 0, 1) * W;
    return (
      '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" class="curve-svg">' +
      '<defs><linearGradient id="cg" x1="0" x2="0" y1="0" y2="1">' +
      '<stop offset="0" stop-color="' + stroke + '" stop-opacity="0.32"/>' +
      '<stop offset="1" stop-color="' + stroke + '" stop-opacity="0"/>' +
      '</linearGradient></defs>' +
      '<path d="' + area + '" fill="url(#cg)"/>' +
      '<path d="' + path + '" fill="none" stroke="' + stroke + '" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<line x1="' + nowX.toFixed(1) + '" x2="' + nowX.toFixed(1) + '" y1="0" y2="' + H + '" stroke="rgba(220,232,255,0.55)" stroke-dasharray="2 3"/>' +
      '</svg>' +
      '<div class="curve-note">w(t) 幂律衰减 · 虚线 = 现在 · 右边到 +30 天</div>'
    );
  }

  function renderPanel() {
    var card = $('card');
    var node = state.selected ? state.byId[state.selected] : null;
    if (!node) {
      card.classList.remove('on');
      return;
    }
    card.classList.add('on');
    var rgb = tone(node.glow ? node.glow[0] : 0);
    card.style.setProperty('--node-rgb', rgb[0] + ',' + rgb[1] + ',' + rgb[2]);
    $('cardKicker').textContent = (node.level === 'perm' ? '永久' : node.level === 'long' ? '长期' : '短期') + ' · 簇 ' + node.cluster;
    $('cardText').textContent = node.text || '(空事件)';
    var rows = [
      ['权重', num(node.w, 2) + ' / w₀ ' + num(node.w0 != null ? node.w0 : node.w, 2)],
      ['效价', num(node.glow ? node.glow[0] : 0, 2) + ' · 唤醒 ' + num(node.glow ? node.glow[1] : 0, 2)],
      ['被想起', (node.recalls || 0) + ' 次 · 模糊度 ' + num(node.spread, 2)],
      ['时间', fmtDate(Number(node.t0) || Date.now())]
    ];
    var kv = '';
    for (var i = 0; i < rows.length; i += 1) {
      kv += '<div class="kv-row"><span>' + rows[i][0] + '</span><b>' + esc(rows[i][1]) + '</b></div>';
    }
    var fog = fogOf(node);
    if (fog > 0) kv += '<div class="kv-row warn"><span>灰雾</span><b>从没被真实想起过</b></div>';
    $('cardKv').innerHTML = kv;
    $('cardCurve').innerHTML = drawCurve(node);

    var pathIds = state.path;
    var chips = '';
    if (pathIds.length > 1) {
      chips += '<div class="path-title">路径 · ' + (pathIds.length - 1) + ' 跳</div><div class="chips">';
      for (var j = 0; j < pathIds.length; j += 1) {
        var pn = state.byId[pathIds[j]];
        var label = pn ? String(pn.text || pn.id).slice(0, 10) : pathIds[j];
        chips += '<span class="chip">' + esc(label) + '</span>';
      }
      chips += '</div>';
    } else {
      chips = '<div class="path-title dim">再点一颗星，看它们之间的最短路径</div>';
    }
    $('cardPath').innerHTML = chips;
  }

  function renderTimeline() {
    var slider = $('tlRange');
    var label = $('tlDate');
    if (!slider) return;
    var v = Number(slider.value) / 1000;
    var t = state.span.min + (state.span.max - state.span.min) * v;
    state.nowMs = t;
    label.textContent = t >= state.span.max - 60000 ? '现在' : shortDate(t);
    if (state.engine) state.engine.setTime(t);
  }

  function fireBanner(text) {
    var el = $('banner');
    if (!el) return;
    el.textContent = text;
    el.classList.add('on');
    clearTimeout(fireBanner.timer);
    fireBanner.timer = setTimeout(function () {
      el.classList.remove('on');
    }, 2600);
  }

  function replayLastRecall() {
    var recall = state.data && state.data.lastRecall;
    if (!recall || !recall.hits || !recall.hits.length) {
      fireBanner('这张图里还没有召回记录');
      return;
    }
    fireBanner('上次想起：' + (recall.query || '(无 cue)'));
    recall.hits.forEach(function (id, i) {
      setTimeout(function () {
        var row = state.engine ? state.engine.project(id) : null;
        if (row && row.visible) state.engine.flyTo(id);
      }, 320 * i);
    });
  }

  /* ── 每帧：标签 / 光环 / 路径 ───────────────────────────────── */

  function labelWidth(text, font) {
    var key = font + '|' + text;
    var hit = state.labelCache.get(key);
    if (hit != null) return hit;
    ctx.font = '500 12px "Segoe UI", ui-sans-serif, "Microsoft YaHei", system-ui, sans-serif';
    var w = ctx.measureText(text).width;
    state.labelCache.set(key, w);
    return w;
  }

  function drawClusterLabels(frame, boxes) {
    var clusters = (state.data && state.data.clusters) || [];
    if (!clusters.length) return;
    if (frame.screen.length === 0) return;
    var zoom = state.engine && state.engine.stats ? state.engine.stats().fitRadius : 300;
    var acc = Object.create(null);
    for (var i = 0; i < frame.screen.length; i += 1) {
      var s = frame.screen[i];
      if (!s.visible) continue;
      var node = s.node;
      if (node.cluster == null) continue;
      var a = acc[node.cluster];
      if (!a) acc[node.cluster] = a = { x: 0, y: 0, n: 0, w: 0 };
      a.x += s.x;
      a.y += s.y;
      a.n += 1;
      a.w += node.w || 0;
    }
    var rows = Object.keys(acc)
      .map(function (key) {
        var a = acc[key];
        return { id: Number(key), x: a.x / a.n, y: a.y / a.n, n: a.n, w: a.w };
      })
      .filter(function (r) {
        return r.n >= 2 && r.w > 0.05;
      })
      .sort(function (a, b) {
        return b.w - a.w;
      })
      .slice(0, 12);

    for (var j = 0; j < rows.length; j += 1) {
      var row = rows[j];
      var info = null;
      for (var k = 0; k < clusters.length; k += 1) {
        if (clusters[k].id === row.id) {
          info = clusters[k];
          break;
        }
      }
      if (!info) continue;
      var text = info.label;
      ctx.font = '600 11.5px "Segoe UI", ui-sans-serif, "Microsoft YaHei", system-ui, sans-serif';
      var w = ctx.measureText(text).width;
      var x = row.x - w / 2;
      var y = row.y - 26;
      if (x < 8 || x + w > state.width - 8) continue;
      var box = { x: x - 4, y: y - 12, w: w + 8, h: 18 };
      var hit = false;
      for (var b = 0; b < boxes.length; b += 1) {
        var other = boxes[b];
        if (box.x < other.x + other.w && box.x + box.w > other.x && box.y < other.y + other.h && box.y + box.h > other.y) {
          hit = true;
          break;
        }
      }
      if (hit) continue;
      boxes.push(box);
      ctx.fillStyle = 'rgba(150,180,240,0.30)';
      ctx.fillText(text, x, y);
      ctx.strokeStyle = 'rgba(120,160,240,0.16)';
      ctx.beginPath();
      ctx.moveTo(row.x, y + 4);
      ctx.lineTo(row.x, row.y - 6);
      ctx.stroke();
    }
  }

  function drawFx(frame) {
    ctx.clearRect(0, 0, state.width, state.height);
    var boxes = [];
    var byRow = Object.create(null);
    for (var i = 0; i < frame.screen.length; i += 1) byRow[frame.screen[i].id] = frame.screen[i];

    // 路径
    if (state.path.length > 1) {
      ctx.save();
      ctx.lineWidth = 1.3;
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = 'rgba(255,206,140,0.55)';
      ctx.shadowColor = 'rgba(255,180,90,0.55)';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      var started = false;
      for (var p = 0; p < state.path.length; p += 1) {
        var row = byRow[state.path[p]];
        if (!row) continue;
        if (!started) {
          ctx.moveTo(row.x, row.y);
          started = true;
        } else {
          ctx.lineTo(row.x, row.y);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // 选中 / 悬停光环
    var focusId = state.selected || state.hovered;
    if (focusId && byRow[focusId]) {
      var fr = byRow[focusId];
      var rgb = tone(fr.node.glow ? fr.node.glow[0] : 0);
      var pulse = 1 + 0.08 * Math.sin(frame.time * 3);
      ctx.save();
      ctx.strokeStyle = 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(fr.x, fr.y, Math.max(9, fr.r * 3.4) * pulse, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',0.22)';
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(fr.x, fr.y, Math.max(9, fr.r * 3.4) * pulse, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // 标签
    if (state.labels) {
      var rows = frame.screen
        .filter(function (s) {
          return s.visible && (s.node.w || 0) > 0.11;
        })
        .map(function (s) {
          var id = s.id;
          var bonus = id === state.selected ? 1000 : state.path.indexOf(id) >= 0 ? 500 : 0;
          return { s: s, score: bonus + (s.node.w || 0) * 100 + s.k * 12 };
        })
        .sort(function (a, b) {
          return b.score - a.score;
        });

      var maxLabels = frame.screen.length > 260 ? 18 : frame.screen.length > 120 ? 24 : 34;
      var drawn = 0;
      var placed = Object.create(null);
      for (var r = 0; r < rows.length && drawn < maxLabels; r += 1) {
        var item = rows[r];
        var s = item.s;
        var node = s.node;
        var text = String(node.text || node.id).replace(/\s+/g, ' ').slice(0, 18);
        if (item.s.id !== state.selected && item.s.id !== state.hovered && text.length > 13) {
          text = text.slice(0, 13) + '…';
        }
        var isFocus = item.s.id === state.selected || item.s.id === state.hovered;
        ctx.font = (isFocus ? '600 12.5px' : '500 12px') + ' "Segoe UI", ui-sans-serif, "Microsoft YaHei", system-ui, sans-serif';
        var w = labelWidth(text, ctx.font);
        var x = s.x + Math.max(6, s.r * 0.8) + 5;
        var y = s.y + 4;
        if (x + w > state.width - 8) x = s.x - Math.max(6, s.r * 0.8) - 5 - w;
        if (y < 14 || y > state.height - 8) continue;
        var box = { x: x - 3, y: y - 11, w: w + 6, h: 15 };
        var collide = false;
        for (var bi = 0; bi < boxes.length; bi += 1) {
          var o = boxes[bi];
          if (box.x < o.x + o.w && box.x + box.w > o.x && box.y < o.y + o.h && box.y + box.h > o.y) {
            collide = true;
            break;
          }
        }
        if (collide && !isFocus) continue;
        // 光有包围盒避让不够：密集区会排成一列文字墙。
        // 按屏幕格子发名额，一格最多一条标签，宁可少画也不要文字糊成一片。
        if (!isFocus) {
          var cell = Math.floor(s.x / 78) + ':' + Math.floor(s.y / 62);
          if (placed[cell]) continue;
          placed[cell] = 1;
        }
        boxes.push(box);
        var alpha = isFocus ? 1 : clamp(0.20 + s.k * 0.20 + (node.w || 0) * 0.16, 0.18, 0.72);
        ctx.fillStyle = isFocus ? 'rgba(255,244,220,0.96)' : 'rgba(214,226,255,' + alpha.toFixed(2) + ')';
        ctx.shadowColor = 'rgba(3,7,18,0.85)';
        ctx.shadowBlur = 5;
        ctx.fillText(text, x, y);
        ctx.shadowBlur = 0;
        drawn += 1;
      }
      drawClusterLabels(frame, boxes);
    }

    var fpsEl = $('fps');
    if (fpsEl) fpsEl.textContent = frame.fps + ' fps';
  }

  /* ── 引擎 ───────────────────────────────────────────────────── */

  function bootEngine() {
    if (state.engine && state.engine.dispose) state.engine.dispose();
    state.engine = null;
    var engine = window.StarMapGalaxy && window.StarMapGalaxy.create ? window.StarMapGalaxy.create(glCanvas, {
      onFrame: function (frame) {
        state.fps = frame.fps;
        state.frameTick += 1;
        if (state.frameTick % 2 === 0) drawFx(frame);
        if (state.frameTick % 40 === 0) renderStats();
      },
      onPick: function (id) {
        handlePick(id);
      },
      onHover: function (id) {
        state.hovered = id;
      }
    }) : null;

    if (!engine || engine.error) {
      var boot = $('boot');
      if (boot) {
        boot.classList.add('fail');
        boot.innerHTML = '<div class="boot-txt">这台浏览器没能开 WebGL2，意识海画不出来<br><span>换 Edge/Chrome 新版本再试</span></div>';
      }
      return;
    }
    state.engine = engine;
    engine.setData(state.data);
    engine.setTime(state.nowMs);
    // 按规模调曝光/泛光：小图要亮、大图要留住细节（不然 600 颗星的中心会烧成一块白）
    if (typeof engine.tune === 'function') {
      var count = (state.data && state.data.nodes ? state.data.nodes.length : 0);
      if (count > 400) engine.tune({ exposure: 0.96, bloomAmp: 0.66, threshold: 0.40, nebula: 0.44 });
      else if (count > 120) engine.tune({ exposure: 1.04, bloomAmp: 0.78, threshold: 0.34, nebula: 0.46 });
      else engine.tune({ exposure: 1.12, bloomAmp: 0.92, threshold: 0.28, nebula: 0.50 });
    }
    setTimeout(function () {
      // 不要淡出：那层固定定位的遮罩一旦走 opacity 过渡，某些合成器会留下
      // 一张「幽灵状态条」的旧快照压在标题上。引擎已经在画第一帧了，直接摘节点最干净。
      var boot = $('boot');
      if (boot && boot.parentNode) boot.parentNode.removeChild(boot);
    }, 200);
  }

  function handlePick(id) {
    if (!id) {
      state.selected = null;
      state.firstPick = null;
      state.path = [];
      if (state.engine) state.engine.setPath([]);
      renderPanel();
      return;
    }
    if (state.firstPick && state.firstPick !== id) {
      var path = selectPath(state.firstPick, id);
      state.path = path;
      if (state.engine) state.engine.setPath(path);
      fireBanner('路径 ' + (path.length - 1) + ' 跳');
    } else {
      state.path = [];
      if (state.engine) state.engine.setPath([]);
    }
    state.firstPick = id;
    state.selected = id;
    if (state.engine) state.engine.setFocus(id);
    renderPanel();
  }

  /* ── 目录：工作区 / 会话（像文件管理器一样按路径找）──────────── */

  function pathKey(value) {
    return String(value || '')
      .replace(/\//g, '\\')
      .replace(/\\+$/g, '')
      .toLowerCase();
  }

  function catalogUrl() {
    if (!state.live) return '';
    return state.live.catalog || state.live.api.replace(/\/view.*$/, '/catalog');
  }

  function importUrl() {
    if (!state.live) return '';
    return state.live.importApi || state.live.api.replace(/\/view.*$/, '/import');
  }

  function workspaceOf(path) {
    if (!state.catalog || !path) return null;
    var want = pathKey(path);
    var list = state.catalog.workspaces || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].path && pathKey(list[i].path) === want) return list[i];
    }
    return null;
  }

  function sessionOf(id) {
    if (!state.catalog || !id) return null;
    var list = state.catalog.workspaces || [];
    for (var i = 0; i < list.length; i += 1) {
      var rows = list[i].sessions || [];
      for (var j = 0; j < rows.length; j += 1) {
        if (rows[j].id === id) return rows[j];
      }
    }
    return null;
  }

  function addOption(select, value, label, title) {
    var option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    if (title) option.title = title;
    select.appendChild(option);
    return option;
  }

  function driveOf(path) {
    var hit = String(path || '').match(/^([a-zA-Z]:)/);
    return hit ? hit[1].toUpperCase() : '';
  }

  function currentWorkspacePath() {
    var select = $('wsSelect');
    if (select && select.value) return select.value;
    if (state.context && state.context.cwd) return state.context.cwd;
    var row = sessionOf(state.context && state.context.sessionId);
    return row ? row.cwd : '';
  }

  function renderPicker() {
    var picker = $('picker');
    if (!picker || !state.live) return;
    picker.hidden = false;

    var wsSelect = $('wsSelect');
    var sessSelect = $('sessSelect');
    if (!wsSelect || !sessSelect) return;

    var wantedPath = state.view === 'global' ? '' : currentWorkspacePath();
    var wantedRow = workspaceOf(wantedPath);
    wsSelect.innerHTML = '';
    addOption(wsSelect, '', '全部工作区（全局）');

    var workspaces = (state.catalog && state.catalog.workspaces) || [];
    for (var i = 0; i < workspaces.length; i += 1) {
      var row = workspaces[i];
      if (!row.path) continue;
      var drive = driveOf(row.path);
      var label =
        row.name +
        (drive ? '（' + drive + '）' : '') +
        ' · ' +
        (row.nodes || 0) +
        ' 事件' +
        (row.importableCount ? ' · 待导入 ' + row.importableCount : '');
      addOption(wsSelect, row.path, label, row.path);
    }
    if (wantedPath && !wantedRow) {
      addOption(wsSelect, wantedPath, wantedPath.split(/[\\/]/).pop() || wantedPath, wantedPath);
    }
    wsSelect.value = wantedPath || '';

    var target = workspaceOf(wsSelect.value);
    sessSelect.innerHTML = '';
    addOption(sessSelect, '', '全部会话（本工作区）');
    if (!target) {
      sessSelect.disabled = true;
      return;
    }
    sessSelect.disabled = false;
    var sessions = target.sessions || [];
    for (var j = 0; j < sessions.length; j += 1) {
      var sess = sessions[j];
      var sessLabel =
        (sess.title || sess.id) +
        ' · ' +
        (sess.nodes || 0) +
        ' 事件' +
        (sess.archived ? ' · 已归档' : '') +
        (sess.importable ? ' · 待导入' : '');
      addOption(sessSelect, sess.id, sessLabel, sess.id);
    }
    var wantedSession = state.view === 'session' && state.context.sessionId ? state.context.sessionId : '';
    if (wantedSession && !sessionOf(wantedSession)) {
      addOption(sessSelect, wantedSession, '当前会话 · 还没入图', wantedSession);
    }
    sessSelect.value = wantedSession || '';
  }

  function loadCatalog() {
    if (!state.live || !state.live.api) return;
    fetch(catalogUrl(), { cache: 'no-store', headers: { accept: 'application/json' } })
      .then(function (response) {
        return response.json();
      })
      .then(function (json) {
        if (!json || json.ok !== true) return;
        state.catalog = json;
        renderPicker();
        renderEmpty(state.data);
      })
      .catch(function () {
        /* 目录失败不挡星图：至少还能看当前视图 */
      });
  }

  function renderEmpty(payload) {
    var emptyEl = $('empty');
    if (!emptyEl) return;
    var empty = !payload || !payload.nodes || payload.nodes.length === 0;
    emptyEl.classList.toggle('on', empty);
    var title = $('emptyTitle');
    var sub = $('emptySub');
    var button = $('importBtn');
    if (!button) return;
    button.dataset.confirm = '';
    button.disabled = state.importing;
    if (!empty) {
      button.hidden = true;
      return;
    }

    var wsPath = (payload && payload.workspacePath) || currentWorkspacePath();
    var ws = workspaceOf(wsPath);
    var sess =
      state.view === 'session' && state.context && state.context.sessionId
        ? sessionOf(state.context.sessionId)
        : null;

    if (state.view === 'session') {
      if (!state.context || !state.context.sessionId) {
        title.textContent = '还没有选会话';
        sub.textContent = '从上面的会话下拉里选一场，或者切到「工作区」导入。';
        button.hidden = true;
        return;
      }
      title.textContent = '这场会话还没有星图';
      if (sess && (sess.imported || sess.blocked || sess.skipped)) {
        sub.textContent = sess.blocked
          ? '这场会话被判为微信/无头，默认不进记忆。'
          : sess.imported
            ? '这场会话已经导入过；事件可能被合并到别的会话节点，不会重复导入。'
            : '这场会话没有可切分的正文，已跳过。';
        button.hidden = true;
        return;
      }
      sub.textContent = sess && sess.archived
        ? '这场会话已归档；显式导入后就能在这里看到它。'
        : '把这场会话切成事件，就能在这里看到它的星图。';
      button.hidden = false;
      button.textContent = '导入这场会话';
      return;
    }
    if (state.view === 'workspace') {
      var count = ws ? ws.importableCount || 0 : 0;
      title.textContent = '这个工作区还没有星图';
      sub.textContent =
        count > 0
          ? '有 ' + count + ' 场未归档会话可以导入（本地切分，不花 token）。'
          : '没有可导入的会话：可能都已归档，或被判为微信/无头。';
      button.hidden = count <= 0;
      button.textContent = '导入 ' + count + ' 场会话';
      return;
    }
    title.textContent = '全局还没有事件';
    sub.textContent = '先去记一件事，或者选一个工作区/会话再导入历史。';
    button.hidden = true;
  }

  function runImport() {
    var button = $('importBtn');
    if (!button || button.disabled) return;
    if (button.dataset.confirm !== '1') {
      button.dataset.confirm = '1';
      button.textContent = '再点一次确认导入';
      return;
    }

    var body = { mode: 'local' };
    if (state.view === 'session' && state.context && state.context.sessionId) {
      body.session = state.context.sessionId;
      if (state.context.cwd) body.workspace = state.context.cwd;
    } else {
      body.workspace = currentWorkspacePath();
    }
    if (!body.session && !body.workspace) return;

    state.importing = true;
    button.disabled = true;
    button.dataset.confirm = '';
    button.textContent = '导入中…（本地切分，不花 token）';
    fetch(importUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body)
    })
      .then(function (response) {
        return response.json();
      })
      .then(function (json) {
        state.importing = false;
        if (!json || json.ok !== true) {
          throw new Error((json && (json.detail || json.error)) || '导入失败');
        }
        fireBanner('导入完成：' + (json.imported || 0) + ' 场 · ' + (json.events || 0) + ' 段');
        loadCatalog();
        loadView(state.view);
      })
      .catch(function (error) {
        state.importing = false;
        button.disabled = false;
        button.textContent = '重试导入';
        fireBanner('导入失败：' + String((error && error.message) || error));
      });
  }

  /* ── 载入 ───────────────────────────────────────────────────── */

  function applyData(payload) {
    state.data = payload;
    indexGraph();
    spanOf();
    state.selected = null;
    state.firstPick = null;
    state.path = [];
    state.nowMs = state.span.max;
    var slider = $('tlRange');
    if (slider) slider.value = 1000;
    $('tlDate').textContent = '现在';
    renderStats();
    renderMood();
    renderPanel();
    if (payload && payload.workspacePath) state.context.cwd = payload.workspacePath;
    if (state.view === 'session' && payload && payload.sessionId) state.context.sessionId = payload.sessionId;
    renderPicker();
    renderEmpty(payload);
    bootEngine();
    var views = $('views');
    if (views && state.live) {
      views.hidden = false;
      var buttons = views.querySelectorAll('button');
      for (var i = 0; i < buttons.length; i += 1) {
        buttons[i].classList.toggle('on', buttons[i].getAttribute('data-view') === state.view);
      }
    }
  }

  function setStatus(text) {
    var boot = $('boot');
    if (!boot) return;
    boot.classList.remove('gone');
    var el = boot.querySelector('.boot-txt');
    if (el) el.innerHTML = esc(text);
  }

  function loadView(view) {
    if (!state.live) return;
    state.view = view;

    var wsSelect = $('wsSelect');
    var sessSelect = $('sessSelect');
    if (view === 'global') {
      state.context = {
        sessionId: state.defaultContext.sessionId || '',
        cwd: state.defaultContext.cwd || ''
      };
    } else {
      var pickedWs = wsSelect && wsSelect.value ? wsSelect.value : '';
      if (!pickedWs) pickedWs = state.context.cwd || state.defaultContext.cwd || '';
      if (!pickedWs && state.catalog) {
        var list = state.catalog.workspaces || [];
        for (var w = 0; w < list.length; w += 1) {
          if (list[w].path) {
            pickedWs = list[w].path;
            break;
          }
        }
      }
      if (pickedWs) state.context.cwd = pickedWs;

      if (view === 'session') {
        var pickedSession = sessSelect && sessSelect.value ? sessSelect.value : '';
        if (!pickedSession) {
          var onDefaultWs =
            !pickedWs ||
            !state.defaultContext.cwd ||
            pathKey(pickedWs) === pathKey(state.defaultContext.cwd);
          if (onDefaultWs) pickedSession = state.defaultContext.sessionId || '';
        }
        state.context.sessionId = pickedSession || '';
      } else {
        state.context.sessionId = '';
      }
    }
    renderPicker();

    var buttons = document.querySelectorAll('#views button');
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle('on', buttons[i].getAttribute('data-view') === view);
    }
    var where =
      view === 'global'
        ? '全局'
        : view === 'session'
          ? '会话' + (state.context.sessionId ? ' · ' + String(state.context.sessionId).slice(-8) : '')
          : '工作区' + (state.context.cwd ? ' · ' + String(state.context.cwd).split(/[\\/]/).pop() : '');
    setStatus('正在展开「' + where + '」意识海…');

    var ctxQuery = '';
    if (view === 'session' && state.context.sessionId) {
      ctxQuery += '&session=' + encodeURIComponent(state.context.sessionId);
    }
    if (state.context.cwd) ctxQuery += '&workspace=' + encodeURIComponent(state.context.cwd);

    fetch(state.live.api + '?view=' + encodeURIComponent(view) + ctxQuery, { headers: { accept: 'application/json' } })
      .then(function (r) {
        return r.json();
      })
      .then(function (json) {
        if (!json || !json.ok) throw new Error((json && json.error) || '读取失败');
        applyData(json);
      })
      .catch(function (error) {
        setStatus('读取失败：' + String(error && error.message ? error.message : error));
      });
  }

  /* ── 存图 ───────────────────────────────────────────────────── */

  function savePng() {
    try {
      var w = glCanvas.width;
      var h = glCanvas.height;
      var out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      var g = out.getContext('2d');
      g.drawImage(glCanvas, 0, 0);
      g.drawImage(fx, 0, 0, w, h);
      out.toBlob(function (blob) {
        if (!blob) return;
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'starmap-' + Date.now() + '.png';
        a.click();
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 4000);
        fireBanner('已存一张图');
      }, 'image/png');
    } catch (error) {
      fireBanner('存图失败：' + error.message);
    }
  }

  /* ── 交互绑定 ───────────────────────────────────────────────── */

  function togglePure() {
    state.pure = !state.pure;
    document.body.classList.toggle('pure', state.pure);
    if (state.engine) state.engine.setPure(state.pure);
  }

  document.addEventListener('keydown', function (event) {
    if (event.target && /input|textarea/i.test(event.target.tagName)) return;
    var key = event.key.toLowerCase();
    if (key === 'escape') {
      if (state.selected) {
        handlePick(null);
      } else if (window.parent !== window) {
        window.parent.postMessage({ type: 'starmap:close' }, '*');
      }
      return;
    }
    if (key === 'h') togglePure();
    else if (key === 's') savePng();
    else if (key === 'l') state.labels = !state.labels;
    else if (key === 'r' && state.engine) state.engine.resetView();
    else if (key === ' ') {
      event.preventDefault();
      state.auto = !state.auto;
      if (state.engine) state.engine.setAuto(state.auto);
    } else if (key === '1') loadView('global');
    else if (key === '2') loadView('workspace');
    else if (key === '3') loadView('session');
  });

  $('tlRange').addEventListener('input', function () {
    var slider = $('tlRange');
    var v = Number(slider.value) / 1000;
    var t = state.span.min + (state.span.max - state.span.min) * v;
    state.nowMs = t;
    $('tlDate').textContent = t >= state.span.max - 60000 ? '现在' : shortDate(t);
    if (state.engine) state.engine.setTime(t);
  });

  $('tlNow').addEventListener('click', function () {
    $('tlRange').value = 1000;
    state.nowMs = Date.now();
    $('tlDate').textContent = '现在';
    if (state.engine) state.engine.setTime(state.nowMs);
  });

  $('cardClose').addEventListener('click', function () {
    handlePick(null);
  });

  var viewButtons = document.querySelectorAll('#views button');
  for (var vb = 0; vb < viewButtons.length; vb += 1) {
    viewButtons[vb].addEventListener('click', function (event) {
      loadView(event.currentTarget.getAttribute('data-view'));
    });
  }

  var wsSelectEl = $('wsSelect');
  if (wsSelectEl) {
    wsSelectEl.addEventListener('change', function () {
      var value = wsSelectEl.value;
      if (!value) {
        loadView('global');
        return;
      }
      state.context.cwd = value;
      state.context.sessionId = '';
      loadView('workspace');
    });
  }
  var sessSelectEl = $('sessSelect');
  if (sessSelectEl) {
    sessSelectEl.addEventListener('change', function () {
      var value = sessSelectEl.value;
      if (!value) {
        state.context.sessionId = '';
        loadView('workspace');
        return;
      }
      state.context.sessionId = value;
      if (wsSelectEl && wsSelectEl.value) state.context.cwd = wsSelectEl.value;
      loadView('session');
    });
  }
  var importBtnEl = $('importBtn');
  if (importBtnEl) importBtnEl.addEventListener('click', runImport);

  window.addEventListener('starmap:replay', replayLastRecall);

  /* ── 启动 ───────────────────────────────────────────────────── */

  if (state.live) {
    loadCatalog();
    loadView(state.view);
  } else if (state.data) {
    applyData(state.data);
  } else {
    setStatus('没有数据');
  }

  window.__starmap = {
    state: state,
    drawCurve: drawCurve,
    weatherOf: weatherOf,
    fogOf: fogOf,
    selectPath: selectPath,
    renderTimeline: renderTimeline,
    renderPanel: renderPanel,
    replayLastRecall: replayLastRecall,
    drawClusterLabels: drawClusterLabels,
    savePng: savePng,
    loadView: loadView
  };
})();
