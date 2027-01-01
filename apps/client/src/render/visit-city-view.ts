/**
 * 只读参观 2.5D 地图查看器（共用支持 I3 好友彩色实地参观、I3a 灰色“看看”干线浏览与 I3b 历史城市灰色查看）。
 *
 * 复用 `MapCamera` 与 `attachMapGestures` 提供单指平移、双指捏合缩放与滚轮缩放：
 * - `mode: 'full', palette: 'color'`（I3）：彩色地形、河流、分区、路网与 2.5D 建筑，点选返回只读气泡（含满意度表情分档，严禁税/资金/库存）；
 * - `mode: 'full', palette: 'sepia'`（I3b）：棕灰只读历史视图；
 * - `mode: 'grey_trunk'`（I3a）：仅绘灰色地形、河流与高速/铁路干线，不画普通路与楼宇，点地图恒返回 `null`。
 */

import type { NeighborTrunkLine } from '@city-link/protocol';
import type {
  VisitBuildingRecord,
  VisitFacilityRecord,
  VisitFarmRecord,
  VisitSnapshotData,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { BufferImageSource, Container, Graphics, Rectangle, Sprite, Texture } from 'pixi.js';
import type { Viewport, WheelZoomEvent } from '../platform/types';
import {
  CITY_CENTER_WORLD,
  MAP_SIZE,
  MapCamera,
  type MapCameraState,
  TILE_W,
  tileToWorld,
  type WorldPoint,
  worldToTile,
  ZOOM_TIERS,
} from './map-camera';
import { attachMapGestures } from './map-gesture';
import { MAX_RAIL_SLEEPERS_PER_NEIGHBOR, MAX_RENDER_TRUNK_POINTS } from './neighbor-gray-map';
import { FULL_TERRAIN_RASTER_SIZE, rasterizeTerrain } from './terrain-raster';
import { applySepiaGrayToPixels, toSepiaGray } from './visit-thumbnail';

/** 参观视图调色板：彩色（I3）或棕灰（I3a / I3b）。 */
export type VisitCityPalette = 'color' | 'sepia';

/** 参观视图渲染模式：完整建筑快照（I3 / I3b）或仅灰色地形加干线（I3a）。 */
export type VisitCityViewMode = 'full' | 'grey_trunk';

/** 点中只读目标时返回的气泡数据（严禁包含税、资金、库存或操作）。 */
export interface VisitInspectTarget {
  readonly kind: 'building' | 'farm' | 'facility';
  readonly title: string;
  readonly category: string;
  readonly stars?: number;
  readonly populationOrJobs?: number;
  readonly isResidential?: boolean;
  /** 满意度分档（0..4，来自 CTVS v1 公开头部，供 I3 气泡展示表情）。 */
  readonly satisfactionMood?: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly screenX: number;
  readonly screenY: number;
}

export interface VisitCityViewOptions {
  readonly viewport: Pick<Viewport, 'width' | 'height'>;
  readonly terrain: TerrainData | null;
  readonly visitSnapshot: VisitSnapshotData | null;
  /** 调色板（默认 `'sepia'` 兼容 #39 历史城市查看）。 */
  readonly palette?: VisitCityPalette;
  /** 渲染模式（默认 `'full'`；I3a 灰色“看看”模式传 `'grey_trunk'`）。 */
  readonly mode?: VisitCityViewMode;
  /** `mode === 'grey_trunk'` 时叠加展示的高速与铁路干线折线。 */
  readonly trunkLines?: readonly NeighborTrunkLine[];
  readonly isOverlayOpen?: () => boolean;
  readonly onDismissOverlay?: () => void;
  readonly onSelectTarget?: (target: VisitInspectTarget | null) => void;
  readonly onCameraChange?: (state: MapCameraState) => void;
  readonly subscribeWheelZoom?: (listener: (event: WheelZoomEvent) => void) => () => void;
}

export interface VisitCityViewHandle {
  readonly view: Container;
  readonly camera: MapCamera;
  hitTestTile(tileX: number, tileY: number): VisitInspectTarget | null;
  hitTestScreen(screenX: number, screenY: number): VisitInspectTarget | null;
  handleWheelZoom(event: WheelZoomEvent): void;
  update(deltaMs: number): void;
  destroy(): void;
}

interface BoxTone {
  readonly top: number;
  readonly left: number;
  readonly right: number;
}

interface VisitSceneTheme {
  readonly bgColor: number;
  readonly fallbackLand: number;
  readonly fallbackStroke: number;
  readonly fallbackGrid: number;
  readonly fallbackRiver: number;
  readonly zoneColors: readonly number[];
  readonly parkColor: number;
  readonly wasteColor: number;
  readonly roadColor: number;
  readonly elevatedRoadColor: number;
  readonly railColor: number;
  readonly prismStroke: number;
  readonly buildingTones: Readonly<Record<string, BoxTone>>;
  readonly defaultBoxTone: BoxTone;
  readonly sepiaTerrain: boolean;
}

const COLOR_ZONE_COLORS: readonly number[] = [
  0x000000, 0x6fc46c, 0x579be2, 0xe4b94b, 0xb98a4a, 0x78be6a, 0x8b7e6b,
];

const COLOR_DEFAULT_BOX_TONE: BoxTone = {
  top: 0xd8e4ec,
  left: 0xa4b8c8,
  right: 0x7d94a6,
};

const COLOR_BUILDING_TONES: Readonly<Record<string, BoxTone>> = {
  residential: { top: 0xebd0a8, left: 0xc69f6f, right: 0xa37c50 },
  commercial: { top: 0x99cae8, left: 0x679ec2, right: 0x49799c },
  industrial: { top: 0xe6cd7a, left: 0xbfa352, right: 0x987f39 },
  agricultural: { top: 0xcfb674, left: 0xab9252, right: 0x89723c },
  facility: COLOR_DEFAULT_BOX_TONE,
};

function toSepiaTone(tone: BoxTone): BoxTone {
  return {
    top: toSepiaGray(tone.top),
    left: toSepiaGray(tone.left),
    right: toSepiaGray(tone.right),
  };
}

const SEPIA_DEFAULT_BOX_TONE: BoxTone = toSepiaTone(COLOR_DEFAULT_BOX_TONE);

const SEPIA_BUILDING_TONES: Readonly<Record<string, BoxTone>> = {
  residential: toSepiaTone(COLOR_BUILDING_TONES.residential ?? COLOR_DEFAULT_BOX_TONE),
  commercial: toSepiaTone(COLOR_BUILDING_TONES.commercial ?? COLOR_DEFAULT_BOX_TONE),
  industrial: toSepiaTone(COLOR_BUILDING_TONES.industrial ?? COLOR_DEFAULT_BOX_TONE),
  agricultural: toSepiaTone(COLOR_BUILDING_TONES.agricultural ?? COLOR_DEFAULT_BOX_TONE),
  facility: SEPIA_DEFAULT_BOX_TONE,
};

const SEPIA_THEME: VisitSceneTheme = {
  bgColor: 0x9b978f,
  fallbackLand: 0xbdb9b1,
  fallbackStroke: 0x7a766e,
  fallbackGrid: 0x9f9b93,
  fallbackRiver: 0x8b959a,
  zoneColors: COLOR_ZONE_COLORS.map((c, idx) => (idx === 0 ? 0 : toSepiaGray(c))),
  parkColor: 0x9ea397,
  wasteColor: 0x847e76,
  roadColor: 0x5c5953,
  elevatedRoadColor: 0x6f6c66,
  railColor: 0x4b4843,
  prismStroke: 0x625f58,
  buildingTones: SEPIA_BUILDING_TONES,
  defaultBoxTone: SEPIA_DEFAULT_BOX_TONE,
  sepiaTerrain: true,
};

const COLOR_THEME: VisitSceneTheme = {
  bgColor: 0x7ea6b8,
  fallbackLand: 0x96c471,
  fallbackStroke: 0x668e4d,
  fallbackGrid: 0x7fad5d,
  fallbackRiver: 0x4aa8de,
  zoneColors: COLOR_ZONE_COLORS,
  parkColor: 0x6ec067,
  wasteColor: 0x8e7d67,
  roadColor: 0x4f5a64,
  elevatedRoadColor: 0x697682,
  railColor: 0x6e5948,
  prismStroke: 0x4d5b66,
  buildingTones: COLOR_BUILDING_TONES,
  defaultBoxTone: COLOR_DEFAULT_BOX_TONE,
  sepiaTerrain: false,
};

const TRUNK_HIGHWAY_BASE = 0x747b80;
const TRUNK_HIGHWAY_STRIPE = 0xcad0d4;
const TRUNK_RAIL_BASE = 0x7a6554;
const TRUNK_RAIL_SLEEPER = 0xedeae4;
const TRUNK_SLEEPER_DASH = 16;
const TRUNK_SLEEPER_GAP = 20;

function resolveVisitTheme(palette: VisitCityPalette, mode: VisitCityViewMode): VisitSceneTheme {
  if (mode === 'grey_trunk') return SEPIA_THEME;
  return palette === 'color' ? COLOR_THEME : SEPIA_THEME;
}

const BUILDING_TYPE_TITLES: Record<string, string> = {
  residential: '住宅建筑',
  commercial: '商业建筑',
  industrial: '工业建筑',
  agricultural: '农田',
};

const FACILITY_KIND_TITLES: Record<string, string> = {
  utility_plant: '水电厂',
  public_service: '公共服务设施',
  transport_facility: '交通枢纽',
  reward_building: '奖励建筑',
  park: '公园',
  waste_site: '垃圾处理用地',
  water_plant: '水厂',
  groundwater_plant: '地下水厂',
  thermal_power_plant: '火电厂',
  wind_power_plant: '风电厂',
  solar_power_plant: '太阳能电厂',
  gas_plant: '燃气厂',
  police_station: '派出所',
  fire_station: '消防站',
  hospital: '医院',
  elementary_school: '小学',
  middle_school: '中学',
  rail_freight_station: '货运站',
  rail_passenger_station: '客运站',
  river_port: '内河码头',
  domestic_airport: '国内机场',
  international_airport: '国际机场',
  international_port: '国际港',
  metro_station: '地铁站',
  city_hall: '市政厅',
  reward: '奖励建筑',
};

function drawWorldPrism(
  g: Graphics,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  heightPx: number,
  tone: BoxTone,
  strokeColor: number,
): void {
  const p0 = tileToWorld(rect.x, rect.y);
  const p1 = tileToWorld(rect.x + rect.w, rect.y);
  const p2 = tileToWorld(rect.x + rect.w, rect.y + rect.h);
  const p3 = tileToWorld(rect.x, rect.y + rect.h);

  g.poly([p3.x, p3.y - heightPx, p2.x, p2.y - heightPx, p2.x, p2.y, p3.x, p3.y]).fill(tone.left);
  g.poly([p1.x, p1.y - heightPx, p2.x, p2.y - heightPx, p2.x, p2.y, p1.x, p1.y]).fill(tone.right);
  g.poly([
    p0.x,
    p0.y - heightPx,
    p1.x,
    p1.y - heightPx,
    p2.x,
    p2.y - heightPx,
    p3.x,
    p3.y - heightPx,
  ])
    .fill(tone.top)
    .stroke({ color: strokeColor, width: 1.2, alpha: 0.65 });
}

function drawFallbackDiamondWorld(worldLayer: Container, theme: VisitSceneTheme): void {
  const g = new Graphics();
  const top = tileToWorld(0, 0);
  const right = tileToWorld(MAP_SIZE, 0);
  const bottom = tileToWorld(MAP_SIZE, MAP_SIZE);
  const left = tileToWorld(0, MAP_SIZE);
  g.poly([top.x, top.y, right.x, right.y, bottom.x, bottom.y, left.x, left.y])
    .fill(theme.fallbackLand)
    .stroke({ color: theme.fallbackStroke, width: 8 });

  for (let i = 16; i < MAP_SIZE; i += 16) {
    const a = tileToWorld(i, 0);
    const b = tileToWorld(i, MAP_SIZE);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y);
    const c = tileToWorld(0, i);
    const d = tileToWorld(MAP_SIZE, i);
    g.moveTo(c.x, c.y).lineTo(d.x, d.y);
  }
  g.stroke({ color: theme.fallbackGrid, width: 2, alpha: 0.5 });

  const r0 = tileToWorld(0, 150);
  const r1 = tileToWorld(MAP_SIZE, 130);
  const r2 = tileToWorld(MAP_SIZE, 162);
  const r3 = tileToWorld(0, 182);
  g.poly([r0.x, r0.y, r1.x, r1.y, r2.x, r2.y, r3.x, r3.y]).fill(theme.fallbackRiver);
  worldLayer.addChild(g);
}

function attachVisitTerrainLayer(
  worldLayer: Container,
  terrain: TerrainData | null,
  theme: VisitSceneTheme,
): Texture | null {
  if (!terrain) {
    drawFallbackDiamondWorld(worldLayer, theme);
    return null;
  }
  const raster = rasterizeTerrain(terrain, FULL_TERRAIN_RASTER_SIZE);
  if (theme.sepiaTerrain) {
    applySepiaGrayToPixels(raster.pixels);
  }
  const source = new BufferImageSource({
    resource: raster.pixels,
    width: raster.width,
    height: raster.height,
    format: 'rgba8unorm',
    scaleMode: 'linear',
  });
  const texture = new Texture({ source });
  const sprite = new Sprite(texture);
  const worldW = MAP_SIZE * TILE_W;
  const scale = worldW / (raster.metrics.halfWidth * 2);
  sprite.scale.set(scale, scale);
  sprite.position.set(-raster.metrics.originX * scale, -raster.metrics.originY * scale);
  worldLayer.addChild(sprite);
  return texture;
}

function drawSnapshotZonesAndAreas(
  g: Graphics,
  snapshot: VisitSnapshotData,
  theme: VisitSceneTheme,
): void {
  const gs = snapshot.gridSize;
  const step = 2;
  for (let ty = 0; ty < gs; ty += step) {
    for (let tx = 0; tx < gs; tx += step) {
      const code = snapshot.zones[ty * gs + tx] ?? 0;
      if (code <= 0 || code >= theme.zoneColors.length) continue;
      const p0 = tileToWorld(tx, ty);
      const p1 = tileToWorld(tx + step, ty);
      const p2 = tileToWorld(tx + step, ty + step);
      const p3 = tileToWorld(tx, ty + step);
      g.poly([p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]).fill({
        color: theme.zoneColors[code] ?? theme.fallbackLand,
        alpha: 0.45,
      });
    }
  }
  for (const area of snapshot.areas) {
    const fill = area.kind === 'park' ? theme.parkColor : theme.wasteColor;
    for (const tile of area.tiles.slice(0, 600)) {
      const tx = tile % gs;
      const ty = Math.floor(tile / gs);
      const p0 = tileToWorld(tx, ty);
      const p1 = tileToWorld(tx + 1, ty);
      const p2 = tileToWorld(tx + 1, ty + 1);
      const p3 = tileToWorld(tx, ty + 1);
      g.poly([p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]).fill({ color: fill, alpha: 0.72 });
    }
  }
}

function strokeTilePolyline(
  g: Graphics,
  tiles: readonly number[],
  gridSize: number,
  style: { readonly color: number; readonly width: number; readonly cap: 'round' | 'butt' },
): void {
  if (tiles.length < 2) return;
  const first = tiles[0] ?? 0;
  const start = tileToWorld((first % gridSize) + 0.5, Math.floor(first / gridSize) + 0.5);
  g.moveTo(start.x, start.y);
  for (let i = 1; i < tiles.length; i += 1) {
    const tile = tiles[i] ?? 0;
    const pt = tileToWorld((tile % gridSize) + 0.5, Math.floor(tile / gridSize) + 0.5);
    g.lineTo(pt.x, pt.y);
  }
  g.stroke({ color: style.color, width: style.width, cap: style.cap, join: 'round' });
}

function drawSnapshotNetworks(
  g: Graphics,
  snapshot: VisitSnapshotData,
  theme: VisitSceneTheme,
): void {
  const gs = snapshot.gridSize;
  for (const road of snapshot.roads) {
    const width = road.grade === 'highway' ? 22 : road.grade === 'four_lane' ? 16 : 11;
    strokeTilePolyline(g, road.tiles, gs, {
      color: road.elevated ? theme.elevatedRoadColor : theme.roadColor,
      width,
      cap: 'round',
    });
  }
  for (const rail of snapshot.rails) {
    strokeTilePolyline(g, rail.tiles, gs, { color: theme.railColor, width: 8, cap: 'butt' });
  }
}

function drawWorldPolyline(g: Graphics, points: readonly WorldPoint[]): void {
  const first = points[0];
  if (!first) return;
  g.moveTo(first.x, first.y);
  for (let i = 1; i < points.length; i += 1) {
    const pt = points[i];
    if (pt) g.lineTo(pt.x, pt.y);
  }
}

function drawTrunkRailSleepers(
  g: Graphics,
  railPolylines: readonly (readonly WorldPoint[])[],
): void {
  let remaining = MAX_RAIL_SLEEPERS_PER_NEIGHBOR;
  let drawn = 0;
  const stride = TRUNK_SLEEPER_DASH + TRUNK_SLEEPER_GAP;
  for (const pts of railPolylines) {
    for (let i = 0; i < pts.length - 1 && remaining > 0; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const total = Math.hypot(dx, dy);
      if (total < 1) continue;
      const ux = dx / total;
      const uy = dy / total;
      for (let dist = 0; dist < total && remaining > 0; dist += stride) {
        const end = Math.min(total, dist + TRUNK_SLEEPER_DASH);
        g.moveTo(a.x + ux * dist, a.y + uy * dist).lineTo(a.x + ux * end, a.y + uy * end);
        remaining -= 1;
        drawn += 1;
      }
    }
  }
  if (drawn > 0) {
    g.stroke({ color: TRUNK_RAIL_SLEEPER, width: 9, cap: 'butt' });
  }
}

/** I3a 灰色“看看”模式：仅绘高速灰线与铁路棕/白轨枕虚线，不绘普通道路与楼宇。 */
function drawGreyTrunkLines(g: Graphics, trunkLines: readonly NeighborTrunkLine[]): void {
  let remainingPoints = MAX_RENDER_TRUNK_POINTS;
  const railPolylines: WorldPoint[][] = [];
  for (const line of trunkLines) {
    if (line.points.length < 2 || remainingPoints < 2) continue;
    const takeCount = Math.min(line.points.length, remainingPoints);
    remainingPoints -= takeCount;
    const pts: WorldPoint[] = [];
    for (let i = 0; i < takeCount; i += 1) {
      const pt = line.points[i];
      if (pt) pts.push(tileToWorld(pt.x + 0.5, pt.y + 0.5, 0));
    }
    if (pts.length < 2) continue;
    if (line.kind === 'highway') {
      drawWorldPolyline(g, pts);
      g.stroke({ color: TRUNK_HIGHWAY_BASE, width: 42, cap: 'round', join: 'round' });
      drawWorldPolyline(g, pts);
      g.stroke({ color: TRUNK_HIGHWAY_STRIPE, width: 7, cap: 'round', join: 'round' });
    } else {
      drawWorldPolyline(g, pts);
      g.stroke({ color: TRUNK_RAIL_BASE, width: 22, cap: 'butt', join: 'miter' });
      railPolylines.push(pts);
    }
  }
  if (railPolylines.length > 0) {
    drawTrunkRailSleepers(g, railPolylines);
  }
}

interface SortedVisitVolume {
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly heightPx: number;
  readonly tone: BoxTone;
}

function drawSnapshotVolumes(
  g: Graphics,
  snapshot: VisitSnapshotData,
  theme: VisitSceneTheme,
): void {
  const volumes: SortedVisitVolume[] = [];
  for (const b of snapshot.buildings) {
    const densityMult = b.density === 'high' ? 2.4 : b.density === 'medium' ? 1.55 : 1.0;
    volumes.push({
      depth: b.anchorX + b.anchorY,
      x: b.anchorX,
      y: b.anchorY,
      w: b.width,
      h: b.height,
      heightPx: (12 + b.stars * 7) * densityMult,
      tone: theme.buildingTones[b.type] ?? theme.defaultBoxTone,
    });
  }
  for (const f of snapshot.farms) {
    volumes.push({
      depth: f.anchorX + f.anchorY,
      x: f.anchorX,
      y: f.anchorY,
      w: f.width,
      h: f.height,
      heightPx: 6,
      tone: theme.buildingTones.agricultural ?? theme.defaultBoxTone,
    });
  }
  for (const fac of snapshot.facilities) {
    volumes.push({
      depth: fac.anchorX + fac.anchorY,
      x: fac.anchorX,
      y: fac.anchorY,
      w: fac.width,
      h: fac.height,
      heightPx: 14 + fac.level * 4,
      tone: theme.defaultBoxTone,
    });
  }
  volumes.sort((a, b) => a.depth - b.depth);
  for (const v of volumes) {
    drawWorldPrism(g, { x: v.x, y: v.y, w: v.w, h: v.h }, v.heightPx, v.tone, theme.prismStroke);
  }
}

function resolveFocusWorldPoint(
  mode: VisitCityViewMode,
  snapshot: VisitSnapshotData | null,
  trunkLines: readonly NeighborTrunkLine[] | undefined,
): { x: number; y: number } {
  if (mode === 'grey_trunk') {
    const firstLine = trunkLines?.[0];
    const midPt = firstLine?.points[Math.floor(firstLine.points.length / 2)];
    return midPt ? tileToWorld(midPt.x + 0.5, midPt.y + 0.5) : CITY_CENTER_WORLD;
  }
  if (!snapshot) return CITY_CENTER_WORLD;
  const firstBuilding = snapshot.buildings[0];
  if (firstBuilding) {
    return tileToWorld(
      firstBuilding.anchorX + firstBuilding.width / 2,
      firstBuilding.anchorY + firstBuilding.height / 2,
    );
  }
  const firstFac = snapshot.facilities[0];
  if (firstFac) {
    return tileToWorld(
      firstFac.anchorX + firstFac.width / 2,
      firstFac.anchorY + firstFac.height / 2,
    );
  }
  return CITY_CENTER_WORLD;
}

function hitContainsRect(
  tx: number,
  ty: number,
  rect: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly height: number;
  },
): boolean {
  return (
    tx >= rect.anchorX &&
    tx < rect.anchorX + rect.width &&
    ty >= rect.anchorY &&
    ty < rect.anchorY + rect.height
  );
}

function buildInspectTargetFromBuilding(
  b: VisitBuildingRecord,
  satisfactionMood: number,
  camera: MapCamera,
): VisitInspectTarget {
  const world = tileToWorld(b.anchorX + b.width / 2, b.anchorY + b.height / 2);
  const screen = camera.worldToScreen(world.x, world.y);
  return {
    kind: 'building',
    title: BUILDING_TYPE_TITLES[b.type] ?? '建筑',
    category: b.category,
    stars: b.stars,
    populationOrJobs: b.residentsOrJobs,
    isResidential: b.type === 'residential',
    satisfactionMood,
    worldX: world.x,
    worldY: world.y,
    screenX: screen.x,
    screenY: screen.y,
  };
}

function buildInspectTargetFromFarm(
  f: VisitFarmRecord,
  satisfactionMood: number,
  camera: MapCamera,
): VisitInspectTarget {
  const world = tileToWorld(f.anchorX + f.width / 2, f.anchorY + f.height / 2);
  const screen = camera.worldToScreen(world.x, world.y);
  return {
    kind: 'farm',
    title: '农田',
    category: f.category,
    stars: f.stars,
    satisfactionMood,
    worldX: world.x,
    worldY: world.y,
    screenX: screen.x,
    screenY: screen.y,
  };
}

function buildInspectTargetFromFacility(
  fac: VisitFacilityRecord,
  satisfactionMood: number,
  camera: MapCamera,
): VisitInspectTarget {
  const world = tileToWorld(fac.anchorX + fac.width / 2, fac.anchorY + fac.height / 2);
  const screen = camera.worldToScreen(world.x, world.y);
  const title =
    (fac.subtype ? FACILITY_KIND_TITLES[fac.subtype] : undefined) ??
    FACILITY_KIND_TITLES[fac.kind] ??
    '城市设施';
  return {
    kind: 'facility',
    title,
    category: fac.subtype ?? fac.kind,
    satisfactionMood,
    worldX: world.x,
    worldY: world.y,
    screenX: screen.x,
    screenY: screen.y,
  };
}

function findLastHitRect<
  T extends {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly height: number;
  },
>(items: readonly T[], tileX: number, tileY: number): T | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item && hitContainsRect(tileX, tileY, item)) return item;
  }
  return null;
}

function findInspectTargetAtTile(
  snapshot: VisitSnapshotData | null,
  camera: MapCamera,
  tileX: number,
  tileY: number,
): VisitInspectTarget | null {
  if (!snapshot) return null;
  const mood = snapshot.satisfactionTier;
  const b = findLastHitRect(snapshot.buildings, tileX, tileY);
  if (b) return buildInspectTargetFromBuilding(b, mood, camera);
  const fac = findLastHitRect(snapshot.facilities, tileX, tileY);
  if (fac) return buildInspectTargetFromFacility(fac, mood, camera);
  const f = findLastHitRect(snapshot.farms, tileX, tileY);
  return f ? buildInspectTargetFromFarm(f, mood, camera) : null;
}

function buildVisitWorldScene(params: {
  readonly viewport: Pick<Viewport, 'width' | 'height'>;
  readonly terrain: TerrainData | null;
  readonly visitSnapshot: VisitSnapshotData | null;
  readonly mode: VisitCityViewMode;
  readonly theme: VisitSceneTheme;
  readonly trunkLines?: readonly NeighborTrunkLine[];
}): {
  readonly view: Container;
  readonly worldContainer: Container;
  readonly ownedTexture: Texture | null;
} {
  const { viewport, terrain, visitSnapshot, mode, theme, trunkLines } = params;
  const view = new Container();
  view.label = 'visit-city-view';
  const bg = new Graphics().rect(0, 0, viewport.width, viewport.height).fill(theme.bgColor);
  const hitLayer = new Container();
  hitLayer.eventMode = 'static';
  hitLayer.hitArea = new Rectangle(0, 0, viewport.width, viewport.height);
  const worldContainer = new Container();
  worldContainer.label = 'visit-city-world';
  worldContainer.eventMode = 'none';

  const ownedTexture = attachVisitTerrainLayer(worldContainer, terrain, theme);
  if (mode === 'grey_trunk') {
    if (trunkLines && trunkLines.length > 0) {
      const trunkG = new Graphics();
      drawGreyTrunkLines(trunkG, trunkLines);
      worldContainer.addChild(trunkG);
    }
  } else if (visitSnapshot) {
    const snapG = new Graphics();
    drawSnapshotZonesAndAreas(snapG, visitSnapshot, theme);
    drawSnapshotNetworks(snapG, visitSnapshot, theme);
    drawSnapshotVolumes(snapG, visitSnapshot, theme);
    worldContainer.addChild(snapG);
  }
  view.addChild(bg, hitLayer, worldContainer);
  return { view, worldContainer, ownedTexture };
}

function bindVisitViewGestures(params: {
  readonly view: Container;
  readonly camera: MapCamera;
  readonly options: VisitCityViewOptions;
  readonly hitTestTile: (tx: number, ty: number) => VisitInspectTarget | null;
  readonly syncTransform: () => void;
}) {
  const { view, camera, options, hitTestTile, syncTransform } = params;
  const wheelListeners = new Set<(event: WheelZoomEvent) => void>();
  const detachExternalWheel = options.subscribeWheelZoom?.((event) => {
    for (const listener of wheelListeners) listener(event);
  });
  const detachGestures = attachMapGestures(view, camera, {
    viewport: () => camera.getViewport(),
    isOverlayOpen: options.isOverlayOpen,
    onDismissOverlay: options.onDismissOverlay,
    onTap: (event) => {
      options.onSelectTarget?.(hitTestTile(event.tileX, event.tileY));
    },
    subscribeWheelZoom: (listener) => {
      wheelListeners.add(listener);
      return () => {
        wheelListeners.delete(listener);
      };
    },
    onCameraChange: () => {
      syncTransform();
      options.onCameraChange?.(camera.getState());
    },
  });
  return {
    handleWheelZoom(event: WheelZoomEvent) {
      for (const listener of wheelListeners) listener(event);
    },
    detach() {
      detachExternalWheel?.();
      detachGestures();
      wheelListeners.clear();
    },
  };
}

/** 创建只读参观 2.5D 地图查看器（支持 I3 彩色、I3a 灰色干线与 I3b 历史灰阶）。 */
export function createVisitCityView(options: VisitCityViewOptions): VisitCityViewHandle {
  const { viewport, terrain, visitSnapshot, trunkLines } = options;
  const palette: VisitCityPalette = options.palette ?? 'sepia';
  const mode: VisitCityViewMode = options.mode ?? 'full';
  const theme = resolveVisitTheme(palette, mode);
  const { view, worldContainer, ownedTexture } = buildVisitWorldScene({
    viewport,
    terrain,
    visitSnapshot,
    mode,
    theme,
    trunkLines,
  });
  const camera = new MapCamera(viewport);
  const focus = resolveFocusWorldPoint(mode, visitSnapshot, trunkLines);
  camera.setInstant(focus.x, focus.y, ZOOM_TIERS.district);

  const syncTransform = () => {
    const st = camera.getState();
    const vp = camera.getViewport();
    worldContainer.scale.set(st.zoom, st.zoom);
    worldContainer.position.set(
      vp.width / 2 - st.worldX * st.zoom,
      vp.height / 2 - st.worldY * st.zoom,
    );
  };
  syncTransform();

  const hitTestTile = (tileX: number, tileY: number) =>
    mode === 'grey_trunk' ? null : findInspectTargetAtTile(visitSnapshot, camera, tileX, tileY);
  const gestures = bindVisitViewGestures({ view, camera, options, hitTestTile, syncTransform });

  return {
    view,
    camera,
    hitTestTile,
    hitTestScreen(screenX, screenY) {
      const world = camera.screenToWorld(screenX, screenY);
      const tile = worldToTile(world.x, world.y);
      return hitTestTile(Math.floor(tile.tx), Math.floor(tile.ty));
    },
    handleWheelZoom: (event) => {
      gestures.handleWheelZoom(event);
    },
    update(deltaMs) {
      if (!camera.step(deltaMs)) return;
      syncTransform();
      options.onCameraChange?.(camera.getState());
    },
    destroy() {
      gestures.detach();
      ownedTexture?.destroy(true);
      view.destroy({ children: true });
    },
  };
}
