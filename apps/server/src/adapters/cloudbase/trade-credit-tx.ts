import type { CityDoc } from '../../modules/city/repository/city-repository';
import type {
  CitySyncGuard,
  CreditCounterDoc,
  CreditDoc,
} from '../../modules/trade/repository/trade-repository';
import {
  fromStoredDoc,
  getDocOrNull,
  toStoredDoc,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

/** 事务内校验城市仍在用且 sync_seq 未被推进。 */
export async function verifyCityGuardInCloudbaseTx(
  tx: CloudbaseTransaction,
  cityId: string,
  guard?: CitySyncGuard,
): Promise<boolean> {
  if (!guard) return true;
  const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
  return city !== null && city.status === 'active' && city.sync_seq === guard.expectedSyncSeq;
}

interface BatchCreditEntry {
  source: CreditDoc['source'];
  sourceId: string;
  amount: number;
}

async function writeCounterAndInboxInTx(
  tx: CloudbaseTransaction,
  params: {
    cityId: string;
    hasCounter: boolean;
    nextSeq: number;
    lastCreatedSeq: number;
    inboxExtraData?: Record<string, unknown>;
  },
): Promise<void> {
  if (params.hasCounter) {
    await tx
      .collection('credit_counter')
      .doc(params.cityId)
      .update({ data: { next_seq: params.nextSeq } });
  } else {
    await tx.collection('credit_counter').add({
      data: toStoredDoc<CreditCounterDoc>({
        id: params.cityId,
        city_id: params.cityId,
        next_seq: params.nextSeq,
      }),
    });
  }
  await tx
    .collection('city_inbox')
    .doc(params.cityId)
    .update({ data: { credit_seq: params.lastCreatedSeq, ...params.inboxExtraData } });
}

/** 事务内按 source:sourceId 防重插入多条入账记录，序号连续推进一次。 */
export async function insertCreditsBatchInTx(
  tx: CloudbaseTransaction,
  params: {
    cityId: string;
    entries: readonly BatchCreditEntry[];
    gameDate: number;
    nowMs: number;
    inboxExtraData?: Record<string, unknown>;
  },
): Promise<{ created: boolean; credit: CreditDoc }[]> {
  const existingDocs = await Promise.all(
    params.entries.map((entry) =>
      getDocOrNull<StoredDoc<CreditDoc>>(
        tx.collection('credit').doc(`${entry.source}:${entry.sourceId}`),
      ),
    ),
  );
  const allExisting = existingDocs.every((doc): doc is StoredDoc<CreditDoc> => doc !== null);
  if (allExisting) {
    return existingDocs.map((doc) => ({ created: false, credit: fromStoredDoc(doc) }));
  }

  const counter = await getDocOrNull<StoredDoc<CreditCounterDoc>>(
    tx.collection('credit_counter').doc(params.cityId),
  );
  let nextSeq = counter ? counter.next_seq : 1;
  let lastCreatedSeq = 0;
  const results: { created: boolean; credit: CreditDoc }[] = [];

  for (let i = 0; i < params.entries.length; i += 1) {
    const existing = existingDocs[i];
    const entry = params.entries[i];
    if (!entry) continue;
    if (existing) {
      results.push({ created: false, credit: fromStoredDoc(existing) });
      continue;
    }
    const credit: CreditDoc = {
      id: `${entry.source}:${entry.sourceId}`,
      city_id: params.cityId,
      seq: nextSeq,
      source: entry.source,
      source_id: entry.sourceId,
      amount: entry.amount,
      game_date: params.gameDate,
      created_at: params.nowMs,
    };
    await tx.collection('credit').add({ data: toStoredDoc(credit) });
    lastCreatedSeq = nextSeq;
    nextSeq += 1;
    results.push({ created: true, credit });
  }

  await writeCounterAndInboxInTx(tx, {
    cityId: params.cityId,
    hasCounter: counter !== null,
    nextSeq,
    lastCreatedSeq,
    inboxExtraData: params.inboxExtraData,
  });
  return results;
}

/** 事务内按 source:sourceId 防重插入单条入账记录并推进序号。 */
export async function insertCreditInCloudbaseTx(
  tx: CloudbaseTransaction,
  params: {
    cityId: string;
    source: CreditDoc['source'];
    sourceId: string;
    amount: number;
    gameDate: number;
    nowMs: number;
    inboxExtraData?: Record<string, unknown>;
  },
): Promise<{ created: boolean; credit: CreditDoc }> {
  const [first] = await insertCreditsBatchInTx(tx, {
    cityId: params.cityId,
    entries: [{ source: params.source, sourceId: params.sourceId, amount: params.amount }],
    gameDate: params.gameDate,
    nowMs: params.nowMs,
    inboxExtraData: params.inboxExtraData,
  });
  if (!first) throw new Error('入账批量写入结果为空');
  return first;
}
