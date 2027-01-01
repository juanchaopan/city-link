import type { MailCategory, MailItem, MailKind, MailPayload } from '@city-link/protocol';
import { DAY_MS } from './app-error';

/** 已读通知信与已解决待处理信的保留时长（30 天）。 */
export const MAIL_RETENTION_MS = 30 * DAY_MS;

/** 构造好友申请站内信的确定性主键，避免冷却期满重发堆积多封待处理信。 */
export function makeFriendRequestMailId(requesterPlayerId: string, targetPlayerId: string): string {
  return `friend_req_${requesterPlayerId}_${targetPlayerId}`;
}

/** 按主键核销站内信时的附加类型与发送方约束。 */
export interface ResolveMailFilterOptions {
  kind?: MailKind;
  requesterPlayerId?: string;
}

/** 服务端站内信领域文档（mail 集合，按 player_id 索引）。 */
export interface ServerMailDoc {
  id: string;
  player_id: string;
  city_id: string | null;
  category: MailCategory;
  kind: MailKind;
  payload: MailPayload;
  created_at: number;
  read_at: number | null;
  resolved_at: number | null;
  expires_at: number | null;
}

/** 兼容旧版 `action_required` 分类并归一化为协议 `MailCategory`。 */
export function normalizeMailCategory(raw: MailCategory | 'action_required'): MailCategory {
  return raw === 'action_required' ? 'pending' : raw;
}

/** 兼容旧版 `border_port_deadline` 类型并归一化为协议 `MailKind`。 */
export function normalizeMailKind(raw: string): MailKind {
  return (raw === 'border_port_deadline' ? 'border_stub' : raw) as MailKind;
}

/** 将服务端站内信文档转换为协议 MailItem（升级奖励信附带 rewardClaimed 标记）。 */
export function toMailItem(doc: ServerMailDoc): MailItem {
  const item: MailItem = {
    id: doc.id,
    category: doc.category,
    kind: doc.kind,
    payload: { ...doc.payload },
    createdAt: doc.created_at,
    readAt: doc.read_at,
    resolvedAt: doc.resolved_at,
    expiresAt: doc.expires_at,
  };
  if (doc.kind === 'level_reward') {
    item.rewardClaimed = doc.resolved_at !== null;
  }
  return item;
}

/**
 * 判断站内信是否已到期：未解决的待处理信（`pending` / 旧版 `action_required`）永不过期，
 * 其余信件在 `expires_at !== null && expires_at <= nowMs` 时视为过期。
 */
export function isMailDocExpired(
  doc: {
    readonly category: MailCategory | 'action_required';
    readonly resolved_at: number | null;
    readonly expires_at: number | null;
  },
  nowMs: number,
): boolean {
  if (normalizeMailCategory(doc.category) === 'pending' && doc.resolved_at === null) {
    return false;
  }
  return doc.expires_at !== null && doc.expires_at <= nowMs;
}
