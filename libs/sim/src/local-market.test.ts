import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  beginHourlyLocalMarketPhase,
  computeLocalMarket,
  finishHourlyLocalMarketPhase,
  getBuildingMissingChannel,
} from './local-market';
import { applyVacatingProgress, ensureBuildingRuntime } from './sim-helpers';
import { createCitySimState, removeBuilding, upsertBuilding, upsertFacility } from './sim-state';

function makeBuilding(
  overrides: Partial<SyncBuilding> & Pick<SyncBuilding, 'id' | 'type' | 'category'>,
): SyncBuilding {
  return {
    anchorX: 10,
    anchorY: 10,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [12, 0, 0, 0],
    status: 'active',
    statusSince: 0,
    ...overrides,
  };
}

function makeFacility(
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  level = 1,
): SyncFacilityObject {
  return {
    id,
    kind,
    subtype,
    level,
    anchorX: 30,
    anchorY: 30,
    width: 3,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

describe('local-market', () => {
  it('本城商品需求严格从低星买起，剩余供应写入 exportSupply，未满足需求写入 unmetDemand', () => {
    const state = createCitySimState({ level: 5 });
    // 住宅 100 人（1★ 消费品日需 = 100 * 0.4 = 40 单位）
    upsertBuilding(
      state,
      makeBuilding({
        id: 1,
        type: 'residential',
        category: 'residential',
        residentsByEdu: [100, 0, 0, 0],
        jobsByStars: [0, 0, 0, 0],
      }),
    );
    // 1★ 消费品厂：25 人 × 1.2 = 30 单位（应全部在本城卖出）
    upsertBuilding(
      state,
      makeBuilding({
        id: 2,
        type: 'industrial',
        category: 'consumerGood',
        stars: 1,
        jobsByStars: [30, 0, 0, 0],
      }),
    );
    // 2★ 消费品厂：20 人 × 1.5 = 30 单位（本城仅余 10 单位需求，剩 20 进 exportSupply['consumerGood:2']）
    upsertBuilding(
      state,
      makeBuilding({
        id: 3,
        type: 'industrial',
        category: 'consumerGood',
        stars: 2,
        jobsByStars: [15, 15, 0, 0],
      }),
    );
    state.jobAssignments = [
      {
        residentialId: 1,
        employerId: 2,
        edu: 0,
        count: 25,
        transitRatioBps: 0,
        commuteMinutes: 10,
      },
      {
        residentialId: 1,
        employerId: 3,
        edu: 1,
        count: 20,
        transitRatioBps: 0,
        commuteMinutes: 10,
      },
    ];

    const res = computeLocalMarket(state);
    // 1★ 全部卖给本城，无剩余出口；2★ 卖出 10/30 = 3333 bps，余 20 单位进 exportSupply
    expect(res.snapshot.exportSupply['consumerGood:1']).toBeUndefined();
    expect(res.snapshot.exportSupply['consumerGood:2']).toBe(20);
    expect(res.snapshot.unmetDemand.consumerGood).toBe(0);
    expect(res.snapshot.buildingEffectiveStarBps.get(2)).toBe(10_000);
    expect(res.snapshot.buildingSolidStars.get(2)).toBe(1);
    expect(res.snapshot.buildingEffectiveStarBps.get(3)).toBe(3_333);
    expect(res.snapshot.buildingSolidStars.get(3)).toBe(1);

    // 注入地区市场 2★ 售出率 50% 后，2★ 消费品厂应升为实心 2★ 且计税星级提高
    const resWithRegion = computeLocalMarket(state, undefined, {
      regionSaleRates: { 'consumerGood:2': { regionalBps: 5_000 } },
    });
    expect(resWithRegion.snapshot.buildingSolidStars.get(3)).toBe(2);
    expect(resWithRegion.snapshot.buildingEffectiveStarBps.get(3)).toBeGreaterThan(9_000);
  });

  it('矿产本城卖剩按 1★ 满额由系统收购，农田与办公正确汇总至 agriculture/officeService 出口键', () => {
    const state = createCitySimState({ level: 5 });
    upsertBuilding(
      state,
      makeBuilding({
        id: 1,
        type: 'residential',
        category: 'residential',
        residentsByEdu: [40, 0, 0, 0],
        jobsByStars: [0, 0, 0, 0],
      }),
    );
    // 无任何下游工厂买矿产，2★ 矿产厂 10 人（产量 15）仍应通过系统 1★ 收购获得 10000 bps 计税星与实心 1★
    upsertBuilding(
      state,
      makeBuilding({
        id: 2,
        type: 'industrial',
        category: 'mineral',
        stars: 2,
        jobsByStars: [10, 10, 0, 0],
      }),
    );
    // 农田 4x4 = 16 格（无科技园 192 单位，农业归入 agriculture:1）
    upsertBuilding(
      state,
      makeBuilding({
        id: 3,
        type: 'agricultural',
        category: 'grain',
        width: 4,
        depth: 4,
        stars: 1,
        jobsByStars: [4, 0, 0, 0],
      }),
    );
    // 商务服务办公 3★（归入 officeService:3）
    upsertBuilding(
      state,
      makeBuilding({
        id: 4,
        type: 'commercial',
        category: 'businessService',
        stars: 3,
        jobsByStars: [10, 10, 10, 0],
      }),
    );
    state.jobAssignments = [
      { residentialId: 1, employerId: 2, edu: 0, count: 10, transitRatioBps: 0, commuteMinutes: 5 },
      { residentialId: 1, employerId: 4, edu: 2, count: 10, transitRatioBps: 0, commuteMinutes: 5 },
    ];

    const res = computeLocalMarket(state);
    expect(res.snapshot.buildingEffectiveStarBps.get(2)).toBe(10_000);
    expect(res.snapshot.buildingSolidStars.get(2)).toBe(1);
    expect(res.snapshot.exportSupply['agriculture:1']).toBeGreaterThan(0);
    expect(res.snapshot.exportSupply['officeService:3']).toBeGreaterThan(0);
    expect(res.hourlyTaxByClass.industrial).toBeGreaterThan(0);
    expect(res.hourlyTaxByClass.agricultural).toBeGreaterThan(0);
  });

  it('商场按收入星级先同星后向低星溢出，1★ 只买 1★，外地客人按规则消费并正确输出缺失通道', () => {
    const state = createCitySimState({ level: 8 });
    // 高环境住宅，员工在 2★ 实心公司上班 -> 2★ 收入居民
    upsertBuilding(
      state,
      makeBuilding({
        id: 1,
        type: 'residential',
        category: 'residential',
        residentsByEdu: [0, 200, 0, 0],
        jobsByStars: [0, 0, 0, 0],
      }),
    );
    const b1 = state.buildings.get(1);
    if (!b1) throw new Error('missing building 1');
    ensureBuildingRuntime(state, b1).envAvg = 50; // 3★ env cap
    upsertBuilding(
      state,
      makeBuilding({
        id: 2,
        type: 'industrial',
        category: 'consumerGood',
        stars: 2,
        jobsByStars: [100, 100, 0, 0],
      }),
    );
    // 1★ 商场容量 2x2*18 = 72，2★ 商场容量 2x2*18 = 72
    upsertBuilding(
      state,
      makeBuilding({
        id: 10,
        type: 'commercial',
        category: 'retail',
        stars: 1,
        width: 2,
        depth: 2,
      }),
    );
    upsertBuilding(
      state,
      makeBuilding({
        id: 11,
        type: 'commercial',
        category: 'retail',
        stars: 2,
        width: 2,
        depth: 2,
      }),
    );
    // 4★ 住宿文娱容量 72
    upsertBuilding(
      state,
      makeBuilding({
        id: 12,
        type: 'commercial',
        category: 'hospitality',
        stars: 4,
        width: 2,
        depth: 2,
      }),
    );
    state.jobAssignments = [
      {
        residentialId: 1,
        employerId: 2,
        edu: 1,
        count: 200,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];
    // 预设 2 号公司上小时为 2★ 实心
    state.localMarketSnapshot.buildingSolidStars.set(2, 2);

    const res = computeLocalMarket(state, undefined, {
      regionSaleRates: { 'consumerGood:2': { regionalBps: 10_000 } },
      visitors: { visitorsShort: 0, visitorsLong: 50, shoppers: 0 }, // 50 * 1.6 = 80 > 72 -> 4★ 满且溢出
    });

    // 200 个 2★ 居民日需商场 200 * 0.7 = 140 > 72，2★ 商场满载且剩余 68 溢出到 1★ 商场
    expect(res.snapshot.buildingSolidStars.get(11)).toBe(2);
    expect(res.snapshot.buildingSolidStars.get(10)).toBe(1);
    expect(res.snapshot.mallSurplusByStarBps[1]).toBeGreaterThan(4_000);
    // 远途游客 80 填满 4★ 住宿文娱
    expect(res.snapshot.buildingSolidStars.get(12)).toBe(4);

    // 缺失通道检查：3★ 办公缺码头 -> 造码头后缺铁路 -> 造铁路后缺机场 -> 造国际机场后提示 neighbor
    const office3 = makeBuilding({
      id: 30,
      type: 'commercial',
      category: 'businessService',
      stars: 3,
    });
    expect(getBuildingMissingChannel(state, office3, 1)).toBe('riverPort');
    upsertFacility(state, makeFacility(40, 'transport_facility', 'riverPort'));
    expect(getBuildingMissingChannel(state, office3, 1)).toBe('rail');
    upsertFacility(state, makeFacility(41, 'transport_facility', 'railFreightStation'));
    expect(getBuildingMissingChannel(state, office3, 2)).toBe('airport');
    upsertFacility(state, makeFacility(42, 'transport_facility', 'internationalAirport'));
    expect(getBuildingMissingChannel(state, office3, 2)).toBe('neighbor');
  });

  it('E2 缺失通道对 3★ 工业品与农业跳过国内机场推荐国际机场，对消费品/高科技/办公仍推荐国内机场', () => {
    const state = createCitySimState({ level: 9 });
    upsertFacility(state, makeFacility(40, 'transport_facility', 'riverPort'));
    upsertFacility(state, makeFacility(41, 'transport_facility', 'railFreightStation'));

    const indGood3 = makeBuilding({
      id: 50,
      type: 'industrial',
      category: 'industrialGood',
      stars: 3,
    });
    const agri3 = makeBuilding({
      id: 51,
      type: 'agricultural',
      category: 'orchard',
      stars: 3,
    });
    const consumer3 = makeBuilding({
      id: 52,
      type: 'industrial',
      category: 'consumerGood',
      stars: 3,
    });
    const highTech3 = makeBuilding({
      id: 53,
      type: 'industrial',
      category: 'highTech',
      stars: 3,
    });
    const office3 = makeBuilding({
      id: 54,
      type: 'commercial',
      category: 'fintech',
      stars: 3,
    });

    // 已有码头与铁路、无任何机场：工业品与农业推荐国际机场，消费品/高科技/办公推荐国内机场
    expect(getBuildingMissingChannel(state, indGood3, 2)).toBe('internationalAirport');
    expect(getBuildingMissingChannel(state, agri3, 2)).toBe('internationalAirport');
    expect(getBuildingMissingChannel(state, consumer3, 2)).toBe('airport');
    expect(getBuildingMissingChannel(state, highTech3, 2)).toBe('airport');
    expect(getBuildingMissingChannel(state, office3, 2)).toBe('airport');

    // 建国内机场后：消费品/高科技/办公满足通道转 neighbor，工业品与农业仍需国际机场
    upsertFacility(state, makeFacility(42, 'transport_facility', 'domesticAirport'));
    expect(getBuildingMissingChannel(state, consumer3, 2)).toBe('neighbor');
    expect(getBuildingMissingChannel(state, highTech3, 2)).toBe('neighbor');
    expect(getBuildingMissingChannel(state, office3, 2)).toBe('neighbor');
    expect(getBuildingMissingChannel(state, indGood3, 2)).toBe('internationalAirport');
    expect(getBuildingMissingChannel(state, agri3, 2)).toBe('internationalAirport');

    // 建国际机场后：全部满足转 neighbor
    upsertFacility(state, makeFacility(43, 'transport_facility', 'internationalAirport'));
    expect(getBuildingMissingChannel(state, indGood3, 2)).toBe('neighbor');
    expect(getBuildingMissingChannel(state, agri3, 2)).toBe('neighbor');
  });

  it('搬空中的楼宇人口和税收随时间线性减少，且不会重复折减', () => {
    const state = createCitySimState({ level: 2 });
    upsertBuilding(
      state,
      makeBuilding({
        id: 1,
        type: 'residential',
        category: 'residential',
        residentsByEdu: [100, 0, 0, 0],
        jobsByStars: [0, 0, 0, 0],
      }),
    );
    upsertBuilding(
      state,
      makeBuilding({
        id: 2,
        type: 'industrial',
        category: 'mineral',
        stars: 1,
        jobsByStars: [100, 0, 0, 0],
      }),
    );
    state.jobAssignments = [
      {
        residentialId: 1,
        employerId: 2,
        edu: 0,
        count: 100,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];

    const fullRes = computeLocalMarket(state, undefined, { simNowMs: 0 });
    expect(fullRes.hourlyTaxByClass.residential).toBe(5_000);
    expect(fullRes.hourlyTaxByClass.industrial).toBe(5_000);

    // 住宅与工厂进入 vacating（statusSince = 0），推进到 60s（过半）
    const b1 = state.buildings.get(1);
    const b2 = state.buildings.get(2);
    if (!b1 || !b2) throw new Error('missing vacating buildings');
    b1.status = 'vacating';
    b1.statusSince = 0;
    b2.status = 'vacating';
    b2.statusSince = 0;

    applyVacatingProgress(state, 60_000);
    expect(b1.residentsByEdu[0]).toBe(50);
    expect(b2.jobsByStars[0]).toBe(50);

    // 重复在 60s 调用幂等不变
    applyVacatingProgress(state, 60_000);
    expect(b1.residentsByEdu[0]).toBe(50);

    const halfRes = computeLocalMarket(state, undefined, { simNowMs: 60_000 });
    expect(halfRes.hourlyTaxByClass.residential).toBe(2_500);
    expect(halfRes.hourlyTaxByClass.industrial).toBe(2_500);
  });

  it('MARKET_SCRATCH.newSolid 清零且非活跃雇主置位 solidChanged，跨帧市场会话遇删楼自动重算', () => {
    const state = createCitySimState({ level: 8 });
    upsertBuilding(
      state,
      makeBuilding({
        id: 1,
        type: 'residential',
        category: 'residential',
        residentsByEdu: [0, 100, 0, 0],
        jobsByStars: [0, 0, 0, 0],
      }),
    );
    const resB = state.buildings.get(1);
    if (!resB) throw new Error('missing res');
    ensureBuildingRuntime(state, resB).envAvg = 80;
    upsertBuilding(
      state,
      makeBuilding({
        id: 2,
        type: 'industrial',
        category: 'consumerGood',
        stars: 2,
        jobsByStars: [50, 50, 0, 0],
      }),
    );
    state.jobAssignments = [
      {
        residentialId: 1,
        employerId: 2,
        edu: 1,
        count: 100,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];
    // 第 1 轮：2 号厂 2★ 实心 -> 住宅收入星 2000，MARKET_SCRATCH.newSolid[1] = 2
    const r1 = computeLocalMarket(state, undefined, {
      regionSaleRates: { 'consumerGood:2': { regionalBps: 10_000 } },
    });
    expect(r1.snapshot.buildingSolidStars.get(2)).toBe(2);
    expect(state.buildingRuntime.get(1)?.incomeDayRing[0]).toBe(2_000);

    // 第 2 轮：2 号厂转 rebuilding（非活跃）-> newSolid 须清零、solidChanged 置位，住宅收入星退回 1000
    const emp = state.buildings.get(2);
    if (!emp) throw new Error('missing emp');
    emp.status = 'rebuilding';
    state.buildingStatusVersion += 1;
    const r2 = computeLocalMarket(state, undefined, {
      regionSaleRates: { 'consumerGood:2': { regionalBps: 10_000 } },
    });
    expect(r2.snapshot.buildingSolidStars.has(2)).toBe(false);
    expect(state.buildingRuntime.get(1)?.incomeDayRing[0]).toBe(1_000);

    // Item 6：跨帧市场会话 Phase 1 -> 帧间删除 2 号厂 -> Phase 2 检测过期并原地重算不崩溃
    emp.status = 'active';
    state.buildingStatusVersion += 1;
    const session = beginHourlyLocalMarketPhase(state, undefined, {
      regionSaleRates: { 'consumerGood:2': { regionalBps: 10_000 } },
    });
    removeBuilding(state, 2);
    const finished = finishHourlyLocalMarketPhase(session);
    expect(finished.hourlyTaxByClass.industrial).toBe(0);
    expect(finished.snapshot.buildingSolidStars.has(2)).toBe(false);
  });
});
