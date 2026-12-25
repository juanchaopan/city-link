import {
  type CitySyncRequest,
  PROTOCOL_VERSION,
  type SyncChanges,
  type SyncConstruction,
  type SyncFacilityObject,
  type SyncRailSegment,
  type SyncRoadSegment,
  type SyncTransitLine,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type CityMetaForVerify,
  computeRoadBaseDurationSec,
  createEmptyVerifiedState,
  estimateChangesBuildCostFloor,
  SIM_MAP_SIZE,
  tileIndexOf,
  type VerifiedCityState,
  verifySyncBatch,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { type QueuedSyncBatch, splitSyncBatch } from '../net/sync-batch-split';
import { createEmptySyncChanges } from '../net/sync-changes';

const NOW = 1_700_000_000_000;
const START_MONEY = 1_000_000_000;
const { metroLine, metroStation } = BALANCE_CONFIG_V1.money.transportInfra;
const NO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 第 y 行从 x0 到 x1 的一排格子。 */
function row(y: number, x0: number, x1: number): number[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => tileIndexOf(x0 + i, y, SIM_MAP_SIZE));
}

function makeRail(id: number, y: number, x0: number, x1: number): SyncRailSegment {
  const tiles = row(y, x0, x1);
  return { id, tiles, length: tiles.length };
}

const asRoad = (rail: SyncRailSegment): SyncRoadSegment => ({
  ...rail,
  grade: 'two_lane',
  elevated: false,
});

interface MetroWork {
  readonly line: SyncTransitLine;
  readonly stations: readonly SyncFacilityObject[];
  readonly work: SyncConstruction;
}

/** 第 y 行上新挖的一条地铁：线、两座站和工程的编号从 id 起连着排。 */
function makeMetro(id: number, y: number, number: number): MetroWork {
  const path = row(y, 10, 90);
  const stopXs = [10, 90];
  const durationSec = Math.max(
    computeRoadBaseDurationSec('highway', false, path.length),
    BALANCE_CONFIG_V1.time.constructionSec.metroStation,
  );
  const period = { startedAt: NOW, finishAt: NOW + durationSec * 1_000 };
  const paid = path.length * metroLine.buildCost + stopXs.length * metroStation.buildCost;
  return {
    line: {
      id,
      mode: 'metro',
      number,
      loop: false,
      stops: stopXs.map((x) => tileIndexOf(x, y, SIM_MAP_SIZE)),
      path,
      suspended: false,
      status: 'constructing',
      ...period,
    },
    stations: stopXs.map((anchorX, i) => ({
      id: id + 1 + i,
      kind: 'metro_station',
      subtype: 'metro_station',
      level: 1,
      anchorX,
      anchorY: y,
      width: 2,
      depth: 2,
      status: 'constructing',
      ...period,
    })),
    work: {
      id: id + 1 + stopXs.length,
      objectId: id,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      ...period,
      undoUntil: NOW + 10_000,
      paid,
    },
  };
}

function buildMetros(metros: readonly MetroWork[]): Partial<SyncChanges> {
  return {
    transitLinesUpsert: metros.map(({ line }) => line),
    objectsUpsert: metros.flatMap(({ stations }) => stations),
    constructionsUpsert: metros.map(({ work }) => work),
  };
}

const costOf = (metros: readonly MetroWork[]): number =>
  metros.reduce((sum, { work }) => sum + work.paid, 0);

function splitChanges(
  changes: Partial<SyncChanges>,
  money: { readonly cost?: number; readonly refund?: number },
  maxRequestBytes: number,
): QueuedSyncBatch[] {
  const { cost = 0, refund = 0 } = money;
  return splitSyncBatch({
    cityId: 'p1_1',
    draft: {
      configVersion: BALANCE_CONFIG_V1.version,
      moneyDelta: refund - cost,
      taxReportedByClass: NO_TAX,
      expenseReported: cost,
      xpDelta: 0,
      creditsApplied: 1,
      changes: { ...createEmptySyncChanges(), ...changes },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    },
    baseBatchId: 'b1',
    sentAt: NOW,
    maxRequestBytes,
    estimateChangesBuildCost: (part) => estimateChangesBuildCostFloor(part),
  });
}

function makeCityMeta(money: number): CityMetaForVerify {
  return {
    level: 8,
    xp: 0,
    money,
    creditsApplied: 1,
    lastSyncAt: NOW,
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
    verifiedTaxByClass: NO_TAX,
    verifiedHoursMilli: 0,
    isBot: false,
  };
}

/** 服务端依次核对每一包，返回最后的资金、数据和全部截断原因。 */
function verifyParts(existing: Partial<VerifiedCityState>, parts: readonly QueuedSyncBatch[]) {
  let verified: VerifiedCityState = { ...createEmptyVerifiedState(1), ...existing };
  let money = START_MONEY;
  const reasons: string[] = [];
  for (const part of parts) {
    const request: CitySyncRequest = {
      action: 'city.sync',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      ...part,
    };
    const result = verifySyncBatch({
      verifiedState: verified,
      cityMeta: makeCityMeta(money),
      request,
      serverNow: NOW,
      newlyAppliedCredits: [],
    });
    reasons.push(...result.audit.reasons);
    verified = result.nextVerifiedState;
    money = result.nextMoney;
  }
  return { spent: START_MONEY - money, reasons, verified };
}

const ROWS = [20, 24, 28, 32, 36, 40];
const LEFTS = ROWS.map((y, i) => makeRail(100 + i, y, 10, 60));
const RIGHTS = ROWS.map((y, i) => makeRail(200 + i, y, 60, 110));
const WHOLES = ROWS.map((y, i) => makeRail(100 + i, y, 10, 110));
const RIGHT_IDS = RIGHTS.map(({ id }) => id);
const METROS = [0, 1, 2, 3].map((i) => makeMetro(1_000 + i * 10, 100 + i * 4, i + 1));

/** 只装得下一两条线或几条铁轨的大小，用来逼出多包。 */
const SMALL_PART_BYTES = 3_500;
/** 整组铁轨刚好装得下，再加地铁就要另起一包。 */
const GROUP_PART_BYTES = 6_500;

const PATH_KINDS = [
  { name: '铁轨', upsertKey: 'railsUpsert', removeKey: 'railsRemove', storedKey: 'rails' },
  { name: '道路', upsertKey: 'roadsUpsert', removeKey: 'roadsRemove', storedKey: 'roads' },
] as const;

describe('拆开的几包由服务端逐包核对，不多收也不少收', () => {
  describe.each(PATH_KINDS)('$name', ({ upsertKey, removeKey, storedKey }) => {
    const toStored = (rails: readonly SyncRailSegment[]) =>
      storedKey === 'roads' ? rails.map(asRoad) : [...rails];

    it('合并的移除和新段放在第一包，后面新建的地铁照价付钱', () => {
      const cost = costOf(METROS);
      const changes = {
        [upsertKey]: toStored(WHOLES),
        [removeKey]: RIGHT_IDS,
        ...buildMetros(METROS),
      };
      const parts = splitChanges(changes, { cost }, GROUP_PART_BYTES);

      expect(parts.length).toBeGreaterThan(1);
      expect(parts[0]?.changes[removeKey]).toEqual(RIGHT_IDS);
      expect(parts[0]?.changes[upsertKey]).toHaveLength(WHOLES.length);
      const { spent, reasons, verified } = verifyParts(
        { [storedKey]: toStored([...LEFTS, ...RIGHTS]) },
        parts,
      );
      expect({ spent, reasons }).toEqual({ spent: cost, reasons: [] });
      expect(verified[storedKey]).toEqual(toStored(WHOLES));
    });

    it('合并的一组超过一包时，新段全部发完才发移除，不收钱', () => {
      const changes = { [upsertKey]: toStored(WHOLES), [removeKey]: RIGHT_IDS };
      const parts = splitChanges(changes, {}, SMALL_PART_BYTES);

      const lastUpsert = parts.findLastIndex((part) => part.changes[upsertKey].length > 0);
      const firstRemove = parts.findIndex((part) => part.changes[removeKey].length > 0);
      expect(lastUpsert).toBeGreaterThan(0);
      expect(firstRemove).toBeGreaterThanOrEqual(lastUpsert);
      const { spent, reasons, verified } = verifyParts(
        { [storedKey]: toStored([...LEFTS, ...RIGHTS]) },
        parts,
      );
      expect({ spent, reasons }).toEqual({ spent: 0, reasons: [] });
      expect(verified[storedKey]).toEqual(toStored(WHOLES));
    });

    it('切断的一组超过一包时，编号大的新段先发，不收钱', () => {
      const changes = { [upsertKey]: toStored([...LEFTS, ...RIGHTS]) };
      const parts = splitChanges(changes, {}, SMALL_PART_BYTES);

      const sentIds = parts.flatMap((part) => part.changes[upsertKey].map(({ id }) => id));
      expect(parts.length).toBeGreaterThan(1);
      expect(sentIds).toEqual([...sentIds].sort((a, b) => b - a));
      const { spent, reasons, verified } = verifyParts({ [storedKey]: toStored(WHOLES) }, parts);
      expect({ spent, reasons }).toEqual({ spent: 0, reasons: [] });
      expect(verified[storedKey]).toEqual(toStored([...LEFTS, ...RIGHTS]));
    });
  });

  it('取消的工程和它的移除、合并的新段都在第一包，全额退款', () => {
    const [cancelled, ...built] = METROS;
    if (!cancelled) throw new Error('缺少要取消的线路');
    const setup = verifyParts(
      { rails: [...LEFTS, ...RIGHTS] },
      splitChanges(buildMetros([cancelled]), { cost: cancelled.work.paid }, 200_000),
    );
    expect(setup).toMatchObject({ spent: cancelled.work.paid, reasons: [] });

    const cost = costOf(built);
    const refund = cancelled.work.paid;
    const parts = splitChanges(
      {
        ...buildMetros(built),
        railsUpsert: WHOLES,
        railsRemove: RIGHT_IDS,
        transitLinesRemove: [cancelled.line.id],
        objectsRemove: cancelled.stations.map(({ id }) => id),
        constructionsCancel: {
          cancelledIds: [cancelled.work.id],
          clientCancelledBorderConstructionIds: [],
        },
      },
      { cost, refund },
      GROUP_PART_BYTES,
    );

    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]?.changes).toMatchObject({
      constructionsCancel: { cancelledIds: [cancelled.work.id] },
      transitLinesRemove: [cancelled.line.id],
      objectsRemove: cancelled.stations.map(({ id }) => id),
      railsRemove: RIGHT_IDS,
    });
    expect(parts[0]?.changes.railsUpsert).toHaveLength(WHOLES.length);
    const { spent, reasons, verified } = verifyParts(setup.verified, parts);
    expect({ spent, reasons }).toEqual({ spent: cost - refund, reasons: [] });
    expect(verified.transitLines?.map(({ id }) => id)).toEqual(built.map(({ line }) => line.id));
  });

  it('每条新线和它的站、工程在同一包，每包只付自己那几条线的钱', () => {
    const cost = costOf(METROS);
    const parts = splitChanges(buildMetros(METROS), { cost }, SMALL_PART_BYTES);

    expect(parts.length).toBeGreaterThan(1);
    for (const { changes, expenseReported } of parts) {
      const own = METROS.filter(({ line }) =>
        changes.transitLinesUpsert?.some(({ id }) => id === line.id),
      );
      expect(changes.objectsUpsert).toEqual(own.flatMap(({ stations }) => stations));
      expect(changes.constructionsUpsert).toEqual(own.map(({ work }) => work));
      expect(expenseReported).toBe(costOf(own));
    }
    const { spent, reasons, verified } = verifyParts({}, parts);
    expect({ spent, reasons }).toEqual({ spent: cost, reasons: [] });
    expect(verified.constructions.map(({ paid }) => paid)).toEqual(
      METROS.map(({ work }) => work.paid),
    );
  });

  it('合并落在中间包时不占后面几包的支出', () => {
    const cost = costOf(METROS);
    // 分区补丁排在路网前面，把合并挤到第二包
    const zonePatches: SyncChanges['zonePatches'] = Array.from({ length: 60 }, (_, i) => ({
      start: 60_000 + i * 2,
      count: 1,
      zone: 'none',
      densityCap: 'low',
    }));
    const parts = splitChanges(
      { zonePatches, railsUpsert: WHOLES, railsRemove: RIGHT_IDS, ...buildMetros(METROS) },
      { cost },
      GROUP_PART_BYTES,
    );

    const mergeIndex = parts.findIndex(({ changes }) => changes.railsRemove.length > 0);
    expect(mergeIndex).toBeGreaterThan(0);
    expect(mergeIndex).toBeLessThan(parts.length - 1);
    expect(parts[mergeIndex]?.changes.railsUpsert).toHaveLength(WHOLES.length);
    const { spent, reasons } = verifyParts({ rails: [...LEFTS, ...RIGHTS] }, parts);
    expect({ spent, reasons }).toEqual({ spent: cost, reasons: [] });
  });
});
