// 路口原型的几何：平面坐标以格为单位，x 朝东、y 朝南。路先变成“点 + 腿”的图，再算轮廓、斑马线、停车线和灯杆。
export const DIRS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
export const SPEC = {
  two: { deck: 0.23, walk: 0.33, lanes: [0.115] },
  four: { deck: 0.33, walk: 0.41, lanes: [0.25, 0.085] },
};
export const RING = { radius: 1.2, deck: 0.26, walk: 0.36, island: 0.92 };
const FILLET = 0.12;
const BEND = 0.32;
const MIN_STATION = 0.3;
const RING_STATION = 1.7;
export const CROSSING = 0.1;
const STOP_GAP = 0.05;
const POLE_GAP = 0.04;

const add = (p, u, s, n = [0, 0], v = 0) => [p[0] + u[0] * s + n[0] * v, p[1] + u[1] * s + n[1] * v];
const normal = (u) => [-u[1], u[0]];

function quad(a, c, b, steps = 6) {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return [0, 1].map((k) => (1 - t) ** 2 * a[k] + 2 * t * (1 - t) * c[k] + t * t * b[k]);
  });
}

/** 把几条折线路变成图；斜路在两个对角格之间交叉时，在格角上补一个点。 */
export function buildGraph(roads, rings = []) {
  const points = new Map();
  const at = (x, y) => {
    const key = `${x},${y}`;
    if (!points.has(key)) points.set(key, { key, pos: [x, y], legs: [] });
    return points.get(key);
  };
  const edges = new Map();
  for (const { kind, path } of roads) {
    for (let i = 0; i + 1 < path.length; i += 1) {
      let [x, y] = path[i];
      const [tx, ty] = path[i + 1];
      const [dx, dy] = [Math.sign(tx - x), Math.sign(ty - y)];
      while (x !== tx || y !== ty) {
        const a = [x, y];
        const b = [x + dx, y + dy];
        const id = [a, b].map(String).sort().join('|');
        if (edges.get(id)?.kind !== 'four') edges.set(id, { a, b, kind });
        [x, y] = b;
      }
    }
  }
  const link = (a, b, kind) => {
    const [pa, pb] = [at(...a), at(...b)];
    const d = [b[0] - a[0], b[1] - a[1]];
    const len = Math.hypot(...d);
    const u = [d[0] / len, d[1] / len];
    pa.legs.push({ u, len, kind, to: pb, from: pa });
    pb.legs.push({ u: [-u[0], -u[1]], len, kind, to: pa, from: pb });
  };
  for (const { a, b, kind } of edges.values()) {
    const other = [[a[0], b[1]], [b[0], a[1]]].map(String).sort().join('|');
    const isDiagonal = a[0] !== b[0] && a[1] !== b[1];
    if (isDiagonal && edges.has(other)) {
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      link(a, mid, kind);
      link(mid, b, kind);
    } else link(a, b, kind);
  }
  for (const p of points.values()) p.legs.sort((m, n) => angle(m.u) - angle(n.u));
  for (const r of rings) at(...r).ring = true;
  return points;
}
const angle = (u) => (Math.atan2(u[1], u[0]) + Math.PI * 2) % (Math.PI * 2);

/** 相邻两条腿的边线交在各自腿上多远的地方；夹角不小于 180° 时没有交点。 */
function cornerReach(a, b, theta) {
  if (theta > Math.PI - 1e-3) return -Infinity;
  return (b + a * Math.cos(theta)) / Math.sin(theta);
}
const gapOf = (m, n) => {
  const g = angle(n.u) - angle(m.u);
  return g > 1e-6 ? g : g + Math.PI * 2;
};

/** 一个点周围的路面轮廓；widthOf 给出每种路的半宽。 */
export function outline(point, widthOf) {
  const { pos, legs } = point;
  const out = [];
  if (legs.length === 1) {
    const [{ u, len, kind }] = legs;
    const w = widthOf(kind);
    const n = normal(u);
    return [add(pos, u, -w, n, w), add(pos, u, -w, n, -w), add(pos, u, len / 2 + 0.02, n, -w), add(pos, u, len / 2 + 0.02, n, w)];
  }
  const isBend = legs.length === 2;
  const reach = legs.map((leg) => leg.len / 2 + 0.02);
  legs.forEach((leg, i) => {
    const j = (i + 1) % legs.length;
    const r = cornerReach(widthOf(leg.kind), widthOf(legs[j].kind), gapOf(leg, legs[j]));
    const q = cornerReach(widthOf(legs[j].kind), widthOf(leg.kind), gapOf(leg, legs[j]));
    reach[i] = Math.max(reach[i], r + FILLET);
    reach[j] = Math.max(reach[j], q + FILLET);
  });
  legs.forEach((leg, i) => {
    const next = legs[(i + 1) % legs.length];
    const [a, b] = [widthOf(leg.kind), widthOf(next.kind)];
    const [n, m] = [normal(leg.u), normal(next.u)];
    out.push(add(pos, leg.u, reach[i], n, -a), add(pos, leg.u, reach[i], n, a));
    const theta = gapOf(leg, next);
    if (Math.abs(theta - Math.PI) < 1e-3) {
      out.push(add(pos, leg.u, 0.2, n, a), add(pos, next.u, 0.2, m, -b));
      return;
    }
    const s = (b + a * Math.cos(theta)) / Math.sin(theta);
    const t = (a + b * Math.cos(theta)) / Math.sin(theta);
    const control = add(pos, leg.u, s, n, a);
    if (theta < Math.PI) {
      const from = isBend ? Math.max(BEND, s + 0.04) : s + FILLET;
      const to = isBend ? Math.max(BEND, t + 0.04) : t + FILLET;
      out.push(...quad(add(pos, leg.u, from, n, a), control, add(pos, next.u, to, m, -b)));
    } else if (isBend && theta < Math.PI * 1.6) {
      out.push(...quad(add(pos, leg.u, BEND, n, a), control, add(pos, next.u, BEND, m, -b)));
    } else {
      const start = Math.atan2(n[1], n[0]);
      const sweep = theta - Math.PI;
      for (let k = 0; k <= 10; k += 1) {
        const f = start + (sweep * k) / 10;
        const w = a + ((b - a) * k) / 10;
        out.push([pos[0] + Math.cos(f) * w, pos[1] + Math.sin(f) * w]);
      }
    }
  });
  return out;
}

/** 路口分组：沿路走一两步碰到的另一个路口算同一组，整组不超过 3×3。 */
export function groupJunctions(points) {
  const nodes = [...points.values()].filter((p) => p.legs.length >= 3 && !p.ring);
  const groups = nodes.map((p) => [p]);
  const find = (p) => groups.find((g) => g.includes(p));
  const inner = new Set();
  for (const p of nodes) {
    for (const leg of p.legs) {
      const passed = [leg];
      let cur = leg;
      if (cur.to.legs.length === 2) {
        cur = cur.to.legs.find((l) => l.to !== leg.from);
        passed.push(cur);
      }
      const q = cur.to;
      if (q === p || q.legs.length < 3 || q.ring) continue;
      const [ga, gb] = [find(p), find(q)];
      const all = [...new Set([...ga, ...gb])];
      const span = [0, 1].map((k) => Math.max(...all.map((n) => n.pos[k])) - Math.min(...all.map((n) => n.pos[k])));
      if (Math.max(...span) > 2) continue;
      if (ga !== gb) {
        ga.push(...gb);
        groups.splice(groups.indexOf(gb), 1);
      }
      passed.forEach((l) => inner.add(l).add(l.to.legs.find((o) => o.to === l.from)));
    }
  }
  return { groups, inner };
}

const isEnd = (p) => p.legs.length !== 2 || p.ring;
/** 从一条腿往外走到下一个路口或断头的中线：圆滑过弯，带累计长度。 */
export function pathOf(leg) {
  const corners = [leg.from.pos];
  const kinds = [leg.kind];
  let cur = leg;
  while (!isEnd(cur.to)) {
    corners.push(cur.to.pos);
    const from = cur.from;
    cur = cur.to.legs.find((l) => l.to !== from);
    kinds.push(cur.kind);
    if (corners.length > 300) break;
  }
  corners.push(cur.to.pos);
  const pts = [corners[0]];
  const bends = [];
  let along = 0;
  for (let i = 1; i + 1 < corners.length; i += 1) {
    const [a, b, c] = [corners[i - 1], corners[i], corners[i + 1]];
    along += Math.hypot(b[0] - a[0], b[1] - a[1]);
    const u = unit(a, b);
    const v = unit(b, c);
    if (Math.abs(u[0] * v[1] - u[1] * v[0]) < 1e-6) pts.push(b);
    else {
      bends.push(along);
      pts.push(...quad(add(b, u, -BEND), b, add(b, v, BEND)));
    }
  }
  pts.push(corners.at(-1));
  const dist = [0];
  for (let i = 1; i < pts.length; i += 1) dist.push(dist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, dist, length: dist.at(-1), bends, end: cur.to, endLeg: cur.to.legs.find((l) => l.to === cur.from), kinds };
}
const unit = (a, b) => {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
};
export function sample(path, s) {
  let i = 1;
  while (i < path.pts.length - 1 && path.dist[i] < s) i += 1;
  const [a, b] = [path.pts[i - 1], path.pts[i]];
  const u = unit(a, b);
  return { pos: add(a, u, s - path.dist[i - 1]), u };
}

/** 一个进口：斑马线、停车线和灯杆在腿上的位置。 */
export function approachOf(leg) {
  const { from, kind } = leg;
  const spec = SPEC[kind];
  const path = pathOf(leg);
  let s = RING_STATION;
  if (!from.ring) {
    s = MIN_STATION;
    for (const other of from.legs) {
      if (other === leg) continue;
      const g = Math.min(gapOf(leg, other), gapOf(other, leg));
      s = Math.max(s, cornerReach(spec.deck, SPEC[other.kind].deck, g) + FILLET);
    }
  }
  for (const b of path.bends) if (s + CROSSING + STOP_GAP + POLE_GAP > b - BEND && s < b + BEND) s = b + BEND;
  const stop = s + CROSSING + STOP_GAP;
  const a = sample(path, s + CROSSING / 2);
  const b = sample(path, stop);
  const p = sample(path, stop + POLE_GAP);
  const side = (spec.deck + spec.walk) / 2;
  const right = (u) => [u[1], -u[0]];
  return { leg, kind, path, near: s, stop, crossing: a, line: b, pole: { base: add(p.pos, right(p.u), side), u: p.u, right: right(p.u), side } };
}

/** 从一个进口开到另一条腿的车道中线。 */
export function movement(a, b, laneA = 0, laneB = 0) {
  const p = sample(a.path, a.stop);
  const q = sample(b.path, b.near);
  const start = add(p.pos, [p.u[1], -p.u[0]], SPEC[a.kind].lanes[laneA]);
  const end = add(q.pos, [-q.u[1], q.u[0]], SPEC[b.kind].lanes[laneB]);
  const d = Math.hypot(end[0] - start[0], end[1] - start[1]);
  const [c1, c2] = [add(start, p.u, -d * 0.45), add(end, q.u, -d * 0.45)];
  const pts = Array.from({ length: 17 }, (_, i) => {
    const t = i / 16;
    const s = 1 - t;
    return [0, 1].map((k) => s ** 3 * start[k] + 3 * s * s * t * c1[k] + 3 * s * t * t * c2[k] + t ** 3 * end[k]);
  });
  const dist = [0];
  for (let i = 1; i < pts.length; i += 1) dist.push(dist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, dist, length: dist.at(-1) };
}
