/**
 * 轻量纯数据地形视图与纯整数地形判定工具。
 *
 * 与 `@city-link/terrain/codec` 的 `TerrainData` 字段及地表/顶点高度编码保持逐位一致，
 * 且不引入任何对 `libs/terrain` 的依赖（遵守 `sim-depends-on-protocol-only` 分层规则）。
 */

const DEFAULT_MAP_SIZE = 256;

/** 与 `libs/terrain/src/codec.ts` 逐位对齐的地表位编码常量。 */
export const TERRAIN_SURFACE = {
  /** 陆地（无水体）。 */
  LAND: 0,
  /** 河流（允许在跨度 ≤ 8 格且两岸平地同高时架桥）。 */
  RIVER: 1,
  /** 湖泊（禁止架桥）。 */
  LAKE: 2,
  /** 海洋（禁止架桥）。 */
  SEA: 3,
  /** 低 2 位水体类型掩码。 */
  WATER_MASK: 3,
  /** 第 2 位陆地森林标志位（仅水体为 LAND 时有效）。 */
  FOREST_BIT: 4,
  /** 高 3 位矿种编码位移（仅水体为 LAND 时有效）。 */
  MINERAL_SHIFT: 3,
  /** 矿种编码 3 位掩码。 */
  MINERAL_MASK: 7,
  /** 纯森林陆地格地表字节（无矿）。 */
  FOREST: 4,
} as const;

/** 与 `libs/terrain/src/codec.ts` 逐位对齐的矿种编码常量。 */
export const TERRAIN_MINERAL = {
  NONE: 0,
  STONE: 1,
  COAL: 2,
  IRON: 3,
  COPPER: 4,
  RARE: 5,
  MIXED: 6,
} as const;

/** 与 `libs/terrain/src/verify.ts` 一致的地块四角高度形态编码。 */
export const TILE_SHAPE = {
  /** 四角等高平地（允许建造、路口与转向）。 */
  FLAT: 0,
  /** 单轴直坡（两相邻高角、两相邻低角；八方向可直行，不可转向）。 */
  RAMP: 1,
  /** 角坡（一高三低或三高一低；八方向可直行，不可转向）。 */
  CORNER: 2,
  /** 鞍形或陡崖（对角高差或高差 > 1；禁止一切线路与建筑通过）。 */
  SADDLE: 3,
} as const;

/** 地块形状编码联合类型。 */
export type TileShapeKind = (typeof TILE_SHAPE)[keyof typeof TILE_SHAPE];

/**
 * 传入 `libs/sim` 的轻量纯数据地形视图。
 *
 * - `heights` 长度为 `(size + 1) * (size + 1)`，按行主序存每个格角顶点高度（0..4）；
 * - `surface` 长度为 `size * size`，按行主序存每格单字节地表位编码。
 */
export interface SimTerrainView {
  readonly size: number;
  readonly heights: Uint8Array;
  readonly surface: Uint8Array;
  /** 可选：LSB-first 通航河道位图（与 `TerrainData.navigableBits` 逐位一致）。 */
  readonly navigableBits?: Uint8Array;
  /** 可选：所在位置是否为沿海城市（与 `TerrainHeader.flags.coastal` 一致）。 */
  readonly coastal?: boolean;
}

/** 单个地块的四角高度与相对掩码信息。 */
export interface TileCorners {
  readonly nw: number;
  readonly ne: number;
  readonly se: number;
  readonly sw: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  /** 四角相对 `minHeight` 的 4 位掩码 `(da<<3)|(db<<2)|(dc<<1)|dd`；高差超 1 时为 -1。 */
  readonly mask: number;
}

/** 地块坡度上升方向整数向量（`dx > 0` 向东升，`dy > 0` 向南升）。 */
export interface SlopeVector {
  readonly dx: number;
  readonly dy: number;
}

const SHAPE_TABLE = new Uint8Array([
  TILE_SHAPE.FLAT,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.RAMP,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.SADDLE,
  TILE_SHAPE.RAMP,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.RAMP,
  TILE_SHAPE.SADDLE,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.RAMP,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.CORNER,
  TILE_SHAPE.FLAT,
]);

/** 按 `libs/terrain/src/codec.ts` 规则编码单字节地表值。 */
export function encodeTerrainSurfaceByte(water: number, forest: boolean, mineral: number): number {
  const waterBits = water & TERRAIN_SURFACE.WATER_MASK;
  if (waterBits !== TERRAIN_SURFACE.LAND) return waterBits;
  return (
    (forest ? TERRAIN_SURFACE.FOREST_BIT : 0) |
    ((mineral & TERRAIN_SURFACE.MINERAL_MASK) << TERRAIN_SURFACE.MINERAL_SHIFT)
  );
}

/** 解码地表字节的水体编码（0=陆，1=河，2=湖，3=海）。 */
export function decodeTerrainWater(surfaceByte: number): number {
  return surfaceByte & TERRAIN_SURFACE.WATER_MASK;
}

/** 判断地表字节是否为原生森林格（仅陆地有效）。 */
export function isTerrainSurfaceForest(surfaceByte: number): boolean {
  return (
    decodeTerrainWater(surfaceByte) === TERRAIN_SURFACE.LAND &&
    (surfaceByte & TERRAIN_SURFACE.FOREST_BIT) !== 0
  );
}

/** 解码地表字节的矿种编号（水体格恒返回 0）。 */
export function decodeTerrainMineral(surfaceByte: number): number {
  if (decodeTerrainWater(surfaceByte) !== TERRAIN_SURFACE.LAND) {
    return TERRAIN_MINERAL.NONE;
  }
  return (surfaceByte >> TERRAIN_SURFACE.MINERAL_SHIFT) & TERRAIN_SURFACE.MINERAL_MASK;
}

/** 判断地表字节是否为任意水体（河/湖/海）。 */
export function isWaterSurface(surfaceByte: number): boolean {
  return decodeTerrainWater(surfaceByte) !== TERRAIN_SURFACE.LAND;
}

/** 判断地表字节是否为河流格。 */
export function isRiverSurface(surfaceByte: number): boolean {
  return decodeTerrainWater(surfaceByte) === TERRAIN_SURFACE.RIVER;
}

/** 判断地表字节是否为海洋格。 */
export function isSeaSurface(surfaceByte: number): boolean {
  return decodeTerrainWater(surfaceByte) === TERRAIN_SURFACE.SEA;
}

/** 判断地表字节是否为湖泊或海洋格（严禁架桥）。 */
export function isLakeOrSeaSurface(surfaceByte: number): boolean {
  const w = decodeTerrainWater(surfaceByte);
  return w === TERRAIN_SURFACE.LAKE || w === TERRAIN_SURFACE.SEA;
}

/** 检查格坐标 `(x, y)` 是否在地形尺寸内。 */
export function isInTerrainBounds(terrain: SimTerrainView, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < terrain.size && y < terrain.size;
}

/** 将格坐标 `(x, y)` 转为行主序格索引。 */
export function tileIndexOf(x: number, y: number, size = DEFAULT_MAP_SIZE): number {
  return y * size + x;
}

/** 从行主序格索引提取 X 坐标。 */
export function tileXOf(tileIdx: number, size = DEFAULT_MAP_SIZE): number {
  return tileIdx % size;
}

/** 从行主序格索引提取 Y 坐标。 */
export function tileYOf(tileIdx: number, size = DEFAULT_MAP_SIZE): number {
  return Math.trunc(tileIdx / size);
}

/** 读取地块 `(x, y)` 的四角顶点高度及相对高度掩码。 */
export function getTileCorners(terrain: SimTerrainView, x: number, y: number): TileCorners {
  const v = terrain.size + 1;
  const i0 = y * v + x;
  const nw = terrain.heights[i0] ?? 0;
  const ne = terrain.heights[i0 + 1] ?? 0;
  const se = terrain.heights[i0 + v + 1] ?? 0;
  const sw = terrain.heights[i0 + v] ?? 0;
  const minHeight = Math.min(nw, ne, se, sw);
  const maxHeight = Math.max(nw, ne, se, sw);
  const mask =
    maxHeight - minHeight > 1
      ? -1
      : ((nw - minHeight) << 3) |
        ((ne - minHeight) << 2) |
        ((se - minHeight) << 1) |
        (sw - minHeight);
  return { nw, ne, se, sw, minHeight, maxHeight, mask };
}

/** 判定地块 `(x, y)` 的地形形态（0平/1直坡/2角坡/3鞍形）；越界返回鞍形。 */
export function getTileShape(terrain: SimTerrainView, x: number, y: number): TileShapeKind {
  if (!isInTerrainBounds(terrain, x, y)) return TILE_SHAPE.SADDLE;
  const { mask } = getTileCorners(terrain, x, y);
  if (mask < 0) return TILE_SHAPE.SADDLE;
  return (SHAPE_TABLE[mask] ?? TILE_SHAPE.SADDLE) as TileShapeKind;
}

/** 判断地块 `(x, y)` 是否为四角等高的平地（不区分水陆）。 */
export function isFlatTile(terrain: SimTerrainView, x: number, y: number): boolean {
  return getTileShape(terrain, x, y) === TILE_SHAPE.FLAT;
}

/** 判断地块 `(x, y)` 是否为可通行的坡地（直坡或角坡，不含平地与鞍形）。 */
export function isSlopeTile(terrain: SimTerrainView, x: number, y: number): boolean {
  const shape = getTileShape(terrain, x, y);
  return shape === TILE_SHAPE.RAMP || shape === TILE_SHAPE.CORNER;
}

function heightAt(heights: Uint8Array, idx: number): number {
  return heights[idx] ?? 0;
}

/** 判断地块 `(x, y)` 是否为禁止通行的鞍形格或陡崖格（零对象分配）。 */
export function isSaddleTile(terrain: SimTerrainView, x: number, y: number): boolean {
  if (!isInTerrainBounds(terrain, x, y)) return true;
  const v = terrain.size + 1;
  const i0 = y * v + x;
  const heights = terrain.heights;
  const nw = heightAt(heights, i0);
  const ne = heightAt(heights, i0 + 1);
  const se = heightAt(heights, i0 + v + 1);
  const sw = heightAt(heights, i0 + v);
  if (Math.max(nw, ne, se, sw) - Math.min(nw, ne, se, sw) > 1) return true;
  return nw === se && ne === sw && nw !== ne;
}

/**
 * 计算地块 `(x, y)` 的纯整数坡向梯度向量。
 *
 * - `dx = (ne + se) - (nw + sw)`，正值表示东高西低，范围 `-2..+2`；
 * - `dy = (sw + se) - (nw + ne)`，正值表示南高北低，范围 `-2..+2`；
 * - 平地与鞍形均返回 `{ dx: 0, dy: 0 }`。
 */
export function getTileSlopeVector(terrain: SimTerrainView, x: number, y: number): SlopeVector {
  if (!isInTerrainBounds(terrain, x, y)) return { dx: 0, dy: 0 };
  const shape = getTileShape(terrain, x, y);
  if (shape === TILE_SHAPE.FLAT || shape === TILE_SHAPE.SADDLE) {
    return { dx: 0, dy: 0 };
  }
  const { nw, ne, se, sw } = getTileCorners(terrain, x, y);
  return { dx: ne + se - (nw + sw), dy: sw + se - (nw + ne) };
}

function isValidDir8(dx: number, dy: number): boolean {
  if (dx === 0 && dy === 0) return false;
  return dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1;
}

/**
 * 判断陆地道路是否允许沿给定 8 方向 `(dx, dy)` 直线穿过地块 `(x, y)`。
 *
 * 依据 ADR-0001：平地与全部直坡/角坡均允许 8 方向直行通过；
 * 鞍形格、越界格与水体格均返回 false（跨河桥由桥梁规则单独校验）。
 */
export function canPassTileInDirection(
  terrain: SimTerrainView,
  x: number,
  y: number,
  dx: number,
  dy: number,
): boolean {
  if (!isInTerrainBounds(terrain, x, y) || !isValidDir8(dx, dy)) return false;
  const tileIdx = y * terrain.size + x;
  if (isWaterSurface(terrain.surface[tileIdx] ?? 0)) return false;
  return getTileShape(terrain, x, y) !== TILE_SHAPE.SADDLE;
}

/** 判断地块 `(x, y)` 上是否允许道路转向或放置路口（仅陆地平地允许）。 */
export function canTurnOnTile(terrain: SimTerrainView, x: number, y: number): boolean {
  if (!isInTerrainBounds(terrain, x, y)) return false;
  const tileIdx = y * terrain.size + x;
  if (isWaterSurface(terrain.surface[tileIdx] ?? 0)) return false;
  return getTileShape(terrain, x, y) === TILE_SHAPE.FLAT;
}

/**
 * 判断沿 `(dx, dy)` 穿过坡地 `(x, y)` 时是否需要绘制切坡路基（挡墙 + 填方）。
 *
 * 依据 ADR-0001：直坡上走 45° 斜向或横向等高线、或角坡非纯对角轴向时均需切坡路基。
 */
export function isCutAndFillSlope(
  terrain: SimTerrainView,
  x: number,
  y: number,
  dx: number,
  dy: number,
): boolean {
  if (!isInTerrainBounds(terrain, x, y) || !isValidDir8(dx, dy)) return false;
  const shape = getTileShape(terrain, x, y);
  if (shape === TILE_SHAPE.FLAT || shape === TILE_SHAPE.SADDLE) return false;
  const slope = getTileSlopeVector(terrain, x, y);
  const cross = slope.dx * dy - slope.dy * dx;
  return cross !== 0;
}

function surfaceAt(terrain: SimTerrainView, tileIdx: number): number {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return 0;
  return terrain.surface[tileIdx] ?? 0;
}

/** 按格索引判断是否为任意水体格。 */
export function isWaterAt(terrain: SimTerrainView, tileIdx: number): boolean {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return false;
  return isWaterSurface(surfaceAt(terrain, tileIdx));
}

/** 按格索引判断是否为河流格。 */
export function isRiverAt(terrain: SimTerrainView, tileIdx: number): boolean {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return false;
  return isRiverSurface(surfaceAt(terrain, tileIdx));
}

/** 按格索引判断是否为湖泊或海洋格。 */
export function isLakeOrSeaAt(terrain: SimTerrainView, tileIdx: number): boolean {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return false;
  return isLakeOrSeaSurface(surfaceAt(terrain, tileIdx));
}

/** 按格索引判断是否为海洋格。 */
export function isSeaAt(terrain: SimTerrainView, tileIdx: number): boolean {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return false;
  return isSeaSurface(surfaceAt(terrain, tileIdx));
}

/** 按格索引判断是否为通航河格（提供 `navigableBits` 时严格按位图判定，缺省回退至河流格）。 */
export function isNavigableRiverAt(terrain: SimTerrainView, tileIdx: number): boolean {
  if (!isRiverAt(terrain, tileIdx)) return false;
  if (!terrain.navigableBits) return true;
  const byteIdx = tileIdx >> 3;
  if (byteIdx >= terrain.navigableBits.length) return false;
  return ((terrain.navigableBits[byteIdx] ?? 0) & (1 << (tileIdx & 7))) !== 0;
}

/** 判断城市地形是否为沿海城市（优先读取显式 `coastal` 标志，缺省扫描海面格）。 */
export function isCoastalTerrain(terrain: SimTerrainView): boolean {
  if (terrain.coastal !== undefined) return terrain.coastal;
  for (const byte of terrain.surface) {
    if (isSeaSurface(byte)) return true;
  }
  return false;
}

/** 查询指定格在已清森林位图（LSB-first）中是否已被清除。 */
export function isClearedForestBit(clearedForestBits: Uint8Array, tileIdx: number): boolean {
  const byteIdx = tileIdx >> 3;
  if (tileIdx < 0 || byteIdx >= clearedForestBits.length) return false;
  return ((clearedForestBits[byteIdx] ?? 0) & (1 << (tileIdx & 7))) !== 0;
}

/** 判断指定格当前是否仍存在未清除的森林。 */
export function hasForestAt(
  terrain: SimTerrainView,
  clearedForestBits: Uint8Array,
  tileIdx: number,
): boolean {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return false;
  if (!isTerrainSurfaceForest(surfaceAt(terrain, tileIdx))) return false;
  return !isClearedForestBit(clearedForestBits, tileIdx);
}
