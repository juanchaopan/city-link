/** 随道路变化原地更新的图：只重接变了的格子和它们的邻格，别处的点和腿还是原来的对象。 */

import { JUNCTION_MIN_LEGS } from '@city-link/sim';
import { MAP_SIZE, TOTAL_CHUNKS } from './map-camera';
import type { PlaneVector } from './plane-geometry';
import {
  cornerNodeKey,
  findOnward,
  reverseOf,
  type RoadJunction,
  type RoadLeg,
  type RoadNetwork,
  type RoadNetworkInput,
  type RoadNode,
  type RoadSurfaceLevel,
} from './road-network';
import { chunkIndexOfTile } from './road-projection';
import type { RoadKind } from './road-spec';
import {
  createRoadTileCodes,
  DIRECTION_STEPS,
  encodeRoadTiles,
  roadKindAt,
  type RoadTileCodes,
  stepKindAt,
} from './road-tile-codes';

interface GraphNode extends Omit<RoadNode, 'kind' | 'legs' | 'junction'> {
  kind: RoadKind;
  legs: RoadLeg[];
  junction: RoadJunction | null;
}

const TILE_COUNT = MAP_SIZE * MAP_SIZE;
const DIAGONAL = Math.SQRT1_2;
const EAST: PlaneVector = { x: 1, y: 0 };
const UNITS: readonly PlaneVector[] = [
  EAST,
  { x: DIAGONAL, y: DIAGONAL },
  { x: 0, y: 1 },
  { x: -DIAGONAL, y: DIAGONAL },
  { x: -1, y: 0 },
  { x: -DIAGONAL, y: -DIAGONAL },
  { x: 0, y: -1 },
  { x: DIAGONAL, y: -DIAGONAL },
];
const DIRECTION_COUNT = DIRECTION_STEPS.length;
const SOUTH_EAST = 1;
const SOUTH_WEST = 3;
const NORTH_WEST = 5;
const NORTH_EAST = 7;
/** 从一格往四个斜方向走时，经过的格角在哪一格的右下方。 */
const CORNER_STEPS: ReadonlyMap<number, number> = new Map([
  [SOUTH_EAST, 0],
  [SOUTH_WEST, -1],
  [NORTH_WEST, -MAP_SIZE - 1],
  [NORTH_EAST, -MAP_SIZE],
]);

const stepOf = (direction: number): number => DIRECTION_STEPS[direction] ?? 0;
const widest = (a: RoadKind, b: RoadKind): RoadKind => (a === 'four_lane' ? a : b);

function isSameJunction(
  junction: RoadJunction | null,
  { tileIndex, kind, nodes }: RoadJunction,
): junction is RoadJunction {
  return (
    junction?.tileIndex === tileIndex &&
    junction.kind === kind &&
    junction.nodes.length === nodes.length &&
    junction.nodes.every((node, i) => node === nodes[i])
  );
}

/** 从路口的一个点出去，直接或隔一格就碰到同一个路口的另一个点，这一段是连接段。 */
function collectInnerLegs(junctions: readonly RoadJunction[]): Set<RoadLeg> {
  const inner = new Set<RoadLeg>();
  for (const junction of junctions) {
    if (junction.nodes.length < 2) continue;
    for (const leg of junction.nodes.flatMap(({ legs }) => legs)) {
      const onward = findOnward(leg);
      const passed = onward ? [leg, onward] : [leg];
      if (passed[passed.length - 1]?.to.junction !== junction) continue;
      for (const part of passed) inner.add(part).add(reverseOf(part));
    }
  }
  return inner;
}

/** 前后不一样的格子，连同邻格：邻格的腿和格角跟着变。前后都没有路的格子不算。 */
function listTouchedTiles(before: RoadTileCodes, after: RoadTileCodes): number[] {
  const isNear = new Uint8Array(TILE_COUNT);
  for (let tile = 0; tile < TILE_COUNT; tile += 1) {
    if (before[tile] === after[tile]) continue;
    isNear[tile] = 1;
    for (const step of DIRECTION_STEPS) isNear[tile + step] = 1;
  }
  const touched: number[] = [];
  for (let tile = 0; tile < TILE_COUNT; tile += 1) {
    if (isNear[tile] === 1 && (before[tile] !== 0 || after[tile] !== 0)) touched.push(tile);
  }
  return touched;
}

/** 从 `from` 走到 `to` 的腿；和原来的一样时还是原来的对象，按腿记着的东西就还有效。 */
function linkLeg(from: GraphNode, to: GraphNode, direction: number, kind: RoadKind): RoadLeg {
  for (const leg of from.legs) {
    if (leg.direction === direction && leg.to === to && leg.kind === kind) return leg;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.sqrt(dx * dx + dy * dy);
  return { from, to, direction, unit: UNITS[direction] ?? EAST, length, kind };
}

export class RoadGraph {
  private readonly levelOf: (tile: number) => RoadSurfaceLevel;
  private readonly nodes = new Map<number, GraphNode>();
  private readonly nodesByChunk = Array.from({ length: TOTAL_CHUNKS }, (): GraphNode[] => []);
  private codes = createRoadTileCodes();
  private junctions: readonly RoadJunction[] = [];
  private innerLegs: ReadonlySet<RoadLeg> = new Set();

  constructor(levelOf: (tile: number) => RoadSurfaceLevel) {
    this.levelOf = levelOf;
  }

  /** 点的表会接着原地更新，路口和连接段的表每次是新的。 */
  get network(): RoadNetwork {
    const { nodes, nodesByChunk, junctions, innerLegs } = this;
    return { nodes, nodesByChunk, junctions, innerLegs };
  }

  /** 换上新的路，返回点、腿或路口归组可能变了的格。 */
  update(input: Omit<RoadNetworkInput, 'levelOf'>): readonly number[] {
    const codes = encodeRoadTiles(input);
    const touched = listTouchedTiles(this.codes, codes);
    this.codes = codes;
    this.placeNodes(touched);
    for (const tile of touched) {
      const node = this.nodes.get(tile);
      if (node) node.legs = this.linkFromTile(node);
      const corner = this.nodes.get(cornerNodeKey(tile));
      if (corner) corner.legs = this.linkFromCorner(corner);
    }
    const regrouped = this.assignJunctions(input.intersections);
    this.innerLegs = collectInnerLegs(this.junctions);
    return [...touched, ...regrouped.map(({ tile }) => tile)];
  }

  private placeNodes(tiles: readonly number[]): void {
    const changedChunks = new Set<number>();
    for (const tile of tiles) {
      const isTileChanged = this.placeNode(tile, roadKindAt(this.codes, tile));
      const isCornerChanged = this.placeNode(cornerNodeKey(tile), this.findCornerKind(tile));
      if (isTileChanged || isCornerChanged) changedChunks.add(chunkIndexOfTile(tile));
    }
    for (const chunk of changedChunks) {
      const nodes = this.nodesByChunk[chunk]?.filter((node) => this.nodes.get(node.key) === node);
      this.nodesByChunk[chunk] = (nodes ?? []).sort((a, b) => a.key - b.key);
    }
  }

  /** 两条斜路在 `tile` 右下方的格角交叉时，较宽的那条是哪种路；没有交叉时为 null。 */
  private findCornerKind(tile: number): RoadKind | null {
    const down = stepKindAt(this.codes, tile, SOUTH_EAST);
    const up = down && stepKindAt(this.codes, tile + 1, SOUTH_WEST);
    return down && up && widest(down, up);
  }

  /** 按 `kind` 留下、新建或拿掉一个点；返回有没有多出或少掉一个点。 */
  private placeNode(key: number, kind: RoadKind | null): boolean {
    if (!kind) return this.nodes.delete(key);
    const existing = this.nodes.get(key);
    if (existing) {
      existing.kind = kind;
      return false;
    }
    const node = this.createNode(key, kind);
    this.nodes.set(key, node);
    this.nodesByChunk[chunkIndexOfTile(node.tile)]?.push(node);
    return true;
  }

  private createNode(key: number, kind: RoadKind): GraphNode {
    const tile = key % TILE_COUNT;
    const x = tile % MAP_SIZE;
    const y = (tile - x) / MAP_SIZE;
    const { z, isBridge } = this.levelOf(tile);
    if (key === tile) return { key, tile, kind, legs: [], junction: null, x, y, z, isBridge };
    const middle = (z + this.levelOf(tile + stepOf(SOUTH_EAST)).z) / 2;
    const at = { x: x + 0.5, y: y + 0.5, z: middle };
    return { key, tile, kind, legs: [], junction: null, ...at, isBridge: false };
  }

  /** 从一格出去的腿；斜着走碰到有点的格角时，到格角为止。 */
  private linkFromTile(from: GraphNode): RoadLeg[] {
    const legs: RoadLeg[] = [];
    for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
      const kind = stepKindAt(this.codes, from.tile, direction);
      if (!kind) continue;
      const to =
        this.findCornerOn(from.tile, direction) ?? this.nodes.get(from.tile + stepOf(direction));
      if (to) legs.push(linkLeg(from, to, direction, kind));
    }
    return legs;
  }

  /** 从一格斜着走，路上经过的格角。 */
  private findCornerOn(tile: number, direction: number): GraphNode | undefined {
    const corner = CORNER_STEPS.get(direction);
    return corner === undefined ? undefined : this.nodes.get(cornerNodeKey(tile + corner));
  }

  private linkFromCorner(from: GraphNode): RoadLeg[] {
    const legs: RoadLeg[] = [];
    for (const [direction, corner] of CORNER_STEPS) {
      // 从对面那一格往这个方向走，正好经过这个格角
      const start = from.tile - corner;
      const kind = stepKindAt(this.codes, start, direction);
      const to = this.nodes.get(start + stepOf(direction));
      if (kind && to) legs.push(linkLeg(from, to, direction, kind));
    }
    return legs;
  }

  /** 城里登记的路口格对应的点：接了 3 条以上路的格，和两格之间的格角。 */
  private findJunctionNodes(tiles: readonly number[]): GraphNode[] {
    return tiles
      .flatMap((tile) => [
        this.nodes.get(tile),
        tiles.includes(tile + 1) ? this.nodes.get(cornerNodeKey(tile)) : undefined,
      ])
      .filter((node) => node !== undefined)
      .filter(({ legs }) => legs.length >= JUNCTION_MIN_LEGS);
  }

  /** 重新归组路口，返回归组变了的点；归组没变的路口还是原来的对象。 */
  private assignJunctions(intersections: RoadNetworkInput['intersections']): GraphNode[] {
    const changed: GraphNode[] = [];
    const junctions: RoadJunction[] = [];
    const assigned = new Set<RoadNode>();
    const add = (group: Omit<RoadJunction, 'nodes'>, nodes: readonly GraphNode[]): void => {
      const [first] = nodes;
      if (!first) return;
      const wanted: RoadJunction = { ...group, nodes };
      const junction = isSameJunction(first.junction, wanted) ? first.junction : wanted;
      junctions.push(junction);
      for (const node of nodes) {
        assigned.add(node);
        if (node.junction !== junction) changed.push(node);
        node.junction = junction;
      }
    };
    for (const { tileIndex, tiles, kind } of intersections) {
      add({ tileIndex, kind }, this.findJunctionNodes(tiles));
    }
    for (const node of this.nodes.values()) {
      if (node.legs.length >= JUNCTION_MIN_LEGS) {
        if (!assigned.has(node)) add({ tileIndex: node.tile, kind: 'signal' }, [node]);
      } else if (node.junction) {
        node.junction = null;
        changed.push(node);
      }
    }
    this.junctions = junctions;
    return changed;
  }
}
