/** 把分区和设施操作的失败原因归一成控制器对外统一的 `ActionFailure`。 */

import type { ActionFailure, FacilityActionFailure, ZoneActionFailure } from '@city-link/sim';

const SHARED_ERROR_CODES: ReadonlySet<string> = new Set<ActionFailure['errorCode']>([
  'LEVEL_LOCKED',
  'INSUFFICIENT_FUNDS',
  'UNDO_EXPIRED',
  'UNDO_NOT_APPLICABLE',
  'CONSTRUCTION_NOT_FOUND',
  'CANNOT_CANCEL_DEMOLISH',
  'CONSTRUCTION_ALREADY_FINISHED',
]);

function isSharedErrorCode(code: string): code is ActionFailure['errorCode'] {
  return SHARED_ERROR_CODES.has(code);
}

/** 两边都有的原因照搬，其余都算方案无效；资金不足时带上缺口。 */
export function toActionFailure(failure: ZoneActionFailure | FacilityActionFailure): ActionFailure {
  const { errorCode, requiredMoney, shortfall } = failure;
  if (!isSharedErrorCode(errorCode)) return { ok: false, errorCode: 'INVALID_PLAN' };
  if (errorCode !== 'INSUFFICIENT_FUNDS') return { ok: false, errorCode };
  return { ok: false, errorCode, requiredMoney, shortfall };
}
