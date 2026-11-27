/**
 * 3D 布局：给可视化和 API 共用的确定性排布。
 *
 * 按簇撒在球面上，再用边做几轮弹簧松弛。同一张图永远得到同一个布局
 * （没有任何 Math.random），所以浏览器里旋转时不会跳。
 *
 * @module dsh-starmap/layout
 */

const PHI = 0.618034;

/**
 * 确定性哈希 → [0,1)。用来撒簇内节点。
 *
 * 以前这里是 `((index*k) % 997)/997` 这种锯齿序列：三个轴用不同的 k，
 * 于是同一簇的节点被摆在一条由三个锯齿拼出来的曲线上——渲染出来就是一串珠子，
 * 600 个节点能看见十几条「项链」。换成散列之后每个节点独立取方向，
 * 仍然是确定性的（同一张图同一布局），但再也没有可辨认的走向。
 */
function hash01(n, salt) {
  let x = (Math.imul((n | 0) + 1, 374761393) + Math.imul(salt | 0, 668265263)) >>> 0;
  x = (x ^ (x >>> 13)) >>> 0;
  x = Math.imul(x, 1274126177) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

/**
 * @param {{nodes:object[], edges:object[]}} graph
 * @param {{restLength?:number, iterations?:number, radius?:number, clusterSpread?:[number,number]}} [opts]
 * @returns {Map<string,{x:number,y:number,z:number}>}
 */
export function layout3d(graph, opts = {}) {
  const conf = {
    restLength: 112,
    iterations: 90,
    radius: 250,
    clusterSpread: [34, 96],
    ...(opts ?? {}),
  };
  const clusters = [];
  for (const node of graph.nodes) {
    if (!clusters.includes(node.cluster)) clusters.push(node.cluster);
  }
  const total = Math.max(1, clusters.length);
  const pos = new Map();

  // 每个簇有多少人：人多的簇要占更大空间，否则 240 个节点会挤成一个白核，
  // 而只有 3 个节点的簇反而占着一整块「行星」的位置。用 log 而不是线性，免得大簇吃掉邻居。
  const members = new Map();
  for (const node of graph.nodes) members.set(node.cluster, (members.get(node.cluster) ?? 0) + 1);
  const spreadOf = (cluster) => {
    const size = members.get(cluster) ?? 1;
    return Math.min(3.2, 0.6 + 0.5 * Math.log2(size + 1));
  };

  graph.nodes.forEach((node, index) => {
    const ci = clusters.indexOf(node.cluster);
    const phi = (ci / total) * Math.PI * 2 + 0.4;
    const theta = Math.acos(1 - 2 * ((ci * PHI) % 1));
    const radius = conf.radius + ((ci * 71) % 145);

    // 簇内散布：球壳上独立取向 + 0.7 次幂的半径分布（靠外更散，中间留核）
    const u = hash01(index, 1) * 2 - 1;
    const spin = hash01(index, 2) * Math.PI * 2;
    const shell =
      (conf.clusterSpread[0] + Math.pow(hash01(index, 3), 0.7) * conf.clusterSpread[1]) * spreadOf(node.cluster);
    const ring = Math.sqrt(Math.max(0, 1 - u * u));

    pos.set(node.id, {
      x: Math.sin(theta) * Math.cos(phi) * radius + ring * Math.cos(spin) * shell,
      y: Math.cos(theta) * radius * 0.72 + u * shell,
      z: Math.sin(theta) * Math.sin(phi) * radius + ring * Math.sin(spin) * shell,
    });
  });

  const pairs = graph.edges
    .map((edge) => ({ a: pos.get(edge.a), b: pos.get(edge.b), s: edge.s }))
    .filter((row) => row.a && row.b);

  for (let step = 0; step < conf.iterations; step += 1) {
    const force = new Map();
    for (const [id, p] of pos) force.set(id, { x: -p.x * 0.00085, y: -p.y * 0.00085, z: -p.z * 0.00085 });

    for (const row of pairs) {
      const dx = row.b.x - row.a.x;
      const dy = row.b.y - row.a.y;
      const dz = row.b.z - row.a.z;
      const d = Math.max(1, Math.sqrt(dx * dx + dy * dy + dz * dz));
      const f = (d - conf.restLength) * 0.006 * (0.35 + Math.abs(row.s ?? 0));
      const ux = dx / d;
      const uy = dy / d;
      const uz = dz / d;
      const fa = force.get(row.a) ?? { x: 0, y: 0, z: 0 };
      const fb = force.get(row.b) ?? { x: 0, y: 0, z: 0 };
      fa.x += ux * f; fa.y += uy * f; fa.z += uz * f;
      fb.x -= ux * f; fb.y -= uy * f; fb.z -= uz * f;
    }

    for (const [id, p] of pos) {
      const f = force.get(id);
      if (!f) continue;
      p.x += Math.max(-14, Math.min(14, f.x));
      p.y += Math.max(-14, Math.min(14, f.y));
      p.z += Math.max(-14, Math.min(14, f.z));
    }
  }

  const out = new Map();
  for (const [id, p] of pos) {
    out.set(id, { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) });
  }
  return out;
}
