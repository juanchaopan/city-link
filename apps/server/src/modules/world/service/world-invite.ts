import {
  REQUIRED_PRIVACY_VERSION,
  type InviteCreateResult,
  type InviteOutcome,
  type SlotPreviewItem,
} from '@city-link/protocol';
import { AppError } from '../../shared';
import type { InvitationDoc, SlotDoc, WorldRepository } from '../repository/world-repository';
import { executeFriendRequest } from './world-friends';
import {
  buildLegacyStubs,
  buildSlotPreviewItemFromContext,
  countActivePlayerHolds,
  type NeighborCityLookup,
  type ValidOfferEntry,
} from './world-preview';
import {
  assertActiveSocialPlayer,
  computeAdjacentSlotCandidates,
  INVITE_TTL_MS,
  isSlotHeldByOther,
  resolveInviterDisplayName,
  resolvePublicDisplayCityName,
  type WorldSocialCityRecord,
  type WorldSocialPlayerRecord,
  type WorldSocialServiceDeps,
} from './world-social-helpers';

const MAX_CODE_COLLISION_RETRIES = 3;

export interface EvaluateInviteOnEnterResult {
  inviteOutcome: InviteOutcome;
  invitedSlot?: SlotPreviewItem;
}

export interface WorldInviteDeps extends WorldSocialServiceDeps {
  lookupNeighbors: NeighborCityLookup;
  allocateReplacementSlot: (playerId: string) => Promise<ValidOfferEntry | null>;
}

function buildShareTitle(
  city: Pick<WorldSocialCityRecord, 'name' | 'name_status'>,
  avatarId: number,
): string {
  return `${resolvePublicDisplayCityName(city, avatarId)}邀请你来做邻居`;
}

function buildReusedInviteResult(params: {
  invitation: InvitationDoc;
  shareTitle: string;
  activeHoldCount: number;
  maxHoldCount: number;
  nowMs: number;
}): InviteCreateResult {
  return {
    serverTime: params.nowMs,
    code: params.invitation.code,
    targetSlotId: params.invitation.target_slot_id,
    expiresAt: params.invitation.expires_at,
    shareTitle: params.shareTitle,
    activeHoldCount: params.activeHoldCount,
    maxHoldCount: params.maxHoldCount,
    reused: true,
  };
}

interface InviteSelectionOutcome {
  reuse?: InvitationDoc;
  slot?: SlotDoc;
}

function selectExplicitTargetSlot(params: {
  targetSlotId: string;
  allAdjacentSlots: readonly SlotDoc[];
  reusableBySlotId: ReadonlyMap<string, InvitationDoc>;
  playerId: string;
  nowMs: number;
}): InviteSelectionOutcome {
  const target = params.allAdjacentSlots.find((s) => s.id === params.targetSlotId);
  if (!target) {
    throw new AppError('SLOT_UNAVAILABLE', '目标位置不是紧挨当前城市的空位');
  }
  if (!target.free || target.city_id !== null) {
    throw new AppError('SLOT_UNAVAILABLE', '目标位置已被占用');
  }
  const reusable = params.reusableBySlotId.get(target.id);
  if (reusable) return { reuse: reusable };
  if (isSlotHeldByOther(target, params.playerId, params.nowMs)) {
    throw new AppError('SLOT_UNAVAILABLE', '目标位置已被他人留位');
  }
  return { slot: target };
}

function selectAutoTargetSlot(params: {
  allAdjacentSlots: readonly SlotDoc[];
  reusableBySlotId: ReadonlyMap<string, InvitationDoc>;
  playerId: string;
  nowMs: number;
}): InviteSelectionOutcome {
  const availableFree = params.allAdjacentSlots.filter(
    (s) => s.free && s.city_id === null && !isSlotHeldByOther(s, params.playerId, params.nowMs),
  );
  const newCandidates = availableFree
    .filter((s) => !params.reusableBySlotId.has(s.id))
    .sort((a, b) => a.order_key - b.order_key);
  const bestNew = newCandidates[0];
  if (bestNew) return { slot: bestNew };

  const reusableList = availableFree
    .map((s) => params.reusableBySlotId.get(s.id))
    .filter((inv): inv is InvitationDoc => inv !== undefined)
    .sort((a, b) => b.expires_at - a.expires_at);
  const longestReusable = reusableList[0];
  if (longestReusable) return { reuse: longestReusable };

  throw new AppError('NO_ADJACENT_FREE_SLOT', '当前城市周围没有可邀请的空闲位置');
}

async function createInvitationWithRetries(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'generateInviteCode'>,
  params: {
    playerId: string;
    cityId: string;
    slotId: string;
    nowMs: number;
    expiresAt: number;
  },
): Promise<string> {
  for (let attempt = 0; attempt < MAX_CODE_COLLISION_RETRIES; attempt += 1) {
    const code = deps.generateInviteCode();
    const created = await deps.repository.createInvitation({
      id: code,
      code,
      inviter_player_id: params.playerId,
      inviter_city_id: params.cityId,
      target_slot_id: params.slotId,
      created_at: params.nowMs,
      expires_at: params.expiresAt,
      used_by: null,
      used_at: null,
      revoked: false,
    });
    if (created) return code;
  }
  throw new AppError('INTERNAL', '生成邀请码冲突，请重试');
}

function compareInviteEntriesAsc(
  a: { invitation: InvitationDoc },
  b: { invitation: InvitationDoc },
): number {
  return (
    a.invitation.created_at - b.invitation.created_at ||
    (a.invitation.code < b.invitation.code ? -1 : a.invitation.code > b.invitation.code ? 1 : 0)
  );
}

async function releaseSlotHoldIfNoOtherActiveInvite(
  repository: WorldRepository,
  slotId: string,
  playerId: string,
  nowMs: number,
): Promise<void> {
  const remaining = await repository.listActiveInvitationsByInviter(playerId, nowMs);
  if (!remaining.some((inv) => inv.target_slot_id === slotId)) {
    await repository.releaseSlotHold(slotId, playerId);
  }
}

async function tryReuseConflictingInviteOnSlot(
  deps: Pick<WorldSocialServiceDeps, 'repository'>,
  params: { playerId: string; slotId: string; shareTitle: string; nowMs: number },
): Promise<InviteCreateResult> {
  const holds = await countActivePlayerHolds(deps.repository, params.playerId, params.nowMs);
  const existingOnSlot = holds.activeInviteHolds.find((entry) => entry.slot.id === params.slotId);
  if (existingOnSlot) {
    return buildReusedInviteResult({
      invitation: existingOnSlot.invitation,
      shareTitle: params.shareTitle,
      activeHoldCount: holds.totalCount,
      maxHoldCount: holds.maxHolds,
      nowMs: params.nowMs,
    });
  }
  throw new AppError('SLOT_UNAVAILABLE', '目标位置已被占用或留位');
}

async function enforcePostCreateInviteHoldLimit(
  deps: Pick<WorldSocialServiceDeps, 'repository'>,
  params: { playerId: string; slotId: string; createdCode: string; nowMs: number },
): Promise<{ activeHoldCount: number; maxHoldCount: number }> {
  const afterHolds = await countActivePlayerHolds(deps.repository, params.playerId, params.nowMs);
  if (afterHolds.totalCount <= afterHolds.maxHolds) {
    return { activeHoldCount: afterHolds.totalCount, maxHoldCount: afterHolds.maxHolds };
  }
  const allowedInviteCount = Math.max(0, afterHolds.maxHolds - afterHolds.offerCount);
  const keptCodes = new Set(
    [...afterHolds.activeInviteHolds]
      .sort(compareInviteEntriesAsc)
      .slice(0, allowedInviteCount)
      .map((entry) => entry.invitation.code),
  );
  if (!keptCodes.has(params.createdCode)) {
    await deps.repository.revokeInvitation(params.createdCode);
    await deps.repository.deleteInvitationByCode(params.createdCode);
    await releaseSlotHoldIfNoOtherActiveInvite(
      deps.repository,
      params.slotId,
      params.playerId,
      params.nowMs,
    );
    throw new AppError('HOLD_LIMIT_REACHED', '留位已达上限');
  }
  return {
    activeHoldCount: Math.min(afterHolds.totalCount, afterHolds.maxHolds),
    maxHoldCount: afterHolds.maxHolds,
  };
}

async function lockAndPersistNewInvite(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'generateInviteCode'>,
  params: {
    player: WorldSocialPlayerRecord;
    city: WorldSocialCityRecord;
    slot: SlotDoc;
    shareTitle: string;
    nowMs: number;
  },
): Promise<InviteCreateResult> {
  const { player, city, slot, shareTitle, nowMs } = params;
  const expiresAt = nowMs + INVITE_TTL_MS;
  const locked = await deps.repository.tryHoldSlot({
    slotId: slot.id,
    playerId: player.id,
    heldUntil: expiresAt,
    heldFor: 'invite',
    nowMs,
  });
  if (!locked) {
    return tryReuseConflictingInviteOnSlot(deps, {
      playerId: player.id,
      slotId: slot.id,
      shareTitle,
      nowMs,
    });
  }

  let createdCode: string | null = null;
  try {
    createdCode = await createInvitationWithRetries(deps, {
      playerId: player.id,
      cityId: city.id,
      slotId: slot.id,
      nowMs,
      expiresAt,
    });
    const counts = await enforcePostCreateInviteHoldLimit(deps, {
      playerId: player.id,
      slotId: slot.id,
      createdCode,
      nowMs,
    });
    return {
      serverTime: nowMs,
      code: createdCode,
      targetSlotId: slot.id,
      expiresAt,
      shareTitle,
      activeHoldCount: counts.activeHoldCount,
      maxHoldCount: counts.maxHoldCount,
      reused: false,
    };
  } catch (error) {
    if (createdCode === null) {
      await releaseSlotHoldIfNoOtherActiveInvite(deps.repository, slot.id, player.id, nowMs);
    }
    throw error;
  }
}

async function requireInviterCityAndSlot(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  player: WorldSocialPlayerRecord,
): Promise<{ city: WorldSocialCityRecord; selfSlot: SlotDoc }> {
  assertActiveSocialPlayer(player);
  if (!player.city_id) {
    throw new AppError('NOT_FOUND', '当前没有在用城市');
  }
  const city = await deps.ports.findCityById(player.city_id);
  if (city?.player_id !== player.id) {
    throw new AppError('NOT_FOUND', '当前没有在用城市');
  }
  if (city.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  const selfSlot = await deps.repository.findSlotById(city.slot_id);
  if (!selfSlot) {
    throw new AppError('NOT_FOUND', '当前城市位置不存在');
  }
  return { city, selfSlot };
}

/** 发起或复用 3 天邀请留位：支持指定紧挨格或按 order_key 自动挑位，并严守 3 个共用留位上限。 */
export async function executeCreateInvite(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'generateInviteCode' | 'now'>,
  player: WorldSocialPlayerRecord,
  input: { targetSlotId?: string },
): Promise<InviteCreateResult> {
  const { city, selfSlot } = await requireInviterCityAndSlot(deps, player);
  const nowMs = deps.now();

  const [adjacent, holds] = await Promise.all([
    computeAdjacentSlotCandidates(deps.repository, selfSlot),
    countActivePlayerHolds(deps.repository, player.id, nowMs),
  ]);
  const reusableBySlotId = new Map<string, InvitationDoc>(
    holds.activeInviteHolds.map((entry) => [entry.slot.id, entry.invitation]),
  );
  const shareTitle = buildShareTitle(city, player.avatar_id);

  const selected = input.targetSlotId
    ? selectExplicitTargetSlot({
        targetSlotId: input.targetSlotId,
        allAdjacentSlots: adjacent.allAdjacentSlots,
        reusableBySlotId,
        playerId: player.id,
        nowMs,
      })
    : selectAutoTargetSlot({
        allAdjacentSlots: adjacent.allAdjacentSlots,
        reusableBySlotId,
        playerId: player.id,
        nowMs,
      });

  if (selected.reuse) {
    return buildReusedInviteResult({
      invitation: selected.reuse,
      shareTitle,
      activeHoldCount: holds.totalCount,
      maxHoldCount: holds.maxHolds,
      nowMs,
    });
  }
  if (!selected.slot) {
    throw new AppError('NO_ADJACENT_FREE_SLOT', '当前城市周围没有可邀请的空闲位置');
  }
  if (holds.totalCount >= holds.maxHolds) {
    throw new AppError('HOLD_LIMIT_REACHED', '留位已达上限');
  }

  return lockAndPersistNewInvite(deps, {
    player,
    city,
    slot: selected.slot,
    shareTitle,
    nowMs,
  });
}

function isTargetSlotReservedForInvitation(
  slot: SlotDoc | null,
  inviterPlayerId: string,
  nowMs: number,
): slot is SlotDoc {
  if (!slot?.free || slot.city_id !== null || !slot.terrain_ready || !slot.terrain_file_id) {
    return false;
  }
  if (slot.held_by === null || (slot.held_until ?? 0) <= nowMs) return true;
  return slot.held_by === inviterPlayerId;
}

async function buildInvitedSlotPreview(
  repository: WorldRepository,
  lookupNeighbors: NeighborCityLookup,
  slot: SlotDoc,
  invitation: InvitationDoc,
): Promise<SlotPreviewItem | null> {
  const [region, country] = await Promise.all([
    repository.findRegionById(slot.region_id),
    repository.findCountryById(slot.country_id),
  ]);
  if (!region || !country || !slot.terrain_file_id) return null;
  const legacyStubs = await buildLegacyStubs(repository, slot, lookupNeighbors);
  return buildSlotPreviewItemFromContext({
    offerId: invitation.code,
    slot,
    region,
    country,
    heldUntil: invitation.expires_at,
    legacyStubs,
  });
}

async function loadInviterPublicInfo(
  deps: Pick<WorldSocialServiceDeps, 'ports'>,
  invitation: InvitationDoc,
): Promise<{
  inviter: WorldSocialPlayerRecord;
  displayName: string;
} | null> {
  const inviter = await deps.ports.findPlayerById(invitation.inviter_player_id);
  if (inviter?.status !== 'active') return null;
  const cityId = invitation.inviter_city_id || inviter.city_id;
  const inviterCity = cityId ? await deps.ports.findCityById(cityId) : null;
  return {
    inviter,
    displayName: resolveInviterDisplayName(inviter, inviterCity),
  };
}

async function evaluateInviteForNewPlayer(
  deps: WorldInviteDeps,
  player: WorldSocialPlayerRecord,
  invitation: InvitationDoc | null,
  nowMs: number,
  newPlayerPaused: boolean,
): Promise<EvaluateInviteOnEnterResult> {
  if (
    !invitation ||
    invitation.revoked ||
    invitation.used_by !== null ||
    invitation.expires_at <= nowMs
  ) {
    return { inviteOutcome: { status: 'expired_or_invalid' } };
  }
  const inviterInfo = await loadInviterPublicInfo(deps, invitation);
  if (!inviterInfo) {
    return { inviteOutcome: { status: 'expired_or_invalid' } };
  }

  const targetSlot = await deps.repository.findSlotById(invitation.target_slot_id);
  if (isTargetSlotReservedForInvitation(targetSlot, invitation.inviter_player_id, nowMs)) {
    const invitedSlot = await buildInvitedSlotPreview(
      deps.repository,
      deps.lookupNeighbors,
      targetSlot,
      invitation,
    );
    if (invitedSlot) {
      return {
        inviteOutcome: {
          status: 'reserved',
          inviterPlayerId: inviterInfo.inviter.id,
          inviterDisplayName: inviterInfo.displayName,
          inviterAvatarId: inviterInfo.inviter.avatar_id,
          targetSlotId: targetSlot.id,
          inviteCode: invitation.code,
        },
        invitedSlot,
      };
    }
  }

  if (!newPlayerPaused && player.privacy_version === REQUIRED_PRIVACY_VERSION) {
    await deps.allocateReplacementSlot(player.id);
  }
  return {
    inviteOutcome: {
      status: 'slot_taken',
      inviterPlayerId: inviterInfo.inviter.id,
      inviterDisplayName: inviterInfo.displayName,
      inviterAvatarId: inviterInfo.inviter.avatar_id,
      targetSlotId: invitation.target_slot_id,
      inviteCode: invitation.code,
    },
  };
}

async function evaluateInviteForRegisteredPlayer(
  deps: WorldInviteDeps,
  player: WorldSocialPlayerRecord,
  invitation: InvitationDoc | null,
): Promise<EvaluateInviteOnEnterResult> {
  if (!invitation || invitation.revoked) {
    return { inviteOutcome: { status: 'expired_or_invalid' } };
  }
  if (invitation.inviter_player_id === player.id) {
    return { inviteOutcome: { status: 'self_invite', inviteCode: invitation.code } };
  }
  const inviterInfo = await loadInviterPublicInfo(deps, invitation);
  if (!inviterInfo) {
    return { inviteOutcome: { status: 'expired_or_invalid' } };
  }

  const reqResult = await executeFriendRequest(deps, player, inviterInfo.inviter.id, {
    throwOnCooldown: false,
  });
  const status: InviteOutcome['status'] =
    reqResult.friendStatus === 'accepted'
      ? 'already_friends'
      : reqResult.friendStatus === 'cooldown'
        ? 'cooldown'
        : 'friend_requested';
  return {
    inviteOutcome: {
      status,
      inviterPlayerId: inviterInfo.inviter.id,
      inviterDisplayName: inviterInfo.displayName,
      inviterAvatarId: inviterInfo.inviter.avatar_id,
      inviteCode: invitation.code,
      ...(reqResult.cooldownDaysLeft !== undefined
        ? { cooldownDaysLeft: reqResult.cooldownDaysLeft }
        : {}),
    },
  };
}

/** 携带 inviteCode 进入游戏时的新老玩家分流判定（严格遵循设计文档第 5.3 节判定表）。 */
export async function executeEvaluateInviteOnEnter(
  deps: WorldInviteDeps,
  player: WorldSocialPlayerRecord,
  inviteCode: string,
  options: { newPlayerPaused?: boolean } = {},
): Promise<EvaluateInviteOnEnterResult> {
  const nowMs = deps.now();
  const invitation = await deps.repository.findInvitationByCode(inviteCode);
  const isNewPlayer = player.city_count === 0 && player.city_id === null;
  if (isNewPlayer) {
    return evaluateInviteForNewPlayer(
      deps,
      player,
      invitation,
      nowMs,
      options.newPlayerPaused ?? false,
    );
  }
  return evaluateInviteForRegisteredPlayer(deps, player, invitation);
}
