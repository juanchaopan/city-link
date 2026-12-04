import { WATER_SEA } from './codec';
import type { EdgeDirection } from './codec';
import { DIRS, cornerHeightAt } from './country';
import type { CountryLayout, CountrySlot } from './country';
import { i16, i8, propagate1D, u8, valueNoise1D, valueNoise2D } from './fixed';

/** 边界计算所需的精简生成参数。 */
export interface BoundaryParams {
  mapSize: number;
  heightLevels: number;
  slopeRun: number;
  riverWidth: number;
  minEdgeBuildableSpan: number;
}

/** 单条边的确定性高度剖面与可建位标志。 */
export interface EdgeContract {
  edgeH: Uint8Array;
  buildableFlags: Uint8Array;
}

const SIDE_INDEX: Record<EdgeDirection, number> = { N: 0, E: 1, S: 2, W: 3 };

/** 按高度层数返回 Q16 分级阈值。 */
export function heightThresholds(heightLevels: number): readonly number[] {
  if (heightLevels === 4) return [28000, 41500, 52000];
  if (heightLevels === 5) return [24500, 38500, 47000, 54500];
  return [22000, 35500, 43500, 50000, 56000];
}

/** 全局一致的多尺度基础地形高度采样（边界与内部共用，消除跨块阶跃）。 */
export function sampleGlobalRelief(
  countrySeed: number,
  gx: number,
  gy: number,
  ampQ8: number,
  bias: number,
): number {
  const macro = valueNoise2D((countrySeed ^ 0x4d5e6f) | 0, gx, gy, 7);
  const hills = valueNoise2D((countrySeed ^ 0x1a2b3c) | 0, gx, gy, 5);
  const detail = valueNoise2D((countrySeed ^ 0x8e12a5) | 0, gx, gy, 4);
  const raw = ((macro * 26 + hills * 36 + detail * 38) / 100) | 0;
  return (32768 + (((raw - 32768) * ampQ8) >> 8) + bias) | 0;
}

/** 将 Q16 连续高度值按阈值表量化为离散层级。 */
export function quantizeHeight(val: number, thresholds: readonly number[]): number {
  let lvl = 0;
  for (let t = 0; t < thresholds.length; t++) {
    if (val >= (thresholds[t] ?? 0)) lvl = t + 1;
    else break;
  }
  return lvl;
}

function rawCoastDepth(seed: number, sideCode: number, globalCoord: number): number {
  const n1 = valueNoise1D((seed ^ (0x3a71c5 + sideCode * 0x10101)) | 0, globalCoord, 6);
  const n2 = valueNoise1D((seed ^ (0x9b24e1 + sideCode * 0x20202)) | 0, globalCoord, 5);
  const n3 = valueNoise1D((seed ^ (0x5c812f + sideCode * 0x30303)) | 0, globalCoord, 3);
  return 23 + ((n1 * 14) >>> 16) + ((n2 * 8) >>> 16) + ((n3 * 4) >>> 16);
}

function isCoastContinuedAtEnd(
  country: CountryLayout,
  slot: CountrySlot,
  side: EdgeDirection,
  endDir: EdgeDirection,
): boolean {
  const edge = slot.edges[endDir];
  if (edge.type === 'coast') return true;
  if (edge.neighborId < 0) return false;
  return country.slots[edge.neighborId]?.edges[side].type === 'coast';
}

function taperCoastDepth(depth: number, distFromEnd: number): number {
  const zeroPad = 10;
  const taperLen = 36;
  if (distFromEnd < zeroPad) return 0;
  if (distFromEnd < zeroPad + taperLen) return ((depth * (distFromEnd - zeroPad)) / taperLen) | 0;
  return depth;
}

function coastSampleGlobalCoord(
  baseGlobal: number,
  i: number,
  mapSize: number,
  contStart: boolean,
  contEnd: boolean,
): number {
  if (i === 0 && contStart) return baseGlobal;
  if (i === mapSize - 1 && contEnd) return baseGlobal + mapSize;
  return baseGlobal + i;
}

/** 计算单条海岸线的深度剖面，未延续到邻块的两端平滑收束至 0。 */
export function computeCoastProfile(
  country: CountryLayout,
  slot: CountrySlot,
  side: EdgeDirection,
  mapSize: number,
): Uint8Array {
  const prof = new Uint8Array(mapSize);
  if (slot.edges[side].type !== 'coast') return prof;

  const isHoriz = side === 'N' || side === 'S';
  const contStart = isCoastContinuedAtEnd(country, slot, side, isHoriz ? 'W' : 'N');
  const contEnd = isCoastContinuedAtEnd(country, slot, side, isHoriz ? 'E' : 'S');
  const baseGlobal = (isHoriz ? slot.gx : slot.gy) * mapSize;
  const sideIdx = SIDE_INDEX[side];

  for (let i = 0; i < mapSize; i++) {
    const gCoord = coastSampleGlobalCoord(baseGlobal, i, mapSize, contStart, contEnd);
    let d = rawCoastDepth(country.seed, sideIdx, gCoord);
    if (!contStart) d = taperCoastDepth(d, i);
    if (!contEnd) d = taperCoastDepth(d, mapSize - 1 - i);
    prof[i] = d;
  }
  return prof;
}

function coastPairDepth(
  seed: number,
  slotA: CountrySlot,
  slotB: CountrySlot,
  checkDir: EdgeDirection,
  coord: number,
): number {
  if (slotA.edges[checkDir].type !== 'coast' || slotB.edges[checkDir].type !== 'coast') return 0;
  return rawCoastDepth(seed, SIDE_INDEX[checkDir], coord);
}

function sharedEdgeCoastEnds(
  country: CountryLayout,
  slot: CountrySlot,
  side: EdgeDirection,
  mapSize: number,
): [number, number] {
  const neighborId = slot.edges[side].neighborId;
  const other = neighborId >= 0 ? country.slots[neighborId] : undefined;
  if (!other) return [0, 0];

  if (side === 'N' || side === 'S') {
    const sideY = (side === 'N' ? slot.gy : slot.gy + 1) * mapSize;
    return [
      coastPairDepth(country.seed, slot, other, 'W', sideY),
      coastPairDepth(country.seed, slot, other, 'E', sideY),
    ];
  }
  const sideX = (side === 'W' ? slot.gx : slot.gx + 1) * mapSize;
  return [
    coastPairDepth(country.seed, slot, other, 'N', sideX),
    coastPairDepth(country.seed, slot, other, 'S', sideX),
  ];
}

function propagateEdgePins(
  pins: Int8Array,
  v: number,
  slopeRun: number,
): { lower: Int16Array; upper: Int16Array } {
  const lower = new Int16Array(v);
  const upper = new Int16Array(v);
  for (let i = 0; i < v; i++) {
    const p = i8(pins, i);
    lower[i] = p >= 0 ? p : -100;
    upper[i] = p >= 0 ? p : 100;
  }
  propagate1D(lower, v, -1, slopeRun);
  propagate1D(upper, v, 1, slopeRun);
  return { lower, upper };
}

function clampEdgeTargets(
  targets: Uint8Array,
  bounds: { lower: Int16Array; upper: Int16Array },
  maxLevel: number,
  slopeRun: number,
): Uint8Array {
  const v = targets.length;
  const edgeH = new Uint8Array(v);
  for (let i = 0; i < v; i++) {
    let target = u8(targets, i);
    const lo = Math.max(0, i16(bounds.lower, i));
    const hi = Math.min(maxLevel, i16(bounds.upper, i));
    if (target < lo) target = lo;
    if (target > hi) target = hi;
    edgeH[i] = target;
  }
  propagate1D(edgeH, v, 1, slopeRun);
  return edgeH;
}

interface EdgeCoordOrigin {
  isHoriz: boolean;
  fixedG: number;
  varG0: number;
}

function edgeCoordOrigin(slot: CountrySlot, side: EdgeDirection, mapSize: number): EdgeCoordOrigin {
  const isHoriz = side === 'N' || side === 'S';
  const c0x = side === 'E' ? slot.gx + 1 : slot.gx;
  const c0y = side === 'S' ? slot.gy + 1 : slot.gy;
  return {
    isHoriz,
    fixedG: (isHoriz ? c0y : c0x) * mapSize,
    varG0: (isHoriz ? c0x : c0y) * mapSize,
  };
}

function pinCoastEndsOnEdge(pins: Int8Array, dStart: number, dEnd: number, mapSize: number): void {
  const v = mapSize + 1;
  if (dStart > 0) pins.fill(0, 0, Math.min(v, dStart + 7));
  if (dEnd > 0) pins.fill(0, Math.max(0, mapSize - dEnd - 6), v);
}

interface MountainEdgeInput {
  country: CountryLayout;
  slot: CountrySlot;
  side: EdgeDirection;
  params: BoundaryParams;
  coastProfiles: Record<EdgeDirection, Uint8Array>;
}

function coastEndDepth(
  slot: CountrySlot,
  dir: EdgeDirection,
  coastProfiles: Record<EdgeDirection, Uint8Array>,
  coastIdx: number,
): number {
  return slot.edges[dir].type === 'coast' ? u8(coastProfiles[dir], coastIdx) : 0;
}

function buildMountainEdge(input: MountainEdgeInput, pins: Int8Array): EdgeContract {
  const { country, slot, side, params, coastProfiles } = input;
  const n = params.mapSize;
  const v = n + 1;
  const maxLevel = params.heightLevels - 1;
  const origin = edgeCoordOrigin(slot, side, n);
  const coastIdx = side === 'N' || side === 'W' ? 0 : n - 1;

  const startDepth = coastEndDepth(slot, origin.isHoriz ? 'W' : 'N', coastProfiles, coastIdx);
  const endDepth = coastEndDepth(slot, origin.isHoriz ? 'E' : 'S', coastProfiles, coastIdx);
  pinCoastEndsOnEdge(pins, startDepth, endDepth, n);

  const bounds = propagateEdgePins(pins, v, params.slopeRun);
  const targets = new Uint8Array(v);
  const lowTarget = Math.max(1, maxLevel - 1);
  for (let i = 0; i < v; i++) {
    const gx = origin.isHoriz ? origin.varG0 + i : origin.fixedG;
    const gy = origin.isHoriz ? origin.fixedG : origin.varG0 + i;
    targets[i] = valueNoise2D(country.seed ^ 0x62d91, gx, gy, 5) > 24000 ? maxLevel : lowTarget;
  }
  const edgeH = clampEdgeTargets(targets, bounds, maxLevel, params.slopeRun);
  return { edgeH, buildableFlags: new Uint8Array(n) };
}

interface ScanBuildableInput {
  edgeH: Uint8Array;
  mapSize: number;
  dStart: number;
  dEnd: number;
  riverOffset: number;
  riverWidth: number;
  minSpan: number;
}

function computeSafeBuildableBounds(input: ScanBuildableInput): {
  safeMin: number;
  safeMax: number;
  rBlockMin: number;
  rBlockMax: number;
} {
  const { mapSize: n, dStart, dEnd, riverOffset, riverWidth } = input;
  const halfL = riverWidth >> 1;
  return {
    safeMin: Math.max(10, dStart > 0 ? dStart + 5 : 10),
    safeMax: Math.min(n - 11, dEnd > 0 ? n - 1 - dEnd - 5 : n - 11),
    rBlockMin: riverOffset >= 0 ? riverOffset - halfL - 5 : -999,
    rBlockMax: riverOffset >= 0 ? riverOffset + (riverWidth - halfL) + 4 : -999,
  };
}

function scanNaturalBuildableFlags(input: ScanBuildableInput): Uint8Array {
  const { edgeH, mapSize: n, minSpan } = input;
  const buildableFlags = new Uint8Array(n);
  const b = computeSafeBuildableBounds(input);

  let runStart = -1;
  let runH = -1;
  const flushRun = (endIdx: number): void => {
    if (runStart >= 0 && endIdx - runStart >= minSpan) buildableFlags.fill(1, runStart, endIdx);
    runStart = -1;
    runH = -1;
  };

  for (let i = 0; i < n; i++) {
    const inSafe = i >= b.safeMin && i <= b.safeMax && (i < b.rBlockMin || i > b.rBlockMax);
    const hCur = u8(edgeH, i);
    if (!inSafe || hCur !== u8(edgeH, i + 1)) {
      flushRun(i);
      continue;
    }
    if (runStart >= 0 && hCur !== runH) flushRun(i);
    if (runStart < 0) {
      runStart = i;
      runH = hCur;
    }
  }
  flushRun(n);
  return buildableFlags;
}

function pinCorridorHeight(
  pins: Int8Array,
  naturalH: Uint8Array,
  corridorStart: number,
  corridorEnd: number,
  mapSize: number,
): void {
  if (corridorStart < 0 || corridorEnd < corridorStart) return;
  let sum = 0;
  let cnt = 0;
  const limit = Math.min(corridorEnd + 1, mapSize);
  for (let i = corridorStart; i <= limit; i++) {
    sum += u8(naturalH, i);
    cnt++;
  }
  if (cnt === 0) return;
  const corridorH = Math.min(2, Math.max(0, ((sum + (cnt >> 1)) / cnt) | 0));
  for (let i = corridorStart; i <= limit; i++) {
    if (i8(pins, i) < 0) pins[i] = corridorH;
  }
}

function sampleSharedEdgeNaturalH(
  countrySeed: number,
  origin: EdgeCoordOrigin,
  params: BoundaryParams,
): Uint8Array {
  const v = params.mapSize + 1;
  const maxLevel = params.heightLevels - 1;
  const thresholds = heightThresholds(params.heightLevels);
  const naturalH = new Uint8Array(v);
  const edgeCap = Math.min(maxLevel, Math.max(2, maxLevel - 1));
  for (let i = 0; i < v; i++) {
    const gx = origin.isHoriz ? origin.varG0 + i : origin.fixedG;
    const gy = origin.isHoriz ? origin.fixedG : origin.varG0 + i;
    const q = quantizeHeight(sampleGlobalRelief(countrySeed, gx, gy, 280, -1000), thresholds);
    naturalH[i] = q > edgeCap ? edgeCap : q;
  }
  return naturalH;
}

function createCornerPinnedEdge(
  country: CountryLayout,
  slot: CountrySlot,
  side: EdgeDirection,
  params: BoundaryParams,
): Int8Array {
  const n = params.mapSize;
  const v = n + 1;
  const maxLevel = params.heightLevels - 1;
  const pad = params.slopeRun + 2;
  const isHoriz = side === 'N' || side === 'S';
  const c0x = side === 'E' ? slot.gx + 1 : slot.gx;
  const c0y = side === 'S' ? slot.gy + 1 : slot.gy;
  const h0 = cornerHeightAt(country, c0x, c0y, maxLevel, params.slopeRun);
  const h1 = cornerHeightAt(
    country,
    isHoriz ? c0x + 1 : c0x,
    isHoriz ? c0y : c0y + 1,
    maxLevel,
    params.slopeRun,
  );

  const pins = new Int8Array(v).fill(-1);
  pins.fill(h0, 0, pad + 1);
  pins.fill(h1, n - pad, v);
  return pins;
}

/** 计算单条边的确定性 1D 高度剖面与可建段标志（相邻两块 100% 一致）。 */
export function computeEdgeContract(
  country: CountryLayout,
  slot: CountrySlot,
  side: EdgeDirection,
  params: BoundaryParams,
  coastProfiles: Record<EdgeDirection, Uint8Array>,
): EdgeContract {
  const n = params.mapSize;
  const v = n + 1;
  const edge = slot.edges[side];
  if (edge.type === 'coast') {
    return { edgeH: new Uint8Array(v), buildableFlags: new Uint8Array(n) };
  }

  const pins = createCornerPinnedEdge(country, slot, side, params);
  if (edge.type === 'mountain') {
    return buildMountainEdge({ country, slot, side, params, coastProfiles }, pins);
  }

  const [dStart, dEnd] = sharedEdgeCoastEnds(country, slot, side, n);
  pinCoastEndsOnEdge(pins, dStart, dEnd, n);
  if (edge.riverOffset >= 0) {
    const halfL = params.riverWidth >> 1;
    const rMin = Math.max(0, edge.riverOffset - halfL - 2);
    const rMax = Math.min(n, edge.riverOffset + (params.riverWidth - halfL) + 2);
    pins.fill(0, rMin, rMax + 1);
  }

  const origin = edgeCoordOrigin(slot, side, n);
  const naturalH = sampleSharedEdgeNaturalH(country.seed, origin, params);
  pinCorridorHeight(pins, naturalH, edge.corridorStart, edge.corridorEnd, n);
  const bounds = propagateEdgePins(pins, v, params.slopeRun);
  const edgeH = clampEdgeTargets(naturalH, bounds, params.heightLevels - 1, params.slopeRun);
  const buildableFlags = scanNaturalBuildableFlags({
    edgeH,
    mapSize: n,
    dStart,
    dEnd,
    riverOffset: edge.riverOffset,
    riverWidth: params.riverWidth,
    minSpan: params.minEdgeBuildableSpan,
  });
  return { edgeH, buildableFlags };
}

function pinEdgeInnerVertex(
  pins: Int8Array,
  side: EdgeDirection,
  i: number,
  eh: number,
  mapSize: number,
): void {
  const v = mapSize + 1;
  if (side === 'N') {
    pins[v + i] = eh;
    pins[v + i + 1] = eh;
  } else if (side === 'S') {
    pins[(mapSize - 1) * v + i] = eh;
    pins[(mapSize - 1) * v + i + 1] = eh;
  } else if (side === 'W') {
    pins[i * v + 1] = eh;
    pins[(i + 1) * v + 1] = eh;
  } else {
    pins[i * v + (mapSize - 1)] = eh;
    pins[(i + 1) * v + (mapSize - 1)] = eh;
  }
}

function markEdgeProtection(
  protectedMask: Uint8Array,
  side: EdgeDirection,
  i: number,
  mapSize: number,
): void {
  for (let d = 0; d < 8; d++) {
    const tx = side === 'N' || side === 'S' ? i : side === 'W' ? d : mapSize - 1 - d;
    const ty = side === 'W' || side === 'E' ? i : side === 'N' ? d : mapSize - 1 - d;
    protectedMask[ty * mapSize + tx] = 1;
  }
}

function pinEdgesAndCorners(
  edgeContracts: Record<EdgeDirection, EdgeContract>,
  pins: Int8Array,
  mapSize: number,
  pad: number,
): void {
  const v = mapSize + 1;
  for (let i = 0; i < v; i++) {
    pins[i] = u8(edgeContracts.N.edgeH, i);
    pins[mapSize * v + i] = u8(edgeContracts.S.edgeH, i);
    pins[i * v] = u8(edgeContracts.W.edgeH, i);
    pins[i * v + mapSize] = u8(edgeContracts.E.edgeH, i);
  }
  const cNW = u8(edgeContracts.N.edgeH, 0);
  const cNE = u8(edgeContracts.N.edgeH, mapSize);
  const cSW = u8(edgeContracts.S.edgeH, 0);
  const cSE = u8(edgeContracts.S.edgeH, mapSize);
  for (let dy = 0; dy <= pad; dy++) {
    for (let dx = 0; dx <= pad; dx++) {
      pins[dy * v + dx] = cNW;
      pins[dy * v + (mapSize - dx)] = cNE;
      pins[(mapSize - dy) * v + dx] = cSW;
      pins[(mapSize - dy) * v + (mapSize - dx)] = cSE;
    }
  }
}

function writeBuildableSide(
  side: EdgeDirection,
  contract: EdgeContract,
  mapSize: number,
  out: { pins: Int8Array; protectedMask: Uint8Array; edgeBuildableBits: Uint8Array },
): void {
  const si = SIDE_INDEX[side];
  for (let i = 0; i < mapSize; i++) {
    if (u8(contract.buildableFlags, i) === 0) continue;
    const bitIdx = si * mapSize + i;
    out.edgeBuildableBits[bitIdx >> 3] =
      u8(out.edgeBuildableBits, bitIdx >> 3) | (1 << (bitIdx & 7));
    pinEdgeInnerVertex(out.pins, side, i, u8(contract.edgeH, i), mapSize);
    markEdgeProtection(out.protectedMask, side, i, mapSize);
  }
}

/** 将四条边界合约、四角平台与可建边保护区写入 pins / edgeBuildableBits / protectedMask。 */
export function applyBoundaryStage(
  country: CountryLayout,
  slot: CountrySlot,
  params: BoundaryParams,
  pins: Int8Array,
  protectedMask: Uint8Array,
): { coastProfiles: Record<EdgeDirection, Uint8Array>; edgeBuildableBits: Uint8Array } {
  const n = params.mapSize;
  const coastProfiles: Record<EdgeDirection, Uint8Array> = {
    N: computeCoastProfile(country, slot, 'N', n),
    E: computeCoastProfile(country, slot, 'E', n),
    S: computeCoastProfile(country, slot, 'S', n),
    W: computeCoastProfile(country, slot, 'W', n),
  };

  const edgeContracts: Record<EdgeDirection, EdgeContract> = {
    N: computeEdgeContract(country, slot, 'N', params, coastProfiles),
    E: computeEdgeContract(country, slot, 'E', params, coastProfiles),
    S: computeEdgeContract(country, slot, 'S', params, coastProfiles),
    W: computeEdgeContract(country, slot, 'W', params, coastProfiles),
  };

  pinEdgesAndCorners(edgeContracts, pins, n, params.slopeRun + 2);

  const edgeBuildableBits = new Uint8Array((n >> 3) * 4);
  for (const side of DIRS) {
    if (slot.edges[side].neighborId < 0) continue;
    writeBuildableSide(side, edgeContracts[side], n, { pins, protectedMask, edgeBuildableBits });
  }
  return { coastProfiles, edgeBuildableBits };
}

function stampCoastSideWater(
  side: EdgeDirection,
  prof: Uint8Array,
  water: Uint8Array,
  mapSize: number,
): void {
  const isHoriz = side === 'N' || side === 'S';
  for (let i = 0; i < mapSize; i++) {
    const depth = u8(prof, i);
    for (let d = 0; d < depth; d++) {
      const x = isHoriz ? i : side === 'W' ? d : mapSize - 1 - d;
      const y = isHoriz ? (side === 'N' ? d : mapSize - 1 - d) : i;
      water[y * mapSize + x] = WATER_SEA;
    }
  }
}

/** 按海岸深度剖面向水体图写入海洋格。 */
export function applyCoastWater(
  slot: CountrySlot,
  coastProfiles: Record<EdgeDirection, Uint8Array>,
  water: Uint8Array,
  mapSize: number,
): void {
  if (!slot.coastal) return;
  for (const side of DIRS) {
    if (slot.edges[side].type === 'coast') {
      stampCoastSideWater(side, coastProfiles[side], water, mapSize);
    }
  }
}
