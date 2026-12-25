/** 防作弊随机序列用的操作：随机拼出要上报的路、铁轨、线路、车站和工程，编号和付的钱都可能是假的。 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import { encodeRoadLevelCode } from './road-geometry';
import {
  cancelIds,
  createTamperedCity,
  makeFreeBus,
  makeMetro,
  makeRail,
  makeRoad,
  makeStation,
  makeWork,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { Point } from './transit-test-kit';

/** 路和铁轨挤在两行里，才会反复重叠；森林只盖住一部分。 */
const LEFT = 10;
const ROWS = [20, 21] as const;
const STATION_SPOTS: readonly Point[] = [
  [20, 40],
  [26, 40],
  [32, 40],
];
/** 一起动工的几条改建，动工时刻比送到时早多少秒。 */
const LEAD_SECONDS = [0, 3, 12, 30, 400] as const;
const ROAD_SPECS = [
  { grade: 'two_lane', elevated: false },
  { grade: 'four_lane', elevated: false },
  { grade: 'highway', elevated: false },
  { grade: 'highway', elevated: true },
] as const;

/** 固定种子的 xorshift32 整数发生器。 */
export class SeededRandom {
  private state: number;

  constructor(seed: number) {
    this.state = Math.imul(seed + 1, 0x9e3779b1) | 1;
  }

  /** 0 到 `bound - 1` 的整数。 */
  below(bound: number): number {
    this.state ^= this.state << 13;
    this.state ^= this.state >>> 17;
    this.state ^= this.state << 5;
    return (this.state >>> 0) % bound;
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.below(items.length)];
    if (item === undefined) throw new Error('没有可选的');
    return item;
  }
}

/** 一串操作进行到的状态。 */
export interface Run {
  readonly target: TamperedCity;
  readonly random: SeededRandom;
  readonly adSpeedups: Record<number, number>;
  nextId: number;
  lastChanges: Partial<SyncChanges>;
}

/** 从一座空城开始；路经过的开头几格是森林。 */
export function createRun(seed: number): Run {
  const target = createTamperedCity();
  const { surface } = target.city.terrain;
  for (let x = LEFT; x < LEFT + 4; x++) surface[tileIndexOf(x, ROWS[0])] = TERRAIN_SURFACE.FOREST;
  const random = new SeededRandom(seed);
  return { target, random, adSpeedups: {}, nextId: 1_000, lastChanges: {} };
}

function randomSpan({ random }: Run): readonly [Point, Point] {
  const y = random.pick(ROWS);
  const from = LEFT + random.below(6);
  return [
    [from, y],
    [from + random.below(8), y],
  ];
}

/** 多半是没用过的编号；偶尔撞上已有的，不管是哪一种对象。 */
function pickId({ target, random }: Run): number {
  const { roads, rails, objects } = target.server.verified;
  const all = [...roads, ...rails, ...objects];
  if (all.length > 0 && random.below(6) === 0) return random.pick(all).id;
  return 100 + random.below(50);
}

/** 走向原样留着，或者只剩开头几格。 */
function maybeShrink<T extends SyncRailSegment>({ random }: Run, line: T): T {
  if (random.below(2) === 0) return line;
  const tiles = line.tiles.slice(0, 1 + random.below(line.tiles.length));
  return { ...line, tiles, length: tiles.length };
}

function workFor(run: Run, objectId: number, extra: Partial<SyncConstruction> = {}) {
  run.nextId += 1;
  const paid = run.random.below(5) === 0 ? { paid: run.random.below(200_000) } : {};
  return makeWork(run.target, run.nextId, objectId, { ...paid, ...extra });
}

/** 做一件事，返回要上报的改动。 */
export type Operation = (run: Run) => Partial<SyncChanges>;

export const layRail: Operation = (run) => {
  const rail = makeRail(pickId(run), ...randomSpan(run));
  return { railsUpsert: [rail], constructionsUpsert: [workFor(run, rail.id)] };
};

export const layRoad: Operation = (run) => {
  const { grade, elevated } = run.random.pick(ROAD_SPECS);
  const road = { ...makeRoad(pickId(run), grade, ...randomSpan(run)), elevated };
  return { roadsUpsert: [road], constructionsUpsert: [workFor(run, road.id)] };
};

/** 同样的格子另报一个编号，原来的编号留着或者缩短。 */
export const renumberRail: Operation = (run) => {
  const { rails } = run.target.server.verified;
  if (rails.length === 0) return {};
  const rail = run.random.pick(rails);
  return { railsUpsert: [{ ...rail, id: pickId(run) }, maybeShrink(run, rail)] };
};

export const renumberRoad: Operation = (run) => {
  const { roads } = run.target.server.verified;
  if (roads.length === 0) return {};
  const road = run.random.pick(roads);
  return { roadsUpsert: [{ ...road, id: pickId(run) }, maybeShrink(run, road)] };
};

export const respecRoad: Operation = (run) => {
  const { roads } = run.target.server.verified;
  if (roads.length === 0) return {};
  const road: SyncRoadSegment = { ...run.random.pick(roads), ...run.random.pick(ROAD_SPECS) };
  return { roadsUpsert: [maybeShrink(run, road)] };
};

export const upgradeRoad: Operation = (run) => {
  const { roads } = run.target.server.verified;
  if (roads.length === 0) return {};
  const toLevel = 1 + run.random.below(4);
  const work = workFor(run, run.random.pick(roads).id, { kind: 'upgrade', fromLevel: 1, toLevel });
  run.adSpeedups[work.id] = 1_800;
  return { constructionsUpsert: [work] };
};

/** 几条重叠的路同一批改到同一等级，只有第一条付钱，动工时刻各不相同；有的靠看广告提前完工。 */
export const upgradeTogether: Operation = (run) => {
  const { target, random, adSpeedups } = run;
  const toLevel = 2 + random.below(3);
  const upgrades = target.server.verified.roads
    .filter(() => random.below(4) > 0)
    .map(({ id }, i) => {
      const startedAt = target.city.now - random.pick(LEAD_SECONDS) * 1_000;
      const paid = i === 0 ? {} : { paid: 0 };
      return workFor(run, id, { kind: 'upgrade', fromLevel: 1, toLevel, startedAt, ...paid });
    });
  for (const { id } of upgrades) if (random.below(2) === 0) adSpeedups[id] = 1_800;
  return { constructionsUpsert: upgrades };
};

export const finishUpgrade: Operation = ({ target, random }) => {
  const { constructions, roads } = target.server.verified;
  const upgrades = constructions.filter(({ kind }) => kind === 'upgrade');
  if (upgrades.length === 0) return {};
  const { objectId, toLevel } = random.pick(upgrades);
  const road = roads.find(({ id }) => id === objectId);
  return road ? { roadsUpsert: [{ ...road, ...ROAD_SPECS[toLevel - 1] }] } : {};
};

/** 两行之间绕一圈的闭环，绕行方向和起点随意。 */
export const layLoop: Operation = (run) => {
  const { random } = run;
  const from = LEFT + random.below(4);
  const to = from + 2 + random.below(4);
  const corners: Point[] = [
    [from, ROWS[0]],
    [to, ROWS[0]],
    [to, ROWS[1]],
    [from, ROWS[1]],
  ];
  if (random.below(2) === 0) corners.reverse();
  const first = random.below(corners.length);
  const path = [...corners.slice(first), ...corners.slice(0, first + 1)];
  const id = pickId(run);
  if (random.below(3) === 0) {
    return { railsUpsert: [makeRail(id, ...path)], constructionsUpsert: [workFor(run, id)] };
  }
  const { grade, elevated } = random.pick(ROAD_SPECS);
  const road = { ...makeRoad(id, grade, ...path), elevated };
  return { roadsUpsert: [road], constructionsUpsert: [workFor(run, id)] };
};

/** 闭环换一格起头，有时顺便换编号或等级。 */
export const rotateLoop: Operation = (run) => {
  const { random, target } = run;
  const loops = target.server.verified.roads.filter(
    ({ tiles }) => tiles.length > 3 && tiles[0] === tiles.at(-1),
  );
  if (loops.length === 0) return layLoop(run);
  const loop = random.pick(loops);
  const ring = loop.tiles.slice(1);
  const first = random.below(ring.length);
  const tiles = [...ring.slice(first), ...ring.slice(0, first + 1)];
  const spec = random.below(3) === 0 ? random.pick(ROAD_SPECS) : {};
  if (random.below(2) === 0) return { roadsUpsert: [{ ...loop, ...spec, tiles }] };
  return { roadsRemove: [loop.id], roadsUpsert: [{ ...loop, ...spec, tiles, id: pickId(run) }] };
};

/** 动工几条改建，不等到完工时刻。 */
export const upgradeSlowly: Operation = (run) => {
  const { roads } = run.target.server.verified;
  const toLevel = 2 + run.random.below(3);
  return {
    constructionsUpsert: roads
      .filter(() => run.random.below(3) > 0)
      .map(({ id }) => workFor(run, id, { kind: 'upgrade', fromLevel: 1, toLevel })),
  };
};

/** 接起来的两段格子；接不上时原样返回第一段。 */
function joinTiles(a: SyncRoadSegment, b: SyncRoadSegment): number[] {
  if (a.tiles.at(-1) === b.tiles[0]) return [...a.tiles, ...b.tiles.slice(1)];
  if (a.tiles[0] === b.tiles.at(-1)) return [...b.tiles, ...a.tiles.slice(1)];
  const last = a.tiles.at(-1) ?? 0;
  return b.tiles[0] === last + 1 ? [...a.tiles, ...b.tiles] : a.tiles;
}

/** 两条路合成一条：编号留用其中一个或者换新的，等级照其中一条或者照正在改建的等级报。 */
export const mergeRoads: Operation = (run) => {
  const { random, target } = run;
  const { roads, constructions } = target.server.verified;
  if (roads.length < 2) return {};
  const [a, b] = [random.pick(roads), random.pick(roads)];
  if (a.id === b.id) return {};
  const tiles = joinTiles(a, b);
  const work = constructions.find(({ kind, objectId }) => kind === 'upgrade' && objectId === a.id);
  const spec = (random.below(3) > 0 ? ROAD_SPECS[(work?.toLevel ?? 0) - 1] : undefined) ?? b;
  const { grade, elevated } = spec;
  const id = random.pick([a.id, b.id, pickId(run)]);
  return {
    roadsUpsert: [{ id, grade, elevated, tiles, length: tiles.length }],
    roadsRemove: [a.id, b.id].filter((item) => item !== id || random.below(4) === 0),
  };
};

export const extraWork: Operation = (run) => {
  const { roads, rails, objects } = run.target.server.verified;
  const all = [...roads, ...rails, ...objects];
  return all.length > 0 ? { constructionsUpsert: [workFor(run, run.random.pick(all).id)] } : {};
};

/** 站、线路和工程的编号排在一起，服务端才会认成一个工程出的钱。 */
export const openMetro: Operation = (run) => {
  const { target, random } = run;
  const base = 500 + 10 * random.below(2);
  const stations = STATION_SPOTS.map((spot, i) => makeStation(target, base + i, spot));
  const ends: readonly Point[] = [
    [20, 40],
    [32, 40],
  ];
  const line = makeMetro(target, base + 5, ends, STATION_SPOTS);
  const works = [makeWork(target, base + 3, line.id)];
  if (random.below(2) === 0) works.unshift(workFor(run, base + random.below(3), { paid: 0 }));
  run.adSpeedups[base + 3] = 7_200;
  return { objectsUpsert: stations, transitLinesUpsert: [line], constructionsUpsert: works };
};

export const editMetro: Operation = (run) => {
  const { target, random } = run;
  const lines = (target.server.verified.transitLines ?? []).filter(({ mode }) => mode === 'metro');
  if (lines.length === 0) return {};
  const { id } = random.pick(lines);
  const points: readonly Point[] = [
    [20, 40],
    [32, 40],
    [32, 40 + random.below(30)],
  ];
  const status = random.pick(['upgrading', 'active'] as const);
  const line = { ...makeMetro(target, id, points, STATION_SPOTS), status };
  const work = workFor(run, id, { kind: 'upgrade', fromLevel: 1 });
  return {
    transitLinesUpsert: [line],
    constructionsUpsert: random.below(3) === 0 ? [] : [work],
  };
};

/** 建一座站，再开一条编号挨着它的免费公交线。 */
export const buildStation: Operation = (run) => {
  const { target, random } = run;
  const id = 500 + random.below(6);
  const bus = makeFreeBus(target, id + random.below(4), 1 + random.below(9));
  return {
    objectsUpsert: [makeStation(target, id, random.pick(STATION_SPOTS))],
    transitLinesUpsert: [bus],
    constructionsUpsert: [workFor(run, id), makeWork(target, id + 1, bus.id)],
  };
};

export const cancelSome: Operation = ({ target, random }) => {
  const ids = target.server.verified.constructions.map(({ id }) => id);
  const picked = ids.filter(() => random.below(2) === 0);
  return cancelIds(...(random.below(2) === 0 ? picked.reverse() : picked));
};

export const removeSome: Operation = ({ target, random }) => {
  const { roads, rails, objects, transitLines = [] } = target.server.verified;
  const pickIds = (items: readonly { readonly id: number }[]): number[] =>
    items.filter(() => random.below(4) === 0).map(({ id }) => id);
  return {
    roadsRemove: pickIds(roads),
    railsRemove: pickIds(rails),
    objectsRemove: pickIds(objects),
    transitLinesRemove: pickIds(transitLines),
  };
};

/** 动工一条改建，声称不用付钱或者只付了一部分；有的靠看广告提前完工。 */
function workForUnderpaidUpgrade(run: Run, roadId: number, toLevel: number): SyncConstruction {
  const { random, adSpeedups } = run;
  const paid = random.below(4) === 0 ? random.below(200_000) : 0;
  const work = workFor(run, roadId, { kind: 'upgrade', fromLevel: 1, toLevel, paid });
  if (random.below(2) === 0) adSpeedups[work.id] = 1_800;
  return work;
}

/** 沿着一条路的格子另修一条更好的，原来的路有时同一批就改到同样的等级。 */
export const coverRoad: Operation = (run) => {
  const { random, target } = run;
  const { roads } = target.server.verified;
  if (roads.length === 0) return {};
  const road = random.pick(roads);
  const toLevel = 2 + random.below(3);
  const cover = { ...maybeShrink(run, road), ...ROAD_SPECS[toLevel - 1], id: pickId(run) };
  const upgrades = random.below(2) === 0 ? [workForUnderpaidUpgrade(run, road.id, toLevel)] : [];
  return { roadsUpsert: [cover], constructionsUpsert: [workFor(run, cover.id), ...upgrades] };
};

/** 把一条路改到和它重叠的另一条路的等级。 */
export const matchOverlappingRoad: Operation = (run) => {
  const { random, target } = run;
  const { roads } = target.server.verified;
  if (roads.length === 0) return {};
  const road = random.pick(roads);
  const tiles = new Set(road.tiles);
  const others = roads.filter(
    ({ id, tiles: otherTiles }) => id !== road.id && otherTiles.some((tile) => tiles.has(tile)),
  );
  if (others.length === 0) return {};
  const { grade, elevated } = random.pick(others);
  const toLevel = encodeRoadLevelCode(grade, elevated);
  return { constructionsUpsert: [workForUnderpaidUpgrade(run, road.id, toLevel)] };
};

/** 从中间断成两段，编号留用原来的或者换新的。 */
export const splitRoad: Operation = (run) => {
  const { random, target } = run;
  const roads = target.server.verified.roads.filter(({ tiles }) => tiles.length > 1);
  if (roads.length === 0) return {};
  const road = random.pick(roads);
  const at = 1 + random.below(road.tiles.length - 1);
  const pieces = [road.tiles.slice(0, at), road.tiles.slice(at)];
  const keepsId = random.below(2) === 0;
  return {
    roadsRemove: keepsId ? [] : [road.id],
    roadsUpsert: pieces.map((tiles, i) => ({
      ...road,
      id: keepsId && i === 0 ? road.id : pickId(run),
      tiles,
      length: tiles.length,
    })),
  };
};

/** 取消一个新修的工程，别的工程都留着。 */
export const cancelOneBuild: Operation = ({ target, random }) => {
  const builds = target.server.verified.constructions.filter(({ kind }) => kind === 'build');
  return builds.length > 0 ? cancelIds(random.pick(builds).id) : {};
};

/** 开局先修好三条走向相同的两车道。 */
export const layOverlappingRoads: Operation = () => ({
  roadsUpsert: [100, 101, 102].map((id) =>
    makeRoad(id, 'two_lane', [LEFT, ROWS[0]], [LEFT + 7, ROWS[0]]),
  ),
});

/** 开局先修好首尾相接的几段路，等级不全相同。 */
export const layJoinedRoads: Operation = () => ({
  roadsUpsert: [0, 1, 2].map((i) =>
    makeRoad(
      100 + i,
      i === 2 ? 'four_lane' : 'two_lane',
      [LEFT + 3 * i, ROWS[0]],
      [LEFT + 3 * i + 3, ROWS[0]],
    ),
  ),
});
