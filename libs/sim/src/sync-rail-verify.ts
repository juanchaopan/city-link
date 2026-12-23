/**
 * 服务端核对铁轨：等级、地形、与道路和设施的重叠，以及按格子计的造价下限。
 *
 * 造价只认格子：本批开始时已有铁轨的格子不再收钱，也不退钱，所以首尾相接合成一段、
 * 拆掉中间一截后两头换编号重报，都不算新建。
 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import { sumTileDeltaCost } from './line-billing';
import { buildRoadLayer, canCrossStraight } from './rail-crossing';
import type { CrossedLines, RoadLayer } from './rail-crossing';
import { buildRailLayout, forEachPathEdge, tileEdgeKey } from './rail-network';
import type { RailLayout } from './rail-network';
import { RAIL_UNLOCK_LEVEL } from './rail-planner';
import {
  classifyRoadPath,
  EMPTY_TILE_ROAD_INFO,
  getRoadTileTerrainMultBps,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import { getEffectiveSegmentLength } from './sync-costs';
import {
  collectTrackFootprint,
  findPaidOverpassTiles,
  isGroundHighway,
  listTracksBefore,
} from './sync-overpass';
import type { OverpassLedger } from './sync-overpass';
import { collectNewRoadForestTiles, markRemovedRoadForestCleared } from './sync-road-verify';
import {
  addCostById,
  deleteConstructionsForObject,
  MAP_GRID_SIZE,
  type ClipCollector,
} from './sync-verify-types';
import { isRiverAt, isSlopeTile, isWaterAt, tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { listRectTiles } from './transit-lines';

const MAX_RAILS_PER_CITY = 65_536;

/** 铁轨占的格子和工期都按地面高速的算法处理，借用道路的清林和工期规则时换成这个样子。 */
export function toRoadShape(rail: SyncRailSegment): SyncRoadSegment {
  return { ...rail, grade: 'highway', elevated: false };
}

/** 一格上修路或铺轨遇到的地形。 */
export function resolveGroundBaseKind(
  terrain: SimTerrainView,
  tile: number,
): 'flat' | 'slope' | 'bridge' {
  if (isRiverAt(terrain, tile)) return 'bridge';
  return isSlopeTile(terrain, tileXOf(tile, terrain.size), tileYOf(tile, terrain.size))
    ? 'slope'
    : 'flat';
}

interface RailPriceContext {
  readonly terrain: SimTerrainView | undefined;
  /** 比这段铁轨先修的地面高速。 */
  readonly highways: CrossedLines | undefined;
  /** 这一格原来就有铁轨。 */
  readonly isLaid: (tile: number) => boolean;
  readonly config: BalanceConfig;
}

/** 一段铁轨逐格的造价；要架跨线桥的格子按桥计。 */
function createRailTilePricer(
  tiles: readonly number[],
  { terrain, highways, isLaid, config }: RailPriceContext,
): (tile: number) => number {
  const { buildCost } = config.money.transportInfra.railTrack;
  if (!terrain) return () => buildCost;
  const overpassTiles = findPaidOverpassTiles(tiles, highways, isLaid);
  return (tile) => {
    const kind = resolveRoadTileTerrainKind(
      resolveGroundBaseKind(terrain, tile),
      'two_lane',
      false,
      { ...EMPTY_TILE_ROAD_INFO, hasGroundHighway: overpassTiles.has(tile) },
    );
    return mulDivFloor(buildCost, getRoadTileTerrainMultBps(kind, config), BPS_SCALE);
  };
}

/** 取消一段在建铁轨时要扣的和要保留的部分。 */
export interface RailCancelBasis {
  /** 又被别的铁轨整段盖住的格子原来的造价；铁轨还在，这部分不退。 */
  readonly duplicatedCost: number;
  /** 这一段自己的铺轨造价，不含清林。 */
  readonly trackCost: number;
}

/**
 * 核算取消在建铁轨的退款基数。
 *
 * 正常铺轨不会重复铺两格之间的同一段，所以和别的铁轨共用一条边、或被单独一格的铁轨盖住，
 * 只可能是换编号重报过；交汇点共用一格是正常的，不扣。
 */
export function computeRailCancelBasis(
  rail: SyncRailSegment,
  others: readonly SyncRailSegment[],
  roads: Iterable<SyncRoadSegment>,
  terrain: SimTerrainView | undefined,
  config: BalanceConfig,
): RailCancelBasis {
  const laid = collectTrackFootprint(others);
  const ownTiles = new Set(rail.tiles);
  const singleTiles = others.flatMap(({ tiles }) => (tiles.length === 1 ? tiles : []));
  const duplicated = new Set(singleTiles.filter((tile) => ownTiles.has(tile)));
  forEachPathEdge(rail.tiles, (from, to) => {
    if (!laid.edges.has(tileEdgeKey(from, to))) return;
    duplicated.add(from);
    duplicated.add(to);
  });
  const priceOf = createRailTilePricer(rail.tiles, {
    terrain,
    highways: listTracksBefore([...roads].filter(isGroundHighway), rail.id),
    isLaid: (tile) => laid.tiles.has(tile),
    config,
  });
  let duplicatedCost = 0;
  let trackCost = 0;
  for (const tile of ownTiles) {
    if (duplicated.has(tile)) duplicatedCost += priceOf(tile);
    if (!laid.tiles.has(tile)) trackCost += priceOf(tile);
  }
  return { duplicatedCost, trackCost };
}

/** 核对一批铁轨改动所需的城市状态。 */
export interface RailApplyParams {
  readonly railsMap: Map<number, SyncRailSegment>;
  /** 本批道路改动生效以后的路。 */
  readonly roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  readonly objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  readonly constructionsMap: Map<number, SyncConstruction>;
  readonly changes: SyncChanges;
  readonly cityLevel: number;
  readonly terrain: SimTerrainView | undefined;
  readonly preExistingCovered: ReadonlySet<number> | undefined;
  readonly clearedForestSet: Set<number>;
  readonly requiredForestOut: Set<number> | undefined;
  readonly config: BalanceConfig;
}

interface RailBatchContext {
  readonly params: RailApplyParams;
  /** 已经付过钱的格子和相邻边，随本批接受的铁轨增加。 */
  readonly paidTiles: Set<number>;
  readonly paidEdges: Set<number>;
  /** 移除旧段以后仍在的铁轨。 */
  readonly standing: RailLayout;
  /** 本批全部改动生效以后的铁轨。 */
  readonly combined: RailLayout;
  readonly normalRoads: RoadLayer;
  readonly highways: RoadLayer;
  /** 查一条铁轨要付桥钱的高速。 */
  readonly listHighwaysBefore: (railId: number) => CrossedLines | undefined;
  readonly facilityTiles: ReadonlySet<number>;
}

function createRailBatchContext(
  params: RailApplyParams,
  overpasses: OverpassLedger,
): RailBatchContext {
  const { railsMap, roadsMap, objectsMap, changes } = params;
  const ground = [...roadsMap.values()].filter(({ elevated }) => !elevated);
  const upsertIds = new Set(changes.railsUpsert.map(({ id }) => id));
  const untouched = [...railsMap.values()].filter(({ id }) => !upsertIds.has(id));
  const removedObjectIds = new Set(changes.objectsRemove);
  const facilities = [...objectsMap.values()].filter(({ id }) => !removedObjectIds.has(id));
  const tilesOf = (lines: readonly { readonly tiles: number[] }[]): number[][] =>
    lines.map(({ tiles }) => tiles);
  return {
    params,
    paidTiles: new Set(overpasses.railBaseline.tiles),
    paidEdges: new Set(overpasses.railBaseline.edges),
    standing: buildRailLayout(tilesOf([...railsMap.values()])),
    combined: buildRailLayout(tilesOf([...untouched, ...changes.railsUpsert])),
    normalRoads: buildRoadLayer(tilesOf(ground.filter(({ grade }) => grade !== 'highway'))),
    highways: buildRoadLayer(tilesOf(ground.filter(isGroundHighway))),
    listHighwaysBefore: overpasses.createHighwayQuery(ground),
    facilityTiles: new Set(facilities.flatMap(listRectTiles)),
  };
}

function isContinuousPath(tiles: readonly number[]): boolean {
  let continuous = true;
  forEachPathEdge(tiles, (from, to) => {
    const dx = Math.abs((from & 255) - (to & 255));
    const dy = Math.abs((from >> 8) - (to >> 8));
    if (Math.max(dx, dy) !== 1) continuous = false;
  });
  return continuous;
}

/** 整段都铺在付过钱的铁轨上：合并、切断或撤销拆除后重报，不用再查地形和重叠。 */
function isAlreadyLaid(tiles: readonly number[], ctx: RailBatchContext): boolean {
  let laid = tiles.every((tile) => ctx.paidTiles.has(tile));
  forEachPathEdge(tiles, (from, to) => {
    if (!ctx.paidEdges.has(tileEdgeKey(from, to))) laid = false;
  });
  return laid;
}

function isOnMapEdge(tile: number): boolean {
  const x = tile & 255;
  const y = tile >> 8;
  return x === 0 || y === 0 || x === MAP_GRID_SIZE - 1 || y === MAP_GRID_SIZE - 1;
}

/** 新铺的一格能不能放：不贴地图边、不压设施，遇到地面道路要直着穿过，平交道口不在水面上。 */
function canLayTile(tile: number, ctx: RailBatchContext): boolean {
  if (isOnMapEdge(tile) || ctx.facilityTiles.has(tile)) return false;
  const railMask = ctx.combined.dirMasks.get(tile) ?? 0;
  const normalMask = ctx.normalRoads.dirMasks.get(tile);
  const highwayMask = ctx.highways.dirMasks.get(tile);
  const { terrain } = ctx.params;
  if (normalMask !== undefined && terrain && isWaterAt(terrain, tile)) return false;
  return [normalMask, highwayMask].every(
    (roadMask) => roadMask === undefined || canCrossStraight(railMask, roadMask),
  );
}

function isTerrainPassable(tiles: readonly number[], ctx: RailBatchContext): boolean {
  const { terrain, config } = ctx.params;
  if (!terrain) return true;
  return classifyRoadPath(
    {
      tiles,
      grade: 'two_lane',
      elevated: false,
      terrain,
      existingRoads: (tile) => ({
        ...EMPTY_TILE_ROAD_INFO,
        groundNormalDirMask: ctx.standing.dirMasks.get(tile) ?? 0,
        hasGroundHighway: ctx.highways.dirMasks.has(tile),
      }),
    },
    config,
  ).valid;
}

function isRailAllowed(rail: SyncRailSegment, ctx: RailBatchContext): boolean {
  const { railsMap, cityLevel } = ctx.params;
  if (!railsMap.has(rail.id) && railsMap.size >= MAX_RAILS_PER_CITY) return false;
  if (isAlreadyLaid(rail.tiles, ctx)) return true;
  return (
    cityLevel >= RAIL_UNLOCK_LEVEL &&
    isContinuousPath(rail.tiles) &&
    rail.tiles.every((tile) => ctx.paidTiles.has(tile) || canLayTile(tile, ctx)) &&
    isTerrainPassable(rail.tiles, ctx)
  );
}

/** 上报长度比格数多出来的部分按平地价照收，防短报格子。 */
function computeExtraLengthCost(
  rail: SyncRailSegment,
  prev: SyncRailSegment | undefined,
  config: BalanceConfig,
): number {
  const extraOf = (segment: SyncRailSegment): number =>
    getEffectiveSegmentLength(segment) - segment.tiles.length;
  const added = Math.max(0, extraOf(rail) - (prev ? extraOf(prev) : 0));
  return added * config.money.transportInfra.railTrack.buildCost;
}

function chargeRail(rail: SyncRailSegment, ctx: RailBatchContext): number {
  const { terrain, config } = ctx.params;
  if (rail.tiles.every((tile) => ctx.paidTiles.has(tile))) return 0;
  const priceOf = createRailTilePricer(rail.tiles, {
    terrain,
    highways: ctx.listHighwaysBefore(rail.id),
    isLaid: (tile) => ctx.paidTiles.has(tile),
    config,
  });
  return sumTileDeltaCost(rail.tiles, (tile) => {
    const unitCost = priceOf(tile);
    const prior = ctx.paidTiles.has(tile) ? unitCost : 0;
    ctx.paidTiles.add(tile);
    return { unitCost, prior };
  });
}

/** 核对并写入一批铁轨改动，返回造价下限；不合规则的段不写入。造价和清林格数记进两张按编号的表。 */
export function applyRailChanges(
  params: RailApplyParams,
  overpasses: OverpassLedger,
  out: {
    readonly buildCostById: Map<number, number>;
    readonly uncoveredForestById: Map<number, number>;
  },
  clips: ClipCollector,
): number {
  const { railsMap, constructionsMap, changes, terrain, requiredForestOut } = params;
  for (const id of changes.railsRemove) {
    const removed = railsMap.get(id);
    if (removed) {
      markRemovedRoadForestCleared(toRoadShape(removed), terrain, params.clearedForestSet);
    }
    railsMap.delete(id);
    deleteConstructionsForObject(constructionsMap, id);
  }
  if (changes.railsUpsert.length === 0) return 0;
  const ctx = createRailBatchContext(params, overpasses);
  let costFloor = 0;
  for (const rail of changes.railsUpsert) {
    if (!isRailAllowed(rail, ctx)) {
      clips.add('RAIL_REJECTED');
      continue;
    }
    const prev = railsMap.get(rail.id);
    const cost = chargeRail(rail, ctx) + computeExtraLengthCost(rail, prev, params.config);
    forEachPathEdge(rail.tiles, (from, to) => ctx.paidEdges.add(tileEdgeKey(from, to)));
    if (terrain && params.preExistingCovered && requiredForestOut) {
      const countBefore = requiredForestOut.size;
      collectNewRoadForestTiles(
        toRoadShape(rail),
        prev && toRoadShape(prev),
        params.preExistingCovered,
        terrain,
        requiredForestOut,
      );
      addCostById(out.uncoveredForestById, rail.id, requiredForestOut.size - countBefore);
    }
    addCostById(out.buildCostById, rail.id, cost);
    costFloor += cost;
    railsMap.set(rail.id, { ...rail, length: getEffectiveSegmentLength(rail) });
  }
  return costFloor;
}
