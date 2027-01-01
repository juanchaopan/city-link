import type {
  FriendCurrentCity,
  FriendHistoryCity,
  FriendListResult,
  FriendRequestResult,
  FriendRespondResult,
  FriendSummary,
  MailPayload,
} from '@city-link/protocol';
import {
  AppError,
  MAIL_RETENTION_MS,
  makeFriendRequestMailId,
  makeOrderedPairId,
  normalizeCityEndReason,
  resolvePublicNickname,
} from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type { FriendshipDoc, WorldRepository } from '../repository/world-repository';
import {
  assertActiveSocialPlayer,
  FRIEND_COOLDOWN_MS,
  loadSlotContextsMap,
  resolveFriendRelationView,
  resolveInviterDisplayName,
  resolvePublicDisplayCityName,
  resolveSlotTerrainFileId,
  type LoadedSlotContext,
  type WorldSocialCityRecord,
  type WorldSocialPlayerRecord,
  type WorldSocialServiceDeps,
} from './world-social-helpers';

const MAX_FRIENDSHIP_RACE_RETRIES = 2;

function orderedPlayerPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

async function resolveFriendRequestMailAndBump(
  deps: Pick<WorldSocialServiceDeps, 'ports'>,
  params: {
    mailId: string;
    recipientPlayerId: string;
    recipientCityId: string | null;
    requesterPlayerId: string;
    nowMs: number;
  },
): Promise<{ resolved: boolean; mailVersion: number }> {
  const resolved = await deps.ports.resolveMailById(
    params.mailId,
    params.recipientPlayerId,
    params.nowMs,
    params.nowMs + MAIL_RETENTION_MS,
    { kind: 'friend_request', requesterPlayerId: params.requesterPlayerId },
  );
  const mailVersion = resolved
    ? await deps.ports.bumpPlayerMailVersion(params.recipientCityId)
    : await deps.ports.getPlayerMailVersion(params.recipientCityId);
  return { resolved, mailVersion };
}

async function buildFriendRequestMailPayload(
  deps: Pick<WorldSocialServiceDeps, 'ports'>,
  requester: WorldSocialPlayerRecord,
): Promise<MailPayload> {
  const activeCity = requester.city_id ? await deps.ports.findCityById(requester.city_id) : null;
  const validActiveCity = activeCity?.status === 'active' ? activeCity : null;
  const requesterNickname = resolvePublicNickname(requester);
  const requesterCityName = validActiveCity
    ? resolvePublicDisplayCityName(validActiveCity, requester.avatar_id)
    : null;
  const displayLabel = resolveInviterDisplayName(requester, validActiveCity);
  return {
    requesterPlayerId: requester.id,
    fromPlayerId: requester.id,
    avatarId: requester.avatar_id,
    nickname: requesterNickname,
    cityName: requesterCityName,
    title: `${displayLabel} 请求加你为好友`,
  };
}

async function deliverFriendRequestMail(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  requester: WorldSocialPlayerRecord,
  target: WorldSocialPlayerRecord,
  nowMs: number,
): Promise<void> {
  const payload = await buildFriendRequestMailPayload(deps, requester);
  const mailId = makeFriendRequestMailId(requester.id, target.id);
  await deps.ports.upsertFriendRequestMail({
    id: mailId,
    player_id: target.id,
    city_id: target.city_id,
    category: 'pending',
    kind: 'friend_request',
    payload,
    created_at: nowMs,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  });
  const latest = await deps.repository.findFriendship(requester.id, target.id);
  if (latest?.status !== 'pending' || latest.requested_by !== requester.id) {
    await resolveFriendRequestMailAndBump(deps, {
      mailId,
      recipientPlayerId: target.id,
      recipientCityId: target.city_id,
      requesterPlayerId: requester.id,
      nowMs,
    });
    return;
  }
  await deps.ports.bumpPlayerMailVersion(target.city_id);
}

async function tryAcceptMutualPendingRequest(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  player: WorldSocialPlayerRecord,
  target: WorldSocialPlayerRecord,
  existing: FriendshipDoc,
  nowMs: number,
): Promise<boolean> {
  const updated = await deps.repository.tryUpdateFriendship({
    id: existing.id,
    expectedStatus: 'pending',
    expectedRequestedBy: target.id,
    next: { status: 'accepted', decided_at: nowMs, cooldown_until: null },
  });
  if (!updated) return false;
  await resolveFriendRequestMailAndBump(deps, {
    mailId: makeFriendRequestMailId(target.id, player.id),
    recipientPlayerId: player.id,
    recipientCityId: player.city_id,
    requesterPlayerId: target.id,
    nowMs,
  });
  return true;
}

async function tryCreateOrReopenPendingRequest(
  deps: Pick<WorldSocialServiceDeps, 'repository'>,
  playerId: string,
  targetId: string,
  existing: FriendshipDoc | null,
  nowMs: number,
): Promise<boolean> {
  if (!existing) {
    const [playerA, playerB] = orderedPlayerPair(playerId, targetId);
    return deps.repository.tryCreateFriendship({
      id: makeOrderedPairId(playerA, playerB),
      player_a: playerA,
      player_b: playerB,
      status: 'pending',
      requested_by: playerId,
      source: 'request',
      requested_at: nowMs,
      decided_at: null,
      cooldown_until: null,
    });
  }
  return deps.repository.tryUpdateFriendship({
    id: existing.id,
    expectedStatus: 'rejected',
    expectedRequestedBy: existing.requested_by,
    next: {
      status: 'pending',
      requested_by: playerId,
      source: 'request',
      requested_at: nowMs,
      decided_at: null,
      cooldown_until: null,
    },
  });
}

async function resolveExistingFriendshipRequest(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  params: {
    player: WorldSocialPlayerRecord;
    target: WorldSocialPlayerRecord;
    existing: FriendshipDoc;
    nowMs: number;
    throwOnCooldown: boolean;
  },
): Promise<{ done: true; result: FriendRequestResult | null } | { done: false }> {
  const { player, target, existing, nowMs, throwOnCooldown } = params;
  if (existing.status === 'accepted') {
    return { done: true, result: { serverTime: nowMs, friendStatus: 'accepted' } };
  }
  if (existing.status === 'pending') {
    if (existing.requested_by === player.id) {
      return { done: true, result: { serverTime: nowMs, friendStatus: 'pending_sent' } };
    }
    const merged = await tryAcceptMutualPendingRequest(deps, player, target, existing, nowMs);
    return { done: true, result: merged ? { serverTime: nowMs, friendStatus: 'accepted' } : null };
  }
  const view = resolveFriendRelationView(player.id, existing, nowMs);
  if (view.friendStatus !== 'cooldown') return { done: false };
  if (throwOnCooldown) {
    throw new AppError('FRIEND_REQUEST_COOLDOWN', '对方拒绝后 7 天内不能再次发起好友申请');
  }
  return {
    done: true,
    result: {
      serverTime: nowMs,
      friendStatus: 'cooldown',
      cooldownDaysLeft: view.friendCooldownDaysLeft,
    },
  };
}

async function attemptFriendRequestStep(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  params: {
    player: WorldSocialPlayerRecord;
    target: WorldSocialPlayerRecord;
    nowMs: number;
    throwOnCooldown: boolean;
  },
): Promise<FriendRequestResult | null> {
  const { player, target, nowMs, throwOnCooldown } = params;
  const existing = await deps.repository.findFriendship(player.id, target.id);
  if (existing) {
    const handled = await resolveExistingFriendshipRequest(deps, {
      player,
      target,
      existing,
      nowMs,
      throwOnCooldown,
    });
    if (handled.done) return handled.result;
  }
  const wrote = await tryCreateOrReopenPendingRequest(deps, player.id, target.id, existing, nowMs);
  if (!wrote) return null;
  await deliverFriendRequestMail(deps, player, target, nowMs);
  return { serverTime: nowMs, friendStatus: 'pending_sent' };
}

/** 发起好友申请：支持幂等、7 天冷却拦截、冷却期满原地更新站内信与双方互申自动合并。 */
export async function executeFriendRequest(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  player: WorldSocialPlayerRecord,
  targetPlayerId: string,
  options: { throwOnCooldown?: boolean } = {},
): Promise<FriendRequestResult> {
  assertActiveSocialPlayer(player);
  if (targetPlayerId === player.id) {
    throw new AppError('BAD_REQUEST', '不能向自己发起好友申请');
  }
  const target = await deps.ports.findPlayerById(targetPlayerId);
  if (target?.status !== 'active') {
    throw new AppError('NOT_FOUND', '目标玩家不存在');
  }

  const nowMs = deps.now();
  const throwOnCooldown = options.throwOnCooldown ?? true;
  for (let attempt = 0; attempt <= MAX_FRIENDSHIP_RACE_RETRIES; attempt += 1) {
    const result = await attemptFriendRequestStep(deps, {
      player,
      target,
      nowMs,
      throwOnCooldown,
    });
    if (result) return result;
  }
  throw new AppError('SYNC_CONFLICT', '好友状态并发更新冲突，请重试');
}

async function resolveResponderMails(
  deps: Pick<WorldSocialServiceDeps, 'ports'>,
  params: {
    player: WorldSocialPlayerRecord;
    requesterPlayerId: string;
    nowMs: number;
  },
): Promise<number> {
  const canonicalId = makeFriendRequestMailId(params.requesterPlayerId, params.player.id);
  const resolved = await resolveFriendRequestMailAndBump(deps, {
    mailId: canonicalId,
    recipientPlayerId: params.player.id,
    recipientCityId: params.player.city_id,
    requesterPlayerId: params.requesterPlayerId,
    nowMs: params.nowMs,
  });
  return resolved.mailVersion;
}

/** 审批好友申请（同意/拒绝）：校验非本人审批、幂等重复提交、拒绝写 7 天冷却并解决站内信。 */
export async function executeFriendRespond(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  player: WorldSocialPlayerRecord,
  input: { requesterPlayerId: string; accept: boolean; mailId?: string },
): Promise<FriendRespondResult> {
  assertActiveSocialPlayer(player);
  if (input.requesterPlayerId === player.id) {
    throw new AppError('BAD_REQUEST', '不能审批自己的好友申请');
  }

  const nowMs = deps.now();
  const existing = await deps.repository.findFriendship(player.id, input.requesterPlayerId);
  if (!existing) {
    throw new AppError('NOT_FOUND', '好友申请不存在');
  }
  if (existing.status === 'pending' && existing.requested_by === player.id) {
    throw new AppError('FORBIDDEN', '只有被申请方可以处理好友申请');
  }

  if (existing.status !== 'pending') {
    const mailVersion = await resolveResponderMails(deps, {
      player,
      requesterPlayerId: input.requesterPlayerId,
      nowMs,
    });
    const view = resolveFriendRelationView(player.id, existing, nowMs);
    return { serverTime: nowMs, friendStatus: view.friendStatus, mailVersion };
  }

  const next = input.accept
    ? { status: 'accepted' as const, decided_at: nowMs, cooldown_until: null }
    : {
        status: 'rejected' as const,
        decided_at: nowMs,
        cooldown_until: nowMs + FRIEND_COOLDOWN_MS,
      };
  const updated = await deps.repository.tryUpdateFriendship({
    id: existing.id,
    expectedStatus: 'pending',
    expectedRequestedBy: input.requesterPlayerId,
    next,
  });
  const finalDoc = updated
    ? { ...existing, ...next }
    : await deps.repository.findFriendship(player.id, input.requesterPlayerId);
  if (!finalDoc) {
    throw new AppError('NOT_FOUND', '好友申请不存在');
  }
  const mailVersion = await resolveResponderMails(deps, {
    player,
    requesterPlayerId: input.requesterPlayerId,
    nowMs,
  });
  const view = resolveFriendRelationView(player.id, finalDoc, nowMs);
  return { serverTime: nowMs, friendStatus: view.friendStatus, mailVersion };
}

/** 受邀新玩家成功建城后自动建立 accepted 好友关系（幂等并清理双向残留申请信）。 */
export async function executeEnsureAcceptedFriendshipFromInvite(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  inviterPlayerId: string,
  inviteePlayerId: string,
): Promise<void> {
  if (inviterPlayerId === inviteePlayerId) return;
  const nowMs = deps.now();
  const [playerA, playerB] = orderedPlayerPair(inviterPlayerId, inviteePlayerId);
  const created = await deps.repository.tryCreateFriendship({
    id: makeOrderedPairId(playerA, playerB),
    player_a: playerA,
    player_b: playerB,
    status: 'accepted',
    requested_by: inviterPlayerId,
    source: 'invite',
    requested_at: nowMs,
    decided_at: nowMs,
    cooldown_until: null,
  });
  if (!created) {
    const existing = await deps.repository.findFriendship(inviterPlayerId, inviteePlayerId);
    if (existing && existing.status !== 'accepted') {
      await deps.repository.tryUpdateFriendship({
        id: existing.id,
        expectedStatus: existing.status,
        next: { status: 'accepted', source: 'invite', decided_at: nowMs, cooldown_until: null },
      });
    }
  }
  await Promise.all([
    deps.ports.resolveMailById(
      makeFriendRequestMailId(inviterPlayerId, inviteePlayerId),
      inviteePlayerId,
      nowMs,
      nowMs + MAIL_RETENTION_MS,
      { kind: 'friend_request', requesterPlayerId: inviterPlayerId },
    ),
    deps.ports.resolveMailById(
      makeFriendRequestMailId(inviteePlayerId, inviterPlayerId),
      inviterPlayerId,
      nowMs,
      nowMs + MAIL_RETENTION_MS,
      { kind: 'friend_request', requesterPlayerId: inviteePlayerId },
    ),
  ]);
}

function toFriendCurrentCity(
  city: WorldSocialCityRecord,
  slotCtx: LoadedSlotContext,
  avatarId: number,
): FriendCurrentCity {
  return {
    cityId: city.id,
    name: resolvePublicDisplayCityName(city, avatarId),
    nameStatus: city.name_status,
    level: city.level,
    population: city.population ?? 0,
    regionId: slotCtx.region.id,
    regionName: slotCtx.region.name,
    climate: slotCtx.region.climate,
    syncSeq: city.sync_seq,
    hasVisitSnapshot: Boolean(city.visit_file),
    terrainFileId: resolveSlotTerrainFileId(slotCtx),
    terrainCacheKey: buildTerrainCacheKey(
      slotCtx.country.seq,
      slotCtx.slot.terrain_version,
      slotCtx.slot.id,
    ),
    terrainVersion: slotCtx.slot.terrain_version,
  };
}

function toFriendHistoryCity(
  city: WorldSocialCityRecord,
  slotCtx: LoadedSlotContext,
  avatarId: number,
): FriendHistoryCity {
  return {
    cityId: city.id,
    name: resolvePublicDisplayCityName(city, avatarId),
    nameStatus: city.name_status,
    level: city.level,
    population: city.population ?? 0,
    endedAt: city.ended_at ?? city.last_sync_at,
    endReason: normalizeCityEndReason(city.end_reason),
    regionName: slotCtx.region.name,
    climate: slotCtx.region.climate,
    syncSeq: city.sync_seq,
    hasVisitSnapshot: Boolean(city.visit_file),
    terrainFileId: resolveSlotTerrainFileId(slotCtx),
    terrainCacheKey: buildTerrainCacheKey(
      slotCtx.country.seq,
      slotCtx.slot.terrain_version,
      slotCtx.slot.id,
    ),
    terrainVersion: slotCtx.slot.terrain_version,
  };
}

function buildFriendSummary(
  friend: WorldSocialPlayerRecord,
  cities: readonly WorldSocialCityRecord[],
  slotContexts: ReadonlyMap<string, LoadedSlotContext>,
): FriendSummary {
  const activeDoc = cities.find((c) => c.status === 'active');
  const activeCtx = activeDoc ? slotContexts.get(activeDoc.slot_id) : undefined;
  const historyCities: FriendHistoryCity[] = cities
    .filter((c) => c.status === 'history')
    .sort((a, b) => (b.ended_at ?? b.last_sync_at) - (a.ended_at ?? a.last_sync_at))
    .flatMap((doc) => {
      const ctx = slotContexts.get(doc.slot_id);
      return ctx ? [toFriendHistoryCity(doc, ctx, friend.avatar_id)] : [];
    });
  return {
    playerId: friend.id,
    nickname: resolvePublicNickname(friend),
    avatarId: friend.avatar_id,
    ...(activeDoc && activeCtx
      ? { currentCity: toFriendCurrentCity(activeDoc, activeCtx, friend.avatar_id) }
      : {}),
    historyCities,
  };
}

function groupFriendCitiesByPlayer(
  allCities: readonly WorldSocialCityRecord[],
  activePlayerById: ReadonlyMap<string, WorldSocialPlayerRecord>,
): { citiesByPlayer: Map<string, WorldSocialCityRecord[]>; neededSlotIds: string[] } {
  const citiesByPlayer = new Map<string, WorldSocialCityRecord[]>();
  const neededSlotIds: string[] = [];
  for (const city of allCities) {
    if (!activePlayerById.has(city.player_id)) continue;
    if (city.status !== 'active' && city.status !== 'history') continue;
    const list = citiesByPlayer.get(city.player_id) ?? [];
    list.push(city);
    citiesByPlayer.set(city.player_id, list);
    neededSlotIds.push(city.slot_id);
  }
  return { citiesByPlayer, neededSlotIds };
}

/** 批量拉取全部已确认好友及其公开城市摘要（单次批量读，杜绝 N+1，过滤已注销玩家）。 */
export async function executeFriendList(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  player: Pick<WorldSocialPlayerRecord, 'id' | 'status'>,
): Promise<FriendListResult> {
  assertActiveSocialPlayer(player);
  const nowMs = deps.now();
  const accepted = await deps.repository.listFriendshipsByPlayer(player.id, 'accepted');
  if (accepted.length === 0) {
    return { serverTime: nowMs, friends: [] };
  }

  const ordered = [...accepted].sort(
    (a, b) =>
      (b.decided_at ?? b.requested_at) - (a.decided_at ?? a.requested_at) ||
      a.id.localeCompare(b.id),
  );
  const friendIds = ordered.map((f) => (f.player_a === player.id ? f.player_b : f.player_a));
  const [friendPlayers, allCities] = await Promise.all([
    deps.ports.findPlayersByIds(friendIds),
    deps.ports.listCitiesByPlayerIds(friendIds),
  ]);

  const activePlayerById = new Map<string, WorldSocialPlayerRecord>(
    friendPlayers.filter((fp) => fp.status !== 'deleting').map((fp) => [fp.id, fp]),
  );
  const { citiesByPlayer, neededSlotIds } = groupFriendCitiesByPlayer(allCities, activePlayerById);
  const slotContexts = await loadSlotContextsMap(deps.repository, neededSlotIds);
  const friends = friendIds.flatMap((friendId) => {
    const friend = activePlayerById.get(friendId);
    return friend
      ? [buildFriendSummary(friend, citiesByPlayer.get(friendId) ?? [], slotContexts)]
      : [];
  });
  return { serverTime: nowMs, friends };
}

/** 批量查询调用者与一组目标玩家的好友关系状态（供 city.neighbors 与 regionMap 共用）。 */
export async function loadFriendRelationsMap(
  repository: WorldRepository,
  selfPlayerId: string,
  targetPlayerIds: readonly string[],
  nowMs: number,
): Promise<Map<string, ReturnType<typeof resolveFriendRelationView>>> {
  const uniqueTargets = Array.from(new Set(targetPlayerIds.filter((id) => id !== selfPlayerId)));
  if (uniqueTargets.length === 0) return new Map();
  const docs = await repository.listFriendshipsWithTargets(selfPlayerId, uniqueTargets);
  const docByTarget = new Map<string, FriendshipDoc>();
  for (const doc of docs) {
    const otherId = doc.player_a === selfPlayerId ? doc.player_b : doc.player_a;
    docByTarget.set(otherId, doc);
  }
  const out = new Map<string, ReturnType<typeof resolveFriendRelationView>>();
  for (const targetId of uniqueTargets) {
    out.set(
      targetId,
      resolveFriendRelationView(selfPlayerId, docByTarget.get(targetId) ?? null, nowMs),
    );
  }
  return out;
}
