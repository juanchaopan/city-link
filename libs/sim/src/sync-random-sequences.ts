/** 防作弊随机序列：固定种子决定每一步上报什么，并算出服务端每一步认下的净额和留下来的东西值多少钱。 */

import type { SyncChanges } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { computeRoadTileUnitCost } from './road-geometry';
import {
  buildStation,
  cancelOneBuild,
  cancelSome,
  coverRoad,
  createRun,
  editMetro,
  extraWork,
  finishUpgrade,
  layJoinedRoads,
  layLoop,
  layOverlappingRoads,
  layRail,
  layRoad,
  matchOverlappingRoad,
  mergeRoads,
  openMetro,
  removeSome,
  renumberRail,
  renumberRoad,
  respecRoad,
  rotateLoop,
  splitRoad,
  upgradeRoad,
  upgradeSlowly,
  upgradeTogether,
} from './sync-random-operations';
import type { Operation, Run } from './sync-random-operations';
import { cancelIds, rebuildFromSave, report, wait } from './sync-tamper-test-kit';
import type { VerifiedCityState } from './verified-codec';

/** 每一串很短：花掉不退的钱越攒越多，多退的一笔就看不出来了。 */
const STEPS = 8;
const WAIT_SECONDS = [0, 0, 0, 0, 1, 3, 9, 30, 400] as const;
const { railTrack, metroLine, metroStation } = BALANCE_CONFIG_V1.money.transportInfra;

const TRACK_OPERATIONS = [
  ...[layRail, layRoad, renumberRail, renumberRoad, respecRoad, upgradeRoad, finishUpgrade],
  ...[extraWork, cancelSome, cancelSome, cancelSome],
];
const TRANSIT_OPERATIONS = [
  ...[openMetro, editMetro, editMetro, buildStation, buildStation, extraWork],
  ...[cancelSome, cancelSome, cancelSome],
];

/** 一类序列：从什么样的城市开始，混哪些操作。 */
export interface RandomTheme {
  readonly name: string;
  /** 从这个种子起连着取。 */
  readonly firstSeed: number;
  readonly seedCount?: number;
  readonly prepare?: Operation;
  readonly operations: readonly Operation[];
}

/** 只混一类操作时，更容易凑出前后有关联的几步。 */
export const RANDOM_THEMES: readonly RandomTheme[] = [
  { name: '道路和铁轨', firstSeed: 79, operations: TRACK_OPERATIONS },
  { name: '线路和车站', firstSeed: 100_233, operations: TRANSIT_OPERATIONS },
  {
    name: '全部对象',
    firstSeed: 200_090,
    operations: [...TRACK_OPERATIONS, ...TRANSIT_OPERATIONS, removeSome, removeSome],
  },
  {
    name: '重叠的改建',
    firstSeed: 300_000,
    seedCount: 60,
    prepare: layOverlappingRoads,
    operations: [
      upgradeTogether,
      upgradeTogether,
      finishUpgrade,
      finishUpgrade,
      finishUpgrade,
    ].concat([renumberRoad, cancelSome, cancelSome]),
  },
  {
    name: '改建后合并',
    firstSeed: 400_000,
    seedCount: 60,
    prepare: layJoinedRoads,
    operations: [
      ...[upgradeSlowly, upgradeSlowly, finishUpgrade, finishUpgrade, finishUpgrade],
      ...[mergeRoads, mergeRoads, mergeRoads, layRoad, respecRoad, cancelSome, cancelSome],
    ],
  },
  {
    name: '闭环',
    firstSeed: 500_000,
    seedCount: 60,
    operations: [
      ...[layLoop, layLoop, rotateLoop, rotateLoop, rotateLoop, upgradeSlowly],
      ...[finishUpgrade, renumberRoad, renumberRail, mergeRoads, cancelSome, cancelSome],
    ],
  },
  {
    name: '免单的改建',
    firstSeed: 600_880,
    seedCount: 60,
    prepare: layOverlappingRoads,
    operations: [
      ...[coverRoad, coverRoad, coverRoad, matchOverlappingRoad, matchOverlappingRoad],
      ...[upgradeTogether, finishUpgrade, finishUpgrade, finishUpgrade, finishUpgrade],
      ...[cancelOneBuild, cancelOneBuild, cancelOneBuild, cancelSome, removeSome],
      ...[mergeRoads, splitRoad, renumberRoad, respecRoad, layRail, renumberRail],
    ],
  },
];

const LIST_FIELDS = [
  ...(['roadsUpsert', 'railsUpsert', 'objectsUpsert', 'transitLinesUpsert'] as const),
  ...(['roadsRemove', 'railsRemove', 'objectsRemove', 'transitLinesRemove'] as const),
  'constructionsUpsert',
] as const;

function mergeChanges(parts: readonly Partial<SyncChanges>[]): Partial<SyncChanges> {
  const lists = LIST_FIELDS.map((field) => [
    field,
    parts.flatMap((part): readonly unknown[] => part[field] ?? []),
  ]);
  const cancelledIds = parts.flatMap((part) => part.constructionsCancel?.cancelledIds ?? []);
  return { ...(Object.fromEntries(lists) as Partial<SyncChanges>), ...cancelIds(...cancelledIds) };
}

/** 做一步：多半是一两种操作合成一批，也会重发上一批、拆成几份发送，或者用存档重建。 */
function runStep(run: Run, operations: readonly Operation[]): void {
  const { target, random, adSpeedups } = run;
  wait(target, random.pick(WAIT_SECONDS));
  const roll = random.below(20);
  if (roll === 0) {
    rebuildFromSave(target);
    return;
  }
  if (roll <= 2) {
    report(target, run.lastChanges, { adSpeedups });
    return;
  }
  const parts = Array.from({ length: 1 + random.below(2) }, () => random.pick(operations)(run));
  run.lastChanges = mergeChanges(parts);
  if (roll <= 5) {
    parts.forEach((part, i) => {
      report(target, part, { adSpeedups, partsLeft: parts.length - 1 - i });
    });
    return;
  }
  report(target, run.lastChanges, { adSpeedups });
}

/** 留在城里的东西最少值多少钱；一格上几层路只按最贵的一层算，地形加价和清林费不算。 */
function computeStandingValue(state: VerifiedCityState): number {
  const roadCosts = new Map<number, number>();
  for (const { grade, elevated, tiles } of state.roads) {
    const cost = computeRoadTileUnitCost(grade, elevated, 'flat', BALANCE_CONFIG_V1);
    for (const tile of tiles) roadCosts.set(tile, Math.max(roadCosts.get(tile) ?? 0, cost));
  }
  const railTiles = new Set(state.rails.flatMap(({ tiles }) => tiles));
  const metroLines = (state.transitLines ?? []).filter(({ mode }) => mode === 'metro');
  const metroTiles = metroLines.reduce((sum, { path }) => sum + new Set(path).size, 0);
  return (
    [...roadCosts.values()].reduce((sum, cost) => sum + cost, 0) +
    railTiles.size * railTrack.buildCost +
    metroTiles * metroLine.buildCost +
    state.objects.length * metroStation.buildCost
  );
}

/** 一步以后服务端认下的结果。 */
export interface RandomStepResult {
  /** 到这一步为止的净收入，花钱为负。 */
  readonly net: number;
  readonly standingValue: number;
  /** 这一步净收入变多了。 */
  readonly isRefunded: boolean;
}

/** 跑完一个种子，返回每一步的结果。 */
export function playSeed(seed: number, { prepare, operations }: RandomTheme): RandomStepResult[] {
  const run = createRun(seed);
  if (prepare) report(run.target, prepare(run));
  return Array.from({ length: STEPS }, () => {
    const before = run.target.net;
    runStep(run, operations);
    const { net, server } = run.target;
    return { net, standingValue: computeStandingValue(server.verified), isRefunded: net > before };
  });
}
