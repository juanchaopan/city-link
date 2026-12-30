import type { CitySyncGuard, CreditDoc } from '../../modules/trade/repository/trade-repository';
import { cloneRecord, type MemoryDatabase } from './store';

/** 校验城市是否仍在用且 sync_seq 未被推进。 */
export function passesCityGuardInMemory(
  db: MemoryDatabase,
  cityId: string,
  guard?: CitySyncGuard,
): boolean {
  if (!guard) return true;
  const city = db.cities.get(cityId);
  return city?.status === 'active' && city.sync_seq === guard.expectedSyncSeq;
}

/** 按 source:sourceId 防重插入入账记录并推进 credit_counter 与 city_inbox.credit_seq。 */
export function insertCreditIfAbsentInMemory(
  db: MemoryDatabase,
  params: {
    cityId: string;
    source: CreditDoc['source'];
    sourceId: string;
    amount: number;
    gameDate: number;
    nowMs: number;
  },
): { created: boolean; credit: CreditDoc } {
  const creditId = `${params.source}:${params.sourceId}`;
  const existing = db.credits.get(creditId);
  if (existing) {
    return { created: false, credit: cloneRecord(existing) };
  }

  const counter = db.creditCounters.get(params.cityId);
  const seq = counter ? counter.next_seq : 1;
  const credit: CreditDoc = {
    id: creditId,
    city_id: params.cityId,
    seq,
    source: params.source,
    source_id: params.sourceId,
    amount: params.amount,
    game_date: params.gameDate,
    created_at: params.nowMs,
  };
  db.credits.set(creditId, credit);

  if (counter) {
    counter.next_seq = seq + 1;
  } else {
    db.creditCounters.set(params.cityId, {
      id: params.cityId,
      city_id: params.cityId,
      next_seq: seq + 1,
    });
  }
  const inbox = db.cityInboxes.get(params.cityId);
  if (inbox) {
    inbox.credit_seq = seq;
  }
  return { created: true, credit: cloneRecord(credit) };
}
