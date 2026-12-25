// 把一个场景画到画布上：地面、路、车、灯、树和楼，按前后顺序。
import { createPainter, movement, plan } from './draw.js';

const PAINT = ['#ffffff', '#d2553f', '#3a7fc1', '#f2c94c', '#d9dde2'];
const RING_CARS = [0.4, 2.1, 4.3];
export const RED = '#d2473a';
export const COLORS = [['#c0604a', '#e2dccb', '#c9c2b0'], ['#5f7fa3', '#cfd8df', '#aebac4'], ['#d98c3f', '#efe6d2', '#d6ccb6'], ['#4f9bbf', '#bcd9e6', '#93bdd0']];
/** 八个方向，编号从东开始顺时针。 */
export const D = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
/** 以 (0,0) 为中心的环岛占地。 */
export const FOOTPRINT = Array.from({ length: 25 }, (_, i) => [(i % 5) - 2, Math.floor(i / 5) - 2]);

const lanesOf = (approach) => (approach.kind === 'four' ? [0.25, 0.085] : [0.115]);
const depthOf = ([x, y]) => x + y;
const isAlong = (a, b) => a[0] * b[0] + a[1] * b[1] > 0.999 * Math.hypot(...a) * Math.hypot(...b);

/** 每张图固定一个随机序列，重出图时车的位置不变。 */
function createRandom(seed = 3) {
  let state = seed;
  return (n) => {
    state = (state * 16807) % 2147483647;
    return Math.floor((state / 2147483647) * n);
  };
}

/** 相对的两条进口一组，不成对的单独一组。 */
function pairUp(approaches) {
  const left = [...approaches];
  const pairs = [];
  while (left.length) {
    const first = left.shift();
    const at = left.findIndex(({ leg }) => isAlong(leg.u, first.leg.u.map((k) => -k)));
    pairs.push(at < 0 ? [first] : [first, ...left.splice(at, 1)]);
  }
  return pairs;
}

const parkAt = (painter, approach, lane, back, color) => painter.car(approach.path, approach.stop + 0.17 + back, -lane, color, { isIncoming: true });

/** 按给定时刻摆灯色和车。 */
function paintFrame(painter, junction, { lights, cars }) {
  const inDirection = (d) => junction.approaches.find(({ leg }) => isAlong(leg.u, D[d]));
  cars.forEach(({ from, to, t, back = 0, lane = 0 }, i) => {
    const approach = inDirection(from);
    const color = PAINT[i % PAINT.length];
    if (to === undefined) parkAt(painter, approach, lanesOf(approach)[lane], back, color);
    else {
      const path = movement(approach, inDirection(to), lane);
      painter.car(path, path.length * t, 0, color);
    }
  });
  return Object.entries(lights).map(([d, colors]) => ({ approach: inDirection(d), lights: colors }));
}

/** 第一组绿灯、其余红灯：绿灯方向一辆在过路口、一辆跟着，红灯方向排队。 */
function paintTraffic(painter, junction, random) {
  const color = () => PAINT[random(PAINT.length)];
  return pairUp(junction.approaches).flatMap((pair, i) =>
    pair.map((approach) => {
      const isGreen = i === 0 && !junction.ring;
      if (isGreen) {
        const exit = pair.find((other) => other !== approach) ?? junction.approaches.find((other) => other !== approach);
        const path = movement(approach, exit);
        painter.car(path, path.length * 0.55, 0, color());
        parkAt(painter, approach, lanesOf(approach)[0], 0.43, color());
      } else {
        for (const lane of lanesOf(approach)) {
          const count = 1 + random(2);
          for (let k = 0; k < count; k += 1) parkAt(painter, approach, lane, k * 0.33, color());
        }
      }
      return { approach, lights: [isGreen ? 'green' : 'red', 'red'] };
    }),
  );
}

function paintRing(painter, [x, y]) {
  RING_CARS.forEach((angle, i) => {
    const pts = [0, 0.1].map((e) => [x + Math.cos(angle - e) * 1.2, y + Math.sin(angle - e) * 1.2]);
    painter.car({ pts, dist: [0, 0.12], length: 0.12 }, 0.06, 0, PAINT[i]);
  });
  Array.from({ length: 7 }, (_, i) => [x + Math.cos(i * 0.9) * 0.5, y + Math.sin(i * 0.9) * 0.5])
    .sort((a, b) => depthOf(a) - depthOf(b))
    .forEach((p) => painter.tree(p, 1.1));
}

export function paint(canvas, { roads, rings = [], zoom, center = [0, 0], heightAt, buildings = [], trees = [], frame, tint, rail }) {
  const ctx = canvas.getContext('2d');
  const scale = (canvas.width / canvas.clientWidth) * zoom;
  const painter = createPainter(ctx, { heightAt });
  const [cx, cy] = painter.toScreen(center);
  painter.clear(canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, canvas.width / 2 - cx * scale, canvas.height / 2 - cy * scale);

  const { points, approaches, junctions } = plan(roads, rings);
  if (tint) painter.tiles(...tint);
  if (rail) painter.rail(...rail);
  painter.surface(points);
  painter.marks(points, approaches);

  const random = createRandom();
  const signals = junctions.flatMap((junction) => {
    const lights = frame ? paintFrame(painter, junction, frame) : paintTraffic(painter, junction, random);
    if (!junction.ring) return lights;
    paintRing(painter, junction.nodes[0].pos);
    return [];
  });
  signals
    .sort((a, b) => depthOf(a.approach.pole.base) - depthOf(b.approach.pole.base))
    .forEach(({ approach, lights }) => painter.signal(approach, lights));
  trees.forEach((p) => painter.tree(p, 1.2));
  [...buildings].sort((a, b) => depthOf(a) - depthOf(b)).forEach((b) => painter.building(...b));
}
