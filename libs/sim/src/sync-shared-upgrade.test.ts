import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  cancelIds,
  createTamperedCity,
  makeRoad,
  makeWork,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import type { Point } from './transit-test-kit';
import { decodeVerifiedState, encodeVerifiedState } from './verified-codec';

const { twoLaneRoad } = BALANCE_CONFIG_V1.money.transportInfra;
const { undoWindowSec } = BALANCE_CONFIG_V1.time.operation;
const TILE_COUNT = 100;
const LINE_ENDS = [
  [10, 20],
  [109, 20],
] as const satisfies readonly Point[];

/** 两条走向相同的路，和各自的改建工程；差价全由付钱的一条出。 */
const PAYER = { roadId: 500, workId: 700 } as const;
const SHARER = { roadId: 600, workId: 701 } as const;
/** 走向相同、另报一个编号的路。 */
const COPY_ID = 800;

/** `upgradeCost` 是一格的差价；高速要从另一条两车道上面跨过去，按桥的造价算。 */
const TARGETS = [
  { name: '四车道', grade: 'four_lane', toLevel: 2, upgradeCost: 6_000 },
  { name: '高速', grade: 'highway', toLevel: 3, upgradeCost: 83_500 },
] as const;

type Target = (typeof TARGETS)[number];

/** 看广告让没付钱的一条在撤销窗口里就能完工。 */
const FAST_SHARER = { adSpeedups: { [SHARER.workId]: 7_200 } };

/** 两条重叠的两车道一起动工改建；没付钱的一条的动工时刻可以更早。 */
function startSharedUpgrade({ toLevel }: Target, sharerLeadSec = 0): TamperedCity {
  const tampered = createTamperedCity();
  report(tampered, {
    roadsUpsert: [PAYER, SHARER].map(({ roadId }) => makeRoad(roadId, 'two_lane', ...LINE_ENDS)),
  });
  wait(tampered, sharerLeadSec);
  const upgrade = { kind: 'upgrade', fromLevel: 1, toLevel } as const;
  const startedAt = tampered.city.now - sharerLeadSec * 1_000;
  report(tampered, {
    constructionsUpsert: [
      makeWork(tampered, PAYER.workId, PAYER.roadId, upgrade),
      makeWork(tampered, SHARER.workId, SHARER.roadId, { ...upgrade, paid: 0, startedAt }),
    ],
  });
  return tampered;
}

const finished = ({ grade }: Target, roadId: number): SyncRoadSegment =>
  makeRoad(roadId, grade, ...LINE_ENDS);

const findWork = ({ server }: TamperedCity, workId: number): SyncConstruction | undefined =>
  server.verified.constructions.find(({ id }) => id === workId);

function getDurationSec(target: Target): number {
  const work = findWork(startSharedUpgrade(target), SHARER.workId);
  if (!work) throw new Error('没有收下改建');
  return (work.finishAt - work.startedAt) / 1_000;
}

const listRoads = ({ server }: TamperedCity): (readonly [number, string])[] =>
  server.verified.roads.map(({ id, grade }) => [id, grade] as const);

describe.each(TARGETS)('几条重叠的路一起改成$name，共用的格子只付一次钱', (target) => {
  /** 两条旧路只付一次造价，改建再付一次差价。 */
  const FULL_COST = TILE_COUNT * (twoLaneRoad.buildCost + target.upgradeCost);

  it('没付钱的一条过了撤销窗口才完工，再取消付钱的一条，修好的格子不退', () => {
    const WAIT_SEC = 5;
    const leadSec = getDurationSec(target) - WAIT_SEC;
    expect(leadSec).toBeGreaterThan(undoWindowSec);
    const tampered = startSharedUpgrade(target, leadSec);
    wait(tampered, WAIT_SEC);
    report(tampered, { roadsUpsert: [finished(target, SHARER.roadId)] });
    expect(findWork(tampered, SHARER.workId)).toBeUndefined();
    report(tampered, cancelIds(PAYER.workId));
    expect(listRoads(tampered)).toEqual([
      [PAYER.roadId, 'two_lane'],
      [SHARER.roadId, target.grade],
    ]);
    expect(-tampered.net).toBeGreaterThanOrEqual(FULL_COST);
  });

  it('没付钱的一条在撤销窗口里完工，过了窗口再取消付钱的一条，也一样', () => {
    const tampered = startSharedUpgrade(target, 5);
    report(tampered, { roadsUpsert: [finished(target, SHARER.roadId)] }, FAST_SHARER);
    expect(findWork(tampered, SHARER.workId)).toBeDefined();
    wait(tampered, 6);
    report(tampered, {}, FAST_SHARER);
    expect(findWork(tampered, SHARER.workId)).toBeUndefined();
    report(tampered, cancelIds(PAYER.workId), FAST_SHARER);
    expect(-tampered.net).toBeGreaterThanOrEqual(FULL_COST);
  });

  it('完工的一条换了编号还在，两个工程都取消，修好的格子不退', () => {
    const tampered = startSharedUpgrade(target);
    report(tampered, { roadsUpsert: [finished(target, SHARER.roadId)] }, FAST_SHARER);
    report(tampered, { roadsUpsert: [finished(target, COPY_ID)] }, FAST_SHARER);
    report(tampered, cancelIds(PAYER.workId, SHARER.workId), FAST_SHARER);
    expect(listRoads(tampered)).toContainEqual([COPY_ID, target.grade]);
    expect(-tampered.net).toBeGreaterThanOrEqual(FULL_COST);
  });

  it('完工的一条拆掉、换成另一个编号，再取消付钱的一条，修好的格子不退', () => {
    const tampered = startSharedUpgrade(target);
    report(tampered, { roadsUpsert: [finished(target, SHARER.roadId)] }, FAST_SHARER);
    const replace = { roadsRemove: [SHARER.roadId], roadsUpsert: [finished(target, COPY_ID)] };
    report(tampered, replace, FAST_SHARER);
    report(tampered, cancelIds(PAYER.workId), FAST_SHARER);
    expect(listRoads(tampered)).toContainEqual([COPY_ID, target.grade]);
    expect(-tampered.net).toBeGreaterThanOrEqual(FULL_COST);
  });

  it('没付钱的一条在撤销窗口里完工，两条一起取消，差价全退', () => {
    const tampered = startSharedUpgrade(target);
    report(tampered, { roadsUpsert: [finished(target, SHARER.roadId)] }, FAST_SHARER);
    report(tampered, cancelIds(PAYER.workId, SHARER.workId), FAST_SHARER);
    expect(listRoads(tampered).map(([, grade]) => grade)).toEqual(['two_lane', 'two_lane']);
    expect(tampered.net).toBe(-TILE_COUNT * twoLaneRoad.buildCost);
  });

  it('过了完工时刻先同步一次再报完工，不再收钱，账随工程一起清掉', () => {
    const tampered = startSharedUpgrade(target);
    expect(tampered.net).toBe(-FULL_COST);
    wait(tampered, getDurationSec(target));
    report(tampered, {});
    const { verified } = tampered.server;
    expect(verified.workLedgers).toHaveLength(2);
    expect(decodeVerifiedState(encodeVerifiedState(verified))).toEqual(verified);
    const netBefore = tampered.net;
    for (const { roadId } of [SHARER, PAYER]) {
      report(tampered, { roadsUpsert: [finished(target, roadId)] });
    }
    expect(tampered.net).toBe(netBefore);
    expect(tampered.server.verified.constructions).toEqual([]);
    expect(tampered.server.verified).not.toHaveProperty('workLedgers');
  });
});
