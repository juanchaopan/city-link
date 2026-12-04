import { EDGE_DIRECTIONS, MAP_SIZE, REGION_GRID_SIZE, SLOTS_PER_REGION } from './codec';
import type { Climate, EdgeDirection } from './codec';
import { createRng, hash1D, hash2D, u8 } from './fixed';
import type { Rng } from './fixed';

/** 四向边界顺序。 */
export const DIRS = EDGE_DIRECTIONS;

/** 四向网格 X 增量。 */
export const DX: Record<EdgeDirection, number> = { N: 0, E: 1, S: 0, W: -1 };

/** 四向网格 Y 增量。 */
export const DY: Record<EdgeDirection, number> = { N: -1, E: 0, S: 1, W: 0 };

/** 四向反方向映射。 */
export const OPP: Record<EdgeDirection, EdgeDirection> = { N: 'S', E: 'W', S: 'N', W: 'E' };

/** 四向左转映射。 */
export const LEFT: Record<EdgeDirection, EdgeDirection> = { N: 'W', W: 'S', S: 'E', E: 'N' };

/** 四向右转映射。 */
export const RIGHT: Record<EdgeDirection, EdgeDirection> = { N: 'E', E: 'S', S: 'W', W: 'N' };

/** 每个地区的边长（4×4 = 16 个位置）。 */
export const REGION_SIZE = REGION_GRID_SIZE;

export { SLOTS_PER_REGION };

/** 位置边界类型。 */
export type SlotEdgeType = 'coast' | 'mountain' | 'shared' | 'region_border' | 'gateway';

/** 国家外边界类型。 */
export type OuterSideType = 'coast' | 'mountain';

/** 单个位置的一条边界元数据。 */
export interface CountrySlotEdge {
  type: SlotEdgeType;
  neighborId: number;
  isGateway: boolean;
  riverOffset: number;
  corridorStart: number;
  corridorEnd: number;
}

/** 国家内的单个位置元数据。 */
export interface CountrySlot {
  id: number;
  regionId: number;
  climate: Climate;
  slotX: number;
  slotY: number;
  gx: number;
  gy: number;
  edges: Record<EdgeDirection, CountrySlotEdge>;
  coastal: boolean;
  gateway: boolean;
  confluence: boolean;
  inland: boolean;
  riverDegree: number;
  seaMouthSide: EdgeDirection | null;
  seaMouthOffset: number;
}

/** 国家内的单个地区元数据。 */
export interface CountryRegion {
  id: number;
  rx: number;
  ry: number;
  climate: Climate;
  outerSides: Partial<Record<EdgeDirection, OuterSideType>>;
  slots: CountrySlot[];
}

/** 跨地区陆路口岸配对。 */
export interface CountryGateway {
  a: number;
  b: number;
  dir: EdgeDirection;
}

/** 全国河网生成树边。 */
export interface RiverTreeEdge {
  a: number;
  b: number;
  dir: EdgeDirection;
  offset: number;
}

/** 单个位置的一个通航河口记录。 */
export interface SlotRiverEntry {
  side: EdgeDirection;
  offset: number;
  neighborId: number;
}

/** 单个位置的河网出入信息（供水运选路写入 river_network.slot_entries）。 */
export interface SlotRiverRecord {
  slotId: number;
  regionId: number;
  gx: number;
  gy: number;
  entries: SlotRiverEntry[];
  seaMouth: { side: EdgeDirection; offset: number } | null;
}

/** 全国连通河网数据。 */
export interface CountryRiverNetwork {
  treeEdges: RiverTreeEdge[];
  slotEntries: SlotRiverRecord[];
}

/** 完整国家骨架（不规则 4 地区、64 位置、跨地区口岸与全国河网）。 */
export interface CountryLayout {
  seed: number;
  mapSize: number;
  gridW: number;
  gridH: number;
  regions: CountryRegion[];
  slots: CountrySlot[];
  slotMap: Map<string, CountrySlot>;
  gateways: CountryGateway[];
  riverNetwork: CountryRiverNetwork;
}

/** 创建国家时的可选参数。 */
export interface CreateCountryOptions {
  mapSize?: number;
  shapeIndex?: number;
}

/** 地区内 1..16 位置分配顺序的输入。 */
export interface RegionSlotOrderInput {
  gatewayCoords: readonly { x: number; y: number }[];
  startCoord?: { x: number; y: number };
}

/** 地区内单个位置的分配次序坐标。 */
export interface OrderedSlotCoord {
  seq: number;
  x: number;
  y: number;
}

/** 6 种跨越北中南 3 个气候带的不规则 4 地区拼图（ry=0 寒冷，ry=1 温和，ry=2 炎热）。 */
const COUNTRY_SHAPES: readonly (readonly (readonly [number, number])[])[] = [
  [
    [0, 0],
    [0, 1],
    [1, 1],
    [1, 2],
  ],
  [
    [1, 0],
    [1, 1],
    [0, 1],
    [0, 2],
  ],
  [
    [0, 0],
    [0, 1],
    [1, 1],
    [0, 2],
  ],
  [
    [1, 0],
    [1, 1],
    [0, 1],
    [1, 2],
  ],
  [
    [0, 0],
    [1, 0],
    [1, 1],
    [1, 2],
  ],
  [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 2],
  ],
];

const CLIMATES_BY_ROW: readonly Climate[] = ['cold', 'temperate', 'hot'];

const COUNTRY_PREFIXES = [
  '苍澜',
  '云海',
  '青岚',
  '星川',
  '曦光',
  '翡翠',
  '长河',
  '金穗',
  '白鹭',
  '松风',
  '南屏',
  '景明',
  '瑞云',
  '朝霞',
  '安澜',
  '远山',
] as const;

const COUNTRY_SUFFIXES = ['联邦', '王国', '共和国', '公国', '同盟', '群岛'] as const;

const REGION_PREFIXES_BY_CLIMATE: Record<Climate, readonly string[]> = {
  cold: ['雪松', '冰川', '霜林', '寒峰', '北麓', '银杉', '松涛', '白崖'],
  temperate: ['青原', '碧水', '翠谷', '明湖', '晴川', '竹溪', '芳洲', '东篱'],
  hot: ['珊瑚', '椰风', '金沙', '海韵', '炎湾', '碧海', '栖霞', '南洋'],
};

const REGION_SUFFIXES = ['高原', '盆地', '平原', '湾区', '河谷', '海岸', '丘陵', '半岛'] as const;

function slotKey(gx: number, gy: number): string {
  return `${String(gx)},${String(gy)}`;
}

function edgeKey(ax: number, ay: number, bx: number, by: number): string {
  if (ax < bx || (ax === bx && ay < by)) {
    return `${String(ax)},${String(ay)}:${String(bx)},${String(by)}`;
  }
  return `${String(bx)},${String(by)}:${String(ax)},${String(ay)}`;
}

interface CorridorInput {
  seed: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  hasCoastStart: boolean;
  hasCoastEnd: boolean;
  riverOffset: number;
  mapSize: number;
}

function computeSharedCorridor(input: CorridorInput): [number, number] {
  const { seed, ax, ay, bx, by, hasCoastStart, hasCoastEnd, riverOffset, mapSize } = input;
  const safeMin = hasCoastStart ? 66 : 22;
  const safeMax = hasCoastEnd ? mapSize - 66 : mapSize - 22;
  const corridorLen = 36;
  const halfLen = corridorLen >> 1;

  if (riverOffset < 0) {
    const lo = safeMin + halfLen;
    const hi = safeMax - halfLen;
    const h = hash2D(seed ^ 0x51a7c3, ax * 31 + bx, ay * 37 + by);
    const center = lo + (h % Math.max(1, hi - lo + 1));
    return [center - halfLen, center + halfLen - 1];
  }

  const gap = 24;
  const leftLo = safeMin;
  const leftHi = riverOffset - gap;
  const rightLo = riverOffset + gap;
  const rightHi = safeMax;

  const useLeft = leftHi - leftLo >= rightHi - rightLo;
  const bandLo = useLeft ? leftLo : rightLo;
  const bandHi = useLeft ? leftHi : rightHi;
  const avail = bandHi - bandLo;
  const actualLen = avail < corridorLen ? Math.max(28, avail) : corridorLen;
  const slack = Math.max(0, avail - actualLen);
  const h = hash2D(seed ^ 0x73b91f, ax * 17 + bx, ay * 29 + by);
  const start = bandLo + (slack > 0 ? h % (slack + 1) : 0);
  return [start, start + actualLen - 1];
}

function pickRiverOffset(
  rng: Rng,
  hasCoastStart: boolean,
  hasCoastEnd: boolean,
  avoidOffsets: readonly number[],
  mapSize: number,
): number {
  const minOff = hasCoastStart ? 82 : 56;
  const maxOff = hasCoastEnd ? mapSize - 82 : mapSize - 56;
  const minStagger = 48;

  let bestOff = (minOff + maxOff) >> 1;
  let bestMinDist = -1;

  for (let tries = 0; tries < 24; tries++) {
    const cand = rng.nextRange(minOff, maxOff);
    let minDist = 999;
    for (const avoid of avoidOffsets) {
      const d = cand > avoid ? cand - avoid : avoid - cand;
      if (d < minDist) minDist = d;
    }
    if (minDist >= minStagger) return cand;
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestOff = cand;
    }
  }
  return bestOff;
}

function buildRegions(shapeCoords: readonly (readonly [number, number])[]): {
  regions: CountryRegion[];
  regionMap: Map<string, CountryRegion>;
  maxRx: number;
  maxRy: number;
} {
  const regions: CountryRegion[] = [];
  const regionMap = new Map<string, CountryRegion>();
  let maxRx = 0;
  let maxRy = 0;

  for (let i = 0; i < shapeCoords.length; i++) {
    const coord = shapeCoords[i];
    if (!coord) continue;
    const [rx, ry] = coord;
    if (rx > maxRx) maxRx = rx;
    if (ry > maxRy) maxRy = ry;
    const region: CountryRegion = {
      id: i,
      rx,
      ry,
      climate: CLIMATES_BY_ROW[ry] ?? 'temperate',
      outerSides: {},
      slots: [],
    };
    regions.push(region);
    regionMap.set(slotKey(rx, ry), region);
  }
  return { regions, regionMap, maxRx, maxRy };
}

interface OuterRegionEdge {
  region: CountryRegion;
  dir: EdgeDirection;
}

function collectOuterEdges(
  regions: readonly CountryRegion[],
  regionMap: ReadonlyMap<string, CountryRegion>,
): OuterRegionEdge[] {
  const outerEdges: OuterRegionEdge[] = [];
  for (const reg of regions) {
    for (const dir of DIRS) {
      if (!regionMap.has(slotKey(reg.rx + DX[dir], reg.ry + DY[dir]))) {
        reg.outerSides[dir] = 'mountain';
        outerEdges.push({ region: reg, dir });
      }
    }
  }
  return outerEdges;
}

function assignCoasts(
  regions: readonly CountryRegion[],
  regionMap: ReadonlyMap<string, CountryRegion>,
  rng: Rng,
): void {
  const outerEdges = collectOuterEdges(regions, regionMap);
  const candidateDirs: EdgeDirection[] = ['E', 'S', 'W', 'N'];
  for (let i = candidateDirs.length - 1; i > 0; i--) {
    const j = rng.nextInt(i + 1);
    const tmp = candidateDirs[i];
    const swap = candidateDirs[j];
    if (tmp !== undefined && swap !== undefined) {
      candidateDirs[i] = swap;
      candidateDirs[j] = tmp;
    }
  }

  const targetCoastRegions = rng.nextRange(1, Math.min(3, regions.length - 1));
  const coastalRegionIds = new Set<number>();

  for (const dir of candidateDirs) {
    if (coastalRegionIds.size >= targetCoastRegions) break;
    applyCoastDirection(outerEdges, dir, targetCoastRegions, coastalRegionIds, rng);
  }

  ensureCoastBalance(regions, outerEdges, coastalRegionIds);
}

function applyCoastDirection(
  outerEdges: readonly OuterRegionEdge[],
  dir: EdgeDirection,
  targetCoastRegions: number,
  coastalRegionIds: Set<number>,
  rng: Rng,
): void {
  for (const edge of outerEdges) {
    if (edge.dir !== dir) continue;
    if (coastalRegionIds.size >= targetCoastRegions && !coastalRegionIds.has(edge.region.id)) {
      continue;
    }
    const currentCoasts = DIRS.filter((d) => edge.region.outerSides[d] === 'coast').length;
    if (currentCoasts >= 2) continue;
    edge.region.outerSides[edge.dir] = 'coast';
    coastalRegionIds.add(edge.region.id);
    if (coastalRegionIds.size >= targetCoastRegions && rng.nextInt(3) !== 0) break;
  }
}

function ensureCoastBalance(
  regions: readonly CountryRegion[],
  outerEdges: readonly OuterRegionEdge[],
  coastalRegionIds: Set<number>,
): void {
  const firstEdge = outerEdges[0];
  if (coastalRegionIds.size === 0 && firstEdge) {
    firstEdge.region.outerSides[firstEdge.dir] = 'coast';
    coastalRegionIds.add(firstEdge.region.id);
  }
  const lastReg = regions[regions.length - 1];
  if (coastalRegionIds.size >= regions.length && lastReg) {
    for (const dir of DIRS) {
      if (lastReg.outerSides[dir] === 'coast') lastReg.outerSides[dir] = 'mountain';
    }
    coastalRegionIds.delete(lastReg.id);
  }
}

function makeEmptyEdge(type: SlotEdgeType, neighborId: number): CountrySlotEdge {
  return {
    type,
    neighborId,
    isGateway: false,
    riverOffset: -1,
    corridorStart: -1,
    corridorEnd: -1,
  };
}

function createSlotsAndEdges(regions: readonly CountryRegion[]): {
  slots: CountrySlot[];
  slotMap: Map<string, CountrySlot>;
} {
  const slots: CountrySlot[] = [];
  const slotMap = new Map<string, CountrySlot>();
  let nextSlotId = 0;

  for (const reg of regions) {
    for (let sy = 0; sy < REGION_SIZE; sy++) {
      for (let sx = 0; sx < REGION_SIZE; sx++) {
        const gx = reg.rx * REGION_SIZE + sx;
        const gy = reg.ry * REGION_SIZE + sy;
        const slot: CountrySlot = {
          id: nextSlotId++,
          regionId: reg.id,
          climate: reg.climate,
          slotX: sx,
          slotY: sy,
          gx,
          gy,
          edges: {
            N: makeEmptyEdge('mountain', -1),
            E: makeEmptyEdge('mountain', -1),
            S: makeEmptyEdge('mountain', -1),
            W: makeEmptyEdge('mountain', -1),
          },
          coastal: false,
          gateway: false,
          confluence: false,
          inland: false,
          riverDegree: 0,
          seaMouthSide: null,
          seaMouthOffset: -1,
        };
        slots.push(slot);
        reg.slots.push(slot);
        slotMap.set(slotKey(gx, gy), slot);
      }
    }
  }

  populateSlotEdges(regions, slots, slotMap);
  return { slots, slotMap };
}

function assignSingleSlotEdge(
  reg: CountryRegion,
  slot: CountrySlot,
  dir: EdgeDirection,
  slotMap: ReadonlyMap<string, CountrySlot>,
): void {
  const neighbor = slotMap.get(slotKey(slot.gx + DX[dir], slot.gy + DY[dir]));
  if (!neighbor) {
    const outerType = reg.outerSides[dir] ?? 'mountain';
    slot.edges[dir] = makeEmptyEdge(outerType, -1);
    if (outerType === 'coast') slot.coastal = true;
    return;
  }
  const edgeType: SlotEdgeType = neighbor.regionId === slot.regionId ? 'shared' : 'region_border';
  slot.edges[dir] = makeEmptyEdge(edgeType, neighbor.id);
}

function populateSlotEdges(
  regions: readonly CountryRegion[],
  slots: readonly CountrySlot[],
  slotMap: ReadonlyMap<string, CountrySlot>,
): void {
  for (const slot of slots) {
    const reg = regions[slot.regionId];
    if (!reg) continue;
    for (const dir of DIRS) {
      assignSingleSlotEdge(reg, slot, dir, slotMap);
    }
  }
}

function collectRegionBorderPairs(
  reg: CountryRegion,
  dir: 'E' | 'S',
  slotMap: ReadonlyMap<string, CountrySlot>,
): [CountrySlot, CountrySlot][] {
  const pairs: [CountrySlot, CountrySlot][] = [];
  for (let i = 0; i < REGION_SIZE; i++) {
    const aGx = dir === 'E' ? reg.rx * REGION_SIZE + (REGION_SIZE - 1) : reg.rx * REGION_SIZE + i;
    const aGy = dir === 'E' ? reg.ry * REGION_SIZE + i : reg.ry * REGION_SIZE + (REGION_SIZE - 1);
    const slotA = slotMap.get(slotKey(aGx, aGy));
    const slotB = slotMap.get(slotKey(aGx + DX[dir], aGy + DY[dir]));
    if (slotA && slotB) pairs.push([slotA, slotB]);
  }
  return pairs;
}

function markGatewayPairs(
  pairs: readonly [CountrySlot, CountrySlot][],
  dir: 'E' | 'S',
  rng: Rng,
  gateways: CountryGateway[],
): void {
  const gwCount = rng.nextRange(1, 2);
  const indices = rng.nextInt(2) === 1 ? [2, 1, 0, 3] : [1, 2, 0, 3];
  for (let k = 0; k < gwCount && k < pairs.length; k++) {
    const pair = pairs[indices[k] ?? 0];
    if (!pair) continue;
    const [a, b] = pair;
    a.edges[dir].type = 'gateway';
    a.edges[dir].isGateway = true;
    b.edges[OPP[dir]].type = 'gateway';
    b.edges[OPP[dir]].isGateway = true;
    a.gateway = true;
    b.gateway = true;
    gateways.push({ a: a.id, b: b.id, dir });
  }
}

function assignGateways(
  regions: readonly CountryRegion[],
  regionMap: ReadonlyMap<string, CountryRegion>,
  slotMap: ReadonlyMap<string, CountrySlot>,
  rng: Rng,
): CountryGateway[] {
  const gateways: CountryGateway[] = [];
  const checkDirs: readonly ('E' | 'S')[] = ['E', 'S'];

  for (const reg of regions) {
    for (const dir of checkDirs) {
      if (!regionMap.has(slotKey(reg.rx + DX[dir], reg.ry + DY[dir]))) continue;
      const pairs = collectRegionBorderPairs(reg, dir, slotMap);
      markGatewayPairs(pairs, dir, rng, gateways);
    }
  }
  return gateways;
}

function edgeCoastEnds(
  slots: readonly CountrySlot[],
  slotA: CountrySlot,
  dir: EdgeDirection,
): [boolean, boolean] {
  const slotB = slots[slotA.edges[dir].neighborId];
  if (!slotB) return [false, false];
  if (dir === 'N' || dir === 'S') {
    return [
      slotA.edges.W.type === 'coast' || slotB.edges.W.type === 'coast',
      slotA.edges.E.type === 'coast' || slotB.edges.E.type === 'coast',
    ];
  }
  return [
    slotA.edges.N.type === 'coast' || slotB.edges.N.type === 'coast',
    slotA.edges.S.type === 'coast' || slotB.edges.S.type === 'coast',
  ];
}

interface RiverBuildState {
  slots: readonly CountrySlot[];
  rng: Rng;
  mapSize: number;
  visited: Uint8Array;
  degree: Uint8Array;
  visitedList: CountrySlot[];
  treeEdges: RiverTreeEdge[];
}

function connectRiverEdge(state: RiverBuildState, slotA: CountrySlot, dir: EdgeDirection): void {
  const neighborId = slotA.edges[dir].neighborId;
  const slotB = state.slots[neighborId];
  if (!slotB) return;
  const opp = OPP[dir];
  const [coastStart, coastEnd] = edgeCoastEnds(state.slots, slotA, dir);

  const avoid: number[] = [];
  if (slotA.edges[opp].riverOffset >= 0) avoid.push(slotA.edges[opp].riverOffset);
  if (slotB.edges[dir].riverOffset >= 0) avoid.push(slotB.edges[dir].riverOffset);

  const offset = pickRiverOffset(state.rng, coastStart, coastEnd, avoid, state.mapSize);
  slotA.edges[dir].riverOffset = offset;
  slotB.edges[opp].riverOffset = offset;
  state.degree[slotA.id] = (state.degree[slotA.id] ?? 0) + 1;
  state.degree[slotB.id] = (state.degree[slotB.id] ?? 0) + 1;
  state.treeEdges.push({ a: slotA.id, b: slotB.id, dir, offset });
}

function adjVisitedCount(state: RiverBuildState, slot: CountrySlot, ignoreId: number): number {
  let count = 0;
  for (const d of DIRS) {
    const nid = slot.edges[d].neighborId;
    if (nid >= 0 && nid !== ignoreId && (state.visited[nid] ?? 0) !== 0) count++;
  }
  return count;
}

function walkMainTrunk(state: RiverBuildState, startSlot: CountrySlot): void {
  let cur = startSlot;
  let heading: EdgeDirection = DIRS[state.rng.nextInt(4)] ?? 'E';
  const trunkTarget = Math.min(state.slots.length - 1, 16 + state.rng.nextInt(12));

  for (let step = 0; step < trunkTarget; step++) {
    const roll = state.rng.nextInt(100);
    const order: readonly EdgeDirection[] =
      roll < 52
        ? [heading, LEFT[heading], RIGHT[heading], OPP[heading]]
        : roll < 76
          ? [LEFT[heading], heading, RIGHT[heading], OPP[heading]]
          : [RIGHT[heading], heading, LEFT[heading], OPP[heading]];

    const next = pickTrunkStep(state, cur, order, step < trunkTarget - 4);
    if (!next) break;
    connectRiverEdge(state, cur, next.dir);
    state.visited[next.target.id] = 1;
    cur = next.target;
    state.visitedList.push(cur);
    heading = next.dir;
  }
}

function pickTrunkStep(
  state: RiverBuildState,
  cur: CountrySlot,
  order: readonly EdgeDirection[],
  avoidAdjacent: boolean,
): { dir: EdgeDirection; target: CountrySlot } | null {
  if ((state.degree[cur.id] ?? 0) >= 3) return null;
  for (const dir of order) {
    const nid = cur.edges[dir].neighborId;
    if (nid < 0 || (state.visited[nid] ?? 0) !== 0) continue;
    const target = state.slots[nid];
    if (!target) continue;
    if (avoidAdjacent && adjVisitedCount(state, target, cur.id) > 0) continue;
    return { dir, target };
  }
  return null;
}

interface BranchCandidate {
  from: CountrySlot;
  dir: EdgeDirection;
  to: CountrySlot;
  tight: number;
}

function collectBranchCandidates(state: RiverBuildState): {
  tips: BranchCandidate[];
  branches: BranchCandidate[];
  fallbacks: BranchCandidate[];
} {
  const tips: BranchCandidate[] = [];
  const branches: BranchCandidate[] = [];
  const fallbacks: BranchCandidate[] = [];

  for (const u of state.visitedList) {
    const deg = state.degree[u.id] ?? 0;
    for (const dir of DIRS) {
      const nid = u.edges[dir].neighborId;
      if (nid < 0 || (state.visited[nid] ?? 0) !== 0) continue;
      const v = state.slots[nid];
      if (!v) continue;
      const cand: BranchCandidate = { from: u, dir, to: v, tight: adjVisitedCount(state, v, u.id) };
      if (deg <= 1) tips.push(cand);
      else if (deg === 2) branches.push(cand);
      else fallbacks.push(cand);
    }
  }
  return { tips, branches, fallbacks };
}

function selectCandidatePool(
  state: RiverBuildState,
  confluenceCount: number,
  maxConfluences: number,
): BranchCandidate[] {
  const { tips, branches, fallbacks } = collectBranchCandidates(state);
  if (tips.length > 0 && branches.length > 0) {
    const wantBranch = confluenceCount < maxConfluences && state.rng.nextInt(100) < 30;
    return wantBranch ? branches : tips;
  }
  if (tips.length > 0) return tips;
  if (branches.length > 0) return branches;
  return fallbacks;
}

function chooseBranchCandidate(
  state: RiverBuildState,
  confluenceCount: number,
  maxConfluences: number,
): BranchCandidate | null {
  const pool = selectCandidatePool(state, confluenceCount, maxConfluences);
  if (pool.length === 0) return null;

  let minTight = 99;
  for (const item of pool) {
    if (item.tight < minTight) minTight = item.tight;
  }
  const best = pool.filter((item) => item.tight === minTight);
  return best[state.rng.nextInt(best.length)] ?? null;
}

function assignStartSeaMouth(startSlot: CountrySlot, rng: Rng, mapSize: number): void {
  if (!startSlot.coastal) return;
  const coastDirs = DIRS.filter((d) => startSlot.edges[d].type === 'coast');
  const cDir = coastDirs[rng.nextInt(coastDirs.length)];
  if (!cDir) return;
  startSlot.seaMouthSide = cDir;
  startSlot.seaMouthOffset = rng.nextRange(80, mapSize - 80);
}

function buildRiverTree(
  slots: readonly CountrySlot[],
  rng: Rng,
  mapSize: number,
): { treeEdges: RiverTreeEdge[]; degree: Uint8Array } {
  const state: RiverBuildState = {
    slots,
    rng,
    mapSize,
    visited: new Uint8Array(slots.length),
    degree: new Uint8Array(slots.length),
    visitedList: [],
    treeEdges: [],
  };

  const coastalSlots = slots.filter((s) => s.coastal);
  const startSlot =
    coastalSlots.length > 0
      ? coastalSlots[rng.nextInt(coastalSlots.length)]
      : slots[slots.length >> 1];
  if (!startSlot) return { treeEdges: [], degree: state.degree };

  state.visited[startSlot.id] = 1;
  state.visitedList.push(startSlot);
  assignStartSeaMouth(startSlot, rng, mapSize);
  walkMainTrunk(state, startSlot);

  let confluenceCount = 0;
  const maxConfluences = Math.max(4, ((slots.length * 22) / 100) | 0);
  while (state.visitedList.length < slots.length) {
    const chosen = chooseBranchCandidate(state, confluenceCount, maxConfluences);
    if (!chosen) break;
    const prevDeg = u8(state.degree, chosen.from.id);
    connectRiverEdge(state, chosen.from, chosen.dir);
    if (prevDeg === 2 && u8(state.degree, chosen.from.id) === 3) confluenceCount++;
    state.visited[chosen.to.id] = 1;
    state.visitedList.push(chosen.to);
  }

  return { treeEdges: state.treeEdges, degree: state.degree };
}

function assignCorridors(slots: readonly CountrySlot[], seed: number, mapSize: number): void {
  const doneEdges = new Set<string>();
  for (const slot of slots) {
    for (const dir of DIRS) {
      const edge = slot.edges[dir];
      if (edge.neighborId < 0) continue;
      const other = slots[edge.neighborId];
      if (!other) continue;
      const key = edgeKey(slot.gx, slot.gy, other.gx, other.gy);
      if (doneEdges.has(key)) continue;
      doneEdges.add(key);

      const [hasCoastStart, hasCoastEnd] = edgeCoastEnds(slots, slot, dir);
      const [cStart, cEnd] = computeSharedCorridor({
        seed,
        ax: slot.gx,
        ay: slot.gy,
        bx: other.gx,
        by: other.gy,
        hasCoastStart,
        hasCoastEnd,
        riverOffset: edge.riverOffset,
        mapSize,
      });
      edge.corridorStart = cStart;
      edge.corridorEnd = cEnd;
      other.edges[OPP[dir]].corridorStart = cStart;
      other.edges[OPP[dir]].corridorEnd = cEnd;
    }
  }
}

function maybeAssignLeafSeaMouth(slot: CountrySlot, seed: number, mapSize: number): void {
  if (!slot.coastal || slot.riverDegree !== 1 || slot.seaMouthSide) return;
  if ((hash1D(seed ^ 0x99a1b, slot.id) & 15) >= 7) return;
  const coastDirs = DIRS.filter((d) => slot.edges[d].type === 'coast');
  const cDir = coastDirs[hash1D(seed ^ 0x44f21, slot.id) % coastDirs.length];
  if (!cDir) return;
  slot.seaMouthSide = cDir;
  slot.seaMouthOffset = 72 + (hash1D(seed ^ 0x55e32, slot.id) % (mapSize - 144));
}

function finalizeSlotsAndEntries(
  slots: readonly CountrySlot[],
  degree: Uint8Array,
  seed: number,
  mapSize: number,
): SlotRiverRecord[] {
  for (const slot of slots) {
    slot.riverDegree = u8(degree, slot.id);
    maybeAssignLeafSeaMouth(slot, seed, mapSize);
    slot.confluence = slot.riverDegree >= 3;
    slot.inland = !slot.coastal && !slot.gateway && !slot.confluence;
  }

  return slots.map((s) => ({
    slotId: s.id,
    regionId: s.regionId,
    gx: s.gx,
    gy: s.gy,
    entries: DIRS.filter((d) => s.edges[d].riverOffset >= 0).map((d) => ({
      side: d,
      offset: s.edges[d].riverOffset,
      neighborId: s.edges[d].neighborId,
    })),
    seaMouth: s.seaMouthSide ? { side: s.seaMouthSide, offset: s.seaMouthOffset } : null,
  }));
}

/** 生成不规则 4 地区国家与 100% 覆盖全国 64 位置的连通河网生成树。 */
export function createCountry(seed: number, options: CreateCountryOptions = {}): CountryLayout {
  const mapSize = options.mapSize ?? MAP_SIZE;
  const uSeed = seed >>> 0;
  const rng = createRng((uSeed ^ 0x13579bdf) >>> 0);

  const shapeIdx = options.shapeIndex ?? rng.nextInt(COUNTRY_SHAPES.length);
  const shapeCoords = COUNTRY_SHAPES[shapeIdx % COUNTRY_SHAPES.length] ?? COUNTRY_SHAPES[0];
  if (!shapeCoords) {
    throw new Error('Missing country shape definition');
  }

  const { regions, regionMap, maxRx, maxRy } = buildRegions(shapeCoords);
  assignCoasts(regions, regionMap, rng);
  const { slots, slotMap } = createSlotsAndEdges(regions);
  const gateways = assignGateways(regions, regionMap, slotMap, rng);
  const { treeEdges, degree } = buildRiverTree(slots, rng, mapSize);
  assignCorridors(slots, uSeed, mapSize);
  const slotEntries = finalizeSlotsAndEntries(slots, degree, uSeed, mapSize);

  return {
    seed: uSeed,
    mapSize,
    gridW: (maxRx + 1) * REGION_SIZE,
    gridH: (maxRy + 1) * REGION_SIZE,
    regions,
    slots,
    slotMap,
    gateways,
    riverNetwork: { treeEdges, slotEntries },
  };
}

function cornerTouchesTypes(
  country: CountryLayout,
  cgx: number,
  cgy: number,
): { touchesCoast: boolean; touchesMountain: boolean } {
  const probes: readonly [number, number, EdgeDirection, EdgeDirection][] = [
    [cgx - 1, cgy - 1, 'E', 'S'],
    [cgx, cgy - 1, 'W', 'S'],
    [cgx - 1, cgy, 'E', 'N'],
    [cgx, cgy, 'W', 'N'],
  ];
  let touchesCoast = false;
  let touchesMountain = false;
  for (const [sx, sy, hSide, vSide] of probes) {
    const slot = country.slotMap.get(slotKey(sx, sy));
    if (!slot) continue;
    const hType = slot.edges[hSide].type;
    const vType = slot.edges[vSide].type;
    if (hType === 'coast' || vType === 'coast') touchesCoast = true;
    if (hType === 'mountain' || vType === 'mountain') touchesMountain = true;
  }
  return { touchesCoast, touchesMountain };
}

function cornerAdjacentToCoastalSlot(country: CountryLayout, cgx: number, cgy: number): boolean {
  for (let dy = -1; dy <= 0; dy++) {
    for (let dx = -1; dx <= 0; dx++) {
      const slot = country.slotMap.get(slotKey(cgx + dx, cgy + dy));
      if (slot?.coastal) return true;
    }
  }
  return false;
}

/** 确定性查询全国网格任意角点 (cgx, cgy) 的统一高度。 */
export function cornerHeightAt(
  country: CountryLayout,
  cgx: number,
  cgy: number,
  maxLevel: number,
  slopeRun: number,
): number {
  const { touchesCoast, touchesMountain } = cornerTouchesTypes(country, cgx, cgy);
  if (touchesCoast) return 0;
  if (touchesMountain) {
    if (cornerAdjacentToCoastalSlot(country, cgx, cgy)) {
      return Math.min(maxLevel, Math.max(1, maxLevel - 1));
    }
    return maxLevel;
  }
  const h = hash2D(country.seed ^ 0x2c4e8a, cgx, cgy) & 7;
  if (maxLevel >= 4 && slopeRun === 1 && h === 0) return 2;
  return 1;
}

function countSelectedNeighbors(selected: Uint8Array, x: number, y: number): number {
  let count = 0;
  for (const dir of DIRS) {
    const nx = x + DX[dir];
    const ny = y + DY[dir];
    if (nx >= 0 && nx < REGION_SIZE && ny >= 0 && ny < REGION_SIZE) {
      if (u8(selected, ny * REGION_SIZE + nx) !== 0) count++;
    }
  }
  return count;
}

interface OrderCandidate {
  x: number;
  y: number;
  isGateway: boolean;
  adjCount: number;
}

function isBetterOrderCandidate(a: OrderCandidate, b: OrderCandidate): boolean {
  if (a.isGateway !== b.isGateway) return a.isGateway;
  if (a.adjCount !== b.adjCount) return a.adjCount > b.adjCount;
  if (a.y !== b.y) return a.y < b.y;
  return a.x < b.x;
}

function pickNextRegionSlot(
  selected: Uint8Array,
  gatewayMask: Uint8Array,
): { x: number; y: number } {
  let best: OrderCandidate | null = null;
  for (let y = 0; y < REGION_SIZE; y++) {
    for (let x = 0; x < REGION_SIZE; x++) {
      const idx = y * REGION_SIZE + x;
      if ((selected[idx] ?? 0) !== 0) continue;
      const adjCount = countSelectedNeighbors(selected, x, y);
      if (adjCount === 0) continue;
      const cand: OrderCandidate = {
        x,
        y,
        isGateway: (gatewayMask[idx] ?? 0) !== 0,
        adjCount,
      };
      if (!best || isBetterOrderCandidate(cand, best)) best = cand;
    }
  }
  if (!best) {
    throw new Error('Failed to select next adjacent slot in 4x4 region');
  }
  return { x: best.x, y: best.y };
}

function isValidRegionCoord(x: number, y: number): boolean {
  return x >= 0 && x < REGION_SIZE && y >= 0 && y < REGION_SIZE;
}

function buildGatewayMask(gatewayCoords: readonly { x: number; y: number }[]): Uint8Array {
  const mask = new Uint8Array(SLOTS_PER_REGION);
  for (const gw of gatewayCoords) {
    if (isValidRegionCoord(gw.x, gw.y)) {
      mask[gw.y * REGION_SIZE + gw.x] = 1;
    }
  }
  return mask;
}

/**
 * 计算 4×4 地区内 1..16 的位置分配顺序（设计稿 5.1 节）：
 * 起点由调用方指定（第 1 地区默认 (0,0)，后续地区取对着上一地区口岸的口岸格）；
 * 每步在紧邻已选格的 4-邻域候选中优先选口岸格，其次选紧邻已选格数最多的最紧凑格，
 * 平手按 (y, x) 字典序打破。
 */
export function computeRegionSlotOrder(input: RegionSlotOrderInput): OrderedSlotCoord[] {
  const startX = input.startCoord?.x ?? 0;
  const startY = input.startCoord?.y ?? 0;
  if (!isValidRegionCoord(startX, startY)) {
    throw new Error(`Invalid region startCoord: (${String(startX)}, ${String(startY)})`);
  }

  const gatewayMask = buildGatewayMask(input.gatewayCoords);
  const selected = new Uint8Array(SLOTS_PER_REGION);
  selected[startY * REGION_SIZE + startX] = 1;
  const order: OrderedSlotCoord[] = [{ seq: 1, x: startX, y: startY }];

  for (let seq = 2; seq <= SLOTS_PER_REGION; seq++) {
    const next = pickNextRegionSlot(selected, gatewayMask);
    selected[next.y * REGION_SIZE + next.x] = 1;
    order.push({ seq, x: next.x, y: next.y });
  }
  return order;
}

function findGatewayStartTowardOpened(
  country: CountryLayout,
  region: CountryRegion,
  openedSet: ReadonlySet<number>,
): { x: number; y: number } | undefined {
  let best: { x: number; y: number } | undefined;
  for (const slot of region.slots) {
    if (!slot.gateway) continue;
    const facesOpened = DIRS.some((dir) => {
      const edge = slot.edges[dir];
      if (!edge.isGateway || edge.neighborId < 0) return false;
      const neighbor = country.slots[edge.neighborId];
      return neighbor !== undefined && openedSet.has(neighbor.regionId);
    });
    if (!facesOpened) continue;
    if (!best || slot.slotY < best.y || (slot.slotY === best.y && slot.slotX < best.x)) {
      best = { x: slot.slotX, y: slot.slotY };
    }
  }
  return best;
}

/** 按国家骨架和已开放地区列表，计算指定地区内 1..16 的位置分配顺序。 */
export function computeCountryRegionSlotOrder(
  country: CountryLayout,
  regionId: number,
  openedRegionIds: readonly number[] = [],
): OrderedSlotCoord[] {
  const region = country.regions[regionId];
  if (!region) {
    throw new Error(`Region not found: ${String(regionId)}`);
  }
  const gatewayCoords = region.slots
    .filter((s) => s.gateway)
    .map((s) => ({ x: s.slotX, y: s.slotY }));

  let startCoord: { x: number; y: number } | undefined;
  if (openedRegionIds.length > 0) {
    const latestId = openedRegionIds[openedRegionIds.length - 1];
    if (latestId !== undefined) {
      startCoord = findGatewayStartTowardOpened(country, region, new Set([latestId]));
    }
    startCoord ??= findGatewayStartTowardOpened(country, region, new Set(openedRegionIds));
  }
  return computeRegionSlotOrder({ gatewayCoords, startCoord });
}

/** 按国家序号（从 1 开始）确定性生成系统国家名。 */
export function generateCountryName(countrySeq: number): string {
  const idx = Math.max(0, (countrySeq | 0) - 1);
  const pLen = COUNTRY_PREFIXES.length;
  const sLen = COUNTRY_SUFFIXES.length;
  const total = pLen * sLen;
  const prefix = COUNTRY_PREFIXES[idx % pLen] ?? COUNTRY_PREFIXES[0];
  const suffix = COUNTRY_SUFFIXES[Math.trunc(idx / pLen) % sLen] ?? COUNTRY_SUFFIXES[0];
  const round = Math.trunc(idx / total);
  return round > 0 ? `${prefix}${suffix}${String(round + 1)}` : `${prefix}${suffix}`;
}

/** 按国家序号、地区序号（从 1 开始）与气候带确定性生成系统地区名。 */
export function generateRegionName(
  countrySeq: number,
  regionSeq: number,
  climate: Climate = 'temperate',
): string {
  const prefixes = REGION_PREFIXES_BY_CLIMATE[climate];
  const cIdx = Math.max(0, (countrySeq | 0) - 1);
  const rIdx = Math.max(0, (regionSeq | 0) - 1);
  const pIdx = (cIdx * 3 + rIdx) % prefixes.length;
  const sIdx = (cIdx + rIdx * 3) % REGION_SUFFIXES.length;
  const prefix = prefixes[pIdx] ?? prefixes[0] ?? '青原';
  const suffix = REGION_SUFFIXES[sIdx] ?? REGION_SUFFIXES[0];
  return `${prefix}${suffix}`;
}

/** 计算全服位置分配排序键：countrySeq * 1_000_000 + regionSeq * 100 + slotSeq。 */
export function computeOrderKey(countrySeq: number, regionSeq: number, slotSeq: number): number {
  return countrySeq * 1_000_000 + regionSeq * 100 + slotSeq;
}

/** 按地区序号在半个游戏日（默认 720 秒）内均匀错开结算偏移。 */
export function computeRegionSettleOffset(regionSeq: number, halfGameDaySec = 720): number {
  const idx = Math.max(0, (regionSeq | 0) - 1);
  return (idx * 181) % halfGameDaySec;
}
