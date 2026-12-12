/**
 * 水电供应分配、环境场（O(65536) 多源距离场 + 预计算衰减圆）、就近商场与住宅基础满意度。
 *
 * 严格纯整数运算与确定性遍历，无浮点/随机/Date，复用定长 TypedArray 暂存区保证 256×256 毫秒级性能。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { getBuildingCategorySpec, isMallCategory } from './building-catalog';
import { decodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  buildRoadTileGraphLookup,
  computeBuildingUtilityUsage,
  ensureBuildingRuntime,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getSortedBuildings,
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
import type { RoadMultiSourceSeed, RoadTileGraphLookup } from './sim-helpers';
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

interface CircleStampTable {
  readonly dx: Int8Array;
  readonly dy: Int8Array;
  /** 距离衰减比例（0..10_000 bps），线性衰减 `(r - d) / r`。 */
  readonly decayBps: Uint16Array;
  readonly length: number;
}

const CIRCLE_STAMP_CACHE = new Map<number, CircleStampTable>();

function getCircleStampTable(radius: number): CircleStampTable {
  const cached = CIRCLE_STAMP_CACHE.get(radius);
  if (cached) return cached;
  const r2 = radius * radius;
  const dxList: number[] = [];
  const dyList: number[] = [];
  const decayList: number[] = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const dist2 = dx * dx + dy * dy;
      if (dist2 >= r2) continue;
      const distScaled = integerSqrt(dist2 * 100);
      const radiusScaled = radius * 10;
      const decayBps = floorDiv((radiusScaled - distScaled) * BPS_SCALE, radiusScaled);
      if (decayBps <= 0) continue;
      dxList.push(dx);
      dyList.push(dy);
      decayList.push(decayBps);
    }
  }
  const table: CircleStampTable = {
    dx: Int8Array.from(dxList),
    dy: Int8Array.from(dyList),
    decayBps: Uint16Array.from(decayList),
    length: dxList.length,
  };
  CIRCLE_STAMP_CACHE.set(radius, table);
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

interface UtilityDemandEntry {
  readonly building: SyncBuilding;
  readonly comp: number;
  readonly dist: number;
  readonly usage: number;
}

function allocateSingleUtility(
  entries: UtilityDemandEntry[],
  remByComp: Int32Array,
  mask: Uint8Array,
): { usedTotal: number; suppliedCount: number } {
  entries.sort((a, b) => a.dist - b.dist || a.building.id - b.building.id);
  let usedTotal = 0;
  let suppliedCount = 0;
  for (const item of entries) {
    const rem = remByComp[item.comp] ?? 0;
    if (rem < item.usage) continue;
    remByComp[item.comp] = rem - item.usage;
    usedTotal += item.usage;
    suppliedCount += 1;
    fillBuildingMask(mask, item.building);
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
  state.waterMask.fill(0);
  state.powerMask.fill(0);

  if (graph.componentCount === 0) {
    return {
      waterCapacityTotal: 0,
      waterUsedTotal: 0,
      powerCapacityTotal: 0,
      powerUsedTotal: 0,
      wateredBuildingCount: 0,
      poweredBuildingCount: 0,
    };
  }

  const lookup = buildRoadTileGraphLookup(state);
  const plants = collectUtilityPlants(state, lookup, graph.componentCount, config);
  const waterShortest = runMultiSourceRoadDijkstra(graph, plants.waterSeeds);
  const powerShortest = runMultiSourceRoadDijkstra(graph, plants.powerSeeds);

  const waterEntries: UtilityDemandEntry[] = [];
  const powerEntries: UtilityDemandEntry[] = [];

  for (const b of getSortedBuildings(state)) {
    const contact = findRectRoadContact(lookup, b, b.doorRoadId);
    if (!contact || contact.componentId < 0) continue;
    const usage = computeBuildingUtilityUsage(b, config);
    const wQuery = queryNearestSourceFromContact(waterShortest, contact);
    if (wQuery.dist < ROAD_DIST_INF) {
      waterEntries.push({ building: b, comp: contact.componentId, dist: wQuery.dist, usage });
    }
    const spec = getBuildingCategorySpec(b.category);
    const needsPower = spec ? spec.requiresPower : b.type !== 'agricultural';
    if (needsPower) {
      const pQuery = queryNearestSourceFromContact(powerShortest, contact);
      if (pQuery.dist < ROAD_DIST_INF) {
        powerEntries.push({ building: b, comp: contact.componentId, dist: pQuery.dist, usage });
      }
    }
  }

  const waterRes = allocateSingleUtility(waterEntries, plants.waterCapByComp, state.waterMask);
  const powerRes = allocateSingleUtility(powerEntries, plants.powerCapByComp, state.powerMask);

  propagateEmptyZoneUtilityMask(state, lookup, plants.waterCapByComp, state.waterMask, config);
  propagateEmptyZoneUtilityMask(state, lookup, plants.powerCapByComp, state.powerMask, config);

  return {
    waterCapacityTotal: plants.waterCapacityTotal,
    waterUsedTotal: waterRes.usedTotal,
    powerCapacityTotal: plants.powerCapacityTotal,
    powerUsedTotal: powerRes.usedTotal,
    wateredBuildingCount: waterRes.suppliedCount,
    poweredBuildingCount: powerRes.suppliedCount,
  };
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
  addMultiSourceLinearBfsBonus(wTail, waterEdge.radius, waterEdge.centerScore, ENV_ACCUM_GRID);

  BFS_DIST.fill(-1);
  let fTail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (hasForestAt(terrain, state.clearedForestBits, tile)) {
      BFS_DIST[tile] = 0;
      BFS_QUEUE[fTail] = tile;
      fTail += 1;
    }
  }
  addMultiSourceLinearBfsBonus(fTail, forest.radius, forest.centerScore, ENV_ACCUM_GRID);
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

function stampCircleScore(
  grid: Int32Array,
  cx: number,
  cy: number,
  radius: number,
  centerScore: number,
): void {
  if (radius <= 0 || centerScore === 0) return;
  const table = getCircleStampTable(radius);
  const absCenter = Math.abs(centerScore);
  const sign = centerScore < 0 ? -1 : 1;
  for (let i = 0; i < table.length; i++) {
    const nx = cx + i8At(table.dx, i);
    const ny = cy + i8At(table.dy, i);
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const mag = Math.trunc((absCenter * u16At(table.decayBps, i)) / BPS_SCALE);
    const idx = (ny << 8) | nx;
    grid[idx] = i32At(grid, idx) + sign * mag;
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

function resolveIndustrialPollutionSpec(
  b: SyncBuilding,
  config: BalanceConfig,
): { radius: number; centerScore: number } | undefined {
  if (!isObjectOperational(b.status)) return undefined;
  const spec = getBuildingCategorySpec(b.category);
  if (!spec || spec.pollution === 'none') return undefined;
  const s = config.growth.environment.sources;
  if (spec.pollution === 'heavy') return s.heavyIndustrialPollution;
  if (spec.pollution === 'medium') return s.mediumIndustrialPollution;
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

  for (const b of state.buildings.values()) {
    const src = resolveIndustrialPollutionSpec(b, config);
    if (!src) continue;
    const scaledScore = -mulDivFloor(Math.abs(src.centerScore), ecoMultBps, BPS_SCALE);
    stampCircleScore(
      IND_POLL_GRID,
      b.anchorX + (b.width >> 1),
      b.anchorY + (b.depth >> 1),
      src.radius,
      scaledScore,
    );
  }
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
  for (const b of getSortedBuildings(state)) {
    let sum = 0;
    const area = Math.max(1, b.width * b.depth);
    for (let dy = 0; dy < b.depth; dy++) {
      const row = (b.anchorY + dy) * SIM_MAP_SIZE;
      for (let dx = 0; dx < b.width; dx++) {
        sum += state.envScoreGrid[row + b.anchorX + dx] ?? 0;
      }
    }
    const rt = ensureBuildingRuntime(state, b);
    rt.envAvg = Math.trunc(sum / area);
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
  ENV_ACCUM_GRID.fill(0);
  applyWaterAndForestEnv(state, terrain, config);
  applyParkEnv(state, config);
  applyIndustrialPollutionEnv(state, config);
  applyFacilityPollutionAndNoiseEnv(state, config);

  const citywideBonus = clampInt(
    sumStateRewardAddBonus(state, 'citywide_env', config),
    0,
    config.growth.environment.maxCitywideRewardBonus,
  );
  for (let i = 0; i < SIM_TILE_COUNT; i++) {
    state.envScoreGrid[i] = clampInt(
      (ENV_ACCUM_GRID[i] ?? 0) + citywideBonus,
      MIN_INT16,
      MAX_INT16,
    );
  }

  updateBuildingEnvAverages(state);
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
  lookup: RoadTileGraphLookup,
): RoadMultiSourceSeed[] {
  const mallSeeds: RoadMultiSourceSeed[] = [];
  for (const b of getSortedBuildings(state)) {
    if (b.type !== 'commercial' || !isMallCategory(b.category) || !isObjectOperational(b.status)) {
      continue;
    }
    const contact = findRectRoadContact(lookup, b, b.doorRoadId);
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
  state.nearbyMallMask.fill(0);
  if (graph.nodeCount === 0) return { activeMallCount: 0, coveredResidentialCount: 0 };

  const lookup = buildRoadTileGraphLookup(state);
  const mallSeeds = collectActiveMallSeeds(state, lookup);
  if (mallSeeds.length === 0) return { activeMallCount: 0, coveredResidentialCount: 0 };

  const maxDist = config.growth.nearbyMallMaxRoadDistance;
  const shortest = runMultiSourceRoadDijkstra(graph, mallSeeds, maxDist);
  let coveredResidentialCount = 0;
  for (const b of getSortedBuildings(state)) {
    if (b.type !== 'residential') continue;
    const contact = findRectRoadContact(lookup, b, b.doorRoadId);
    if (contact && queryNearestSourceFromContact(shortest, contact).dist <= maxDist) {
      fillBuildingMask(state.nearbyMallMask, b);
      coveredResidentialCount += 1;
    }
  }
  return { activeMallCount: mallSeeds.length, coveredResidentialCount };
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

interface ResJobSatMetrics {
  employed: number;
  underemployedBy2Plus: number;
  weightedExcessCommute: number;
}

function collectResidentialJobSatMetrics(
  state: CitySimState,
  longCommuteThreshold: number,
): Map<number, ResJobSatMetrics> {
  const map = new Map<number, ResJobSatMetrics>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    let m = map.get(row.residentialId);
    if (!m) {
      m = { employed: 0, underemployedBy2Plus: 0, weightedExcessCommute: 0 };
      map.set(row.residentialId, m);
    }
    m.employed += row.count;
    const emp = state.buildings.get(row.employerId);
    if (emp && row.edu - (emp.stars - 1) >= 2) {
      m.underemployedBy2Plus += row.count;
    }
    if (row.commuteMinutes > longCommuteThreshold) {
      m.weightedExcessCommute += row.count * (row.commuteMinutes - longCommuteThreshold);
    }
  }
  return map;
}

function computeEnvSatContribution(envAvg: number, config: BalanceConfig): number {
  const f = config.growth.satisfaction.factors;
  if (envAvg > 0) {
    return Math.min(f.envPositiveCap, floorDiv(envAvg * f.envPositivePer10, 10));
  }
  if (envAvg < 0) {
    return -floorDiv(-envAvg * Math.abs(f.envNegativePer10), 10);
  }
  return 0;
}

function computeEmploymentSatContribution(
  totalPop: number,
  metrics: ResJobSatMetrics | undefined,
  config: BalanceConfig,
): number {
  if (totalPop <= 0) return 0;
  const f = config.growth.satisfaction.factors;
  const employed = metrics?.employed ?? 0;
  const unemployed = Math.max(0, totalPop - employed);
  let delta = -mulDivFloor(unemployed, Math.abs(f.unemployedPenalty), totalPop);
  if (metrics && metrics.underemployedBy2Plus > 0) {
    delta -= mulDivFloor(
      metrics.underemployedBy2Plus,
      Math.abs(f.underemployedBy2PlusPenalty),
      totalPop,
    );
  }
  if (metrics && metrics.weightedExcessCommute > 0 && employed > 0) {
    const avgExcess = floorDiv(metrics.weightedExcessCommute, employed);
    const commutePen = Math.min(
      Math.abs(f.commuteMaxPenalty),
      floorDiv(avgExcess * Math.abs(f.commutePenaltyPer10Min), 10),
    );
    delta -= commutePen;
  }
  return delta;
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
    bonus += mulDivFloor(flags.culturalBonus, highEdu, totalPop);
  }
  return clampInt(bonus, 0, cap);
}

function computeResidentialTargetSatisfaction(
  state: CitySimState,
  b: SyncBuilding,
  metrics: ResJobSatMetrics | undefined,
  rewardFlags: RewardSatFlags,
  config: BalanceConfig,
): number {
  const satCfg = config.growth.satisfaction;
  const f = satCfg.factors;
  const anchorTile = b.anchorY * SIM_MAP_SIZE + b.anchorX;
  const rt = ensureBuildingRuntime(state, b);
  const totalPop =
    b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];

  let target = satCfg.baseScore;
  if ((state.waterMask[anchorTile] ?? 0) === 0) target += f.missingWaterPenalty;
  if ((state.powerMask[anchorTile] ?? 0) === 0) target += f.missingPowerPenalty;
  target += computeEnvSatContribution(rt.envAvg, config);
  if ((state.nearbyMallMask[anchorTile] ?? 0) !== 0) target += f.nearbyMallBonus;
  target += computeEmploymentSatContribution(totalPop, metrics, config);
  target += f.residentialTaxDelta[state.taxByClass.residential];
  target += computeRewardSatContribution(
    b,
    rt.visualStars,
    totalPop,
    rewardFlags,
    satCfg.maxCitywideRewardBonus,
  );
  return clampInt(target, satCfg.minScore, satCfg.maxScore);
}

/**
 * 每小时刷新每栋住宅的满意度 `runtime.satisfaction`（0..1000，向目标分移动 30%）。
 */
export function recomputeResidentialSatisfaction(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SatisfactionUpdateSummary {
  const satCfg = config.growth.satisfaction;
  const metricsByRes = collectResidentialJobSatMetrics(
    state,
    config.growth.longCommuteThresholdMinutes,
  );
  const rewardFlags: RewardSatFlags = {
    baseCitywide: sumStateRewardAddBonus(state, 'citywide_satisfaction', config),
    zooBonus: sumStateRewardAddBonus(state, 'satisfaction_star_1_2', config),
    culturalBonus: sumStateRewardAddBonus(state, 'satisfaction_edu_middle_uni', config),
  };

  let updated = 0;
  for (const b of getSortedBuildings(state)) {
    if (b.type !== 'residential') continue;
    const rt = ensureBuildingRuntime(state, b);
    const target = computeResidentialTargetSatisfaction(
      state,
      b,
      metricsByRes.get(b.id),
      rewardFlags,
      config,
    );
    const delta = target - rt.satisfaction;
    const step =
      delta >= 0
        ? mulDivFloor(delta, satCfg.hourlyMoveRatioBps, BPS_SCALE)
        : -mulDivFloor(-delta, satCfg.hourlyMoveRatioBps, BPS_SCALE);
    rt.satisfaction = clampInt(rt.satisfaction + step, satCfg.minScore, satCfg.maxScore);
    updated += 1;
  }

  const avg = getCityAverageSatisfaction(state, config);
  return {
    updatedResidentialCount: updated,
    averageScore: avg.score,
    averageTier: avg.tier,
  };
}

/** 计算全城人口加权平均满意度分与五档枚举（无人口时退回住宅均值或默认 500）。 */
export function getCityAverageSatisfaction(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CityAverageSatisfaction {
  let weightedSum = 0;
  let totalPop = 0;
  let houseSum = 0;
  let houseCount = 0;

  for (const b of getSortedBuildings(state)) {
    if (b.type !== 'residential' || b.status === 'constructing') continue;
    const sat =
      state.buildingRuntime.get(b.id)?.satisfaction ?? config.growth.satisfaction.baseScore;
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
        : config.growth.satisfaction.baseScore;
  return {
    score,
    tier: getSatisfactionTier(score, config),
    totalPopulation: totalPop,
  };
}
