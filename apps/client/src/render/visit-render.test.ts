import {
  buildVisitSnapshotFromSave,
  createGoldenTestTerrain,
  createInitialCitySave,
  SIM_MAP_SIZE,
  type VisitSnapshotData,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { installMockCanvasAdapter } from '../ui/test-helpers';
import { createCityMapView } from './city-map-view';
import { ZOOM_TIERS } from './map-camera';
import { createVisitCityView } from './visit-city-view';
import { createLv1EmptyLandThumbnail, createVisitThumbnail, toSepiaGray } from './visit-thumbnail';

function makeTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 909,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeRichSnapshot(): VisitSnapshotData {
  const save = createInitialCitySave();
  const base = buildVisitSnapshotFromSave(save, { level: 4, climate: 'temperate' });
  base.zones.fill(1, 10 * 256 + 10, 10 * 256 + 18);
  base.roads.push({
    id: 1,
    grade: 'two_lane',
    elevated: false,
    tiles: [12 * 256 + 10, 12 * 256 + 11, 12 * 256 + 12, 12 * 256 + 13],
  });
  base.rails.push({
    id: 2,
    tiles: [15 * 256 + 10, 15 * 256 + 11, 15 * 256 + 12],
  });
  base.buildings.push({
    id: 101,
    type: 'residential',
    category: 'low_house',
    variant: 0,
    styleSeed: 7,
    anchorX: 20,
    anchorY: 20,
    width: 2,
    height: 2,
    stars: 3,
    density: 'medium',
    residentsOrJobs: 84,
  });
  base.farms.push({
    id: 102,
    category: 'wheat',
    variant: 0,
    anchorX: 26,
    anchorY: 20,
    width: 3,
    height: 3,
    stars: 2,
  });
  base.facilities.push({
    id: 103,
    kind: 'utility_plant',
    subtype: 'water_plant',
    level: 2,
    anchorX: 32,
    anchorY: 20,
    width: 2,
    height: 2,
  });
  base.areas.push({
    kind: 'park',
    tiles: [24 * 256 + 20, 24 * 256 + 21],
  });
  return base;
}

describe('参观快照缩略图（visit-thumbnail）与只读灰色地图（visit-city-view）', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('toSepiaGray 将彩色像素映射为微暖棕灰调', () => {
    const gray = toSepiaGray(0x4aa8de);
    const r = (gray >> 16) & 0xff;
    const g = (gray >> 8) & 0xff;
    const b = gray & 0xff;
    expect(r).toBeGreaterThanOrEqual(g);
    expect(g).toBeGreaterThanOrEqual(b);
    expect(r - b).toBeLessThanOrEqual(12);
  });

  it('createVisitThumbnail 覆盖彩色/灰阶与快照/地形各种缺失组合均不崩溃，且 Lv1 空地缩略图正常渲染', () => {
    const terrain = makeTerrain();
    const snapshot = makeRichSnapshot();

    const combos = [
      { terrain, visitSnapshot: snapshot, grayscale: false },
      { terrain, visitSnapshot: snapshot, grayscale: true },
      { terrain, visitSnapshot: null, grayscale: true },
      { terrain: null, visitSnapshot: snapshot, grayscale: true },
      { terrain: null, visitSnapshot: null, grayscale: false },
      { terrain: null, visitSnapshot: null, grayscale: true },
    ];

    for (const combo of combos) {
      const thumb = createVisitThumbnail({
        width: 160,
        height: 110,
        cornerRadius: 8,
        ...combo,
      });
      expect(thumb.view.children.length).toBeGreaterThan(0);
      expect(thumb.view.label).toBe(
        combo.grayscale ? 'visit-thumbnail-gray' : 'visit-thumbnail-color',
      );
      thumb.destroy();
    }

    const emptyLand = createLv1EmptyLandThumbnail(150, 110, 8);
    expect(emptyLand.view.label).toBe('lv1-empty-land-thumbnail');
    expect(emptyLand.view.children.length).toBeGreaterThan(0);
    emptyLand.destroy();

    // palette 参数：默认 sepia，显式 color/sepia 覆盖
    const defaultSepia = createVisitThumbnail({
      width: 120,
      height: 80,
      terrain,
      visitSnapshot: snapshot,
    });
    expect(defaultSepia.view.label).toBe('visit-thumbnail-gray');
    defaultSepia.destroy();

    const explicitColor = createVisitThumbnail({
      width: 120,
      height: 80,
      terrain,
      visitSnapshot: snapshot,
      palette: 'color',
    });
    expect(explicitColor.view.label).toBe('visit-thumbnail-color');
    explicitColor.destroy();

    const explicitSepia = createVisitThumbnail({
      width: 120,
      height: 80,
      terrain,
      visitSnapshot: snapshot,
      palette: 'sepia',
    });
    expect(explicitSepia.view.label).toBe('visit-thumbnail-gray');
    explicitSepia.destroy();
  });

  it('createVisitCityView 支持灰阶 2.5D 渲染、滚轮缩放与建筑/农田/设施只读拾取（无资金与税率）', () => {
    const terrain = makeTerrain();
    const snapshot = makeRichSnapshot();
    const onSelect = vi.fn();
    const viewer = createVisitCityView({
      viewport: { width: 390, height: 844 },
      terrain,
      visitSnapshot: snapshot,
      onSelectTarget: onSelect,
    });

    const zoomBefore = viewer.camera.getState().zoom;
    viewer.handleWheelZoom({ x: 195, y: 422, deltaY: -240 });
    expect(viewer.camera.getState().zoom).toBeGreaterThan(zoomBefore);

    const bHit = viewer.hitTestTile(20, 20);
    expect(bHit).toMatchObject({
      kind: 'building',
      title: '住宅建筑',
      stars: 3,
      populationOrJobs: 84,
      isResidential: true,
      satisfactionMood: snapshot.satisfactionTier,
    });
    // 严禁暴露税率、资金或库存字段
    expect(bHit).not.toHaveProperty('money');
    expect(bHit).not.toHaveProperty('tax');
    expect(bHit).not.toHaveProperty('inventory');

    expect(viewer.hitTestTile(27, 21)).toMatchObject({ kind: 'farm', title: '农田', stars: 2 });
    expect(viewer.hitTestTile(32, 20)).toMatchObject({ kind: 'facility', title: '水厂' });
    expect(viewer.hitTestTile(100, 100)).toBeNull();

    viewer.update(16);
    viewer.destroy();

    // 缺失地形与快照的兜底只读视图
    const fallbackViewer = createVisitCityView({
      viewport: { width: 390, height: 844 },
      terrain: null,
      visitSnapshot: null,
    });
    expect(fallbackViewer.hitTestTile(10, 10)).toBeNull();
    fallbackViewer.destroy();
  });

  it('createVisitCityView 支持 I3 彩色模式与 I3a 灰色干线模式（干线模式点地图恒返回 null）', () => {
    const terrain = makeTerrain();
    const snapshot = makeRichSnapshot();
    snapshot.satisfactionTier = 4;

    // I3 彩色实地参观模式
    const colorViewer = createVisitCityView({
      viewport: { width: 390, height: 844 },
      terrain,
      visitSnapshot: snapshot,
      palette: 'color',
      mode: 'full',
    });
    const colorHit = colorViewer.hitTestTile(20, 20);
    expect(colorHit).toMatchObject({
      kind: 'building',
      title: '住宅建筑',
      stars: 3,
      populationOrJobs: 84,
      satisfactionMood: 4,
    });
    expect(colorHit).not.toHaveProperty('money');
    expect(colorHit).not.toHaveProperty('taxRate');
    colorViewer.destroy();

    // I3 彩色模式无地形兜底
    const colorFallback = createVisitCityView({
      viewport: { width: 390, height: 844 },
      terrain: null,
      visitSnapshot: snapshot,
      palette: 'color',
      mode: 'full',
    });
    expect(colorFallback.hitTestTile(20, 20)).not.toBeNull();
    colorFallback.destroy();

    // I3a 灰色“看看”干线模式：仅绘地形与干线，即使传入快照，点选建筑坐标也恒返回 null
    const greyTrunkViewer = createVisitCityView({
      viewport: { width: 390, height: 844 },
      terrain,
      visitSnapshot: snapshot,
      palette: 'sepia',
      mode: 'grey_trunk',
      trunkLines: [
        {
          kind: 'highway',
          points: [
            { x: 10, y: 0 },
            { x: 10, y: 120 },
          ],
        },
        {
          kind: 'rail',
          points: [
            { x: 40, y: 0 },
            { x: 40, y: 160 },
          ],
        },
      ],
    });
    expect(greyTrunkViewer.hitTestTile(20, 20)).toBeNull();
    expect(greyTrunkViewer.hitTestTile(32, 20)).toBeNull();
    expect(greyTrunkViewer.hitTestScreen(195, 422)).toBeNull();
    greyTrunkViewer.update(16);
    greyTrunkViewer.destroy();
  });

  it('CityMapView.setGraphicsQuality 支持流畅档与标准档切换不抛错', () => {
    const terrain = makeTerrain();
    const mapView = createCityMapView({
      terrain,
      viewport: { width: 390, height: 844 },
    });
    mapView.setCameraInstant(0, 2048, ZOOM_TIERS.district);
    mapView.setGraphicsQuality('smooth');
    mapView.update(16);
    mapView.setGraphicsQuality('standard');
    mapView.update(16);
    mapView.destroy();
  });
});
