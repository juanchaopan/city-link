/** 本城本地通知信构造、去重写入、过期清理与已读标记辅助函数（CTSV v6 段 19）。 */

import {
  addLocalMail,
  BALANCE_CONFIG_V1,
  type CitySimState,
  type LocalMailItem,
  pruneExpiredLocalMails,
  SIM_MAP_SIZE,
} from '@city-link/sim';

/** 本城本地通知信默认保留时长（由数值配置 `retentionDays.mail` 派生）。 */
export const LOCAL_MAIL_RETENTION_MS = BALANCE_CONFIG_V1.time.retentionDays.mail * 86_400_000;

/** 触发完工本地通知信的最小工期阈值（严格大于 10 分钟，单位：毫秒）。 */
export const LONG_BUILD_MAIL_THRESHOLD_MS = 10 * 60 * 1_000;

function isValidMapCoord(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value < SIM_MAP_SIZE;
}

/** 构造长工期（>10 分钟）工程完工的本城通知信。 */
export function createBuildCompleteLocalMail(params: {
  readonly constructionId: number;
  readonly objectName: string;
  readonly targetX?: number;
  readonly targetY?: number;
  readonly createdAt: number;
}): LocalMailItem {
  const safeCreatedAt = Math.max(0, Math.trunc(params.createdAt));
  const hasCoords = isValidMapCoord(params.targetX) && isValidMapCoord(params.targetY);
  return {
    id: `local_build_${String(params.constructionId)}_${String(safeCreatedAt)}`,
    kind: 'build_complete',
    title: `${params.objectName}已完工`,
    ...(hasCoords ? { targetX: params.targetX, targetY: params.targetY } : {}),
    createdAt: safeCreatedAt,
    readAt: null,
    expiresAt: safeCreatedAt + LOCAL_MAIL_RETENTION_MS,
  };
}

/** 构造资金首次转负的本城通知信。 */
export function createMoneyNegativeLocalMail(createdAt: number, sequence = 0): LocalMailItem {
  const safeCreatedAt = Math.max(0, Math.trunc(createdAt));
  const suffix = sequence > 0 ? `_${String(sequence)}` : '';
  return {
    id: `local_neg_${String(safeCreatedAt)}${suffix}`,
    kind: 'money_negative',
    title: '资金已为负，请尽快增收减支',
    createdAt: safeCreatedAt,
    readAt: null,
    expiresAt: safeCreatedAt + LOCAL_MAIL_RETENTION_MS,
  };
}

/** 构造首次进入破产保护的本城通知信（按 `bankruptSince` 去重，避免同步对账重复刷屏）。 */
export function createBankruptcyProtectionLocalMail(
  bankruptSince: number,
  createdAt: number,
): LocalMailItem {
  const safeSince = Math.max(0, Math.trunc(bankruptSince));
  const safeCreatedAt = Math.max(0, Math.trunc(createdAt));
  return {
    id: `local_bankrupt_${String(safeSince)}`,
    kind: 'bankruptcy_protection',
    title: '已进入破产保护，请在 12 小时内恢复资金至红线以上',
    createdAt: safeCreatedAt,
    readAt: null,
    expiresAt: safeCreatedAt + LOCAL_MAIL_RETENTION_MS,
  };
}

/** 去重写入一封本城本地通知信；同编号信已存在时跳过并返回 false。 */
export function appendUniqueLocalMail(state: CitySimState, mail: LocalMailItem): boolean {
  if (state.localMails.some((item) => item.id === mail.id)) {
    return false;
  }
  addLocalMail(state, mail);
  return true;
}

/** 清理已超过 30 天保留期的本城本地通知信，返回实际清理条数。 */
export function pruneStateLocalMails(state: CitySimState, nowMs: number): number {
  const before = state.localMails.length;
  if (before === 0) return 0;
  const kept = pruneExpiredLocalMails(state.localMails, nowMs);
  if (kept.length === before) return 0;
  state.localMails = kept;
  return before - kept.length;
}

export type LocalMailReadStatus = 'updated' | 'already_read' | 'not_found';

/** 原地标记一封本城本地通知信为已读。 */
export function markLocalMailReadInState(
  state: CitySimState,
  mailId: string,
  nowMs: number,
): LocalMailReadStatus {
  const target = state.localMails.find((item) => item.id === mailId);
  if (!target) return 'not_found';
  if (target.readAt !== null) return 'already_read';
  target.readAt = Math.max(0, Math.trunc(nowMs));
  return 'updated';
}
