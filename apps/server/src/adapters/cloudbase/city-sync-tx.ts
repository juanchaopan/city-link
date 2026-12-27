import type { BorderPortKind } from '@city-link/protocol';
import { isDeadlineExpiredAfterGrace, isNeighborRequestingUs } from '@city-link/sim';
import type {
  ApplyBorderPairMutationTxInput,
  ApplyBorderPairMutationTxResult,
  BorderExpiryGuard,
  BorderPairDoc,
  CancelBorderConstructionTxInput,
  CancelBorderConstructionTxResult,
  CityDoc,
  CityInboxDoc,
  CitySnapshotDoc,
  CitySummaryDoc,
  MailDoc,
  ResolveLineHeadMailSpec,
  RunningPortRef,
  StampCitySyncInput,
  SyncAuditDelta,
  SyncAuditDoc,
  SystemBorderPairMutationTxInput,
  SystemBorderPairMutationTxResult,
} from '../../modules/city/repository/city-repository';
import { MAIL_RETENTION_MS } from '../../modules/shared';
import type { RegionDoc } from '../../modules/world/repository/world-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDocOrNull,
  isDocumentNotFoundError,
  isDuplicateKeyOrConflictError,
  runWithTxRetries,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

const MAX_TX_RETRIES = 4;
const SLOTS_PER_REGION = 16;
const MAX_RUNNING_SCAN_PAGES = 50;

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

interface CloudbaseBorderTxEffects {
  pairId: string;
  expectedVersion: number;
  nextPair: BorderPairDoc;
  notifyCityIds: readonly string[];
  lineHeadMail?: { mail: MailDoc; recipientCityId: string } | null;
  resolveLineHeadMails?: readonly ResolveLineHeadMailSpec[];
  noticeMail?: { mail: MailDoc; recipientCityId: string } | null;
  runningPortUpdate?: {
    targetCityId: string;
    expectedRunningPort: RunningPortRef | null;
    nextRunningPort: RunningPortRef | null;
  } | null;
  secondaryRunningPortUpdate?: {
    targetCityId: string;
    expectedRunningPort: RunningPortRef | null;
    nextRunningPort: RunningPortRef | null;
  } | null;
}

async function resolveLineHeadMailInTx(
  tx: CloudbaseTransaction,
  db: CloudbaseDatabase,
  resolve: ResolveLineHeadMailSpec,
): Promise<void> {
  const existing = await getDocOrNull<StoredDoc<MailDoc>>(
    tx.collection('mail').doc(resolve.mailId),
  );
  if (existing?.city_id !== resolve.cityId) return;
  const alreadyResolved = existing.resolved_at !== null;
  const updateData: Record<string, unknown> = {
    resolved_at: resolve.nowMs,
    expires_at: resolve.nowMs + MAIL_RETENTION_MS,
  };
  if (resolve.detachOwner) {
    updateData.player_id = '';
    updateData.city_id = '';
  }
  await tx.collection('mail').doc(resolve.mailId).update({ data: updateData });
  if (!resolve.detachOwner && !alreadyResolved) {
    await tx
      .collection('city_inbox')
      .doc(resolve.cityId)
      .update({ data: { mail_version: db.command.inc(1) } });
  }
}

async function deliverNoticeMailInTx(
  tx: CloudbaseTransaction,
  db: CloudbaseDatabase,
  notice: NonNullable<CloudbaseBorderTxEffects['noticeMail']>,
): Promise<void> {
  const existing = await getDocOrNull<StoredDoc<MailDoc>>(
    tx.collection('mail').doc(notice.mail.id),
  );
  if (existing) return;
  await tx.collection('mail').add({ data: toStoredDoc(notice.mail) });
  await tx
    .collection('city_inbox')
    .doc(notice.recipientCityId)
    .update({ data: { mail_version: db.command.inc(1) } });
}

async function applyBorderSideEffectsInTx(
  tx: CloudbaseTransaction,
  db: CloudbaseDatabase,
  effects: CloudbaseBorderTxEffects,
): Promise<void> {
  const { id: pairId, ...pairBody } = effects.nextPair;
  if (effects.expectedVersion === 0) {
    await tx.collection('border_pair').add({ data: toStoredDoc(effects.nextPair) });
  } else {
    await tx.collection('border_pair').doc(pairId).set({ data: pairBody });
  }

  for (const notifyCityId of effects.notifyCityIds) {
    await tx
      .collection('city_inbox')
      .doc(notifyCityId)
      .update({ data: { ports_version: db.command.inc(1) } });
  }
  if (effects.lineHeadMail) {
    const { id: mailId, ...mailBody } = effects.lineHeadMail.mail;
    await tx.collection('mail').doc(mailId).set({ data: mailBody });
    await tx
      .collection('city_inbox')
      .doc(effects.lineHeadMail.recipientCityId)
      .update({ data: { mail_version: db.command.inc(1) } });
  }
  for (const resolve of effects.resolveLineHeadMails ?? []) {
    await resolveLineHeadMailInTx(tx, db, resolve);
  }
  if (effects.noticeMail) {
    await deliverNoticeMailInTx(tx, db, effects.noticeMail);
  }
  for (const update of [effects.runningPortUpdate, effects.secondaryRunningPortUpdate]) {
    if (!update) continue;
    await tx
      .collection('city')
      .doc(update.targetCityId)
      .update({ data: { running_port: update.nextRunningPort } });
  }
}

async function checkRunningPortConflictInTx(
  tx: CloudbaseTransaction,
  update: CloudbaseBorderTxEffects['runningPortUpdate'],
): Promise<boolean> {
  if (!update) return false;
  const target = await getDocOrNull<StoredDoc<CityDoc>>(
    tx.collection('city').doc(update.targetCityId),
  );
  if (target?.status !== 'active') return true;
  return !sameRunningPort(target.running_port ?? null, update.expectedRunningPort);
}

interface CloudbaseBorderMutationParams extends CloudbaseBorderTxEffects {
  actorGuard?: { actorCityId: string; expectedSyncSeq: number };
}

async function executeBorderPairMutationInCloudbase(
  db: CloudbaseDatabase,
  params: CloudbaseBorderMutationParams,
): Promise<ApplyBorderPairMutationTxResult> {
  try {
    return await db.runTransaction(async (tx) => {
      if (params.actorGuard) {
        const actorCity = await getDocOrNull<StoredDoc<CityDoc>>(
          tx.collection('city').doc(params.actorGuard.actorCityId),
        );
        if (
          actorCity?.status !== 'active' ||
          actorCity.sync_seq !== params.actorGuard.expectedSyncSeq
        ) {
          return { status: 'stale' } as const;
        }
      }
      const existing = await getDocOrNull<StoredDoc<BorderPairDoc>>(
        tx.collection('border_pair').doc(params.pairId),
      );
      if ((existing?.version ?? 0) !== params.expectedVersion) {
        return { status: 'version_conflict' } as const;
      }
      if (
        (await checkRunningPortConflictInTx(tx, params.runningPortUpdate)) ||
        (await checkRunningPortConflictInTx(tx, params.secondaryRunningPortUpdate))
      ) {
        return { status: 'running_port_conflict' } as const;
      }
      await applyBorderSideEffectsInTx(tx, db, params);
      return { status: 'committed', pair: params.nextPair } as const;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return { status: 'version_conflict' };
    throw error;
  }
}

/** 云数据库单事务写 border_pair + 对方 ports_version + 线头信 + running_port。 */
export function applyBorderPairMutationInCloudbase(
  db: CloudbaseDatabase,
  input: ApplyBorderPairMutationTxInput,
): Promise<ApplyBorderPairMutationTxResult> {
  return executeBorderPairMutationInCloudbase(db, {
    actorGuard: { actorCityId: input.actorCityId, expectedSyncSeq: input.expectedSyncSeq },
    pairId: input.pairId,
    expectedVersion: input.expectedVersion,
    nextPair: input.nextPair,
    notifyCityIds: input.notifyCityId ? [input.notifyCityId] : [],
    lineHeadMail: input.lineHeadMail,
    resolveLineHeadMails: input.resolveLineHeadMail ? [input.resolveLineHeadMail] : [],
    noticeMail: input.noticeMail,
    runningPortUpdate: input.runningPortUpdate,
    secondaryRunningPortUpdate: input.secondaryRunningPortUpdate,
  });
}

function mergeCloudbaseResolveSpecs(
  single?: ResolveLineHeadMailSpec | null,
  list?: readonly ResolveLineHeadMailSpec[],
): ResolveLineHeadMailSpec[] {
  const out: ResolveLineHeadMailSpec[] = [];
  if (single) out.push(single);
  if (list) out.push(...list);
  return out;
}

/** 云数据库系统级单事务更新 border_pair（供 tick 期限调度与 city_end 使用）。 */
export async function updateBorderPairSystemInCloudbase(
  db: CloudbaseDatabase,
  input: SystemBorderPairMutationTxInput,
): Promise<SystemBorderPairMutationTxResult> {
  const res = await executeBorderPairMutationInCloudbase(db, {
    pairId: input.pairId,
    expectedVersion: input.expectedVersion,
    nextPair: input.nextPair,
    notifyCityIds: input.notifyCityIds ?? [],
    lineHeadMail: input.lineHeadMail,
    resolveLineHeadMails: mergeCloudbaseResolveSpecs(
      input.resolveLineHeadMail,
      input.resolveLineHeadMails,
    ),
    noticeMail: input.noticeMail,
    runningPortUpdate: input.runningPortUpdate,
    secondaryRunningPortUpdate: input.secondaryRunningPortUpdate,
  });
  return res.status === 'stale' ? { status: 'version_conflict' } : res;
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
            ? {
                ...item,
                status: 'cancelled' as const,
                reasonCode: input.reasonCode,
                ...(input.cancelledRefund !== undefined
                  ? { cancelledRefund: input.cancelledRefund }
                  : {}),
              }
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

function isExpiredRunningSideForGuard(
  ourDoc: { state?: string; matched?: boolean; deadline?: number | null },
  guard: BorderExpiryGuard,
  nowMs: number,
): boolean {
  if (ourDoc.state !== 'running' || ourDoc.matched === true || ourDoc.deadline == null) {
    return false;
  }
  if (!isDeadlineExpiredAfterGrace(ourDoc.deadline, nowMs)) return false;
  return guard.minGraceExpiredAtMs === undefined || nowMs >= guard.minGraceExpiredAtMs;
}

function resolveBorderGuardSides(
  pair: StoredDoc<BorderPairDoc>,
  port: NonNullable<BorderPairDoc['ports']['highway']>,
  side: 'a' | 'b',
) {
  return side === 'a'
    ? {
        expectedSlotId: pair.slot_a,
        ourDoc: port.side_a,
        otherDoc: port.side_b,
        otherCityId: pair.city_b,
      }
    : {
        expectedSlotId: pair.slot_b,
        ourDoc: port.side_b,
        otherDoc: port.side_a,
        otherCityId: pair.city_a,
      };
}

async function verifyBorderExpiryGuardInTx(
  tx: CloudbaseTransaction,
  city: StoredDoc<CityDoc>,
  guard: BorderExpiryGuard,
  nowMs: number,
): Promise<boolean> {
  const storedPair = await getDocOrNull<StoredDoc<BorderPairDoc>>(
    tx.collection('border_pair').doc(guard.pairId),
  );
  const port = storedPair?.ports[guard.kind];
  if (!storedPair || !port) return false;
  const resolved = resolveBorderGuardSides(storedPair, port, guard.side);
  if (resolved.expectedSlotId !== city.slot_id) return false;
  if (!isExpiredRunningSideForGuard(resolved.ourDoc, guard, nowMs)) return false;
  const otherCity = resolved.otherCityId
    ? await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(resolved.otherCityId))
    : null;
  return isNeighborRequestingUs({
    hasNeighborCity: otherCity?.status === 'active',
    neighborHead: resolved.otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
}

/** 云数据库原子启动城市结束：事务内复核活跃态与可选线头宽限到期条件，置 ending、sync_seq+1 与 summary.ended。 */
export async function beginCityEndInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  reason: string,
  nowMs: number,
  borderExpiryGuard?: BorderExpiryGuard,
): Promise<boolean> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
      if (city?.status !== 'active') return false;
      if (
        borderExpiryGuard &&
        !(await verifyBorderExpiryGuardInTx(tx, city, borderExpiryGuard, nowMs))
      ) {
        return false;
      }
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
      const summary = await getDocOrNull<StoredDoc<CitySummaryDoc>>(
        tx.collection('city_summary').doc(cityId),
      );
      if (summary) {
        await tx
          .collection('city_summary')
          .doc(cityId)
          .update({ data: { ended: true } });
      }
      return true;
    }),
  );
}

/** 按 next_due_at 索引查询已到期的 border_pair 文档（升序）。 */
export async function listDueBorderPairsInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<BorderPairDoc[]> {
  const res = await db
    .collection('border_pair')
    .where({ next_due_at: db.command.lte(nowMs) })
    .orderBy('next_due_at', 'asc')
    .limit(Math.min(limit, CLOUDBASE_MAX_LIMIT))
    .get<StoredDoc<BorderPairDoc>>();
  return res.data
    .map(fromStoredDoc)
    .filter((pair) => pair.next_due_at != null && pair.next_due_at <= nowMs);
}

function hasRunningPortSide(pair: BorderPairDoc): boolean {
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (port && (port.side_a.state === 'running' || port.side_b.state === 'running')) {
      return true;
    }
  }
  return false;
}

function buildRunningDueRangeCond(
  db: CloudbaseDatabase,
  cursor: { dueAt: number; id: string } | null,
  maxDueAt?: number,
): Record<string, unknown> {
  const _ = db.command;
  if (!cursor) {
    const dueBound = maxDueAt !== undefined ? _.and([_.gt(0), _.lte(maxDueAt)]) : _.gt(0);
    return { next_due_at: dueBound };
  }
  const afterDue =
    maxDueAt !== undefined ? _.and([_.gt(cursor.dueAt), _.lte(maxDueAt)]) : _.gt(cursor.dueAt);
  return _.or([
    { next_due_at: afterDue },
    { next_due_at: cursor.dueAt, _id: _.gt(cursor.id) },
  ]) as Record<string, unknown>;
}

/** 查询存在 running 态侧的 border_pair：用 `_.or` 下推过滤并按 `(next_due_at, _id)` 游标分页，避免被 waiting/frozen 挤占或单页截断。 */
export async function listRunningBorderPairsInCloudbase(
  db: CloudbaseDatabase,
  maxDueAt?: number,
): Promise<BorderPairDoc[]> {
  const _ = db.command;
  const runningFilter = _.or([
    { 'ports.highway.side_a.state': 'running' },
    { 'ports.highway.side_b.state': 'running' },
    { 'ports.rail.side_a.state': 'running' },
    { 'ports.rail.side_b.state': 'running' },
  ]);
  const collected = new Map<string, BorderPairDoc>();
  let cursor: { dueAt: number; id: string } | null = null;

  for (let page = 0; page < MAX_RUNNING_SCAN_PAGES; page += 1) {
    const dueFilter = buildRunningDueRangeCond(db, cursor, maxDueAt);
    const where = _.and([runningFilter, dueFilter]) as Record<string, unknown>;
    const res = await db
      .collection('border_pair')
      .where(where)
      .orderBy('next_due_at', 'asc')
      .orderBy('_id', 'asc')
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<BorderPairDoc>>();

    const rows = res.data;
    for (const raw of rows) {
      const pair = fromStoredDoc(raw);
      if (hasRunningPortSide(pair)) {
        collected.set(pair.id, pair);
      }
    }
    if (rows.length < CLOUDBASE_MAX_LIMIT) break;
    const last = rows[rows.length - 1];
    if (!last || typeof last.next_due_at !== 'number') break;
    cursor = { dueAt: last.next_due_at, id: last._id };
  }
  return Array.from(collected.values());
}

/** 原子释放已结束城市占用的位置、按需递减地区在用数并清空 player.city_id（重入幂等）。 */
export async function releaseEndedCitySlotAndPlayerInCloudbase(
  db: CloudbaseDatabase,
  input: { cityId: string; slotId: string; playerId: string; regionId?: string },
): Promise<{ slotReleased: boolean }> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const slot = await getDocOrNull<{ city_id: string | null }>(
        tx.collection('slot').doc(input.slotId),
      );
      let slotReleased = false;
      if (slot?.city_id === input.cityId) {
        await tx
          .collection('slot')
          .doc(input.slotId)
          .update({
            data: { city_id: null, free: true, held_by: null, held_until: null, held_for: null },
          });
        slotReleased = true;
        if (input.regionId) {
          const region = await getDocOrNull<StoredDoc<RegionDoc>>(
            tx.collection('region').doc(input.regionId),
          );
          if (region) {
            const nextCount = Math.max(0, region.city_count - 1);
            const nextState =
              region.state === 'full' && nextCount < SLOTS_PER_REGION ? 'open' : region.state;
            await tx
              .collection('region')
              .doc(input.regionId)
              .update({ data: { city_count: nextCount, state: nextState } });
          }
        }
      }
      const player = await getDocOrNull<{ city_id: string | null }>(
        tx.collection('player').doc(input.playerId),
      );
      if (player?.city_id === input.cityId) {
        await tx
          .collection('player')
          .doc(input.playerId)
          .update({ data: { city_id: null } });
      }
      return { slotReleased };
    }),
  );
}

/** 标记已结束城市进入 history 状态。 */
export async function markCityHistoryInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<void> {
  await db
    .collection('city')
    .where({ _id: cityId, status: 'ending' })
    .update({ data: { status: 'history', end_step: 6 } });
}

/** 标记单侧线头已发送至第 notifiedDay 天订阅通知（带事务冲突重试并递增 version）。 */
export async function markBorderPortNotifiedInCloudbase(
  db: CloudbaseDatabase,
  input: { pairId: string; side: 'a' | 'b'; kind: BorderPortKind; notifiedDay: number },
): Promise<void> {
  await runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const stored = await getDocOrNull<StoredDoc<BorderPairDoc>>(
        tx.collection('border_pair').doc(input.pairId),
      );
      if (!stored) return;
      const pair = fromStoredDoc(stored);
      const port = pair.ports[input.kind];
      if (!port) return;
      const sideDoc = input.side === 'a' ? port.side_a : port.side_b;
      if ((sideDoc.notified ?? 0) >= input.notifiedDay) return;
      sideDoc.notified = input.notifiedDay;
      pair.version += 1;
      const { id, ...body } = pair;
      await tx.collection('border_pair').doc(id).set({ data: body });
    }),
  );
}

/** 一次查询本地区全部城市摘要（最多 16 条）。 */
export async function listCitySummariesByRegionInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
): Promise<CitySummaryDoc[]> {
  const res = await db
    .collection('city_summary')
    .where({ region_id: regionId })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CitySummaryDoc>>();
  return res.data.map(fromStoredDoc).sort((a, b) => a.city_id.localeCompare(b.city_id));
}

/** 一次查询本地区涉及的全部 border_pair（含区内与跨地区口岸）。 */
export async function listBorderPairsByRegionInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
): Promise<BorderPairDoc[]> {
  const _ = db.command;
  const condition = _.or([{ region_a: regionId }, { region_b: regionId }]) as Record<
    string,
    unknown
  >;
  const res = await db
    .collection('border_pair')
    .where(condition)
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<BorderPairDoc>>();
  return res.data.map(fromStoredDoc);
}

/** 原子给 city_inbox.toll_pending 累加过路费并推进 toll_upto = max(toll_upto, gameDate)。 */
export async function incrementCityTollPendingInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  deltaAmount: number,
  gameDate: number,
): Promise<void> {
  const delta = Math.trunc(deltaAmount);
  if (delta <= 0) return;
  const targetGameDate = Math.trunc(gameDate);
  await runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const inbox = await getDocOrNull<StoredDoc<CityInboxDoc>>(
        tx.collection('city_inbox').doc(cityId),
      );
      if (!inbox) return;
      const nextPending = inbox.toll_pending + delta;
      const nextUpto = Math.max(inbox.toll_upto, targetGameDate);
      await tx
        .collection('city_inbox')
        .doc(cityId)
        .update({ data: { toll_pending: nextPending, toll_upto: nextUpto } });
    }),
  );
}

function hasForeignGatewayInCloudSummary(summary: CitySummaryDoc): boolean {
  if (summary.ended) return false;
  if (
    (summary.facilities?.internationalAirport ?? 0) > 0 ||
    (summary.facilities?.internationalPort ?? 0) > 0
  ) {
    return true;
  }
  return (
    summary.hub_facilities?.some(
      (f) => f.subtype === 'internationalAirport' || f.subtype === 'internationalPort',
    ) ?? false
  );
}

const MAX_REGION_QUERY_BATCH = 100;

/** 统计指定地区集合中拥有在用国际机场或国际港的非 ended 城市数。 */
export async function countActiveCitiesWithForeignGatewayInCloudbase(
  db: CloudbaseDatabase,
  regionIds: readonly string[],
): Promise<number> {
  const uniqueIds = Array.from(new Set(regionIds));
  if (uniqueIds.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < uniqueIds.length; i += MAX_REGION_QUERY_BATCH) {
    const chunk = uniqueIds.slice(i, i + MAX_REGION_QUERY_BATCH);
    const res = await db
      .collection('city_summary')
      .where({ region_id: db.command.in(chunk), ended: false })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<CitySummaryDoc>>();
    for (const doc of res.data) {
      if (hasForeignGatewayInCloudSummary(fromStoredDoc(doc))) {
        total += 1;
      }
    }
  }
  return total;
}
