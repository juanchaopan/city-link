/** 随道路变化原地更新的图：只重接变了的格子和它们的邻格，别处的点和腿还是原来的对象。 */

import { MAP_SIZE } from './map-camera';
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

/** 一次更新动了哪里。 */
export interface RoadGraphChange {
  /** 点、腿或路口归组可能变了的格。 */
  readonly tiles: Iterable<number>;
  /** 不再存在的腿。 */
  readonly droppedLegs: readonly RoadLeg[];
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
const DIRECTIONS: readonly number[] = DIRECTION_STEPS.map((_, direction) => direction);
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
/** 这么多条腿才是路口。 */
const JUNCTION_MIN_LEGS = 3;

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

export class RoadGraph {
  private readonly levelOf: (tile: number) => RoadSurfaceLevel;
  private readonly nodes = new Map<number, GraphNode>();
  private codes = createRoadTileCodes();
  private junctions: readonly RoadJunction[] = [];
  private innerLegs: ReadonlySet<RoadLeg> = new Set();

  constructor(levelOf: (tile: number) => RoadSurfaceLevel) {
    this.levelOf = levelOf;
  }

  /** 点的表会接着原地更新，路口和连接段的表每次是新的。 */
  get network(): RoadNetwork {
    return { nodes: this.nodes, junctions: this.junctions, innerLegs: this.innerLegs };
  }

  update(input: Omit<RoadNetworkInput, 'levelOf'>): RoadGraphChange {
    const touched = this.replaceCodes(encodeRoadTiles(input));
    const droppedLegs: RoadLeg[] = [];
    for (const tile of touched) {
      this.placeNode(tile, roadKindAt(this.codes, tile), droppedLegs);
      this.placeNode(cornerNodeKey(tile), this.findCornerKind(tile), droppedLegs);
    }
    for (const tile of touched) {
      this.relinkTile(tile, droppedLegs);
      this.relinkCorner(tile, droppedLegs);
    }
    const regrouped = this.assignJunctions(input.intersections);
    this.innerLegs = collectInnerLegs(this.junctions);
    return { tiles: new Set([...touched, ...regrouped.map(({ tile }) => tile)]), droppedLegs };
  }

  /** 换上新的路，返回变了的格子，连同邻格：邻格的腿和格角跟着变。 */
  private replaceCodes(codes: RoadTileCodes): Set<number> {
    const touched = new Set<number>();
    for (let tile = 0; tile < TILE_COUNT; tile += 1) {
      if (codes[tile] === this.codes[tile]) continue;
      touched.add(tile);
      for (const step of DIRECTION_STEPS) {
        const neighbor = tile + step;
        if (neighbor >= 0 && neighbor < TILE_COUNT) touched.add(neighbor);
      }
    }
    this.codes = codes;
    return touched;
  }

  /** 两条斜路在 `tile` 右下方的格角交叉时，较宽的那条是哪种路；没有交叉时为 null。 */
  private findCornerKind(tile: number): RoadKind | null {
    const down = stepKindAt(this.codes, tile, SOUTH_EAST);
    const up = stepKindAt(this.codes, tile + 1, SOUTH_WEST);
    return down && up && widest(down, up);
  }

  /** 按 `kind` 留下、新建或拿掉一个点。 */
  private placeNode(key: number, kind: RoadKind | null, droppedLegs: RoadLeg[]): void {
    const existing = this.nodes.get(key);
    if (!kind) {
      if (existing) droppedLegs.push(...existing.legs);
      this.nodes.delete(key);
    } else if (existing) {
      existing.kind = kind;
    } else {
      this.nodes.set(key, this.createNode(key, kind));
    }
  }

  private createNode(key: number, kind: RoadKind): GraphNode {
    const tile = key % TILE_COUNT;
    const x = tile % MAP_SIZE;
    const y = (tile - x) / MAP_SIZE;
    const base = { key, tile, kind, legs: [], junction: null };
    if (key === tile) return { ...base, x, y, ...this.levelOf(tile) };
    const z = (this.levelOf(tile).z + this.levelOf(tile + stepOf(SOUTH_EAST)).z) / 2;
    return { ...base, x: x + 0.5, y: y + 0.5, z, isBridge: false };
  }

  private relinkTile(tile: number, droppedLegs: RoadLeg[]): void {
    const node = this.nodes.get(tile);
    if (!node) return;
    this.relink(node, droppedLegs, (direction) => {
      const kind = stepKindAt(this.codes, tile, direction);
      if (!kind) return null;
      const corner = CORNER_STEPS.get(direction);
      const crossing =
        corner === undefined ? undefined : this.nodes.get(cornerNodeKey(tile + corner));
      const to = crossing ?? this.nodes.get(tile + stepOf(direction));
      return to ? { to, kind } : null;
    });
  }

  private relinkCorner(tile: number, droppedLegs: RoadLeg[]): void {
    const node = this.nodes.get(cornerNodeKey(tile));
    if (!node) return;
    this.relink(node, droppedLegs, (direction) => {
      const corner = CORNER_STEPS.get(direction);
      if (corner === undefined) return null;
      // 从对面那一格往这个方向走，正好经过这个格角
      const start = tile - corner;
      const kind = stepKindAt(this.codes, start, direction);
      const to = this.nodes.get(start + stepOf(direction));
      return kind && to ? { to, kind } : null;
    });
  }

  /** 重接一个点的腿；没变的腿还是原来的对象，按腿记着的东西就还有效。 */
  private relink(
    node: GraphNode,
    droppedLegs: RoadLeg[],
    findEnd: (direction: number) => { readonly to: GraphNode; readonly kind: RoadKind } | null,
  ): void {
    const previous = node.legs;
    node.legs = DIRECTIONS.flatMap((direction) => {
      const end = findEnd(direction);
      if (!end) return [];
      const { to, kind } = end;
      const same = previous.find(
        (leg) => leg.direction === direction && leg.to === to && leg.kind === kind,
      );
      if (same) return [same];
      const length = Math.hypot(to.x - node.x, to.y - node.y);
      return [{ from: node, to, direction, unit: UNITS[direction] ?? EAST, length, kind }];
    });
    for (const leg of previous) if (!node.legs.includes(leg)) droppedLegs.push(leg);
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
      if (assigned.has(node)) continue;
      if (node.legs.length >= JUNCTION_MIN_LEGS) {
        add({ tileIndex: node.tile, kind: 'signal' }, [node]);
      } else if (node.junction) {
        node.junction = null;
        changed.push(node);
      }
    }
    this.junctions = junctions;
    return changed;
  }
}
