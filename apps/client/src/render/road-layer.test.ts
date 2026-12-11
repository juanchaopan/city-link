import {
  addRoadSegment,
  previewClearForest,
  previewDemolish,
  previewRoadPlan,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
  WATER_RIVER,
} from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession, toSimTerrainView } from '../game/city-sim-bridge';
import { computeVisibleChunks } from './chunk-atlas';
import { createCityMapView } from './city-map-view';
import { MAP_SIZE, MapCamera, ZOOM_TIERS } from './map-camera';
import { buildAbuttingRoadEndpointMap } from './road-draw-built';
import {
  buildBakedRoadColorLookup,
  RoadLayer,
  tileCenterToWorld,
  worldToTileWithElevation,
} from './road-layer';

function makeMixedTerrain(): TerrainData {
  const size = MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const stride = size + 1;

  // 高地平台（高度 2，涵盖 (100..115, 100..115)）
  for (let y = 100; y <= 115; y += 1) {
    for (let x = 100; x <= 115; x += 1) {
      heights[y * stride + x] = 2;
    }
  }
  // 高地峰值（高度 4，涵盖 (104..108, 104..108)）
  for (let y = 104; y <= 108; y += 1) {
    for (let x = 104; x <= 108; x += 1) {
      heights[y * stride + x] = 4;
    }
  }
  // 河流带（x = 60..63）
  for (let y = 0; y < size; y += 1) {
    for (let x = 60; x <= 63; x += 1) {
      surface[y * size + x] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
    }
  }
  // 森林格（x = 20..22, y = 20..22）
  for (let y = 20; y <= 22; y += 1) {
    for (let x = 20; x <= 22; x += 1) {
      surface[y * size + x] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
    }
  }

  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 4,
      climate: 'temperate',
      seed: 123,
      salt: 0,
      terrainScore: 880,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(new Uint8Array(size * size)),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

describe('road-layer 2.5D 等距投影反查、分块道路绘制与交互虚影命中测试', () => {
  it('tileToScreen 与 screenToTile 在平地与高地（高度 0/2/4）往返精确一致', () => {
    const terrain = makeMixedTerrain();
    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    mapView.setCameraInstant(
      tileCenterToWorld(terrain, 106, 106).x,
      tileCenterToWorld(terrain, 106, 106).y,
      ZOOM_TIERS.street,
    );

    const testCoords: readonly [number, number][] = [
      [10, 10], // 高度 0 平地
      [102, 102], // 高度 2 平台
      [106, 106], // 高度 4 山顶
      [61, 50], // 河面
    ];

    for (const [tx, ty] of testCoords) {
      const world = tileCenterToWorld(terrain, tx, ty);
      const backWorld = worldToTileWithElevation(terrain, world.x, world.y);
      expect(backWorld).toEqual({ tx, ty });

      const screen = mapView.tileToScreen(tx, ty);
      const backScreen = mapView.screenToTile(screen.x, screen.y);
      expect(backScreen).toEqual({ tx, ty });
    }
    mapView.destroy();
  });

  it('按 16×16 分块延迟创建 Graphics（零逐格 Sprite）、正确剔除与标脏重绘全类型道路与虚影', () => {
    const terrain = makeMixedTerrain();
    const session = createCitySimSession({ terrain, money: 50_000_000, level: 8 });
    const state = session.getState();

    // 放置两车道、四车道（跨河成桥）、地面高速、高架高速、路口、匝道、立交与建筑。
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 6 }, (_, i) => tileIndexOf(10 + i, 12, SIM_MAP_SIZE)),
    });
    addRoadSegment(state, {
      grade: 'four_lane',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(58 + i, 50, SIM_MAP_SIZE)),
    });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(12, 8 + i, SIM_MAP_SIZE)),
    });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: true,
      tiles: Array.from({ length: 6 }, (_, i) => tileIndexOf(20 + i, 30, SIM_MAP_SIZE)),
    });
    upsertFacility(state, {
      id: 401,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 14,
      anchorY: 14,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 402,
      kind: 'transport_facility',
      subtype: 'interchange',
      level: 1,
      anchorX: 35,
      anchorY: 35,
      width: 5,
      depth: 5,
      status: 'constructing',
      startedAt: 1_000,
      finishAt: 100_000,
    });
    upsertBuilding(state, {
      id: 403,
      type: 'residential',
      anchorX: 11,
      anchorY: 13,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'res',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [12, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    rebuildRoadGridAndGraph(state);

    const snapshot = session.getRenderSnapshot(5_000);
    const roadLayer = new RoadLayer(terrain);
    roadLayer.setSnapshot(snapshot);

    // 预画档（baked）隐藏精细分块 Graphics，仅靠 2048 图集渲染。
    const camera = new MapCamera({ width: 390, height: 844 });
    const focus = tileCenterToWorld(terrain, 12, 12);
    camera.setInstant(focus.x, focus.y, ZOOM_TIERS.district);
    roadLayer.update(computeVisibleChunks(camera.getViewportWorldBounds(), 1), 'baked');
    expect(roadLayer.getStats().visibleChunkGraphicsCount).toBe(0);

    // 切到精细档（detailed）：仅可见分块按需创建 Graphics（远小于格数）。
    camera.setInstant(focus.x, focus.y, ZOOM_TIERS.street);
    const vis = computeVisibleChunks(camera.getViewportWorldBounds(), 1);
    roadLayer.update(vis, 'detailed');
    const stats = roadLayer.getStats();
    expect(stats.activeChunkGraphicsCount).toBeGreaterThan(0);
    expect(stats.activeChunkGraphicsCount).toBeLessThanOrEqual(vis.length);
    expect(stats.visibleChunkGraphicsCount).toBe(stats.activeChunkGraphicsCount);

    // 视野外分块保持延迟不重绘；标脏可见分块 (0, 0) 后，仅在下一帧被精确重绘一次。
    const dirtyOffscreenBefore = roadLayer.getStats().dirtyChunkCount;
    expect(dirtyOffscreenBefore).toBeGreaterThan(0);
    roadLayer.markChunkDirty(0, 0);
    expect(roadLayer.getStats().dirtyChunkCount).toBe(dirtyOffscreenBefore + 1);
    roadLayer.update(vis, 'detailed');
    expect(roadLayer.getStats().dirtyChunkCount).toBe(dirtyOffscreenBefore);

    // 预画档快速道路着色查询返回有效颜色。
    const lookup = buildBakedRoadColorLookup(snapshot);
    expect(lookup(tileIndexOf(10, 12, SIM_MAP_SIZE))).toBeGreaterThan(0);
    expect(lookup(tileIndexOf(0, 0, SIM_MAP_SIZE))).toBe(-1);

    // 渲染所有交互预览类型：合法+非法虚影、清森林与拆除高亮。
    const simTerrain = toSimTerrainView(terrain);
    const roadPrev = previewRoadPlan(state, simTerrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    const forestPrev = previewClearForest(state, simTerrain, { x0: 20, y0: 20, x1: 22, y1: 22 });
    const demPrev = previewDemolish(state, { buildingIds: [403] });
    roadLayer.setPreview({
      roadPreview: roadPrev,
      handles: [
        { handleIdx: 0, role: 'start', x: 10, y: 10, tileIndex: tileIndexOf(10, 10, SIM_MAP_SIZE) },
        { handleIdx: 1, role: 'end', x: 15, y: 10, tileIndex: tileIndexOf(15, 10, SIM_MAP_SIZE) },
      ],
      clearForestRect: { x0: 20, y0: 20, x1: 22, y1: 22 },
      clearForestPreview: forestPrev,
      demolishPreview: demPrev,
    });
    expect(roadLayer.getStats().hasPreview).toBe(true);

    roadLayer.destroy();
    roadLayer.destroy(); // 幂等销毁
  });

  it('端点蓝色把手与预览期新路口图标屏幕坐标命中测试精准命中', () => {
    const terrain = makeMixedTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 2 });
    const state = session.getState();

    // 已有东西向两车道，画南北向两车道形成新路口 (15, 15)。
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 7 }, (_, i) => tileIndexOf(12 + i, 15, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session });
    ctrl.selectTool('two_lane');
    ctrl.beginStroke(15, 12);
    ctrl.updateStroke(15, 18);
    ctrl.endStroke();

    const buildSnap = ctrl.getSnapshot();
    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    const center = tileCenterToWorld(terrain, 15, 15);
    mapView.setCameraInstant(center.x, center.y, ZOOM_TIERS.street);
    mapView.setSimSnapshot(session.getRenderSnapshot());
    mapView.setBuildPreview({
      roadPreview: buildSnap.roadPreview,
      handles: buildSnap.handles,
      clearForestRect: buildSnap.clearForestRect,
      clearForestPreview: buildSnap.clearForestPreview,
      demolishPreview: buildSnap.demolishPreview,
    });

    const handleMarkers = mapView.getPreviewHandleScreenMarkers();
    expect(handleMarkers).toHaveLength(2);
    const startMarker = handleMarkers[0];
    expect(startMarker).toBeDefined();
    if (startMarker) {
      const hit = mapView.hitTestPreviewHandle(startMarker.screenX + 3, startMarker.screenY - 2);
      expect(hit?.handle.handleIdx).toBe(0);
      expect(mapView.hitTestPreviewHandle(0, 0)).toBeNull();
    }

    const interMarkers = mapView.getPreviewIntersectionScreenMarkers();
    expect(interMarkers).toHaveLength(1);
    const interMarker = interMarkers[0];
    expect(interMarker).toBeDefined();
    if (interMarker) {
      const hitInter = mapView.hitTestPreviewIntersection(interMarker.screenX, interMarker.screenY);
      expect(hitInter?.tileIndex).toBe(tileIndexOf(15, 15, SIM_MAP_SIZE));
      expect(hitInter?.kind).toBe('signal');
    }

    mapView.destroy();
  });

  it('精细模式下 setSimSnapshot 携带脏块立即同步重建可见块，显式空数组与 refreshRoadOverlay 不标脏分块', () => {
    const terrain = makeMixedTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 2 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 6 }, (_, i) => tileIndexOf(10 + i, 12, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    const focus = tileCenterToWorld(terrain, 12, 12);
    mapView.setCameraInstant(focus.x, focus.y, ZOOM_TIERS.street);

    // 传入脏分块 (0, 0) 后不调用 update，首帧即已完成可见精细块与道路 Graphics 重建（无蓝洞）
    const snap = session.getRenderSnapshot(1_000);
    mapView.setSimSnapshot(snap, [{ cx: 0, cy: 0 }]);
    const afterDirty = mapView.getRenderStats();
    expect(afterDirty.renderMode).toBe('detailed');
    expect(afterDirty.roadLayer.visibleChunkGraphicsCount).toBeGreaterThan(0);
    expect(afterDirty.roadLayer.dirtyChunkCount).toBe(0);

    // 显式空数组 dirtyChunks: [] 与 refreshRoadOverlay 仅刷新叠层，不标脏任何分块
    mapView.setSimSnapshot(snap, []);
    expect(mapView.getRenderStats().roadLayer.dirtyChunkCount).toBe(0);
    mapView.refreshRoadOverlay(snap);
    expect(mapView.getRenderStats().roadLayer.dirtyChunkCount).toBe(0);

    mapView.destroy();
  });

  it('第 2 轮修复 #1：buildAbuttingRoadEndpointMap 精确衔接拆段/换级共线相邻端点，绝不误连平行相邻路或跨层路', () => {
    const links = buildAbuttingRoadEndpointMap([
      {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        status: 'active',
        tiles: [tileIndexOf(10, 10, SIM_MAP_SIZE), tileIndexOf(11, 10, SIM_MAP_SIZE)],
        length: 2,
      },
      {
        id: 2,
        grade: 'four_lane',
        elevated: false,
        status: 'active',
        tiles: [tileIndexOf(12, 10, SIM_MAP_SIZE), tileIndexOf(13, 10, SIM_MAP_SIZE)],
        length: 2,
      },
      // 与路段 1/2 平行相邻在 y=11 的道路（绝不可误连）
      {
        id: 3,
        grade: 'two_lane',
        elevated: false,
        status: 'active',
        tiles: [
          tileIndexOf(10, 11, SIM_MAP_SIZE),
          tileIndexOf(11, 11, SIM_MAP_SIZE),
          tileIndexOf(12, 11, SIM_MAP_SIZE),
          tileIndexOf(13, 11, SIM_MAP_SIZE),
        ],
        length: 4,
      },
      // 同向紧邻路段 2 末端但在高速层的道路（跨层绝不可误连）
      {
        id: 4,
        grade: 'highway',
        elevated: false,
        status: 'active',
        tiles: [tileIndexOf(14, 10, SIM_MAP_SIZE), tileIndexOf(15, 10, SIM_MAP_SIZE)],
        length: 2,
      },
    ]);

    expect(links.get(1)).toEqual([
      { endpointIdx: 1, neighborTile: tileIndexOf(12, 10, SIM_MAP_SIZE) },
    ]);
    expect(links.get(2)).toEqual([
      { endpointIdx: 0, neighborTile: tileIndexOf(11, 10, SIM_MAP_SIZE) },
    ]);
    expect(links.get(3)).toBeUndefined();
    expect(links.get(4)).toBeUndefined();
  });
});
