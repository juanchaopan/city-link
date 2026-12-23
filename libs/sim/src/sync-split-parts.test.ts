import type { SyncChanges, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { connectServer, verifyChanges } from './sync-test-kit';
import { createTransitTestCity, traceTiles } from './transit-test-kit';
import type { Point } from './transit-test-kit';

const { railTrack } = BALANCE_CONFIG_V1.money.transportInfra;

function makeRail(id: number, from: Point, to: Point): SyncRailSegment {
  const tiles = traceTiles(from, to);
  return { id, tiles, length: tiles.length };
}

const asRoad = (rail: SyncRailSegment): SyncRoadSegment => ({
  ...rail,
  grade: 'two_lane',
  elevated: false,
});

const LEFT = makeRail(901, [10, 20], [20, 20]);
const RIGHT = makeRail(902, [20, 20], [30, 20]);
const MERGED = makeRail(901, [10, 20], [30, 20]);

/** 服务端依次核对拆开的几份，返回一共收的钱、纠偏原因和最后留下的数据。 */
function verifyParts(
  existing: { rails?: SyncRailSegment[]; roads?: SyncRoadSegment[] },
  ...parts: readonly Partial<SyncChanges>[]
) {
  const city = createTransitTestCity();
  const server = connectServer(city);
  let verified = { ...server.verified, ...existing };
  const results = parts.map((changes) => {
    const result = verifyChanges(city, { ...server, verified }, changes);
    verified = result.nextVerifiedState;
    return result;
  });
  return {
    cost: results.reduce((sum, { minExpense }) => sum + minExpense, 0),
    reasons: results.flatMap(({ audit }) => audit.reasons),
    rails: verified.rails,
    roads: verified.roads,
  };
}

describe('一次同步拆成几份时，合并或切开前后的线分在两份里', () => {
  it('放在同一份，或者先报合并后的、再删旧的，都不收钱', () => {
    const upsert = { railsUpsert: [MERGED] };
    const remove = { railsRemove: [RIGHT.id] };
    const free = { cost: 0, reasons: [], rails: [MERGED] };
    expect(verifyParts({ rails: [LEFT, RIGHT] }, { ...upsert, ...remove })).toMatchObject(free);
    expect(verifyParts({ rails: [LEFT, RIGHT] }, upsert, remove)).toMatchObject(free);
  });

  it('旧的在前一份就删掉，合并后的在后一份会被当成新铺的收钱', () => {
    const remove = { railsRemove: [RIGHT.id] };
    const { cost } = verifyParts({ rails: [LEFT, RIGHT] }, remove, { railsUpsert: [MERGED] });
    expect(cost).toBe(10 * railTrack.buildCost);
  });

  it('切成两段时，先报新编号的一段、再缩短原来的，不收钱', () => {
    const result = verifyParts(
      { rails: [MERGED] },
      { railsUpsert: [RIGHT] },
      { railsUpsert: [LEFT] },
    );
    expect(result).toMatchObject({ cost: 0, reasons: [], rails: [LEFT, RIGHT] });
  });

  it('道路也一样，先报合并后的、再删旧的不收钱', () => {
    const result = verifyParts(
      { roads: [asRoad(LEFT), asRoad(RIGHT)] },
      { roadsUpsert: [asRoad(MERGED)] },
      { roadsRemove: [RIGHT.id] },
    );
    expect(result).toMatchObject({ cost: 0, reasons: [], roads: [asRoad(MERGED)] });
  });
});
