/**
 * 地区/全国/外国三阶货运结算、过路费 10% 封顶、跨他区水运免过路费、外地客人、
 * 国家需求汇总与外国市场兜底单元测试。
 */

import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { createFreightRoutingContext, findBestExportPath } from './trade-routing';
import {
  aggregateNationalDemand,
  computeDefaultForeignMarket,
  settleRegionTrade,
} from './trade-settlement';
import type {
  RegionSettlementInput,
  SettledCityResult,
  SettlementCityInput,
} from './trade-settlement';
import type { TierSaleRateEntry } from '@city-link/protocol';

function mustCityResult(
  perCity: Readonly<Record<string, SettledCityResult>>,
  cityId: string,
): SettledCityResult {
  const row = perCity[cityId];
  if (!row) throw new Error(`missing city result: ${cityId}`);
  return row;
}

function getTierRate(city: SettledCityResult, key: string): TierSaleRateEntry {
  const rate = city.tierSaleRates?.[key];
  if (!rate) throw new Error(`missing tier rate: ${key}`);
  return rate;
}

function makeCity(
  cityId: string,
  slotId: string,
  overrides: Partial<SettlementCityInput> = {},
): SettlementCityInput {
  return {
    cityId,
    slotId,
    syncSeq: 1,
    inMarket: true,
    population: 10_000,
    taxPerGameDay: 1_000_000,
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
    mallCap2Plus: 5_000,
    ...overrides,
  };
}

function makeBaseInput(overrides: Partial<RegionSettlementInput> = {}): RegionSettlementInput {
  return {
    regionId: 'r1',
    regionName: '平原地区',
    regionSeq: 1,
    countrySeed: 42,
    gameDate: 5,
    cities: [],
    borderPairs: [],
    riverSlotEntries: [],
    nationalDemandShare: {},
    ...overrides,
  };
}

describe('trade-settlement（三阶货运结算、过路费封顶、水运跨区、外地客人与国家汇总）', () => {
  it('全地区无 inMarket 城市时跳过结算并返回 skipped=true', () => {
    const res = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', { inMarket: false, unmetDemand: { consumerGood: 100 } }),
          makeCity('b', 's2', { inMarket: false, exportSupply: { 'consumerGood:2': 50 } }),
        ],
      }),
    );
    expect(res.skipped).toBe(true);
    expect(Object.keys(res.perCity)).toHaveLength(0);
    expect(res.leftoverDemand.consumerGood).toBe(100);
  });

  it('供应按 min(exportSupply, verifiedSupply) 截断，离线城不入 perCity 且不收过路费但需求照计与允许穿城', () => {
    const res = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('seller', 's1', {
            exportSupply: { 'consumerGood:2': 200 },
            verifiedSupply: { 'consumerGood:2': 100 }, // 截断到 100
            connectedPortKeys: ['highway:p1'],
          }),
          makeCity('offline_mid', 's2', {
            inMarket: false,
            exportSupply: { 'consumerGood:2': 300 },
            verifiedSupply: { 'consumerGood:2': 300 },
            unmetDemand: { consumerGood: 40 },
            connectedPortKeys: ['highway:p1', 'highway:p2'],
            throughRoutes: [
              {
                fromPairId: 'p1',
                fromKind: 'highway',
                toPairId: 'p2',
                toKind: 'highway',
                baseCostBps: 10_000,
                factorMilli: 1_000,
              },
            ],
          }),
          makeCity('buyer', 's3', {
            unmetDemand: { consumerGood: 60 },
            connectedPortKeys: ['highway:p2'],
          }),
        ],
        borderPairs: [
          {
            pairId: 'p1',
            kind: 'highway',
            cityAId: 'seller',
            cityBId: 'offline_mid',
            isGateway: false,
          },
          {
            pairId: 'p2',
            kind: 'highway',
            cityAId: 'offline_mid',
            cityBId: 'buyer',
            isGateway: false,
          },
        ],
      }),
    );
    expect(res.skipped).toBe(false);
    expect(res.perCity.offline_mid).toBeUndefined();
    // 有效供应 100，刚好卖满 offline_mid(40) + buyer(60) = 100 -> 100% 售出
    expect(res.perCity.seller?.tierSaleRates?.['consumerGood:2']?.regionalMilli).toBe(1_000);
    expect(res.leftoverDemand.consumerGood).toBeUndefined();
    expect(res.perCity.seller?.mainDestinations?.consumerGood).toBe('平原地区');
  });

  it('自动降级选路：铁路优于高速、高速优于水运，水运途经他区与空白位置免过路费', () => {
    // 1. 铁路 vs 高速：同时经 mid 穿城时铁路（6% 不堵）优于高速（8%）
    const landRes = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', {
            exportSupply: { 'industrialGood:2': 100 },
            verifiedSupply: { 'industrialGood:2': 100 },
            connectedPortKeys: ['highway:hw1', 'rail:rl1'],
          }),
          makeCity('mid', 's2', {
            connectedPortKeys: ['highway:hw1', 'highway:hw2', 'rail:rl1', 'rail:rl2'],
            throughRoutes: [
              {
                fromPairId: 'hw1',
                fromKind: 'highway',
                toPairId: 'hw2',
                toKind: 'highway',
                baseCostBps: 10_000,
                factorMilli: 1_000,
              },
              {
                fromPairId: 'rl1',
                fromKind: 'rail',
                toPairId: 'rl2',
                toKind: 'rail',
                baseCostBps: 10_000,
                factorMilli: 1_000,
              },
            ],
          }),
          makeCity('b', 's3', {
            unmetDemand: { industrialGood: 100 },
            connectedPortKeys: ['highway:hw2', 'rail:rl2'],
          }),
        ],
        borderPairs: [
          { pairId: 'hw1', kind: 'highway', cityAId: 'a', cityBId: 'mid', isGateway: false },
          { pairId: 'hw2', kind: 'highway', cityAId: 'mid', cityBId: 'b', isGateway: false },
          { pairId: 'rl1', kind: 'rail', cityAId: 'a', cityBId: 'mid', isGateway: false },
          { pairId: 'rl2', kind: 'rail', cityAId: 'mid', cityBId: 'b', isGateway: false },
        ],
      }),
    );
    // 100 * 2800 (2★ industrialGood) * 600 / 10000 = 16_800（走铁路 6% 费率而非高速 8% = 22_400）
    expect(landRes.perCity.mid?.totalToll).toBe(16_800);
    expect(landRes.perCity.mid?.transitFlows?.[0]?.mode).toBe('rail');

    // 2. 水运：本地区 mid_local 收 5%，跨他区 foreign_slot 与空白位置 empty_slot 不收费；卖家 35% 折扣得 650‰
    const waterRes = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', {
            exportSupply: { 'agriculture:2': 100 },
            verifiedSupply: { 'agriculture:2': 100 },
            docks: [1],
            facilities: [{ facilityId: 1, subtype: 'riverPort' }],
          }),
          makeCity('mid_local', 's2', {}),
          makeCity('b', 's5', {
            unmetDemand: { agriculture: 100 },
            docks: [2],
            facilities: [{ facilityId: 2, subtype: 'riverPort' }],
          }),
        ],
        riverSlotEntries: [
          { slotId: 's1', regionId: 'r1', neighbors: ['s2'] },
          { slotId: 's2', regionId: 'r1', neighbors: ['s1', 'foreign_s3'] },
          { slotId: 'foreign_s3', regionId: 'r_other', neighbors: ['s2', 'empty_s4'] },
          { slotId: 'empty_s4', regionId: 'r1', neighbors: ['foreign_s3', 's5'] },
          { slotId: 's5', regionId: 'r1', neighbors: ['empty_s4'] },
        ],
      }),
    );
    expect(waterRes.perCity.a?.tierSaleRates?.['agriculture:2']?.regionalMilli).toBe(650);
    // 100 * 1800 (2★ agriculture) * 500 / 10000 = 9_000
    expect(waterRes.perCity.mid_local?.totalToll).toBe(9_000);
    expect(waterRes.links.waterwayPairs).toEqual([['a', 'b']]);
  });

  it('全国国内机场限 3 类、外国国际港 10% 折扣优于国际机场 20% 且拒绝办公服务，办公服务不收过路费', () => {
    const res = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('dom_air_city', 's1', {
            exportSupply: {
              'agriculture:3': 100, // 国内机场禁运，无其他出口 -> 卖不出
              'highTech:3': 100, // 国内机场允许 -> 80% (800‰)
            },
            verifiedSupply: { 'agriculture:3': 100, 'highTech:3': 100 },
            facilities: [{ facilityId: 1, subtype: 'domesticAirport' }],
          }),
          makeCity('overseas_city', 's2', {
            exportSupply: {
              'consumerGood:4': 100, // 优先国际港 10% 折扣 -> 900‰
              'officeService:4': 100, // 国际港禁运，走国际机场 20% 折扣 -> 800‰
            },
            verifiedSupply: { 'consumerGood:4': 100, 'officeService:4': 100 },
            facilities: [
              { facilityId: 2, subtype: 'internationalPort' },
              { facilityId: 3, subtype: 'internationalAirport' },
            ],
          }),
          makeCity('borrower', 's3', {
            exportSupply: { 'officeService:4': 100 },
            verifiedSupply: { 'officeService:4': 100 },
            connectedPortKeys: ['highway:hw_2_3'],
          }),
        ],
        borderPairs: [
          {
            pairId: 'hw_2_3',
            kind: 'highway',
            cityAId: 'overseas_city',
            cityBId: 'borrower',
            isGateway: false,
          },
        ],
        nationalDemandShare: { agriculture: 500, highTech: 500 },
        foreignDemandShare: { consumerGood: 500, officeService: 500 },
      }),
    );
    const domAirCity = mustCityResult(res.perCity, 'dom_air_city');
    const overseasCity = mustCityResult(res.perCity, 'overseas_city');
    // 国内机场不运农产品，运高科技
    expect(getTierRate(domAirCity, 'agriculture:3').nationalMilli).toBe(0);
    expect(getTierRate(domAirCity, 'highTech:3').nationalMilli).toBe(800);
    // 国际港 900‰ 优于国际机场 800‰
    expect(getTierRate(overseasCity, 'consumerGood:4').foreignMilli).toBe(900);
    expect(getTierRate(overseasCity, 'officeService:4').foreignMilli).toBe(800);
    // 办公服务借用他城国际机场不收过路费
    expect(overseasCity.totalToll).toBe(0);
    // 海外目的地落在 6 个虚构国名之一
    expect(BALANCE_CONFIG_V1.demand.foreignDestinationNames).toContain(
      overseasCity.mainDestinations?.consumerGood,
    );
  });

  it('过路费按 10% 日税封顶且 byPort 各口之和严格等于封顶总额', () => {
    const res = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('s1', 'slot1', {
            exportSupply: { 'highTech:3': 200 },
            verifiedSupply: { 'highTech:3': 200 },
            connectedPortKeys: ['highway:hw_a'],
          }),
          makeCity('s2', 'slot2', {
            exportSupply: { 'consumerGood:3': 200 },
            verifiedSupply: { 'consumerGood:3': 200 },
            connectedPortKeys: ['highway:hw_b'],
          }),
          makeCity('mid', 'slot3', {
            taxPerGameDay: 100_000, // 10% 上限 = 10_000 分
            connectedPortKeys: [
              'highway:hw_a',
              'highway:hw_b',
              'highway:hw_out1',
              'highway:hw_out2',
            ],
            throughRoutes: [
              {
                fromPairId: 'hw_a',
                fromKind: 'highway',
                toPairId: 'hw_out1',
                toKind: 'highway',
                baseCostBps: 10_000,
              },
              {
                fromPairId: 'hw_b',
                fromKind: 'highway',
                toPairId: 'hw_out2',
                toKind: 'highway',
                baseCostBps: 10_000,
              },
            ],
          }),
          makeCity('b1', 'slot4', {
            unmetDemand: { highTech: 200 },
            connectedPortKeys: ['highway:hw_out1'],
          }),
          makeCity('b2', 'slot5', {
            unmetDemand: { consumerGood: 200 },
            connectedPortKeys: ['highway:hw_out2'],
          }),
        ],
        borderPairs: [
          { pairId: 'hw_a', kind: 'highway', cityAId: 's1', cityBId: 'mid', isGateway: false },
          { pairId: 'hw_b', kind: 'highway', cityAId: 's2', cityBId: 'mid', isGateway: false },
          { pairId: 'hw_out1', kind: 'highway', cityAId: 'mid', cityBId: 'b1', isGateway: false },
          { pairId: 'hw_out2', kind: 'highway', cityAId: 'mid', cityBId: 'b2', isGateway: false },
        ],
      }),
    );
    const mid = res.perCity.mid;
    expect(mid?.totalToll).toBe(10_000);
    const portTollSum = (mid?.byPort ?? []).reduce((sum, p) => sum + p.tollAmount, 0);
    expect(portTollSum).toBe(10_000);
  });

  it('外地客人计算（短途/远途/购物客）与国家汇总（单地区全国需求=0）及外国市场默认公式准确无误', () => {
    const res = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('hub', 's1', {
            population: 20_000,
            mallCap2Plus: 10_000,
            facilities: [{ facilityId: 1, subtype: 'internationalAirport' }],
            hasValidPassengerStation: true,
            rewardAttraction: {
              shortAttraction: 1_000,
              longAttraction: 2_000,
              shortPerNeighbor: 350,
              shopperMultiplierBps: 13_500,
            },
          }),
          makeCity('nb1', 's2', { population: 50_000, mallCap2Plus: 10_000 }),
        ],
        borderPairs: [
          // 同一邻居同时接高速与铁路，只计 1 个连通邻居
          { pairId: 'hw1', kind: 'highway', cityAId: 'hub', cityBId: 'nb1', isGateway: false },
          { pairId: 'rl1', kind: 'rail', cityAId: 'hub', cityBId: 'nb1', isGateway: false },
        ],
      }),
    );
    // 连通系数 = 2500(底) + 2500(1邻) + 4000(客运站) + 9000(国际机场) = 18000 bps
    // 短途 = floor((1000 + 350) * 18000 / 10000) = 2430
    // 远途 = floor(2000 * 18000 / 10000) = 3600
    // 购物客 = floor(floor(50000 * 400 / 10000) * 5000 / 10000) * 13500 / 10000 = 1350
    expect(res.perCity.hub?.visitorsShort).toBe(2_430);
    expect(res.perCity.hub?.visitorsLong).toBe(3_600);
    expect(res.perCity.hub?.shoppers).toBe(1_350);

    // 单地区国家汇总：全国需求严格为 0，外国需求全部给本地区
    const foreign = computeDefaultForeignMarket(3);
    expect(foreign.capsByCategory.consumerGood).toBe(12_000 + 4_000 * 3);
    expect(foreign.foreignNames).toHaveLength(6);
    const singleNat = aggregateNationalDemand(
      [
        {
          regionId: 'r1',
          leftoverDemand: { consumerGood: 500 },
          leftoverSupply: { consumerGood: 200 },
        },
      ],
      foreign.capsByCategory,
    );
    expect(singleNat.r1?.national.consumerGood).toBe(0);
    expect(singleNat.r1?.foreign.consumerGood).toBe(24_000);

    // 多地区国家汇总：每个地区获得的全国份额严格 <= 其他地区剩余需求之和
    const multiNat = aggregateNationalDemand(
      [
        {
          regionId: 'r1',
          leftoverDemand: { consumerGood: 100 },
          leftoverSupply: { consumerGood: 300 },
          foreignLeftoverSupply: { consumerGood: 100 },
        },
        {
          regionId: 'r2',
          leftoverDemand: { consumerGood: 400 },
          leftoverSupply: { consumerGood: 100 },
          foreignLeftoverSupply: { consumerGood: 300 },
        },
      ],
      foreign.capsByCategory,
    );
    // 水填充重分配：r2 被他区需求上限 100 封顶，剩余 25 分给 r1 -> r1=400（刚好等于 r2 的需求 400）
    expect(multiNat.r1?.national.consumerGood).toBe(400);
    expect(multiNat.r2?.national.consumerGood).toBe(100);
    expect(multiNat.r1?.foreign.consumerGood).toBe(6_000);
    expect(multiNat.r2?.foreign.consumerGood).toBe(18_000);
  });

  it('C1: 不可达异城对（公路接铁路或中间城铁轨不连通）绝不虚卖蒸发，供应完整进全国/外国且需求保留', () => {
    // 场景 1：A—B 仅公路，B—C 仅铁路（A 与 C 不可达），A 有国内机场可走全国市场
    const crossMode = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', {
            exportSupply: { 'consumerGood:3': 100 },
            verifiedSupply: { 'consumerGood:3': 100 },
            connectedPortKeys: ['highway:hw_ab'],
            facilities: [{ facilityId: 1, subtype: 'domesticAirport' }],
          }),
          makeCity('b', 's2', {
            connectedPortKeys: ['highway:hw_ab', 'rail:rl_bc'],
          }),
          makeCity('c', 's3', {
            unmetDemand: { consumerGood: 100 },
            connectedPortKeys: ['rail:rl_bc'],
          }),
        ],
        borderPairs: [
          { pairId: 'hw_ab', kind: 'highway', cityAId: 'a', cityBId: 'b', isGateway: false },
          { pairId: 'rl_bc', kind: 'rail', cityAId: 'b', cityBId: 'c', isGateway: false },
        ],
        nationalDemandShare: { consumerGood: 200 },
      }),
    );
    const cityA = mustCityResult(crossMode.perCity, 'a');
    expect(getTierRate(cityA, 'consumerGood:3').regionalMilli).toBe(0);
    expect(getTierRate(cityA, 'consumerGood:3').nationalMilli).toBe(800);
    expect(crossMode.leftoverDemand.consumerGood).toBe(100);

    // 场景 2：B 内两条不连通铁轨，A 供应 100，B 需求 40，C 需求 100 -> A 仅卖 40 给 B，剩 60 进全国，C 需求完整保留 100
    const splitRail = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', {
            exportSupply: { 'highTech:3': 100 },
            verifiedSupply: { 'highTech:3': 100 },
            connectedPortKeys: ['rail:rl_ab'],
            facilities: [{ facilityId: 2, subtype: 'domesticAirport' }],
          }),
          makeCity('b', 's2', {
            unmetDemand: { highTech: 40 },
            connectedPortKeys: ['rail:rl_ab', 'rail:rl_bc'],
            throughRoutes: [],
          }),
          makeCity('c', 's3', {
            unmetDemand: { highTech: 100 },
            connectedPortKeys: ['rail:rl_bc'],
          }),
        ],
        borderPairs: [
          { pairId: 'rl_ab', kind: 'rail', cityAId: 'a', cityBId: 'b', isGateway: false },
          { pairId: 'rl_bc', kind: 'rail', cityAId: 'b', cityBId: 'c', isGateway: false },
        ],
        nationalDemandShare: { highTech: 200 },
      }),
    );
    const splitA = mustCityResult(splitRail.perCity, 'a');
    expect(getTierRate(splitA, 'highTech:3').regionalMilli).toBe(400);
    expect(getTierRate(splitA, 'highTech:3').nationalMilli).toBe(480); // 60 * 80% = 48 -> 480‰
    expect(splitRail.leftoverDemand.highTech).toBe(100);

    // 场景 3：子集瓶颈公平分配：A—B—C 公路连通，C—D 铁路连通；A=100, B=100, C=10，需求 C=100, D=100
    const subsetBottle = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', {
            exportSupply: { 'consumerGood:2': 100 },
            verifiedSupply: { 'consumerGood:2': 100 },
            connectedPortKeys: ['highway:hw_ab'],
          }),
          makeCity('b', 's2', {
            exportSupply: { 'consumerGood:2': 100 },
            verifiedSupply: { 'consumerGood:2': 100 },
            connectedPortKeys: ['highway:hw_ab', 'highway:hw_bc'],
            throughRoutes: [
              {
                fromPairId: 'hw_ab',
                fromKind: 'highway',
                toPairId: 'hw_bc',
                toKind: 'highway',
                baseCostBps: 10_000,
              },
            ],
          }),
          makeCity('c', 's3', {
            exportSupply: { 'consumerGood:2': 10 },
            verifiedSupply: { 'consumerGood:2': 10 },
            unmetDemand: { consumerGood: 100 },
            connectedPortKeys: ['highway:hw_bc', 'rail:rl_cd'],
          }),
          makeCity('d', 's4', {
            unmetDemand: { consumerGood: 100 },
            connectedPortKeys: ['rail:rl_cd'],
          }),
        ],
        borderPairs: [
          { pairId: 'hw_ab', kind: 'highway', cityAId: 'a', cityBId: 'b', isGateway: false },
          { pairId: 'hw_bc', kind: 'highway', cityAId: 'b', cityBId: 'c', isGateway: false },
          { pairId: 'rl_cd', kind: 'rail', cityAId: 'c', cityBId: 'd', isGateway: false },
        ],
      }),
    );
    expect(
      getTierRate(mustCityResult(subsetBottle.perCity, 'a'), 'consumerGood:2').regionalMilli,
    ).toBe(500);
    expect(
      getTierRate(mustCityResult(subsetBottle.perCity, 'b'), 'consumerGood:2').regionalMilli,
    ).toBe(500);
    expect(
      getTierRate(mustCityResult(subsetBottle.perCity, 'c'), 'consumerGood:2').regionalMilli,
    ).toBe(1_000);
    expect(subsetBottle.leftoverDemand.consumerGood).toBe(90);
  });

  it('C3: 借用他城跨地区陆路口岸出口时 transitUnits 只计 1 次且仅收单次 600 bps 过路费', () => {
    const cities = [
      makeCity('a', 's1', {
        exportSupply: { 'consumerGood:3': 100 },
        verifiedSupply: { 'consumerGood:3': 100 },
        connectedPortKeys: ['highway:hw_ab'],
      }),
      makeCity('b', 's2', {
        taxPerGameDay: 10_000_000,
        connectedPortKeys: ['highway:hw_ab', 'highway:gw_out'],
        throughRoutes: [
          {
            fromPairId: 'hw_ab',
            fromKind: 'highway',
            toPairId: 'gw_out',
            toKind: 'highway',
            baseCostBps: 10_000,
            factorMilli: 1_000,
          },
        ],
      }),
    ];
    const borderPairs = [
      { pairId: 'hw_ab', kind: 'highway' as const, cityAId: 'a', cityBId: 'b', isGateway: false },
      {
        pairId: 'gw_out',
        kind: 'highway' as const,
        cityAId: 'b',
        cityBId: null,
        isGateway: true,
        targetRegionName: '北方地区',
      },
    ];
    const routingCtx = createFreightRoutingContext('r1', cities, borderPairs, []);
    const path = findBestExportPath(routingCtx, 'a', 'national', 'consumerGood');
    expect(path).toBeDefined();
    // 始发 10_000 + B 穿城基础 10_000 + 单次口岸费 600 = 20_600（不含穿城 800 + 口岸 600 重复叠加）
    expect(path?.totalCostBps).toBe(20_600);
    expect(path?.hops).toHaveLength(1);
    expect(path?.hops[0]?.tollRateBps).toBe(600);

    const res = settleRegionTrade(
      makeBaseInput({
        cities,
        borderPairs,
        nationalDemandShare: { consumerGood: 100 },
      }),
    );
    const hostB = mustCityResult(res.perCity, 'b');
    const gwPort = hostB.byPort?.find((p) => p.portKey === 'highway:gw_out');
    expect(gwPort).toBeDefined();
    expect(gwPort?.pairId).toBe('gw_out');
    expect(gwPort?.transitUnits).toBe(100);
    const expectedToll = Math.trunc(
      (100 * BALANCE_CONFIG_V1.money.freight.unitCargoValue.consumerGood[2] * 600) / 10_000,
    );
    expect(gwPort?.tollAmount).toBe(expectedToll);
    expect(hostB.totalToll).toBe(expectedToll);
  });

  it('C4: 双向穿城过境跳的 byPort 条目 pairId 与 toPortKey 严格一一对应不串台', () => {
    const res = settleRegionTrade(
      makeBaseInput({
        cities: [
          makeCity('a', 's1', {
            exportSupply: { 'consumerGood:2': 50 },
            verifiedSupply: { 'consumerGood:2': 50 },
            unmetDemand: { buildingMaterial: 80 },
            connectedPortKeys: ['highway:hw_left'],
          }),
          makeCity('mid', 's2', {
            taxPerGameDay: 10_000_000,
            connectedPortKeys: ['highway:hw_left', 'highway:hw_right'],
            throughRoutes: [
              {
                fromPairId: 'hw_left',
                fromKind: 'highway',
                toPairId: 'hw_right',
                toKind: 'highway',
                baseCostBps: 10_000,
              },
            ],
          }),
          makeCity('b', 's3', {
            exportSupply: { 'buildingMaterial:2': 80 },
            verifiedSupply: { 'buildingMaterial:2': 80 },
            unmetDemand: { consumerGood: 50 },
            connectedPortKeys: ['highway:hw_right'],
          }),
        ],
        borderPairs: [
          { pairId: 'hw_left', kind: 'highway', cityAId: 'a', cityBId: 'mid', isGateway: false },
          { pairId: 'hw_right', kind: 'highway', cityAId: 'mid', cityBId: 'b', isGateway: false },
        ],
      }),
    );
    const mid = mustCityResult(res.perCity, 'mid');
    expect(mid.byPort).toHaveLength(2);
    for (const metric of mid.byPort ?? []) {
      expect(metric.portKey).toBe(`${metric.kind}:${metric.pairId ?? ''}`);
    }
    const rightPort = mid.byPort?.find((p) => p.pairId === 'hw_right');
    const leftPort = mid.byPort?.find((p) => p.pairId === 'hw_left');
    expect(rightPort?.portKey).toBe('highway:hw_right');
    expect(rightPort?.transitUnits).toBe(50);
    expect(leftPort?.portKey).toBe('highway:hw_left');
    expect(leftPort?.transitUnits).toBe(80);
  });
});
