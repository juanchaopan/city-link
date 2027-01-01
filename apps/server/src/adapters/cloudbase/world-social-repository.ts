import { makeOrderedPairId } from '../../modules/shared';
import type {
  FriendshipDoc,
  FriendshipStatus,
  InvitationDoc,
  TryUpdateFriendshipInput,
  WorldRepository,
} from '../../modules/world/repository/world-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  findDocsByIds,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isCollectionNotExistError,
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDatabase,
  type StoredDoc,
} from './db';

const INVITATION_COLLECTION = 'invitation';
const FRIENDSHIP_COLLECTION = 'friendship';
const MAX_BATCH_SIZE = 100;

type CloudbaseWorldSocialMethods = Pick<
  WorldRepository,
  | 'findInvitationByCode'
  | 'listActiveInvitationsByInviter'
  | 'listActiveInvitationsByRegionSlots'
  | 'createInvitation'
  | 'tryConsumeInvitation'
  | 'revokeInvitation'
  | 'listExpiredInvitations'
  | 'deleteInvitationByCode'
  | 'deleteExpiredInvitationsBatch'
  | 'releaseExpiredInviteSlotHolds'
  | 'releasePlayerInviteHolds'
  | 'findFriendship'
  | 'listFriendshipsByPlayer'
  | 'listFriendshipsWithTargets'
  | 'tryCreateFriendship'
  | 'tryUpdateFriendship'
>;

function compareInvitationDesc(a: InvitationDoc, b: InvitationDoc): number {
  return b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

async function listActiveInvitationsByInviterInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  nowMs: number,
): Promise<InvitationDoc[]> {
  const res = await db
    .collection(INVITATION_COLLECTION)
    .where({
      inviter_player_id: playerId,
      expires_at: db.command.gt(nowMs),
      revoked: false,
      used_by: null,
    })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<InvitationDoc>>();
  return res.data
    .map(fromStoredDoc)
    .filter((doc) => !doc.revoked && doc.used_by === null && doc.expires_at > nowMs)
    .sort(compareInvitationDesc);
}

async function listActiveInvitationsByRegionSlotsInCloudbase(
  db: CloudbaseDatabase,
  slotIds: readonly string[],
  nowMs: number,
): Promise<InvitationDoc[]> {
  const uniqueIds = Array.from(new Set(slotIds));
  if (uniqueIds.length === 0) return [];
  const results: InvitationDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + MAX_BATCH_SIZE);
    const res = await db
      .collection(INVITATION_COLLECTION)
      .where({
        target_slot_id: db.command.in(batch),
        revoked: false,
        used_by: null,
        expires_at: db.command.gt(nowMs),
      })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<InvitationDoc>>();
    for (const stored of res.data) {
      const doc = fromStoredDoc(stored);
      if (!doc.revoked && doc.used_by === null && doc.expires_at > nowMs) {
        results.push(doc);
      }
    }
  }
  return results.sort(compareInvitationDesc);
}

async function createInvitationInCloudbase(
  db: CloudbaseDatabase,
  doc: InvitationDoc,
): Promise<boolean> {
  try {
    await db.collection(INVITATION_COLLECTION).add({ data: toStoredDoc({ ...doc, id: doc.code }) });
    return true;
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

async function tryConsumeInvitationInCloudbase(
  db: CloudbaseDatabase,
  code: string,
  usedBy: string,
  usedAt: number,
): Promise<boolean> {
  const res = await db
    .collection(INVITATION_COLLECTION)
    .where({
      _id: code,
      used_by: null,
      revoked: false,
      expires_at: db.command.gt(usedAt),
    })
    .update({ data: { used_by: usedBy, used_at: usedAt } });
  return (res.stats?.updated ?? 0) > 0;
}

async function listExpiredInvitationsInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<InvitationDoc[]> {
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(limit)));
  try {
    const res = await db
      .collection(INVITATION_COLLECTION)
      .where({ expires_at: db.command.lte(nowMs) })
      .orderBy('expires_at', 'asc')
      .limit(maxLimit)
      .get<StoredDoc<InvitationDoc>>();
    return res.data.map(fromStoredDoc);
  } catch (error) {
    if (isCollectionNotExistError(error)) return [];
    throw error;
  }
}

async function deleteExpiredInvitationsBatchInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<{ deleted: number; hasMore: boolean }> {
  const maxBatch = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.trunc(limit)));
  try {
    const found = await db
      .collection(INVITATION_COLLECTION)
      .where({ expires_at: db.command.lte(nowMs) })
      .field({ _id: true })
      .limit(maxBatch)
      .get<{ _id: string }>();
    const ids = found.data.map((doc) => doc._id);
    if (ids.length === 0) return { deleted: 0, hasMore: false };
    const removed = await db
      .collection(INVITATION_COLLECTION)
      .where({ _id: db.command.in(ids) })
      .remove();
    return { deleted: removed.stats?.removed ?? ids.length, hasMore: ids.length >= maxBatch };
  } catch (error) {
    if (isCollectionNotExistError(error)) return { deleted: 0, hasMore: false };
    throw error;
  }
}

async function releaseExpiredInviteSlotHoldsInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<number> {
  const _ = db.command;
  const maxBatch = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.trunc(limit)));
  const found = await db
    .collection('slot')
    .where({ held_for: 'invite', held_until: _.and([_.neq(null), _.lte(nowMs)]) })
    .field({ _id: true })
    .limit(maxBatch)
    .get<{ _id: string }>();
  const ids = found.data.map((doc) => doc._id);
  if (ids.length === 0) return 0;
  const updated = await db
    .collection('slot')
    .where({ _id: _.in(ids), held_for: 'invite', held_until: _.lte(nowMs) })
    .update({ data: { held_by: null, held_until: null, held_for: null } });
  return updated.stats?.updated ?? ids.length;
}

async function releasePlayerInviteHoldsInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
): Promise<number> {
  const updated = await db
    .collection('slot')
    .where({ held_by: playerId, held_for: 'invite' })
    .update({ data: { held_by: null, held_until: null, held_for: null } });
  try {
    await db.collection(INVITATION_COLLECTION).where({ inviter_player_id: playerId }).remove();
  } catch (error) {
    if (!isCollectionNotExistError(error)) throw error;
  }
  return updated.stats?.updated ?? 0;
}

async function listFriendshipsByPlayerInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  status?: FriendshipStatus,
): Promise<FriendshipDoc[]> {
  const condA: Record<string, unknown> = { player_a: playerId };
  const condB: Record<string, unknown> = { player_b: playerId };
  if (status !== undefined) {
    condA.status = status;
    condB.status = status;
  }
  const [resA, resB] = await Promise.all([
    db
      .collection(FRIENDSHIP_COLLECTION)
      .where(condA)
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<FriendshipDoc>>(),
    db
      .collection(FRIENDSHIP_COLLECTION)
      .where(condB)
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<FriendshipDoc>>(),
  ]);
  const merged = new Map<string, FriendshipDoc>();
  for (const stored of [...resA.data, ...resB.data]) {
    merged.set(stored._id, fromStoredDoc(stored));
  }
  return Array.from(merged.values());
}

function listFriendshipsWithTargetsInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  targetIds: readonly string[],
): Promise<FriendshipDoc[]> {
  const ids = targetIds
    .filter((targetId) => targetId !== playerId)
    .map((targetId) => makeOrderedPairId(playerId, targetId));
  return findDocsByIds<FriendshipDoc>(db, FRIENDSHIP_COLLECTION, ids);
}

async function tryCreateFriendshipInCloudbase(
  db: CloudbaseDatabase,
  doc: FriendshipDoc,
): Promise<boolean> {
  const orderedId = makeOrderedPairId(doc.player_a, doc.player_b);
  const [playerA, playerB] =
    doc.player_a < doc.player_b ? [doc.player_a, doc.player_b] : [doc.player_b, doc.player_a];
  try {
    await db
      .collection(FRIENDSHIP_COLLECTION)
      .add({ data: toStoredDoc({ ...doc, id: orderedId, player_a: playerA, player_b: playerB }) });
    return true;
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

async function tryUpdateFriendshipInCloudbase(
  db: CloudbaseDatabase,
  input: TryUpdateFriendshipInput,
): Promise<boolean> {
  const where: Record<string, unknown> = {
    _id: input.id,
    status: input.expectedStatus,
  };
  if (input.expectedRequestedBy !== undefined) {
    where.requested_by = input.expectedRequestedBy;
  }
  const entries = (Object.entries(input.next) as [string, unknown][]).filter(
    ([, value]) => value !== undefined,
  );
  const patch = Object.fromEntries(entries);
  if (Object.keys(patch).length === 0) {
    const matched = await db
      .collection(FRIENDSHIP_COLLECTION)
      .where(where)
      .field({ _id: true })
      .limit(1)
      .get<{ _id: string }>();
    return matched.data.length > 0;
  }
  const res = await db.collection(FRIENDSHIP_COLLECTION).where(where).update({ data: patch });
  return (res.stats?.updated ?? 0) > 0;
}

/** 构造云开发版邀请与好友仓储方法集合。 */
export function buildCloudbaseWorldSocialMethods(): CloudbaseWorldSocialMethods {
  return {
    async findInvitationByCode(code) {
      if (code.length === 0) return null;
      const doc = await getDocOrNull<StoredDoc<InvitationDoc>>(
        getDatabase().collection(INVITATION_COLLECTION).doc(code),
      );
      return doc ? fromStoredDoc(doc) : null;
    },
    listActiveInvitationsByInviter: (playerId, nowMs) =>
      listActiveInvitationsByInviterInCloudbase(getDatabase(), playerId, nowMs),
    listActiveInvitationsByRegionSlots: (slotIds, nowMs) =>
      listActiveInvitationsByRegionSlotsInCloudbase(getDatabase(), slotIds, nowMs),
    createInvitation: (doc) => createInvitationInCloudbase(getDatabase(), doc),
    tryConsumeInvitation: (code, usedBy, usedAt) =>
      tryConsumeInvitationInCloudbase(getDatabase(), code, usedBy, usedAt),
    async revokeInvitation(code) {
      if (code.length === 0) return;
      await getDatabase()
        .collection(INVITATION_COLLECTION)
        .where({ _id: code })
        .update({ data: { revoked: true } });
    },
    listExpiredInvitations: (nowMs, limit) =>
      listExpiredInvitationsInCloudbase(getDatabase(), nowMs, limit),
    async deleteInvitationByCode(code) {
      if (code.length === 0) return;
      try {
        await getDatabase().collection(INVITATION_COLLECTION).where({ _id: code }).remove();
      } catch (error) {
        if (!isCollectionNotExistError(error)) throw error;
      }
    },
    deleteExpiredInvitationsBatch: (nowMs, limit) =>
      deleteExpiredInvitationsBatchInCloudbase(getDatabase(), nowMs, limit),
    releaseExpiredInviteSlotHolds: (nowMs, limit) =>
      releaseExpiredInviteSlotHoldsInCloudbase(getDatabase(), nowMs, limit),
    releasePlayerInviteHolds: (playerId) =>
      releasePlayerInviteHoldsInCloudbase(getDatabase(), playerId),
    async findFriendship(playerA, playerB) {
      const id = makeOrderedPairId(playerA, playerB);
      const doc = await getDocOrNull<StoredDoc<FriendshipDoc>>(
        getDatabase().collection(FRIENDSHIP_COLLECTION).doc(id),
      );
      return doc ? fromStoredDoc(doc) : null;
    },
    listFriendshipsByPlayer: (playerId, status) =>
      listFriendshipsByPlayerInCloudbase(getDatabase(), playerId, status),
    listFriendshipsWithTargets: (playerId, targetIds) =>
      listFriendshipsWithTargetsInCloudbase(getDatabase(), playerId, targetIds),
    tryCreateFriendship: (doc) => tryCreateFriendshipInCloudbase(getDatabase(), doc),
    tryUpdateFriendship: (input) => tryUpdateFriendshipInCloudbase(getDatabase(), input),
  };
}
