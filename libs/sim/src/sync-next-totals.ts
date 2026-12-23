/** 一批改动写入以后，按已核对象重算城市的汇总。 */

import type {
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { computeVerifiedTotals } from './sync-costs';
import type { BudgetByService } from './sync-costs';
import { computeLineMaintenance } from './sync-transit-maintenance';
import type { VerifiedTotals, VerifiedZoneTileCounts } from './verified-codec';

/** 重算汇总所需的已核对象。 */
export interface NextTotalsInput {
  readonly buildings: readonly SyncBuilding[];
  readonly roads: readonly SyncRoadSegment[];
  readonly rails: readonly SyncRailSegment[];
  readonly objects: readonly SyncFacilityObject[];
  readonly lines: readonly SyncTransitLine[];
  readonly constructions: readonly SyncConstruction[];
  readonly zoneTileCounts: VerifiedZoneTileCounts;
  readonly budgetByService: BudgetByService;
  readonly serverNow: number;
}

/**
 * 还没修好的路和铁轨。
 *
 * 只认付过钱的工程：给已有的铁轨补报一个新建工程付不了钱，不能靠它免掉维护费。
 */
function collectUnfinishedBuildIds(
  constructions: readonly SyncConstruction[],
  serverNow: number,
): Set<number> {
  const unfinished = constructions.filter(
    ({ kind, paid, finishAt }) => kind === 'build' && paid > 0 && finishAt > serverNow,
  );
  return new Set(unfinished.map(({ objectId }) => objectId));
}

/** 重算汇总；还没铺好的铁轨不收维护费，还没修好的路公交车不能走。 */
export function computeNextTotals(input: NextTotalsInput, config: BalanceConfig): VerifiedTotals {
  const { buildings, roads, rails, zoneTileCounts, budgetByService } = input;
  const unfinishedIds = collectUnfinishedBuildIds(input.constructions, input.serverNow);
  const isFinished = ({ id }: { readonly id: number }): boolean => !unfinishedIds.has(id);
  const { daily, billedObjects } = computeLineMaintenance({
    ...input,
    config,
    roads: roads.filter(isFinished),
  });
  return computeVerifiedTotals(
    {
      ...{ buildings, roads, zoneTileCounts, budgetByService },
      rails: rails.filter(isFinished),
      objects: billedObjects,
      transitDailyMaintenance: daily,
    },
    config,
  );
}
