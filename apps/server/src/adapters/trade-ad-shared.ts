import type { ServerMailDoc } from '../modules/shared';
import type {
  AdGrantDoc,
  AdGrantResultPayload,
  CreditDoc,
  ExecuteAdGrantTxInput,
  ExecuteAdGrantTxResult,
  ExecuteFreeGrantTxResult,
  VerifyAdGrantByCallbackInput,
  VerifyAdGrantResult,
} from '../modules/trade/repository/trade-repository';

/** 两个存储适配器共用的广告/直接领取事务执行结果载荷。 */
export interface AdPurposeEffectResult {
  status: 'executed' | 'already_consumed' | 'invalid_target' | 'city_ended';
  resultPayload?: AdGrantResultPayload;
  credit?: CreditDoc;
  extraCredit?: CreditDoc;
  mail?: ServerMailDoc;
  mailVersion?: number;
  offlineDoubled?: boolean;
  offlineExtended?: boolean;
  cityEndEnqueued?: boolean;
}

/** 校验凭据可执行性所需的最小字段集（兼容 CloudBase StoredDoc 与内存 AdGrantDoc）。 */
export type ExecutableAdGrantFields = Pick<
  AdGrantDoc,
  'state' | 'player_id' | 'purpose' | 'city_id'
>;

/** 根据已有 transaction_id 命中的 ad_grant，判定 SSV 回调属于幂等重放还是跨凭据冲突。 */
export function classifyExistingTxAdGrant(
  existingByTx: AdGrantDoc,
  input: VerifyAdGrantByCallbackInput,
): VerifyAdGrantResult {
  if (existingByTx.id === input.adGrantId && existingByTx.player_id === input.playerId) {
    return { status: 'already_verified', adGrant: existingByTx };
  }
  return { status: 'rejected', reason: 'transaction_conflict' };
}

/** 校验事务内读出的 ad_grant 是否满足状态、玩家归属与城市归属前置条件。 */
export function checkAdGrantExecutable(
  grant: ExecutableAdGrantFields | null | undefined,
  input: ExecuteAdGrantTxInput,
): 'ok' | 'skipped' | 'already_consumed' {
  if (!grant) return 'skipped';
  if (grant.state === 'executed') return 'already_consumed';
  if (grant.state !== (input.requireState ?? 'verified')) return 'skipped';
  if (input.playerId !== undefined && grant.player_id !== input.playerId) return 'skipped';
  const cityBound = grant.purpose !== 'reroll_slot' && grant.purpose !== 'double_level_reward';
  if (cityBound && grant.city_id !== input.cityId) return 'skipped';
  return 'ok';
}

/** 拼装 `executeAdGrantTransaction` 成功返回结果。 */
export function buildExecutedAdGrantTxResult(
  adGrant: AdGrantDoc,
  effect: AdPurposeEffectResult,
): Extract<ExecuteAdGrantTxResult, { status: 'executed' }> {
  const out: Extract<ExecuteAdGrantTxResult, { status: 'executed' }> = {
    status: 'executed',
    adGrant,
  };
  if (effect.credit) out.credit = effect.credit;
  if (effect.extraCredit) out.extraCredit = effect.extraCredit;
  if (effect.mail) out.mail = effect.mail;
  if (effect.mailVersion !== undefined) out.mailVersion = effect.mailVersion;
  return out;
}

/** 拼装 `executeFreeGrantPurposeTransaction` 成功返回结果。 */
export function buildExecutedFreeGrantTxResult(
  effect: AdPurposeEffectResult,
): Extract<ExecuteFreeGrantTxResult, { status: 'executed' }> {
  const out: Extract<ExecuteFreeGrantTxResult, { status: 'executed' }> = { status: 'executed' };
  if (effect.credit) out.credit = effect.credit;
  if (effect.extraCredit) out.extraCredit = effect.extraCredit;
  if (effect.mail) out.mail = effect.mail;
  if (effect.mailVersion !== undefined) out.mailVersion = effect.mailVersion;
  if (effect.offlineDoubled !== undefined) out.offlineDoubled = effect.offlineDoubled;
  if (effect.offlineExtended !== undefined) out.offlineExtended = effect.offlineExtended;
  if (effect.cityEndEnqueued !== undefined) out.cityEndEnqueued = effect.cityEndEnqueued;
  return out;
}
