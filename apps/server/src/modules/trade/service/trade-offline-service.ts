import type { OfflineClaimSummary, OfflineCollectResult } from '@city-link/protocol';
import type { PlayerDoc } from '../../identity';
import { AppError, isOfflineClaimOpen } from '../../shared';
import type {
  OfflineClaimDoc,
  OfflineClaimDraft,
  TradeRepository,
} from '../repository/trade-repository';

/** 收下离线记录的输入。 */
export interface CollectOfflineClaimInput {
  player: PlayerDoc;
  cityId: string;
  offlineClaimId: string;
}

/** 按盖章时记下的草案拼装离线记录文档。 */
export function buildOfflineClaimDoc(draft: OfflineClaimDraft): OfflineClaimDoc {
  return {
    id: draft.id,
    city_id: draft.city_id,
    from_time: draft.from_time,
    to_time: draft.to_time,
    cap_hours: draft.cap_hours,
    extra_hours: draft.extra_hours,
    tax_rate_by_class: draft.tax_rate_by_class,
    tax_by_class: draft.tax_by_class,
    maintenance: draft.maintenance,
    tolls_shown: draft.tolls_shown,
    doubled: false,
    extended: false,
    claimed_at: null,
  };
}

/** 把离线记录转成协议里的摘要。 */
export function toOfflineClaimSummary(
  claim: Omit<OfflineClaimDoc, 'city_id' | 'tax_rate_by_class' | 'claimed_at'>,
): OfflineClaimSummary {
  return {
    id: claim.id,
    fromTime: claim.from_time,
    toTime: claim.to_time,
    capHours: claim.cap_hours,
    extraHours: claim.extra_hours,
    taxByClass: { ...claim.tax_by_class },
    maintenance: claim.maintenance,
    tollsShown: claim.tolls_shown,
    doubled: claim.doubled,
    extended: claim.extended,
  };
}

/** 取城市最近一张还没收下的离线记录；城市没有离线记录时不读库。 */
export async function findOpenOfflineClaim(
  repository: TradeRepository,
  lastOfflineClaimId: string | null | undefined,
): Promise<OfflineClaimSummary | null> {
  if (!lastOfflineClaimId) return null;
  const claim = await repository.findOfflineClaimById(lastOfflineClaimId);
  if (!claim || !isOfflineClaimOpen(lastOfflineClaimId, claim)) return null;
  return toOfflineClaimSummary(claim);
}

/** 收下一张离线记录，重复收下也成功。 */
export async function executeCollectOfflineClaim(
  repository: TradeRepository,
  { player, cityId, offlineClaimId }: CollectOfflineClaimInput,
  nowMs: number,
): Promise<OfflineCollectResult> {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  const { status } = await repository.collectOfflineClaim({
    playerId: player.id,
    cityId,
    offlineClaimId,
    nowMs,
  });
  if (status === 'not_found') throw new AppError('NOT_FOUND', '离线记录不存在');
  if (status === 'city_ended') throw new AppError('CITY_ENDED', '城市已结束');
  return { serverTime: nowMs, collected: true };
}
