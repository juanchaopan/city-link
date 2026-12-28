/** 点地图上的东西时打开对应的气泡（D8、E1 到 E12）。 */

import {
  getBorderTileIndex,
  isIntersectionConversion,
  isRailStationFacility,
  listTilesOfIntersectionWork,
  type MissingChannelKind,
  ROUNDABOUT_RADIUS,
  SIM_MAP_SIZE,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { BorderPortDisplayItem } from '../../game/border-selectors';
import type { MapInspectResult } from '../../game/build-controller';
import type { FacilityInspectDetail, ReadonlyFacilityRenderItem } from '../../game/city-sim-bridge';
import type { EconomyOverlayData, EconomyOverlayObjectItem } from '../../game/economy-controller';
import { computeFacilityLoadBps } from '../../game/facility-load';
import {
  buildFreightViewModel,
  type BuildingTradeDestinationInfo,
  extractFreightBorderPortsFromPairs,
  getBorderPortTradeInfo,
  getBuildingTradeDestination,
  getHubBubbleInfo,
  getMissingChannelAction,
  type HubBubbleInfo,
  type TollSourceItem,
} from '../../game/trade-controller';
import {
  createBuildingFlowRequest,
  createFacilityFlowRequest,
  createRoadFlowRequest,
} from '../../game/traffic-flow-request';
import { createBorderPortBubbleContent } from './border-bubbles';
import { readAdTouchpointSnapshot } from './ad-touchpoint-ui';
import {
  type BubbleContentResult,
  createConstructionBubbleContent,
  createFacilityInspectBubbleContent,
  createRoadInspectBubbleContent,
} from './build-bubbles';
import { resolveRectCenterTile } from './build-host-anchors';
import {
  type BuildHostRuntime,
  clearActiveBubble,
  mountAnchoredBubble,
  resolveSimNowMs,
  showToastMessage,
} from './build-host-runtime';
import { openRailStationBubble, openTransportBubble } from './build-host-transport';
import {
  createEmptyZoneBubbleContent,
  createFarmBubbleContent,
  createResidentialBubbleContent,
  createWorkplaceBubbleContent,
} from './building-bubbles';
import { resolveConnectionStatus } from './city-hud';
import {
  createParkBubbleContent,
  createPublicServiceBubbleContent,
  createRewardBuildingBubbleContent,
  createUtilityPlantBubbleContent,
  createWasteSiteBubbleContent,
} from './facility-bubbles';
import { createIntersectionBubbleContent } from './intersection-bubble';
import { createHubBubbleContent } from './trade-bubbles';

const DEFAULT_SPEEDUP_TOAST = '激励视频将于后续版本开放';
/** 路口中心格的中心到环岛占地的边。 */
const ROUNDABOUT_REACH_TILES = ROUNDABOUT_RADIUS + 0.5;

/** 效果页让“按住”按钮停在某个进度。 */
export interface InspectBubbleOptions {
  readonly initialHoldProgress?: number;
}

type Inspected<Kind extends MapInspectResult['kind']> = Extract<MapInspectResult, { kind: Kind }>;

/** 工地气泡指向哪里：换路口的指向路口中心，环岛的占地整块露出来。 */
function locateConstruction(rt: BuildHostRuntime, inspect: Inspected<'construction'>) {
  const { constructions, intersectionWorks } = rt.simSession.getState();
  const construction = constructions.get(inspect.constructionId);
  if (!construction || !isIntersectionConversion(construction)) return { tile: inspect };
  const [center = inspect.tileIndex] = listTilesOfIntersectionWork(
    intersectionWorks,
    construction.id,
  );
  return {
    tile: { x: tileXOf(center, SIM_MAP_SIZE), y: tileYOf(center, SIM_MAP_SIZE) },
    reachTiles: ROUNDABOUT_REACH_TILES,
  };
}

function triggerConstructionSpeedUp(rt: BuildHostRuntime, constructionId: number): void {
  if (rt.disposed) return;
  if (rt.callbacks.onSpeedUpRequest) {
    rt.callbacks.onSpeedUpRequest(constructionId);
    return;
  }
  if (!rt.adController) {
    showToastMessage(rt, DEFAULT_SPEEDUP_TOAST);
    return;
  }
  const isOnline = resolveConnectionStatus(rt.cityState) === 'online';
  void rt.adController
    .trigger({
      purpose: 'speed_up_construction',
      cityId: rt.cityState.city.cityId,
      targetId: String(constructionId),
      isOnline,
      cityLevel: rt.cityState.city.level,
    })
    .then((outcome) => {
      if (rt.disposed) return;
      if (outcome.status === 'failed') {
        showToastMessage(rt, outcome.userMessage);
      }
    });
}

function openConstructionBubble(
  rt: BuildHostRuntime,
  inspect: Inspected<'construction'>,
  options?: InspectBubbleOptions,
): true {
  const borderPortRef =
    rt.borderBridge?.findBorderPortForConstruction(inspect.constructionId) ?? null;
  const isOnline = resolveConnectionStatus(rt.cityState) === 'online';
  const speedUpTouchpoint = readAdTouchpointSnapshot(rt.adController, 'speed_up_construction', {
    isOnline,
    cityLevel: rt.cityState.city.level,
  });
  const content = createConstructionBubbleContent(
    inspect,
    {
      onSpeedUpRequest: (id) => {
        triggerConstructionSpeedUp(rt, id);
      },
      onConfirmCancel: (id) => {
        if (borderPortRef && rt.borderBridge) {
          rt.borderBridge.cancelBorderConstruction(id, borderPortRef, resolveSimNowMs(rt));
          return;
        }
        const res = rt.buildController.cancelConstructionSite(id, resolveSimNowMs(rt));
        if (res.ok) clearActiveBubble(rt);
      },
    },
    {
      ...options,
      cancelDisabledOffline: borderPortRef !== null && !isOnline,
      speedUpTouchpoint,
    },
  );
  mountAnchoredBubble(rt, {
    kind: 'construction',
    ...locateConstruction(rt, inspect),
    built: content,
    construction: { id: inspect.constructionId, content },
    hold: content,
  });
  return true;
}

function createHighwayFacilityContent(
  rt: BuildHostRuntime,
  inspect: Inspected<'facility'>,
): BubbleContentResult | null {
  const { facility } = inspect;
  if (facility.subtype !== 'ramp' && facility.subtype !== 'interchange') return null;
  const { transport } = rt.simSession.getRenderSnapshot(resolveSimNowMs(rt));
  return createFacilityInspectBubbleContent(inspect, {
    loadRatioBps: computeFacilityLoadBps(transport.getTrafficLoads(), facility),
    onPressFlow: () => {
      rt.callbacks.onTrafficInspect?.(createFacilityFlowRequest(facility), inspect.tileIndex);
    },
  });
}

function createFacilityContent(
  rt: BuildHostRuntime,
  inspect: Inspected<'facility'>,
  detail: FacilityInspectDetail,
): BubbleContentResult | null {
  switch (detail.kind) {
    case 'public_service':
      return createPublicServiceBubbleContent(detail, (group, tier) => {
        const nowMs = resolveSimNowMs(rt);
        rt.buildController.setPublicServiceBudget(group, tier, nowMs);
        const refreshed = rt.buildController.inspectTile(inspect.tileIndex, nowMs);
        if (refreshed?.kind === 'facility') openFacilityBubble(rt, refreshed);
      });
    case 'utility_plant':
      return createUtilityPlantBubbleContent(detail);
    case 'reward_building':
      return createRewardBuildingBubbleContent(detail);
    case 'park':
      return createParkBubbleContent(detail);
    case 'waste_site':
      return createWasteSiteBubbleContent(detail);
    case 'generic':
      return createHighwayFacilityContent(rt, inspect);
  }
}

function findRenderFacilityItem(
  rt: BuildHostRuntime,
  fallback: Inspected<'facility'>['facility'],
): ReadonlyFacilityRenderItem {
  const { facilities } = rt.simSession.getRenderSnapshot(resolveSimNowMs(rt));
  const found = facilities.find(({ id }) => id === fallback.id);
  if (found) return found;
  const { id, kind, subtype, level, anchorX, anchorY, width, depth, status } = fallback;
  return { id, kind, subtype, level, anchorX, anchorY, width, depth, status };
}

function openTransportHubBubble(
  rt: BuildHostRuntime,
  hubInfo: HubBubbleInfo,
  connected: boolean,
): true {
  const built = createHubBubbleContent(hubInfo, { connected });
  mountAnchoredBubble(rt, {
    kind: 'facility',
    tile: resolveRectCenterTile(hubInfo),
    built,
  });
  const state = rt.simSession.getState();
  const pairs = rt.borderController?.store.get().pairs ?? [];
  const borderPorts = extractFreightBorderPortsFromPairs(pairs);
  const vm = buildFreightViewModel(state, 'all', borderPorts, rt.cityState.neighbors, {
    terrain: rt.simSession.getTerrainView(),
    config: rt.simSession.getConfig(),
  });
  const relatedKeySet = new Set(hubInfo.relatedFlowKeys);
  const relatedFlows = vm.flows.filter(
    (flow) =>
      relatedKeySet.has(flow.flowKey) ||
      flow.toPortKey === hubInfo.portKey ||
      flow.fromPortKey === hubInfo.portKey,
  );
  rt.mapView?.setHubFlowHighlight({
    facilityId: hubInfo.facilityId,
    hubKey: hubInfo.hubKey,
    anchorX: hubInfo.anchorX,
    anchorY: hubInfo.anchorY,
    width: hubInfo.width,
    depth: hubInfo.depth,
    flows: relatedFlows,
  });
  return true;
}

function openFacilityBubble(rt: BuildHostRuntime, inspect: Inspected<'facility'>): boolean {
  const { facility } = inspect;
  const detail = inspect.detail ?? rt.simSession.getFacilityDetail(facility.id);
  if (!detail) return false;
  if (detail.kind === 'generic' && isRailStationFacility(facility)) {
    return openRailStationBubble(rt, inspect, detail);
  }
  const hubInfo = getHubBubbleInfo(
    rt.simSession.getState(),
    facility.id,
    rt.simSession.getConfig(),
  );
  if (hubInfo) {
    return openTransportHubBubble(rt, hubInfo, detail.connected);
  }
  const built = createFacilityContent(rt, inspect, detail);
  if (!built) return false;
  mountAnchoredBubble(rt, { kind: 'facility', tile: resolveRectCenterTile(facility), built });
  if (detail.kind !== 'generic') {
    rt.mapView?.setSelectedFacility({ facility: findRenderFacilityItem(rt, facility), detail });
  }
  return true;
}

function openMissingChannelTool(
  rt: BuildHostRuntime,
  channel: Exclude<MissingChannelKind, null>,
  tradeInfo: BuildingTradeDestinationInfo | undefined,
  buildingContext: { readonly buildingId: number; readonly tileIndex: number },
): void {
  clearActiveBubble(rt);
  const action = tradeInfo?.missingChannelAction ?? getMissingChannelAction(channel);
  if (action.openFreightView) {
    if (rt.callbacks.onOpenFreightViewFromBuilding) {
      rt.callbacks.onOpenFreightViewFromBuilding(
        buildingContext.buildingId,
        buildingContext.tileIndex,
      );
      return;
    }
    showToastMessage(rt, '货运视图未就绪');
    return;
  }
  if (action.buildCategory && action.buildTool) {
    rt.buildController.openTray(action.buildCategory, action.buildTool);
  }
}

function openBuildingBubble(rt: BuildHostRuntime, inspect: Inspected<'building'>): true {
  const { building, tiles } = inspect;
  const rawBuilding = rt.simSession.getState().buildings.get(building.id);
  const tradeInfo = rawBuilding
    ? getBuildingTradeDestination(rt.simSession.getState(), rawBuilding)
    : undefined;
  const onTrafficInspect = () => {
    rt.callbacks.onTrafficInspect?.(createBuildingFlowRequest(building, tiles), inspect.tileIndex);
  };
  const built =
    building.type === 'residential'
      ? createResidentialBubbleContent(building, { onTrafficInspect })
      : createWorkplaceBubbleContent(building, {
          tradeInfo,
          onTrafficInspect,
          onOpenChannelTool: (channel) => {
            openMissingChannelTool(rt, channel, tradeInfo, {
              buildingId: building.id,
              tileIndex: inspect.tileIndex,
            });
          },
        });
  mountAnchoredBubble(rt, { kind: 'building', tile: resolveRectCenterTile(building), built });
  rt.mapView?.setSelectedBuilding(building.id, tiles);
  return true;
}

function openFarmBubble(rt: BuildHostRuntime, { building, tiles }: Inspected<'farm'>): true {
  mountAnchoredBubble(rt, {
    kind: 'farm',
    tile: resolveRectCenterTile(building),
    built: createFarmBubbleContent(building),
  });
  rt.mapView?.setSelectedBuilding(building.id, tiles);
  return true;
}

function openEmptyZoneBubble(rt: BuildHostRuntime, inspect: Inspected<'empty_zone'>): true {
  mountAnchoredBubble(rt, {
    kind: 'empty_zone',
    tile: inspect,
    built: createEmptyZoneBubbleContent(inspect.diagnosis),
  });
  rt.mapView?.setHighlightedEmptyZoneTiles(inspect.contiguousTiles);
  return true;
}

/** 按下时规则会重新判断能不能换，成不成都按这一刻的样子重开气泡。 */
function openIntersectionBubble(rt: BuildHostRuntime, inspect: Inspected<'intersection'>): true {
  const { conversion, tileIndex } = inspect;
  const built = createIntersectionBubbleContent(conversion, () => {
    rt.buildController.toggleBuiltIntersectionKind(tileIndex, resolveSimNowMs(rt));
    reopenJunctionBubble(rt, tileIndex);
  });
  mountAnchoredBubble(rt, {
    kind: 'intersection',
    tile: inspect,
    reachTiles: ROUNDABOUT_REACH_TILES,
    built,
  });
  rt.mapView?.setSelectedJunction(conversion);
  return true;
}

/** 重新看一个路口：开工了就是工地的气泡，路口没了就关掉。 */
function reopenJunctionBubble(rt: BuildHostRuntime, tileIndex: number): void {
  const inspect = rt.buildController.inspectTile(tileIndex, resolveSimNowMs(rt));
  if (inspect?.kind === 'intersection') openIntersectionBubble(rt, inspect);
  else if (inspect?.kind === 'construction') openConstructionBubble(rt, inspect);
  else clearActiveBubble(rt);
}

/** 撤销以后，开着的路口或工地气泡跟着变回撤销以前的样子。 */
export function refreshBubbleAfterUndo(rt: BuildHostRuntime): void {
  const { activeBubble } = rt;
  if (activeBubble?.kind !== 'intersection' && activeBubble?.kind !== 'construction') return;
  reopenJunctionBubble(rt, tileIndexOf(activeBubble.tileX, activeBubble.tileY, SIM_MAP_SIZE));
}

function openRoadBubble(rt: BuildHostRuntime, inspect: Inspected<'road'>): true {
  const { road, tileIndex } = inspect;
  const built = createRoadInspectBubbleContent(inspect, () => {
    rt.callbacks.onTrafficInspect?.(createRoadFlowRequest(road, tileIndex), tileIndex);
  });
  mountAnchoredBubble(rt, { kind: 'road', tile: inspect, elevated: road.elevated, built });
  return true;
}

function openBubbleForResult(
  rt: BuildHostRuntime,
  inspect: MapInspectResult,
  options?: InspectBubbleOptions,
): boolean {
  switch (inspect.kind) {
    case 'construction':
      return openConstructionBubble(rt, inspect, options);
    case 'facility':
      return openFacilityBubble(rt, inspect);
    case 'building':
      return openBuildingBubble(rt, inspect);
    case 'farm':
      return openFarmBubble(rt, inspect);
    case 'empty_zone':
      return openEmptyZoneBubble(rt, inspect);
    case 'intersection':
      return openIntersectionBubble(rt, inspect);
    case 'road':
      return openRoadBubble(rt, inspect);
  }
}

/** 按“工地 > 站和铁路 > 其余”打开这一格的气泡；没有东西可看时返回 false。 */
export function openInspectBubble(
  rt: BuildHostRuntime,
  tileIndex: number,
  options?: InspectBubbleOptions,
): boolean {
  const inspect = rt.buildController.inspectTile(tileIndex, resolveSimNowMs(rt));
  if (inspect?.kind !== 'construction') {
    const transport = rt.buildController.inspectTransport(tileIndex);
    if (transport) return openTransportBubble(rt, transport, options);
  }
  return inspect ? openBubbleForResult(rt, inspect, options) : false;
}

function tryOpenMatchedTransportBubble(
  rt: BuildHostRuntime,
  tileIndex: number,
  matched: readonly EconomyOverlayObjectItem[],
): boolean {
  const hasRail = matched.some((item) => item.objectType === 'rail');
  const hasTransit = matched.some((item) => item.objectType === 'transit_line');
  if (!hasRail && !hasTransit) return false;
  const transport = rt.buildController.inspectTransport(tileIndex);
  if (!transport) return false;
  const matches =
    (transport.kind === 'rail' && hasRail) || (transport.kind === 'transit_stop' && hasTransit);
  return matches ? openTransportBubble(rt, transport) : false;
}

function isInspectMatchingMaintenance(
  inspect: MapInspectResult,
  matched: readonly EconomyOverlayObjectItem[],
): boolean {
  if (inspect.kind === 'facility') {
    return matched.some(
      (item) => item.objectType === 'facility' && item.objectId === inspect.facility.id,
    );
  }
  if (inspect.kind === 'road' || inspect.kind === 'intersection') {
    return matched.some((item) => item.objectType === 'road');
  }
  if (inspect.kind === 'construction') {
    return matched.some((item) => item.objectId === inspect.objectId);
  }
  return false;
}

function openMatchedMaintenanceBubble(
  rt: BuildHostRuntime,
  tileIndex: number,
  matched: readonly EconomyOverlayObjectItem[],
): boolean {
  if (tryOpenMatchedTransportBubble(rt, tileIndex, matched)) return true;
  const inspect = rt.buildController.inspectTile(tileIndex, resolveSimNowMs(rt));
  if (!inspect || !isInspectMatchingMaintenance(inspect, matched)) return false;
  return openBubbleForResult(rt, inspect);
}

function makeConnectedBorderSide(kind: 'highway' | 'rail') {
  return {
    head: kind,
    headSince: null,
    matched: true,
    since: null,
    lastMatchedAt: null,
    state: 'connected' as const,
    waitingReason: null,
    deadline: null,
    freezeUntil: null,
    remaining: null,
    connectConstruction: null,
    connectFinish: null,
    cancelledConstruction: null,
    cooldownUntil: null,
  };
}

function isBorderPortKind(kind: TollSourceItem['portKind']): kind is 'highway' | 'rail' {
  return kind === 'highway' || kind === 'rail';
}

function buildFallbackConnectedPortItem(
  src: TollSourceItem,
  dailyCargoUnits: number,
  tollAmount: number,
): BorderPortDisplayItem | null {
  if (!src.pairId || !src.edge || src.cell === undefined || !isBorderPortKind(src.portKind)) {
    return null;
  }
  const side = makeConnectedBorderSide(src.portKind);
  return {
    pairId: src.pairId,
    edge: src.edge,
    kind: src.portKind,
    cell: src.cell,
    tileIndex: getBorderTileIndex(src.edge, src.cell),
    displayStatus: 'connected',
    countdownText: '已接通',
    shortBadgeText: '已接通',
    isUrgentOrange: false,
    isLegacyStub: false,
    waitingReason: null,
    freezeProgress: null,
    connectButton: {
      visible: false,
      enabled: false,
      recommendedTool: src.portKind === 'highway' ? 'two_lane' : 'rail_freight_station',
      alternativeTool: null,
      requiredLevel: 1,
      disabledReason: null,
      label: '去接上',
    },
    showFirstConnectGuide: false,
    dailyFreight: dailyCargoUnits,
    dailyToll: tollAmount,
    everConnected: true,
    ourSide: side,
    neighborSide: side,
    neighborCityId: 'neighbor',
    neighborName: src.displayName,
    neighborAvatarId: 1,
  };
}

function findMatchingTollBorderSource(
  rt: BuildHostRuntime,
  sources: readonly TollSourceItem[],
  tileIndex: number,
  screenPos?: { readonly x: number; readonly y: number },
): TollSourceItem | null {
  const borderSources = sources.filter((item) => item.sourceKind === 'border_port');
  if (borderSources.length === 0) return null;
  if (screenPos && rt.mapView) {
    const hitPort = rt.mapView.hitTestBorderPort(screenPos.x, screenPos.y);
    if (hitPort) {
      const matched = borderSources.find(
        (item) => item.pairId === hitPort.port.pairId && item.portKind === hitPort.port.kind,
      );
      if (matched) return matched;
    }
    let best: TollSourceItem | null = null;
    let bestDistSq = 44 * 44;
    for (const src of borderSources) {
      const pt = rt.mapView.tileToScreen(src.x, src.y, false);
      const dx = pt.x - screenPos.x;
      const dy = pt.y - screenPos.y;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestDistSq) {
        bestDistSq = d2;
        best = src;
      }
    }
    if (best) return best;
  }
  const tx = tileXOf(tileIndex, SIM_MAP_SIZE);
  const ty = tileYOf(tileIndex, SIM_MAP_SIZE);
  return (
    borderSources.find((src) => Math.abs(src.x - tx) <= 3 && Math.abs(src.y - ty) <= 3) ?? null
  );
}

function openTollSourceBubble(
  rt: BuildHostRuntime,
  tileIndex: number,
  overlayData: EconomyOverlayData,
  screenPos?: { readonly x: number; readonly y: number },
): boolean {
  const sources = overlayData.tollSources?.sources ?? [];
  const hitBorder = findMatchingTollBorderSource(rt, sources, tileIndex, screenPos);
  if (!hitBorder?.pairId || !isBorderPortKind(hitBorder.portKind)) return false;
  if (rt.borderBridge?.openBorderPortById(hitBorder.pairId, hitBorder.portKind)) return true;

  const tradeInfo = getBorderPortTradeInfo(
    rt.simSession.getState(),
    hitBorder.pairId,
    hitBorder.portKind,
  );
  const fallbackPort = buildFallbackConnectedPortItem(
    hitBorder,
    tradeInfo.dailyCargoUnits,
    tradeInfo.tollAmount,
  );
  if (!fallbackPort) return false;
  const built = createBorderPortBubbleContent(
    fallbackPort,
    {},
    { nowMs: resolveSimNowMs(rt), tradeInfo },
  );
  mountAnchoredBubble(rt, { kind: 'border_port', tile: { x: hitBorder.x, y: hitBorder.y }, built });
  return true;
}

/** C2/C2a/C2b 经济着色视图下点地图：仅点中当前着色目标建筑/对象/收费边界接口时打开气泡，点空地与非目标不响应。 */
export function openEconomyInspectBubble(
  rt: BuildHostRuntime,
  tileIndex: number,
  overlayData: EconomyOverlayData,
  screenPos?: { readonly x: number; readonly y: number },
): boolean {
  if (overlayData.kind === 'toll') {
    return openTollSourceBubble(rt, tileIndex, overlayData, screenPos);
  }
  if (overlayData.kind === 'income_tax') {
    const x = tileXOf(tileIndex, SIM_MAP_SIZE);
    const y = tileYOf(tileIndex, SIM_MAP_SIZE);
    const hitBuilding = overlayData.buildings.find(
      (b) => x >= b.anchorX && x < b.anchorX + b.width && y >= b.anchorY && y < b.anchorY + b.depth,
    );
    if (!hitBuilding) return false;
    const inspect = rt.buildController.inspectTile(tileIndex, resolveSimNowMs(rt));
    if (
      (inspect?.kind === 'building' || inspect?.kind === 'farm') &&
      inspect.building.id === hitBuilding.buildingId
    ) {
      return openBubbleForResult(rt, inspect);
    }
    return false;
  }
  const matched = overlayData.objects.filter((item) => item.tiles.includes(tileIndex));
  if (matched.length === 0) return false;
  return openMatchedMaintenanceBubble(rt, tileIndex, matched);
}
