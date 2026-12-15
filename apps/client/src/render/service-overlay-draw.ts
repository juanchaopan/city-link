import {
  BALANCE_CONFIG_V1,
  BUILDING_SERVICE_FLAG,
  type FacilityBrushPreview,
  type FacilityDemolishPreview,
  getFacilitySpec,
  getUtilityResourceCategory,
  normalizePublicServiceSubtype,
  normalizeUtilityPlantSubtype,
  type PlaceFacilityPreview,
  type PublicServiceKey,
  type SatisfactionTier,
  SERVICE_GRACE_UNLOCK_LEVEL,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { ServiceViewSubMode } from '../game/build-catalog';
import {
  type FacilityInspectDetail,
  type ReadonlyBuildingRenderItem,
  type ReadonlyFacilityRenderItem,
  type ReadonlyRoadRenderSnapshot,
  resolveRewardEffectCircle,
} from '../game/city-sim-bridge';
import {
  chunkIndexOfBuilding,
  computeBuildingFootprintQuad,
  drawBuildingOutlineSet,
  drawTileSetHighlight,
} from './building-draw';
import type { ChunkCoord } from './chunk-atlas';
import { CHUNK_TILES, MAP_SIZE, TILE_H, TILE_W } from './map-camera';
import { drawProgressRing, traceIsoDiamond } from './road-draw-built';
import { tileCenterToWorld } from './road-projection';
import { blendRgb } from './terrain-raster';

/** F2 / F3 缺失闪烁周期（毫秒）。 */
export const SERVICE_BLINK_PERIOD_MS = 1_200;

/** F3 厂 / F6 污染噪音尾气源波纹扩散周期（毫秒）。 */
export const SOURCE_RIPPLE_PERIOD_MS = 1_600;

/** F6 环境视图扩散波纹源上限（按设施 > 重污染 > 中污染 > 分块代表尾气格优先裁剪）。 */
export const MAX_ENV_RIPPLE_SOURCES = 64;

const GAS_UNLOCK_LEVEL =
  getFacilitySpec('utility_plant', 'gasPlant', 1, BALANCE_CONFIG_V1)?.unlockLevel ??
  SERVICE_GRACE_UNLOCK_LEVEL.gas;

/** F5 满意度五档五色（最差一档用深橙，不用红）。 */
export const SATISFACTION_TIER_COLORS: readonly [number, number, number, number, number] = [
  0xc2410c, // 0: 很差（深橙）
  0xf97316, // 1: 差
  0xeab308, // 2: 一般
  0x84cc16, // 3: 好
  0x16a34a, // 4: 很好
];

const OVERLAY_COLORS = {
  coveredCyan: 0x2ec4b6,
  coveredCyanStroke: 0x168077,
  missingOrange: 0xf97316,
  wasteShortOrange: 0xfb923c,
  schoolElemCyan: 0x56cfe1,
  schoolBothGreen: 0x2b9348,
  utilSuppliedBlue: 0x3b82f6,
  utilMissingGray: 0x64748b,
  waterDrop: 0x38bdf8,
  powerBolt: 0xfacc15,
  gasFlame: 0xf97316,
  gold: 0xffd147,
  dangerRed: 0xd2473a,
  validGreen: 0x2ecc94,
  invalidGray: 0x5b646e,
  terrainGlow: 0x7ce8c8,
  envPositive: 0x22c55e,
  envNeutral: 0xbef264,
  envNegative: 0x78350f,
  pollutionRipple: 0x92400e,
  noiseRipple: 0xeab308,
  exhaustRipple: 0x64748b,
  parkBrush: 0x4ade80,
  wasteBrush: 0xd97706,
} as const;

const SERVICE_SUBMODE_KEY: Readonly<
  Record<Exclude<ServiceViewSubMode, 'school' | 'waste'>, PublicServiceKey>
> = {
  police: 'policeStation',
  fire: 'fireStation',
  hospital: 'hospital',
};

const SERVICE_FLAG_BY_KEY: Readonly<Record<PublicServiceKey, number>> = {
  policeStation: BUILDING_SERVICE_FLAG.POLICE,
  fireStation: BUILDING_SERVICE_FLAG.FIRE,
  hospital: BUILDING_SERVICE_FLAG.HOSPITAL,
  elementarySchool: BUILDING_SERVICE_FLAG.ELEMENTARY,
  middleSchool: BUILDING_SERVICE_FLAG.MIDDLE,
};

/** 缓存的 F3 / F6 扩散波纹源（仅在数据或视野变更时收集，帧步进时 O(sources) 重绘波纹层）。 */
export interface OverlayRippleSource {
  readonly cx: number;
  readonly cy: number;
  readonly maxRadiusTiles: number;
  readonly color: number;
}

/** 供覆盖层使用的绘制目标集合（分离静态层、O(1) 闪烁层与独立波纹层）。 */
export interface ServiceOverlayDrawTargets {
  readonly staticG: Graphics;
  readonly flashG: Graphics;
  readonly rippleG: Graphics;
  readonly rippleSources?: OverlayRippleSource[];
  hasFlash: boolean;
  hasRipple: boolean;
}

/** 计算给定时间点下的呼吸闪烁透明度（1,200 ms 周期）。 */
export function computeServiceBlinkAlpha(timeMs: number): number {
  const phase =
    ((timeMs % SERVICE_BLINK_PERIOD_MS) + SERVICE_BLINK_PERIOD_MS) % SERVICE_BLINK_PERIOD_MS;
  const half = SERVICE_BLINK_PERIOD_MS / 2;
  const tri = phase <= half ? phase / half : (SERVICE_BLINK_PERIOD_MS - phase) / half;
  return 0.25 + tri * 0.6;
}

function strokeDashedIsoEllipse(
  g: Graphics,
  geom: { readonly cx: number; readonly cy: number; readonly rx: number; readonly ry: number },
  stroke: { readonly color: number; readonly width: number; readonly alpha: number },
): void {
  const segments = 32;
  for (let i = 0; i < segments; i += 2) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1.15) / segments) * Math.PI * 2;
    g.moveTo(geom.cx + Math.cos(a0) * geom.rx, geom.cy + Math.sin(a0) * geom.ry);
    g.lineTo(geom.cx + Math.cos(a1) * geom.rx, geom.cy + Math.sin(a1) * geom.ry);
    g.stroke(stroke);
  }
}

/** 计算 2.5D 等距投影下的覆盖圈椭圆（支持实线或虚线）。 */
export function drawIsoCoverageEllipse(
  g: Graphics,
  cx: number,
  cy: number,
  radiusTiles: number,
  style: {
    readonly strokeColor: number;
    readonly fillColor?: number;
    readonly fillAlpha?: number;
    readonly strokeAlpha?: number;
    readonly dashed?: boolean;
    readonly width?: number;
  },
): void {
  if (radiusTiles <= 0) return;
  const rx = radiusTiles * (TILE_W / 2);
  const ry = radiusTiles * (TILE_H / 2);
  if (style.fillColor !== undefined && (style.fillAlpha ?? 0) > 0) {
    g.ellipse(cx, cy, rx, ry);
    g.fill({ color: style.fillColor, alpha: style.fillAlpha });
  }
  const stroke = {
    color: style.strokeColor,
    width: style.width ?? (style.dashed ? 2 : 1.8),
    alpha: style.strokeAlpha ?? (style.dashed ? 0.92 : 0.85),
  };
  if (style.dashed) {
    strokeDashedIsoEllipse(g, { cx, cy, rx, ry }, stroke);
    return;
  }
  g.ellipse(cx, cy, rx, ry);
  g.stroke(stroke);
}

/** 绘制向外扩散的同心等距波纹（1,600 ms 周期，用于 F3 厂与 F6 污染/噪音/尾气源）。 */
export function drawExpandingRipples(
  g: Graphics,
  cx: number,
  cy: number,
  opts: { readonly maxRadiusTiles: number; readonly color: number; readonly animTimeMs: number },
): void {
  const basePhase =
    (((opts.animTimeMs % SOURCE_RIPPLE_PERIOD_MS) + SOURCE_RIPPLE_PERIOD_MS) %
      SOURCE_RIPPLE_PERIOD_MS) /
    SOURCE_RIPPLE_PERIOD_MS;
  const clampedR = Math.max(1.5, Math.min(8, opts.maxRadiusTiles));
  for (let ring = 0; ring < 2; ring += 1) {
    const p = (basePhase + ring * 0.5) % 1;
    const r = Math.max(0.5, p * clampedR);
    drawIsoCoverageEllipse(g, cx, cy, r, {
      strokeColor: opts.color,
      strokeAlpha: Math.max(0.08, (1 - p) * 0.72),
      width: 1.8,
    });
  }
}

/** 按缓存波纹源列表批量绘制扩散波纹（供帧步进与冻结时钟直接重绘波纹层）。 */
export function drawRippleSources(
  g: Graphics,
  sources: readonly OverlayRippleSource[],
  animTimeMs: number,
): void {
  for (const src of sources) {
    drawExpandingRipples(g, src.cx, src.cy, {
      maxRadiusTiles: src.maxRadiusTiles,
      color: src.color,
      animTimeMs,
    });
  }
}

function emitRippleSource(
  targets: ServiceOverlayDrawTargets,
  source: OverlayRippleSource,
  animTimeMs: number,
): void {
  targets.rippleSources?.push(source);
  drawExpandingRipples(targets.rippleG, source.cx, source.cy, {
    maxRadiusTiles: source.maxRadiusTiles,
    color: source.color,
    animTimeMs,
  });
  targets.hasRipple = true;
}

function traceBuildingQuad(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): { centerX: number; centerY: number } {
  const q = computeBuildingFootprintQuad(terrain, b, 0.04);
  g.moveTo(q.topX, q.topY)
    .lineTo(q.rightX, q.rightY)
    .lineTo(q.bottomX, q.bottomY)
    .lineTo(q.leftX, q.leftY)
    .closePath();
  return { centerX: q.centerX, centerY: q.centerY };
}

function fillBuildingQuad(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  style: { readonly fillColor: number; readonly alpha: number; readonly strokeColor?: number },
): { centerX: number; centerY: number } {
  const center = traceBuildingQuad(g, terrain, b);
  g.fill({ color: style.fillColor, alpha: style.alpha });
  if (style.strokeColor !== undefined) {
    g.stroke({ color: style.strokeColor, width: 1.5, alpha: Math.min(1, style.alpha + 0.22) });
  }
  return center;
}

function resolveServiceCircleColor(
  key: PublicServiceKey,
  subMode: Exclude<ServiceViewSubMode, 'waste'>,
): number | null {
  if (subMode === 'school') {
    if (key === 'elementarySchool') return OVERLAY_COLORS.schoolElemCyan;
    if (key === 'middleSchool') return OVERLAY_COLORS.schoolBothGreen;
    return null;
  }
  return key === SERVICE_SUBMODE_KEY[subMode] ? OVERLAY_COLORS.coveredCyan : null;
}

function drawServiceCirclesForSubMode(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  subMode: Exclude<ServiceViewSubMode, 'waste'>,
): void {
  for (const fac of snapshot.facilities) {
    if (
      fac.kind !== 'public_service' ||
      fac.connectedToRoad === false ||
      fac.status === 'constructing'
    ) {
      continue;
    }
    const key = normalizePublicServiceSubtype(fac.subtype);
    const color = key && fac.coverageRadius ? resolveServiceCircleColor(key, subMode) : null;
    if (color === null || !fac.coverageRadius) continue;
    const q = computeBuildingFootprintQuad(terrain, fac, 0.02);
    drawIsoCoverageEllipse(g, q.centerX, q.centerY, fac.coverageRadius, {
      strokeColor: color,
      fillColor: color,
      fillAlpha: 0.08,
    });
  }
}

function drawWasteViewOverlay(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  visibilityMask: Uint8Array | null,
): number {
  let rendered = 0;
  for (const cluster of snapshot.wasteStatus.clusters) {
    if (cluster.tiles.length === 0) continue;
    let sx = 0;
    let sy = 0;
    for (const tile of cluster.tiles) {
      sx += tile % MAP_SIZE;
      sy += Math.floor(tile / MAP_SIZE);
    }
    const pt = tileCenterToWorld(
      terrain,
      Math.round(sx / cluster.tiles.length),
      Math.round(sy / cluster.tiles.length),
      0,
    );
    const ratio = cluster.capacity > 0 ? cluster.handledPopulation / cluster.capacity : 0;
    drawProgressRing(targets.staticG, pt.x, pt.y - 10, Math.min(1, ratio));
    rendered += 1;
  }
  if (snapshot.wasteStatus.shortfallBps <= 0) return rendered;
  for (const b of snapshot.buildings) {
    if (b.type !== 'residential') continue;
    if (visibilityMask && visibilityMask[chunkIndexOfBuilding(b)] !== 1) continue;
    traceBuildingQuad(targets.flashG, terrain, b);
    targets.flashG.fill({ color: OVERLAY_COLORS.wasteShortOrange, alpha: 1 });
    targets.hasFlash = true;
    rendered += 1;
  }
  return rendered;
}

function drawSchoolModeResidential(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): void {
  const school = b.schoolStatus ?? 'none';
  if (school === 'both') {
    fillBuildingQuad(targets.staticG, terrain, b, {
      fillColor: OVERLAY_COLORS.schoolBothGreen,
      alpha: 0.72,
    });
    return;
  }
  if (school === 'elementary_only') {
    fillBuildingQuad(targets.staticG, terrain, b, {
      fillColor: OVERLAY_COLORS.schoolElemCyan,
      alpha: 0.68,
    });
    return;
  }
  traceBuildingQuad(targets.flashG, terrain, b);
  targets.flashG.fill({ color: OVERLAY_COLORS.missingOrange, alpha: 1 });
  targets.hasFlash = true;
}

function drawSingleServiceResidential(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  flag: number,
): void {
  if (((b.serviceFlags ?? 0) & flag) !== 0) {
    fillBuildingQuad(targets.staticG, terrain, b, {
      fillColor: OVERLAY_COLORS.coveredCyan,
      alpha: 0.68,
      strokeColor: OVERLAY_COLORS.coveredCyanStroke,
    });
    return;
  }
  traceBuildingQuad(targets.flashG, terrain, b);
  targets.flashG.fill({ color: OVERLAY_COLORS.missingOrange, alpha: 1 });
  targets.hasFlash = true;
}

/** 绘制 F2 / F2a / F2b 公共服务覆盖视图。 */
export function drawPublicServiceOverlay(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  subMode: ServiceViewSubMode,
  visibilityMask: Uint8Array | null,
): number {
  if (subMode === 'waste') {
    return drawWasteViewOverlay(targets, terrain, snapshot, visibilityMask);
  }
  drawServiceCirclesForSubMode(targets.staticG, terrain, snapshot, subMode);
  const flag = subMode === 'school' ? 0 : SERVICE_FLAG_BY_KEY[SERVICE_SUBMODE_KEY[subMode]];
  let count = 0;
  for (const b of snapshot.buildings) {
    if (b.type !== 'residential') continue;
    if (visibilityMask && visibilityMask[chunkIndexOfBuilding(b)] !== 1) continue;
    count += 1;
    if (subMode === 'school') drawSchoolModeResidential(targets, terrain, b);
    else drawSingleServiceResidential(targets, terrain, b, flag);
  }
  return count;
}

function drawMissingUtilityIcons(
  g: Graphics,
  cx: number,
  cy: number,
  missing: { readonly water: boolean; readonly power: boolean; readonly gas: boolean },
): void {
  const icons: ('water' | 'power' | 'gas')[] = [];
  if (missing.water) icons.push('water');
  if (missing.power) icons.push('power');
  if (missing.gas) icons.push('gas');
  const y = cy - 22;
  const startX = cx - ((icons.length - 1) * 10) / 2;
  for (let i = 0; i < icons.length; i += 1) {
    const x = startX + i * 10;
    const kind = icons[i];
    g.circle(x, y, 4.5).fill({ color: 0x13303d, alpha: 0.92 });
    if (kind === 'water') {
      g.poly([x, y - 3, x + 2.5, y + 1.5, x, y + 3, x - 2.5, y + 1.5]).fill({
        color: OVERLAY_COLORS.waterDrop,
      });
    } else if (kind === 'power') {
      g.poly([
        x + 1,
        y - 3,
        x - 2,
        y + 0.5,
        x + 0.2,
        y + 0.5,
        x - 1,
        y + 3.2,
        x + 2.2,
        y - 0.5,
        x,
        y - 0.5,
      ]).fill({ color: OVERLAY_COLORS.powerBolt });
    } else {
      g.circle(x, y + 0.5, 2.3).fill({ color: OVERLAY_COLORS.gasFlame });
      g.poly([x, y - 3, x + 2, y + 0.5, x - 2, y + 0.5]).fill({ color: 0xfef08a });
    }
  }
}

function checkBuildingUtilityMissing(
  b: ReadonlyBuildingRenderItem,
  cityLevel: number,
): {
  readonly water: boolean;
  readonly power: boolean;
  readonly gas: boolean;
} {
  const needsPower = b.type !== 'agricultural' || b.category === 'greenhouse';
  const needsGas = b.type === 'residential' && cityLevel >= GAS_UNLOCK_LEVEL;
  return {
    water: !b.hasWater,
    power: needsPower && !b.hasPower,
    gas: needsGas && b.hasGas === false,
  };
}

function drawUtilityPlantRipples(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  facilities: readonly ReadonlyFacilityRenderItem[],
  animTimeMs: number,
): void {
  for (const fac of facilities) {
    if (
      fac.kind !== 'utility_plant' ||
      fac.connectedToRoad === false ||
      fac.status === 'constructing'
    ) {
      continue;
    }
    const key = normalizeUtilityPlantSubtype(fac.subtype);
    const cat = key ? getUtilityResourceCategory(key) : 'water';
    const color =
      cat === 'water'
        ? OVERLAY_COLORS.waterDrop
        : cat === 'power'
          ? OVERLAY_COLORS.powerBolt
          : OVERLAY_COLORS.gasFlame;
    const q = computeBuildingFootprintQuad(terrain, fac, 0.02);
    emitRippleSource(
      targets,
      { cx: q.centerX, cy: q.centerY, maxRadiusTiles: 3 + fac.level, color },
      animTimeMs,
    );
  }
}

/** 绘制 F3 水电燃气视图（供齐蓝色、断供灰闪+顶图标、厂位置扩散波纹）。 */
export function drawUtilitiesOverlay(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  visibilityMask: Uint8Array | null,
  animTimeMs: number,
): number {
  let count = 0;
  for (const b of snapshot.buildings) {
    if (visibilityMask && visibilityMask[chunkIndexOfBuilding(b)] !== 1) continue;
    count += 1;
    const missing = checkBuildingUtilityMissing(b, snapshot.level);
    if (!missing.water && !missing.power && !missing.gas) {
      fillBuildingQuad(targets.staticG, terrain, b, {
        fillColor: OVERLAY_COLORS.utilSuppliedBlue,
        alpha: 0.68,
      });
    } else {
      const center = traceBuildingQuad(targets.flashG, terrain, b);
      targets.flashG.fill({ color: OVERLAY_COLORS.utilMissingGray, alpha: 1 });
      drawMissingUtilityIcons(targets.staticG, center.centerX, center.centerY, missing);
      targets.hasFlash = true;
    }
  }
  drawUtilityPlantRipples(targets, terrain, snapshot.facilities, animTimeMs);
  return count;
}

function drawSatisfactionFaceBadge(
  g: Graphics,
  cx: number,
  cy: number,
  tier: SatisfactionTier,
): void {
  const fill = SATISFACTION_TIER_COLORS[tier];
  const y = cy - 18;
  g.circle(cx, y, 6.5).fill({ color: fill, alpha: 0.96 });
  g.circle(cx, y, 6.5).stroke({ color: 0x1e293b, width: 1.2 });
  g.circle(cx - 2.2, y - 1.5, 1).fill({ color: 0x1e293b });
  g.circle(cx + 2.2, y - 1.5, 1).fill({ color: 0x1e293b });
  if (tier >= 3) {
    const start = 0.2;
    g.moveTo(cx + Math.cos(start) * 2.8, y + 0.4 + Math.sin(start) * 2.8)
      .arc(cx, y + 0.4, 2.8, start, Math.PI - 0.2)
      .stroke({ color: 0x1e293b, width: 1.3 });
  } else if (tier <= 1) {
    const start = Math.PI + 0.25;
    g.moveTo(cx + Math.cos(start) * 2.8, y + 4.2 + Math.sin(start) * 2.8)
      .arc(cx, y + 4.2, 2.8, start, Math.PI * 2 - 0.25)
      .stroke({
        color: 0x1e293b,
        width: 1.3,
      });
  } else {
    g.moveTo(cx - 2.5, y + 2.2)
      .lineTo(cx + 2.5, y + 2.2)
      .stroke({ color: 0x1e293b, width: 1.3 });
  }
}

/** 绘制 F5 满意度视图（每栋住宅五档底色与头顶五档表情）。 */
export function drawSatisfactionOverlay(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  visibilityMask: Uint8Array | null,
): number {
  let count = 0;
  for (const b of snapshot.buildings) {
    if (b.type !== 'residential') continue;
    if (visibilityMask && visibilityMask[chunkIndexOfBuilding(b)] !== 1) continue;
    const fill = SATISFACTION_TIER_COLORS[b.satisfactionTier];
    const center = fillBuildingQuad(targets.staticG, terrain, b, { fillColor: fill, alpha: 0.56 });
    drawSatisfactionFaceBadge(targets.staticG, center.centerX, center.centerY, b.satisfactionTier);
    count += 1;
  }
  return count;
}

function resolveEnvTileColor(score: number): { readonly rgb: number; readonly alpha: number } {
  if (score > 0) {
    const ratio = Math.min(1, score / 45);
    return {
      rgb: blendRgb(OVERLAY_COLORS.envNeutral, OVERLAY_COLORS.envPositive, ratio),
      alpha: 0.22 + ratio * 0.4,
    };
  }
  const ratio = Math.min(1, Math.abs(score) / 60);
  return {
    rgb: blendRgb(0xd97706, OVERLAY_COLORS.envNegative, ratio),
    alpha: 0.24 + ratio * 0.44,
  };
}

const POLLUTION_FACILITY_SUBTYPES = new Set(['thermalPowerPlant', 'thermal_power_plant', 'zoo']);

const NOISE_FACILITY_SUBTYPES = new Set(['stadium', 'amusement_park', 'logistics_park']);

function resolveFacilityEnvRippleColor(fac: ReadonlyFacilityRenderItem): number | null {
  if (fac.status === 'constructing') return null;
  if (fac.kind === 'waste_site' || POLLUTION_FACILITY_SUBTYPES.has(fac.subtype)) {
    return OVERLAY_COLORS.pollutionRipple;
  }
  if (NOISE_FACILITY_SUBTYPES.has(fac.subtype)) return OVERLAY_COLORS.noiseRipple;
  return null;
}

interface ExhaustRippleCandidate {
  readonly tx: number;
  readonly ty: number;
  readonly severity: number;
}

function emitFacilityEnvRipples(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  ctx: {
    readonly visibilityMask: Uint8Array | null;
    readonly animTimeMs: number;
    remaining: number;
  },
): void {
  for (const fac of snapshot.facilities) {
    if (ctx.remaining <= 0) return;
    if (ctx.visibilityMask && ctx.visibilityMask[chunkIndexOfBuilding(fac)] !== 1) continue;
    const color = resolveFacilityEnvRippleColor(fac);
    if (color === null) continue;
    const q = computeBuildingFootprintQuad(terrain, fac, 0.04);
    emitRippleSource(
      targets,
      { cx: q.centerX, cy: q.centerY, maxRadiusTiles: 4, color },
      ctx.animTimeMs,
    );
    ctx.remaining -= 1;
  }
}

function emitBuildingEnvRipplesByTier(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  tier: 'heavy' | 'medium',
  ctx: {
    readonly visibilityMask: Uint8Array | null;
    readonly animTimeMs: number;
    remaining: number;
  },
): void {
  const radius = tier === 'heavy' ? 5 : 3.5;
  for (const b of snapshot.buildings) {
    if (ctx.remaining <= 0) return;
    if (b.pollutionTier !== tier) continue;
    if (ctx.visibilityMask && ctx.visibilityMask[chunkIndexOfBuilding(b)] !== 1) continue;
    const q = computeBuildingFootprintQuad(terrain, b, 0.04);
    emitRippleSource(
      targets,
      {
        cx: q.centerX,
        cy: q.centerY,
        maxRadiusTiles: radius,
        color: OVERLAY_COLORS.pollutionRipple,
      },
      ctx.animTimeMs,
    );
    ctx.remaining -= 1;
  }
}

function emitExhaustEnvRipples(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  candidates: readonly ExhaustRippleCandidate[],
  ctx: { readonly animTimeMs: number; remaining: number },
): void {
  if (ctx.remaining <= 0 || candidates.length === 0) return;
  const sorted =
    candidates.length > ctx.remaining
      ? [...candidates].sort((a, b) => b.severity - a.severity)
      : candidates;
  for (const item of sorted) {
    if (ctx.remaining <= 0) return;
    const pt = tileCenterToWorld(terrain, item.tx, item.ty, 0);
    emitRippleSource(
      targets,
      { cx: pt.x, cy: pt.y, maxRadiusTiles: 2.5, color: OVERLAY_COLORS.exhaustRipple },
      ctx.animTimeMs,
    );
    ctx.remaining -= 1;
  }
}

function drawEnvSourceRipples(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  ctx: {
    readonly visibilityMask: Uint8Array | null;
    readonly animTimeMs: number;
    readonly exhaustCandidates: readonly ExhaustRippleCandidate[];
  },
): void {
  const budget = {
    visibilityMask: ctx.visibilityMask,
    animTimeMs: ctx.animTimeMs,
    remaining: MAX_ENV_RIPPLE_SOURCES,
  };
  emitFacilityEnvRipples(targets, terrain, snapshot, budget);
  emitBuildingEnvRipplesByTier(targets, terrain, snapshot, 'heavy', budget);
  emitBuildingEnvRipplesByTier(targets, terrain, snapshot, 'medium', budget);
  emitExhaustEnvRipples(targets, terrain, ctx.exhaustCandidates, budget);
}

function pickStrongerExhaust(
  current: ExhaustRippleCandidate | null,
  tx: number,
  ty: number,
  exhaustVal: number,
): ExhaustRippleCandidate | null {
  if (exhaustVal >= 0) return current;
  const severity = -exhaustVal;
  return !current || severity > current.severity ? { tx, ty, severity } : current;
}

function drawEnvTileAt(
  staticG: Graphics,
  terrain: TerrainData,
  score: number,
  tile: { readonly tx: number; readonly ty: number; readonly scale: number },
): boolean {
  if (score >= -4 && score <= 4) return false;
  const { rgb, alpha } = resolveEnvTileColor(score);
  const pt = tileCenterToWorld(terrain, tile.tx, tile.ty, 0);
  traceIsoDiamond(staticG, pt.x, pt.y, tile.scale);
  staticG.fill({ color: rgb, alpha });
  return true;
}

function drawEnvChunkTiles(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  chunk: ChunkCoord,
  opts: { readonly stride: number; readonly scale: number },
): { readonly rendered: number; readonly bestExhaust: ExhaustRippleCandidate | null } {
  const startX = chunk.cx * CHUNK_TILES;
  const startY = chunk.cy * CHUNK_TILES;
  const maxY = Math.min(MAP_SIZE, startY + CHUNK_TILES);
  const maxX = Math.min(MAP_SIZE, startX + CHUNK_TILES);
  let rendered = 0;
  let bestExhaust: ExhaustRippleCandidate | null = null;
  for (let ty = startY; ty < maxY; ty += opts.stride) {
    const rowOffset = ty * MAP_SIZE;
    for (let tx = startX; tx < maxX; tx += opts.stride) {
      const idx = rowOffset + tx;
      bestExhaust = pickStrongerExhaust(bestExhaust, tx, ty, snapshot.envExhaustGrid[idx] ?? 0);
      if (
        drawEnvTileAt(targets.staticG, terrain, snapshot.envScoreGrid[idx] ?? 0, {
          tx,
          ty,
          scale: opts.scale,
        })
      ) {
        rendered += 1;
      }
    }
  }
  return { rendered, bestExhaust };
}

/** 绘制 F6 环境视图（可见分块降采样批量绿→褐着色 + 限流污染/噪音/尾气源扩散波纹）。 */
export function drawEnvironmentOverlay(
  targets: ServiceOverlayDrawTargets,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  ctx: {
    readonly visibleChunks: readonly ChunkCoord[];
    readonly visibilityMask: Uint8Array | null;
    readonly animTimeMs: number;
  },
): number {
  const stride = ctx.visibleChunks.length > 16 ? 2 : 1;
  const scale = stride === 2 ? 1.92 : 0.96;
  let rendered = 0;
  const exhaustCandidates: ExhaustRippleCandidate[] = [];
  for (const chunk of ctx.visibleChunks) {
    const chunkRes = drawEnvChunkTiles(targets, terrain, snapshot, chunk, { stride, scale });
    rendered += chunkRes.rendered;
    if (chunkRes.bestExhaust) exhaustCandidates.push(chunkRes.bestExhaust);
  }
  drawEnvSourceRipples(targets, terrain, snapshot, {
    visibilityMask: ctx.visibilityMask,
    animTimeMs: ctx.animTimeMs,
    exhaustCandidates,
  });
  return rendered;
}

function resolvePlacePreviewRadius(place: PlaceFacilityPreview): number {
  if (place.spec?.coverageRadius) return place.spec.coverageRadius;
  if (place.spec?.kind !== 'reward_building') return 0;
  return resolveRewardEffectCircle(place.spec.canonicalSubtype, BALANCE_CONFIG_V1)?.radius ?? 0;
}

function drawPlacePreviewCircle(
  g: Graphics,
  cx: number,
  cy: number,
  radius: number,
  ok: boolean,
): void {
  if (radius <= 0) return;
  drawIsoCoverageEllipse(g, cx, cy, radius, {
    strokeColor: ok ? OVERLAY_COLORS.gold : OVERLAY_COLORS.invalidGray,
    fillColor: ok ? OVERLAY_COLORS.coveredCyan : undefined,
    fillAlpha: ok ? 0.1 : 0,
    dashed: true,
  });
}

function drawPlaceFacilityPreview(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  place: PlaceFacilityPreview,
): void {
  if (!place.rect) return;
  const q = computeBuildingFootprintQuad(terrain, place.rect, 0.04);
  const ok = place.valid && place.canAfford;
  g.moveTo(q.topX, q.topY)
    .lineTo(q.rightX, q.rightY)
    .lineTo(q.bottomX, q.bottomY)
    .lineTo(q.leftX, q.leftY)
    .closePath();
  g.fill({ color: ok ? OVERLAY_COLORS.validGreen : OVERLAY_COLORS.invalidGray, alpha: 0.44 });
  g.stroke({ color: ok ? 0xffffff : OVERLAY_COLORS.dangerRed, width: 2 });

  drawPlacePreviewCircle(g, q.centerX, q.centerY, resolvePlacePreviewRadius(place), ok);
  if (snapshot && place.expropriatedBuildingIds.length > 0) {
    drawBuildingOutlineSet(g, terrain, snapshot, new Set(place.expropriatedBuildingIds), {
      strokeColor: OVERLAY_COLORS.dangerRed,
      fillAlpha: 0.28,
    });
  }
}

function drawBrushFacilityPreview(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  brush: FacilityBrushPreview,
): void {
  const fillRgb = brush.kind === 'park' ? OVERLAY_COLORS.parkBrush : OVERLAY_COLORS.wasteBrush;
  drawTileSetHighlight(g, terrain, brush.validTiles, fillRgb, 0.36);
  if (brush.excludedTiles.length > 0) {
    drawTileSetHighlight(g, terrain, brush.excludedTiles, OVERLAY_COLORS.invalidGray, 0.16);
  }
  if (snapshot && brush.expropriatedBuildingIds.length > 0) {
    drawBuildingOutlineSet(g, terrain, snapshot, new Set(brush.expropriatedBuildingIds), {
      strokeColor: OVERLAY_COLORS.dangerRed,
      fillAlpha: 0.28,
    });
  }
}

function drawDemolishFacilityPreview(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  demolish: FacilityDemolishPreview,
): void {
  if (!demolish.valid || !demolish.facility) return;
  const q = computeBuildingFootprintQuad(terrain, demolish.facility, 0.02);
  g.moveTo(q.topX, q.topY)
    .lineTo(q.rightX, q.rightY)
    .lineTo(q.bottomX, q.bottomY)
    .lineTo(q.leftX, q.leftY)
    .closePath();
  g.fill({ color: OVERLAY_COLORS.dangerRed, alpha: 0.28 });
  g.stroke({ color: OVERLAY_COLORS.dangerRed, width: 2.4 });
  if (snapshot && demolish.impact && demolish.impact.affectedBuildingIds.length > 0) {
    drawBuildingOutlineSet(g, terrain, snapshot, new Set(demolish.impact.affectedBuildingIds), {
      strokeColor: OVERLAY_COLORS.missingOrange,
      fillAlpha: 0.22,
    });
  }
}

/** 绘制 D6 定点放设施与 D15 公园/垃圾刷子预览虚影（含合法格发亮、覆盖圆预览与征收染红）。 */
export function drawFacilityBuildPreviews(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  previews: {
    readonly placePreview?: PlaceFacilityPreview | null;
    readonly brushPreview?: FacilityBrushPreview | null;
    readonly demolishPreview?: FacilityDemolishPreview | null;
    readonly validHighlightTiles?: readonly number[];
  },
): void {
  if (previews.validHighlightTiles && previews.validHighlightTiles.length > 0) {
    drawTileSetHighlight(
      g,
      terrain,
      previews.validHighlightTiles,
      OVERLAY_COLORS.terrainGlow,
      0.24,
    );
  }
  if (previews.placePreview) {
    drawPlaceFacilityPreview(g, terrain, snapshot, previews.placePreview);
  }
  if (previews.brushPreview) {
    drawBrushFacilityPreview(g, terrain, snapshot, previews.brushPreview);
  }
  if (previews.demolishPreview) {
    drawDemolishFacilityPreview(g, terrain, snapshot, previews.demolishPreview);
  }
}

function drawSelectedRewardEffect(
  g: Graphics,
  cx: number,
  cy: number,
  detail: Extract<FacilityInspectDetail, { kind: 'reward_building' }>,
): void {
  if (!detail.effectCircle) return;
  const circleColor =
    detail.effectCircle.kind === 'wetland_clean'
      ? OVERLAY_COLORS.validGreen
      : detail.effectCircle.kind === 'noise'
        ? OVERLAY_COLORS.noiseRipple
        : OVERLAY_COLORS.pollutionRipple;
  drawIsoCoverageEllipse(g, cx, cy, detail.effectCircle.radius, {
    strokeColor: circleColor,
    fillColor: circleColor,
    fillAlpha: 0.09,
    dashed: true,
  });
}

/** 绘制 E4 / E7 / E11 / E12 选中设施高亮（金色虚线覆盖圈 / 受供楼亮起 / 奖励范围圈 / 公园与垃圾轮廓）。 */
export function drawSelectedFacilityHighlight(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  facility: ReadonlyFacilityRenderItem,
  detail: FacilityInspectDetail,
): void {
  const q = computeBuildingFootprintQuad(terrain, facility, 0.02);
  g.moveTo(q.topX, q.topY)
    .lineTo(q.rightX, q.rightY)
    .lineTo(q.bottomX, q.bottomY)
    .lineTo(q.leftX, q.leftY)
    .closePath();
  g.stroke({ color: OVERLAY_COLORS.gold, width: 2.4 });

  if (detail.kind === 'public_service') {
    drawIsoCoverageEllipse(g, q.centerX, q.centerY, detail.radius, {
      strokeColor: OVERLAY_COLORS.gold,
      fillColor: OVERLAY_COLORS.gold,
      fillAlpha: 0.08,
      dashed: true,
      width: 2.2,
    });
  } else if (detail.kind === 'utility_plant' && snapshot && detail.suppliedBuildingIds.length > 0) {
    drawBuildingOutlineSet(g, terrain, snapshot, new Set(detail.suppliedBuildingIds), {
      strokeColor: OVERLAY_COLORS.waterDrop,
      fillAlpha: 0.3,
    });
  } else if (detail.kind === 'reward_building') {
    drawSelectedRewardEffect(g, q.centerX, q.centerY, detail);
  } else if (detail.kind === 'park') {
    drawTileSetHighlight(g, terrain, detail.tiles, OVERLAY_COLORS.parkBrush, 0.24);
    drawIsoCoverageEllipse(g, q.centerX, q.centerY, detail.envRadius, {
      strokeColor: OVERLAY_COLORS.parkBrush,
      dashed: true,
    });
  } else if (detail.kind === 'waste_site') {
    drawTileSetHighlight(g, terrain, detail.allWasteTiles, OVERLAY_COLORS.wasteBrush, 0.28);
  }
}
