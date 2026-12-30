/**
 * I3b 历史城市只读 2.5D 灰色地图查看器。
 *
 * 复用 `MapCamera` 与 `attachMapGestures` 提供单指平移、双指捏合缩放与滚轮缩放，
 * 将 `CTVS v1` 快照与地形以棕灰只读样式合批渲染；点选楼宇/农田/设施仅返回只读信息，
 * 不含税率、资金或任何操作入口。
 */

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
  ZOOM_TIERS,
} from './map-camera';
import { attachMapGestures } from './map-gesture';
import { FULL_TERRAIN_RASTER_SIZE, rasterizeTerrain } from './terrain-raster';
import { toSepiaGray } from './visit-thumbnail';

/** I3b 点中只读目标时返回的气泡数据（严禁包含税、资金或操作）。 */
export interface VisitInspectTarget {
  readonly kind: 'building' | 'farm' | 'facility';
  readonly title: string;
  readonly category: string;
  readonly stars?: number;
  readonly populationOrJobs?: number;
  readonly isResidential?: boolean;
  readonly worldX: number;
  readonly worldY: number;
  readonly screenX: number;
  readonly screenY: number;
}

export interface VisitCityViewOptions {
  readonly viewport: Pick<Viewport, 'width' | 'height'>;
  readonly terrain: TerrainData | null;
  readonly visitSnapshot: VisitSnapshotData | null;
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

interface GrayBoxTone {
  readonly top: number;
  readonly left: number;
  readonly right: number;
}

const VISIT_BG_COLOR = 0x9b978f;
const FALLBACK_LAND_COLOR = 0xbdb9b1;
const FALLBACK_GRID_COLOR = 0x9f9b93;
const FALLBACK_RIVER_COLOR = 0x8b959a;

const ZONE_GRAY_COLORS: readonly number[] = [
  0x000000,
  toSepiaGray(0x6fc46c),
  toSepiaGray(0x579be2),
  toSepiaGray(0xe4b94b),
  toSepiaGray(0xb98a4a),
  toSepiaGray(0x78be6a),
  toSepiaGray(0x8b7e6b),
];

const DEFAULT_GRAY_BOX_TONE: GrayBoxTone = {
  top: toSepiaGray(0xd8dfe4),
  left: toSepiaGray(0xa4aeb6),
  right: toSepiaGray(0x7f8991),
};

const BUILDING_GRAY_TONES: Record<string, GrayBoxTone> = {
  residential: {
    top: toSepiaGray(0xe6c8a0),
    left: toSepiaGray(0xb89c78),
    right: toSepiaGray(0x937a5b),
  },
  commercial: {
    top: toSepiaGray(0xa8c8dc),
    left: toSepiaGray(0x7a9ab0),
    right: toSepiaGray(0x5c798c),
  },
  industrial: {
    top: toSepiaGray(0xdcc686),
    left: toSepiaGray(0xb29c60),
    right: toSepiaGray(0x8b7844),
  },
  agricultural: {
    top: toSepiaGray(0xc9b682),
    left: toSepiaGray(0xa69362),
    right: toSepiaGray(0x85744a),
  },
  facility: DEFAULT_GRAY_BOX_TONE,
};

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

function convertBufferToSepiaGray(pixels: Uint8Array): void {
  for (let i = 0; i < pixels.length; i += 4) {
    if ((pixels[i + 3] ?? 0) === 0) continue;
    const luma =
      ((pixels[i] ?? 0) * 77 + (pixels[i + 1] ?? 0) * 150 + (pixels[i + 2] ?? 0) * 29) >> 8;
    pixels[i] = Math.min(255, luma + 6);
    pixels[i + 1] = Math.min(255, luma + 3);
    pixels[i + 2] = Math.max(0, luma - 4);
  }
}

function drawWorldPrism(
  g: Graphics,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  heightPx: number,
  tone: GrayBoxTone,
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
    .stroke({ color: 0x625f58, width: 1.2, alpha: 0.65 });
}

function drawFallbackDiamondWorld(worldLayer: Container): void {
  const g = new Graphics();
  const top = tileToWorld(0, 0);
  const right = tileToWorld(MAP_SIZE, 0);
  const bottom = tileToWorld(MAP_SIZE, MAP_SIZE);
  const left = tileToWorld(0, MAP_SIZE);
  g.poly([top.x, top.y, right.x, right.y, bottom.x, bottom.y, left.x, left.y])
    .fill(FALLBACK_LAND_COLOR)
    .stroke({ color: 0x7a766e, width: 8 });

  // 淡灰等距网格与一条穿城灰河
  for (let i = 16; i < MAP_SIZE; i += 16) {
    const a = tileToWorld(i, 0);
    const b = tileToWorld(i, MAP_SIZE);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y);
    const c = tileToWorld(0, i);
    const d = tileToWorld(MAP_SIZE, i);
    g.moveTo(c.x, c.y).lineTo(d.x, d.y);
  }
  g.stroke({ color: FALLBACK_GRID_COLOR, width: 2, alpha: 0.5 });

  const r0 = tileToWorld(0, 150);
  const r1 = tileToWorld(MAP_SIZE, 130);
  const r2 = tileToWorld(MAP_SIZE, 162);
  const r3 = tileToWorld(0, 182);
  g.poly([r0.x, r0.y, r1.x, r1.y, r2.x, r2.y, r3.x, r3.y]).fill(FALLBACK_RIVER_COLOR);
  worldLayer.addChild(g);
}

function attachGrayTerrainLayer(
  worldLayer: Container,
  terrain: TerrainData | null,
): Texture | null {
  if (!terrain) {
    drawFallbackDiamondWorld(worldLayer);
    return null;
  }
  const raster = rasterizeTerrain(terrain, FULL_TERRAIN_RASTER_SIZE);
  convertBufferToSepiaGray(raster.pixels);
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

function drawSnapshotZonesAndAreas(g: Graphics, snapshot: VisitSnapshotData): void {
  const gs = snapshot.gridSize;
  const step = 2;
  for (let ty = 0; ty < gs; ty += step) {
    for (let tx = 0; tx < gs; tx += step) {
      const code = snapshot.zones[ty * gs + tx] ?? 0;
      if (code <= 0 || code >= ZONE_GRAY_COLORS.length) continue;
      const p0 = tileToWorld(tx, ty);
      const p1 = tileToWorld(tx + step, ty);
      const p2 = tileToWorld(tx + step, ty + step);
      const p3 = tileToWorld(tx, ty + step);
      g.poly([p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]).fill({
        color: ZONE_GRAY_COLORS[code] ?? 0x99958d,
        alpha: 0.45,
      });
    }
  }
  for (const area of snapshot.areas) {
    const fill = area.kind === 'park' ? 0x9ea397 : 0x847e76;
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

function drawSnapshotNetworks(g: Graphics, snapshot: VisitSnapshotData): void {
  const gs = snapshot.gridSize;
  for (const road of snapshot.roads) {
    const width = road.grade === 'highway' ? 22 : road.grade === 'four_lane' ? 16 : 11;
    strokeTilePolyline(g, road.tiles, gs, {
      color: road.elevated ? 0x6f6c66 : 0x5c5953,
      width,
      cap: 'round',
    });
  }
  for (const rail of snapshot.rails) {
    strokeTilePolyline(g, rail.tiles, gs, { color: 0x4b4843, width: 8, cap: 'butt' });
  }
}

interface SortedVisitVolume {
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly heightPx: number;
  readonly tone: GrayBoxTone;
}

function drawSnapshotVolumes(g: Graphics, snapshot: VisitSnapshotData): void {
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
      tone: BUILDING_GRAY_TONES[b.type] ?? DEFAULT_GRAY_BOX_TONE,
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
      tone: BUILDING_GRAY_TONES.agricultural ?? DEFAULT_GRAY_BOX_TONE,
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
      tone: DEFAULT_GRAY_BOX_TONE,
    });
  }
  volumes.sort((a, b) => a.depth - b.depth);
  for (const v of volumes) {
    drawWorldPrism(g, { x: v.x, y: v.y, w: v.w, h: v.h }, v.heightPx, v.tone);
  }
}

function resolveFocusWorldPoint(snapshot: VisitSnapshotData | null): { x: number; y: number } {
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
    worldX: world.x,
    worldY: world.y,
    screenX: screen.x,
    screenY: screen.y,
  };
}

function buildInspectTargetFromFarm(f: VisitFarmRecord, camera: MapCamera): VisitInspectTarget {
  const world = tileToWorld(f.anchorX + f.width / 2, f.anchorY + f.height / 2);
  const screen = camera.worldToScreen(world.x, world.y);
  return {
    kind: 'farm',
    title: '农田',
    category: f.category,
    stars: f.stars,
    worldX: world.x,
    worldY: world.y,
    screenX: screen.x,
    screenY: screen.y,
  };
}

function buildInspectTargetFromFacility(
  fac: VisitFacilityRecord,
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
  const b = findLastHitRect(snapshot.buildings, tileX, tileY);
  if (b) return buildInspectTargetFromBuilding(b, camera);
  const fac = findLastHitRect(snapshot.facilities, tileX, tileY);
  if (fac) return buildInspectTargetFromFacility(fac, camera);
  const f = findLastHitRect(snapshot.farms, tileX, tileY);
  return f ? buildInspectTargetFromFarm(f, camera) : null;
}

function buildVisitWorldScene(
  viewport: Pick<Viewport, 'width' | 'height'>,
  terrain: TerrainData | null,
  visitSnapshot: VisitSnapshotData | null,
): {
  readonly view: Container;
  readonly worldContainer: Container;
  readonly ownedTexture: Texture | null;
} {
  const view = new Container();
  view.label = 'visit-city-view';
  const bg = new Graphics().rect(0, 0, viewport.width, viewport.height).fill(VISIT_BG_COLOR);
  const hitLayer = new Container();
  hitLayer.eventMode = 'static';
  hitLayer.hitArea = new Rectangle(0, 0, viewport.width, viewport.height);
  const worldContainer = new Container();
  worldContainer.label = 'visit-city-world';
  worldContainer.eventMode = 'none';

  const ownedTexture = attachGrayTerrainLayer(worldContainer, terrain);
  if (visitSnapshot) {
    const snapG = new Graphics();
    drawSnapshotZonesAndAreas(snapG, visitSnapshot);
    drawSnapshotNetworks(snapG, visitSnapshot);
    drawSnapshotVolumes(snapG, visitSnapshot);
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

/** 创建 I3b 历史城市只读灰色 2.5D 地图查看器（支持平移、缩放与点楼只读拾取）。 */
export function createVisitCityView(options: VisitCityViewOptions): VisitCityViewHandle {
  const { viewport, terrain, visitSnapshot } = options;
  const { view, worldContainer, ownedTexture } = buildVisitWorldScene(
    viewport,
    terrain,
    visitSnapshot,
  );
  const camera = new MapCamera(viewport);
  const focus = resolveFocusWorldPoint(visitSnapshot);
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
    findInspectTargetAtTile(visitSnapshot, camera, tileX, tileY);
  const gestures = bindVisitViewGestures({ view, camera, options, hitTestTile, syncTransform });

  return {
    view,
    camera,
    hitTestTile,
    hitTestScreen(screenX, screenY) {
      const world = camera.screenToWorld(screenX, screenY);
      const tileX = Math.floor(world.x / TILE_W + world.y / (TILE_W / 2));
      const tileY = Math.floor(world.y / (TILE_W / 2) - world.x / TILE_W);
      return hitTestTile(tileX, tileY);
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
