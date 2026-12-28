import type { BorderPortKind } from '@city-link/protocol';
import {
  aggregateNationalDemand,
  BALANCE_CONFIG_V1,
  BPS_SCALE,
  computeDefaultForeignMarket,
  settleRegionTrade,
  type NationalTargetRegionInfo,
  type RegionNationalSummaryInput,
  type RegionSettlementResult,
  type SettlementBorderPairInput,
  type SettlementCityInput,
  type SettlementHubFacility,
  type SettlementHubSubtype,
  type SettlementRewardAttraction,
  type SettlementRiverSlotEntry,
  type SettlementThroughRoute,
} from '@city-link/sim';
import { DAY_MS } from '../../shared';
import type {
  ForeignMarketDoc,
  NationalDemandDoc,
  RegionResultCityEntry,
  RegionResultDoc,
  RegionResultInputs,
  TradeRepository,
} from '../repository/trade-repository';

const MS_PER_GAME_HOUR = BALANCE_CONFIG_V1.time.calendar.secPerGameHour * 1_000;
const GAME_HOURS_PER_DAY = BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay;
const HALF_GAME_DAY_HOURS = Math.floor(GAME_HOURS_PER_DAY / 2);
const MS_PER_GAME_DAY = MS_PER_GAME_HOUR * GAME_HOURS_PER_DAY;
const DEFAULT_MAX_REGIONS_PER_TICK = 32;
const DEFAULT_MAX_COUNTRIES_PER_AGGREGATION = 20;
const REGION_RESULT_RETENTION_DAYS = 3;
const DEFAULT_DELETE_BATCH_LIMIT = 100;

/** 结算模块读取世界数据所需的最小只读/租约端口（由 app.ts 注入 WorldService）。 */
export interface SettlementCountryRecord {
  id: string;
  seq: number;
  name: string;
  seed: number;
  clock_origin: number;
}

export interface SettlementRegionRecord {
  id: string;
  country_id: string;
  seq: number;
  layout_region_id: number;
  name: string;
  settle_offset: number;
  next_settle_at: number;
  state: 'generating' | 'open' | 'full';
}

export interface SettlementSlotRecord {
  id: string;
  region_id: string;
  layout_slot_id: number;
  city_id: string | null;
}

export interface SettlementRiverNetworkRecord {
  country_id: string;
  slot_entries: readonly {
    slotId: number;
    regionId: number;
    entries: readonly { neighborId: number }[];
  }[];
}

export interface TradeSettlementWorldPort {
  listCountries(): Promise<SettlementCountryRecord[]>;
  findCountryById(countryId: string): Promise<SettlementCountryRecord | null>;
  listDueSettlementRegions(nowMs: number, limit: number): Promise<SettlementRegionRecord[]>;
  claimRegionSettlementLease(
    regionId: string,
    expectedNextSettleAt: number,
    nextSettleAt: number,
  ): Promise<boolean>;
  listRegionsByCountry(countryId: string): Promise<SettlementRegionRecord[]>;
  listSlotsByCountry(countryId: string): Promise<SettlementSlotRecord[]>;
  findRiverNetworkByCountry(countryId: string): Promise<SettlementRiverNetworkRecord | null>;
}

/** 结算模块读写城市摘要、边界接口与过路费信箱的最小端口（由 app.ts 注入 CityService）。 */
export interface SettlementCitySummaryRecord {
  city_id: string;
  region_id: string;
  slot_id?: string;
  sync_seq: number;
  population: number;
  tax_per_game_day: number;
  online_until: number;
  ended: boolean;
  unmet_demand?: Record<string, number>;
  export_supply?: Record<string, number>;
  verified_supply?: Record<string, number>;
  through_routes?: SettlementThroughRoute[];
  connected_port_keys?: string[];
  docks?: number;
  hub_facilities?: SettlementHubFacility[];
  facilities?: Record<string, number>;
  reward_attraction?: number;
  reward_attraction_detail?: SettlementRewardAttraction;
  has_logistics_park?: boolean;
  has_valid_passenger_station?: boolean;
  mall_cap_2plus?: number;
}

export interface SettlementBorderPairRecord {
  id: string;
  slot_a: string;
  slot_b: string;
  region_a?: string;
  region_b?: string;
  city_a: string | null;
  city_b: string | null;
  gateway_id?: string | null;
  ports: {
    highway?: {
      side_a: { matched?: boolean };
      side_b: { matched?: boolean };
    };
    rail?: {
      side_a: { matched?: boolean };
      side_b: { matched?: boolean };
    };
  };
}

export interface TradeSettlementCityPort {
  listCitySummariesByRegion(regionId: string): Promise<SettlementCitySummaryRecord[]>;
  listBorderPairsByRegion(regionId: string): Promise<SettlementBorderPairRecord[]>;
  incrementCityTollPending(cityId: string, deltaAmount: number, gameDate: number): Promise<void>;
  countActiveCitiesWithForeignGateway(regionIds: readonly string[]): Promise<number>;
}

export interface TradeSettlementDeps {
  repository: TradeRepository;
  world?: TradeSettlementWorldPort;
  city?: TradeSettlementCityPort;
  now: () => number;
}

export interface RunDueRegionSettlementsInput {
  nowMs: number;
  budgetDeadlineMs: number;
  settlementEnabled: boolean;
  settlementCycleSec: number;
  maxRegionsPerTick?: number;
}

export interface RunDueRegionSettlementsOutcome {
  settledRegions: number;
  skippedRegions: number;
  copiedRegions: number;
}

export interface RunNationalAggregationInput {
  nowMs: number;
  budgetDeadlineMs: number;
  maxCountriesPerTick?: number;
}

export interface RunNationalAggregationOutcome {
  aggregatedCountries: number;
}

export interface DailyMaintenanceCursor {
  phase: 'foreign_market' | 'cleanup';
  countrySeqAfter?: number;
}

export interface RunDailyMaintenanceTradeInput {
  nowMs: number;
  budgetDeadlineMs?: number;
  cursor?: DailyMaintenanceCursor;
  deleteBatchLimit?: number;
}

export interface RunDailyMaintenanceTradeOutcome {
  completed: boolean;
  updatedCountries: number;
  deletedRegionResults: number;
  nextCursor?: DailyMaintenanceCursor;
}

interface CountrySettlementCache {
  readonly country: SettlementCountryRecord;
  readonly regionNameById: ReadonlyMap<string, string>;
  readonly slotIdByCityId: ReadonlyMap<string, string>;
  readonly riverSlotEntries: readonly SettlementRiverSlotEntry[];
  readonly latestNationalDemand: NationalDemandDoc | null;
  readonly foreignMarketCaps: Readonly<Record<string, number>>;
  readonly foreignNames: readonly string[];
  readonly foreignMarketUpdatedAt: number;
}

function computeNextLeaseSettleAt(
  expectedNextSettleAt: number,
  nowMs: number,
  cycleSec: number,
): number {
  const cycleMs = Math.max(60, Math.trunc(cycleSec)) * 1_000;
  const next = expectedNextSettleAt + cycleMs;
  if (next > nowMs) return next;
  const extraCycles = Math.floor((nowMs - expectedNextSettleAt) / cycleMs) + 1;
  return expectedNextSettleAt + extraCycles * cycleMs;
}

function computeSettlementGameDate(
  clockOrigin: number,
  settleOffsetSec: number,
  nowMs: number,
): number {
  const shifted = nowMs - clockOrigin - Math.max(0, Math.trunc(settleOffsetSec)) * 1_000;
  return Math.max(1, Math.floor(shifted / MS_PER_GAME_DAY));
}

function buildRiverSlotEntries(
  countryId: string,
  riverNetwork: SettlementRiverNetworkRecord | null,
  slots: readonly SettlementSlotRecord[],
  regions: readonly SettlementRegionRecord[],
): SettlementRiverSlotEntry[] {
  if (!riverNetwork) return [];
  const slotByLayout = new Map(slots.map((s) => [s.layout_slot_id, s]));
  const regionByLayout = new Map(regions.map((r) => [r.layout_region_id, r]));
  const resolveSlotId = (layoutId: number): string =>
    slotByLayout.get(layoutId)?.id ?? `${countryId}_layout_${String(layoutId)}`;
  const resolveRegionId = (layoutSlotId: number, layoutRegionId: number): string =>
    slotByLayout.get(layoutSlotId)?.region_id ??
    regionByLayout.get(layoutRegionId)?.id ??
    `${countryId}_layout_region_${String(layoutRegionId)}`;

  return riverNetwork.slot_entries.map((entry) => ({
    slotId: resolveSlotId(entry.slotId),
    regionId: resolveRegionId(entry.slotId, entry.regionId),
    neighbors: entry.entries.map((e) => resolveSlotId(e.neighborId)),
  }));
}

function resolveForeignMarketView(docs: readonly ForeignMarketDoc[]): {
  capsByCategory: Record<string, number>;
  foreignNames: readonly string[];
  updatedAt: number;
} {
  const fallback = computeDefaultForeignMarket(0);
  if (docs.length === 0) {
    return {
      capsByCategory: fallback.capsByCategory,
      foreignNames: fallback.foreignNames,
      updatedAt: 0,
    };
  }
  const capsByCategory: Record<string, number> = { ...fallback.capsByCategory };
  let updatedAt = 0;
  let foreignNames: readonly string[] = fallback.foreignNames;
  for (const doc of docs) {
    capsByCategory[doc.category] = Math.max(0, Math.trunc(doc.demand_cap));
    if (doc.updated_at > updatedAt) updatedAt = doc.updated_at;
    if (doc.foreign_names.length > 0) foreignNames = doc.foreign_names;
  }
  return { capsByCategory, foreignNames, updatedAt };
}

async function loadCountrySettlementCache(
  deps: { repository: TradeRepository; world: TradeSettlementWorldPort },
  countryId: string,
  cache: Map<string, CountrySettlementCache | null>,
): Promise<CountrySettlementCache | null> {
  if (cache.has(countryId)) return cache.get(countryId) ?? null;
  const [country, regions, slots, riverNetwork, latestNationalDemand, foreignMarkets] =
    await Promise.all([
      deps.world.findCountryById(countryId),
      deps.world.listRegionsByCountry(countryId),
      deps.world.listSlotsByCountry(countryId),
      deps.world.findRiverNetworkByCountry(countryId),
      deps.repository.findLatestNationalDemand(countryId),
      deps.repository.listForeignMarketsByCountry(countryId),
    ]);
  if (!country) {
    cache.set(countryId, null);
    return null;
  }
  const regionNameById = new Map(regions.map((r) => [r.id, r.name]));
  const slotIdByCityId = new Map<string, string>();
  for (const s of slots) {
    if (s.city_id) slotIdByCityId.set(s.city_id, s.id);
  }
  const foreignView = resolveForeignMarketView(foreignMarkets);
  const entry: CountrySettlementCache = {
    country,
    regionNameById,
    slotIdByCityId,
    riverSlotEntries: buildRiverSlotEntries(countryId, riverNetwork, slots, regions),
    latestNationalDemand,
    foreignMarketCaps: foreignView.capsByCategory,
    foreignNames: foreignView.foreignNames,
    foreignMarketUpdatedAt: foreignView.updatedAt,
  };
  cache.set(countryId, entry);
  return entry;
}

function sameCityInputSig(
  a: RegionResultInputs['cities'][number] | undefined,
  b: RegionResultInputs['cities'][number] | undefined,
): boolean {
  if (!a || !b) return false;
  return a.city_id === b.city_id && a.sync_seq === b.sync_seq && a.in_market === b.in_market;
}

function areRegionResultInputsEqual(
  prev: RegionResultInputs | undefined,
  next: RegionResultInputs,
): boolean {
  if (!prev) return false;
  if (
    prev.national_demand_game_date !== next.national_demand_game_date ||
    prev.foreign_market_updated_at !== next.foreign_market_updated_at ||
    prev.cities.length !== next.cities.length
  ) {
    return false;
  }
  return prev.cities.every((city, i) => sameCityInputSig(city, next.cities[i]));
}

const HUB_SUBTYPES_ORDERED: readonly SettlementHubSubtype[] = [
  'riverPort',
  'domesticAirport',
  'internationalAirport',
  'internationalPort',
];

function resolveHubFacilities(summary: SettlementCitySummaryRecord): SettlementHubFacility[] {
  if (summary.hub_facilities) return [...summary.hub_facilities];
  const synthesized: SettlementHubFacility[] = [];
  const counts = summary.facilities ?? {};
  let nextId = 1;
  for (const subtype of HUB_SUBTYPES_ORDERED) {
    if ((counts[subtype] ?? 0) > 0) {
      synthesized.push({ facilityId: nextId, subtype });
      nextId += 1;
    }
  }
  if (synthesized.every((f) => f.subtype !== 'riverPort') && (summary.docks ?? 0) > 0) {
    synthesized.push({ facilityId: nextId, subtype: 'riverPort' });
  }
  return synthesized;
}

function buildRewardAttraction(summary: SettlementCitySummaryRecord): SettlementRewardAttraction {
  return (
    summary.reward_attraction_detail ?? {
      shortAttraction: summary.reward_attraction ?? 0,
      longAttraction: 0,
      shortPerNeighbor: 0,
      shopperMultiplierBps: BPS_SCALE,
    }
  );
}

function toSettlementCityInput(
  summary: SettlementCitySummaryRecord,
  inMarket: boolean,
  slotIdByCityId: ReadonlyMap<string, string>,
): SettlementCityInput {
  const facilities = resolveHubFacilities(summary);
  const docks = facilities.filter((f) => f.subtype === 'riverPort').map((f) => f.facilityId);
  return {
    cityId: summary.city_id,
    slotId: summary.slot_id ?? slotIdByCityId.get(summary.city_id) ?? summary.city_id,
    syncSeq: summary.sync_seq,
    inMarket,
    population: summary.population,
    taxPerGameDay: summary.tax_per_game_day,
    exportSupply: summary.export_supply ?? {},
    verifiedSupply: summary.verified_supply ?? {},
    unmetDemand: summary.unmet_demand ?? {},
    throughRoutes: summary.through_routes ?? [],
    connectedPortKeys: summary.connected_port_keys ?? [],
    docks,
    facilities,
    rewardAttraction: buildRewardAttraction(summary),
    hasLogisticsPark: Boolean(summary.has_logistics_park),
    hasValidPassengerStation: Boolean(summary.has_valid_passenger_station),
    mallCap2Plus: summary.mall_cap_2plus ?? 0,
  };
}

function resolveRegionFromSlotId(slotId: string): string {
  const lastUnderscore = slotId.lastIndexOf('_');
  return lastUnderscore > 0 ? slotId.slice(0, lastUnderscore) : '';
}

function mapInternalBorderPair(
  pair: SettlementBorderPairRecord,
  kind: BorderPortKind,
  activeCityIds: ReadonlySet<string>,
): SettlementBorderPairInput | null {
  if (!pair.city_a || !pair.city_b) return null;
  if (!activeCityIds.has(pair.city_a) || !activeCityIds.has(pair.city_b)) return null;
  return {
    pairId: pair.id,
    kind,
    cityAId: pair.city_a,
    cityBId: pair.city_b,
    isGateway: false,
  };
}

function mapGatewayBorderPair(params: {
  pair: SettlementBorderPairRecord;
  kind: BorderPortKind;
  regionId: string;
  regionA: string;
  regionB: string;
  activeCityIds: ReadonlySet<string>;
  regionNameById: ReadonlyMap<string, string>;
}): SettlementBorderPairInput | null {
  const { pair, kind, regionId, regionA, regionB, activeCityIds, regionNameById } = params;
  const localIsA = regionA === regionId;
  const localCityId = localIsA ? pair.city_a : pair.city_b;
  const targetRegionId = localIsA ? regionB : regionA;
  if (!localCityId || !activeCityIds.has(localCityId)) return null;
  return {
    pairId: pair.id,
    kind,
    cityAId: localCityId,
    cityBId: null,
    isGateway: true,
    targetRegionId,
    targetRegionName: regionNameById.get(targetRegionId) ?? targetRegionId,
  };
}

function mapSingleBorderPairKind(params: {
  pair: SettlementBorderPairRecord;
  kind: BorderPortKind;
  regionId: string;
  activeCityIds: ReadonlySet<string>;
  regionNameById: ReadonlyMap<string, string>;
}): SettlementBorderPairInput | null {
  const { pair, kind, regionId, activeCityIds, regionNameById } = params;
  const port = pair.ports[kind];
  if (!port?.side_a.matched || !port.side_b.matched) return null;

  const regionA = pair.region_a ?? resolveRegionFromSlotId(pair.slot_a);
  const regionB = pair.region_b ?? resolveRegionFromSlotId(pair.slot_b);
  const isCrossRegion = Boolean(pair.gateway_id) || regionA !== regionB;
  if (!isCrossRegion) {
    return mapInternalBorderPair(pair, kind, activeCityIds);
  }
  return mapGatewayBorderPair({
    pair,
    kind,
    regionId,
    regionA,
    regionB,
    activeCityIds,
    regionNameById,
  });
}

function buildSettlementBorderPairs(
  borderPairs: readonly SettlementBorderPairRecord[],
  regionId: string,
  activeCityIds: ReadonlySet<string>,
  regionNameById: ReadonlyMap<string, string>,
): SettlementBorderPairInput[] {
  const out: SettlementBorderPairInput[] = [];
  for (const pair of borderPairs) {
    for (const kind of ['highway', 'rail'] as const) {
      const mapped = mapSingleBorderPairKind({
        pair,
        kind,
        regionId,
        activeCityIds,
        regionNameById,
      });
      if (mapped) out.push(mapped);
    }
  }
  return out;
}

function buildNationalTargetRegions(
  regionId: string,
  countryCtx: CountrySettlementCache,
): NationalTargetRegionInfo[] {
  const demandByRegion = countryCtx.latestNationalDemand?.region_leftover_demand;
  if (!demandByRegion) return [];
  const targets: NationalTargetRegionInfo[] = [];
  for (const [otherRegionId, leftoverDemand] of Object.entries(demandByRegion)) {
    if (otherRegionId === regionId) continue;
    targets.push({
      regionId: otherRegionId,
      regionName: countryCtx.regionNameById.get(otherRegionId) ?? otherRegionId,
      leftoverDemand,
    });
  }
  return targets;
}

function toRegionResultDoc(params: {
  result: RegionSettlementResult;
  countryId: string;
  inputs: RegionResultInputs;
  nowMs: number;
}): RegionResultDoc {
  const { result, countryId, inputs, nowMs } = params;
  const perCity: Record<string, RegionResultCityEntry> = {};
  for (const [cityId, entry] of Object.entries(result.perCity)) {
    perCity[cityId] = {
      sale_rates: entry.saleRates,
      tier_sale_rates: entry.tierSaleRates,
      by_port: entry.byPort,
      transit_flows: entry.transitFlows,
      main_destinations: entry.mainDestinations,
      total_toll: entry.totalToll,
      visitors_short: entry.visitorsShort,
      visitors_long: entry.visitorsLong,
      shoppers: entry.shoppers,
    };
  }
  return {
    id: `${result.regionId}_${String(result.gameDate)}`,
    region_id: result.regionId,
    country_id: countryId,
    game_date: result.gameDate,
    inputs,
    per_city: perCity,
    tier_average: result.tierAverage,
    links: result.links,
    leftover_demand: result.leftoverDemand,
    leftover_supply: result.leftoverSupply,
    foreign_leftover_supply: result.foreignLeftoverSupply,
    created_at: nowMs,
  };
}

function logSettlementWarning(event: string, fields: Record<string, unknown>, err: unknown): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event,
      ...fields,
      message: err instanceof Error ? err.message : String(err),
    }),
  );
}

async function retrySingleTollDistribution(
  cityPort: TradeSettlementCityPort,
  entry: { cityId: string; toll: number },
  gameDate: number,
): Promise<void> {
  try {
    await cityPort.incrementCityTollPending(entry.cityId, entry.toll, gameDate);
  } catch (retryError) {
    logSettlementWarning(
      'toll_distribution_failed',
      { cityId: entry.cityId, gameDate, toll: entry.toll },
      retryError,
    );
  }
}

async function distributeTollsForRegion(
  cityPort: TradeSettlementCityPort,
  perCity: Readonly<Record<string, RegionResultCityEntry>>,
  inMarketCityIds: ReadonlySet<string>,
  gameDate: number,
): Promise<void> {
  const entries: { cityId: string; toll: number }[] = [];
  for (const [cityId, entry] of Object.entries(perCity)) {
    const toll = entry.total_toll ?? 0;
    if (toll > 0 && inMarketCityIds.has(cityId)) {
      entries.push({ cityId, toll });
    }
  }
  if (entries.length === 0) return;

  const settled = await Promise.allSettled(
    entries.map((entry) => cityPort.incrementCityTollPending(entry.cityId, entry.toll, gameDate)),
  );
  const failed = entries.filter((_, idx) => settled[idx]?.status === 'rejected');
  if (failed.length > 0) {
    await Promise.all(
      failed.map((entry) => retrySingleTollDistribution(cityPort, entry, gameDate)),
    );
  }
}

function buildCopiedRegionResultDoc(params: {
  prevResult: RegionResultDoc;
  region: SettlementRegionRecord;
  gameDate: number;
  inputs: RegionResultInputs;
  nowMs: number;
}): RegionResultDoc {
  const { prevResult, region, gameDate, inputs, nowMs } = params;
  return {
    id: `${region.id}_${String(gameDate)}`,
    region_id: region.id,
    country_id: region.country_id,
    game_date: gameDate,
    inputs,
    per_city: structuredClone(prevResult.per_city),
    ...(prevResult.tier_average ? { tier_average: structuredClone(prevResult.tier_average) } : {}),
    ...(prevResult.links ? { links: structuredClone(prevResult.links) } : {}),
    ...(prevResult.leftover_demand ? { leftover_demand: { ...prevResult.leftover_demand } } : {}),
    ...(prevResult.leftover_supply ? { leftover_supply: { ...prevResult.leftover_supply } } : {}),
    ...(prevResult.foreign_leftover_supply
      ? { foreign_leftover_supply: { ...prevResult.foreign_leftover_supply } }
      : {}),
    created_at: nowMs,
  };
}

function buildRegionInputsSig(
  activeSummaries: readonly SettlementCitySummaryRecord[],
  inMarketCityIds: ReadonlySet<string>,
  countryCtx: CountrySettlementCache,
): RegionResultInputs {
  return {
    cities: activeSummaries
      .map((s) => ({
        city_id: s.city_id,
        sync_seq: s.sync_seq,
        in_market: inMarketCityIds.has(s.city_id),
      }))
      .sort((a, b) => a.city_id.localeCompare(b.city_id)),
    national_demand_game_date: countryCtx.latestNationalDemand?.game_date ?? 0,
    foreign_market_updated_at: countryCtx.foreignMarketUpdatedAt,
  };
}

async function runFreshRegionSettlement(params: {
  deps: { repository: TradeRepository; city: TradeSettlementCityPort };
  region: SettlementRegionRecord;
  countryCtx: CountrySettlementCache;
  activeSummaries: readonly SettlementCitySummaryRecord[];
  borderPairs: readonly SettlementBorderPairRecord[];
  inMarketCityIds: ReadonlySet<string>;
  inputs: RegionResultInputs;
  gameDate: number;
  nowMs: number;
}): Promise<'settled' | 'skipped'> {
  const {
    deps,
    region,
    countryCtx,
    activeSummaries,
    borderPairs,
    inMarketCityIds,
    inputs,
    gameDate,
    nowMs,
  } = params;
  const activeCityIds = new Set(activeSummaries.map((s) => s.city_id));
  const natShare = countryCtx.latestNationalDemand?.by_region[region.id]?.national ?? {};
  const forShare = countryCtx.latestNationalDemand?.by_region[region.id]?.foreign;
  const result = settleRegionTrade({
    regionId: region.id,
    regionName: region.name,
    regionSeq: region.seq,
    countrySeed: countryCtx.country.seed,
    gameDate,
    cities: activeSummaries.map((s) =>
      toSettlementCityInput(s, inMarketCityIds.has(s.city_id), countryCtx.slotIdByCityId),
    ),
    borderPairs: buildSettlementBorderPairs(
      borderPairs,
      region.id,
      activeCityIds,
      countryCtx.regionNameById,
    ),
    riverSlotEntries: countryCtx.riverSlotEntries,
    nationalDemandShare: natShare,
    ...(forShare ? { foreignDemandShare: forShare } : {}),
    foreignMarketCaps: countryCtx.foreignMarketCaps,
    foreignNames: countryCtx.foreignNames,
    nationalTargetRegions: buildNationalTargetRegions(region.id, countryCtx),
  });
  if (result.skipped) return 'skipped';

  const doc = toRegionResultDoc({ result, countryId: region.country_id, inputs, nowMs });
  await deps.repository.saveRegionResult(doc);
  await distributeTollsForRegion(deps.city, doc.per_city, inMarketCityIds, gameDate);
  return 'settled';
}

async function settleSingleClaimedRegion(params: {
  deps: { repository: TradeRepository; city: TradeSettlementCityPort };
  region: SettlementRegionRecord;
  countryCtx: CountrySettlementCache;
  nowMs: number;
}): Promise<'settled' | 'copied' | 'skipped'> {
  const { deps, region, countryCtx, nowMs } = params;
  const gameDate = computeSettlementGameDate(
    countryCtx.country.clock_origin,
    region.settle_offset,
    nowMs,
  );
  const [summaries, borderPairs, prevResult] = await Promise.all([
    deps.city.listCitySummariesByRegion(region.id),
    deps.city.listBorderPairsByRegion(region.id),
    deps.repository.findLatestRegionResult(region.id),
  ]);
  if (prevResult !== null && prevResult.game_date >= gameDate) {
    return 'skipped';
  }
  const activeSummaries = summaries.filter((s) => !s.ended);
  const inMarketCityIds = new Set(
    activeSummaries.filter((s) => s.online_until > nowMs).map((s) => s.city_id),
  );
  if (inMarketCityIds.size === 0) return 'skipped';

  const inputs = buildRegionInputsSig(activeSummaries, inMarketCityIds, countryCtx);
  const canReusePrev =
    prevResult !== null &&
    prevResult.game_date !== gameDate &&
    areRegionResultInputsEqual(prevResult.inputs, inputs);
  if (canReusePrev) {
    const copiedDoc = buildCopiedRegionResultDoc({ prevResult, region, gameDate, inputs, nowMs });
    await deps.repository.saveRegionResult(copiedDoc);
    await distributeTollsForRegion(deps.city, copiedDoc.per_city, inMarketCityIds, gameDate);
    return 'copied';
  }
  return runFreshRegionSettlement({
    deps,
    region,
    countryCtx,
    activeSummaries,
    borderPairs,
    inMarketCityIds,
    inputs,
    gameDate,
    nowMs,
  });
}

async function processSingleDueRegion(params: {
  deps: {
    repository: TradeRepository;
    world: TradeSettlementWorldPort;
    city: TradeSettlementCityPort;
  };
  region: SettlementRegionRecord;
  input: RunDueRegionSettlementsInput;
  countryCache: Map<string, CountrySettlementCache | null>;
  outcome: RunDueRegionSettlementsOutcome;
}): Promise<void> {
  const { deps, region, input, countryCache, outcome } = params;
  const nextSettleAt = computeNextLeaseSettleAt(
    region.next_settle_at,
    input.nowMs,
    input.settlementCycleSec,
  );
  const claimed = await deps.world.claimRegionSettlementLease(
    region.id,
    region.next_settle_at,
    nextSettleAt,
  );
  if (!claimed) return;

  const countryCtx = await loadCountrySettlementCache(
    { repository: deps.repository, world: deps.world },
    region.country_id,
    countryCache,
  );
  if (!countryCtx) {
    outcome.skippedRegions += 1;
    return;
  }
  const status = await settleSingleClaimedRegion({
    deps: { repository: deps.repository, city: deps.city },
    region,
    countryCtx,
    nowMs: input.nowMs,
  });
  if (status === 'skipped') {
    outcome.skippedRegions += 1;
    return;
  }
  outcome.settledRegions += 1;
  if (status === 'copied') outcome.copiedRegions += 1;
}

/** 扫描到期地区，抢占原子租约并按预算依次执行地区结算（同 inputs 跳过重算、全离线跳过）。 */
export async function runDueRegionSettlements(
  deps: TradeSettlementDeps,
  input: RunDueRegionSettlementsInput,
): Promise<RunDueRegionSettlementsOutcome> {
  const outcome: RunDueRegionSettlementsOutcome = {
    settledRegions: 0,
    skippedRegions: 0,
    copiedRegions: 0,
  };
  if (!input.settlementEnabled || !deps.world || !deps.city) return outcome;
  if (deps.now() >= input.budgetDeadlineMs) return outcome;

  const limit = Math.max(1, input.maxRegionsPerTick ?? DEFAULT_MAX_REGIONS_PER_TICK);
  const dueRegions = await deps.world.listDueSettlementRegions(input.nowMs, limit);
  if (dueRegions.length === 0) return outcome;

  const countryCache = new Map<string, CountrySettlementCache | null>();
  for (const region of dueRegions) {
    if (deps.now() >= input.budgetDeadlineMs) break;
    try {
      await processSingleDueRegion({
        deps: { repository: deps.repository, world: deps.world, city: deps.city },
        region,
        input,
        countryCache,
        outcome,
      });
    } catch (error) {
      logSettlementWarning(
        'region_settlement_failed',
        { regionId: region.id, countryId: region.country_id },
        error,
      );
    }
  }
  return outcome;
}

async function aggregateSingleCountryDay(params: {
  repository: TradeRepository;
  world: TradeSettlementWorldPort;
  country: SettlementCountryRecord;
  targetGameDate: number;
  nowMs: number;
}): Promise<boolean> {
  const { repository, world, country, targetGameDate, nowMs } = params;
  const docId = `${country.id}_${String(targetGameDate)}`;

  const regions = await world.listRegionsByCountry(country.id);
  const activeRegions = regions.filter((r) => r.state === 'open' || r.state === 'full');
  if (activeRegions.length === 0) return false;

  const [regionResults, foreignMarkets] = await Promise.all([
    repository.listRegionResultsByCountryGameDate(
      country.id,
      targetGameDate,
      activeRegions.map((r) => r.id),
    ),
    repository.listForeignMarketsByCountry(country.id),
  ]);
  const resultByRegion = new Map(regionResults.map((doc) => [doc.region_id, doc]));
  const foreignView = resolveForeignMarketView(foreignMarkets);

  const regionLeftoverDemand: Record<string, Record<string, number>> = {};
  const summaryInputs: RegionNationalSummaryInput[] = activeRegions.map((r) => {
    const res = resultByRegion.get(r.id);
    const leftoverDemand = res?.leftover_demand ?? {};
    regionLeftoverDemand[r.id] = { ...leftoverDemand };
    return {
      regionId: r.id,
      leftoverDemand,
      leftoverSupply: res?.leftover_supply ?? {},
      foreignLeftoverSupply: res?.foreign_leftover_supply,
    };
  });

  const byRegion = aggregateNationalDemand(summaryInputs, foreignView.capsByCategory);
  await repository.saveNationalDemand({
    id: docId,
    country_id: country.id,
    game_date: targetGameDate,
    by_region: byRegion,
    region_leftover_demand: regionLeftoverDemand,
    created_at: nowMs,
  });
  return true;
}

interface PendingNationalCountry {
  country: SettlementCountryRecord;
  targetGameDate: number;
  docId: string;
}

function collectEligibleNationalCandidates(
  countries: readonly SettlementCountryRecord[],
  nowMs: number,
): PendingNationalCountry[] {
  const candidates: PendingNationalCountry[] = [];
  for (const country of countries) {
    const countryGameHours = Math.floor((nowMs - country.clock_origin) / MS_PER_GAME_HOUR);
    const targetGameDate = Math.floor(
      (countryGameHours - HALF_GAME_DAY_HOURS) / GAME_HOURS_PER_DAY,
    );
    if (targetGameDate >= 1) {
      candidates.push({
        country,
        targetGameDate,
        docId: `${country.id}_${String(targetGameDate)}`,
      });
    }
  }
  return candidates;
}

/**
 * 国家需求汇总：先按国家批量过滤已汇总记录（每次 DB 读最多跳过 100 国），
 * 仅对真正待汇总的国家按预算执行汇总并隔离单国异常。
 */
export async function runNationalAggregation(
  deps: TradeSettlementDeps,
  input: RunNationalAggregationInput,
): Promise<RunNationalAggregationOutcome> {
  if (!deps.world || deps.now() >= input.budgetDeadlineMs) {
    return { aggregatedCountries: 0 };
  }
  const countries = await deps.world.listCountries();
  const candidates = collectEligibleNationalCandidates(countries, input.nowMs);
  if (candidates.length === 0) return { aggregatedCountries: 0 };

  const existingIds = await deps.repository.listExistingNationalDemandIds(
    candidates.map((item) => item.docId),
  );
  const pending = candidates.filter((item) => !existingIds.has(item.docId));
  const maxCountries = Math.max(
    1,
    Math.trunc(input.maxCountriesPerTick ?? DEFAULT_MAX_COUNTRIES_PER_AGGREGATION),
  );
  let aggregatedCountries = 0;
  let processedCountries = 0;

  for (const item of pending) {
    if (processedCountries >= maxCountries || deps.now() >= input.budgetDeadlineMs) break;
    processedCountries += 1;
    try {
      const wrote = await aggregateSingleCountryDay({
        repository: deps.repository,
        world: deps.world,
        country: item.country,
        targetGameDate: item.targetGameDate,
        nowMs: input.nowMs,
      });
      if (wrote) aggregatedCountries += 1;
    } catch (error) {
      logSettlementWarning(
        'national_aggregation_failed',
        { countryId: item.country.id, gameDate: item.targetGameDate },
        error,
      );
    }
  }
  return { aggregatedCountries };
}

async function refreshSingleCountryForeignMarket(params: {
  repository: TradeRepository;
  world: TradeSettlementWorldPort;
  city: TradeSettlementCityPort;
  country: SettlementCountryRecord;
  nowMs: number;
}): Promise<void> {
  const { repository, world, city, country, nowMs } = params;
  const regions = await world.listRegionsByCountry(country.id);
  const activeRegionIds = regions
    .filter((r) => r.state === 'open' || r.state === 'full')
    .map((r) => r.id);
  const citiesWithGateway = await city.countActiveCitiesWithForeignGateway(activeRegionIds);
  const defaults = computeDefaultForeignMarket(citiesWithGateway);
  const docs: ForeignMarketDoc[] = defaults.categories.map((item) => ({
    id: `${country.id}_${item.category}`,
    country_id: country.id,
    category: item.category,
    demand_cap: item.demandCap,
    cities_with_gateway: defaults.citiesWithGateway,
    price_factor_airport: item.priceFactorAirportBps,
    price_factor_port: item.priceFactorPortBps,
    foreign_names: [...defaults.foreignNames],
    updated_at: nowMs,
  }));
  await repository.upsertForeignMarkets(docs);
}

async function runDailyForeignMarketStage(params: {
  deps: TradeSettlementDeps;
  nowMs: number;
  budgetDeadlineMs: number;
  countrySeqAfter: number;
}): Promise<{ completed: boolean; updatedCountries: number; lastCountrySeq: number }> {
  const { deps, nowMs, budgetDeadlineMs } = params;
  let lastCountrySeq = params.countrySeqAfter;
  if (!deps.world || !deps.city) {
    return { completed: true, updatedCountries: 0, lastCountrySeq };
  }
  const countries = (await deps.world.listCountries())
    .filter((c) => c.seq > lastCountrySeq)
    .sort((a, b) => a.seq - b.seq);
  let updatedCountries = 0;

  for (const country of countries) {
    if (deps.now() >= budgetDeadlineMs) {
      return { completed: false, updatedCountries, lastCountrySeq };
    }
    try {
      await refreshSingleCountryForeignMarket({
        repository: deps.repository,
        world: deps.world,
        city: deps.city,
        country,
        nowMs,
      });
      updatedCountries += 1;
    } catch (error) {
      logSettlementWarning('daily_maintenance_country_failed', { countryId: country.id }, error);
    }
    lastCountrySeq = country.seq;
  }
  return { completed: true, updatedCountries, lastCountrySeq };
}

async function runDailyCleanupStage(params: {
  deps: TradeSettlementDeps;
  beforeMs: number;
  budgetDeadlineMs: number;
  deleteBatchLimit: number;
}): Promise<{ completed: boolean; deletedRegionResults: number }> {
  const { deps, beforeMs, budgetDeadlineMs, deleteBatchLimit } = params;
  let deletedRegionResults = 0;

  while (deps.now() < budgetDeadlineMs) {
    const batch = await deps.repository.deleteExpiredRegionResults(beforeMs, deleteBatchLimit);
    deletedRegionResults += batch.deleted;
    if (!batch.hasMore || batch.deleted === 0) {
      return { completed: true, deletedRegionResults };
    }
  }
  return { completed: false, deletedRegionResults };
}

async function runForeignMarketStepIfNeeded(
  deps: TradeSettlementDeps,
  input: RunDailyMaintenanceTradeInput,
  budgetDeadlineMs: number,
): Promise<{
  updatedCountries: number;
  paused?: RunDailyMaintenanceTradeOutcome;
}> {
  if (input.cursor?.phase === 'cleanup') {
    return { updatedCountries: 0 };
  }
  const fm = await runDailyForeignMarketStage({
    deps,
    nowMs: input.nowMs,
    budgetDeadlineMs,
    countrySeqAfter: input.cursor?.countrySeqAfter ?? 0,
  });
  if (!fm.completed) {
    return {
      updatedCountries: fm.updatedCountries,
      paused: {
        completed: false,
        updatedCountries: fm.updatedCountries,
        deletedRegionResults: 0,
        nextCursor: { phase: 'foreign_market', countrySeqAfter: fm.lastCountrySeq },
      },
    };
  }
  if (deps.now() >= budgetDeadlineMs) {
    return {
      updatedCountries: fm.updatedCountries,
      paused: {
        completed: false,
        updatedCountries: fm.updatedCountries,
        deletedRegionResults: 0,
        nextCursor: { phase: 'cleanup' },
      },
    };
  }
  return { updatedCountries: fm.updatedCountries };
}

/** 每日贸易维护分段步骤：按预算逐国更新 `foreign_market`，再有界分批清理超 3 天过期 `region_result`。 */
export async function runDailyMaintenanceTrade(
  deps: TradeSettlementDeps,
  input: RunDailyMaintenanceTradeInput,
): Promise<RunDailyMaintenanceTradeOutcome> {
  const budgetDeadlineMs = input.budgetDeadlineMs ?? Number.POSITIVE_INFINITY;
  const deleteBatchLimit = Math.max(
    1,
    Math.trunc(input.deleteBatchLimit ?? DEFAULT_DELETE_BATCH_LIMIT),
  );
  const fmStep = await runForeignMarketStepIfNeeded(deps, input, budgetDeadlineMs);
  if (fmStep.paused) {
    return fmStep.paused;
  }

  const cleanup = await runDailyCleanupStage({
    deps,
    beforeMs: input.nowMs - REGION_RESULT_RETENTION_DAYS * DAY_MS,
    budgetDeadlineMs,
    deleteBatchLimit,
  });
  return cleanup.completed
    ? {
        completed: true,
        updatedCountries: fmStep.updatedCountries,
        deletedRegionResults: cleanup.deletedRegionResults,
      }
    : {
        completed: false,
        updatedCountries: fmStep.updatedCountries,
        deletedRegionResults: cleanup.deletedRegionResults,
        nextCursor: { phase: 'cleanup' },
      };
}
