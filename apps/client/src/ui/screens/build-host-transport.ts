/** 点铁路、火车站、公交站和地铁站时打开的气泡（E9、E12）。 */

import { collectTilesForRect } from '../../game/city-building-changes';
import type { MapInspectResult, TransportInspectResult } from '../../game/build-controller';
import type { FacilityInspectDetail } from '../../game/city-sim-bridge';
import { collectLinkedStationTiles } from '../../game/rail-links';
import { resolveCityFacilityName } from '../../game/transport-view';
import { resolveRectCenterTile } from './build-host-anchors';
import {
  type BuildHostRuntime,
  clearActiveBubble,
  mountAnchoredBubble,
  resolveSimNowMs,
  showToastMessage,
} from './build-host-runtime';
import {
  createRailBubbleContent,
  createRailStationBubbleContent,
  createTransitStopBubbleContent,
} from './transit-bubbles';

/** 火车只跑城外的货和客；城市还没接上邻居，所以每天是 0。 */
const DAILY_EXTERNAL_TRAFFIC = 0;

/** 打开站的气泡时选中哪条线、按钮按到哪。 */
interface TransitStopBubbleState {
  readonly selectedLineId?: number;
  readonly initialHoldProgress?: number;
}

type InspectedRail = Extract<TransportInspectResult, { kind: 'rail' }>;
type InspectedStop = Extract<TransportInspectResult, { kind: 'transit_stop' }>;

function editLine(rt: BuildHostRuntime, lineId: number): void {
  const result = rt.buildController.startTransitLineEdit(lineId);
  if (result.ok) clearActiveBubble(rt);
  else if (result.errorCode === 'LINE_BUSY') showToastMessage(rt, '这条线还在施工');
}

function demolishLine(rt: BuildHostRuntime, lineId: number): void {
  const result = rt.buildController.demolishTransitLine(lineId, resolveSimNowMs(rt));
  if (result.ok) clearActiveBubble(rt);
}

function openTransitStopBubble(
  rt: BuildHostRuntime,
  stop: InspectedStop,
  state: TransitStopBubbleState = {},
): boolean {
  const built = createTransitStopBubbleContent(
    stop,
    {
      onSelectLine: (selectedLineId) => {
        openTransitStopBubble(rt, stop, { selectedLineId });
      },
      onEditLine: (lineId) => {
        editLine(rt, lineId);
      },
      onDemolishLine: (lineId) => {
        demolishLine(rt, lineId);
      },
    },
    state,
  );
  if (!built) return false;
  mountAnchoredBubble(rt, {
    kind: 'transit_stop',
    tile: stop.station ? resolveRectCenterTile(stop.station) : stop,
    built,
    hold: built.holdButton,
  });
  rt.mapView?.setSelectedTransitLine(state.selectedLineId ?? stop.lines[0]?.line.id ?? null);
  return true;
}

function openRailBubble(rt: BuildHostRuntime, rail: InspectedRail): true {
  mountAnchoredBubble(rt, {
    kind: 'rail',
    tile: rail,
    built: createRailBubbleContent(DAILY_EXTERNAL_TRAFFIC),
  });
  rt.mapView?.setHighlightedEmptyZoneTiles(
    collectLinkedStationTiles(rt.simSession.getState(), rail.sectionTiles),
  );
  return true;
}

/** 打开铁路线段、公交站或地铁站的气泡。 */
export function openTransportBubble(
  rt: BuildHostRuntime,
  inspect: TransportInspectResult,
  options?: Pick<TransitStopBubbleState, 'initialHoldProgress'>,
): boolean {
  return inspect.kind === 'rail'
    ? openRailBubble(rt, inspect)
    : openTransitStopBubble(rt, inspect, options);
}

/** 打开货运站或客运站的气泡；客运站点亮同一张铁路网上的站。 */
export function openRailStationBubble(
  rt: BuildHostRuntime,
  { facility }: Extract<MapInspectResult, { kind: 'facility' }>,
  { connected }: Extract<FacilityInspectDetail, { kind: 'generic' }>,
): true {
  const isFreight = facility.subtype === 'rail_freight_station';
  const ownTiles = collectTilesForRect(facility);
  mountAnchoredBubble(rt, {
    kind: 'facility',
    tile: resolveRectCenterTile(facility),
    built: createRailStationBubbleContent({
      title: resolveCityFacilityName(facility, rt.simSession.getConfig()),
      isFreight,
      dailyAmount: DAILY_EXTERNAL_TRAFFIC,
      // 货运站贴着路就能装卸；客运站要接上邻居的铁路网才有人坐
      isLinked: isFreight && connected,
    }),
  });
  rt.mapView?.setHighlightedEmptyZoneTiles(
    isFreight ? ownTiles : collectLinkedStationTiles(rt.simSession.getState(), ownTiles),
  );
  return true;
}
