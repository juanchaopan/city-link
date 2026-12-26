/** 从模拟状态拼出绘制和界面用的只读快照；列表只在内容变化后重建。 */

import type { SyncConstruction, SyncFacilityObject } from '@city-link/protocol';
import {
  analyzeParkClusters,
  analyzeWasteClusters,
  type BalanceConfig,
  type CityPopulationSummary,
  type CitySatisfactionBreakdown,
  type CitySimState,
  type CityWasteStatus,
  computeCityPopulationSummary,
  computeCitySatisfactionBreakdown,
  computeWasteStatus,
  decodeObjectStatus,
  decodeRoadGrade,
  ensureEnvDynamicFresh,
  ensureServiceCoverageFresh,
  ensureUtilitiesFresh,
  getDisconnectedFacilityIds,
  getFacilitySpec,
  getPublicServiceBudgetGroup,
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  type IntersectionKind,
  isIntersectionConversion,
  listTilesOfIntersectionWork,
  normalizePublicServiceSubtype,
  type ParkClusterInfo,
  type ParkVariant,
  type SatisfactionTier,
  type ServiceCoverageSummary,
  SIM_MAP_SIZE,
  type SimTerrainView,
  tileXOf,
  tileYOf,
  type WasteSiteVariant,
} from '@city-link/sim';
import type { ActiveDataViewState } from './build-catalog';
import { buildDetailedBuildingItems, type ReadonlyBuildingRenderItem } from './city-sim-helpers';
import type {
  BudgetEmojiTriggerEvent,
  CompletionFlashItem,
  ReadonlyConstructionProgress,
  ReadonlyFacilityRenderItem,
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
  ReadonlyRoadRenderSnapshot,
} from './city-sim-types';
import { reuseIfUnchanged } from './reuse-lists';
import {
  buildTransportLists,
  createTransportRenderView,
  type TransportLists,
} from './transport-view';

/** 一处正在淡出的金色闪光。 */
export interface ActiveFlashEntry {
  readonly objectId: number;
  readonly tiles: readonly number[];
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}

/** 重建列表时记下的各项版本，任何一项变了就要重建。 */
type StaticListVersions = Readonly<
  Record<
    | 'listVersion'
    | 'buildingsVersion'
    | 'buildingStatusVersion'
    | 'buildingMetaVersion'
    | 'facilitiesVersion'
    | 'railsVersion'
    | 'transitLinesVersion'
    | 'zoneVersion'
    | 'roadCount'
    | 'intersectionCount'
    | 'level',
    number
  >
>;

/** 内容变化后才重建的列表和汇总。 */
export interface CachedStaticRenderLists {
  readonly versions: StaticListVersions;
  readonly roadsBase: readonly ReadonlyRoadRenderItem[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
  readonly facilitiesBase: readonly ReadonlyFacilityRenderItem[];
  readonly buildings: readonly ReadonlyBuildingRenderItem[];
  readonly transport: TransportLists;
  readonly populationSummary: CityPopulationSummary;
  readonly averageSatisfactionTier: SatisfactionTier;
  readonly disconnectedFacilityIds: readonly number[];
  readonly serviceCoverageSummary: ServiceCoverageSummary;
  readonly wasteStatus: CityWasteStatus;
  readonly satisfactionBreakdown: CitySatisfactionBreakdown;
  readonly parkClusters: readonly ParkClusterInfo[];
}

/** 拼快照要读的会话数据，以及快照自己的缓存。 */
export interface SnapshotSource {
  readonly terrain: SimTerrainView;
  readonly config: BalanceConfig;
  readonly flashes: ActiveFlashEntry[];
  readonly starFlashes: ActiveFlashEntry[];
  readonly budgetEmojiEvents: BudgetEmojiTriggerEvent[];
  dataView: ActiveDataViewState;
  state: CitySimState;
  version: number;
  listVersion: number;
  zoneVersion: number;
  lastHourlyPopulation: number;
  populationDelta1h: number;
  cachedStatic: CachedStaticRenderLists | null;
  cachedSnapshot: ReadonlyRoadRenderSnapshot | null;
  cachedSnapshotVersion: number;
  cachedSnapshotSimNowMs: number;
}

/** 换路口的工程在哪个路口施工。 */
function locateConversion(
  state: CitySimState,
  c: SyncConstruction,
): Pick<ReadonlyConstructionProgress, 'junctionTile'> {
  if (!isIntersectionConversion(c)) return {};
  const [junctionTile] = listTilesOfIntersectionWork(state.intersectionWorks, c.id);
  return junctionTile === undefined ? {} : { junctionTile };
}

function buildConstructionProgress(
  state: CitySimState,
  c: SyncConstruction,
  simNowMs: number,
): ReadonlyConstructionProgress {
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const elapsedMs = Math.max(0, simNowMs - c.startedAt);
  return {
    constructionId: c.id,
    objectId: c.objectId,
    kind: c.kind,
    fromLevel: c.fromLevel,
    toLevel: c.toLevel,
    startedAt: c.startedAt,
    finishAt: c.finishAt,
    undoUntil: c.undoUntil,
    paid: c.paid,
    progress: Math.min(1, elapsedMs / totalMs),
    remainingMs: Math.max(0, c.finishAt - simNowMs),
    ...locateConversion(state, c),
  };
}

function buildRoadItemsBase(state: CitySimState): ReadonlyRoadRenderItem[] {
  const { roads } = state;
  const items: ReadonlyRoadRenderItem[] = [];
  for (let slot = 0; slot < roads.count; slot += 1) {
    const tileView = getRoadSegmentTiles(state, slot);
    items.push({
      id: roads.id[slot] ?? 0,
      grade: decodeRoadGrade(roads.grade[slot] ?? 0),
      elevated: (roads.elevated[slot] ?? 0) !== 0,
      status: decodeObjectStatus(roads.status[slot] ?? 1),
      tiles: Array.from(tileView),
      length: roads.length[slot] ?? tileView.length,
    });
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

/** 按路口归好它的全部格子，每个路口内按编号升序。 */
function groupIntersectionTiles({
  count,
  tileToSlot,
}: CitySimState['intersections']): readonly (readonly number[])[] {
  const groups = Array.from({ length: count }, (): number[] => []);
  for (const [tile, slot] of tileToSlot) groups[slot]?.push(tile);
  for (const tiles of groups) tiles.sort((a, b) => a - b);
  return groups;
}

function buildIntersectionItems(state: CitySimState): ReadonlyIntersectionRenderItem[] {
  const { intersections } = state;
  const items = groupIntersectionTiles(intersections).map(
    (tiles, slot): ReadonlyIntersectionRenderItem => {
      const tileIndex = intersections.tileIndex[slot] ?? 0;
      const kind: IntersectionKind =
        (intersections.kind[slot] ?? 0) === INTERSECTION_KIND_CODE.ROUNDABOUT
          ? 'roundabout'
          : 'signal';
      return {
        id: intersections.id[slot] ?? 0,
        tileIndex,
        tiles,
        x: tileXOf(tileIndex, SIM_MAP_SIZE),
        y: tileYOf(tileIndex, SIM_MAP_SIZE),
        kind,
        userOverride: (intersections.userOverride[slot] ?? 0) !== 0,
        legCount: intersections.legCount[slot] ?? 0,
        capacityPcu: intersections.capacityPcu[slot] ?? 0,
      };
    },
  );
  return items.sort((a, b) => a.tileIndex - b.tileIndex);
}

interface FacilityExtrasContext {
  readonly disconnectedSet: ReadonlySet<number>;
  readonly parkByFac: ReadonlyMap<number, ParkVariant>;
  readonly wasteByFac: ReadonlyMap<number, WasteSiteVariant>;
}

function mapVariantsByFacility<T>(
  clusters: readonly { readonly facilityIds: readonly number[]; readonly variant: T }[],
): Map<number, T> {
  return new Map(
    clusters.flatMap(({ facilityIds, variant }) =>
      facilityIds.map((id): [number, T] => [id, variant]),
    ),
  );
}

function resolveServiceExtras(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
): Pick<ReadonlyFacilityRenderItem, 'budgetTier' | 'coverageRadius'> {
  if (fac.kind !== 'public_service') return {};
  const key = normalizePublicServiceSubtype(fac.subtype);
  const coverageRadius = getFacilitySpec(fac.kind, fac.subtype, fac.level, config)?.coverageRadius;
  return {
    ...(key ? { budgetTier: state.budgetByService[getPublicServiceBudgetGroup(key)] } : {}),
    ...(coverageRadius !== undefined ? { coverageRadius } : {}),
  };
}

function buildFacilityItem(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
  ctx: FacilityExtrasContext,
): ReadonlyFacilityRenderItem {
  const parkVariant = fac.kind === 'park' ? ctx.parkByFac.get(fac.id) : undefined;
  const wasteVariant = fac.kind === 'waste_site' ? ctx.wasteByFac.get(fac.id) : undefined;
  return {
    id: fac.id,
    kind: fac.kind,
    subtype: fac.subtype,
    level: fac.level,
    anchorX: fac.anchorX,
    anchorY: fac.anchorY,
    width: fac.width,
    depth: fac.depth,
    status: fac.status,
    connectedToRoad: !ctx.disconnectedSet.has(fac.id),
    ...(parkVariant ? { parkVariant } : {}),
    ...(wasteVariant ? { wasteVariant } : {}),
    ...resolveServiceExtras(state, fac, config),
  };
}

function buildFacilityItemsBase(
  state: CitySimState,
  config: BalanceConfig,
  disconnectedIds: readonly number[],
  parkClusters: readonly ParkClusterInfo[],
): ReadonlyFacilityRenderItem[] {
  const ctx: FacilityExtrasContext = {
    disconnectedSet: new Set(disconnectedIds),
    parkByFac: mapVariantsByFacility(parkClusters),
    wasteByFac: mapVariantsByFacility(analyzeWasteClusters(state, config)),
  };
  return [...state.facilities.values()]
    .map((fac) => buildFacilityItem(state, fac, config, ctx))
    .sort((a, b) => a.id - b.id);
}

function readStaticListVersions(src: SnapshotSource): StaticListVersions {
  const st = src.state;
  return {
    listVersion: src.listVersion,
    buildingsVersion: st.buildingsVersion,
    buildingStatusVersion: st.buildingStatusVersion,
    buildingMetaVersion: st.buildingMetaVersion,
    facilitiesVersion: st.facilitiesVersion,
    railsVersion: st.railsVersion,
    transitLinesVersion: st.transitLinesVersion,
    zoneVersion: src.zoneVersion,
    roadCount: st.roads.count,
    intersectionCount: st.intersections.count,
    level: st.level,
  };
}

function areVersionsEqual(a: StaticListVersions, b: StaticListVersions): boolean {
  return (Object.keys(a) as (keyof StaticListVersions)[]).every((key) => a[key] === b[key]);
}

function hasDirtyDerivedFields(st: CitySimState): boolean {
  return (
    st.serviceCoverageDirty ||
    st.utilitiesDirty ||
    st.envTerrainDirty ||
    st.envDynamicDirty ||
    st.roadGraphDirty
  );
}

function syncDerivedListsIfDirty(
  st: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): ServiceCoverageSummary {
  const serviceCoverageSummary = ensureServiceCoverageFresh(st, config);
  if (st.utilitiesDirty || st.roadGraphDirty) ensureUtilitiesFresh(st, config);
  if (st.envTerrainDirty || st.envDynamicDirty || st.roadGraphDirty) {
    ensureEnvDynamicFresh(st, terrain, config);
  }
  return serviceCoverageSummary;
}

/** 重建路网相关的列表；楼和设施每小时都在变，路没变时这几份沿用上一次的。 */
function buildNetworkLists(
  st: CitySimState,
  previous: CachedStaticRenderLists | null,
): Pick<CachedStaticRenderLists, 'roadsBase' | 'intersections' | 'transport'> {
  const roadsBase = reuseIfUnchanged(previous?.roadsBase, buildRoadItemsBase(st));
  const transport = buildTransportLists(st, roadsBase);
  return {
    roadsBase,
    intersections: reuseIfUnchanged(previous?.intersections, buildIntersectionItems(st)),
    transport: {
      ...transport,
      transitLines: reuseIfUnchanged(previous?.transport.transitLines, transport.transitLines),
    },
  };
}

function getCachedStaticLists(src: SnapshotSource): CachedStaticRenderLists {
  const { state: st, config, cachedStatic } = src;
  if (
    !hasDirtyDerivedFields(st) &&
    cachedStatic &&
    areVersionsEqual(cachedStatic.versions, readStaticListVersions(src))
  ) {
    return cachedStatic;
  }
  const serviceCoverageSummary = syncDerivedListsIfDirty(st, src.terrain, config);
  const parkClusters = analyzeParkClusters(st, src.terrain, config);
  const disconnectedFacilityIds = getDisconnectedFacilityIds(st, config);
  const satisfactionBreakdown = computeCitySatisfactionBreakdown(st, config);
  const summary = computeCityPopulationSummary(st, st.level, config, src.lastHourlyPopulation);
  const built: CachedStaticRenderLists = {
    versions: readStaticListVersions(src),
    ...buildNetworkLists(st, cachedStatic),
    facilitiesBase: buildFacilityItemsBase(st, config, disconnectedFacilityIds, parkClusters),
    buildings: buildDetailedBuildingItems(st, config),
    populationSummary: { ...summary, populationDelta1h: src.populationDelta1h },
    averageSatisfactionTier: satisfactionBreakdown.tier,
    disconnectedFacilityIds,
    serviceCoverageSummary,
    wasteStatus: computeWasteStatus(st, config),
    satisfactionBreakdown,
    parkClusters,
  };
  src.cachedStatic = built;
  return built;
}

function attachConstructionsToItems<T extends { readonly id: number }>(
  items: readonly T[],
  byObjectId: Map<number, ReadonlyConstructionProgress>,
): readonly (T & { readonly construction?: ReadonlyConstructionProgress })[] {
  if (byObjectId.size === 0 || items.length === 0) return items;
  let out: (T & { readonly construction?: ReadonlyConstructionProgress })[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    const construction = byObjectId.get(item.id);
    if (!construction) continue;
    out ??= items.slice();
    out[i] = { ...item, construction };
  }
  return out ?? items;
}

function buildFlashItems(
  flashes: readonly ActiveFlashEntry[],
  simNowMs: number,
): CompletionFlashItem[] {
  return flashes
    .filter(({ expiresAtMs }) => expiresAtMs > simNowMs)
    .map((flash) => {
      const total = Math.max(1, flash.expiresAtMs - flash.startedAtMs);
      const intensity = Math.max(0, Math.min(1, (flash.expiresAtMs - simNowMs) / total));
      return { ...flash, intensity };
    });
}

function collectSnapshotConstructions(
  state: CitySimState,
  simNowMs: number,
): {
  readonly constructions: ReadonlyConstructionProgress[];
  readonly byObjectId: Map<number, ReadonlyConstructionProgress>;
} {
  const constructions: ReadonlyConstructionProgress[] = [];
  const byObjectId = new Map<number, ReadonlyConstructionProgress>();
  for (const c of state.constructions.values()) {
    const item = buildConstructionProgress(state, c, simNowMs);
    constructions.push(item);
    byObjectId.set(c.objectId, item);
  }
  constructions.sort((a, b) => a.constructionId - b.constructionId);
  return { constructions, byObjectId };
}

function buildSnapshotMetaFields(state: CitySimState, simNowMs: number) {
  return {
    money: state.money,
    level: state.level,
    xp: state.xp,
    xpTotal: state.xpTotal,
    bankruptSince: state.bankruptSince,
    bankruptDeadline: state.bankruptDeadline,
    bankruptOnlineLeftSec: state.bankruptOnlineLeftSec,
    simTime: state.simTime,
    simNowMs,
  };
}

/** 取当前快照；版本和时刻都没变时返回上次的同一个对象。 */
export function buildRenderSnapshot(
  src: SnapshotSource,
  simNowMs: number,
): ReadonlyRoadRenderSnapshot {
  const { state } = src;
  if (
    src.cachedSnapshot &&
    src.cachedSnapshotVersion === src.version &&
    src.cachedSnapshotSimNowMs === simNowMs &&
    !hasDirtyDerivedFields(state)
  ) {
    return src.cachedSnapshot;
  }

  const { constructions, byObjectId } = collectSnapshotConstructions(state, simNowMs);
  const lists = getCachedStaticLists(src);
  const db = state.demandBars;
  const snapshot: ReadonlyRoadRenderSnapshot = {
    version: src.version,
    listVersion: lists.versions.listVersion,
    ...buildSnapshotMetaFields(state, simNowMs),
    roads: attachConstructionsToItems(lists.roadsBase, byObjectId),
    intersections: lists.intersections,
    facilities: attachConstructionsToItems(lists.facilitiesBase, byObjectId),
    buildings: lists.buildings,
    transport: createTransportRenderView(state, src.config, lists.transport),
    constructions,
    clearedForestBits: state.clearedForestBits,
    clearedForestTiles: state.clearedForestTiles,
    completionFlashes: buildFlashItems(src.flashes, simNowMs),
    starUpgradeFlashes: buildFlashItems(src.starFlashes, simNowMs),
    zoneGrid: state.zoneGrid,
    densityGrid: state.densityGrid,
    zoneVersion: src.zoneVersion,
    demandBars: [db[0], db[1], db[2], db[3]],
    populationSummary: lists.populationSummary,
    populationDelta1h: src.populationDelta1h,
    averageSatisfactionTier: lists.averageSatisfactionTier,
    taxByClass: { ...state.taxByClass },
    budgetByService: { ...state.budgetByService },
    dataView: { ...src.dataView },
    disconnectedFacilityIds: lists.disconnectedFacilityIds,
    budgetEmojiEvents: src.budgetEmojiEvents.filter(({ expiresAtMs }) => expiresAtMs > simNowMs),
    serviceCoverageSummary: lists.serviceCoverageSummary,
    wasteStatus: lists.wasteStatus,
    satisfactionBreakdown: lists.satisfactionBreakdown,
    parkClusters: lists.parkClusters,
    envScoreGrid: state.envScoreGrid,
    envPollutionGrid: state.envPollutionGrid,
    envNoiseGrid: state.envNoiseGrid,
    envExhaustGrid: state.envExhaustGrid,
  };

  src.cachedSnapshot = snapshot;
  src.cachedSnapshotVersion = src.version;
  src.cachedSnapshotSimNowMs = simNowMs;
  return snapshot;
}
