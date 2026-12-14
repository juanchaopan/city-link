import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  computeDemandBars,
  stepBuildingGrowth,
  stepDailyBuildingEvaluation,
} from './building-growth';
import { recomputeEnvironmentField, recomputeUtilities } from './city-utilities-env';
import { getLowEffectiveStarDays, getMallLowSaleDays, packLowPerfDays } from './codec-sections';
import { rebuildRoadGridAndGraph } from './road-graph';
import { ensureBuildingRuntime } from './sim-helpers';
import {
  addRoadSegment,
  createCitySimState,
  isForestCleared,
  isZoneForestPaid,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import {
  encodeTerrainSurfaceByte,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  tileIndexOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { applyZoneBrush } from './zone-actions';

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

function makePlant(
  id: number,
  subtype: string,
  x: number,
  y: number,
  level = 2,
): SyncFacilityObject {
  return {
    id,
    kind: 'utility_plant',
    subtype,
    level,
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

function mustBuilding(state: ReturnType<typeof createCitySimState>, id: number): SyncBuilding {
  const b = state.buildings.get(id);
  if (!b) throw new Error(`missing building ${String(id)}`);
  return b;
}

function mustRuntime(state: ReturnType<typeof createCitySimState>, id: number) {
  const rt = state.buildingRuntime.get(id);
  if (!rt) throw new Error(`missing runtime ${String(id)}`);
  return rt;
}

describe('building-growth', () => {
  it('需求条正确响应税率系数、满意度很差时住宅需求清零与农业 Lv2 解锁', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 1 });
    const barsLv1 = computeDemandBars(state, terrain, 1);
    expect(barsLv1[0]).toBeGreaterThan(0);
    expect(barsLv1[3]).toBe(0); // Lv1 农业未解锁

    const barsNormal = computeDemandBars(state, terrain, 3);
    expect(barsNormal[3]).toBeGreaterThan(0); // Lv3 农业有需求

    state.taxByClass.residential = 'low';
    const barsLowTax = computeDemandBars(state, terrain, 3);
    state.taxByClass.residential = 'high';
    const barsHighTax = computeDemandBars(state, terrain, 3);
    expect(barsLowTax[0]).toBeGreaterThan(barsNormal[0]);
    expect(barsHighTax[0]).toBeLessThan(barsNormal[0]);

    // 住宅满意度“很差”时住宅需求为 0
    const house: SyncBuilding = {
      id: 1,
      type: 'residential',
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      doorRoadId: 1,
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
    };
    upsertBuilding(state, house);
    ensureBuildingRuntime(state, house).satisfaction = 100;
    expect(computeDemandBars(state, terrain, 3)[0]).toBe(0);
  });

  it('同一种子两次长新楼完全一致；无矿不长矿产、无电不长温室、踩森林长楼清树并消预付位；斜路可对调宽高', () => {
    const buildSetup = (withMineral: boolean, withPower: boolean, diagonal: boolean) => {
      const terrain = makeFlatTerrain();
      // 在住宅区种森林
      for (let y = 13; y <= 15; y++) {
        for (let x = 10; x <= 17; x++) {
          terrain.surface[tileIndexOf(x, y)] = encodeTerrainSurfaceByte(
            TERRAIN_SURFACE.LAND,
            true,
            0,
          );
        }
      }
      if (withMineral) {
        for (let y = 12; y <= 15; y++) {
          for (let x = 20; x <= 29; x++) {
            terrain.surface[tileIndexOf(x, y)] = encodeTerrainSurfaceByte(
              TERRAIN_SURFACE.LAND,
              false,
              TERRAIN_MINERAL.IRON,
            );
          }
        }
      }

      const state = createCitySimState({ level: 4, money: 50_000_000 });
      if (diagonal) {
        addRoadSegment(state, {
          id: 1,
          grade: 'two_lane',
          elevated: false,
          tiles: makeRoadTiles(10, 16, 14, 1, 1),
        });
      } else {
        addRoadSegment(state, {
          id: 1,
          grade: 'four_lane',
          elevated: false,
          tiles: makeRoadTiles(10, 16, 26),
        });
      }
      upsertFacility(state, makePlant(2, 'waterPlant', 10, 17, 2));
      if (withPower) {
        upsertFacility(state, makePlant(3, 'solarPowerPlant', 13, 17, 2));
      }
      rebuildRoadGridAndGraph(state);

      if (diagonal) {
        applyZoneBrush(
          state,
          terrain,
          { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 16, x1: 22, y1: 28 } },
          1_000,
        );
      } else {
        applyZoneBrush(
          state,
          terrain,
          { zone: 'residential', densityCap: 'medium', rect: { x0: 10, y0: 13, x1: 17, y1: 15 } },
          1_000,
        );
        applyZoneBrush(
          state,
          terrain,
          { zone: 'industrial', densityCap: 'low', rect: { x0: 20, y0: 12, x1: 29, y1: 15 } },
          1_000,
        );
        applyZoneBrush(
          state,
          terrain,
          { zone: 'agricultural', densityCap: 'low', rect: { x0: 20, y0: 17, x1: 35, y1: 24 } },
          1_000,
        );
      }
      recomputeUtilities(state);
      recomputeEnvironmentField(state, terrain);
      state.demandBars = [8_000, 0, 8_000, 8_000];
      return { state, terrain };
    };

    // 1. 同一种子两次长楼完全一致
    const a = buildSetup(false, true, false);
    const b = buildSetup(false, true, false);
    const resA = stepBuildingGrowth(a.state, {
      terrain: a.terrain,
      cityLevel: 4,
      climate: 'temperate',
      simNowMs: 60_000,
      citySeed: 777,
    });
    const resB = stepBuildingGrowth(b.state, {
      terrain: b.terrain,
      cityLevel: 4,
      climate: 'temperate',
      simNowMs: 60_000,
      citySeed: 777,
    });
    expect(resA.createdBuildingIds.length).toBeGreaterThan(0);
    expect(resA).toEqual(resB);
    expect(Array.from(a.state.buildings.values())).toEqual(Array.from(b.state.buildings.values()));

    // 无矿地形绝不长 mineral 工业楼
    for (const bld of a.state.buildings.values()) {
      expect(bld.category).not.toBe('mineral');
    }

    // 踩在森林上的住宅长楼后应已清树并清除预付标记
    const resBuildings = Array.from(a.state.buildings.values()).filter(
      (x) => x.type === 'residential',
    );
    expect(resBuildings.length).toBeGreaterThan(0);
    const firstRes = resBuildings[0];
    if (!firstRes) throw new Error('expected residential building');
    const footTile = tileIndexOf(firstRes.anchorX, firstRes.anchorY);
    expect(isForestCleared(a.state, footTile)).toBe(true);
    expect(isZoneForestPaid(a.state, footTile)).toBe(false);

    // 无电时仅农田可长，且绝不长 greenhouse
    const noPow = buildSetup(false, false, false);
    stepBuildingGrowth(noPow.state, {
      terrain: noPow.terrain,
      cityLevel: 4,
      climate: 'temperate',
      simNowMs: 60_000,
      citySeed: 888,
    });
    const agrOnly = Array.from(noPow.state.buildings.values());
    expect(agrOnly.length).toBeGreaterThan(0);
    for (const f of agrOnly) {
      expect(f.type).toBe('agricultural');
      expect(f.category).not.toBe('greenhouse');
    }

    // 斜路旁正常长出楼（允许宽深对调）
    const diag = buildSetup(false, true, true);
    const diagRes = stepBuildingGrowth(diag.state, {
      terrain: diag.terrain,
      cityLevel: 4,
      climate: 'temperate',
      simNowMs: 60_000,
      citySeed: 555,
    });
    expect(diagRes.createdBuildingIds.length).toBeGreaterThan(0);
  });

  it('每日 id%24 轮转判定即时扣减人才池防超额，高税 3 日降星，商场剩余消费升星与低售出 3 日降星', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 4, money: 50_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 40),
    });
    upsertFacility(state, makePlant(2, 'waterPlant', 10, 21, 2));
    upsertFacility(state, makePlant(3, 'solarPowerPlant', 13, 21, 2));
    rebuildRoadGridAndGraph(state);

    // 划中密度工业/商业区
    applyZoneBrush(
      state,
      terrain,
      { zone: 'industrial', densityCap: 'medium', rect: { x0: 10, y0: 17, x1: 25, y1: 19 } },
      1_000,
    );
    applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'medium', rect: { x0: 26, y0: 17, x1: 35, y1: 19 } },
      1_000,
    );

    // 两栋同槽位 (id % 24 === 2) 的 1★ 工厂 (2x2 low = 12 岗 -> 升 2★ 需新增 6 个 2★ 学历人)
    const f1: SyncBuilding = {
      id: 26, // 26 % 24 = 2
      type: 'industrial',
      anchorX: 10,
      anchorY: 18,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'consumerGood',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [12, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
    const f2: SyncBuilding = { ...f1, id: 50, anchorX: 13 }; // 50 % 24 = 2
    // 一栋住宅仅提供 7 名小学学历富余人才 -> 只够第一栋(id=26)升 2★，扣完后 id=50 人才不够不能升！
    const res: SyncBuilding = {
      id: 100,
      type: 'residential',
      anchorX: 16,
      anchorY: 18,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 7, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
    upsertBuilding(state, f1);
    upsertBuilding(state, f2);
    upsertBuilding(state, res);
    recomputeUtilities(state);
    state.localMarketSnapshot.buildingEffectiveStarBps.set(26, 10_000);
    state.localMarketSnapshot.buildingEffectiveStarBps.set(50, 10_000);

    const simNowMs = 2_000_000;
    state.simTime = 2_000; // > 1 游戏日 (1_440 秒)
    const eval1 = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 4,
      hourSlot: 2,
      simNowMs,
    });
    expect(eval1.upgradedStarIds).toEqual([26]);
    expect(state.buildings.get(26)?.stars).toBe(2);
    expect(state.buildings.get(26)?.status).toBe('rebuilding');
    expect(state.buildings.get(50)?.stars).toBe(1);

    // 高税连续 3 日触发降星
    mustBuilding(state, 26).status = 'active';
    mustRuntime(state, 26).starsSince = 0;
    state.taxByClass.industrial = 'high';
    state.taxHighDays.industrial = 3;
    state.simTime = 4_000;
    const evalHighTax = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 4,
      hourSlot: 2,
      simNowMs: simNowMs + 2_000_000,
    });
    expect(evalHighTax.downgradedStarIds).toContain(26);
    expect(state.buildings.get(26)?.stars).toBe(1);

    // 商场升星检查高一档剩余消费 >= 15%，连续 3 日低售出 (<20%) 降星
    const mall: SyncBuilding = {
      id: 74, // 74 % 24 = 2
      type: 'commercial',
      anchorX: 26,
      anchorY: 18,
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
      jobsByStars: [12, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
    upsertBuilding(state, mall);
    recomputeUtilities(state);
    mustBuilding(state, 100).residentsByEdu = [0, 30, 0, 0];
    state.localMarketSnapshot.buildingEffectiveStarBps.set(74, 10_000);
    state.localMarketSnapshot.mallSurplusByStarBps = [0, 1_000, 0, 0]; // 仅 10% < 15%
    state.simTime = 6_000;
    const mallNoUp = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 4,
      hourSlot: 2,
      simNowMs: simNowMs + 4_000_000,
    });
    expect(mallNoUp.upgradedStarIds).not.toContain(74);

    state.localMarketSnapshot.mallSurplusByStarBps = [0, 2_000, 0, 0]; // 20% >= 15%
    state.simTime = 8_000;
    const mallUp = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 4,
      hourSlot: 2,
      simNowMs: simNowMs + 6_000_000,
    });
    expect(mallUp.upgradedStarIds).toContain(74);
    expect(state.buildings.get(74)?.stars).toBe(2);

    // 商场低售出连续 3 日触发降星
    mustBuilding(state, 74).status = 'active';
    const rt74 = mustRuntime(state, 74);
    rt74.starsSince = 0;
    rt74.lowPerfDays = packLowPerfDays(0, 2);
    state.localMarketSnapshot.buildingEffectiveStarBps.set(74, 2_000); // 2★ 售出率 10% < 20%
    state.simTime = 10_000;
    const mallDown = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 4,
      hourSlot: 2,
      simNowMs: simNowMs + 8_000_000,
    });
    expect(mallDown.downgradedStarIds).toContain(74);
    expect(state.buildings.get(74)?.stars).toBe(1);
  });

  it('拆位 lowPerfDays 互不误降，时间基准统一为 state.simTime，排除高架格与 vacating 住宅就业扣减', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 8, money: 50_000_000, simTime: 0 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 20),
    });
    // 高架高速铺在 (10..15, 18) 上，禁止长楼
    addRoadSegment(state, {
      id: 2,
      grade: 'highway',
      elevated: true,
      tiles: makeRoadTiles(10, 18, 6),
    });
    upsertFacility(state, makePlant(3, 'waterPlant', 10, 21, 2));
    upsertFacility(state, makePlant(4, 'solarPowerPlant', 13, 21, 2));
    rebuildRoadGridAndGraph(state);

    // 划在 y=18..19 的住宅区仅 y=19 空出，y=18 被高架占住
    state.zoneGrid.fill(1, tileIndexOf(10, 18), tileIndexOf(16, 18));
    state.zoneGrid.fill(1, tileIndexOf(10, 19), tileIndexOf(16, 19));
    state.zonePatches = [
      { start: tileIndexOf(10, 18), count: 6, zone: 'residential', densityCap: 'low' },
      { start: tileIndexOf(10, 19), count: 6, zone: 'residential', densityCap: 'low' },
    ];
    recomputeUtilities(state);
    recomputeEnvironmentField(state, terrain);
    state.demandBars = [9_000, 0, 0, 0];
    const unixNowMs = 1_700_000_000_000;
    const g = stepBuildingGrowth(state, {
      terrain,
      cityLevel: 8,
      climate: 'temperate',
      simNowMs: unixNowMs,
      citySeed: 99,
    });
    // 所有新长出的楼绝不能落到高架格 y=18 上，且 starsSince 使用 state.simTime=0 而非 Unix 纪元秒
    for (const id of g.createdBuildingIds) {
      const b = mustBuilding(state, id);
      expect(b.anchorY).toBeGreaterThan(18);
      expect(b.statusSince).toBe(unixNowMs);
      expect(mustRuntime(state, id).starsSince).toBe(0);
    }

    // Item 10：4★ 中密商场 18% 售出（effStarBps=7200 >= 5000，售出率<20%）连 3 日只降星不降密
    const mall4: SyncBuilding = {
      id: 48, // 48 % 24 = 0
      type: 'commercial',
      anchorX: 20,
      anchorY: 18,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'hospitality',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'medium',
      stars: 4,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [4, 6, 6, 8],
      status: 'active',
      statusSince: unixNowMs,
    };
    // 1★ 中密商场 30% 售出（effStarBps=3000 < 5000，售出率>=20%）连 3 日只降密不计商场低售出天数
    const mall1: SyncBuilding = {
      ...mall4,
      id: 72, // 72 % 24 = 0
      anchorX: 23,
      stars: 1,
      jobsByStars: [24, 0, 0, 0],
    };
    upsertBuilding(state, mall4);
    upsertBuilding(state, mall1);
    for (const id of [48, 72]) {
      const b = mustBuilding(state, id);
      const idx = tileIndexOf(b.anchorX, b.anchorY);
      for (let dy = 0; dy < b.depth; dy++) {
        for (let dx = 0; dx < b.width; dx++) {
          state.densityGrid[tileIndexOf(b.anchorX + dx, b.anchorY + dy)] = 1; // medium
        }
      }
      state.waterMask[idx] = 1;
      state.powerMask[idx] = 1;
      ensureBuildingRuntime(state, b, 0);
    }
    state.localMarketSnapshot.buildingEffectiveStarBps.set(48, 7_200);
    state.localMarketSnapshot.buildingEffectiveStarBps.set(72, 3_000);

    // Item 11：未满 1 游戏日（simTime=1_000 < 1_440）即使 Unix simNowMs 很大也不触发变化，但累加低表现天数
    state.simTime = 1_000;
    const beforeHold = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 8,
      hourSlot: 0,
      simNowMs: unixNowMs + 60_000,
    });
    expect(beforeHold.downgradedStarIds).toEqual([]);
    expect(beforeHold.downgradedDensityIds).toEqual([]);
    expect(getMallLowSaleDays(mustRuntime(state, 48).lowPerfDays)).toBe(1);
    expect(getLowEffectiveStarDays(mustRuntime(state, 48).lowPerfDays)).toBe(0);
    expect(getMallLowSaleDays(mustRuntime(state, 72).lowPerfDays)).toBe(0);
    expect(getLowEffectiveStarDays(mustRuntime(state, 72).lowPerfDays)).toBe(1);

    // 再过 2 日（总 3 日且 simTime >= 1_440）：48 只降星不降密，72 只降密不降星
    state.simTime = 2_000;
    stepDailyBuildingEvaluation(state, { terrain, cityLevel: 8, hourSlot: 0, simNowMs: unixNowMs });
    state.simTime = 4_000;
    const day3 = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 8,
      hourSlot: 0,
      simNowMs: unixNowMs,
    });
    expect(day3.downgradedStarIds).toEqual([48]);
    expect(day3.downgradedDensityIds).toEqual([72]);
    expect(mustBuilding(state, 48).density).toBe('medium');
    expect(mustBuilding(state, 48).stars).toBe(3);
    expect(mustBuilding(state, 72).density).toBe('low');
    expect(mustBuilding(state, 72).stars).toBe(1);
    expect(mustRuntime(state, 48).starsSince).toBe(4_000);

    // Item 13：vacating 住宅的就业行不扣减其他活跃住宅的富余人才池
    const activeHouse: SyncBuilding = {
      id: 96,
      type: 'residential',
      anchorX: 10,
      anchorY: 16,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 6, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
    const vacatingHouse: SyncBuilding = { ...activeHouse, id: 97, anchorX: 13, status: 'vacating' };
    const factory: SyncBuilding = {
      id: 120, // 120 % 24 = 0
      type: 'industrial',
      anchorX: 16,
      anchorY: 16,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'consumerGood',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [12, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
    upsertBuilding(state, activeHouse);
    upsertBuilding(state, vacatingHouse);
    upsertBuilding(state, factory);
    ensureBuildingRuntime(state, factory, 0);
    const fIdx = tileIndexOf(16, 16);
    state.waterMask[fIdx] = 1;
    state.powerMask[fIdx] = 1;
    state.localMarketSnapshot.buildingEffectiveStarBps.set(120, 10_000);
    // vacating 住宅的 6 名小学居民在 2★ 厂工作 -> 不应扣减 activeHouse 的 6 名富余小学人才
    state.jobAssignments = [
      {
        residentialId: 97,
        employerId: 48,
        edu: 1,
        count: 6,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];
    state.simTime = 6_000;
    const poolEval = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 8,
      hourSlot: 0,
      simNowMs: unixNowMs,
    });
    expect(poolEval.upgradedStarIds).toContain(120);
  });
});
