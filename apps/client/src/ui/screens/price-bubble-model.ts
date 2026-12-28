/** 建造预览的价格气泡写什么：价格、每天的维护费、征收、差多少钱和不能建的原因。 */

import type {
  ClearForestPreview,
  FacilityBrushPreview,
  FacilityTerrainErrorCode,
  PlaceFacilityErrorCode,
  PlaceFacilityPreview,
  RailPlanErrorCode,
  RailPlanPreview,
  RailStationErrorCode,
  RailStationPreview,
  RoadPathErrorCode,
  RoadPlanErrorCode,
  RoadPlanPreview,
  ZoneBrushPreview,
} from '@city-link/sim';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import { formatCardMoney, formatCountdown, formatPopulation, MINUS_SIGN } from '../format';
import { ROUNDABOUT_ERROR_LABEL } from './roundabout-text';
import { formatTransitPlanBubble } from './transit-price-bubble';

export interface PriceBubbleModel {
  readonly primaryLine: string;
  readonly detailLine: string | null;
  readonly expropriatedCount: number;
  readonly expropriatedPopulation: number;
  readonly shortfallText: string | null;
  readonly errorText: string | null;
  readonly canConfirm: boolean;
  readonly showVideoTopUp?: boolean;
}

const PATH_ERROR_LABELS: Record<RoadPathErrorCode, string> = {
  EMPTY_PATH: '请拖动绘制路线',
  OUT_OF_BOUNDS: '路线超出城市边界',
  NON_CONTIGUOUS: '路线不连续',
  SADDLE_TILE: '鞍形地形不可通行',
  TURN_ON_SLOPE: '坡地不可转向',
  WATER_LAKE_OR_SEA: '湖泊与海洋不可架桥',
  BRIDGE_TOO_LONG: '桥梁跨度超过 8 格',
  TURN_ON_BRIDGE: '桥面不可转向',
  BRIDGE_ENDS_INVALID: '桥头桥尾须同高平地',
};

const ROAD_ERROR_LABELS: Record<RoadPlanErrorCode, string> = {
  ...PATH_ERROR_LABELS,
  LEVEL_LOCKED: '城市等级不足',
  INTERSECTION_NOT_FLAT: '路口须位于平地',
  BLOCKED_BY_ROUNDABOUT: ROUNDABOUT_ERROR_LABEL,
  RAMP_TERRAIN_INVALID: '匝道地形受阻',
  INTERCHANGE_TERRAIN_INVALID: '立交须位于平整地面',
  RAIL_CROSSING_INVALID: '铁轨和路要直着穿过',
  ROAD_ON_RAIL_STATION: '此处有火车站阻挡',
  ROAD_BUSY: '该路段正在施工或拆除中',
  NO_CHANGES: '该处已是同等级道路',
};

const RAIL_ERROR_LABELS: Record<RailPlanErrorCode, string> = {
  ...PATH_ERROR_LABELS,
  LEVEL_LOCKED: '城市等级不足',
  RAIL_AT_MAP_EDGE: '铁路不能修到地图最外一圈',
  RAIL_TOO_SHORT: '铁路至少要 2 格',
  NO_CHANGES: '该处已有铁轨',
  RAIL_BUSY: '该段铁轨正在施工或拆除中',
  BLOCKED_BY_ROUNDABOUT: ROUNDABOUT_ERROR_LABEL,
  RAIL_ON_FACILITY: '此处已有其他设施',
  RAIL_CROSSING_INVALID: '铁轨和路要直着穿过',
  JUNCTION_NOT_FLAT: '铁轨交汇处须位于平地',
};

const RAIL_STATION_ERROR_LABELS: Record<RailStationErrorCode, string> = {
  LEVEL_LOCKED: '城市等级不足',
  TERRAIN_INVALID: '占地须为平地',
  BLOCKED_BY_ROUNDABOUT: ROUNDABOUT_ERROR_LABEL,
  BLOCKED_BY_ROAD: '此处有道路阻挡',
  BLOCKED_BY_FACILITY: '此处已有其他设施',
  NEEDS_STRAIGHT_RAIL: '须压在 4 格笔直的铁轨上',
};

const FACILITY_PLACE_ERROR_LABELS: Readonly<Record<PlaceFacilityErrorCode, string>> = {
  UNKNOWN_FACILITY: '未知设施类型',
  LEVEL_LOCKED: '城市等级不足',
  CLIMATE_LOCKED: '本气候不可建造该建筑',
  REWARD_ALREADY_BUILT: '城里已有该奖励建筑',
  TERRAIN_INVALID: '此处地形不满足建造条件',
  BLOCKED_BY_ROUNDABOUT: ROUNDABOUT_ERROR_LABEL,
  BLOCKED_BY_ROAD_OR_RAIL: '此处有道路或铁路阻挡',
  BLOCKED_BY_FACILITY: '此处已有其他设施',
  CENTRAL_PARK_NEEDS_EMPTY_LAND: '中央公园须建在纯空地上',
  SAME_PLANT_AND_LEVEL: '该处已是同种类同级别厂',
  PLANT_BUSY: '旧厂正在施工或拆除中',
  HUB_LIMIT_REACHED: '城里已建有该类交通枢纽',
  NEEDS_ROAD_ADJACENCY: '须紧邻一条在用道路',
};

const FACILITY_TERRAIN_ERROR_LABELS: Readonly<Record<FacilityTerrainErrorCode, string>> = {
  OUT_OF_BOUNDS: '超出城市边界',
  ON_WATER: '不可建在水面上',
  NOT_FLAT: '占地须为平地',
  HEIGHT_MISMATCH: '占地须为同高平地',
  NEEDS_WATER_ADJACENT: '须紧邻河、湖或海',
  NEEDS_HILL_OR_SEA: '风电场须位于丘陵或海边',
  NEEDS_RIVER_OR_LAKE: '须紧邻河或湖',
  NEEDS_RIVER_LAKE_OR_MOUNTAIN: '须紧邻河、湖或山',
  NEEDS_MOUNTAIN_TILES: '须包含至少 6 格山地',
  NEEDS_LAKE: '须紧邻湖泊',
  NEEDS_SEA_OR_LARGE_LAKE: '须紧邻海或大湖',
  NEEDS_NAVIGABLE_RIVER: '须紧邻通航河段',
  NEEDS_COASTAL_CITY: '仅沿海城市可建造国际港',
  NEEDS_SEA: '须紧邻海面',
};

const UNCONNECTED_HINT = '未连路（建成后需接路生效）';

/** 没有写到的行都是空的；存在资金缺口时默认展示补钱按钮。 */
export function createModel(
  fields: Partial<PriceBubbleModel> & Pick<PriceBubbleModel, 'primaryLine' | 'canConfirm'>,
): PriceBubbleModel {
  const shortfallText = fields.shortfallText ?? null;
  return {
    detailLine: null,
    expropriatedCount: 0,
    expropriatedPopulation: 0,
    shortfallText,
    errorText: null,
    showVideoTopUp: fields.showVideoTopUp ?? shortfallText !== null,
    ...fields,
  };
}

/** 钱不够时写差多少。 */
export function formatShortfall(preview: {
  readonly canAfford: boolean;
  readonly shortfall: number;
}): string | null {
  return !preview.canAfford && preview.shortfall > 0
    ? `差 ${formatCardMoney(preview.shortfall)}`
    : null;
}

export function formatDailyMaintenance(dailyFen: number): string {
  return `每天 ${MINUS_SIGN}${formatCardMoney(dailyFen)}`;
}

/** 价格后面跟着每天的维护费；没有维护费时只写价格。 */
export function joinMaintenance(price: string, dailyFen: number): string {
  return dailyFen > 0 ? `${price} · ${formatDailyMaintenance(dailyFen)}` : price;
}

export function joinDetails(details: readonly string[]): string | null {
  return details.length > 0 ? details.join(' · ') : null;
}

function resolveRoadPrimaryLine(preview: RoadPlanPreview): string {
  const { roadCost, rampCost, interchangeCost, dailyMaintenanceDelta } = preview;
  if (preview.isDowngradeOnly) return joinMaintenance('不退款', dailyMaintenanceDelta);
  const total = formatCardMoney(preview.totalCost);
  if (preview.isUpgradeOnly) return joinMaintenance(`升级差价 ${total}`, dailyMaintenanceDelta);
  if (rampCost > 0) return `${formatCardMoney(roadCost)} + 匝道 ${formatCardMoney(rampCost)}`;
  if (interchangeCost > 0) {
    return `${formatCardMoney(roadCost)} + 立交 ${formatCardMoney(interchangeCost)}`;
  }
  return joinMaintenance(total, dailyMaintenanceDelta);
}

/** 桥和要清的森林，道路和铁路写法相同。 */
function listPathDetails(preview: Pick<RoadPlanPreview, 'bridgeSpans' | 'forestCost'>): string[] {
  const details: string[] = [];
  if (preview.bridgeSpans.length > 0) details.push(`含桥 ${String(preview.bridgeSpans.length)} 处`);
  if (preview.forestCost > 0) details.push(`清森林 ${formatCardMoney(preview.forestCost)}`);
  return details;
}

function formatRoadPlanBubble(p: RoadPlanPreview): PriceBubbleModel {
  const hasTemplate = p.rampCost > 0 || p.interchangeCost > 0;
  const maintenance =
    hasTemplate && p.dailyMaintenanceDelta > 0
      ? [formatDailyMaintenance(p.dailyMaintenanceDelta)]
      : [];
  const [error] = p.errorCodes;
  return createModel({
    primaryLine: resolveRoadPrimaryLine(p),
    detailLine: joinDetails([...maintenance, ...listPathDetails(p)]),
    expropriatedCount: p.expropriatedBuildingCount,
    expropriatedPopulation: p.expropriatedPopulation,
    shortfallText: formatShortfall(p),
    errorText: !p.valid && error ? ROAD_ERROR_LABELS[error] : null,
    canConfirm: p.canConfirm,
  });
}

function formatRailPlanBubble(p: RailPlanPreview): PriceBubbleModel {
  const [error] = p.errorCodes;
  return createModel({
    primaryLine: joinMaintenance(formatCardMoney(p.totalCost), p.dailyMaintenanceDelta),
    detailLine: joinDetails(listPathDetails(p)),
    expropriatedCount: p.expropriatedBuildingCount,
    expropriatedPopulation: p.expropriatedPopulation,
    shortfallText: formatShortfall(p),
    errorText: !p.valid && error ? RAIL_ERROR_LABELS[error] : null,
    canConfirm: p.canConfirm,
  });
}

function resolveRailStationError(p: RailStationPreview): string | null {
  const [error] = p.errorCodes;
  if (p.valid || !error) return null;
  return error === 'TERRAIN_INVALID' && p.terrainErrorCode
    ? FACILITY_TERRAIN_ERROR_LABELS[p.terrainErrorCode]
    : RAIL_STATION_ERROR_LABELS[error];
}

function formatRailStationBubble(p: RailStationPreview): PriceBubbleModel {
  const details: string[] = [];
  if (p.forestCost > 0) details.push(`含清森林 ${formatCardMoney(p.forestCost)}`);
  if (p.valid && !p.connectedToRoad) details.push(UNCONNECTED_HINT);
  return createModel({
    primaryLine: joinMaintenance(formatCardMoney(p.totalCost), p.dailyMaintenance),
    detailLine: joinDetails(details),
    expropriatedCount: p.expropriatedBuildingCount,
    expropriatedPopulation: p.expropriatedPopulation,
    shortfallText: formatShortfall(p),
    errorText: resolveRailStationError(p),
    canConfirm: p.canConfirm,
  });
}

function formatClearForestBubble(p: ClearForestPreview): PriceBubbleModel {
  return createModel({
    primaryLine: `清森林 ${String(p.tileCount)} 格 · ${formatCardMoney(p.totalCost)}`,
    detailLine: p.durationSec > 0 ? `工期 ${formatCountdown(p.durationSec)}` : null,
    shortfallText: formatShortfall(p),
    errorText: p.valid ? null : '范围内没有可清除森林',
    canConfirm: p.canConfirm,
  });
}

function createLockedModel(requiredLevel: number): PriceBubbleModel {
  return createModel({
    primaryLine: `Lv${String(requiredLevel)} 解锁`,
    errorText: '当前城市等级未解锁',
    canConfirm: false,
  });
}

function formatZoneBrushBubble(p: ZoneBrushPreview): PriceBubbleModel {
  if (!p.unlocked) return createLockedModel(p.requiredLevel);
  if (!p.valid) {
    return createModel({
      primaryLine: '未选中可划区格',
      errorText: '请贴近道路拖动划区',
      canConfirm: false,
    });
  }
  const details: string[] = [];
  if (p.forestCost > 0) details.push(`含清森林 ${formatCardMoney(p.forestCost)}`);
  if (p.slopeTiles.length > 0) details.push(`坡地 ${String(p.slopeTiles.length)} 格不长楼`);
  return createModel({
    primaryLine:
      p.hasDowngradeNoRefund && p.totalCost === 0 ? '不退款' : formatCardMoney(p.totalCost),
    detailLine: joinDetails(details),
    expropriatedCount: p.expropriatedBuildingCount,
    expropriatedPopulation: p.expropriatedAffectedCount,
    shortfallText: formatShortfall(p),
    canConfirm: p.canConfirm,
  });
}

function resolveFacilityPlaceError(p: PlaceFacilityPreview): string | null {
  if (p.valid) return null;
  if (p.terrainErrorCode) return FACILITY_TERRAIN_ERROR_LABELS[p.terrainErrorCode];
  return p.errorCode ? FACILITY_PLACE_ERROR_LABELS[p.errorCode] : '此处不可放置';
}

function resolveFacilityPlacePrice(p: PlaceFacilityPreview): string {
  if (p.isDowngradeNoRefund) return '不退款';
  const total = formatCardMoney(p.totalCost);
  return p.mode === 'upgrade_level' ? `升级差价 ${total}` : total;
}

function formatFacilityPlaceBubble(p: PlaceFacilityPreview): PriceBubbleModel {
  const details: string[] = [];
  if (p.forestCost > 0) details.push(`含清森林 ${formatCardMoney(p.forestCost)}`);
  if (p.valid && !p.connectedToRoad) details.push(UNCONNECTED_HINT);
  return createModel({
    primaryLine: joinMaintenance(resolveFacilityPlacePrice(p), p.spec?.dailyMaintenance ?? 0),
    detailLine: joinDetails(details),
    expropriatedCount: p.expropriatedBuildingCount,
    expropriatedPopulation: p.expropriatedAffectedCount,
    shortfallText: formatShortfall(p),
    errorText: resolveFacilityPlaceError(p),
    canConfirm: p.canConfirm,
  });
}

function formatFacilityBrushBubble(p: FacilityBrushPreview): PriceBubbleModel {
  if (!p.unlocked) return createLockedModel(p.requiredLevel);
  if (!p.valid) {
    return createModel({
      primaryLine: p.kind === 'park' ? '未选中可建公园格' : '未选中可建垃圾用地格',
      errorText: '请在平坦空地上拖动划区',
      canConfirm: false,
    });
  }
  const details: string[] = [];
  if (p.kind === 'waste_site' && p.wasteCapacityDelta > 0) {
    details.push(`容量 +${formatPopulation(p.wasteCapacityDelta)} 人`);
  }
  if (p.forestCost > 0) details.push(`含清森林 ${formatCardMoney(p.forestCost)}`);
  return createModel({
    primaryLine: joinMaintenance(formatCardMoney(p.totalCost), p.dailyMaintenance),
    detailLine: joinDetails(details),
    expropriatedCount: p.expropriatedBuildingCount,
    expropriatedPopulation: p.expropriatedAffectedCount,
    shortfallText: formatShortfall(p),
    canConfirm: p.canConfirm,
  });
}

function formatPathBubble(snapshot: ReadonlyBuildStateSnapshot): PriceBubbleModel | null {
  const { roadPreview, railPreview, metroPreview } = snapshot;
  if (roadPreview && roadPreview.pathTiles.length > 0) return formatRoadPlanBubble(roadPreview);
  if (railPreview && railPreview.pathTiles.length > 0) return formatRailPlanBubble(railPreview);
  const transitPreview = snapshot.busPreview ?? metroPreview;
  if (!transitPreview || transitPreview.stops.length === 0) return null;
  return createModel({
    ...formatTransitPlanBubble(transitPreview),
    ...(metroPreview
      ? {
          expropriatedCount: metroPreview.expropriatedBuildingCount,
          expropriatedPopulation: metroPreview.expropriatedPopulation,
        }
      : {}),
  });
}

function formatAreaBubble(snapshot: ReadonlyBuildStateSnapshot): PriceBubbleModel | null {
  if (snapshot.railStationPreview) return formatRailStationBubble(snapshot.railStationPreview);
  if (snapshot.zonePreview && snapshot.zoneBrushRect) {
    return formatZoneBrushBubble(snapshot.zonePreview);
  }
  if (snapshot.facilityPlacePreview && snapshot.facilityPlaceAnchor) {
    return formatFacilityPlaceBubble(snapshot.facilityPlacePreview);
  }
  if (snapshot.facilityBrushPreview && snapshot.facilityBrushRect) {
    return formatFacilityBrushBubble(snapshot.facilityBrushPreview);
  }
  if (snapshot.clearForestPreview && snapshot.clearForestRect) {
    return formatClearForestBubble(snapshot.clearForestPreview);
  }
  return null;
}

/** 按当前的建造预览写出价格气泡；没有预览时返回 null。 */
export function formatPriceBubbleModel(
  snapshot: ReadonlyBuildStateSnapshot,
): PriceBubbleModel | null {
  return formatPathBubble(snapshot) ?? formatAreaBubble(snapshot);
}
