import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  classifyParkVariant,
  classifyWasteSiteVariant,
  getFacilitySpec,
  hasCentralParkEmptyLand,
  isFacilityClimateAllowed,
  isMountainTile,
  isRectCenterCoveredByCircle,
  isTileCenterCoveredByCircle,
  listCatalogFacilities,
  listRewardBuildingsForClimate,
  measureConnectedLakeArea,
  normalizeFacilitySubtype,
  validateFacilityTerrain,
} from './facility-catalog';
import { createCitySimState, SIM_MAP_SIZE, upsertBuilding, upsertFacility } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function createFlatTerrain(height = 1, size = SIM_MAP_SIZE): SimTerrainView {
  const heights = new Uint8Array((size + 1) * (size + 1)).fill(height);
  const surface = new Uint8Array(size * size).fill(TERRAIN_SURFACE.LAND);
  return { size, heights, surface };
}

function setTileFlatHeight(terrain: SimTerrainView, x: number, y: number, h: number): void {
  const v = terrain.size + 1;
  terrain.heights[y * v + x] = h;
  terrain.heights[y * v + x + 1] = h;
  terrain.heights[(y + 1) * v + x] = h;
  terrain.heights[(y + 1) * v + x + 1] = h;
}

describe('facility-catalog', () => {
  it('统一编码全部 5 种公共服务、6×3 水电燃气厂、垃圾、公园与 30 座奖励建筑并全部源自 BalanceConfig', () => {
    const all = listCatalogFacilities(BALANCE_CONFIG_V1);
    // 5 public + 18 utility + 1 waste + 1 park + 4 transport hubs + 30 reward = 59
    expect(all).toHaveLength(59);

    const police = getFacilitySpec('public_service', 'police_station', 1, BALANCE_CONFIG_V1);
    expect(police).toMatchObject({
      canonicalSubtype: 'policeStation',
      unlockLevel: 2,
      footprint: BALANCE_CONFIG_V1.map.publicServices.policeStation.footprint,
      coverageRadius: BALANCE_CONFIG_V1.map.publicServices.policeStation.radius,
      buildCost: BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost,
      dailyMaintenance: BALANCE_CONFIG_V1.money.publicServices.policeStation.fixedDailyMaintenance,
      perCoveredPopDailyMaintenance:
        BALANCE_CONFIG_V1.money.publicServices.policeStation.perCoveredPopDailyMaintenance,
      constructionSec: BALANCE_CONFIG_V1.time.constructionSec.policeStation,
      budgetGroup: 'police',
    });

    expect(getFacilitySpec('public_service', 'elementary_school')?.unlockLevel).toBe(2);
    expect(getFacilitySpec('public_service', 'middle_school')?.unlockLevel).toBe(3);
    expect(getFacilitySpec('public_service', 'fire_station')?.unlockLevel).toBe(3);
    expect(getFacilitySpec('public_service', 'hospital')?.unlockLevel).toBe(4);
  });

  it('校验水电燃气分级解锁、刷子设施、别名归一化、气候过滤与变体派生', () => {
    // 水电燃气解锁等级：水/地下/火电 Lv1，燃气 Lv4，风电/太阳能/二级厂 Lv5，三级厂 Lv6
    expect(getFacilitySpec('utility_plant', 'water', 1)?.unlockLevel).toBe(1);
    expect(getFacilitySpec('utility_plant', 'water_plant', 2)?.unlockLevel).toBe(5);
    expect(getFacilitySpec('utility_plant', 'waterPlant', 3)?.unlockLevel).toBe(6);
    expect(getFacilitySpec('utility_plant', 'gas', 1)?.unlockLevel).toBe(4);
    expect(getFacilitySpec('utility_plant', 'wind_power_plant', 1)?.unlockLevel).toBe(5);
    expect(getFacilitySpec('utility_plant', 'solar_power_plant', 1)?.unlockLevel).toBe(5);
    expect(getFacilitySpec('utility_plant', 'solarPowerPlant', 3)).toMatchObject({
      unlockLevel: 6,
      footprint: { width: 5, depth: 5 },
      utilityCapacity: 4_800,
      constructionSec: BALANCE_CONFIG_V1.time.constructionSec.utilityTier3,
    });
    expect(getFacilitySpec('utility_plant', 'waterPlant', 4)).toBeUndefined();

    // 公园与垃圾刷子
    expect(getFacilitySpec('waste_site', 'wasteLand')).toMatchObject({
      canonicalSubtype: 'waste_site',
      unlockLevel: 2,
      footprint: null,
      buildCost: BALANCE_CONFIG_V1.money.zoning.wasteLand.buildCost,
      wastePopulationPerTile: BALANCE_CONFIG_V1.map.wastePopulationPerTile,
    });
    expect(getFacilitySpec('park', 'small_park')).toMatchObject({
      canonicalSubtype: 'park',
      unlockLevel: 4,
      footprint: null,
      buildCost: BALANCE_CONFIG_V1.money.zoning.park.buildCost,
    });

    // 规范化 subtype 查找
    expect(normalizeFacilitySubtype('public_service', 'police')).toBe('policeStation');
    expect(normalizeFacilitySubtype('utility_plant', 'power')).toBe('thermalPowerPlant');
    expect(normalizeFacilitySubtype('reward_building', 'central_park')).toBe('central_park');
    expect(normalizeFacilitySubtype('reward_building', 'unknown_reward')).toBeUndefined();

    // 气候互斥：每种气候恰有 26 座可建奖励建筑（24 全气候 + 2 本气候专属）
    expect(listRewardBuildingsForClimate('cold')).toHaveLength(26);
    expect(listRewardBuildingsForClimate('temperate')).toHaveLength(26);
    expect(listRewardBuildingsForClimate('hot')).toHaveLength(26);
    expect(isFacilityClimateAllowed('cold', 'cold')).toBe(true);
    expect(isFacilityClimateAllowed('cold', 'hot')).toBe(false);
    expect(isFacilityClimateAllowed('all', 'temperate')).toBe(true);

    // 公园与垃圾变体派生
    expect(classifyParkVariant(4, false)).toBe('small_park');
    expect(classifyParkVariant(9, false)).toBe('neighborhood_park');
    expect(classifyParkVariant(4, true)).toBe('lakeside_promenade');
    expect(classifyWasteSiteVariant(4)).toBe('landfill');
    expect(classifyWasteSiteVariant(6)).toBe('sorting_station');
    expect(classifyWasteSiteVariant(16)).toBe('incinerator');
  });

  it('校验常规平地、水厂临水、风电丘陵或临海与中央公园纯空地条件', () => {
    const terrain = createFlatTerrain(0);

    // 1) 常规平地：拒绝水面、坡地与高度不一致
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 10, anchorY: 10, width: 2, depth: 2 },
        'flat_land',
      ).ok,
    ).toBe(true);
    terrain.surface[tileIndexOf(10, 10)] = TERRAIN_SURFACE.RIVER;
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 10, anchorY: 10, width: 2, depth: 2 },
        'flat_land',
      ),
    ).toMatchObject({ ok: false, errorCode: 'ON_WATER' });
    terrain.surface[tileIndexOf(10, 10)] = TERRAIN_SURFACE.LAND;

    // 单点抬高造成坡地
    terrain.heights[15 * (terrain.size + 1) + 15] = 1;
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 15, anchorY: 15, width: 2, depth: 2 },
        'flat_land',
      ),
    ).toMatchObject({ ok: false, errorCode: 'NOT_FLAT' });

    // 2) 水厂：4-邻接河/湖/海
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 30, anchorY: 30, width: 2, depth: 2 },
        'adjacent_water',
      ),
    ).toMatchObject({ ok: false, errorCode: 'NEEDS_WATER_ADJACENT' });
    terrain.surface[tileIndexOf(30, 29)] = TERRAIN_SURFACE.RIVER;
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 30, anchorY: 30, width: 2, depth: 2 },
        'adjacent_water',
      ).ok,
    ).toBe(true);

    // 3) 风电场：高度 >= 1（丘陵）或 4-邻接海；高度 0 内陆被拒
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 50, anchorY: 50, width: 2, depth: 2 },
        'hill_or_adjacent_sea',
      ),
    ).toMatchObject({ ok: false, errorCode: 'NEEDS_HILL_OR_SEA' });
    // 临海通过
    terrain.surface[tileIndexOf(52, 50)] = TERRAIN_SURFACE.SEA;
    expect(
      validateFacilityTerrain(
        terrain,
        { anchorX: 50, anchorY: 50, width: 2, depth: 2 },
        'hill_or_adjacent_sea',
      ).ok,
    ).toBe(true);
    // 内陆丘陵（高度 1）通过
    const hillTerrain = createFlatTerrain(1);
    expect(
      validateFacilityTerrain(
        hillTerrain,
        { anchorX: 50, anchorY: 50, width: 2, depth: 2 },
        'hill_or_adjacent_sea',
      ).ok,
    ).toBe(true);

    // 4) 中央公园纯空地检查：有分区/楼/路/设施均拒绝
    const state = createCitySimState();
    const cpRect = { anchorX: 60, anchorY: 60, width: 8, depth: 8 };
    expect(hasCentralParkEmptyLand(state, cpRect)).toBe(true);
    state.zoneGrid[tileIndexOf(63, 63)] = 1;
    expect(hasCentralParkEmptyLand(state, cpRect)).toBe(false);
    state.zoneGrid[tileIndexOf(63, 63)] = 0;
    upsertBuilding(state, {
      id: 1,
      type: 'residential',
      anchorX: 62,
      anchorY: 62,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [4, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    expect(hasCentralParkEmptyLand(state, cpRect)).toBe(false);
    state.buildingGrid.fill(0);
    upsertFacility(state, {
      id: 2,
      kind: 'park',
      subtype: 'park',
      level: 1,
      anchorX: 67,
      anchorY: 67,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    expect(hasCentralParkEmptyLand(state, cpRect)).toBe(false);
  });

  it('校验湿地公园、温泉度假村、雪山滑雪度假区、湖畔古镇与海滨度假村（大湖 1200 格）地形条件', () => {
    const terrain = createFlatTerrain(1);

    // 1) 湿地公园：4-邻接河或湖（仅邻海不通过）
    const wetlandRect = { anchorX: 20, anchorY: 20, width: 6, depth: 6 };
    terrain.surface[tileIndexOf(20, 19)] = TERRAIN_SURFACE.SEA;
    expect(validateFacilityTerrain(terrain, wetlandRect, 'adjacent_river_or_lake')).toMatchObject({
      ok: false,
      errorCode: 'NEEDS_RIVER_OR_LAKE',
    });
    terrain.surface[tileIndexOf(20, 19)] = TERRAIN_SURFACE.RIVER;
    expect(validateFacilityTerrain(terrain, wetlandRect, 'adjacent_river_or_lake').ok).toBe(true);

    // 2) 温泉度假村：4-邻接河/湖/山
    const hotSpringRect = { anchorX: 40, anchorY: 40, width: 4, depth: 4 };
    expect(
      validateFacilityTerrain(terrain, hotSpringRect, 'adjacent_river_lake_or_mountain'),
    ).toMatchObject({ ok: false, errorCode: 'NEEDS_RIVER_LAKE_OR_MOUNTAIN' });
    // 外圈紧挨一格山（高度 3，设在外圈远离占地的顶点）
    const mtnTerrain = createFlatTerrain(1);
    const v = mtnTerrain.size + 1;
    mtnTerrain.heights[39 * v + 41] = 3; // 格 (41, 38) 与 (40, 38) 顶点为 3 -> (41, 39) maxHeight=3 但不扰动 (40..43, 40..43)
    expect(isMountainTile(mtnTerrain, 41, 39)).toBe(true);
    expect(
      validateFacilityTerrain(mtnTerrain, hotSpringRect, 'adjacent_river_lake_or_mountain').ok,
    ).toBe(true);

    // 3) 雪山滑雪度假区：无水 + 至少 6 格山 + 其余平地
    const alpineTerrain = createFlatTerrain(1);
    const alpineRect = { anchorX: 80, anchorY: 80, width: 6, depth: 6 };
    expect(
      validateFacilityTerrain(alpineTerrain, alpineRect, 'at_least_6_mountain_tiles'),
    ).toMatchObject({ ok: false, errorCode: 'NEEDS_MOUNTAIN_TILES', mountainTileCount: 0 });
    // 将整个 6×6 顶角设为高度 3（全 36 格山）
    for (let dy = 0; dy < 6; dy++) {
      for (let dx = 0; dx < 6; dx++) {
        setTileFlatHeight(alpineTerrain, 80 + dx, 80 + dy, 3);
      }
    }
    expect(
      validateFacilityTerrain(alpineTerrain, alpineRect, 'at_least_6_mountain_tiles'),
    ).toMatchObject({ ok: true, mountainTileCount: 36 });
    // 含水拒绝
    alpineTerrain.surface[tileIndexOf(80, 80)] = TERRAIN_SURFACE.LAKE;
    expect(
      validateFacilityTerrain(alpineTerrain, alpineRect, 'at_least_6_mountain_tiles'),
    ).toMatchObject({ ok: false, errorCode: 'ON_WATER' });

    // 4) 湖畔古镇：4-邻接湖（河不通过）
    const lakesideRect = { anchorX: 100, anchorY: 20, width: 6, depth: 6 };
    terrain.surface[tileIndexOf(100, 19)] = TERRAIN_SURFACE.RIVER;
    expect(validateFacilityTerrain(terrain, lakesideRect, 'adjacent_lake')).toMatchObject({
      ok: false,
      errorCode: 'NEEDS_LAKE',
    });
    terrain.surface[tileIndexOf(100, 19)] = TERRAIN_SURFACE.LAKE;
    expect(validateFacilityTerrain(terrain, lakesideRect, 'adjacent_lake').ok).toBe(true);

    // 5) 海滨度假村：4-邻接海或面积 >= 1200 的大湖；小湖拒绝
    const seasideTerrain = createFlatTerrain(1);
    const seasideRect = { anchorX: 120, anchorY: 120, width: 6, depth: 6 };
    // 先放 10×10 = 100 格小湖紧挨 (120, 119)
    for (let y = 110; y < 120; y++) {
      for (let x = 120; x < 130; x++) {
        seasideTerrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.LAKE;
      }
    }
    expect(measureConnectedLakeArea(seasideTerrain, 120, 119, 1_200)).toBe(100);
    expect(
      validateFacilityTerrain(seasideTerrain, seasideRect, 'adjacent_sea_or_large_lake'),
    ).toMatchObject({ ok: false, errorCode: 'NEEDS_SEA_OR_LARGE_LAKE' });

    // 扩大到 40×30 = 1200 格大湖 -> 通过
    for (let y = 90; y < 120; y++) {
      for (let x = 120; x < 160; x++) {
        seasideTerrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.LAKE;
      }
    }
    expect(measureConnectedLakeArea(seasideTerrain, 120, 119, 1_200)).toBe(1_200);
    expect(
      validateFacilityTerrain(seasideTerrain, seasideRect, 'adjacent_sea_or_large_lake').ok,
    ).toBe(true);
  });

  it('使用 2 倍整数精确圆边界判定（圆周上算覆盖，圆外 1 格不算）', () => {
    const police = { anchorX: 50, anchorY: 50, width: 2, depth: 2 }; // fx2=102, fy2=102
    const exactOnCircle = { anchorX: 78, anchorY: 50, width: 2, depth: 2 }; // bx2=158 -> dx=56 = 2*28
    const oneOut = { anchorX: 79, anchorY: 50, width: 2, depth: 2 }; // bx2=160 -> dx=58 > 56
    expect(isRectCenterCoveredByCircle(police, exactOnCircle, 28)).toBe(true);
    expect(isRectCenterCoveredByCircle(police, oneOut, 28)).toBe(false);
    expect(isTileCenterCoveredByCircle(police, 50, 50, 28)).toBe(true);
    expect(isTileCenterCoveredByCircle(police, 80, 50, 28)).toBe(false);
  });
});
