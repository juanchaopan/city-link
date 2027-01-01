/**
 * 社交、地区/全国地图、邀请留位与好友参观控制器（无 Pixi/DOM 依赖）。
 *
 * - I1 / I1b 地区地图：拉取 `world.regionMap`，维护互斥选中态（城市气泡 / 已留位气泡 / 好友浮层）与 3/3 提示；
 * - S3 邀请留位：联网校验 → `invite.create`（支持本人已留位格 3/3 下幂等复用）→ `shareInviteCard` → 更新占位态；
 * - I2 全国地图：按需拉取 `world.countryMap`，维护选中地区小签；
 * - 好友申请/审批（G4b / I1 / I3c / H1）：同步更新地区图、参观态、四邻缓存与站内信计数；
 * - 按需缩略图 LRU 缓存（上限 12 座城，按 `cityId:syncSeq` 索引），打开 I1 不主动拉取任何快照；
 * - I3 / I3a / I3b 参观模式：按模式下载地形与临时快照链接并解码 `CTVS v1`，支持 I3a → I3 切换与返回原页。
 */

import type {
  CityVisitResult,
  FriendRelationStatus,
  FriendSummary,
  InviteCreateResult,
  RegionMapSlotCity,
  VisitMode,
  WorldCountryMapResult,
  WorldRegionMapResult,
} from '@city-link/protocol';
import { decodeVisitSnapshot, type VisitSnapshotData } from '@city-link/sim';
import { decodeTerrain, type TerrainData } from '@city-link/terrain/codec';
import { formatUserFacingError, toGameClientError } from '../net/game-client';
import {
  type FriendCityMedia,
  type FriendCityPreviewState,
  type InviteSlotOutcome,
  type LastInviteShareFeedback,
  MAX_FRIEND_PREVIEW_CACHE_ENTRIES,
  type OpenVisitOutcome,
  type RegionMapSelection,
  type RespondFriendRequestOutcome,
  type SendFriendRequestOutcome,
  type SocialInviteShareResult,
  type SocialMapActiveView,
  type SocialMapController,
  type SocialMapControllerOptions,
  type SocialMapViewModel,
  type VisitReturnTarget,
  type VisitViewState,
} from './social-map-types';
import { createStore, type Store } from './store';

export * from './social-map-types';

const DEFAULT_COOLDOWN_DAYS = 7;

interface SocialMapRuntime {
  readonly options: SocialMapControllerOptions;
  readonly store: Store<SocialMapViewModel>;
  activeView: SocialMapActiveView;
  regionMap: WorldRegionMapResult | null;
  regionMapLoading: boolean;
  regionMapError: string | null;
  regionMapOffline: boolean;
  selection: RegionMapSelection;
  holdLimitHintVisible: boolean;
  invitingSlotId: string | null;
  lastShareFeedback: LastInviteShareFeedback | null;
  countryMap: WorldCountryMapResult | null;
  countryMapLoading: boolean;
  countryMapError: string | null;
  selectedCountryRegionId: string | null;
  friends: FriendSummary[];
  readonly friendPreviews: Map<string, FriendCityPreviewState>;
  readonly mediaCache: Map<string, FriendCityMedia>;
  readonly inFlightPreviews: Map<string, Promise<FriendCityPreviewState>>;
  readonly friendActionInFlight: Set<string>;
  visit: VisitViewState | null;
  notice: string | null;
  regionRequestGen: number;
  countryRequestGen: number;
  visitRequestGen: number;
  friendsRequestGen: number;
  resetGen: number;
  disposed: boolean;
}

function makeMediaCacheKey(cityId: string, syncSeq: number): string {
  return `${cityId}:${String(Math.max(0, Math.trunc(syncSeq)))}`;
}

function getLruMedia(
  cache: Map<string, FriendCityMedia>,
  cityId: string,
  syncSeq: number,
): FriendCityMedia | null {
  const key = makeMediaCacheKey(cityId, syncSeq);
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function putLruMedia(cache: Map<string, FriendCityMedia>, media: FriendCityMedia): void {
  const key = makeMediaCacheKey(media.cityId, media.syncSeq);
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_FRIEND_PREVIEW_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, media);
}

function buildViewModel(rt: SocialMapRuntime): SocialMapViewModel {
  const friendPreviews: Record<string, FriendCityPreviewState> = {};
  for (const [cityId, state] of rt.friendPreviews) {
    friendPreviews[cityId] = state;
  }
  return {
    activeView: rt.activeView,
    regionMap: rt.regionMap,
    regionMapLoading: rt.regionMapLoading,
    regionMapError: rt.regionMapError,
    regionMapOffline: rt.regionMapOffline,
    selection: rt.selection,
    holdLimitHintVisible: rt.holdLimitHintVisible,
    invitingSlotId: rt.invitingSlotId,
    lastShareFeedback: rt.lastShareFeedback,
    countryMap: rt.countryMap,
    countryMapLoading: rt.countryMapLoading,
    countryMapError: rt.countryMapError,
    selectedCountryRegionId: rt.selectedCountryRegionId,
    friends: rt.friends,
    friendPreviews,
    friendActionInFlightIds: Array.from(rt.friendActionInFlight),
    visit: rt.visit,
    notice: rt.notice,
  };
}

function publish(rt: SocialMapRuntime): SocialMapViewModel {
  const vm = buildViewModel(rt);
  if (!rt.disposed) {
    rt.store.set(vm);
  }
  return vm;
}

function isDisposed(rt: SocialMapRuntime): boolean {
  return rt.disposed;
}

function isStaleGen(rt: SocialMapRuntime, currentGen: number, expectedGen: number): boolean {
  return rt.disposed || currentGen !== expectedGen;
}

function patchCityFriendFields(
  city: RegionMapSlotCity,
  friendStatus: FriendRelationStatus,
  cooldownDaysLeft?: number,
): RegionMapSlotCity {
  const next: RegionMapSlotCity = { ...city, friendStatus };
  if (cooldownDaysLeft !== undefined) {
    next.friendCooldownDaysLeft = cooldownDaysLeft;
  } else {
    delete next.friendCooldownDaysLeft;
  }
  return next;
}

function applyFriendStatusToLocalState(
  rt: SocialMapRuntime,
  targetPlayerId: string,
  friendStatus: FriendRelationStatus,
  cooldownDaysLeft?: number,
): void {
  if (rt.regionMap) {
    rt.regionMap = {
      ...rt.regionMap,
      slots: rt.regionMap.slots.map((slot) =>
        slot.city?.playerId === targetPlayerId
          ? {
              ...slot,
              city: patchCityFriendFields(slot.city, friendStatus, cooldownDaysLeft),
            }
          : slot,
      ),
    };
  }
  if (rt.selection.kind === 'city' && rt.selection.city.playerId === targetPlayerId) {
    rt.selection = {
      ...rt.selection,
      city: patchCityFriendFields(rt.selection.city, friendStatus, cooldownDaysLeft),
    };
  }
  if (rt.visit?.meta?.playerId === targetPlayerId) {
    const nextMeta: CityVisitResult = { ...rt.visit.meta, friendStatus };
    if (cooldownDaysLeft !== undefined) {
      nextMeta.friendCooldownDaysLeft = cooldownDaysLeft;
    } else {
      delete nextMeta.friendCooldownDaysLeft;
    }
    rt.visit = { ...rt.visit, meta: nextMeta };
  }
  rt.options.onFriendStatusChanged?.(targetPlayerId, friendStatus, cooldownDaysLeft);
}

function findKnownCooldownDays(rt: SocialMapRuntime, targetPlayerId: string): number {
  const slotCity = rt.regionMap?.slots.find((s) => s.city?.playerId === targetPlayerId)?.city;
  if (slotCity?.friendCooldownDaysLeft !== undefined) return slotCity.friendCooldownDaysLeft;
  if (
    rt.visit?.meta?.playerId === targetPlayerId &&
    rt.visit.meta.friendCooldownDaysLeft !== undefined
  ) {
    return rt.visit.meta.friendCooldownDaysLeft;
  }
  return DEFAULT_COOLDOWN_DAYS;
}

function evictCityMediaCache(rt: SocialMapRuntime, cityId: string): void {
  const prefix = `${cityId}:`;
  for (const key of Array.from(rt.mediaCache.keys())) {
    if (key.startsWith(prefix)) {
      rt.mediaCache.delete(key);
    }
  }
}

function pruneFriendListByCityId(
  friends: readonly FriendSummary[],
  cityId: string,
): { readonly friends: FriendSummary[]; readonly pruned: boolean } {
  let pruned = false;
  const nextFriends: FriendSummary[] = [];
  for (const friend of friends) {
    const nextHistory = friend.historyCities.filter((hc) => hc.cityId !== cityId);
    const currentRemoved = friend.currentCity?.cityId === cityId;
    if (nextHistory.length === friend.historyCities.length && !currentRemoved) {
      nextFriends.push(friend);
      continue;
    }
    pruned = true;
    const nextFriend: FriendSummary = { ...friend, historyCities: nextHistory };
    if (currentRemoved) {
      delete nextFriend.currentCity;
    }
    nextFriends.push(nextFriend);
  }
  return { friends: nextFriends, pruned };
}

function pruneDeletedFriendCity(rt: SocialMapRuntime, cityId: string): void {
  const friendsPruned = pruneFriendListByCityId(rt.friends, cityId);
  if (friendsPruned.pruned) {
    rt.friends = friendsPruned.friends;
  }
  if (rt.regionMap) {
    const regionPruned = pruneFriendListByCityId(rt.regionMap.friends, cityId);
    if (regionPruned.pruned) {
      rt.regionMap = { ...rt.regionMap, friends: regionPruned.friends };
    }
  }
  rt.friendPreviews.delete(cityId);
  evictCityMediaCache(rt, cityId);
}

async function downloadAndDecodeVisitTerrain(
  rt: SocialMapRuntime,
  meta: Pick<CityVisitResult, 'terrainFileId' | 'terrainCacheKey'>,
): Promise<TerrainData | null> {
  try {
    const bytes = await rt.options.client.downloadTerrain(meta.terrainFileId, meta.terrainCacheKey);
    try {
      return decodeTerrain(bytes);
    } catch {
      rt.options.client.evictTerrainCache(meta.terrainCacheKey);
      return null;
    }
  } catch {
    return null;
  }
}

async function downloadAndDecodeVisitSnapshot(
  rt: SocialMapRuntime,
  visitSnapshotUrl: string | null | undefined,
): Promise<VisitSnapshotData | null> {
  if (!visitSnapshotUrl) return null;
  const downloader = rt.options.downloadTempFile ?? rt.options.client.downloadTempFile;
  if (!downloader) return null;
  try {
    const bytes = await downloader(visitSnapshotUrl);
    return decodeVisitSnapshot(bytes);
  } catch {
    return null;
  }
}

async function loadVisitMediaFromMeta(
  rt: SocialMapRuntime,
  meta: CityVisitResult,
  expectedResetGen: number,
): Promise<{ readonly terrain: TerrainData | null; readonly snapshot: VisitSnapshotData | null }> {
  if (meta.mode === 'grey') {
    const terrain = await downloadAndDecodeVisitTerrain(rt, meta);
    return { terrain, snapshot: null };
  }
  const cached = getLruMedia(rt.mediaCache, meta.cityId, meta.syncSeq);
  if (cached) {
    return { terrain: cached.terrain, snapshot: cached.snapshot };
  }
  const [terrain, snapshot] = await Promise.all([
    downloadAndDecodeVisitTerrain(rt, meta),
    downloadAndDecodeVisitSnapshot(rt, meta.visitSnapshotUrl),
  ]);
  if (!isStaleGen(rt, rt.resetGen, expectedResetGen)) {
    putLruMedia(rt.mediaCache, {
      cityId: meta.cityId,
      syncSeq: meta.syncSeq,
      terrain,
      snapshot,
    });
  }
  return { terrain, snapshot };
}

function isSelfHoldSlot(map: WorldRegionMapResult | null, slotId: string): boolean {
  if (!map) return false;
  const inRegion = map.slots.find((slot) => slot.slotId === slotId);
  if (inRegion?.inviteHold?.isSelf) return true;
  const cross = map.crossRegionInviteSlots.find((slot) => slot.slotId === slotId);
  return Boolean(cross?.inviteHold?.isSelf);
}

function applyInviteResultToRegionMap(rt: SocialMapRuntime, invite: InviteCreateResult): void {
  if (!rt.regionMap) return;
  const hold = {
    isSelf: true,
    expiresAt: invite.expiresAt,
    code: invite.code,
  };
  rt.regionMap = {
    ...rt.regionMap,
    activeHoldCount: invite.activeHoldCount,
    maxHoldCount: invite.maxHoldCount,
    slots: rt.regionMap.slots.map((slot) =>
      slot.slotId === invite.targetSlotId ? { ...slot, inviteHold: hold, canInvite: false } : slot,
    ),
    crossRegionInviteSlots: rt.regionMap.crossRegionInviteSlots.map((slot) =>
      slot.slotId === invite.targetSlotId ? { ...slot, inviteHold: hold, canInvite: false } : slot,
    ),
  };
}

function beginRegionMapLoad(rt: SocialMapRuntime, activateView: boolean): number {
  const reqGen = ++rt.regionRequestGen;
  if (activateView) {
    rt.activeView = 'region';
    rt.selection = { kind: 'none' };
    rt.holdLimitHintVisible = false;
  }
  rt.regionMapOffline = false;
  rt.regionMapLoading = true;
  rt.regionMapError = null;
  publish(rt);
  return reqGen;
}

function findHoldInRegionMap(
  nextMap: WorldRegionMapResult,
  slotId: string,
  isCrossRegion: boolean,
) {
  const list = isCrossRegion ? nextMap.crossRegionInviteSlots : nextMap.slots;
  return list.find((item) => item.slotId === slotId)?.inviteHold;
}

function reconcileSelectionWithRegionMap(
  rt: SocialMapRuntime,
  nextMap: WorldRegionMapResult,
): void {
  const sel = rt.selection;
  if (sel.kind === 'none') return;
  if (sel.kind === 'city') {
    const city = nextMap.slots.find((item) => item.slotId === sel.slotId)?.city;
    rt.selection = city ? { kind: 'city', slotId: sel.slotId, city } : { kind: 'none' };
    return;
  }
  if (sel.kind === 'hold') {
    const hold = findHoldInRegionMap(nextMap, sel.slotId, sel.isCrossRegion);
    rt.selection = hold ? { ...sel, hold } : { kind: 'none' };
    return;
  }
  if (!nextMap.friends.some((item) => item.playerId === sel.playerId)) {
    rt.selection = { kind: 'none' };
  }
}

async function runLoadRegionMap(
  rt: SocialMapRuntime,
  regionId: string | undefined,
  activateView: boolean,
): Promise<boolean> {
  if (isDisposed(rt)) return false;
  if (!rt.options.getIsOnline()) {
    rt.regionRequestGen += 1;
    rt.regionMapOffline = true;
    rt.regionMapLoading = false;
    rt.regionMapError = '需要联网才能查看地区地图';
    rt.notice = '需要联网才能查看地区地图';
    publish(rt);
    return false;
  }

  const reqGen = beginRegionMapLoad(rt, activateView);
  try {
    const res = await rt.options.client.getRegionMap(regionId);
    if (isStaleGen(rt, rt.regionRequestGen, reqGen)) return false;
    rt.regionMap = res;
    rt.friends = res.friends.slice();
    reconcileSelectionWithRegionMap(rt, res);
    rt.regionMapLoading = false;
    rt.regionMapError = null;
    rt.regionMapOffline = false;
    publish(rt);
    return true;
  } catch (rawError) {
    if (isStaleGen(rt, rt.regionRequestGen, reqGen)) return false;
    const err = toGameClientError(rawError, '地区地图加载失败，请稍后重试');
    rt.regionMapLoading = false;
    rt.regionMapOffline = err.kind === 'network' || err.kind === 'timeout';
    rt.regionMapError = formatUserFacingError(err, '地区地图加载失败，请稍后重试');
    rt.options.onServerError?.(err);
    publish(rt);
    return false;
  }
}

async function runOpenCountryMap(rt: SocialMapRuntime): Promise<boolean> {
  if (isDisposed(rt)) return false;
  if (!rt.options.getIsOnline()) {
    rt.countryRequestGen += 1;
    rt.countryMapLoading = false;
    rt.countryMapError = '需要联网才能查看全国地图';
    rt.notice = '需要联网才能查看全国地图';
    publish(rt);
    return false;
  }

  const reqGen = ++rt.countryRequestGen;
  rt.activeView = 'country';
  rt.selectedCountryRegionId = null;
  rt.countryMapLoading = true;
  rt.countryMapError = null;
  publish(rt);

  try {
    const res = await rt.options.client.getCountryMap();
    if (isStaleGen(rt, rt.countryRequestGen, reqGen)) return false;
    rt.countryMap = res;
    rt.countryMapLoading = false;
    rt.countryMapError = null;
    publish(rt);
    return true;
  } catch (rawError) {
    if (isStaleGen(rt, rt.countryRequestGen, reqGen)) return false;
    const err = toGameClientError(rawError, '全国地图加载失败，请稍后重试');
    rt.countryMapLoading = false;
    rt.countryMapError = formatUserFacingError(err, '全国地图加载失败，请稍后重试');
    rt.options.onServerError?.(err);
    publish(rt);
    return false;
  }
}

async function invokeShareInvite(
  rt: SocialMapRuntime,
  invite: InviteCreateResult,
): Promise<SocialInviteShareResult> {
  const query = `invite=${invite.code}`;
  if (!rt.options.shareInviteCard) {
    return { shared: true, query };
  }
  try {
    return await rt.options.shareInviteCard({
      code: invite.code,
      title: invite.shareTitle,
    });
  } catch {
    return { shared: false, query };
  }
}

function mapInviteCreateError(rt: SocialMapRuntime, rawError: unknown): InviteSlotOutcome {
  const err = toGameClientError(rawError, '邀请失败，请稍后重试');
  rt.options.onServerError?.(err);
  if (err.code === 'HOLD_LIMIT_REACHED') {
    rt.holdLimitHintVisible = true;
    rt.notice = '当前留位已满（3/3）';
    void runLoadRegionMap(rt, rt.regionMap?.region.id, false);
    return { ok: false, reason: 'hold_limit', message: '3/3', error: err };
  }
  if (err.code === 'SLOT_UNAVAILABLE') {
    const message = formatUserFacingError(err, '该位置已被占用或留位');
    rt.notice = message;
    void runLoadRegionMap(rt, rt.regionMap?.region.id, false);
    return { ok: false, reason: 'slot_unavailable', message, error: err };
  }
  if (err.code === 'NO_ADJACENT_FREE_SLOT') {
    const message = formatUserFacingError(err, '当前城市周围没有可邀请的空位');
    rt.notice = message;
    return { ok: false, reason: 'no_slot', message, error: err };
  }
  const message = formatUserFacingError(err, '邀请失败，请稍后重试');
  rt.notice = message;
  return { ok: false, reason: 'error', message, error: err };
}

function checkPreInviteGuards(
  rt: SocialMapRuntime,
  targetSlotId: string | undefined,
): InviteSlotOutcome | null {
  if (!rt.options.getIsOnline()) {
    rt.notice = '需要联网才能邀请好友';
    publish(rt);
    return { ok: false, reason: 'offline', message: '需要联网才能邀请好友' };
  }
  if (rt.invitingSlotId !== null) {
    return { ok: false, reason: 'in_flight', message: '正在生成邀请卡片，请稍候' };
  }
  if (
    targetSlotId !== undefined &&
    rt.regionMap !== null &&
    rt.regionMap.activeHoldCount >= rt.regionMap.maxHoldCount &&
    !isSelfHoldSlot(rt.regionMap, targetSlotId)
  ) {
    rt.holdLimitHintVisible = true;
    publish(rt);
    return { ok: false, reason: 'hold_limit', message: '3/3' };
  }
  return null;
}

async function runInviteSlot(
  rt: SocialMapRuntime,
  targetSlotId?: string,
): Promise<InviteSlotOutcome> {
  const blocked = checkPreInviteGuards(rt, targetSlotId);
  if (blocked) return blocked;

  const resetGen = rt.resetGen;
  rt.invitingSlotId = targetSlotId ?? '__auto__';
  rt.holdLimitHintVisible = false;
  publish(rt);
  try {
    const invite = await rt.options.client.createInvite(targetSlotId);
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    const share = await invokeShareInvite(rt, invite);
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    applyInviteResultToRegionMap(rt, invite);
    rt.lastShareFeedback = {
      code: invite.code,
      targetSlotId: invite.targetSlotId,
      shareTitle: invite.shareTitle,
      reused: invite.reused,
      shared: share.shared,
    };
    return { ok: true, invite, share };
  } catch (rawError) {
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    return mapInviteCreateError(rt, rawError);
  } finally {
    if (!isStaleGen(rt, rt.resetGen, resetGen)) {
      rt.invitingSlotId = null;
      publish(rt);
    }
  }
}

async function runRefreshFriends(rt: SocialMapRuntime): Promise<boolean> {
  if (isDisposed(rt) || !rt.options.getIsOnline()) return false;
  const resetGen = rt.resetGen;
  const reqGen = ++rt.friendsRequestGen;
  try {
    const res = await rt.options.client.listFriends();
    if (isStaleGen(rt, rt.resetGen, resetGen) || rt.friendsRequestGen !== reqGen) return false;
    rt.friends = res.friends.slice();
    if (rt.regionMap) {
      rt.regionMap = { ...rt.regionMap, friends: res.friends.slice() };
    }
    publish(rt);
    return true;
  } catch (rawError) {
    if (isStaleGen(rt, rt.resetGen, resetGen) || rt.friendsRequestGen !== reqGen) return false;
    const err = toGameClientError(rawError, '刷新好友列表失败');
    rt.options.onServerError?.(err);
    return false;
  }
}

function checkFriendActionPreconditions(
  rt: SocialMapRuntime,
  playerId: string,
  offlineMessage: string,
  inFlightMessage: string,
): {
  readonly ok: false;
  readonly reason: 'offline' | 'in_flight';
  readonly message: string;
} | null {
  if (!rt.options.getIsOnline()) {
    rt.notice = offlineMessage;
    publish(rt);
    return { ok: false, reason: 'offline', message: offlineMessage };
  }
  if (rt.friendActionInFlight.has(playerId)) {
    return { ok: false, reason: 'in_flight', message: inFlightMessage };
  }
  return null;
}

function handleSendFriendRequestError(
  rt: SocialMapRuntime,
  targetPlayerId: string,
  rawError: unknown,
): SendFriendRequestOutcome {
  const err = toGameClientError(rawError, '发送好友申请失败，请稍后重试');
  rt.options.onServerError?.(err);
  if (err.code === 'FRIEND_REQUEST_COOLDOWN') {
    const days = findKnownCooldownDays(rt, targetPlayerId);
    applyFriendStatusToLocalState(rt, targetPlayerId, 'cooldown', days);
    const message = formatUserFacingError(err, '对方刚拒绝了你的申请，请稍后再试');
    rt.notice = message;
    return { ok: false, reason: 'cooldown', cooldownDaysLeft: days, message, error: err };
  }
  const message = formatUserFacingError(err, '发送好友申请失败，请稍后重试');
  rt.notice = message;
  return { ok: false, reason: 'error', message, error: err };
}

async function runSendFriendRequest(
  rt: SocialMapRuntime,
  targetPlayerId: string,
): Promise<SendFriendRequestOutcome> {
  const blocked = checkFriendActionPreconditions(
    rt,
    targetPlayerId,
    '需要联网才能加好友',
    '正在提交中，请稍候',
  );
  if (blocked) return blocked;

  const resetGen = rt.resetGen;
  rt.friendActionInFlight.add(targetPlayerId);
  publish(rt);
  try {
    const res = await rt.options.client.requestFriend(targetPlayerId);
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    applyFriendStatusToLocalState(rt, targetPlayerId, res.friendStatus, res.cooldownDaysLeft);
    if (res.friendStatus === 'accepted') {
      void runRefreshFriends(rt);
    }
    return {
      ok: true,
      friendStatus: res.friendStatus,
      ...(res.cooldownDaysLeft !== undefined ? { cooldownDaysLeft: res.cooldownDaysLeft } : {}),
    };
  } catch (rawError) {
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    return handleSendFriendRequestError(rt, targetPlayerId, rawError);
  } finally {
    if (!isStaleGen(rt, rt.resetGen, resetGen)) {
      rt.friendActionInFlight.delete(targetPlayerId);
      publish(rt);
    }
  }
}

function handleRespondFriendRequestError(
  rt: SocialMapRuntime,
  rawError: unknown,
): RespondFriendRequestOutcome {
  const err = toGameClientError(rawError, '处理好友申请失败，请稍后重试');
  rt.options.onServerError?.(err);
  const message = formatUserFacingError(err, '处理好友申请失败，请稍后重试');
  rt.notice = message;
  return { ok: false, reason: 'error', message, error: err };
}

async function runRespondFriendRequest(
  rt: SocialMapRuntime,
  requesterPlayerId: string,
  accept: boolean,
  mailId?: string,
): Promise<RespondFriendRequestOutcome> {
  const blocked = checkFriendActionPreconditions(
    rt,
    requesterPlayerId,
    '需要联网才能处理好友申请',
    '正在处理中，请稍候',
  );
  if (blocked) return blocked;

  const resetGen = rt.resetGen;
  rt.friendActionInFlight.add(requesterPlayerId);
  publish(rt);
  try {
    const res = await rt.options.client.respondFriend({
      requesterPlayerId,
      accept,
      ...(mailId !== undefined ? { mailId } : {}),
    });
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    applyFriendStatusToLocalState(rt, requesterPlayerId, res.friendStatus);
    rt.options.onMailVersionUpdated?.(res.mailVersion);
    if (accept || res.friendStatus === 'accepted') {
      void runRefreshFriends(rt);
    }
    return { ok: true, friendStatus: res.friendStatus, mailVersion: res.mailVersion };
  } catch (rawError) {
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return { ok: false, reason: 'error', message: '控制器已重置' };
    }
    return handleRespondFriendRequestError(rt, rawError);
  } finally {
    if (!isStaleGen(rt, rt.resetGen, resetGen)) {
      rt.friendActionInFlight.delete(requesterPlayerId);
      publish(rt);
    }
  }
}

function findFriendCitySyncSeq(rt: SocialMapRuntime, cityId: string): number | undefined {
  for (const friend of rt.friends) {
    if (friend.currentCity?.cityId === cityId) return friend.currentCity.syncSeq;
    const hist = friend.historyCities.find((hc) => hc.cityId === cityId);
    if (hist) return hist.syncSeq;
  }
  return undefined;
}

function makePreviewErrorState(
  cityId: string,
  syncSeq: number,
  mode: 'full' | 'history',
  error: string,
): FriendCityPreviewState {
  return { cityId, syncSeq, mode, status: 'error', snapshot: null, terrain: null, error };
}

interface FetchPreviewParams {
  readonly cityId: string;
  readonly mode: 'full' | 'history';
  readonly syncSeqHint: number;
  readonly resetGen: number;
}

async function fetchFriendCityPreview(
  rt: SocialMapRuntime,
  params: FetchPreviewParams,
): Promise<FriendCityPreviewState> {
  const { cityId, mode, syncSeqHint, resetGen } = params;
  try {
    const meta = await rt.options.client.visitCity({ cityId, mode });
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return makePreviewErrorState(cityId, syncSeqHint, mode, '预览请求已取消');
    }
    const media = await loadVisitMediaFromMeta(rt, meta, resetGen);
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return makePreviewErrorState(cityId, syncSeqHint, mode, '预览请求已取消');
    }
    const ready: FriendCityPreviewState = {
      cityId,
      syncSeq: meta.syncSeq,
      mode,
      status: 'ready',
      snapshot: media.snapshot,
      terrain: media.terrain,
      error: null,
    };
    rt.friendPreviews.set(cityId, ready);
    publish(rt);
    return ready;
  } catch (rawError) {
    if (isStaleGen(rt, rt.resetGen, resetGen)) {
      return makePreviewErrorState(cityId, syncSeqHint, mode, '预览请求已取消');
    }
    const err = toGameClientError(rawError, '城市缩略图加载失败');
    if (err.code === 'NOT_FOUND') {
      pruneDeletedFriendCity(rt, cityId);
      rt.notice = mode === 'history' ? '该历史城市已被删除' : '该城市已结束或暂不可访问';
    }
    const failed = makePreviewErrorState(
      cityId,
      syncSeqHint,
      mode,
      formatUserFacingError(err, '城市缩略图加载失败'),
    );
    if (err.code !== 'NOT_FOUND') {
      rt.friendPreviews.set(cityId, failed);
    }
    publish(rt);
    return failed;
  }
}

function tryReadCachedFriendPreview(
  rt: SocialMapRuntime,
  cityId: string,
  mode: 'full' | 'history',
  syncSeqHint: number | undefined,
): FriendCityPreviewState | null {
  if (syncSeqHint === undefined) return null;
  const cached = getLruMedia(rt.mediaCache, cityId, syncSeqHint);
  if (!cached) return null;
  const ready: FriendCityPreviewState = {
    cityId,
    syncSeq: cached.syncSeq,
    mode,
    status: 'ready',
    snapshot: cached.snapshot,
    terrain: cached.terrain,
    error: null,
  };
  rt.friendPreviews.set(cityId, ready);
  publish(rt);
  return ready;
}

async function runLoadFriendCityPreview(
  rt: SocialMapRuntime,
  cityId: string,
  mode: 'full' | 'history',
  knownSyncSeq?: number,
): Promise<FriendCityPreviewState> {
  const syncSeqHint = knownSyncSeq ?? findFriendCitySyncSeq(rt, cityId);
  const cached = tryReadCachedFriendPreview(rt, cityId, mode, syncSeqHint);
  if (cached) return cached;

  const inFlightKey = `${cityId}:${mode}`;
  const inFlight = rt.inFlightPreviews.get(inFlightKey);
  if (inFlight) return inFlight;

  if (!rt.options.getIsOnline()) {
    const offlineState = makePreviewErrorState(
      cityId,
      syncSeqHint ?? 0,
      mode,
      '需要联网才能查看城市缩略图',
    );
    rt.friendPreviews.set(cityId, offlineState);
    publish(rt);
    return offlineState;
  }

  rt.friendPreviews.set(cityId, {
    cityId,
    syncSeq: syncSeqHint ?? 0,
    mode,
    status: 'loading',
    snapshot: null,
    terrain: null,
    error: null,
  });
  publish(rt);

  const resetGen = rt.resetGen;
  const task = fetchFriendCityPreview(rt, {
    cityId,
    mode,
    syncSeqHint: syncSeqHint ?? 0,
    resetGen,
  }).finally(() => {
    if (rt.inFlightPreviews.get(inFlightKey) === task) {
      rt.inFlightPreviews.delete(inFlightKey);
    }
  });
  rt.inFlightPreviews.set(inFlightKey, task);
  return task;
}

function mapVisitErrorOutcome(
  rt: SocialMapRuntime,
  mode: VisitMode,
  rawError: unknown,
): Extract<OpenVisitOutcome, { readonly ok: false }> {
  const err = toGameClientError(rawError, '进入参观失败，请稍后重试');
  rt.options.onServerError?.(err);
  if (err.code === 'FORBIDDEN') {
    const message = '暂无权参观该城市';
    rt.notice = message;
    return { ok: false, reason: 'forbidden', message, error: err };
  }
  if (err.code === 'NOT_FOUND') {
    const message = mode === 'history' ? '该历史城市已被删除' : '该城市已结束或暂不可访问';
    rt.notice = message;
    return { ok: false, reason: 'not_found', message, error: err };
  }
  const message = formatUserFacingError(err, '进入参观失败，请稍后重试');
  rt.notice = message;
  return { ok: false, reason: 'error', message, error: err };
}

function beginVisitLoad(
  rt: SocialMapRuntime,
  cityId: string,
  mode: VisitMode,
  returnTarget: VisitReturnTarget,
): number {
  const reqGen = ++rt.visitRequestGen;
  rt.activeView = 'visit';
  rt.selection = { kind: 'none' };
  rt.holdLimitHintVisible = false;
  rt.visit = {
    cityId,
    mode,
    returnTarget,
    loading: true,
    error: null,
    meta: null,
    terrain: null,
    visitSnapshot: null,
    profilePopoverOpen: false,
  };
  publish(rt);
  return reqGen;
}

function handleOpenVisitError(
  rt: SocialMapRuntime,
  params: {
    readonly cityId: string;
    readonly mode: VisitMode;
    readonly returnTarget: VisitReturnTarget;
  },
  rawError: unknown,
): Extract<OpenVisitOutcome, { readonly ok: false }> {
  const { cityId, mode, returnTarget } = params;
  const outcome = mapVisitErrorOutcome(rt, mode, rawError);
  if (outcome.reason === 'forbidden' || outcome.reason === 'not_found') {
    rt.visit = null;
    rt.activeView = returnTarget === 'region' && rt.regionMap !== null ? 'region' : 'none';
    if (outcome.reason === 'not_found') {
      pruneDeletedFriendCity(rt, cityId);
      void runRefreshFriends(rt);
    }
    publish(rt);
    return outcome;
  }
  rt.visit = {
    cityId,
    mode,
    returnTarget,
    loading: false,
    error: outcome.message,
    meta: null,
    terrain: null,
    visitSnapshot: null,
    profilePopoverOpen: false,
  };
  publish(rt);
  return outcome;
}

async function runOpenVisit(
  rt: SocialMapRuntime,
  cityId: string,
  mode: VisitMode,
  returnTarget: VisitReturnTarget,
): Promise<OpenVisitOutcome> {
  if (!rt.options.getIsOnline()) {
    rt.notice = '需要联网才能参观城市';
    publish(rt);
    return { ok: false, reason: 'offline', message: '需要联网才能参观城市' };
  }

  const resetGen = rt.resetGen;
  const reqGen = beginVisitLoad(rt, cityId, mode, returnTarget);
  try {
    const meta = await rt.options.client.visitCity({ cityId, mode });
    if (isStaleGen(rt, rt.visitRequestGen, reqGen)) {
      return { ok: false, reason: 'stale', message: '参观请求已取消' };
    }
    const media = await loadVisitMediaFromMeta(rt, meta, resetGen);
    if (isStaleGen(rt, rt.visitRequestGen, reqGen)) {
      return { ok: false, reason: 'stale', message: '参观请求已取消' };
    }
    rt.visit = {
      cityId,
      mode: meta.mode,
      returnTarget,
      loading: false,
      error: null,
      meta,
      terrain: media.terrain,
      visitSnapshot: media.snapshot,
      profilePopoverOpen: false,
    };
    publish(rt);
    return { ok: true, meta, terrain: media.terrain, visitSnapshot: media.snapshot };
  } catch (rawError) {
    if (isStaleGen(rt, rt.visitRequestGen, reqGen)) {
      return { ok: false, reason: 'stale', message: '参观请求已取消' };
    }
    return handleOpenVisitError(rt, { cityId, mode, returnTarget }, rawError);
  }
}

function createSelectionActions(rt: SocialMapRuntime) {
  return {
    selectRegionCity(slotId: string) {
      const slot = rt.regionMap?.slots.find((item) => item.slotId === slotId);
      if (!slot?.city) return;
      rt.holdLimitHintVisible = false;
      rt.selection = { kind: 'city', slotId, city: slot.city };
      publish(rt);
    },

    selectRegionHold(slotId: string, isCrossRegion = false) {
      const hold = isCrossRegion
        ? rt.regionMap?.crossRegionInviteSlots.find((item) => item.slotId === slotId)?.inviteHold
        : rt.regionMap?.slots.find((item) => item.slotId === slotId)?.inviteHold;
      if (!hold) return;
      rt.holdLimitHintVisible = false;
      rt.selection = { kind: 'hold', slotId, isCrossRegion, hold };
      publish(rt);
    },

    selectFriend(playerId: string) {
      const friend = rt.friends.find((item) => item.playerId === playerId);
      if (!friend) return;
      rt.holdLimitHintVisible = false;
      rt.selection = { kind: 'friend', playerId };
      publish(rt);
      if (friend.currentCity) {
        void runLoadFriendCityPreview(
          rt,
          friend.currentCity.cityId,
          'full',
          friend.currentCity.syncSeq,
        );
      }
      for (const hc of friend.historyCities) {
        void runLoadFriendCityPreview(rt, hc.cityId, 'history', hc.syncSeq);
      }
    },

    clearSelection() {
      if (rt.selection.kind === 'none') return;
      rt.selection = { kind: 'none' };
      publish(rt);
    },
  };
}

function bumpAllSocialRequestGens(rt: SocialMapRuntime): void {
  rt.resetGen += 1;
  rt.friendsRequestGen += 1;
  rt.regionRequestGen += 1;
  rt.countryRequestGen += 1;
  rt.visitRequestGen += 1;
}

function clearSocialMapCaches(rt: SocialMapRuntime): void {
  rt.friendPreviews.clear();
  rt.mediaCache.clear();
  rt.inFlightPreviews.clear();
  rt.friendActionInFlight.clear();
}

function resetSocialMapRuntime(rt: SocialMapRuntime): void {
  bumpAllSocialRequestGens(rt);
  rt.activeView = 'none';
  rt.regionMap = null;
  rt.regionMapLoading = false;
  rt.regionMapError = null;
  rt.regionMapOffline = false;
  rt.selection = { kind: 'none' };
  rt.holdLimitHintVisible = false;
  rt.invitingSlotId = null;
  rt.lastShareFeedback = null;
  rt.countryMap = null;
  rt.countryMapLoading = false;
  rt.countryMapError = null;
  rt.selectedCountryRegionId = null;
  rt.friends = [];
  clearSocialMapCaches(rt);
  rt.visit = null;
  rt.notice = null;
  publish(rt);
}

function createVisitAndResetActions(rt: SocialMapRuntime) {
  return {
    openVisit: (cityId: string, mode: VisitMode, returnTarget: VisitReturnTarget = 'region') =>
      runOpenVisit(rt, cityId, mode, returnTarget),

    switchVisitToFull(): Promise<OpenVisitOutcome> {
      const current = rt.visit;
      if (!current) {
        return Promise.resolve({ ok: false, reason: 'error', message: '当前不在参观界面' });
      }
      return runOpenVisit(rt, current.cityId, 'full', current.returnTarget);
    },

    toggleVisitProfilePopover(open?: boolean) {
      if (!rt.visit) return;
      const next = open ?? !rt.visit.profilePopoverOpen;
      if (rt.visit.profilePopoverOpen === next) return;
      rt.visit = { ...rt.visit, profilePopoverOpen: next };
      publish(rt);
    },

    closeVisit() {
      rt.visitRequestGen += 1;
      const target = rt.visit?.returnTarget ?? 'city';
      rt.visit = null;
      rt.activeView = target === 'region' && rt.regionMap !== null ? 'region' : 'none';
      publish(rt);
    },

    reset() {
      resetSocialMapRuntime(rt);
    },

    dispose() {
      rt.disposed = true;
      bumpAllSocialRequestGens(rt);
      clearSocialMapCaches(rt);
    },
  };
}

function createInitialSocialMapRuntime(options: SocialMapControllerOptions): SocialMapRuntime {
  const rt: SocialMapRuntime = {
    options,
    store: null as unknown as Store<SocialMapViewModel>,
    activeView: 'none',
    regionMap: null,
    regionMapLoading: false,
    regionMapError: null,
    regionMapOffline: false,
    selection: { kind: 'none' },
    holdLimitHintVisible: false,
    invitingSlotId: null,
    lastShareFeedback: null,
    countryMap: null,
    countryMapLoading: false,
    countryMapError: null,
    selectedCountryRegionId: null,
    friends: [],
    friendPreviews: new Map(),
    mediaCache: new Map(),
    inFlightPreviews: new Map(),
    friendActionInFlight: new Set(),
    visit: null,
    notice: null,
    regionRequestGen: 0,
    countryRequestGen: 0,
    visitRequestGen: 0,
    friendsRequestGen: 0,
    resetGen: 0,
    disposed: false,
  };
  (rt as { store: Store<SocialMapViewModel> }).store = createStore(buildViewModel(rt));
  return rt;
}

/** 创建社交、地区/全国地图、邀请与参观控制器。 */
export function createSocialMapController(
  options: SocialMapControllerOptions,
): SocialMapController {
  const rt = createInitialSocialMapRuntime(options);

  return {
    store: rt.store,
    getViewModel: () => buildViewModel(rt),
    openRegionMap: (regionId) => runLoadRegionMap(rt, regionId, true),
    refreshRegionMap: (regionId) =>
      runLoadRegionMap(rt, regionId ?? rt.regionMap?.region.id, false),
    closeMap() {
      rt.regionRequestGen += 1;
      rt.countryRequestGen += 1;
      rt.visitRequestGen += 1;
      rt.activeView = 'none';
      rt.selection = { kind: 'none' };
      rt.holdLimitHintVisible = false;
      rt.selectedCountryRegionId = null;
      rt.visit = null;
      publish(rt);
    },
    ...createSelectionActions(rt),
    clearHoldLimitHint() {
      if (!rt.holdLimitHintVisible) return;
      rt.holdLimitHintVisible = false;
      publish(rt);
    },
    clearNotice() {
      if (rt.notice === null) return;
      rt.notice = null;
      publish(rt);
    },
    clearLastShareFeedback() {
      if (rt.lastShareFeedback === null) return;
      rt.lastShareFeedback = null;
      publish(rt);
    },
    inviteSlot: (targetSlotId) => runInviteSlot(rt, targetSlotId),
    openCountryMap: () => runOpenCountryMap(rt),
    selectCountryRegion(regionId) {
      if (rt.selectedCountryRegionId === regionId) return;
      rt.selectedCountryRegionId = regionId;
      publish(rt);
    },
    returnToRegionMap() {
      rt.selectedCountryRegionId = null;
      rt.activeView = rt.regionMap !== null ? 'region' : 'none';
      publish(rt);
    },
    refreshFriends: () => runRefreshFriends(rt),
    sendFriendRequest: (targetPlayerId) => runSendFriendRequest(rt, targetPlayerId),
    respondFriendRequest: (requesterPlayerId, accept, mailId) =>
      runRespondFriendRequest(rt, requesterPlayerId, accept, mailId),
    loadFriendCityPreview: (cityId, mode, knownSyncSeq) =>
      runLoadFriendCityPreview(rt, cityId, mode, knownSyncSeq),
    getCachedFriendCityPreview: (cityId, syncSeq) => getLruMedia(rt.mediaCache, cityId, syncSeq),
    ...createVisitAndResetActions(rt),
  };
}
