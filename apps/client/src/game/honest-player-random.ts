/** 正常玩家随便修、随便反悔的随机序列；同一个种子每次都一样。 */

import {
  type CitySimState,
  isForestCleared,
  listRailSegments,
  listRoadSegments,
  listTransitLines,
  SIM_MAP_SIZE,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { ActiveBuildTool } from './build-catalog';
import {
  compareBothEnds,
  createForestTerrain,
  createHonestCity,
  doRectsOverlap,
  draw,
  type HonestCity,
  pass,
  type Point,
  rectTiles,
} from './honest-player-test-kit';

const STEPS = 24;
const AREA = { left: 30, top: 30, size: 24 } as const;
const FOREST = [...rectTiles([34, 34], [44, 50]), ...rectTiles([48, 30], [52, 40])];
/** 比最长的工期还长。 */
const LONG_WAIT_SEC = 4_000;

/** 固定种子的 xorshift 随机数。 */
class SeededRandom {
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

interface Run {
  readonly city: HonestCity;
  readonly random: SeededRandom;
  /** 断网时攒着改动不发。 */
  isOnline: boolean;
}

/** 做一件事，返回做了什么，失败时用来重现。 */
type Operation = (run: Run) => string;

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

function hasHighwayOverUpgrade(state: CitySimState, lines: readonly LayeredLine[]): boolean {
  const upgradingIds = new Set(
    [...state.constructions.values()]
      .filter(({ kind }) => kind === 'upgrade')
      .map(({ objectId }) => objectId),
  );
  const highways = lines.filter(({ layer }) => layer === 'highway');
  return lines.some(
    (line) =>
      upgradingIds.has(line.id) &&
      line.layer !== 'highway' &&
      isCrossedByOtherLayer(line, highways),
  );
}

function hasVacatedForest(state: CitySimState, lines: readonly LayeredLine[]): boolean {
  return FOREST.some(
    (tile) =>
      isForestCleared(state, tile) &&
      (state.facilityGrid[tile] ?? 0) === 0 &&
      !lines.some(({ tiles }) => tiles.has(tile)),
  );
}

/**
 * 城市到了两端接下来会对不上的状态，序列就到此为止：
 * - 立交和匝道占地重叠，服务端不收后一个。
 * - 改建中的路上跨过了地面高速，完工时服务端多收一次过桥的钱。
 * - 清过的林地空了出来，再修再撤销时，两端恢复的不是同一格。
 */
function isBeyondScope({ session }: HonestCity): boolean {
  const state = session.getState();
  const lines = listLayeredLines(state);
  return (
    hasOverlappingRamps(state) ||
    hasHighwayOverUpgrade(state, lines) ||
    hasVacatedForest(state, lines)
  );
}

function toPoint(tile: number): Point {
  return [tileXOf(tile, SIM_MAP_SIZE), tileYOf(tile, SIM_MAP_SIZE)];
}

function randomPoint({ random }: Run): Point {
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

function drawTrack(
  { city }: Run,
  tool: ActiveBuildTool,
  path: readonly [Point, ...Point[]],
): string {
  return `${tool} ${JSON.stringify(path)} ${String(draw(city, tool, path).ok)}`;
}

const drawRoad: Operation = (run) => {
  const tool = run.random.pick(['two_lane', 'four_lane', 'four_lane', 'highway'] as const);
  run.city.controller.selectTool(tool);
  run.city.controller.setHighwayElevated(run.random.below(3) === 0);
  return drawTrack(run, tool, randomPath(run));
};

const drawRail: Operation = (run) => drawTrack(run, 'rail_track', randomPath(run));

/** 沿着已有的一条路换等级。 */
const upgradeRoad: Operation = (run) => {
  const { roads } = run.city.session.getRenderSnapshot(run.city.now);
  if (roads.length === 0) return '没有路可换等级';
  const { tiles } = run.random.pick(roads);
  const tool = run.random.pick(['two_lane', 'four_lane', 'highway'] as const);
  return `换等级 ${drawTrack(run, tool, [toPoint(tiles[0] ?? 0), toPoint(tiles.at(-1) ?? 0)])}`;
};

const undo: Operation = ({ city }) => `撤销 ${String(city.controller.undoLast(city.now).ok)}`;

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

const cancel: Operation = ({ city, random, isOnline }) => {
  const works = [...city.session.getState().constructions.values()].filter(
    (c) =>
      c.kind !== 'demolish' && city.now < c.finishAt && (isOnline || canCancelOffline(city, c)),
  );
  if (works.length === 0) return '没有工程可取消';
  const { id, objectId } = random.pick(works);
  const result = city.controller.cancelConstructionSite(id, city.now);
  return `取消 ${String(id)} 对象 ${String(objectId)} ${String(result.ok && result.refunded)}`;
};

const demolish: Operation = (run) => {
  const [x0, y0] = randomPoint(run);
  const { controller, now } = run.city;
  controller.selectTool('demolish');
  if (run.random.below(2) === 0) controller.tapDemolishTile(x0, y0);
  else controller.selectDemolishRect({ x0, y0, x1: x0 + 6, y1: y0 + 6 });
  const { ok } = controller.confirmDemolish(now);
  if (!ok) controller.discardPreview();
  return `拆除 ${String(x0)},${String(y0)} ${String(ok)}`;
};

/** 地铁线都从同一片地方过，站容易共用。 */
const drawMetro: Operation = (run) => {
  const offset = 10 * run.random.below(3);
  const isVertical = run.random.below(2) === 0;
  const toMapPoint = (along: number): Point =>
    isVertical ? [AREA.left + offset, AREA.top + along] : [AREA.left + along, AREA.top + offset];
  return drawTrack(run, 'metro_line', [toMapPoint(0), toMapPoint(20)]);
};

const editMetro: Operation = (run) => {
  const { controller, session, now } = run.city;
  const lines = listTransitLines(session.getState());
  if (lines.length === 0) return '没有线可改';
  const { id, path } = run.random.pick(lines);
  if (!controller.startTransitLineEdit(id).ok) return `线 ${String(id)} 正忙`;
  if (run.random.below(2) === 0) controller.tapTransitTile(...toPoint(run.random.pick(path)));
  else controller.appendSegmentFromEndpoint('end', ...randomPoint(run));
  const { ok } = controller.confirmPreview(now);
  if (!ok) controller.discardPreview();
  return `改线 ${String(id)} ${String(ok)}`;
};

const demolishMetro: Operation = ({ city, random }) => {
  const lines = listTransitLines(city.session.getState());
  if (lines.length === 0) return '没有线可拆';
  const { id } = random.pick(lines);
  return `拆线 ${String(id)} ${String(city.controller.demolishTransitLine(id, city.now).ok)}`;
};

/** 服务端从收到时算起工期，所以断网时只过几秒，不让断网时动工的工程先完工。 */
const wait: Operation = ({ city, random, isOnline }) => {
  const seconds = random.pick(isOnline ? [1, 3, 12, 60, LONG_WAIT_SEC] : [1, 2, 3]);
  pass(city, seconds);
  return `过 ${String(seconds)} 秒`;
};

const toggleNetwork: Operation = (run) => {
  run.isOnline = !run.isOnline;
  return run.isOnline ? '联网' : '断网';
};

const REGRET: readonly Operation[] = [undo, cancel, cancel, cancel, wait, wait, toggleNetwork];
const TRACKS: readonly Operation[] = [drawRoad, drawRoad, drawRail, upgradeRoad, demolish];

/** 每一类序列里会做的事，出现几次就有几份机会。 */
export const THEMES = {
  路和铁轨: [...TRACKS, drawRoad, drawRail, ...REGRET],
  地铁: [drawMetro, drawMetro, editMetro, editMetro, demolishMetro, ...REGRET],
  全部: [...TRACKS, drawMetro, editMetro, demolishMetro, ...REGRET],
} as const satisfies Record<string, readonly Operation[]>;

export type ThemeName = keyof typeof THEMES;

/** 把断网时攒的改动一次发出去，等断网时动工的都完工。 */
async function catchUp({ city }: Run): Promise<void> {
  await city.sync.syncNow();
  pass(city, LONG_WAIT_SEC);
  await city.sync.syncNow();
}

/** 做一步；断网时的取消和撤销要上报时立刻联网，服务端才按同一时刻折算退款。 */
async function runStep(run: Run, operations: readonly Operation[]): Promise<string> {
  const { sync } = run.city;
  const operation = run.random.pick(operations);
  const pendingBefore = sync.getStatus().pendingBatchCount;
  const done = operation(run);
  const isReconnected = operation === toggleNetwork && run.isOnline;
  const isRefund = operation === undo || operation === cancel;
  const mustReport = isRefund && sync.getStatus().pendingBatchCount > pendingBefore;
  if (isReconnected || (mustReport && !run.isOnline)) await catchUp(run);
  else if (run.isOnline) await sync.syncNow();
  return done;
}

function describeMismatch({ city }: Run): string | undefined {
  const { client, server, clips } = compareBothEnds(city);
  const isSynced = city.sync.getStatus().pendingBatchCount === 0;
  if (clips.length === 0 && (!isSynced || client === server)) return undefined;
  return `客户端 ${String(client)} 服务端 ${String(server)} ${clips.join()}`;
}

/** 一个序列的结果：做过的事；两端的钱对不上时说明差在哪里。 */
export interface RandomPlayerResult {
  readonly log: readonly string[];
  readonly mismatch: string | undefined;
}

/** 跑一个序列，最后联网一次；每一步都核对两端的钱，对不上就停下。 */
export async function runRandomPlayer(theme: ThemeName, seed: number): Promise<RandomPlayerResult> {
  const run: Run = {
    city: createHonestCity(createForestTerrain(FOREST)),
    random: new SeededRandom(seed),
    isOnline: true,
  };
  const log: string[] = [];
  while (log.length < STEPS && !isBeyondScope(run.city)) {
    log.push(await runStep(run, THEMES[theme]));
    const mismatch = describeMismatch(run);
    if (mismatch) return { log, mismatch };
  }
  await run.city.sync.syncNow();
  return { log, mismatch: describeMismatch(run) };
}
