/**
 * 服务端对分区补丁与单栋上报楼宇的权威核验：
 * 类别与星级范围、分区解锁与水面过滤、占地地形、单栋人数与岗位星级分布，
 * 以及分区/长楼清森林费的计量。全城学历与岗位累计核验见 `sync-city-caps.ts`。
 *
 * 严格纯整数运算，客户端预测与服务端校验共用同一套规则。
 */

import type { SyncBuilding, ZonePatch, ZoneType } from '@city-link/protocol';
import { getBuildingCategorySpec, getCategoryMaxStars } from './building-catalog';
import type { BuildingCategorySpec } from './building-catalog';
import { encodeZoneType } from './codec-sections';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv } from './fixed-math';
import { computeBuildingTotalJobCapacity, computeResidentialCapacity } from './sim-helpers';
import {
  decodeTerrainMineral,
  getTileCorners,
  getTileShape,
  isFlatTile,
  isTerrainSurfaceForest,
  isWaterAt,
  TERRAIN_MINERAL,
  TILE_SHAPE,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { getZoneBrushUnlockLevel } from './zone-actions';
import type { BrushZoneType } from './zone-actions';

const MAP_TILE_COUNT = 256 * 256;

/** 楼宇与分区核验可能产生的审计原因码。 */
export type BuildingVerifyClipReason =
  | 'BUILDING_FOOTPRINT_INVALID'
  | 'BUILDING_COUNT_CAPPED'
  | 'BUILDING_OVERLAP'
  | 'BUILDING_OUTSIDE_ZONE'
  | 'BUILDING_CATEGORY_INVALID'
  | 'BUILDING_TERRAIN_INVALID'
  | 'BUILDING_STAR_CAPPED'
  | 'BUILDING_RESIDENTS_CAPPED'
  | 'BUILDING_JOBS_CAPPED'
  | 'BUILDING_JOB_STAR_CAPPED'
  | 'CITY_EDUCATION_CAPPED'
  | 'CITY_JOBS_EDU_CAPPED'
  | 'ZONE_LEVEL_LOCKED';

/** 审计原因收集器接口。 */
export interface BuildingClipSink {
  add(reason: BuildingVerifyClipReason): void;
}

/** 单栋楼核验所需的城市上下文。 */
export interface BuildingVerifyContext {
  readonly levelIdx: number;
  readonly hasAgriTechPark: boolean;
  /** 传入时校验占地地形；缺省时跳过所有地形判定。 */
  readonly terrain: SimTerrainView | undefined;
  readonly config: BalanceConfig;
}

type Tuple4 = [number, number, number, number];

const BRUSH_ZONES: ReadonlySet<ZoneType> = new Set<ZoneType>([
  'residential',
  'commercial',
  'industrial',
  'agricultural',
]);
const BRUSH_ZONE_CODES: ReadonlySet<number> = new Set(
  [...BRUSH_ZONES].map((zone) => encodeZoneType(zone)),
);

/** 汇总四元组总和。 */
export function sumTuple4(tuple: readonly [number, number, number, number]): number {
  return tuple[0] + tuple[1] + tuple[2] + tuple[3];
}

/** 自高档（下标 3）向低档扣减，使总和不超过 `maxSum`。 */
export function clampTuple4FromTop(
  tuple: readonly [number, number, number, number],
  maxSum: number,
): Tuple4 {
  const out: Tuple4 = [tuple[0], tuple[1], tuple[2], tuple[3]];
  let excess = sumTuple4(out) - maxSum;
  for (let i = 3; i >= 0 && excess > 0; i--) {
    const cut = Math.min(out[i] ?? 0, excess);
    out[i] = (out[i] ?? 0) - cut;
    excess -= cut;
  }
  return out;
}

function isBrushZone(zone: ZoneType): zone is BrushZoneType {
  return BRUSH_ZONES.has(zone);
}

function splitPatchAroundWater(patch: ZonePatch, terrain: SimTerrainView): ZonePatch[] {
  const runs: ZonePatch[] = [];
  const end = patch.start + patch.count;
  let runStart = -1;
  for (let i = patch.start; i < end; i++) {
    const water = isWaterAt(terrain, i);
    if (!water && runStart < 0) {
      runStart = i;
    } else if (water && runStart >= 0) {
      runs.push({ ...patch, start: runStart, count: i - runStart });
      runStart = -1;
    }
  }
  if (runStart >= 0) runs.push({ ...patch, start: runStart, count: end - runStart });
  return runs;
}

/**
 * 过滤上报分区补丁：越级分区/密度整段拒绝；传入地形时水面格（河/湖/海）不划入非空分区。
 */
export function sanitizeIncomingZonePatches(
  patches: readonly ZonePatch[],
  ctx: { levelIdx: number; terrain: SimTerrainView | undefined },
  clips: BuildingClipSink,
): ZonePatch[] {
  const cityLevel = ctx.levelIdx + 1;
  const out: ZonePatch[] = [];
  for (const patch of patches) {
    if (
      isBrushZone(patch.zone) &&
      cityLevel < getZoneBrushUnlockLevel(patch.zone, patch.densityCap)
    ) {
      clips.add('ZONE_LEVEL_LOCKED');
    } else if (ctx.terrain && patch.zone !== 'none') {
      out.push(...splitPatchAroundWater(patch, ctx.terrain));
    } else {
      out.push(patch);
    }
  }
  return out;
}

/** 统计全部四类刷子分区内未被 `isExcluded` 排除、仍有森林的格数。 */
export function countBrushZoneForestTiles(
  zoneGrid: Uint8Array,
  terrain: SimTerrainView,
  isExcluded: (tile: number) => boolean,
): number {
  let count = 0;
  for (let i = 0; i < MAP_TILE_COUNT; i++) {
    if (
      BRUSH_ZONE_CODES.has(zoneGrid[i] ?? 0) &&
      isTerrainSurfaceForest(terrain.surface[i] ?? 0) &&
      !isExcluded(i)
    ) {
      count += 1;
    }
  }
  return count;
}

/** 统计本批由空地新划为四类刷子分区、且仍有未清森林的格数（这些格需预付清森林费）。 */
export function countNewlyZonedForestTiles(
  prevPatches: readonly ZonePatch[],
  nextZoneGrid: Uint8Array,
  terrain: SimTerrainView,
  clearedForestSet: ReadonlySet<number>,
): number {
  const prevZoneGrid = new Uint8Array(MAP_TILE_COUNT);
  for (const patch of prevPatches) {
    prevZoneGrid.fill(encodeZoneType(patch.zone), patch.start, patch.start + patch.count);
  }
  return countBrushZoneForestTiles(
    nextZoneGrid,
    terrain,
    (tile) => clearedForestSet.has(tile) || (prevZoneGrid[tile] ?? 0) !== 0,
  );
}

type Footprint = Pick<SyncBuilding, 'anchorX' | 'anchorY' | 'width' | 'depth'>;

function everyFootprintTile(fp: Footprint, predicate: (x: number, y: number) => boolean): boolean {
  for (let dy = 0; dy < fp.depth; dy++) {
    for (let dx = 0; dx < fp.width; dx++) {
      if (!predicate(fp.anchorX + dx, fp.anchorY + dy)) return false;
    }
  }
  return true;
}

function isBuildableFarmTile(terrain: SimTerrainView, x: number, y: number): boolean {
  return (
    !isWaterAt(terrain, y * terrain.size + x) && getTileShape(terrain, x, y) !== TILE_SHAPE.SADDLE
  );
}

function isFootprintTerrainBuildable(b: SyncBuilding, terrain: SimTerrainView): boolean {
  if (b.type === 'agricultural') {
    return everyFootprintTile(b, (x, y) => isBuildableFarmTile(terrain, x, y));
  }
  const baseHeight = getTileCorners(terrain, b.anchorX, b.anchorY).minHeight;
  return everyFootprintTile(
    b,
    (x, y) =>
      !isWaterAt(terrain, y * terrain.size + x) &&
      isFlatTile(terrain, x, y) &&
      getTileCorners(terrain, x, y).minHeight === baseHeight,
  );
}

function footprintHasMineral(b: Footprint, terrain: SimTerrainView): boolean {
  return !everyFootprintTile(
    b,
    (x, y) =>
      decodeTerrainMineral(terrain.surface[y * terrain.size + x] ?? 0) === TERRAIN_MINERAL.NONE,
  );
}

function isFootprintTerrainValid(
  b: SyncBuilding,
  spec: BuildingCategorySpec,
  terrain: SimTerrainView,
): boolean {
  if (!isFootprintTerrainBuildable(b, terrain)) return false;
  return !spec.requiresMineralTile || footprintHasMineral(b, terrain);
}

function getLevelStarCap(type: SyncBuilding['type'], ctx: BuildingVerifyContext): number {
  const { levelIdx, hasAgriTechPark, config } = ctx;
  if (type === 'industrial') return config.experience.indStarCaps[levelIdx] ?? 1;
  if (type === 'agricultural') {
    const caps = hasAgriTechPark
      ? config.experience.agrStarCapsWithTechPark
      : config.experience.agrStarCaps;
    return caps[levelIdx] ?? 1;
  }
  return config.experience.resComStarCaps[levelIdx] ?? 1;
}

function capBuildingStars(
  raw: SyncBuilding,
  spec: BuildingCategorySpec,
  ctx: BuildingVerifyContext,
  clips: BuildingClipSink,
): number {
  const cap = Math.min(
    getCategoryMaxStars(spec.id, ctx.hasAgriTechPark),
    getLevelStarCap(raw.type, ctx),
  );
  if (raw.stars <= cap) return raw.stars;
  clips.add('BUILDING_STAR_CAPPED');
  return cap;
}

function sanitizeResidential(
  raw: SyncBuilding,
  stars: number,
  ctx: BuildingVerifyContext,
  clips: BuildingClipSink,
): SyncBuilding {
  const maxResidents = computeResidentialCapacity(raw, ctx.config);
  let residentsByEdu: Tuple4 = [...raw.residentsByEdu];
  if (sumTuple4(residentsByEdu) > maxResidents) {
    residentsByEdu = clampTuple4FromTop(residentsByEdu, maxResidents);
    clips.add('BUILDING_RESIDENTS_CAPPED');
  }
  if (sumTuple4(raw.jobsByStars) > 0) clips.add('BUILDING_JOBS_CAPPED');
  return { ...raw, stars, residentsByEdu, jobsByStars: [0, 0, 0, 0] };
}

function capJobsByStarDistribution(
  jobs: Tuple4,
  limits: { maxJobs: number; stars: number; config: BalanceConfig },
  clips: BuildingClipSink,
): Tuple4 {
  const dist = limits.config.growth.jobStarDistributionBps[limits.stars - 1];
  const out: Tuple4 = [...jobs];
  for (let s = 0; s < 4; s++) {
    const slotCap = ceilDiv(limits.maxJobs * (dist?.[s] ?? 0), BPS_SCALE);
    if ((out[s] ?? 0) > slotCap) {
      out[s] = slotCap;
      clips.add('BUILDING_JOB_STAR_CAPPED');
    }
  }
  return out;
}

function sanitizeWorkBuilding(
  raw: SyncBuilding,
  stars: number,
  ctx: BuildingVerifyContext,
  clips: BuildingClipSink,
): SyncBuilding {
  if (sumTuple4(raw.residentsByEdu) > 0) clips.add('BUILDING_RESIDENTS_CAPPED');
  let jobs: Tuple4 = [...raw.jobsByStars];
  for (let s = stars; s < 4; s++) {
    if ((jobs[s] ?? 0) > 0) {
      jobs[s] = 0;
      clips.add('BUILDING_JOB_STAR_CAPPED');
    }
  }
  const maxJobs = computeBuildingTotalJobCapacity(
    raw.type,
    raw.width * raw.depth,
    raw.density,
    ctx.config,
  );
  if (sumTuple4(jobs) > maxJobs) {
    jobs = clampTuple4FromTop(jobs, maxJobs);
    clips.add('BUILDING_JOBS_CAPPED');
  }
  jobs = capJobsByStarDistribution(jobs, { maxJobs, stars, config: ctx.config }, clips);
  return { ...raw, stars, residentsByEdu: [0, 0, 0, 0], jobsByStars: jobs };
}

/**
 * 核验一栋上报楼：类别属于所在大类的目录、占地地形合法（传入地形时）、
 * 星级不超类别与城市等级上限、住宅人数与岗位总数及星级分布不超单栋上限。
 * 类别非法或地形不合法时拒绝（返回 `undefined`），其余超限按上限截断。
 */
export function verifyBuildingUpsert(
  raw: SyncBuilding,
  ctx: BuildingVerifyContext,
  clips: BuildingClipSink,
): SyncBuilding | undefined {
  const spec = getBuildingCategorySpec(raw.category);
  if (spec?.buildingType !== raw.type) {
    clips.add('BUILDING_CATEGORY_INVALID');
    return undefined;
  }
  if (ctx.terrain && !isFootprintTerrainValid(raw, spec, ctx.terrain)) {
    clips.add('BUILDING_TERRAIN_INVALID');
    return undefined;
  }
  const stars = capBuildingStars(raw, spec, ctx, clips);
  return raw.type === 'residential'
    ? sanitizeResidential(raw, stars, ctx, clips)
    : sanitizeWorkBuilding(raw, stars, ctx, clips);
}

/** 记录楼宇占地内尚未清除的原生森林格（长楼时随楼清树，按已预付清林费抵扣）。 */
export function collectBuildingForestTiles(
  b: Footprint,
  terrain: SimTerrainView,
  clearedForestSet: ReadonlySet<number>,
  out: Set<number>,
): void {
  for (let dy = 0; dy < b.depth; dy++) {
    for (let dx = 0; dx < b.width; dx++) {
      const tile = (b.anchorY + dy) * terrain.size + b.anchorX + dx;
      if (isTerrainSurfaceForest(terrain.surface[tile] ?? 0) && !clearedForestSet.has(tile)) {
        out.add(tile);
      }
    }
  }
}
