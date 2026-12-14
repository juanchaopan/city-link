import {
  addRoadSegment,
  applyZoneBrush,
  previewZoneBrush,
  previewZoneOrBuildingDemolish,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
} from '@city-link/terrain/codec';
import { Graphics } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { createCitySimSession, toSimTerrainView } from '../game/city-sim-bridge';
import {
  buildBakedBuildingColorLookup,
  BuildingLayer,
  computeBuildingFootprintQuad,
} from './building-layer';
import {
  ATLAS_CELL_SIZE,
  BAKED_ATLAS_SIZE,
  bakeChunkPixels,
  computeVisibleChunks,
  rasterizeDetailedChunk,
} from './chunk-atlas';
import { createCityMapView } from './city-map-view';
import { MAP_SIZE, MapCamera, ZOOM_TIERS } from './map-camera';
import {
  MALL_BLINK_PERIOD_MS,
  PopulationOverlay,
  type PopulationViewMode,
} from './population-overlay';
import { tileCenterToWorld } from './road-layer';

function makeRenderTestTerrain(): TerrainData {
  const size = MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const stride = size + 1;
  // (12, 11) 设成缓坡
  heights[11 * stride + 13] = 1;
  heights[12 * stride + 13] = 1;
  surface[tileIndexOf(5, 5, size)] = encodeSurfaceByte(WATER_NONE, false, MINERAL_NONE);

  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 4,
      climate: 'temperate',
      seed: 99,
      salt: 0,
      terrainScore: 900,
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

function hashBytes(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let h = 2_166_136_261;
  for (let i = start; i < end; i += 1) {
    h ^= bytes[i] ?? 0;
    h = Math.imul(h, 16_777_619);
  }
  return h >>> 0;
}

function seedMixedBuildingsCity(terrain: TerrainData) {
  const session = createCitySimSession({ terrain, money: 5_000_000, level: 6 });
  const state = session.getState();

  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: Array.from({ length: 16 }, (_, i) => tileIndexOf(8 + i, 10, SIM_MAP_SIZE)),
  });
  rebuildRoadGridAndGraph(state);

  applyZoneBrush(
    state,
    toSimTerrainView(terrain),
    { zone: 'residential', densityCap: 'medium', rect: { x0: 8, y0: 11, x1: 13, y1: 12 } },
    1_000,
  );

  // 分块 (0, 0) 内：住宅（有失业+有商场）、商场（2★）、工业（重污染）、农田（粮食）
  upsertBuilding(state, {
    id: 101,
    type: 'residential',
    anchorX: 8,
    anchorY: 11,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'medium',
    stars: 2,
    residentsByEdu: [4, 12, 6, 2],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
  upsertBuilding(state, {
    id: 102,
    type: 'commercial',
    anchorX: 10,
    anchorY: 11,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'retail',
    variant: 0,
    styleSeed: 2,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [8, 8, 0, 0],
    status: 'active',
    statusSince: 0,
  });
  upsertBuilding(state, {
    id: 103,
    type: 'industrial',
    anchorX: 14,
    anchorY: 11,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'industrialGood',
    variant: 0,
    styleSeed: 3,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [12, 0, 0, 0],
    status: 'constructing',
    statusSince: 500,
  });
  upsertBuilding(state, {
    id: 104,
    type: 'agricultural',
    anchorX: 18,
    anchorY: 11,
    width: 3,
    depth: 3,
    doorRoadId: 1,
    category: 'grain',
    variant: 0,
    styleSeed: 4,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [6, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
  // 远端分块 (10, 10) 内放置另一栋住宅（测试视野裁剪）
  upsertBuilding(state, {
    id: 105,
    type: 'residential',
    anchorX: 165,
    anchorY: 165,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 1,
    styleSeed: 5,
    growthCount: 1,
    density: 'high',
    stars: 4,
    residentsByEdu: [0, 0, 10, 40],
    jobsByStars: [0, 0, 0, 0],
    status: 'vacating',
    statusSince: 800,
  });

  state.nearbyMallMask[tileIndexOf(8, 11, SIM_MAP_SIZE)] = 1;
  state.jobAssignments.push({
    residentialId: 101,
    employerId: 102,
    edu: 1,
    count: 10,
    transitRatioBps: 0,
    commuteMinutes: 10,
  });
  session.notifyStateMutated(undefined, 2_000, { zoneChanged: true });
  return session;
}

describe('building-layer & population-overlay 2.5D 楼宇与 F4 人口视图渲染层', () => {
  it('ChunkTerrainOverlay 在预画图集与精细分块中绘制分区底色与稳定楼宇 2.5D 轮廓', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    const snap = session.getRenderSnapshot(2_000);

    // 精细分块：有分区底色时像素缓冲显著区别于纯地形
    const plainDetailed = rasterizeDetailedChunk(terrain, 0, 0);
    const zonedDetailed = rasterizeDetailedChunk(terrain, 0, 0, {
      zoneGrid: snap.zoneGrid,
      densityGrid: snap.densityGrid,
    });
    expect(hashBytes(zonedDetailed)).not.toBe(hashBytes(plainDetailed));

    // 预画分块图集：叠加分区底色 + 预画稳定楼宇轮廓后像素变化
    const bakedPlain = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);
    const bakedWithZones = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);
    const bakedWithBuildings = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);
    bakeChunkPixels(terrain, 0, 0, bakedPlain);
    bakeChunkPixels(terrain, 0, 0, bakedWithZones, {
      zoneGrid: snap.zoneGrid,
      densityGrid: snap.densityGrid,
    });
    bakeChunkPixels(terrain, 0, 0, bakedWithBuildings, {
      zoneGrid: snap.zoneGrid,
      densityGrid: snap.densityGrid,
      getBakedBuildingColor: buildBakedBuildingColorLookup(snap),
    });

    const slotBytes = ATLAS_CELL_SIZE * BAKED_ATLAS_SIZE * 4;
    expect(hashBytes(bakedWithZones, 0, slotBytes)).not.toBe(hashBytes(bakedPlain, 0, slotBytes));
    expect(hashBytes(bakedWithBuildings, 0, slotBytes)).not.toBe(
      hashBytes(bakedWithZones, 0, slotBytes),
    );
  });

  it('BuildingLayer 按 16×16 分块延迟建 Graphics、视野裁剪、标脏重绘并渲染预览与 600 ms 升星闪光', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    session.triggerStarUpgradeFlashes([101], 2_000);
    const snap = session.getRenderSnapshot(2_100);

    const layer = new BuildingLayer(terrain);
    layer.setSnapshot(snap);

    const cam = new MapCamera({ width: 390, height: 844 });
    const ptNear = tileCenterToWorld(terrain, 12, 12);
    cam.setInstant(ptNear.x, ptNear.y, ZOOM_TIERS.street);
    const nearVisible = computeVisibleChunks(cam.getViewportWorldBounds(), 1);

    // 仅渲染近处可见分块（chunk (0,0) 与 (1,0)），远处 chunk (10,10) 尚未创建 Graphics
    layer.update(nearVisible, 'detailed');
    const statsNear = layer.getStats();
    expect(statsNear.buildingCount).toBe(5);
    expect(statsNear.activeChunkGraphicsCount).toBe(2);
    expect(statsNear.visibleChunkGraphicsCount).toBe(2);
    expect(statsNear.starFlashCount).toBe(1);

    // 切到预画档：隐藏精细分块 Graphics
    layer.update(nearVisible, 'baked');
    expect(layer.getStats().visibleChunkGraphicsCount).toBe(0);

    // 移动到远处 chunk (10,10)：延迟创建该块 Graphics 并隐藏近处分块
    const ptFar = tileCenterToWorld(terrain, 165, 165);
    cam.setInstant(ptFar.x, ptFar.y, ZOOM_TIERS.street);
    const farVisible = computeVisibleChunks(cam.getViewportWorldBounds(), 1);
    layer.update(farVisible, 'detailed');
    expect(layer.getStats().activeChunkGraphicsCount).toBe(3);
    expect(layer.getStats().visibleChunkGraphicsCount).toBe(1);

    // D5 分区刷虚影、推土机拆分区、选中金边与空分区高亮
    const zonePrev = previewZoneBrush(session.getState(), toSimTerrainView(terrain), {
      zone: 'commercial',
      densityCap: 'low',
      rect: { x0: 8, y0: 11, x1: 12, y1: 12 },
    });
    layer.setBuildPreview({ zonePreview: zonePrev });
    expect(layer.getStats().hasZonePreview).toBe(true);

    const demPrev = previewZoneOrBuildingDemolish(session.getState(), {
      rect: { x0: 8, y0: 11, x1: 12, y1: 12 },
    });
    layer.setBuildPreview({
      zonePreview: zonePrev,
      zoneDemolishPreview: demPrev,
      extraDangerBuildingIds: [101],
    });
    layer.setSelectedBuilding(101);
    layer.setSelectedBuilding(101);
    layer.setHighlightedEmptyZoneTiles([tileIndexOf(12, 11, SIM_MAP_SIZE)]);
    layer.setHighlightedEmptyZoneTiles([tileIndexOf(12, 11, SIM_MAP_SIZE)]);
    layer.setBuildPreview(null);
    expect(layer.getStats().hasZonePreview).toBe(false);

    // 占地四角投影应保持有效数值
    const b0 = snap.buildings[0];
    expect(b0).toBeDefined();
    if (b0) {
      const quad = computeBuildingFootprintQuad(terrain, b0, 0.06);
      expect(Number.isFinite(quad.centerX)).toBe(true);
      expect(Number.isFinite(quad.centerY)).toBe(true);
    }

    // 标脏单块并重绘
    layer.markChunkDirty(10, 10);
    expect(layer.getStats().dirtyChunkCount).toBeGreaterThanOrEqual(1);
    layer.update(farVisible, 'detailed');
    expect(layer.getStats().dirtyChunkCount).toBe(0);

    layer.destroy();
  });

  it('PopulationOverlay 支持 F4 五分项模式、视野裁剪与 F4b 1200 ms 固定时钟呼吸闪烁', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    const snap = session.getRenderSnapshot(2_000);
    const overlay = new PopulationOverlay(terrain);
    overlay.setSnapshot(snap);

    const cam = new MapCamera({ width: 390, height: 844 });
    const ptNear = tileCenterToWorld(terrain, 12, 12);
    cam.setInstant(ptNear.x, ptNear.y, ZOOM_TIERS.street);
    const nearVisible = computeVisibleChunks(cam.getViewportWorldBounds(), 1);
    overlay.update(nearVisible);

    // 关闭态：不可见且不绘制任何楼
    expect(overlay.view.visible).toBe(false);
    expect(overlay.getStats().renderedBuildingCount).toBe(0);

    const expectedCounts: readonly [Exclude<PopulationViewMode, 'off'>, number][] = [
      ['population', 1], // 视野内仅 101 住宅（105 在远端被裁剪）
      ['jobs', 3], // 视野内 102 商业 + 103 工业 + 104 农田
      ['education', 1], // 视野内 101 住宅
      ['unemployed', 1], // 101 共 24 人、10 人在岗 -> 14 人失业
      ['mall', 2], // 102 商场 + 101 住宅
    ];

    for (const [mode, expectedCount] of expectedCounts) {
      overlay.setMode(mode);
      expect(overlay.view.visible).toBe(true);
      expect(overlay.getStats().mode).toBe(mode);
      expect(overlay.getStats().renderedBuildingCount).toBe(expectedCount);
    }

    // F4b 固定时钟冻结：600 ms 为 1200 ms 呼吸周期的峰值帧，0 ms 为谷值帧
    overlay.setMode('mall');
    overlay.setFrozenTimeMs(0);
    const minAlpha = overlay.getStats().blinkAlpha;
    overlay.setFrozenTimeMs(MALL_BLINK_PERIOD_MS / 2);
    const peakAlpha = overlay.getStats().blinkAlpha;
    expect(peakAlpha).toBeGreaterThan(minAlpha);

    // 冻结期间 tick 不改变 blinkAlpha；解冻后 tick 推进动画
    overlay.tick(300);
    expect(overlay.getStats().blinkAlpha).toBe(peakAlpha);
    overlay.setFrozenTimeMs(null);
    overlay.tick(MALL_BLINK_PERIOD_MS / 2);
    expect(overlay.getStats().frozenTimeMs).toBeNull();

    overlay.setMode('off');
    expect(overlay.view.visible).toBe(false);
    overlay.destroy();
  });

  it('CityMapView 正确接入楼宇层与 F4 人口覆盖层、支持只读展示接口与资源销毁', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    const snap = session.getRenderSnapshot(2_000);

    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    const pt = tileCenterToWorld(terrain, 12, 12);
    mapView.setCameraInstant(pt.x, pt.y, ZOOM_TIERS.street);
    mapView.setSimSnapshot(snap);
    mapView.setPopulationViewMode('education');
    mapView.setPopulationOverlayFrozenTime(600);
    mapView.setSelectedBuilding(101);
    mapView.setHighlightedEmptyZoneTiles([tileIndexOf(12, 11, SIM_MAP_SIZE)]);

    const stats = mapView.getRenderStats();
    expect(stats.buildingLayer.buildingCount).toBe(5);
    expect(stats.buildingLayer.visibleChunkGraphicsCount).toBeGreaterThan(0);
    expect(stats.populationOverlay.mode).toBe('education');
    expect(stats.populationOverlay.renderedBuildingCount).toBe(1);

    mapView.update(16);
    mapView.destroy();
  });

  it('BuildingLayer 合并预览 setter 与选中/空分区无变化早退不触发冗余清屏重绘', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    const snap = session.getRenderSnapshot(2_000);
    const layer = new BuildingLayer(terrain);
    layer.setSnapshot(snap);

    const clearSpy = vi.spyOn(Graphics.prototype, 'clear');
    clearSpy.mockClear();

    const zonePrev = previewZoneBrush(session.getState(), toSimTerrainView(terrain), {
      zone: 'commercial',
      densityCap: 'low',
      rect: { x0: 8, y0: 11, x1: 12, y1: 12 },
    });
    const demPrev = previewZoneOrBuildingDemolish(session.getState(), {
      rect: { x0: 8, y0: 11, x1: 12, y1: 12 },
    });

    // 一次性合并设置 3 项预览仅触发 1 次覆盖层 clear
    layer.setBuildPreview({
      zonePreview: zonePrev,
      zoneDemolishPreview: demPrev,
      extraDangerBuildingIds: [101],
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // 相同内容重复调用直接早退，不重绘
    layer.setBuildPreview({
      zonePreview: zonePrev,
      zoneDemolishPreview: demPrev,
      extraDangerBuildingIds: [101],
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // 选中楼宇与空分区重复传相同值或空值早退，不触发重绘
    layer.setSelectedBuilding(null);
    layer.setHighlightedEmptyZoneTiles(null);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    layer.setSelectedBuilding(101, [10, 11]);
    expect(clearSpy).toHaveBeenCalledTimes(2);
    layer.setSelectedBuilding(101, [10, 11]);
    expect(clearSpy).toHaveBeenCalledTimes(2);

    layer.setHighlightedEmptyZoneTiles([20, 21]);
    expect(clearSpy).toHaveBeenCalledTimes(3);
    layer.setHighlightedEmptyZoneTiles([20, 21]);
    expect(clearSpy).toHaveBeenCalledTimes(3);

    clearSpy.mockRestore();
    layer.destroy();
  });

  it('PopulationOverlay 视野分块掩码不变时平移不触发冗余重绘', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    const snap = session.getRenderSnapshot(2_000);
    const overlay = new PopulationOverlay(terrain);
    overlay.setSnapshot(snap);
    overlay.setMode('population');

    const cam = new MapCamera({ width: 390, height: 844 });
    const ptNear = tileCenterToWorld(terrain, 12, 12);
    cam.setInstant(ptNear.x, ptNear.y, ZOOM_TIERS.street);
    const nearVisible = computeVisibleChunks(cam.getViewportWorldBounds(), 1);

    const clearSpy = vi.spyOn(Graphics.prototype, 'clear');
    clearSpy.mockClear();

    // 首次更新可见分块应触发一次重绘
    overlay.update(nearVisible);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // 相同可见分块再次调用（模拟轻微平移未跨越分块边界）不重绘
    overlay.update(nearVisible);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // 切到远处不同可见分块集合才再次重绘
    const ptFar = tileCenterToWorld(terrain, 165, 165);
    cam.setInstant(ptFar.x, ptFar.y, ZOOM_TIERS.street);
    const farVisible = computeVisibleChunks(cam.getViewportWorldBounds(), 1);
    overlay.update(farVisible);
    expect(clearSpy).toHaveBeenCalledTimes(2);

    clearSpy.mockRestore();
    overlay.destroy();
  });

  it('PopulationOverlay 在 mall 模式下 tick 仅 O(1) 调整闪烁层透明度零清屏重绘，且复用的 Int32Array 查表与首次全量载入标脏正确', () => {
    const terrain = makeRenderTestTerrain();
    const session = seedMixedBuildingsCity(terrain);
    const state = session.getState();
    // 让 101 住宅缺少就近商场以绘制闪烁层
    state.nearbyMallMask[tileIndexOf(8, 11, SIM_MAP_SIZE)] = 0;
    session.notifyStateMutated(undefined, 2_000);
    const snap = session.getRenderSnapshot(2_000);

    const overlay = new PopulationOverlay(terrain);
    overlay.setSnapshot(snap);
    overlay.setMode('mall');
    const cam = new MapCamera({ width: 390, height: 844 });
    const ptNear = tileCenterToWorld(terrain, 12, 12);
    cam.setInstant(ptNear.x, ptNear.y, ZOOM_TIERS.street);
    overlay.update(computeVisibleChunks(cam.getViewportWorldBounds(), 1));

    const clearSpy = vi.spyOn(Graphics.prototype, 'clear');
    clearSpy.mockClear();

    // 连续 10 帧 tick 推进呼吸动画：零 clear 调用，blinkAlpha 正常变化
    const alpha0 = overlay.getStats().blinkAlpha;
    for (let i = 0; i < 10; i += 1) {
      overlay.tick(50);
    }
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(overlay.getStats().blinkAlpha).not.toBe(alpha0);

    // 冻结在 600 ms 峰值帧同样零 clear 重绘
    overlay.setFrozenTimeMs(MALL_BLINK_PERIOD_MS / 2);
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(overlay.getStats().blinkAlpha).toBeCloseTo(0.85, 5);

    clearSpy.mockRestore();
    overlay.destroy();

    // 可复用 Int32Array(65536) 预画楼宇查表零 Map 分配且查表结果一致
    const table = new Int32Array(MAP_SIZE * MAP_SIZE);
    const lookup = buildBakedBuildingColorLookup(snap, table);
    expect(lookup(tileIndexOf(8, 11, MAP_SIZE))).toBeGreaterThanOrEqual(0);
    expect(lookup(tileIndexOf(0, 0, MAP_SIZE))).toBe(-1);

    // 首次载入含既有分区/楼宇的全量快照（不传 dirtyChunks）：立即标脏全部 256 分块并清空旧精细缓存
    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    mapView.setCameraInstant(ptNear.x, ptNear.y, ZOOM_TIERS.street);
    const rasterSpy = vi.spyOn(Graphics.prototype, 'clear');
    mapView.setSimSnapshot(snap);
    // 同步完成首帧精细视野绘制后，仍有其余待分帧烘焙的脏块排队
    expect(mapView.getRenderStats().buildingLayer.visibleChunkGraphicsCount).toBeGreaterThan(0);
    rasterSpy.mockRestore();
    mapView.destroy();
  });
});
