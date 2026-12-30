/** 从云存档重建服务端基线：补齐没入账的收入，并准备整城内容。 */

import {
  MAX_CREDIT_LIST_LIMIT,
  type PendingCredit,
  type SyncChanges,
  type SyncSummaryReport,
  type TaxByClass,
} from '@city-link/protocol';
import type { CitySaveData } from '@city-link/sim';
import type { GameClient } from '../net/game-client';
import { createEmptySyncChanges, splitSyncBatch, type SyncBatchDraft } from '../net/sync-queue';

/** 四类税收都是 0。 */
export const ZERO_TAX: TaxByClass = {
  residential: 0,
  commercial: 0,
  industrial: 0,
  agricultural: 0,
};

/** 没有可汇报的内容。 */
export const EMPTY_SUMMARY: SyncSummaryReport = { unmetDemand: {}, throughRouteCongestion: [] };

function buildFullChangesFromSave(save: CitySaveData): SyncChanges {
  return {
    zonePatches: save.zonePatches,
    buildingsUpsert: save.buildings,
    buildingsRemove: [],
    roadsUpsert: save.roads,
    roadsRemove: [],
    railsUpsert: save.rails,
    railsRemove: [],
    objectsUpsert: save.objects,
    objectsRemove: [],
    ...(save.transitLines?.length ? { transitLinesUpsert: save.transitLines } : {}),
    constructionsUpsert: save.constructions,
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: save.localState.clearedForestTiles,
    opLogCount: 0,
    opLogDigest: 'baseline-rebuild',
  };
}

/** 重建基线要发的内容；一批装不下整城时留空，由服务端读云存档。 */
export function createBaselineRebuildDraft(params: {
  readonly cityId: string;
  readonly configVersion: number;
  readonly creditsApplied: number;
  readonly sentAt: number;
  readonly save: CitySaveData;
  readonly saveHash: string;
  readonly xpDelta?: number;
}): SyncBatchDraft {
  const { cityId, sentAt, save, saveHash } = params;
  const xpDelta = Math.max(0, Math.trunc(params.xpDelta ?? 0));
  const buildDraft = (fullChanges: SyncChanges): SyncBatchDraft => ({
    configVersion: params.configVersion,
    clientSentAt: sentAt,
    moneyDelta: 0,
    taxReportedByClass: ZERO_TAX,
    expenseReported: 0,
    xpDelta,
    creditsApplied: params.creditsApplied,
    changes: createEmptySyncChanges(),
    summaryReport: EMPTY_SUMMARY,
    baselineRebuild: { saveHash, fullChanges, creditsApplied: save.header.creditsApplied },
  });
  const draft = buildDraft(buildFullChangesFromSave(save));
  const parts = splitSyncBatch({ cityId, draft, baseBatchId: 'baseline_probe', sentAt });
  return parts.length === 1 ? draft : buildDraft(createEmptySyncChanges());
}

/** 取回序号在 `afterSeq` 之后的全部收入，按序号升序。 */
export async function fetchAllUnappliedCredits(
  client: Pick<GameClient, 'listCredits'>,
  cityId: string,
  afterSeq: number,
  seedCredits: readonly PendingCredit[],
): Promise<PendingCredit[]> {
  const bySeq = new Map<number, PendingCredit>();
  for (const credit of seedCredits) {
    if (credit.seq > afterSeq) bySeq.set(credit.seq, credit);
  }

  let cursor = afterSeq;
  for (let page = 0; page < 20; page += 1) {
    const res = await client.listCredits({ cityId, afterSeq: cursor });
    for (const credit of res.credits) {
      if (credit.seq > afterSeq) bySeq.set(credit.seq, credit);
    }
    const last = res.credits[res.credits.length - 1];
    if (!last || res.credits.length < MAX_CREDIT_LIST_LIMIT || last.seq >= res.latestSeq) {
      break;
    }
    cursor = last.seq;
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 存档之后的收入合计，以及最后一笔的序号。 */
export function sumCreditsAfterBaseline(
  credits: readonly PendingCredit[],
  initialSeq: number,
): { sum: number; maxSeq: number } {
  return {
    sum: credits.reduce((total, { amount }) => total + amount, 0),
    maxSeq: credits.reduce((max, { seq }) => Math.max(max, seq), initialSeq),
  };
}
