import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { recomputeEnvironmentField, recomputeUtilities } from './city-utilities-env';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { runFullHourlyTick } from './hourly-pipeline';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  advanceServiceGraceOnlineHour,
  computeCitySatisfactionBreakdown,
  getServiceGracePenaltyWeightBps,
  recomputeResidentialSatisfaction,
  SATISFACTION_FACTOR_KEYS,
} from './satisfaction-sim';
import {
  analyzeParkClusters,
  analyzeWasteClusters,
  computeCityMaintenanceBreakdown,
  computeRewardAttractionSummary,
  computeWasteStatus,
  getDisconnectedFacilityIds,
  getFacilityEffectiveDailyMaintenance,
  getFreightRouteCostMultiplierBps,
  getIntersectionCapacityMultiplierBps,
  getPublicServiceFacilityStats,
  getResidentialSchoolStatus,
  isSplitTaxUnlocked,
  recomputeServiceCoverage,
} from './service-coverage';
import { ensureBuildingRuntime, getStateRewardMultiplyBps } from './sim-helpers';
import {
  addRoadSegment,
  BUILDING_SERVICE_FLAG,
  createCitySimState,
  SERVICE_COVERAGE_BIT,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function makeFlatTerrain(size = SIM_MAP_SIZE): SimTerrainView {
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  heights.fill(1);
  surface.fill(TERRAIN_SURFACE.LAND);
  return { size, heights, surface };
}

function makeRoadTiles(x0: number, y0: number, len: number, dx = 1, dy = 0): number[] {
  const tiles: number[] = [];
  for (let i = 0; i < len; i++) tiles.push(tileIndexOf(x0 + i * dx, y0 + i * dy));
  return tiles;
}

function makeHouse(
  id: number,
  x: number,
  y: number,
  residents: [number, number, number, number] = [20, 0, 0, 0],
): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: residents,
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeFacility(
  overrides: Partial<SyncFacilityObject> &
    Pick<SyncFacilityObject, 'id' | 'kind' | 'subtype' | 'anchorX' | 'anchorY'>,
): SyncFacilityObject {
  return {
    level: 1,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
    ...overrides,
  };
}

function flagsOf(state: ReturnType<typeof createCitySimState>, buildingId: number): number {
  return state.buildingServiceFlags.get(buildingId) ?? 0;
}

describe('service-coverage & satisfaction & maintenance', () => {
  it('五种公共服务 2 倍整数坐标精确圆边界（圈上算覆盖/圈外不算）、未连路不覆盖、中学依赖小学与重叠人口去重', () => {
    const state = createCitySimState({ level: 5, money: 50_000_000 });
    // 铺路供连路设施使用（y=49, x=40..100）
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(40, 49, 61),
    });
    // 派出所 A：2×2 锚点 (50,50)，中心 2x = (102, 102)，半径 R=28 -> 2R=56
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 50,
        anchorY: 50,
        width: 2,
        depth: 2,
      }),
    );
    // 派出所 B（重叠覆盖同一住宅）：2×2 锚点 (54,50)
    upsertFacility(
      state,
      makeFacility({
        id: 11,
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 54,
        anchorY: 50,
        width: 2,
        depth: 2,
      }),
    );
    // 未连路消防站：(10, 10) 无相邻道路
    upsertFacility(
      state,
      makeFacility({
        id: 12,
        kind: 'public_service',
        subtype: 'fireStation',
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
      }),
    );
    // 小学（3×2，R=26）：锚点 (58,50)，中心 2x = (119, 102)
    upsertFacility(
      state,
      makeFacility({
        id: 13,
        kind: 'public_service',
        subtype: 'elementarySchool',
        anchorX: 58,
        anchorY: 50,
        width: 3,
        depth: 2,
      }),
    );
    // 中学（3×3，R=34）：锚点 (80,50)，中心 2x = (163, 103)
    upsertFacility(
      state,
      makeFacility({
        id: 14,
        kind: 'public_service',
        subtype: 'middleSchool',
        anchorX: 80,
        anchorY: 50,
        width: 3,
        depth: 3,
      }),
    );
    rebuildRoadGridAndGraph(state);

    // 住宅 100：2×2 锚点 (78,50)，中心 2x=(158,102)，距派出所 A dx=56, dy=0 -> 56^2 == (2*28)^2 正好在圈上！
    // 同时距小学 dx=39<=52（在小学圈内），距中学 dx=-5（在中学圈内）-> both
    upsertBuilding(state, makeHouse(100, 78, 50, [30, 0, 0, 0]));
    // 住宅 101：2×2 锚点 (79,50)，中心 2x=(160,102)，距派出所 A dx=58 > 56（在 A 圈外），但距 B (110,102) dx=50 <= 56（在 B 圈内）
    // 距小学 dx=41 <= 52（在小学圈内），在中学圈内 -> both
    upsertBuilding(state, makeHouse(101, 79, 50, [40, 0, 0, 0]));
    // 住宅 102：2×2 锚点 (90,50)，中心 2x=(182,102)，在中学圈内 (dx=19<=68) 但不在小学圈内 (dx=63>52) -> none！
    upsertBuilding(state, makeHouse(102, 90, 50, [50, 0, 0, 0]));
    // 住宅 103：2×2 锚点 (42,50)，中心 2x=(86,102)，在小学圈内 (dx=-33<=52) 但不在中学圈内 (dx=-77>68) -> elementary_only！
    upsertBuilding(state, makeHouse(103, 42, 50, [25, 0, 0, 0]));
    // 住宅 104：紧挨未连路消防站 (12, 10) -> 不应被消防覆盖
    upsertBuilding(state, makeHouse(104, 12, 10, [15, 0, 0, 0]));

    const cov = recomputeServiceCoverage(state);

    // 派出所 A 正好在圆周上覆盖 100 与 103（30 + 25 = 55），不覆盖 101；派出所 B 覆盖 100、101、103
    expect(getPublicServiceFacilityStats(state, 10)?.coveredPopulation).toBe(55);
    expect(getPublicServiceFacilityStats(state, 11)?.coveredPopulation).toBe(95);
    // 全城派出所去重覆盖总人口：100(30) + 101(40) + 103(25) = 95（100 与 103 不重复计）
    expect(cov.coveredPopulationByService.policeStation).toBe(95);

    // 未连路消防站不覆盖且出现在断路名单
    expect(cov.disconnectedServiceIds).toContain(12);
    expect(getDisconnectedFacilityIds(state)).toContain(12);
    expect(cov.coveredPopulationByService.fireStation).toBe(0);
    expect(flagsOf(state, 104) & BUILDING_SERVICE_FLAG.FIRE).toBe(0);

    // 学校先后规则校验
    expect(getResidentialSchoolStatus(flagsOf(state, 100))).toBe('both');
    expect(getResidentialSchoolStatus(flagsOf(state, 101))).toBe('both');
    expect(getResidentialSchoolStatus(flagsOf(state, 102))).toBe('none');
    expect(getResidentialSchoolStatus(flagsOf(state, 103))).toBe('elementary_only');
    // 中学覆盖人口仅计同时被小学覆盖的 100(30) + 101(40) = 70，不含 102(50)
    expect(cov.coveredPopulationByService.middleSchool).toBe(70);
    expect(getPublicServiceFacilityStats(state, 14)?.coveredPopulation).toBe(70);

    // 格子级位图 serviceCoverageGrid 同步置位
    const policeGridByte = state.serviceCoverageGrid[tileIndexOf(51, 51)] ?? 0;
    const fireGridByte = state.serviceCoverageGrid[tileIndexOf(10, 10)] ?? 0;
    expect(policeGridByte & SERVICE_COVERAGE_BIT.POLICE).not.toBe(0);
    expect(fireGridByte & SERVICE_COVERAGE_BIT.FIRE).toBe(0);
  });

  it('公园与垃圾处理用地按 4-邻接合并连通块判定连路与变体，垃圾全城按比例分摊并进入双项维护费与市政服务中心 -20% 折扣', () => {
    const terrain = makeFlatTerrain();
    terrain.surface[tileIndexOf(20, 19)] = TERRAIN_SURFACE.LAKE;
    const state = createCitySimState({ level: 10, money: 50_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 22, 30),
    });

    // 公园块 1（临湖 2 格相邻拼接，仅右格 (21,21) 贴路 (21,22)，整块连路且 lakeside_promenade）
    upsertFacility(
      state,
      makeFacility({
        id: 20,
        kind: 'park',
        subtype: 'park',
        anchorX: 20,
        anchorY: 20,
        width: 1,
        depth: 1,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 21,
        kind: 'park',
        subtype: 'park',
        anchorX: 20,
        anchorY: 21,
        width: 1,
        depth: 1,
      }),
    );
    // 公园块 2（未连路 3×3 -> neighborhood_park 但 connected=false）
    upsertFacility(
      state,
      makeFacility({
        id: 22,
        kind: 'park',
        subtype: 'park',
        anchorX: 80,
        anchorY: 80,
        width: 3,
        depth: 3,
      }),
    );

    // 垃圾块 1：2×2（4 格）贴路 -> 容量 400；垃圾块 2：1×2（2 格）贴路 -> 容量 200；块 3 未连路 -> 容量 0
    upsertFacility(
      state,
      makeFacility({
        id: 30,
        kind: 'waste_site',
        subtype: 'waste_site',
        anchorX: 12,
        anchorY: 20,
        width: 2,
        depth: 2,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 31,
        kind: 'waste_site',
        subtype: 'waste_site',
        anchorX: 25,
        anchorY: 20,
        width: 1,
        depth: 2,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 32,
        kind: 'waste_site',
        subtype: 'waste_site',
        anchorX: 100,
        anchorY: 100,
        width: 4,
        depth: 4,
      }),
    );

    // 派出所贴路覆盖 1,000 人
    upsertFacility(
      state,
      makeFacility({
        id: 40,
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 15,
        anchorY: 23,
        width: 2,
        depth: 2,
      }),
    );
    rebuildRoadGridAndGraph(state);
    upsertBuilding(state, makeHouse(100, 15, 20, [1_000, 0, 0, 0]));

    const parks = analyzeParkClusters(state, terrain);
    expect(parks).toHaveLength(2);
    expect(parks[0]?.connected).toBe(true);
    expect(parks[0]?.variant).toBe('lakeside_promenade');
    expect(parks[1]?.connected).toBe(false);
    expect(parks[1]?.variant).toBe('neighborhood_park');

    const wasteClusters = analyzeWasteClusters(state);
    expect(wasteClusters).toHaveLength(3);
    expect(wasteClusters[2]?.variant).toBe('incinerator');
    expect(wasteClusters[2]?.capacity).toBe(0);

    // 全城人口 1,000，连路垃圾总容量 600 -> 未处理 400，shortfallBps = 4,000，处理率 6,000
    const wasteStatus = computeWasteStatus(state);
    expect(wasteStatus.totalCapacity).toBe(600);
    expect(wasteStatus.handledPopulation).toBe(600);
    expect(wasteStatus.unhandledPopulation).toBe(400);
    expect(wasteStatus.shortfallBps).toBe(4_000);
    expect(wasteStatus.handlingRateBps).toBe(6_000);
    expect(wasteStatus.clusters[0]?.handledPopulation).toBe(400);
    expect(wasteStatus.clusters[1]?.handledPopulation).toBe(200);

    // 高警察预算（130%）双项维护费：(48,000 + 1,000 * 85) * 1.3 = 172,900 分/日
    state.budgetByService.police = 'high';
    const maintBefore = computeCityMaintenanceBreakdown(state);
    expect(maintBefore.publicServiceDetails.policeStation.effectiveDaily).toBe(172_900);
    expect(maintBefore.civicDiscountBps).toBe(10_000);
    expect(getFacilityEffectiveDailyMaintenance(state, 40)).toBe(172_900);

    // 造市政服务中心（连路）：常规维护费乘 80%，市政服务中心自身日维护费 3,600,000 不打折
    upsertFacility(
      state,
      makeFacility({
        id: 50,
        kind: 'reward_building',
        subtype: 'civic_service_center',
        anchorX: 30,
        anchorY: 23,
        width: 4,
        depth: 4,
      }),
    );
    const maintAfter = computeCityMaintenanceBreakdown(state);
    expect(maintAfter.civicDiscountBps).toBe(8_000);
    expect(maintAfter.dailyRegularAfterDiscount).toBe(
      Math.trunc((maintBefore.dailyRegularBeforeDiscount * 8_000) / 10_000),
    );
    expect(maintAfter.dailyRewards).toBe(3_600_000);
    expect(maintAfter.totalHourlyMaintenance).toBe(
      Math.trunc((maintAfter.dailyRegularAfterDiscount + 3_600_000) / 24),
    );
  });

  it('八项在线等待期 72h+24h 与离线跳过、完整满意度五档（含预算/燃气/垃圾/学校/奖励封顶/最小挪1分）与 C4 9 项明细', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 4, money: 50_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 30),
    });
    upsertFacility(
      state,
      makeFacility({
        id: 2,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        anchorX: 10,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 3,
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        anchorX: 13,
        anchorY: 21,
      }),
    );
    rebuildRoadGridAndGraph(state);

    upsertBuilding(state, makeHouse(100, 16, 18, [100, 0, 0, 0]));
    recomputeUtilities(state);
    recomputeEnvironmentField(state, terrain);

    // 1. 离线补算推进 100 次，等待期应纹丝不动（remainingOnlineHours 仍为 72）
    for (let i = 0; i < 100; i++) {
      advanceServiceGraceOnlineHour(state, true);
    }
    expect(state.serviceGrace.police.remainingOnlineHours).toBe(72);
    expect(state.serviceGrace.gas.remainingOnlineHours).toBe(72);
    expect(getServiceGracePenaltyWeightBps(state.serviceGrace.police)).toBe(0);

    // 2. 在线推进 72 小时：remaining 归 0，ramp=0，缺失扣分仍为 0%
    for (let i = 0; i < 72; i++) {
      advanceServiceGraceOnlineHour(state, false);
    }
    expect(state.serviceGrace.police.remainingOnlineHours).toBe(0);
    expect(state.serviceGrace.police.rampHours).toBe(0);

    // 3. 再在线推进 12 小时（ramp=12/24 -> 50% 权重）
    for (let i = 0; i < 12; i++) {
      advanceServiceGraceOnlineHour(state, false);
    }
    expect(getServiceGracePenaltyWeightBps(state.serviceGrace.police)).toBe(5_000);

    // 4. 再在线推进 12 小时（ramp=24/24 -> 100% 满额扣分）
    for (let i = 0; i < 12; i++) {
      advanceServiceGraceOnlineHour(state, false);
    }
    expect(getServiceGracePenaltyWeightBps(state.serviceGrace.police)).toBe(10_000);

    // 全缺失状态下检查 C4 9 项明细：服务、燃气、垃圾、购物、就业全为 negative
    const c4Bad = computeCitySatisfactionBreakdown(state);
    expect(c4Bad.factors.map((f) => f.key)).toEqual([...SATISFACTION_FACTOR_KEYS]);
    expect(c4Bad.byKey.service.delta).toBe(-40 - 40 - 50 - 45); // -175
    expect(c4Bad.byKey.service.direction).toBe('negative');
    expect(c4Bad.byKey.service.arrows).toBe(3);
    expect(c4Bad.byKey.utilities.delta).toBe(-45); // 仅缺燃气
    expect(c4Bad.byKey.utilities.arrows).toBe(2);
    expect(c4Bad.byKey.waste.delta).toBe(-90); // 0 容量满缺
    expect(c4Bad.byKey.waste.arrows).toBe(3);
    expect(c4Bad.byKey.shopping.delta).toBe(-20);
    expect(c4Bad.byKey.shopping.arrows).toBe(1);

    // 补齐燃气 + 满额垃圾 + 高预算警察/消防/医院/小学/中学 + 体育场/动物园/文化馆
    upsertFacility(
      state,
      makeFacility({ id: 4, kind: 'utility_plant', subtype: 'gasPlant', anchorX: 16, anchorY: 21 }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 5,
        kind: 'waste_site',
        subtype: 'waste_site',
        anchorX: 19,
        anchorY: 21,
        width: 2,
        depth: 1,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 6,
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 22,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 7,
        kind: 'public_service',
        subtype: 'fireStation',
        anchorX: 25,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 8,
        kind: 'public_service',
        subtype: 'hospital',
        anchorX: 28,
        anchorY: 21,
        width: 3,
        depth: 3,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 9,
        kind: 'public_service',
        subtype: 'elementarySchool',
        anchorX: 32,
        anchorY: 21,
        width: 3,
        depth: 2,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'public_service',
        subtype: 'middleSchool',
        anchorX: 36,
        anchorY: 21,
        width: 3,
        depth: 3,
      }),
    );
    state.budgetByService.police = 'high'; // +35 * 1.25 = +43
    state.budgetByService.school = 'low'; // +55 * 0.70 = +38
    recomputeUtilities(state);
    recomputeServiceCoverage(state);

    const c4Good = computeCitySatisfactionBreakdown(state);
    expect(c4Good.byKey.utilities.delta).toBe(20); // 有水电燃气 -> +20
    expect(c4Good.byKey.waste.delta).toBe(20); // 满额垃圾 -> +20
    expect(c4Good.byKey.service.delta).toBe(43 + 35 + 45 + 38); // 161

    // 验证差值非 0 且截断为 0 时向目标挪 1 分
    const h = state.buildings.get(100);
    if (!h) throw new Error('missing house 100');
    const rt = ensureBuildingRuntime(state, h);
    rt.satisfaction = 500;
    // 先算一次收敛到接近目标，然后人为设 satisfaction = target - 2 测最小步长 +1
    for (let step = 0; step < 40; step++) {
      recomputeResidentialSatisfaction(state);
    }
    const converged = rt.satisfaction;
    rt.satisfaction = converged - 2;
    recomputeResidentialSatisfaction(state);
    expect(rt.satisfaction).toBe(converged - 1);
  });

  it('30 座奖励建筑连路生效：市政厅/交通指挥中心/物流园/温泉度假村/观光塔/游客吸引力与整点管道维护费扣款', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 10, money: 50_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 60),
    });
    // 放未连路市政厅与连路奖励建筑
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'reward_building',
        subtype: 'city_hall',
        anchorX: 100,
        anchorY: 100,
        width: 3,
        depth: 3,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 11,
        kind: 'reward_building',
        subtype: 'traffic_hq',
        anchorX: 10,
        anchorY: 21,
        width: 3,
        depth: 3,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 12,
        kind: 'reward_building',
        subtype: 'logistics_park',
        anchorX: 14,
        anchorY: 21,
        width: 4,
        depth: 4,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 13,
        kind: 'reward_building',
        subtype: 'hot_spring_resort',
        anchorX: 19,
        anchorY: 21,
        width: 4,
        depth: 4,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 14,
        kind: 'reward_building',
        subtype: 'sightseeing_tower',
        anchorX: 24,
        anchorY: 21,
        width: 3,
        depth: 3,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 15,
        kind: 'reward_building',
        subtype: 'aquarium',
        anchorX: 28,
        anchorY: 21,
        width: 4,
        depth: 4,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 16,
        kind: 'reward_building',
        subtype: 'amusement_park',
        anchorX: 33,
        anchorY: 21,
        width: 6,
        depth: 6,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 17,
        kind: 'reward_building',
        subtype: 'lakeside_old_town',
        anchorX: 40,
        anchorY: 21,
        width: 6,
        depth: 6,
      }),
    );
    rebuildRoadGridAndGraph(state);

    // 未连路市政厅不解锁分税
    expect(isSplitTaxUnlocked(state)).toBe(false);
    // 连路奖励建筑全部生效
    expect(getIntersectionCapacityMultiplierBps(state)).toBe(11_500);
    expect(getFreightRouteCostMultiplierBps(state)).toBe(7_500);
    expect(getStateRewardMultiplyBps(state, 'hospitality_demand')).toBe(20_000);
    expect(getStateRewardMultiplyBps(state, 'com_office_demand')).toBe(12_000);

    const attraction = computeRewardAttractionSummary(state);
    expect(attraction.shortTouristAttraction).toBe(500); // sightseeing_tower
    expect(attraction.shortTouristPerNeighbor).toBe(350); // amusement_park
    expect(attraction.longTouristAttraction).toBe(250 + 1_200); // aquarium + lakeside_old_town
    expect(attraction.shopperInflowMultiplierBps).toBe(13_500); // aquarium

    // 验证 runFullHourlyTick 扣减小时维护费，且 isOffline=true 时跳过等待期推进
    const moneyBefore = state.money;
    const graceBefore = state.serviceGrace.police.remainingOnlineHours;
    const tickRes = runFullHourlyTick(
      state,
      60_000,
      {
        terrain,
        isOffline: true,
        debitHourlyMaintenance: true,
        config: BALANCE_CONFIG_V1,
      },
      1,
    );
    expect(tickRes.maintenance.totalHourlyMaintenance).toBeGreaterThan(0);
    expect(state.money).toBe(
      moneyBefore + tickRes.market.totalHourlyTax - tickRes.maintenance.totalHourlyMaintenance,
    );
    expect(state.serviceGrace.police.remainingOnlineHours).toBe(graceBefore);
  });
});
