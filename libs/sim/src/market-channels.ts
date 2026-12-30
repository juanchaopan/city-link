/** 城市的对外货运和航空通道，以及有空心星的楼先缺哪一种通道。 */

import type { SyncBuilding } from '@city-link/protocol';
import { getCategoryMarketKey, isMallCategory, isOfficeCategory } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { clampInt } from './fixed-math';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';

/** 建筑空心星对应的首缺外部通道建议。 */
export type MissingChannelKind =
  'riverPort' | 'rail' | 'airport' | 'internationalAirport' | 'neighbor' | null;

/** 城市当前已连通并生效的对外货运/航空通道可用性。 */
export interface CityChannelAvailability {
  readonly hasRiverPort: boolean;
  readonly hasRail: boolean;
  readonly hasDomesticAirport: boolean;
  readonly hasIntlAirport: boolean;
  readonly hasIntlPort: boolean;
}

const RIVER_PORT_SUBTYPES = new Set(['riverPort', 'river_port']);
const RAIL_FREIGHT_SUBTYPES = new Set(['railFreightStation', 'rail_freight_station']);
const DOMESTIC_AIRPORT_SUBTYPES = new Set(['domesticAirport', 'domestic_airport']);
const INTL_AIRPORT_SUBTYPES = new Set(['internationalAirport', 'international_airport']);
const INTL_PORT_SUBTYPES = new Set(['internationalPort', 'international_port']);

function recordTransportFacilityChannel(
  sub: string,
  level: number,
  ch: {
    hasRiverPort: boolean;
    hasRail: boolean;
    hasDomesticAirport: boolean;
    hasIntlAirport: boolean;
    hasIntlPort: boolean;
  },
): void {
  if (RIVER_PORT_SUBTYPES.has(sub)) ch.hasRiverPort = true;
  if (RAIL_FREIGHT_SUBTYPES.has(sub)) ch.hasRail = true;
  if (DOMESTIC_AIRPORT_SUBTYPES.has(sub) || sub === 'airport') ch.hasDomesticAirport = true;
  if (INTL_AIRPORT_SUBTYPES.has(sub) || (sub === 'airport' && level >= 2)) {
    ch.hasIntlAirport = true;
    ch.hasDomesticAirport = true;
  }
  if (INTL_PORT_SUBTYPES.has(sub)) ch.hasIntlPort = true;
}

/** 扫描城市已生效的铁路、河港与机场设施，返回对外通道可用性汇总。 */
export function detectCityChannels(state: CitySimState): CityChannelAvailability {
  const ch = {
    hasRiverPort: false,
    hasRail: state.rails.size > 0,
    hasDomesticAirport: false,
    hasIntlAirport: false,
    hasIntlPort: false,
  };
  for (const fac of state.facilities.values()) {
    if (fac.kind === 'transport_facility' && isObjectOperational(fac.status)) {
      recordTransportFacilityChannel(fac.subtype, fac.level, ch);
    }
  }
  return ch;
}

const DOMESTIC_AIRPORT_MARKET_KEYS: ReadonlySet<MarketCommodityKey> = new Set([
  'highTech',
  'consumerGood',
  'officeService',
]);

function missingChannelForStar3(b: SyncBuilding, ch: CityChannelAvailability): MissingChannelKind {
  const marketKey = getCategoryMarketKey(b.category);
  if (marketKey !== null && DOMESTIC_AIRPORT_MARKET_KEYS.has(marketKey)) {
    return ch.hasDomesticAirport ? 'neighbor' : 'airport';
  }
  return ch.hasIntlAirport ? 'neighbor' : 'internationalAirport';
}

function missingChannelForStar4(b: SyncBuilding, ch: CityChannelAvailability): MissingChannelKind {
  if (isOfficeCategory(b.category)) {
    return ch.hasIntlAirport ? 'neighbor' : 'internationalAirport';
  }
  return ch.hasIntlAirport || ch.hasIntlPort ? 'neighbor' : 'internationalAirport';
}

export function resolveMissingChannelWithFlags(
  b: SyncBuilding,
  solidStars: number,
  ch: CityChannelAvailability,
): MissingChannelKind {
  if (solidStars >= b.stars || b.type === 'residential' || isMallCategory(b.category)) return null;
  const targetStar = clampInt(solidStars + 1, 2, 4);
  if (targetStar === 4) return missingChannelForStar4(b, ch);
  if (!ch.hasRiverPort) return 'riverPort';
  if (!ch.hasRail) return 'rail';
  if (targetStar === 3) return missingChannelForStar3(b, ch);
  return 'neighbor';
}

/** 判定单栋有空心星的建筑按“码头 → 铁路 → 飞机”顺序的首缺外部通道建议。 */
export function getBuildingMissingChannel(
  state: CitySimState,
  building: SyncBuilding,
  solidStars: number,
  channels?: CityChannelAvailability,
): MissingChannelKind {
  return resolveMissingChannelWithFlags(
    building,
    solidStars,
    channels ?? detectCityChannels(state),
  );
}
