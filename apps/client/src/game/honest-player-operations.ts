/** 正常玩家的随机序列共用的操作：画路、画铁轨、换等级、拆除、撤销和取消。 */

import {
  type CitySimState,
  isForestCleared,
  listRailSegments,
  listRoadSegments,
  listRoundaboutTiles,
  SIM_MAP_SIZE,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { ActiveBuildTool } from './build-catalog';
import type { BuildConfirmResult } from './build-types';
import {
  compareBothEnds,
  doRectsOverlap,
  draw,
  type HonestCity,
  type Point,
  rectTiles,
} from './honest-player-test-kit';

/** 随机操作都落在这一块里，才会反复重叠。 */
export const AREA = { left: 30, top: 30, size: 24 } as const;
export const FOREST = [...rectTiles([34, 34], [44, 50]), ...rectTiles([48, 30], [52, 40])];
/** 比最长的工期还长。 */
export const LONG_WAIT_SEC = 4_000;

/** 固定种子的 xorshift 随机数。 */
export class SeededRandom {
  private state: number;

  constructor(seed: number) {
    this.state = Math.imul(seed, 0x9e3779b1) | 1;
  }

  below(limit: number): number {
    this.state ^= this.state << 13;
    this.state ^= this.state >>> 17;
    this.state ^= this.state << 5;
    return (this.state >>> 0) % limit;
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.below(items.length)];
    if (item === undefined) throw new Error('没有可选的');
    return item;
  }
}

/** 一个随机序列进行到的状态。 */
export interface Run {
  readonly city: HonestCity;
  readonly random: SeededRandom;
  /** 断网时攒着改动不发。 */
  isOnline: boolean;
}

/** 做一件事，返回做了什么，失败时用来重现。 */
export type Operation = (run: Run) => string;

/** 一个序列的结果：做过的事；两端的钱对不上时说明差在哪里。 */
export interface RandomPlayerResult {
  readonly log: readonly string[];
  readonly mismatch: string | undefined;
}

/** 能画的一种线；高架和地面高速是同一个工具，分开写。 */
export type LineKind = 'two_lane' | 'four_lane' | 'highway' | 'elevated' | 'rail_track';

/** 沿折线画一笔指定的线并确认。 */
export function drawLine(
  city: HonestCity,
  kind: LineKind,
  path: readonly [Point, ...Point[]],
): BuildConfirmResult {
  if (kind !== 'highway' && kind !== 'elevated') return draw(city, kind, path);
  city.controller.selectTool('highway');
  city.controller.setHighwayElevated(kind === 'elevated');
  return draw(city, 'highway', path);
}

interface LayeredLine {
  readonly id: number;
  /** 普通路、地面高速、高架和铁轨各是一层。 */
  readonly layer: 'normal' | 'highway' | 'elevated' | 'rail';
  readonly tiles: ReadonlySet<number>;
}

function listLayeredLines(state: CitySimState): LayeredLine[] {
  const getRoadLayer = (isHighway: boolean, isElevated: boolean): LayeredLine['layer'] => {
    if (isElevated) return 'elevated';
    return isHighway ? 'highway' : 'normal';
  };
  return [
    ...listRoadSegments(state).map(({ id, grade, elevated, tiles }) => ({
      id,
      layer: getRoadLayer(grade === 'highway', elevated),
      tiles: new Set(tiles),
    })),
    ...listRailSegments(state).map(({ id, tiles }) => ({
      id,
      layer: 'rail' as const,
      tiles: new Set(tiles),
    })),
  ];
}

function isCrossedByOtherLayer(line: LayeredLine, lines: readonly LayeredLine[]): boolean {
  return lines.some(
    ({ layer, tiles }) => layer !== line.layer && [...line.tiles].some((tile) => tiles.has(tile)),
  );
}

function hasOverlappingRamps(state: CitySimState): boolean {
  const ramps = [...state.facilities.values()].filter(({ kind }) => kind === 'transport_facility');
  return ramps.some((a, i) => ramps.slice(i + 1).some((b) => doRectsOverlap(a, b)));
}

/** 路口周围放得下环岛的格子；换环岛清出来的空地都在这里面。 */
function collectJunctionSurroundings({ intersections }: CitySimState): Set<number> {
  return new Set([...intersections.tileToSlot.keys()].flatMap(listRoundaboutTiles));
}

function hasVacatedForest(state: CitySimState): boolean {
  const lines = listLayeredLines(state);
  const surroundings = collectJunctionSurroundings(state);
  return FOREST.some(
    (tile) =>
      isForestCleared(state, tile) &&
      !surroundings.has(tile) &&
      (state.facilityGrid[tile] ?? 0) === 0 &&
      !lines.some(({ tiles }) => tiles.has(tile)),
  );
}

/**
 * 城市到了两端接下来会对不上的状态，序列就到此为止：
 * - 立交和匝道占地重叠，服务端不收后一个。
 * - 路口周围以外清过的林地空了出来，再修再撤销时，两端恢复的不是同一格。
 */
export function isBeyondScope({ session }: HonestCity): boolean {
  const state = session.getState();
  return hasOverlappingRamps(state) || hasVacatedForest(state);
}

/** 两端的钱对不上时说明差在哪里；还有改动没送到时只看有没有截断。 */
export function describeMismatch({ city }: Run): string | undefined {
  const { client, server, clips } = compareBothEnds(city);
  const isSynced = city.sync.getStatus().pendingBatchCount === 0;
  if (clips.length === 0 && (!isSynced || client === server)) return undefined;
  return `客户端 ${String(client)} 服务端 ${String(server)} ${clips.join()}`;
}

export function toPoint(tile: number): Point {
  return [tileXOf(tile, SIM_MAP_SIZE), tileYOf(tile, SIM_MAP_SIZE)];
}

export function randomPoint({ random }: Run): Point {
  return [AREA.left + 2 * random.below(AREA.size / 2), AREA.top + 2 * random.below(AREA.size / 2)];
}

/** 两到四个拐点的折线，有时原路往回走。 */
function randomPath(run: Run): [Point, ...Point[]] {
  const points: [Point, ...Point[]] = [randomPoint(run), randomPoint(run)];
  for (let i = run.random.below(3); i > 0; i--) {
    points.push(run.random.below(3) === 0 ? run.random.pick(points) : randomPoint(run));
  }
  return points;
}

export function drawTrack(
  { city }: Run,
  tool: ActiveBuildTool,
  path: readonly [Point, ...Point[]],
): string {
  return `${tool} ${JSON.stringify(path)} ${String(draw(city, tool, path).ok)}`;
}

export const drawRoad: Operation = (run) => {
  const tool = run.random.pick(['two_lane', 'four_lane', 'four_lane', 'highway'] as const);
  run.city.controller.selectTool(tool);
  run.city.controller.setHighwayElevated(run.random.below(3) === 0);
  return drawTrack(run, tool, randomPath(run));
};

export const drawRail: Operation = (run) => drawTrack(run, 'rail_track', randomPath(run));

/** 沿着已有的一条路换等级。 */
export const upgradeRoad: Operation = (run) => {
  const { roads } = run.city.session.getRenderSnapshot(run.city.now);
  if (roads.length === 0) return '没有路可换等级';
  const { tiles } = run.random.pick(roads);
  const tool = run.random.pick(['two_lane', 'four_lane', 'highway'] as const);
  return `换等级 ${drawTrack(run, tool, [toPoint(tiles[0] ?? 0), toPoint(tiles.at(-1) ?? 0)])}`;
};

export const undo: Operation = ({ city }) =>
  `撤销 ${String(city.controller.undoLast(city.now).ok)}`;

/**
 * 断网时能取消的工程：还能全额退，服务端按收到的时刻算也一样。
 *
 * 还没上报就抵消的工程，服务端没有见过。被别的层跨过的线，和清过林的立交、匝道、地铁站，后来的线
 * 在这里少付或多付过钱，服务端找不到来由，所以不取消。
 */
function canCancelOffline(
  { session, now }: HonestCity,
  { objectId, undoUntil }: { readonly objectId: number; readonly undoUntil: number },
): boolean {
  if (now > undoUntil) return false;
  const state = session.getState();
  const lines = listLayeredLines(state);
  const line = lines.find(({ id }) => id === objectId);
  return line
    ? !isCrossedByOtherLayer(line, lines)
    : !FOREST.some((tile) => isForestCleared(state, tile));
}

export const cancel: Operation = ({ city, random, isOnline }) => {
  const works = [...city.session.getState().constructions.values()].filter(
    (c) =>
      c.kind !== 'demolish' && city.now < c.finishAt && (isOnline || canCancelOffline(city, c)),
  );
  if (works.length === 0) return '没有工程可取消';
  const { id, objectId } = random.pick(works);
  const result = city.controller.cancelConstructionSite(id, city.now);
  return `取消 ${String(id)} 对象 ${String(objectId)} ${String(result.ok && result.refunded)}`;
};

export const demolish: Operation = (run) => {
  const [x0, y0] = randomPoint(run);
  const { controller, now } = run.city;
  controller.selectTool('demolish');
  if (run.random.below(2) === 0) controller.tapDemolishTile(x0, y0);
  else controller.selectDemolishRect({ x0, y0, x1: x0 + 6, y1: y0 + 6 });
  const { ok } = controller.confirmDemolish(now);
  if (!ok) controller.discardPreview();
  return `拆除 ${String(x0)},${String(y0)} ${String(ok)}`;
};
