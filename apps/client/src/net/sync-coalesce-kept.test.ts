import type { SyncChanges, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { createEmptySyncChanges } from './sync-changes';
import type { CoalesceableQueuedBatch, KeptCharge } from './sync-coalesce-batch';
import { moveKeptCharges } from './sync-coalesce-kept';

const IDLE = { inFlightBatchId: null };
const ROAD_CHARGE: KeptCharge = { tile: 2, amount: 10_000, layer: 'normal_road' };
const RAMP: SyncFacilityObject = {
  id: 5,
  kind: 'transport_facility',
  subtype: 'ramp',
  level: 1,
  anchorX: 1,
  anchorY: 0,
  width: 3,
  depth: 3,
  status: 'constructing',
  startedAt: 0,
  finishAt: 1,
};

function makeBatch(
  batchId: string,
  spent: number,
  changes: Partial<SyncChanges> = {},
): CoalesceableQueuedBatch {
  return {
    batchId,
    partCount: 1,
    moneyDelta: -spent,
    expenseReported: spent,
    xpDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    changes: { ...createEmptySyncChanges(), ...changes },
  };
}

function withRoad(grade: 'four_lane' | 'highway', tiles: number[]): Partial<SyncChanges> {
  return { roadsUpsert: [{ id: 9, grade, elevated: false, tiles, length: tiles.length }] };
}

describe('moveKeptCharges', () => {
  it('把钱挪给后面用着这一格的同层的线，总支出不变', () => {
    const queue = [
      makeBatch('a', 10_000),
      makeBatch('b', 35_000, withRoad('highway', [2])),
      makeBatch('c', 20_000, withRoad('four_lane', [1, 2, 3])),
    ];
    const moved = moveKeptCharges(queue, 0, [ROAD_CHARGE], IDLE) ?? [];
    expect(moved.map(({ expenseReported }) => expenseReported)).toEqual([0, 35_000, 30_000]);
    expect(moved.map(({ moneyDelta }) => moneyDelta)).toEqual([0, -35_000, -30_000]);
    expect(moved[2]?.carriedCharges).toEqual([ROAD_CHARGE]);
  });

  it('清林费跟着占地的设施走，清过的格数一起挪', () => {
    const forest: KeptCharge = { tile: 2, amount: 1_500, layer: 'forest' };
    const queue = [
      makeBatch('a', 1_500, { clearedForestTiles: 1 }),
      makeBatch('b', 60_000, { objectsUpsert: [RAMP] }),
    ];
    const moved = moveKeptCharges(queue, 0, [forest], IDLE) ?? [];
    expect(moved.map(({ changes }) => changes.clearedForestTiles)).toEqual([0, 1]);
    expect(moved.map(({ expenseReported }) => expenseReported)).toEqual([0, 61_500]);
  });

  it('自己还有线用着的钱留在原处，接着记账', () => {
    const queue = [makeBatch('a', 10_000, withRoad('four_lane', [2])), makeBatch('b', 0)];
    const moved = moveKeptCharges(queue, 0, [ROAD_CHARGE], IDLE) ?? [];
    expect(moved.map(({ expenseReported }) => expenseReported)).toEqual([10_000, 0]);
    expect(moved[0]?.carriedCharges).toEqual([ROAD_CHARGE]);
  });

  it('没有批次用着时不动金额', () => {
    const moved = moveKeptCharges([makeBatch('a', 10_000)], 0, [ROAD_CHARGE], IDLE) ?? [];
    expect(moved[0]?.expenseReported).toBe(10_000);
  });

  it('用着钱的批次正在发送时放弃抵消', () => {
    const queue = [makeBatch('a', 10_000), makeBatch('b', 0, withRoad('four_lane', [2]))];
    expect(moveKeptCharges(queue, 0, [ROAD_CHARGE], { inFlightBatchId: 'b' })).toBeNull();
  });
});
