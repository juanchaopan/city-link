/** 需求条和长楼共用的派生缓存：可种的空农田、贴路的格子、候选格和全城岗位合计。 */

import type { BalanceConfig } from './config/types';
import type { CitySimState, RoadGraph } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import type { BrushZoneType } from './zone-actions';

/** 四类分区的处理顺序，也是 `state.demandBars` 的下标顺序。 */
export const ZONE_ORDER: readonly BrushZoneType[] = [
  'residential',
  'commercial',
  'industrial',
  'agricultural',
];

/** 普通道路的路面：每格的道路等级、所属路段，以及是不是斜着走的路。 */
export interface NormalRoadSurfaceInfo {
  readonly gradeMask: Uint8Array;
  readonly segIdGrid: Uint32Array;
  readonly diagMask: Uint8Array;
}

/** 能盖楼的空分区格和它的选址分。 */
export interface ScoredCandidateTile {
  readonly tileIndex: number;
  readonly score: number;
}

/** 全城岗位和商场容量的合计，以及算它时各项数据的版本；版本都没变时直接用。 */
export interface CachedEmployerDemandTotals {
  readonly buildingsVersion: number;
  readonly statusVersion: number;
  readonly metaVersion: number;
  readonly config: BalanceConfig;
  readonly totalJobs: number;
  readonly mallCapacity: number;
  readonly nonOfficeJobs: number;
  readonly officeJobs: number;
}

/** 一座城的派生缓存；`…Valid` 为 false 的项要重算，换了地形的也要重算。 */
export interface GrowthDerivedCache {
  agriCountValid: boolean;
  agriCountTerrain: SimTerrainView | null;
  openBuildableAgriCount: number;
  roadInfoGraph: RoadGraph | null;
  roadInfo: NormalRoadSurfaceInfo | null;
  candidatesValid: boolean;
  candidatesTerrain: SimTerrainView | null;
  candidatesByZone: Record<BrushZoneType, ScoredCandidateTile[]> | null;
  empDemandTotals: CachedEmployerDemandTotals | null;
}

const GROWTH_CACHE = new WeakMap<CitySimState, GrowthDerivedCache>();

/** 取这座城的缓存；分区或占地变过的，先把空农田和候选格标成要重算。 */
export function syncGrowthDerivedCache(state: CitySimState): GrowthDerivedCache {
  let cache = GROWTH_CACHE.get(state);
  if (!cache) {
    cache = {
      agriCountValid: false,
      agriCountTerrain: null,
      openBuildableAgriCount: 0,
      roadInfoGraph: null,
      roadInfo: null,
      candidatesValid: false,
      candidatesTerrain: null,
      candidatesByZone: null,
      empDemandTotals: null,
    };
    GROWTH_CACHE.set(state, cache);
  }
  if (state.zoneCandidatesDirty) {
    cache.agriCountValid = false;
    cache.candidatesValid = false;
    state.zoneCandidatesDirty = false;
  }
  return cache;
}
