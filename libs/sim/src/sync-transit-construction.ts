/**
 * 服务端核对线路工程：一条线和它的新地铁站共用一个工程，造价、工期、加速和退款都要算上这些站。
 *
 * 动工时先登记新站、紧接着登记工程，编号是连着的，所以从工程编号往前数就能找回它出钱建的站。
 */

import type {
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncTransitLine,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { ceilDiv, floorDiv } from './fixed-math';
import { computeRoadBaseDurationSec } from './road-geometry';
import { collectFacilityClearedForestTiles, rollbackClearedForest } from './sync-forest-rollback';
import type { ForestRollbackContext } from './sync-forest-rollback';
import type { StandingTiles } from './sync-standing-tiles';
import { isMetroStationFacility } from './transit-lines';

type ObjectLookup = ReadonlyMap<number, SyncFacilityObject>;

/** 从工程编号往前数，由它出钱建的地铁站，编号从大到小。 */
export function listStationsFundedBy(
  constructionId: number,
  objectsMap: ObjectLookup,
): SyncFacilityObject[] {
  const stations: SyncFacilityObject[] = [];
  for (let id = constructionId - 1; ; id--) {
    const station = objectsMap.get(id);
    if (!station || !isMetroStationFacility(station)) return stations;
    stations.push(station);
  }
}

/** 线路走向要付造价的格数。 */
export function countLineTiles(line: Pick<SyncTransitLine, 'path'>): number {
  return new Set(line.path).size;
}

/** 工程付过钱的新挖格数：去掉建站的钱和零头里的清林费。 */
export function countPaidTrackTiles(
  c: SyncConstruction,
  objectsMap: ObjectLookup,
  config: BalanceConfig,
): number {
  const { metroLine, metroStation } = config.money.transportInfra;
  const stationCost = listStationsFundedBy(c.id, objectsMap).length * metroStation.buildCost;
  return floorDiv(Math.max(0, c.paid - stationCost), metroLine.buildCost);
}

/** 工程取消后，因为别的线在用而继续建的站；它另立工程时沿用原来的时刻，带走原工程没退的钱。 */
export type KeptStationWork = Pick<
  SyncConstruction,
  'paid' | 'startedAt' | 'finishAt' | 'undoUntil'
>;

/** 取消线路工程要读写的已核数据。 */
export interface LineCancelContext extends ForestRollbackContext {
  readonly standing: StandingTiles;
  readonly linesMap: Map<number, SyncTransitLine>;
  readonly objectsMap: ObjectLookup;
  readonly constructionsMap: ReadonlyMap<number, SyncConstruction>;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly keptStationWork: Map<number, KeptStationWork>;
  /** 随取消消失的对象。 */
  readonly deletedObjectIds: Set<number>;
  readonly config: BalanceConfig;
}

function hasOtherLineUpgrade(c: SyncConstruction, ctx: LineCancelContext): boolean {
  return [...ctx.constructionsMap.values()].some(
    (other) => other.id !== c.id && other.objectId === c.objectId && other.kind === 'upgrade',
  );
}

/** 新线移除；改线回到原来的走向，还有别的改线工程没了结时仍算改线中。 */
function restoreLine(c: SyncConstruction, line: SyncTransitLine, ctx: LineCancelContext): void {
  if (c.kind === 'build') {
    ctx.linesMap.delete(line.id);
    ctx.deletedObjectIds.add(line.id);
  } else if (!hasOtherLineUpgrade(c, ctx)) {
    ctx.linesMap.set(line.id, { ...line, status: 'active' });
  }
}

/** 从工程的已付金额里逐座扣下留着的站的造价，返回一共扣了多少；还在建的站带着扣下的钱另立工程。 */
function withholdKeptStations(
  c: SyncConstruction,
  kept: readonly SyncFacilityObject[],
  ctx: LineCancelContext,
): number {
  const { buildCost } = ctx.config.money.transportInfra.metroStation;
  const { startedAt, finishAt, undoUntil } = c;
  let withheld = 0;
  for (const { id, status } of kept) {
    const paid = Math.min(buildCost, c.paid - withheld);
    withheld += paid;
    if (status === 'constructing') {
      ctx.keptStationWork.set(id, { paid, startedAt, finishAt, undoUntil });
    }
  }
  return withheld;
}

/**
 * 取消线路工程，返回退款。
 *
 * 同批上报移除的新站一起退钱；没有移除的站继续建，它的造价不退。`refundOf` 按剩余工期折算退款。
 */
export function cancelLineConstruction(
  c: SyncConstruction,
  line: SyncTransitLine,
  ctx: LineCancelContext,
  refundOf: (paid: number) => number,
): number {
  if (c.kind === 'upgrade' && line.status !== 'upgrading') return 0;
  const { metroLine, metroStation } = ctx.config.money.transportInfra;
  const stations = listStationsFundedBy(c.id, ctx.objectsMap);
  const trackTiles =
    c.kind === 'build' && line.mode === 'metro'
      ? countLineTiles(line)
      : countPaidTrackTiles(c, ctx.objectsMap, ctx.config);
  const buildOnlyCost = stations.length * metroStation.buildCost + trackTiles * metroLine.buildCost;
  const removed = stations.filter(({ id }) => ctx.removedObjectIds.has(id));
  const kept = stations.filter(({ id }) => !ctx.removedObjectIds.has(id));
  const keptCost = withholdKeptStations(c, kept, ctx);
  const refund = refundOf(c.paid - keptCost);

  for (const station of removed) {
    ctx.standing.removeObject(station);
    ctx.deletedObjectIds.add(station.id);
  }
  restoreLine(c, line, ctx);

  const perTile = ctx.config.money.clearForestPerTile;
  const refundedForest = refund + keptCost - buildOnlyCost;
  if (perTile > 0 && refundedForest > 0) {
    rollbackClearedForest(
      removed.flatMap((station) => collectFacilityClearedForestTiles(station, ctx)),
      ceilDiv(refundedForest, perTile),
      ctx,
    );
  }
  return refund;
}

/** 移除地铁站时要改的线路工程。 */
export interface StationRemovalContext {
  readonly constructionsMap: Map<number, SyncConstruction>;
  readonly linesMap: ReadonlyMap<number, SyncTransitLine>;
  /** 移除之前的设施。 */
  readonly objectsMap: ObjectLookup;
  readonly config: BalanceConfig;
}

/**
 * 移除一座站之前，先从算它出钱的每个线路工程里扣掉它的造价。
 *
 * 编号断开以后，这座站和编号在它前面的站都找不回来了，所以一起扣掉，免得再取消时把已经拿走的
 * 和还留着的站都退成钱。工程和站的编号上报时可能相同，所以要一直查到编号断开的地方。
 */
export function deductRemovedStation(removedId: number, ctx: StationRemovalContext): void {
  const { constructionsMap, linesMap, objectsMap, config } = ctx;
  const { buildCost } = config.money.transportInfra.metroStation;
  const lost = listStationsFundedBy(removedId + 1, objectsMap).length * buildCost;
  if (lost === 0) return;
  for (let id = removedId + 1; ; id++) {
    const c = constructionsMap.get(id);
    if (c && linesMap.has(c.objectId)) {
      constructionsMap.set(id, { ...c, paid: Math.max(0, c.paid - lost) });
    }
    if (objectsMap.get(id)?.kind !== 'metro_station') return;
  }
}

/** 没有取消工程却移除了它出钱建的站：逐座从工程的已付金额里扣掉。 */
export function deductRemovedStations(
  objectsRemove: readonly number[],
  ctx: StationRemovalContext,
): void {
  const objectsMap = new Map(ctx.objectsMap);
  for (const removedId of objectsRemove) {
    deductRemovedStation(removedId, { ...ctx, objectsMap });
    objectsMap.delete(removedId);
  }
}

/** 线路工程的最短和最长工期（现实秒）。 */
export interface LineWorkDuration {
  readonly minSec: number;
  readonly maxSec: number;
}

function overlapsAnyBuilding(
  station: SyncFacilityObject,
  buildings: readonly SyncBuilding[],
): boolean {
  return buildings.some(
    (b) =>
      station.anchorX < b.anchorX + b.width &&
      station.anchorX + station.width > b.anchorX &&
      station.anchorY < b.anchorY + b.depth &&
      station.anchorY + station.depth > b.anchorY,
  );
}

/** 挖线路和建站同时动工，工期取最长的一项；清林的时间只算进上限。 */
export function resolveLineWorkDuration(
  c: Pick<SyncConstruction, 'id'>,
  line: SyncTransitLine,
  newTileCount: number,
  ctx: {
    readonly objectsMap: ObjectLookup;
    readonly facilityUncoveredForestById: ReadonlyMap<number, number>;
    readonly vacatingBuildings: readonly SyncBuilding[];
    readonly config: BalanceConfig;
  },
): LineWorkDuration {
  const sec = ctx.config.time.constructionSec;
  if (line.mode === 'bus') {
    const busSec = Math.max(sec.busStop, sec.busLine);
    return { minSec: busSec, maxSec: busSec };
  }
  const stations = listStationsFundedBy(c.id, ctx.objectsMap);
  const trackSec = computeRoadBaseDurationSec('highway', false, newTileCount, ctx.config);
  const stationSec = stations.length > 0 ? sec.metroStation : 0;
  const vacateSec = stations.some((s) => overlapsAnyBuilding(s, ctx.vacatingBuildings))
    ? sec.expropriateOrDisconnectVacate
    : 0;
  const forestTiles = stations.reduce(
    (sum, { id }) => sum + (ctx.facilityUncoveredForestById.get(id) ?? 0),
    0,
  );
  const clearSec = forestTiles * sec.clearForestPerTile;
  return {
    minSec: Math.max(trackSec, stationSec, vacateSec),
    maxSec: Math.max(trackSec, stationSec + clearSec, vacateSec),
  };
}
