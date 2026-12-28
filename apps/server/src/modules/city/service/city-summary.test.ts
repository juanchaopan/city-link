import {
  PROTOCOL_VERSION,
  type CitySyncRequest,
  type SyncBuilding,
  type SyncChanges,
} from '@city-link/protocol';
import {
  createEmptyVerifiedState,
  settleRegionTrade,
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

  it('未传下界且缺省 exportSupply 时返回空对象；有下界时为 2★–4★ 自动补齐权威下界', () => {
    expect(clampExportSupply(undefined, verified)).toEqual({});
    expect(clampExportSupply(undefined, verified, { 'consumerGood:2': 32 })).toEqual({
      'consumerGood:2': 32,
    });
  });

  it('逐项夹紧到 [minExport, 已核供应]，不在已核供应中的伪造键丢弃', () => {
    expect(
      clampExportSupply({ 'consumerGood:2': 100, 'agriculture:1': 4, 'highTech:4': 7 }, verified),
    ).toEqual({ 'consumerGood:2': 40, 'agriculture:1': 4 });
    expect(
      clampExportSupply({ 'consumerGood:2': 5, 'agriculture:1': 4, 'highTech:4': 7 }, verified, {
        'consumerGood:2': 30,
      }),
    ).toEqual({ 'consumerGood:2': 30, 'agriculture:1': 4 });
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

function makeHighTechAttackState(): VerifiedCityState {
  const state = createEmptyVerifiedState();
  state.totals.totalPopulation = 200; // 本地 highTech 最大需求仅 ceil(200 * 0.5) = 100
  state.buildings = [0, 1, 2, 3].map((idx) => ({
    id: 100 + idx,
    type: 'industrial',
    anchorX: 10 + idx * 5,
    anchorY: 10,
    width: 4,
    depth: 4,
    doorRoadId: 1,
    category: 'highTech',
    variant: 0,
    styleSeed: idx + 1,
    growthCount: 1,
    density: 'high',
    stars: 4,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [0, 0, 0, 1_563],
    status: 'active',
    statusSince: NOW,
  }));
  state.objects = [
    {
      id: 200,
      kind: 'transport_facility',
      subtype: 'internationalPort',
      level: 1,
      anchorX: 40,
      anchorY: 40,
      width: 4,
      depth: 4,
      status: 'active',
      startedAt: NOW - 20_000,
      finishAt: NOW - 10_000,
    },
  ];
  return state;
}

function settleSingleForeignHighTechCity(
  exportSupply: Readonly<Record<string, number>>,
  verifiedSupply: Readonly<Record<string, number>>,
): number {
  const settled = settleRegionTrade({
    regionId: 'r1',
    regionName: '星海地区',
    regionSeq: 1,
    countrySeed: 42,
    gameDate: 5,
    cities: [
      {
        cityId: 'c1',
        slotId: 'c_1_1_1',
        syncSeq: 4,
        inMarket: true,
        population: 200,
        taxPerGameDay: 100_000,
        exportSupply,
        verifiedSupply,
        unmetDemand: {},
        throughRoutes: [],
        connectedPortKeys: [],
        docks: [],
        facilities: [{ facilityId: 200, subtype: 'internationalPort' }],
        rewardAttraction: {
          shortAttraction: 0,
          longAttraction: 0,
          shortPerNeighbor: 0,
          shopperMultiplierBps: 10_000,
        },
        hasLogisticsPark: false,
        hasValidPassengerStation: false,
        mallCap2Plus: 0,
      },
    ],
    borderPairs: [],
    riverSlotEntries: [],
    nationalDemandShare: {},
    foreignMarketCaps: { highTech: 200 },
  });
  return settled.perCity.c1?.tierSaleRates?.['highTech:4']?.foreignMilli ?? 0;
}

function readCityConsumer4Outcome(
  perCity: ReturnType<typeof settleRegionTrade>['perCity'],
  cityId: string,
): { rate: number; toll: number } {
  const entry = perCity[cityId];
  return {
    rate: entry?.tierSaleRates?.['consumerGood:4']?.regionalMilli ?? 0,
    toll: entry?.totalToll ?? 0,
  };
}

function settleWashTradePair(
  exportSupply: Readonly<Record<string, number>>,
  verifiedSupply: Readonly<Record<string, number>>,
  unmetDemand: Readonly<Record<string, number>>,
): { c1Rate: number; c2Rate: number; c1Toll: number; c2Toll: number } {
  const makeCity = (cityId: string, slotId: string) => ({
    cityId,
    slotId,
    syncSeq: 4,
    inMarket: true,
    population: 10_000,
    taxPerGameDay: 100_000,
    exportSupply,
    verifiedSupply,
    unmetDemand,
    throughRoutes: [],
    connectedPortKeys: ['highway:p1'],
    docks: [],
    facilities: [],
    rewardAttraction: {
      shortAttraction: 0,
      longAttraction: 0,
      shortPerNeighbor: 0,
      shopperMultiplierBps: 10_000,
    },
    hasLogisticsPark: false,
    hasValidPassengerStation: false,
    mallCap2Plus: 0,
  });
  const settled = settleRegionTrade({
    regionId: 'r1',
    regionName: '对敲检测区',
    regionSeq: 1,
    countrySeed: 7,
    gameDate: 3,
    cities: [makeCity('c1', 'c_1_1_1'), makeCity('c2', 'c_1_1_2')],
    borderPairs: [
      { pairId: 'p1', kind: 'highway', cityAId: 'c1', cityBId: 'c2', isGateway: false },
    ],
    riverSlotEntries: [],
    nationalDemandShare: {},
    foreignMarketCaps: {},
  });
  const c1 = readCityConsumer4Outcome(settled.perCity, 'c1');
  const c2 = readCityConsumer4Outcome(settled.perCity, 'c2');
  return { c1Rate: c1.rate, c2Rate: c2.rate, c1Toll: c1.toll, c2Toll: c2.toll };
}

describe('buildPlannedCitySummary 的供应写入', () => {
  it('省略 exportSupply 时按权威下界补齐 2★–4★ 供应并重算 verified_supply', () => {
    const request = makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), {
      unmetDemand: {},
      throughRouteCongestion: [],
    });
    const summary = planSummary(request, stateWithFactory());
    expect(summary?.verified_supply).toEqual({ 'consumerGood:2': 7 });
    // 0 人口本地最大需求为 0，权威下界等于 verified_supply
    expect(summary?.export_supply).toEqual({ 'consumerGood:2': 7 });
  });

  it('v6 请求在有本地人口需求时保留合法值、超额夹紧、伪造键丢弃', () => {
    const populatedState = stateWithFactory();
    populatedState.totals.totalPopulation = 20; // 本地最大消费品需求 ceil(20 * 1.2) = 24 >= 7 -> minExport = 0
    const request = makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), {
      unmetDemand: {},
      throughRouteCongestion: [],
      exportSupply: { 'consumerGood:2': 5, 'highTech:4': 999 },
    });
    expect(planSummary(request, populatedState)?.export_supply).toEqual({
      'consumerGood:2': 5,
    });

    const excess = makeRequest(makeChanges({ buildingsUpsert: [makeFactory()] }), {
      unmetDemand: {},
      throughRouteCongestion: [],
      exportSupply: { 'consumerGood:2': 500 },
    });
    expect(planSummary(excess, populatedState)?.export_supply).toEqual({
      'consumerGood:2': 7,
    });
  });

  it('安全防作弊 2：少报或省略 4★ 高科技 exportSupply 被夹紧到权威下界，地区结算中无法刷高售出率', () => {
    const state = makeHighTechAttackState();
    const expectedMinExport = 10_000 - 100;

    const underreportReq = makeRequest(makeChanges({ buildingsUpsert: state.buildings }), {
      unmetDemand: {},
      throughRouteCongestion: [],
      exportSupply: { 'highTech:4': 200 },
    });
    const underreportSummary = planSummary(underreportReq, state);
    if (!underreportSummary) throw new Error('expected summary');
    expect(underreportSummary.verified_supply).toEqual({ 'highTech:4': 10_000 });
    expect(underreportSummary.export_supply?.['highTech:4']).toBe(expectedMinExport);

    const omitReq = makeRequest(makeChanges({ buildingsUpsert: state.buildings }), {
      unmetDemand: {},
      throughRouteCongestion: [],
      exportSupply: {},
    });
    expect(planSummary(omitReq, state)?.export_supply?.['highTech:4']).toBe(expectedMinExport);

    const ht4Rate = settleSingleForeignHighTechCity(
      underreportSummary.export_supply ?? {},
      underreportSummary.verified_supply ?? {},
    );
    expect(ht4Rate).toBeGreaterThan(0);
    expect(ht4Rate).toBeLessThan(30);
  });

  it('安全防作弊 3：同品类 export_supply 与 unmet_demand 严格互斥，封堵双城对敲刷售出率与过路费', () => {
    const consumerFactory4: SyncBuilding = {
      id: 501,
      type: 'industrial',
      anchorX: 10,
      anchorY: 10,
      width: 4,
      depth: 4,
      doorRoadId: 1,
      category: 'consumerGood',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'high',
      stars: 4,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [0, 0, 0, 8_000], // 日产 consumerGood:4 = 16_000
      status: 'active',
      statusSince: NOW,
    };
    const state = createEmptyVerifiedState();
    state.totals.totalPopulation = 10_000; // 本地 consumerGood 上限 12_000，highTech 上限 5_000
    state.buildings = [consumerFactory4];

    // 1. 客户端同时上报同品类 exportSupply（4★ 消费品）与 unmetDemand（含规范键与蛇形别名），以及另一不冲突品类 highTech
    const washReq = makeRequest(makeChanges({ buildingsUpsert: state.buildings }), {
      exportSupply: { 'consumerGood:4': 12_000 },
      unmetDemand: { consumerGood: 12_000, consumer_good: 12_000, highTech: 500 },
      throughRouteCongestion: [],
    });
    const washSummary = planSummary(washReq, state);
    if (!washSummary) throw new Error('expected summary');
    expect(washSummary.export_supply?.['consumerGood:4']).toBe(12_000);
    expect(washSummary.unmet_demand).toEqual({
      consumerGood: 0,
      consumer_good: 0,
      highTech: 500,
    });

    // 2. 即使客户端上报 1★ 出口键也与同品类 unmetDemand 互斥
    const star1State = createEmptyVerifiedState();
    star1State.totals.totalPopulation = 10_000;
    star1State.buildings = [
      { ...consumerFactory4, id: 502, stars: 1, jobsByStars: [1_000, 0, 0, 0] },
    ];
    const star1Req = makeRequest(makeChanges({ buildingsUpsert: star1State.buildings }), {
      exportSupply: { 'consumerGood:1': 500 },
      unmetDemand: { consumerGood: 8_000, consumer_good: 8_000 },
      throughRouteCongestion: [],
    });
    expect(planSummary(star1Req, star1State)?.unmet_demand).toEqual({
      consumerGood: 0,
      consumer_good: 0,
    });

    // 3. 核实若不互斥清零则双城会对敲刷出高售出率，经服务端清零后双城售出率与过路费均归零
    const unclamped = settleWashTradePair(
      washSummary.export_supply ?? {},
      washSummary.verified_supply ?? {},
      { consumerGood: 12_000 },
    );
    expect(unclamped.c1Rate).toBeGreaterThan(0);
    expect(unclamped.c2Rate).toBeGreaterThan(0);

    const settled = settleWashTradePair(
      washSummary.export_supply ?? {},
      washSummary.verified_supply ?? {},
      washSummary.unmet_demand ?? {},
    );
    expect(settled.c1Rate).toBe(0);
    expect(settled.c2Rate).toBe(0);
    expect(settled.c1Toll).toBe(0);
    expect(settled.c2Toll).toBe(0);
  });

  it('同组交通枢纽在 10 秒替换重叠窗内只保留 1 座（优先非 demolishing）', () => {
    const state = createEmptyVerifiedState();
    state.objects = [
      {
        id: 301,
        kind: 'transport_facility',
        subtype: 'riverPort',
        level: 1,
        anchorX: 10,
        anchorY: 10,
        width: 3,
        depth: 2,
        status: 'demolishing',
        startedAt: NOW - 20_000,
        finishAt: NOW - 10_000,
      },
      {
        id: 302,
        kind: 'transport_facility',
        subtype: 'riverPort',
        level: 1,
        anchorX: 16,
        anchorY: 10,
        width: 3,
        depth: 2,
        status: 'active',
        startedAt: NOW - 5_000,
        finishAt: NOW - 1_000,
      },
    ];
    const req = makeRequest(makeChanges({ objectsUpsert: state.objects }), {
      unmetDemand: {},
      throughRouteCongestion: [],
    });
    const summary = planSummary(req, state);
    expect(summary?.hub_facilities).toEqual([{ facilityId: 302, subtype: 'riverPort' }]);
    expect(summary?.docks).toBe(1);
    expect(summary?.facilities).toEqual({ riverPort: 1 });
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
