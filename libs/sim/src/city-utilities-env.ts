/**
 * 水电供应分配、环境场（O(65536) 多源距离场 + 预计算衰减圆）、就近商场与住宅基础满意度。
 *
 * 严格纯整数运算与确定性遍历，无浮点/随机/Date，复用定长 TypedArray 暂存区保证 256×256 毫秒级性能。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { decodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  computeBuildingUtilityUsage,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  getJobAssignmentsCache,
  getOrInitDenseRuntime,
  getSortedFacilities,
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
import { SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { hasForestAt, isWaterSurface } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { getZoneBrushDepth } from './zone-actions';

const MIN_INT16 = -32_768;
const MAX_INT16 = 32_767;
const MAX_BRUSH_DEPTH = 8;

const CHEBYSHEV_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const CHEBYSHEV_DY = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);

/** 满意度五档枚举值（0=很差, 1=差, 2=一般, 3=好, 4=很好）。 */
export type SatisfactionTier = 0 | 1 | 2 | 3 | 4;

/** 水电重算汇总结果。 */
export interface UtilitiesSummary {
  readonly waterCapacityTotal: number;
  readonly waterUsedTotal: number;
  readonly powerCapacityTotal: number;
  readonly powerUsedTotal: number;
  readonly wateredBuildingCount: number;
  readonly poweredBuildingCount: number;
}

/** 就近商场覆盖重算结果。 */
export interface NearbyMallSummary {
  readonly activeMallCount: number;
  readonly coveredResidentialCount: number;
}

/** 全城人口加权平均满意度汇总。 */
export interface CityAverageSatisfaction {
  readonly score: number;
  readonly tier: SatisfactionTier;
  readonly totalPopulation: number;
}

/** 单次住宅满意度刷新汇总。 */
export interface SatisfactionUpdateSummary {
  readonly updatedResidentialCount: number;
  readonly averageScore: number;
  readonly averageTier: SatisfactionTier;
}

/** 复用暂存区，避免 256×256 全图每次重算分配大数组。 */
const BFS_DIST = new Int16Array(SIM_TILE_COUNT);
const BFS_QUEUE = new Uint16Array(SIM_TILE_COUNT);
const IND_POLL_GRID = new Int32Array(SIM_TILE_COUNT);
const ENV_ACCUM_GRID = new Int32Array(SIM_TILE_COUNT);

const COUNTING_SORT_MAX_DIST = 4_096;
const UTIL_COUNT_BUCKETS = new Int32Array(COUNTING_SORT_MAX_DIST);

interface UtilScratchBuffers {
  waterSlots: Int32Array;
  waterComp: Int32Array;
  waterDist: Int32Array;
  waterUsage: Int32Array;
  powerSlots: Int32Array;
  powerComp: Int32Array;
  powerDist: Int32Array;
  powerUsage: Int32Array;
  sortedOrder: Int32Array;
}

const UTIL_SCRATCH: UtilScratchBuffers = {
  waterSlots: new Int32Array(16_384),
  waterComp: new Int32Array(16_384),
  waterDist: new Int32Array(16_384),
  waterUsage: new Int32Array(16_384),
  powerSlots: new Int32Array(16_384),
  powerComp: new Int32Array(16_384),
  powerDist: new Int32Array(16_384),
  powerUsage: new Int32Array(16_384),
  sortedOrder: new Int32Array(16_384),
};

function ensureUtilScratchCapacity(minCap: number): UtilScratchBuffers {
  if (UTIL_SCRATCH.waterSlots.length >= minCap) return UTIL_SCRATCH;
  let cap = UTIL_SCRATCH.waterSlots.length;
  while (cap < minCap) cap <<= 1;
  UTIL_SCRATCH.waterSlots = new Int32Array(cap);
  UTIL_SCRATCH.waterComp = new Int32Array(cap);
  UTIL_SCRATCH.waterDist = new Int32Array(cap);
  UTIL_SCRATCH.waterUsage = new Int32Array(cap);
  UTIL_SCRATCH.powerSlots = new Int32Array(cap);
  UTIL_SCRATCH.powerComp = new Int32Array(cap);
  UTIL_SCRATCH.powerDist = new Int32Array(cap);
  UTIL_SCRATCH.powerUsage = new Int32Array(cap);
  UTIL_SCRATCH.sortedOrder = new Int32Array(cap);
  return UTIL_SCRATCH;
}

interface CityEnvUtilitiesCache {
  readonly terrainBaseGrid: Int32Array;
  terrainRef: SimTerrainView | null;
  terrainBuilt: boolean;
  lastEnvAvgVersion: number;
  lastUtilitiesSummary: UtilitiesSummary | null;
  lastNearbyMallSummary: NearbyMallSummary | null;
}

const ENV_UTILITIES_CACHE = new WeakMap<CitySimState, CityEnvUtilitiesCache>();

function getOrCreateEnvUtilitiesCache(state: CitySimState): CityEnvUtilitiesCache {
  let cache = ENV_UTILITIES_CACHE.get(state);
  if (!cache) {
    cache = {
      terrainBaseGrid: new Int32Array(SIM_TILE_COUNT),
      terrainRef: null,
      terrainBuilt: false,
      lastEnvAvgVersion: -1,
      lastUtilitiesSummary: null,
      lastNearbyMallSummary: null,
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

type UtilityKind = 'water' | 'power';

const WATER_SUBTYPES: ReadonlyMap<string, 'waterPlant' | 'groundwaterPlant'> = new Map([
  ['waterPlant', 'waterPlant'],
  ['water_plant', 'waterPlant'],
  ['water', 'waterPlant'],
  ['groundwaterPlant', 'groundwaterPlant'],
  ['groundwater_plant', 'groundwaterPlant'],
]);

const POWER_SUBTYPES: ReadonlyMap<
  string,
  'thermalPowerPlant' | 'windPowerPlant' | 'solarPowerPlant'
> = new Map([
  ['thermalPowerPlant', 'thermalPowerPlant'],
  ['thermal_power_plant', 'thermalPowerPlant'],
  ['power', 'thermalPowerPlant'],
  ['windPowerPlant', 'windPowerPlant'],
  ['wind_power_plant', 'windPowerPlant'],
  ['solarPowerPlant', 'solarPowerPlant'],
  ['solar_power_plant', 'solarPowerPlant'],
]);

function classifyUtilityPlant(
  fac: SyncFacilityObject,
  config: BalanceConfig,
): { kind: UtilityKind; capacity: number } | undefined {
  if (fac.kind !== 'utility_plant' || !isObjectOperational(fac.status)) return undefined;
  const lvl = clampInt(fac.level - 1, 0, 2);
  const wKey = WATER_SUBTYPES.get(fac.subtype);
  if (wKey) {
    const tier = config.map.utilities[wKey][lvl];
    return tier ? { kind: 'water', capacity: tier.capacity } : undefined;
  }
  const pKey = POWER_SUBTYPES.get(fac.subtype);
  if (pKey) {
    const tier = config.map.utilities[pKey][lvl];
    return tier ? { kind: 'power', capacity: tier.capacity } : undefined;
  }
  return undefined;
}

function isThermalPowerPlant(fac: SyncFacilityObject): boolean {
  return (
    fac.kind === 'utility_plant' &&
    isObjectOperational(fac.status) &&
    (fac.subtype === 'thermalPowerPlant' ||
      fac.subtype === 'thermal_power_plant' ||
      fac.subtype === 'power')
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

function allocateSingleUtilityFlat(
  index: BuildingDenseIndex,
  data: {
    count: number;
    slots: Int32Array;
    comps: Int32Array;
    dists: Int32Array;
    usages: Int32Array;
    maxDist: number;
    order: Int32Array;
  },
  remByComp: Int32Array,
  mask: Uint8Array,
): { usedTotal: number; suppliedCount: number } {
  if (data.count === 0) return { usedTotal: 0, suppliedCount: 0 };
  buildSortedUtilityOrder(data.count, data.dists, data.maxDist, data.order);
  let usedTotal = 0;
  let suppliedCount = 0;
  for (let i = 0; i < data.count; i++) {
    const k = i32At(data.order, i);
    const comp = i32At(data.comps, k);
    const usage = i32At(data.usages, k);
    const rem = remByComp[comp] ?? 0;
    if (rem < usage) continue;
    remByComp[comp] = rem - usage;
    usedTotal += usage;
    suppliedCount += 1;
    const b = index.all[i32At(data.slots, k)];
    if (b) fillBuildingMask(mask, b);
  }
  return { usedTotal, suppliedCount };
}

function seedUtilityReachabilityBfs(lookup: RoadTileGraphLookup, remByComp: Int32Array): number {
  BFS_DIST.fill(-1);
  let tail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    const comp = lookup.componentId[tile] ?? -1;
    if (comp >= 0 && (remByComp[comp] ?? 0) > 0) {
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
  remByComp: Int32Array,
  mask: Uint8Array,
  config: BalanceConfig,
): void {
  if (state.zonePatches.length === 0) return;
  let tail = seedUtilityReachabilityBfs(lookup, remByComp);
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

function collectUtilityPlants(
  state: CitySimState,
  lookup: RoadTileGraphLookup,
  compCount: number,
  config: BalanceConfig,
): {
  waterCapByComp: Int32Array;
  powerCapByComp: Int32Array;
  waterSeeds: RoadMultiSourceSeed[];
  powerSeeds: RoadMultiSourceSeed[];
  waterCapacityTotal: number;
  powerCapacityTotal: number;
} {
  const waterCapByComp = new Int32Array(compCount);
  const powerCapByComp = new Int32Array(compCount);
  const waterSeeds: RoadMultiSourceSeed[] = [];
  const powerSeeds: RoadMultiSourceSeed[] = [];
  let waterCapacityTotal = 0;
  let powerCapacityTotal = 0;

  for (const fac of getSortedFacilities(state)) {
    const info = classifyUtilityPlant(fac, config);
    if (!info) continue;
    const contact = findRectRoadContact(lookup, fac);
    if (!contact || contact.componentId < 0) continue;
    const seed: RoadMultiSourceSeed = {
      sourceId: fac.id,
      segmentId: contact.segmentId,
      pos: contact.pos,
      nodeA: contact.nodeA,
      distA: contact.distA,
      nodeB: contact.nodeB,
      distB: contact.distB,
    };
    if (info.kind === 'water') {
      waterCapByComp[contact.componentId] =
        (waterCapByComp[contact.componentId] ?? 0) + info.capacity;
      waterCapacityTotal += info.capacity;
      waterSeeds.push(seed);
    } else {
      powerCapByComp[contact.componentId] =
        (powerCapByComp[contact.componentId] ?? 0) + info.capacity;
      powerCapacityTotal += info.capacity;
      powerSeeds.push(seed);
    }
  }

  return {
    waterCapByComp,
    powerCapByComp,
    waterSeeds,
    powerSeeds,
    waterCapacityTotal,
    powerCapacityTotal,
  };
}

function recordBuildingPowerDemand(
  buf: UtilScratchBuffers,
  pCount: number,
  pMaxDist: number,
  slot: number,
  entry: { comp: number; usage: number; dist: number },
): { pCount: number; pMaxDist: number } {
  if (entry.dist >= ROAD_DIST_INF) return { pCount, pMaxDist };
  buf.powerSlots[pCount] = slot;
  buf.powerComp[pCount] = entry.comp;
  buf.powerDist[pCount] = entry.dist;
  buf.powerUsage[pCount] = entry.usage;
  return { pCount: pCount + 1, pMaxDist: entry.dist > pMaxDist ? entry.dist : pMaxDist };
}

function collectBuildingUtilityDemands(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
  shortest: {
    water: ReturnType<typeof runMultiSourceRoadDijkstra>;
    power: ReturnType<typeof runMultiSourceRoadDijkstra>;
  },
  config: BalanceConfig,
): { wCount: number; wMaxDist: number; pCount: number; pMaxDist: number; buf: UtilScratchBuffers } {
  const buf = ensureUtilScratchCapacity(Math.max(16, index.count));
  let wCount = 0;
  let wMaxDist = 0;
  let pCount = 0;
  let pMaxDist = 0;
  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (!contact || contact.componentId < 0) continue;
    const usage = computeBuildingUtilityUsage(b, config);
    const wDist = queryNearestSourceFromContact(shortest.water, contact).dist;
    if (wDist < ROAD_DIST_INF) {
      buf.waterSlots[wCount] = slot;
      buf.waterComp[wCount] = contact.componentId;
      buf.waterDist[wCount] = wDist;
      buf.waterUsage[wCount] = usage;
      if (wDist > wMaxDist) wMaxDist = wDist;
      wCount += 1;
    }
    if (u8At(index.requiresPower, slot) !== 0) {
      const pDist = queryNearestSourceFromContact(shortest.power, contact).dist;
      const next = recordBuildingPowerDemand(buf, pCount, pMaxDist, slot, {
        comp: contact.componentId,
        usage,
        dist: pDist,
      });
      pCount = next.pCount;
      pMaxDist = next.pMaxDist;
    }
  }
  return { wCount, wMaxDist, pCount, pMaxDist, buf };
}

const EMPTY_UTILITIES_SUMMARY: UtilitiesSummary = {
  waterCapacityTotal: 0,
  waterUsedTotal: 0,
  powerCapacityTotal: 0,
  powerUsedTotal: 0,
  wateredBuildingCount: 0,
  poweredBuildingCount: 0,
};

function allocateCityUtilitiesFlat(
  index: BuildingDenseIndex,
  d: ReturnType<typeof collectBuildingUtilityDemands>,
  plants: ReturnType<typeof collectUtilityPlants>,
  state: CitySimState,
): {
  waterRes: { usedTotal: number; suppliedCount: number };
  powerRes: { usedTotal: number; suppliedCount: number };
} {
  const waterRes = allocateSingleUtilityFlat(
    index,
    {
      count: d.wCount,
      slots: d.buf.waterSlots,
      comps: d.buf.waterComp,
      dists: d.buf.waterDist,
      usages: d.buf.waterUsage,
      maxDist: d.wMaxDist,
      order: d.buf.sortedOrder,
    },
    plants.waterCapByComp,
    state.waterMask,
  );
  const powerRes = allocateSingleUtilityFlat(
    index,
    {
      count: d.pCount,
      slots: d.buf.powerSlots,
      comps: d.buf.powerComp,
      dists: d.buf.powerDist,
      usages: d.buf.powerUsage,
      maxDist: d.pMaxDist,
      order: d.buf.sortedOrder,
    },
    plants.powerCapByComp,
    state.powerMask,
  );
  return { waterRes, powerRes };
}

/**
 * 按路网连通分片重算全城水电供应并刷新 `state.waterMask` 与 `state.powerMask`。
 *
 * - 同分片内已连路且在用的水厂/电厂容量相加，沿路网由近到远分配给建筑（用量 = 占地 × 密度系数）；
 * - 有余量分片内贴路空分区格同步标记可达，供长新楼判定与 E12 缺水/缺电诊断。
 */
export function recomputeUtilities(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): UtilitiesSummary {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  state.waterMask.fill(0);
  state.powerMask.fill(0);
  if (graph.componentCount === 0) {
    state.utilitiesDirty = false;
    cache.lastUtilitiesSummary = EMPTY_UTILITIES_SUMMARY;
    return EMPTY_UTILITIES_SUMMARY;
  }

  const index = getBuildingDenseIndex(state);
  const lookup = getCachedRoadTileGraphLookup(state);
  const plants = collectUtilityPlants(state, lookup, graph.componentCount, config);
  const waterShortest = runMultiSourceRoadDijkstra(graph, plants.waterSeeds);
  const powerShortest = runMultiSourceRoadDijkstra(graph, plants.powerSeeds);
  const d = collectBuildingUtilityDemands(
    state,
    index,
    lookup,
    { water: waterShortest, power: powerShortest },
    config,
  );
  const { waterRes, powerRes } = allocateCityUtilitiesFlat(index, d, plants, state);
  propagateEmptyZoneUtilityMask(state, lookup, plants.waterCapByComp, state.waterMask, config);
  propagateEmptyZoneUtilityMask(state, lookup, plants.powerCapByComp, state.powerMask, config);

  const summary: UtilitiesSummary = {
    waterCapacityTotal: plants.waterCapacityTotal,
    waterUsedTotal: waterRes.usedTotal,
    powerCapacityTotal: plants.powerCapacityTotal,
    powerUsedTotal: powerRes.usedTotal,
    wateredBuildingCount: waterRes.suppliedCount,
    poweredBuildingCount: powerRes.suppliedCount,
  };
  state.utilitiesDirty = false;
  state.zoneCandidatesDirty = true;
  cache.lastUtilitiesSummary = summary;
  return summary;
}

/** 仅在水电或路网标脏时重算水电供应，稳态直接返回缓存汇总（O(1)）。 */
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

function applyWaterAndForestEnv(
  state: CitySimState,
  terrain: SimTerrainView,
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
  addMultiSourceLinearBfsBonus(fTail, forest.radius, forest.centerScore, target);
}

function seedParkFootprintToBfs(fac: SyncFacilityObject, tail: number): number {
  let nextTail = tail;
  for (let dy = 0; dy < fac.depth; dy++) {
    const row = (fac.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < fac.width; dx++) {
      const idx = row + fac.anchorX + dx;
      if (idx >= 0 && idx < SIM_TILE_COUNT && i16At(BFS_DIST, idx) === -1) {
        BFS_DIST[idx] = 0;
        BFS_QUEUE[nextTail] = idx;
        nextTail += 1;
      }
    }
  }
  return nextTail;
}

function applyParkEnv(state: CitySimState, config: BalanceConfig): void {
  const parkSrc = config.growth.environment.sources.park;
  BFS_DIST.fill(-1);
  let tail = 0;
  for (const fac of state.facilities.values()) {
    if (fac.kind === 'park' && isObjectOperational(fac.status)) {
      tail = seedParkFootprintToBfs(fac, tail);
    }
  }
  addMultiSourceLinearBfsBonus(tail, parkSrc.radius, parkSrc.centerScore, ENV_ACCUM_GRID);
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

function clearWetlandParkPollution(state: CitySimState): void {
  for (const fac of state.facilities.values()) {
    if (
      fac.kind === 'reward_building' &&
      fac.subtype === 'wetland_park' &&
      isObjectOperational(fac.status)
    ) {
      zeroCircleGrid(
        IND_POLL_GRID,
        fac.anchorX + (fac.width >> 1),
        fac.anchorY + (fac.depth >> 1),
        16,
      );
    }
  }
}

function applyIndustrialPollutionEnv(state: CitySimState, config: BalanceConfig): void {
  IND_POLL_GRID.fill(0);
  const ecoMultBps = hasStateRewardBuilding(state, 'eco_center') ? 7_000 : BPS_SCALE;
  const index = getBuildingDenseIndex(state);
  let anyPolluter = false;

  for (let i = 0; i < index.employerSlots.length; i++) {
    const slot = i32At(index.employerSlots, i);
    const code = u8At(index.pollutionCode, slot);
    if (code === 0) continue;
    const b = index.all[slot];
    if (!b || !isObjectOperational(b.status)) continue;
    const src = resolvePollutionSpecByCode(code, config);
    if (!src) continue;
    anyPolluter = true;
    const scaledScore = -mulDivFloor(Math.abs(src.centerScore), ecoMultBps, BPS_SCALE);
    stampCircleScore(
      IND_POLL_GRID,
      b.anchorX + (b.width >> 1),
      b.anchorY + (b.depth >> 1),
      src.radius,
      scaledScore,
    );
  }
  if (!anyPolluter) return;
  clearWetlandParkPollution(state);
  for (let i = 0; i < SIM_TILE_COUNT; i++) {
    ENV_ACCUM_GRID[i] = i32At(ENV_ACCUM_GRID, i) + i32At(IND_POLL_GRID, i);
  }
}

function applyFacilityPollutionAndNoiseEnv(state: CitySimState, config: BalanceConfig): void {
  const s = config.growth.environment.sources;
  const noiseMultBps = hasStateRewardBuilding(state, 'botanical_garden') ? 7_000 : BPS_SCALE;

  for (const fac of state.facilities.values()) {
    if (!isObjectOperational(fac.status)) continue;
    const cx = fac.anchorX + (fac.width >> 1);
    const cy = fac.anchorY + (fac.depth >> 1);
    if (fac.kind === 'waste_site') {
      stampCircleScore(
        ENV_ACCUM_GRID,
        cx,
        cy,
        s.wasteLandPollution.radius,
        s.wasteLandPollution.centerScore,
      );
    } else if (isThermalPowerPlant(fac)) {
      const th = s.mediumIndustrialPollution;
      stampCircleScore(ENV_ACCUM_GRID, cx, cy, th.radius, th.centerScore);
    } else if (fac.kind === 'reward_building') {
      applyRewardSideEffectEnv(fac.subtype, { cx, cy }, noiseMultBps, config);
    }
  }
}

function applyRewardSideEffectEnv(
  subtype: string,
  center: { cx: number; cy: number },
  noiseMultBps: number,
  config: BalanceConfig,
): void {
  const s = config.growth.environment.sources;
  const scaleNoise = (score: number): number =>
    -mulDivFloor(Math.abs(score), noiseMultBps, BPS_SCALE);
  if (subtype === 'stadium') {
    stampCircleScore(
      ENV_ACCUM_GRID,
      center.cx,
      center.cy,
      s.stadiumNoise.radius,
      scaleNoise(s.stadiumNoise.centerScore),
    );
  } else if (subtype === 'logistics_park') {
    stampCircleScore(
      ENV_ACCUM_GRID,
      center.cx,
      center.cy,
      s.logisticsParkNoise.radius,
      scaleNoise(s.logisticsParkNoise.centerScore),
    );
  } else if (subtype === 'amusement_park') {
    stampCircleScore(
      ENV_ACCUM_GRID,
      center.cx,
      center.cy,
      s.amusementParkNoise.radius,
      scaleNoise(s.amusementParkNoise.centerScore),
    );
  } else if (subtype === 'zoo') {
    stampCircleScore(ENV_ACCUM_GRID, center.cx, center.cy, s.zooOdor.radius, s.zooOdor.centerScore);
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

function rebuildEnvTerrainBaseline(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  const cache = getOrCreateEnvUtilitiesCache(state);
  cache.terrainBaseGrid.fill(0);
  applyWaterAndForestEnv(state, terrain, cache.terrainBaseGrid, config);
  cache.terrainRef = terrain;
  cache.terrainBuilt = true;
  state.envTerrainDirty = false;
  state.envDynamicDirty = true;
}

function rebuildEnvDynamicLayer(state: CitySimState, config: BalanceConfig): void {
  const cache = getOrCreateEnvUtilitiesCache(state);
  ENV_ACCUM_GRID.set(cache.terrainBaseGrid);
  applyParkEnv(state, config);
  applyIndustrialPollutionEnv(state, config);
  applyFacilityPollutionAndNoiseEnv(state, config);

  const citywideBonus = clampInt(
    sumStateRewardAddBonus(state, 'citywide_env', config),
    0,
    config.growth.environment.maxCitywideRewardBonus,
  );
  const envGrid = state.envScoreGrid;
  for (let i = 0; i < SIM_TILE_COUNT; i++) {
    envGrid[i] = clampInt(i32At(ENV_ACCUM_GRID, i) + citywideBonus, MIN_INT16, MAX_INT16);
  }
  updateBuildingEnvAverages(state);
  state.envDynamicDirty = false;
  state.zoneCandidatesDirty = true;
}

/** 仅在地形首次绑定或森林位图变化时重算水边+森林静态基线场（稳态 O(1)）。 */
export function ensureEnvTerrainFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  const cache = getOrCreateEnvUtilitiesCache(state);
  if (state.envTerrainDirty || !cache.terrainBuilt || cache.terrainRef !== terrain) {
    rebuildEnvTerrainBaseline(state, terrain, config);
  }
}

/** 仅在污染/绿化/设施源变化时叠加动态环境层并刷新建筑 `envAvg`（稳态 O(1)）。 */
export function ensureEnvDynamicFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  ensureEnvTerrainFresh(state, terrain, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  if (state.envDynamicDirty) {
    rebuildEnvDynamicLayer(state, config);
    return;
  }
  if (cache.lastEnvAvgVersion !== state.buildingsVersion) {
    updateBuildingEnvAverages(state);
  }
}

/**
 * 全量重算 256×256 环境场 `state.envScoreGrid` 并更新每栋建筑占地环境均值 `runtime.envAvg`。
 */
export function recomputeEnvironmentField(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  rebuildEnvTerrainBaseline(state, terrain, config);
  rebuildEnvDynamicLayer(state, config);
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
 * 从所有在用商场门口节点出发跑一次截断多源最短路，标记可达住宅格到 `state.nearbyMallMask`。
 */
export function recomputeNearbyMallMask(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): NearbyMallSummary {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvUtilitiesCache(state);
  state.nearbyMallMask.fill(0);
  if (graph.nodeCount === 0) {
    const empty: NearbyMallSummary = { activeMallCount: 0, coveredResidentialCount: 0 };
    state.nearbyMallDirty = false;
    cache.lastNearbyMallSummary = empty;
    return empty;
  }

  const index = getBuildingDenseIndex(state);
  const lookup = getCachedRoadTileGraphLookup(state);
  const mallSeeds = collectActiveMallSeeds(state, index, lookup);
  if (mallSeeds.length === 0) {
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
      coveredResidentialCount += 1;
    }
  }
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

/** 将满意度整数分（0..1000）映射为五档枚举（0=很差..4=很好）。 */
export function getSatisfactionTier(
  score: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SatisfactionTier {
  const t = config.growth.satisfaction.thresholds;
  if (score < t[0]) return 0;
  if (score < t[1]) return 1;
  if (score < t[2]) return 2;
  if (score < t[3]) return 3;
  return 4;
}

function rdI32Local(arr: Int32Array, idx: number): number {
  return arr[idx] ?? 0;
}

function clampLocal(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

interface RewardSatFlags {
  readonly baseCitywide: number;
  readonly zooBonus: number;
  readonly culturalBonus: number;
}

function computeRewardSatContribution(
  b: SyncBuilding,
  visualStars: number,
  totalPop: number,
  flags: RewardSatFlags,
  cap: number,
): number {
  let bonus = flags.baseCitywide;
  if (flags.zooBonus > 0 && visualStars <= 2) {
    bonus += flags.zooBonus;
  }
  if (flags.culturalBonus > 0 && totalPop > 0) {
    const highEdu = b.residentsByEdu[2] + b.residentsByEdu[3];
    bonus += Math.trunc((flags.culturalBonus * highEdu) / totalPop);
  }
  return bonus < 0 ? 0 : bonus > cap ? cap : bonus;
}

interface SatLoopParams {
  readonly waterMask: Uint8Array;
  readonly powerMask: Uint8Array;
  readonly nearbyMallMask: Uint8Array;
  readonly employed: Int32Array;
  readonly underemp2: Int32Array;
  readonly excessCommute: Int32Array;
  readonly basePlusTax: number;
  readonly missingWaterPenalty: number;
  readonly missingPowerPenalty: number;
  readonly nearbyMallBonus: number;
  readonly envPosPer10: number;
  readonly envPosCap: number;
  readonly envNegPer10Abs: number;
  readonly unempPenAbs: number;
  readonly u2PenAbs: number;
  readonly commPenPer10Abs: number;
  readonly commMaxPenAbs: number;
  readonly moveRatioBps: number;
  readonly minScore: number;
  readonly maxScore: number;
  readonly maxRewardBonus: number;
  readonly rewardFlags: RewardSatFlags;
  readonly hasRewards: boolean;
}

function buildSatLoopParams(
  state: CitySimState,
  index: BuildingDenseIndex,
  config: BalanceConfig,
): SatLoopParams {
  const satCfg = config.growth.satisfaction;
  const f = satCfg.factors;
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const rewardFlags: RewardSatFlags = {
    baseCitywide: sumStateRewardAddBonus(state, 'citywide_satisfaction', config),
    zooBonus: sumStateRewardAddBonus(state, 'satisfaction_star_1_2', config),
    culturalBonus: sumStateRewardAddBonus(state, 'satisfaction_edu_middle_uni', config),
  };
  return {
    waterMask: state.waterMask,
    powerMask: state.powerMask,
    nearbyMallMask: state.nearbyMallMask,
    employed: jobCache.resEmployed,
    underemp2: jobCache.resUnderemp2,
    excessCommute: jobCache.resExcessCommute,
    basePlusTax: satCfg.baseScore + f.residentialTaxDelta[state.taxByClass.residential],
    missingWaterPenalty: f.missingWaterPenalty,
    missingPowerPenalty: f.missingPowerPenalty,
    nearbyMallBonus: f.nearbyMallBonus,
    envPosPer10: f.envPositivePer10,
    envPosCap: f.envPositiveCap,
    envNegPer10Abs: Math.abs(f.envNegativePer10),
    unempPenAbs: Math.abs(f.unemployedPenalty),
    u2PenAbs: Math.abs(f.underemployedBy2PlusPenalty),
    commPenPer10Abs: Math.abs(f.commutePenaltyPer10Min),
    commMaxPenAbs: Math.abs(f.commuteMaxPenalty),
    moveRatioBps: satCfg.hourlyMoveRatioBps,
    minScore: satCfg.minScore,
    maxScore: satCfg.maxScore,
    maxRewardBonus: satCfg.maxCitywideRewardBonus,
    rewardFlags,
    hasRewards: (rewardFlags.baseCitywide | rewardFlags.zooBonus | rewardFlags.culturalBonus) !== 0,
  };
}

function computeEmpSatDeltaFast(p: SatLoopParams, slot: number, totalPop: number): number {
  const emp = rdI32Local(p.employed, slot);
  const unemp = totalPop > emp ? totalPop - emp : 0;
  let delta = unemp > 0 ? -Math.trunc((unemp * p.unempPenAbs) / totalPop) : 0;
  const u2 = rdI32Local(p.underemp2, slot);
  if (u2 > 0) delta -= Math.trunc((u2 * p.u2PenAbs) / totalPop);
  const ec = rdI32Local(p.excessCommute, slot);
  if (ec > 0 && emp > 0) {
    const pen = Math.trunc((Math.trunc(ec / emp) * p.commPenPer10Abs) / 10);
    delta -= pen < p.commMaxPenAbs ? pen : p.commMaxPenAbs;
  }
  return delta;
}

function computeResidentialTargetSatFast(
  p: SatLoopParams,
  b: SyncBuilding,
  slot: number,
  totalPop: number,
  rt: { readonly envAvg: number; readonly visualStars: number },
): number {
  const tile = (b.anchorY << 8) | b.anchorX;
  let target = p.basePlusTax;
  if (p.waterMask[tile] === 0) target += p.missingWaterPenalty;
  if (p.powerMask[tile] === 0) target += p.missingPowerPenalty;
  if (p.nearbyMallMask[tile] !== 0) target += p.nearbyMallBonus;
  const envAvg = rt.envAvg;
  if (envAvg > 0) {
    const pos = Math.trunc((envAvg * p.envPosPer10) / 10);
    target += pos < p.envPosCap ? pos : p.envPosCap;
  } else if (envAvg < 0) {
    target -= Math.trunc((-envAvg * p.envNegPer10Abs) / 10);
  }
  if (totalPop > 0) target += computeEmpSatDeltaFast(p, slot, totalPop);
  if (p.hasRewards) {
    target += computeRewardSatContribution(
      b,
      rt.visualStars,
      totalPop,
      p.rewardFlags,
      p.maxRewardBonus,
    );
  }
  return clampLocal(target, p.minScore, p.maxScore);
}

function stepSingleHouseSatisfaction(
  p: SatLoopParams,
  b: SyncBuilding,
  slot: number,
  pop: number,
  rt: { satisfaction: number; readonly envAvg: number; readonly visualStars: number },
): number {
  const target = computeResidentialTargetSatFast(p, b, slot, pop, rt);
  const delta = target - rt.satisfaction;
  const step =
    delta >= 0
      ? Math.trunc((delta * p.moveRatioBps) / BPS_SCALE)
      : -Math.trunc((-delta * p.moveRatioBps) / BPS_SCALE);
  rt.satisfaction = clampLocal(rt.satisfaction + step, p.minScore, p.maxScore);
  return rt.satisfaction;
}

/**
 * 按分片区间刷新部分住宅满意度 `runtime.satisfaction`（供 4 ms 分片整点管道拆分，零跨栋依赖）。
 */
export function recomputeResidentialSatisfactionSlice(
  state: CitySimState,
  sliceIndex: number,
  totalSlices: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  const index = getBuildingDenseIndex(state);
  const resSlots = index.residentialSlots;
  const n = resSlots.length;
  const start = Math.trunc((n * sliceIndex) / totalSlices);
  const end = Math.trunc((n * (sliceIndex + 1)) / totalSlices);
  if (start >= end) return;
  const p = buildSatLoopParams(state, index, config);
  const all = index.all;
  const runtimes = index.runtimes;

  for (let i = start; i < end; i++) {
    const slot = rdI32Local(resSlots, i);
    const b = all[slot];
    if (!b) continue;
    const rt = runtimes[slot] ?? getOrInitDenseRuntime(state, index, slot);
    const r = b.residentsByEdu;
    stepSingleHouseSatisfaction(p, b, slot, r[0] + r[1] + r[2] + r[3], rt);
  }
}

/**
 * 每小时刷新每栋住宅的满意度 `runtime.satisfaction`（0..1000，向目标分移动 30%）。
 */
export function recomputeResidentialSatisfaction(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SatisfactionUpdateSummary {
  const index = getBuildingDenseIndex(state);
  const p = buildSatLoopParams(state, index, config);

  let updated = 0;
  let weightedSum = 0;
  let totalPop = 0;
  let houseSum = 0;
  let houseCount = 0;
  const all = index.all;
  const runtimes = index.runtimes;
  const resSlots = index.residentialSlots;

  for (let i = 0; i < resSlots.length; i++) {
    const slot = rdI32Local(resSlots, i);
    const b = all[slot];
    if (!b) continue;
    const rt = runtimes[slot] ?? getOrInitDenseRuntime(state, index, slot);
    const r = b.residentsByEdu;
    const pop = r[0] + r[1] + r[2] + r[3];
    const sat = stepSingleHouseSatisfaction(p, b, slot, pop, rt);
    updated += 1;
    if (b.status !== 'constructing') {
      weightedSum += sat * pop;
      totalPop += pop;
      houseSum += sat;
      houseCount += 1;
    }
  }

  const fallbackScore =
    houseCount > 0 ? Math.trunc(houseSum / houseCount) : config.growth.satisfaction.baseScore;
  const averageScore = totalPop > 0 ? Math.trunc(weightedSum / totalPop) : fallbackScore;
  return {
    updatedResidentialCount: updated,
    averageScore,
    averageTier: getSatisfactionTier(averageScore, config),
  };
}

/** 计算全城人口加权平均满意度分与五档枚举（无人口时退回住宅均值或默认 500）。 */
export function getCityAverageSatisfaction(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CityAverageSatisfaction {
  const index = getBuildingDenseIndex(state);
  const baseScore = config.growth.satisfaction.baseScore;
  let weightedSum = 0;
  let totalPop = 0;
  let houseSum = 0;
  let houseCount = 0;

  for (let i = 0; i < index.residentialSlots.length; i++) {
    const slot = i32At(index.residentialSlots, i);
    const b = index.all[slot];
    if (!b || b.status === 'constructing') continue;
    const sat = index.runtimes[slot]?.satisfaction ?? baseScore;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    weightedSum += sat * pop;
    totalPop += pop;
    houseSum += sat;
    houseCount += 1;
  }

  const score =
    totalPop > 0
      ? Math.trunc(weightedSum / totalPop)
      : houseCount > 0
        ? Math.trunc(houseSum / houseCount)
        : baseScore;
  return {
    score,
    tier: getSatisfactionTier(score, config),
    totalPopulation: totalPop,
  };
}
