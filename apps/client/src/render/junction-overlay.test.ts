import {
  addRoadSegment,
  type CitySimState,
  type IntersectionConversionPreview,
  previewIntersectionConversion,
  rebuildRoadGridAndGraph,
  setIntersectionOverride,
  upsertFacility,
} from '@city-link/sim';
import { Graphics } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import {
  drawJunctionBadges,
  listBadgedJunctions,
  listJunctionFootprints,
} from './junction-overlay';
import { MapCamera } from './map-camera';
import { tileWorldOf } from './path-geometry';
import { RoadLayer } from './road-layer';
import { redrawRoadOverlay, type RoadLayerPreviewInput } from './road-overlay-draw';
import { createFlatTerrain, tileAt } from './road-test-kit';
import { drawRailGhost } from './transport-preview-draw';

const TERRAIN = createFlatTerrain();
const CENTER_TILE = tileAt(40, 40);
const MUTED_FACE = 0xc9ccc6;
const BLOCKED_GHOST = 0x5b646e;

function row(x0: number, x1: number, y: number): number[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => tileAt(x0 + i, y));
}

function column(x: number, y0: number, y1: number): number[] {
  return Array.from({ length: y1 - y0 + 1 }, (_, i) => tileAt(x, y0 + i));
}

function addPark(state: CitySimState): void {
  upsertFacility(state, {
    id: 900,
    kind: 'park',
    subtype: 'park',
    level: 1,
    anchorX: 42,
    anchorY: 42,
    width: 1,
    depth: 1,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

/** 一条横路，`prepare` 在上面再布置别的东西。 */
function createCity(prepare: (state: CitySimState) => void = () => undefined) {
  const session = createCitySimSession({ terrain: TERRAIN, money: 10_000_000, level: 10 });
  const state = session.getState();
  addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: row(30, 50, 40) });
  prepare(state);
  rebuildRoadGridAndGraph(state);
  session.notifyStateMutated();
  const controller = createBuildController({ session, nowMs: () => 0 });
  const drawColumn = (
    x: number,
    [y0, y1]: readonly [number, number],
    tool: 'two_lane' | 'rail_track' = 'two_lane',
  ) => {
    controller.selectTool(tool);
    controller.beginStroke(x, y0);
    controller.updateStroke(x, y1);
    controller.endStroke();
    return controller.getSnapshot(0);
  };
  return { session, state, controller, drawColumn };
}

function addCrossRoad(state: CitySimState): void {
  addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: column(40, 30, 50) });
}

function addRoundabout(state: CitySimState): void {
  addCrossRoad(state);
  setIntersectionOverride(state, CENTER_TILE, 'roundabout');
}

function previewConversion(prepare: (state: CitySimState) => void): IntersectionConversionPreview {
  const { session, state } = createCity((city) => {
    addCrossRoad(city);
    prepare(city);
  });
  const conversion = previewIntersectionConversion(state, session.getTerrainView(), CENTER_TILE);
  if (!conversion) throw new Error('这里应该有路口');
  return conversion;
}

function countFills(g: Graphics, color: number): number {
  return g.context.instructions.filter(
    ({ action, data }) => action === 'fill' && (data.style as { color: number }).color === color,
  ).length;
}

describe('路口的占地', () => {
  it('红绿灯放得下环岛时亮出占地，放不下时逐格标出来，环岛不用亮', () => {
    expect(
      listJunctionFootprints(
        null,
        previewConversion(() => undefined),
      ),
    ).toEqual([{ center: CENTER_TILE }]);
    const [blocked] = listJunctionFootprints(null, previewConversion(addPark));
    expect(blocked?.blockedTiles).toHaveLength(25);
    const roundabout = previewConversion((state) => {
      setIntersectionOverride(state, CENTER_TILE, 'roundabout');
    });
    expect(listJunctionFootprints(null, roundabout)).toEqual([]);
  });

  it('修路时只有选成环岛的路口亮出占地', () => {
    const { controller, drawColumn } = createCity();
    const { roadPreview } = drawColumn(40, [30, 50]);
    expect(listJunctionFootprints(roadPreview, null)).toEqual([]);
    controller.togglePreviewIntersectionKind(CENTER_TILE);
    expect(listJunctionFootprints(controller.getSnapshot(0).roadPreview, null)).toEqual([
      { center: CENTER_TILE },
    ]);
  });

  it('选中路口后地图上有 25 格大的占地，取消选中就没有了', () => {
    const roadLayer = new RoadLayer(TERRAIN);
    const footprint = roadLayer.view.children[0];
    if (!footprint) throw new Error('没有占地图层');
    expect(footprint.label).toBe('city-junction-footprint');
    roadLayer.setSelectedJunction(previewConversion(() => undefined));
    const { width, height } = footprint.getLocalBounds();
    expect([width, height]).toEqual([160, 80]);
    roadLayer.setSelectedJunction(null);
    expect(footprint.getLocalBounds().width).toBe(0);
    roadLayer.destroy();
  });
});

describe('修路时的路口图标', () => {
  it('放不下环岛时，右下角的环岛是灰的', () => {
    const drawBadges = (prepare?: (state: CitySimState) => void): Graphics => {
      const { drawColumn } = createCity(prepare);
      const g = new Graphics();
      drawJunctionBadges(g, TERRAIN, listBadgedJunctions(drawColumn(40, [30, 50])));
      return g;
    };
    expect(countFills(drawBadges(), MUTED_FACE)).toBe(0);
    expect(countFills(drawBadges(addPark), MUTED_FACE)).toBeGreaterThan(0);
  });

  it('图标画在路口上方，点图标能点中', () => {
    const { drawColumn } = createCity();
    const roadLayer = new RoadLayer(TERRAIN);
    roadLayer.setPreview(drawColumn(40, [30, 50]));
    const world = tileWorldOf(TERRAIN, CENTER_TILE);
    const camera = new MapCamera({ width: 390, height: 844 });
    camera.setInstant(world.x, world.y, 1);
    const [marker] = roadLayer.getPreviewIntersectionScreenMarkers(camera);
    expect(marker?.tileIndex).toBe(CENTER_TILE);
    expect(marker?.screenY).toBeLessThan(camera.worldToScreen(world.x, world.y).y);
    const { minY } = roadLayer.junctionBadges.getLocalBounds();
    expect(minY).toBeLessThan(world.y - 20);
    roadLayer.destroy();
  });

  it.each([38, 42])('第 %i 列的新路从环岛占地里穿过，修不成，不冒图标', (x) => {
    const preview = createCity(addRoundabout).drawColumn(x, [35, 45]);
    expect(preview.roadPreview?.intersections).toHaveLength(1);
    expect(listBadgedJunctions(preview)).toEqual([]);
  });
});

describe('环岛占着的格子', () => {
  const drawOverlay = (preview: RoadLayerPreviewInput): Graphics => {
    const g = new Graphics();
    redrawRoadOverlay(g, TERRAIN, null, preview);
    return g;
  };

  it('路的虚影在占地里变灰，占地外照常', () => {
    const { drawColumn } = createCity(addRoundabout);
    expect(countFills(drawOverlay(drawColumn(42, [34, 39])), BLOCKED_GHOST)).toBe(2);
    expect(countFills(drawOverlay(drawColumn(46, [34, 39])), BLOCKED_GHOST)).toBe(0);
  });

  it('铁路的虚影也变灰', () => {
    const { drawColumn } = createCity(addRoundabout);
    const { railPreview, handles, roundaboutBlockedTiles } = drawColumn(42, [34, 39], 'rail_track');
    if (!railPreview) throw new Error('应该有铁路的虚影');
    const g = new Graphics();
    drawRailGhost(g, TERRAIN, railPreview, {
      handles,
      blockedTiles: new Set(roundaboutBlockedTiles),
    });
    expect(countFills(g, BLOCKED_GHOST)).toBe(2);
  });
});

describe('换路口的工地', () => {
  function drawWorks(remainingMs: number): Graphics {
    const { session } = createCity(addCrossRoad);
    const work = {
      constructionId: 1,
      objectId: 77,
      kind: 'upgrade',
      fromLevel: 0,
      toLevel: 0,
      startedAt: 0,
      finishAt: 120_000,
      undoUntil: 10_000,
      paid: 60_000,
      progress: 0.5,
      remainingMs,
      junctionTile: CENTER_TILE,
    } as const;
    const g = new Graphics();
    redrawRoadOverlay(g, TERRAIN, { ...session.getRenderSnapshot(0), constructions: [work] }, null);
    return g;
  }

  it('进度环画在路口上方；马上换好的没有进度环', () => {
    const { minX, maxX, minY, maxY } = drawWorks(60_000).getLocalBounds();
    const world = tileWorldOf(TERRAIN, CENTER_TILE);
    expect((minX + maxX) / 2).toBeCloseTo(world.x, 0);
    expect(minY).toBeGreaterThan(world.y - 40);
    expect(maxY).toBeLessThan(world.y + 5);
    expect(drawWorks(0).context.instructions).toHaveLength(0);
  });
});
