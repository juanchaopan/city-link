/**
 * 雇主的空岗：每家公司按星级还空多少，按路网分片和小块分桶找最近的一家；找工作和换岗共用。
 */

import type { SyncBuilding } from '@city-link/protocol';
import type { JobAssignmentRow } from './codec-sections';
import { clampInt } from './fixed-math';
import {
  getCachedBuildingRoadContact,
  i32At,
  lookupBuildingDenseSlot,
  queryNearestSourceFromContact,
  ROAD_DIST_INF,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import type {
  BuildingDenseIndex,
  RoadContact,
  RoadMultiSourceResult,
  RoadMultiSourceSeed,
  RoadTileGraphLookup,
} from './sim-helpers';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';

/** 找空岗时按 16×16 格的小块给雇主分桶，和交通分配用的大区无关。 */
const EMPLOYER_BLOCK_SHIFT = 4;
const EMPLOYER_BLOCK_DIM = 16;
const EMPLOYER_BLOCK_COUNT = EMPLOYER_BLOCK_DIM * EMPLOYER_BLOCK_DIM;

interface OpenJobsZeroCache {
  rowsRef: JobAssignmentRow[] | null;
  jobVersion: number;
  rowsLen: number;
  buildingsVersion: number;
  statusVersion: number;
  metaVersion: number;
  hasVocational: boolean;
  openTierMask: number;
}

const OPEN_JOBS_MASK_CACHE = new WeakMap<CitySimState, OpenJobsZeroCache>();

export function getCachedZeroOpenTierMask(
  state: CitySimState,
  index: BuildingDenseIndex,
  hasVocational: boolean,
): boolean {
  if (index.count <= 256) return false;
  const cached = OPEN_JOBS_MASK_CACHE.get(state);
  return (
    cached?.openTierMask === 0 &&
    cached.rowsRef === state.jobAssignments &&
    cached.jobVersion === state.jobAssignmentsVersion &&
    cached.rowsLen === state.jobAssignments.length &&
    cached.buildingsVersion === index.version &&
    cached.statusVersion === state.buildingStatusVersion &&
    cached.metaVersion === index.metaVersion &&
    cached.hasVocational === hasVocational
  );
}

export function recordOpenTierMaskCache(
  state: CitySimState,
  index: BuildingDenseIndex,
  hasVocational: boolean,
  openTierMask: number,
): void {
  OPEN_JOBS_MASK_CACHE.set(state, {
    rowsRef: state.jobAssignments,
    jobVersion: state.jobAssignmentsVersion,
    rowsLen: state.jobAssignments.length,
    buildingsVersion: index.version,
    statusVersion: state.buildingStatusVersion,
    metaVersion: index.metaVersion,
    hasVocational,
    openTierMask,
  });
}

let EMP_OPEN_STAR_BUF = new Int32Array(16_384 * 4);

export function acquireEmpOpenStarBuf(buildingCount: number): Int32Array {
  const needed = Math.max(16, buildingCount) * 4;
  if (EMP_OPEN_STAR_BUF.length < needed) {
    let cap = EMP_OPEN_STAR_BUF.length;
    while (cap < needed) cap <<= 1;
    EMP_OPEN_STAR_BUF = new Int32Array(cap);
  }
  return EMP_OPEN_STAR_BUF;
}

const PATH_DIST_POOL: Int32Array[] = [
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
];
const PATH_SRC_POOL: Int32Array[] = [
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
  new Int32Array(0),
];

export function acquirePathBuffers(
  slotIdx: number,
  nodeCount: number,
): { dist: Int32Array; sourceId: Int32Array } {
  let dist = PATH_DIST_POOL[slotIdx];
  let sourceId = PATH_SRC_POOL[slotIdx];
  if (!dist || !sourceId || dist.length < nodeCount) {
    let cap = Math.max(256, dist?.length ?? 256);
    while (cap < nodeCount) cap <<= 1;
    dist = new Int32Array(cap);
    sourceId = new Int32Array(cap);
    PATH_DIST_POOL[slotIdx] = dist;
    PATH_SRC_POOL[slotIdx] = sourceId;
  }
  return { dist, sourceId };
}

/** 有空岗的雇主：每家的空岗数、连着的路，以及按小块分好的桶。 */
export interface EmployerSpatialIndex {
  readonly index: BuildingDenseIndex;
  readonly lookup: RoadTileGraphLookup;
  readonly openBySlotStar: Int32Array;
  readonly empCompId: Int32Array;
  readonly empSegId: Uint32Array;
  readonly empPos: Uint16Array;
  readonly empRoadX: Uint8Array;
  readonly empRoadY: Uint8Array;
  readonly empIsInd: Uint8Array;
  readonly byTierZone: readonly number[][][];
  readonly openByCompTier: Int32Array;
  readonly openInd3ByComp: Int32Array;
  readonly compCount: number;
}

function zoneIndexOfBuilding(b: SyncBuilding): number {
  const zx = clampInt(b.anchorX >> EMPLOYER_BLOCK_SHIFT, 0, EMPLOYER_BLOCK_DIM - 1);
  const zy = clampInt(b.anchorY >> EMPLOYER_BLOCK_SHIFT, 0, EMPLOYER_BLOCK_DIM - 1);
  return zy * EMPLOYER_BLOCK_DIM + zx;
}

const ELIGIBLE_TIERS_STD: readonly (readonly number[])[] = [[0], [1, 0], [2, 1, 0], [3, 2, 1, 0]];
const ELIGIBLE_TIERS_VOC: readonly (readonly number[])[] = [
  [2, 0],
  [2, 1, 0],
  [2, 1, 0],
  [3, 2, 1, 0],
];

function subtractMultiStarEmployerAssigned(
  empOpen: Int32Array,
  empAssigned: Int32Array,
  base: number,
  table: readonly (readonly number[])[],
): void {
  for (let edu = 3; edu >= 0; edu--) {
    let rem = i32At(empAssigned, base + edu);
    if (rem <= 0) continue;
    const tiers = table[edu];
    if (!tiers) continue;
    for (const s of tiers) {
      if (rem <= 0) break;
      const avail = i32At(empOpen, base + s);
      if (avail <= 0) continue;
      const take = rem < avail ? rem : avail;
      empOpen[base + s] = avail - take;
      rem -= take;
    }
  }
}

function computeSingleEmployerOpenMask(
  b: SyncBuilding,
  base: number,
  empAssigned: Int32Array,
  empOpen: Int32Array,
  hasVocational: boolean,
): number {
  const j = b.jobsByStars;
  empOpen[base] = j[0];
  empOpen[base + 1] = j[1];
  empOpen[base + 2] = j[2];
  empOpen[base + 3] = j[3];
  if ((j[1] | j[2] | j[3]) === 0) {
    const sum =
      i32At(empAssigned, base) +
      i32At(empAssigned, base + 1) +
      i32At(empAssigned, base + 2) +
      i32At(empAssigned, base + 3);
    empOpen[base] = j[0] > sum ? j[0] - sum : 0;
  } else {
    const table =
      b.type === 'industrial' && hasVocational ? ELIGIBLE_TIERS_VOC : ELIGIBLE_TIERS_STD;
    subtractMultiStarEmployerAssigned(empOpen, empAssigned, base, table);
  }
  let mask = 0;
  if (i32At(empOpen, base) > 0) mask |= 1;
  if (i32At(empOpen, base + 1) > 0) mask |= 2;
  if (i32At(empOpen, base + 2) > 0) mask |= 4;
  if (i32At(empOpen, base + 3) > 0) mask |= 8;
  return mask;
}

export function computeEmployerOpenByStarIntoBuf(
  index: BuildingDenseIndex,
  empAssigned: Int32Array,
  empOpen: Int32Array,
  hasVocational: boolean,
): number {
  let openTierMask = 0;
  const all = index.all;
  const empSlots = index.employerSlots;
  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const b = all[slot];
    const base = slot << 2;
    if (!b || !isObjectOperational(b.status)) {
      empOpen[base] = 0;
      empOpen[base + 1] = 0;
      empOpen[base + 2] = 0;
      empOpen[base + 3] = 0;
      continue;
    }
    openTierMask |= computeSingleEmployerOpenMask(b, base, empAssigned, empOpen, hasVocational);
  }
  return openTierMask;
}

function registerEmployerSlotInIndex(
  empIndex: EmployerSpatialIndex,
  b: SyncBuilding,
  slot: number,
  contact: RoadContact,
  buckets: {
    seedsByTier: RoadMultiSourceSeed[][];
    ind3Seeds: RoadMultiSourceSeed[];
    hasVocational: boolean;
  },
): void {
  empIndex.empCompId[slot] = contact.componentId;
  empIndex.empSegId[slot] = contact.segmentId;
  empIndex.empPos[slot] = contact.pos;
  empIndex.empRoadX[slot] = contact.roadTile & 255;
  empIndex.empRoadY[slot] = contact.roadTile >> 8;
  empIndex.empIsInd[slot] = b.type === 'industrial' ? 1 : 0;

  const base = slot << 2;
  const zIdx = zoneIndexOfBuilding(b);
  const compBase = contact.componentId * 4;
  const seed: RoadMultiSourceSeed = {
    sourceId: b.id,
    segmentId: contact.segmentId,
    pos: contact.pos,
    nodeA: contact.nodeA,
    distA: contact.distA,
    nodeB: contact.nodeB,
    distB: contact.distB,
  };
  for (let t = 0; t < 4; t++) {
    const open = i32At(empIndex.openBySlotStar, base + t);
    if (open <= 0) continue;
    empIndex.byTierZone[t]?.[zIdx]?.push(slot);
    empIndex.openByCompTier[compBase + t] = i32At(empIndex.openByCompTier, compBase + t) + open;
    buckets.seedsByTier[t]?.push(seed);
  }
  const o2 = i32At(empIndex.openBySlotStar, base + 2);
  if (b.type === 'industrial' && o2 > 0) {
    empIndex.openInd3ByComp[contact.componentId] =
      i32At(empIndex.openInd3ByComp, contact.componentId) + o2;
    if (buckets.hasVocational) buckets.ind3Seeds.push(seed);
  }
}

export function buildEmployerSpatialIndexAndSeeds(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
  openBySlotStar: Int32Array,
  hasVocational: boolean,
): {
  empIndex: EmployerSpatialIndex;
  seedsByTier: RoadMultiSourceSeed[][];
  ind3Seeds: RoadMultiSourceSeed[];
} {
  const compCount = Math.max(1, state.roadGraph.componentCount);
  const n = index.count;
  const empCompId = new Int32Array(n);
  empCompId.fill(-1);
  const empIndex: EmployerSpatialIndex = {
    index,
    lookup,
    openBySlotStar,
    empCompId,
    empSegId: new Uint32Array(n),
    empPos: new Uint16Array(n),
    empRoadX: new Uint8Array(n),
    empRoadY: new Uint8Array(n),
    empIsInd: new Uint8Array(n),
    byTierZone: Array.from({ length: 4 }, () =>
      Array.from({ length: EMPLOYER_BLOCK_COUNT }, () => []),
    ),
    openByCompTier: new Int32Array(compCount * 4),
    openInd3ByComp: new Int32Array(compCount),
    compCount,
  };
  const buckets = {
    seedsByTier: [[], [], [], []] as RoadMultiSourceSeed[][],
    ind3Seeds: [] as RoadMultiSourceSeed[],
    hasVocational,
  };
  const all = index.all;
  const empSlots = index.employerSlots;

  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const base = slot << 2;
    const anyOpen =
      i32At(openBySlotStar, base) |
      i32At(openBySlotStar, base + 1) |
      i32At(openBySlotStar, base + 2) |
      i32At(openBySlotStar, base + 3);
    if (anyOpen === 0) continue;
    const b = all[slot];
    if (!b || !isObjectOperational(b.status)) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (contact && contact.componentId >= 0) {
      registerEmployerSlotInIndex(empIndex, b, slot, contact, buckets);
    }
  }
  return { empIndex, seedsByTier: buckets.seedsByTier, ind3Seeds: buckets.ind3Seeds };
}

export function hasAnyOpenJobsInComp(
  empIndex: EmployerSpatialIndex,
  compId: number,
  tier: number,
  indOnly: boolean,
): boolean {
  if (compId < 0 || compId >= empIndex.compCount) return false;
  if (indOnly) return i32At(empIndex.openInd3ByComp, compId) > 0;
  return i32At(empIndex.openByCompTier, compId * 4 + tier) > 0;
}

export function consumeEmployerOpenSlot(
  empIndex: EmployerSpatialIndex,
  empSlot: number,
  tier: number,
  take: number,
): void {
  const key = (empSlot << 2) + tier;
  empIndex.openBySlotStar[key] = Math.max(0, i32At(empIndex.openBySlotStar, key) - take);
  const compId = empIndex.empCompId[empSlot] ?? -1;
  if (compId < 0 || compId >= empIndex.compCount) return;
  const idx = compId * 4 + tier;
  empIndex.openByCompTier[idx] = Math.max(0, i32At(empIndex.openByCompTier, idx) - take);
  if (tier === 2 && u8At(empIndex.empIsInd, empSlot) !== 0) {
    empIndex.openInd3ByComp[compId] = Math.max(0, i32At(empIndex.openInd3ByComp, compId) - take);
  }
}

function estimateSlotRoadDist(
  empIndex: EmployerSpatialIndex,
  empSlot: number,
  resContact: RoadContact,
): number {
  if (u32At(empIndex.empSegId, empSlot) === resContact.segmentId) {
    return Math.abs(u16At(empIndex.empPos, empSlot) - resContact.pos);
  }
  const resX = resContact.roadTile & 255;
  const resY = resContact.roadTile >> 8;
  return (
    Math.abs(resX - u8At(empIndex.empRoadX, empSlot)) +
    Math.abs(resY - u8At(empIndex.empRoadY, empSlot))
  );
}

function isBetterEmployerCandidate(
  empId: number,
  dist: number,
  best: { empId: number; empSlot: number; dist: number },
): boolean {
  if (dist < best.dist) return true;
  if (dist > best.dist) return false;
  return best.empId < 0 || empId < best.empId;
}

function isExistingEmployerEligible(
  empIndex: EmployerSpatialIndex,
  empSlot: number,
  params: { resContact: RoadContact; tier: number; indOnly: boolean },
): boolean {
  if (empSlot < 0 || i32At(empIndex.openBySlotStar, (empSlot << 2) + params.tier) <= 0) {
    return false;
  }
  if (params.indOnly && u8At(empIndex.empIsInd, empSlot) === 0) return false;
  return (empIndex.empCompId[empSlot] ?? -1) === params.resContact.componentId;
}

export function pickExistingEmployerForTier(
  empIndex: EmployerSpatialIndex,
  existingEmpIds: ReadonlySet<number>,
  params: { resContact: RoadContact; tier: number; indOnly: boolean; maxDistAllowed: number },
): { empId: number; empSlot: number; dist: number } {
  const best = { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  if (existingEmpIds.size === 0) return best;
  const sortedIds = Array.from(existingEmpIds).sort((a, b) => a - b);
  for (const empId of sortedIds) {
    const empSlot = lookupBuildingDenseSlot(empIndex.index, empId);
    if (!isExistingEmployerEligible(empIndex, empSlot, params)) continue;
    const d = estimateSlotRoadDist(empIndex, empSlot, params.resContact);
    if (d <= params.maxDistAllowed && isBetterEmployerCandidate(empId, d, best)) {
      best.dist = d;
      best.empId = empId;
      best.empSlot = empSlot;
    }
  }
  return best;
}

function scanTierZoneBucketWithPrune(
  empIndex: EmployerSpatialIndex,
  bucket: number[],
  resContact: RoadContact,
  query: {
    tier: number;
    indOnly: boolean;
    best: { empId: number; empSlot: number; dist: number };
  },
): void {
  const openArr = empIndex.openBySlotStar;
  const compArr = empIndex.empCompId;
  const isIndArr = empIndex.empIsInd;
  const all = empIndex.index.all;
  const resComp = resContact.componentId;
  let write = 0;

  for (const empSlot of bucket) {
    if (i32At(openArr, (empSlot << 2) + query.tier) <= 0) continue;
    bucket[write] = empSlot;
    write += 1;
    if (query.indOnly && u8At(isIndArr, empSlot) === 0) continue;
    if ((compArr[empSlot] ?? -1) !== resComp) continue;
    const d = estimateSlotRoadDist(empIndex, empSlot, resContact);
    const empId = all[empSlot]?.id ?? -1;
    if (isBetterEmployerCandidate(empId, d, query.best)) {
      query.best.dist = d;
      query.best.empId = empId;
      query.best.empSlot = empSlot;
    }
  }
  bucket.length = write;
}

function scanZoneRowForOpenEmployer(
  empIndex: EmployerSpatialIndex,
  tierBuckets: readonly number[][],
  rowBounds: { rowOff: number; x0: number; x1: number; borderOnly: boolean },
  query: {
    resContact: RoadContact;
    bucketQuery: {
      tier: number;
      indOnly: boolean;
      best: { empId: number; empSlot: number; dist: number };
    };
  },
): void {
  const step =
    rowBounds.borderOnly && rowBounds.x1 > rowBounds.x0 ? rowBounds.x1 - rowBounds.x0 : 1;
  for (let zx = rowBounds.x0; zx <= rowBounds.x1; zx += step) {
    const bucket = tierBuckets[rowBounds.rowOff + zx];
    if (bucket && bucket.length > 0) {
      scanTierZoneBucketWithPrune(empIndex, bucket, query.resContact, query.bucketQuery);
    }
  }
}

function scanZoneRingForOpenEmployer(
  empIndex: EmployerSpatialIndex,
  ring: { czx: number; czy: number; radius: number },
  query: { resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; empSlot: number; dist: number } {
  const best = { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  const tierBuckets = empIndex.byTierZone[query.tier];
  if (!tierBuckets) return best;
  const x0 = Math.max(0, ring.czx - ring.radius);
  const x1 = Math.min(EMPLOYER_BLOCK_DIM - 1, ring.czx + ring.radius);
  const y0 = Math.max(0, ring.czy - ring.radius);
  const y1 = Math.min(EMPLOYER_BLOCK_DIM - 1, ring.czy + ring.radius);
  const rowQuery = {
    resContact: query.resContact,
    bucketQuery: { tier: query.tier, indOnly: query.indOnly, best },
  };

  for (let zy = y0; zy <= y1; zy++) {
    scanZoneRowForOpenEmployer(
      empIndex,
      tierBuckets,
      {
        rowOff: zy * EMPLOYER_BLOCK_DIM,
        x0,
        x1,
        borderOnly: ring.radius > 0 && zy > y0 && zy < y1,
      },
      rowQuery,
    );
  }
  return best;
}

function findFallbackOpenEmployer(
  empIndex: EmployerSpatialIndex,
  params: { res: SyncBuilding; resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; empSlot: number; dist: number } {
  if (!hasAnyOpenJobsInComp(empIndex, params.resContact.componentId, params.tier, params.indOnly)) {
    return { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  }
  const czx = clampInt(params.res.anchorX >> EMPLOYER_BLOCK_SHIFT, 0, EMPLOYER_BLOCK_DIM - 1);
  const czy = clampInt(params.res.anchorY >> EMPLOYER_BLOCK_SHIFT, 0, EMPLOYER_BLOCK_DIM - 1);
  for (let radius = 0; radius < EMPLOYER_BLOCK_DIM; radius++) {
    const found = scanZoneRingForOpenEmployer(empIndex, { czx, czy, radius }, params);
    if (found.empId >= 0) return found;
  }
  return { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
}

export function resolveNearestOpenEmployerForTier(
  empIndex: EmployerSpatialIndex,
  shortest: RoadMultiSourceResult | null,
  params: { res: SyncBuilding; resContact: RoadContact; tier: number; indOnly: boolean },
): { empId: number; empSlot: number; dist: number } {
  if (!shortest) return { empId: -1, empSlot: -1, dist: ROAD_DIST_INF };
  const q = queryNearestSourceFromContact(shortest, params.resContact);
  if (q.sourceId >= 0 && q.dist < ROAD_DIST_INF) {
    const empSlot = lookupBuildingDenseSlot(empIndex.index, q.sourceId);
    if (empSlot >= 0 && i32At(empIndex.openBySlotStar, (empSlot << 2) + params.tier) > 0) {
      return { empId: q.sourceId, empSlot, dist: q.dist };
    }
  }
  return findFallbackOpenEmployer(empIndex, params);
}
