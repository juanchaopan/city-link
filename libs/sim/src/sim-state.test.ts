import { describe, expect, it } from 'vitest';
import {
  addRoadSegment,
  allocateObjectId,
  applyClearedForestRuns,
  CLEARED_FOREST_BITS_BYTES,
  clearIntersectionOverride,
  createCitySimState,
  exportClearedForestRuns,
  findConstructionByObjectId,
  getIntersectionOverride,
  getRoadSegment,
  isForestCleared,
  listRoadSegments,
  markSeenNewTag,
  MAX_INTERSECTIONS,
  MAX_ROAD_SEGMENTS,
  MAX_ROAD_TILE_POOL,
  removeBuilding,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  setForestCleared,
  setIntersectionOverride,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  updateRoadSegment,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';

describe('sim-state', () => {
  it('初始化定长列式存储、衍生网格尺寸与单调对象 ID 分配器', () => {
    const state = createCitySimState({ money: 2_000_000, level: 3, xp: 500 });

    expect(state.roads.capacity).toBe(MAX_ROAD_SEGMENTS);
    expect(state.roads.id.length).toBe(MAX_ROAD_SEGMENTS);
    expect(state.intersections.capacity).toBe(MAX_INTERSECTIONS);
    expect(state.groundRoadGrid.length).toBe(SIM_TILE_COUNT);
    expect(state.elevatedRoadGrid.length).toBe(SIM_TILE_COUNT);
    expect(state.railGrid.length).toBe(SIM_TILE_COUNT);
    expect(state.intersectionGrid.length).toBe(SIM_TILE_COUNT);
    expect(state.buildingGrid.length).toBe(SIM_TILE_COUNT);
    expect(state.facilityGrid.length).toBe(SIM_TILE_COUNT);
    expect(state.clearedForestBits.length).toBe(CLEARED_FOREST_BITS_BYTES);
    expect(state.level).toBe(3);
    expect(state.xp).toBe(500);

    expect(allocateObjectId(state)).toBe(1);
    expect(allocateObjectId(state)).toBe(2);
    expect(state.nextObjectId).toBe(3);
  });

  it('道路段增改删（含 O(1) 交换删除）保持槽位映射与排序导出一致', () => {
    const state = createCitySimState();
    const id1 = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [10, 11, 12],
    });
    const id2 = addRoadSegment(state, {
      grade: 'four_lane',
      elevated: false,
      tiles: [20, 21],
    });
    const id3 = addRoadSegment(state, {
      grade: 'highway',
      elevated: true,
      tiles: [30, 31, 32, 33],
      status: 'constructing',
    });

    expect(state.roads.count).toBe(3);
    expect(state.roadGraphDirty).toBe(true);
    expect(getRoadSegment(state, id3)).toEqual({
      id: id3,
      grade: 'highway',
      elevated: true,
      status: 'constructing',
      tiles: [30, 31, 32, 33],
      length: 4,
    });

    // 更新路段 2 的等级与状态
    expect(
      updateRoadSegment(state, id2, { grade: 'highway', elevated: false, status: 'upgrading' }),
    ).toBe(true);
    expect(getRoadSegment(state, id2)?.grade).toBe('highway');
    expect(getRoadSegment(state, id2)?.status).toBe('upgrading');

    // 删除首槽位 id1，尾槽位 id3 被换入槽位 0，导出仍按 ID 升序
    expect(removeRoadSegment(state, id1)).toBe(true);
    expect(removeRoadSegment(state, id1)).toBe(false);
    expect(state.roads.count).toBe(2);
    expect(getRoadSegment(state, id1)).toBeUndefined();
    expect(getRoadSegment(state, id3)?.tiles).toEqual([30, 31, 32, 33]);
    expect(listRoadSegments(state).map((r) => r.id)).toEqual([id2, id3]);
  });

  it('道路格池溢出时原地紧缩复用且不丢失存活路段', () => {
    const state = createCitySimState();
    const tiles = Array.from({ length: 1_000 }, (_, i) => i);
    const keepId = addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: [500, 501] });

    // 反复增删超过 MAX_ROAD_TILE_POOL 触发原地紧缩
    const iterations = Math.trunc(MAX_ROAD_TILE_POOL / tiles.length) + 5;
    for (let i = 0; i < iterations; i++) {
      const tmpId = addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles });
      removeRoadSegment(state, tmpId);
    }

    expect(state.roads.count).toBe(1);
    expect(state.roads.tilePoolUsed).toBeLessThan(MAX_ROAD_TILE_POOL);
    expect(getRoadSegment(state, keepId)?.tiles).toEqual([500, 501]);
  });

  it('建筑、设施、铁路与工程 CRUD 正确维护派生格层和关联查询', () => {
    const state = createCitySimState();
    upsertRailSegment(state, { id: 50, tiles: [100, 101], length: 2 });
    expect(state.railGrid[100]).toBe(50);
    expect(state.railGrid[101]).toBe(50);

    upsertBuilding(state, {
      id: 60,
      type: 'residential',
      anchorX: 4,
      anchorY: 5,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'res_low',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [8, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 1_000,
    });
    expect(state.buildingGrid[5 * SIM_MAP_SIZE + 4]).toBe(60);
    expect(state.buildingGrid[6 * SIM_MAP_SIZE + 5]).toBe(60);

    state.roadGraphDirty = false;
    upsertFacility(state, {
      id: 70,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 30_000,
    });
    expect(state.facilityGrid[10 * SIM_MAP_SIZE + 10]).toBe(70);
    expect(state.roadGraphDirty).toBe(true);

    upsertConstruction(state, {
      id: 80,
      objectId: 70,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 60_000,
      startedAt: 0,
      finishAt: 30_000,
      undoUntil: 10_000,
    });
    expect(findConstructionByObjectId(state, 70)?.id).toBe(80);
    expect(state.nextObjectId).toBe(81);

    expect(removeConstruction(state, 80)).toBe(true);
    expect(removeFacility(state, 70)).toBe(true);
    expect(state.facilityGrid[10 * SIM_MAP_SIZE + 10]).toBe(0);
    expect(removeBuilding(state, 60)).toBe(true);
    expect(state.buildingGrid[5 * SIM_MAP_SIZE + 4]).toBe(0);
    state.envDynamicDirty = false;
    expect(removeRailSegment(state, 50)).toBe(true);
    expect(state.railGrid[100]).toBe(0);
    expect(state.envDynamicDirty).toBe(true);
    state.envDynamicDirty = false;
    upsertRailSegment(state, { id: 51, tiles: [101, 102], length: 2 });
    expect(state.envDynamicDirty).toBe(true);
  });

  it('已清森林位图读写、RLE 往返（含整图 65536 格拆段）与路口覆写、seenNewTags 准确工作', () => {
    const state = createCitySimState();
    expect(setForestCleared(state, 0)).toBe(true);
    expect(setForestCleared(state, 0)).toBe(false);
    expect(setForestCleared(state, 1)).toBe(true);
    expect(setForestCleared(state, 2)).toBe(true);
    expect(setForestCleared(state, 100)).toBe(true);
    expect(setForestCleared(state, 1, false)).toBe(true);

    expect(isForestCleared(state, 0)).toBe(true);
    expect(isForestCleared(state, 1)).toBe(false);
    expect(isForestCleared(state, 2)).toBe(true);
    expect(state.clearedForestTiles).toBe(3);

    const runs = exportClearedForestRuns(state.clearedForestBits);
    expect(runs).toEqual([
      { start: 0, count: 1 },
      { start: 2, count: 1 },
      { start: 100, count: 1 },
    ]);

    const other = createCitySimState();
    expect(applyClearedForestRuns(other, runs)).toBe(3);
    expect(other.clearedForestBits).toEqual(state.clearedForestBits);

    // 整图 65,536 格全部清除时自动拆分为 u16 上限 65535 + 1
    other.clearedForestBits.fill(0xff);
    expect(exportClearedForestRuns(other.clearedForestBits)).toEqual([
      { start: 0, count: 65_535 },
      { start: 65_535, count: 1 },
    ]);

    setIntersectionOverride(state, 512, 'roundabout');
    expect(getIntersectionOverride(state, 512)).toBe('roundabout');
    expect(clearIntersectionOverride(state, 512)).toBe(true);
    expect(getIntersectionOverride(state, 512)).toBeUndefined();

    expect(markSeenNewTag(state, 'four_lane')).toBe(true);
    expect(markSeenNewTag(state, 'four_lane')).toBe(false);
  });
});
