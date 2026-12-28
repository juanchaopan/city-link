/**
 * 跨引擎金标准用例 18：16 城地区结算、货运网络、外地客人、3 次平滑窗口、CTSV v7 段 20 与 CTVF v1 段 16。
 */

import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { createCitySimState } from './sim-state';
import { applyDeliveredRegionResult, computeSmoothedExternalSaleRates } from './trade-smoothing';
import {
  aggregateNationalDemand,
  computeDefaultForeignMarket,
  settleRegionTrade,
} from './trade-settlement';
import type {
  RegionSettlementInput,
  SettlementBorderPairInput,
  SettlementCityInput,
  SettlementHubFacility,
  SettlementRiverSlotEntry,
  SettlementThroughRoute,
} from './trade-settlement';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  deriveMaxSaleCapsFromHistory,
  encodeVerifiedState,
  recordRegionResultIntoSaleCapHistory,
} from './verified-codec';

function makeBaseCity(
  idx: number,
  overrides: Partial<SettlementCityInput> = {},
): SettlementCityInput {
  const id = `c${String(idx).padStart(2, '0')}`;
  return {
    cityId: id,
    slotId: `slot_${String(idx).padStart(2, '0')}`,
    syncSeq: 10 + idx,
    inMarket: true,
    population: 5_000 + idx * 500,
    taxPerGameDay: 400_000,
    exportSupply: {},
    verifiedSupply: {},
    unmetDemand: {},
    throughRoutes: [],
    connectedPortKeys: [],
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
    mallCap2Plus: 2_000,
    ...overrides,
  };
}

function makeFacility(
  facilityId: number,
  subtype: SettlementHubFacility['subtype'],
): SettlementHubFacility {
  return { facilityId, subtype };
}

function makeRoute(
  fromPairId: string,
  toPairId: string,
  kind: 'highway' | 'rail',
  baseCostBps: number,
  factorMilli = 1_000,
): SettlementThroughRoute {
  return { fromPairId, fromKind: kind, toPairId, toKind: kind, baseCostBps, factorMilli };
}

function applyCoreTradeCities(cities: SettlementCityInput[]): void {
  cities[0] = makeBaseCity(0, {
    exportSupply: {
      'consumerGood:2': 200,
      'consumerGood:3': 300,
      'consumerGood:4': 250,
      'officeService:4': 180,
      'highTech:3': 160,
    },
    verifiedSupply: {
      'consumerGood:2': 200,
      'consumerGood:3': 260,
      'consumerGood:4': 250,
      'officeService:4': 180,
      'highTech:3': 160,
    },
    connectedPortKeys: ['highway:hw_0_1', 'highway:hw_0_4', 'rail:rl_0_1', 'rail:rl_0_8'],
    docks: [101],
    facilities: [makeFacility(101, 'riverPort')],
    hasLogisticsPark: true,
    rewardAttraction: {
      shortAttraction: 900,
      longAttraction: 1_200,
      shortPerNeighbor: 350,
      shopperMultiplierBps: 13_500,
    },
    hasValidPassengerStation: true,
    mallCap2Plus: 8_000,
  });
  cities[1] = makeBaseCity(1, {
    taxPerGameDay: 50_000,
    unmetDemand: { consumerGood: 80 },
    connectedPortKeys: ['highway:hw_0_1', 'highway:hw_1_2', 'rail:rl_0_1', 'rail:rl_1_2'],
    throughRoutes: [
      makeRoute('hw_0_1', 'hw_1_2', 'highway', 10_000, 2_200),
      makeRoute('rl_0_1', 'rl_1_2', 'rail', 10_000, 1_000),
    ],
    docks: [102],
    facilities: [makeFacility(102, 'riverPort')],
  });
  cities[2] = makeBaseCity(2, {
    inMarket: false,
    exportSupply: { 'consumerGood:2': 500 },
    verifiedSupply: { 'consumerGood:2': 500 },
    unmetDemand: { consumerGood: 120, highTech: 60 },
    connectedPortKeys: ['highway:hw_1_2', 'highway:hw_2_3', 'rail:rl_1_2'],
    throughRoutes: [makeRoute('hw_1_2', 'hw_2_3', 'highway', 10_000, 1_500)],
  });
  cities[3] = makeBaseCity(3, {
    unmetDemand: { consumerGood: 100 },
    connectedPortKeys: ['highway:hw_2_3', 'highway:gw_nat_3'],
    throughRoutes: [makeRoute('hw_2_3', 'gw_nat_3', 'highway', 10_000, 1_000)],
    facilities: [makeFacility(103, 'domesticAirport')],
  });
}

function applyHubAndWaterCities(cities: SettlementCityInput[]): void {
  cities[4] = makeBaseCity(4, {
    connectedPortKeys: ['highway:hw_0_4'],
    facilities: [
      makeFacility(104, 'internationalPort'),
      makeFacility(105, 'internationalAirport'),
      makeFacility(106, 'riverPort'),
    ],
    docks: [106],
    rewardAttraction: {
      shortAttraction: 600,
      longAttraction: 1_500,
      shortPerNeighbor: 0,
      shopperMultiplierBps: 10_000,
    },
    mallCap2Plus: 6_000,
  });
  cities[5] = makeBaseCity(5, { taxPerGameDay: 600_000 });
  cities[6] = makeBaseCity(6, {
    unmetDemand: { consumerGood: 150, agriculture: 90 },
    docks: [107],
    facilities: [makeFacility(107, 'riverPort')],
  });
  cities[7] = makeBaseCity(7, {
    exportSupply: { 'agriculture:2': 100, 'agriculture:3': 80 },
    verifiedSupply: { 'agriculture:2': 100, 'agriculture:3': 80 },
    docks: [108],
    facilities: [makeFacility(108, 'riverPort')],
  });
  cities[8] = makeBaseCity(8, { connectedPortKeys: [] });
  cities[9] = makeBaseCity(9, {
    unmetDemand: { consumerGood: 300 },
    connectedPortKeys: ['highway:hw_8_9'],
  });
}

function buildGolden16Cities(): SettlementCityInput[] {
  const cities: SettlementCityInput[] = [];
  for (let i = 0; i < 16; i++) cities.push(makeBaseCity(i));
  applyCoreTradeCities(cities);
  applyHubAndWaterCities(cities);
  return cities;
}

function buildGoldenBorderPairs(): SettlementBorderPairInput[] {
  return [
    { pairId: 'hw_0_1', kind: 'highway', cityAId: 'c00', cityBId: 'c01', isGateway: false },
    { pairId: 'hw_1_2', kind: 'highway', cityAId: 'c01', cityBId: 'c02', isGateway: false },
    { pairId: 'hw_2_3', kind: 'highway', cityAId: 'c02', cityBId: 'c03', isGateway: false },
    { pairId: 'hw_0_4', kind: 'highway', cityAId: 'c00', cityBId: 'c04', isGateway: false },
    { pairId: 'hw_8_9', kind: 'highway', cityAId: 'c08', cityBId: 'c09', isGateway: false },
    { pairId: 'rl_0_1', kind: 'rail', cityAId: 'c00', cityBId: 'c01', isGateway: false },
    { pairId: 'rl_1_2', kind: 'rail', cityAId: 'c01', cityBId: 'c02', isGateway: false },
    { pairId: 'rl_0_8', kind: 'rail', cityAId: 'c00', cityBId: 'c08', isGateway: false },
    {
      pairId: 'gw_nat_3',
      kind: 'highway',
      cityAId: 'c03',
      cityBId: null,
      isGateway: true,
      targetRegionId: 'r_east',
      targetRegionName: '东海湾地区',
    },
  ];
}

function buildGoldenRiverSlots(): SettlementRiverSlotEntry[] {
  return [
    { slotId: 'slot_00', regionId: 'r_main', neighbors: ['slot_05'] },
    { slotId: 'slot_05', regionId: 'r_main', neighbors: ['slot_00', 'slot_07', 'foreign_slot_x'] },
    { slotId: 'slot_07', regionId: 'r_main', neighbors: ['slot_05'] },
    { slotId: 'foreign_slot_x', regionId: 'r_other', neighbors: ['slot_05', 'empty_slot_y'] },
    { slotId: 'empty_slot_y', regionId: 'r_main', neighbors: ['foreign_slot_x', 'slot_06'] },
    { slotId: 'slot_06', regionId: 'r_main', neighbors: ['empty_slot_y'] },
  ];
}

function runSmoothingAndCodecRoundtrip(
  settlement: ReturnType<typeof settleRegionTrade>,
): Record<string, unknown> {
  const c00 = settlement.perCity.c00;
  if (!c00) throw new Error('Expected c00 settled result');

  const state = createCitySimState({ level: 10, money: 10_000_000 });
  const day1 = { ...c00, gameDate: 10 };
  const day2 = {
    ...c00,
    gameDate: 11,
    tierSaleRates: {
      'consumerGood:2': { regionalMilli: 600, nationalMilli: 0, foreignMilli: 0 },
      'consumerGood:3': { regionalMilli: 300, nationalMilli: 400, foreignMilli: 0 },
    },
  };
  const day3 = {
    ...c00,
    gameDate: 12,
    tierSaleRates: {
      'consumerGood:2': { regionalMilli: 900, nationalMilli: 0, foreignMilli: 0 },
    },
    tierAverage: {
      'highTech:4': { regionalMilli: 0, nationalMilli: 200, foreignMilli: 650 },
    },
  };

  state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, day1);
  state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, day2);
  state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, day3);
  const smoothed = computeSmoothedExternalSaleRates(state.tradeDelivered);

  // CTSV v7 段 20 往返
  const encodedSave = encodeCitySave(exportCitySave(state));
  const reloaded = loadCitySaveIntoState(decodeCitySave(encodedSave.bytes));

  // CTVF v1 段 16 往返
  const verified = createEmptyVerifiedState();
  let hist = recordRegionResultIntoSaleCapHistory([], 10, day1.tierSaleRates ?? {});
  hist = recordRegionResultIntoSaleCapHistory(hist, 11, day2.tierSaleRates);
  hist = recordRegionResultIntoSaleCapHistory(hist, 12, day3.tierSaleRates);
  verified.saleCapHistory = hist;
  verified.saleCaps = deriveMaxSaleCapsFromHistory(hist);
  const decodedVerified = decodeVerifiedState(encodeVerifiedState(verified));

  return {
    smoothed,
    saveHash: encodedSave.saveHash,
    reloadedTradeDelivered: reloaded.tradeDelivered,
    reloadedSaleCapHistory: decodedVerified.saleCapHistory,
    derivedSaleCaps: decodedVerified.saleCaps,
  };
}

function buildGoldenNationalAggregations(
  settled: ReturnType<typeof settleRegionTrade>,
  capsByCategory: Readonly<Record<string, number>>,
) {
  const natSingle = aggregateNationalDemand(
    [
      {
        regionId: 'r_main',
        leftoverDemand: settled.leftoverDemand,
        leftoverSupply: settled.leftoverSupply,
      },
    ],
    capsByCategory,
  );
  const natMulti = aggregateNationalDemand(
    [
      {
        regionId: 'r_main',
        leftoverDemand: settled.leftoverDemand,
        leftoverSupply: settled.leftoverSupply,
        foreignLeftoverSupply: settled.foreignLeftoverSupply,
      },
      {
        regionId: 'r_east',
        leftoverDemand: { consumerGood: 400, highTech: 220, agriculture: 100 },
        leftoverSupply: { consumerGood: 100, highTech: 80 },
        foreignLeftoverSupply: { consumerGood: 100, officeService: 50 },
      },
    ],
    capsByCategory,
  );
  return { natSingle, natMulti };
}

/** 运行 16 城地区结算、国家汇总、外国市场、3 次平滑窗口与 CTSV v7 / CTVF v1 段 16 金标准用例。 */
export function runGoldenTradeScenario(): Record<string, unknown> {
  const foreignDefault = computeDefaultForeignMarket(2);
  const input: RegionSettlementInput = {
    regionId: 'r_main',
    regionName: '星川地区',
    regionSeq: 3,
    countrySeed: 20261227,
    gameDate: 10,
    cities: buildGolden16Cities(),
    borderPairs: buildGoldenBorderPairs(),
    riverSlotEntries: buildGoldenRiverSlots(),
    nationalDemandShare: { consumerGood: 180, highTech: 120, agriculture: 50 },
    foreignMarketCaps: foreignDefault.capsByCategory,
    foreignNames: foreignDefault.foreignNames,
    nationalTargetRegions: [
      {
        regionId: 'r_east',
        regionName: '东海湾地区',
        leftoverDemand: { consumerGood: 300, highTech: 200 },
      },
    ],
  };

  const settled = settleRegionTrade(input);
  const { natSingle, natMulti } = buildGoldenNationalAggregations(
    settled,
    foreignDefault.capsByCategory,
  );
  return {
    foreignDefault,
    settled,
    natSingle,
    natMulti,
    offlineExcludedFromPerCity: !Object.hasOwn(settled.perCity, 'c02'),
    railToRoadIsolated: (settled.perCity.c09?.byPort?.length ?? 0) === 0,
    roundtrip: runSmoothingAndCodecRoundtrip(settled),
  };
}
