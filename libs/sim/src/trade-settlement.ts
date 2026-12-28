/**
 * 地区/全国/外国三阶货运结算、过路费 10% 封顶、外地客人计算、国家需求汇总与外国市场兜底。
 *
 * 严格纯整数与万分比定点数运算，无浮点函数、无 Math.random、无 Date，供服务端 `tick` 与跨引擎金标准共用。
 */

import type {
  BorderPortKind,
  RegionResultPortKind,
  RegionResultPortMetric,
  RegionResultSummary,
  RegionResultTransitFlow,
  RegionResultTransitMode,
  TierSaleRateEntry,
} from '@city-link/protocol';
import { MAX_REGION_RESULT_PORTS, MAX_REGION_RESULT_TRANSIT_FLOWS } from '@city-link/protocol';
import { formatExportSupplyKey } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { MARKET_COMMODITY_KEYS } from './local-market';
import { apportionLargestRemainder } from './sim-helpers';
import { buildRegionalReachabilityMatrix, matchGeneralRegionalFlows } from './trade-flow-match';
import {
  createFreightRoutingContext,
  findBestExportPath,
  findBestRegionalPath,
  listDirectLandNeighborIds,
  listWaterwayConnectedPairs,
  partitionRegionalComponents,
} from './trade-routing';
import type {
  FreightRoutingContext,
  ResolvedFreightPath,
  RouteEndpointPort,
  RouteTransitHop,
  SettlementBorderPairInput,
  SettlementCityInput,
  SettlementRiverSlotEntry,
} from './trade-routing';

export type {
  ResolvedFreightPath,
  RouteEndpointPort,
  RouteTransitHop,
  SettlementBorderPairInput,
  SettlementCityInput,
  SettlementHubFacility,
  SettlementHubSubtype,
  SettlementRewardAttraction,
  SettlementRiverSlotEntry,
  SettlementThroughRoute,
} from './trade-routing';

const RATE_MILLI_SCALE = 1_000;

/** 全国其他地区剩余需求摘要（用于为全国销量选择 `mainDestinations` 目标地区名）。 */
export interface NationalTargetRegionInfo {
  readonly regionId: string;
  readonly regionName: string;
  readonly leftoverDemand: Readonly<Record<string, number>>;
}

/** 一次地区结算完整输入。 */
export interface RegionSettlementInput {
  readonly regionId: string;
  readonly regionName: string;
  readonly regionSeq: number;
  readonly countrySeed: number;
  readonly gameDate: number;
  readonly cities: readonly SettlementCityInput[];
  readonly borderPairs: readonly SettlementBorderPairInput[];
  readonly riverSlotEntries: readonly SettlementRiverSlotEntry[];
  readonly nationalDemandShare: Readonly<Record<string, number>>;
  readonly foreignDemandShare?: Readonly<Record<string, number>>;
  readonly foreignMarketCaps?: Readonly<Record<string, number>>;
  readonly foreignNames?: readonly string[];
  readonly nationalTargetRegions?: readonly NationalTargetRegionInfo[];
  readonly config?: BalanceConfig;
}

/** 单座 `inMarket` 城市的地区结算完整输出（在 `RegionResultSummary` 基础上附带 `totalToll`）。 */
export interface SettledCityResult extends RegionResultSummary {
  readonly totalToll: number;
}

/** 地区视图连线摘要（供 #40 地区地图画线）。 */
export interface RegionSettlementLinks {
  readonly borderPairs: readonly {
    readonly pairId: string;
    readonly kind: BorderPortKind;
    readonly cityAId: string;
    readonly cityBId: string;
  }[];
  readonly waterwayPairs: readonly (readonly [string, string])[];
}

/** 地区结算总输出。 */
export interface RegionSettlementResult {
  readonly skipped: boolean;
  readonly regionId: string;
  readonly gameDate: number;
  readonly perCity: Record<string, SettledCityResult>;
  readonly tierAverage: Record<string, TierSaleRateEntry>;
  readonly links: RegionSettlementLinks;
  readonly leftoverDemand: Record<string, number>;
  /** 本地区剩余能到合法全国出口节点的 3★+ 供应（按类别汇总，供次日国家汇总切份额）。 */
  readonly leftoverSupply: Record<string, number>;
  /** 本地区剩余能到合法海外出口节点的 4★ 供应（按类别汇总，供次日国家汇总切外国份额）。 */
  readonly foreignLeftoverSupply: Record<string, number>;
}

/** 国家需求汇总的单地区输入。 */
export interface RegionNationalSummaryInput {
  readonly regionId: string;
  readonly leftoverDemand: Readonly<Record<string, number>>;
  readonly leftoverSupply: Readonly<Record<string, number>>;
  readonly foreignLeftoverSupply?: Readonly<Record<string, number>>;
}

/** 国家需求汇总中每个地区分得的全国/外国市场份额。 */
export interface RegionDemandAllocation {
  readonly national: Record<string, number>;
  readonly foreign: Record<string, number>;
}

/** 外国市场单类兜底配置结果。 */
export interface ForeignMarketCategoryCap {
  readonly category: MarketCommodityKey;
  readonly demandCap: number;
  readonly priceFactorAirportBps: number;
  readonly priceFactorPortBps: number;
}

/** 外国市场默认兜底汇总。 */
export interface DefaultForeignMarketResult {
  readonly citiesWithGateway: number;
  readonly capsByCategory: Record<string, number>;
  readonly categories: readonly ForeignMarketCategoryCap[];
  readonly foreignNames: readonly string[];
}

interface MutablePortMetric {
  readonly portKey: string;
  readonly kind: RegionResultPortKind;
  readonly pairId?: string;
  readonly facilityId?: number;
  outboundUnits: number;
  inboundUnits: number;
  transitUnits: number;
  tollAmount: number;
}

interface MutableTransitFlow {
  readonly fromPortKey: string;
  readonly toPortKey: string;
  readonly mode: RegionResultTransitMode;
  cargoUnits: number;
  tollAmount: number;
}

interface MutableTierSaleAccum {
  readonly supply: number;
  regionalWeighted: number;
  nationalWeighted: number;
  foreignWeighted: number;
}

interface CitySettlementAccum {
  readonly city: SettlementCityInput;
  readonly tierSales: Map<string, MutableTierSaleAccum>;
  readonly ports: Map<string, MutablePortMetric>;
  readonly transitFlows: Map<string, MutableTransitFlow>;
  readonly destVolumeByCat: Map<
    MarketCommodityKey,
    { regional: number; national: number; foreign: number; natRegionName?: string }
  >;
  rawToll: number;
}

function getUnitCargoValue(
  category: MarketCommodityKey,
  star: number,
  config: BalanceConfig,
): number {
  if (category === 'officeService') return 0;
  const table = config.money.freight.unitCargoValue[category];
  return table[clampInt(star - 1, 0, 3)] ?? 0;
}

function computeTollAmount(
  units: number,
  category: MarketCommodityKey,
  star: number,
  tollRateBps: number,
  config: BalanceConfig,
): number {
  if (units <= 0 || tollRateBps <= 0) return 0;
  const unitVal = getUnitCargoValue(category, star, config);
  if (unitVal <= 0) return 0;
  const cargoVal = units * unitVal;
  return mulDivFloor(cargoVal, tollRateBps, BPS_SCALE);
}

function getOrCreatePortMetric(
  acc: CitySettlementAccum,
  port: {
    readonly portKey: string;
    readonly kind: RegionResultPortKind;
    readonly pairId?: string;
    readonly facilityId?: number;
  },
): MutablePortMetric {
  let metric = acc.ports.get(port.portKey);
  if (!metric) {
    metric = {
      portKey: port.portKey,
      kind: port.kind,
      ...(port.pairId ? { pairId: port.pairId } : {}),
      ...(port.facilityId !== undefined ? { facilityId: port.facilityId } : {}),
      outboundUnits: 0,
      inboundUnits: 0,
      transitUnits: 0,
      tollAmount: 0,
    };
    acc.ports.set(port.portKey, metric);
  }
  return metric;
}

function recordTransitHopForCity(
  acc: CitySettlementAccum,
  hop: RouteTransitHop,
  units: number,
  toll: number,
): void {
  const metric = getOrCreatePortMetric(acc, {
    portKey: hop.toPortKey,
    kind: hop.portKind,
    ...(hop.pairId ? { pairId: hop.pairId } : {}),
    ...(hop.facilityId !== undefined ? { facilityId: hop.facilityId } : {}),
  });
  metric.transitUnits += units;
  metric.tollAmount += toll;
  acc.rawToll += toll;
  if (!hop.recordTransitFlow) return;
  const flowKey = `${hop.mode}|${hop.fromPortKey}|${hop.toPortKey}`;
  let flow = acc.transitFlows.get(flowKey);
  if (!flow) {
    flow = {
      fromPortKey: hop.fromPortKey,
      toPortKey: hop.toPortKey,
      mode: hop.mode,
      cargoUnits: 0,
      tollAmount: 0,
    };
    acc.transitFlows.set(flowKey, flow);
  }
  flow.cargoUnits += units;
  flow.tollAmount += toll;
}

function recordEndpointVolume(
  accums: ReadonlyMap<string, CitySettlementAccum>,
  endpoint: RouteEndpointPort | undefined,
  units: number,
  dir: 'out' | 'in',
): void {
  if (!endpoint || units <= 0) return;
  const acc = accums.get(endpoint.cityId);
  if (!acc) return;
  const metric = getOrCreatePortMetric(acc, endpoint);
  if (dir === 'out') metric.outboundUnits += units;
  else metric.inboundUnits += units;
}

function recordPathShipment(
  accums: ReadonlyMap<string, CitySettlementAccum>,
  path: ResolvedFreightPath,
  cargo: {
    readonly sellerId: string;
    readonly category: MarketCommodityKey;
    readonly star: number;
    readonly units: number;
    readonly tier: 'regional' | 'national' | 'foreign';
  },
  config: BalanceConfig,
): void {
  if (cargo.units <= 0) return;
  recordEndpointVolume(accums, path.originPort, cargo.units, 'out');
  recordEndpointVolume(accums, path.destinationPort, cargo.units, 'in');

  for (const hop of path.hops) {
    const hopAcc = accums.get(hop.cityId);
    if (!hopAcc) continue;
    const toll = computeTollAmount(
      cargo.units,
      cargo.category,
      cargo.star,
      hop.tollRateBps,
      config,
    );
    recordTransitHopForCity(hopAcc, hop, cargo.units, toll);
  }

  const sellerAcc = accums.get(cargo.sellerId);
  if (!sellerAcc) return;
  const key = formatExportSupplyKey(cargo.category, cargo.star);
  const tierEntry = sellerAcc.tierSales.get(key);
  const weighted = mulDivFloor(cargo.units, path.retainBps, BPS_SCALE);
  if (tierEntry) {
    if (cargo.tier === 'regional') tierEntry.regionalWeighted += weighted;
    else if (cargo.tier === 'national') tierEntry.nationalWeighted += weighted;
    else tierEntry.foreignWeighted += weighted;
  }
  recordDestinationVolume(
    sellerAcc,
    cargo.category,
    cargo.tier,
    cargo.units,
    path.targetRegionName,
  );
}

function recordDestinationVolume(
  acc: CitySettlementAccum,
  category: MarketCommodityKey,
  tier: 'regional' | 'national' | 'foreign',
  units: number,
  natRegionName: string | undefined,
): void {
  let vol = acc.destVolumeByCat.get(category);
  if (!vol) {
    vol = { regional: 0, national: 0, foreign: 0 };
    acc.destVolumeByCat.set(category, vol);
  }
  vol[tier] += units;
  if (tier === 'national' && natRegionName && !vol.natRegionName) {
    vol.natRegionName = natRegionName;
  }
}

function populateCityEffectiveSupplies(
  city: SettlementCityInput,
  acc: CitySettlementAccum | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!city.inMarket) return map;
  for (const cat of MARKET_COMMODITY_KEYS) {
    for (let star = 2; star <= 4; star++) {
      const key = formatExportSupplyKey(cat, star);
      const eff = Math.min(
        Math.max(0, Math.trunc(city.exportSupply[key] ?? 0)),
        Math.max(0, Math.trunc(city.verifiedSupply[key] ?? 0)),
      );
      if (eff <= 0) continue;
      map.set(key, eff);
      acc?.tierSales.set(key, {
        supply: eff,
        regionalWeighted: 0,
        nationalWeighted: 0,
        foreignWeighted: 0,
      });
    }
  }
  return map;
}

function buildEffectiveSupplies(
  cities: readonly SettlementCityInput[],
  accums: ReadonlyMap<string, CitySettlementAccum>,
): Map<string, Map<string, number>> {
  const byCity = new Map<string, Map<string, number>>();
  for (const city of cities) {
    byCity.set(city.cityId, populateCityEffectiveSupplies(city, accums.get(city.cityId)));
  }
  return byCity;
}

function collectOpenWaterFillEntries(
  weights: readonly number[],
  fixed: readonly boolean[],
): { readonly indices: number[]; readonly values: number[] } {
  const indices: number[] = [];
  const values: number[] = [];
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i] ?? 0;
    if (!fixed[i] && w > 0) {
      indices.push(i);
      values.push(w);
    }
  }
  return { indices, values };
}

function applyWaterFillRound(
  open: { readonly indices: readonly number[]; readonly values: readonly number[] },
  caps: readonly number[],
  state: { result: number[]; fixed: boolean[]; remBudget: number },
): boolean {
  const shares = apportionLargestRemainder(state.remBudget, open.values);
  let anyCapped = false;
  for (let k = 0; k < open.indices.length; k++) {
    const idx = open.indices[k] ?? 0;
    const cap = caps[idx] ?? 0;
    if ((shares[k] ?? 0) > cap) {
      state.result[idx] = cap;
      state.fixed[idx] = true;
      state.remBudget -= cap;
      anyCapped = true;
    }
  }
  if (!anyCapped) {
    for (let k = 0; k < open.indices.length; k++) {
      state.result[open.indices[k] ?? 0] = shares[k] ?? 0;
    }
  }
  return anyCapped;
}

/** 按水填充无自售上界约束，计算每个参与方的公平目标份额数组。 */
function computeWaterFilledQuotas(
  weights: readonly number[],
  caps: readonly number[],
  totalBudget: number,
): number[] {
  const n = weights.length;
  const state = {
    result: new Array<number>(n).fill(0),
    fixed: new Array<boolean>(n).fill(false),
    remBudget: totalBudget,
  };
  for (let iter = 0; iter < n && state.remBudget > 0; iter++) {
    const open = collectOpenWaterFillEntries(weights, state.fixed);
    if (open.indices.length === 0) break;
    if (!applyWaterFillRound(open, caps, state)) break;
  }
  return state.result;
}

function findNextTightSeller(
  remSell: readonly number[],
  remDem: readonly number[],
  remTotal: number,
): number {
  let bestIdx = -1;
  let bestSlack = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < remSell.length; i++) {
    const s = remSell[i] ?? 0;
    if (s <= 0) continue;
    const slack = remTotal - (remDem[i] ?? 0) - s;
    if (slack < bestSlack) {
      bestSlack = slack;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function computeMaxSafeTransfer(
  remSell: readonly number[],
  remDem: readonly number[],
  remTotal: number,
  sellerIdx: number,
  buyerIdx: number,
): number {
  let maxOtherPair = 0;
  for (let x = 0; x < remSell.length; x++) {
    if (x === sellerIdx || x === buyerIdx) continue;
    const sum = (remSell[x] ?? 0) + (remDem[x] ?? 0);
    if (sum > maxOtherPair) maxOtherPair = sum;
  }
  return Math.max(0, remTotal - maxOtherPair);
}

function listSortedBuyersForSeller(
  compIds: readonly string[],
  sIdx: number,
  remDem: readonly number[],
  ctx: FreightRoutingContext,
): number[] {
  const sellerId = compIds[sIdx] ?? '';
  const order: { bIdx: number; cost: number }[] = [];
  for (let j = 0; j < compIds.length; j++) {
    if (j === sIdx || (remDem[j] ?? 0) <= 0) continue;
    const path = findBestRegionalPath(ctx, sellerId, compIds[j] ?? '');
    if (!path) continue;
    order.push({ bIdx: j, cost: path.totalCostBps });
  }
  order.sort((a, b) => a.cost - b.cost || a.bIdx - b.bIdx);
  return order.map((o) => o.bIdx);
}

function allocateSellerAcrossBuyers(
  sIdx: number,
  buyerIndices: readonly number[],
  state: { remSell: number[]; remDem: number[]; remTotal: number },
  flows: { sellerIdx: number; buyerIdx: number; units: number }[],
): boolean {
  let progressed = false;
  for (const bIdx of buyerIndices) {
    const sRem = state.remSell[sIdx] ?? 0;
    const bRem = state.remDem[bIdx] ?? 0;
    if (sRem <= 0 || bRem <= 0) continue;
    const maxSafe = computeMaxSafeTransfer(state.remSell, state.remDem, state.remTotal, sIdx, bIdx);
    const take = Math.min(sRem, bRem, maxSafe);
    if (take <= 0) continue;
    state.remSell[sIdx] = sRem - take;
    state.remDem[bIdx] = bRem - take;
    state.remTotal -= take;
    flows.push({ sellerIdx: sIdx, buyerIdx: bIdx, units: take });
    progressed = true;
    if ((state.remSell[sIdx] ?? 0) === 0) break;
  }
  return progressed;
}

/**
 * 保持 Hall 无自售条件不变量，把每个卖家的目标销量匹配到成本最低的异城买家。
 */
function matchNoSelfTradeFlows(
  compIds: readonly string[],
  targetSell: readonly number[],
  targetDem: readonly number[],
  ctx: FreightRoutingContext,
): { readonly sellerIdx: number; readonly buyerIdx: number; readonly units: number }[] {
  const state = {
    remSell: [...targetSell],
    remDem: [...targetDem],
    remTotal: targetSell.reduce((a, b) => a + b, 0),
  };
  const flows: { sellerIdx: number; buyerIdx: number; units: number }[] = [];
  while (state.remTotal > 0) {
    const sIdx = findNextTightSeller(state.remSell, state.remDem, state.remTotal);
    if (sIdx < 0) break;
    const buyerIndices = listSortedBuyersForSeller(compIds, sIdx, state.remDem, ctx);
    if (!allocateSellerAcrossBuyers(sIdx, buyerIndices, state, flows)) break;
  }
  return flows;
}

function getSellerStarSupplies(
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  cityId: string,
  cat: MarketCommodityKey,
  minStar: number,
): { readonly stars: number[]; readonly amounts: number[]; readonly total: number } {
  const map = remSupplyByCity.get(cityId);
  const stars: number[] = [];
  const amounts: number[] = [];
  let total = 0;
  for (let star = minStar; star <= 4; star++) {
    const amt = map?.get(formatExportSupplyKey(cat, star)) ?? 0;
    if (amt > 0) {
      stars.push(star);
      amounts.push(amt);
      total += amt;
    }
  }
  return { stars, amounts, total };
}

function deductSellerStarSupplies(
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  sellerId: string,
  cat: MarketCommodityKey,
  totalSold: number,
): { star: number; rem: number }[] {
  const supInfo = getSellerStarSupplies(remSupplyByCity, sellerId, cat, 2);
  const starSold = apportionLargestRemainder(Math.min(totalSold, supInfo.total), supInfo.amounts);
  const sellerSupplyMap = remSupplyByCity.get(sellerId);
  return supInfo.stars.map((star, i) => {
    const sold = starSold[i] ?? 0;
    const key = formatExportSupplyKey(cat, star);
    sellerSupplyMap?.set(key, Math.max(0, (sellerSupplyMap.get(key) ?? 0) - sold));
    return { star, rem: sold };
  });
}

function recordBuyerFlowStars(
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  path: ResolvedFreightPath,
  info: { readonly sellerId: string; readonly cat: MarketCommodityKey; readonly units: number },
  remByStar: readonly { star: number; rem: number }[],
): void {
  const starShares = apportionLargestRemainder(
    info.units,
    remByStar.map((x) => x.rem),
  );
  for (let i = 0; i < remByStar.length; i++) {
    const entry = remByStar[i];
    const u = starShares[i] ?? 0;
    if (!entry || u <= 0) continue;
    entry.rem -= u;
    recordPathShipment(
      accums,
      path,
      { sellerId: info.sellerId, category: info.cat, star: entry.star, units: u, tier: 'regional' },
      ctx.config,
    );
  }
}

function deductAndRecordSellerRegionalSales(
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  sale: {
    readonly cat: MarketCommodityKey;
    readonly sellerId: string;
    readonly buyerFlows: readonly { readonly buyerId: string; readonly units: number }[];
  },
): number {
  const routed: { readonly path: ResolvedFreightPath; readonly units: number }[] = [];
  let totalSold = 0;
  for (const bf of sale.buyerFlows) {
    if (bf.units <= 0) continue;
    const path = findBestRegionalPath(ctx, sale.sellerId, bf.buyerId);
    if (!path) continue;
    routed.push({ path, units: bf.units });
    totalSold += bf.units;
  }
  if (totalSold <= 0) return 0;
  const remByStar = deductSellerStarSupplies(remSupplyByCity, sale.sellerId, sale.cat, totalSold);
  for (const item of routed) {
    recordBuyerFlowStars(
      ctx,
      accums,
      item.path,
      { sellerId: sale.sellerId, cat: sale.cat, units: item.units },
      remByStar,
    );
  }
  return totalSold;
}

function matchCompleteComponentFlows(
  compIds: readonly string[],
  sup: readonly number[],
  dem: readonly number[],
  ctx: FreightRoutingContext,
): readonly { readonly sellerIdx: number; readonly buyerIdx: number; readonly units: number }[] {
  const totalSup = sup.reduce((a, b) => a + b, 0);
  const totalDem = dem.reduce((a, b) => a + b, 0);
  const sellerCaps = compIds.map((_, i) => Math.min(sup[i] ?? 0, totalDem - (dem[i] ?? 0)));
  const targetSell = computeWaterFilledQuotas(sup, sellerCaps, Math.min(totalSup, totalDem));
  const totalSold = targetSell.reduce((a, b) => a + b, 0);
  if (totalSold <= 0) return [];
  const buyerCaps = compIds.map((_, j) => Math.min(dem[j] ?? 0, totalSold - (targetSell[j] ?? 0)));
  const targetDem = computeWaterFilledQuotas(dem, buyerCaps, totalSold);
  return matchNoSelfTradeFlows(compIds, targetSell, targetDem, ctx);
}

function settleComponentCategory(
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  compIds: readonly string[],
  cat: MarketCommodityKey,
): number {
  const dem = compIds.map((id) =>
    Math.max(0, Math.trunc(ctx.citiesById.get(id)?.unmetDemand[cat] ?? 0)),
  );
  const totalDem = dem.reduce((a, b) => a + b, 0);
  if (compIds.length <= 1 || totalDem <= 0) return totalDem;

  const sup = compIds.map((id) => getSellerStarSupplies(remSupplyByCity, id, cat, 2).total);
  const totalSup = sup.reduce((a, b) => a + b, 0);
  if (totalSup <= 0) return totalDem;

  const matrix = buildRegionalReachabilityMatrix(compIds, ctx);
  const flows = matrix.hasUnreachablePair
    ? matchGeneralRegionalFlows(sup, dem, matrix)
    : matchCompleteComponentFlows(compIds, sup, dem, ctx);

  const bySeller = new Map<string, { buyerId: string; units: number }[]>();
  for (const f of flows) {
    const sId = compIds[f.sellerIdx] ?? '';
    const bId = compIds[f.buyerIdx] ?? '';
    const list = bySeller.get(sId);
    if (list) list.push({ buyerId: bId, units: f.units });
    else bySeller.set(sId, [{ buyerId: bId, units: f.units }]);
  }
  let actualTotalSold = 0;
  for (const [sellerId, list] of bySeller) {
    actualTotalSold += deductAndRecordSellerRegionalSales(ctx, accums, remSupplyByCity, {
      cat,
      sellerId,
      buyerFlows: list,
    });
  }
  return Math.max(0, totalDem - actualTotalSold);
}

interface ExportCandidate {
  readonly cityId: string;
  readonly path: ResolvedFreightPath;
  readonly totalSup: number;
  readonly stars: readonly number[];
  readonly amounts: readonly number[];
}

function collectExportCandidates(
  ctx: FreightRoutingContext,
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  params: {
    readonly cat: MarketCommodityKey;
    readonly tier: 'national' | 'foreign';
    readonly minStar: number;
  },
): { readonly candidates: ExportCandidate[]; readonly reachableTotal: number } {
  const candidates: ExportCandidate[] = [];
  let reachableTotal = 0;
  for (const city of ctx.cities) {
    if (!city.inMarket) continue;
    const supInfo = getSellerStarSupplies(remSupplyByCity, city.cityId, params.cat, params.minStar);
    if (supInfo.total <= 0) continue;
    const path = findBestExportPath(ctx, city.cityId, params.tier, params.cat);
    if (!path) continue;
    candidates.push({ cityId: city.cityId, path, totalSup: supInfo.total, ...supInfo });
    reachableTotal += supInfo.total;
  }
  return { candidates, reachableTotal };
}

function applySingleExportCandidateSale(
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  cand: ExportCandidate,
  opts: {
    readonly cat: MarketCommodityKey;
    readonly tier: 'national' | 'foreign';
    readonly sold: number;
  },
): void {
  const starShares = apportionLargestRemainder(opts.sold, cand.amounts);
  const map = remSupplyByCity.get(cand.cityId);
  for (let s = 0; s < cand.stars.length; s++) {
    const star = cand.stars[s] ?? 2;
    const u = starShares[s] ?? 0;
    if (u <= 0) continue;
    const key = formatExportSupplyKey(opts.cat, star);
    map?.set(key, Math.max(0, (map.get(key) ?? 0) - u));
    recordPathShipment(
      accums,
      cand.path,
      { sellerId: cand.cityId, category: opts.cat, star, units: u, tier: opts.tier },
      ctx.config,
    );
  }
}

function settleExportTierCategory(
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
  params: {
    readonly cat: MarketCommodityKey;
    readonly tier: 'national' | 'foreign';
    readonly minStar: number;
    readonly demandShare: number;
  },
): number {
  const { candidates, reachableTotal } = collectExportCandidates(ctx, remSupplyByCity, params);
  if (reachableTotal <= 0) return 0;
  const sellTotal = Math.min(reachableTotal, Math.max(0, Math.trunc(params.demandShare)));
  if (sellTotal <= 0) return reachableTotal;
  const cityShares = apportionLargestRemainder(
    sellTotal,
    candidates.map((c) => c.totalSup),
  );
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const sold = cityShares[i] ?? 0;
    if (cand && sold > 0) {
      applySingleExportCandidateSale(ctx, accums, remSupplyByCity, cand, {
        cat: params.cat,
        tier: params.tier,
        sold,
      });
    }
  }
  return reachableTotal;
}

function computeForeignShareForCategory(
  input: RegionSettlementInput,
  cat: MarketCommodityKey,
): number {
  if (input.foreignDemandShare && Object.hasOwn(input.foreignDemandShare, cat)) {
    return Math.max(0, Math.trunc(input.foreignDemandShare[cat] ?? 0));
  }
  if (input.foreignMarketCaps && Object.hasOwn(input.foreignMarketCaps, cat)) {
    return Math.max(0, Math.trunc(input.foreignMarketCaps[cat] ?? 0));
  }
  return 0;
}

function sumNeighborPopAndMallCap(
  ctx: FreightRoutingContext,
  neighborIds: readonly string[],
): { readonly neighborPop: number; readonly neighborMallCap: number } {
  let neighborPop = 0;
  let neighborMallCap = 0;
  for (const nId of neighborIds) {
    const nb = ctx.citiesById.get(nId);
    if (!nb) continue;
    neighborPop += Math.max(0, nb.population);
    neighborMallCap += Math.max(0, nb.mallCap2Plus);
  }
  return { neighborPop, neighborMallCap };
}

function resolveAirportTouristConn(
  city: SettlementCityInput,
  v: BalanceConfig['demand']['visitors'],
): { readonly airportConn: number; readonly hasAnyAirport: boolean } {
  if (city.facilities.some((f) => f.subtype === 'internationalAirport')) {
    return { airportConn: v.internationalAirportConnectivityBps, hasAnyAirport: true };
  }
  if (city.facilities.some((f) => f.subtype === 'domesticAirport')) {
    return { airportConn: v.domesticAirportConnectivityBps, hasAnyAirport: true };
  }
  return { airportConn: 0, hasAnyAirport: false };
}

function computeVisitorsForCity(
  ctx: FreightRoutingContext,
  city: SettlementCityInput,
): { readonly visitorsShort: number; readonly visitorsLong: number; readonly shoppers: number } {
  const v = ctx.config.demand.visitors;
  const neighborIds = listDirectLandNeighborIds(ctx, city.cityId);
  const countedNeighbors = Math.min(neighborIds.length, v.maxConnectedNeighborsCounted);
  const { neighborPop, neighborMallCap } = sumNeighborPopAndMallCap(ctx, neighborIds);
  const { airportConn, hasAnyAirport } = resolveAirportTouristConn(city, v);
  const railPassConn = city.hasValidPassengerStation ? v.railPassengerStationConnectivityBps : 0;
  const shortConnBps =
    v.touristBaseConnectivityBps +
    countedNeighbors * v.perConnectedNeighborConnectivityBps +
    railPassConn +
    airportConn;
  const longConnBps = city.hasValidPassengerStation || hasAnyAirport ? shortConnBps : 0;

  const shortAttr =
    Math.max(0, city.rewardAttraction.shortAttraction) +
    countedNeighbors * Math.max(0, city.rewardAttraction.shortPerNeighbor);
  const visitorsShort = mulDivFloor(shortAttr, shortConnBps, BPS_SCALE);
  const visitorsLong =
    longConnBps > 0
      ? mulDivFloor(Math.max(0, city.rewardAttraction.longAttraction), longConnBps, BPS_SCALE)
      : 0;

  const ownMall = Math.max(0, city.mallCap2Plus);
  const poolMall = ownMall + neighborMallCap;
  const mallShareBps = poolMall > 0 ? mulDivFloor(ownMall, BPS_SCALE, poolMall) : 0;
  const baseShoppers = mulDivFloor(
    mulDivFloor(neighborPop, v.shopperNeighborPopRateBps, BPS_SCALE),
    mallShareBps,
    BPS_SCALE,
  );
  const shopMult = Math.max(BPS_SCALE, city.rewardAttraction.shopperMultiplierBps || BPS_SCALE);
  const shopperCap = Math.min(
    mulDivFloor(ownMall, v.shopperMaxMallCapacityShareBps, BPS_SCALE),
    v.shopperAbsoluteDailyCap,
  );
  return {
    visitorsShort,
    visitorsLong,
    shoppers: Math.min(mulDivFloor(baseShoppers, shopMult, BPS_SCALE), shopperCap),
  };
}

function finalizeCityTollsAndPorts(
  acc: CitySettlementAccum,
  config: BalanceConfig,
): {
  readonly totalToll: number;
  readonly byPort: RegionResultPortMetric[];
  readonly transitFlows: RegionResultTransitFlow[];
} {
  const cap = mulDivFloor(
    Math.max(0, acc.city.taxPerGameDay),
    config.money.freight.dailyTollCapOfTaxBps,
    BPS_SCALE,
  );
  const totalToll = Math.min(acc.rawToll, cap);

  const sortedPorts = [...acc.ports.values()]
    .sort((a, b) => a.portKey.localeCompare(b.portKey))
    .slice(0, MAX_REGION_RESULT_PORTS);
  const sortedFlows = [...acc.transitFlows.values()]
    .sort(
      (a, b) =>
        a.mode.localeCompare(b.mode) ||
        a.fromPortKey.localeCompare(b.fromPortKey) ||
        a.toPortKey.localeCompare(b.toPortKey),
    )
    .slice(0, MAX_REGION_RESULT_TRANSIT_FLOWS);

  const portWeights = sortedPorts.map((p) => p.tollAmount);
  const portWeightSum = portWeights.reduce((a, b) => a + b, 0);
  const scaledPortTolls =
    portWeightSum > 0
      ? apportionLargestRemainder(totalToll, portWeights)
      : sortedPorts.map(() => 0);

  const flowWeights = sortedFlows.map((f) => f.tollAmount);
  const flowWeightSum = flowWeights.reduce((a, b) => a + b, 0);
  const scaledFlowTolls =
    flowWeightSum > 0 && acc.rawToll > 0
      ? apportionLargestRemainder(mulDivFloor(totalToll, flowWeightSum, acc.rawToll), flowWeights)
      : sortedFlows.map(() => 0);

  const byPort: RegionResultPortMetric[] = sortedPorts.map((p, i) => ({
    portKey: p.portKey,
    kind: p.kind,
    ...(p.pairId ? { pairId: p.pairId } : {}),
    ...(p.facilityId !== undefined ? { facilityId: p.facilityId } : {}),
    outboundUnits: p.outboundUnits,
    inboundUnits: p.inboundUnits,
    transitUnits: p.transitUnits,
    tollAmount: scaledPortTolls[i] ?? 0,
  }));
  const transitFlows: RegionResultTransitFlow[] = sortedFlows.map((f, i) => ({
    fromPortKey: f.fromPortKey,
    toPortKey: f.toPortKey,
    mode: f.mode,
    cargoUnits: f.cargoUnits,
    tollAmount: scaledFlowTolls[i] ?? 0,
  }));
  return { totalToll, byPort, transitFlows };
}

function isBetterNationalTarget(
  demand: number,
  regionId: string,
  best: { readonly dem: number; readonly id: string | undefined },
): boolean {
  if (demand <= 0) return false;
  if (demand !== best.dem) return demand > best.dem;
  return best.id !== undefined && regionId.localeCompare(best.id) < 0;
}

function pickBestNationalRegionName(
  cat: MarketCommodityKey,
  preferredName: string | undefined,
  targets: readonly NationalTargetRegionInfo[] | undefined,
): string {
  if (!targets || targets.length === 0) return preferredName ?? '全国市场';
  let bestId: string | undefined;
  let bestName: string | undefined;
  let bestDem = 0;
  for (const r of targets) {
    const d = r.leftoverDemand[cat] ?? 0;
    if (isBetterNationalTarget(d, r.regionId, { dem: bestDem, id: bestId })) {
      bestDem = d;
      bestId = r.regionId;
      bestName = r.regionName;
    }
  }
  if (bestName) return bestName;
  return preferredName ?? '全国市场';
}

function pickForeignDestinationName(
  input: RegionSettlementInput,
  catIdx: number,
  config: BalanceConfig,
): string {
  const names =
    input.foreignNames && input.foreignNames.length > 0
      ? input.foreignNames
      : config.demand.foreignDestinationNames;
  const len = Math.max(1, names.length);
  const idx =
    (((Math.trunc(input.countrySeed) + Math.trunc(input.regionSeq) + catIdx) % len) + len) % len;
  return names[idx] ?? '海外市场';
}

function buildCityMainDestinations(
  acc: CitySettlementAccum,
  input: RegionSettlementInput,
  config: BalanceConfig,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < MARKET_COMMODITY_KEYS.length; i++) {
    const cat = MARKET_COMMODITY_KEYS[i];
    if (!cat) continue;
    const vol = acc.destVolumeByCat.get(cat);
    if (!vol || vol.regional + vol.national + vol.foreign <= 0) continue;
    if (vol.regional >= vol.national && vol.regional >= vol.foreign) {
      out[cat] = input.regionName;
    } else if (vol.national >= vol.foreign) {
      out[cat] = pickBestNationalRegionName(cat, vol.natRegionName, input.nationalTargetRegions);
    } else {
      out[cat] = pickForeignDestinationName(input, i, config);
    }
  }
  return out;
}

function finalizeTierRatesForCity(
  acc: CitySettlementAccum,
  tierAvgAccum: Map<string, { reg: number; nat: number; for_: number; count: number }>,
): {
  readonly tierSaleRates: Record<string, TierSaleRateEntry>;
  readonly saleRates: Record<string, number>;
} {
  const tierSaleRates: Record<string, TierSaleRateEntry> = {};
  const saleRates: Record<string, number> = {};
  const keys = [...acc.tierSales.keys()].sort();
  for (const key of keys) {
    const item = acc.tierSales.get(key);
    if (!item || item.supply <= 0) continue;
    const regionalMilli = clampInt(
      mulDivFloor(item.regionalWeighted, RATE_MILLI_SCALE, item.supply),
      0,
      RATE_MILLI_SCALE,
    );
    const nationalMilli = clampInt(
      mulDivFloor(item.nationalWeighted, RATE_MILLI_SCALE, item.supply),
      0,
      RATE_MILLI_SCALE,
    );
    const foreignMilli = clampInt(
      mulDivFloor(item.foreignWeighted, RATE_MILLI_SCALE, item.supply),
      0,
      RATE_MILLI_SCALE,
    );
    tierSaleRates[key] = { regionalMilli, nationalMilli, foreignMilli };
    saleRates[key] = Math.min(RATE_MILLI_SCALE, regionalMilli + nationalMilli + foreignMilli);
    const avg = tierAvgAccum.get(key) ?? { reg: 0, nat: 0, for_: 0, count: 0 };
    avg.reg += regionalMilli;
    avg.nat += nationalMilli;
    avg.for_ += foreignMilli;
    avg.count += 1;
    tierAvgAccum.set(key, avg);
  }
  return { tierSaleRates, saleRates };
}

function buildRegionLinks(ctx: FreightRoutingContext): RegionSettlementLinks {
  const borderPairs = ctx.borderPairs
    .filter(
      (bp) =>
        !bp.isGateway &&
        bp.cityBId !== null &&
        ctx.citiesById.has(bp.cityAId) &&
        ctx.citiesById.has(bp.cityBId),
    )
    .map((bp) => ({
      pairId: bp.pairId,
      kind: bp.kind,
      cityAId: bp.cityAId,
      cityBId: bp.cityBId ?? '',
    }))
    .sort((a, b) => a.pairId.localeCompare(b.pairId) || a.kind.localeCompare(b.kind));
  return { borderPairs, waterwayPairs: listWaterwayConnectedPairs(ctx) };
}

function buildSkippedSettlementResult(
  input: RegionSettlementInput,
  ctx: FreightRoutingContext,
  links: RegionSettlementLinks,
): RegionSettlementResult {
  const leftoverDemand: Record<string, number> = {};
  for (const cat of MARKET_COMMODITY_KEYS) {
    let sum = 0;
    for (const c of ctx.cities) sum += Math.max(0, Math.trunc(c.unmetDemand[cat] ?? 0));
    if (sum > 0) leftoverDemand[cat] = sum;
  }
  return {
    skipped: true,
    regionId: input.regionId,
    gameDate: input.gameDate,
    perCity: {},
    tierAverage: {},
    links,
    leftoverDemand,
    leftoverSupply: {},
    foreignLeftoverSupply: {},
  };
}

function initInMarketCityAccums(
  cities: readonly SettlementCityInput[],
): Map<string, CitySettlementAccum> {
  const accums = new Map<string, CitySettlementAccum>();
  for (const city of cities) {
    accums.set(city.cityId, {
      city,
      tierSales: new Map(),
      ports: new Map(),
      transitFlows: new Map(),
      destVolumeByCat: new Map(),
      rawToll: 0,
    });
  }
  return accums;
}

function runAllCategoryThreeTierSettlement(
  input: RegionSettlementInput,
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  remSupplyByCity: ReadonlyMap<string, Map<string, number>>,
): {
  readonly leftoverDemand: Record<string, number>;
  readonly leftoverSupply: Record<string, number>;
  readonly foreignLeftoverSupply: Record<string, number>;
} {
  const components = partitionRegionalComponents(ctx);
  const leftoverDemand: Record<string, number> = {};
  const leftoverSupply: Record<string, number> = {};
  const foreignLeftoverSupply: Record<string, number> = {};
  for (const cat of MARKET_COMMODITY_KEYS) {
    let catLeftoverDem = 0;
    for (const comp of components) {
      catLeftoverDem += settleComponentCategory(ctx, accums, remSupplyByCity, comp, cat);
    }
    if (catLeftoverDem > 0) leftoverDemand[cat] = catLeftoverDem;
    const natLeftover = settleExportTierCategory(ctx, accums, remSupplyByCity, {
      cat,
      tier: 'national',
      minStar: 3,
      demandShare: input.nationalDemandShare[cat] ?? 0,
    });
    if (natLeftover > 0) leftoverSupply[cat] = natLeftover;
    const forLeftover = settleExportTierCategory(ctx, accums, remSupplyByCity, {
      cat,
      tier: 'foreign',
      minStar: 4,
      demandShare: computeForeignShareForCategory(input, cat),
    });
    if (forLeftover > 0) foreignLeftoverSupply[cat] = forLeftover;
  }
  return { leftoverDemand, leftoverSupply, foreignLeftoverSupply };
}

/**
 * 执行单地区三阶（本地区 → 全国 → 外国）纯整数货运结算、过路费 10% 封顶与外地客人计算。
 */
export function settleRegionTrade(input: RegionSettlementInput): RegionSettlementResult {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const ctx = createFreightRoutingContext(
    input.regionId,
    input.cities,
    input.borderPairs,
    input.riverSlotEntries,
    config,
  );
  const links = buildRegionLinks(ctx);
  const inMarketCities = ctx.cities.filter((c) => c.inMarket);
  if (inMarketCities.length === 0) {
    return buildSkippedSettlementResult(input, ctx, links);
  }
  const accums = initInMarketCityAccums(inMarketCities);
  const remSupplyByCity = buildEffectiveSupplies(ctx.cities, accums);
  const leftovers = runAllCategoryThreeTierSettlement(input, ctx, accums, remSupplyByCity);
  return assembleSettlementResult(input, ctx, accums, { links, ...leftovers, config });
}

function finalizeTierAverageMap(
  tierAvgAccum: ReadonlyMap<string, { reg: number; nat: number; for_: number; count: number }>,
): Record<string, TierSaleRateEntry> {
  const tierAverage: Record<string, TierSaleRateEntry> = {};
  for (const key of [...tierAvgAccum.keys()].sort()) {
    const a = tierAvgAccum.get(key);
    if (!a || a.count <= 0) continue;
    tierAverage[key] = {
      regionalMilli: floorDiv(a.reg, a.count),
      nationalMilli: floorDiv(a.nat, a.count),
      foreignMilli: floorDiv(a.for_, a.count),
    };
  }
  return tierAverage;
}

function assembleSettlementResult(
  input: RegionSettlementInput,
  ctx: FreightRoutingContext,
  accums: ReadonlyMap<string, CitySettlementAccum>,
  extra: {
    readonly links: RegionSettlementLinks;
    readonly leftoverDemand: Record<string, number>;
    readonly leftoverSupply: Record<string, number>;
    readonly foreignLeftoverSupply: Record<string, number>;
    readonly config: BalanceConfig;
  },
): RegionSettlementResult {
  const tierAvgAccum = new Map<string, { reg: number; nat: number; for_: number; count: number }>();
  const drafts = [...accums.entries()].map(([cityId, acc]) => ({
    cityId,
    rates: finalizeTierRatesForCity(acc, tierAvgAccum),
    visitors: computeVisitorsForCity(ctx, acc.city),
    tolls: finalizeCityTollsAndPorts(acc, extra.config),
    mainDestinations: buildCityMainDestinations(acc, input, extra.config),
  }));
  const tierAverage = finalizeTierAverageMap(tierAvgAccum);
  const perCity: Record<string, SettledCityResult> = {};
  for (const item of drafts) {
    perCity[item.cityId] = {
      regionId: input.regionId,
      gameDate: input.gameDate,
      saleRates: item.rates.saleRates,
      ...item.visitors,
      tierSaleRates: item.rates.tierSaleRates,
      tierAverage,
      byPort: item.tolls.byPort,
      transitFlows: item.tolls.transitFlows,
      mainDestinations: item.mainDestinations,
      totalToll: item.tolls.totalToll,
    };
  }
  return {
    skipped: false,
    regionId: input.regionId,
    gameDate: input.gameDate,
    perCity,
    tierAverage,
    links: extra.links,
    leftoverDemand: extra.leftoverDemand,
    leftoverSupply: extra.leftoverSupply,
    foreignLeftoverSupply: extra.foreignLeftoverSupply,
  };
}

/**
 * 国家需求汇总：
 * - 仅 1 个开放地区时全国需求严格为 0；
 * - 多地区按各地区可出口 3★+ 剩余供应比例切分全国家剩余需求，且任一地区所获份额严格不超过别的地区之和；
 * - 外国市场按各地区 4★ 海外可出口供应比例切分 `foreignMarketByCategory`（全 0 时按地区均分兜底）。
 */
export function aggregateNationalDemand(
  regionsResults: readonly RegionNationalSummaryInput[],
  foreignMarketByCategory: Readonly<Record<string, number>>,
): Record<string, RegionDemandAllocation> {
  const sorted = [...regionsResults].sort((a, b) => a.regionId.localeCompare(b.regionId));
  const out: Record<string, RegionDemandAllocation> = {};
  for (const r of sorted) out[r.regionId] = { national: {}, foreign: {} };
  if (sorted.length === 0) return out;

  for (const cat of MARKET_COMMODITY_KEYS) {
    const natShares = computeNationalCategoryShares(sorted, cat);
    const forShares = computeForeignCategoryShares(sorted, cat, foreignMarketByCategory[cat] ?? 0);
    for (let i = 0; i < sorted.length; i++) {
      const r = sorted[i];
      if (!r) continue;
      const entry = out[r.regionId];
      if (!entry) continue;
      entry.national[cat] = natShares[i] ?? 0;
      entry.foreign[cat] = forShares[i] ?? 0;
    }
  }
  return out;
}

function computeNationalCategoryShares(
  regions: readonly RegionNationalSummaryInput[],
  cat: MarketCommodityKey,
): number[] {
  if (regions.length <= 1) return regions.map(() => 0);
  const dems = regions.map((r) => Math.max(0, Math.trunc(r.leftoverDemand[cat] ?? 0)));
  const totalDem = dems.reduce((a, b) => a + b, 0);
  if (totalDem <= 0) return regions.map(() => 0);

  const sups = regions.map((r) => Math.max(0, Math.trunc(r.leftoverSupply[cat] ?? 0)));
  const totalSup = sups.reduce((a, b) => a + b, 0);
  const caps = dems.map((d) => totalDem - d);
  if (totalSup <= 0) {
    // 尚无 3★+ 剩余供应上报时，按他区需求上限作为权重或均分（不超过他区之和）
    return computeWaterFilledQuotas(caps, caps, totalDem);
  }
  return computeWaterFilledQuotas(sups, caps, totalDem);
}

function computeForeignCategoryShares(
  regions: readonly RegionNationalSummaryInput[],
  cat: MarketCommodityKey,
  foreignCap: number,
): number[] {
  const cap = Math.max(0, Math.trunc(foreignCap));
  if (cap <= 0) return regions.map(() => 0);
  if (regions.length === 1) return [cap];
  const weights = regions.map((r) =>
    Math.max(0, Math.trunc(r.foreignLeftoverSupply?.[cat] ?? r.leftoverSupply[cat] ?? 0)),
  );
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (weightSum <= 0) {
    return apportionLargestRemainder(
      cap,
      regions.map(() => 1),
    );
  }
  return apportionLargestRemainder(cap, weights);
}

/**
 * 按全国拥有国际机场或国际港的城市数，计算 7 类外国市场默认需求上限与 6 个虚构海外国名。
 */
export function computeDefaultForeignMarket(
  citiesWithGateway: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): DefaultForeignMarketResult {
  const count = Math.max(0, Math.trunc(citiesWithGateway));
  const priceFactorAirportBps = BPS_SCALE - config.money.freight.airportDiscountBps;
  const priceFactorPortBps = BPS_SCALE - config.money.freight.portDiscountBps;
  const capsByCategory: Record<string, number> = {};
  const categories: ForeignMarketCategoryCap[] = [];
  for (const cat of MARKET_COMMODITY_KEYS) {
    const cfg = config.demand.foreignMarketCaps[cat];
    const demandCap = cfg.baseCap + cfg.perGatewayCityCap * count;
    capsByCategory[cat] = demandCap;
    categories.push({
      category: cat,
      demandCap,
      priceFactorAirportBps,
      priceFactorPortBps,
    });
  }
  return {
    citiesWithGateway: count,
    capsByCategory,
    categories,
    foreignNames: [...config.demand.foreignDestinationNames],
  };
}
