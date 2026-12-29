/** 四通道环境场：绿化、噪音、污染、尾气各算一层，加起来是综合分，再取每栋楼占地的平均。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import { decodeObjectStatus } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { normalizeUtilityPlantSubtype } from './facility-catalog';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { listBuiltRoundabouts } from './roundabout-footprint';
import { analyzeParkClusters, analyzeWasteClusters } from './service-coverage';
import {
  ensureRoadGraphFresh,
  findRectRoadContact,
  getBuildingDenseIndex,
  getCachedRoadTileGraphLookup,
  getConnectedRewardBuildings,
  getOrInitDenseRuntime,
  getStateRewardMultiplyBps,
  hasStateRewardBuilding,
  i16At,
  i32At,
  ORTHO_DX,
  ORTHO_DY,
  sumStateRewardAddBonus,
  u16At,
  u8At,
} from './sim-helpers';
import type { RoadTileGraphLookup } from './sim-helpers';
import { getRoadSegmentTiles, ROAD_GRADE_CODE, SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { findRewardBuilding, isObjectOperational } from './sync-costs';
import { hasForestAt, isWaterSurface } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { BFS_DIST, BFS_QUEUE, expandBfsNeighbors } from './tile-grids';
import { collectMetroUndergroundTiles } from './transit-lines';

const MIN_INT16 = -32_768;
const MAX_INT16 = 32_767;

const AIRPORT_SUBTYPES = new Set([
  'domesticAirport',
  'domestic_airport',
  'internationalAirport',
  'international_airport',
  'airport',
]);

const METRO_STATION_SUBTYPES = new Set(['metro_station', 'metroStation', 'metro']);

/** 拥堵尾气的来源：在哪一格，有多堵。 */
export interface CongestionExhaustSource {
  readonly tileIndex: number;
  readonly congestionBps: number;
}

/** 复用暂存区，避免 256×256 全图每次重算分配大数组。 */
const IND_POLL_GRID = new Int32Array(SIM_TILE_COUNT);
const ENV_GREEN_ACCUM = new Int32Array(SIM_TILE_COUNT);
const ENV_NOISE_ACCUM = new Int32Array(SIM_TILE_COUNT);
const ENV_POLL_ACCUM = new Int32Array(SIM_TILE_COUNT);
const ENV_EXHAUST_ACCUM = new Int32Array(SIM_TILE_COUNT);

interface EnvironmentCache {
  readonly terrainBaseGrid: Int32Array;
  terrainRef: SimTerrainView | null;
  /** 静态基线里算了哪些环岛的绿岛，按中心格升序；和当前建成的不一样时要重算。 */
  roundaboutCenters: readonly number[];
  lastEnvAvgVersion: number;
  /** 动态环境层算进去的是哪一版线路；地铁线变了要重算。 */
  lastTransitLinesVersion: number;
  exhaustSources: readonly CongestionExhaustSource[] | undefined;
}

const ENVIRONMENT_CACHE = new WeakMap<CitySimState, EnvironmentCache>();

function getOrCreateEnvironmentCache(state: CitySimState): EnvironmentCache {
  let cache = ENVIRONMENT_CACHE.get(state);
  if (!cache) {
    cache = {
      terrainBaseGrid: new Int32Array(SIM_TILE_COUNT),
      terrainRef: null,
      roundaboutCenters: [],
      lastEnvAvgVersion: -1,
      lastTransitLinesVersion: -1,
      exhaustSources: undefined,
    };
    ENVIRONMENT_CACHE.set(state, cache);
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

function isThermalPowerPlant(fac: SyncFacilityObject): boolean {
  return (
    fac.kind === 'utility_plant' &&
    isObjectOperational(fac.status) &&
    normalizeUtilityPlantSubtype(fac.subtype) === 'thermalPowerPlant'
  );
}

/** 注入拥堵尾气的来源，并把动态环境层标脏。 */
export function setCongestionExhaustSources(
  state: CitySimState,
  sources: readonly CongestionExhaustSource[] | undefined,
): void {
  getOrCreateEnvironmentCache(state).exhaustSources = sources;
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
/** 水边的绿化分。 */
function applyWaterEnv(terrain: SimTerrainView, target: Int32Array, config: BalanceConfig): void {
  const { waterEdge } = config.growth.environment.sources;
  BFS_DIST.fill(-1);
  let tail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (isWaterSurface(terrain.surface[tile] ?? 0)) {
      BFS_DIST[tile] = 0;
      BFS_QUEUE[tail] = tile;
      tail += 1;
    }
  }
  addMultiSourceLinearBfsBonus(tail, waterEdge.radius, waterEdge.centerScore, target);
}

/** 森林的绿化分；建成的环岛中间有绿岛，中心格算一格森林。 */
function applyForestEnv(
  state: CitySimState,
  terrain: SimTerrainView,
  roundaboutCenters: readonly number[],
  target: Int32Array,
  config: BalanceConfig,
): void {
  const { forest } = config.growth.environment.sources;
  BFS_DIST.fill(-1);
  let tail = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (hasForestAt(terrain, state.clearedForestBits, tile)) {
      BFS_DIST[tile] = 0;
      BFS_QUEUE[tail] = tile;
      tail += 1;
    }
  }
  tail = seedTilesIntoBfs(roundaboutCenters, tail);
  addMultiSourceLinearBfsBonus(tail, forest.radius, forest.centerScore, target);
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
  getOrCreateEnvironmentCache(state).lastEnvAvgVersion = index.version;
}

type RecomputeSteps = Generator<undefined, void>;

/** 重算水边、森林和绿岛的静态基线；`roundaboutCenters` 是按最新路网图列出的建成环岛。 */
function* rebuildTerrainBaselineInSteps(
  state: CitySimState,
  terrain: SimTerrainView,
  roundaboutCenters: readonly number[],
  config: BalanceConfig,
): RecomputeSteps {
  const cache = getOrCreateEnvironmentCache(state);
  cache.terrainBaseGrid.fill(0);
  applyWaterEnv(terrain, cache.terrainBaseGrid, config);
  yield;
  applyForestEnv(state, terrain, roundaboutCenters, cache.terrainBaseGrid, config);
  cache.terrainRef = terrain;
  cache.roundaboutCenters = roundaboutCenters;
  state.envTerrainDirty = false;
  state.envDynamicDirty = true;
}

/** 把四个通道写进城市的网格，加起来得到综合分。 */
function writeEnvironmentGrids(state: CitySimState, config: BalanceConfig): void {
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
}

function* rebuildDynamicLayerInSteps(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): RecomputeSteps {
  ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvironmentCache(state);
  const lookup = getCachedRoadTileGraphLookup(state);
  ENV_GREEN_ACCUM.set(cache.terrainBaseGrid);
  applyConnectedParkGreenEnv(state, terrain, config);
  yield;
  applyPollutionChannel(state, lookup, config);
  yield;
  applyNoiseChannel(state, config);
  yield;
  applyExhaustChannel(cache.exhaustSources, config);
  yield;
  writeEnvironmentGrids(state, config);
  yield;
  updateBuildingEnvAverages(state);
  cache.lastTransitLinesVersion = state.transitLinesVersion;
  state.envDynamicDirty = false;
  state.zoneCandidatesDirty = true;
}

/** 分步更新静态基线；没有变化时只比较环岛，一步也不用做。两步之间不能改这座城，也不能重算别的城。 */
export function* refreshEnvTerrainInSteps(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): RecomputeSteps {
  ensureRoadGraphFresh(state, config);
  const cache = getOrCreateEnvironmentCache(state);
  const centers = listBuiltRoundabouts(state);
  const hasSameRoundabouts =
    centers.length === cache.roundaboutCenters.length &&
    centers.every((center, index) => center === cache.roundaboutCenters[index]);
  if (state.envTerrainDirty || cache.terrainRef !== terrain || !hasSameRoundabouts) {
    yield* rebuildTerrainBaselineInSteps(state, terrain, centers, config);
  }
}

/** 分步更新动态环境层和每栋楼的环境平均分；两步之间不能改这座城，也不能重算别的城。 */
export function* refreshEnvDynamicInSteps(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): RecomputeSteps {
  // 重算静态基线会先更新路网图、清掉它的脏标记，所以要提前记下路网有没有变
  const roadsChanged = state.roadGraphDirty;
  yield* refreshEnvTerrainInSteps(state, terrain, config);
  const cache = getOrCreateEnvironmentCache(state);
  const linesChanged = cache.lastTransitLinesVersion !== state.transitLinesVersion;
  if (state.envDynamicDirty || roadsChanged || linesChanged) {
    yield* rebuildDynamicLayerInSteps(state, terrain, config);
  } else if (cache.lastEnvAvgVersion !== state.buildingsVersion) {
    updateBuildingEnvAverages(state);
  }
}

/** 仅在地形首次绑定、森林位图或建成的环岛变化时重算水边+森林静态基线场（稳态只比较环岛）。 */
export function ensureEnvTerrainFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  const steps = refreshEnvTerrainInSteps(state, terrain, config);
  while (!steps.next().done);
}

/** 仅在污染/噪音/绿化/设施源或线路变化时叠加四通道动态环境层并刷新建筑 `envAvg`（稳态不重算）。 */
export function ensureEnvDynamicFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  const steps = refreshEnvDynamicInSteps(state, terrain, config);
  while (!steps.next().done);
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
    getOrCreateEnvironmentCache(state).exhaustSources = exhaustSources;
  }
  state.envTerrainDirty = true;
  ensureEnvDynamicFresh(state, terrain, config);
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
