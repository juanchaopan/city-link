import {
  PROTOCOL_VERSION,
  type CitySyncRequest,
  type SyncBuilding,
  type SyncChanges,
} from '@city-link/protocol';
import {
  createEmptyVerifiedState,
  tileIndexOf,
  type ThroughRouteBorderPort,
  type VerifiedCityState,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import type { CityDoc } from '../repository/city-repository';
import { buildPlannedCitySummary, clampExportSupply } from './city-summary';

const NOW = 1_700_000_000_000;

function makeChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeRequest(
  changes: SyncChanges,
  summaryReport: CitySyncRequest['summaryReport'],
): CitySyncRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    action: 'city.sync',
    cityId: 'c1',
    batchId: 'b1',
    partIndex: 1,
    partCount: 1,
    sessionId: 's1',
    syncSeq: 3,
    configVersion: 1,
    clientSentAt: NOW,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes,
    summaryReport,
  };
}

function makeFactory(): SyncBuilding {
  return {
    id: 1,
    type: 'industrial',
    anchorX: 10,
    anchorY: 10,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'consumerGood',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [0, 5, 0, 0],
    status: 'active',
    statusSince: NOW,
  };
}

function planSummary(
  request: CitySyncRequest,
  nextVerified: VerifiedCityState = createEmptyVerifiedState(),
  borderPorts: readonly ThroughRouteBorderPort[] = [],
) {
  const city = { id: 'c1', region_id: 'r1', slot_id: 'c_1_1_1', sync_seq: 3 } as CityDoc;
  return buildPlannedCitySummary({
    city,
    request,
    prevVerified: createEmptyVerifiedState(),
    nextVerified,
    nextVerifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    nextVerifiedHoursMilli: 0,
    plannedImmediateOps: [],
    borderPorts,
    prevGameDate: 1,
    gameDate: 1,
    hadPendingPostCommit: false,
    serverNow: NOW,
  });
}

function stateWithFactory(): VerifiedCityState {
  const state = createEmptyVerifiedState();
  state.buildings = [makeFactory()];
  return state;
}

describe('clampExportSupply', () => {
  const verified = { 'consumerGood:2': 40, 'agriculture:1': 10 };

  it('协议 v5 客户端缺省 exportSupply 时按空对象处理', () => {
    expect(clampExportSupply(undefined, verified)).toEqual({});
  });

  it('逐项夹紧到 [0, 已核供应]，已核供应中不存在的键夹紧为 0', () => {
    expect(
      clampExportSupply({ 'consumerGood:2': 100, 'agriculture:1': 4, 'highTech:4': 7 }, verified),
    ).toEqual({ 'consumerGood:2': 40, 'agriculture:1': 4, 'highTech:4': 0 });
  });

  it('过滤原型污染键且返回普通对象', () => {
    const forged = JSON.parse('{"__proto__": 9, "constructor": 3, "consumerGood:2": 12}') as Record<
      string,
      number
    >;
    const clamped = clampExportSupply(forged, verified);
    expect(clamped).toEqual({ 'consumerGood:2': 12 });
    expect(Object.getPrototypeOf(clamped)).toBe(Object.prototype);
  });
});

describe('buildPlannedCitySummary 的供应写入', () => {
  it('v5 请求不带 exportSupply 时写入空 export_supply 与按已核楼宇重算的 verified_supply', () => {
    const request = makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), {
      unmetDemand: {},
      throughRouteCongestion: [],
    });
    const summary = planSummary(request, stateWithFactory());
    expect(summary?.export_supply).toEqual({});
    expect(summary?.verified_supply).toEqual({ 'consumerGood:2': 7 });
  });

  it('v6 请求的 exportSupply 合法值保留、超额夹紧、伪造键夹紧为 0', () => {
    const request = makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), {
      unmetDemand: {},
      throughRouteCongestion: [],
      exportSupply: { 'consumerGood:2': 5, 'highTech:4': 999 },
    });
    expect(planSummary(request, stateWithFactory())?.export_supply).toEqual({
      'consumerGood:2': 5,
      'highTech:4': 0,
    });

    const excess = makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), {
      unmetDemand: {},
      throughRouteCongestion: [],
      exportSupply: { 'consumerGood:2': 500 },
    });
    expect(planSummary(excess, stateWithFactory())?.export_supply).toEqual({
      'consumerGood:2': 7,
    });
  });

  it('仅 buildingsUpsert 或仅 buildingsRemove 变更也触发摘要更新，无结构变更时不写摘要', () => {
    const report = { unmetDemand: {}, throughRouteCongestion: [] };
    expect(
      planSummary(makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), report)),
    ).not.toBeNull();
    expect(planSummary(makeRequest(makeChanges({ buildingsRemove: [1] }), report))).not.toBeNull();
    expect(planSummary(makeRequest(makeChanges(), report))).toBeNull();
  });

  it('从已核路网与设施派生穿城 baseCostBps、拥堵夹紧、connected_port_keys、物流园、有效客运站与 2★+ 商场容量', () => {
    const state = createEmptyVerifiedState();
    const hwTiles: number[] = [];
    for (let x = 0; x < 256; x += 1) hwTiles.push(tileIndexOf(x, 100));
    const railTiles: number[] = [];
    for (let x = 0; x < 256; x += 1) railTiles.push(tileIndexOf(x, 140));
    state.roads = [{ id: 1, grade: 'highway', elevated: false, tiles: hwTiles, length: 256 }];
    state.rails = [{ id: 2, tiles: railTiles, length: 256 }];
    state.buildings = [
      {
        id: 10,
        type: 'commercial',
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        doorRoadId: 1,
        category: 'retail',
        variant: 0,
        styleSeed: 1,
        growthCount: 1,
        density: 'low',
        stars: 1,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [4, 0, 0, 0],
        status: 'active',
        statusSince: NOW,
      },
      {
        id: 11,
        type: 'commercial',
        anchorX: 14,
        anchorY: 10,
        width: 2,
        depth: 2,
        doorRoadId: 1,
        category: 'dining',
        variant: 0,
        styleSeed: 1,
        growthCount: 1,
        density: 'medium',
        stars: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [4, 6, 0, 0],
        status: 'active',
        statusSince: NOW,
      },
    ];
    state.objects = [
      {
        id: 21,
        kind: 'reward_building',
        subtype: 'logistics_park',
        level: 1,
        anchorX: 20,
        anchorY: 20,
        width: 4,
        depth: 4,
        status: 'active',
        startedAt: NOW - 10_000,
        finishAt: NOW - 1_000,
      },
      {
        id: 22,
        kind: 'transport_facility',
        subtype: 'railPassengerStation',
        level: 1,
        anchorX: 50,
        anchorY: 138,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: NOW - 10_000,
        finishAt: NOW - 1_000,
      },
      {
        id: 23,
        kind: 'transport_facility',
        subtype: 'internationalPort',
        level: 1,
        anchorX: 30,
        anchorY: 30,
        width: 4,
        depth: 4,
        status: 'active',
        startedAt: NOW - 10_000,
        finishAt: NOW - 1_000,
      },
    ];

    const borderPorts: ThroughRouteBorderPort[] = [
      { pairId: 'pair_w', edge: 'W', cell: 100, kind: 'highway', matched: true },
      { pairId: 'pair_e', edge: 'E', cell: 100, kind: 'highway', matched: true },
      { pairId: 'pair_w', edge: 'W', cell: 140, kind: 'rail', matched: true },
      { pairId: 'pair_e', edge: 'E', cell: 140, kind: 'rail', matched: true },
    ];
    const req = makeRequest(makeChanges({ roadsUpsert: state.roads }), {
      unmetDemand: {},
      throughRouteCongestion: [
        {
          fromPairId: 'pair_e',
          fromKind: 'highway',
          toPairId: 'pair_w',
          toKind: 'highway',
          factorMilli: 9_999,
        },
        {
          fromPairId: 'pair_e',
          fromKind: 'rail',
          toPairId: 'pair_w',
          toKind: 'rail',
          factorMilli: 4_500,
        },
      ],
    });
    const summary = planSummary(req, state, borderPorts);
    expect(summary?.slot_id).toBe('c_1_1_1');
    expect(summary?.has_logistics_park).toBe(true);
    expect(summary?.has_valid_passenger_station).toBe(true);
    expect(summary?.mall_cap_2plus).toBeGreaterThan(0);
    expect(summary?.hub_facilities).toEqual([{ facilityId: 23, subtype: 'internationalPort' }]);
    expect(summary?.through_routes).toEqual([
      {
        fromPairId: 'pair_e',
        fromKind: 'highway',
        toPairId: 'pair_w',
        toKind: 'highway',
        baseCostBps: 10_000,
        factorMilli: 5_000,
      },
      {
        fromPairId: 'pair_e',
        fromKind: 'rail',
        toPairId: 'pair_w',
        toKind: 'rail',
        baseCostBps: 10_000,
        factorMilli: 1_000,
      },
    ]);
  });
});
