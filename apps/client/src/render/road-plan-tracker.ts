/** 随快照更新普通路的几何，并找出哪些分块的路面画出来会不一样。 */

import type { ObjectStatus } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type {
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
} from '../game/city-sim-bridge';
import { MAP_SIZE } from './map-camera';
import { sampleSurfacePath } from './plane-geometry';
import { type RoadApproach, type RoadPlan, RoadPlanner } from './road-approach';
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

const EMPTY_SOURCE: RoadPlanSource = { roads: [], intersections: [] };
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

/** 用整数混合，不拼字符串。 */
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
  // 下一格是断头还是弯道、往哪边弯、弯过去多宽，决定喇叭口开不开、转角的圆角什么样
  for (const next of leg.from.junction ? to.legs : []) {
    mixed = mix(mixed, next.direction * 2 + (next.kind === 'four_lane' ? 1 : 0));
  }
  mixed = mixLength(mixed, plan.markStarts.get(leg) ?? 0);
  const approach = plan.approaches.get(leg);
  return approach ? hashApproach(mixed, approach) : mixed;
}

function hashNode(hash: number, node: RoadNode, plan: RoadPlan, status: ObjectStatus): number {
  const { key, kind, junction, legs } = node;
  const flags =
    (kind === 'four_lane' ? 1 : 0) |
    ((junction ? JUNCTION_CODE[junction.kind] : 0) << 1) |
    (STATUS_CODE[status] << 3);
  return legs.reduce((mixed, leg) => hashLeg(mixed, leg, plan), mix(mix(hash, key), flags));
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
 * 所以把可能变了的分块按画出来的样子前后对比，不按改动的格子猜。
 */
export class RoadPlanTracker {
  private readonly planner: RoadPlanner;
  private source: RoadPlanSource = EMPTY_SOURCE;
  private statusByTile: ReadonlyMap<number, ObjectStatus> = new Map();
  /** 每个画过的分块上次画成什么样。 */
  private readonly drawnLooks = new Map<number, number>();

  constructor(terrain: TerrainData) {
    this.planner = new RoadPlanner((tile): RoadSurfaceLevel => {
      const isBridge = isTerrainRiverTile(terrain, tile);
      const ground = tileElevationPx(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE));
      return { z: ground + (isBridge ? BRIDGE_LIFT : 0), isBridge };
    });
  }

  get plan(): RoadPlan {
    return this.planner.plan;
  }

  /** 取一个分块来画，并记下这一次的样子。 */
  chunkAt(chunkIdx: number): RoadChunk {
    const nodes = this.listNodes(chunkIdx);
    this.drawnLooks.set(chunkIdx, this.hashChunk(nodes));
    const works = nodes.flatMap((node) => {
      const status = this.statusByTile.get(node.key);
      return status ? [{ node, status }] : [];
    });
    return { nodes, works };
  }

  /** 有普通路的分块。 */
  listChunks(): Iterable<number> {
    return this.plan.network.nodesByChunk.flatMap((nodes, chunk) =>
      nodes.length > 0 ? [chunk] : [],
    );
  }

  /** 换上新快照，返回要重画的分块。 */
  sync(
    source: RoadPlanSource | null,
    endpointLinks: ReadonlyMap<number, readonly RoadEndpointLink[]>,
  ): ReadonlySet<number> {
    const next = source ?? EMPTY_SOURCE;
    if (isSameSource(this.source, next)) return new Set();
    this.source = next;
    const { plan: previous } = this;
    const { roads, intersections } = next;
    const plan = this.planner.update({ roads, intersections, endpointLinks });
    const statusByTile = collectWorkStatus(roads);
    const worked = [...this.statusByTile.keys(), ...statusByTile.keys()];
    this.statusByTile = statusByTile;
    const changed = plan === previous ? [] : this.listChangedChunks(plan);
    const candidates = new Set([...changed, ...worked.map(chunkIndexOfTile)]);
    return new Set([...candidates].filter((chunk) => this.needsRedraw(chunk)));
  }

  private listNodes(chunkIdx: number): readonly RoadNode[] {
    return this.plan.network.nodesByChunk[chunkIdx] ?? [];
  }

  private listChangedChunks({ revision, chunkRevisions }: RoadPlan): number[] {
    return chunkRevisions.flatMap((changedAt, chunk) => (changedAt === revision ? [chunk] : []));
  }

  /** 和上次画的不一样；没画过的分块有路就要画。 */
  private needsRedraw(chunkIdx: number): boolean {
    const nodes = this.listNodes(chunkIdx);
    const drawn = this.drawnLooks.get(chunkIdx);
    if (nodes.length === 0) return this.drawnLooks.delete(chunkIdx);
    return drawn === undefined || drawn !== this.hashChunk(nodes);
  }

  /** 画一个分块时用到的全部内容；两次相同，画出来就一样。 */
  private hashChunk(nodes: readonly RoadNode[]): number {
    return nodes.reduce(
      (mixed, node) =>
        hashNode(mixed, node, this.plan, this.statusByTile.get(node.key) ?? 'active'),
      HASH_SEED,
    );
  }
}
