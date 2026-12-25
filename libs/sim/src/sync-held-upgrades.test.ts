/** 提前报完工的改建：钱按换好的算，路到了完工时刻才换，接着合并也不重复收钱。 */

import type { SyncRoadSegment } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { computeRoadTileUnitCost, encodeRoadLevelCode } from './road-geometry';
import {
  cancelIds,
  createTamperedCity,
  makeRoad,
  makeWork,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';

const ROAD_ID = 100;
const NEIGHBOR_ID = 101;
const WORK_ID = 1_000;
const ROAD_TILES = 5;
/** 比撤销窗口和测试里最长的工期都长。 */
const LONG_WAIT_SEC = 4_000;
const TWO_LANE = { grade: 'two_lane', elevated: false } as const;
const FOUR_LANE = { grade: 'four_lane', elevated: false } as const;

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

function costOf({ grade, elevated }: RoadSpec, tileCount: number): number {
  return tileCount * computeRoadTileUnitCost(grade, elevated, 'flat', BALANCE_CONFIG_V1);
}

/** 修好一条路和右边挨着的四车道，再动工把路改成 `to`。 */
function startUpgrade(from: RoadSpec, to: RoadSpec) {
  const target = createTamperedCity();
  const road = { ...makeRoad(ROAD_ID, from.grade, [10, 20], [14, 20]), ...from };
  const neighbor = { ...makeRoad(NEIGHBOR_ID, to.grade, [15, 20], [18, 20]), ...to };
  report(target, { roadsUpsert: [road, neighbor] });
  wait(target, LONG_WAIT_SEC);
  const toLevel = encodeRoadLevelCode(to.grade, to.elevated);
  const work = makeWork(target, WORK_ID, ROAD_ID, { kind: 'upgrade', fromLevel: 1, toLevel });
  report(target, { constructionsUpsert: [work] });
  return { target, road, neighbor };
}

function mergeInto(road: SyncRoadSegment, neighbor: SyncRoadSegment): SyncRoadSegment {
  const tiles = [...road.tiles, ...neighbor.tiles];
  return { ...neighbor, id: road.id, tiles, length: tiles.length };
}

function getRoad({ server }: TamperedCity): SyncRoadSegment | undefined {
  return server.verified.roads.find(({ id }) => id === ROAD_ID);
}

describe('提前报完工的改建', () => {
  it('路留在原来的等级，到了完工时刻自己换好，不用再报', () => {
    const { target, road } = startUpgrade(TWO_LANE, FOUR_LANE);
    const paid = target.net;
    const { audit } = report(target, { roadsUpsert: [{ ...road, ...FOUR_LANE }] });
    expect(audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(getRoad(target)).toMatchObject(TWO_LANE);
    wait(target, LONG_WAIT_SEC);
    report(target, {});
    expect(getRoad(target)).toMatchObject(FOUR_LANE);
    expect(target.server.verified.constructions).toEqual([]);
    expect(target.net).toBe(paid);
  });

  it.each([
    { name: '两车道改四车道', from: TWO_LANE, to: FOUR_LANE },
    { name: '两车道改高速', from: TWO_LANE, to: { grade: 'highway', elevated: false } },
    {
      name: '地面高速改高架',
      from: { grade: 'highway', elevated: false },
      to: { grade: 'highway', elevated: true },
    },
  ] as const)('$name：接着和同等级的路合成一条，不重复收差价', ({ from, to }) => {
    const { target, road, neighbor } = startUpgrade(from, to);
    const paid = target.net;
    report(target, {
      roadsUpsert: [mergeInto(road, neighbor)],
      roadsRemove: [NEIGHBOR_ID],
    });
    expect(target.net).toBe(paid);
    wait(target, LONG_WAIT_SEC);
    report(target, {});
    expect(getRoad(target)).toMatchObject(to);
    expect(target.net).toBe(paid);
  });

  it('合并以后再取消，改建的钱不退', () => {
    const { target, road, neighbor } = startUpgrade(TWO_LANE, FOUR_LANE);
    report(target, { roadsUpsert: [mergeInto(road, neighbor)], roadsRemove: [NEIGHBOR_ID] });
    const paid = target.net;
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(paid);
  });

  it('没有合并就取消，退回差价，路仍是原来的等级', () => {
    const { target, road } = startUpgrade(TWO_LANE, FOUR_LANE);
    const paid = target.net;
    report(target, { roadsUpsert: [{ ...road, ...FOUR_LANE }] });
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(paid + costOf(FOUR_LANE, ROAD_TILES) - costOf(TWO_LANE, ROAD_TILES));
    wait(target, LONG_WAIT_SEC);
    report(target, {});
    expect(getRoad(target)).toMatchObject(TWO_LANE);
  });

  it('提前报完工时顺便接长，路仍是原来的等级，接长的格子照样付钱', () => {
    const { target } = startUpgrade(TWO_LANE, FOUR_LANE);
    const paid = target.net;
    const longer = { ...makeRoad(ROAD_ID, 'four_lane', [8, 20], [14, 20]), ...FOUR_LANE };
    report(target, { roadsUpsert: [longer] });
    expect(getRoad(target)).toMatchObject(TWO_LANE);
    expect(target.net).toBe(paid - costOf(TWO_LANE, 2));
  });
});
