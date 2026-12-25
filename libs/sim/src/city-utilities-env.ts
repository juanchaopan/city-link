/**
 * 水电燃气分片供应、四通道环境场（绿化/噪音/污染/尾气 + 综合分）与就近商场覆盖。
 *
 * 严格纯整数运算与确定性遍历，无浮点/随机/Date，复用定长 TypedArray 暂存区保证 256×256 毫秒级性能。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { decodeObjectStatus, decodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { getUtilityResourceCategory, normalizeUtilityPlantSubtype } from './facility-catalog';
import type { UtilityPlantKey, UtilityResourceCategory } from './facility-catalog';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { listBuiltRoundabouts } from './roundabout-footprint';
import { analyzeParkClusters, analyzeWasteClusters, computeWasteStatus } from './service-coverage';
import {
  applyBuildingServiceFlagGroup,
  apportionLargestRemainder,
  computeBuildingUtilityUsage,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getConnectedRewardBuildings,
  getOrInitDenseRuntime,
  getSortedFacilities,
  getStateRewardMultiplyBps,
  getZoneBrushDepth,
  hasStateRewardBuilding,
  i16At,
  i32At,
  i8At,
  ORTHO_DX,
  ORTHO_DY,
  queryNearestSourceFromContact,
  ROAD_DIST_INF,
  runMultiSourceRoadDijkstra,
  sumStateRewardAddBonus,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex, RoadMultiSourceSeed, RoadTileGraphLookup } from './sim-helpers';
import {
  BUILDING_SERVICE_FLAG,
  getRoadSegmentTiles,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { findRewardBuilding, isObjectOperational } from './sync-costs';
import { hasForestAt, isWaterSurface } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { collectMetroUndergroundTiles } from './transit-lines';

const MIN_INT16 = -32_768;
const MAX_INT16 = 32_767;
const MAX_BRUSH_DEPTH = 8;

const CHEBYSHEV_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const CHEBYSHEV_DY = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);

const BUILDING_SERVICE_FLAG_UTILITY_MASK =
  BUILDING_SERVICE_FLAG.WATER | BUILDING_SERVICE_FLAG.POWER | BUILDING_SERVICE_FLAG.GAS;

const AIRPORT_SUBTYPES = new Set([
  'domesticAirport',
  'domestic_airport',
  'internationalAirport',
  'international_airport',
  'airport',
]);

const METRO_STATION_SUBTYPES = new Set(['metro_station', 'metroStation', 'metro']);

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

/** 拥堵尾气源输入（预留 #33 交通负荷写入）。 */
export interface CongestionExhaustSource {
  readonly tileIndex: number;
  readonly congestionBps: number;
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

/** 就近商场覆盖重算结果。 */
export interface NearbyMallSummary {
  readonly activeMallCount: number;
  readonly coveredResidentialCount: number;
}

/** 复用暂存区，避免 256×256 全图每次重算分配大数组。 */
const BFS_DIST = new Int16Array(SIM_TILE_COUNT);
const BFS_QUEUE = new Uint16Array(SIM_TILE_COUNT);
const IND_POLL_GRID = new Int32Array(SIM_TILE_COUNT);
const ENV_GREEN_ACCUM = new Int32Array(SIM_TILE_COUNT);
const ENV_NOISE_ACCUM = new Int32Array(SIM_TILE_COUNT);
const ENV_POLL_ACCUM = new Int32Array(SIM_TILE_COUNT);
const ENV_EXHAUST_ACCUM = new Int32Array(SIM_TILE_COUNT);

const COUNTING_SORT_MAX_DIST = 4_096;
const UTIL_COUNT_BUCKETS = new Int32Array(COUNTING_SORT_MAX_DIST);

interface UtilDemandArrays {
  slots: Int32Array;
  comp: Int32Array;
  dist: Int32Array;
  usage: Int32Array;
}

interface UtilScratchBuffers {
  readonly water: UtilDemandArrays;
  readonly power: UtilDemandArrays;
  readonly gas: UtilDemandArrays;
  sortedOrder: Int32Array;
  flagBuf: Uint16Array;
}

function makeDemandArrays(cap: number): UtilDemandArrays {
  return {
    slots: new Int32Array(cap),
    comp: new Int32Array(cap),
    dist: new Int32Array(cap),
    usage: new Int32Array(cap),
  };
}

const UTIL_SCRATCH: UtilScratchBuffers = {
  water: makeDemandArrays(16_384),
  power: makeDemandArrays(16_384),
  gas: makeDemandArrays(16_384),
  sortedOrder: new Int32Array(16_384),
  flagBuf: new Uint16Array(16_384),
};

function resizeDemandArrays(arr: UtilDemandArrays, cap: number): void {
  arr.slots = new Int32Array(cap);
  arr.comp = new Int32Array(cap);
  arr.dist = new Int32Array(cap);
  arr.usage = new Int32Array(cap);
}

function ensureUtilScratchCapacity(minCap: number): UtilScratchBuffers {
  if (UTIL_SCRATCH.water.slots.length >= minCap) return UTIL_SCRATCH;
  let cap = UTIL_SCRATCH.water.slots.length;
  while (cap < minCap) cap <<= 1;
  resizeDemandArrays(UTIL_SCRATCH.water, cap);
  resizeDemandArrays(UTIL_SCRATCH.power, cap);
  resizeDemandArrays(UTIL_SCRATCH.gas, cap);
  UTIL_SCRATCH.sortedOrder = new Int32Array(cap);
  UTIL_SCRATCH.flagBuf = new Uint16Array(cap);
  return UTIL_SCRATCH;
}

interface CityEnvUtilitiesCache {
  readonly terrainBaseGrid: Int32Array;
  terrainRef: SimTerrainView | null;
  terrainBuilt: boolean;
  /** 静态基线里算了哪些环岛的绿岛，按中心格升序；和当前建成的不一样时要重算。 */
  roundaboutCenters: readonly number[];
  lastEnvAvgVersion: number;
  /** 动态环境层算进去的是哪一版线路；地铁线变了要重算。 */
  lastTransitLinesVersion: number;
  lastUtilitiesSummary: UtilitiesSummary | null;
  lastNearbyMallSummary: NearbyMallSummary | null;
  plantUsageById: Map<number, UtilityPlantUsageInfo>;
  exhaustSources: readonly CongestionExhaustSource[] | undefined;
}

const ENV_UTILITIES_CACHE = new WeakMap<CitySimState, CityEnvUtilitiesCache>();

function getOrCreateEnvUtilitiesCache(state: CitySimState): CityEnvUtilitiesCache {
  let cache = ENV_UTILITIES_CACHE.get(state);
  if (!cache) {
    cache = {
      terrainBaseGrid: new Int32Array(SIM_TILE_COUNT),
      terrainRef: null,
      terrainBuilt: false,
      roundaboutCenters: [],
      lastEnvAvgVersion: -1,
      lastTransitLinesVersion: -1,
      lastUtilitiesSummary: null,
      lastNearbyMallSummary: null,
      plantUsageById: new Map<number, UtilityPlantUsageInfo>(),
      exhaustSources: undefined,
    };
    ENV_UTILITIES_CACHE.set(state, cache);
  }
  return cache;
}

interface StampedScoreTable {
  readonly radius: number;
  readonly dx: Int8Array;
  readonly dy: Int8Array;
  readonly offset: Int32Array;
  readonly delta: Int16Array;
  readonly length: number;
}

const STAMPED_SCORE_CACHE = new Map<number, StampedScoreTable>();

function getStampedScoreTable(radius: number, centerScore: number): StampedScoreTable {
  const key = radius * 131_072 + (centerScore + 65_536);
  const cached = STAMPED_SCORE_CACHE.get(key);
  if (cached) return cached;
  const r2 = radius * radius;
  const absCenter = Math.abs(centerScore);
  const sign = centerScore < 0 ? -1 : 1;
  const dxList: number[] = [];
  const dyList: number[] = [];
  const offsetList: number[] = [];
  const deltaList: number[] = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const dist2 = dx * dx + dy * dy;
      if (dist2 >= r2) continue;
      const distScaled = integerSqrt(dist2 * 100);
      const radiusScaled = radius * 10;
      const decayBps = floorDiv((radiusScaled - distScaled) * BPS_SCALE, radiusScaled);
      if (decayBps <= 0) continue;
      const mag = Math.trunc((absCenter * decayBps) / BPS_SCALE);
      if (mag === 0) continue;
      dxList.push(dx);
      dyList.push(dy);
      offsetList.push((dy << 8) + dx);
      deltaList.push(sign * mag);
    }
  }
  const table: StampedScoreTable = {
    radius,
    dx: Int8Array.from(dxList),
    dy: Int8Array.from(dyList),
    offset: Int32Array.from(offsetList),
    delta: Int16Array.from(deltaList),
    length: dxList.length,
  };
  STAMPED_SCORE_CACHE.set(key, table);
  return table;
}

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

function isThermalPowerPlant(fac: SyncFacilityObject): boolean {
  return (
    fac.kind === 'utility_plant' &&
    isObjectOperational(fac.status) &&
    normalizeUtilityPlantSubtype(fac.subtype) === 'thermalPowerPlant'
  );
}

function fillBuildingMask(mask: Uint8Array, b: SyncBuilding): void {
  for (let dy = 0; dy < b.depth; dy++) {
    const row = (b.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < b.width; dx++) {
      const idx = row + b.anchorX + dx;
      if (idx >= 0 && idx < SIM_TILE_COUNT) {
        mask[idx] = 1;
      }
    }
  }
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

function allocateSingleUtilityFlat(
  index: BuildingDenseIndex,
  data: {
    count: number;
    arr: UtilDemandArrays;
    maxDist: number;
    order: Int32Array;
    compCount: number;
  },
  remByComp: Int32Array,
  targets: { mask: Uint8Array; flagBuf: Uint16Array; flagBit: number },
): SingleUtilityAllocOutcome {
  const usedByComp = new Int32Array(data.compCount);
  const exhaustedByComp = new Uint8Array(data.compCount);
  const suppliedByComp: number[][] = Array.from({ length: data.compCount }, () => []);
  if (data.count === 0) {
    return { usedTotal: 0, suppliedCount: 0, usedByComp, suppliedByComp, exhaustedByComp };
  }
  buildSortedUtilityOrder(data.count, data.arr.dist, data.maxDist, data.order);
  let usedTotal = 0;
  let suppliedCount = 0;
  for (let i = 0; i < data.count; i++) {
    const k = i32At(data.order, i);
    const comp = i32At(data.arr.comp, k);
    if ((exhaustedByComp[comp] ?? 0) !== 0) continue;
    const usage = i32At(data.arr.usage, k);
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
    const slot = i32At(data.arr.slots, k);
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

function expandBfsNeighbors(
  cur: number,
  nextDist: number,
  dxArr: Int8Array,
  dyArr: Int8Array,
  tail: number,
): number {
  const cx = cur & 255;
  const cy = cur >> 8;
  let nextTail = tail;
  for (let k = 0; k < dxArr.length; k++) {
    const nx = cx + i8At(dxArr, k);
    const ny = cy + i8At(dyArr, k);
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const nIdx = (ny << 8) | nx;
    if (i16At(BFS_DIST, nIdx) !== -1) continue;
    BFS_DIST[nIdx] = nextDist;
    BFS_QUEUE[nextTail] = nIdx;
    nextTail += 1;
  }
  return nextTail;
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

function pushUtilityDemand(
  arr: UtilDemandArrays,
  curCount: number,
  curMaxDist: number,
  entry: { slot: number; comp: number; dist: number; usage: number },
): { count: number; maxDist: number } {
  if (entry.dist >= ROAD_DIST_INF) return { count: curCount, maxDist: curMaxDist };
  arr.slots[curCount] = entry.slot;
  arr.comp[curCount] = entry.comp;
  arr.dist[curCount] = entry.dist;
  arr.usage[curCount] = entry.usage;
  return {
    count: curCount + 1,
    maxDist: entry.dist > curMaxDist ? entry.dist : curMaxDist,
  };
}

interface DemandCounts {
  wCount: number;
  wMaxDist: number;
  pCount: number;
  pMaxDist: number;
  gCount: number;
  gMaxDist: number;
  readonly buf: UtilScratchBuffers;
}

function collectBuildingUtilityDemands(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
  shortest: Record<UtilityResourceCategory, ReturnType<typeof runMultiSourceRoadDijkstra>>,
  config: BalanceConfig,
): DemandCounts {
  const buf = ensureUtilScratchCapacity(Math.max(16, index.count));
  buf.flagBuf.fill(0, 0, index.count);
  let wCount = 0;
  let wMaxDist = 0;
  let pCount = 0;
  let pMaxDist = 0;
  let gCount = 0;
  let gMaxDist = 0;

  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (!contact || contact.componentId < 0) continue;
    const usage = computeBuildingUtilityUsage(b, config);
    const comp = contact.componentId;

    const wNext = pushUtilityDemand(buf.water, wCount, wMaxDist, {
      slot,
      comp,
      dist: queryNearestSourceFromContact(shortest.water, contact).dist,
      usage,
    });
    wCount = wNext.count;
    wMaxDist = wNext.maxDist;

    if (u8At(index.requiresPower, slot) !== 0) {
      const pNext = pushUtilityDemand(buf.power, pCount, pMaxDist, {
        slot,
        comp,
        dist: queryNearestSourceFromContact(shortest.power, contact).dist,
        usage,
      });
      pCount = pNext.count;
      pMaxDist = pNext.maxDist;
    }

    if (b.type === 'residential') {
      const gNext = pushUtilityDemand(buf.gas, gCount, gMaxDist, {
        slot,
        comp,
        dist: queryNearestSourceFromContact(shortest.gas, contact).dist,
        usage,
      });
      gCount = gNext.count;
      gMaxDist = gNext.maxDist;
    }
  }
  return { wCount, wMaxDist, pCount, pMaxDist, gCount, gMaxDist, buf };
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

function allocateThreeUtilitiesAndPropagate(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
  plants: CollectedPlants,
  config: BalanceConfig,
): Record<UtilityResourceCategory, SingleUtilityAllocOutcome> {
  const graph = state.roadGraph;
  const shortest = {
    water: runMultiSourceRoadDijkstra(graph, plants.seeds.water),
    power: runMultiSourceRoadDijkstra(graph, plants.seeds.power),
    gas: runMultiSourceRoadDijkstra(graph, plants.seeds.gas),
  };
  const d = collectBuildingUtilityDemands(state, index, lookup, shortest, config);
  const compCount = graph.componentCount;
  const water = allocateSingleUtilityFlat(
    index,
    { count: d.wCount, arr: d.buf.water, maxDist: d.wMaxDist, order: d.buf.sortedOrder, compCount },
    plants.capByComp.water,
    { mask: state.waterMask, flagBuf: d.buf.flagBuf, flagBit: BUILDING_SERVICE_FLAG.WATER },
  );
  const power = allocateSingleUtilityFlat(
    index,
    { count: d.pCount, arr: d.buf.power, maxDist: d.pMaxDist, order: d.buf.sortedOrder, compCount },
    plants.capByComp.power,
    { mask: state.powerMask, flagBuf: d.buf.flagBuf, flagBit: BUILDING_SERVICE_FLAG.POWER },
  );
  const gas = allocateSingleUtilityFlat(
    index,
    { count: d.gCount, arr: d.buf.gas, maxDist: d.gMaxDist, order: d.buf.sortedOrder, compCount },
    plants.capByComp.gas,
    { mask: state.gasMask, flagBuf: d.buf.flagBuf, flagBit: BUILDING_SERVICE_FLAG.GAS },
  );
  applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG_UTILITY_MASK, d.buf.flagBuf);
  propagateEmptyZoneUtilityMask(
    state,
    lookup,
    { remByComp: plants.capByComp.water, exhaustedByComp: water.exhaustedByComp },
    state.waterMask,
    config,
  );
  propagateEmptyZoneUtilityMask(
    state,
    lookup,
    { remByComp: plants.capByComp.power, exhaustedByComp: power.exhaustedByComp },
    state.powerMask,
    config,
  );
  propagateEmptyZoneUtilityMask(
    state,
    lookup,
    { remByComp: plants.capByComp.gas, exhaustedByComp: gas.exhaustedByComp },
    state.gasMask,
    config,
  );
  return { water, power, gas };
}

/**
 * 按路网连通分片重算全城水、电、燃气供应与垃圾处理汇总，并刷新 `waterMask`、`powerMask`、`gasMask` 与 `buildingServiceFlags`。
 */
export function recomputeUtilities(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilitiesSummary {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  const index = getBuildingDenseIndex(state);
  state.waterMask.fill(0);
  state.powerMask.fill(0);
  state.gasMask.fill(0);

  if (graph.componentCount === 0) {
    const buf = ensureUtilScratchCapacity(Math.max(1, index.count));
    buf.flagBuf.fill(0, 0, index.count);
    applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG_UTILITY_MASK, buf.flagBuf);
    const { summary, plantUsage } = buildEmptyUtilitiesSummary(state, config);
    cache.plantUsageById = plantUsage;
    cache.lastUtilitiesSummary = summary;
    state.utilitiesDirty = false;
    return summary;
  }

  const lookup = getCachedRoadTileGraphLookup(state);
  const plants = collectUtilityPlants(state, lookup, graph.componentCount, config);
  const outcomes = allocateThreeUtilitiesAndPropagate(state, index, lookup, plants, config);
  const waste = computeWasteStatus(state, config);
  const summary: UtilitiesSummary = {
    waterCapacityTotal: plants.capacityTotal.water,
    waterUsedTotal: outcomes.water.usedTotal,
    powerCapacityTotal: plants.capacityTotal.power,
    powerUsedTotal: outcomes.power.usedTotal,
    gasCapacityTotal: plants.capacityTotal.gas,
    gasUsedTotal: outcomes.gas.usedTotal,
    wateredBuildingCount: outcomes.water.suppliedCount,
    poweredBuildingCount: outcomes.power.suppliedCount,
    gassedBuildingCount: outcomes.gas.suppliedCount,
    wasteCapacityTotal: waste.totalCapacity,
    wasteHandledPopulation: waste.handledPopulation,
    wasteUnhandledPopulation: waste.unhandledPopulation,
    wasteShortfallBps: waste.shortfallBps,
    wasteHandlingRateBps: waste.handlingRateBps,
    connectedWasteTileCount: waste.connectedTileCount,
    disconnectedPlantIds: plants.disconnectedIds,
  };
  cache.plantUsageById = buildPlantUsageMap(plants.records, outcomes);
  cache.lastUtilitiesSummary = summary;
  state.utilitiesDirty = false;
  state.zoneCandidatesDirty = true;
  return summary;
}

/** 仅在水电燃气或路网标脏时重算，稳态 O(1) 返回缓存汇总。 */
export function ensureUtilitiesFresh(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilitiesSummary {
  const cache = getOrCreateEnvUtilitiesCache(state);
  if (!state.utilitiesDirty && !state.roadGraphDirty && cache.lastUtilitiesSummary) {
    return cache.lastUtilitiesSummary;
  }
  return recomputeUtilities(state, config);
}

/** 查询单座水厂/电厂/燃气厂的估算已用容量与该连通片供到的建筑 ID 列表（供 E7 气泡展示）。 */
export function getUtilityPlantUsage(
  state: CitySimState,
  facilityId: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilityPlantUsageInfo | undefined {
  ensureUtilitiesFresh(state, config);
  return getOrCreateEnvUtilitiesCache(state).plantUsageById.get(facilityId);
}

/** 注入拥堵尾气源并标脏动态环境层（供 #33 交通拥堵直接写入尾气通道）。 */
export function setCongestionExhaustSources(
  state: CitySimState,
  sources: readonly CongestionExhaustSource[] | undefined,
): void {
  getOrCreateEnvUtilitiesCache(state).exhaustSources = sources;
  state.envDynamicDirty = true;
}

function addMultiSourceLinearBfsBonus(
  seedCount: number,
  radius: number,
  centerScore: number,
  accum: Int32Array,
): void {
  if (seedCount === 0 || radius <= 0 || centerScore === 0) return;
  let head = 0;
  let tail = seedCount;
  while (head < tail) {
    const cur = u16At(BFS_QUEUE, head);
    head += 1;
    const d = i16At(BFS_DIST, cur);
    const delta = Math.trunc((centerScore * (radius - d)) / radius);
    if (delta !== 0) {
      accum[cur] = i32At(accum, cur) + delta;
    }
    if (d + 1 < radius) {
      tail = expandBfsNeighbors(cur, d + 1, ORTHO_DX, ORTHO_DY, tail);
    }
  }
}

function seedTilesIntoBfs(tiles: readonly number[], tail: number): number {
  let nextTail = tail;
  for (const idx of tiles) {
    if (idx >= 0 && idx < SIM_TILE_COUNT && i16At(BFS_DIST, idx) === -1) {
      BFS_DIST[idx] = 0;
      BFS_QUEUE[nextTail] = idx;
      nextTail += 1;
    }
  }
  return nextTail;
}

/** 水边和森林的绿化分；建成的环岛中间有绿岛，中心格算一格森林。 */
function applyWaterAndForestEnv(
  state: CitySimState,
  terrain: SimTerrainView,
  roundaboutCenters: readonly number[],
  target: Int32Array,
  config: BalanceConfig,
): void {
  const { waterEdge, forest } = config.growth.environment.sources;

  BFS_DIST.fill(-1);
  let wTail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (isWaterSurface(terrain.surface[tile] ?? 0)) {
      BFS_DIST[tile] = 0;
      BFS_QUEUE[wTail] = tile;
      wTail += 1;
    }
  }
  addMultiSourceLinearBfsBonus(wTail, waterEdge.radius, waterEdge.centerScore, target);

  BFS_DIST.fill(-1);
  let fTail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (hasForestAt(terrain, state.clearedForestBits, tile)) {
      BFS_DIST[tile] = 0;
      BFS_QUEUE[fTail] = tile;
      fTail += 1;
    }
  }
  fTail = seedTilesIntoBfs(roundaboutCenters, fTail);
  addMultiSourceLinearBfsBonus(fTail, forest.radius, forest.centerScore, target);
}

function applyConnectedParkGreenEnv(
  state: CitySimState,
  terrain: SimTerrainView | undefined,
  config: BalanceConfig,
): void {
  const parkSrc = config.growth.environment.sources.park;
  const clusters = analyzeParkClusters(state, terrain, config);
  if (clusters.length === 0) return;
  BFS_DIST.fill(-1);
  let tail = 0;
  for (const cluster of clusters) {
    if (!cluster.connected) continue;
    tail = seedTilesIntoBfs(cluster.tiles, tail);
  }
  addMultiSourceLinearBfsBonus(tail, parkSrc.radius, parkSrc.centerScore, ENV_GREEN_ACCUM);
}

function stampCircleInterior(grid: Int32Array, base: number, table: StampedScoreTable): void {
  const offsets = table.offset;
  const delta = table.delta;
  const len = table.length;
  for (let i = 0; i < len; i++) {
    const idx = base + (offsets[i] ?? 0);
    grid[idx] = (grid[idx] ?? 0) + (delta[i] ?? 0);
  }
}

function stampCircleClipped(
  grid: Int32Array,
  cx: number,
  cy: number,
  table: StampedScoreTable,
): void {
  const dxArr = table.dx;
  const dyArr = table.dy;
  const delta = table.delta;
  const len = table.length;
  for (let i = 0; i < len; i++) {
    const nx = cx + (dxArr[i] ?? 0);
    const ny = cy + (dyArr[i] ?? 0);
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const idx = (ny << 8) | nx;
    grid[idx] = (grid[idx] ?? 0) + (delta[i] ?? 0);
  }
}

function stampCircleScore(
  grid: Int32Array,
  cx: number,
  cy: number,
  radius: number,
  centerScore: number,
): void {
  if (radius <= 0 || centerScore === 0) return;
  const table = getStampedScoreTable(radius, centerScore);
  if (cx >= radius && cx < SIM_MAP_SIZE - radius && cy >= radius && cy < SIM_MAP_SIZE - radius) {
    stampCircleInterior(grid, (cy << 8) | cx, table);
  } else {
    stampCircleClipped(grid, cx, cy, table);
  }
}

function zeroCircleGrid(grid: Int32Array, cx: number, cy: number, radius: number): void {
  const r2 = radius * radius;
  const x0 = Math.max(0, cx - radius);
  const x1 = Math.min(SIM_MAP_SIZE - 1, cx + radius);
  const y0 = Math.max(0, cy - radius);
  const y1 = Math.min(SIM_MAP_SIZE - 1, cy + radius);
  for (let y = y0; y <= y1; y++) {
    const dy = y - cy;
    const dy2 = dy * dy;
    const row = y << 8;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      if (dx * dx + dy2 <= r2) {
        grid[row | x] = 0;
      }
    }
  }
}

function resolvePollutionSpecByCode(
  code: number,
  config: BalanceConfig,
): { radius: number; centerScore: number } | undefined {
  if (code === 0) return undefined;
  const s = config.growth.environment.sources;
  if (code === 3) return s.heavyIndustrialPollution;
  if (code === 2) return s.mediumIndustrialPollution;
  return s.lightIndustrialPollution;
}

function resolveWetlandZeroRadius(config: BalanceConfig): number {
  const spec = findRewardBuilding('wetland_park', config);
  const mod = spec?.modifiers.find(
    (m) => m.modifierType === 'zero_radius' && m.target === 'industrial_pollution',
  );
  return mod ? mod.value : 16;
}

function applyConnectedWetlandClear(state: CitySimState, config: BalanceConfig): void {
  const radius = resolveWetlandZeroRadius(config);
  for (const fac of getConnectedRewardBuildings(state, config)) {
    if (fac.subtype !== 'wetland_park') continue;
    zeroCircleGrid(
      IND_POLL_GRID,
      fac.anchorX + (fac.width >> 1),
      fac.anchorY + (fac.depth >> 1),
      radius,
    );
  }
}

function stampIndustrialBuildingsPollution(
  state: CitySimState,
  ecoMultBps: number,
  config: BalanceConfig,
): boolean {
  const index = getBuildingDenseIndex(state);
  let any = false;
  for (let i = 0; i < index.employerSlots.length; i++) {
    const slot = i32At(index.employerSlots, i);
    const src = resolvePollutionSpecByCode(u8At(index.pollutionCode, slot), config);
    if (!src) continue;
    const b = index.all[slot];
    if (!b || !isObjectOperational(b.status)) continue;
    any = true;
    const scaled = -mulDivFloor(Math.abs(src.centerScore), ecoMultBps, BPS_SCALE);
    stampCircleScore(
      IND_POLL_GRID,
      b.anchorX + (b.width >> 1),
      b.anchorY + (b.depth >> 1),
      src.radius,
      scaled,
    );
  }
  return any;
}

function stampThermalPlantsPollution(
  state: CitySimState,
  lookup: RoadTileGraphLookup,
  ecoMultBps: number,
  config: BalanceConfig,
): boolean {
  const thermalSrc = config.growth.environment.sources.mediumIndustrialPollution;
  const thermalScaled = -mulDivFloor(Math.abs(thermalSrc.centerScore), ecoMultBps, BPS_SCALE);
  let any = false;
  for (const fac of state.facilities.values()) {
    if (!isThermalPowerPlant(fac) || !findRectRoadContact(lookup, fac)) continue;
    any = true;
    stampCircleScore(
      IND_POLL_GRID,
      fac.anchorX + (fac.width >> 1),
      fac.anchorY + (fac.depth >> 1),
      thermalSrc.radius,
      thermalScaled,
    );
  }
  return any;
}

function applyWasteAndZooPollution(state: CitySimState, config: BalanceConfig): void {
  const s = config.growth.environment.sources;
  const wasteClusters = analyzeWasteClusters(state, config);
  if (wasteClusters.length > 0) {
    BFS_DIST.fill(-1);
    let wTail = 0;
    for (const c of wasteClusters) {
      if (c.connected) wTail = seedTilesIntoBfs(c.tiles, wTail);
    }
    addMultiSourceLinearBfsBonus(
      wTail,
      s.wasteLandPollution.radius,
      s.wasteLandPollution.centerScore,
      ENV_POLL_ACCUM,
    );
  }
  for (const fac of getConnectedRewardBuildings(state, config)) {
    if (fac.subtype !== 'zoo') continue;
    stampCircleScore(
      ENV_POLL_ACCUM,
      fac.anchorX + (fac.width >> 1),
      fac.anchorY + (fac.depth >> 1),
      s.zooOdor.radius,
      s.zooOdor.centerScore,
    );
  }
}

function applyPollutionChannel(
  state: CitySimState,
  lookup: RoadTileGraphLookup,
  config: BalanceConfig,
): void {
  IND_POLL_GRID.fill(0);
  ENV_POLL_ACCUM.fill(0);
  const ecoMultBps = getStateRewardMultiplyBps(state, 'industrial_pollution', config);
  const hasInd = stampIndustrialBuildingsPollution(state, ecoMultBps, config);
  const hasThermal = stampThermalPlantsPollution(state, lookup, ecoMultBps, config);
  if (hasInd || hasThermal) {
    applyConnectedWetlandClear(state, config);
    ENV_POLL_ACCUM.set(IND_POLL_GRID);
  }
  applyWasteAndZooPollution(state, config);
}

function seedHighwayTilesToBfs(state: CitySimState): number {
  const { roads } = state;
  let hwTail = 0;
  for (let slot = 0; slot < roads.count; slot++) {
    if ((roads.grade[slot] ?? 0) !== ROAD_GRADE_CODE.HIGHWAY) continue;
    if (!isObjectOperational(decodeObjectStatus(roads.status[slot] ?? 0))) continue;
    const tiles = getRoadSegmentTiles(state, slot);
    for (let i = 0; i < tiles.length; i++) {
      const t = u16At(tiles, i);
      if (i16At(BFS_DIST, t) !== -1) continue;
      BFS_DIST[t] = 0;
      BFS_QUEUE[hwTail] = t;
      hwTail += 1;
    }
  }
  return hwTail;
}

function applyHighwayAndRailNoise(state: CitySimState, config: BalanceConfig): void {
  const s = config.growth.environment.sources;
  BFS_DIST.fill(-1);
  addMultiSourceLinearBfsBonus(
    seedHighwayTilesToBfs(state),
    s.highwayNoise.radius,
    s.highwayNoise.centerScore,
    ENV_NOISE_ACCUM,
  );
  if (state.rails.size === 0) return;
  BFS_DIST.fill(-1);
  let railTail = 0;
  for (const rail of state.rails.values()) {
    railTail = seedTilesIntoBfs(rail.tiles, railTail);
  }
  addMultiSourceLinearBfsBonus(
    railTail,
    s.railNoise.radius,
    s.railNoise.centerScore,
    ENV_NOISE_ACCUM,
  );
}

function stampRectDirectScore(grid: Int32Array, fac: SyncFacilityObject, delta: number): void {
  for (let dy = 0; dy < fac.depth; dy++) {
    const y = fac.anchorY + dy;
    if (y < 0 || y >= SIM_MAP_SIZE) continue;
    const row = y << 8;
    for (let dx = 0; dx < fac.width; dx++) {
      const x = fac.anchorX + dx;
      if (x < 0 || x >= SIM_MAP_SIZE) continue;
      const idx = row | x;
      grid[idx] = i32At(grid, idx) + delta;
    }
  }
}

function applyTransportFacilityNoise(state: CitySimState, config: BalanceConfig): void {
  const s = config.growth.environment.sources;
  for (const fac of state.facilities.values()) {
    if (!isObjectOperational(fac.status)) continue;
    if (fac.kind === 'transport_facility' && AIRPORT_SUBTYPES.has(fac.subtype)) {
      stampCircleScore(
        ENV_NOISE_ACCUM,
        fac.anchorX + (fac.width >> 1),
        fac.anchorY + (fac.depth >> 1),
        s.airportNoise.radius,
        s.airportNoise.centerScore,
      );
    } else if (
      fac.kind === 'metro_station' ||
      (fac.kind === 'transport_facility' && METRO_STATION_SUBTYPES.has(fac.subtype))
    ) {
      stampRectDirectScore(ENV_NOISE_ACCUM, fac, s.metroUnderground.centerScore);
    }
  }
}

/** 地铁线只影响正上方的格子，不向外扩散。 */
function applyMetroLineNoise(state: CitySimState, config: BalanceConfig): void {
  const { centerScore } = config.growth.environment.sources.metroUnderground;
  for (const tile of collectMetroUndergroundTiles(state)) {
    ENV_NOISE_ACCUM[tile] = i32At(ENV_NOISE_ACCUM, tile) + centerScore;
  }
}

function resolveRewardNoiseSource(
  subtype: string,
  config: BalanceConfig,
): { radius: number; centerScore: number } | undefined {
  const s = config.growth.environment.sources;
  if (subtype === 'stadium') return s.stadiumNoise;
  if (subtype === 'logistics_park') return s.logisticsParkNoise;
  if (subtype === 'amusement_park') return s.amusementParkNoise;
  return undefined;
}

function applyNoiseChannel(state: CitySimState, config: BalanceConfig): void {
  ENV_NOISE_ACCUM.fill(0);
  applyHighwayAndRailNoise(state, config);
  applyTransportFacilityNoise(state, config);
  applyMetroLineNoise(state, config);

  for (const fac of getConnectedRewardBuildings(state, config)) {
    const src = resolveRewardNoiseSource(fac.subtype, config);
    if (!src) continue;
    stampCircleScore(
      ENV_NOISE_ACCUM,
      fac.anchorX + (fac.width >> 1),
      fac.anchorY + (fac.depth >> 1),
      src.radius,
      src.centerScore,
    );
  }

  const noiseMultBps = getStateRewardMultiplyBps(state, 'citywide_noise', config);
  if (noiseMultBps === BPS_SCALE) return;
  for (let i = 0; i < SIM_TILE_COUNT; i++) {
    const v = i32At(ENV_NOISE_ACCUM, i);
    if (v < 0) ENV_NOISE_ACCUM[i] = -mulDivFloor(-v, noiseMultBps, BPS_SCALE);
  }
}

function applyExhaustChannel(
  sources: readonly CongestionExhaustSource[] | undefined,
  config: BalanceConfig,
): void {
  ENV_EXHAUST_ACCUM.fill(0);
  if (!sources || sources.length === 0) return;
  const exhaustCfg = config.growth.environment.sources.congestionExhaustMax;
  const minBps = config.traffic.congestion.minBps;
  const spanBps = Math.max(1, config.traffic.congestion.maxBps - minBps);
  const maxAbs = Math.abs(exhaustCfg.centerScore);

  for (const item of sources) {
    if (item.tileIndex < 0 || item.tileIndex >= SIM_TILE_COUNT) continue;
    if (item.congestionBps <= minBps) continue;
    const ratioBps = clampInt(
      floorDiv((item.congestionBps - minBps) * BPS_SCALE, spanBps),
      0,
      BPS_SCALE,
    );
    const score = -mulDivFloor(maxAbs, ratioBps, BPS_SCALE);
    if (score === 0) continue;
    stampCircleScore(
      ENV_EXHAUST_ACCUM,
      item.tileIndex & 255,
      item.tileIndex >> 8,
      exhaustCfg.radius,
      score,
    );
  }
}

function updateBuildingEnvAverages(state: CitySimState): void {
  const index = getBuildingDenseIndex(state);
  const envGrid = state.envScoreGrid;
  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b) continue;
    let sum = 0;
    const area = Math.max(1, b.width * b.depth);
    for (let dy = 0; dy < b.depth; dy++) {
      const row = (b.anchorY + dy) * SIM_MAP_SIZE;
      for (let dx = 0; dx < b.width; dx++) {
        sum += i16At(envGrid, row + b.anchorX + dx);
      }
    }
    const rt = getOrInitDenseRuntime(state, index, slot);
    rt.envAvg = Math.trunc(sum / area);
  }
  getOrCreateEnvUtilitiesCache(state).lastEnvAvgVersion = index.version;
}

/** 重算水边、森林和绿岛的静态基线；`roundaboutCenters` 是按最新路网图列出的建成环岛。 */
function rebuildEnvTerrainBaseline(
  state: CitySimState,
  terrain: SimTerrainView,
  roundaboutCenters: readonly number[],
  config: BalanceConfig,
): void {
  const cache = getOrCreateEnvUtilitiesCache(state);
  cache.terrainBaseGrid.fill(0);
  applyWaterAndForestEnv(state, terrain, roundaboutCenters, cache.terrainBaseGrid, config);
  cache.terrainRef = terrain;
  cache.terrainBuilt = true;
  cache.roundaboutCenters = roundaboutCenters;
  state.envTerrainDirty = false;
  state.envDynamicDirty = true;
}

function rebuildEnvDynamicLayer(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  const lookup = getCachedRoadTileGraphLookup(state);

  ENV_GREEN_ACCUM.set(cache.terrainBaseGrid);
  applyConnectedParkGreenEnv(state, terrain, config);
  applyPollutionChannel(state, lookup, config);
  applyNoiseChannel(state, config);
  applyExhaustChannel(cache.exhaustSources, config);

  const citywideBonus = clampInt(
    sumStateRewardAddBonus(state, 'citywide_env', config),
    0,
    config.growth.environment.maxCitywideRewardBonus,
  );
  const greenGrid = state.envGreenGrid;
  const noiseGrid = state.envNoiseGrid;
  const pollGrid = state.envPollutionGrid;
  const exhaustGrid = state.envExhaustGrid;
  const envGrid = state.envScoreGrid;

  for (let i = 0; i < SIM_TILE_COUNT; i++) {
    const g = clampInt(i32At(ENV_GREEN_ACCUM, i), MIN_INT16, MAX_INT16);
    const n = clampInt(i32At(ENV_NOISE_ACCUM, i), MIN_INT16, MAX_INT16);
    const p = clampInt(i32At(ENV_POLL_ACCUM, i), MIN_INT16, MAX_INT16);
    const e = clampInt(i32At(ENV_EXHAUST_ACCUM, i), MIN_INT16, MAX_INT16);
    greenGrid[i] = g;
    noiseGrid[i] = n;
    pollGrid[i] = p;
    exhaustGrid[i] = e;
    envGrid[i] = clampInt(g + n + p + e + citywideBonus, MIN_INT16, MAX_INT16);
  }
  updateBuildingEnvAverages(state);
  cache.lastTransitLinesVersion = state.transitLinesVersion;
  state.envDynamicDirty = false;
  state.zoneCandidatesDirty = true;
}

/** 仅在地形首次绑定、森林位图或建成的环岛变化时重算水边+森林静态基线场（稳态只比较环岛）。 */
export function ensureEnvTerrainFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  const centers = listBuiltRoundabouts(state);
  const hasSameRoundabouts =
    centers.length === cache.roundaboutCenters.length &&
    centers.every((center, index) => center === cache.roundaboutCenters[index]);
  if (
    state.envTerrainDirty ||
    !cache.terrainBuilt ||
    cache.terrainRef !== terrain ||
    !hasSameRoundabouts
  ) {
    rebuildEnvTerrainBaseline(state, terrain, centers, config);
  }
}

/** 仅在污染/噪音/绿化/设施源或线路变化时叠加四通道动态环境层并刷新建筑 `envAvg`（稳态不重算）。 */
export function ensureEnvDynamicFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  // 重算静态基线会先更新路网图、清掉它的脏标记，所以要提前记下路网有没有变
  const roadsChanged = state.roadGraphDirty;
  ensureEnvTerrainFresh(state, terrain, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  const linesChanged = cache.lastTransitLinesVersion !== state.transitLinesVersion;
  if (state.envDynamicDirty || roadsChanged || linesChanged) {
    rebuildEnvDynamicLayer(state, terrain, config);
    return;
  }
  if (cache.lastEnvAvgVersion !== state.buildingsVersion) {
    updateBuildingEnvAverages(state);
  }
}

/**
 * 全量重算 256×256 四通道环境场与综合 `state.envScoreGrid`，并更新每栋建筑占地环境均值 `runtime.envAvg`。
 */
export function recomputeEnvironmentField(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  exhaustSources?: readonly CongestionExhaustSource[],
): void {
  if (exhaustSources !== undefined) {
    getOrCreateEnvUtilitiesCache(state).exhaustSources = exhaustSources;
  }
  ensureRoadGraphFresh(state, config);
  rebuildEnvTerrainBaseline(state, terrain, listBuiltRoundabouts(state), config);
  rebuildEnvDynamicLayer(state, terrain, config);
}

/**
 * 根据住宅占地环境均值与博物馆放宽规则，推导该住宅允许的最高住户收入星级（1..4）。
 */
export function getResidentialEnvIncomeStarCap(
  envAvg: number,
  hasMuseum: boolean,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const thresholds = config.growth.environment.envIncomeStarThresholds;
  const relax = hasMuseum ? config.growth.environment.museumEnvThresholdRelax : 0;
  for (let star = 4; star >= 2; star--) {
    const req = (thresholds[star - 1] ?? 0) + relax;
    if (envAvg >= req) return star;
  }
  return 1;
}

/** 根据状态中是否拥有已连路博物馆推导单栋住宅允许的最高收入星级（1..4）。 */
export function getResidentialEnvIncomeStarCapForState(
  state: CitySimState,
  envAvg: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  return getResidentialEnvIncomeStarCap(
    envAvg,
    hasStateRewardBuilding(state, 'museum', config),
    config,
  );
}

function collectActiveMallSeeds(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
): RoadMultiSourceSeed[] {
  const mallSeeds: RoadMultiSourceSeed[] = [];
  for (let i = 0; i < index.employerSlots.length; i++) {
    const slot = i32At(index.employerSlots, i);
    if (u8At(index.isMall, slot) === 0) continue;
    const b = index.all[slot];
    if (b?.type !== 'commercial' || !isObjectOperational(b.status)) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (!contact) continue;
    mallSeeds.push({
      sourceId: b.id,
      segmentId: contact.segmentId,
      pos: contact.pos,
      nodeA: contact.nodeA,
      distA: contact.distA,
      nodeB: contact.nodeB,
      distB: contact.distB,
    });
  }
  return mallSeeds;
}

/**
 * 从所有在用商场门口节点出发跑一次截断多源最短路，标记可达住宅格到 `state.nearbyMallMask` 与 `buildingServiceFlags`。
 */
export function recomputeNearbyMallMask(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): NearbyMallSummary {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  const index = getBuildingDenseIndex(state);
  const buf = ensureUtilScratchCapacity(Math.max(1, index.count));
  buf.flagBuf.fill(0, 0, index.count);
  state.nearbyMallMask.fill(0);

  if (graph.nodeCount === 0) {
    applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG.NEARBY_MALL, buf.flagBuf);
    const empty: NearbyMallSummary = { activeMallCount: 0, coveredResidentialCount: 0 };
    state.nearbyMallDirty = false;
    cache.lastNearbyMallSummary = empty;
    return empty;
  }

  const lookup = getCachedRoadTileGraphLookup(state);
  const mallSeeds = collectActiveMallSeeds(state, index, lookup);
  if (mallSeeds.length === 0) {
    applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG.NEARBY_MALL, buf.flagBuf);
    const empty: NearbyMallSummary = { activeMallCount: 0, coveredResidentialCount: 0 };
    state.nearbyMallDirty = false;
    cache.lastNearbyMallSummary = empty;
    return empty;
  }

  const maxDist = config.growth.nearbyMallMaxRoadDistance;
  const shortest = runMultiSourceRoadDijkstra(graph, mallSeeds, maxDist);
  let coveredResidentialCount = 0;
  for (let i = 0; i < index.residentialSlots.length; i++) {
    const slot = i32At(index.residentialSlots, i);
    const b = index.all[slot];
    if (!b) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (contact && queryNearestSourceFromContact(shortest, contact).dist <= maxDist) {
      fillBuildingMask(state.nearbyMallMask, b);
      buf.flagBuf[slot] = BUILDING_SERVICE_FLAG.NEARBY_MALL;
      coveredResidentialCount += 1;
    }
  }
  applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG.NEARBY_MALL, buf.flagBuf);
  const summary: NearbyMallSummary = { activeMallCount: mallSeeds.length, coveredResidentialCount };
  state.nearbyMallDirty = false;
  cache.lastNearbyMallSummary = summary;
  return summary;
}

/** 仅在路网或建筑标脏时重算就近商场覆盖掩码，稳态直接返回缓存汇总（O(1)）。 */
export function ensureNearbyMallFresh(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): NearbyMallSummary {
  const cache = getOrCreateEnvUtilitiesCache(state);
  if (!state.nearbyMallDirty && !state.roadGraphDirty && cache.lastNearbyMallSummary) {
    return cache.lastNearbyMallSummary;
  }
  return recomputeNearbyMallMask(state, config);
}
