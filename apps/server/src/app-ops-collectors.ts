import type { CityService } from './modules/city';
import type { IdentityService } from './modules/identity';
import type { DailyHumanCostMetrics, OverdueRegionRef } from './modules/ops';
import type { WorldService } from './modules/world';

const COST_SCAN_PAGE_SIZE = 1_000;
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

async function resolveExtraHumanCityIds(
  deps: { identity: IdentityService; city: CityService },
  unknownCityIds: readonly string[],
): Promise<{ humanCityIds: Set<string>; regionIds: Set<string> }> {
  const humanCityIds = new Set<string>();
  const regionIds = new Set<string>();
  if (unknownCityIds.length === 0) return { humanCityIds, regionIds };

  const cities = await deps.city.findCitiesByIds(unknownCityIds);
  const playerIds = Array.from(new Set(cities.map((c) => c.player_id)));
  const players = playerIds.length > 0 ? await deps.identity.findPlayersByIds(playerIds) : [];
  const humanPlayerIds = new Set(players.filter((p) => p.kind === 'human').map((p) => p.id));

  for (const city of cities) {
    if (humanPlayerIds.has(city.player_id)) {
      humanCityIds.add(city.id);
      regionIds.add(city.region_id);
    }
  }
  return { humanCityIds, regionIds };
}

function tallyHumanAuditsAndCityIds(params: {
  onlineHumans: readonly { id: string; city_id: string | null }[];
  syncAudits: readonly { id: string; city_id: string; checks: number }[];
  humanActiveCityIds: ReadonlySet<string>;
  extraHumanCityIds: ReadonlySet<string>;
}): { humanSyncCount: number; activeRegionCityIds: Set<string> } {
  let humanSyncCount = 0;
  const activeRegionCityIds = new Set<string>();
  for (const player of params.onlineHumans) {
    if (player.city_id) activeRegionCityIds.add(player.city_id);
  }
  for (const audit of params.syncAudits) {
    const isActiveHuman = params.humanActiveCityIds.has(audit.city_id);
    if (!isActiveHuman && !params.extraHumanCityIds.has(audit.city_id)) continue;
    humanSyncCount += Math.max(0, Math.trunc(audit.checks));
    if (isActiveHuman) activeRegionCityIds.add(audit.city_id);
  }
  return { humanSyncCount, activeRegionCityIds };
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
  const unknownAuditCityIds = Array.from(
    new Set(syncAudits.map((a) => a.city_id).filter((cityId) => !humanActiveCityIds.has(cityId))),
  );
  const extraHuman = await resolveExtraHumanCityIds(deps, unknownAuditCityIds);
  const tallied = tallyHumanAuditsAndCityIds({
    onlineHumans,
    syncAudits,
    humanActiveCityIds,
    extraHumanCityIds: extraHuman.humanCityIds,
  });

  const activeRegionIds = new Set<string>(extraHuman.regionIds);
  if (tallied.activeRegionCityIds.size > 0) {
    const cities = await deps.city.findCitiesByIds(Array.from(tallied.activeRegionCityIds));
    for (const city of cities) activeRegionIds.add(city.region_id);
  }

  return {
    humanDau: onlineHumans.length,
    humanActiveCities: humanActiveCityIds.size,
    humanSyncCount: tallied.humanSyncCount,
    activeRegions: activeRegionIds.size,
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
