import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  previewFacilityBrush,
  previewFacilityDemolish,
  previewPlaceFacility,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeServiceCoverage,
  recomputeUtilities,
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
  WATER_RIVER,
} from '@city-link/terrain/codec';
import { Graphics } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { createCitySimSession } from '../game/city-sim-bridge';
import { buildBakedBuildingColorLookup, BuildingLayer } from './building-layer';
import { createCityMapView } from './city-map-view';
import {
  drawDetailedFacility,
  drawDynamicFacilityStatusOverlay,
  isBuildingLayerFacility,
  packBakedFacilityColor,
} from './facility-draw';
import {
  computeServiceBlinkAlpha,
  MAX_ENV_RIPPLE_SOURCES,
  SATISFACTION_TIER_COLORS,
  SERVICE_BLINK_PERIOD_MS,
  ServiceOverlay,
} from './service-overlays';

function makeRenderTestTerrain(): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  for (let y = 0; y < size; y += 1) {
    surface[y * size + 16] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
  }
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 420,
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

function makeBuilding(id: number, type: SyncBuilding['type'], x: number, y: number): SyncBuilding {
  return {
    id,
    type,
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category:
      type === 'residential' ? 'residential' : type === 'industrial' ? 'heavyIndustry' : 'retail',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: type === 'residential' ? [20, 20, 10, 0] : [0, 0, 0, 0],
    jobsByStars: type === 'residential' ? [0, 0, 0, 0] : [30, 20, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeFacility(
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  options: {
    x: number;
    y: number;
    level?: number;
    w?: number;
    d?: number;
    status?: SyncFacilityObject['status'];
  },
): SyncFacilityObject {
  return {
    id,
    kind,
    subtype,
    level: options.level ?? 1,
    anchorX: options.x,
    anchorY: options.y,
    width: options.w ?? 2,
    depth: options.d ?? 2,
    status: options.status ?? 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

describe('facility-draw 与 BuildingLayer 设施渲染', () => {
  it('覆盖 5 种公共服务（含预算三档差异）、6 类 3 级水电燃气厂、公园三态、垃圾三态与奖励建筑绘制', () => {
    const terrain = makeRenderTestTerrain();
    const session = createCitySimSession({ terrain, level: 10, money: 50_000_000 });
    const st = session.getState();

    addRoadSegment(st, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 30 }, (_, i) => tileIndexOf(18 + i, 25, SIM_MAP_SIZE)),
      status: 'active',
    });

    // 公共服务 5 种 + 水电燃气 6 类不同等级 + 公园 + 垃圾 + 奖励建筑 + 1 座未连路设施 + 1 座在建
    const facs: SyncFacilityObject[] = [
      makeFacility(1, 'public_service', 'policeStation', { x: 19, y: 23 }),
      makeFacility(2, 'public_service', 'fireStation', { x: 22, y: 23 }),
      makeFacility(3, 'public_service', 'hospital', { x: 25, y: 22, w: 3, d: 3 }),
      makeFacility(4, 'public_service', 'elementarySchool', { x: 29, y: 23 }),
      makeFacility(5, 'public_service', 'middleSchool', { x: 32, y: 22, w: 3, d: 3 }),
      makeFacility(6, 'utility_plant', 'waterPlant', { x: 17, y: 26, level: 1 }),
      makeFacility(7, 'utility_plant', 'groundwaterPlant', {
        x: 20,
        y: 26,
        level: 2,
        w: 3,
        d: 3,
      }),
      makeFacility(8, 'utility_plant', 'thermalPowerPlant', {
        x: 24,
        y: 26,
        level: 3,
        w: 4,
        d: 4,
      }),
      makeFacility(9, 'utility_plant', 'windPowerPlant', {
        x: 29,
        y: 26,
        level: 2,
        w: 3,
        d: 3,
      }),
      makeFacility(10, 'utility_plant', 'solarPowerPlant', {
        x: 33,
        y: 26,
        level: 3,
        w: 4,
        d: 4,
      }),
      makeFacility(11, 'utility_plant', 'gasPlant', { x: 38, y: 26, level: 1 }),
      makeFacility(12, 'park', 'park', { x: 17, y: 21, w: 2, d: 2 }), // 临水湖滨步道
      makeFacility(13, 'waste_site', 'waste_site', { x: 41, y: 26, w: 3, d: 3 }),
      makeFacility(14, 'reward_building', 'city_hall', { x: 36, y: 22, w: 3, d: 3 }),
      makeFacility(15, 'reward_building', 'observation_tower', { x: 40, y: 21, w: 3, d: 3 }),
      makeFacility(16, 'reward_building', 'central_park', { x: 50, y: 50, w: 8, d: 8 }), // 未连路
      makeFacility(17, 'public_service', 'policeStation', { x: 45, y: 23, status: 'constructing' }),
      makeFacility(18, 'transport_facility', 'ramp', { x: 20, y: 20 }), // 由 RoadLayer 绘制
    ];
    for (const f of facs) upsertFacility(st, f);
    rebuildRoadGridAndGraph(st, BALANCE_CONFIG_V1);
    recomputeServiceCoverage(st, BALANCE_CONFIG_V1);
    recomputeUtilities(st, BALANCE_CONFIG_V1);
    recomputeEnvironmentField(st, session.getTerrainView(), BALANCE_CONFIG_V1);
    session.setPublicServiceBudget('police', 'high', 10_000);
    session.setPublicServiceBudget('fire', 'low', 10_000);
    session.notifyStateMutated(undefined, 10_200);

    const snap = session.getRenderSnapshot(10_200);
    const rampFac = snap.facilities.find((f) => f.id === 18);
    expect(rampFac).toBeDefined();
    expect(rampFac ? isBuildingLayerFacility(rampFac) : true).toBe(false);
    expect(snap.disconnectedFacilityIds).toContain(16);
    expect(snap.budgetEmojiEvents.length).toBeGreaterThan(0);

    // 直接绘制全部设施与动态叠层（零异常）
    const g = new Graphics();
    for (const fac of snap.facilities) {
      if (isBuildingLayerFacility(fac)) {
        drawDetailedFacility(g, terrain, fac);
        if (fac.status !== 'constructing') {
          expect(packBakedFacilityColor(fac)).toBeGreaterThan(0);
        }
      }
    }
    drawDynamicFacilityStatusOverlay(g, terrain, snap, { animTimeMs: 500 });
    g.destroy();

    // 预画图集查询表包含非道路设施颜色
    const bakedLookup = buildBakedBuildingColorLookup(snap);
    expect(bakedLookup(tileIndexOf(19, 23, SIM_MAP_SIZE))).toBeGreaterThan(0);
    expect(bakedLookup(tileIndexOf(17, 21, SIM_MAP_SIZE))).toBeGreaterThan(0);

    // BuildingLayer 分块绘制统计包含全部非道路设施（17 座）
    const layer = new BuildingLayer(terrain);
    layer.setSnapshot(snap);
    layer.update(
      [
        { cx: 1, cy: 1, index: 17 },
        { cx: 2, cy: 1, index: 18 },
        { cx: 3, cy: 3, index: 51 },
      ],
      'detailed',
    );
    expect(layer.getStats().facilityCount).toBe(17);
    expect(layer.getStats().visibleChunkGraphicsCount).toBeGreaterThan(0);
    layer.setFrozenTimeMs(500);
    layer.tick(16);

    // 仅存在未连路红标（无预算浮动表情）时，tick 仅 O(1) 更新红标图层 alpha，不重绘主覆盖层
    const snapNoEmoji = session.getRenderSnapshot(12_000);
    expect(snapNoEmoji.disconnectedFacilityIds).toContain(16);
    expect(snapNoEmoji.budgetEmojiEvents).toHaveLength(0);
    layer.refreshOverlay(snapNoEmoji);
    layer.setFrozenTimeMs(null);
    const overlayG = layer.view.getChildByLabel('city-building-overlay') as Graphics;
    const warnG = layer.view.getChildByLabel('city-building-disconnect-warn') as Graphics;
    const clearOverlaySpy = vi.spyOn(overlayG, 'clear');
    const clearWarnSpy = vi.spyOn(warnG, 'clear');
    const alphaBefore = warnG.alpha;
    layer.tick(250);
    expect(clearOverlaySpy).not.toHaveBeenCalled();
    expect(clearWarnSpy).not.toHaveBeenCalled();
    expect(warnG.alpha).not.toBe(alphaBefore);
    layer.destroy();
  });
});

describe('service-overlays 与 CityMapView：F2/F2a/F2b、F3、F5、F6、D6/D15 预览与 E4/E7/E11/E12 高亮', () => {
  it('完整支持 F2/F2a/F2b、F3、F5、F6 覆盖层与固定时钟冻结，且只读不修改 game 状态', () => {
    const terrain = makeRenderTestTerrain();
    const session = createCitySimSession({ terrain, level: 8, money: 10_000_000 });
    const st = session.getState();
    addRoadSegment(st, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 16 }, (_, i) => tileIndexOf(20 + i, 24, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(st, makeFacility(10, 'public_service', 'policeStation', { x: 21, y: 22 }));
    upsertFacility(st, makeFacility(11, 'public_service', 'elementarySchool', { x: 24, y: 22 }));
    upsertFacility(st, makeFacility(12, 'utility_plant', 'waterPlant', { x: 17, y: 23 }));
    upsertFacility(st, makeFacility(13, 'utility_plant', 'thermalPowerPlant', { x: 27, y: 22 }));
    upsertFacility(st, makeFacility(14, 'waste_site', 'waste_site', { x: 30, y: 22, w: 1, d: 1 }));
    upsertFacility(st, makeFacility(15, 'park', 'park', { x: 20, y: 25, w: 2, d: 2 }));
    upsertFacility(
      st,
      makeFacility(16, 'reward_building', 'wetland_park', { x: 17, y: 27, w: 6, d: 6 }),
    );
    upsertBuilding(st, makeBuilding(101, 'residential', 22, 25));
    upsertBuilding(st, makeBuilding(102, 'residential', 33, 25));
    upsertBuilding(st, makeBuilding(103, 'industrial', 31, 25));

    rebuildRoadGridAndGraph(st, BALANCE_CONFIG_V1);
    recomputeServiceCoverage(st, BALANCE_CONFIG_V1);
    recomputeUtilities(st, BALANCE_CONFIG_V1);
    recomputeEnvironmentField(st, session.getTerrainView(), BALANCE_CONFIG_V1);
    session.notifyStateMutated(undefined, 50_000);

    const versionBefore = session.getVersion();
    const snap = session.getRenderSnapshot(50_000);

    // 最差满意度用深橙，不用红
    expect(SATISFACTION_TIER_COLORS[0]).toBe(0xc2410c);
    expect(computeServiceBlinkAlpha(SERVICE_BLINK_PERIOD_MS / 2)).toBeCloseTo(0.85, 2);

    const overlay = new ServiceOverlay(terrain);
    overlay.setSnapshot(snap);
    overlay.update([
      { cx: 1, cy: 1, index: 17 },
      { cx: 2, cy: 1, index: 18 },
    ]);

    // F2 警察 / 学校 (F2a) / 垃圾 (F2b)
    overlay.setDataView('service', 'police');
    expect(overlay.getStats().renderedCount).toBe(2);
    overlay.setDataView('service', 'school');
    expect(overlay.getStats().renderedCount).toBe(2);
    overlay.setDataView('service', 'waste');
    expect(overlay.getStats().renderedCount).toBeGreaterThan(0);

    // F3 水电燃气
    overlay.setDataView('utilities');
    expect(overlay.getStats().renderedCount).toBe(3);

    // F5 满意度
    overlay.setDataView('satisfaction');
    expect(overlay.getStats().renderedCount).toBe(2);

    // F6 环境
    overlay.setDataView('environment');
    expect(overlay.getStats().renderedCount).toBeGreaterThan(0);

    // 波纹动画步进期间仅重绘波纹层，不再清空静态层与闪烁层
    const staticG = overlay.view.getChildByLabel('city-service-overlay-static') as Graphics;
    const flashG = overlay.view.getChildByLabel('city-service-overlay-flash') as Graphics;
    const rippleG = overlay.view.getChildByLabel('city-service-overlay-ripple') as Graphics;
    const staticClearSpy = vi.spyOn(staticG, 'clear');
    const flashClearSpy = vi.spyOn(flashG, 'clear');
    const rippleClearSpy = vi.spyOn(rippleG, 'clear');
    overlay.tick(100);
    expect(staticClearSpy).not.toHaveBeenCalled();
    expect(flashClearSpy).not.toHaveBeenCalled();
    expect(rippleClearSpy).toHaveBeenCalledTimes(1);

    // 冻结时钟捕获峰值帧
    overlay.setFrozenTimeMs(600);
    expect(staticClearSpy).not.toHaveBeenCalled();
    expect(flashClearSpy).not.toHaveBeenCalled();
    expect(rippleClearSpy).toHaveBeenCalledTimes(2);
    expect(overlay.getStats().frozenTimeMs).toBe(600);
    overlay.tick(100);
    expect(overlay.getStats().blinkAlpha).toBeCloseTo(0.85, 2);

    // D6 / D15 / D9 预览与 E4 / E7 / E11 / E12 选中高亮
    const placePreview = previewPlaceFacility(
      st,
      session.getTerrainView(),
      {
        kind: 'public_service',
        subtype: 'fireStation',
        level: 1,
        anchorX: 25,
        anchorY: 25,
        cityClimate: 'temperate',
      },
      BALANCE_CONFIG_V1,
    );
    const brushPreview = previewFacilityBrush(
      st,
      session.getTerrainView(),
      { kind: 'park', rect: { x0: 24, y0: 28, x1: 25, y1: 29 } },
      BALANCE_CONFIG_V1,
    );
    const demolishPreview = previewFacilityDemolish(st, 10, BALANCE_CONFIG_V1);

    overlay.setBuildPreview({
      facilityPlacePreview: placePreview,
      facilityBrushPreview: brushPreview,
      facilityDemolishPreview: demolishPreview,
      facilityValidHighlightTiles: [tileIndexOf(17, 20, SIM_MAP_SIZE)],
    });
    expect(overlay.getStats().hasFacilityPreview).toBe(true);

    for (const facId of [10, 12, 14, 15, 16]) {
      const fac = snap.facilities.find((item) => item.id === facId);
      const detail = session.getFacilityDetail(facId);
      expect(fac).toBeDefined();
      expect(detail).not.toBeNull();
      if (fac && detail) {
        overlay.setSelectedFacility({ facility: fac, detail });
        expect(overlay.getStats().hasSelectedFacility).toBe(true);
      }
    }

    // 确认 render 绝不修改 game 状态
    expect(session.getVersion()).toBe(versionBefore);
    overlay.destroy();

    // CityMapView 集成接口检查
    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    mapView.setSimSnapshot(snap);
    mapView.setDataView('service', 'hospital');
    mapView.setServiceOverlayFrozenTime(600);
    const bounds = mapView.getVisibleTileBounds();
    expect(bounds.maxX).toBeGreaterThanOrEqual(bounds.minX);
    expect(bounds.maxY).toBeGreaterThanOrEqual(bounds.minY);
    expect(mapView.getRenderStats().serviceOverlay.mode).toBe('service');
    expect(mapView.getRenderStats().serviceOverlay.serviceSubMode).toBe('hospital');
    mapView.destroy();
  });

  it('F6 波纹源受 MAX_ENV_RIPPLE_SOURCES 上限保护且设施按视野裁剪；setSnapshot 脏键去重；F3 Lv1-3 不误标缺气', () => {
    const terrain = makeRenderTestTerrain();
    // 1. F3 Lv1-3 住宅供齐水电（hasGas=false）不应闪烁灰闪，升至 Lv4 后才标缺气闪烁
    const lv2Session = createCitySimSession({ terrain, level: 2, money: 5_000_000 });
    const lv2St = lv2Session.getState();
    addRoadSegment(lv2St, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(20 + i, 24, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(lv2St, makeFacility(1, 'utility_plant', 'groundwaterPlant', { x: 20, y: 22 }));
    upsertFacility(lv2St, makeFacility(2, 'utility_plant', 'windPowerPlant', { x: 23, y: 22 }));
    upsertBuilding(lv2St, makeBuilding(10, 'residential', 22, 25));
    rebuildRoadGridAndGraph(lv2St, BALANCE_CONFIG_V1);
    recomputeUtilities(lv2St, BALANCE_CONFIG_V1);
    lv2Session.notifyStateMutated(undefined, 10_000);

    const lv2Snap = lv2Session.getRenderSnapshot(10_000);
    const resItem = lv2Snap.buildings.find((b) => b.id === 10);
    expect(resItem?.hasWater).toBe(true);
    expect(resItem?.hasPower).toBe(true);
    expect(resItem?.hasGas).toBe(false);

    const f3Overlay = new ServiceOverlay(terrain);
    const f3FlashG = f3Overlay.view.getChildByLabel('city-service-overlay-flash') as Graphics;
    const f3FillSpy = vi.spyOn(f3FlashG, 'fill');
    f3Overlay.setSnapshot(lv2Snap);
    f3Overlay.setDataView('utilities');
    expect(f3FillSpy).not.toHaveBeenCalled();

    // 升到 Lv4 解锁燃气后，同一住宅因缺气触发灰闪
    lv2Session.syncMeta({ level: 4 });
    f3Overlay.setSnapshot(lv2Session.getRenderSnapshot(11_000));
    expect(f3FillSpy).toHaveBeenCalled();

    // 2. ServiceOverlay.setSnapshot 脏键去重：仅推进 simTime（核心数据未变）不清空重绘
    const f3StaticG = f3Overlay.view.getChildByLabel('city-service-overlay-static') as Graphics;
    const f3StaticClear = vi.spyOn(f3StaticG, 'clear');
    lv2Session.stepFrame(12_000);
    f3Overlay.setSnapshot(lv2Session.getRenderSnapshot(12_000));
    expect(f3StaticClear).not.toHaveBeenCalled();
    // mode === 'none' 时同样短路
    f3Overlay.setDataView('none');
    f3StaticClear.mockClear();
    lv2Session.syncMeta({ level: 5 });
    f3Overlay.setSnapshot(lv2Session.getRenderSnapshot(13_000));
    expect(f3StaticClear).not.toHaveBeenCalled();
    f3Overlay.destroy();

    // 3. F6 满城全景下波纹源总数严格受限于 MAX_ENV_RIPPLE_SOURCES (64)，且视野外设施被裁剪
    const f6Session = createCitySimSession({ terrain, level: 8, money: 10_000_000 });
    const f6St = f6Session.getState();
    for (let i = 0; i < 80; i += 1) {
      const bx = 20 + (i % 20) * 4;
      const by = 20 + Math.floor(i / 20) * 4;
      upsertBuilding(f6St, makeBuilding(100 + i, 'industrial', bx, by));
    }
    // 放一座视野外设施 (200, 200)
    upsertFacility(
      f6St,
      makeFacility(900, 'utility_plant', 'thermalPowerPlant', { x: 200, y: 200 }),
    );
    recomputeEnvironmentField(f6St, f6Session.getTerrainView(), BALANCE_CONFIG_V1);
    f6St.envExhaustGrid.fill(-30);
    f6St.envScoreGrid.fill(-30);
    f6Session.notifyStateMutated(undefined, 20_000);

    const f6Overlay = new ServiceOverlay(terrain);
    f6Overlay.setSnapshot(f6Session.getRenderSnapshot(20_000));
    // 仅暴露 1 个空分块 (0,0) 时，视野外设施与工业楼被裁剪，仅留 1 个分块尾气代表源
    f6Overlay.update([{ cx: 0, cy: 0, index: 0 }]);
    f6Overlay.setDataView('environment');
    expect(f6Overlay.getStats().rippleSourceCount).toBe(1);

    // 暴露全城 256 个分块时，波纹源严格 <= MAX_ENV_RIPPLE_SOURCES (64)
    const allChunks = Array.from({ length: 256 }, (_, idx) => ({
      cx: idx % 16,
      cy: Math.floor(idx / 16),
      index: idx,
    }));
    f6Overlay.update(allChunks);
    expect(f6Overlay.getStats().rippleSourceCount).toBe(MAX_ENV_RIPPLE_SOURCES);
    f6Overlay.destroy();
  });
});
