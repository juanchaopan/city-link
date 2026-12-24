import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { addRoadSegment, createCitySimState, upsertConstruction } from './sim-state';
import type { CitySimState } from './sim-state';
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
import { cancelConstruction } from './undo-cancel';
import { fromStoredLedger } from './work-ledger';

const { fourLaneRoad, highwayGround, highwayElevated } = BALANCE_CONFIG_V1.money.transportInfra;
const TILE_COUNT = 100;
const LINE_ENDS = [
  [10, 20],
  [109, 20],
] as const satisfies readonly Point[];
/** 比最长的工期还长。 */
const LONG_WAIT_SEC = 200_000;

/** 早就修好的旧路，和它的改建工程。 */
const OLD = { roadId: 500, workId: 700 } as const;
/** 后来新修的路，付了全部的钱。 */
const COVER = { roadId: 600, workId: 601 } as const;

const TARGETS = [
  { name: '四车道', grade: 'four_lane', elevated: false, toLevel: 2, infra: fourLaneRoad },
  { name: '地面高速', grade: 'highway', elevated: false, toLevel: 3, infra: highwayGround },
  { name: '高架', grade: 'highway', elevated: true, toLevel: 4, infra: highwayElevated },
] as const;

type Target = (typeof TARGETS)[number];

const TIMINGS = [
  { when: '新路和改建同一批上报', isSplit: false },
  { when: '新路先报，改建下一批再报', isSplit: true },
] as const;

interface WaivedUpgrade {
  readonly tampered: TamperedCity;
  /** 动工以前花掉的钱。 */
  readonly spentBefore: number;
}

const spentOf = ({ net }: TamperedCity): number => -net;

const listGrades = ({ server }: TamperedCity): (readonly [number, string])[] =>
  server.verified.roads.map(({ id, grade }) => [id, grade] as const);

const makeTargetRoad = ({ grade, elevated }: Target, roadId: number) => ({
  ...makeRoad(roadId, grade, ...LINE_ENDS),
  elevated,
});

function createCityWithOldRoad(grade: 'two_lane' | 'highway'): WaivedUpgrade {
  const tampered = createTamperedCity();
  report(tampered, { roadsUpsert: [makeRoad(OLD.roadId, grade, ...LINE_ENDS)] });
  wait(tampered, 100);
  report(tampered, {});
  return { tampered, spentBefore: spentOf(tampered) };
}

/** 沿着旧的两车道修一条更好的，旧路的改建靠新路免单。 */
function startWaivedUpgrade(target: Target, isSplit: boolean, paid = 0): WaivedUpgrade {
  const { tampered, spentBefore } = createCityWithOldRoad('two_lane');
  const cover = {
    roadsUpsert: [makeTargetRoad(target, COVER.roadId)],
    constructionsUpsert: [makeWork(tampered, COVER.workId, COVER.roadId)],
  };
  const { toLevel } = target;
  const upgrade = makeWork(tampered, OLD.workId, OLD.roadId, {
    ...{ kind: 'upgrade', fromLevel: 1, toLevel, paid },
  });
  if (isSplit) {
    report(tampered, cover);
    report(tampered, { constructionsUpsert: [upgrade] });
  } else {
    report(tampered, { ...cover, constructionsUpsert: [...cover.constructionsUpsert, upgrade] });
  }
  return { tampered, spentBefore };
}

function finishUpgrade(tampered: TamperedCity, target: Target): void {
  wait(tampered, LONG_WAIT_SEC);
  report(tampered, { roadsUpsert: [makeTargetRoad(target, OLD.roadId)] });
}

/** 客户端手里和服务端一样的城市：同样的路、工程和账。 */
function createClientState({ server: { verified } }: TamperedCity): CitySimState {
  const state = createCitySimState({ level: 8, money: 0 });
  for (const road of verified.roads) addRoadSegment(state, road);
  for (const work of verified.constructions) upsertConstruction(state, work);
  for (const item of verified.workLedgers ?? []) {
    state.workLedgers.set(item.constructionId, fromStoredLedger(item));
  }
  return state;
}

describe.each(TARGETS)('旧路靠新修的路免单改建（$name）', (target) => {
  const targetCost = TILE_COUNT * target.infra.buildCost;

  it.each(TIMINGS)('$when：新路取消时，免单的格子不退', ({ isSplit }) => {
    const { tampered } = startWaivedUpgrade(target, isSplit);
    const spent = spentOf(tampered);
    report(tampered, cancelIds(COVER.workId));
    expect(spentOf(tampered)).toBe(spent);
    finishUpgrade(tampered, target);
    expect(listGrades(tampered)).toEqual([[OLD.roadId, target.grade]]);
    expect(spentOf(tampered)).toBeGreaterThanOrEqual(targetCost);
  });

  it('改建付了一小部分也一样', () => {
    const { tampered } = startWaivedUpgrade(target, true, 1_000);
    report(tampered, cancelIds(COVER.workId));
    finishUpgrade(tampered, target);
    expect(spentOf(tampered)).toBeGreaterThanOrEqual(targetCost);
  });

  it.each(TIMINGS)('$when：先取消改建，新路仍能全额退', ({ isSplit }) => {
    const { tampered, spentBefore } = startWaivedUpgrade(target, isSplit);
    report(tampered, cancelIds(OLD.workId));
    report(tampered, cancelIds(COVER.workId));
    expect(spentOf(tampered)).toBe(spentBefore);
  });

  it('两个工程一起取消，新路全额退', () => {
    const { tampered, spentBefore } = startWaivedUpgrade(target, false);
    report(tampered, cancelIds(COVER.workId, OLD.workId));
    expect(listGrades(tampered)).toEqual([[OLD.roadId, 'two_lane']]);
    expect(spentOf(tampered)).toBe(spentBefore);
  });

  it('旧路带着改建一起移除以后，新路全额退', () => {
    const { tampered, spentBefore } = startWaivedUpgrade(target, false);
    report(tampered, { roadsRemove: [OLD.roadId] });
    report(tampered, cancelIds(COVER.workId));
    expect(listGrades(tampered)).toEqual([]);
    expect(spentOf(tampered)).toBe(spentBefore);
  });

  it.each([
    { order: '先取消新路', workIds: [COVER.workId, OLD.workId] },
    { order: '先取消改建', workIds: [OLD.workId, COVER.workId] },
  ])('$order，客户端每一步算出的退款和服务端一样', ({ workIds }) => {
    const { tampered } = startWaivedUpgrade(target, false);
    const state = createClientState(tampered);
    for (const workId of workIds) {
      const result = cancelConstruction(state, workId, tampered.city.now);
      const spent = spentOf(tampered);
      report(tampered, cancelIds(workId));
      expect(result).toMatchObject({ ok: true, refunded: spent - spentOf(tampered) });
    }
  });
});

describe('往便宜的等级改', () => {
  it('本来就不收钱，不算免单，横穿的两车道取消时全额退', () => {
    const { tampered, spentBefore } = createCityWithOldRoad('highway');
    const downgrade = { kind: 'upgrade', fromLevel: 3, toLevel: 1, paid: 0 } as const;
    report(tampered, {
      roadsUpsert: [makeRoad(COVER.roadId, 'two_lane', [50, 15], [50, 25])],
      constructionsUpsert: [
        makeWork(tampered, COVER.workId, COVER.roadId),
        makeWork(tampered, OLD.workId, OLD.roadId, downgrade),
      ],
    });
    expect(spentOf(tampered)).toBeGreaterThan(spentBefore);
    report(tampered, cancelIds(COVER.workId));
    expect(spentOf(tampered)).toBe(spentBefore);
  });
});
