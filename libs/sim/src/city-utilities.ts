/** 水、电、燃气按连通的路网分片供应，近的先供；供不上的楼没有供应标记。 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { decodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { getUtilityResourceCategory, normalizeUtilityPlantSubtype } from './facility-catalog';
import type { UtilityPlantKey, UtilityResourceCategory } from './facility-catalog';
import { clampInt } from './fixed-math';
import { computeWasteStatus } from './service-coverage';
import {
  applyBuildingServiceFlagGroup,
  apportionLargestRemainder,
  computeBuildingUtilityUsage,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getSortedFacilities,
  getZoneBrushDepth,
  i16At,
  i32At,
  queryNearestSourceFromContact,
  ROAD_DIST_INF,
  runMultiSourceRoadDijkstra,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import type {
  BuildingDenseIndex,
  RoadMultiSourceResult,
  RoadMultiSourceSeed,
  RoadTileGraphLookup,
} from './sim-helpers';
import { BUILDING_SERVICE_FLAG, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { BFS_DIST, BFS_QUEUE, expandBfsNeighbors, fillBuildingMask } from './tile-grids';

const MAX_BRUSH_DEPTH = 8;

const CHEBYSHEV_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const CHEBYSHEV_DY = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);

const BUILDING_SERVICE_FLAG_UTILITY_MASK =
  BUILDING_SERVICE_FLAG.WATER | BUILDING_SERVICE_FLAG.POWER | BUILDING_SERVICE_FLAG.GAS;

const UTILITY_FLAG: Readonly<Record<UtilityResourceCategory, number>> = {
  water: BUILDING_SERVICE_FLAG.WATER,
  power: BUILDING_SERVICE_FLAG.POWER,
  gas: BUILDING_SERVICE_FLAG.GAS,
};

/** 单座水电燃气厂的用量与该连通片供到的建筑 ID 列表（供 E7 气泡展示）。 */
export interface UtilityPlantUsageInfo {
  readonly facilityId: number;
  readonly plantKey: UtilityPlantKey;
  readonly category: UtilityResourceCategory;
  readonly level: number;
  readonly connected: boolean;
  readonly componentId: number;
  readonly capacity: number;
  readonly usedCapacity: number;
  readonly suppliedBuildingIds: readonly number[];
}

/** 水电燃气与垃圾重算汇总结果。 */
export interface UtilitiesSummary {
  readonly waterCapacityTotal: number;
  readonly waterUsedTotal: number;
  readonly powerCapacityTotal: number;
  readonly powerUsedTotal: number;
  readonly gasCapacityTotal: number;
  readonly gasUsedTotal: number;
  readonly wateredBuildingCount: number;
  readonly poweredBuildingCount: number;
  readonly gassedBuildingCount: number;
  readonly wasteCapacityTotal: number;
  readonly wasteHandledPopulation: number;
  readonly wasteUnhandledPopulation: number;
  readonly wasteShortfallBps: number;
  readonly wasteHandlingRateBps: number;
  readonly connectedWasteTileCount: number;
  readonly disconnectedPlantIds: readonly number[];
}

const COUNTING_SORT_MAX_DIST = 4_096;
const UTIL_COUNT_BUCKETS = new Int32Array(COUNTING_SORT_MAX_DIST);

/** 要用某一种供应的楼：第几栋、在哪片路网、离厂多远、用多少。 */
interface DemandArrays {
  readonly slots: Int32Array;
  readonly comp: Int32Array;
  readonly dist: Int32Array;
  readonly usage: Int32Array;
  readonly order: Int32Array;
}

function makeDemandArrays(capacity: number): DemandArrays {
  return {
    slots: new Int32Array(capacity),
    comp: new Int32Array(capacity),
    dist: new Int32Array(capacity),
    usage: new Int32Array(capacity),
    order: new Int32Array(capacity),
  };
}

/** 复用的暂存区；三种供应一种一种地算，轮流用同一份。 */
let demandScratch = makeDemandArrays(16_384);

function acquireDemandArrays(count: number): DemandArrays {
  let capacity = demandScratch.slots.length;
  while (capacity < count) capacity *= 2;
  if (capacity > demandScratch.slots.length) demandScratch = makeDemandArrays(capacity);
  return demandScratch;
}

interface UtilitiesCache {
  readonly summary: UtilitiesSummary;
  readonly plantUsageById: ReadonlyMap<number, UtilityPlantUsageInfo>;
}

const UTILITIES_CACHE = new WeakMap<CitySimState, UtilitiesCache>();

interface ClassifiedPlant {
  readonly plantKey: UtilityPlantKey;
  readonly category: UtilityResourceCategory;
  readonly level: number;
  readonly capacity: number;
}

function classifyUtilityPlant(
  fac: SyncFacilityObject,
  config: BalanceConfig,
): ClassifiedPlant | undefined {
  if (fac.kind !== 'utility_plant' || !isObjectOperational(fac.status)) return undefined;
  const plantKey = normalizeUtilityPlantSubtype(fac.subtype);
  if (!plantKey) return undefined;
  const level = clampInt(fac.level, 1, 3);
  const tier = config.map.utilities[plantKey][level - 1];
  if (!tier) return undefined;
  return {
    plantKey,
    category: getUtilityResourceCategory(plantKey),
    level,
    capacity: tier.capacity,
  };
}

function buildSortedUtilityOrder(
  count: number,
  dists: Int32Array,
  maxDist: number,
  order: Int32Array,
): void {
  if (maxDist < COUNTING_SORT_MAX_DIST) {
    UTIL_COUNT_BUCKETS.fill(0, 0, maxDist + 1);
    for (let i = 0; i < count; i++) {
      const d = i32At(dists, i);
      UTIL_COUNT_BUCKETS[d] = i32At(UTIL_COUNT_BUCKETS, d) + 1;
    }
    let acc = 0;
    for (let d = 0; d <= maxDist; d++) {
      const c = i32At(UTIL_COUNT_BUCKETS, d);
      UTIL_COUNT_BUCKETS[d] = acc;
      acc += c;
    }
    for (let i = 0; i < count; i++) {
      const d = i32At(dists, i);
      const pos = i32At(UTIL_COUNT_BUCKETS, d);
      order[pos] = i;
      UTIL_COUNT_BUCKETS[d] = pos + 1;
    }
    return;
  }
  const idxArr = new Array<number>(count);
  for (let i = 0; i < count; i++) idxArr[i] = i;
  idxArr.sort((a, b) => i32At(dists, a) - i32At(dists, b) || a - b);
  for (let i = 0; i < count; i++) order[i] = idxArr[i] ?? 0;
}

interface SingleUtilityAllocOutcome {
  readonly usedTotal: number;
  readonly suppliedCount: number;
  readonly usedByComp: Int32Array;
  readonly suppliedByComp: number[][];
  readonly exhaustedByComp: Uint8Array;
}

function markAllocatedBuildingUtility(
  b: SyncBuilding | undefined,
  slot: number,
  comp: number,
  targets: { mask: Uint8Array; flagBuf: Uint16Array; flagBit: number },
  suppliedByComp: number[][],
): void {
  if (!b) return;
  fillBuildingMask(targets.mask, b);
  targets.flagBuf[slot] = (targets.flagBuf[slot] ?? 0) | targets.flagBit;
  suppliedByComp[comp]?.push(b.id);
}

function allocateSingleUtility(
  index: BuildingDenseIndex,
  demand: UtilityDemand,
  remByComp: Int32Array,
  targets: { mask: Uint8Array; flagBuf: Uint16Array; flagBit: number },
): SingleUtilityAllocOutcome {
  const { arrays, count, maxDist } = demand;
  const compCount = remByComp.length;
  const usedByComp = new Int32Array(compCount);
  const exhaustedByComp = new Uint8Array(compCount);
  const suppliedByComp: number[][] = Array.from({ length: compCount }, () => []);
  buildSortedUtilityOrder(count, arrays.dist, maxDist, arrays.order);
  let usedTotal = 0;
  let suppliedCount = 0;
  for (let i = 0; i < count; i++) {
    const k = i32At(arrays.order, i);
    const comp = i32At(arrays.comp, k);
    if ((exhaustedByComp[comp] ?? 0) !== 0) continue;
    const usage = i32At(arrays.usage, k);
    const rem = remByComp[comp] ?? 0;
    if (rem < usage) {
      exhaustedByComp[comp] = 1;
      remByComp[comp] = 0;
      continue;
    }
    remByComp[comp] = rem - usage;
    usedByComp[comp] = (usedByComp[comp] ?? 0) + usage;
    usedTotal += usage;
    suppliedCount += 1;
    const slot = i32At(arrays.slots, k);
    markAllocatedBuildingUtility(index.all[slot], slot, comp, targets, suppliedByComp);
  }
  for (const list of suppliedByComp) {
    if (list.length > 1) list.sort((a, b) => a - b);
  }
  return { usedTotal, suppliedCount, usedByComp, suppliedByComp, exhaustedByComp };
}

function seedUtilityReachabilityBfs(
  lookup: RoadTileGraphLookup,
  remByComp: Int32Array,
  exhaustedByComp: Uint8Array,
): number {
  BFS_DIST.fill(-1);
  let tail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    const comp = lookup.componentId[tile] ?? -1;
    if (comp >= 0 && (exhaustedByComp[comp] ?? 0) === 0 && (remByComp[comp] ?? 0) > 0) {
      BFS_DIST[tile] = 0;
      BFS_QUEUE[tail] = tile;
      tail += 1;
    }
  }
  return tail;
}

function markEmptyZonedTilesFromBfs(
  state: CitySimState,
  mask: Uint8Array,
  config: BalanceConfig,
): void {
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    const dist = i16At(BFS_DIST, tile);
    if (dist <= 0 || u32At(state.buildingGrid, tile) !== 0) continue;
    const zCode = u8At(state.zoneGrid, tile);
    if (zCode === 0) continue;
    const zone = decodeZoneType(zCode);
    if (zone === 'none' || zone === 'waste' || zone === 'park') continue;
    if (dist <= getZoneBrushDepth(zone, config)) {
      mask[tile] = 1;
    }
  }
}

function propagateEmptyZoneUtilityMask(
  state: CitySimState,
  lookup: RoadTileGraphLookup,
  supply: { remByComp: Int32Array; exhaustedByComp: Uint8Array },
  mask: Uint8Array,
  config: BalanceConfig,
): void {
  if (state.zonePatches.length === 0) return;
  let tail = seedUtilityReachabilityBfs(lookup, supply.remByComp, supply.exhaustedByComp);
  if (tail === 0) return;

  let head = 0;
  while (head < tail) {
    const cur = u16At(BFS_QUEUE, head);
    head += 1;
    const d = i16At(BFS_DIST, cur);
    if (d < MAX_BRUSH_DEPTH) {
      tail = expandBfsNeighbors(cur, d + 1, CHEBYSHEV_DX, CHEBYSHEV_DY, tail);
    }
  }
  markEmptyZonedTilesFromBfs(state, mask, config);
}

interface PlantRecord {
  readonly facilityId: number;
  readonly plantKey: UtilityPlantKey;
  readonly category: UtilityResourceCategory;
  readonly level: number;
  readonly connected: boolean;
  readonly componentId: number;
  readonly capacity: number;
}

interface CollectedPlants {
  readonly capByComp: Record<UtilityResourceCategory, Int32Array>;
  readonly seeds: Record<UtilityResourceCategory, RoadMultiSourceSeed[]>;
  readonly capacityTotal: Record<UtilityResourceCategory, number>;
  readonly records: PlantRecord[];
  readonly disconnectedIds: number[];
}

function recordUtilityPlantContact(
  fac: SyncFacilityObject,
  info: ClassifiedPlant,
  lookup: RoadTileGraphLookup,
  acc: CollectedPlants,
): void {
  const contact = findRectRoadContact(lookup, fac);
  if (!contact || contact.componentId < 0) {
    acc.disconnectedIds.push(fac.id);
    acc.records.push({ facilityId: fac.id, ...info, connected: false, componentId: -1 });
    return;
  }
  const comp = contact.componentId;
  acc.records.push({ facilityId: fac.id, ...info, connected: true, componentId: comp });
  const catCap = acc.capByComp[info.category];
  catCap[comp] = (catCap[comp] ?? 0) + info.capacity;
  acc.capacityTotal[info.category] += info.capacity;
  acc.seeds[info.category].push({
    sourceId: fac.id,
    segmentId: contact.segmentId,
    pos: contact.pos,
    nodeA: contact.nodeA,
    distA: contact.distA,
    nodeB: contact.nodeB,
    distB: contact.distB,
  });
}

function collectUtilityPlants(
  state: CitySimState,
  lookup: RoadTileGraphLookup,
  compCount: number,
  config: BalanceConfig,
): CollectedPlants {
  const acc: CollectedPlants = {
    capByComp: {
      water: new Int32Array(compCount),
      power: new Int32Array(compCount),
      gas: new Int32Array(compCount),
    },
    seeds: { water: [], power: [], gas: [] },
    capacityTotal: { water: 0, power: 0, gas: 0 },
    records: [],
    disconnectedIds: [],
  };
  for (const fac of getSortedFacilities(state)) {
    const info = classifyUtilityPlant(fac, config);
    if (info) recordUtilityPlantContact(fac, info, lookup, acc);
  }
  return acc;
}

/** 一种供应的全部需求；`count` 以后的数组内容没有意义。 */
interface UtilityDemand {
  readonly arrays: DemandArrays;
  readonly count: number;
  readonly maxDist: number;
}

/** 每栋楼都要水，标了要电的要电，只有住宅要燃气。 */
function needsUtility(
  index: BuildingDenseIndex,
  slot: number,
  b: SyncBuilding,
  category: UtilityResourceCategory,
): boolean {
  if (category === 'water') return true;
  return category === 'power' ? u8At(index.requiresPower, slot) !== 0 : b.type === 'residential';
}

/** 收集要用这种供应、又有路通到厂的楼。 */
function collectUtilityDemand(
  { state, index, lookup, config }: UtilityPass,
  category: UtilityResourceCategory,
  shortest: RoadMultiSourceResult,
): UtilityDemand {
  const arrays = acquireDemandArrays(index.count);
  let count = 0;
  let maxDist = 0;
  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b || !needsUtility(index, slot, b, category)) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (!contact || contact.componentId < 0) continue;
    const { dist } = queryNearestSourceFromContact(shortest, contact);
    if (dist >= ROAD_DIST_INF) continue;
    arrays.slots[count] = slot;
    arrays.comp[count] = contact.componentId;
    arrays.dist[count] = dist;
    arrays.usage[count] = computeBuildingUtilityUsage(b, config);
    count += 1;
    maxDist = Math.max(maxDist, dist);
  }
  return { arrays, count, maxDist };
}

function apportionGroupPlantUsage(
  list: readonly PlantRecord[],
  outcome: SingleUtilityAllocOutcome,
  map: Map<number, UtilityPlantUsageInfo>,
): void {
  const first = list[0];
  if (!first) return;
  const compUsed = outcome.usedByComp[first.componentId] ?? 0;
  const suppliedIds = outcome.suppliedByComp[first.componentId] ?? [];
  const shares = apportionLargestRemainder(
    compUsed,
    list.map((p) => p.capacity),
  );
  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    if (!rec) continue;
    map.set(rec.facilityId, {
      ...rec,
      usedCapacity: Math.min(rec.capacity, shares[i] ?? 0),
      suppliedBuildingIds: suppliedIds,
    });
  }
}

function buildPlantUsageMap(
  records: readonly PlantRecord[],
  outcomes: Record<UtilityResourceCategory, SingleUtilityAllocOutcome>,
): Map<number, UtilityPlantUsageInfo> {
  const map = new Map<number, UtilityPlantUsageInfo>();
  const groups = new Map<string, PlantRecord[]>();
  for (const rec of records) {
    if (!rec.connected) {
      map.set(rec.facilityId, { ...rec, usedCapacity: 0, suppliedBuildingIds: [] });
      continue;
    }
    const gKey = `${rec.category}:${String(rec.componentId)}`;
    const list = groups.get(gKey);
    if (list) list.push(rec);
    else groups.set(gKey, [rec]);
  }
  for (const list of groups.values()) {
    const first = list[0];
    if (first) apportionGroupPlantUsage(list, outcomes[first.category], map);
  }
  return map;
}

function buildEmptyUtilitiesSummary(
  state: CitySimState,
  config: BalanceConfig,
): { summary: UtilitiesSummary; plantUsage: Map<number, UtilityPlantUsageInfo> } {
  const waste = computeWasteStatus(state, config);
  const disconnectedPlantIds: number[] = [];
  const plantUsage = new Map<number, UtilityPlantUsageInfo>();
  for (const fac of getSortedFacilities(state)) {
    const info = classifyUtilityPlant(fac, config);
    if (!info) continue;
    disconnectedPlantIds.push(fac.id);
    plantUsage.set(fac.id, {
      facilityId: fac.id,
      plantKey: info.plantKey,
      category: info.category,
      level: info.level,
      connected: false,
      componentId: -1,
      capacity: info.capacity,
      usedCapacity: 0,
      suppliedBuildingIds: [],
    });
  }
  return {
    plantUsage,
    summary: {
      waterCapacityTotal: 0,
      waterUsedTotal: 0,
      powerCapacityTotal: 0,
      powerUsedTotal: 0,
      gasCapacityTotal: 0,
      gasUsedTotal: 0,
      wateredBuildingCount: 0,
      poweredBuildingCount: 0,
      gassedBuildingCount: 0,
      wasteCapacityTotal: waste.totalCapacity,
      wasteHandledPopulation: waste.handledPopulation,
      wasteUnhandledPopulation: waste.unhandledPopulation,
      wasteShortfallBps: waste.shortfallBps,
      wasteHandlingRateBps: waste.handlingRateBps,
      connectedWasteTileCount: waste.connectedTileCount,
      disconnectedPlantIds,
    },
  };
}

/** 一次重算里三种供应共用的数据。 */
interface UtilityPass {
  readonly state: CitySimState;
  readonly index: BuildingDenseIndex;
  readonly lookup: RoadTileGraphLookup;
  readonly plants: CollectedPlants;
  readonly flagBuf: Uint16Array;
  readonly config: BalanceConfig;
}

function supplyMaskOf(state: CitySimState, category: UtilityResourceCategory): Uint8Array {
  if (category === 'water') return state.waterMask;
  return category === 'power' ? state.powerMask : state.gasMask;
}

/** 分配一种供应：找最近的厂、收集需求、从近到远供，剩下的再铺到空的分区格上。 */
function* allocateUtilityInSteps(
  pass: UtilityPass,
  category: UtilityResourceCategory,
): Generator<undefined, SingleUtilityAllocOutcome> {
  const { state, index, lookup, plants, flagBuf, config } = pass;
  const mask = supplyMaskOf(state, category);
  const remByComp = plants.capByComp[category];
  const shortest = runMultiSourceRoadDijkstra(state.roadGraph, plants.seeds[category]);
  yield;
  const demand = collectUtilityDemand(pass, category, shortest);
  yield;
  const flagBit = UTILITY_FLAG[category];
  const outcome = allocateSingleUtility(index, demand, remByComp, { mask, flagBuf, flagBit });
  yield;
  const supply = { remByComp, exhaustedByComp: outcome.exhaustedByComp };
  propagateEmptyZoneUtilityMask(state, lookup, supply, mask, config);
  yield;
  return outcome;
}

function finishRecompute(state: CitySimState, cache: UtilitiesCache): void {
  UTILITIES_CACHE.set(state, cache);
  state.utilitiesDirty = false;
}

/** 分步重算全城的供应；两步之间不能改这座城，也不能重算别的城。 */
function* recomputeUtilitiesInSteps(
  state: CitySimState,
  config: BalanceConfig,
): Generator<undefined, void> {
  const { componentCount } = ensureRoadGraphFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const flagBuf = new Uint16Array(index.count);
  state.waterMask.fill(0);
  state.powerMask.fill(0);
  state.gasMask.fill(0);
  if (componentCount === 0) {
    applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG_UTILITY_MASK, flagBuf);
    const { summary, plantUsage } = buildEmptyUtilitiesSummary(state, config);
    finishRecompute(state, { summary, plantUsageById: plantUsage });
    return;
  }

  const lookup = getCachedRoadTileGraphLookup(state);
  const plants = collectUtilityPlants(state, lookup, componentCount, config);
  yield;
  const pass: UtilityPass = { state, index, lookup, plants, flagBuf, config };
  const water = yield* allocateUtilityInSteps(pass, 'water');
  const power = yield* allocateUtilityInSteps(pass, 'power');
  const gas = yield* allocateUtilityInSteps(pass, 'gas');
  applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG_UTILITY_MASK, flagBuf);
  const waste = computeWasteStatus(state, config);
  const summary: UtilitiesSummary = {
    waterCapacityTotal: plants.capacityTotal.water,
    waterUsedTotal: water.usedTotal,
    powerCapacityTotal: plants.capacityTotal.power,
    powerUsedTotal: power.usedTotal,
    gasCapacityTotal: plants.capacityTotal.gas,
    gasUsedTotal: gas.usedTotal,
    wateredBuildingCount: water.suppliedCount,
    poweredBuildingCount: power.suppliedCount,
    gassedBuildingCount: gas.suppliedCount,
    wasteCapacityTotal: waste.totalCapacity,
    wasteHandledPopulation: waste.handledPopulation,
    wasteUnhandledPopulation: waste.unhandledPopulation,
    wasteShortfallBps: waste.shortfallBps,
    wasteHandlingRateBps: waste.handlingRateBps,
    connectedWasteTileCount: waste.connectedTileCount,
    disconnectedPlantIds: plants.disconnectedIds,
  };
  const plantUsageById = buildPlantUsageMap(plants.records, { water, power, gas });
  finishRecompute(state, { summary, plantUsageById });
  state.zoneCandidatesDirty = true;
}

/** 分步更新供应，没有标脏时一步也不用做。 */
export function* refreshUtilitiesInSteps(
  state: CitySimState,
  config: BalanceConfig,
): Generator<undefined, void> {
  if (state.utilitiesDirty || state.roadGraphDirty || !UTILITIES_CACHE.has(state)) {
    yield* recomputeUtilitiesInSteps(state, config);
  }
}

function getCachedUtilities(state: CitySimState): UtilitiesCache {
  const cache = UTILITIES_CACHE.get(state);
  if (!cache) throw new Error('水电燃气还没有算过');
  return cache;
}

/**
 * 按路网连通分片重算全城水、电、燃气供应与垃圾处理汇总，并刷新 `waterMask`、`powerMask`、`gasMask` 与 `buildingServiceFlags`。
 */
export function recomputeUtilities(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilitiesSummary {
  const steps = recomputeUtilitiesInSteps(state, config);
  while (!steps.next().done);
  return getCachedUtilities(state).summary;
}

/** 仅在水电燃气或路网标脏时重算，稳态 O(1) 返回缓存汇总。 */
export function ensureUtilitiesFresh(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilitiesSummary {
  const steps = refreshUtilitiesInSteps(state, config);
  while (!steps.next().done);
  return getCachedUtilities(state).summary;
}

/** 查询单座水厂/电厂/燃气厂的估算已用容量与该连通片供到的建筑 ID 列表（供 E7 气泡展示）。 */
export function getUtilityPlantUsage(
  state: CitySimState,
  facilityId: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilityPlantUsageInfo | undefined {
  ensureUtilitiesFresh(state, config);
  return getCachedUtilities(state).plantUsageById.get(facilityId);
}
