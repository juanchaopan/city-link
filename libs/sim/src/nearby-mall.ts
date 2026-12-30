/** 就近商场：每栋住宅沿路走不远能不能到一座在用的商场。 */

import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import {
  applyBuildingServiceFlagGroup,
  ensureRoadGraphFresh,
  getBuildingDenseIndex,
  getCachedBuildingRoadContact,
  getCachedRoadTileGraphLookup,
  i32At,
  queryNearestSourceFromContact,
  runMultiSourceRoadDijkstra,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex, RoadMultiSourceSeed, RoadTileGraphLookup } from './sim-helpers';
import { BUILDING_SERVICE_FLAG } from './sim-state';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { fillBuildingMask } from './tile-grids';

/** 就近商场覆盖重算结果。 */
export interface NearbyMallSummary {
  readonly activeMallCount: number;
  readonly coveredResidentialCount: number;
}

const SUMMARY_CACHE = new WeakMap<CitySimState, NearbyMallSummary>();

function collectActiveMallSeeds(
  state: CitySimState,
  index: BuildingDenseIndex,
  lookup: RoadTileGraphLookup,
): RoadMultiSourceSeed[] {
  const mallSeeds: RoadMultiSourceSeed[] = [];
  for (let i = 0; i < index.employerSlots.length; i++) {
    const slot = i32At(index.employerSlots, i);
    if (u8At(index.isMall, slot) === 0) continue;
    const b = index.all[slot];
    if (b?.type !== 'commercial' || !isObjectOperational(b.status)) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (!contact) continue;
    mallSeeds.push({
      sourceId: b.id,
      segmentId: contact.segmentId,
      pos: contact.pos,
      nodeA: contact.nodeA,
      distA: contact.distA,
      nodeB: contact.nodeB,
      distB: contact.distB,
    });
  }
  return mallSeeds;
}

/** 给商场附近的住宅做标记，返回有几栋。 */
function markCoveredHouses(
  state: CitySimState,
  index: BuildingDenseIndex,
  mallSeeds: readonly RoadMultiSourceSeed[],
  flagBuf: Uint16Array,
  config: BalanceConfig,
): number {
  if (mallSeeds.length === 0) return 0;
  const lookup = getCachedRoadTileGraphLookup(state);
  const maxDist = config.growth.nearbyMallMaxRoadDistance;
  const shortest = runMultiSourceRoadDijkstra(state.roadGraph, mallSeeds, maxDist);
  let coveredCount = 0;
  for (let i = 0; i < index.residentialSlots.length; i++) {
    const slot = i32At(index.residentialSlots, i);
    const b = index.all[slot];
    if (!b) continue;
    const contact = getCachedBuildingRoadContact(state, index, slot, lookup);
    if (contact && queryNearestSourceFromContact(shortest, contact).dist <= maxDist) {
      fillBuildingMask(state.nearbyMallMask, b);
      flagBuf[slot] = BUILDING_SERVICE_FLAG.NEARBY_MALL;
      coveredCount += 1;
    }
  }
  return coveredCount;
}

/**
 * 从所有在用商场门口节点出发跑一次截断多源最短路，标记可达住宅格到 `state.nearbyMallMask` 与 `buildingServiceFlags`。
 */
export function recomputeNearbyMallMask(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): NearbyMallSummary {
  const { nodeCount } = ensureRoadGraphFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const flagBuf = new Uint16Array(index.count);
  state.nearbyMallMask.fill(0);
  const mallSeeds =
    nodeCount === 0
      ? []
      : collectActiveMallSeeds(state, index, getCachedRoadTileGraphLookup(state));
  const coveredResidentialCount = markCoveredHouses(state, index, mallSeeds, flagBuf, config);
  applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG.NEARBY_MALL, flagBuf);
  const summary = { activeMallCount: mallSeeds.length, coveredResidentialCount };
  state.nearbyMallDirty = false;
  SUMMARY_CACHE.set(state, summary);
  return summary;
}

/** 仅在路网或建筑标脏时重算就近商场覆盖掩码，稳态直接返回缓存汇总（O(1)）。 */
export function ensureNearbyMallFresh(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): NearbyMallSummary {
  const cached = SUMMARY_CACHE.get(state);
  if (cached && !state.nearbyMallDirty && !state.roadGraphDirty) return cached;
  return recomputeNearbyMallMask(state, config);
}
