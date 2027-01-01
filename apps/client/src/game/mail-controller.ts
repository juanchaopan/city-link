/**
 * 站内信控制器（无 Pixi 依赖）：
 * - 整合服务端待处理信（H1）、服务端通知信（H2）与本城本地通知信（合并进 H2 倒序）；
 * - 监听 `mailVersion` 递增或用户打开站内信自动拉取 `mail.list`（断网时不发请求并标离线态）；
 * - 支持本地/服务端已读标记与升级奖励领奖（防连点锁 + `PendingCredit` 序号防重入账）。
 */

import {
  type MailItem,
  type MailKind,
  type MailPayload,
  MAX_MAIL_LIST_LIMIT,
  type PendingCredit,
} from '@city-link/protocol';
import type { LocalMailItem, LocalMailKind } from '@city-link/sim';
import {
  formatUserFacingError,
  type GameClient,
  type GameClientError,
  toGameClientError,
} from '../net/game-client';
import type { CitySimSession } from './city-sim-types';
import { markLocalMailReadInState, pruneStateLocalMails } from './local-mail-helper';
import { createStore, type Store } from './store';

/** H1 待处理栏单条展示项。 */
export interface PendingMailViewItem {
  readonly id: string;
  readonly source: 'server';
  readonly kind: MailKind;
  readonly payload: MailPayload;
  readonly createdAt: number;
  readonly readAt: number | null;
  readonly resolvedAt: number | null;
  readonly expiresAt: number | null;
  readonly isResolved: boolean;
  readonly isClaimed: boolean;
  readonly isClaiming: boolean;
  readonly rewardLevel?: number;
  readonly rewardMoney?: number;
}

/** H2 通知栏单条展示项（统一承接服务端通知与本城本地通知）。 */
export interface NoticeMailViewItem {
  readonly id: string;
  readonly source: 'server' | 'local';
  readonly kind: MailKind | LocalMailKind;
  readonly title: string;
  readonly body?: string;
  readonly payload?: MailPayload;
  readonly targetX?: number;
  readonly targetY?: number;
  readonly createdAt: number;
  readonly readAt: number | null;
  readonly isUnread: boolean;
  readonly expiresAt: number | null;
}

/** 站内信 H1/H2 与顶栏信封红点消费的只读视图模型。 */
export interface MailViewModel {
  readonly pendingItems: readonly PendingMailViewItem[];
  readonly noticeItems: readonly NoticeMailViewItem[];
  /** 仅计 H1 未处理件数（不含 H2 未读），驱动顶栏信封红点。 */
  readonly pendingCount: number;
  /** 计 H2 未读件数（含服务端与本城通知），驱动 H2 页签灰点。 */
  readonly unreadNoticeCount: number;
  readonly isLoading: boolean;
  readonly claimingMailIds: readonly string[];
  readonly isOffline: boolean;
  readonly mailVersion: number;
  readonly errorMessage: string | null;
}

export type MarkNoticeReadOutcome =
  | { readonly ok: true; readonly source: 'local' | 'server'; readonly updated: boolean }
  | {
      readonly ok: false;
      readonly reason: 'offline' | 'not_found' | 'error';
      readonly error?: GameClientError;
    };

export type ClaimLevelRewardOutcome =
  | {
      readonly ok: true;
      readonly mailId: string;
      readonly alreadyClaimed: boolean;
      readonly credit: PendingCredit;
      readonly appliedAmount: number;
      readonly mail: MailItem;
      readonly mailVersion: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'offline' | 'in_flight' | 'error';
      readonly message: string;
      readonly error?: GameClientError;
    };

export interface MailControllerOptions {
  readonly session: CitySimSession;
  readonly client: Pick<GameClient, 'listMails' | 'markMailsRead' | 'claimMailReward'>;
  readonly getIsOnline: () => boolean;
  /** 当前在用城市 ID；用于隔离跨城已领旧城入账记录，避免污染本城资金与 `creditsApplied`。 */
  readonly cityId?: string;
  /** 将领奖返回的 `PendingCredit` 经既有入账序号流程安全计入本地资金，返回实际新增金额（0 表示已计入）。 */
  readonly applyCredit?: (credit: PendingCredit) => number;
  readonly saveManager?: { markDirty(): void };
  readonly onLevelRewardClaimed?: (
    outcome: Extract<ClaimLevelRewardOutcome, { readonly ok: true }>,
  ) => void;
  readonly onServerError?: (error: GameClientError) => void;
  readonly now?: () => number;
  readonly initialMailVersion?: number;
}

export interface MailController {
  readonly store: Store<MailViewModel>;
  getMailViewModel(nowMs?: number): MailViewModel;
  hasLoadedServerMails(): boolean;
  observeMailVersion(nextVersion: number): Promise<void>;
  notifyOnline(): Promise<void>;
  openMailbox(nowMs?: number): Promise<void>;
  refreshMails(nowMs?: number): Promise<void>;
  markNoticeRead(mailId: string): Promise<MarkNoticeReadOutcome>;
  claimLevelReward(mailId: string): Promise<ClaimLevelRewardOutcome>;
  applyExternalMailUpdate(mail: MailItem, mailVersion?: number): void;
  syncLocalState(nowMs?: number): void;
  dispose(): void;
}

interface MailRuntime {
  readonly options: MailControllerOptions;
  readonly now: () => number;
  readonly store: Store<MailViewModel>;
  serverItems: MailItem[];
  serverPendingCount: number | null;
  serverUnreadNoticeCount: number | null;
  readonly claimingIds: Set<string>;
  readonly appliedOutOfOrderCreditSeqs: Set<number>;
  knownMailVersion: number;
  loadedMailVersion: number | null;
  listRequestGen: number;
  mutationGen: number;
  isLoading: boolean;
  isOffline: boolean;
  errorMessage: string | null;
  inFlightList: Promise<void> | null;
  pendingRefreshAfterFlight: boolean;
  disposed: boolean;
}

const SERVER_NOTICE_FALLBACK_TITLES: Readonly<Partial<Record<MailKind, string>>> = {
  neighbor_connected: '邻居已接通边界通道',
  neighbor_removed: '邻居已移除边界接口',
  neighbor_ended: '相邻城市已结束',
  neighbor_moved_in: '新邻居迁入相邻位置',
  legacy_stub_started: '遗留接口工程已启动',
  protection_ending: '新手保护期即将结束',
  announcement: '系统公告',
};

function readPayloadString(payload: MailPayload, key: string): string | undefined {
  const val = payload[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readPayloadInt(payload: MailPayload, key: string): number | undefined {
  const val = payload[key];
  return typeof val === 'number' && Number.isInteger(val) ? val : undefined;
}

function toPendingViewItem(item: MailItem, claimingIds: ReadonlySet<string>): PendingMailViewItem {
  const isResolved = item.resolvedAt !== null;
  const isClaimed = item.kind === 'level_reward' ? (item.rewardClaimed ?? isResolved) : isResolved;
  const rewardLevel = readPayloadInt(item.payload, 'level');
  const rewardMoney = readPayloadInt(item.payload, 'money');
  return {
    id: item.id,
    source: 'server',
    kind: item.kind,
    payload: { ...item.payload },
    createdAt: item.createdAt,
    readAt: item.readAt,
    resolvedAt: item.resolvedAt,
    expiresAt: item.expiresAt,
    isResolved,
    isClaimed,
    isClaiming: claimingIds.has(item.id),
    ...(rewardLevel !== undefined ? { rewardLevel } : {}),
    ...(rewardMoney !== undefined ? { rewardMoney } : {}),
  };
}

function toServerNoticeViewItem(item: MailItem): NoticeMailViewItem {
  const title =
    readPayloadString(item.payload, 'title') ??
    SERVER_NOTICE_FALLBACK_TITLES[item.kind] ??
    '系统通知';
  const body = readPayloadString(item.payload, 'body');
  const targetX = readPayloadInt(item.payload, 'targetX');
  const targetY = readPayloadInt(item.payload, 'targetY');
  return {
    id: item.id,
    source: 'server',
    kind: item.kind,
    title,
    ...(body !== undefined ? { body } : {}),
    payload: { ...item.payload },
    ...(targetX !== undefined && targetY !== undefined ? { targetX, targetY } : {}),
    createdAt: item.createdAt,
    readAt: item.readAt,
    isUnread: item.readAt === null,
    expiresAt: item.expiresAt,
  };
}

function toLocalNoticeViewItem(item: LocalMailItem): NoticeMailViewItem {
  return {
    id: item.id,
    source: 'local',
    kind: item.kind,
    title: item.title,
    ...(item.targetX !== undefined && item.targetY !== undefined
      ? { targetX: item.targetX, targetY: item.targetY }
      : {}),
    createdAt: item.createdAt,
    readAt: item.readAt,
    isUnread: item.readAt === null,
    expiresAt: item.expiresAt,
  };
}

function buildMailViewModel(rt: MailRuntime, nowMs: number): MailViewModel {
  const state = rt.options.session.getState();
  const prunedCount = pruneStateLocalMails(state, nowMs);
  if (prunedCount > 0) {
    rt.options.saveManager?.markDirty();
  }

  const pendingItems = rt.serverItems
    .filter((item) => item.category === 'pending')
    .map((item) => toPendingViewItem(item, rt.claimingIds))
    .sort((a, b) => {
      if (a.isResolved !== b.isResolved) return a.isResolved ? 1 : -1;
      return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
    });

  const serverNotices = rt.serverItems
    .filter((item) => item.category === 'notice')
    .map(toServerNoticeViewItem);
  const localNotices = state.localMails.map(toLocalNoticeViewItem);
  const noticeItems = [...serverNotices, ...localNotices].sort(
    (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
  );

  const listedPendingCount = pendingItems.filter((item) => !item.isResolved).length;
  const localUnreadCount = localNotices.filter((item) => item.isUnread).length;
  const serverUnreadCount =
    rt.serverUnreadNoticeCount ?? serverNotices.filter((item) => item.isUnread).length;

  return {
    pendingItems,
    noticeItems,
    pendingCount: rt.serverPendingCount ?? listedPendingCount,
    unreadNoticeCount: serverUnreadCount + localUnreadCount,
    isLoading: rt.isLoading,
    claimingMailIds: Array.from(rt.claimingIds),
    isOffline: rt.isOffline,
    mailVersion: rt.knownMailVersion,
    errorMessage: rt.errorMessage,
  };
}

function publishMailView(rt: MailRuntime, nowMs?: number): MailViewModel {
  const next = buildMailViewModel(rt, nowMs ?? rt.now());
  rt.store.set(next);
  return next;
}

function applyCreditDefault(rt: MailRuntime, credit: PendingCredit): number {
  const { session } = rt.options;
  const state = session.getState();
  if (credit.seq <= state.creditsApplied || rt.appliedOutOfOrderCreditSeqs.has(credit.seq)) {
    return 0;
  }
  if (credit.seq === state.creditsApplied + 1) {
    state.creditsApplied = credit.seq;
    while (rt.appliedOutOfOrderCreditSeqs.has(state.creditsApplied + 1)) {
      state.creditsApplied += 1;
      rt.appliedOutOfOrderCreditSeqs.delete(state.creditsApplied);
    }
  } else {
    rt.appliedOutOfOrderCreditSeqs.add(credit.seq);
  }
  session.setMoney(state.money + credit.amount);
  return credit.amount;
}

function advanceMailVersionAfterMutation(rt: MailRuntime, nextVersion: number): void {
  rt.knownMailVersion = Math.max(rt.knownMailVersion, nextVersion);
  if (rt.loadedMailVersion !== null && nextVersion === rt.loadedMailVersion + 1) {
    rt.loadedMailVersion = nextVersion;
  }
}

function applyListMailsSuccess(
  rt: MailRuntime,
  res: Awaited<ReturnType<GameClient['listMails']>>,
  reqGen: number,
  startMutationGen: number,
): void {
  if (rt.disposed || reqGen !== rt.listRequestGen) return;
  if (rt.mutationGen !== startMutationGen) {
    rt.pendingRefreshAfterFlight = true;
    return;
  }
  rt.serverItems = res.items.slice();
  rt.serverPendingCount = Math.max(0, Math.trunc(res.pendingCount));
  rt.serverUnreadNoticeCount = Math.max(0, Math.trunc(res.unreadNoticeCount));
  rt.loadedMailVersion = Math.max(rt.loadedMailVersion ?? 0, res.mailVersion);
  rt.knownMailVersion = Math.max(rt.knownMailVersion, res.mailVersion);
  rt.isOffline = false;
  rt.errorMessage = null;
}

function applyListMailsFailure(rt: MailRuntime, rawError: unknown, reqGen: number): void {
  if (rt.disposed || reqGen !== rt.listRequestGen) return;
  const err = toGameClientError(rawError, '站内信加载失败，请稍后重试');
  if (err.kind === 'network' || err.kind === 'timeout') {
    rt.isOffline = true;
  }
  rt.errorMessage = formatUserFacingError(err, '站内信加载失败，请稍后重试');
  rt.options.onServerError?.(err);
}

function upsertServerMail(rt: MailRuntime, updated: MailItem): void {
  const idx = rt.serverItems.findIndex((item) => item.id === updated.id);
  if (idx >= 0) {
    rt.serverItems = [...rt.serverItems.slice(0, idx), updated, ...rt.serverItems.slice(idx + 1)];
    return;
  }
  rt.serverItems = [updated, ...rt.serverItems];
}

async function runRefreshMails(rt: MailRuntime, nowMs?: number): Promise<void> {
  if (rt.disposed) return;
  if (!rt.options.getIsOnline()) {
    rt.isOffline = true;
    rt.isLoading = false;
    publishMailView(rt, nowMs);
    return;
  }
  if (rt.inFlightList) {
    rt.pendingRefreshAfterFlight = true;
    return rt.inFlightList;
  }

  const reqGen = ++rt.listRequestGen;
  const startMutationGen = rt.mutationGen;
  rt.isOffline = false;
  rt.isLoading = true;
  rt.errorMessage = null;
  publishMailView(rt, nowMs);

  const task = rt.options.client
    .listMails({ limit: MAX_MAIL_LIST_LIMIT })
    .then((res) => {
      applyListMailsSuccess(rt, res, reqGen, startMutationGen);
    })
    .catch((rawError: unknown) => {
      applyListMailsFailure(rt, rawError, reqGen);
    })
    .finally(() => {
      rt.inFlightList = null;
      rt.isLoading = false;
      if (!rt.disposed) {
        publishMailView(rt);
        if (rt.pendingRefreshAfterFlight) {
          rt.pendingRefreshAfterFlight = false;
          void runRefreshMails(rt);
        }
      }
    });

  rt.inFlightList = task;
  return task;
}

function applyServerNoticesRead(
  rt: MailRuntime,
  updatedIds: readonly string[],
  serverTime: number,
  mailVersion: number,
): boolean {
  const updatedSet = new Set(updatedIds);
  let newlyReadNotices = 0;
  for (const id of updatedSet) {
    const found = rt.serverItems.find((item) => item.id === id);
    if (!found || (found.category === 'notice' && found.readAt === null)) {
      newlyReadNotices += 1;
    }
  }
  rt.mutationGen += 1;
  rt.serverItems = rt.serverItems.map((item) =>
    updatedSet.has(item.id) ? { ...item, readAt: item.readAt ?? serverTime } : item,
  );
  if (newlyReadNotices > 0 && rt.serverUnreadNoticeCount !== null) {
    rt.serverUnreadNoticeCount = Math.max(0, rt.serverUnreadNoticeCount - newlyReadNotices);
  }
  advanceMailVersionAfterMutation(rt, mailVersion);
  publishMailView(rt, serverTime);
  return updatedSet.size > 0;
}

function tryMarkLocalNoticeRead(
  rt: MailRuntime,
  mailId: string,
  nowMs: number,
): MarkNoticeReadOutcome | null {
  const localStatus = markLocalMailReadInState(rt.options.session.getState(), mailId, nowMs);
  if (localStatus === 'not_found') return null;
  if (localStatus === 'updated') {
    rt.options.saveManager?.markDirty();
    publishMailView(rt, nowMs);
  }
  return { ok: true, source: 'local', updated: localStatus === 'updated' };
}

async function runMarkNoticeRead(rt: MailRuntime, mailId: string): Promise<MarkNoticeReadOutcome> {
  const nowMs = rt.now();
  const localResult = tryMarkLocalNoticeRead(rt, mailId, nowMs);
  if (localResult) return localResult;

  const existing = rt.serverItems.find((item) => item.id === mailId);
  if (existing && existing.readAt !== null) {
    return { ok: true, source: 'server', updated: false };
  }
  if (!rt.options.getIsOnline()) {
    rt.isOffline = true;
    publishMailView(rt, nowMs);
    return { ok: false, reason: 'offline' };
  }

  try {
    const res = await rt.options.client.markMailsRead({ mailIds: [mailId] });
    if (rt.disposed) return { ok: true, source: 'server', updated: false };
    applyServerNoticesRead(rt, res.updatedIds, res.serverTime, res.mailVersion);
    return { ok: true, source: 'server', updated: res.updatedIds.includes(mailId) };
  } catch (rawError) {
    const error = toGameClientError(rawError, '标记已读失败，请稍后重试');
    if (!rt.disposed) rt.options.onServerError?.(error);
    return { ok: false, reason: 'error', error };
  }
}

function isCreditForCurrentCity(credit: PendingCredit, currentCityId: string | undefined): boolean {
  return (
    credit.cityId === undefined || currentCityId === undefined || credit.cityId === currentCityId
  );
}

function applyClaimedMailPendingDecrement(
  rt: MailRuntime,
  mailId: string,
  res: Awaited<ReturnType<GameClient['claimMailReward']>>,
): void {
  const prevItem = rt.serverItems.find((item) => item.id === mailId);
  const wasUnresolved = prevItem ? prevItem.resolvedAt === null : !res.alreadyClaimed;
  if (wasUnresolved && res.mail.resolvedAt !== null && rt.serverPendingCount !== null) {
    rt.serverPendingCount = Math.max(0, rt.serverPendingCount - 1);
  }
}

function applyClaimRewardSuccess(
  rt: MailRuntime,
  mailId: string,
  res: Awaited<ReturnType<GameClient['claimMailReward']>>,
): ClaimLevelRewardOutcome {
  let appliedAmount = 0;
  if (isCreditForCurrentCity(res.credit, rt.options.cityId)) {
    appliedAmount = rt.options.applyCredit
      ? rt.options.applyCredit(res.credit)
      : applyCreditDefault(rt, res.credit);
  }
  if (appliedAmount > 0) rt.options.saveManager?.markDirty();
  applyClaimedMailPendingDecrement(rt, mailId, res);
  rt.mutationGen += 1;
  upsertServerMail(rt, res.mail);
  advanceMailVersionAfterMutation(rt, res.mailVersion);
  const outcome: Extract<ClaimLevelRewardOutcome, { readonly ok: true }> = {
    ok: true,
    mailId,
    alreadyClaimed: res.alreadyClaimed,
    credit: res.credit,
    appliedAmount,
    mail: res.mail,
    mailVersion: res.mailVersion,
  };
  if (!res.alreadyClaimed) rt.options.onLevelRewardClaimed?.(outcome);
  return outcome;
}

async function runClaimLevelReward(
  rt: MailRuntime,
  mailId: string,
): Promise<ClaimLevelRewardOutcome> {
  if (!rt.options.getIsOnline()) {
    rt.isOffline = true;
    publishMailView(rt);
    return { ok: false, reason: 'offline', message: '需联网才能领取升级奖励' };
  }
  if (rt.claimingIds.has(mailId)) {
    return { ok: false, reason: 'in_flight', message: '正在领取中，请稍候' };
  }

  rt.claimingIds.add(mailId);
  publishMailView(rt);
  try {
    const res = await rt.options.client.claimMailReward({ mailId });
    if (rt.disposed) {
      return { ok: false, reason: 'error', message: '站内信控制器已销毁' };
    }
    return applyClaimRewardSuccess(rt, mailId, res);
  } catch (rawError) {
    const error = toGameClientError(rawError, '领取失败，请稍后重试');
    if (!rt.disposed) rt.options.onServerError?.(error);
    return {
      ok: false,
      reason: 'error',
      message: formatUserFacingError(error, '领取失败，请稍后重试'),
      error,
    };
  } finally {
    rt.claimingIds.delete(mailId);
    if (!rt.disposed) publishMailView(rt);
  }
}

function applyExternalMailUpdateInRuntime(
  rt: MailRuntime,
  mail: MailItem,
  mailVersion?: number,
): void {
  if (rt.disposed) return;
  const prevItem = rt.serverItems.find((item) => item.id === mail.id);
  const wasUnresolved = prevItem ? prevItem.resolvedAt === null : true;
  if (wasUnresolved && mail.resolvedAt !== null && rt.serverPendingCount !== null) {
    rt.serverPendingCount = Math.max(0, rt.serverPendingCount - 1);
  }
  rt.mutationGen += 1;
  upsertServerMail(rt, mail);
  if (mailVersion !== undefined) {
    advanceMailVersionAfterMutation(rt, mailVersion);
  }
  publishMailView(rt);
}

/** 创建站内信控制器（整合服务端 H1/H2 与本城本地通知信）。 */
export function createMailController(options: MailControllerOptions): MailController {
  const now = options.now ?? (() => Date.now());
  const rt: MailRuntime = {
    options,
    now,
    store: null as unknown as Store<MailViewModel>,
    serverItems: [],
    serverPendingCount: null,
    serverUnreadNoticeCount: null,
    claimingIds: new Set<string>(),
    appliedOutOfOrderCreditSeqs: new Set<number>(),
    knownMailVersion: Math.max(0, Math.trunc(options.initialMailVersion ?? 0)),
    loadedMailVersion: null,
    listRequestGen: 0,
    mutationGen: 0,
    isLoading: false,
    isOffline: !options.getIsOnline(),
    errorMessage: null,
    inFlightList: null,
    pendingRefreshAfterFlight: false,
    disposed: false,
  };
  const initialView = buildMailViewModel(rt, now());
  (rt as { store: Store<MailViewModel> }).store = createStore(initialView);

  return {
    store: rt.store,
    getMailViewModel: (nowMs) => buildMailViewModel(rt, nowMs ?? now()),
    hasLoadedServerMails: () => rt.loadedMailVersion !== null,
    async observeMailVersion(nextVersion: number): Promise<void> {
      const safeNext = Math.max(0, Math.trunc(nextVersion));
      const needsFetch =
        rt.loadedMailVersion === null ? safeNext > 0 : safeNext > rt.loadedMailVersion;
      if (needsFetch) {
        await runRefreshMails(rt);
      }
    },
    async notifyOnline(): Promise<void> {
      if (rt.disposed || !rt.isOffline || !rt.options.getIsOnline()) return;
      rt.isOffline = false;
      rt.errorMessage = null;
      publishMailView(rt);
      await runRefreshMails(rt);
    },
    openMailbox: (nowMs) => runRefreshMails(rt, nowMs),
    refreshMails: (nowMs) => runRefreshMails(rt, nowMs),
    markNoticeRead: (mailId) => runMarkNoticeRead(rt, mailId),
    claimLevelReward: (mailId) => runClaimLevelReward(rt, mailId),
    applyExternalMailUpdate: (mail, mailVersion) => {
      applyExternalMailUpdateInRuntime(rt, mail, mailVersion);
    },
    syncLocalState(nowMs) {
      if (!rt.disposed) publishMailView(rt, nowMs);
    },
    dispose() {
      rt.disposed = true;
      rt.claimingIds.clear();
    },
  };
}
