import type { CityService } from './modules/city';
import type { IdentityService } from './modules/identity';
import type {
  DailyCostMonitorCursor,
  DailyHumanCostMetrics,
  OverdueRegionRef,
} from './modules/ops';
import type { WorldService } from './modules/world';

const COST_SCAN_PAGE_SIZE = 1_000;
const COST_STEP_CITY_BATCH = 100;
const MAX_SCAN_PAGES = 100;

async function collectAllPages<T extends { id: string }>(
  fetchPage: (afterId?: string) => Promise<T[]>,
): Promise<T[]> {
  const all: T[] = [];
  let afterId: string | undefined;
  for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
    const batch = await fetchPage(afterId);
    if (batch.length === 0) break;
    for (const item of batch) all.push(item);
    afterId = batch[batch.length - 1]?.id;
    if (batch.length < COST_SCAN_PAGE_SIZE) break;
  }
  return all;
}

function collectCityLookupSets(params: {
  onlineHumans: readonly { city_id: string | null }[];
  syncAudits: readonly { city_id: string }[];
  humanActiveCityIds: ReadonlySet<string>;
}): {
  unknownAuditCityIds: Set<string>;
  knownActiveRegionCityIds: Set<string>;
  allCityIds: string[];
} {
  const unknownAuditCityIds = new Set<string>();
  const knownActiveRegionCityIds = new Set<string>();
  for (const player of params.onlineHumans) {
    if (player.city_id) knownActiveRegionCityIds.add(player.city_id);
  }
  for (const audit of params.syncAudits) {
    if (params.humanActiveCityIds.has(audit.city_id)) {
      knownActiveRegionCityIds.add(audit.city_id);
    } else {
      unknownAuditCityIds.add(audit.city_id);
    }
  }
  const merged = new Set<string>([...knownActiveRegionCityIds, ...unknownAuditCityIds]);
  return {
    unknownAuditCityIds,
    knownActiveRegionCityIds,
    allCityIds: Array.from(merged),
  };
}

async function resolveExtraHumanCityIds(
  identity: IdentityService,
  unknownAuditCityIds: ReadonlySet<string>,
  cityById: ReadonlyMap<string, { id: string; player_id: string; region_id: string }>,
): Promise<Set<string>> {
  const extraHumanCityIds = new Set<string>();
  if (unknownAuditCityIds.size === 0) return extraHumanCityIds;

  const unknownCities: { id: string; player_id: string; region_id: string }[] = [];
  const playerIdSet = new Set<string>();
  for (const cityId of unknownAuditCityIds) {
    const city = cityById.get(cityId);
    if (!city) continue;
    unknownCities.push(city);
    playerIdSet.add(city.player_id);
  }
  if (playerIdSet.size === 0) return extraHumanCityIds;

  const players = await identity.findPlayersByIds(Array.from(playerIdSet));
  const humanPlayerIds = new Set(players.filter((p) => p.kind === 'human').map((p) => p.id));
  for (const city of unknownCities) {
    if (humanPlayerIds.has(city.player_id)) extraHumanCityIds.add(city.id);
  }
  return extraHumanCityIds;
}

function aggregateHumanSyncAndRegions(params: {
  syncAudits: readonly { city_id: string; checks: number }[];
  humanActiveCityIds: ReadonlySet<string>;
  extraHumanCityIds: ReadonlySet<string>;
  knownActiveRegionCityIds: ReadonlySet<string>;
  cityById: ReadonlyMap<string, { region_id: string }>;
}): { humanSyncCount: number; activeRegions: number } {
  let humanSyncCount = 0;
  for (const audit of params.syncAudits) {
    if (
      !params.humanActiveCityIds.has(audit.city_id) &&
      !params.extraHumanCityIds.has(audit.city_id)
    ) {
      continue;
    }
    humanSyncCount += Math.max(0, Math.trunc(audit.checks));
  }
  const activeRegionIds = new Set<string>();
  for (const cityId of params.knownActiveRegionCityIds) {
    const city = params.cityById.get(cityId);
    if (city) activeRegionIds.add(city.region_id);
  }
  for (const cityId of params.extraHumanCityIds) {
    const city = params.cityById.get(cityId);
    if (city) activeRegionIds.add(city.region_id);
  }
  return { humanSyncCount, activeRegions: activeRegionIds.size };
}

/** 聚合指定北京时间自然日的真实人类玩家指标（严格排除 kind === 'bot'，全部分页批量查询）。 */
export async function collectDailyHumanCostMetrics(
  deps: { identity: IdentityService; city: CityService },
  input: { dayStartMs: number; dayEndMs: number },
): Promise<DailyHumanCostMetrics> {
  const [onlineHumans, activeCityHumans, syncAudits] = await Promise.all([
    collectAllPages((afterId) =>
      deps.identity.listHumanPlayersOnlineInRange({
        startMs: input.dayStartMs,
        endMs: input.dayEndMs,
        limit: COST_SCAN_PAGE_SIZE,
        afterId,
      }),
    ),
    collectAllPages((afterId) =>
      deps.identity.listHumanPlayersWithActiveCity(COST_SCAN_PAGE_SIZE, afterId),
    ),
    collectAllPages((afterId) =>
      deps.city.listSyncAuditsInTimeRange({
        startMs: input.dayStartMs,
        endMs: input.dayEndMs,
        limit: COST_SCAN_PAGE_SIZE,
        afterId,
      }),
    ),
  ]);

  const humanActiveCityIds = new Set(
    activeCityHumans.map((p) => p.city_id).filter((id): id is string => id !== null),
  );
  const { unknownAuditCityIds, knownActiveRegionCityIds, allCityIds } = collectCityLookupSets({
    onlineHumans,
    syncAudits,
    humanActiveCityIds,
  });
  const cities = allCityIds.length > 0 ? await deps.city.findCitiesByIds(allCityIds) : [];
  const cityById = new Map(cities.map((c) => [c.id, c]));
  const extraHumanCityIds = await resolveExtraHumanCityIds(
    deps.identity,
    unknownAuditCityIds,
    cityById,
  );
  const { humanSyncCount, activeRegions } = aggregateHumanSyncAndRegions({
    syncAudits,
    humanActiveCityIds,
    extraHumanCityIds,
    knownActiveRegionCityIds,
    cityById,
  });

  return {
    humanDau: onlineHumans.length,
    humanActiveCities: humanActiveCityIds.size,
    humanSyncCount,
    activeRegions,
  };
}

export interface StepDailyHumanCostMetricsInput {
  cursor: DailyCostMonitorCursor;
  dayStartMs: number;
  dayEndMs: number;
  budgetDeadlineMs: number;
  now: () => number;
}

export type StepDailyHumanCostMetricsOutcome =
  | { completed: true; metrics: DailyHumanCostMetrics; nextCursor: DailyCostMonitorCursor }
  | { completed: false; nextCursor: DailyCostMonitorCursor };

function buildCostCursorSnapshot(
  state: DailyCostMonitorCursor,
  regionIds: ReadonlySet<string>,
): DailyCostMonitorCursor {
  return {
    beijingDate: state.beijingDate,
    stage: state.stage,
    ...(state.afterId ? { afterId: state.afterId } : {}),
    humanDau: state.humanDau,
    humanActiveCities: state.humanActiveCities,
    humanSyncCount: state.humanSyncCount,
    activeRegionIds: Array.from(regionIds),
  };
}

async function stepOnlineHumansCostStage(
  deps: { identity: IdentityService; city: CityService },
  input: StepDailyHumanCostMetricsInput,
  state: DailyCostMonitorCursor,
  regionIds: Set<string>,
): Promise<boolean> {
  while (input.now() < input.budgetDeadlineMs) {
    const batch = await deps.identity.listHumanPlayersOnlineInRange({
      startMs: input.dayStartMs,
      endMs: input.dayEndMs,
      limit: COST_STEP_CITY_BATCH,
      afterId: state.afterId,
    });
    if (batch.length === 0) {
      state.stage = 'active_cities';
      state.afterId = undefined;
      return true;
    }
    state.humanDau += batch.length;
    const cityIds = Array.from(
      new Set(batch.map((p) => p.city_id).filter((id): id is string => id !== null)),
    );
    if (cityIds.length > 0) {
      const cities = await deps.city.findCitiesByIds(cityIds);
      for (const city of cities) regionIds.add(city.region_id);
    }
    state.afterId = batch[batch.length - 1]?.id;
    if (batch.length < COST_STEP_CITY_BATCH) {
      state.stage = 'active_cities';
      state.afterId = undefined;
      return true;
    }
  }
  return false;
}

async function stepActiveCitiesCostStage(
  deps: { identity: IdentityService },
  input: StepDailyHumanCostMetricsInput,
  state: DailyCostMonitorCursor,
): Promise<boolean> {
  while (input.now() < input.budgetDeadlineMs) {
    const batch = await deps.identity.listHumanPlayersWithActiveCity(
      COST_SCAN_PAGE_SIZE,
      state.afterId,
    );
    if (batch.length === 0) {
      state.stage = 'sync_audits';
      state.afterId = undefined;
      return true;
    }
    for (const player of batch) {
      if (player.city_id !== null) state.humanActiveCities += 1;
    }
    state.afterId = batch[batch.length - 1]?.id;
    if (batch.length < COST_SCAN_PAGE_SIZE) {
      state.stage = 'sync_audits';
      state.afterId = undefined;
      return true;
    }
  }
  return false;
}

async function stepSyncAuditsCostStage(
  deps: { identity: IdentityService; city: CityService },
  input: StepDailyHumanCostMetricsInput,
  state: DailyCostMonitorCursor,
  regionIds: Set<string>,
): Promise<boolean> {
  while (input.now() < input.budgetDeadlineMs) {
    const batch = await deps.city.listSyncAuditsInTimeRange({
      startMs: input.dayStartMs,
      endMs: input.dayEndMs,
      limit: COST_STEP_CITY_BATCH,
      afterId: state.afterId,
    });
    if (batch.length === 0) {
      state.stage = 'evaluate';
      state.afterId = undefined;
      return true;
    }
    const cityIds = Array.from(new Set(batch.map((a) => a.city_id)));
    const cities = cityIds.length > 0 ? await deps.city.findCitiesByIds(cityIds) : [];
    const cityById = new Map(cities.map((c) => [c.id, c]));
    const playerIds = Array.from(new Set(cities.map((c) => c.player_id)));
    const players = playerIds.length > 0 ? await deps.identity.findPlayersByIds(playerIds) : [];
    const humanPlayerIds = new Set(players.filter((p) => p.kind === 'human').map((p) => p.id));
    for (const audit of batch) {
      const city = cityById.get(audit.city_id);
      if (!city || !humanPlayerIds.has(city.player_id)) continue;
      state.humanSyncCount += Math.max(0, Math.trunc(audit.checks));
      regionIds.add(city.region_id);
    }
    state.afterId = batch[batch.length - 1]?.id;
    if (batch.length < COST_STEP_CITY_BATCH) {
      state.stage = 'evaluate';
      state.afterId = undefined;
      return true;
    }
  }
  return false;
}

/** 分段可重入收集指定北京时间自然日的真实人类玩家指标：受 `budgetDeadlineMs` 约束，按批暂停并保留游标。 */
export async function stepDailyHumanCostMetrics(
  deps: { identity: IdentityService; city: CityService },
  input: StepDailyHumanCostMetricsInput,
): Promise<StepDailyHumanCostMetricsOutcome> {
  const state: DailyCostMonitorCursor = { ...input.cursor };
  const regionIds = new Set<string>(input.cursor.activeRegionIds);

  if (state.stage === 'online_humans') {
    if (!(await stepOnlineHumansCostStage(deps, input, state, regionIds))) {
      return { completed: false, nextCursor: buildCostCursorSnapshot(state, regionIds) };
    }
  }
  if (state.stage === 'active_cities') {
    if (!(await stepActiveCitiesCostStage(deps, input, state))) {
      return { completed: false, nextCursor: buildCostCursorSnapshot(state, regionIds) };
    }
  }
  if (state.stage === 'sync_audits') {
    if (!(await stepSyncAuditsCostStage(deps, input, state, regionIds))) {
      return { completed: false, nextCursor: buildCostCursorSnapshot(state, regionIds) };
    }
  }

  const nextCursor = buildCostCursorSnapshot(state, regionIds);
  return {
    completed: true,
    nextCursor,
    metrics: {
      humanDau: state.humanDau,
      humanActiveCities: state.humanActiveCities,
      humanSyncCount: state.humanSyncCount,
      activeRegions: regionIds.size,
    },
  };
}

/** 查询存在 8 小时内在线城市的逾期未结算开放地区（最多 2 次批量查询）。 */
export async function collectOverdueRegionsForAlert(
  deps: { world: WorldService; city: CityService },
  input: { cutoffMs: number; nowMs: number; limit: number },
): Promise<OverdueRegionRef[]> {
  const overdueRegions = await deps.world.listDueSettlementRegions(input.cutoffMs, input.limit);
  if (overdueRegions.length === 0) return [];
  const onlineRegionIds = new Set(
    await deps.city.listOnlineRegionIds(
      overdueRegions.map((r) => r.id),
      input.nowMs,
    ),
  );
  return overdueRegions
    .filter((region) => onlineRegionIds.has(region.id))
    .map((region) => ({ regionId: region.id, nextSettleAt: region.next_settle_at }));
}
