/**
 * 地区结算与货运网络只读视图模型和选择器（无 Pixi 依赖，绝不修改模拟状态）。
 *
 * 为 render / ui 层（E2 / E10 / G5 / F7 / C2b）统一提供：
 * - E10 枢纽（内河码头、国内机场、国际机场、国际港）货量、过路费与关联线路查询；
 * - G5 已接好边界接口每日货量与过路费查询；
 * - E2 工业/农田/办公建筑实心星、空心星、首缺外部通道及跳转目标、真实去向文案；
 * - F7 货运视图分项解锁状态、本城出货流与过境流折线、粗细档（1–3 档）与过路费小签；
 * - C2b 过路费来源视图全城收费接口/河口/枢纽清单与 1–3 档热力深浅级别。
 */

import type {
  BorderPairView,
  BorderPortKind,
  EdgeDirection,
  RegionResultPortKind,
  RegionResultPortMetric,
  RegionResultTransitFlow,
  RegionResultTransitMode,
  SyncBuilding,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CitySimState,
  computeSmoothedExternalSaleRates,
  floorDiv,
  formatBorderPortKey,
  formatExportSupplyKey,
  formatHubPortKey,
  getBorderTileCoord,
  getBorderTileIndex,
  getBuildingMissingChannel,
  getCategoryMarketKey,
  isMallCategory,
  isNavigableRiverAt,
  isObjectOperational,
  isOfficeCategory,
  isValidBuildingCategory,
  type MarketCommodityKey,
  type MissingChannelKind,
  normalizeTransportHubSubtype,
  SIM_MAP_SIZE,
  type SimTerrainView,
  type ThroughRouteBorderPort,
  tileIndexOf,
  type TransportHubKey,
} from '@city-link/sim';
import {
  type ActiveBuildTool,
  type BuildCategoryId,
  FREIGHT_VIEW_SUB_MODES,
  type FreightViewSubMode,
  getFreightViewSubModeUnlockLevel,
} from './build-catalog';
import { resolveFacilityDisplayName } from './city-sim-helpers';
import type { NeighborMapEntry } from './neighbor-loader';

const BPS_FULL = 10_000;
const TIER_HIGH_BPS = 6_667;
const TIER_MID_BPS = 3_334;
const PRODUCER_MACRO_SHIFT = 5;
const MAP_CENTER_COORD = SIM_MAP_SIZE >> 1;
const RIVER_MOUTH_PORT_KEY = 'waterway:river';

/** 1–3 档视觉分级（货流粗细档与过路费热力深浅级别共用）。 */
export type FreightIntensityTier = 1 | 2 | 3;

/** F7 货运视图中每条货流终点的出口图标类别。 */
export type FreightExitIconKind =
  | 'highway'
  | 'rail'
  | 'river_port'
  | 'domestic_airport'
  | 'international_airport'
  | 'international_port';

/** 供货运/过路费视图定位边界接口的轻量只读描述。 */
export interface FreightBorderPortRef {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly kind: BorderPortKind;
  readonly matched?: boolean;
  readonly neighborName?: string | null;
  readonly neighborRegionName?: string | null;
  readonly isCrossRegion?: boolean;
}

/** 供 F7 货运视图展示四边外侧邻居名的轻量描述。 */
export interface FreightNeighborLabelRef {
  readonly edge: EdgeDirection;
  readonly displayName: string;
  readonly isCrossRegion?: boolean;
}

/** E10 枢纽气泡只读数据。 */
export interface HubBubbleInfo {
  readonly facilityId: number;
  readonly hubKey: TransportHubKey;
  readonly portKey: string;
  readonly displayName: string;
  readonly status: SyncFacilityObject['status'];
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly outboundUnits: number;
  readonly inboundUnits: number;
  readonly transitUnits: number;
  readonly tollAmount: number;
  readonly relatedFlowKeys: readonly string[];
}

/** G5 已接好边界接口的每日货量与过路费只读数据。 */
export interface BorderPortTradeInfo {
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly portKey: string;
  readonly outboundUnits: number;
  readonly inboundUnits: number;
  readonly transitUnits: number;
  readonly dailyCargoUnits: number;
  readonly tollAmount: number;
}

/** E2 空心星旁首缺通道图标点击后的跳转目标。 */
export interface MissingChannelAction {
  readonly channel: Exclude<MissingChannelKind, null>;
  readonly iconKind: 'river_port' | 'rail' | 'airport' | 'neighbor';
  readonly buildTool?: ActiveBuildTool;
  readonly buildCategory?: BuildCategoryId;
  readonly openFreightView: boolean;
}

/** E2 工业/农田/办公气泡的星级、缺失通道与去向文案只读数据。 */
export interface BuildingTradeDestinationInfo {
  readonly buildingId: number;
  readonly marketKey: MarketCommodityKey | null;
  readonly stars: number;
  readonly solidStars: number;
  readonly hollowStars: number;
  readonly missingChannel: MissingChannelKind;
  readonly missingChannelAction: MissingChannelAction | null;
  readonly soldExternally: boolean;
  readonly destinationName: string | null;
  readonly destinationText: string;
}

/** F7 货运视图单条流动箭头折线数据（本城出货流或过境流）。 */
export interface FreightFlowLineItem {
  readonly flowKey: string;
  readonly flowKind: 'outbound' | 'transit';
  readonly mode: RegionResultTransitMode;
  readonly fromX: number;
  readonly fromY: number;
  readonly fromTileIndex: number;
  readonly toX: number;
  readonly toY: number;
  readonly toTileIndex: number;
  readonly fromPortKey: string | null;
  readonly toPortKey: string;
  readonly cargoUnits: number;
  readonly thicknessTier: FreightIntensityTier;
  readonly exitIconKind: FreightExitIconKind;
  readonly destinationLabel: string;
  readonly tollAmount: number;
}

/** F7 货运视图中挂在收费接口或枢纽上的“过路 +¥N/天”小签。 */
export interface FreightTollBadgeItem {
  readonly portKey: string;
  readonly kind: RegionResultPortKind;
  readonly mode: RegionResultTransitMode;
  readonly x: number;
  readonly y: number;
  readonly tileIndex: number;
  readonly tollAmount: number;
  readonly badgeText: string;
}

/** F7 货运视图顶栏 5 个分项的解锁状态与提示文案。 */
export interface FreightSubModeItem {
  readonly subMode: FreightViewSubMode;
  readonly label: string;
  readonly unlockLevel: number;
  readonly unlocked: boolean;
  readonly lockedHint: string | null;
}

/** F7 货运视图完整只读模型。 */
export interface FreightViewModel {
  readonly subMode: FreightViewSubMode;
  readonly unlocked: boolean;
  readonly cityLevel: number;
  readonly gameDate: number;
  readonly subModes: readonly FreightSubModeItem[];
  readonly outboundFlows: readonly FreightFlowLineItem[];
  readonly transitFlows: readonly FreightFlowLineItem[];
  readonly flows: readonly FreightFlowLineItem[];
  readonly tollBadges: readonly FreightTollBadgeItem[];
  readonly edgeNeighbors: readonly FreightNeighborLabelRef[];
}

/** C2b 过路费来源视图中的单个收费来源（边界接口、河口或枢纽设施）。 */
export interface TollSourceItem {
  readonly portKey: string;
  readonly sourceKind: 'border_port' | 'river_mouth' | 'hub_facility';
  readonly portKind: RegionResultPortKind;
  readonly exitIconKind: FreightExitIconKind;
  readonly displayName: string;
  readonly x: number;
  readonly y: number;
  readonly tileIndex: number;
  readonly tollAmount: number;
  readonly badgeText: string;
  readonly heatLevel: FreightIntensityTier;
  readonly pairId?: string;
  readonly edge?: EdgeDirection;
  readonly cell?: number;
  readonly facilityId?: number;
  readonly rect?: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  };
}

/** C2b 过路费来源视图完整只读模型。 */
export interface TollSourcesViewModel {
  readonly gameDate: number;
  readonly totalDailyToll: number;
  readonly maxDailyToll: number;
  readonly sources: readonly TollSourceItem[];
}

/** 构造货运视图与过路费来源视图的可选地形与配置参数。 */
export interface TradeViewBuildOptions {
  readonly terrain?: SimTerrainView;
  readonly config?: BalanceConfig;
}

const SUB_MODE_LABELS: Readonly<Record<FreightViewSubMode, string>> = {
  all: '全部',
  highway: '公路',
  rail: '铁路',
  waterway: '水运',
  air: '航空',
};

const PORT_KIND_TO_MODE: Readonly<Record<RegionResultPortKind, RegionResultTransitMode>> = {
  highway: 'highway',
  rail: 'rail',
  riverPort: 'waterway',
  internationalPort: 'waterway',
  domesticAirport: 'air',
  internationalAirport: 'air',
};

const PORT_KIND_TO_ICON: Readonly<Record<RegionResultPortKind, FreightExitIconKind>> = {
  highway: 'highway',
  rail: 'rail',
  riverPort: 'river_port',
  domesticAirport: 'domestic_airport',
  internationalAirport: 'international_airport',
  internationalPort: 'international_port',
};

const PORT_KIND_FALLBACK_NAME: Readonly<Record<RegionResultPortKind, string>> = {
  highway: '高速接口',
  rail: '铁路接口',
  riverPort: '内河码头',
  domesticAirport: '国内机场',
  internationalAirport: '国际机场',
  internationalPort: '国际港',
};

const MISSING_CHANNEL_ACTIONS: Readonly<
  Record<Exclude<MissingChannelKind, null>, MissingChannelAction>
> = {
  riverPort: {
    channel: 'riverPort',
    iconKind: 'river_port',
    buildTool: 'river_port',
    buildCategory: 'hubs',
    openFreightView: false,
  },
  rail: {
    channel: 'rail',
    iconKind: 'rail',
    buildTool: 'rail_freight_station',
    buildCategory: 'roads',
    openFreightView: false,
  },
  airport: {
    channel: 'airport',
    iconKind: 'airport',
    buildTool: 'domestic_airport',
    buildCategory: 'hubs',
    openFreightView: false,
  },
  internationalAirport: {
    channel: 'internationalAirport',
    iconKind: 'airport',
    buildTool: 'international_airport',
    buildCategory: 'hubs',
    openFreightView: false,
  },
  neighbor: {
    channel: 'neighbor',
    iconKind: 'neighbor',
    openFreightView: true,
  },
};

const ORDERED_EDGES: readonly EdgeDirection[] = ['N', 'E', 'S', 'W'];

/** 查询建筑缺失外部通道对应的默认跳转动作。 */
export function getMissingChannelAction(
  channel: Exclude<MissingChannelKind, null>,
): MissingChannelAction {
  return MISSING_CHANNEL_ACTIONS[channel];
}

/** 将分格式化为纯整数带千分位元字串，例如 `125000` -> `过路 +¥1,250/天`。 */
export function formatDailyTollBadgeText(tollAmountFen: number): string {
  const yuan = Math.max(0, floorDiv(Math.trunc(tollAmountFen), 100));
  const raw = String(yuan);
  const grouped = raw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `过路 +¥${grouped}/天`;
}

/** 按相对最大值计算 1–3 档分级（纯整数，无浮点误差）。 */
export function computeIntensityTier(value: number, maxValue: number): FreightIntensityTier {
  if (value <= 0 || maxValue <= 0) return 1;
  const ratioBps = floorDiv(value * BPS_FULL, maxValue);
  if (ratioBps >= TIER_HIGH_BPS) return 3;
  if (ratioBps >= TIER_MID_BPS) return 2;
  return 1;
}

/** 规范化过境流键，便于 E10 枢纽高亮与 F7 折线一一对应。 */
export function formatTransitFlowKey(
  flow: Pick<RegionResultTransitFlow, 'mode' | 'fromPortKey' | 'toPortKey'>,
): string {
  return `transit:${flow.mode}:${flow.fromPortKey}->${flow.toPortKey}`;
}

/** 规范化本城出货流键，便于 E10 枢纽高亮与 F7 折线一一对应。 */
export function formatOutboundFlowKey(portKey: string): string {
  return `outbound:${portKey}`;
}

/** 从 `BorderPairView` 列表提取已两边接好的穿城边界接口，供穿城拥堵计算与交通分配使用。 */
export function extractMatchedThroughRoutePorts(
  pairs: readonly BorderPairView[],
): ThroughRouteBorderPort[] {
  const out: ThroughRouteBorderPort[] = [];
  for (const pair of pairs) {
    const hw = pair.ports.highway;
    if (hw && hw.ourSide.matched && hw.neighborSide.matched) {
      out.push({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: hw.cell,
        kind: 'highway',
        matched: true,
      });
    }
    const rail = pair.ports.rail;
    if (rail && rail.ourSide.matched && rail.neighborSide.matched) {
      out.push({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: rail.cell,
        kind: 'rail',
        matched: true,
      });
    }
  }
  return out;
}

/** 从 `BorderPairView` 列表构造供 F7 与 C2b 使用的边界接口定位引用。 */
export function extractFreightBorderPortsFromPairs(
  pairs: readonly BorderPairView[],
): FreightBorderPortRef[] {
  const out: FreightBorderPortRef[] = [];
  for (const pair of pairs) {
    const isCrossRegion = pair.gatewayId !== null || pair.neighborRegionName !== null;
    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      if (!port) continue;
      out.push({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: port.cell,
        kind,
        matched: port.ourSide.matched && port.neighborSide.matched,
        neighborName: pair.neighborName,
        neighborRegionName: pair.neighborRegionName,
        isCrossRegion,
      });
    }
  }
  return out;
}

/** 将已接好边界接口转为 `portKey -> 边界格索引` 查找表，供 `TrafficAssigner` 注入货车车流。 */
export function buildBorderPortTileLookup(
  ports: readonly ThroughRouteBorderPort[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const port of ports) {
    if (port.matched === false) continue;
    map.set(formatBorderPortKey(port.pairId, port.kind), getBorderTileIndex(port.edge, port.cell));
  }
  return map;
}

function findHubPortMetric(
  state: CitySimState,
  fac: SyncFacilityObject,
  hubKey: TransportHubKey,
): RegionResultPortMetric | undefined {
  const canonicalKey = formatHubPortKey(hubKey, fac.id);
  const rawKey = formatHubPortKey(fac.subtype, fac.id);
  return state.tradeDelivered.byPort.find(
    (p) => p.facilityId === fac.id || p.portKey === canonicalKey || p.portKey === rawKey,
  );
}

function collectHubRelatedFlowKeys(
  state: CitySimState,
  portKey: string,
  canonicalKey: string,
  hasDirectTraffic: boolean,
): string[] {
  const flowKeys = new Set<string>();
  if (hasDirectTraffic) {
    flowKeys.add(formatOutboundFlowKey(portKey));
  }
  const matchKeys = new Set([portKey, canonicalKey]);
  for (const flow of state.tradeDelivered.transitFlows) {
    if (matchKeys.has(flow.fromPortKey) || matchKeys.has(flow.toPortKey)) {
      flowKeys.add(formatTransitFlowKey(flow));
    }
  }
  return [...flowKeys];
}

function extractHubMetricCounts(
  metric: RegionResultPortMetric | undefined,
  canonicalKey: string,
): {
  readonly portKey: string;
  readonly outboundUnits: number;
  readonly inboundUnits: number;
  readonly transitUnits: number;
  readonly tollAmount: number;
} {
  if (!metric) {
    return {
      portKey: canonicalKey,
      outboundUnits: 0,
      inboundUnits: 0,
      transitUnits: 0,
      tollAmount: 0,
    };
  }
  return {
    portKey: metric.portKey,
    outboundUnits: metric.outboundUnits,
    inboundUnits: metric.inboundUnits,
    transitUnits: metric.transitUnits,
    tollAmount: metric.tollAmount,
  };
}

/**
 * E10 枢纽气泡只读查询：返回内河码头、国内机场、国际机场或国际港的展示名、
 * 每日进出与过境货量、每日过路费及经过该枢纽的货流键列表。
 */
export function getHubBubbleInfo(
  state: CitySimState,
  facilityId: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): HubBubbleInfo | null {
  const fac = state.facilities.get(facilityId);
  if (fac?.kind !== 'transport_facility') return null;
  const hubKey = normalizeTransportHubSubtype(fac.subtype, fac.level);
  if (!hubKey) return null;

  const canonicalKey = formatHubPortKey(hubKey, fac.id);
  const counts = extractHubMetricCounts(findHubPortMetric(state, fac, hubKey), canonicalKey);
  const hasDirectTraffic = counts.outboundUnits > 0 || counts.inboundUnits > 0;

  return {
    facilityId: fac.id,
    hubKey,
    ...counts,
    displayName: resolveFacilityDisplayName(fac, config),
    status: fac.status,
    anchorX: fac.anchorX,
    anchorY: fac.anchorY,
    width: fac.width,
    depth: fac.depth,
    relatedFlowKeys: collectHubRelatedFlowKeys(
      state,
      counts.portKey,
      canonicalKey,
      hasDirectTraffic,
    ),
  };
}

/**
 * G5 已接好边界接口气泡只读查询：返回该边界接口的每日经过货量（出+进+过境）与每日过路费。
 */
export function getBorderPortTradeInfo(
  state: CitySimState,
  pairId: string,
  kind: BorderPortKind,
): BorderPortTradeInfo {
  const portKey = formatBorderPortKey(pairId, kind);
  const metric = state.tradeDelivered.byPort.find(
    (p) => p.portKey === portKey || (p.pairId === pairId && p.kind === kind),
  );
  const outboundUnits = metric?.outboundUnits ?? 0;
  const inboundUnits = metric?.inboundUnits ?? 0;
  const transitUnits = metric?.transitUnits ?? 0;
  return {
    pairId,
    kind,
    portKey,
    outboundUnits,
    inboundUnits,
    transitUnits,
    dailyCargoUnits: outboundUnits + inboundUnits + transitUnits,
    tollAmount: metric?.tollAmount ?? 0,
  };
}

function resolveBuildingSolidStarsForTrade(state: CitySimState, building: SyncBuilding): number {
  const fromSnap = state.localMarketSnapshot.buildingSolidStars.get(building.id);
  if (fromSnap !== undefined) return fromSnap;
  return building.status === 'active' || building.status === 'vacating'
    ? Math.min(1, building.stars)
    : 0;
}

function hasExternalSaleForBuilding(
  state: CitySimState,
  building: SyncBuilding,
  marketKey: MarketCommodityKey,
  solidStars: number,
): boolean {
  if (building.stars < 2) return false;
  if (solidStars >= 2) return true;
  const rates = computeSmoothedExternalSaleRates(state.tradeDelivered);
  const key = formatExportSupplyKey(marketKey, building.stars);
  const entry = rates[key];
  if (!entry) return false;
  return (entry.regionalBps ?? 0) + (entry.nationalBps ?? 0) + (entry.foreignBps ?? 0) > 0;
}

function resolveExternalDestinationLabel(
  state: CitySimState,
  marketKey: MarketCommodityKey,
  solidStars: number,
): { readonly name: string | null; readonly text: string } {
  const dest = state.tradeDelivered.mainDestinations[marketKey];
  if (dest) return { name: dest, text: `销往${dest}` };
  if (solidStars >= 4) return { name: null, text: '销往海外' };
  if (solidStars === 3) return { name: null, text: '销往全国' };
  return { name: null, text: '销往本地区' };
}

function makeBuildingTradeResult(
  base: {
    readonly buildingId: number;
    readonly marketKey: MarketCommodityKey | null;
    readonly stars: number;
    readonly solidStars: number;
    readonly hollowStars: number;
  },
  extra: {
    readonly missingChannel: MissingChannelKind;
    readonly soldExternally: boolean;
    readonly destinationName: string | null;
    readonly destinationText: string;
  },
): BuildingTradeDestinationInfo {
  return {
    ...base,
    missingChannel: extra.missingChannel,
    missingChannelAction: extra.missingChannel
      ? MISSING_CHANNEL_ACTIONS[extra.missingChannel]
      : null,
    soldExternally: extra.soldExternally,
    destinationName: extra.destinationName,
    destinationText: extra.destinationText,
  };
}

/**
 * E2 工业/农田/办公气泡只读查询：返回建筑实心星、空心星、首缺外部通道及跳转目标，
 * 以及真实去向文案（未卖到外部为 `"只卖本市"`，卖出本市则取 `mainDestinations[marketKey]` 显示 `"销往〈目的地〉"`）。
 */
export function getBuildingTradeDestination(
  state: CitySimState,
  building: SyncBuilding,
): BuildingTradeDestinationInfo {
  const stars = building.stars;
  const solidStars = resolveBuildingSolidStarsForTrade(state, building);
  const marketKey = isValidBuildingCategory(building.category)
    ? getCategoryMarketKey(building.category)
    : null;
  const base = {
    buildingId: building.id,
    marketKey: building.type === 'residential' ? null : marketKey,
    stars,
    solidStars,
    hollowStars: Math.max(0, stars - solidStars),
  };

  if (building.type === 'residential') {
    return makeBuildingTradeResult(base, {
      missingChannel: null,
      soldExternally: false,
      destinationName: null,
      destinationText: '',
    });
  }
  if (isMallCategory(building.category) || marketKey === null) {
    return makeBuildingTradeResult(base, {
      missingChannel: null,
      soldExternally: false,
      destinationName: null,
      destinationText: '只卖本市',
    });
  }

  const missingChannel = getBuildingMissingChannel(state, building, solidStars);
  const soldExternally = hasExternalSaleForBuilding(state, building, marketKey, solidStars);
  if (!soldExternally) {
    return makeBuildingTradeResult(base, {
      missingChannel,
      soldExternally: false,
      destinationName: null,
      destinationText: '只卖本市',
    });
  }
  const dest = resolveExternalDestinationLabel(state, marketKey, solidStars);
  return makeBuildingTradeResult(base, {
    missingChannel,
    soldExternally: true,
    destinationName: dest.name,
    destinationText: dest.text,
  });
}

interface ResolvedEndpoint {
  readonly x: number;
  readonly y: number;
  readonly tileIndex: number;
  readonly sourceKind: 'border_port' | 'river_mouth' | 'hub_facility';
  readonly portKind: RegionResultPortKind;
  readonly exitIconKind: FreightExitIconKind;
  readonly displayName: string;
  readonly destinationHint: string | null;
  readonly pairId?: string;
  readonly edge?: EdgeDirection;
  readonly cell?: number;
  readonly facilityId?: number;
  readonly rect?: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  };
}

function locateRiverMouthPoint(terrain: SimTerrainView | undefined): {
  readonly x: number;
  readonly y: number;
} {
  if (!terrain) return { x: MAP_CENTER_COORD, y: MAP_CENTER_COORD };
  const size = terrain.size;
  for (let i = 0; i < size; i += 1) {
    const candidates: readonly (readonly [number, number])[] = [
      [i, 0],
      [size - 1, i],
      [i, size - 1],
      [0, i],
    ];
    for (const [x, y] of candidates) {
      if (isNavigableRiverAt(terrain, tileIndexOf(x, y, size))) return { x, y };
    }
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (isNavigableRiverAt(terrain, tileIndexOf(x, y, size))) return { x, y };
    }
  }
  return { x: MAP_CENTER_COORD, y: MAP_CENTER_COORD };
}

function buildFacilityEndpoint(
  fac: SyncFacilityObject,
  fallbackKind: RegionResultPortKind,
  config: BalanceConfig,
): ResolvedEndpoint {
  const hubKey = normalizeTransportHubSubtype(fac.subtype, fac.level);
  const portKind: RegionResultPortKind = hubKey ?? fallbackKind;
  const x = fac.anchorX + (fac.width >> 1);
  const y = fac.anchorY + (fac.depth >> 1);
  return {
    x,
    y,
    tileIndex: tileIndexOf(x, y, SIM_MAP_SIZE),
    sourceKind: 'hub_facility',
    portKind,
    exitIconKind: PORT_KIND_TO_ICON[portKind],
    displayName: resolveFacilityDisplayName(fac, config),
    destinationHint: null,
    facilityId: fac.id,
    rect: {
      anchorX: fac.anchorX,
      anchorY: fac.anchorY,
      width: fac.width,
      depth: fac.depth,
    },
  };
}

function buildBorderPortEndpoint(port: FreightBorderPortRef): ResolvedEndpoint {
  const coord = getBorderTileCoord(port.edge, port.cell);
  const kindLabel = PORT_KIND_FALLBACK_NAME[port.kind];
  const destHint = port.isCrossRegion
    ? (port.neighborRegionName ?? port.neighborName ?? null)
    : (port.neighborName ?? null);
  return {
    x: coord.x,
    y: coord.y,
    tileIndex: tileIndexOf(coord.x, coord.y, SIM_MAP_SIZE),
    sourceKind: 'border_port',
    portKind: port.kind,
    exitIconKind: PORT_KIND_TO_ICON[port.kind],
    displayName: destHint ? `${kindLabel}（${destHint}）` : kindLabel,
    destinationHint: destHint,
    pairId: port.pairId,
    edge: port.edge,
    cell: port.cell,
  };
}

function buildRiverMouthEndpoint(terrain: SimTerrainView | undefined): ResolvedEndpoint {
  const pt = locateRiverMouthPoint(terrain);
  return {
    x: pt.x,
    y: pt.y,
    tileIndex: tileIndexOf(pt.x, pt.y, SIM_MAP_SIZE),
    sourceKind: 'river_mouth',
    portKind: 'riverPort',
    exitIconKind: 'river_port',
    displayName: '通航河口',
    destinationHint: null,
  };
}

function parseFacilityIdFromPortKey(portKey: string): number | null {
  const idx = portKey.indexOf(':');
  if (idx <= 0) return null;
  const raw = Number(portKey.slice(idx + 1));
  return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

function resolvePortEndpointByKey(
  state: CitySimState,
  portKey: string,
  borderMap: ReadonlyMap<string, FreightBorderPortRef>,
  options: {
    readonly facilityId?: number;
    readonly fallbackKind?: RegionResultPortKind;
    readonly terrain?: SimTerrainView;
    readonly config: BalanceConfig;
  },
): ResolvedEndpoint | null {
  const borderHit = borderMap.get(portKey);
  if (borderHit) return buildBorderPortEndpoint(borderHit);
  if (portKey === RIVER_MOUTH_PORT_KEY) return buildRiverMouthEndpoint(options.terrain);

  const facId = options.facilityId ?? parseFacilityIdFromPortKey(portKey);
  if (facId !== null) {
    const fac = state.facilities.get(facId);
    if (fac) return buildFacilityEndpoint(fac, options.fallbackKind ?? 'riverPort', options.config);
  }
  if (options.fallbackKind === 'riverPort') {
    return buildRiverMouthEndpoint(options.terrain);
  }
  return null;
}

function findPrimaryProducerOrigin(state: CitySimState): {
  readonly x: number;
  readonly y: number;
  readonly tileIndex: number;
} {
  const buckets = new Map<number, { sumX: number; sumY: number; weight: number }>();
  const collect = (includeOffice: boolean) => {
    for (const b of state.buildings.values()) {
      if (!isObjectOperational(b.status)) continue;
      const isCore = b.type === 'industrial' || b.type === 'agricultural';
      const isOff = includeOffice && b.type === 'commercial' && isOfficeCategory(b.category);
      if (!isCore && !isOff) continue;
      const cx = b.anchorX + (b.width >> 1);
      const cy = b.anchorY + (b.depth >> 1);
      const zoneKey = ((cy >> PRODUCER_MACRO_SHIFT) << 4) | (cx >> PRODUCER_MACRO_SHIFT);
      const weight = Math.max(1, b.width * b.depth);
      const cur = buckets.get(zoneKey) ?? { sumX: 0, sumY: 0, weight: 0 };
      cur.sumX += cx * weight;
      cur.sumY += cy * weight;
      cur.weight += weight;
      buckets.set(zoneKey, cur);
    }
  };
  collect(false);
  if (buckets.size === 0) collect(true);

  let bestZone = -1;
  let best: { sumX: number; sumY: number; weight: number } | null = null;
  for (const [zoneKey, entry] of buckets) {
    if (
      !best ||
      entry.weight > best.weight ||
      (entry.weight === best.weight && zoneKey < bestZone)
    ) {
      bestZone = zoneKey;
      best = entry;
    }
  }
  if (!best || best.weight <= 0) {
    return {
      x: MAP_CENTER_COORD,
      y: MAP_CENTER_COORD,
      tileIndex: tileIndexOf(MAP_CENTER_COORD, MAP_CENTER_COORD, SIM_MAP_SIZE),
    };
  }
  const x = floorDiv(best.sumX, best.weight);
  const y = floorDiv(best.sumY, best.weight);
  return { x, y, tileIndex: tileIndexOf(x, y, SIM_MAP_SIZE) };
}

function pickFallbackMainDestination(state: CitySimState, kind: RegionResultPortKind): string {
  const destMap = state.tradeDelivered.mainDestinations;
  const sortedKeys = Object.keys(destMap).sort();
  for (const key of sortedKeys) {
    const val = destMap[key];
    if (val) return val;
  }
  if (kind === 'internationalPort' || kind === 'internationalAirport') return '海外';
  if (kind === 'domesticAirport') return '全国';
  return '本地区';
}

function matchesSubMode(mode: RegionResultTransitMode, subMode: FreightViewSubMode): boolean {
  return subMode === 'all' || mode === subMode;
}

function indexBorderPorts(
  borderPorts: readonly FreightBorderPortRef[],
): Map<string, FreightBorderPortRef> {
  const map = new Map<string, FreightBorderPortRef>();
  for (const port of borderPorts) {
    map.set(formatBorderPortKey(port.pairId, port.kind), port);
  }
  return map;
}

function normalizeNeighborLabels(
  neighbors: readonly (FreightNeighborLabelRef | NeighborMapEntry)[],
): FreightNeighborLabelRef[] {
  const byEdge = new Map<EdgeDirection, FreightNeighborLabelRef>();
  for (const item of neighbors) {
    if ('displayName' in item) {
      byEdge.set(item.edge, item);
    } else {
      const displayName = item.city ? item.city.name : '空白';
      const isCrossRegion = Boolean(item.gatewayId ?? item.regionName);
      byEdge.set(item.edge, { edge: item.edge, displayName, isCrossRegion });
    }
  }
  const out: FreightNeighborLabelRef[] = [];
  for (const edge of ORDERED_EDGES) {
    const hit = byEdge.get(edge);
    if (hit) out.push(hit);
  }
  return out;
}

type RawFlowItem = Omit<FreightFlowLineItem, 'thicknessTier'>;

function collectRawOutboundFlows(
  state: CitySimState,
  subMode: FreightViewSubMode,
  borderMap: ReadonlyMap<string, FreightBorderPortRef>,
  options: { readonly terrain?: SimTerrainView; readonly config: BalanceConfig },
): RawFlowItem[] {
  const origin = findPrimaryProducerOrigin(state);
  const out: RawFlowItem[] = [];
  for (const metric of state.tradeDelivered.byPort) {
    if (metric.outboundUnits <= 0) continue;
    const mode = PORT_KIND_TO_MODE[metric.kind];
    if (!matchesSubMode(mode, subMode)) continue;
    const dest = resolvePortEndpointByKey(state, metric.portKey, borderMap, {
      facilityId: metric.facilityId,
      fallbackKind: metric.kind,
      terrain: options.terrain,
      config: options.config,
    });
    if (!dest) continue;
    out.push({
      flowKey: formatOutboundFlowKey(metric.portKey),
      flowKind: 'outbound',
      mode,
      fromX: origin.x,
      fromY: origin.y,
      fromTileIndex: origin.tileIndex,
      toX: dest.x,
      toY: dest.y,
      toTileIndex: dest.tileIndex,
      fromPortKey: null,
      toPortKey: metric.portKey,
      cargoUnits: metric.outboundUnits,
      exitIconKind: dest.exitIconKind,
      destinationLabel: dest.destinationHint ?? pickFallbackMainDestination(state, metric.kind),
      tollAmount: metric.tollAmount,
    });
  }
  return out;
}

function collectRawTransitFlows(
  state: CitySimState,
  subMode: FreightViewSubMode,
  borderMap: ReadonlyMap<string, FreightBorderPortRef>,
  options: { readonly terrain?: SimTerrainView; readonly config: BalanceConfig },
): RawFlowItem[] {
  const out: RawFlowItem[] = [];
  for (const flow of state.tradeDelivered.transitFlows) {
    if (flow.cargoUnits <= 0 || !matchesSubMode(flow.mode, subMode)) continue;
    const fromEp = resolvePortEndpointByKey(state, flow.fromPortKey, borderMap, {
      terrain: options.terrain,
      config: options.config,
    });
    const toEp = resolvePortEndpointByKey(state, flow.toPortKey, borderMap, {
      terrain: options.terrain,
      config: options.config,
    });
    if (!fromEp || !toEp) continue;
    out.push({
      flowKey: formatTransitFlowKey(flow),
      flowKind: 'transit',
      mode: flow.mode,
      fromX: fromEp.x,
      fromY: fromEp.y,
      fromTileIndex: fromEp.tileIndex,
      toX: toEp.x,
      toY: toEp.y,
      toTileIndex: toEp.tileIndex,
      fromPortKey: flow.fromPortKey,
      toPortKey: flow.toPortKey,
      cargoUnits: flow.cargoUnits,
      exitIconKind: toEp.exitIconKind,
      destinationLabel: toEp.destinationHint ?? pickFallbackMainDestination(state, toEp.portKind),
      tollAmount: flow.tollAmount,
    });
  }
  return out;
}

function collectFreightTollBadges(
  state: CitySimState,
  subMode: FreightViewSubMode,
  borderMap: ReadonlyMap<string, FreightBorderPortRef>,
  options: { readonly terrain?: SimTerrainView; readonly config: BalanceConfig },
): FreightTollBadgeItem[] {
  const badges: FreightTollBadgeItem[] = [];
  for (const metric of state.tradeDelivered.byPort) {
    if (metric.tollAmount <= 0) continue;
    const mode = PORT_KIND_TO_MODE[metric.kind];
    if (!matchesSubMode(mode, subMode)) continue;
    const ep = resolvePortEndpointByKey(state, metric.portKey, borderMap, {
      facilityId: metric.facilityId,
      fallbackKind: metric.kind,
      terrain: options.terrain,
      config: options.config,
    });
    if (!ep) continue;
    badges.push({
      portKey: metric.portKey,
      kind: metric.kind,
      mode,
      x: ep.x,
      y: ep.y,
      tileIndex: ep.tileIndex,
      tollAmount: metric.tollAmount,
      badgeText: formatDailyTollBadgeText(metric.tollAmount),
    });
  }
  badges.sort((a, b) => b.tollAmount - a.tollAmount || a.portKey.localeCompare(b.portKey));
  return badges;
}

function buildFreightSubModeItems(cityLevel: number, config: BalanceConfig): FreightSubModeItem[] {
  return FREIGHT_VIEW_SUB_MODES.map((subMode) => {
    const unlockLevel = getFreightViewSubModeUnlockLevel(subMode, config);
    const unlocked = cityLevel >= unlockLevel;
    return {
      subMode,
      label: SUB_MODE_LABELS[subMode],
      unlockLevel,
      unlocked,
      lockedHint: unlocked ? null : `Lv${String(unlockLevel)} 解锁`,
    };
  });
}

function findMaxCargoUnits(
  outbound: readonly RawFlowItem[],
  transit: readonly RawFlowItem[],
): number {
  let maxUnits = 0;
  for (const item of outbound) {
    if (item.cargoUnits > maxUnits) maxUnits = item.cargoUnits;
  }
  for (const item of transit) {
    if (item.cargoUnits > maxUnits) maxUnits = item.cargoUnits;
  }
  return maxUnits;
}

/**
 * F7 货运视图只读模型构建器：按 `subMode` 过滤产出本城出货流、过境流、1–3 档粗细、
 * 过路费小签、5 个分项解锁状态及四边邻居名。
 */
export function buildFreightViewModel(
  state: CitySimState,
  subMode: FreightViewSubMode,
  borderPorts: readonly FreightBorderPortRef[],
  neighbors: readonly (FreightNeighborLabelRef | NeighborMapEntry)[] = [],
  options: TradeViewBuildOptions = {},
): FreightViewModel {
  const config = options.config ?? BALANCE_CONFIG_V1;
  const subModes = buildFreightSubModeItems(state.level, config);
  const unlocked = subModes.find((item) => item.subMode === subMode)?.unlocked ?? false;
  const borderMap = indexBorderPorts(borderPorts);
  const viewOpts = { terrain: options.terrain, config };

  const rawOutbound = unlocked ? collectRawOutboundFlows(state, subMode, borderMap, viewOpts) : [];
  const rawTransit = unlocked ? collectRawTransitFlows(state, subMode, borderMap, viewOpts) : [];
  const maxUnits = findMaxCargoUnits(rawOutbound, rawTransit);

  const assignTier = (item: RawFlowItem): FreightFlowLineItem => ({
    ...item,
    thicknessTier: computeIntensityTier(item.cargoUnits, maxUnits),
  });
  const outboundFlows = rawOutbound.map(assignTier);
  const transitFlows = rawTransit.map(assignTier);
  const tollBadges = unlocked ? collectFreightTollBadges(state, subMode, borderMap, viewOpts) : [];

  return {
    subMode,
    unlocked,
    cityLevel: state.level,
    gameDate: state.tradeDelivered.latestDeliveredGameDate,
    subModes,
    outboundFlows,
    transitFlows,
    flows: [...outboundFlows, ...transitFlows],
    tollBadges,
    edgeNeighbors: normalizeNeighborLabels(neighbors),
  };
}

/**
 * C2b 过路费来源视图只读模型构建器：返回全城所有 `tollAmount > 0` 的边界接口、河口与枢纽设施，
 * 按过路费降序排列并计算 1–3 档热力深浅级别。
 */
export function buildTollSourcesViewModel(
  state: CitySimState,
  borderPorts: readonly FreightBorderPortRef[],
  options: TradeViewBuildOptions = {},
): TollSourcesViewModel {
  const config = options.config ?? BALANCE_CONFIG_V1;
  const borderMap = indexBorderPorts(borderPorts);
  const raw: { readonly metric: RegionResultPortMetric; readonly ep: ResolvedEndpoint }[] = [];

  for (const metric of state.tradeDelivered.byPort) {
    if (metric.tollAmount <= 0) continue;
    const ep = resolvePortEndpointByKey(state, metric.portKey, borderMap, {
      facilityId: metric.facilityId,
      fallbackKind: metric.kind,
      terrain: options.terrain,
      config,
    });
    if (!ep) continue;
    raw.push({ metric, ep });
  }

  raw.sort(
    (a, b) =>
      b.metric.tollAmount - a.metric.tollAmount || a.metric.portKey.localeCompare(b.metric.portKey),
  );
  const totalDailyToll = raw.reduce((sum, item) => sum + item.metric.tollAmount, 0);
  const maxDailyToll = raw[0]?.metric.tollAmount ?? 0;

  const sources: TollSourceItem[] = raw.map(({ metric, ep }) => ({
    portKey: metric.portKey,
    sourceKind: ep.sourceKind,
    portKind: metric.kind,
    exitIconKind: ep.exitIconKind,
    displayName: ep.displayName,
    x: ep.x,
    y: ep.y,
    tileIndex: ep.tileIndex,
    tollAmount: metric.tollAmount,
    badgeText: formatDailyTollBadgeText(metric.tollAmount),
    heatLevel: computeIntensityTier(metric.tollAmount, maxDailyToll),
    ...(ep.pairId !== undefined ? { pairId: ep.pairId } : {}),
    ...(ep.edge !== undefined ? { edge: ep.edge } : {}),
    ...(ep.cell !== undefined ? { cell: ep.cell } : {}),
    ...(ep.facilityId !== undefined ? { facilityId: ep.facilityId } : {}),
    ...(ep.rect ? { rect: ep.rect } : {}),
  }));

  return {
    gameDate: state.tradeDelivered.latestDeliveredGameDate,
    totalDailyToll,
    maxDailyToll,
    sources,
  };
}
