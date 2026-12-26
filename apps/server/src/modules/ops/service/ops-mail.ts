import { MAX_MAIL_LIST_LIMIT, type MailCategory, type MailItem } from '@city-link/protocol';
import { DAY_MS } from '../../shared';
import type { CreateMailResult, MailDoc, MailRepository } from '../repository/ops-repository';

/** 已读通知信与已解决待处理信的保留时长（30 天）。 */
export const MAIL_RETENTION_MS = 30 * DAY_MS;

export interface ListMailsOptions {
  category?: MailCategory;
  limit?: number;
}

export interface ListMailsOutcome {
  serverTime: number;
  items: MailItem[];
  pendingCount: number;
  unreadNoticeCount: number;
}

export interface MarkMailsReadOutcome {
  serverTime: number;
  updatedIds: string[];
}

function isMailExpired(doc: MailDoc, nowMs: number): boolean {
  if (doc.category === 'pending' && doc.resolved_at === null) {
    return false;
  }
  return doc.expires_at !== null && doc.expires_at <= nowMs;
}

/** 将领域 MailDoc 转换为协议 MailItem（升级奖励信附带 rewardClaimed 标记）。 */
export function toMailItem(doc: MailDoc): MailItem {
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

function requireMailRepo(repo: MailRepository | undefined): MailRepository {
  if (!repo) {
    throw new Error('mailRepository 未配置');
  }
  return repo;
}

/** 幂等写入服务端站内信；未解决的 pending 信与未领取升级奖励信绝不设过期时间。 */
export function executeCreateMail(
  repo: MailRepository | undefined,
  doc: MailDoc,
): Promise<CreateMailResult> {
  const sanitized: MailDoc =
    doc.category === 'pending' && doc.resolved_at === null
      ? { ...doc, expires_at: null }
      : { ...doc };
  return requireMailRepo(repo).createMailIdempotent(sanitized);
}

/** 拉取玩家未过期的服务端站内信，按 created_at 降序并返回两栏未处理/未读计数。 */
export async function executeListMails(
  repo: MailRepository | undefined,
  now: () => number,
  playerId: string,
  options: ListMailsOptions = {},
): Promise<ListMailsOutcome> {
  const serverTime = now();
  const rawDocs = await requireMailRepo(repo).listMailsByPlayer(playerId);
  const activeDocs = rawDocs.filter((doc) => !isMailExpired(doc, serverTime));

  let pendingCount = 0;
  let unreadNoticeCount = 0;
  for (const doc of activeDocs) {
    if (doc.category === 'pending' && doc.resolved_at === null) {
      pendingCount += 1;
    } else if (doc.category === 'notice' && doc.read_at === null) {
      unreadNoticeCount += 1;
    }
  }

  const filtered = options.category
    ? activeDocs.filter((doc) => doc.category === options.category)
    : activeDocs;
  filtered.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));

  const clampedLimit = Math.max(
    1,
    Math.min(MAX_MAIL_LIST_LIMIT, Math.trunc(options.limit ?? MAX_MAIL_LIST_LIMIT)),
  );
  return {
    serverTime,
    items: filtered.slice(0, clampedLimit).map(toMailItem),
    pendingCount,
    unreadNoticeCount,
  };
}

/** 批量标记本人未读站内信为已读：notice 类加 30 天过期，pending 类不设过期。 */
export async function executeMarkMailsRead(
  repo: MailRepository | undefined,
  now: () => number,
  playerId: string,
  mailIds: readonly string[],
): Promise<MarkMailsReadOutcome> {
  const serverTime = now();
  const uniqueIds = Array.from(new Set(mailIds));
  if (uniqueIds.length === 0) {
    return { serverTime, updatedIds: [] };
  }
  const updatedIds = await requireMailRepo(repo).markMailsRead(
    playerId,
    uniqueIds,
    serverTime,
    serverTime + MAIL_RETENTION_MS,
  );
  return { serverTime, updatedIds };
}

/** 将本人的一封待处理信标记为已解决并设置 30 天后过期，返回最新 MailItem。 */
export async function executeResolveMail(
  repo: MailRepository | undefined,
  now: () => number,
  playerId: string,
  mailId: string,
): Promise<MailItem | null> {
  const serverTime = now();
  const updated = await requireMailRepo(repo).resolveMail(
    playerId,
    mailId,
    serverTime,
    serverTime + MAIL_RETENTION_MS,
  );
  return updated ? toMailItem(updated) : null;
}
