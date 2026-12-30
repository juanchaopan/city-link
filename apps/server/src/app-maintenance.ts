import type { BorderPairDoc, CityDoc, CityService } from './modules/city';
import type { IdentityService, PlayerDoc } from './modules/identity';
import type {
  DailyMaintenanceCursor,
  DailyMaintenanceInput,
  DailyMaintenanceOutcome,
  DailyMaintenancePhase,
  DailyMaintenanceSubStage,
  OpsService,
} from './modules/ops';
import { DAY_MS } from './modules/shared';
import type { TradeService } from './modules/trade';
import type { SlotDoc, WorldService } from './modules/world';

const INACTIVE_CITY_DAYS = 30;
const EXPIRED_HISTORY_DAYS = 180;
const CREDIT_RETENTION_DAYS = 7;
const PLAYER_SCAN_BATCH = 50;
const RECORD_DELETE_BATCH = 100;
const RECONCILE_SCAN_BATCH = 50;

export interface DailyMaintenanceOrchestratorDeps {
  identity: IdentityService;
  city: CityService;
  world: WorldService;
  trade: TradeService;
  ops: OpsService;
  now: () => number;
}

const PHASE_ORDER: readonly DailyMaintenancePhase[] = [
  'inactive_cities',
  'expired_history',
  'expired_records',
  'foreign_market',
  'cleanup',
  'reconcile',
];

function paused(cursor: DailyMaintenanceCursor): DailyMaintenanceOutcome {
  return { completed: false, nextCursor: cursor };
}

function withAfterId(
  base: DailyMaintenanceCursor,
  afterId: string | undefined,
): DailyMaintenanceCursor {
  return afterId ? { ...base, afterId } : base;
}

async function runInactiveCitiesPhase(
  deps: DailyMaintenanceOrchestratorDeps,
  input: DailyMaintenanceInput,
  initialAfterId?: string,
): Promise<DailyMaintenanceOutcome | null> {
  const cutoff = input.nowMs - INACTIVE_CITY_DAYS * DAY_MS;
  let afterId = initialAfterId;

  while (deps.now() < input.budgetDeadlineMs) {
    const players = await deps.identity.listInactivePlayers({
      lastOnlineAtLte: cutoff,
      requireActiveCity: true,
      limit: PLAYER_SCAN_BATCH,
      afterId,
    });
    if (players.length === 0) return null;

    for (const player of players) {
      if (deps.now() >= input.budgetDeadlineMs) {
        return paused(withAfterId({ phase: 'inactive_cities' }, afterId));
      }
      if (player.city_id) {
        await deps.city.beginCityEnd(player.city_id, 'inactive');
        await deps.ops.enqueueCityEndJob(player.city_id, 'inactive');
      }
      afterId = player.id;
    }
    if (players.length < PLAYER_SCAN_BATCH) return null;
  }
  return paused(withAfterId({ phase: 'inactive_cities' }, afterId));
}

async function purgeHistoryCitiesOfPlayer(
  deps: DailyMaintenanceOrchestratorDeps,
  playerId: string,
  budgetDeadlineMs: number,
): Promise<boolean> {
  const cities = await deps.city.listCitiesByPlayer(playerId);
  for (const city of cities) {
    if (city.status !== 'history') continue;
    if (deps.now() >= budgetDeadlineMs) return false;
    await deps.city.purgeHistoryCityWithFiles(city);
  }
  return true;
}

async function runExpiredHistoryPhase(
  deps: DailyMaintenanceOrchestratorDeps,
  input: DailyMaintenanceInput,
  initialAfterId?: string,
): Promise<DailyMaintenanceOutcome | null> {
  const cutoff = input.nowMs - EXPIRED_HISTORY_DAYS * DAY_MS;
  let afterId = initialAfterId;

  while (deps.now() < input.budgetDeadlineMs) {
    const players = await deps.identity.listInactivePlayers({
      lastOnlineAtLte: cutoff,
      requireActiveCity: false,
      limit: PLAYER_SCAN_BATCH,
      afterId,
    });
    if (players.length === 0) return null;

    for (const player of players) {
      const done = await purgeHistoryCitiesOfPlayer(deps, player.id, input.budgetDeadlineMs);
      if (!done) {
        return paused(withAfterId({ phase: 'expired_history' }, afterId));
      }
      afterId = player.id;
    }
    if (players.length < PLAYER_SCAN_BATCH) return null;
  }
  return paused(withAfterId({ phase: 'expired_history' }, afterId));
}

async function drainBatchLoop(
  deps: Pick<DailyMaintenanceOrchestratorDeps, 'now'>,
  budgetDeadlineMs: number,
  step: () => Promise<{ count: number; hasMore: boolean }>,
): Promise<boolean> {
  while (deps.now() < budgetDeadlineMs) {
    const res = await step();
    if (!res.hasMore || res.count === 0) return true;
  }
  return false;
}

async function runExpiredCreditsSubStage(
  deps: DailyMaintenanceOrchestratorDeps,
  input: DailyMaintenanceInput,
  initialAfterId?: string,
): Promise<DailyMaintenanceOutcome | null> {
  const cutoff = input.nowMs - CREDIT_RETENTION_DAYS * DAY_MS;
  let afterId = initialAfterId;

  while (deps.now() < input.budgetDeadlineMs) {
    const batch = await deps.trade.listOldCreditsBatch(cutoff, RECORD_DELETE_BATCH, afterId);
    if (batch.length === 0) return null;

    const cities = await deps.city.findCitiesByIds(
      Array.from(new Set(batch.map((c) => c.city_id))),
    );
    const cityById = new Map<string, CityDoc>(cities.map((c) => [c.id, c]));

    const deletableIds = batch
      .filter((credit) => {
        const city = cityById.get(credit.city_id);
        return city?.status !== 'active' || credit.seq <= city.credits_applied;
      })
      .map((credit) => credit.id);
    if (deletableIds.length > 0) {
      await deps.trade.deleteCreditsByIds(deletableIds);
    }

    afterId = batch[batch.length - 1]?.id ?? afterId;
    if (batch.length < RECORD_DELETE_BATCH) return null;
  }
  return paused(withAfterId({ phase: 'expired_records', subStage: 'credit' }, afterId));
}

interface DrainSubStageSpec {
  subStage: DailyMaintenanceSubStage;
  run: (
    deps: DailyMaintenanceOrchestratorDeps,
    nowMs: number,
  ) => Promise<{ count: number; hasMore: boolean }>;
}

const EXPIRED_RECORD_DRAIN_STAGES: readonly DrainSubStageSpec[] = [
  {
    subStage: 'mail',
    run: async (deps, nowMs) => {
      const r = await deps.ops.deleteExpiredMailsBatch(nowMs, RECORD_DELETE_BATCH);
      return { count: r.deleted, hasMore: r.hasMore };
    },
  },
  {
    subStage: 'slot_offer',
    run: async (deps, nowMs) => {
      const r = await deps.world.deleteExpiredSlotOffers(nowMs, RECORD_DELETE_BATCH);
      return { count: r.deleted, hasMore: r.hasMore };
    },
  },
  {
    subStage: 'slot_hold',
    run: async (deps, nowMs) => {
      const r = await deps.world.clearExpiredSlotHolds(nowMs, RECORD_DELETE_BATCH);
      return { count: r.cleared, hasMore: r.hasMore };
    },
  },
];

async function runExpiredRecordsPhase(
  deps: DailyMaintenanceOrchestratorDeps,
  input: DailyMaintenanceInput,
  cursor?: DailyMaintenanceCursor,
): Promise<DailyMaintenanceOutcome | null> {
  const subOrder: readonly DailyMaintenanceSubStage[] = [
    'mail',
    'slot_offer',
    'slot_hold',
    'credit',
  ];
  const startSub = cursor?.subStage ? subOrder.indexOf(cursor.subStage) : 0;

  for (let idx = Math.max(0, startSub); idx < EXPIRED_RECORD_DRAIN_STAGES.length; idx += 1) {
    const spec = EXPIRED_RECORD_DRAIN_STAGES[idx];
    if (!spec) continue;
    const done = await drainBatchLoop(deps, input.budgetDeadlineMs, () =>
      spec.run(deps, input.nowMs),
    );
    if (!done) return paused({ phase: 'expired_records', subStage: spec.subStage });
  }
  return runExpiredCreditsSubStage(
    deps,
    input,
    cursor?.subStage === 'credit' ? cursor.afterId : undefined,
  );
}

async function reconcileSingleOccupiedSlot(
  deps: DailyMaintenanceOrchestratorDeps,
  slot: SlotDoc,
  cityId: string,
  cityById: ReadonlyMap<string, CityDoc>,
  playerById: ReadonlyMap<string, PlayerDoc>,
): Promise<void> {
  const city = cityById.get(cityId);
  if (city?.status !== 'active' || city.slot_id !== slot.id) {
    await deps.world.reconcileSlotState({ slotId: slot.id, expectedCityId: cityId, release: true });
    return;
  }
  if (slot.free) {
    await deps.world.reconcileSlotState({
      slotId: slot.id,
      expectedCityId: cityId,
      release: false,
    });
  }
  const owner = playerById.get(city.player_id);
  if (owner?.status === 'active' && owner.city_id !== city.id) {
    await deps.identity.reconcilePlayerCityId(owner.id, owner.city_id, city.id);
  }
}

async function runReconcileSlotsSubStage(
  deps: DailyMaintenanceOrchestratorDeps,
  budgetDeadlineMs: number,
  initialAfterId?: string,
): Promise<DailyMaintenanceOutcome | null> {
  let afterId = initialAfterId;
  while (deps.now() < budgetDeadlineMs) {
    const slots = await deps.world.listOccupiedSlotsPaginated(RECONCILE_SCAN_BATCH, afterId);
    if (slots.length === 0) return null;

    const cityIds = slots.map((s) => s.city_id).filter((id): id is string => id !== null);
    const cities = await deps.city.findCitiesByIds(cityIds);
    const cityById = new Map<string, CityDoc>(cities.map((c) => [c.id, c]));
    const players = await deps.identity.findPlayersByIds(cities.map((c) => c.player_id));
    const playerById = new Map<string, PlayerDoc>(players.map((p) => [p.id, p]));

    for (const slot of slots) {
      if (deps.now() >= budgetDeadlineMs) {
        return paused(withAfterId({ phase: 'reconcile', subStage: 'slots' }, afterId));
      }
      if (slot.city_id !== null) {
        await reconcileSingleOccupiedSlot(deps, slot, slot.city_id, cityById, playerById);
      }
      afterId = slot.id;
    }
    if (slots.length < RECONCILE_SCAN_BATCH) return null;
  }
  return paused(withAfterId({ phase: 'reconcile', subStage: 'slots' }, afterId));
}

async function reconcileSinglePlayerCity(
  deps: DailyMaintenanceOrchestratorDeps,
  player: PlayerDoc,
  cityById: ReadonlyMap<string, CityDoc>,
  slotById: ReadonlyMap<string, SlotDoc>,
): Promise<void> {
  if (player.city_id === null) return;
  const city = cityById.get(player.city_id);
  const slot = city ? slotById.get(city.slot_id) : undefined;
  if (city?.status !== 'active' || slot?.city_id !== city.id) {
    await deps.identity.reconcilePlayerCityId(player.id, player.city_id, null);
  }
}

async function runReconcilePlayersSubStage(
  deps: DailyMaintenanceOrchestratorDeps,
  budgetDeadlineMs: number,
  initialAfterId?: string,
): Promise<DailyMaintenanceOutcome | null> {
  let afterId = initialAfterId;
  while (deps.now() < budgetDeadlineMs) {
    const players = await deps.identity.listPlayersWithCityId(RECONCILE_SCAN_BATCH, afterId);
    if (players.length === 0) return null;

    const cityIds = players.map((p) => p.city_id).filter((id): id is string => id !== null);
    const cities = await deps.city.findCitiesByIds(cityIds);
    const cityById = new Map<string, CityDoc>(cities.map((c) => [c.id, c]));
    const slots = await deps.world.findSlotsByIds(cities.map((c) => c.slot_id));
    const slotById = new Map<string, SlotDoc>(slots.map((s) => [s.id, s]));

    for (const player of players) {
      if (deps.now() >= budgetDeadlineMs) {
        return paused(withAfterId({ phase: 'reconcile', subStage: 'players' }, afterId));
      }
      await reconcileSinglePlayerCity(deps, player, cityById, slotById);
      afterId = player.id;
    }
    if (players.length < RECONCILE_SCAN_BATCH) return null;
  }
  return paused(withAfterId({ phase: 'reconcile', subStage: 'players' }, afterId));
}

async function reconcileSingleBorderPair(
  deps: DailyMaintenanceOrchestratorDeps,
  pair: BorderPairDoc,
  slotById: ReadonlyMap<string, SlotDoc>,
): Promise<void> {
  const expectedA = slotById.get(pair.slot_a)?.city_id ?? null;
  const expectedB = slotById.get(pair.slot_b)?.city_id ?? null;
  if (pair.city_a !== expectedA || pair.city_b !== expectedB) {
    await deps.city.reconcileBorderPairCities(pair.id, pair.version, expectedA, expectedB);
  }
}

async function runReconcileBorderPairsSubStage(
  deps: DailyMaintenanceOrchestratorDeps,
  budgetDeadlineMs: number,
  initialAfterId?: string,
): Promise<DailyMaintenanceOutcome | null> {
  let afterId = initialAfterId;
  while (deps.now() < budgetDeadlineMs) {
    const pairs = await deps.city.listBorderPairsPaginated(RECONCILE_SCAN_BATCH, afterId);
    if (pairs.length === 0) return null;

    const slots = await deps.world.findSlotsByIds(pairs.flatMap((p) => [p.slot_a, p.slot_b]));
    const slotById = new Map<string, SlotDoc>(slots.map((s) => [s.id, s]));

    for (const pair of pairs) {
      if (deps.now() >= budgetDeadlineMs) {
        return paused(withAfterId({ phase: 'reconcile', subStage: 'border_pairs' }, afterId));
      }
      await reconcileSingleBorderPair(deps, pair, slotById);
      afterId = pair.id;
    }
    if (pairs.length < RECONCILE_SCAN_BATCH) return null;
  }
  return paused(withAfterId({ phase: 'reconcile', subStage: 'border_pairs' }, afterId));
}

const RECONCILE_SUB_STAGES: readonly {
  subStage: DailyMaintenanceSubStage;
  run: (
    deps: DailyMaintenanceOrchestratorDeps,
    budgetDeadlineMs: number,
    afterId?: string,
  ) => Promise<DailyMaintenanceOutcome | null>;
}[] = [
  { subStage: 'slots', run: runReconcileSlotsSubStage },
  { subStage: 'players', run: runReconcilePlayersSubStage },
  { subStage: 'border_pairs', run: runReconcileBorderPairsSubStage },
];

async function runReconcilePhase(
  deps: DailyMaintenanceOrchestratorDeps,
  budgetDeadlineMs: number,
  cursor?: DailyMaintenanceCursor,
): Promise<DailyMaintenanceOutcome | null> {
  const startSub = cursor?.subStage
    ? RECONCILE_SUB_STAGES.findIndex((s) => s.subStage === cursor.subStage)
    : 0;

  for (let i = Math.max(0, startSub); i < RECONCILE_SUB_STAGES.length; i += 1) {
    const stage = RECONCILE_SUB_STAGES[i];
    if (!stage) continue;
    const afterId = cursor?.subStage === stage.subStage ? cursor.afterId : undefined;
    const res = await stage.run(deps, budgetDeadlineMs, afterId);
    if (res) return res;
  }
  return null;
}

async function runTradeMaintenanceStages(
  deps: DailyMaintenanceOrchestratorDeps,
  input: DailyMaintenanceInput,
  cursor?: DailyMaintenanceCursor,
): Promise<DailyMaintenanceOutcome | null> {
  const tradeCursor =
    cursor?.phase === 'cleanup'
      ? ({ phase: 'cleanup' } as const)
      : cursor?.phase === 'foreign_market'
        ? {
            phase: 'foreign_market' as const,
            ...(cursor.countrySeqAfter !== undefined
              ? { countrySeqAfter: cursor.countrySeqAfter }
              : {}),
          }
        : undefined;

  const outcome = await deps.trade.runDailyMaintenanceTrade({
    nowMs: input.nowMs,
    budgetDeadlineMs: input.budgetDeadlineMs,
    ...(tradeCursor ? { cursor: tradeCursor } : {}),
  });
  if (!outcome.completed && outcome.nextCursor) {
    return paused({
      phase: outcome.nextCursor.phase,
      ...(outcome.nextCursor.countrySeqAfter !== undefined
        ? { countrySeqAfter: outcome.nextCursor.countrySeqAfter }
        : {}),
    });
  }
  return null;
}

interface MaintenanceStageEntry {
  minPhase: DailyMaintenancePhase;
  maxPhase: DailyMaintenancePhase;
  run: (
    deps: DailyMaintenanceOrchestratorDeps,
    input: DailyMaintenanceInput,
    activeCursor: DailyMaintenanceCursor | undefined,
  ) => Promise<DailyMaintenanceOutcome | null>;
}

const MAINTENANCE_STAGE_TABLE: readonly MaintenanceStageEntry[] = [
  {
    minPhase: 'inactive_cities',
    maxPhase: 'inactive_cities',
    run: (deps, input, c) => runInactiveCitiesPhase(deps, input, c?.afterId),
  },
  {
    minPhase: 'expired_history',
    maxPhase: 'expired_history',
    run: (deps, input, c) => runExpiredHistoryPhase(deps, input, c?.afterId),
  },
  {
    minPhase: 'expired_records',
    maxPhase: 'expired_records',
    run: (deps, input, c) => runExpiredRecordsPhase(deps, input, c),
  },
  {
    minPhase: 'foreign_market',
    maxPhase: 'cleanup',
    run: (deps, input, c) => runTradeMaintenanceStages(deps, input, c),
  },
  {
    minPhase: 'reconcile',
    maxPhase: 'reconcile',
    run: (deps, input, c) => runReconcilePhase(deps, input.budgetDeadlineMs, c),
  },
];

/** 每日 04:00 维护全阶段分段编排：停城 → 清 180 天历史 → 清理过期记录 → 外国市场与结算清理 → 对账。 */
export async function runDailyMaintenanceJob(
  deps: DailyMaintenanceOrchestratorDeps,
  input: DailyMaintenanceInput,
): Promise<DailyMaintenanceOutcome> {
  const startPhase = input.cursor?.phase ?? 'inactive_cities';
  const startIdx = PHASE_ORDER.indexOf(startPhase);

  for (const stage of MAINTENANCE_STAGE_TABLE) {
    if (startIdx > PHASE_ORDER.indexOf(stage.maxPhase)) continue;
    const isResumingHere =
      startIdx >= PHASE_ORDER.indexOf(stage.minPhase) &&
      startIdx <= PHASE_ORDER.indexOf(stage.maxPhase);
    const res = await stage.run(deps, input, isResumingHere ? input.cursor : undefined);
    if (res) return res;
  }
  return { completed: true };
}
