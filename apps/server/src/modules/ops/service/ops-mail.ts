import {
  MAX_MAIL_LIST_LIMIT,
  type MailCategory,
  type MailListResult,
  type MailMarkReadResult,
} from '@city-link/protocol';
import type { PlayerDoc } from '../../identity';
import { AppError, isMailDocExpired, MAIL_RETENTION_MS, toMailItem } from '../../shared';
import type { CreateMailResult, MailDoc, MailRepository } from '../repository/ops-repository';

export { MAIL_RETENTION_MS, toMailItem };

export interface ListMailsOptions {
  category?: MailCategory;
  limit?: number;
}

export interface OpsMailDeps {
  mailRepository: MailRepository | undefined;
  now: () => number;
  getPlayerMailVersion: (cityId: string | null) => Promise<number>;
  bumpPlayerMailVersion: (cityId: string | null) => Promise<number>;
}

function requireMailRepo(repo: MailRepository | undefined): MailRepository {
  if (!repo) {
    throw new Error('mailRepository 未配置');
  }
  return repo;
}

function assertActivePlayer(player: PlayerDoc): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
}

function compareMailDesc(a: MailDoc, b: MailDoc): number {
  return b.created_at - a.created_at || b.id.localeCompare(a.id);
}

function selectMailsWithinLimit(
  activeDocs: readonly MailDoc[],
  category: MailCategory | undefined,
  limit: number,
): MailDoc[] {
  if (category === 'notice') {
    return activeDocs
      .filter((doc) => doc.category === 'notice')
      .sort(compareMailDesc)
      .slice(0, limit);
  }
  const pool =
    category === 'pending' ? activeDocs.filter((doc) => doc.category === 'pending') : activeDocs;
  const unresolvedPending: MailDoc[] = [];
  const rest: MailDoc[] = [];
  for (const doc of pool) {
    if (doc.category === 'pending' && doc.resolved_at === null) {
      unresolvedPending.push(doc);
    } else {
      rest.push(doc);
    }
  }
  unresolvedPending.sort(compareMailDesc);
  rest.sort(compareMailDesc);

  const pickedPending = unresolvedPending.slice(0, limit);
  const remaining = Math.max(0, limit - pickedPending.length);
  const selected = [...pickedPending, ...rest.slice(0, remaining)];
  selected.sort(compareMailDesc);
  return selected;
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

/** 拉取玩家未过期的服务端站内信：优先保全全部未解决待处理信不被通知信截断，返回完整计数与版本号。 */
export async function executeListMails(
  deps: OpsMailDeps,
  player: PlayerDoc,
  options: ListMailsOptions = {},
): Promise<MailListResult> {
  assertActivePlayer(player);
  const serverTime = deps.now();
  const [rawDocs, mailVersion] = await Promise.all([
    requireMailRepo(deps.mailRepository).listMailsByPlayer(player.id),
    deps.getPlayerMailVersion(player.city_id),
  ]);
  const activeDocs = rawDocs.filter((doc) => !isMailDocExpired(doc, serverTime));

  let pendingCount = 0;
  let unreadNoticeCount = 0;
  for (const doc of activeDocs) {
    if (doc.category === 'pending' && doc.resolved_at === null) {
      pendingCount += 1;
    } else if (doc.category === 'notice' && doc.read_at === null) {
      unreadNoticeCount += 1;
    }
  }

  const clampedLimit = Math.max(
    1,
    Math.min(MAX_MAIL_LIST_LIMIT, Math.trunc(options.limit ?? MAX_MAIL_LIST_LIMIT)),
  );
  const selected = selectMailsWithinLimit(activeDocs, options.category, clampedLimit);
  return {
    serverTime,
    items: selected.map(toMailItem),
    pendingCount,
    unreadNoticeCount,
    mailVersion,
  };
}

/** 批量标记本人站内信为已读：任一 ID 不存在或非本人即返回 NOT_FOUND（无部分写入）；notice 设 30 天过期。 */
export async function executeMarkMailsRead(
  deps: OpsMailDeps,
  player: PlayerDoc,
  mailIds: readonly string[],
): Promise<MailMarkReadResult> {
  assertActivePlayer(player);
  const serverTime = deps.now();
  const uniqueIds = Array.from(new Set(mailIds));
  const updatedIds =
    uniqueIds.length === 0
      ? []
      : await requireMailRepo(deps.mailRepository).markMailsRead(
          player.id,
          uniqueIds,
          serverTime,
          serverTime + MAIL_RETENTION_MS,
        );
  const mailVersion =
    updatedIds.length > 0
      ? await deps.bumpPlayerMailVersion(player.city_id)
      : await deps.getPlayerMailVersion(player.city_id);
  return { serverTime, updatedIds, mailVersion };
}
