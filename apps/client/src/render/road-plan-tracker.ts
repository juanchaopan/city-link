/** 随快照更新普通路的几何，并找出哪些分块的路面画出来会不一样。 */

import type { ObjectStatus } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type {
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
} from '../game/city-sim-bridge';
import { MAP_SIZE } from './map-camera';
import { sampleSurfacePath } from './plane-geometry';
import { planRoads, type RoadApproach, type RoadPlan } from './road-approach';
import type { RoadEndpointLink } from './road-endpoint-links';
import { isNormalRoad, type RoadLeg, type RoadNode, type RoadSurfaceLevel } from './road-network';
import { chunkIndexOfTile, isTerrainRiverTile, tileElevationPx } from './road-projection';
import { BRIDGE_LIFT } from './road-spec';

/** 画普通路要用的快照内容。 */
export interface RoadPlanSource {
  readonly roads: readonly ReadonlyRoadRenderItem[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
}

/** 要画工地条纹或拆除虚线的一格。 */
export interface RoadWork {
  readonly node: RoadNode;
  readonly status: ObjectStatus;
}

/** 一个分块里的普通路。 */
export interface RoadChunk {
  readonly nodes: readonly RoadNode[];
  readonly works: readonly RoadWork[];
}

interface MutableRoadChunk {
  readonly nodes: RoadNode[];
  readonly works: RoadWork[];
}

const EMPTY_SOURCE: RoadPlanSource = { roads: [], intersections: [] };
const EMPTY_CHUNK: RoadChunk = { nodes: [], works: [] };
/** 对比位置时精确到万分之一格，比一个屏幕像素小得多。 */
const COMPARE_SCALE = 10_000;
const HASH_SEED = 0x811c9dc5;
const HASH_PRIME = 0x01000193;
const JUNCTION_CODE = { signal: 1, roundabout: 2 } as const;
const STATUS_CODE: Readonly<Record<ObjectStatus, number>> = {
  active: 0,
  constructing: 1,
  upgrading: 2,
  rebuilding: 3,
  vacating: 4,
  demolishing: 5,
};

/** 工程进度每帧都会换新的数组，路本身没变时格子列表还是同一份。 */
function isSameSource(a: RoadPlanSource, b: RoadPlanSource): boolean {
  if (a.intersections !== b.intersections || a.roads.length !== b.roads.length) return false;
  return a.roads.every((road, i) => {
    const other = b.roads[i];
    return (
      road === other ||
      (road.tiles === other?.tiles && road.status === other.status && road.grade === other.grade)
    );
  });
}

/** 全城的格子都要对比一遍，用整数混合，不拼字符串。 */
function mix(hash: number, value: number): number {
  const mixed = Math.imul(hash ^ value, HASH_PRIME);
  return mixed ^ (mixed >>> 15);
}

function mixLength(hash: number, value: number): number {
  return mix(hash, Math.round(value * COMPARE_SCALE));
}

function hashApproach(hash: number, { path, crossing, stop }: RoadApproach): number {
  return [crossing?.[0] ?? 0, stop].reduce((mixed, at) => {
    const { x, y } = sampleSurfacePath(path, at).point;
    return mixLength(mixLength(mixLength(mixed, at), x), y);
  }, hash);
}

function hashLeg(hash: number, leg: RoadLeg, plan: RoadPlan): number {
  const { kind, to } = leg;
  const flags =
    (kind === 'four_lane' ? 1 : 0) |
    (to.isBridge ? 2 : 0) |
    (plan.network.innerLegs.has(leg) ? 4 : 0);
  let mixed = mix(mix(mix(hash, flags), to.key), Math.round(to.z));
  // 下一格是断头还是弯道，决定喇叭口开不开、转角的圆角多大
  for (const { direction } of leg.from.junction ? to.legs : []) mixed = mix(mixed, direction);
  mixed = mixLength(mixed, plan.markStarts.get(leg) ?? 0);
  const approach = plan.approaches.get(leg);
  return approach ? hashApproach(mixed, approach) : mixed;
}

/** 画一格时用到的全部内容；两次相同，画出来就一样。 */
function hashNode(node: RoadNode, plan: RoadPlan, status: ObjectStatus): number {
  const { kind, junction, legs } = node;
  const flags =
    (kind === 'four_lane' ? 1 : 0) |
    ((junction ? JUNCTION_CODE[junction.kind] : 0) << 1) |
    (STATUS_CODE[status] << 3);
  return legs.reduce((mixed, leg) => hashLeg(mixed, leg, plan), mix(HASH_SEED, flags));
}

/** 有工程的格子；和正常通车的路共用的格子按正常的画。 */
function collectWorkStatus(roads: readonly ReadonlyRoadRenderItem[]): Map<number, ObjectStatus> {
  const statusByTile = new Map<number, ObjectStatus>();
  const normalRoads = roads.filter(isNormalRoad);
  for (const { status, tiles } of normalRoads) {
    if (status !== 'active') for (const tile of tiles) statusByTile.set(tile, status);
  }
  if (statusByTile.size === 0) return statusByTile;
  for (const { status, tiles } of normalRoads) {
    if (status === 'active') for (const tile of tiles) statusByTile.delete(tile);
  }
  return statusByTile;
}

/**
 * 改一条路会挪动远处路口的停车线、改变合并路口的连接段，也会从邻块伸过来，
 * 所以按每一格画出来的样子前后对比，不按改动的格子猜影响范围。
 */
export class RoadPlanTracker {
  private readonly terrain: TerrainData;
  private source: RoadPlanSource = EMPTY_SOURCE;
  private currentPlan: RoadPlan;
  private looks = new Map<number, number>();
  private chunks = new Map<number, MutableRoadChunk>();

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.currentPlan = this.createPlan(EMPTY_SOURCE, new Map());
  }

  get plan(): RoadPlan {
    return this.currentPlan;
  }

  chunkAt(chunkIdx: number): RoadChunk {
    return this.chunks.get(chunkIdx) ?? EMPTY_CHUNK;
  }

  listChunks(): Iterable<number> {
    return this.chunks.keys();
  }

  /** 换上新快照，返回要重画的分块。 */
  sync(
    source: RoadPlanSource | null,
    endpointLinks: ReadonlyMap<number, readonly RoadEndpointLink[]>,
  ): ReadonlySet<number> {
    const next = source ?? EMPTY_SOURCE;
    if (isSameSource(this.source, next)) return new Set();
    this.source = next;
    this.currentPlan = this.createPlan(next, endpointLinks);
    return this.rebuildChunks(collectWorkStatus(next.roads));
  }

  private createPlan(
    { roads, intersections }: RoadPlanSource,
    endpointLinks: ReadonlyMap<number, readonly RoadEndpointLink[]>,
  ): RoadPlan {
    const levelOf = (tile: number): RoadSurfaceLevel => this.findLevel(tile);
    return planRoads({ roads, intersections, endpointLinks, levelOf });
  }

  private findLevel(tile: number): RoadSurfaceLevel {
    const isBridge = isTerrainRiverTile(this.terrain, tile);
    const ground = tileElevationPx(this.terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE));
    return { z: ground + (isBridge ? BRIDGE_LIFT : 0), isBridge };
  }

  private rebuildChunks(statusByTile: ReadonlyMap<number, ObjectStatus>): Set<number> {
    const looks = new Map<number, number>();
    const chunks = new Map<number, MutableRoadChunk>();
    const changed = new Set<number>();
    for (const [key, node] of this.currentPlan.network.nodes) {
      const chunkIdx = chunkIndexOfTile(node.tile);
      const chunk = chunks.get(chunkIdx) ?? { nodes: [], works: [] };
      chunks.set(chunkIdx, chunk);
      chunk.nodes.push(node);
      const status = statusByTile.get(key) ?? 'active';
      if (status !== 'active') chunk.works.push({ node, status });
      const look = hashNode(node, this.currentPlan, status);
      looks.set(key, look);
      if (this.looks.get(key) !== look) changed.add(chunkIdx);
    }
    for (const key of this.looks.keys()) {
      // 格角上的点的编号接在格子后面，减去全图格数就是它左上方的格
      if (!looks.has(key)) changed.add(chunkIndexOfTile(key % (MAP_SIZE * MAP_SIZE)));
    }
    this.looks = looks;
    this.chunks = chunks;
    return changed;
  }
}
