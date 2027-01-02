import {
  buildFallbackCityName,
  buildViolatedCityDisplayName,
  REQUIRED_PRIVACY_VERSION,
  validateCityName,
  type ActiveCityBootstrap,
  type BorderCheckEdgeRequest,
  type BorderCheckEdgeResult,
  type BorderListRequest,
  type BorderListResult,
  type CityCreateResult,
  type CityDeleteHistoryResult,
  type CityListResult,
  type CityNeighborsRequest,
  type CityNeighborsResult,
  type CityRegisterVisitResult,
  type CityRenameResult,
  type CitySyncRequest,
  type CitySyncResult,
  type CityVisitRequest,
  type CityVisitResult,
  type EndedCitySummary,
  type LevelUpResult,
  type MaintenanceStatus,
  type NameStatus,
  type OfflineClaimSummary,
  type SessionResumeResult,
  type TaxByClass,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { IdentityService, PlayerDoc } from '../../identity';
import type {
  BorderDeadlinesTickInput,
  BorderDeadlinesTickOutcome,
  HourlyNotificationWork,
  OpsService,
} from '../../ops';
import { AppError, makeOrderedPairId, type IdGenerator } from '../../shared';
import type { TerrainService } from '../../terrain';
import { toPendingCredit, type TradeAdCityInfo, type TradeService } from '../../trade';
import type { InvitationDoc, NeighborCityInfo, SlotContext, WorldService } from '../../world';
import type {
  BorderPairDoc,
  CityDoc,
  CityRepository,
  CitySummaryDoc,
  ListSyncAuditsInTimeRangeInput,
  SyncAuditCostRef,
  VerifiedDataStorage,
} from '../repository/city-repository';
import { buildActiveCityBootstrap, buildCreateCityTxInput } from './city-bootstrap';
import {
  getSideDoc,
  otherSideOf,
  recomputePairNextDueAtForSide,
  requireOwnedActiveCity,
} from './city-border-helpers';
import { executeBorderCheckEdge, executeBorderList } from './city-border-query';
import {
  executeBumpPlayerMailVersion,
  executeGetPlayerMailVersion,
  executeLevelUp,
  type LevelUpInput,
} from './city-level';
import {
  buildEndedCitySummary,
  executeDeleteHistoryCity,
  executeListMyCities,
  executeRegisterCityVisit,
  executeRenameCity,
  purgeHistoryCityAndFiles,
} from './city-my-city';
import { executeGetCityNeighbors } from './city-neighbors';
import { buildInitialCitySnapshot } from './city-snapshot';
import { executeSyncCity } from './city-sync';
import { clearPendingFlagOnEndedCity, recoverPendingPostCommit } from './city-sync-postcommit';
import {
  executeBorderDeadlinesTick,
  executeCityEndJob,
  loadHourlyNotificationWorkFromCity,
  runCityEndFastPathBestEffort,
} from './city-tick';
import { executeVisitCity } from './city-visit';
import { SlotClimateCache, TerrainViewCache } from './terrain-cache';

export interface CreateCityInput {
  player: PlayerDoc;
  openid: string;
  slotId: string;
  name: string;
  inviteCode?: string;
}

export interface ResumeSessionInput {
  player: PlayerDoc;
  cityId: string;
  sessionId?: string;
  forceTakeover: boolean;
}

export interface SyncCityActionInput {
  player: PlayerDoc;
  request: CitySyncRequest;
  syncIntervalSec?: number;
  maintenance?: MaintenanceStatus;
}

export type EnterCityOutcome =
  | { kind: 'none' }
  | {
      kind: 'active_city';
      sessionId: string;
      city: ActiveCityBootstrap;
      verifiedTaxByClass?: TaxByClass;
      verifiedHoursMilli?: number;
      /** 最近一张还没收下的离线记录，没有就不带。 */
      offlineClaim?: OfflineClaimSummary;
    }
  | { kind: 'city_ended'; endedCity: EndedCitySummary };

export interface CityServiceDependencies {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  identity: IdentityService;
  world: WorldService;
  terrain: TerrainService;
  terrainCache?: TerrainViewCache;
  climateCache?: SlotClimateCache;
  ops: OpsService;
  trade: TradeService;
  generateId: IdGenerator;
  now: () => number;
  conflictRetryDelayMs?: number;
}

export interface CityService {
  createCity(input: CreateCityInput): Promise<CityCreateResult>;
  enterCityBootstrap(player: PlayerDoc): Promise<EnterCityOutcome>;
  resumeSession(input: ResumeSessionInput): Promise<SessionResumeResult>;
  syncCity(input: SyncCityActionInput): Promise<CitySyncResult>;
  getCityNeighbors(
    player: PlayerDoc,
    request: Pick<CityNeighborsRequest, 'cityId'>,
  ): Promise<CityNeighborsResult>;
  visitCity(
    player: Pick<PlayerDoc, 'id' | 'status' | 'city_id'>,
    request: Pick<CityVisitRequest, 'cityId' | 'mode'>,
  ): Promise<CityVisitResult>;
  findCityById(cityId: string): Promise<CityDoc | null>;
  listCitiesByRegion(regionId: string): Promise<CityDoc[]>;
  listCitiesByPlayerIds(playerIds: readonly string[]): Promise<CityDoc[]>;
  listBorderPorts(
    player: PlayerDoc,
    request: Pick<BorderListRequest, 'cityId'>,
  ): Promise<BorderListResult>;
  checkBorderEdge(
    player: PlayerDoc,
    request: Pick<BorderCheckEdgeRequest, 'cityId' | 'edge' | 'kind'>,
  ): Promise<BorderCheckEdgeResult>;
  runBorderDeadlinesTick(input: BorderDeadlinesTickInput): Promise<BorderDeadlinesTickOutcome>;
  runCityEnd(cityId: string, endReason: string, budgetDeadlineMs?: number): Promise<boolean>;
  runCityEndStep(cityId: string, budgetDeadlineMs?: number): Promise<boolean>;
  runCityEndFastPath(cityId: string, endReason: string): Promise<void>;
  prepareSlotActionForEndingCity(cityId: string): Promise<'active' | 'completed' | 'still_ending'>;
  listMyCities(player: PlayerDoc): Promise<CityListResult>;
  renameCity(input: {
    player: PlayerDoc;
    openid: string;
    cityId: string;
    name: string;
  }): Promise<CityRenameResult>;
  deleteHistoryCity(player: PlayerDoc, cityId: string): Promise<CityDeleteHistoryResult>;
  purgeHistoryCityWithFiles(
    city: Pick<CityDoc, 'id' | 'status' | 'visit_file' | 'save_file' | 'verified_file'>,
  ): Promise<boolean>;
  registerCityVisit(
    player: PlayerDoc,
    input: { cityId: string; visitFile: string; syncSeq: number },
  ): Promise<CityRegisterVisitResult>;
  updateCitySnapshotAvatar(cityId: string, avatarId: number): Promise<void>;
  listCitiesByPlayer(playerId: string): Promise<CityDoc[]>;
  listHistoryCitiesByPlayers(playerIds: readonly string[]): Promise<CityDoc[]>;
  findCitiesByIds(cityIds: readonly string[]): Promise<CityDoc[]>;
  listBorderPairsPaginated(limit: number, afterId?: string): Promise<BorderPairDoc[]>;
  reconcileBorderPairCities(
    pairId: string,
    expectedVersion: number,
    cityA: string | null,
    cityB: string | null,
  ): Promise<boolean>;
  loadHourlyNotificationWork(nowMs: number): Promise<HourlyNotificationWork>;
  assertCityOwnership(player: PlayerDoc, cityId: string): Promise<CityDoc>;
  beginCityEnd(cityId: string, reason: string): Promise<boolean>;
  markEndedCitiesSeen(playerId: string): Promise<void>;
  runCityMoveIn(cityId: string): Promise<void>;
  getNeighborCitySummaries(
    cityIds: readonly string[],
  ): Promise<ReadonlyMap<string, NeighborCityInfo>>;
  findLatestHistoryCityName(playerId: string): Promise<string | null>;
  levelUp(input: LevelUpInput): Promise<LevelUpResult>;
  bumpPlayerMailVersion(cityId: string | null): Promise<number>;
  getPlayerMailVersion(cityId: string | null): Promise<number>;
  listCitySummariesByRegion(regionId: string): Promise<CitySummaryDoc[]>;
  listBorderPairsByRegion(regionId: string): Promise<BorderPairDoc[]>;
  incrementCityTollPending(cityId: string, deltaAmount: number, gameDate: number): Promise<void>;
  countActiveCitiesWithForeignGateway(regionIds: readonly string[]): Promise<number>;
  listSyncAuditsInTimeRange(input: ListSyncAuditsInTimeRangeInput): Promise<SyncAuditCostRef[]>;
  listOnlineRegionIds(regionIds: readonly string[], nowMs: number): Promise<string[]>;
  getCityAdInfo(cityId: string): Promise<TradeAdCityInfo | null>;
  hasActiveConstruction(cityId: string, constructionId: number): Promise<boolean>;
}

function assertPlayerEligible(player: PlayerDoc): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (player.privacy_version !== REQUIRED_PRIVACY_VERSION) {
    throw new AppError('BAD_REQUEST', '请先同意隐私保护指引');
  }
}

async function loadBootstrapForCity(
  deps: Pick<CityServiceDependencies, 'world' | 'trade' | 'repository'>,
  city: CityDoc,
): Promise<ActiveCityBootstrap> {
  const [slotCtx, creditPage, inbox, summary] = await Promise.all([
    deps.world.getSlotContext(city.slot_id),
    deps.trade.listCredits(city.id, city.credits_applied),
    deps.repository.findCityInbox(city.id),
    city.population === undefined
      ? deps.repository.findCitySummary(city.id)
      : Promise.resolve(null),
  ]);
  if (!slotCtx) {
    throw new Error(`城市 ${city.id} 绑定的位置 ${city.slot_id} 不存在`);
  }
  return buildActiveCityBootstrap(city, slotCtx, creditPage.credits, {
    mailVersion: inbox?.mail_version ?? 0,
    portsVersion: inbox?.ports_version ?? 0,
    summaryPopulation: summary?.population,
  });
}

/** 取响应里要带回的离线记录；要在中断补做之后调用，不然记录可能还没有建好。 */
async function loadOpenOfflineClaimField(
  deps: Pick<CityServiceDependencies, 'trade'>,
  city: CityDoc,
): Promise<{ offlineClaim?: OfflineClaimSummary }> {
  const offlineClaim = await deps.trade.findOpenOfflineClaim(city.last_offline_claim_id);
  return offlineClaim ? { offlineClaim } : {};
}

type TakeoverCityOutcome =
  | { ok: true; nowMs: number; sessionId: string; city: CityDoc }
  | { ok: false; endedCity: CityDoc | null };

/**
 * 原子校验 status='active' 并写入新 session_id（彻底阻断旧设备再盖新章），
 * 若城市仍在用则基于写入后的最新 CityDoc 执行中断补做；若已结束则清理未完标记。
 */
async function takeoverAndRecoverActiveCity(
  deps: CityServiceDependencies,
  cityId: string,
): Promise<TakeoverCityOutcome> {
  const nowMs = deps.now();
  const sessionId = deps.generateId();
  const activeCity = await deps.repository.updateCitySessionIfActive(cityId, sessionId, nowMs);
  if (!activeCity) {
    const endedCity = await deps.repository.findCityById(cityId);
    if (endedCity) {
      await clearPendingFlagOnEndedCity(deps.repository, endedCity);
    }
    return { ok: false, endedCity };
  }
  const hadPending = await recoverPendingPostCommit(deps, activeCity);
  if (hadPending) {
    const latestCity = await deps.repository.findCityById(cityId);
    if (latestCity?.status !== 'active') {
      return { ok: false, endedCity: latestCity };
    }
    return { ok: true, nowMs, sessionId, city: latestCity };
  }
  return { ok: true, nowMs, sessionId, city: activeCity };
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
  const taken = await takeoverAndRecoverActiveCity(deps, player.city_id);
  if (!taken.ok) {
    if (!taken.endedCity) {
      throw new AppError('NOT_FOUND', '城市不存在');
    }
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  await ensureMoveInEnqueuedIfFresh(deps.ops, taken.city);
  const bootstrap = await loadBootstrapForCity(deps, taken.city);

  return {
    serverTime: taken.nowMs,
    sessionId: taken.sessionId,
    alreadyCreated: true,
    usedDefaultName: taken.city.name_status === 'default',
    city: bootstrap,
    playerCityCount: player.city_count,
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
  offerId: string | undefined,
  reason: 'PLAYER_ALREADY_HAS_CITY' | 'SLOT_TAKEN' | 'ACCOUNT_RESTRICTED',
): Promise<CityCreateResult> {
  if (reason === 'ACCOUNT_RESTRICTED') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (reason === 'PLAYER_ALREADY_HAS_CITY') {
    const reloaded = await deps.identity.findPlayerById(playerId);
    if (!reloaded) throw new AppError('NOT_FOUND', '玩家档案不存在');
    return enterExistingPlayerCity(deps, reloaded);
  }
  if (offerId) {
    await deps.world.invalidateSlotOffer(offerId);
  }
  await deps.world.allocateReplacementSlot(playerId);
  throw new AppError('SLOT_TAKEN', '原来的位置被占了，换成了下一个空位');
}

async function finalizeCreatedCity(
  deps: CityServiceDependencies,
  params: {
    regionId: string;
    slotId: string;
    playerId: string;
    city: CityDoc;
    avatarId: number;
    nowMs: number;
  },
): Promise<void> {
  await deps.repository.upsertCitySnapshotIfNewer(
    buildInitialCitySnapshot(params.city, params.avatarId),
  );
  await deps.ops.enqueueJob('city_move_in', params.city.id, { cityId: params.city.id });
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

async function loadReadySlotForCityCreate(world: WorldService, playerId: string, slotId: string) {
  const offerId = await world.assertClaimableSlotOffer(playerId, slotId);
  const slotCtx = await world.getSlotContext(slotId);
  if (!slotCtx) throw new AppError('NOT_FOUND', '目标位置不存在');
  if (!slotCtx.slot.terrain_ready || !slotCtx.slot.terrain_file_id) {
    throw new AppError('WORLD_PREPARING', '新地区正在规划中，请稍后重试');
  }
  return { offerId, slotCtx };
}

interface ModeratedCityName {
  finalName: string;
  nameStatus: NameStatus;
  usedDefaultName: boolean;
}

function buildCityCreateResponse(params: {
  nowMs: number;
  sessionId: string;
  usedDefaultName: boolean;
  slotCtx: SlotContext;
  txInput: ReturnType<typeof buildCreateCityTxInput>;
  playerCityCount: number;
  replacedTaken?: boolean;
}): CityCreateResult {
  const { nowMs, sessionId, usedDefaultName, slotCtx, txInput, playerCityCount, replacedTaken } =
    params;
  return {
    serverTime: nowMs,
    sessionId,
    alreadyCreated: false,
    usedDefaultName,
    city: buildActiveCityBootstrap(
      txInput.city,
      slotCtx,
      [toPendingCredit(txInput.openingCredit)],
      {
        mailVersion: txInput.cityInbox.mail_version,
        portsVersion: txInput.cityInbox.ports_version,
      },
    ),
    playerCityCount,
    ...(replacedTaken ? { replacedTaken: true } : {}),
  };
}

interface CommitNewCityBaseParams {
  player: PlayerDoc;
  slotCtx: SlotContext;
  moderated: ModeratedCityName;
  nowMs: number;
  offerIdForFailure?: string;
  allowedInviteHolderPlayerId?: string;
  replacedTaken?: boolean;
  inviteForFriendship?: InvitationDoc | null;
}

type CommitNewCityParams = CommitNewCityBaseParams & {
  returnNullOnSlotTaken?: boolean;
};

function commitNewCity(
  deps: CityServiceDependencies,
  params: CommitNewCityBaseParams & { returnNullOnSlotTaken: true },
): Promise<CityCreateResult | null>;
function commitNewCity(
  deps: CityServiceDependencies,
  params: CommitNewCityBaseParams & { returnNullOnSlotTaken?: false },
): Promise<CityCreateResult>;
async function commitNewCity(
  deps: CityServiceDependencies,
  params: CommitNewCityParams,
): Promise<CityCreateResult | null> {
  const { player, slotCtx, moderated, nowMs } = params;
  const nextPlayerCityCount = player.city_count + 1;
  const sessionId = deps.generateId();
  const txInput = buildCreateCityTxInput({
    player,
    slotCtx,
    finalName: moderated.finalName,
    nameStatus: moderated.nameStatus,
    sessionId,
    nowMs,
    ...(params.allowedInviteHolderPlayerId !== undefined
      ? { allowedInviteHolderPlayerId: params.allowedInviteHolderPlayerId }
      : {}),
  });
  const txResult = await deps.repository.createCityTransaction(txInput);
  if (!txResult.ok) {
    if (txResult.reason === 'SLOT_TAKEN' && params.returnNullOnSlotTaken) {
      return null;
    }
    return handleCreateCityTxFailure(deps, player.id, params.offerIdForFailure, txResult.reason);
  }

  const inviteConsumed = params.inviteForFriendship
    ? await deps.world.tryConsumeInvitation(params.inviteForFriendship.code, player.id, nowMs)
    : false;
  await finalizeCreatedCity(deps, {
    regionId: slotCtx.region.id,
    slotId: slotCtx.slot.id,
    playerId: player.id,
    city: txInput.city,
    avatarId: player.avatar_id,
    nowMs,
  });
  if (inviteConsumed && params.inviteForFriendship) {
    await deps.world.ensureAcceptedFriendshipFromInvite(
      params.inviteForFriendship.inviter_player_id,
      player.id,
    );
  }
  return buildCityCreateResponse({
    nowMs,
    sessionId,
    usedDefaultName: moderated.usedDefaultName,
    slotCtx,
    txInput,
    playerCityCount: nextPlayerCityCount,
    replacedTaken: params.replacedTaken,
  });
}

async function createCityOnInviteReplacementSlot(
  deps: CityServiceDependencies,
  params: {
    player: PlayerDoc;
    moderated: ModeratedCityName;
    inviteForFriendship: InvitationDoc | null;
    nowMs: number;
  },
): Promise<CityCreateResult> {
  const replacement = await deps.world.allocateReplacementSlot(params.player.id);
  if (!replacement) {
    throw new AppError('WORLD_PREPARING', '新地区正在规划中，请稍后重试');
  }
  const slotCtx = await deps.world.getSlotContext(replacement.slot.id);
  if (!slotCtx?.slot.terrain_ready || !slotCtx.slot.terrain_file_id) {
    throw new AppError('WORLD_PREPARING', '新地区正在规划中，请稍后重试');
  }
  return commitNewCity(deps, {
    player: params.player,
    slotCtx,
    moderated: params.moderated,
    nowMs: params.nowMs,
    offerIdForFailure: replacement.offer.id,
    replacedTaken: true,
    inviteForFriendship: params.inviteForFriendship,
  });
}

async function executeInviteTargetCityCreate(
  deps: CityServiceDependencies,
  params: {
    player: PlayerDoc;
    invitation: InvitationDoc;
    moderated: ModeratedCityName;
    nowMs: number;
  },
): Promise<CityCreateResult> {
  const { player, invitation, moderated, nowMs } = params;
  const slotCtx = await deps.world.getSlotContext(invitation.target_slot_id);
  if (slotCtx?.slot.terrain_ready && slotCtx.slot.terrain_file_id) {
    const committed = await commitNewCity(deps, {
      player,
      slotCtx,
      moderated,
      nowMs,
      allowedInviteHolderPlayerId: invitation.inviter_player_id,
      inviteForFriendship: invitation,
      returnNullOnSlotTaken: true,
    });
    if (committed) return committed;
  }
  return createCityOnInviteReplacementSlot(deps, {
    player,
    moderated,
    inviteForFriendship: invitation,
    nowMs,
  });
}

async function isInviteTargetSlotTaken(
  world: WorldService,
  invitation: InvitationDoc,
  nowMs: number,
): Promise<boolean> {
  const targetSlot = await world.findSlotById(invitation.target_slot_id);
  if (!targetSlot?.free || targetSlot.city_id !== null) return true;
  if (!targetSlot.terrain_ready || !targetSlot.terrain_file_id) return true;
  return (
    targetSlot.held_by !== null &&
    targetSlot.held_by !== invitation.inviter_player_id &&
    (targetSlot.held_until ?? 0) > nowMs
  );
}

interface ResolvedCreateInvite {
  invitation: InvitationDoc;
  valid: boolean;
}

async function resolveValidInvitationForCreate(
  deps: Pick<CityServiceDependencies, 'world' | 'identity'>,
  player: PlayerDoc,
  inviteCode: string | undefined,
  nowMs: number,
): Promise<ResolvedCreateInvite | null> {
  if (!inviteCode || player.city_count !== 0) return null;
  const invitation = await deps.world.findInvitationByCode(inviteCode);
  if (!invitation) return null;
  if (
    invitation.revoked ||
    invitation.expires_at <= nowMs ||
    invitation.used_by !== null ||
    invitation.inviter_player_id === player.id
  ) {
    return { invitation, valid: false };
  }
  const inviter = await deps.identity.findPlayerById(invitation.inviter_player_id);
  return { invitation, valid: inviter?.status === 'active' };
}

async function executeStandardCityCreate(
  deps: CityServiceDependencies,
  params: {
    player: PlayerDoc;
    openid: string;
    slotId: string;
    normalizedName: string;
    validInvite: InvitationDoc | null;
  },
): Promise<CityCreateResult> {
  const { player, openid, slotId, normalizedName, validInvite } = params;
  const { offerId, slotCtx } = await loadReadySlotForCityCreate(deps.world, player.id, slotId);
  const moderated = await moderateCityName(deps.identity, player, openid, normalizedName);
  const createNowMs = deps.now();
  const inviteForFriendship =
    validInvite && (await isInviteTargetSlotTaken(deps.world, validInvite, createNowMs))
      ? validInvite
      : null;
  return commitNewCity(deps, {
    player,
    slotCtx,
    moderated,
    nowMs: createNowMs,
    offerIdForFailure: offerId,
    inviteForFriendship,
  });
}

async function resolveActiveInviteForCreate(
  deps: Pick<CityServiceDependencies, 'ops' | 'world' | 'identity' | 'now'>,
  player: PlayerDoc,
  inviteCode: string | undefined,
): Promise<ResolvedCreateInvite | null> {
  if (!inviteCode || !(await deps.ops.isInviteEnabled())) return null;
  return resolveValidInvitationForCreate(deps, player, inviteCode, deps.now());
}

async function executeCreateCity(
  deps: CityServiceDependencies,
  { player, openid, slotId, name, inviteCode }: CreateCityInput,
): Promise<CityCreateResult> {
  assertPlayerEligible(player);

  const validation = validateCityName(name);
  if (!validation.ok) {
    throw new AppError('BAD_REQUEST', '城市名称格式不合法');
  }
  if (player.city_id !== null) {
    return enterExistingPlayerCity(deps, player);
  }
  if (player.city_count === 0 && (await deps.ops.isNewPlayerPaused())) {
    throw new AppError('NEW_PLAYER_PAUSED', '新玩家暂缓进入');
  }

  const resolvedInvite = await resolveActiveInviteForCreate(deps, player, inviteCode);
  if (resolvedInvite?.invitation.target_slot_id === slotId) {
    const moderated = await moderateCityName(deps.identity, player, openid, validation.normalized);
    if (resolvedInvite.valid) {
      return executeInviteTargetCityCreate(deps, {
        player,
        invitation: resolvedInvite.invitation,
        moderated,
        nowMs: deps.now(),
      });
    }
    return createCityOnInviteReplacementSlot(deps, {
      player,
      moderated,
      inviteForFriendship: null,
      nowMs: deps.now(),
    });
  }

  return executeStandardCityCreate(deps, {
    player,
    openid,
    slotId,
    normalizedName: validation.normalized,
    validInvite: resolvedInvite?.valid ? resolvedInvite.invitation : null,
  });
}

async function findUnseenHistoryCity(
  repository: CityRepository,
  playerId: string,
): Promise<CityDoc | null> {
  const cities = await repository.listCitiesByPlayer(playerId);
  const latestHistory = cities
    .filter((city) => city.status !== 'active')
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
    const taken = await takeoverAndRecoverActiveCity(deps, player.city_id);
    if (taken.ok) {
      await ensureMoveInEnqueuedIfFresh(deps.ops, taken.city);
      const [bootstrap, offlineClaimField] = await Promise.all([
        loadBootstrapForCity(deps, taken.city),
        loadOpenOfflineClaimField(deps, taken.city),
      ]);
      return {
        kind: 'active_city',
        sessionId: taken.sessionId,
        city: bootstrap,
        verifiedTaxByClass: { ...taken.city.verified_tax_by_class },
        verifiedHoursMilli: taken.city.verified_hours_milli,
        ...offlineClaimField,
      };
    }
    if (taken.endedCity) {
      return {
        kind: 'city_ended',
        endedCity: await buildEndedCitySummary(deps, taken.endedCity, player.avatar_id),
      };
    }
  }

  const unseenHistory = await findUnseenHistoryCity(deps.repository, player.id);
  if (unseenHistory) {
    return {
      kind: 'city_ended',
      endedCity: await buildEndedCitySummary(deps, unseenHistory, player.avatar_id),
    };
  }
  return { kind: 'none' };
}

async function resumeExistingSession(
  deps: CityServiceDependencies,
  params: {
    city: CityDoc;
    sessionId: string | undefined;
    syncIntervalSec: number;
    maintenance: MaintenanceStatus;
  },
): Promise<SessionResumeResult> {
  const { city, sessionId, syncIntervalSec, maintenance } = params;
  if (!sessionId || city.session_id !== sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  const hadPending = await recoverPendingPostCommit(deps, city);
  if (hadPending) {
    const latest = await deps.repository.findCityById(city.id);
    if (latest?.status !== 'active') {
      throw new AppError('CITY_ENDED', '城市已结束');
    }
  }
  const nowMs = deps.now();
  const [offlineClaimField] = await Promise.all([
    loadOpenOfflineClaimField(deps, city),
    deps.repository.updateCitySessionAt(city.id, nowMs),
  ]);
  return {
    serverTime: nowMs,
    sessionId: city.session_id,
    syncIntervalSec,
    maintenance,
    ...offlineClaimField,
  };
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
    await clearPendingFlagOnEndedCity(deps.repository, city);
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  const [syncIntervalSec, maintenance] = await Promise.all([
    deps.ops.getSyncIntervalSec(),
    deps.ops.getMaintenanceStatus(),
  ]);

  if (!forceTakeover) {
    return resumeExistingSession(deps, { city, sessionId, syncIntervalSec, maintenance });
  }

  // 换设备接管：先原子校验 status='active' 并写入新 session_id（不递增 sync_seq），再补做与构造引导。
  const taken = await takeoverAndRecoverActiveCity(deps, city.id);
  if (!taken.ok) {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  const [bootstrap, offlineClaimField] = await Promise.all([
    loadBootstrapForCity(deps, taken.city),
    loadOpenOfflineClaimField(deps, taken.city),
  ]);
  return {
    serverTime: taken.nowMs,
    sessionId: taken.sessionId,
    city: bootstrap,
    syncIntervalSec,
    maintenance,
    ...offlineClaimField,
  };
}

function markLegacyPortsWaitingForMoveIn(
  pair: {
    ports: {
      highway?: import('../repository/city-repository').BorderPortDoc;
      rail?: import('../repository/city-repository').BorderPortDoc;
    };
  },
  ourSide: 'a' | 'b',
  createdAt: number,
): boolean {
  const otherSide = otherSideOf(ourSide);
  let changed = false;
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (!port) continue;
    const ourDoc = getSideDoc(port, ourSide);
    const otherDoc = getSideDoc(port, otherSide);
    const isNeighborStub = otherDoc.head === 'highway' || otherDoc.head === 'rail';
    if (isNeighborStub && ourDoc.head === 'none' && (ourDoc.state ?? 'none') === 'none') {
      ourDoc.state = 'waiting';
      ourDoc.since = createdAt;
      changed = true;
    }
  }
  return changed;
}

const MAX_MOVE_IN_PAIR_RETRIES = 4;

function backfillCityIdOnPair(pair: BorderPairDoc, ourSide: 'a' | 'b', cityId: string): boolean {
  if (ourSide === 'a' && pair.city_a !== cityId) {
    pair.city_a = cityId;
    return true;
  }
  if (ourSide === 'b' && pair.city_b !== cityId) {
    pair.city_b = cityId;
    return true;
  }
  return false;
}

async function tryActivateLegacyStubsOnce(params: {
  repository: CityRepository;
  pairId: string;
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): Promise<boolean> {
  const { repository, pairId, city, neighborCity, nowMs } = params;
  const pair = await repository.findBorderPairById(pairId);
  if (!pair) return true;
  const ourSide: 'a' | 'b' | null =
    pair.slot_a === city.slot_id ? 'a' : pair.slot_b === city.slot_id ? 'b' : null;
  if (!ourSide) return true;

  const nextPair = structuredClone(pair);
  const backfilled = backfillCityIdOnPair(nextPair, ourSide, city.id);
  const activated = markLegacyPortsWaitingForMoveIn(nextPair, ourSide, city.created_at);
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    ourSide,
    city,
    neighborCity,
    nowMs,
  );
  const dueChanged = (nextPair.next_due_at ?? null) !== (pair.next_due_at ?? null);
  if (!backfilled && !activated && !dueChanged) return true;

  nextPair.version = pair.version + 1;
  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
  });
  return res.status === 'committed';
}

async function activateLegacyStubsOnMoveIn(params: {
  repository: CityRepository;
  pairId: string;
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): Promise<void> {
  for (let attempt = 0; attempt < MAX_MOVE_IN_PAIR_RETRIES; attempt += 1) {
    if (await tryActivateLegacyStubsOnce(params)) return;
  }
  throw new Error(`city_move_in 激活旧线头 ${params.pairId} 并发冲突重试耗尽`);
}

async function loadMoveInNeighborCityMap(
  repository: CityRepository,
  adjacentSlots: readonly { city_id: string | null }[],
): Promise<Map<string, CityDoc>> {
  const ids = Array.from(
    new Set(adjacentSlots.map((slot) => slot.city_id).filter((id): id is string => id !== null)),
  );
  const cities = ids.length > 0 ? await repository.findCitiesByIds(ids) : [];
  return new Map<string, CityDoc>(cities.map((c) => [c.id, c]));
}

async function deliverMoveInNoticeToNeighbor(
  repository: CityRepository,
  city: CityDoc,
  cityDisplayName: string,
  neighborCity: CityDoc,
  nowMs: number,
): Promise<void> {
  await repository.deliverMoveInMailIdempotent(
    {
      id: `move_in_${city.id}_${neighborCity.id}`,
      player_id: neighborCity.player_id,
      city_id: neighborCity.id,
      category: 'notice',
      kind: 'neighbor_moved_in',
      payload: {
        cityId: city.id,
        cityName: cityDisplayName,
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

async function syncNeighborOnMoveIn(params: {
  repository: CityRepository;
  city: CityDoc;
  cityDisplayName: string;
  neighborSlot: { id: string; city_id: string | null };
  neighborCityById: ReadonlyMap<string, CityDoc>;
  nowMs: number;
}): Promise<void> {
  const { repository, city, cityDisplayName, neighborSlot, neighborCityById, nowMs } = params;
  const pairId = makeOrderedPairId(city.slot_id, neighborSlot.id);
  const neighborCity = neighborSlot.city_id
    ? (neighborCityById.get(neighborSlot.city_id) ?? null)
    : null;
  await activateLegacyStubsOnMoveIn({
    repository,
    pairId,
    city,
    neighborCity,
    nowMs,
  });
  if (neighborCity?.status === 'active') {
    await deliverMoveInNoticeToNeighbor(repository, city, cityDisplayName, neighborCity, nowMs);
  }
}

async function executeCityMoveIn(deps: CityServiceDependencies, cityId: string): Promise<void> {
  const city = await deps.repository.findCityById(cityId);
  if (city?.status !== 'active') return;

  const [adjacentSlots, owner] = await Promise.all([
    deps.world.getAdjacentSlots(city.slot_id),
    deps.identity.findPlayerById(city.player_id),
  ]);
  const ownerAvatarId = owner?.avatar_id ?? 1;
  const cityDisplayName =
    city.name_status === 'violated' ? buildViolatedCityDisplayName(ownerAvatarId) : city.name;
  const neighborCityById = await loadMoveInNeighborCityMap(deps.repository, adjacentSlots);
  const nowMs = deps.now();

  for (const neighborSlot of adjacentSlots) {
    await syncNeighborOnMoveIn({
      repository: deps.repository,
      city,
      cityDisplayName,
      neighborSlot,
      neighborCityById,
      nowMs,
    });
  }

  await deps.repository.upsertCitySnapshotIfNewer(buildInitialCitySnapshot(city, ownerAvatarId));
}

async function loadNeighborCitySummaries(
  deps: CityServiceDependencies,
  cityIds: readonly string[],
): Promise<ReadonlyMap<string, NeighborCityInfo>> {
  if (cityIds.length === 0) return new Map();
  const cities = await deps.repository.findCitiesByIds(cityIds);
  const uniquePlayerIds = Array.from(new Set(cities.map((c) => c.player_id)));
  const players = await deps.identity.findPlayersByIds(uniquePlayerIds);
  const playerMap = new Map<string, PlayerDoc>(players.map((player) => [player.id, player]));
  const result = new Map<string, NeighborCityInfo>();
  for (const city of cities) {
    const avatarId = playerMap.get(city.player_id)?.avatar_id ?? 1;
    const name =
      city.name_status === 'violated' ? buildViolatedCityDisplayName(avatarId) : city.name;
    result.set(city.id, { name, avatarId });
  }
  return result;
}

async function resolveLatestHistoryCityName(
  repository: CityRepository,
  playerId: string,
): Promise<string | null> {
  const cities = await repository.listCitiesByPlayer(playerId);
  const latest = cities
    .filter((c) => c.status !== 'active')
    .sort((a, b) => (b.ended_at ?? b.created_at) - (a.ended_at ?? a.created_at))[0];
  if (!latest || latest.name_status === 'default' || latest.name_status === 'violated') return null;
  return latest.name;
}

async function handleSlotActionForEndingCity(
  deps: CityServiceDependencies,
  cityId: string,
): Promise<'active' | 'completed' | 'still_ending'> {
  const city = await deps.repository.findCityById(cityId);
  if (!city) return 'completed';
  if (city.status === 'active') return 'active';
  if (city.status === 'ending') {
    const completed = await runCityEndFastPathBestEffort(deps, city.id);
    return completed ? 'completed' : 'still_ending';
  }
  return 'still_ending';
}

const MS_PER_GAME_DAY =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour *
  BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay *
  1_000;

async function resolveCityAdInfo(
  deps: Pick<CityServiceDependencies, 'repository' | 'world' | 'now'>,
  cityId: string,
): Promise<TradeAdCityInfo | null> {
  const city = await deps.repository.findCityById(cityId);
  if (!city) return null;
  const country = await deps.world.findCountryById(city.country_id);
  const clockOrigin = country?.clock_origin ?? city.created_at;
  const gameDate = Math.max(0, Math.floor((deps.now() - clockOrigin) / MS_PER_GAME_DAY));
  return {
    id: city.id,
    playerId: city.player_id,
    status: city.status,
    level: city.level,
    gameDate,
    verifiedTaxByClass: { ...city.verified_tax_by_class },
    verifiedHoursMilli: city.verified_hours_milli,
    isEndingOrEnded: city.status !== 'active',
    lastOfflineClaimId: city.last_offline_claim_id ?? null,
  };
}

function isConstructionCancelledOnPair(
  pair: BorderPairDoc,
  cityId: string,
  constructionId: number,
): boolean {
  const side: 'a' | 'b' | null = pair.city_a === cityId ? 'a' : pair.city_b === cityId ? 'b' : null;
  if (!side) return false;
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (port && getSideDoc(port, side).cancelled_construction === constructionId) {
      return true;
    }
  }
  return false;
}

/** 校验工地是否允许加速：城市仍在用且该工地不在服务端已知已取消列表（未同步的新工地予以放行）。 */
async function checkActiveConstructionForAd(
  repository: CityRepository,
  cityId: string,
  constructionId: number,
): Promise<boolean> {
  if (
    !Number.isSafeInteger(constructionId) ||
    constructionId <= 0 ||
    constructionId > 0xffff_ffff
  ) {
    return false;
  }
  const city = await repository.findCityById(cityId);
  if (city?.status !== 'active') return false;
  const pairs = await repository.listBorderPairsByCity(cityId);
  return !pairs.some((pair) => isConstructionCancelledOnPair(pair, cityId, constructionId));
}

function buildCityLifecycleAndQueryMethods(
  deps: CityServiceDependencies,
): Pick<
  CityService,
  | 'runBorderDeadlinesTick'
  | 'runCityEnd'
  | 'runCityEndStep'
  | 'runCityEndFastPath'
  | 'prepareSlotActionForEndingCity'
  | 'listMyCities'
  | 'renameCity'
  | 'deleteHistoryCity'
  | 'purgeHistoryCityWithFiles'
  | 'registerCityVisit'
  | 'updateCitySnapshotAvatar'
  | 'listCitiesByPlayer'
  | 'findCitiesByIds'
  | 'listBorderPairsPaginated'
  | 'reconcileBorderPairCities'
  | 'loadHourlyNotificationWork'
  | 'assertCityOwnership'
  | 'beginCityEnd'
  | 'markEndedCitiesSeen'
  | 'runCityMoveIn'
> {
  return {
    runBorderDeadlinesTick: (input) => executeBorderDeadlinesTick(deps, input),
    runCityEnd: (cityId, _endReason, budgetDeadlineMs) =>
      executeCityEndJob(deps, cityId, budgetDeadlineMs),
    runCityEndStep: (cityId, budgetDeadlineMs) => executeCityEndJob(deps, cityId, budgetDeadlineMs),
    runCityEndFastPath: async (cityId) => {
      await runCityEndFastPathBestEffort(deps, cityId);
    },
    prepareSlotActionForEndingCity: (cityId) => handleSlotActionForEndingCity(deps, cityId),
    listMyCities: (player) => executeListMyCities(deps, player),
    renameCity: (input) => executeRenameCity(deps, input),
    deleteHistoryCity: (player, cityId) => executeDeleteHistoryCity(deps, player, cityId),
    purgeHistoryCityWithFiles: (city) => purgeHistoryCityAndFiles(deps, city),
    registerCityVisit: (player, input) => executeRegisterCityVisit(deps, player, input),
    updateCitySnapshotAvatar: (cityId, avatarId) =>
      deps.repository.updateCitySnapshotAvatar(cityId, avatarId),
    listCitiesByPlayer: (playerId) => deps.repository.listCitiesByPlayer(playerId),
    findCitiesByIds: (cityIds) => deps.repository.findCitiesByIds(cityIds),
    listBorderPairsPaginated: (limit, afterId) =>
      deps.repository.listBorderPairsPaginated(limit, afterId),
    reconcileBorderPairCities: (pairId, expectedVersion, cityA, cityB) =>
      deps.repository.reconcileBorderPairCities(pairId, expectedVersion, cityA, cityB),
    loadHourlyNotificationWork: (nowMs) =>
      loadHourlyNotificationWorkFromCity(deps.repository, nowMs),
    assertCityOwnership: (player, cityId) =>
      requireOwnedActiveCity(deps.repository, player, cityId),
    beginCityEnd: (cityId, reason) =>
      deps.repository.beginCityEndTransaction(cityId, reason, deps.now()),
    markEndedCitiesSeen: (playerId) =>
      deps.repository.markHistoryCitiesEndSeen(playerId, deps.now()),
    runCityMoveIn: (cityId) => executeCityMoveIn(deps, cityId),
  };
}

/** 城市模块服务：开新城、盖章同步与中断补做、双设备会话接管、城市结束与入住任务。 */
export function createCityService(deps: CityServiceDependencies): CityService {
  const terrainCache = deps.terrainCache ?? new TerrainViewCache();
  const climateCache = deps.climateCache ?? new SlotClimateCache();
  const settleOffsetCache = new Map<string, number>();
  const syncDeps = { ...deps, terrainCache, climateCache, settleOffsetCache };
  return {
    createCity: (input) => executeCreateCity(deps, input),
    enterCityBootstrap: (player) => executeEnterCityBootstrap(deps, player),
    resumeSession: (input) => executeResumeSession(deps, input),

    async syncCity(input) {
      const [syncIntervalSec, maintenance] = await Promise.all([
        input.syncIntervalSec !== undefined
          ? Promise.resolve(input.syncIntervalSec)
          : deps.ops.getSyncIntervalSec(),
        input.maintenance !== undefined
          ? Promise.resolve(input.maintenance)
          : deps.ops.getMaintenanceStatus(),
      ]);
      return executeSyncCity(syncDeps, {
        player: input.player,
        request: input.request,
        syncIntervalSec,
        maintenance,
      });
    },

    getCityNeighbors: (player, request) => executeGetCityNeighbors(deps, player, request),
    visitCity: (player, request) => executeVisitCity(deps, player, request),
    findCityById: (cityId) => deps.repository.findCityById(cityId),
    listCitiesByRegion: (regionId) => deps.repository.listCitiesByRegion(regionId),
    listCitiesByPlayerIds: (playerIds) => deps.repository.listCitiesByPlayerIds(playerIds),
    listBorderPorts: (player, request) => executeBorderList(deps, player, request),
    checkBorderEdge: (player, request) => executeBorderCheckEdge(deps, player, request),
    ...buildCityLifecycleAndQueryMethods(deps),
    listHistoryCitiesByPlayers: (playerIds) =>
      deps.repository.listHistoryCitiesByPlayers(playerIds),
    getNeighborCitySummaries: (cityIds) => loadNeighborCitySummaries(deps, cityIds),
    findLatestHistoryCityName: (playerId) =>
      resolveLatestHistoryCityName(deps.repository, playerId),
    levelUp: (input) => executeLevelUp(deps, input),
    bumpPlayerMailVersion: (cityId) => executeBumpPlayerMailVersion(deps, cityId),
    getPlayerMailVersion: (cityId) => executeGetPlayerMailVersion(deps, cityId),
    listCitySummariesByRegion: (regionId) => deps.repository.listCitySummariesByRegion(regionId),
    listBorderPairsByRegion: (regionId) => deps.repository.listBorderPairsByRegion(regionId),
    incrementCityTollPending: (cityId, deltaAmount, gameDate) =>
      deps.repository.incrementCityTollPending(cityId, deltaAmount, gameDate),
    countActiveCitiesWithForeignGateway: (regionIds) =>
      deps.repository.countActiveCitiesWithForeignGateway(regionIds),
    listSyncAuditsInTimeRange: (input) => deps.repository.listSyncAuditsInTimeRange(input),
    listOnlineRegionIds: (regionIds, nowMs) =>
      deps.repository.listOnlineRegionIds(regionIds, nowMs),
    getCityAdInfo: (cityId) => resolveCityAdInfo(deps, cityId),
    hasActiveConstruction: (cityId, constructionId) =>
      checkActiveConstructionForAd(deps.repository, cityId, constructionId),
  };
}
