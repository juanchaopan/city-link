import type {
  BorderPairDoc,
  CityDoc,
  CitySnapshotDoc,
  CitySummaryDoc,
  RegisterCityVisitTxInput,
  RegisterCityVisitTxResult,
  RenameCityTxInput,
  RenameCityTxResult,
  UpdateCityEndProgressPatch,
} from '../../modules/city/repository/city-repository';
import { evaluateCityRenameTxDecision } from '../../modules/shared';
import {
  CLOUDBASE_MAX_LIMIT,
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

/** 单事务原子校验 30 天间隔、扣费并更新 city 名称与 city_snapshot.name。 */
export async function renameCityInCloudbase(
  db: CloudbaseDatabase,
  input: RenameCityTxInput,
): Promise<RenameCityTxResult> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(input.cityId));
      if (city?.player_id !== input.playerId) return { status: 'not_found' } as const;
      if (city.status !== 'active') return { status: 'city_ended' } as const;

      const decision = evaluateCityRenameTxDecision(city, {
        serverNow: input.serverNow,
        freeIntervalMs: input.freeIntervalMs,
        renameFee: input.renameFee,
      });
      if (!decision.ok) return { status: 'insufficient_money' } as const;

      const patch: Record<string, unknown> = {
        name: input.name,
        name_status: 'approved',
        name_changed_at: decision.nextNameChangedAt,
        money: decision.nextMoney,
      };
      if (decision.feeCharged > 0 && city.save_money !== null) {
        patch.save_money = decision.nextSaveMoney;
      }
      await tx.collection('city').doc(input.cityId).update({ data: patch });

      const snapshot = await getDocOrNull<StoredDoc<CitySnapshotDoc>>(
        tx.collection('city_snapshot').doc(input.cityId),
      );
      if (snapshot) {
        await tx
          .collection('city_snapshot')
          .doc(input.cityId)
          .update({ data: { name: input.name } });
      }
      return {
        status: 'renamed',
        name: input.name,
        nameStatus: 'approved',
        nameChangedAt: decision.nextNameChangedAt,
        feeCharged: decision.feeCharged,
        money: decision.nextMoney,
      } as const;
    }),
  );
}

/** 同步更新在用城市快照里的头像编号（快照尚未写入时静默跳过）。 */
export async function updateCitySnapshotAvatarInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  avatarId: number,
): Promise<void> {
  await db
    .collection('city_snapshot')
    .where({ _id: cityId })
    .update({ data: { avatar_id: avatarId } });
}

/** 按主键游标分页扫描 border_pair（供每日维护对账使用）。 */
export async function listBorderPairsPaginatedInCloudbase(
  db: CloudbaseDatabase,
  limit: number,
  afterId?: string,
): Promise<BorderPairDoc[]> {
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(limit)));
  const where: Record<string, unknown> =
    afterId !== undefined ? { _id: db.command.gt(afterId) } : {};
  const res = await db
    .collection('border_pair')
    .where(where)
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<StoredDoc<BorderPairDoc>>();
  return res.data.map(fromStoredDoc);
}

/** 条件对账修正 border_pair 的 city_a / city_b 与 version。 */
export async function reconcileBorderPairCitiesInCloudbase(
  db: CloudbaseDatabase,
  pairId: string,
  expectedVersion: number,
  cityA: string | null,
  cityB: string | null,
): Promise<boolean> {
  const res = await db
    .collection('border_pair')
    .where({ _id: pairId, version: expectedVersion })
    .update({
      data: {
        city_a: cityA,
        city_b: cityB,
        version: expectedVersion + 1,
      },
    });
  return (res.stats?.updated ?? 0) > 0;
}
