import {
  getPublicServiceBudgetGroup,
  normalizePublicServiceSubtype,
  normalizeUtilityPlantSubtype,
  type PolicyTier,
  type PublicServiceBudgetGroup,
  type PublicServiceKey,
  REWARD_BUILDINGS_V1,
  type RewardPriceTier,
  type UtilityPlantKey,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type {
  BudgetEmojiTriggerEvent,
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import {
  chunkIndexOfBuilding,
  computeBuildingFootprintQuad,
  type FootprintQuad,
} from './building-draw';
import { drawTransportHubFacility, packBakedTransportHubColor } from './hub-draw';
import { drawProgressRing } from './road-draw-built';
import { adjustBrightness } from './terrain-raster';

/** 未连路设施警告红标呼吸周期（毫秒）。 */
export const DISCONNECTED_WARN_PERIOD_MS = 1_000;

const DANGER_RED = 0xd2473a;
const GOLD_ACCENT = 0xffd147;
const SCAFFOLD_BASE = 0xd9c698;
const SCAFFOLD_STROKE = 0xc29b4a;

const PUBLIC_SERVICE_STYLES: Readonly<
  Record<
    PublicServiceKey,
    { readonly roof: number; readonly wall: number; readonly height: number }
  >
> = {
  policeStation: { roof: 0x2b5d9e, wall: 0xe3e8ef, height: 18 },
  fireStation: { roof: 0xc93b3b, wall: 0xede2d8, height: 18 },
  hospital: { roof: 0xe5f4f2, wall: 0xf4f8f7, height: 26 },
  elementarySchool: { roof: 0xd99b38, wall: 0xf0e6d2, height: 16 },
  middleSchool: { roof: 0x347885, wall: 0xe4ebe8, height: 22 },
};

const UTILITY_BAKED_COLORS: Readonly<Record<UtilityPlantKey, number>> = {
  waterPlant: 0x38bdf8,
  groundwaterPlant: 0x0ea5e9,
  thermalPowerPlant: 0x7c6f64,
  windPowerPlant: 0xdbeafe,
  solarPowerPlant: 0x1d4ed8,
  gasPlant: 0xf59e0b,
};

const REWARD_PRICE_HEIGHT: Readonly<Record<RewardPriceTier, number>> = {
  small: 18,
  medium: 25,
  large: 32,
  xlarge: 40,
};

const REWARD_THEME_COLOR: Readonly<Record<string, number>> = {
  city_hall: 0xd4a34a,
  eco_center: 0x2ea86e,
  library: 0x8f6b4e,
  traffic_hq: 0x3b78b8,
  stadium: 0xd6514b,
  central_park: 0x45a852,
  botanical_garden: 0x52b768,
  zoo: 0x8db34b,
  logistics_park: 0xb87f3d,
  vocational_college: 0x4b749f,
  agri_tech_park: 0x7cb342,
  university: 0x3f6294,
  wetland_park: 0x34a89a,
  talent_center: 0x5b6eb8,
  cultural_center: 0xc76359,
  hot_spring_resort: 0xe08d4f,
  tech_park: 0x4361ee,
  convention_center: 0x4ea8de,
  museum: 0xc29b61,
  amusement_park: 0xe85d9e,
  observation_tower: 0x38a3d1,
  civic_service_center: 0xc99a3b,
  ice_world: 0x90dbf4,
  flower_sea_park: 0xf472b6,
  tropical_garden: 0x22c55e,
  oceanarium: 0x0284c7,
  indoor_ski_resort: 0xbae6fd,
  alpine_ski_resort: 0xe0f2fe,
  lakeside_old_town: 0xa66e4e,
  seaside_resort: 0x2dd4bf,
};

const REWARD_CONFIG_BY_ID = new Map(REWARD_BUILDINGS_V1.map((item) => [item.id, item]));

/** 判断设施是否由 `BuildingLayer` 绘制（排除留给 `RoadLayer` 的高速匝道与立交）。 */
export function isBuildingLayerFacility(
  fac: Pick<ReadonlyFacilityRenderItem, 'kind' | 'subtype'>,
): boolean {
  if (
    fac.kind === 'transport_facility' &&
    (fac.subtype === 'ramp' || fac.subtype === 'interchange')
  ) {
    return false;
  }
  return true;
}

/** 计算设施锚点所属 16×16 分块索引。 */
export function chunkIndexOfFacility(
  fac: Pick<ReadonlyFacilityRenderItem, 'anchorX' | 'anchorY'>,
): number {
  return chunkIndexOfBuilding(fac);
}

function packActiveBakedFacilityColor(fac: ReadonlyFacilityRenderItem): number {
  switch (fac.kind) {
    case 'park':
      return (1 << 24) | 0x48a856;
    case 'waste_site':
      return (1 << 24) | 0x9c7b4c;
    case 'public_service': {
      const key = normalizePublicServiceSubtype(fac.subtype);
      return (3 << 24) | (key ? PUBLIC_SERVICE_STYLES[key].roof : 0x4a82b5);
    }
    case 'utility_plant': {
      const key = normalizeUtilityPlantSubtype(fac.subtype);
      return ((fac.level + 1) << 24) | (key ? UTILITY_BAKED_COLORS[key] : 0x56a3d9);
    }
    case 'reward_building':
      return (4 << 24) | (REWARD_THEME_COLOR[fac.subtype] ?? 0xd4a34a);
    case 'transport_facility':
      return packBakedTransportHubColor(fac);
    default:
      return -1;
  }
}

/** 计算预画图集（缩小时）设施的快速着色 RGB（返回打包值 `(lift << 24) | rgb`）。 */
export function packBakedFacilityColor(fac: ReadonlyFacilityRenderItem): number {
  if (fac.status === 'constructing') return -1;
  return packActiveBakedFacilityColor(fac);
}

function traceQuad(g: Graphics, q: FootprintQuad, liftY = 0): void {
  g.moveTo(q.topX, q.topY - liftY);
  g.lineTo(q.rightX, q.rightY - liftY);
  g.lineTo(q.bottomX, q.bottomY - liftY);
  g.lineTo(q.leftX, q.leftY - liftY);
  g.closePath();
}

function drawPrism(
  g: Graphics,
  q: FootprintQuad,
  heightPx: number,
  colors: { readonly wallLeft: number; readonly wallRight: number; readonly roof: number },
  alpha = 1,
): void {
  g.moveTo(q.leftX, q.leftY)
    .lineTo(q.bottomX, q.bottomY)
    .lineTo(q.bottomX, q.bottomY - heightPx)
    .lineTo(q.leftX, q.leftY - heightPx)
    .closePath();
  g.fill({ color: colors.wallLeft, alpha });

  g.moveTo(q.bottomX, q.bottomY)
    .lineTo(q.rightX, q.rightY)
    .lineTo(q.rightX, q.rightY - heightPx)
    .lineTo(q.bottomX, q.bottomY - heightPx)
    .closePath();
  g.fill({ color: colors.wallRight, alpha });

  traceQuad(g, q, heightPx);
  g.fill({ color: colors.roof, alpha });
  g.stroke({ color: adjustBrightness(colors.roof, -42), width: 1.1, alpha });
}

function drawConstructingFacilityPad(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
): void {
  const outer = computeBuildingFootprintQuad(terrain, fac, 0.06);
  traceQuad(g, outer);
  g.fill({ color: SCAFFOLD_BASE, alpha: 0.84 });
  g.stroke({ color: SCAFFOLD_STROKE, width: 1.8 });
  g.moveTo(outer.topX, outer.topY).lineTo(outer.bottomX, outer.bottomY);
  g.moveTo(outer.leftX, outer.leftY).lineTo(outer.rightX, outer.rightY);
  g.stroke({ color: SCAFFOLD_STROKE, width: 1.2, alpha: 0.78 });
}

function drawPublicServiceRoofEmblem(
  g: Graphics,
  q: FootprintQuad,
  heightPx: number,
  serviceKey: PublicServiceKey,
  budgetTier: PolicyTier,
): void {
  const cx = q.centerX;
  const cy = q.centerY - heightPx;
  if (serviceKey === 'hospital') {
    g.rect(cx - 5, cy - 1.5, 10, 3).fill({ color: DANGER_RED });
    g.rect(cx - 1.5, cy - 5, 3, 10).fill({ color: DANGER_RED });
  } else if (serviceKey === 'policeStation') {
    g.poly([
      cx,
      cy - 5,
      cx + 4.5,
      cy - 2,
      cx + 3.5,
      cy + 3,
      cx,
      cy + 5,
      cx - 3.5,
      cy + 3,
      cx - 4.5,
      cy - 2,
    ]);
    g.fill({ color: GOLD_ACCENT });
  } else if (serviceKey === 'fireStation') {
    g.rect(cx - 4, cy - 4, 8, 8).fill({ color: 0xfbbf24 });
    g.circle(cx, cy, 2.2).fill({ color: DANGER_RED });
  } else {
    g.poly([cx - 6, cy + 1, cx, cy - 4.5, cx + 6, cy + 1]).fill({
      color: serviceKey === 'elementarySchool' ? 0xfde68a : 0x99f6e4,
    });
  }

  if (budgetTier === 'high') {
    traceQuad(g, q, heightPx);
    g.stroke({ color: GOLD_ACCENT, width: 1.8, alpha: 0.95 });
    g.moveTo(cx + 5, cy - 1).lineTo(cx + 5, cy - 11);
    g.stroke({ color: 0xf8fafc, width: 1.3 });
    g.poly([cx + 5, cy - 11, cx + 11, cy - 8.5, cx + 5, cy - 6]).fill({ color: GOLD_ACCENT });
  }
}

function drawPublicServiceFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const key = normalizePublicServiceSubtype(fac.subtype) ?? 'policeStation';
  const style = PUBLIC_SERVICE_STYLES[key];
  const tier = fac.budgetTier ?? 'normal';
  const delta = tier === 'low' ? -26 : tier === 'high' ? 14 : 0;
  const baseQuad = computeBuildingFootprintQuad(terrain, fac, 0.04);
  const bodyQuad = computeBuildingFootprintQuad(terrain, fac, 0.14);

  traceQuad(g, baseQuad);
  g.fill({ color: 0x9aa8b4, alpha: alpha * 0.92 });
  drawPrism(
    g,
    bodyQuad,
    style.height + (tier === 'high' ? 2 : 0),
    {
      wallLeft: adjustBrightness(style.wall, delta - 12),
      wallRight: adjustBrightness(style.wall, delta - 32),
      roof: adjustBrightness(style.roof, delta),
    },
    alpha,
  );
  drawPublicServiceRoofEmblem(g, bodyQuad, style.height + (tier === 'high' ? 2 : 0), key, tier);
}

function drawWaterPlantDetails(
  g: Graphics,
  q: FootprintQuad,
  level: number,
  isGroundwater: boolean,
  alpha: number,
): void {
  const count = Math.max(1, Math.min(3, level));
  const spacing = 10;
  for (let i = 0; i < count; i += 1) {
    const ox = (i - (count - 1) / 2) * spacing;
    if (isGroundwater) {
      g.rect(q.centerX + ox - 3, q.centerY - 18 - i * 2, 6, 12).fill({ color: 0x0284c7, alpha });
      g.circle(q.centerX + ox, q.centerY - 19 - i * 2, 3.6).fill({ color: 0x7dd3fc, alpha });
    } else {
      g.ellipse(q.centerX + ox, q.centerY - 3, 5.2, 2.8).fill({ color: 0x38bdf8, alpha });
      g.ellipse(q.centerX + ox, q.centerY - 3, 5.2, 2.8).stroke({ color: 0xe0f2fe, width: 1.1 });
    }
  }
  // 高架水塔
  const tx = q.centerX + 5;
  const ty = q.centerY - 14 - level * 3;
  g.rect(tx - 1.5, ty + 4, 3, 10 + level * 2).fill({ color: 0x94a3b8, alpha });
  g.ellipse(tx, ty, 5.5, 3.2).fill({ color: 0x0ea5e9, alpha });
  g.ellipse(tx, ty - 2, 5.5, 2.5).fill({ color: 0xbae6fd, alpha });
}

function drawPowerPlantDetails(
  g: Graphics,
  q: FootprintQuad,
  key: UtilityPlantKey,
  level: number,
  alpha: number,
): void {
  const count = Math.max(1, Math.min(3, level));
  if (key === 'thermalPowerPlant') {
    for (let i = 0; i < count; i += 1) {
      const ox = (i - (count - 1) / 2) * 8;
      const sx = q.centerX + ox;
      const sy = q.centerY - 16 - level * 2;
      g.rect(sx - 2, sy - 10, 4, 12).fill({ color: 0x57534e, alpha });
      g.rect(sx - 2, sy - 8, 4, 2).fill({ color: DANGER_RED, alpha });
      g.circle(sx + 1.5, sy - 13, 2.8).fill({ color: 0x9ca3af, alpha: alpha * 0.6 });
    }
    return;
  }
  if (key === 'windPowerPlant') {
    for (let i = 0; i < count; i += 1) {
      const ox = (i - (count - 1) / 2) * 12;
      const mx = q.centerX + ox;
      const topY = q.centerY - 22 - level * 4;
      g.moveTo(mx, q.centerY - 2)
        .lineTo(mx, topY)
        .stroke({ color: 0xf8fafc, width: 2.2, alpha });
      g.moveTo(mx, topY).lineTo(mx, topY - 8);
      g.moveTo(mx, topY).lineTo(mx + 7, topY + 4);
      g.moveTo(mx, topY).lineTo(mx - 7, topY + 4);
      g.stroke({ color: 0xe0f2fe, width: 1.8, alpha });
      g.circle(mx, topY, 2).fill({ color: 0x38bdf8, alpha });
    }
    return;
  }
  // 太阳能电站蓝板阵列
  const rows = count + 1;
  for (let r = 0; r < rows; r += 1) {
    const ry = q.centerY - 6 + (r - (rows - 1) / 2) * 4.5;
    g.rect(q.centerX - 10 - level * 2, ry - 2, 20 + level * 4, 3.2).fill({
      color: 0x1d4ed8,
      alpha,
    });
    g.stroke({ color: 0x93c5fd, width: 0.9, alpha });
  }
}

function drawGasPlantDetails(g: Graphics, q: FootprintQuad, level: number, alpha: number): void {
  const count = Math.max(1, Math.min(3, level));
  for (let i = 0; i < count; i += 1) {
    const ox = (i - (count - 1) / 2) * 9;
    const cx = q.centerX + ox;
    const cy = q.centerY - 11 - level * 2;
    g.circle(cx, cy, 4.8 + level * 0.6).fill({ color: 0xe2e8f0, alpha });
    g.circle(cx, cy, 4.8 + level * 0.6).stroke({ color: 0xf59e0b, width: 1.4, alpha });
  }
  g.moveTo(q.centerX + 8, q.centerY - 8).lineTo(q.centerX + 8, q.centerY - 22);
  g.stroke({ color: 0x64748b, width: 1.6, alpha });
  g.circle(q.centerX + 8, q.centerY - 23.5, 2.4).fill({ color: 0xf97316, alpha });
}

function drawUtilityPlantFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const key = normalizeUtilityPlantSubtype(fac.subtype) ?? 'waterPlant';
  const baseQuad = computeBuildingFootprintQuad(terrain, fac, 0.04);
  traceQuad(g, baseQuad);
  g.fill({ color: key === 'windPowerPlant' ? 0x7cb86e : 0x8d959e, alpha: alpha * 0.92 });
  g.stroke({ color: 0x5c646d, width: 1.1, alpha });

  if (key !== 'windPowerPlant' && key !== 'solarPowerPlant') {
    const hallQuad = computeBuildingFootprintQuad(terrain, fac, 0.24);
    const hallH = 8 + fac.level * 4;
    const roofColor = UTILITY_BAKED_COLORS[key];
    drawPrism(
      g,
      hallQuad,
      hallH,
      { wallLeft: 0xd6d3ce, wallRight: 0xb8b4ad, roof: roofColor },
      alpha,
    );
  }
  if (key === 'waterPlant' || key === 'groundwaterPlant') {
    drawWaterPlantDetails(g, baseQuad, fac.level, key === 'groundwaterPlant', alpha);
  } else if (key === 'gasPlant') {
    drawGasPlantDetails(g, baseQuad, fac.level, alpha);
  } else {
    drawPowerPlantDetails(g, baseQuad, key, fac.level, alpha);
  }
}

function drawParkFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const q = computeBuildingFootprintQuad(terrain, fac, 0.03);
  const variant = fac.parkVariant ?? 'small_park';
  traceQuad(g, q);
  g.fill({ color: variant === 'lakeside_promenade' ? 0x5bb874 : 0x4ca658, alpha });
  g.stroke({ color: 0x357a40, width: 1, alpha });

  if (variant === 'lakeside_promenade') {
    const deck = computeBuildingFootprintQuad(terrain, fac, 0.36);
    traceQuad(g, deck);
    g.fill({ color: 0xc2935b, alpha });
    // 临水小凉亭
    g.poly([q.centerX - 5, q.centerY - 4, q.centerX, q.centerY - 9, q.centerX + 5, q.centerY - 4]);
    g.fill({ color: 0xb84a39, alpha });
  } else if (variant === 'neighborhood_park') {
    const plaza = computeBuildingFootprintQuad(terrain, fac, 0.42);
    traceQuad(g, plaza);
    g.fill({ color: 0xd9d2c5, alpha });
    g.circle(q.centerX, q.centerY, 3.2).fill({ color: 0x38bdf8, alpha });
  } else {
    g.moveTo(q.leftX * 0.5 + q.centerX * 0.5, q.leftY * 0.5 + q.centerY * 0.5)
      .lineTo(q.rightX * 0.5 + q.centerX * 0.5, q.rightY * 0.5 + q.centerY * 0.5)
      .stroke({ color: 0xdccbb0, width: 2, alpha });
  }
  // 公园冠树
  for (const [ox, oy] of [
    [-6, -2],
    [6, -1],
    [0, -5],
  ] as const) {
    g.circle(q.centerX + ox, q.centerY + oy, 3.2).fill({ color: 0x2d7a3e, alpha });
  }
}

function drawWasteSiteFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const q = computeBuildingFootprintQuad(terrain, fac, 0.04);
  const variant = fac.wasteVariant ?? 'landfill';
  traceQuad(g, q);
  g.fill({ color: variant === 'landfill' ? 0x9c7b4c : 0x7a8086, alpha });
  g.stroke({ color: 0x5c4a32, width: 1.2, alpha });

  if (variant === 'landfill') {
    const inner = computeBuildingFootprintQuad(terrain, fac, 0.28);
    traceQuad(g, inner);
    g.fill({ color: 0x735b38, alpha });
    return;
  }
  const hall = computeBuildingFootprintQuad(terrain, fac, 0.24);
  const h = variant === 'incinerator' ? 18 : 11;
  drawPrism(
    g,
    hall,
    h,
    {
      wallLeft: 0x9ca3af,
      wallRight: 0x6b7280,
      roof: variant === 'incinerator' ? 0xb45309 : 0x4b5563,
    },
    alpha,
  );
  if (variant === 'incinerator') {
    g.rect(q.centerX + 3, q.centerY - h - 12, 3.6, 12).fill({ color: 0x4b5563, alpha });
    g.rect(q.centerX + 3, q.centerY - h - 9, 3.6, 2.2).fill({ color: DANGER_RED, alpha });
  }
}

function drawRewardBuildingFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const cfg = REWARD_CONFIG_BY_ID.get(fac.subtype);
  const theme = REWARD_THEME_COLOR[fac.subtype] ?? GOLD_ACCENT;
  const heightPx = REWARD_PRICE_HEIGHT[cfg?.priceTier ?? 'medium'];
  const baseQuad = computeBuildingFootprintQuad(terrain, fac, 0.03);
  const bodyQuad = computeBuildingFootprintQuad(terrain, fac, 0.14);

  traceQuad(g, baseQuad);
  g.fill({ color: adjustBrightness(theme, -35), alpha: alpha * 0.9 });
  g.stroke({ color: GOLD_ACCENT, width: 1.4, alpha: alpha * 0.85 });

  if (
    fac.subtype === 'central_park' ||
    fac.subtype === 'wetland_park' ||
    fac.subtype === 'flower_sea_park'
  ) {
    traceQuad(g, bodyQuad);
    g.fill({ color: theme, alpha });
    g.circle(bodyQuad.centerX, bodyQuad.centerY, 6).fill({ color: 0x38bdf8, alpha: alpha * 0.85 });
    return;
  }

  drawPrism(
    g,
    bodyQuad,
    heightPx,
    {
      wallLeft: 0xf0ece1,
      wallRight: 0xd4cec0,
      roof: theme,
    },
    alpha,
  );
  // 标志性屋顶冠饰（圆顶或尖塔）
  const topY = bodyQuad.centerY - heightPx;
  if (cfg?.priceTier === 'xlarge' || fac.subtype === 'observation_tower') {
    g.poly([bodyQuad.centerX, topY - 14, bodyQuad.centerX + 5, topY, bodyQuad.centerX - 5, topY]);
    g.fill({ color: GOLD_ACCENT, alpha });
  } else {
    g.circle(bodyQuad.centerX, topY - 3, 5.2).fill({ color: adjustBrightness(theme, 26), alpha });
    g.circle(bodyQuad.centerX, topY - 3, 5.2).stroke({ color: GOLD_ACCENT, width: 1.2, alpha });
  }
}

/** 在精细分块 `Graphics` 上绘制单座 2.5D 设施（公共服务/水电燃气厂/公园/垃圾用地/奖励建筑）。 */
export function drawDetailedFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
): void {
  if (fac.status === 'constructing') {
    drawConstructingFacilityPad(g, terrain, fac);
    return;
  }
  const alpha = fac.status === 'demolishing' ? 0.62 : 1;
  if (fac.kind === 'public_service') {
    drawPublicServiceFacility(g, terrain, fac, alpha);
  } else if (fac.kind === 'utility_plant') {
    drawUtilityPlantFacility(g, terrain, fac, alpha);
  } else if (fac.kind === 'park') {
    drawParkFacility(g, terrain, fac, alpha);
  } else if (fac.kind === 'waste_site') {
    drawWasteSiteFacility(g, terrain, fac, alpha);
  } else if (fac.kind === 'reward_building') {
    drawRewardBuildingFacility(g, terrain, fac, alpha);
  } else if (fac.kind === 'transport_facility') {
    drawTransportHubFacility(g, terrain, fac, alpha);
  }
}

/** 计算未连路设施警示红标的呼吸闪烁透明度（1,000 ms 周期，供独立图层 O(1) 更新 alpha）。 */
export function computeDisconnectBlinkAlpha(animTimeMs: number): number {
  const phase =
    ((animTimeMs % DISCONNECTED_WARN_PERIOD_MS) + DISCONNECTED_WARN_PERIOD_MS) %
    DISCONNECTED_WARN_PERIOD_MS;
  const half = DISCONNECTED_WARN_PERIOD_MS / 2;
  const tri = phase <= half ? phase / half : (DISCONNECTED_WARN_PERIOD_MS - phase) / half;
  return 0.4 + tri * 0.6;
}

function drawDisconnectedWarningIcon(g: Graphics, cx: number, cy: number, alpha: number): void {
  const y = cy - 26;
  g.circle(cx, y, 7.5).fill({ color: DANGER_RED, alpha });
  g.circle(cx, y, 7.5).stroke({ color: 0xffffff, width: 1.5, alpha });
  // 断路图标：两条断开的白色短线加斜杠
  g.moveTo(cx - 4, y).lineTo(cx - 1.2, y);
  g.moveTo(cx + 1.2, y).lineTo(cx + 4, y);
  g.moveTo(cx - 2.5, y - 3.5).lineTo(cx + 2.5, y + 3.5);
  g.stroke({ color: 0xffffff, width: 1.6, alpha });
}

function drawFloatingBudgetEmoji(
  g: Graphics,
  cx: number,
  cy: number,
  ev: BudgetEmojiTriggerEvent,
  simNowMs: number,
): void {
  const total = Math.max(1, ev.expiresAtMs - ev.triggeredAtMs);
  const progress = Math.max(0, Math.min(1, (simNowMs - ev.triggeredAtMs) / total));
  const alpha = 1 - progress * 0.85;
  const y = cy - 30 - progress * 14;
  const fill = ev.tier === 'high' ? 0x22c55e : ev.tier === 'low' ? 0xf97316 : 0xeab308;

  g.circle(cx, y, 7.5).fill({ color: fill, alpha });
  g.circle(cx, y, 7.5).stroke({ color: 0x1e293b, width: 1.2, alpha });
  g.circle(cx - 2.4, y - 1.8, 1.1).fill({ color: 0x1e293b, alpha });
  g.circle(cx + 2.4, y - 1.8, 1.1).fill({ color: 0x1e293b, alpha });
  if (ev.tier === 'high') {
    const start = 0.2;
    g.moveTo(cx + Math.cos(start) * 3.2, y + 0.5 + Math.sin(start) * 3.2)
      .arc(cx, y + 0.5, 3.2, start, Math.PI - 0.2)
      .stroke({ color: 0x1e293b, width: 1.3, alpha });
  } else if (ev.tier === 'low') {
    const start = Math.PI + 0.25;
    g.moveTo(cx + Math.cos(start) * 3.2, y + 4.5 + Math.sin(start) * 3.2)
      .arc(cx, y + 4.5, 3.2, start, Math.PI * 2 - 0.25)
      .stroke({
        color: 0x1e293b,
        width: 1.3,
        alpha,
      });
  } else {
    g.moveTo(cx - 2.8, y + 2.5)
      .lineTo(cx + 2.8, y + 2.5)
      .stroke({
        color: 0x1e293b,
        width: 1.3,
        alpha,
      });
  }
}

function findMatchingBudgetEvent(
  fac: ReadonlyFacilityRenderItem,
  events: readonly BudgetEmojiTriggerEvent[],
  simNowMs: number,
): BudgetEmojiTriggerEvent | undefined {
  if (fac.kind !== 'public_service' || events.length === 0) return undefined;
  const key = normalizePublicServiceSubtype(fac.subtype);
  if (!key) return undefined;
  const group: PublicServiceBudgetGroup = getPublicServiceBudgetGroup(key);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.group === group && ev.expiresAtMs > simNowMs) return ev;
  }
  return undefined;
}

interface FacilityDynamicOverlayContext {
  readonly snapshot: ReadonlyRoadRenderSnapshot;
  readonly disconnectedSet: ReadonlySet<number> | null;
  readonly hasBudgetEvents: boolean;
  readonly warnAlpha: number;
}

function hasFacilityStatusOverlay(fac: ReadonlyFacilityRenderItem): boolean {
  return (
    fac.status === 'constructing' || fac.status === 'upgrading' || fac.status === 'demolishing'
  );
}

function drawFacilityStatusDecor(
  g: Graphics,
  q: FootprintQuad,
  fac: ReadonlyFacilityRenderItem,
): void {
  if (fac.status === 'constructing' || fac.status === 'upgrading') {
    drawProgressRing(g, q.centerX, q.centerY - 16, fac.construction?.progress ?? 0);
  } else if (fac.status === 'demolishing') {
    traceQuad(g, q);
    g.fill({ color: DANGER_RED, alpha: 0.24 });
    g.stroke({ color: DANGER_RED, width: 2.2 });
  }
}

function drawSingleFacilityDynamicOverlay(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  ctx: FacilityDynamicOverlayContext,
): void {
  const hasStatus = hasFacilityStatusOverlay(fac);
  const isDisconnected = ctx.disconnectedSet?.has(fac.id) ?? false;
  const emojiEv = ctx.hasBudgetEvents
    ? findMatchingBudgetEvent(fac, ctx.snapshot.budgetEmojiEvents, ctx.snapshot.simNowMs)
    : undefined;
  if (!hasStatus && !isDisconnected && !emojiEv) return;

  const q = computeBuildingFootprintQuad(terrain, fac, 0.02);
  if (hasStatus) drawFacilityStatusDecor(g, q, fac);
  if (isDisconnected) {
    drawDisconnectedWarningIcon(g, q.centerX, q.centerY, ctx.warnAlpha);
  }
  if (emojiEv) {
    drawFloatingBudgetEmoji(g, q.centerX, q.centerY, emojiEv, ctx.snapshot.simNowMs);
  }
}

function createDynamicOverlayContext(
  snapshot: ReadonlyRoadRenderSnapshot,
  options?: {
    readonly animTimeMs?: number;
    readonly skipDisconnectWarnings?: boolean;
  },
): FacilityDynamicOverlayContext {
  const includeWarn =
    !options?.skipDisconnectWarnings && snapshot.disconnectedFacilityIds.length > 0;
  return {
    snapshot,
    disconnectedSet: includeWarn ? new Set(snapshot.disconnectedFacilityIds) : null,
    hasBudgetEvents: snapshot.budgetEmojiEvents.length > 0,
    warnAlpha: computeDisconnectBlinkAlpha(options?.animTimeMs ?? snapshot.simNowMs),
  };
}

/** 在独立未连路警示图层上以满不透明度绘制全部可见断路红标（供图层 alpha 做 O(1) 闪烁）。 */
export function drawDisconnectedFacilityWarnings(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  visibilityMask?: Uint8Array,
): boolean {
  if (snapshot.facilities.length === 0 || snapshot.disconnectedFacilityIds.length === 0) {
    return false;
  }
  const disconnectedSet = new Set(snapshot.disconnectedFacilityIds);
  let drewAny = false;
  for (const fac of snapshot.facilities) {
    if (!isBuildingLayerFacility(fac) || !disconnectedSet.has(fac.id)) continue;
    if (visibilityMask && visibilityMask[chunkIndexOfFacility(fac)] !== 1) continue;
    const q = computeBuildingFootprintQuad(terrain, fac, 0.02);
    drawDisconnectedWarningIcon(g, q.centerX, q.centerY, 1);
    drewAny = true;
  }
  return drewAny;
}

/** 绘制设施动态叠层：施工/升级进度环、拆除红框、未连路闪烁红标与 E4 800 ms 预算浮动表情。 */
export function drawDynamicFacilityStatusOverlay(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  options?: {
    readonly visibilityMask?: Uint8Array;
    readonly animTimeMs?: number;
    readonly skipDisconnectWarnings?: boolean;
  },
): void {
  if (snapshot.facilities.length === 0) return;
  const visMask = options?.visibilityMask;
  const ctx = createDynamicOverlayContext(snapshot, options);
  for (const fac of snapshot.facilities) {
    if (!isBuildingLayerFacility(fac)) continue;
    if (visMask && visMask[chunkIndexOfFacility(fac)] !== 1) continue;
    drawSingleFacilityDynamicOverlay(g, terrain, fac, ctx);
  }
}
