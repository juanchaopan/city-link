import type { SyncBuilding } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { commitRailPlan, commitRailStation } from './rail-actions';
import { collectDemolishingRailIds, findRailComponentAtTile, getRailNetwork } from './rail-network';
import { previewRailPlan } from './rail-planner';
import { previewRailStation } from './rail-station-planner';
import { cancelConstruction, commitDemolish, commitRoadPlan, undoLastAction } from './road-actions';
import { previewDemolish, previewRoadPlan } from './road-planner';
import { SimScheduler } from './scheduler';
import { isFacilityConnectedToRoad } from './sim-helpers';
import {
  addRoadSegment,
  completeRailSegment,
  createCitySimState,
  isForestCleared,
  listRailSegments,
  listRoadSegments,
  removeRailSegment,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertRailSegment,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { encodeTerrainSurfaceByte, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

const VERTEX_ROW = SIM_MAP_SIZE + 1;
const TRACK = BALANCE_CONFIG_V1.money.transportInfra.railTrack;
const NOW = 1_000_000;
const UNDO_MS = BALANCE_CONFIG_V1.time.operation.undoWindowSec * 1_000;

type Point = readonly [number, number];

function makeTerrain(): SimTerrainView {
  return {
    size: SIM_MAP_SIZE,
    heights: new Uint8Array(VERTEX_ROW * VERTEX_ROW).fill(1),
    surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE).fill(TERRAIN_SURFACE.LAND),
  };
}

/** 从第 `x` 列开始往东抬高一级，`x` 列成为东西向的坡。 */
function raiseEastOf(terrain: SimTerrainView, x: number): void {
  terrain.heights.forEach((_, i) => {
    if (i % VERTEX_ROW > x) terrain.heights[i] = 2;
  });
}

function setSurface(terrain: SimTerrainView, points: readonly Point[], value: number): void {
  for (const [x, y] of points) terrain.surface[tileIndexOf(x, y)] = value;
}

function makeState(money = 100_000_000): CitySimState {
  return createCitySimState({ level: 7, money });
}

/** 起点到终点的直线（横、竖或 45 度）。 */
function line([x0, y0]: Point, [x1, y1]: Point): number[] {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  return Array.from({ length: steps + 1 }, (_, i) =>
    tileIndexOf(x0 + Math.sign(x1 - x0) * i, y0 + Math.sign(y1 - y0) * i),
  );
}

function planRail(state: CitySimState, terrain: SimTerrainView, from: Point, to: Point) {
  return previewRailPlan(state, terrain, { segments: [line(from, to)] });
}

function addRail(state: CitySimState, id: number, from: Point, to: Point): void {
  const tiles = line(from, to);
  upsertRailSegment(state, { id, tiles, length: tiles.length });
}

function addRoad(
  state: CitySimState,
  grade: 'two_lane' | 'four_lane' | 'highway',
  from: Point,
  to: Point,
  elevated = false,
): number {
  return addRoadSegment(state, { grade, elevated, tiles: line(from, to), status: 'active' });
}

function makeBuilding(id: number, anchorX: number, anchorY: number): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 1,
    depth: 1,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [7, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function expectOk<T extends { readonly ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

function railTileSets(state: CitySimState): number[][] {
  return listRailSegments(state).map((rail) => [...rail.tiles]);
}

describe('铺轨预览', () => {
  it('平地按单价计费，工期按每 8 格 1 分钟，新铺格数计入维护费', () => {
    const preview = planRail(makeState(), makeTerrain(), [10, 10], [25, 10]);
    expect(preview).toMatchObject({
      valid: true,
      totalCost: 16 * TRACK.buildCost,
      dailyMaintenanceDelta: 16 * TRACK.dailyMaintenance,
      durationSec: 120,
      errorCodes: [],
    });
    expect(preview.runs).toHaveLength(1);
  });

  it('坡按 1.5 倍、过河的桥按 2.5 倍，坡上不能转向', () => {
    const terrain = makeTerrain();
    raiseEastOf(terrain, 14);
    const river: Point[] = [
      [20, 10],
      [20, 11],
    ];
    setSurface(terrain, river, TERRAIN_SURFACE.RIVER);
    const preview = planRail(makeState(), terrain, [10, 10], [22, 10]);
    expect(preview.errorCodes).toEqual([]);
    expect(preview.tiles[4]).toMatchObject({ terrainKind: 'slope', tileCost: 33_000 });
    expect(preview.tiles[10]).toMatchObject({ terrainKind: 'bridge', tileCost: 55_000 });
    expect(preview.totalCost).toBe(11 * TRACK.buildCost + 33_000 + 55_000);

    const turn = previewRailPlan(makeState(), terrain, {
      segments: [line([12, 10], [14, 10]), line([14, 10], [14, 13])],
    });
    expect(turn.errorCodes).toContain('TURN_ON_SLOPE');
  });

  it('3 级解锁，画到地图最外一圈、只点一格都不能修', () => {
    const terrain = makeTerrain();
    const locked = createCitySimState({ level: 2, money: 1_000_000_000 });
    expect(planRail(locked, terrain, [10, 10], [14, 10]).errorCodes).toEqual(['LEVEL_LOCKED']);
    const atEdge = ['RAIL_AT_MAP_EDGE'];
    expect(planRail(makeState(), terrain, [0, 10], [4, 10]).errorCodes).toEqual(atEdge);
    expect(planRail(makeState(), terrain, [250, 10], [255, 10]).errorCodes).toEqual(atEdge);
    expect(planRail(makeState(), terrain, [1, 10], [254, 10]).valid).toBe(true);
    expect(planRail(makeState(), terrain, [9, 9], [9, 9]).errorCodes).toEqual(['RAIL_TOO_SHORT']);
  });

  it('已有铁轨的部分不重复建造，两头接出去各成一段', () => {
    const state = makeState();
    addRail(state, 1, [14, 10], [18, 10]);
    const preview = planRail(state, makeTerrain(), [10, 10], [22, 10]);
    expect(preview.valid).toBe(true);
    expect(preview.runs.map((run) => run.tiles)).toEqual([
      line([10, 10], [14, 10]),
      line([18, 10], [22, 10]),
    ]);
    expect(preview.totalCost).toBe(8 * TRACK.buildCost);
    expect(preview.junctionTiles).toEqual([tileIndexOf(14, 10), tileIndexOf(18, 10)]);
    expect(planRail(state, makeTerrain(), [14, 10], [18, 10]).errorCodes).toEqual(['NO_CHANGES']);
  });

  it('交汇点要在平地上，直着接长不受限制', () => {
    const terrain = makeTerrain();
    raiseEastOf(terrain, 14);
    const state = makeState();
    addRail(state, 1, [10, 10], [14, 10]);
    expect(planRail(state, terrain, [14, 10], [18, 10]).errorCodes).toEqual([]);
    expect(planRail(state, terrain, [14, 10], [14, 14]).errorCodes).toContain('JUNCTION_NOT_FLAT');
    expect(planRail(state, terrain, [12, 10], [12, 14]).errorCodes).toEqual([]);
  });
});

describe('铁轨穿过道路', () => {
  it('直着穿过两车道、四车道成为平交道口，按平地价', () => {
    for (const grade of ['two_lane', 'four_lane'] as const) {
      const state = makeState();
      addRoad(state, grade, [12, 5], [12, 15]);
      const preview = planRail(state, makeTerrain(), [10, 10], [14, 10]);
      expect(preview.errorCodes).toEqual([]);
      expect(preview.levelCrossingTiles).toEqual([tileIndexOf(12, 10)]);
      expect(preview.totalCost).toBe(5 * TRACK.buildCost);
    }
  });

  it('坡上也能穿，道口那一格按坡的造价；斜着穿也行', () => {
    const terrain = makeTerrain();
    raiseEastOf(terrain, 12);
    const state = makeState();
    addRoad(state, 'two_lane', [12, 5], [12, 15]);
    const onSlope = planRail(state, terrain, [10, 10], [14, 10]);
    expect(onSlope.errorCodes).toEqual([]);
    expect(onSlope.levelCrossingTiles).toEqual([tileIndexOf(12, 10)]);
    expect(onSlope.tiles[2]).toMatchObject({ terrainKind: 'slope', tileCost: 33_000 });
    expect(onSlope.totalCost).toBe(4 * TRACK.buildCost + 33_000);

    const diagonal = planRail(state, makeTerrain(), [10, 8], [14, 12]);
    expect(diagonal.errorCodes).toEqual([]);
    expect(diagonal.levelCrossingTiles).toEqual([tileIndexOf(12, 10)]);
  });

  it('不能与路同向重叠，不能停在路上，不能落在路口、桥和水面上', () => {
    const state = makeState();
    addRoad(state, 'two_lane', [12, 5], [12, 15]);
    addRoad(state, 'two_lane', [8, 7], [16, 7]);
    const terrain = makeTerrain();
    const invalid = ['RAIL_CROSSING_INVALID'];
    expect(planRail(state, terrain, [12, 9], [12, 13]).errorCodes).toEqual(invalid);
    expect(planRail(state, terrain, [10, 10], [12, 10]).errorCodes).toEqual(invalid);
    expect(planRail(state, terrain, [10, 9], [14, 5]).errorCodes).toEqual(invalid);
    setSurface(terrain, [[12, 11]], TERRAIN_SURFACE.RIVER);
    expect(planRail(state, terrain, [10, 11], [14, 11]).errorCodes).toContain(
      'RAIL_CROSSING_INVALID',
    );
  });

  it('穿过地面高速架跨线桥，从高架下面直接穿过', () => {
    const state = makeState();
    addRoad(state, 'highway', [12, 5], [12, 15]);
    addRoad(state, 'highway', [14, 5], [14, 15], true);
    const preview = planRail(state, makeTerrain(), [10, 10], [16, 10]);
    expect(preview.errorCodes).toEqual([]);
    expect(preview.levelCrossingTiles).toEqual([]);
    expect(preview.tiles[2]).toMatchObject({ terrainKind: 'overpass', tileCost: 55_000 });
    expect(preview.tiles[4]).toMatchObject({ terrainKind: 'flat', tileCost: TRACK.buildCost });
  });

  it('和地面高速两条斜线在四格中间交叉时架一格跨线桥', () => {
    const state = makeState();
    addRoad(state, 'highway', [10, 11], [15, 6]);
    const preview = planRail(state, makeTerrain(), [10, 6], [15, 11]);
    expect(preview.errorCodes).toEqual([]);
    expect(preview.tiles.filter((tile) => tile.isOverpass)).toHaveLength(1);
    expect(preview.totalCost).toBe(5 * TRACK.buildCost + 55_000);
  });
});

describe('新画的路穿过铁轨', () => {
  function railState(): CitySimState {
    const state = makeState();
    addRail(state, 1, [5, 10], [30, 10]);
    return state;
  }
  const plan = (
    state: CitySimState,
    from: Point,
    to: Point,
    extra: { grade: 'two_lane' | 'four_lane' | 'highway'; elevated?: boolean } = {
      grade: 'two_lane',
    },
  ) => previewRoadPlan(state, makeTerrain(), { ...extra, segments: [line(from, to)] });

  it('直着穿过成为道口按平地价，重叠、停在铁轨上、路口落在铁轨上都不行', () => {
    const crossing = plan(railState(), [12, 8], [12, 12]);
    expect(crossing.errorCodes).toEqual([]);
    expect(new Set(crossing.tiles.map((tile) => tile.tileCost)).size).toBe(1);

    expect(plan(railState(), [12, 10], [16, 10]).errorCodes).toContain('RAIL_CROSSING_INVALID');
    expect(plan(railState(), [12, 8], [12, 10]).errorCodes).toContain('RAIL_CROSSING_INVALID');

    const state = railState();
    addRoad(state, 'two_lane', [12, 8], [12, 12]);
    expect(plan(state, [10, 8], [14, 12]).errorCodes).toContain('RAIL_CROSSING_INVALID');
  });

  it('地面高速架跨线桥，高架高速不受影响', () => {
    const ground = plan(railState(), [12, 8], [12, 12], { grade: 'highway' });
    expect(ground.errorCodes).toEqual([]);
    expect(ground.tiles.map((tile) => tile.isOverpass)).toEqual([false, false, true, false, false]);
    expect(plan(railState(), [12, 10], [16, 10], { grade: 'highway' }).errorCodes).toContain(
      'RAIL_CROSSING_INVALID',
    );
    const elevated = plan(railState(), [12, 10], [16, 10], { grade: 'highway', elevated: true });
    expect(elevated.errorCodes).toEqual([]);
    expect(elevated.tiles.some((tile) => tile.isOverpass)).toBe(false);
  });

  it('匝道占地压到铁轨时放不下', () => {
    const state = makeState();
    addRoad(state, 'highway', [60, 40], [60, 80]);
    const free = plan(state, [64, 60], [61, 60]);
    expect(free.ramps).toMatchObject([
      { status: 'valid', anchorX: 60, anchorY: 60, width: 2, depth: 2 },
    ]);
    addRail(state, 900, [60, 61], [61, 61]);
    expect(plan(state, [64, 60], [61, 60]).ramps).toMatchObject([{ status: 'invalid' }]);
  });

  it('有道口的路可以升级，铁轨不变', () => {
    const state = railState();
    addRoad(state, 'two_lane', [15, 5], [15, 15]);
    const upgrade = plan(state, [15, 5], [15, 15], { grade: 'four_lane' });
    expect(upgrade.errorCodes).toEqual([]);
    expectOk(commitRoadPlan(state, makeTerrain(), upgrade, NOW));
    expect(listRoadSegments(state)).toHaveLength(1);
    expect(railTileSets(state)).toEqual([line([5, 10], [30, 10])]);
  });
});

describe('铺轨落盘、撤销、取消和完工', () => {
  function forestTerrain(): SimTerrainView {
    const terrain = makeTerrain();
    const forest: Point[] = [
      [11, 10],
      [12, 10],
    ];
    setSurface(terrain, forest, encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, 0));
    return terrain;
  }

  it('在建铁轨不通车，完工后才进铁路网，并报告完工', () => {
    const state = makeState();
    const terrain = makeTerrain();
    const preview = planRail(state, terrain, [10, 10], [14, 10]);
    const before = state.money;
    const result = expectOk(commitRailPlan(state, terrain, preview, NOW));
    const railId = result.createdRailIds[0] ?? 0;
    expect(before - state.money).toBe(preview.totalCost);
    expect(result.syncDelta.railsUpsert).toEqual([
      { id: railId, tiles: line([10, 10], [14, 10]), length: 5 },
    ]);
    expect([...state.pendingRails.keys()]).toEqual([railId]);
    expect(getRailNetwork(state).components).toEqual([]);

    const scheduler = new SimScheduler({ nowMs: () => 0 });
    scheduler.tick(state, NOW + 59_999);
    expect([...state.pendingRails.keys()]).toEqual([railId]);
    const { events } = scheduler.tick(state, NOW + 60_000);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'construction_completed', objectId: railId }),
    );
    expect(state.pendingRails.size).toBe(0);
    expect(getRailNetwork(state).components).toEqual([{ id: railId, railIds: [railId] }]);
    expect(state.constructions.size).toBe(0);
  });

  it('10 秒内撤销全额退款，恢复森林和被征收的楼', () => {
    const state = makeState();
    const terrain = forestTerrain();
    upsertBuilding(state, makeBuilding(500, 13, 10));
    const before = state.money;
    const preview = planRail(state, terrain, [10, 10], [14, 10]);
    expect(preview).toMatchObject({
      expropriatedBuildingIds: [500],
      expropriatedPopulation: 7,
      forestCost: 2 * BALANCE_CONFIG_V1.money.clearForestPerTile,
      durationSec: BALANCE_CONFIG_V1.time.constructionSec.expropriateOrDisconnectVacate,
    });
    const { undoRecord } = expectOk(commitRailPlan(state, terrain, preview, NOW));
    expect(state.buildings.get(500)?.status).toBe('vacating');
    expect(isForestCleared(state, tileIndexOf(11, 10))).toBe(true);

    expect(undoLastAction(state, undoRecord, NOW + UNDO_MS + 1)).toMatchObject({ ok: false });
    const undone = expectOk(undoLastAction(state, undoRecord, NOW + UNDO_MS));
    expect(undone.syncDelta.railsRemove).toEqual(undoRecord.railSnapshots.map(({ id }) => id));
    expect(state.money).toBe(before);
    expect(state.buildings.get(500)?.status).toBe('active');
    expect(isForestCleared(state, tileIndexOf(11, 10))).toBe(false);
    expect(listRailSegments(state)).toEqual([]);
    expect(state.railGrid.every((id) => id === 0)).toBe(true);
  });

  it('过了 10 秒取消按剩余工期比例退款，铁轨移除', () => {
    const state = makeState();
    const terrain = makeTerrain();
    const preview = planRail(state, terrain, [10, 10], [14, 10]);
    const result = expectOk(commitRailPlan(state, terrain, preview, NOW));
    const cancelled = expectOk(
      cancelConstruction(state, result.createdConstructionIds[0] ?? 0, NOW + 45_000),
    );
    expect(cancelled.refunded).toBe(Math.trunc(preview.totalCost / 4));
    expect(cancelled.syncDelta.railsRemove).toEqual(result.createdRailIds);
    expect(listRailSegments(state)).toEqual([]);
  });

  it('退到清林费时恢复森林，但压着别的铁轨的格子不恢复', () => {
    const state = makeState();
    const terrain = forestTerrain();
    const preview = planRail(state, terrain, [10, 10], [14, 10]);
    const result = expectOk(commitRailPlan(state, terrain, preview, NOW));
    addRail(state, 900, [11, 8], [11, 12]);
    expectOk(cancelConstruction(state, result.createdConstructionIds[0] ?? 0, NOW + 1));
    expect(isForestCleared(state, tileIndexOf(11, 10))).toBe(true);
    expect(isForestCleared(state, tileIndexOf(12, 10))).toBe(false);
  });

  it('钱不够或预览无效时不改动城市', () => {
    const state = makeState(100);
    const terrain = makeTerrain();
    const preview = planRail(state, terrain, [10, 10], [14, 10]);
    expect(preview).toMatchObject({ valid: true, canConfirm: false });
    expect(commitRailPlan(state, terrain, preview, NOW)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      shortfall: preview.totalCost - 100,
    });
    const invalid = planRail(state, terrain, [0, 10], [4, 10]);
    expect(commitRailPlan(state, terrain, invalid, NOW)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_PLAN',
      planErrorCodes: ['RAIL_AT_MAP_EDGE'],
    });
    expect(state.money).toBe(100);
    expect(listRailSegments(state)).toEqual([]);
  });
});

describe('铁路网连通', () => {
  it('共格或斜线交叉的铁轨连成一片，挨着但不相接的不算', () => {
    const state = makeState();
    addRail(state, 1, [10, 10], [20, 10]);
    addRail(state, 2, [15, 10], [15, 20]);
    addRail(state, 3, [10, 11], [14, 11]);
    addRail(state, 4, [40, 40], [45, 45]);
    addRail(state, 5, [40, 45], [45, 40]);
    expect(getRailNetwork(state).components).toEqual([
      { id: 1, railIds: [1, 2] },
      { id: 3, railIds: [3] },
      { id: 4, railIds: [4, 5] },
    ]);
    expect(findRailComponentAtTile(state, tileIndexOf(15, 18))).toBe(1);
    expect(findRailComponentAtTile(state, tileIndexOf(16, 18))).toBeUndefined();
  });

  it('铁轨变化后重新分片，没有变化时复用结果', () => {
    const state = makeState();
    addRail(state, 1, [10, 10], [14, 10]);
    addRail(state, 2, [14, 10], [18, 10]);
    addRail(state, 3, [18, 10], [22, 10]);
    const first = getRailNetwork(state);
    expect(getRailNetwork(state)).toBe(first);
    expect(first.components).toHaveLength(1);
    removeRailSegment(state, 2);
    expect(getRailNetwork(state).components.map(({ id }) => id)).toEqual([1, 3]);
  });

  it('移除一段后共用的格子仍归另一段，在建的铁轨完工后换到通车集合', () => {
    const state = makeState();
    const shared = tileIndexOf(14, 10);
    addRail(state, 1, [10, 10], [14, 10]);
    const tiles = line([14, 10], [14, 14]);
    upsertRailSegment(state, { id: 2, tiles, length: tiles.length }, true);
    expect(state.railGrid[shared]).toBe(2);
    expect(completeRailSegment(state, 2)).toBe(true);
    expect(completeRailSegment(state, 2)).toBe(false);
    expect([...state.rails.keys()]).toEqual([1, 2]);
    removeRailSegment(state, 2);
    expect(state.railGrid[shared]).toBe(1);
  });
});

describe('拆铁轨', () => {
  /** 一条横线被两条竖线分成三段。 */
  function gridState(): CitySimState {
    const state = makeState();
    addRail(state, 1, [10, 10], [30, 10]);
    addRail(state, 2, [16, 10], [16, 20]);
    addRail(state, 3, [24, 10], [24, 20]);
    return state;
  }
  const middle = { tiles: [tileIndexOf(20, 10)] };

  it('只选中两个交汇点之间的一段，点交汇点本身不选', () => {
    const state = gridState();
    const preview = previewDemolish(state, middle);
    expect(preview.railSections).toEqual([
      { railId: 1, startIndex: 6, endIndex: 14, tiles: line([16, 10], [24, 10]) },
    ]);
    expect(previewDemolish(state, { tiles: [tileIndexOf(16, 10)] }).valid).toBe(false);
  });

  it('拆中间一段后两头留下，10 秒内撤销恢复原样，过后正式移除', () => {
    const state = gridState();
    const original = railTileSets(state);
    const first = expectOk(commitDemolish(state, previewDemolish(state, middle), NOW));
    expect(first.syncDelta.railsRemove).toEqual([1]);
    expect(first.syncDelta.railsUpsert?.map((rail) => rail.tiles)).toEqual([
      line([10, 10], [16, 10]),
      line([16, 10], [24, 10]),
      line([24, 10], [30, 10]),
    ]);
    expect(getRailNetwork(state).components).toHaveLength(1);
    expect(previewDemolish(state, middle).valid).toBe(false);

    expectOk(undoLastAction(state, first.undoRecord, NOW + UNDO_MS));
    expect(railTileSets(state)).toEqual(original);
    expect(state.constructions.size).toBe(0);

    expectOk(commitDemolish(state, previewDemolish(state, middle), NOW));
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    scheduler.tick(state, NOW + UNDO_MS);
    expect(getRailNetwork(state).components).toHaveLength(1);
    scheduler.tick(state, NOW + UNDO_MS + 1);
    expect(getRailNetwork(state).components).toHaveLength(2);
    expect(state.railGrid[tileIndexOf(20, 10)]).toBe(0);
    expect(state.railGrid[tileIndexOf(16, 10)]).not.toBe(0);
  });

  it('留下的一截又被切开后，前一次拆除不能再撤销', () => {
    const state = makeState();
    addRail(state, 1, [10, 10], [40, 10]);
    addRail(state, 2, [16, 10], [16, 20]);
    addRail(state, 3, [24, 10], [24, 20]);
    addRail(state, 4, [32, 10], [32, 20]);
    const first = expectOk(commitDemolish(state, previewDemolish(state, middle), NOW));
    const next = previewDemolish(state, { tiles: [tileIndexOf(36, 10)] });
    const second = expectOk(commitDemolish(state, next, NOW + 1));
    expect(undoLastAction(state, first.undoRecord, NOW + 2)).toEqual({
      ok: false,
      errorCode: 'UNDO_NOT_APPLICABLE',
    });
    expectOk(undoLastAction(state, second.undoRecord, NOW + 2));
    expectOk(undoLastAction(state, first.undoRecord, NOW + 3));
    expect(state.rails.get(1)?.tiles).toEqual(line([10, 10], [40, 10]));
  });

  it('没有交汇点的整段直接拆，不切开，撤销记录里留着原样；道口上可以只拆铁轨', () => {
    const state = makeState();
    addRail(state, 1, [10, 10], [20, 10]);
    const roadId = addRoad(state, 'two_lane', [15, 5], [15, 15]);
    const crossing = tileIndexOf(15, 10);
    expect(previewDemolish(state, { tiles: [crossing] }).roadSegmentIds).toEqual([roadId]);
    const preview = previewDemolish(state, { railTiles: [crossing] });
    expect(preview.roadSegmentIds).toEqual([]);
    const { syncDelta, undoRecord } = expectOk(commitDemolish(state, preview, NOW));
    const rail = { id: 1, tiles: line([10, 10], [20, 10]), length: 11 };
    expect(syncDelta.railsRemove).toEqual([]);
    expect(undoRecord.railSnapshots).toEqual([{ id: 1, previous: rail }]);
    expect([...collectDemolishingRailIds(state)]).toEqual([1]);
    const undone = expectOk(undoLastAction(state, undoRecord, NOW + 1));
    expect(undone.syncDelta.railsUpsert).toEqual([rail]);
    expect(collectDemolishingRailIds(state).size).toBe(0);
    expect(listRailSegments(state)).toEqual([rail]);
  });

  it('拆除撤销窗口内的铁轨不能原地重铺', () => {
    const state = makeState();
    addRail(state, 1, [10, 10], [20, 10]);
    expectOk(commitDemolish(state, previewDemolish(state, middle), NOW));
    expect(planRail(state, makeTerrain(), [10, 10], [20, 10]).errorCodes).toEqual(['RAIL_BUSY']);
  });
});

describe('火车站', () => {
  function stationState(): CitySimState {
    const state = makeState();
    addRail(state, 1, [10, 10], [30, 10]);
    return state;
  }
  const at = (
    state: CitySimState,
    anchorX: number,
    anchorY: number,
    terrain = makeTerrain(),
    kind: 'rail_freight_station' | 'rail_passenger_station' = 'rail_freight_station',
  ) => previewRailStation(state, terrain, { kind, anchorX, anchorY });

  it('铁轨在两行里任一行都能放，竖线上自动竖放，货运客运各按自己的造价', () => {
    const state = stationState();
    addRail(state, 2, [50, 20], [50, 40]);
    const freight = BALANCE_CONFIG_V1.money.transportInfra.railFreightStation;
    expect(at(state, 14, 10)).toMatchObject({
      valid: true,
      rect: { anchorX: 14, anchorY: 10, width: 4, depth: 2 },
      trackTiles: line([14, 10], [17, 10]),
      totalCost: freight.buildCost,
      dailyMaintenance: freight.dailyMaintenance,
      durationSec: 600,
    });
    expect(at(state, 14, 9).trackTiles).toEqual(line([14, 10], [17, 10]));
    expect(at(state, 49, 25, makeTerrain(), 'rail_passenger_station')).toMatchObject({
      valid: true,
      rect: { width: 2, depth: 4 },
      trackTiles: line([50, 25], [50, 28]),
      totalCost: BALANCE_CONFIG_V1.money.transportInfra.railPassengerStation.buildCost,
    });
  });

  it('没有铁轨、铁轨不够长、斜轨、交汇点、道口、在建和拆除中的铁轨都不行', () => {
    const needsRail = ['NEEDS_STRAIGHT_RAIL'];
    const state = stationState();
    expect(at(state, 14, 12).errorCodes).toEqual(needsRail);
    expect(at(state, 28, 10).errorCodes).toEqual(needsRail);
    addRail(state, 2, [60, 60], [70, 70]);
    expect(at(state, 62, 62).errorCodes).toEqual(needsRail);

    addRail(state, 3, [16, 10], [16, 20]);
    expect(at(state, 14, 9).errorCodes).toEqual(needsRail);
    expect(at(state, 17, 9).valid).toBe(true);

    addRoad(state, 'two_lane', [24, 5], [24, 15]);
    expect(at(state, 22, 10).errorCodes).toEqual(['BLOCKED_BY_ROAD']);

    const pending = line([10, 100], [20, 100]);
    upsertRailSegment(state, { id: 9, tiles: pending, length: pending.length }, true);
    expect(at(state, 12, 100).errorCodes).toEqual(needsRail);
    completeRailSegment(state, 9);
    expect(at(state, 12, 100).valid).toBe(true);
    const demolish = previewDemolish(state, { railTiles: [tileIndexOf(12, 100)] });
    expectOk(commitDemolish(state, demolish, NOW));
    expect(at(state, 12, 100).errorCodes).toEqual(needsRail);
  });

  it('坡和水上不能放，不能超出地图，3 级解锁', () => {
    const terrain = makeTerrain();
    raiseEastOf(terrain, 15);
    expect(at(stationState(), 14, 10, terrain).errorCodes).toEqual(['TERRAIN_INVALID']);
    const river = makeTerrain();
    setSurface(river, [[15, 11]], TERRAIN_SURFACE.RIVER);
    expect(at(stationState(), 14, 10, river).terrainErrorCode).toBe('ON_WATER');
    expect(at(stationState(), 254, 10).errorCodes).toContain('TERRAIN_INVALID');
    const locked = stationState();
    locked.level = 2;
    expect(at(locked, 14, 10).errorCodes).toEqual(['LEVEL_LOCKED']);
  });

  it('贴着两车道或四车道才算连路，贴高速不算，没连路也能放', () => {
    const connected = (grade: 'two_lane' | 'four_lane' | 'highway' | undefined) => {
      const state = stationState();
      if (grade) addRoad(state, grade, [12, 12], [20, 12]);
      const preview = at(state, 14, 10);
      expect(preview.valid).toBe(true);
      expect(preview.connectedToRoad).toBe(isFacilityConnectedToRoad(state, preview.rect));
      return preview.connectedToRoad;
    };
    expect(connected('two_lane')).toBe(true);
    expect(connected('four_lane')).toBe(true);
    expect(connected('highway')).toBe(false);
    expect(connected(undefined)).toBe(false);
  });

  it('建站征收楼、清森林，10 秒内撤销全部恢复且铁轨不动', () => {
    const state = stationState();
    const terrain = makeTerrain();
    setSurface(terrain, [[14, 11]], encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, 0));
    upsertBuilding(state, makeBuilding(500, 16, 11));
    const before = state.money;
    const preview = at(state, 14, 10, terrain);
    expect(preview).toMatchObject({
      expropriatedBuildingIds: [500],
      clearedForestTiles: [tileIndexOf(14, 11)],
    });
    const result = expectOk(commitRailStation(state, terrain, preview, NOW));
    const stationId = result.createdFacilityIds[0] ?? 0;
    expect(before - state.money).toBe(preview.totalCost);
    expect(state.facilities.get(stationId)).toMatchObject({
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      status: 'constructing',
    });
    expectOk(undoLastAction(state, result.undoRecord, NOW + 1));
    expect(state.money).toBe(before);
    expect(state.facilities.size).toBe(0);
    expect(state.buildings.get(500)?.status).toBe('active');
    expect(isForestCleared(state, tileIndexOf(14, 11))).toBe(false);
    expect(railTileSets(state)).toEqual([line([10, 10], [30, 10])]);
  });

  it('车站压着的铁轨先拆车站才能拆，拆站留下铁轨', () => {
    const state = stationState();
    const station = at(state, 14, 10);
    const { createdFacilityIds } = expectOk(commitRailStation(state, makeTerrain(), station, NOW));
    const stationId = createdFacilityIds[0] ?? 0;
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    scheduler.tick(state, NOW + 600_000);
    expect(state.facilities.get(stationId)?.status).toBe('active');

    const rail = { railTiles: [tileIndexOf(25, 10)] };
    expect(previewDemolish(state, rail)).toMatchObject({
      valid: false,
      railSections: [],
      blockingStationIds: [stationId],
    });
    const onStation = previewDemolish(state, { tiles: [tileIndexOf(15, 10)] });
    expect(onStation).toMatchObject({ valid: true, facilityIds: [stationId], railSections: [] });
    const later = NOW + 700_000;
    expectOk(commitDemolish(state, onStation, later));
    expect(previewDemolish(state, rail).valid).toBe(false);
    scheduler.tick(state, later + UNDO_MS + 1);
    expect(state.facilities.size).toBe(0);
    expect(railTileSets(state)).toEqual([line([10, 10], [30, 10])]);
    expect(previewDemolish(state, rail).valid).toBe(true);
  });

  it('框里选中车站时，它压着的铁轨只拆框里的部分，框外的留下', () => {
    const state = stationState();
    const { createdFacilityIds } = expectOk(
      commitRailStation(state, makeTerrain(), at(state, 14, 10), NOW),
    );
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    scheduler.tick(state, NOW + 600_000);

    const boxed = [line([13, 10], [18, 10]), line([13, 11], [18, 11])].flat();
    const preview = previewDemolish(state, { tiles: boxed });
    expect(preview).toMatchObject({
      valid: true,
      facilityIds: createdFacilityIds,
      blockingStationIds: [],
    });
    const later = NOW + 700_000;
    expectOk(commitDemolish(state, preview, later));
    scheduler.tick(state, later + UNDO_MS + 1);
    expect(state.facilities.size).toBe(0);
    expect(railTileSets(state)).toEqual([line([10, 10], [12, 10]), line([19, 10], [30, 10])]);
  });

  it('车站上不能修路，也不能让别的铁轨接进来，只能从两头直着接长', () => {
    const state = makeState();
    const terrain = makeTerrain();
    addRail(state, 1, [14, 10], [17, 10]);
    expectOk(commitRailStation(state, terrain, at(state, 14, 10), NOW));
    const road = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      segments: [line([15, 5], [15, 15])],
    });
    expect(road.errorCodes).toContain('ROAD_ON_RAIL_STATION');
    expect(planRail(state, terrain, [15, 10], [15, 6]).errorCodes).toEqual(['RAIL_ON_FACILITY']);
    expect(planRail(state, terrain, [17, 10], [20, 13]).errorCodes).toEqual(['RAIL_ON_FACILITY']);

    const extension = planRail(state, terrain, [17, 10], [22, 10]);
    expect(extension.errorCodes).toEqual([]);
    expect(extension.totalCost).toBe(5 * TRACK.buildCost);
    const { createdRailIds } = expectOk(commitRailPlan(state, terrain, extension, NOW));
    completeRailSegment(state, createdRailIds[0] ?? 0);
    const preview = previewDemolish(state, { tiles: [tileIndexOf(20, 10)] });
    expect(preview.railSections?.map((section) => section.railId)).toEqual(createdRailIds);
    expect(preview.blockingStationIds).toEqual([]);
  });
});

describe('边界铁路贴边与独立边界货运站（D3b / G3）', () => {
  it('previewRailPlan / commitRailPlan 在 allowedBorderRailTiles 内正交接入地图边界时不报 RAIL_AT_MAP_EDGE，非豁免边格与斜接入仍拒绝', () => {
    const terrain = makeTerrain();
    const state = makeState();
    const allowedTile = tileIndexOf(100, 0);
    const allowedSet = new Set([allowedTile]);

    const okPreview = previewRailPlan(state, terrain, {
      segments: [line([100, 5], [100, 0])],
      allowedBorderRailTiles: allowedSet,
    });
    expect(okPreview.valid).toBe(true);
    expect(okPreview.errorCodes).toEqual([]);
    const committed = expectOk(commitRailPlan(state, terrain, okPreview, NOW));
    expect(committed.createdRailIds.length).toBe(1);

    const otherEdgePreview = previewRailPlan(makeState(), terrain, {
      segments: [line([101, 5], [101, 0])],
      allowedBorderRailTiles: allowedSet,
    });
    expect(otherEdgePreview.errorCodes).toContain('RAIL_AT_MAP_EDGE');

    const diagonalPreview = previewRailPlan(makeState(), terrain, {
      segments: [line([105, 5], [100, 0])],
      allowedBorderRailTiles: allowedSet,
    });
    expect(diagonalPreview.errorCodes).toContain('RAIL_AT_MAP_EDGE');

    const cornerTile = tileIndexOf(0, 0);
    const cornerPreview = previewRailPlan(makeState(), terrain, {
      segments: [line([0, 4], [0, 0])],
      allowedBorderRailTiles: new Set([cornerTile]),
    });
    expect(cornerPreview.errorCodes).toContain('RAIL_AT_MAP_EDGE');
  });

  it('previewRailStation / commitRailStation 允许紧贴邻居铁路线头放置无直轨的独立 4×2 货运站，非线头与客运站仍严格要求直轨', () => {
    const terrain = makeTerrain();
    const state = makeState();
    const northStub = tileIndexOf(100, 0);
    const westStub = tileIndexOf(0, 100);
    const allowedStubs = new Set([northStub, westStub]);

    // 北边线头 (100,0) 旁横放 4×2 独立货运站 -> 豁免 NEEDS_STRAIGHT_RAIL
    const freightOk = previewRailStation(state, terrain, {
      kind: 'rail_freight_station',
      anchorX: 99,
      anchorY: 0,
      allowedBorderStationTiles: allowedStubs,
    });
    expect(freightOk.valid).toBe(true);
    expect(freightOk.errorCodes).toEqual([]);
    expect(freightOk.rect).toEqual({ anchorX: 99, anchorY: 0, width: 4, depth: 2 });
    const committed = expectOk(commitRailStation(state, terrain, freightOk, NOW));
    expect(committed.createdFacilityIds.length).toBe(1);

    // 西边线头 (0,100) 旁自动选择竖放 2×4 独立货运站
    const westVertical = previewRailStation(makeState(), terrain, {
      kind: 'rail_freight_station',
      anchorX: 0,
      anchorY: 98,
      allowedBorderStationTiles: allowedStubs,
    });
    expect(westVertical.valid).toBe(true);
    expect(westVertical.rect).toEqual({ anchorX: 0, anchorY: 98, width: 2, depth: 4 });

    // 显式指定 orientation 覆盖默认横放
    const explicitVertical = previewRailStation(makeState(), terrain, {
      kind: 'rail_freight_station',
      anchorX: 100,
      anchorY: 0,
      orientation: 'vertical',
      allowedBorderStationTiles: allowedStubs,
    });
    expect(explicitVertical.valid).toBe(true);
    expect(explicitVertical.rect).toEqual({ anchorX: 100, anchorY: 0, width: 2, depth: 4 });

    // 远离线头位置的独立货运站 -> 仍报 NEEDS_STRAIGHT_RAIL
    const awayFreight = previewRailStation(makeState(), terrain, {
      kind: 'rail_freight_station',
      anchorX: 120,
      anchorY: 0,
      allowedBorderStationTiles: allowedStubs,
    });
    expect(awayFreight.errorCodes).toContain('NEEDS_STRAIGHT_RAIL');

    // 客运站贴邻居铁路线头 -> 绝不豁免，仍报 NEEDS_STRAIGHT_RAIL
    const passengerAtBorder = previewRailStation(makeState(), terrain, {
      kind: 'rail_passenger_station',
      anchorX: 99,
      anchorY: 0,
      allowedBorderStationTiles: allowedStubs,
    });
    expect(passengerAtBorder.errorCodes).toContain('NEEDS_STRAIGHT_RAIL');

    // 独立边界货运站若落在水面上 -> 仍报 TERRAIN_INVALID
    const wetTerrain = makeTerrain();
    setSurface(wetTerrain, [[100, 0]], TERRAIN_SURFACE.RIVER);
    const wetFreight = previewRailStation(makeState(), wetTerrain, {
      kind: 'rail_freight_station',
      anchorX: 99,
      anchorY: 0,
      allowedBorderStationTiles: allowedStubs,
    });
    expect(wetFreight.errorCodes).toContain('TERRAIN_INVALID');
  });
});
