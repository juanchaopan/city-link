import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  getCityAverageSatisfaction,
  getResidentialEnvIncomeStarCap,
  getSatisfactionTier,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeResidentialSatisfaction,
  recomputeUtilities,
} from './city-utilities-env';
import { rebuildRoadGridAndGraph } from './road-graph';
import { ensureBuildingRuntime } from './sim-helpers';
import {
  addRoadSegment,
  createCitySimState,
  setForestCleared,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { encodeTerrainSurfaceByte, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { applyZoneBrush, diagnoseEmptyZoneTile } from './zone-actions';

function makeFlatTerrain(size = SIM_MAP_SIZE): SimTerrainView {
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  heights.fill(1);
  surface.fill(TERRAIN_SURFACE.LAND);
  return { size, heights, surface };
}

function makeRoadTiles(x0: number, y0: number, len: number, dx = 1, dy = 0): number[] {
  const tiles: number[] = [];
  for (let i = 0; i < len; i++) {
    tiles.push(tileIndexOf(x0 + i * dx, y0 + i * dy));
  }
  return tiles;
}

function makeBuilding(
  overrides: Partial<SyncBuilding> & Pick<SyncBuilding, 'id' | 'anchorX' | 'anchorY'>,
): SyncBuilding {
  return {
    type: 'residential',
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [10, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
    ...overrides,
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

describe('city-utilities-env', () => {
  it('按路网连通分片与距离由近到远分配水电，农田仅需水、温室需水电，容量满后空分区标缺水缺电', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 4, money: 10_000_000 });

    // 分片 A：一条 20 格水平路（y=20, x=10..29）
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 20),
    });
    // 分片 B（不连通）：y=40, x=10..19
    addRoadSegment(state, {
      id: 2,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 40, 10),
    });

    // 一级水厂(容量300) + 一级火电厂(容量300) 贴分片 A
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        anchorX: 10,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 11,
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        anchorX: 13,
        anchorY: 21,
      }),
    );
    rebuildRoadGridAndGraph(state);

    // 划一块空分区贴分片 A 与分片 B
    applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 25, y0: 18, x1: 27, y1: 19 } },
      1_000,
    );
    applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 12, y0: 38, x1: 14, y1: 39 } },
      1_000,
    );

    // 建筑：近处高密住宅(用量 15*4*4? 用 8x8? 2x2高密=16, 多建几栋占满300)
    // 用 10 栋 5x6? 改用 4x4 high (64) × 4 栋 = 256，再放一栋 4x4 high (64) 超出 300 应断水断电
    for (let i = 0; i < 5; i++) {
      upsertBuilding(
        state,
        makeBuilding({
          id: 100 + i,
          anchorX: 10 + i * 4,
          anchorY: 16,
          width: 4,
          depth: 4,
          density: 'high', // usage = 16 * 4 = 64
        }),
      );
    }
    // 贴分片 A 的普通农田(4x4, usage=16，需水不需电) 与温室(4x4, usage=16，需水且需电)
    upsertBuilding(
      state,
      makeBuilding({
        id: 200,
        type: 'agricultural',
        category: 'grain',
        anchorX: 16,
        anchorY: 21,
        width: 4,
        depth: 4,
        density: 'low',
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [4, 0, 0, 0],
      }),
    );
    upsertBuilding(
      state,
      makeBuilding({
        id: 201,
        type: 'agricultural',
        category: 'greenhouse',
        stars: 2,
        anchorX: 20,
        anchorY: 21,
        width: 4,
        depth: 4,
        density: 'low',
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [2, 2, 0, 0],
      }),
    );
    // 贴分片 B 的住宅：无厂必断水断电
    upsertBuilding(state, makeBuilding({ id: 300, anchorX: 10, anchorY: 41 }));

    const summary = recomputeUtilities(state);
    expect(summary.waterCapacityTotal).toBe(300);
    expect(summary.powerCapacityTotal).toBe(300);

    // 近处住宅有水有电，最远的第 5 栋住宅(id=104, x=26) 因超出 300 容量断水断电
    expect(state.waterMask[tileIndexOf(10, 16)]).toBe(1);
    expect(state.powerMask[tileIndexOf(10, 16)]).toBe(1);
    expect(state.waterMask[tileIndexOf(26, 16)]).toBe(0);
    expect(state.powerMask[tileIndexOf(26, 16)]).toBe(0);

    // 普通农田得水但无需电（powerMask=0），温室同时得水与电
    expect(state.waterMask[tileIndexOf(16, 21)]).toBe(1);
    expect(state.powerMask[tileIndexOf(16, 21)]).toBe(0);
    expect(state.waterMask[tileIndexOf(20, 21)]).toBe(1);
    expect(state.powerMask[tileIndexOf(20, 21)]).toBe(1);

    // 分片 B 住宅与空分区均缺水缺电
    expect(state.waterMask[tileIndexOf(10, 41)]).toBe(0);
    expect(state.powerMask[tileIndexOf(10, 41)]).toBe(0);
    const diagB = diagnoseEmptyZoneTile(state, terrain, tileIndexOf(12, 39));
    expect(diagB.missingWater).toBe(true);
    expect(diagB.missingPower).toBe(true);
  });

  it('环境场正确叠加水边/森林/公园/工业污染/环保中心/湿地公园与中央公园，并推导博物馆放宽后的收入星上限', () => {
    const terrain = makeFlatTerrain();
    // 水边 (10,10)，森林 (30,30)
    terrain.surface[tileIndexOf(10, 10)] = TERRAIN_SURFACE.RIVER;
    terrain.surface[tileIndexOf(30, 30)] = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, 0);

    const state = createCitySimState({ level: 8, money: 50_000_000 });
    // 重工业厂在 (60, 60)
    upsertBuilding(
      state,
      makeBuilding({
        id: 1,
        type: 'industrial',
        category: 'buildingMaterial',
        anchorX: 60,
        anchorY: 60,
        width: 2,
        depth: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [12, 0, 0, 0],
      }),
    );
    // 住宅紧挨水边 (11,10) 与重工业旁 (63,60)
    upsertBuilding(state, makeBuilding({ id: 2, anchorX: 11, anchorY: 10 }));
    upsertBuilding(state, makeBuilding({ id: 3, anchorX: 63, anchorY: 60 }));
    // 公园 (14,10)
    upsertFacility(
      state,
      makeFacility({ id: 10, kind: 'park', subtype: 'park', anchorX: 14, anchorY: 10 }),
    );

    recomputeEnvironmentField(state, terrain);
    const waterfrontScore = state.envScoreGrid[tileIndexOf(11, 10)] ?? 0;
    const forestTileScore = state.envScoreGrid[tileIndexOf(30, 30)] ?? 0;
    const pollutedScore = state.envScoreGrid[tileIndexOf(63, 60)] ?? 0;
    expect(waterfrontScore).toBeGreaterThan(20); // 水边 + 公园叠加
    expect(forestTileScore).toBe(10);
    expect(pollutedScore).toBeLessThan(-20);

    // 清掉森林格后森林加分消失
    setForestCleared(state, tileIndexOf(30, 30), true);
    recomputeEnvironmentField(state, terrain);
    expect(state.envScoreGrid[tileIndexOf(30, 30)]).toBe(0);

    // 造环保中心后工业污染减少 30%
    upsertFacility(
      state,
      makeFacility({
        id: 11,
        kind: 'reward_building',
        subtype: 'eco_center',
        anchorX: 80,
        anchorY: 80,
      }),
    );
    recomputeEnvironmentField(state, terrain);
    const ecoPollutedScore = state.envScoreGrid[tileIndexOf(63, 60)] ?? 0;
    expect(ecoPollutedScore).toBeGreaterThan(pollutedScore);

    // 造湿地公园在 (65, 65)（距 63,60 小于 16 格）后工业污染清零
    upsertFacility(
      state,
      makeFacility({
        id: 12,
        kind: 'reward_building',
        subtype: 'wetland_park',
        anchorX: 65,
        anchorY: 65,
        width: 6,
        depth: 6,
      }),
    );
    recomputeEnvironmentField(state, terrain);
    expect(state.envScoreGrid[tileIndexOf(63, 60)]).toBe(0);

    // 造中央公园全城 +35 环境分
    upsertFacility(
      state,
      makeFacility({
        id: 13,
        kind: 'reward_building',
        subtype: 'central_park',
        anchorX: 100,
        anchorY: 100,
        width: 8,
        depth: 8,
      }),
    );
    recomputeEnvironmentField(state, terrain);
    expect(state.envScoreGrid[tileIndexOf(200, 200)]).toBe(35);

    // 环境收入星级上限与博物馆 -25 放宽
    expect(getResidentialEnvIncomeStarCap(-10, false)).toBe(1);
    expect(getResidentialEnvIncomeStarCap(-10, true)).toBe(2);
    expect(getResidentialEnvIncomeStarCap(45, false)).toBe(3);
    expect(getResidentialEnvIncomeStarCap(20, true)).toBe(3);
    expect(getResidentialEnvIncomeStarCap(95, false)).toBe(4);
    expect(getResidentialEnvIncomeStarCap(70, true)).toBe(4);
  });

  it('就近商场按 16 格路网距离覆盖，住宅满意度按水电/环境/商场/就业/屈才/税率/体育场每小时向目标移动 30%', () => {
    const state = createCitySimState({ level: 4, money: 10_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 40),
    });
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        anchorX: 10,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 11,
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        anchorX: 13,
        anchorY: 21,
      }),
    );
    rebuildRoadGridAndGraph(state);

    // 商场在 x=12, y=18
    upsertBuilding(
      state,
      makeBuilding({
        id: 50,
        type: 'commercial',
        category: 'retail',
        anchorX: 12,
        anchorY: 18,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [12, 0, 0, 0],
      }),
    );
    // 近住宅 x=20 (路网距离 <= 16)，远住宅 x=42 (路网距离 > 16)
    upsertBuilding(
      state,
      makeBuilding({ id: 100, anchorX: 20, anchorY: 18, residentsByEdu: [0, 0, 0, 10] }),
    );
    upsertBuilding(
      state,
      makeBuilding({ id: 101, anchorX: 42, anchorY: 18, residentsByEdu: [10, 0, 0, 0] }),
    );
    // 1★ 工厂（大学生在此工作属于高学历低就 ≥2 档，扣 -30）与 3★ 工厂（高 1 档不扣）
    upsertBuilding(
      state,
      makeBuilding({
        id: 200,
        type: 'industrial',
        category: 'consumerGood',
        stars: 1,
        anchorX: 24,
        anchorY: 18,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [20, 0, 0, 0],
      }),
    );

    recomputeUtilities(state);
    const mallRes = recomputeNearbyMallMask(state);
    expect(mallRes.activeMallCount).toBe(1);
    expect(mallRes.coveredResidentialCount).toBe(1);
    expect(state.nearbyMallMask[tileIndexOf(20, 18)]).toBe(1);
    expect(state.nearbyMallMask[tileIndexOf(42, 18)]).toBe(0);

    // 近住宅 10 个大学生全在 1★ 工厂屈才；远住宅全失业；低税 +45；体育场 +35
    state.jobAssignments = [
      {
        residentialId: 100,
        employerId: 200,
        edu: 3,
        count: 10,
        transitRatioBps: 0,
        commuteMinutes: 10,
      },
    ];
    state.taxByClass.residential = 'low';
    upsertFacility(
      state,
      makeFacility({
        id: 20,
        kind: 'reward_building',
        subtype: 'stadium',
        anchorX: 30,
        anchorY: 21,
        width: 4,
        depth: 4,
      }),
    );
    const b100 = state.buildings.get(100);
    const b200 = state.buildings.get(200);
    if (!b100 || !b200) throw new Error('missing test buildings');
    const rt100 = ensureBuildingRuntime(state, b100);
    rt100.envAvg = 20; // +16 sat

    // 近住宅目标 = 500 + 16(env) + 25(mall) - 30(underemp>=2) + 45(lowTax) + 35(stadium) = 591
    // 从 500 移动 30% -> 500 + floor(91 * 0.3) = 527
    recomputeResidentialSatisfaction(state);
    expect(state.buildingRuntime.get(100)?.satisfaction).toBe(527);

    // 若把工厂改为 3★（大学生高 1 档不扣分），目标升至 621
    b200.stars = 3;
    rt100.satisfaction = 500;
    recomputeResidentialSatisfaction(state);
    expect(state.buildingRuntime.get(100)?.satisfaction).toBe(536); // 500 + floor(121 * 0.3)

    // 档位映射与全城加权均值
    expect(getSatisfactionTier(249)).toBe(0);
    expect(getSatisfactionTier(250)).toBe(1);
    expect(getSatisfactionTier(420)).toBe(2);
    expect(getSatisfactionTier(580)).toBe(3);
    expect(getSatisfactionTier(760)).toBe(4);
    const avg = getCityAverageSatisfaction(state);
    expect(avg.totalPopulation).toBe(20);
    expect(avg.score).toBeGreaterThan(400);
  });
});
