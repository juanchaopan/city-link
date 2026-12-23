/**
 * 铁轨的几何布局（逐格方向、交汇点）和铁路网连通分片。
 *
 * 铁轨段首尾共格相连：同一格被两段铁轨经过，或两条斜轨在四格中间交叉，两边就连成一张铁路网。
 */

import type { SyncRailSegment } from '@city-link/protocol';
import { isClosedPath } from './line-path';
import { getAdjacentDir8Bit } from './road-geometry';
import { listRailSegments } from './sim-state';
import type { CitySimState } from './sim-state';

/** 铁轨段的施工状态；拆除撤销窗口内的铁轨仍然通车。 */
export type RailStatus = 'constructing' | 'active' | 'demolishing';

/** 一组铁轨的几何布局。 */
export interface RailLayout {
  /** 每格上铁轨朝八个方向的连接位（位序见 `ROAD_DIR8_DX`）；有铁轨但没有相邻格时为 0。 */
  readonly dirMasks: ReadonlyMap<number, number>;
  /** 交汇点：被经过两次以上的格子（一圈铁轨的接头只算一次），以及斜轨交叉处的四格。 */
  readonly junctionTiles: ReadonlySet<number>;
  /** 相邻两格之间已有铁轨的边，键见 `tileEdgeKey`。 */
  readonly edges: ReadonlySet<number>;
}

/** 一张连通的铁路网。 */
export interface RailNetworkComponent {
  /** 分片编号，取网内最小的铁轨段编号。 */
  readonly id: number;
  /** 网内铁轨段编号，升序。 */
  readonly railIds: readonly number[];
}

/** 已完工铁轨的连通分片。 */
export interface RailNetwork {
  /** 按分片编号升序。 */
  readonly components: readonly RailNetworkComponent[];
  readonly componentByRailId: ReadonlyMap<number, number>;
  readonly layout: RailLayout;
}

const TILE_KEY_SPAN = 0x10000;

/** 相邻两格之间无向边的键。 */
export function tileEdgeKey(a: number, b: number): number {
  return a < b ? a * TILE_KEY_SPAN + b : b * TILE_KEY_SPAN + a;
}

/** 斜边的两端对应另一条对角线的两格；横竖边返回 undefined。 */
export function crossingDiagonal(a: number, b: number): readonly [number, number] | undefined {
  const ax = a & 255;
  const ay = a >> 8;
  const bx = b & 255;
  const by = b >> 8;
  if (ax === bx || ay === by) return undefined;
  return [(ay << 8) | bx, (by << 8) | ax];
}

/** 一串相邻格依次相连的边，按走向顺序逐条回调。 */
export function forEachPathEdge(
  tiles: ArrayLike<number>,
  visit: (from: number, to: number) => void,
): void {
  for (let i = 1; i < tiles.length; i++) {
    visit(tiles[i - 1] ?? 0, tiles[i] ?? 0);
  }
}

/** 把一串相邻格的连接方向并入逐格方向表。 */
export function addPathDirMasks(masks: Map<number, number>, tiles: ArrayLike<number>): void {
  const first = tiles[0];
  if (first !== undefined && !masks.has(first)) masks.set(first, 0);
  forEachPathEdge(tiles, (from, to) => {
    masks.set(from, (masks.get(from) ?? 0) | getAdjacentDir8Bit(from, to));
    masks.set(to, (masks.get(to) ?? 0) | getAdjacentDir8Bit(to, from));
  });
}

/** 计算一组铁轨的方向、边和交汇点。 */
export function buildRailLayout(paths: Iterable<readonly number[]>): RailLayout {
  const dirMasks = new Map<number, number>();
  const visited = new Set<number>();
  const junctionTiles = new Set<number>();
  const edges = new Set<number>();
  for (const tiles of paths) {
    addPathDirMasks(dirMasks, tiles);
    for (const tile of isClosedPath(tiles) ? tiles.slice(1) : tiles) {
      if (visited.has(tile)) junctionTiles.add(tile);
      visited.add(tile);
    }
    forEachPathEdge(tiles, (from, to) => {
      edges.add(tileEdgeKey(from, to));
      const other = crossingDiagonal(from, to);
      if (other && edges.has(tileEdgeKey(other[0], other[1]))) {
        for (const tile of [from, to, ...other]) junctionTiles.add(tile);
      }
    });
  }
  return { dirMasks, junctionTiles, edges };
}

/** 正在拆除撤销窗口内的铁轨段编号。 */
export function collectDemolishingRailIds(state: CitySimState): Set<number> {
  const ids = new Set<number>();
  for (const c of state.constructions.values()) {
    if (c.kind === 'demolish' && state.rails.has(c.objectId)) ids.add(c.objectId);
  }
  return ids;
}

/** 查询铁轨段的施工状态；编号不是铁轨时返回 undefined。 */
export function getRailStatus(state: CitySimState, railId: number): RailStatus | undefined {
  if (state.pendingRails.has(railId)) return 'constructing';
  if (!state.rails.has(railId)) return undefined;
  return collectDemolishingRailIds(state).has(railId) ? 'demolishing' : 'active';
}

function findRoot(parents: Map<number, number>, id: number): number {
  let root = id;
  for (;;) {
    const parent = parents.get(root) ?? root;
    if (parent === root) break;
    root = parent;
  }
  parents.set(id, root);
  return root;
}

/** 合并两片，较小的编号做根，分片编号因此与处理顺序无关。 */
function unionRails(parents: Map<number, number>, a: number, b: number): void {
  const rootA = findRoot(parents, a);
  const rootB = findRoot(parents, b);
  if (rootA === rootB) return;
  parents.set(Math.max(rootA, rootB), Math.min(rootA, rootB));
}

function connectRail(
  rail: SyncRailSegment,
  parents: Map<number, number>,
  owners: { readonly tiles: Map<number, number>; readonly edges: Map<number, number> },
): void {
  for (const tile of rail.tiles) {
    const owner = owners.tiles.get(tile);
    if (owner === undefined) owners.tiles.set(tile, rail.id);
    else unionRails(parents, owner, rail.id);
  }
  forEachPathEdge(rail.tiles, (from, to) => {
    owners.edges.set(tileEdgeKey(from, to), rail.id);
    const other = crossingDiagonal(from, to);
    const owner = other && owners.edges.get(tileEdgeKey(other[0], other[1]));
    if (owner !== undefined) unionRails(parents, owner, rail.id);
  });
}

function computeRailNetwork(state: CitySimState): RailNetwork {
  const rails = [...state.rails.values()].sort((a, b) => a.id - b.id);
  const parents = new Map<number, number>();
  const owners = { tiles: new Map<number, number>(), edges: new Map<number, number>() };
  for (const rail of rails) connectRail(rail, parents, owners);

  const railIdsByRoot = new Map<number, number[]>();
  const componentByRailId = new Map<number, number>();
  for (const { id } of rails) {
    const root = findRoot(parents, id);
    componentByRailId.set(id, root);
    const ids = railIdsByRoot.get(root);
    if (ids) ids.push(id);
    else railIdsByRoot.set(root, [id]);
  }
  return {
    components: [...railIdsByRoot].map(([id, railIds]) => ({ id, railIds })),
    componentByRailId,
    layout: buildRailLayout(rails.map((rail) => rail.tiles)),
  };
}

/** 包一层缓存：铁轨没有变化时，同一座城返回上次的结果。 */
function cacheByRailsVersion<TResult>(
  compute: (state: CitySimState) => TResult,
): (state: CitySimState) => TResult {
  const cache = new WeakMap<CitySimState, { readonly version: number; readonly result: TResult }>();
  return (state) => {
    const cached = cache.get(state);
    if (cached?.version === state.railsVersion) return cached.result;
    const result = compute(state);
    cache.set(state, { version: state.railsVersion, result });
    return result;
  };
}

/** 已完工铁轨的连通分片。 */
export const getRailNetwork = cacheByRailsVersion(computeRailNetwork);

/** 全部铁轨的布局，在建的也算。 */
export const getAllRailLayout = cacheByRailsVersion((state) =>
  buildRailLayout(listRailSegments(state).map(({ tiles }) => tiles)),
);

/** 查询某格上已完工铁轨所在的分片编号；没有铁轨时返回 undefined。 */
export function findRailComponentAtTile(state: CitySimState, tile: number): number | undefined {
  const { layout, componentByRailId } = getRailNetwork(state);
  if (!layout.dirMasks.has(tile)) return undefined;
  for (const rail of state.rails.values()) {
    if (rail.tiles.includes(tile)) return componentByRailId.get(rail.id);
  }
  return undefined;
}
