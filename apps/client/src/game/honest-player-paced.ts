/**
 * 正常玩家按真实节奏修建的随机序列：隔一段时间才同步一次，中间会断网、切到后台，攒下几批一起发。
 * 同一个种子每次都一样。
 */

import { listRailSegments, listRoadSegments } from '@city-link/sim';
import {
  cancel,
  demolish,
  describeMismatch,
  drawLine,
  drawRail,
  drawRoad,
  drawTrack,
  FOREST,
  isBeyondScope,
  type LineKind,
  LONG_WAIT_SEC,
  type RandomPlayerResult,
  randomPoint,
  type Run,
  SeededRandom,
  toPoint,
  undo,
  upgradeRoad,
} from './honest-player-operations';
import { createForestTerrain, createHonestCity, pass, type Point } from './honest-player-test-kit';

const STEPS = 18;
const SYNC_INTERVAL_MS = 120_000;
const BACKGROUND_SECONDS = [5, 40, 300, 2_000] as const;
const PAUSE_SECONDS = [0, 1, 5, 12, 25, 40, 70, 150] as const;
/** 推进一次走多少秒；完工和整理线路因此落在不同的帧里。 */
const FRAME_SECONDS = [1, 1, 5] as const;
const DIRECTIONS: readonly Point[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];
const LOOP_KINDS = [
  ...(['two_lane', 'two_lane', 'four_lane', 'four_lane'] as const),
  ...(['highway', 'elevated', 'rail_track'] as const),
];

interface PacedRun extends Run {
  /** 只画了第一笔的圈，各自剩下的一笔。 */
  readonly unfinishedLoops: (() => string)[];
  nextSyncAt: number;
}

type PacedOperation = (run: PacedRun) => string;

function drawKind({ city }: Run, kind: LineKind, path: readonly [Point, ...Point[]]): string {
  return `${kind} ${JSON.stringify(path)} ${String(drawLine(city, kind, path).ok)}`;
}

function listLines({ city }: Run): { kind: LineKind; tiles: ArrayLike<number> }[] {
  const state = city.session.getState();
  return [
    ...listRoadSegments(state).map(({ grade, elevated, tiles }) => ({
      kind: elevated ? ('elevated' as const) : grade,
      tiles,
    })),
    ...listRailSegments(state).map(({ tiles }) => ({ kind: 'rail_track' as const, tiles })),
  ];
}

/** 从一条线的一头接着画，普通路有时换一种等级。 */
const extendLine: PacedOperation = (run) => {
  const { random } = run;
  const lines = listLines(run);
  if (lines.length === 0) return '没有线可接';
  const { kind, tiles } = random.pick(lines);
  const [x, y] = toPoint(tiles[random.below(2) === 0 ? 0 : tiles.length - 1] ?? 0);
  const [dx, dy] = random.pick(DIRECTIONS);
  const steps = 2 + random.below(8);
  const isRegraded = kind !== 'rail_track' && random.below(3) === 0;
  const nextKind = isRegraded ? random.pick(['two_lane', 'four_lane'] as const) : kind;
  const end: Point = [x + dx * steps, y + dy * steps];
  return `接 ${drawKind(run, nextKind, [[x, y], end])}`;
};

/** 分两笔画一个圈：这里画一条边，其余三条边留到后面。 */
const startLoop: PacedOperation = (run) => {
  const { random } = run;
  const [x, y] = randomPoint(run);
  const right = x + 4 + 2 * random.below(4);
  const bottom = y + 4 + 2 * random.below(4);
  const kind = random.pick(LOOP_KINDS);
  const loops: readonly (readonly [Point, Point, Point, Point])[] = [
    [
      [x, y],
      [right, y],
      [right, bottom],
      [x, bottom],
    ],
    [
      [right, bottom],
      [right, y],
      [x, y],
      [x, bottom],
    ],
    [
      [x, bottom],
      [x, y],
      [right, y],
      [right, bottom],
    ],
  ];
  const [a, b, c, d] = random.pick(loops);
  run.unfinishedLoops.push(() => `圈的后三边 ${drawKind(run, kind, [b, c, d, a])}`);
  return `圈的第一边 ${drawKind(run, kind, [a, b])}`;
};

const finishLoop: PacedOperation = ({ unfinishedLoops }) =>
  unfinishedLoops.shift()?.() ?? '没有要画完的圈';

/** 沿一条路的方向盖过去，两头都画长一些：沿途的路换等级，再和新修的接成一条。 */
const drawOver: PacedOperation = (run) => {
  const { random, city } = run;
  const { roads } = city.session.getRenderSnapshot(city.now);
  if (roads.length === 0) return '没有路可盖';
  const { tiles } = random.pick(roads);
  const [x, y] = toPoint(tiles[0] ?? 0);
  const [nextX, nextY] = toPoint(tiles[1] ?? tiles[0] ?? 0);
  const [dx, dy] = [nextX - x, nextY - y];
  if (dx === 0 && dy === 0) return '只有一格，没有方向';
  const before = 2 + random.below(6);
  const after = 6 + random.below(10);
  const grade = random.pick(['four_lane', 'four_lane', 'two_lane'] as const);
  const path: [Point, Point] = [
    [x - dx * before, y - dy * before],
    [x + dx * after, y + dy * after],
  ];
  return `盖 ${drawTrack(run, grade, path)}`;
};

/** 刚修的还没送到服务端时，按断网时的规矩挑要取消的工程。 */
const cancelWork: PacedOperation = (run) => {
  const isDelivered = run.city.sync.getStatus().pendingBatchCount === 0;
  return cancel({ ...run, isOnline: run.isOnline && isDelivered });
};

const BUILD: readonly PacedOperation[] = [
  ...[drawRoad, drawRoad, drawRail, upgradeRoad, upgradeRoad, drawOver, drawOver],
  ...[extendLine, extendLine, startLoop, finishLoop, finishLoop],
];

/** 每一类序列里会做的事，出现几次就有几份机会。 */
export const PACED_THEMES = {
  只修建: BUILD,
  修建和反悔: [...BUILD, demolish, undo, cancelWork, cancelWork],
} as const satisfies Record<string, readonly PacedOperation[]>;

export type PacedThemeName = keyof typeof PACED_THEMES;

async function syncNow(run: PacedRun): Promise<void> {
  await run.city.sync.syncNow();
  run.nextSyncAt = run.city.now + SYNC_INTERVAL_MS;
}

/** 断网或者重新联网；联网时马上补发。 */
async function toggleNetwork(run: PacedRun): Promise<string> {
  run.isOnline = !run.isOnline;
  if (run.isOnline) await syncNow(run);
  return run.isOnline ? '联网' : '断网';
}

/** 切到后台前同步一次；在后台时没有帧，回来时一次补上，再同步。 */
async function visitBackground(run: PacedRun): Promise<string> {
  const seconds = run.random.pick(BACKGROUND_SECONDS);
  if (run.isOnline) await syncNow(run);
  pass(run.city, seconds);
  if (run.isOnline) await syncNow(run);
  return `后台 ${String(seconds)} 秒`;
}

/** 停一会儿再做下一件事，到时间就同步。 */
async function pause(run: PacedRun): Promise<string> {
  const { city, random } = run;
  const seconds = random.pick(PAUSE_SECONDS);
  const frame = random.pick(FRAME_SECONDS);
  for (let left = seconds; left > 0; left -= frame) {
    pass(city, Math.min(left, frame));
    if (run.isOnline && city.now >= run.nextSyncAt) await syncNow(run);
  }
  return `停 ${String(seconds)} 秒`;
}

/** 做一件事；取消和撤销马上送到，服务端才按同一时刻折算退款。 */
async function operate(run: PacedRun, operations: readonly PacedOperation[]): Promise<string> {
  const operation = run.random.pick(operations);
  const { sync } = run.city;
  const pendingBefore = sync.getStatus().pendingBatchCount;
  const done = operation(run);
  const isRefund = operation === undo || operation === cancelWork;
  const mustReport = run.isOnline || sync.getStatus().pendingBatchCount > pendingBefore;
  if (isRefund && mustReport && !isBeyondScope(run.city)) {
    run.isOnline = true;
    await syncNow(run);
  }
  return done;
}

async function passTime(run: PacedRun): Promise<string> {
  const roll = run.random.below(12);
  const interruption =
    roll === 0 ? await toggleNetwork(run) : roll === 1 ? await visitBackground(run) : '';
  return `${interruption} ${await pause(run)}`;
}

/** 联网，等全部工程完工，再把完工和合并送到。 */
async function settle(run: PacedRun): Promise<void> {
  await syncNow(run);
  for (const seconds of [LONG_WAIT_SEC, 1]) {
    pass(run.city, seconds);
    await syncNow(run);
  }
}

/** 跑一个序列，最后等全部完工；每一步都核对两端的钱，对不上就停下。 */
export async function runPacedPlayer(
  theme: PacedThemeName,
  seed: number,
): Promise<RandomPlayerResult> {
  const city = createHonestCity(createForestTerrain(FOREST));
  const run: PacedRun = {
    city,
    random: new SeededRandom(seed),
    isOnline: true,
    unfinishedLoops: [],
    nextSyncAt: city.now + SYNC_INTERVAL_MS,
  };
  const log: string[] = [];
  for (let step = 0; step < STEPS; step++) {
    log.push(await operate(run, PACED_THEMES[theme]));
    if (isBeyondScope(city)) return { log, mismatch: undefined };
    log.push(await passTime(run));
    const mismatch = describeMismatch(run);
    if (mismatch) return { log, mismatch };
    if (isBeyondScope(city)) return { log, mismatch: undefined };
  }
  await settle(run);
  return { log, mismatch: describeMismatch(run) };
}
