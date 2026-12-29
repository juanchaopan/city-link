/**
 * 每小时自动产生的收支和经验在离线队列里怎么并、怎么挪。
 *
 * 服务端只把离开以后第一次盖章的那一批当离线段，整批撤掉里面的税和维护费，改按离线记录结算。
 * 没网时攒下的这些数因此都要放进第一批：留在后面的批次里，维护费就会和离线记录各扣一次。
 */

import type {
  BudgetByService,
  CitySyncResult,
  SyncChanges,
  TaxByClass,
  TaxRateByClass,
} from '@city-link/protocol';

/** 一段时间里攒下、随下一批同步上报的税、维护费、经验和政策档位。 */
export interface SyncAccrual {
  readonly moneyDelta: number;
  readonly taxReportedByClass: TaxByClass;
  readonly expenseReported?: number;
  /** `expenseReported` 里的每小时维护费。 */
  readonly maintenanceReported?: number;
  readonly xpDelta?: number;
  readonly budgetByService?: BudgetByService;
  readonly taxByClass?: TaxRateByClass;
}

/** 批次里和自动收支有关的字段；存下来的旧队列没有 `maintenanceReported`，按 0 算。 */
export interface AccrualBatch {
  readonly batchId: string;
  readonly partIndex: number;
  readonly partCount: number;
  readonly moneyDelta: number;
  readonly taxReportedByClass: TaxByClass;
  readonly expenseReported: number;
  readonly maintenanceReported?: number;
  readonly xpDelta: number;
  readonly changes: SyncChanges;
  readonly baselineRebuild?: unknown;
  /** 可能已经发到服务端以后才并进来的部分（仅本地使用，不发往服务端）。 */
  readonly lateAccrual?: SyncAccrual;
}

const NO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 四类税的合计。 */
export function sumTaxByClass(tax: TaxByClass): number {
  return tax.residential + tax.commercial + tax.industrial + tax.agricultural;
}

function addTaxByClass(a: TaxByClass, b: TaxByClass): TaxByClass {
  return {
    residential: a.residential + b.residential,
    commercial: a.commercial + b.commercial,
    industrial: a.industrial + b.industrial,
    agricultural: a.agricultural + b.agricultural,
  };
}

function addAccruals(a: SyncAccrual, b: SyncAccrual): SyncAccrual {
  return {
    moneyDelta: a.moneyDelta + b.moneyDelta,
    taxReportedByClass: addTaxByClass(a.taxReportedByClass, b.taxReportedByClass),
    expenseReported: (a.expenseReported ?? 0) + (b.expenseReported ?? 0),
    maintenanceReported: (a.maintenanceReported ?? 0) + (b.maintenanceReported ?? 0),
    xpDelta: (a.xpDelta ?? 0) + (b.xpDelta ?? 0),
  };
}

/** 把一段自动收支并进批次；政策档位由调用方决定放在哪一批。 */
export function mergeAccrual<TBatch extends AccrualBatch>(
  batch: TBatch,
  accrual: SyncAccrual,
): TBatch {
  const total = addAccruals(batch, accrual);
  return { ...batch, ...total };
}

/** 批次里的自动收支：税、维护费和经验；一样都没有时返回 null。 */
function readAccrual(batch: AccrualBatch): SyncAccrual | null {
  const { taxReportedByClass, xpDelta, maintenanceReported = 0 } = batch;
  const tax = sumTaxByClass(taxReportedByClass);
  if (tax === 0 && maintenanceReported === 0 && xpDelta === 0) return null;
  return {
    moneyDelta: tax - maintenanceReported,
    taxReportedByClass,
    expenseReported: maintenanceReported,
    maintenanceReported,
    xpDelta,
  };
}

function removeAccrual<TBatch extends AccrualBatch>(batch: TBatch, accrual: SyncAccrual): TBatch {
  return {
    ...batch,
    moneyDelta: batch.moneyDelta - accrual.moneyDelta,
    taxReportedByClass: { ...NO_TAX },
    expenseReported: batch.expenseReported - (accrual.expenseReported ?? 0),
    maintenanceReported: 0,
    xpDelta: 0,
  };
}

/** 服务端只在最后一片核对收支；重建基线的批次不看收支。 */
export function carriesMoney(batch: AccrualBatch): boolean {
  return batch.partIndex === batch.partCount && !batch.baselineRebuild;
}

/** 把一段自动收支并进可能已经发出过的批次，并记下这一部分是后来加的。 */
export function mergeLateAccrual<TBatch extends AccrualBatch>(
  batch: TBatch,
  accrual: SyncAccrual,
): TBatch {
  const late = batch.lateAccrual ? addAccruals(batch.lateAccrual, accrual) : accrual;
  return { ...mergeAccrual(batch, accrual), lateAccrual: late };
}

/**
 * 把队列里的自动收支都挪到第一个带收支的批次；`isUnsent` 说明批次肯定没有发出过。
 *
 * 第一批可能已经发到服务端、只是没收到回应：只有在可能跨过离线门槛（`allowMergeIntoAttempted`）时，
 * 才把后续未发批次的收支并进去并记作 `lateAccrual`，等回应到了再用 `isLateAccrualIgnored` 判定有没有生效。
 */
export function gatherAccruals<TBatch extends AccrualBatch>(
  queue: readonly TBatch[],
  isUnsent: (batch: TBatch) => boolean,
  options?: { readonly allowMergeIntoAttempted?: boolean },
): TBatch[] {
  const headIdx = queue.findIndex(carriesMoney);
  const next = queue.slice();
  const head = next[headIdx];
  if (!head) return next;
  const headUnsent = isUnsent(head);
  if (!headUnsent && !options?.allowMergeIntoAttempted) return next;
  let gathered = head;
  for (const [idx, batch] of queue.entries()) {
    if (idx <= headIdx || !isUnsent(batch)) continue;
    const accrual = readAccrual(batch);
    if (!accrual) continue;
    next[idx] = removeAccrual(batch, accrual);
    gathered = headUnsent ? mergeAccrual(gathered, accrual) : mergeLateAccrual(gathered, accrual);
  }
  next[headIdx] = gathered;
  return next;
}

/**
 * 后加的部分有没有被服务端忽略。
 *
 * 服务端收到过这一批时，回应的是当时的结果；这次才盖章的离线段，离线记录的结束时刻就是回应的时刻。
 */
export function isLateAccrualIgnored({
  serverTime,
  offlineClaim,
}: Pick<CitySyncResult, 'serverTime' | 'offlineClaim'>): boolean {
  return offlineClaim?.toTime !== serverTime;
}
