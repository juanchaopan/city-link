// 按游戏的 2:1 投影（每格 32×16）把路画到画布上：先全部人行道，再路缘，再车道，最后标线、车和灯。
import { approachOf, buildGraph, CROSSING, groupJunctions, movement, outline, pathOf, RING, sample, SPEC } from './geometry.js';

const C = { grass: '#8fca66', walk: '#dcddd6', curb: '#b9bbb4', deck: '#646b76', line: '#fbf3d5', island: '#8fcf6a', pole: '#3c5a70', head: '#2f3238', red: '#ff4b3e', yellow: '#ffc531', green: '#3ee07a', wall: '#998c74', wallDark: '#6f6350' };
const DASH = 0.17;
const CURB = 0.028;
const WALL_DEPTH = 4;
/** 灯杆和灯箱的尺寸，单位是世界像素。 */
const LAMP = { height: 6.3, line: 0.65, width: 1.7, box: 3.4, light: 0.62, rows: { red: 0.2, yellow: 0.5, green: 0.8 } };

export function createPainter(ctx, { heightAt = () => 0 } = {}) {
  const toScreen = (p, lift = 0) => [(p[0] - p[1]) * 16, (p[0] + p[1]) * 8 + 8 - heightAt(p) - lift];

  function polygon(screenPoints, color) {
    ctx.beginPath();
    screenPoints.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](...p));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }
  const fill = (pts, color) => polygon(pts.map((p) => toScreen(p)), color);

  function disc(x, y, r, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
  }

  /** 沿路走 s、往右偏 v 的那一点。 */
  function offset(path, s, v) {
    const { pos, u } = sample(path, s);
    return [pos[0] - u[1] * v, pos[1] + u[0] * v];
  }

  function strip(path, [from, to], [v0, v1], color) {
    const n = Math.max(1, Math.ceil((to - from) / 0.1));
    const edge = (v) => Array.from({ length: n + 1 }, (_, i) => offset(path, from + ((to - from) * i) / n, v));
    fill([...edge(v0), ...edge(v1).reverse()], color);
  }
  const line = (path, range, v, width) => strip(path, range, [v - width / 2, v + width / 2], C.line);

  /** 虚线在两端留出一样的空。 */
  function dashes(path, [from, to], v, width) {
    const count = Math.floor((to - from + DASH) / (2 * DASH));
    const start = from + (to - from - (2 * count - 1) * DASH) / 2;
    for (let i = 0; i < count; i += 1) {
      const s = start + 2 * i * DASH;
      line(path, [s, s + DASH], v, width);
    }
  }

  const circle = (c, r, color) => fill(Array.from({ length: 48 }, (_, i) => [c[0] + Math.cos((i / 24) * Math.PI) * r, c[1] + Math.sin((i / 24) * Math.PI) * r]), color);

  /** 环岛一圈的路面，和每条进口接上来的喇叭口。 */
  function ring(point, width, halfWidthOf, color) {
    const R = RING.radius + width;
    circle(point.pos, R, color);
    for (const { kind, u } of point.legs) {
      const half = halfWidthOf(kind);
      const on = (s, v) => [point.pos[0] + u[0] * s - u[1] * v, point.pos[1] + u[1] * s + u[0] * v];
      const base = Math.sqrt(R * R - half * half);
      const flare = Math.asin(half / R) + 0.2;
      fill([on(0.9, -half), on(2.6, -half), on(2.6, half), on(0.9, half)], color);
      for (const side of [-1, 1]) {
        const [a, b, c] = [on(base + 0.3, half * side), on(base, half * side), on(R * Math.cos(flare), R * Math.sin(flare) * side)];
        const curve = Array.from({ length: 9 }, (_, i) => {
          const t = i / 8;
          return [0, 1].map((k) => (1 - t) ** 2 * a[k] + 2 * t * (1 - t) * b[k] + t * t * c[k]);
        });
        fill([...curve, on(1.1, 0)], color);
      }
    }
  }

  /** 坡段朝镜头一侧的挡墙，坡的两头收到零。 */
  function wall(point, leg) {
    const { u, len, kind } = leg;
    const side = u[0] - u[1] > 0 ? 1 : -1;
    const half = SPEC[kind].walk * side;
    const steepness = (p) => Math.min(...[-0.4, 0.4].map((e) => Math.abs(heightAt([p[0] + u[0] * e, p[1] + u[1] * e]) - heightAt(p))));
    const top = Array.from({ length: 13 }, (_, i) => {
      const s = (len * i) / 12;
      return [point.pos[0] + u[0] * s - u[1] * half, point.pos[1] + u[1] * s + u[0] * half];
    });
    const bottom = top.map((p) => toScreen(p, -WALL_DEPTH * Math.min(1, steepness(p) / 1.5)));
    polygon([...top.map((p) => toScreen(p)), ...bottom.reverse()], side > 0 ? C.wall : C.wallDark);
  }

  function surface(points) {
    const all = [...points.values()].filter(({ legs }) => legs.length);
    for (const point of all) {
      for (const leg of point.legs) {
        const isForward = leg.u[0] + leg.u[1] >= 0;
        if (isForward && Math.abs(heightAt(point.pos) - heightAt(leg.to.pos)) >= 0.5) wall(point, leg);
      }
    }
    for (const [color, key, extra] of [[C.walk, 'walk', 0], [C.curb, 'deck', CURB], [C.deck, 'deck', 0]]) {
      const halfWidthOf = (kind) => SPEC[kind][key] + extra;
      for (const point of all) {
        if (point.ring) ring(point, RING[key] + extra, halfWidthOf, color);
        else fill(outline(point, halfWidthOf), color);
      }
    }
    for (const { pos } of all.filter((point) => point.ring)) {
      circle(pos, RING.island + 0.05, C.curb);
      circle(pos, RING.island, C.island);
    }
  }

  /** 车道线和中心线，两头在停车线处结束。 */
  function laneMarks(leg, approaches) {
    const path = pathOf(leg);
    const endOf = (approach) => (approach ? approach.stop + 0.04 : 0);
    const range = [endOf(approaches.get(leg)), path.length - endOf(approaches.get(path.endLeg))];
    if (range[1] - range[0] >= 0.1) {
      if (leg.kind === 'four') {
        for (const v of [-0.02, 0.02]) line(path, range, v, 0.016);
        for (const v of [-0.17, 0.17]) dashes(path, range, v, 0.018);
      } else dashes(path, range, 0, 0.022);
    }
    return path.endLeg;
  }

  /** 斑马线，和只画在进来那一半的停车线。 */
  function crossing({ kind, path, near, stop }) {
    const half = SPEC[kind].deck;
    const count = kind === 'four' ? 8 : 6;
    const pitch = (half * 2) / count;
    for (let i = 0; i < count; i += 1) {
      const v = -half + pitch * (i + 0.25);
      strip(path, [near, near + CROSSING], [v, v + pitch / 2], C.line);
    }
    strip(path, [stop - 0.018, stop + 0.018], [-half + 0.015, -0.015], C.line);
  }

  function marks(points, approaches) {
    const done = new Set();
    const starts = [...points.values()].filter((p) => p.legs.length !== 2 || p.ring).flatMap((p) => p.legs);
    for (const leg of starts) {
      if (!done.has(leg) && !approaches.inner.has(leg)) done.add(laneMarks(leg, approaches));
    }
    for (const approach of approaches.values()) crossing(approach);
  }

  /** 灯杆：悬臂伸到车道上方，每条车道一个灯箱；背对镜头时只看得到灯箱。 */
  function signal({ kind, pole: { base, u, right, side } }, lights) {
    const lanes = SPEC[kind].lanes;
    const over = (reach) => {
      const [x, y] = toScreen([base[0] - right[0] * reach, base[1] - right[1] * reach]);
      return [x, y - LAMP.height];
    };
    ctx.strokeStyle = C.pole;
    ctx.lineCap = 'round';
    ctx.lineWidth = LAMP.line;
    ctx.beginPath();
    ctx.moveTo(...toScreen(base));
    ctx.lineTo(...over(0));
    ctx.lineTo(...over(Math.max(side - lanes.at(-1), 0.16)));
    ctx.stroke();
    lanes.forEach((lane, i) => {
      const [x, y] = over(side - lane);
      ctx.fillStyle = C.head;
      ctx.beginPath();
      ctx.roundRect(x - LAMP.width / 2, y, LAMP.width, LAMP.box, LAMP.width * 0.2);
      ctx.fill();
      if (u[0] + u[1] > 0.1) disc(x, y + LAMP.box * LAMP.rows[lights[i]], LAMP.light, C[lights[i]]);
    });
  }

  /** 车是一张转了方向的小图；isIncoming 表示车头朝路口。 */
  function car(path, s, v, color, { isIncoming = false } = {}) {
    const p = offset(path, s, v);
    const { u } = sample(path, s);
    const [x, y] = toScreen(p);
    const [aheadX, aheadY] = toScreen([p[0] + u[0] * 0.05, p[1] + u[1] * 0.05]);
    const [length, width] = [4.7, 2.4];
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.atan2(aheadY - y, aheadX - x) + (isIncoming ? Math.PI : 0));
    const block = (x0, w, inset, fillStyle) => {
      ctx.fillStyle = fillStyle;
      ctx.fillRect(x0, -width / 2 + inset, w, width - inset * 2);
    };
    block(-length / 2, length, 0, '#26303a');
    block(-length / 2 + 0.3, length - 0.6, 0.3, color);
    block(length * 0.12, 0.7, 0.5, '#465c70');
    block(-length * 0.3, 0.5, 0.5, '#465c70');
    ctx.restore();
  }

  function tree(p, size) {
    const [x, y] = toScreen(p);
    ctx.fillStyle = 'rgba(40,70,40,.25)';
    ctx.beginPath();
    ctx.ellipse(x + 1, y + 0.3, 2.6 * size, 1.2 * size, 0, 0, 2 * Math.PI);
    ctx.fill();
    disc(x, y - 2.6 * size, 2.4 * size, '#3f8f4a');
    disc(x - 0.6 * size, y - 3.4 * size, 1.6 * size, '#57a85a');
  }

  function building(x, y, w, d, h, [roof, left, right]) {
    const [, east, south, west] = [[x, y], [x + w, y], [x + w, y + d], [x, y + d]].map(([a, b]) => toScreen([a - 0.5, b - 0.5]));
    const north = toScreen([x - 0.5, y - 0.5]);
    const up = ([a, b]) => [a, b - h];
    polygon([west, south, up(south), up(west)], left);
    polygon([south, east, up(east), up(south)], right);
    polygon([north, east, south, west].map(up), roof);
  }

  /** 给格子铺一层半透明的底色。 */
  function tiles(list, color, alpha) {
    ctx.globalAlpha = alpha;
    for (const [x, y] of list) fill([[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].map(([a, b]) => [x + a, y + b]), color);
    ctx.globalAlpha = 1;
  }

  function rail(from, to) {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const path = { pts: [from, to], dist: [0, length] };
    strip(path, [0, length], [-0.2, 0.2], '#a39a88');
    for (let s = 0.1; s < length; s += 0.2) strip(path, [s, s + 0.07], [-0.17, 0.17], '#6b5744');
    for (const v of [-0.1, 0.1]) strip(path, [0, length], [v - 0.02, v + 0.02], '#d5dade');
  }

  function clear(width, height) {
    ctx.fillStyle = C.grass;
    ctx.fillRect(0, 0, width, height);
  }

  return { toScreen, clear, surface, marks, signal, car, tree, building, tiles, rail };
}

/** 由路算出路网、每条进口的停车线和灯杆位置，以及合并后的路口。 */
export function plan(roads, rings) {
  const points = buildGraph(roads, rings);
  const { groups, inner } = groupJunctions(points);
  const approaches = new Map();
  approaches.inner = inner;
  const rounds = [...points.values()].filter((p) => p.ring).map((p) => [p]);
  const junctions = [...groups, ...rounds].map((nodes) => {
    const legs = nodes.flatMap((node) => node.legs.filter((leg) => !inner.has(leg)));
    for (const leg of legs) approaches.set(leg, approachOf(leg));
    return { nodes, ring: Boolean(nodes[0].ring), approaches: legs.map((leg) => approaches.get(leg)) };
  });
  return { points, approaches, junctions };
}
export { movement };
