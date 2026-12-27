/** 从已核数据建出可以改的副本，先应用本批的取消，再清掉过期的工程和撤销记录。 */

import type {
  Climate,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { applyConstructionsCancel } from './sync-construction-cancel';
import type { RolledBackMaxDensity } from './sync-construction-cancel';
import {
  pruneExpiredSettledConstructions,
  pruneOrphanedFacilityUpgradeRollbacks,
} from './sync-construction-settle';
import type { AppliedZoneChanges, BudgetByService } from './sync-costs';
import { HeldUpgrades } from './sync-held-upgrades';
import { addClearedForestRunsToSet } from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import { StandingTiles } from './sync-standing-tiles';
import type { KeptStationWork } from './sync-transit-construction';
import { indexById, MAP_TILE_COUNT } from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import { WorkLedgerBook } from './sync-work-ledger';
import type { SimTerrainView } from './terrain-view';
import type {
  VerifiedCityState,
  VerifiedFacilityUpgradeRollback,
  VerifiedZoneUndoRun,
  VerifiedZoneUndoWindow,
} from './verified-codec';

const MAX_ZONE_UNDO_RUN_COUNT = 65_535;

/** 写入一批改动所需的输入。 */
export interface EntityChangesParams {
  baseState: VerifiedCityState;
  changes: SyncChanges;
  levelIdx: number;
  budgetByService: BudgetByService;
  windowStart: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  serverCancelledConstructionIds?: ReadonlySet<number>;
  allowedBorderRailTiles?: ReadonlySet<number>;
  allowedBorderStationTiles?: ReadonlySet<number>;
  terrain?: SimTerrainView;
  cityClimate?: Climate;
  isBaselineRebuild?: boolean;
  nextSyncSeq: number;
  config: BalanceConfig;
}

/** 已核数据的可改副本，已经应用了本批的取消。 */
export interface InitialEntityMaps {
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  linesMap: Map<number, SyncTransitLine>;
  constructionsMap: Map<number, SyncConstruction>;
  heldUpgrades: HeldUpgrades;
  /** 在建的路和铁轨逐格付过的钱。 */
  ledgers: WorkLedgerBook;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  consumedUndoTiles: Set<number>;
  rolledBackCreatedZoneByTile: Map<number, number>;
  rolledBackMaxDensityByTile: Map<number, RolledBackMaxDensity>;
  cancelledIdSet: ReadonlySet<number>;
  keptStationWork: Map<number, KeptStationWork>;
  validCancelRefund: number;
  clearedForestSet: Set<number>;
  paidForestCredit: { value: number };
  cancelledRoadCredits: RemovedRoadTileCreditMap;
  waivedRezoneCost: number;
}

function indexZoneUndoWindows(
  windows: readonly VerifiedZoneUndoWindow[],
): Map<number, VerifiedZoneUndoWindow> {
  const map = new Map<number, VerifiedZoneUndoWindow>();
  for (const win of windows) {
    map.set(win.constructionId, {
      ...win,
      runs: win.runs.map((run) => ({ ...run })),
    });
  }
  return map;
}

function indexFacilityUpgradeRollbacks(
  items: readonly VerifiedFacilityUpgradeRollback[],
): Map<number, VerifiedFacilityUpgradeRollback> {
  const map = new Map<number, VerifiedFacilityUpgradeRollback>();
  for (const item of items) {
    map.set(item.constructionId, {
      ...item,
      clearedForestTiles: [...item.clearedForestTiles],
    });
  }
  return map;
}

function pruneExpiredZoneUndoWindows(
  windowsMap: Map<number, VerifiedZoneUndoWindow>,
  serverNow: number,
): void {
  for (const [id, win] of windowsMap.entries()) {
    if (win.undoUntil < serverNow) windowsMap.delete(id);
  }
}

function canExtendZoneDiffRun(
  run: VerifiedZoneUndoRun | undefined,
  tile: number,
  codes: { prevZone: number; prevDensity: number; newZone: number; newDensity: number },
): run is VerifiedZoneUndoRun {
  return (
    run !== undefined &&
    run.start + run.count === tile &&
    run.count < MAX_ZONE_UNDO_RUN_COUNT &&
    run.prevZone === codes.prevZone &&
    run.prevDensity === codes.prevDensity &&
    run.newZone === codes.newZone &&
    run.newDensity === codes.newDensity
  );
}

/** 本批划区前后有变化的格子，连续且变化相同的并成一段。 */
export function computeZoneDiffRuns(
  zoneResult: AppliedZoneChanges,
  excludedTiles: ReadonlySet<number>,
): VerifiedZoneUndoRun[] {
  const runs: VerifiedZoneUndoRun[] = [];
  for (let tile = 0; tile < MAP_TILE_COUNT; tile++) {
    if (excludedTiles.has(tile)) continue;
    const prevZone = zoneResult.prevZoneGrid[tile] ?? 0;
    const prevDensity = zoneResult.prevDensityGrid[tile] ?? 0;
    const newZone = zoneResult.zoneGrid[tile] ?? 0;
    const newDensity = zoneResult.densityGrid[tile] ?? 0;
    if (prevZone === newZone && prevDensity === newDensity) continue;
    const last = runs[runs.length - 1];
    if (canExtendZoneDiffRun(last, tile, { prevZone, prevDensity, newZone, newDensity })) {
      last.count += 1;
    } else {
      runs.push({ start: tile, count: 1, prevZone, prevDensity, newZone, newDensity });
    }
  }
  return runs;
}

function buildBaseEntityMaps({ baseState, serverNow, adSpeedups }: EntityChangesParams) {
  const clearedForestSet = new Set<number>();
  addClearedForestRunsToSet(baseState.clearedForestRuns, clearedForestSet);
  const constructionsMap = indexById(baseState.constructions);
  const roadsMap = indexById(baseState.roads);
  return {
    objectsMap: indexById(baseState.objects),
    roadsMap,
    railsMap: indexById(baseState.rails),
    linesMap: indexById(baseState.transitLines ?? []),
    constructionsMap,
    heldUpgrades: new HeldUpgrades(roadsMap, constructionsMap, { serverNow, adSpeedups }),
    ledgers: new WorkLedgerBook(baseState.workLedgers ?? [], constructionsMap),
    zoneUndoWindowsMap: indexZoneUndoWindows(baseState.zoneUndoWindows),
    upgradeRollbacksMap: indexFacilityUpgradeRollbacks(baseState.facilityUpgradeRollbacks),
    clearedForestSet,
    paidForestCredit: { value: Math.max(0, baseState.paidForestCredit) },
  };
}

/** 建出已核数据的可改副本，并应用本批的取消。 */
export function initEntityMapsAndCancel(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  clips: ClipCollector,
): InitialEntityMaps {
  const base = buildBaseEntityMaps(params);
  const { objectsRemove, constructionsCancel } = params.changes;
  const waivedRezoneCost = { value: 0 };
  const cancelResults = {
    consumedUndoTiles: new Set<number>(),
    rolledBackCreatedZoneByTile: new Map<number, number>(),
    rolledBackMaxDensityByTile: new Map<number, RolledBackMaxDensity>(),
    keptStationWork: new Map<number, KeptStationWork>(),
    cancelledRoadCredits: new Map() as RemovedRoadTileCreditMap,
    cancelledIdSet: new Set<number>([
      ...constructionsCancel.cancelledIds,
      ...constructionsCancel.clientCancelledBorderConstructionIds,
    ]),
  };
  const validCancelRefund = applyConstructionsCancel(
    {
      ...base,
      ...cancelResults,
      standing: new StandingTiles(base),
      deletedObjectIds: new Set(),
      removedObjectIds: new Set(objectsRemove),
      cityLevel: params.levelIdx + 1,
      serverNow: params.serverNow,
      serverCancelledIds: params.serverCancelledConstructionIds,
      terrain: params.terrain,
      zoneResult,
      waivedRezoneCost,
      config: params.config,
    },
    clips,
  );
  pruneExpiredSettledConstructions(
    base.constructionsMap,
    base,
    base.heldUpgrades,
    params.serverNow,
  );
  pruneExpiredZoneUndoWindows(base.zoneUndoWindowsMap, params.serverNow);
  pruneOrphanedFacilityUpgradeRollbacks(
    base.upgradeRollbacksMap,
    base.constructionsMap,
    base.objectsMap,
    params.serverNow,
  );
  return {
    ...base,
    ...cancelResults,
    validCancelRefund,
    waivedRezoneCost: waivedRezoneCost.value,
  };
}
