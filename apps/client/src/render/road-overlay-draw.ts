import type {
  BusLinePreview,
  ClearForestPreview,
  DemolishPreview,
  FacilityBrushPreview,
  FacilityDemolishPreview,
  MetroLinePreview,
  PlaceFacilityPreview,
  PlannedInterchangeItem,
  PlannedIntersectionItem,
  PlannedRampItem,
  RailPlanPreview,
  RailStationPreview,
  RoadPlanPreview,
  TileRectInput,
  ZoneBrushPreview,
  ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { PathPreviewHandle, TransitDraftView } from '../game/build-controller';
import type { CompletionFlashItem, ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { WorldPoint } from './map-camera';
import { tileWorldOf } from './path-geometry';
import {
  drawDashedIsoDiamond,
  drawProgressRing,
  resolveConstructionCenterWorld,
  traceIsoDiamond,
} from './road-draw-built';
import { ELEVATED_VISUAL_OFFSET_Y, tileCenterToWorld } from './road-projection';

const OVERLAY_STYLE = {
  validFill: 0x2ecc94,
  validStroke: 0xffffff,
  invalidFill: 0x5b646e,
  invalidCross: 0xd2473a,
  handleFill: 0x4592ee,
  handleStroke: 0xffffff,
  badgeBg: 0x13303d,
  badgeStroke: 0xe9c46a,
  signalDotRed: 0xe74c3c,
  signalDotGreen: 0x3fa75a,
  roundaboutGreen: 0x57a65b,
  goldGlow: 0xffd94a,
  goldStroke: 0xe9c46a,
  dangerRed: 0xd2473a,
  forestOrange: 0xf08c2e,
  forestBorder: 0xffb766,
  flashGold: 0xffe066,
} as const;

const HANDLE_WORLD_RADIUS = 8;
const INTERSECTION_BADGE_RADIUS = 7.5;
/** 进度环画在工地中心上方多高。 */
const PROGRESS_RING_LIFT = 10;

/** 传入 `RoadLayer` / `CityMapView` 的只读建造预览包（可由 `ReadonlyBuildStateSnapshot` 直接组装）。 */
export interface RoadLayerPreviewInput {
  readonly roadPreview: RoadPlanPreview | null;
  readonly handles: readonly PathPreviewHandle[];
  readonly clearForestRect: TileRectInput | null;
  readonly clearForestPreview: ClearForestPreview | null;
  readonly demolishPreview: DemolishPreview | null;
  readonly zonePreview?: ZoneBrushPreview | null;
  readonly zoneDemolishPreview?: ZoneOrBuildingDemolishPreview | null;
  readonly facilityPlacePreview?: PlaceFacilityPreview | null;
  readonly facilityBrushPreview?: FacilityBrushPreview | null;
  readonly facilityDemolishPreview?: FacilityDemolishPreview | null;
  readonly facilityValidHighlightTiles?: readonly number[];
  readonly railPreview?: RailPlanPreview | null;
  readonly railStationPreview?: RailStationPreview | null;
  readonly busPreview?: BusLinePreview | null;
  readonly metroPreview?: MetroLinePreview | null;
  readonly transitDraft?: TransitDraftView | null;
  readonly undergroundVisible?: boolean;
}

/** 绘制单个非法格子的灰暗底块与红色叉标。 */
export function drawInvalidTileCross(g: Graphics, pt: WorldPoint): void {
  traceIsoDiamond(g, pt.x, pt.y, 0.94);
  g.fill({ color: OVERLAY_STYLE.invalidFill, alpha: 0.56 });
  g.moveTo(pt.x - 5, pt.y - 3.5);
  g.lineTo(pt.x + 5, pt.y + 3.5);
  g.moveTo(pt.x + 5, pt.y - 3.5);
  g.lineTo(pt.x - 5, pt.y + 3.5);
  g.stroke({ color: OVERLAY_STYLE.invalidCross, width: 2 });
}

/** 绘制道路预览虚影（青绿有效 / 灰红非法）。 */
function drawRoadPreviewTiles(g: Graphics, terrain: TerrainData, preview: RoadPlanPreview): void {
  const lift = preview.elevated ? ELEVATED_VISUAL_OFFSET_Y : 0;
  for (const tile of preview.tiles) {
    const pt = tileCenterToWorld(terrain, tile.x, tile.y, lift);
    if (!tile.valid) {
      drawInvalidTileCross(g, pt);
      continue;
    }
    traceIsoDiamond(g, pt.x, pt.y, 0.92);
    g.fill({ color: OVERLAY_STYLE.validFill, alpha: 0.42 });
    drawDashedIsoDiamond(g, pt.x, pt.y, OVERLAY_STYLE.validStroke, 0.92);
  }
}

/** 绘制自动匝道金色发光虚影（D4），地形不合法时画灰红叉。 */
function drawPlannedRamps(
  g: Graphics,
  terrain: TerrainData,
  ramps: readonly PlannedRampItem[],
): void {
  for (const ramp of ramps) {
    const cx = ramp.anchorX + Math.floor(ramp.width / 2);
    const cy = ramp.anchorY + Math.floor(ramp.depth / 2);
    const center = tileCenterToWorld(terrain, cx, cy, 0);
    const rx = Math.max(12, (ramp.width + ramp.depth) * 4.2);
    const ry = rx * 0.5;

    if (ramp.status !== 'valid') {
      g.ellipse(center.x, center.y, rx * 0.65, ry * 0.65);
      g.fill({ color: OVERLAY_STYLE.invalidFill, alpha: 0.45 });
      drawInvalidTileCross(g, center);
      continue;
    }

    g.ellipse(center.x, center.y, rx * 0.72, ry * 0.72);
    g.fill({ color: OVERLAY_STYLE.goldGlow, alpha: 0.34 });
    g.stroke({ color: OVERLAY_STYLE.goldGlow, width: 2.4 });
  }
}

/** 绘制自动立交轮廓虚影（D12 喇叭 / 苜蓿叶模板）。 */
function drawPlannedInterchanges(
  g: Graphics,
  terrain: TerrainData,
  interchanges: readonly PlannedInterchangeItem[],
): void {
  for (const ic of interchanges) {
    const cx = ic.anchorX + Math.floor(ic.width / 2);
    const cy = ic.anchorY + Math.floor(ic.depth / 2);
    const center = tileCenterToWorld(terrain, cx, cy, 0);
    const rx = Math.max(22, (ic.width + ic.depth) * 4.8);
    const ry = rx * 0.5;

    if (ic.status !== 'valid') {
      g.ellipse(center.x, center.y, rx * 0.78, ry * 0.78);
      g.fill({ color: OVERLAY_STYLE.invalidFill, alpha: 0.45 });
      drawInvalidTileCross(g, center);
      continue;
    }

    g.ellipse(center.x, center.y, rx * 0.85, ry * 0.85);
    g.fill({ color: OVERLAY_STYLE.goldGlow, alpha: 0.28 });
    g.stroke({ color: OVERLAY_STYLE.goldGlow, width: 2.6 });

    const loops =
      ic.template === 'cloverleaf'
        ? ([
            [-rx * 0.36, 0],
            [rx * 0.36, 0],
            [0, -ry * 0.36],
            [0, ry * 0.36],
          ] as const)
        : ([
            [-rx * 0.32, 0],
            [rx * 0.28, -ry * 0.18],
          ] as const);
    for (const [ox, oy] of loops) {
      g.circle(center.x + ox, center.y + oy, Math.max(5, ry * 0.25));
      g.stroke({ color: OVERLAY_STYLE.goldStroke, width: 1.8 });
    }
  }
}

/** 绘制新路口推荐图标圆标（红绿灯 / 环岛，D3）。 */
function drawPlannedIntersectionBadges(
  g: Graphics,
  terrain: TerrainData,
  intersections: readonly PlannedIntersectionItem[],
): void {
  for (const inter of intersections) {
    const pt = tileCenterToWorld(terrain, inter.x, inter.y, 0);
    const badgeY = pt.y - 10;
    g.circle(pt.x, badgeY, INTERSECTION_BADGE_RADIUS);
    g.fill({ color: inter.valid ? OVERLAY_STYLE.badgeBg : OVERLAY_STYLE.invalidFill, alpha: 0.92 });
    g.stroke({
      color: inter.valid ? OVERLAY_STYLE.badgeStroke : OVERLAY_STYLE.invalidCross,
      width: 1.6,
    });

    if (!inter.valid) {
      g.moveTo(pt.x - 3, badgeY - 3).lineTo(pt.x + 3, badgeY + 3);
      g.moveTo(pt.x + 3, badgeY - 3).lineTo(pt.x - 3, badgeY + 3);
      g.stroke({ color: OVERLAY_STYLE.invalidCross, width: 1.6 });
    } else if (inter.kind === 'roundabout') {
      g.circle(pt.x, badgeY, 3.6);
      g.fill({ color: OVERLAY_STYLE.roundaboutGreen });
      g.stroke({ color: OVERLAY_STYLE.validStroke, width: 1.2 });
    } else {
      g.circle(pt.x - 2, badgeY, 1.6).fill({ color: OVERLAY_STYLE.signalDotRed });
      g.circle(pt.x + 2, badgeY, 1.6).fill({ color: OVERLAY_STYLE.signalDotGreen });
    }
  }
}

/** 绘制松手后的可拖把手；道路是蓝底白边，铁路和地铁是白底彩边。 */
export function drawPreviewHandles(
  g: Graphics,
  terrain: TerrainData,
  handles: readonly PathPreviewHandle[],
  style: { readonly fill: number; readonly stroke: number; readonly lift: number },
): void {
  for (const handle of handles) {
    const pt = tileCenterToWorld(terrain, handle.x, handle.y, style.lift);
    g.circle(pt.x, pt.y, HANDLE_WORLD_RADIUS);
    g.fill({ color: style.fill, alpha: 0.92 });
    g.stroke({ color: style.stroke, width: 2.2 });
  }
}

/** 用红色虚线框出一批要拆的格子。 */
function drawDangerTiles(
  g: Graphics,
  terrain: TerrainData,
  tiles: Iterable<number>,
  lift: number,
): void {
  for (const tile of tiles) {
    const pt = tileWorldOf(terrain, tile, lift);
    traceIsoDiamond(g, pt.x, pt.y, 0.96);
    g.fill({ color: OVERLAY_STYLE.dangerRed, alpha: 0.3 });
    drawDashedIsoDiamond(g, pt.x, pt.y, OVERLAY_STYLE.dangerRed, 0.98);
  }
}

function drawHighlightedBuildings(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  buildingIds: ReadonlySet<number>,
): void {
  if (buildingIds.size === 0) return;
  for (const b of snapshot.buildings) {
    if (!buildingIds.has(b.id)) continue;
    for (let dy = 0; dy < b.depth; dy += 1) {
      for (let dx = 0; dx < b.width; dx += 1) {
        const pt = tileCenterToWorld(terrain, b.anchorX + dx, b.anchorY + dy, 0);
        traceIsoDiamond(g, pt.x, pt.y, 0.96);
        g.fill({ color: OVERLAY_STYLE.dangerRed, alpha: 0.25 });
        drawDashedIsoDiamond(g, pt.x, pt.y, OVERLAY_STYLE.dangerRed, 0.98);
      }
    }
  }
}

/** 只高亮选中的几段路，同一条路的其余部分不画。 */
function drawHighlightedRoadSections(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  sections: NonNullable<DemolishPreview['roadSections']>,
): void {
  for (const { roadId, tiles } of sections) {
    const road = snapshot.roads.find(({ id }) => id === roadId);
    if (road) drawDangerTiles(g, terrain, tiles, road.elevated ? ELEVATED_VISUAL_OFFSET_Y : 0);
  }
}

function drawHighlightedFacilities(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  facilityIds: ReadonlySet<number>,
): void {
  if (facilityIds.size === 0) return;
  for (const fac of snapshot.facilities) {
    if (!facilityIds.has(fac.id)) continue;
    const pt = tileCenterToWorld(
      terrain,
      fac.anchorX + Math.floor(fac.width / 2),
      fac.anchorY + Math.floor(fac.depth / 2),
      0,
    );
    drawDashedIsoDiamond(g, pt.x, pt.y, OVERLAY_STYLE.dangerRed, Math.max(1, fac.width * 0.7));
  }
}

/** 预览里会被征收、拆掉或断路的楼。 */
export function collectDangerBuildingIds(preview: RoadLayerPreviewInput): Set<number> {
  const { roadPreview, railPreview, railStationPreview, metroPreview, demolishPreview } = preview;
  return new Set([
    ...[roadPreview, railPreview, railStationPreview, metroPreview].flatMap(
      (plan) => plan?.expropriatedBuildingIds ?? [],
    ),
    ...(demolishPreview?.buildingIds ?? []),
    ...(demolishPreview?.disconnectedBuildingIds ?? []),
  ]);
}

/** 高亮被征收或拆除选中的建筑/设施/路段/铁轨（红色虚线描边）。 */
function drawExpropriationAndDemolishHighlights(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  preview: RoadLayerPreviewInput,
): void {
  if (!snapshot) return;
  drawHighlightedBuildings(g, terrain, snapshot, collectDangerBuildingIds(preview));
  const demolish = preview.demolishPreview;
  if (!demolish) return;
  drawHighlightedRoadSections(g, terrain, snapshot, demolish.roadSections ?? []);
  for (const { tiles } of demolish.railSections ?? []) drawDangerTiles(g, terrain, tiles, 0);
  const facilityIds = [...demolish.facilityIds, ...(demolish.blockingStationIds ?? [])];
  drawHighlightedFacilities(g, terrain, snapshot, new Set(facilityIds));
}

/** 绘制清森林刷子橙色半透明选框（D15）。 */
function drawClearForestOverlay(
  g: Graphics,
  terrain: TerrainData,
  clearForestPreview: ClearForestPreview | null,
): void {
  if (!clearForestPreview) return;
  for (const tile of clearForestPreview.forestTiles) {
    const pt = tileWorldOf(terrain, tile);
    traceIsoDiamond(g, pt.x, pt.y, 0.92);
    g.fill({ color: OVERLAY_STYLE.forestOrange, alpha: 0.44 });
    g.stroke({ color: OVERLAY_STYLE.forestBorder, width: 1.4 });
  }
}

/** 铁轨和线路的工地中心：走向正中间的那一格。 */
function resolveTrackCenterWorld(
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  objectId: number,
): WorldPoint | null {
  const { rails, transitLines } = snapshot.transport.lists;
  const tiles =
    rails.find(({ id }) => id === objectId)?.tiles ??
    transitLines.find(({ id }) => id === objectId)?.path;
  const middle = tiles?.[Math.floor(tiles.length / 2)];
  return middle === undefined ? null : tileWorldOf(terrain, middle);
}

/** 绘制在建工地动态进度环与 400 ms 完工金色脉动闪光。 */
function drawActiveConstructionsAndFlashes(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
): void {
  if (!snapshot) return;
  if (snapshot.constructions.length > 0) {
    const roadsById = new Map(snapshot.roads.map((r) => [r.id, r]));
    const facsById = new Map(snapshot.facilities.map((f) => [f.id, f]));
    for (const c of snapshot.constructions) {
      if (c.kind === 'demolish') continue;
      const center =
        resolveConstructionCenterWorld(terrain, c, roadsById, facsById) ??
        resolveTrackCenterWorld(terrain, snapshot, c.objectId);
      if (center) drawProgressRing(g, center.x, center.y - PROGRESS_RING_LIFT, c.progress);
    }
  }
  drawCompletionFlashes(g, terrain, snapshot.completionFlashes);
}

function drawCompletionFlashes(
  g: Graphics,
  terrain: TerrainData,
  flashes: readonly CompletionFlashItem[],
): void {
  for (const flash of flashes) {
    if (flash.intensity <= 0) continue;
    const alpha = Math.min(0.75, flash.intensity * 0.75);
    for (const tile of flash.tiles) {
      const pt = tileWorldOf(terrain, tile);
      traceIsoDiamond(g, pt.x, pt.y, 0.96);
      g.fill({ color: OVERLAY_STYLE.flashGold, alpha });
    }
  }
}

/** 统一重绘动态叠层（工地进度环、完工闪光、道路虚影、把手、路口标、匝道/立交、清森林与征收/拆除高亮）。 */
export function redrawRoadOverlay(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  preview: RoadLayerPreviewInput | null,
): void {
  g.clear();
  drawActiveConstructionsAndFlashes(g, terrain, snapshot);
  if (!preview) return;

  if (preview.roadPreview) {
    drawRoadPreviewTiles(g, terrain, preview.roadPreview);
    drawPlannedRamps(g, terrain, preview.roadPreview.ramps);
    drawPlannedInterchanges(g, terrain, preview.roadPreview.interchanges);
    drawPlannedIntersectionBadges(g, terrain, preview.roadPreview.intersections);
    drawPreviewHandles(g, terrain, preview.handles, {
      fill: OVERLAY_STYLE.handleFill,
      stroke: OVERLAY_STYLE.handleStroke,
      lift: preview.roadPreview.elevated ? ELEVATED_VISUAL_OFFSET_Y : 0,
    });
  }
  drawClearForestOverlay(g, terrain, preview.clearForestPreview);
  drawExpropriationAndDemolishHighlights(g, terrain, snapshot, preview);
}
