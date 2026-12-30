/** 判断一张离线记录能不能收下、翻倍和延长：只有最近一张还没收下的可以；旧文档缺少字段按空处理。 */
export function isOfflineClaimOpen(
  lastOfflineClaimId: string | null | undefined,
  claim: { readonly id: string; readonly claimed_at?: number | null },
): boolean {
  return claim.id === lastOfflineClaimId && claim.claimed_at == null;
}
