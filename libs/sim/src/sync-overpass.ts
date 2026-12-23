/**
 * 服务端判断铁路和地面高速相交处的跨线桥由谁付钱：后修的一方付，每处只付一次。
 *
 * 客户端按修建的先后收钱，上报里没有先后，只能从编号推断：对象和工程的编号一起递增，后修的
 * 编号大。本批开始前就在的一方一定先修；分不清先后时算铁路后修，它的桥便宜，造价下限不会偏高。
 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import { findOverpassTiles } from './rail-crossing';
import type { CrossedLines } from './rail-crossing';
import { forEachPathEdge, tileEdgeKey } from './rail-network';
import { encodeRoadLevelCode } from './road-geometry';

interface TrackLine {
  readonly id: number;
  readonly tiles: readonly number[];
}

/** 判断是不是地面高速；只有它和铁轨相交时要架跨线桥。 */
export function isGroundHighway(road: Pick<SyncRoadSegment, 'grade' | 'elevated'>): boolean {
  return road.grade === 'highway' && !road.elevated;
}

/** 一些线占着的格子和相邻边。 */
export interface TrackFootprint {
  readonly tiles: ReadonlySet<number>;
  readonly edges: ReadonlySet<number>;
}

/** 收集一些线占着的格子和相邻边。 */
export function collectTrackFootprint(lines: Iterable<TrackLine>): TrackFootprint {
  const footprint = { tiles: new Set<number>(), edges: new Set<number>() };
  for (const { tiles } of lines) {
    for (const tile of tiles) footprint.tiles.add(tile);
    forEachPathEdge(tiles, (from, to) => {
      footprint.edges.add(tileEdgeKey(from, to));
    });
  }
  return footprint;
}

/** 本批开始前就在的线排在最前面，任何编号都比它大。 */
const STANDING_ORDER = 0;
/** 排在它前面的只有本批开始前就在的线。 */
const AFTER_STANDING_ONLY = STANDING_ORDER + 1;

/** 每一格、每条相邻边上最早修的线排在第几；数字越小越早。 */
class TrackOrders {
  private readonly tiles = new Map<number, number>();
  private readonly edges = new Map<number, number>();

  addLine(tiles: readonly number[], order: number): void {
    const keepEarliest = (orders: Map<number, number>, key: number): void => {
      orders.set(key, Math.min(orders.get(key) ?? order, order));
    };
    for (const tile of tiles) keepEarliest(this.tiles, tile);
    forEachPathEdge(tiles, (from, to) => {
      keepEarliest(this.edges, tileEdgeKey(from, to));
    });
  }

  /** 只记一条线里本批开始前就在的部分。 */
  addStandingPart(tiles: readonly number[], baseline: TrackFootprint): void {
    for (const tile of tiles) {
      if (baseline.tiles.has(tile)) this.tiles.set(tile, STANDING_ORDER);
    }
    forEachPathEdge(tiles, (from, to) => {
      const key = tileEdgeKey(from, to);
      if (baseline.edges.has(key)) this.edges.set(key, STANDING_ORDER);
    });
  }

  /** 比 `order` 先修的部分；一条线都没有时返回 undefined。 */
  listBefore(order: number): CrossedLines | undefined {
    if (this.tiles.size === 0) return undefined;
    return {
      hasTile: (tile) => (this.tiles.get(tile) ?? order) < order,
      hasEdge: (edgeKey) => (this.edges.get(edgeKey) ?? order) < order,
    };
  }
}

/** 直接按编号比先后：`lines` 里编号比 `order` 小的部分。 */
export function listTracksBefore(
  lines: Iterable<TrackLine>,
  order: number,
): CrossedLines | undefined {
  const orders = new TrackOrders();
  for (const { id, tiles } of lines) {
    if (id < order) orders.addLine(tiles, id);
  }
  return orders.listBefore(order);
}

/** 一条线要付钱的跨线桥：架在这次新修的格子上的那些。 */
export function findPaidOverpassTiles(
  tiles: readonly number[],
  crossed: CrossedLines | undefined,
  isLaid: (tile: number) => boolean,
): ReadonlySet<number> {
  if (!crossed) return new Set();
  return new Set(
    [...findOverpassTiles({ tiles, crossed, isLaid })].filter((tile) => !isLaid(tile)),
  );
}

/** 建账所需的本批开始前的数据和本批改动；取消的工程要先处理完。 */
export interface OverpassLedgerInput {
  readonly roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  readonly railsMap: ReadonlyMap<number, SyncRailSegment>;
  readonly constructionsMap: ReadonlyMap<number, SyncConstruction>;
  readonly changes: Pick<SyncChanges, 'railsUpsert' | 'railsRemove' | 'constructionsUpsert'>;
}

interface RoadUpgrade {
  readonly id: number;
  readonly toLevel: number;
  /** 以前的批次里已经收下的工程。 */
  readonly isVerified: boolean;
}

/** 一批改动里跨线桥的账：查一条高速要付哪些铁轨上的桥，一条铁轨要付哪些高速上的桥。 */
export class OverpassLedger {
  /** 本批开始前已有的铁轨。 */
  readonly railBaseline: TrackFootprint;
  private readonly railBaselineIds: ReadonlySet<number>;
  private readonly highwayBaseline: TrackFootprint;
  /** 本批开始前的路，值为真的是地面高速。 */
  private readonly wasGroundHighway: ReadonlyMap<number, boolean>;
  private readonly upgradesByRoadId = new Map<number, RoadUpgrade[]>();
  /** 本批改动以后的铁轨，先按本批开始前是否就在、再按编号排先后。 */
  private readonly railOrders = new TrackOrders();
  /** 同样这些铁轨，只按编号排先后。 */
  private readonly railIdOrders = new TrackOrders();

  constructor({ roadsMap, railsMap, constructionsMap, changes }: OverpassLedgerInput) {
    const roads = [...roadsMap.values()];
    this.railBaseline = collectTrackFootprint(railsMap.values());
    this.railBaselineIds = new Set(railsMap.keys());
    this.highwayBaseline = collectTrackFootprint(roads.filter(isGroundHighway));
    this.wasGroundHighway = new Map(roads.map((road) => [road.id, isGroundHighway(road)]));
    this.addUpgrades(constructionsMap.values(), true);
    this.addUpgrades(
      changes.constructionsUpsert.filter(({ id }) => !constructionsMap.has(id)),
      false,
    );
    this.addRails(railsMap, changes);
  }

  private addUpgrades(constructions: Iterable<SyncConstruction>, isVerified: boolean): void {
    for (const { id, objectId, kind, toLevel } of constructions) {
      if (kind !== 'upgrade') continue;
      const upgrades = this.upgradesByRoadId.get(objectId) ?? [];
      upgrades.push({ id, toLevel, isVerified });
      this.upgradesByRoadId.set(objectId, upgrades);
    }
  }

  /** 接长了的旧铁轨，接上的部分不知道是什么时候铺的，只有原来的部分排得出先后。 */
  private addRails(
    railsMap: OverpassLedgerInput['railsMap'],
    { railsUpsert, railsRemove }: OverpassLedgerInput['changes'],
  ): void {
    const replacedIds = new Set([...railsRemove, ...railsUpsert.map(({ id }) => id)]);
    const untouched = [...railsMap.values()].filter(({ id }) => !replacedIds.has(id));
    for (const { id, tiles } of [...untouched, ...railsUpsert]) {
      this.railIdOrders.addLine(tiles, id);
      if (!this.railBaselineIds.has(id)) this.railOrders.addLine(tiles, id);
      this.railOrders.addStandingPart(tiles, this.railBaseline);
    }
  }

  /** 把这条路改成现在这个等级的工程。 */
  private findUpgradeTo(road: SyncRoadSegment): RoadUpgrade | undefined {
    const level = encodeRoadLevelCode(road.grade, road.elevated);
    return this.upgradesByRoadId.get(road.id)?.find(({ toLevel }) => toLevel === level);
  }

  /** 一条上报的路要付桥钱的铁轨；不是地面高速时没有。 */
  listRailsBefore(road: SyncRoadSegment): CrossedLines | undefined {
    if (!isGroundHighway(road)) return undefined;
    const upgrade = this.findUpgradeTo(road);
    if (upgrade) return this.listRailsBeforeUpgrade(upgrade);
    const isNew = !this.wasGroundHighway.has(road.id);
    return this.railOrders.listBefore(isNew ? road.id : AFTER_STANDING_ONLY);
  }

  /** 改成地面高速的工程要付桥钱的铁轨；以前就收下的工程，动工以后才铺的铁轨不算。 */
  listRailsBeforeUpgrade({
    id,
    isVerified,
  }: Pick<RoadUpgrade, 'id' | 'isVerified'>): CrossedLines | undefined {
    return (isVerified ? this.railIdOrders : this.railOrders).listBefore(id);
  }

  /**
   * 准备好查一条铁轨要付桥钱的高速；`roads` 是本批道路改动生效以后的路。
   *
   * 本批才从别的等级改成地面高速的路不算：改建期间铺的铁轨从它下面穿过时，还不用架桥。
   */
  createHighwayQuery(
    roads: Iterable<SyncRoadSegment>,
  ): (railId: number) => CrossedLines | undefined {
    const orders = new TrackOrders();
    for (const road of roads) {
      if (!isGroundHighway(road)) continue;
      orders.addStandingPart(road.tiles, this.highwayBaseline);
      const wasGround = this.wasGroundHighway.get(road.id);
      if (wasGround) orders.addLine(road.tiles, STANDING_ORDER);
      if (wasGround === undefined && !this.findUpgradeTo(road)) orders.addLine(road.tiles, road.id);
    }
    return (railId) =>
      orders.listBefore(this.railBaselineIds.has(railId) ? Number.MAX_SAFE_INTEGER : railId);
  }
}
