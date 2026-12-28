/**
 * 将地区结算下发的本城出货（`byPort`）与公路过境货流（`transitFlows`）折算为货车 PCU 车次，
 * 注入每日交通分配 `ExternalTrip` 列表。
 *
 * 严格遵循 `BALANCE_CONFIG_V1.traffic.pcuConversion`：10 单位货 = 1 货车 = 2 小车 PCU；
 * 铁路与水运仅将工厂/农田出货车流加到本城货运站或码头所在大区，不沿铁路或河流加车流；
 * 无货流或旧存档为空时返回空数组，零性能开销。
 */

import type { RegionResultPortMetric } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { floorDiv } from './fixed-math';
import {
  apportionLargestRemainder,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getSortedFacilities,
} from './sim-helpers';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import type { ExternalTrip } from './traffic-inputs';
import { getTrafficNetwork, trafficZoneOfTile } from './traffic-network';
import type { TrafficNetwork } from './traffic-network';
import { getFacilityDoor } from './traffic-places';

/** 按 `portKey` 定位边界接口对应的地面/高速路面格映射表（可选，由客户端根据已知边界接口传入）。 */
export type BorderPortTileLookup = ReadonlyMap<string, number>;

function cargoUnitsToTruckPcu(units: number, config: BalanceConfig): number {
  const { cargoUnitsPerTruck, truckPcu } = config.traffic.pcuConversion;
  if (units <= 0 || cargoUnitsPerTruck <= 0 || truckPcu <= 0) return 0;
  return floorDiv(units, cargoUnitsPerTruck) * truckPcu;
}

function collectProducerOriginsByZone(
  state: CitySimState,
): { readonly tile: number; readonly weight: number }[] {
  const byZone = new Map<number, { tile: number; weight: number }>();
  const index = getBuildingDenseIndex(state);
  const lookup = getCachedRoadTileGraphLookup(state);
  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b || !isObjectOperational(b.status)) continue;
    if (b.type !== 'industrial' && b.type !== 'agricultural') continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (!contact || contact.roadTile < 0) continue;
    const doorTile = contact.roadTile;
    const zone = trafficZoneOfTile(doorTile);
    const weight = Math.max(1, b.width * b.depth);
    const cur = byZone.get(zone);
    if (cur) {
      cur.weight += weight;
      if (doorTile < cur.tile) cur.tile = doorTile;
    } else {
      byZone.set(zone, { tile: doorTile, weight });
    }
  }
  return [...byZone.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
}

function findRailFreightStationDoorTile(state: CitySimState, network: TrafficNetwork): number {
  for (const fac of getSortedFacilities(state)) {
    if (fac.kind !== 'transport_facility' || !isObjectOperational(fac.status)) continue;
    if (fac.subtype !== 'rail_freight_station' && fac.subtype !== 'railFreightStation') continue;
    const door = getFacilityDoor(state, network, fac);
    if (door.tile >= 0) return door.tile;
  }
  return -1;
}

function resolvePortDestinationTile(
  state: CitySimState,
  network: TrafficNetwork,
  port: RegionResultPortMetric,
  borderPortTiles: BorderPortTileLookup | undefined,
): number {
  if (port.facilityId !== undefined) {
    const fac = state.facilities.get(port.facilityId);
    if (fac && isObjectOperational(fac.status)) {
      return getFacilityDoor(state, network, fac).tile;
    }
  }
  if (port.kind === 'rail') {
    return findRailFreightStationDoorTile(state, network);
  }
  return borderPortTiles?.get(port.portKey) ?? -1;
}

function resolveTransitEndpointTile(
  state: CitySimState,
  network: TrafficNetwork,
  portKey: string,
  borderPortTiles: BorderPortTileLookup | undefined,
): number {
  const fromBorder = borderPortTiles?.get(portKey);
  if (fromBorder !== undefined && fromBorder >= 0) return fromBorder;
  const colonIdx = portKey.indexOf(':');
  if (colonIdx > 0) {
    const idNum = Number(portKey.slice(colonIdx + 1));
    if (Number.isSafeInteger(idNum) && idNum > 0) {
      const fac = state.facilities.get(idNum);
      if (fac && isObjectOperational(fac.status)) {
        return getFacilityDoor(state, network, fac).tile;
      }
    }
  }
  return -1;
}

function pushPortOriginTrips(
  origins: readonly { readonly tile: number; readonly weight: number }[],
  weights: readonly number[],
  destTile: number,
  pcu: number,
  out: ExternalTrip[],
): void {
  const shares = apportionLargestRemainder(pcu, weights);
  for (let i = 0; i < origins.length; i++) {
    const trips = shares[i] ?? 0;
    const origin = origins[i];
    if (origin && trips > 0 && origin.tile !== destTile) {
      out.push({ fromTile: origin.tile, toTile: destTile, trips });
    }
  }
}

function appendOutboundPortTrips(
  ctx: {
    readonly state: CitySimState;
    readonly network: TrafficNetwork;
    readonly origins: readonly { readonly tile: number; readonly weight: number }[];
    readonly borderPortTiles: BorderPortTileLookup | undefined;
    readonly config: BalanceConfig;
  },
  out: ExternalTrip[],
): void {
  if (ctx.origins.length === 0) return;
  const weights = ctx.origins.map((o) => o.weight);
  for (const port of ctx.state.tradeDelivered.byPort) {
    const pcu = cargoUnitsToTruckPcu(port.outboundUnits, ctx.config);
    if (pcu <= 0) continue;
    const destTile = resolvePortDestinationTile(ctx.state, ctx.network, port, ctx.borderPortTiles);
    if (destTile >= 0) pushPortOriginTrips(ctx.origins, weights, destTile, pcu, out);
  }
}

function appendHighwayTransitTrips(
  state: CitySimState,
  network: TrafficNetwork,
  borderPortTiles: BorderPortTileLookup | undefined,
  config: BalanceConfig,
  out: ExternalTrip[],
): void {
  for (const flow of state.tradeDelivered.transitFlows) {
    if (flow.mode !== 'highway' || flow.cargoUnits <= 0) continue;
    const pcu = cargoUnitsToTruckPcu(flow.cargoUnits, config);
    if (pcu <= 0) continue;
    const fromTile = resolveTransitEndpointTile(state, network, flow.fromPortKey, borderPortTiles);
    const toTile = resolveTransitEndpointTile(state, network, flow.toPortKey, borderPortTiles);
    if (fromTile < 0 || toTile < 0 || fromTile === toTile) continue;
    out.push({ fromTile, toTile, trips: pcu });
  }
}

/**
 * 将 `state.tradeDelivered` 中的本城出货与公路过境货流转为标准小车 PCU 的 `ExternalTrip` 列表。
 */
export function buildTradeFreightExternalTrips(
  state: CitySimState,
  borderPortTiles?: BorderPortTileLookup,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ExternalTrip[] {
  const { byPort, transitFlows } = state.tradeDelivered;
  if (byPort.length === 0 && transitFlows.length === 0) return [];
  const network = getTrafficNetwork(state, config);
  if (network.graph.nodeCount === 0) return [];
  const out: ExternalTrip[] = [];
  if (byPort.length > 0) {
    const origins = collectProducerOriginsByZone(state);
    appendOutboundPortTrips({ state, network, origins, borderPortTiles, config }, out);
  }
  if (transitFlows.length > 0) {
    appendHighwayTransitTrips(state, network, borderPortTiles, config, out);
  }
  return out;
}
