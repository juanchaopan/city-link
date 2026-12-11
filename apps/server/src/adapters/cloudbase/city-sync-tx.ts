import type {
  ApplyBorderPairMutationTxInput,
  ApplyBorderPairMutationTxResult,
  BorderPairDoc,
  CancelBorderConstructionTxInput,
  CancelBorderConstructionTxResult,
  CityDoc,
  CitySnapshotDoc,
  CitySummaryDoc,
  MailDoc,
  RunningPortRef,
  StampCitySyncInput,
  SyncAuditDelta,
  SyncAuditDoc,
} from '../../modules/city/repository/city-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDocOrNull,
  isDocumentNotFoundError,
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

const MAX_TX_RETRIES = 4;

/** 查询某座城市关联的全部 border_pair 文档（合并 city_a 与 city_b 两路查询并去重）。 */
export async function listBorderPairsByCityInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<BorderPairDoc[]> {
  const [aRes, bRes] = await Promise.all([
    db
      .collection('border_pair')
      .where({ city_a: cityId })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<BorderPairDoc>>(),
    db
      .collection('border_pair')
      .where({ city_b: cityId })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<BorderPairDoc>>(),
  ]);
  const map = new Map<string, BorderPairDoc>();
  for (const doc of [...aRes.data, ...bRes.data]) {
    map.set(doc._id, fromStoredDoc(doc));
  }
  return Array.from(map.values());
}

function sameRunningPort(a: RunningPortRef | null, b: RunningPortRef | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.pairId === b.pairId && a.kind === b.kind && a.side === b.side;
}

/** 云数据库原子盖章更新 city（校验 status='active' && sync_seq && session_id）。 */
export async function stampCityInCloudbase(
  db: CloudbaseDatabase,
  input: StampCitySyncInput,
): Promise<boolean> {
  try {
    return await db.runTransaction(async (tx) => {
      const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(input.cityId));
      if (
        city?.status !== 'active' ||
        city.sync_seq !== input.expectedSyncSeq ||
        city.session_id !== input.expectedSessionId
      ) {
        return false;
      }
      await tx.collection('city').doc(input.cityId).update({ data: input.patch });
      await tx
        .collection('city_inbox')
        .doc(input.cityId)
        .update({ data: { adjust_flag: input.patch.adjust_pending !== 0 } });
      return true;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

/** 云数据库条件将 last_batch_result.postCommitDone 置为 true。 */
export async function markPostCommitDoneInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  expectedSyncSeq: number,
): Promise<boolean> {
  try {
    return await db.runTransaction(async (tx) => {
      const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
      if (!city?.last_batch_result) return false;
      if (city.status === 'active' && city.sync_seq !== expectedSyncSeq) return false;
      const updatedResult = { ...city.last_batch_result, postCommitDone: true };
      await tx
        .collection('city')
        .doc(cityId)
        .update({ data: { last_batch_result: updatedResult } });
      return true;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

async function applyBorderSideEffectsInTx(
  tx: CloudbaseTransaction,
  db: CloudbaseDatabase,
  input: ApplyBorderPairMutationTxInput,
): Promise<void> {
  const { id: pairId, ...pairBody } = input.nextPair;
  if (input.expectedVersion === 0) {
    await tx.collection('border_pair').add({ data: toStoredDoc(input.nextPair) });
  } else {
    await tx.collection('border_pair').doc(pairId).set({ data: pairBody });
  }

  if (input.notifyCityId) {
    await tx
      .collection('city_inbox')
      .doc(input.notifyCityId)
      .update({ data: { ports_version: db.command.inc(1) } });
  }
  if (input.lineHeadMail) {
    const { id: mailId, ...mailBody } = input.lineHeadMail.mail;
    await tx.collection('mail').doc(mailId).set({ data: mailBody });
    await tx
      .collection('city_inbox')
      .doc(input.lineHeadMail.recipientCityId)
      .update({ data: { mail_version: db.command.inc(1) } });
  }
  if (input.runningPortUpdate) {
    await tx
      .collection('city')
      .doc(input.runningPortUpdate.targetCityId)
      .update({ data: { running_port: input.runningPortUpdate.nextRunningPort } });
  }
}

async function checkRunningPortConflictInTx(
  tx: CloudbaseTransaction,
  update: ApplyBorderPairMutationTxInput['runningPortUpdate'],
): Promise<boolean> {
  if (!update) return false;
  const target = await getDocOrNull<StoredDoc<CityDoc>>(
    tx.collection('city').doc(update.targetCityId),
  );
  if (target?.status !== 'active') return true;
  return !sameRunningPort(target.running_port ?? null, update.expectedRunningPort);
}

/** 云数据库单事务写 border_pair + 对方 ports_version + 线头信 + running_port。 */
export async function applyBorderPairMutationInCloudbase(
  db: CloudbaseDatabase,
  input: ApplyBorderPairMutationTxInput,
): Promise<ApplyBorderPairMutationTxResult> {
  try {
    return await db.runTransaction(async (tx) => {
      const actorCity = await getDocOrNull<StoredDoc<CityDoc>>(
        tx.collection('city').doc(input.actorCityId),
      );
      if (actorCity?.status !== 'active' || actorCity.sync_seq !== input.expectedSyncSeq) {
        return { status: 'stale' } as const;
      }
      const existing = await getDocOrNull<StoredDoc<BorderPairDoc>>(
        tx.collection('border_pair').doc(input.pairId),
      );
      if ((existing?.version ?? 0) !== input.expectedVersion) {
        return { status: 'version_conflict' } as const;
      }
      if (await checkRunningPortConflictInTx(tx, input.runningPortUpdate)) {
        return { status: 'running_port_conflict' } as const;
      }
      await applyBorderSideEffectsInTx(tx, db, input);
      return { status: 'committed', pair: input.nextPair } as const;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return { status: 'version_conflict' };
    throw error;
  }
}

async function writeCancelledPairInTx(
  tx: CloudbaseTransaction,
  input: CancelBorderConstructionTxInput,
): Promise<boolean> {
  const existing = await getDocOrNull<StoredDoc<BorderPairDoc>>(
    tx.collection('border_pair').doc(input.pairId),
  );
  if (input.nextPair === null) {
    return existing === null;
  }
  if ((existing?.version ?? 0) !== input.expectedVersion) {
    return false;
  }
  if (input.expectedVersion === 0) {
    await tx.collection('border_pair').add({ data: toStoredDoc(input.nextPair) });
  } else {
    const { id: pairId, ...pairBody } = input.nextPair;
    await tx.collection('border_pair').doc(pairId).set({ data: pairBody });
  }
  return true;
}

/** 云数据库单事务写入 cancelled_construction + 本城 ports_version+1 + 清单项改 cancelled。 */
export async function cancelBorderConstructionInCloudbase(
  db: CloudbaseDatabase,
  input: CancelBorderConstructionTxInput,
): Promise<CancelBorderConstructionTxResult> {
  try {
    return await db.runTransaction(async (tx) => {
      const actorCity = await getDocOrNull<StoredDoc<CityDoc>>(
        tx.collection('city').doc(input.actorCityId),
      );
      if (actorCity?.status !== 'active' || actorCity.sync_seq !== input.expectedSyncSeq) {
        return { status: 'stale' } as const;
      }
      if (!(await writeCancelledPairInTx(tx, input))) {
        return { status: 'version_conflict' } as const;
      }
      await tx
        .collection('city_inbox')
        .doc(input.actorCityId)
        .update({ data: { ports_version: db.command.inc(1) } });

      if (actorCity.last_batch_result) {
        const updatedOps = actorCity.last_batch_result.immediateOps.map((item) =>
          item.opId === input.opId
            ? { ...item, status: 'cancelled' as const, reasonCode: input.reasonCode }
            : item,
        );
        await tx
          .collection('city')
          .doc(input.actorCityId)
          .update({
            data: {
              last_batch_result: { ...actorCity.last_batch_result, immediateOps: updatedOps },
            },
          });
      }
      return { status: 'committed' } as const;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return { status: 'version_conflict' };
    throw error;
  }
}

/** 云数据库按 sync_seq 单调递增条件写入 city_snapshot（传入 expectedSyncSeq 时事务内校验 city 在用且序号未变；冲突重试耗尽抛错）。 */
export async function upsertCitySnapshotIfNewerInCloudbase(
  db: CloudbaseDatabase,
  snapshot: CitySnapshotDoc,
  expectedSyncSeq?: number,
): Promise<'written' | 'skipped' | 'stale'> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        if (expectedSyncSeq !== undefined) {
          const city = await getDocOrNull<StoredDoc<CityDoc>>(
            tx.collection('city').doc(snapshot.city_id),
          );
          if (city?.status !== 'active' || city.sync_seq !== expectedSyncSeq) {
            return 'stale' as const;
          }
        }
        const existing = await getDocOrNull<StoredDoc<CitySnapshotDoc>>(
          tx.collection('city_snapshot').doc(snapshot.id),
        );
        if (existing && existing.sync_seq >= snapshot.sync_seq) {
          return 'skipped' as const;
        }
        const { id, ...body } = snapshot;
        await tx.collection('city_snapshot').doc(id).set({ data: body });
        return 'written' as const;
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error)) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`写入 city_snapshot ${snapshot.id} 事务冲突重试耗尽`);
}

/** 云数据库条件写入 city_summary（仅当存着的 sync_seq 更旧且未标 ended，冲突时安全重试）。 */
export async function upsertCitySummaryInCloudbase(
  db: CloudbaseDatabase,
  summary: CitySummaryDoc,
  expectedSyncSeq: number,
): Promise<'written' | 'skipped' | 'stale'> {
  for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        const city = await getDocOrNull<StoredDoc<CityDoc>>(
          tx.collection('city').doc(summary.city_id),
        );
        if (city?.status !== 'active' || city.sync_seq !== expectedSyncSeq) {
          return 'stale' as const;
        }
        const existing = await getDocOrNull<StoredDoc<CitySummaryDoc>>(
          tx.collection('city_summary').doc(summary.id),
        );
        if (existing && (existing.ended || existing.sync_seq >= summary.sync_seq)) {
          return 'skipped' as const;
        }
        const { id, ...body } = summary;
        await tx.collection('city_summary').doc(id).set({ data: body });
        return 'written' as const;
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error)) throw error;
    }
  }
  return 'skipped';
}

function buildAuditUpdateData(
  db: CloudbaseDatabase,
  delta: SyncAuditDelta,
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    checks: db.command.inc(1),
    updated_at: delta.nowMs,
  };
  if (delta.clipped) {
    data.clips = db.command.inc(1);
    data.clipped_money = db.command.inc(delta.clippedMoney);
    data.clipped_tax = db.command.inc(delta.clippedTax);
    data.clipped_xp = db.command.inc(delta.clippedXp);
    data.last_reasons = delta.reasons;
  }
  return data;
}

function buildInitialAuditDoc(delta: SyncAuditDelta): Omit<SyncAuditDoc, 'id'> {
  return {
    city_id: delta.cityId,
    game_date: delta.gameDate,
    checks: 1,
    clips: delta.clipped ? 1 : 0,
    clipped_money: delta.clipped ? delta.clippedMoney : 0,
    clipped_tax: delta.clipped ? delta.clippedTax : 0,
    clipped_xp: delta.clipped ? delta.clippedXp : 0,
    last_reasons: delta.clipped ? delta.reasons : [],
    updated_at: delta.nowMs,
  };
}

/** 云数据库按游戏日原子累加 sync_audit（仅在 clipped=true 时累加截断统计）。 */
export async function recordSyncAuditInCloudbase(
  db: CloudbaseDatabase,
  delta: SyncAuditDelta,
): Promise<void> {
  const id = `${delta.cityId}_${String(delta.gameDate)}`;
  const updateData = buildAuditUpdateData(db, delta);
  try {
    const res = await db.collection('sync_audit').doc(id).update({ data: updateData });
    if ((res.stats?.updated ?? 0) > 0) return;
  } catch (error) {
    if (!isDocumentNotFoundError(error)) throw error;
  }
  try {
    await db.collection('sync_audit').add({ data: { _id: id, ...buildInitialAuditDoc(delta) } });
  } catch (error) {
    if (!isDuplicateKeyOrConflictError(error)) throw error;
    await db.collection('sync_audit').doc(id).update({ data: updateData });
  }
}

function clearSideDocOnCityEnd(pair: BorderPairDoc, side: 'a' | 'b'): void {
  if (side === 'a') pair.city_a = null;
  else pair.city_b = null;
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (!port) continue;
    const sideDoc = side === 'a' ? port.side_a : port.side_b;
    sideDoc.head = 'none';
    sideDoc.state = 'none';
    sideDoc.matched = false;
    sideDoc.deadline = null;
    sideDoc.connect_construction = null;
    sideDoc.connect_finish = null;
    sideDoc.cancelled_construction = null;
  }
}

async function clearEndedLineHeadMailsInTx(params: {
  tx: CloudbaseTransaction;
  pairId: string;
  side: 'a' | 'b';
  cityId: string;
  nowMs: number;
}): Promise<void> {
  const { tx, pairId, side, cityId, nowMs } = params;
  for (const kind of ['highway', 'rail'] as const) {
    const mailId = `${pairId}_${side}_${kind}`;
    const existingMail = await getDocOrNull<StoredDoc<MailDoc>>(tx.collection('mail').doc(mailId));
    if (existingMail?.city_id === cityId) {
      await tx
        .collection('mail')
        .doc(mailId)
        .update({ data: { resolved_at: nowMs, player_id: '', city_id: '' } });
    }
  }
}

async function clearEndedBorderPairInCloudbase(
  db: CloudbaseDatabase,
  pairId: string,
  cityId: string,
  nowMs: number,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
    try {
      await db.runTransaction(async (tx) => {
        const stored = await getDocOrNull<StoredDoc<BorderPairDoc>>(
          tx.collection('border_pair').doc(pairId),
        );
        if (!stored) return;
        const freshPair = fromStoredDoc(stored);
        const side: 'a' | 'b' | null =
          freshPair.city_a === cityId ? 'a' : freshPair.city_b === cityId ? 'b' : null;
        if (!side) return;
        const neighborCityId = side === 'a' ? freshPair.city_b : freshPair.city_a;
        const nextPair = structuredClone(freshPair);
        clearSideDocOnCityEnd(nextPair, side);
        nextPair.version = freshPair.version + 1;

        const { id, ...body } = nextPair;
        await tx.collection('border_pair').doc(id).set({ data: body });
        await clearEndedLineHeadMailsInTx({ tx, pairId: freshPair.id, side, cityId, nowMs });
        if (neighborCityId) {
          const neighborInbox = await getDocOrNull<Record<string, unknown>>(
            tx.collection('city_inbox').doc(neighborCityId),
          );
          if (neighborInbox) {
            await tx
              .collection('city_inbox')
              .doc(neighborCityId)
              .update({ data: { ports_version: db.command.inc(1) } });
          }
        }
      });
      return;
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_TX_RETRIES) {
        throw error;
      }
    }
  }
}

/** 云数据库原子启动城市结束：置 ending 且 sync_seq+1、标 city_summary.ended、按事务清理边界与线头信。 */
export async function beginCityEndInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  reason: string,
  nowMs: number,
): Promise<boolean> {
  const ended = await db.runTransaction(async (tx) => {
    const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
    if (city?.status !== 'active') return false;
    const nextLastBatch = city.last_batch_result
      ? { ...city.last_batch_result, postCommitDone: true }
      : null;
    await tx
      .collection('city')
      .doc(cityId)
      .update({
        data: {
          status: 'ending',
          end_reason: reason,
          ended_at: nowMs,
          sync_seq: city.sync_seq + 1,
          running_port: null,
          last_batch_result: nextLastBatch,
        },
      });
    await tx
      .collection('city_summary')
      .doc(cityId)
      .update({ data: { ended: true } });
    return true;
  });
  if (!ended) return false;

  const pairs = await listBorderPairsByCityInCloudbase(db, cityId);
  for (const pair of pairs) {
    await clearEndedBorderPairInCloudbase(db, pair.id, cityId, nowMs);
  }
  return true;
}
