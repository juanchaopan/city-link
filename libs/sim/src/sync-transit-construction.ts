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
import type { ForestOccupants } from './sync-forest-rollback';
import type { SimTerrainView } from './terrain-view';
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

/** 工程里挖线路付掉的钱：去掉建站的钱和零头里的清林费。 */
export function getPaidTrackCost(
  c: SyncConstruction,
  objectsMap: ObjectLookup,
  config: BalanceConfig,
): number {
  const { metroLine, metroStation } = config.money.transportInfra;
  const stationCost = listStationsFundedBy(c.id, objectsMap).length * metroStation.buildCost;
  const rest = Math.max(0, c.paid - stationCost);
  return floorDiv(rest, metroLine.buildCost) * metroLine.buildCost;
}

/** 工程取消后，因为别的线在用而继续建的站；它另立工程时沿用原来的造价和时刻。 */
export type KeptStationWork = Pick<
  SyncConstruction,
  'paid' | 'startedAt' | 'finishAt' | 'undoUntil'
>;

/** 取消线路工程要读写的已核数据。 */
export interface LineCancelContext extends ForestOccupants {
  readonly linesMap: Map<number, SyncTransitLine>;
  readonly objectsMap: Map<number, SyncFacilityObject>;
  readonly constructionsMap: ReadonlyMap<number, SyncConstruction>;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly keptStationWork: Map<number, KeptStationWork>;
  readonly clearedForestSet: Set<number>;
  readonly terrain: SimTerrainView | undefined;
  readonly config: BalanceConfig;
}

function hasOtherLineUpgrade(c: SyncConstruction, ctx: LineCancelContext): boolean {
  return [...ctx.constructionsMap.values()].some(
    (other) => other.id !== c.id && other.objectId === c.objectId && other.kind === 'upgrade',
  );
}

/** 新线移除；改线回到原来的走向，还有别的改线工程没了结时仍算改线中。 */
function restoreLine(c: SyncConstruction, line: SyncTransitLine, ctx: LineCancelContext): void {
  if (c.kind === 'build') ctx.linesMap.delete(line.id);
  else if (!hasOtherLineUpgrade(c, ctx)) ctx.linesMap.set(line.id, { ...line, status: 'active' });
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
  const buildOnlyCost =
    stations.length * metroStation.buildCost +
    (c.kind === 'build' && line.mode === 'metro'
      ? countLineTiles(line) * metroLine.buildCost
      : getPaidTrackCost(c, ctx.objectsMap, ctx.config));
  const removed = stations.filter(({ id }) => ctx.removedObjectIds.has(id));
  const kept = stations.filter(({ id }) => !ctx.removedObjectIds.has(id));
  const keptCost = Math.min(c.paid, kept.length * metroStation.buildCost);
  const refund = refundOf(c.paid - keptCost);

  for (const { id } of removed) ctx.objectsMap.delete(id);
  for (const { id, status } of kept) {
    if (status !== 'constructing') continue;
    const { startedAt, finishAt, undoUntil } = c;
    ctx.keptStationWork.set(id, {
      paid: metroStation.buildCost,
      startedAt,
      finishAt,
      undoUntil,
    });
  }
  restoreLine(c, line, ctx);

  const perTile = ctx.config.money.clearForestPerTile;
  const refundedForest = refund + keptCost - buildOnlyCost;
  if (perTile > 0 && refundedForest > 0) {
    rollbackClearedForest(
      removed.flatMap((station) =>
        collectFacilityClearedForestTiles(station, ctx.clearedForestSet, ctx.terrain),
      ),
      ctx,
      ceilDiv(refundedForest, perTile),
      ctx.clearedForestSet,
    );
  }
  return refund;
}

/**
 * 没有取消工程却移除了它出钱建的站：这座站和编号在它前面的站以后都找不回来了，
 * 先从工程的已付金额里扣掉，免得再取消时把已经拿走的站也退成钱。
 */
export function deductRemovedStations(
  constructionsMap: Map<number, SyncConstruction>,
  linesMap: ReadonlyMap<number, SyncTransitLine>,
  objectsMap: ObjectLookup,
  objectsRemove: readonly number[],
  config: BalanceConfig,
): void {
  const { buildCost } = config.money.transportInfra.metroStation;
  const remaining = new Map(objectsMap);
  const isStation = (id: number): boolean => remaining.get(id)?.kind === 'metro_station';
  for (const removedId of objectsRemove) {
    if (!isStation(removedId)) continue;
    let nextId = removedId + 1;
    while (isStation(nextId)) nextId += 1;
    const c = constructionsMap.get(nextId);
    if (c && linesMap.has(c.objectId)) {
      const lost = listStationsFundedBy(removedId + 1, remaining).length * buildCost;
      constructionsMap.set(c.id, { ...c, paid: Math.max(0, c.paid - lost) });
    }
    remaining.delete(removedId);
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
