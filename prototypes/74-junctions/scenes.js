// 每一页出图的内容：路、镜头、灯色、车和气泡。
import { paint, COLORS, D, FOOTPRINT, RED } from './paint.js';

const road = (kind, ...path) => ({ kind, path });
/** 从 (0,0) 往几个方向各出一条路；fours 里的方向是四车道。 */
const star = (dirs, fours = [], n = 5) => dirs.map((d) => road(fours.includes(d) ? 'four' : 'two', [0, 0], [D[d][0] * n, D[d][1] * n]));
const CROSS = star([0, 2, 4, 6]);
const WIDE = star([0, 2, 4, 6], [0, 2, 4, 6]);
const AT_ORIGIN = { rings: [[0, 0]] };

/** 每种路口形状；near 是近景页里的缩放，没有的不进近景页。 */
const SHAPES = [
  { title: '十字', roads: CROSS, near: 7 },
  { title: '斜十字', roads: star([1, 3, 5, 7]) },
  { title: '丁字', roads: star([0, 2, 4]) },
  { title: '斜丁字', roads: star([1, 3, 5]) },
  { title: '45° 三岔', roads: star([0, 1, 4]), near: 7 },
  { title: '45° 四岔', roads: star([0, 1, 4, 5]) },
  { title: 'Y 形', roads: star([0, 3, 5]) },
  { title: '箭头形', roads: star([1, 2, 3]) },
  { title: '一侧三条', roads: star([0, 1, 2, 4]) },
  { title: '四车道十字', roads: WIDE, near: 7 },
  { title: '四车道接两车道', roads: star([0, 2, 4, 6], [0, 4]) },
  { title: '四车道 45°', roads: star([0, 1, 4], [0, 1, 4]) },
  { title: '斜路在格角交叉', roads: [road('two', [-4, -4], [5, 5]), road('two', [5, -4], [-4, 5])], center: [0.5, 0.5] },
  { title: '隔 1 格合并', roads: [road('two', [-5, 0], [6, 0]), road('two', [-1, -5], [-1, 5]), road('two', [1, -5], [1, 5])], near: 7 },
  { title: '相邻合并', roads: [road('two', [-5, 0], [6, 0]), road('two', [0, 0], [0, -5]), road('two', [1, 0], [1, 5])] },
  { title: '五岔放不下环岛', roads: star([0, 2, 3, 4, 6]) },
  { title: '五岔环岛', roads: star([0, 2, 3, 4, 6]), ...AT_ORIGIN, near: 4.6 },
  { title: '八岔环岛', roads: star([0, 1, 2, 3, 4, 5, 6, 7]), ...AT_ORIGIN },
  { title: '四车道环岛', roads: star([0, 2, 4, 6], [0, 4]), ...AT_ORIGIN, near: 4.6 },
  { title: '弯道接路口', roads: [road('two', [-5, 0], [1, 0], [5, 4]), road('two', [0, -5], [0, 5])] },
];

/** 一小片城：方格路网、四车道主路、一条斜路、一个大环岛。 */
function town() {
  const row = (kind, y) => road(kind, [-12, y], [14, y]);
  const column = (kind, x) => road(kind, [x, -12], [x, 14]);
  const roads = [row('four', 0), row('two', -7), row('two', 7), column('two', -7), column('two', 0), column('four', 7), road('two', [0, 7], [7, 14])];
  const blocks = [-6, 1, 8].flatMap((x) => [-6, 1, 8].map((y) => [x, y])).filter(([x, y]) => x !== 1 || y !== 8);
  const lots = blocks.flatMap(([x, y]) => [[0, 0], [2, 0], [4, 0], [0, 2], [4, 2], [0, 4], [2, 4], [4, 4]].map(([dx, dy]) => [x + dx, y + dy]));
  const isOffRing = ([x, y]) => Math.abs(x + 0.5) >= 3.5 || Math.abs(y - 6.5) >= 3.5;
  // 路口朝镜头一侧的角上种树不盖楼，镜头里能看到路口
  const isPark = ([x, y], i) => i % 5 === 0 || (x % 7 === 5 && y % 7 === 5);
  const buildings = [];
  const trees = [];
  lots.filter(isOffRing).forEach(([x, y], i) => {
    if (isPark([x, y], i)) trees.push([x, y], [x + 0.8, y + 0.4]);
    else buildings.push([x + 0.05, y + 0.05, 1.9, 1.9, 8 + ((i * 7) % 4) * 4, COLORS[(i * 3) % COLORS.length]]);
  });
  return { roads, rings: [[0, 7]], buildings, trees };
}

/** 东西向和南北向各给一组灯：[直行右转, 左转]。 */
const lights = (eastWest, northSouth) => ({ 0: eastWest, 4: eastWest, 2: northSouth, 6: northSouth });
const queue = (dirs, lane = 0) => dirs.flatMap((from) => [{ from, lane }, { from, lane, back: 0.3 }]);
const go = (from, to, t, lane = 0) => ({ from, to, t, lane });
const BOTH_RED = ['red', 'red'];
/** 一个周期里的关键时刻。 */
const CYCLE = [
  { title: '两车道 0 秒：东西向绿灯，左转车等对面直行', roads: CROSS, frame: { lights: lights(['green'], ['red']), cars: [go(4, 0, 0.25), go(0, 2, 0.28), ...queue([2, 6])] } },
  { title: '两车道 4 秒：黄灯，没过线的车停下', roads: CROSS, frame: { lights: lights(['yellow'], ['red']), cars: [go(0, 2, 0.75), { from: 4 }, ...queue([2, 6])] } },
  { title: '两车道 5 秒：四面都红，等路口清空', roads: CROSS, frame: { lights: lights(['red'], ['red']), cars: [{ from: 4 }, { from: 0 }, ...queue([2, 6])] } },
  { title: '两车道 7 秒：换南北向绿灯', roads: CROSS, frame: { lights: lights(['red'], ['green']), cars: [go(6, 2, 0.3), go(2, 6, 0.3), ...queue([0, 4])] } },
  { title: '四车道：直行绿灯，左转灯红', roads: WIDE, frame: { lights: lights(['green', 'red'], BOTH_RED), cars: [go(4, 0, 0.5), go(0, 4, 0.5), ...queue([0, 4], 1), ...queue([2, 6]), ...queue([2, 6], 1)] } },
  { title: '四车道：左转灯绿，直行灯红', roads: WIDE, frame: { lights: lights(['red', 'green'], BOTH_RED), cars: [go(4, 6, 0.3, 1), go(0, 2, 0.3, 1), ...queue([0, 4]), ...queue([2, 6]), ...queue([2, 6], 1)] } },
];

const CONDEMNED = [RED, '#e58a7c', '#c96a5c'];
/** 路口四周的楼，前两栋压在环岛占地上。 */
const HOUSES = [[1, -2], [-3, 1], [3, 1], [3, -3], [-3, -3], [1, 3]].map(([x, y], i) => [x, y, 1.9, 1.9, 16 + i * 3, i < 2 ? CONDEMNED : COLORS[i % COLORS.length]]);
const NEEDED = [FOOTPRINT, '#fff2a8', 0.55];
const TO_RING = '换成 环岛 · ¥600';
const BUBBLES = [
  { title: 'E8 旁边没有楼', roads: CROSS, tint: NEEDED, bubble: { title: '红绿灯', button: TO_RING } },
  { title: 'E8 占地上有楼', roads: CROSS, tint: NEEDED, buildings: HOUSES, bubble: { title: '红绿灯', note: '拆 2 栋楼，搬走 48 人', button: TO_RING } },
  { title: 'E8 放不下（有铁路）', roads: star([0, 2, 6]), tint: [FOOTPRINT, RED, 0.3], rail: [[-2, -6], [-2, 6]], bubble: { title: '红绿灯', note: '旁边有铁路，放不下', button: TO_RING, isDisabled: true } },
  { title: 'E8 现在是环岛', roads: CROSS, ...AT_ORIGIN, bubble: { title: '环岛', button: '换成 红绿灯 · ¥100' } },
];

/** 东西向的路从低处上到高处，x 走 2 格升高 12 像素。 */
const slope = ([x]) => 12 * Math.min(1, Math.max(0, (x - 1.5) / 2));

/** 每一页：列数、每格画面的尺寸、各格场景。 */
const PAGES = {
  shapes: { columns: 5, size: [300, 220], scenes: SHAPES.map((shape) => ({ zoom: 3.1, ...shape })) },
  detail: { columns: 3, size: [480, 330], scenes: SHAPES.filter(({ near }) => near).map((shape) => ({ ...shape, zoom: shape.near })) },
  phone: { columns: 3, size: [390, 700], scenes: [0.85, 1.5, 2].map((zoom) => ({ title: `缩放 ${zoom}`, ...town(), center: [3, 3], zoom })) },
  slope: { columns: 1, size: [700, 420], scenes: [{ title: '坡上的路', roads: [road('two', [-4, 0], [6, 0]), road('four', [-4, 3], [6, 3])], center: [1.5, 1.5], zoom: 4, heightAt: slope }] },
  cycle: { columns: 3, size: [440, 310], scenes: CYCLE.map((scene) => ({ ...scene, zoom: 6 })) },
  ui: { columns: 4, size: [330, 420], scenes: BUBBLES.map((scene) => ({ ...scene, center: [-0.5, -0.5], zoom: 2 })) },
};

function bubbleHtml({ title, note, button, isDisabled = false }) {
  const noteHtml = note ? `<p class="${isDisabled ? 'reason' : 'cost'}">${note}</p>` : '';
  return `<div class="bubble">${title}${noteHtml}<div class="button${isDisabled ? ' disabled' : ''}">${button}</div></div>`;
}

export function render(name) {
  const { columns, size: [width, height], scenes } = PAGES[name];
  document.body.style.gridTemplateColumns = `repeat(${columns}, max-content)`;
  for (const scene of scenes) {
    const box = document.createElement('section');
    box.innerHTML = `<canvas width="${width * 2}" height="${height * 2}" style="width:${width}px;height:${height}px"></canvas><b>${scene.title}</b>${scene.bubble ? bubbleHtml(scene.bubble) : ''}`;
    document.body.append(box);
    paint(box.firstChild, scene);
  }
  document.documentElement.dataset.ready = 'true';
}
