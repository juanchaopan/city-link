/** 点地图上的东西时打开对应的气泡（D8、E1 到 E12）。 */

import {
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
import type { MapInspectResult } from '../../game/build-controller';
import type { FacilityInspectDetail, ReadonlyFacilityRenderItem } from '../../game/city-sim-bridge';
import type { EconomyOverlayData, EconomyOverlayObjectItem } from '../../game/economy-controller';
import { computeFacilityLoadBps } from '../../game/facility-load';
import {
  createBuildingFlowRequest,
  createFacilityFlowRequest,
  createRoadFlowRequest,
} from '../../game/traffic-flow-request';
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
import { resolveConnectionStatus } from './city-hud';
import { openRailStationBubble, openTransportBubble } from './build-host-transport';
import {
  createEmptyZoneBubbleContent,
  createFarmBubbleContent,
  createResidentialBubbleContent,
  createWorkplaceBubbleContent,
} from './building-bubbles';
import {
  createParkBubbleContent,
  createPublicServiceBubbleContent,
  createRewardBuildingBubbleContent,
  createUtilityPlantBubbleContent,
  createWasteSiteBubbleContent,
} from './facility-bubbles';
import { createIntersectionBubbleContent } from './intersection-bubble';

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

function openConstructionBubble(
  rt: BuildHostRuntime,
  inspect: Inspected<'construction'>,
  options?: InspectBubbleOptions,
): true {
  const borderPortRef =
    rt.borderBridge?.findBorderPortForConstruction(inspect.constructionId) ?? null;
  const isOffline = resolveConnectionStatus(rt.cityState) !== 'online';
  const content = createConstructionBubbleContent(
    inspect,
    {
      onSpeedUpRequest: (id) => {
        if (rt.callbacks.onSpeedUpRequest) rt.callbacks.onSpeedUpRequest(id);
        else showToastMessage(rt, DEFAULT_SPEEDUP_TOAST);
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
      cancelDisabledOffline: borderPortRef !== null && isOffline,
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

function openFacilityBubble(rt: BuildHostRuntime, inspect: Inspected<'facility'>): boolean {
  const { facility } = inspect;
  const detail = inspect.detail ?? rt.simSession.getFacilityDetail(facility.id);
  if (!detail) return false;
  if (detail.kind === 'generic' && isRailStationFacility(facility)) {
    return openRailStationBubble(rt, inspect, detail);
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
): void {
  if (channel === 'neighbor') {
    showToastMessage(rt, '货运视图将于后续版本开放');
    return;
  }
  clearActiveBubble(rt);
  rt.buildController.openTray(channel === 'rail' ? 'roads' : 'hubs');
}

function openBuildingBubble(rt: BuildHostRuntime, inspect: Inspected<'building'>): true {
  const { building, tiles } = inspect;
  const onTrafficInspect = () => {
    rt.callbacks.onTrafficInspect?.(createBuildingFlowRequest(building, tiles), inspect.tileIndex);
  };
  const built =
    building.type === 'residential'
      ? createResidentialBubbleContent(building, { onTrafficInspect })
      : createWorkplaceBubbleContent(building, {
          onTrafficInspect,
          onOpenChannelTool: (channel) => {
            openMissingChannelTool(rt, channel);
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

/** C2/C2a/C2b 经济着色视图下点地图：仅点中当前着色目标建筑/对象时打开气泡，点空地与非目标不响应。 */
export function openEconomyInspectBubble(
  rt: BuildHostRuntime,
  tileIndex: number,
  overlayData: EconomyOverlayData,
): boolean {
  if (overlayData.kind === 'toll') return false;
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
