/** 正常玩家随便修、随便反悔的随机序列，每一步都马上同步；同一个种子每次都一样。 */

import { listTransitLines } from '@city-link/sim';
import {
  AREA,
  cancel,
  demolish,
  describeMismatch,
  drawRail,
  drawRoad,
  drawTrack,
  FOREST,
  isBeyondScope,
  LONG_WAIT_SEC,
  type Operation,
  type RandomPlayerResult,
  randomPoint,
  type Run,
  SeededRandom,
  toPoint,
  undo,
  upgradeRoad,
} from './honest-player-operations';
import { createForestTerrain, createHonestCity, pass, type Point } from './honest-player-test-kit';

const STEPS = 24;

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

/** 横竖各三条、隔得开的两车道，交叉的地方放得下环岛。 */
const drawCrossingRoad: Operation = (run) => {
  const offset = 4 + 8 * run.random.below(3);
  const isVertical = run.random.below(2) === 0;
  const toMapPoint = (along: number): Point =>
    isVertical ? [AREA.left + offset, AREA.top + along] : [AREA.left + along, AREA.top + offset];
  return drawTrack(run, 'two_lane', [toMapPoint(0), toMapPoint(AREA.size)]);
};

const convertJunction: Operation = ({ city, random }) => {
  const junctions = [...city.session.getState().intersections.tileToSlot.keys()];
  if (junctions.length === 0) return '没有路口可换';
  const tile = random.pick(junctions);
  const result = city.controller.toggleBuiltIntersectionKind(tile, city.now);
  return `换路口 ${String(tile)} ${result.ok ? result.nextKind : result.errorCode}`;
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
const JUNCTIONS: readonly Operation[] = [
  ...[drawCrossingRoad, drawCrossingRoad, drawCrossingRoad],
  ...[convertJunction, convertJunction, convertJunction, convertJunction],
];

/** 每一类序列里会做的事，出现几次就有几份机会。 */
export const THEMES = {
  路和铁轨: [...TRACKS, drawRoad, drawRail, ...REGRET],
  地铁: [drawMetro, drawMetro, editMetro, editMetro, demolishMetro, ...REGRET],
  路口: [...JUNCTIONS, demolish, undo, wait, ...REGRET],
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
