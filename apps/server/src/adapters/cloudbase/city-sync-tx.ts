import type {
  ApplyBorderPairMutationTxInput,
  ApplyBorderPairMutationTxResult,
  BorderPairDoc,
  CancelBorderConstructionTxInput,
  CancelBorderConstructionTxResult,
  CityDoc,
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
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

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
  return (
    target !== null && !sameRunningPort(target.running_port ?? null, update.expectedRunningPort)
  );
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
      const existing = await getDocOrNull<StoredDoc<BorderPairDoc>>(
        tx.collection('border_pair').doc(input.pairId),
      );
      if (existing?.version !== input.expectedVersion) {
        return { status: 'version_conflict' } as const;
      }
      const { id: pairId, ...pairBody } = input.nextPair;
      await tx.collection('border_pair').doc(pairId).set({ data: pairBody });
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

/** 云数据库条件写入 city_summary（仅当存着的 sync_seq 更旧且未标 ended）。 */
export async function upsertCitySummaryInCloudbase(
  db: CloudbaseDatabase,
  summary: CitySummaryDoc,
  expectedSyncSeq: number,
): Promise<'written' | 'skipped' | 'stale'> {
  return db.runTransaction(async (tx) => {
    const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(summary.city_id));
    if (city?.status !== 'active' || city.sync_seq !== expectedSyncSeq) {
      return 'stale';
    }
    const existing = await getDocOrNull<StoredDoc<CitySummaryDoc>>(
      tx.collection('city_summary').doc(summary.id),
    );
    if (existing && (existing.ended || existing.sync_seq >= summary.sync_seq)) {
      return 'skipped';
    }
    const { id, ...body } = summary;
    await tx.collection('city_summary').doc(id).set({ data: body });
    return 'written';
  });
}

/** 云数据库按游戏日幂等累加 sync_audit。 */
export async function recordSyncAuditInCloudbase(
  db: CloudbaseDatabase,
  delta: SyncAuditDelta,
): Promise<void> {
  const id = `${delta.cityId}_${String(delta.gameDate)}`;
  const existing = await getDocOrNull<StoredDoc<SyncAuditDoc>>(db.collection('sync_audit').doc(id));
  if (!existing) {
    await db
      .collection('sync_audit')
      .doc(id)
      .set({
        data: {
          city_id: delta.cityId,
          game_date: delta.gameDate,
          checks: 1,
          clips: delta.clipped ? 1 : 0,
          clipped_money: delta.clippedMoney,
          clipped_tax: delta.clippedTax,
          clipped_xp: delta.clippedXp,
          last_reasons: delta.clipped ? delta.reasons : [],
          updated_at: delta.nowMs,
        },
      });
    return;
  }
  await db
    .collection('sync_audit')
    .doc(id)
    .update({
      data: {
        checks: existing.checks + 1,
        clips: existing.clips + (delta.clipped ? 1 : 0),
        clipped_money: existing.clipped_money + delta.clippedMoney,
        clipped_tax: existing.clipped_tax + delta.clippedTax,
        clipped_xp: existing.clipped_xp + delta.clippedXp,
        last_reasons: delta.clipped ? delta.reasons : existing.last_reasons,
        updated_at: delta.nowMs,
      },
    });
}

async function clearEndedBorderPairInCloudbase(
  db: CloudbaseDatabase,
  pair: BorderPairDoc,
  cityId: string,
  nowMs: number,
): Promise<void> {
  const side: 'a' | 'b' = pair.city_a === cityId ? 'a' : 'b';
  const nextPair = structuredClone(pair);
  if (side === 'a') nextPair.city_a = null;
  else nextPair.city_b = null;
  nextPair.version = pair.version + 1;

  for (const kind of ['highway', 'rail'] as const) {
    const port = nextPair.ports[kind];
    if (port) {
      const sideDoc = side === 'a' ? port.side_a : port.side_b;
      sideDoc.head = 'none';
      sideDoc.state = 'none';
      sideDoc.matched = false;
      sideDoc.deadline = null;
    }
    const mailId = `${pair.id}_${side}_${kind}`;
    const existingMail = await getDocOrNull<StoredDoc<MailDoc>>(db.collection('mail').doc(mailId));
    if (existingMail) {
      await db
        .collection('mail')
        .doc(mailId)
        .update({ data: { resolved_at: nowMs, player_id: '', city_id: '' } });
    }
  }
  const { id, ...body } = nextPair;
  await db.collection('border_pair').doc(id).set({ data: body });
}

/** 云数据库原子启动城市结束：置 ending 且 sync_seq+1、标 city_summary.ended、清理关联线头信。 */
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

  const [pairsA, pairsB] = await Promise.all([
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
  const allPairs = new Map<string, BorderPairDoc>();
  for (const doc of [...pairsA.data, ...pairsB.data]) {
    allPairs.set(doc._id, fromStoredDoc(doc));
  }
  for (const pair of allPairs.values()) {
    await clearEndedBorderPairInCloudbase(db, pair, cityId, nowMs);
  }
  return true;
}
