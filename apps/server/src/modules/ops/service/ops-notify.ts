import type {
  BorderPortKind,
  NotifyQuotas,
  NotifySubscribeResult,
  NotifyTemplate,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError, DAY_MS, formatBeijingDateAndHour, type OpenidCipher } from '../../shared';
import type {
  MailDoc,
  MailRepository,
  NotifyQuotaDoc,
  NotifyQuotaRepository,
  OpsSwitchRepository,
  WeChatSubscribeSender,
} from '../repository/ops-repository';

const HOUR_MS = 3_600_000;
const DAY_3_ELAPSED_MS = 48 * HOUR_MS;
const DAY_6_ELAPSED_MS = 120 * HOUR_MS;
const HOURLY_NOTIFY_CURSOR_KEY = 'hourly_notify_last_hour';

/** 暂停全部接口期限运营开关状态。 */
export interface PauseBorderDeadlinesState {
  active: boolean;
  pausedAt: number | null;
}

/** 线头期限订阅通知候选项。 */
export interface BorderDeadlineNotifyCandidate {
  playerId: string;
  cityId: string;
  cityName: string;
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  deadline: number;
  notified: number;
}

/** 破产保护订阅通知候选项。 */
export interface BankruptDeadlineNotifyCandidate {
  playerId: string;
  cityId: string;
  cityName: string;
  deadline: number;
}

/** 保护期明天结束站内信候选项。 */
export interface ProtectionEndingCandidate {
  playerId: string;
  cityId: string;
  protectedUntil: number;
}

/** 每小时通知任务所需的城际扫描结果与回写钩子。 */
export interface HourlyNotificationWork {
  protectionEndingCities: readonly ProtectionEndingCandidate[];
  borderCandidates: readonly BorderDeadlineNotifyCandidate[];
  bankruptCandidates: readonly BankruptDeadlineNotifyCandidate[];
  markBorderNotified(
    pairId: string,
    side: 'a' | 'b',
    kind: BorderPortKind,
    notifiedDay: number,
  ): Promise<void>;
  markBankruptNotified(cityId: string): Promise<void>;
}

/** 每小时通知任务执行结果。 */
export interface HourlyNotificationOutcome {
  skippedByCursor: boolean;
  sentNotifications: number;
  protectionMailsSent: number;
}

export interface OpsNotifyDeps {
  quotaRepository: NotifyQuotaRepository | undefined;
  subscribeSender: WeChatSubscribeSender | undefined;
  openidCipher: OpenidCipher | undefined;
  switchRepository: OpsSwitchRepository | undefined;
  mailRepository: MailRepository | undefined;
  bumpPlayerMailVersion: (cityId: string | null) => Promise<number>;
  now: () => number;
}

/** 解析 `pause_border_deadlines` 运营开关文档。 */
export function parsePauseBorderDeadlinesSwitch(value: unknown): PauseBorderDeadlinesState {
  if (typeof value === 'boolean') {
    return { active: value, pausedAt: null };
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    const active = Boolean(rec.active);
    const pausedAt =
      typeof rec.pausedAt === 'number' && Number.isFinite(rec.pausedAt) && rec.pausedAt > 0
        ? Math.trunc(rec.pausedAt)
        : null;
    return { active, pausedAt };
  }
  return { active: false, pausedAt: null };
}

function summarizeNotifyQuotas(docs: readonly NotifyQuotaDoc[]): NotifyQuotas {
  let borderDeadline = 0;
  let bankruptDeadline = 0;
  for (const doc of docs) {
    if (doc.template === 'border_deadline') borderDeadline = doc.remaining;
    if (doc.template === 'bankrupt_deadline') bankruptDeadline = doc.remaining;
  }
  return { borderDeadline, bankruptDeadline };
}

/** 处理 `notify.subscribe`：将 openid 加密为 openid_enc 后累加玩家各模板授权次数并返回最新配额。 */
export async function executeSubscribeNotifications(
  deps: Pick<OpsNotifyDeps, 'quotaRepository' | 'openidCipher' | 'now'>,
  player: PlayerDoc,
  acceptedTemplates: readonly NotifyTemplate[],
  openid?: string,
): Promise<NotifySubscribeResult> {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (!deps.quotaRepository) {
    throw new Error('notifyQuotaRepository 未配置');
  }
  const counts: Partial<Record<NotifyTemplate, number>> = {};
  for (const template of acceptedTemplates) {
    counts[template] = (counts[template] ?? 0) + 1;
  }
  const trimmedOpenid = openid?.trim() ?? '';
  let openidEnc: string | null | undefined;
  if (trimmedOpenid.length > 0) {
    if (!deps.openidCipher) {
      throw new Error('openidCipher 未配置');
    }
    openidEnc = deps.openidCipher.encrypt(trimmedOpenid);
  }
  const serverTime = deps.now();
  const docs = await deps.quotaRepository.incrementQuotas({
    playerId: player.id,
    counts,
    openidEnc,
    nowMs: serverTime,
  });
  return { serverTime, quotas: summarizeNotifyQuotas(docs) };
}

/** 根据线头期限剩余时间计算当前应触发的提醒阶段（1 / 3 / 6），无需提醒返回 null。 */
export function resolveBorderNotifyTargetDay(
  deadline: number,
  notified: number,
  nowMs: number,
): 1 | 3 | 6 | null {
  const fullDurationMs = BALANCE_CONFIG_V1.time.borderStubDeadlineDays * DAY_MS;
  const remainingMs = Math.max(0, deadline - nowMs);
  const elapsedMs = Math.max(0, fullDurationMs - remainingMs);
  let targetDay: 1 | 3 | 6 = 1;
  if (elapsedMs >= DAY_6_ELAPSED_MS) {
    targetDay = 6;
  } else if (elapsedMs >= DAY_3_ELAPSED_MS) {
    targetDay = 3;
  }
  return notified < targetDay ? targetDay : null;
}

type UnifiedNotifyCandidate =
  | {
      kind: 'border';
      playerId: string;
      template: 'border_deadline';
      dueAt: number;
      targetDay: 1 | 3 | 6;
      item: BorderDeadlineNotifyCandidate;
    }
  | {
      kind: 'bankrupt';
      playerId: string;
      template: 'bankrupt_deadline';
      dueAt: number;
      item: BankruptDeadlineNotifyCandidate;
    };

function buildCandidatesByPlayer(
  work: HourlyNotificationWork,
  nowMs: number,
): Map<string, UnifiedNotifyCandidate[]> {
  const byPlayer = new Map<string, UnifiedNotifyCandidate[]>();
  const push = (candidate: UnifiedNotifyCandidate): void => {
    const list = byPlayer.get(candidate.playerId);
    if (list) list.push(candidate);
    else byPlayer.set(candidate.playerId, [candidate]);
  };

  for (const item of work.borderCandidates) {
    const targetDay = resolveBorderNotifyTargetDay(item.deadline, item.notified, nowMs);
    if (targetDay === null) continue;
    push({
      kind: 'border',
      playerId: item.playerId,
      template: 'border_deadline',
      dueAt: item.deadline,
      targetDay,
      item,
    });
  }
  for (const item of work.bankruptCandidates) {
    push({
      kind: 'bankrupt',
      playerId: item.playerId,
      template: 'bankrupt_deadline',
      dueAt: item.deadline,
      item,
    });
  }
  for (const list of byPlayer.values()) {
    list.sort((a, b) => a.dueAt - b.dueAt);
  }
  return byPlayer;
}

function buildSubscribeMessagePayload(candidate: UnifiedNotifyCandidate): {
  title: string;
  detail: string;
  deadlineAt: number;
} {
  if (candidate.kind === 'border') {
    const kindLabel = candidate.item.kind === 'highway' ? '高速公路' : '铁路';
    return {
      title: `${candidate.item.cityName}有邻居${kindLabel}线头待接`,
      detail: `第 ${String(candidate.targetDay)} 天提醒，请尽快接通边界接口`,
      deadlineAt: candidate.dueAt,
    };
  }
  return {
    title: `${candidate.item.cityName}破产保护即将到期`,
    detail: '资金低于红线，请及时登录恢复城市财政',
    deadlineAt: candidate.dueAt,
  };
}

function requiredQuotaForCandidate(candidate: UnifiedNotifyCandidate): number {
  return candidate.kind === 'border' && candidate.targetDay < 6 ? 2 : 1;
}

function selectEligibleCandidateForPlayer(
  candidates: readonly UnifiedNotifyCandidate[],
  quotasByTemplate: ReadonlyMap<NotifyTemplate, NotifyQuotaDoc>,
  subscribeSender: WeChatSubscribeSender,
  beijingDate: string,
): { candidate: UnifiedNotifyCandidate; minRemaining: number } | null {
  for (const quota of quotasByTemplate.values()) {
    if (quota.last_sent_beijing_date === beijingDate) {
      return null;
    }
  }
  for (const candidate of candidates) {
    if (!subscribeSender.isConfigured(candidate.template)) continue;
    const quota = quotasByTemplate.get(candidate.template);
    const minRemaining = requiredQuotaForCandidate(candidate);
    if (!quota || quota.remaining < minRemaining) continue;
    return { candidate, minRemaining };
  }
  return null;
}

async function deliverProtectionEndingMails(
  deps: OpsNotifyDeps,
  cities: readonly ProtectionEndingCandidate[],
  nowMs: number,
  budgetDeadlineMs: number,
): Promise<{ sent: number; completed: boolean }> {
  if (!deps.mailRepository || cities.length === 0) return { sent: 0, completed: true };
  let sent = 0;
  for (const city of cities) {
    if (deps.now() >= budgetDeadlineMs) {
      return { sent, completed: false };
    }
    const mail: MailDoc = {
      id: `protect_ending_${city.cityId}`,
      player_id: city.playerId,
      city_id: city.cityId,
      category: 'notice',
      kind: 'protection_ending',
      payload: {
        cityId: city.cityId,
        protectedUntil: city.protectedUntil,
      },
      created_at: nowMs,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    };
    const res = await deps.mailRepository.createMailIdempotent(mail);
    if (res.created) {
      await deps.bumpPlayerMailVersion(city.cityId);
      sent += 1;
    }
  }
  return { sent, completed: true };
}

function groupQuotasByPlayer(
  docs: readonly NotifyQuotaDoc[],
): Map<string, Map<NotifyTemplate, NotifyQuotaDoc>> {
  const map = new Map<string, Map<NotifyTemplate, NotifyQuotaDoc>>();
  for (const doc of docs) {
    let byTemplate = map.get(doc.player_id);
    if (!byTemplate) {
      byTemplate = new Map<NotifyTemplate, NotifyQuotaDoc>();
      map.set(doc.player_id, byTemplate);
    }
    byTemplate.set(doc.template, doc);
  }
  return map;
}

function decryptOpenidInMemory(
  openidCipher: OpenidCipher | undefined,
  openidEnc: string | null,
): string | null {
  if (!openidEnc || !openidCipher) return null;
  return openidCipher.decrypt(openidEnc);
}

async function markCandidateNotified(
  work: HourlyNotificationWork,
  candidate: UnifiedNotifyCandidate,
): Promise<void> {
  if (candidate.kind === 'border') {
    await work.markBorderNotified(
      candidate.item.pairId,
      candidate.item.side,
      candidate.item.kind,
      candidate.targetDay,
    );
    return;
  }
  await work.markBankruptNotified(candidate.item.cityId);
}

async function processSinglePlayerNotifications(params: {
  deps: OpsNotifyDeps;
  work: HourlyNotificationWork;
  playerId: string;
  candidates: readonly UnifiedNotifyCandidate[];
  quotasByTemplate: ReadonlyMap<NotifyTemplate, NotifyQuotaDoc>;
  beijingDate: string;
  nowMs: number;
}): Promise<boolean> {
  const { deps, work, playerId, candidates, quotasByTemplate, beijingDate, nowMs } = params;
  if (!deps.quotaRepository || !deps.subscribeSender) return false;
  const picked = selectEligibleCandidateForPlayer(
    candidates,
    quotasByTemplate,
    deps.subscribeSender,
    beijingDate,
  );
  if (!picked) return false;

  const claimRes = await deps.quotaRepository.claimDailyQuotaTx({
    playerId,
    template: picked.candidate.template,
    beijingDate,
    minRemaining: picked.minRemaining,
    nowMs,
  });
  if (!claimRes.claimed) return false;

  const msg = buildSubscribeMessagePayload(picked.candidate);
  const openid = decryptOpenidInMemory(deps.openidCipher, claimRes.openidEnc);
  const sendRes = await deps.subscribeSender.send({
    playerId,
    openid,
    template: picked.candidate.template,
    title: msg.title,
    detail: msg.detail,
    deadlineAt: msg.deadlineAt,
  });

  if (sendRes.ok && sendRes.skipped) return false;
  if (!sendRes.ok) {
    await deps.quotaRepository.zeroQuotaOnFailure(playerId, picked.candidate.template, nowMs);
    return false;
  }

  await markCandidateNotified(work, picked.candidate);
  return true;
}

async function runPlayerNotifyIsolated(params: {
  deps: OpsNotifyDeps;
  work: HourlyNotificationWork;
  playerId: string;
  candidates: readonly UnifiedNotifyCandidate[];
  quotasByTemplate: ReadonlyMap<NotifyTemplate, NotifyQuotaDoc>;
  beijingDate: string;
  nowMs: number;
}): Promise<boolean> {
  try {
    return await processSinglePlayerNotifications(params);
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'hourly_notify_player_failed',
        playerId: params.playerId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return false;
  }
}

async function loadQuotasByPlayerMap(
  deps: OpsNotifyDeps,
  playerIds: readonly string[],
): Promise<Map<string, Map<NotifyTemplate, NotifyQuotaDoc>>> {
  if (playerIds.length === 0 || !deps.quotaRepository || !deps.subscribeSender) {
    return new Map();
  }
  return groupQuotasByPlayer(await deps.quotaRepository.findByPlayers(playerIds));
}

async function runPlayerNotificationsStage(params: {
  deps: OpsNotifyDeps;
  work: HourlyNotificationWork;
  beijingDate: string;
  nowMs: number;
  budgetDeadlineMs: number;
}): Promise<{ sent: number; completed: boolean }> {
  const { deps, work, beijingDate, nowMs, budgetDeadlineMs } = params;
  const byPlayer = buildCandidatesByPlayer(work, nowMs);
  const quotasByPlayer = await loadQuotasByPlayerMap(deps, Array.from(byPlayer.keys()));
  const emptyQuotas = new Map<NotifyTemplate, NotifyQuotaDoc>();
  let sent = 0;
  for (const [playerId, candidates] of byPlayer) {
    if (deps.now() >= budgetDeadlineMs) {
      return { sent, completed: false };
    }
    const delivered = await runPlayerNotifyIsolated({
      deps,
      work,
      playerId,
      candidates,
      quotasByTemplate: quotasByPlayer.get(playerId) ?? emptyQuotas,
      beijingDate,
      nowMs,
    });
    if (delivered) sent += 1;
  }
  return { sent, completed: true };
}

/** 每小时通知任务（北京时间小时游标幂等）：发保护期明天结束站内信 + 微信服务通知。 */
export async function executeHourlyNotifications(
  deps: OpsNotifyDeps,
  loadWork: (nowMs: number) => Promise<HourlyNotificationWork>,
  nowMs: number,
  budgetDeadlineMs: number,
): Promise<HourlyNotificationOutcome> {
  const { beijingDate, beijingHour } = formatBeijingDateAndHour(nowMs);
  if (deps.switchRepository) {
    const cursorDoc = await deps.switchRepository.getSwitch(HOURLY_NOTIFY_CURSOR_KEY);
    if (cursorDoc?.value === beijingHour) {
      return { skippedByCursor: true, sentNotifications: 0, protectionMailsSent: 0 };
    }
  }

  const work = await loadWork(nowMs);
  const protectionRes = await deliverProtectionEndingMails(
    deps,
    work.protectionEndingCities,
    nowMs,
    budgetDeadlineMs,
  );
  const playerRes = protectionRes.completed
    ? await runPlayerNotificationsStage({ deps, work, beijingDate, nowMs, budgetDeadlineMs })
    : { sent: 0, completed: false };

  if (playerRes.completed && deps.switchRepository) {
    await deps.switchRepository.setSwitch(HOURLY_NOTIFY_CURSOR_KEY, beijingHour, nowMs);
  }
  return {
    skippedByCursor: false,
    sentNotifications: playerRes.sent,
    protectionMailsSent: protectionRes.sent,
  };
}
