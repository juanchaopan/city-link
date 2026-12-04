import {
  buildFallbackCityName,
  REQUIRED_PRIVACY_VERSION,
  validateCityName,
  type ActiveCityBootstrap,
  type CityCreateResult,
  type EndedCitySummary,
  type NameStatus,
  type SessionResumeResult,
} from '@city-link/protocol';
import type { IdentityService, PlayerDoc } from '../../identity';
import type { OpsService } from '../../ops';
import { AppError, makeOrderedPairId, type IdGenerator } from '../../shared';
import type { NeighborCityInfo, WorldService } from '../../world';
import type { CityDoc, CityRepository } from '../repository/city-repository';
import { buildActiveCityBootstrap, buildCreateCityTxInput } from './city-bootstrap';

export interface CreateCityInput {
  player: PlayerDoc;
  openid: string;
  slotId: string;
  name: string;
}

export interface ResumeSessionInput {
  player: PlayerDoc;
  cityId: string;
  sessionId?: string;
  forceTakeover: boolean;
}

export type EnterCityOutcome =
  | { kind: 'none' }
  | { kind: 'active_city'; sessionId: string; city: ActiveCityBootstrap }
  | { kind: 'city_ended'; endedCity: EndedCitySummary };

export interface CityServiceDependencies {
  repository: CityRepository;
  identity: IdentityService;
  world: WorldService;
  ops: OpsService;
  generateId: IdGenerator;
  now: () => number;
}

export interface CityService {
  createCity(input: CreateCityInput): Promise<CityCreateResult>;
  enterCityBootstrap(player: PlayerDoc): Promise<EnterCityOutcome>;
  resumeSession(input: ResumeSessionInput): Promise<SessionResumeResult>;
  markEndedCitiesSeen(playerId: string): Promise<void>;
  runCityMoveIn(cityId: string): Promise<void>;
  getNeighborCitySummaries(
    cityIds: readonly string[],
  ): Promise<ReadonlyMap<string, NeighborCityInfo>>;
  findLatestHistoryCityName(playerId: string): Promise<string | null>;
}

function assertPlayerEligible(player: PlayerDoc): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (player.privacy_version !== REQUIRED_PRIVACY_VERSION) {
    throw new AppError('BAD_REQUEST', '请先同意隐私保护指引');
  }
}

function toEndedCitySummary(city: CityDoc): EndedCitySummary {
  return {
    cityId: city.id,
    name: city.name,
    endReason: city.end_reason ?? 'ended',
    endedAt: city.ended_at ?? city.last_sync_at,
  };
}

async function loadBootstrapForCity(
  repository: CityRepository,
  world: WorldService,
  city: CityDoc,
): Promise<ActiveCityBootstrap> {
  const [slotCtx, pendingCredits] = await Promise.all([
    world.getSlotContext(city.slot_id),
    repository.listPendingCredits(city.id, city.credits_applied),
  ]);
  if (!slotCtx) {
    throw new Error(`城市 ${city.id} 绑定的位置 ${city.slot_id} 不存在`);
  }
  return buildActiveCityBootstrap(city, slotCtx, pendingCredits);
}

async function issueSessionAndLoadBootstrap(
  deps: CityServiceDependencies,
  city: CityDoc,
): Promise<{ nowMs: number; sessionId: string; city: ActiveCityBootstrap }> {
  const nowMs = deps.now();
  const sessionId = deps.generateId();
  await deps.repository.updateCitySession(city.id, sessionId, nowMs);
  const refreshed: CityDoc = { ...city, session_id: sessionId, session_at: nowMs };
  const bootstrap = await loadBootstrapForCity(deps.repository, deps.world, refreshed);
  return { nowMs, sessionId, city: bootstrap };
}

async function ensureMoveInEnqueuedIfFresh(ops: OpsService, city: CityDoc): Promise<void> {
  if (city.sync_seq !== 0) return;
  try {
    await ops.enqueueJob('city_move_in', city.id, { cityId: city.id });
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'city_move_in_compensate_failed',
        cityId: city.id,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

async function enterExistingPlayerCity(
  deps: CityServiceDependencies,
  player: PlayerDoc,
): Promise<CityCreateResult> {
  if (!player.city_id) {
    throw new AppError('SYNC_CONFLICT', '城市状态已变化，请重试');
  }
  const existing = await deps.repository.findCityById(player.city_id);
  if (!existing) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (existing.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  await ensureMoveInEnqueuedIfFresh(deps.ops, existing);
  const issued = await issueSessionAndLoadBootstrap(deps, existing);

  return {
    serverTime: issued.nowMs,
    sessionId: issued.sessionId,
    alreadyCreated: true,
    usedDefaultName: existing.name_status === 'default',
    city: issued.city,
  };
}

async function moderateCityName(
  identity: IdentityService,
  player: PlayerDoc,
  openid: string,
  normalizedName: string,
): Promise<{ finalName: string; nameStatus: NameStatus; usedDefaultName: boolean }> {
  const outcome = await identity.checkText(openid, normalizedName);
  if (outcome === 'reject') {
    throw new AppError('NAME_REJECTED', '换一个名字');
  }
  if (outcome === 'unavailable') {
    const approvedNickname = player.name_status === 'approved' ? player.nickname : null;
    return {
      finalName: buildFallbackCityName({ playerId: player.id, approvedNickname }),
      nameStatus: 'default',
      usedDefaultName: true,
    };
  }
  return { finalName: normalizedName, nameStatus: 'approved', usedDefaultName: false };
}

async function handleCreateCityTxFailure(
  deps: CityServiceDependencies,
  playerId: string,
  offerId: string,
  reason: 'PLAYER_ALREADY_HAS_CITY' | 'SLOT_TAKEN',
): Promise<CityCreateResult> {
  if (reason === 'PLAYER_ALREADY_HAS_CITY') {
    const reloaded = await deps.identity.findPlayerById(playerId);
    if (!reloaded) throw new AppError('NOT_FOUND', '玩家档案不存在');
    return enterExistingPlayerCity(deps, reloaded);
  }
  await deps.world.invalidateSlotOffer(offerId);
  await deps.world.allocateReplacementSlot(playerId);
  throw new AppError('SLOT_TAKEN', '原来的位置被占了，换成了下一个空位');
}

async function finalizeCreatedCity(
  deps: CityServiceDependencies,
  params: { regionId: string; slotId: string; playerId: string; cityId: string; nowMs: number },
): Promise<void> {
  await deps.ops.enqueueJob('city_move_in', params.cityId, { cityId: params.cityId });
  await deps.repository.markHistoryCitiesEndSeen(params.playerId, params.nowMs);

  const post = await deps.world.onCityCreated({
    regionId: params.regionId,
    slotId: params.slotId,
    playerId: params.playerId,
  });
  if (post.pregenerateRegionId) {
    await deps.ops.enqueueJob('open_region', post.pregenerateRegionId, {
      regionId: post.pregenerateRegionId,
    });
  }
  if (post.prepareCountrySeq !== null) {
    const countryKey = `c_${String(post.prepareCountrySeq)}`;
    await deps.ops.enqueueJob('prepare_country', countryKey, {
      countrySeq: post.prepareCountrySeq,
    });
  }
}

async function executeCreateCity(
  deps: CityServiceDependencies,
  { player, openid, slotId, name }: CreateCityInput,
): Promise<CityCreateResult> {
  assertPlayerEligible(player);

  const validation = validateCityName(name);
  if (!validation.ok) {
    throw new AppError('BAD_REQUEST', '城市名称格式不合法');
  }
  if (player.city_id !== null) {
    return enterExistingPlayerCity(deps, player);
  }
  if (await deps.ops.isNewPlayerPaused()) {
    throw new AppError('NEW_PLAYER_PAUSED', '新玩家暂缓进入');
  }

  const offerId = await deps.world.assertClaimableSlotOffer(player.id, slotId);
  const slotCtx = await deps.world.getSlotContext(slotId);
  if (!slotCtx) {
    throw new AppError('NOT_FOUND', '目标位置不存在');
  }
  if (!slotCtx.slot.terrain_ready || !slotCtx.slot.terrain_file_id) {
    throw new AppError('WORLD_PREPARING', '新地区正在规划中，请稍后重试');
  }

  const moderated = await moderateCityName(deps.identity, player, openid, validation.normalized);
  const nowMs = deps.now();
  const sessionId = deps.generateId();
  const txInput = buildCreateCityTxInput({
    player,
    slotCtx,
    finalName: moderated.finalName,
    nameStatus: moderated.nameStatus,
    sessionId,
    nowMs,
  });

  const txResult = await deps.repository.createCityTransaction(txInput);
  if (!txResult.ok) {
    return handleCreateCityTxFailure(deps, player.id, offerId, txResult.reason);
  }

  await finalizeCreatedCity(deps, {
    regionId: slotCtx.region.id,
    slotId: slotCtx.slot.id,
    playerId: player.id,
    cityId: txInput.city.id,
    nowMs,
  });
  const bootstrap = buildActiveCityBootstrap(txInput.city, slotCtx, [txInput.openingCredit]);
  return {
    serverTime: nowMs,
    sessionId,
    alreadyCreated: false,
    usedDefaultName: moderated.usedDefaultName,
    city: bootstrap,
  };
}

async function findUnseenHistoryCity(
  repository: CityRepository,
  playerId: string,
): Promise<CityDoc | null> {
  const cities = await repository.listCitiesByPlayer(playerId);
  const latestHistory = cities
    .filter((city) => city.status === 'history')
    .sort((a, b) => (b.ended_at ?? b.created_at) - (a.ended_at ?? a.created_at))[0];
  if (latestHistory?.end_seen_at === null) {
    return latestHistory;
  }
  return null;
}

async function executeEnterCityBootstrap(
  deps: CityServiceDependencies,
  player: PlayerDoc,
): Promise<EnterCityOutcome> {
  if (player.city_id) {
    const city = await deps.repository.findCityById(player.city_id);
    if (city) {
      if (city.status !== 'active') {
        return { kind: 'city_ended', endedCity: toEndedCitySummary(city) };
      }
      await ensureMoveInEnqueuedIfFresh(deps.ops, city);
      const issued = await issueSessionAndLoadBootstrap(deps, city);
      return { kind: 'active_city', sessionId: issued.sessionId, city: issued.city };
    }
  }

  const unseenHistory = await findUnseenHistoryCity(deps.repository, player.id);
  if (unseenHistory) {
    return { kind: 'city_ended', endedCity: toEndedCitySummary(unseenHistory) };
  }
  return { kind: 'none' };
}

async function executeResumeSession(
  deps: CityServiceDependencies,
  { player, cityId, sessionId, forceTakeover }: ResumeSessionInput,
): Promise<SessionResumeResult> {
  assertPlayerEligible(player);

  const city = await deps.repository.findCityById(cityId);
  if (city?.player_id !== player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (city.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  if (!forceTakeover) {
    if (!sessionId || city.session_id !== sessionId) {
      throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
    }
    const nowMs = deps.now();
    await deps.repository.updateCitySessionAt(city.id, nowMs);
    return { serverTime: nowMs, sessionId: city.session_id };
  }

  const issued = await issueSessionAndLoadBootstrap(deps, city);
  return { serverTime: issued.nowMs, sessionId: issued.sessionId, city: issued.city };
}

async function executeCityMoveIn(deps: CityServiceDependencies, cityId: string): Promise<void> {
  const city = await deps.repository.findCityById(cityId);
  if (city?.status !== 'active') return;

  const [adjacentSlots, owner] = await Promise.all([
    deps.world.getAdjacentSlots(city.slot_id),
    deps.identity.findPlayerById(city.player_id),
  ]);
  const nowMs = deps.now();

  for (const neighborSlot of adjacentSlots) {
    const pairId = makeOrderedPairId(city.slot_id, neighborSlot.id);
    await deps.repository.backfillBorderPairCity(pairId, city.slot_id, city.id);

    if (!neighborSlot.city_id) continue;
    const neighborCity = await deps.repository.findCityById(neighborSlot.city_id);
    if (neighborCity?.status !== 'active') continue;

    await deps.repository.deliverMoveInMailIdempotent(
      {
        id: `move_in_${city.id}_${neighborCity.id}`,
        player_id: neighborCity.player_id,
        city_id: neighborCity.id,
        category: 'notice',
        kind: 'neighbor_moved_in',
        payload: {
          cityId: city.id,
          cityName: city.name,
          slotId: city.slot_id,
          protectedUntil: city.protected_until,
        },
        created_at: nowMs,
        read_at: null,
        resolved_at: null,
        expires_at: null,
      },
      neighborCity.id,
    );
  }

  await deps.repository.upsertCitySnapshot({
    id: city.id,
    city_id: city.id,
    region_id: city.region_id,
    sync_seq: city.sync_seq,
    trunk_lines: [],
    name: city.name,
    level: city.level,
    avatar_id: owner?.avatar_id ?? 1,
    protected_until: city.protected_until,
    created_at: city.created_at,
  });
}

/** 城市模块服务：7 文档开新城事务、登录城市启动、双设备会话核验与接管、入住异步任务。 */
export function createCityService(deps: CityServiceDependencies): CityService {
  return {
    createCity: (input) => executeCreateCity(deps, input),
    enterCityBootstrap: (player) => executeEnterCityBootstrap(deps, player),
    resumeSession: (input) => executeResumeSession(deps, input),
    markEndedCitiesSeen: (playerId) =>
      deps.repository.markHistoryCitiesEndSeen(playerId, deps.now()),
    runCityMoveIn: (cityId) => executeCityMoveIn(deps, cityId),

    async getNeighborCitySummaries(cityIds) {
      if (cityIds.length === 0) return new Map();
      const cities = await deps.repository.findCitiesByIds(cityIds);
      const uniquePlayerIds = Array.from(new Set(cities.map((c) => c.player_id)));
      const players = await Promise.all(
        uniquePlayerIds.map((playerId) => deps.identity.findPlayerById(playerId)),
      );
      const playerMap = new Map<string, PlayerDoc>();
      for (const player of players) {
        if (player) playerMap.set(player.id, player);
      }

      const result = new Map<string, NeighborCityInfo>();
      for (const city of cities) {
        const player = playerMap.get(city.player_id);
        result.set(city.id, {
          name: city.name,
          avatarId: player?.avatar_id ?? 1,
        });
      }
      return result;
    },

    async findLatestHistoryCityName(playerId) {
      const cities = await deps.repository.listCitiesByPlayer(playerId);
      const latest = cities
        .filter((c) => c.status !== 'active')
        .sort((a, b) => (b.ended_at ?? b.created_at) - (a.ended_at ?? a.created_at))[0];
      if (!latest || latest.name_status === 'default') return null;
      return latest.name;
    },
  };
}
