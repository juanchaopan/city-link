import type {
  CityDoc,
  CitySummaryDoc,
  RegisterCityVisitTxInput,
  RegisterCityVisitTxResult,
  UpdateCityEndProgressPatch,
} from '../../modules/city/repository/city-repository';
import {
  fromStoredDoc,
  getDocOrNull,
  runWithTxRetries,
  type CloudbaseDatabase,
  type StoredDoc,
} from './db';

const MAX_ID_QUERY_BATCH = 100;

/** 按城市编号读取单份 city_summary 文档。 */
export async function findCitySummaryInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<CitySummaryDoc | null> {
  const doc = await getDocOrNull<StoredDoc<CitySummaryDoc>>(
    db.collection('city_summary').doc(cityId),
  );
  return doc ? fromStoredDoc(doc) : null;
}

/** 分片批量读取多座城市的 city_summary 文档。 */
export async function findCitySummariesByIdsInCloudbase(
  db: CloudbaseDatabase,
  cityIds: readonly string[],
): Promise<CitySummaryDoc[]> {
  const uniqueIds = Array.from(new Set(cityIds));
  if (uniqueIds.length === 0) return [];
  const results: CitySummaryDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_ID_QUERY_BATCH) {
    const batch = uniqueIds.slice(i, i + MAX_ID_QUERY_BATCH);
    const res = await db
      .collection('city_summary')
      .where({ _id: db.command.in(batch) })
      .limit(MAX_ID_QUERY_BATCH)
      .get<StoredDoc<CitySummaryDoc>>();
    for (const doc of res.data) {
      results.push(fromStoredDoc(doc));
    }
  }
  return results;
}

/** 幂等标记 city_summary.ended = true（供 city_end 第 2 步重入使用）。 */
export async function markCitySummaryEndedInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<void> {
  await db
    .collection('city_summary')
    .where({ _id: cityId })
    .update({ data: { ended: true } });
}

/** 条件推进处于 ending 态城市的 end_step 与清理后文件指针。 */
export async function updateCityEndProgressInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  patch: UpdateCityEndProgressPatch,
): Promise<void> {
  const data: Record<string, unknown> = { end_step: patch.end_step };
  if (patch.save_file === null) data.save_file = null;
  if (patch.verified_file === null) data.verified_file = null;
  await db.collection('city').where({ _id: cityId, status: 'ending' }).update({ data });
}

/** 单事务按 syncSeq 单调条件登记参观快照路径，旧序号不会覆盖新快照。 */
export async function registerCityVisitSnapshotInCloudbase(
  db: CloudbaseDatabase,
  input: RegisterCityVisitTxInput,
): Promise<RegisterCityVisitTxResult> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(input.cityId));
      if (city?.player_id !== input.playerId) {
        return { status: 'not_found' } as const;
      }
      const prevFile = city.visit_file ?? null;
      const prevSeq = city.visit_sync_seq ?? 0;
      if (prevFile !== null && input.syncSeq < prevSeq) {
        return { status: 'skipped', visitFile: prevFile } as const;
      }
      await tx
        .collection('city')
        .doc(input.cityId)
        .update({ data: { visit_file: input.visitFile, visit_sync_seq: input.syncSeq } });
      const supersededVisitFile = prevFile && prevFile !== input.visitFile ? prevFile : null;
      return {
        status: 'updated',
        visitFile: input.visitFile,
        supersededVisitFile,
      } as const;
    }),
  );
}

/** 仅删除处于 history 状态的历史城市及其全部关联数据库记录。 */
export async function purgeHistoryCityDataInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<boolean> {
  const removed = await db.collection('city').where({ _id: cityId, status: 'history' }).remove();
  if ((removed.stats?.removed ?? 0) === 0) {
    const existing = await getDocOrNull<StoredDoc<CityDoc>>(db.collection('city').doc(cityId));
    if (existing) return false;
  }

  await Promise.all([
    db.collection('city_summary').where({ _id: cityId }).remove(),
    db.collection('city_snapshot').where({ _id: cityId }).remove(),
    db.collection('city_inbox').where({ _id: cityId }).remove(),
    db.collection('credit_counter').where({ _id: cityId }).remove(),
    db.collection('credit').where({ city_id: cityId }).remove(),
    db.collection('offline_claim').where({ city_id: cityId }).remove(),
    db.collection('reward').where({ city_id: cityId }).remove(),
    db.collection('sync_audit').where({ city_id: cityId }).remove(),
  ]);
  return true;
}
