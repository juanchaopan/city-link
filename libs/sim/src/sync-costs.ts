/**
 * 同步校验专用的配置价格、维护费、工期查表与分区/已核汇总计算。
 *
 * 所有计算基于传入的 BalanceConfig，不写死魔法数，纯整数运算，全平台确定性一致。
 */

import type {
  BudgetByService,
  DensityTier,
  ObjectStatus,
  RoadGrade,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
  ZonePatch,
  ZoneType,
} from '@city-link/protocol';
import {
  decodeDensityTier,
  decodeZoneType,
  encodeDensityTier,
  encodeZoneType,
} from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type {
  BalanceConfig,
  CostAndMaintenance,
  PublicServiceCostConfig,
  RewardBuildingConfig,
} from './config/types';
import { integerSqrt } from './config/validate-helpers';
import {
  getPublicServiceBudgetGroup,
  isRectCenterCoveredByCircle,
  normalizePublicServiceSubtype,
  PUBLIC_SERVICE_SUBTYPE_MAP,
  UTILITY_PLANT_SUBTYPE_MAP,
} from './facility-catalog';
import type { FacilityFootprintRect, PublicServiceKey } from './facility-catalog';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { LineMaintenanceSum } from './line-billing';
import type { VerifiedTotals, VerifiedZoneTileCounts } from './verified-codec';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const CIVIC_SERVICE_CENTER_ID = 'civic_service_center';
const AGRI_TECH_PARK_ID = 'agri_tech_park';

const PUBLIC_SERVICE_KEYS_LIST: readonly PublicServiceKey[] = [
  'policeStation',
  'fireStation',
  'hospital',
  'elementarySchool',
  'middleSchool',
];

const PUBLIC_SERVICE_BIT: Readonly<Record<PublicServiceKey, number>> = {
  policeStation: 1,
  fireStation: 2,
  hospital: 4,
  elementarySchool: 8,
  middleSchool: 16,
};

/** 单次同步批处理 `zonePatches` 允许覆盖的累计最大格数（防 CPU 放大攻击）。 */
export const MAX_INCOMING_ZONE_PATCH_TILES = 262_144;

const WASTE_SITE_SUBTYPES = new Set(['waste_site', 'wasteLand', 'waste_land', 'waste']);
const PARK_SUBTYPES = new Set(['park', 'small_park', 'plaza']);
const METRO_STATION_SUBTYPES = new Set(['metro_station', 'metroStation', 'metro']);

export type { BudgetByService, PolicyTier } from '@city-link/protocol';

/** 分区网格合并结果：压缩后的 RLE 段、分区格数、建造费下限与变更前后展开网格。 */
export interface AppliedZoneChanges {
  zonePatches: ZonePatch[];
  zoneTileCounts: VerifiedZoneTileCounts;
  zoningBuildCostFloor: number;
  prevZoneGrid: Uint8Array;
  prevDensityGrid: Uint8Array;
  zoneGrid: Uint8Array;
  densityGrid: Uint8Array;
  truncated: boolean;
}

const PUBLIC_SERVICE_KEYS = PUBLIC_SERVICE_SUBTYPE_MAP;
const UTILITY_KEYS = UTILITY_PLANT_SUBTYPE_MAP;

const HUB_KEYS: ReadonlyMap<string, keyof BalanceConfig['money']['hubs']> = new Map([
  ['riverPort', 'riverPort'],
  ['river_port', 'riverPort'],
  ['domesticAirport', 'domesticAirport'],
  ['domestic_airport', 'domesticAirport'],
  ['internationalAirport', 'internationalAirport'],
  ['international_airport', 'internationalAirport'],
  ['internationalPort', 'internationalPort'],
  ['international_port', 'internationalPort'],
]);

type TransportStationKey =
  | 'railFreightStation'
  | 'railPassengerStation'
  | 'metroStation'
  | 'interchange'
  | 'ramp'
  | 'busStop';

const TRANSPORT_STATION_KEYS: ReadonlyMap<string, TransportStationKey> = new Map([
  ['railFreightStation', 'railFreightStation'],
  ['rail_freight_station', 'railFreightStation'],
  ['railPassengerStation', 'railPassengerStation'],
  ['rail_passenger_station', 'railPassengerStation'],
  ['metroStation', 'metroStation'],
  ['metro_station', 'metroStation'],
  ['interchange', 'interchange'],
  ['ramp', 'ramp'],
  ['busStop', 'busStop'],
  ['bus_stop', 'busStop'],
]);

/** 按 ID 查找奖励建筑配置。 */
export function findRewardBuilding(
  subtype: string,
  config: BalanceConfig,
): RewardBuildingConfig | undefined {
  return config.map.rewardBuildings.find((item) => item.id === subtype);
}

/** 计算道路/铁路段的有效计费与维护长度（取 length 与 tiles.length 较大者，防短报逃费）。 */
export function getEffectiveSegmentLength(seg: {
  length: number;
  tiles: readonly number[];
}): number {
  return Math.max(seg.length, seg.tiles.length);
}

const KNOWN_FACILITY_CHECKERS: Readonly<
  Record<SyncFacilityObject['kind'], (obj: SyncFacilityObject, config: BalanceConfig) => boolean>
> = {
  public_service: (obj) => PUBLIC_SERVICE_KEYS.has(obj.subtype),
  utility_plant: (obj) => UTILITY_KEYS.has(obj.subtype) && obj.level >= 1 && obj.level <= 3,
  waste_site: (obj) => WASTE_SITE_SUBTYPES.has(obj.subtype),
  park: (obj) => PARK_SUBTYPES.has(obj.subtype),
  metro_station: (obj) => METRO_STATION_SUBTYPES.has(obj.subtype),
  transport_facility: (obj) =>
    obj.subtype === 'airport' ||
    HUB_KEYS.has(obj.subtype) ||
    TRANSPORT_STATION_KEYS.has(obj.subtype),
  reward_building: (obj, config) => findRewardBuilding(obj.subtype, config) !== undefined,
};

/** 校验设施的 kind / subtype / level 是否落在配置白名单内。 */
export function isKnownFacility(obj: SyncFacilityObject, config: BalanceConfig): boolean {
  if (!Object.hasOwn(KNOWN_FACILITY_CHECKERS, obj.kind)) return false;
  return KNOWN_FACILITY_CHECKERS[obj.kind](obj, config);
}

/** 设施是否处于正常计费/生效状态。 */
export function isObjectOperational(status: ObjectStatus): boolean {
  return status === 'active' || status === 'upgrading' || status === 'demolishing';
}

/** 判断设施列表中是否存在指定已生效的奖励建筑。 */
export function hasActiveRewardBuilding(
  objects: readonly SyncFacilityObject[],
  rewardId: string,
): boolean {
  return objects.some(
    (obj) =>
      obj.kind === 'reward_building' && obj.subtype === rewardId && isObjectOperational(obj.status),
  );
}

/** 判断城市是否拥有生效中的农业科技园。 */
export function hasActiveAgriTechPark(objects: readonly SyncFacilityObject[]): boolean {
  return hasActiveRewardBuilding(objects, AGRI_TECH_PARK_ID);
}

/** 查询单格分区与密度上限对应的建造成本（分/格）。 */
export function getZoneTileBuildCost(
  zone: ZoneType,
  density: DensityTier,
  config: BalanceConfig,
): number {
  const z = config.money.zoning;
  switch (zone) {
    case 'none':
      return 0;
    case 'residential':
      return z.residentialBuildCost[density];
    case 'commercial':
      return z.commercialBuildCost[density];
    case 'industrial':
      return z.industrialBuildCost[density];
    case 'agricultural':
      return z.agricultureBuildCost;
    case 'park':
      return z.park.buildCost;
    case 'waste':
      return z.wasteLand.buildCost;
  }
}

/** 查询单格道路的造价与日维护费配置。 */
export function getRoadCostConfig(
  grade: RoadGrade,
  elevated: boolean,
  config: BalanceConfig,
): CostAndMaintenance {
  const infra = config.money.transportInfra;
  if (grade === 'two_lane') return infra.twoLaneRoad;
  if (grade === 'four_lane') return infra.fourLaneRoad;
  return elevated ? infra.highwayElevated : infra.highwayGround;
}

function getUtilityCost(
  subtype: string,
  level: number,
  config: BalanceConfig,
): CostAndMaintenance | undefined {
  const key = UTILITY_KEYS.get(subtype);
  if (!key) return undefined;
  const idx = clampInt(level - 1, 0, 2);
  return config.money.utilities[key][idx];
}

function getPublicServiceCost(
  subtype: string,
  config: BalanceConfig,
): PublicServiceCostConfig | undefined {
  const key = PUBLIC_SERVICE_KEYS.get(subtype);
  return key ? config.money.publicServices[key] : undefined;
}

function getTransportFacilityCost(
  subtype: string,
  level: number,
  config: BalanceConfig,
): CostAndMaintenance | undefined {
  if (subtype === 'airport') {
    return level >= 2 ? config.money.hubs.internationalAirport : config.money.hubs.domesticAirport;
  }
  const hubKey = HUB_KEYS.get(subtype);
  if (hubKey) return config.money.hubs[hubKey];
  const stationKey = TRANSPORT_STATION_KEYS.get(subtype);
  if (stationKey) return config.money.transportInfra[stationKey];
  return undefined;
}

type FacilityBuildCostLookup = (obj: SyncFacilityObject, config: BalanceConfig) => number;
type FacilityDailyMaintLookup = (
  obj: SyncFacilityObject,
  budget: BudgetByService,
  config: BalanceConfig,
) => number;

function getPublicServiceDailyMaint(
  obj: SyncFacilityObject,
  budget: BudgetByService,
  config: BalanceConfig,
): number {
  const key = PUBLIC_SERVICE_KEYS.get(obj.subtype);
  if (!key) return 0;
  const fixed = config.money.publicServices[key].fixedDailyMaintenance;
  const group = getPublicServiceBudgetGroup(key);
  const multBps = config.money.budgetMaintMultipliersBps[budget[group]];
  return mulDivFloor(fixed, multBps, BPS_SCALE);
}

const FACILITY_BUILD_COST_LOOKUPS: Readonly<
  Record<SyncFacilityObject['kind'], FacilityBuildCostLookup>
> = {
  public_service: (obj, config) => getPublicServiceCost(obj.subtype, config)?.buildCost ?? 0,
  utility_plant: (obj, config) => getUtilityCost(obj.subtype, obj.level, config)?.buildCost ?? 0,
  waste_site: (obj, config) => obj.width * obj.depth * config.money.zoning.wasteLand.buildCost,
  park: (obj, config) => obj.width * obj.depth * config.money.zoning.park.buildCost,
  metro_station: (_obj, config) => config.money.transportInfra.metroStation.buildCost,
  transport_facility: (obj, config) =>
    getTransportFacilityCost(obj.subtype, obj.level, config)?.buildCost ?? 0,
  reward_building: (obj, config) => {
    const reward = findRewardBuilding(obj.subtype, config);
    return reward ? config.money.rewardPriceTiers[reward.priceTier] : 0;
  },
};

const FACILITY_DAILY_MAINT_LOOKUPS: Readonly<
  Record<SyncFacilityObject['kind'], FacilityDailyMaintLookup>
> = {
  public_service: getPublicServiceDailyMaint,
  utility_plant: (obj, _b, config) =>
    getUtilityCost(obj.subtype, obj.level, config)?.dailyMaintenance ?? 0,
  waste_site: (obj, _b, config) =>
    obj.width * obj.depth * config.money.zoning.wasteLand.dailyMaintenance,
  park: (obj, _b, config) => obj.width * obj.depth * config.money.zoning.park.dailyMaintenance,
  metro_station: (_obj, _b, config) => config.money.transportInfra.metroStation.dailyMaintenance,
  transport_facility: (obj, _b, config) =>
    getTransportFacilityCost(obj.subtype, obj.level, config)?.dailyMaintenance ?? 0,
  reward_building: (obj, _b, config) =>
    findRewardBuilding(obj.subtype, config)?.dailyMaintenance ?? 0,
};

/** 查询设施的配置建造成本下限（整数分）。 */
export function getFacilityBuildCost(obj: SyncFacilityObject, config: BalanceConfig): number {
  return FACILITY_BUILD_COST_LOOKUPS[obj.kind](obj, config);
}

/** 查询设施在指定预算配置下的每日维护费下限（整数分/游戏日）。 */
export function getFacilityDailyMaintenance(
  obj: SyncFacilityObject,
  budget: BudgetByService,
  config: BalanceConfig,
): number {
  if (!isObjectOperational(obj.status)) return 0;
  return FACILITY_DAILY_MAINT_LOOKUPS[obj.kind](obj, budget, config);
}

function getUtilityConstructionSec(level: number, config: BalanceConfig): number {
  const sec = config.time.constructionSec;
  if (level <= 1) return sec.utilityTier1;
  if (level === 2) return sec.utilityTier2;
  return sec.utilityTier3;
}

function getRewardConstructionSec(subtype: string, config: BalanceConfig): number {
  const reward = findRewardBuilding(subtype, config);
  if (!reward) return 0;
  const sec = config.time.constructionSec;
  if (reward.unlockLevel <= 4) return sec.rewardLevel2To4;
  if (reward.unlockLevel <= 7) return sec.rewardLevel5To7;
  return sec.rewardLevel8To10;
}

function getPublicServiceConstructionSec(subtype: string, config: BalanceConfig): number {
  const key = PUBLIC_SERVICE_KEYS.get(subtype);
  if (!key) return 0;
  return config.time.constructionSec[key];
}

function getTransportConstructionSec(
  subtype: string,
  level: number,
  config: BalanceConfig,
): number {
  const sec = config.time.constructionSec;
  if (subtype === 'airport') {
    return level >= 2 ? sec.internationalAirport : sec.domesticAirport;
  }
  const hubKey = HUB_KEYS.get(subtype);
  if (hubKey) return sec[hubKey];
  const stationKey = TRANSPORT_STATION_KEYS.get(subtype);
  if (stationKey) return sec[stationKey];
  return 0;
}

/** 查询设施的标准配置工期（现实秒）。 */
export function getFacilityConstructionSec(obj: SyncFacilityObject, config: BalanceConfig): number {
  const sec = config.time.constructionSec;
  switch (obj.kind) {
    case 'public_service':
      return getPublicServiceConstructionSec(obj.subtype, config);
    case 'utility_plant':
      return getUtilityConstructionSec(obj.level, config);
    case 'waste_site':
      return sec.wasteLand;
    case 'park':
      return sec.park;
    case 'metro_station':
      return sec.metroStation;
    case 'transport_facility':
      return getTransportConstructionSec(obj.subtype, obj.level, config);
    case 'reward_building':
      return getRewardConstructionSec(obj.subtype, config);
  }
}

/** 计算单格分区从 `(oldZ, oldD)` 变更为 `(newZ, newD)` 对应的造价下限增量。 */
export function computeZoneTileTransitionCost(
  oldZ: number,
  oldD: number,
  newZ: number,
  newD: number,
  config: BalanceConfig,
): number {
  if (newZ === 0) return 0;
  const newCost = getZoneTileBuildCost(decodeZoneType(newZ), decodeDensityTier(newD), config);
  if (oldZ !== newZ) return newCost;
  const oldCost = getZoneTileBuildCost(decodeZoneType(oldZ), decodeDensityTier(oldD), config);
  return newCost > oldCost ? newCost - oldCost : 0;
}

function computeZoneTileCostDelta(
  oldZ: number,
  oldD: number,
  newZ: number,
  newCost: number,
  config: BalanceConfig,
): number {
  if (newZ === 0) return 0;
  if (oldZ !== newZ) return newCost;
  const oldCost = getZoneTileBuildCost(decodeZoneType(oldZ), decodeDensityTier(oldD), config);
  return newCost > oldCost ? newCost - oldCost : 0;
}

function applyIncomingZonePatchesToGrid(
  zoneGrid: Uint8Array,
  densityGrid: Uint8Array,
  incomingPatches: readonly ZonePatch[],
  config: BalanceConfig,
): { zoningBuildCostFloor: number; truncated: boolean } {
  let zoningBuildCostFloor = 0;
  let processedTiles = 0;
  let truncated = false;
  for (const patch of incomingPatches) {
    const end = Math.min(MAP_TILE_COUNT, patch.start + patch.count);
    const span = Math.max(0, end - patch.start);
    if (processedTiles + span > MAX_INCOMING_ZONE_PATCH_TILES) {
      truncated = true;
      break;
    }
    processedTiles += span;
    const newZ = encodeZoneType(patch.zone);
    const newD = encodeDensityTier(patch.densityCap);
    const newCost = getZoneTileBuildCost(patch.zone, patch.densityCap, config);
    for (let i = patch.start; i < end; i++) {
      const oldZ = zoneGrid[i] ?? 0;
      const oldD = densityGrid[i] ?? 0;
      if (oldZ === newZ && oldD === newD) continue;
      zoningBuildCostFloor += computeZoneTileCostDelta(oldZ, oldD, newZ, newCost, config);
      zoneGrid[i] = newZ;
      densityGrid[i] = newD;
    }
  }
  return { zoningBuildCostFloor, truncated };
}

/** 在旧 RLE 分区段上增量应用新分区段，计算新增与重刷差价的建造费下限并重新 RLE 压缩。 */
export function applyZonePatches(
  existingPatches: readonly ZonePatch[],
  incomingPatches: readonly ZonePatch[],
  config: BalanceConfig,
): AppliedZoneChanges {
  const zoneGrid = new Uint8Array(MAP_TILE_COUNT);
  const densityGrid = new Uint8Array(MAP_TILE_COUNT);

  for (const patch of existingPatches) {
    const zCode = encodeZoneType(patch.zone);
    const dCode = encodeDensityTier(patch.densityCap);
    const end = Math.min(MAP_TILE_COUNT, patch.start + patch.count);
    zoneGrid.fill(zCode, patch.start, end);
    densityGrid.fill(dCode, patch.start, end);
  }

  const prevZoneGrid = zoneGrid.slice();
  const prevDensityGrid = densityGrid.slice();

  const { zoningBuildCostFloor, truncated } = applyIncomingZonePatchesToGrid(
    zoneGrid,
    densityGrid,
    incomingPatches,
    config,
  );
  const compressed = compressZoneGrid(zoneGrid, densityGrid);
  return {
    ...compressed,
    zoningBuildCostFloor,
    prevZoneGrid,
    prevDensityGrid,
    zoneGrid,
    densityGrid,
    truncated,
  };
}

function compressZoneGrid(
  zoneGrid: Uint8Array,
  densityGrid: Uint8Array,
): { zonePatches: ZonePatch[]; zoneTileCounts: VerifiedZoneTileCounts } {
  const counts: VerifiedZoneTileCounts = {
    residential: 0,
    commercial: 0,
    industrial: 0,
    agricultural: 0,
    waste: 0,
    park: 0,
  };
  const zonePatches: ZonePatch[] = [];
  let i = 0;
  while (i < MAP_TILE_COUNT) {
    const zCode = zoneGrid[i] ?? 0;
    if (zCode === 0) {
      i += 1;
      continue;
    }
    const dCode = densityGrid[i] ?? 0;
    let end = i + 1;
    while (end < MAP_TILE_COUNT && zoneGrid[end] === zCode && densityGrid[end] === dCode) {
      end += 1;
    }
    const zone = decodeZoneType(zCode);
    const count = end - i;
    zonePatches.push({ start: i, count, zone, densityCap: decodeDensityTier(dCode) });
    if (zone !== 'none') {
      counts[zone] += count;
    }
    i = end;
  }
  return { zonePatches, zoneTileCounts: counts };
}

/** 正在动工的地铁线按整条走向估价；公交线不花钱。 */
function estimateLinesBuildCost(lines: readonly SyncTransitLine[], config: BalanceConfig): number {
  const { buildCost } = config.money.transportInfra.metroLine;
  let total = 0;
  for (const { mode, status, path } of lines) {
    if (mode !== 'metro' || (status !== 'constructing' && status !== 'upgrading')) continue;
    total += new Set(path).size * buildCost;
  }
  return total;
}

/** 估算单个 `SyncChanges` 分批的建造费下限（供客户端拆批分摊 expenseReported / moneyDelta）。 */
export function estimateChangesBuildCostFloor(
  changes: SyncChanges,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  existingZonePatches: readonly ZonePatch[] = [],
): number {
  let total = applyZonePatches(
    existingZonePatches,
    changes.zonePatches,
    config,
  ).zoningBuildCostFloor;
  for (const road of changes.roadsUpsert) {
    total +=
      getEffectiveSegmentLength(road) *
      getRoadCostConfig(road.grade, road.elevated, config).buildCost;
  }
  for (const rail of changes.railsUpsert) {
    total += getEffectiveSegmentLength(rail) * config.money.transportInfra.railTrack.buildCost;
  }
  for (const obj of changes.objectsUpsert) {
    if (isKnownFacility(obj, config)) {
      total += getFacilityBuildCost(obj, config);
    }
  }
  total += estimateLinesBuildCost(changes.transitLinesUpsert ?? [], config);
  total += changes.clearedForestTiles * config.money.clearForestPerTile;
  return total;
}

function addTuple4InPlace(
  target: [number, number, number, number],
  source: readonly [number, number, number, number],
): void {
  target[0] += source[0];
  target[1] += source[1];
  target[2] += source[2];
  target[3] += source[3];
}

function buildNormalRoadTileMask(roads: readonly SyncRoadSegment[]): Uint8Array {
  const mask = new Uint8Array(MAP_TILE_COUNT);
  for (const road of roads) {
    if (road.grade === 'highway' || road.elevated) continue;
    for (const tile of road.tiles) {
      if (tile >= 0 && tile < MAP_TILE_COUNT) {
        mask[tile] = 1;
      }
    }
  }
  return mask;
}

function hasMaskOnHorizontalEdge(
  mask: Uint8Array,
  y: number,
  startX: number,
  width: number,
): boolean {
  if (y < 0 || y >= MAP_GRID_SIZE) return false;
  const row = y * MAP_GRID_SIZE;
  for (let dx = 0; dx < width; dx++) {
    if ((mask[row + startX + dx] ?? 0) !== 0) return true;
  }
  return false;
}

function hasMaskOnVerticalEdge(
  mask: Uint8Array,
  x: number,
  startY: number,
  depth: number,
): boolean {
  if (x < 0 || x >= MAP_GRID_SIZE) return false;
  for (let dy = 0; dy < depth; dy++) {
    if ((mask[(startY + dy) * MAP_GRID_SIZE + x] ?? 0) !== 0) return true;
  }
  return false;
}

function isRectAdjacentToRoadMask(rect: FacilityFootprintRect, mask: Uint8Array): boolean {
  return (
    hasMaskOnHorizontalEdge(mask, rect.anchorY - 1, rect.anchorX, rect.width) ||
    hasMaskOnHorizontalEdge(mask, rect.anchorY + rect.depth, rect.anchorX, rect.width) ||
    hasMaskOnVerticalEdge(mask, rect.anchorX - 1, rect.anchorY, rect.depth) ||
    hasMaskOnVerticalEdge(mask, rect.anchorX + rect.width, rect.anchorY, rect.depth)
  );
}

const DOUBLED_GRID_DIM = MAP_GRID_SIZE * 2;
const DOUBLED_GRID_SIZE = DOUBLED_GRID_DIM * DOUBLED_GRID_DIM;
const DIRECT_CIRCLE_WORK_LIMIT = 32_768;
const VDIST_INF = 0xffff;

let SERVICE_VDIST_SCRATCH: Uint16Array | null = null;
let SERVICE_COV_SCRATCH: Uint8Array | null = null;

function acquireServiceSweepScratch(): { vDist: Uint16Array; covMask: Uint8Array } {
  SERVICE_VDIST_SCRATCH ??= new Uint16Array(DOUBLED_GRID_SIZE);
  SERVICE_COV_SCRATCH ??= new Uint8Array(DOUBLED_GRID_SIZE);
  return { vDist: SERVICE_VDIST_SCRATCH, covMask: SERVICE_COV_SCRATCH };
}

interface VerifiedServiceCircle {
  readonly fac: SyncFacilityObject;
  readonly key: PublicServiceKey;
  readonly radius: number;
  readonly bit: number;
}

function createZeroServiceCounts(): Record<PublicServiceKey, number> {
  return {
    policeStation: 0,
    fireStation: 0,
    hospital: 0,
    elementarySchool: 0,
    middleSchool: 0,
  };
}

function addPopForVerifiedServiceBits(
  bits: number,
  pop: number,
  coveredPop: Record<PublicServiceKey, number>,
): void {
  if ((bits & PUBLIC_SERVICE_BIT.policeStation) !== 0) coveredPop.policeStation += pop;
  if ((bits & PUBLIC_SERVICE_BIT.fireStation) !== 0) coveredPop.fireStation += pop;
  if ((bits & PUBLIC_SERVICE_BIT.hospital) !== 0) coveredPop.hospital += pop;
  if ((bits & PUBLIC_SERVICE_BIT.elementarySchool) !== 0) coveredPop.elementarySchool += pop;
  if ((bits & PUBLIC_SERVICE_BIT.middleSchool) !== 0) coveredPop.middleSchool += pop;
}

function evaluateBuildingServiceBits(
  b: SyncBuilding,
  otherCircles: readonly VerifiedServiceCircle[],
  middleCircles: readonly VerifiedServiceCircle[],
): number {
  let bits = 0;
  for (const c of otherCircles) {
    if ((bits & c.bit) === 0 && isRectCenterCoveredByCircle(c.fac, b, c.radius)) {
      bits |= c.bit;
    }
  }
  if ((bits & PUBLIC_SERVICE_BIT.elementarySchool) !== 0) {
    for (const c of middleCircles) {
      if (isRectCenterCoveredByCircle(c.fac, b, c.radius)) {
        bits |= PUBLIC_SERVICE_BIT.middleSchool;
        break;
      }
    }
  }
  return bits;
}

function buildHalfChordTable(r2: number): Int16Array {
  const table = new Int16Array(r2 + 1);
  const r2Sq = r2 * r2;
  for (let d = 0; d <= r2; d++) {
    table[d] = integerSqrt(r2Sq - d * d);
  }
  return table;
}

function relaxVerticalDistanceRow(vDist: Uint16Array, srcRow: number, dstRow: number): void {
  for (let x2 = 0; x2 < DOUBLED_GRID_DIM; x2++) {
    const cand = (vDist[srcRow | x2] ?? VDIST_INF) + 1;
    if (cand < (vDist[dstRow | x2] ?? VDIST_INF)) {
      vDist[dstRow | x2] = cand;
    }
  }
}

function fillVerticalDistanceGrid(
  vDist: Uint16Array,
  circles: readonly VerifiedServiceCircle[],
): void {
  vDist.fill(VDIST_INF);
  for (const c of circles) {
    const fx2 = (c.fac.anchorX << 1) + c.fac.width;
    const fy2 = (c.fac.anchorY << 1) + c.fac.depth;
    if (fx2 >= 0 && fx2 < DOUBLED_GRID_DIM && fy2 >= 0 && fy2 < DOUBLED_GRID_DIM) {
      vDist[(fy2 << 9) | fx2] = 0;
    }
  }
  for (let y2 = 1; y2 < DOUBLED_GRID_DIM; y2++) {
    relaxVerticalDistanceRow(vDist, (y2 - 1) << 9, y2 << 9);
  }
  for (let y2 = DOUBLED_GRID_DIM - 2; y2 >= 0; y2--) {
    relaxVerticalDistanceRow(vDist, (y2 + 1) << 9, y2 << 9);
  }
}

interface RowSweepParams {
  vDist: Uint16Array;
  covMask: Uint8Array;
  row: number;
  r2: number;
  halfChord: Int16Array;
  bit: number;
}

function sweepRowRight(params: RowSweepParams): void {
  const { vDist, covMask, row, r2, halfChord, bit } = params;
  let maxReach = -1;
  for (let x2 = 0; x2 < DOUBLED_GRID_DIM; x2++) {
    const dy = vDist[row | x2] ?? VDIST_INF;
    if (dy <= r2) {
      maxReach = Math.max(maxReach, x2 + (halfChord[dy] ?? 0));
    }
    if (maxReach >= x2) {
      covMask[row | x2] = (covMask[row | x2] ?? 0) | bit;
    }
  }
}

function sweepRowLeft(params: RowSweepParams): void {
  const { vDist, covMask, row, r2, halfChord, bit } = params;
  let minReach = DOUBLED_GRID_DIM;
  for (let x2 = DOUBLED_GRID_DIM - 1; x2 >= 0; x2--) {
    const dy = vDist[row | x2] ?? VDIST_INF;
    if (dy <= r2) {
      minReach = Math.min(minReach, x2 - (halfChord[dy] ?? 0));
    }
    if (minReach <= x2) {
      covMask[row | x2] = (covMask[row | x2] ?? 0) | bit;
    }
  }
}

function stampServiceGroupToDoubledMask(
  circles: readonly VerifiedServiceCircle[],
  occupiedRows: readonly number[],
  vDist: Uint16Array,
  covMask: Uint8Array,
): void {
  const first = circles[0];
  if (!first) return;
  const r2 = first.radius << 1;
  const halfChord = buildHalfChordTable(r2);
  fillVerticalDistanceGrid(vDist, circles);
  for (const y2 of occupiedRows) {
    const params: RowSweepParams = { vDist, covMask, row: y2 << 9, r2, halfChord, bit: first.bit };
    sweepRowRight(params);
    sweepRowLeft(params);
  }
}

function collectResidentialWithPop(buildings: readonly SyncBuilding[]): {
  houses: readonly SyncBuilding[];
  pops: readonly number[];
  occupiedRows: readonly number[];
} {
  const houses: SyncBuilding[] = [];
  const pops: number[] = [];
  const rowSet = new Set<number>();
  for (const b of buildings) {
    if (b.type !== 'residential') continue;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    if (pop <= 0) continue;
    houses.push(b);
    pops.push(pop);
    const by2 = (b.anchorY << 1) + b.depth;
    if (by2 >= 0 && by2 < DOUBLED_GRID_DIM) rowSet.add(by2);
  }
  return { houses, pops, occupiedRows: Array.from(rowSet) };
}

function readHouseServiceBitsFromMask(b: SyncBuilding, covMask: Uint8Array): number {
  const bx2 = (b.anchorX << 1) + b.width;
  const by2 = (b.anchorY << 1) + b.depth;
  if (bx2 < 0 || bx2 >= DOUBLED_GRID_DIM || by2 < 0 || by2 >= DOUBLED_GRID_DIM) return 0;
  let bits = covMask[(by2 << 9) | bx2] ?? 0;
  if ((bits & PUBLIC_SERVICE_BIT.elementarySchool) === 0) {
    bits &= ~PUBLIC_SERVICE_BIT.middleSchool;
  }
  return bits;
}

function tallyHousesFromDoubledMask(
  houses: readonly SyncBuilding[],
  pops: readonly number[],
  covMask: Uint8Array,
): Record<PublicServiceKey, number> {
  const coveredPop = createZeroServiceCounts();
  for (let i = 0; i < houses.length; i++) {
    const b = houses[i];
    const pop = pops[i] ?? 0;
    if (!b || pop <= 0) continue;
    const bits = readHouseServiceBitsFromMask(b, covMask);
    if (bits !== 0) addPopForVerifiedServiceBits(bits, pop, coveredPop);
  }
  return coveredPop;
}

function accumulateCoveredPopulationBySweep(
  houses: readonly SyncBuilding[],
  pops: readonly number[],
  occupiedRows: readonly number[],
  allCircles: readonly VerifiedServiceCircle[],
): Record<PublicServiceKey, number> {
  const byKey: Record<PublicServiceKey, VerifiedServiceCircle[]> = {
    policeStation: [],
    fireStation: [],
    hospital: [],
    elementarySchool: [],
    middleSchool: [],
  };
  for (const c of allCircles) byKey[c.key].push(c);

  const { vDist, covMask } = acquireServiceSweepScratch();
  for (const y2 of occupiedRows) {
    covMask.fill(0, y2 << 9, (y2 + 1) << 9);
  }
  for (const key of PUBLIC_SERVICE_KEYS_LIST) {
    if (byKey[key].length > 0) {
      stampServiceGroupToDoubledMask(byKey[key], occupiedRows, vDist, covMask);
    }
  }
  return tallyHousesFromDoubledMask(houses, pops, covMask);
}

function accumulateCoveredPopulationByService(
  buildings: readonly SyncBuilding[],
  otherCircles: readonly VerifiedServiceCircle[],
  middleCircles: readonly VerifiedServiceCircle[],
): Record<PublicServiceKey, number> {
  const coveredPop = createZeroServiceCounts();
  const totalCircles = otherCircles.length + middleCircles.length;
  if (buildings.length === 0 || totalCircles === 0) {
    return coveredPop;
  }
  const { houses, pops, occupiedRows } = collectResidentialWithPop(buildings);
  if (houses.length === 0) return coveredPop;
  if (houses.length * totalCircles > DIRECT_CIRCLE_WORK_LIMIT) {
    return accumulateCoveredPopulationBySweep(houses, pops, occupiedRows, [
      ...otherCircles,
      ...middleCircles,
    ]);
  }
  for (let i = 0; i < houses.length; i++) {
    const b = houses[i];
    const pop = pops[i] ?? 0;
    if (!b || pop <= 0) continue;
    const bits = evaluateBuildingServiceBits(b, otherCircles, middleCircles);
    if (bits !== 0) addPopForVerifiedServiceBits(bits, pop, coveredPop);
  }
  return coveredPop;
}

function computePublicServicesDailyMaintenance(params: {
  objects: readonly SyncFacilityObject[];
  buildings: readonly SyncBuilding[];
  normalRoadMask: Uint8Array | undefined;
  budgetByService: BudgetByService;
  config: BalanceConfig;
}): number {
  const counts = createZeroServiceCounts();
  const otherCircles: VerifiedServiceCircle[] = [];
  const middleCircles: VerifiedServiceCircle[] = [];

  for (const obj of params.objects) {
    if (obj.kind !== 'public_service' || !isObjectOperational(obj.status)) continue;
    const key = normalizePublicServiceSubtype(obj.subtype);
    if (!key) continue;
    counts[key] += 1;
    if (!params.normalRoadMask || !isRectAdjacentToRoadMask(obj, params.normalRoadMask)) continue;
    const circle: VerifiedServiceCircle = {
      fac: obj,
      key,
      radius: params.config.map.publicServices[key].radius,
      bit: PUBLIC_SERVICE_BIT[key],
    };
    if (key === 'middleSchool') middleCircles.push(circle);
    else otherCircles.push(circle);
  }

  const coveredPop = accumulateCoveredPopulationByService(
    params.buildings,
    otherCircles,
    middleCircles,
  );
  let totalDaily = 0;
  for (const key of PUBLIC_SERVICE_KEYS_LIST) {
    const cfg = params.config.money.publicServices[key];
    const group = getPublicServiceBudgetGroup(key);
    const multBps = params.config.money.budgetMaintMultipliersBps[params.budgetByService[group]];
    const fixedDaily = counts[key] * cfg.fixedDailyMaintenance;
    const popDaily = coveredPop[key] * cfg.perCoveredPopDailyMaintenance;
    totalDaily += mulDivFloor(fixedDaily + popDaily, multBps, BPS_SCALE);
  }
  return totalDaily;
}

function needsRoadConnectivityMask(objects: readonly SyncFacilityObject[]): boolean {
  return objects.some(
    (obj) =>
      isObjectOperational(obj.status) &&
      (obj.kind === 'public_service' ||
        (obj.kind === 'reward_building' && obj.subtype === CIVIC_SERVICE_CENTER_ID)),
  );
}

/** 道路按普通路、地面高速、高架高速三层计维护费。 */
export function computeRoadsDailyMaintenance(
  roads: Iterable<Pick<SyncRoadSegment, 'grade' | 'elevated' | 'length'> & RoadTileList>,
  config: BalanceConfig,
): number {
  const sum = new LineMaintenanceSum(3);
  for (const { grade, elevated, length, tiles } of roads) {
    const { dailyMaintenance } = getRoadCostConfig(grade, elevated, config);
    const layer = grade !== 'highway' ? 0 : elevated ? 2 : 1;
    sum.add({ layer, tiles, length, dailyPerTile: dailyMaintenance });
  }
  return sum.total;
}

/** 道路的格子；城市状态里是整块数组上的一截。 */
export interface RoadTileList {
  readonly tiles: readonly number[] | Uint16Array;
}

/** 全部铁轨的日维护费；几段共用的交汇点只算一次。 */
export function computeRailsDailyMaintenance(
  rails: Iterable<SyncRailSegment>,
  config: BalanceConfig,
): number {
  const sum = new LineMaintenanceSum(1);
  const { dailyMaintenance } = config.money.transportInfra.railTrack;
  for (const { tiles, length } of rails) {
    sum.add({ layer: 0, tiles, length, dailyPerTile: dailyMaintenance });
  }
  return sum.total;
}

/** 计算给定预算下的城市每小时维护费下限（含公共服务固定+覆盖人口双项费与连路市政服务中心折扣）。 */
export function computeHourlyMaintenanceFloor(
  inputs: {
    buildings?: readonly SyncBuilding[];
    roads: readonly SyncRoadSegment[];
    rails: readonly SyncRailSegment[];
    objects: readonly SyncFacilityObject[];
    zoneTileCounts: VerifiedZoneTileCounts;
    budgetByService: BudgetByService;
    /** 公交线、公交站和地铁线每天的维护费；地铁站算在 `objects` 里。 */
    transitDailyMaintenance?: number;
  },
  config: BalanceConfig,
): number {
  let regularDaily =
    computeRoadsDailyMaintenance(inputs.roads, config) +
    computeRailsDailyMaintenance(inputs.rails, config) +
    (inputs.transitDailyMaintenance ?? 0);
  regularDaily += inputs.zoneTileCounts.park * config.money.zoning.park.dailyMaintenance;
  regularDaily += inputs.zoneTileCounts.waste * config.money.zoning.wasteLand.dailyMaintenance;

  const normalRoadMask =
    inputs.roads.length > 0 && needsRoadConnectivityMask(inputs.objects)
      ? buildNormalRoadTileMask(inputs.roads)
      : undefined;

  regularDaily += computePublicServicesDailyMaintenance({
    objects: inputs.objects,
    buildings: inputs.buildings ?? [],
    normalRoadMask,
    budgetByService: inputs.budgetByService,
    config,
  });

  let rewardDaily = 0;
  for (const obj of inputs.objects) {
    if (obj.kind === 'public_service') continue;
    const daily = getFacilityDailyMaintenance(obj, inputs.budgetByService, config);
    if (obj.kind === 'reward_building') {
      rewardDaily += daily;
    } else {
      regularDaily += daily;
    }
  }

  const discountMultBps = findCivicMaintDiscountBps(inputs.objects, normalRoadMask, config);
  const discountedRegular = mulDivFloor(regularDaily, discountMultBps, BPS_SCALE);
  return floorDiv(discountedRegular + rewardDaily, config.time.calendar.gameHoursPerDay);
}

function findCivicMaintDiscountBps(
  objects: readonly SyncFacilityObject[],
  normalRoadMask: Uint8Array | undefined,
  config: BalanceConfig,
): number {
  if (!normalRoadMask) {
    return BPS_SCALE;
  }
  const civic = objects.find(
    (obj) =>
      obj.kind === 'reward_building' &&
      obj.subtype === CIVIC_SERVICE_CENTER_ID &&
      isObjectOperational(obj.status) &&
      isRectAdjacentToRoadMask(obj, normalRoadMask),
  );
  if (!civic) {
    return BPS_SCALE;
  }
  const reward = findRewardBuilding(CIVIC_SERVICE_CENTER_ID, config);
  const mod = reward?.modifiers.find((m) => m.target === 'city_regular_maintenance');
  return mod ? mod.value : BPS_SCALE;
}

const NORMAL_BUDGET: BudgetByService = {
  police: 'normal',
  fire: 'normal',
  hospital: 'normal',
  school: 'normal',
};

/** 从已核建筑、设施、路网与分区重算全部派生汇总（totals）。 */
export function computeVerifiedTotals(
  inputs: {
    buildings: readonly SyncBuilding[];
    roads: readonly SyncRoadSegment[];
    rails: readonly SyncRailSegment[];
    objects: readonly SyncFacilityObject[];
    zoneTileCounts: VerifiedZoneTileCounts;
    budgetByService?: BudgetByService;
    transitDailyMaintenance?: number;
  },
  config: BalanceConfig,
): VerifiedTotals {
  const residentsByEdu: [number, number, number, number] = [0, 0, 0, 0];
  const commercialJobsByStars: [number, number, number, number] = [0, 0, 0, 0];
  const industrialJobsByStars: [number, number, number, number] = [0, 0, 0, 0];
  const agriculturalJobsByStars: [number, number, number, number] = [0, 0, 0, 0];
  let agriculturalTiles = 0;

  for (const b of inputs.buildings) {
    if (b.type === 'residential') {
      addTuple4InPlace(residentsByEdu, b.residentsByEdu);
    } else if (b.type === 'commercial') {
      addTuple4InPlace(commercialJobsByStars, b.jobsByStars);
    } else if (b.type === 'industrial') {
      addTuple4InPlace(industrialJobsByStars, b.jobsByStars);
    } else {
      addTuple4InPlace(agriculturalJobsByStars, b.jobsByStars);
      agriculturalTiles += b.width * b.depth;
    }
  }

  const totalPopulation =
    residentsByEdu[0] + residentsByEdu[1] + residentsByEdu[2] + residentsByEdu[3];
  const hourlyMaintenanceFloor = computeHourlyMaintenanceFloor(
    {
      buildings: inputs.buildings,
      roads: inputs.roads,
      rails: inputs.rails,
      objects: inputs.objects,
      zoneTileCounts: inputs.zoneTileCounts,
      budgetByService: inputs.budgetByService ?? NORMAL_BUDGET,
      transitDailyMaintenance: inputs.transitDailyMaintenance ?? 0,
    },
    config,
  );

  return {
    residentsByEdu,
    totalPopulation,
    commercialJobsByStars,
    industrialJobsByStars,
    agriculturalJobsByStars,
    agriculturalTiles,
    zoneTileCounts: inputs.zoneTileCounts,
    hourlyMaintenanceFloor,
  };
}
