import type { SyncConstruction } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { cancelConstruction, toggleIntersectionKind, undoLastAction } from './road-actions';
import {
  addHouse,
  CENTER_TILE,
  createCrossCity,
  createRoundaboutCity,
  planRoad,
  startRoad,
} from './roundabout-test-kit';
import { exportCitySave } from './save-codec';
import {
  cancelIds,
  createTamperedCity,
  makeRail,
  makeRoad,
  makeWork,
  rebuildFromSave,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import { connectServer, elapse, rebuildFromChanges, syncCity } from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import { buildBaselineChangesFromSave } from './sync-verify';
import type { TransitTestCity } from './transit-test-kit';

/** 两种换法的价格，单位是分。 */
const ROUNDABOUT_PRICE = 60_000;
const SIGNAL_PRICE = 10_000;
const VACATE_MS = 120_000;

const WORK_ID = 900;
const BATCH_ID = 901;

/** 直接拼出来的换路口工程，默认是占地上有楼的换环岛。 */
function makeConversion(
  target: TamperedCity,
  extra: Partial<SyncConstruction> = {},
): SyncConstruction {
  return makeWork(target, WORK_ID, BATCH_ID, {
    kind: 'upgrade',
    fromLevel: 0,
    toLevel: 0,
    paid: ROUNDABOUT_PRICE,
    finishAt: target.city.now + VACATE_MS,
    ...extra,
  });
}

function storedWork({ server }: TamperedCity, id = WORK_ID): SyncConstruction | undefined {
  return server.verified.constructions.find((work) => work.id === id);
}

function startConversion(city: TransitTestCity) {
  const result = toggleIntersectionKind(city.state, city.terrain, CENTER_TILE, city.now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}

/** 连好服务端以后再放楼：核对换路口不看楼，测试里也就不用上报它。 */
function createOccupiedCity(): { city: TransitTestCity; server: ServerCity } {
  const city = createCrossCity();
  const server = connectServer(city);
  addHouse(city, [41, 41]);
  return { city, server };
}

/** 同步一次，服务端必须原样收下，两边的钱一样。 */
function expectAccepted(
  city: TransitTestCity,
  server: ServerCity,
  cancelledIds: readonly number[] = [],
): void {
  const { audit } = syncCity(city, server, cancelledIds);
  expect(audit.reasons).toEqual([]);
  expect(server.money).toBe(city.state.money);
}

describe('诚实玩家换路口，服务端照收', () => {
  it('有楼时换环岛，一直同步到完工', () => {
    const { city, server } = createOccupiedCity();
    startConversion(city);
    expectAccepted(city, server);
    expect(server.verified.constructions).toEqual([...city.state.constructions.values()]);
    for (const seconds of [60, 60, 60]) {
      elapse(city, seconds);
      expectAccepted(city, server);
    }
    expect(server.verified.constructions).toEqual([]);
  });

  it('马上换好的，换过去再换回来', () => {
    const city = createCrossCity();
    const server = connectServer(city);
    startConversion(city);
    expectAccepted(city, server);
    elapse(city, 1);
    startConversion(city);
    expectAccepted(city, server);
  });

  it.each([
    { how: '撤销', seconds: 10, refund: ROUNDABOUT_PRICE },
    { how: '取消', seconds: 15, refund: 52_500 },
  ])('第 $seconds 秒$how，退 $refund 分', ({ how, seconds, refund }) => {
    const { city, server } = createOccupiedCity();
    const { createdConstructionIds, undoRecord } = startConversion(city);
    expectAccepted(city, server);
    elapse(city, seconds);
    const { money } = city.state;
    const result =
      how === '撤销'
        ? undoLastAction(city.state, undoRecord, city.now)
        : cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now);
    expect(result.ok).toBe(true);
    expect(city.state.money).toBe(money + refund);
    expectAccepted(city, server, createdConstructionIds);
    expect(server.verified.constructions).toEqual([]);
  });

  it('和修路一起上报，各付各的钱', () => {
    const city = createRoundaboutCity();
    const server = connectServer(city);
    startRoad(
      city,
      planRoad(city, [
        [40, 40],
        [48, 32],
      ]),
    );
    startConversion(city);
    expectAccepted(city, server);
  });

  it('施工到一半按完整存档重建，工程还在，取消退的钱也一样', () => {
    const { city, server } = createOccupiedCity();
    const { createdConstructionIds } = startConversion(city);
    const save = exportCitySave(city.state);
    const changes = buildBaselineChangesFromSave({ ...save, buildings: [] });
    const { audit, verifiedState } = rebuildFromChanges(city, changes, city.state.money);
    expect(audit.reasons).toEqual([]);
    expect(verifiedState.constructions).toEqual([...city.state.constructions.values()]);

    const rebuilt = {
      ...server,
      verified: verifiedState,
      money: city.state.money,
      reported: save,
    };
    elapse(city, 30);
    expect(cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now)).toMatchObject({
      refunded: 45_000,
    });
    expectAccepted(city, rebuilt, createdConstructionIds);
  });
});

describe('伪造的换路口工程', () => {
  it.each([ROUNDABOUT_PRICE, SIGNAL_PRICE])('付 %i 分的收下，声称没花钱也照扣', (paid) => {
    const target = createTamperedCity();
    const { audit } = report(target, {
      constructionsUpsert: [makeConversion(target, { paid, finishAt: target.city.now })],
    });
    expect(audit.reasons).not.toContain('CONSTRUCTION_REJECTED');
    expect(storedWork(target)?.paid).toBe(paid);
    expect(target.net).toBe(-paid);
  });

  it.each([0, 1, SIGNAL_PRICE - 1, SIGNAL_PRICE + 1, ROUNDABOUT_PRICE + 1, 1_000_000_000])(
    '付 %i 分的不收，取消也退不到钱',
    (paid) => {
      const target = createTamperedCity();
      const { audit } = report(target, { constructionsUpsert: [makeConversion(target, { paid })] });
      expect(audit.reasons).toContain('CONSTRUCTION_REJECTED');
      report(target, cancelIds(WORK_ID));
      expect(target.net).toBeLessThanOrEqual(0);
      expect(storedWork(target)).toBeUndefined();
    },
  );

  it('工期最长 2 分钟，换回红绿灯没有工期', () => {
    for (const { paid, durationMs } of [
      { paid: ROUNDABOUT_PRICE, durationMs: VACATE_MS },
      { paid: SIGNAL_PRICE, durationMs: 0 },
    ]) {
      const target = createTamperedCity();
      const { now } = target.city;
      const { audit } = report(target, {
        constructionsUpsert: [makeConversion(target, { paid, finishAt: now + 86_400_000 })],
      });
      expect(audit.reasons).toContain('FINISH_AT_CLAMPED');
      expect(storedWork(target)?.finishAt).toBe(now + durationMs);
    }
  });

  it('开工以后不能把完工时刻往后改来多退钱', () => {
    const target = createTamperedCity();
    const work = makeConversion(target);
    report(target, { constructionsUpsert: [work] });
    wait(target, 60);
    report(target, {
      constructionsUpsert: [{ ...work, startedAt: target.city.now, finishAt: work.finishAt + 1 }],
    });
    expect(storedWork(target)).toMatchObject({
      startedAt: work.startedAt,
      finishAt: work.finishAt,
    });
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(-ROUNDABOUT_PRICE / 2);
  });

  it('重复上报不重复收钱，改付款额、等级和类型都不生效', () => {
    const target = createTamperedCity();
    const work = makeConversion(target);
    report(target, { constructionsUpsert: [work] });
    for (const forged of [
      { paid: 1_000_000_000 },
      { fromLevel: 1, toLevel: 2 },
      { kind: 'build' as const, toLevel: 1 },
      { objectId: 5 },
    ]) {
      report(target, { constructionsUpsert: [{ ...work, ...forged }] });
      expect(storedWork(target)).toEqual(work);
    }
    expect(target.net).toBe(-ROUNDABOUT_PRICE);
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(0);
  });

  it('重复取消只退一次；同一批里先取消再报同一个编号也不收', () => {
    const target = createTamperedCity();
    const work = makeConversion(target);
    report(target, { constructionsUpsert: [work] });
    report(target, cancelIds(WORK_ID, WORK_ID));
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(0);
    report(target, { constructionsUpsert: [work], ...cancelIds(WORK_ID) });
    expect(target.net).toBe(0);
    expect(storedWork(target)).toBeUndefined();
  });

  it('换好并过了撤销窗口就不再退钱，工程也清掉', () => {
    const target = createTamperedCity();
    report(target, {
      constructionsUpsert: [makeConversion(target, { finishAt: target.city.now })],
    });
    wait(target, 11);
    report(target, {});
    expect(storedWork(target)).toBeUndefined();
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(-ROUNDABOUT_PRICE);
  });

  it('拆成几份或并成一份，扣的钱一样', () => {
    const makeWorks = (target: TamperedCity) =>
      [0, 2, 4].map((offset) =>
        makeConversion(target, { id: WORK_ID + offset, objectId: BATCH_ID + offset }),
      );
    const merged = createTamperedCity();
    report(merged, { constructionsUpsert: makeWorks(merged) });
    const split = createTamperedCity();
    makeWorks(split).forEach((work, index) => {
      report(split, { constructionsUpsert: [work] }, { partsLeft: 2 - index });
    });
    expect(merged.net).toBe(-3 * ROUNDABOUT_PRICE);
    expect(split.net).toBe(merged.net);
  });

  it('冒用路的编号的不收；换路口的批次编号也不能再拿去修路铺轨', () => {
    const target = createTamperedCity();
    const road = makeRoad(1, 'two_lane', [10, 10], [20, 10]);
    report(target, { roadsUpsert: [road], constructionsUpsert: [makeWork(target, 2, 1)] });
    const { net } = target;
    const { audit } = report(target, {
      constructionsUpsert: [makeConversion(target, { objectId: 1 })],
    });
    expect(audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(target.net).toBe(net);

    report(target, { constructionsUpsert: [makeConversion(target)] });
    const reused = report(target, {
      roadsUpsert: [makeRoad(BATCH_ID, 'two_lane', [10, 20], [20, 20])],
      railsUpsert: [makeRail(BATCH_ID, [10, 30], [20, 30])],
    });
    expect(reused.audit.reasons).toEqual(
      expect.arrayContaining(['ROAD_REJECTED', 'RAIL_REJECTED']),
    );
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(net);
  });

  it('修路的工程报成换路口，少付的钱照样按路的造价补扣', () => {
    const honest = createTamperedCity();
    const road = makeRoad(1, 'four_lane', [10, 10], [30, 10]);
    report(honest, { roadsUpsert: [road], constructionsUpsert: [makeWork(honest, 2, 1)] });
    const forged = createTamperedCity();
    report(forged, {
      roadsUpsert: [road],
      constructionsUpsert: [makeConversion(forged, { id: 2, objectId: 1, paid: SIGNAL_PRICE })],
    });
    expect(forged.net).toBe(honest.net);
    report(forged, cancelIds(2));
    expect(forged.net).toBe(honest.net);
  });

  it('看广告只能缩短工期，加速后退款跟着变少', () => {
    const target = createTamperedCity();
    const work = makeConversion(target);
    report(target, { constructionsUpsert: [work] });
    wait(target, 30);
    const finishAt = target.city.now + 30_000;
    report(
      target,
      { constructionsUpsert: [{ ...work, finishAt }] },
      { adSpeedups: { [WORK_ID]: 60 } },
    );
    expect(storedWork(target)?.finishAt).toBe(finishAt);
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(-ROUNDABOUT_PRICE / 2);
  });

  it('按完整存档重建时声称付得更多的工程不收，取消退不到钱', () => {
    const target = createTamperedCity();
    report(target, { constructionsUpsert: [makeConversion(target)] });
    target.server.verified = {
      ...target.server.verified,
      constructions: [makeConversion(target, { paid: 1_000_000_000 })],
    };
    rebuildFromSave(target);
    expect(target.server.verified.constructions).toEqual([]);
    report(target, cancelIds(WORK_ID));
    expect(target.net).toBe(-ROUNDABOUT_PRICE);
  });
});
