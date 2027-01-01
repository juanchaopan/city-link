import { makeOrderedPairId } from '../../modules/shared';
import type {
  FriendshipDoc,
  FriendshipStatus,
  InvitationDoc,
  TryUpdateFriendshipInput,
  WorldRepository,
} from '../../modules/world/repository/world-repository';
import { cloneRecord, type MemoryDatabase } from './store';

type MemoryWorldSocialMethods = Pick<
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

function isInvitationActive(doc: InvitationDoc, nowMs: number): boolean {
  return !doc.revoked && doc.used_by === null && doc.expires_at > nowMs;
}

function compareInvitationDesc(a: InvitationDoc, b: InvitationDoc): number {
  return b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function listActiveInvitationsByInviterInMemory(
  db: MemoryDatabase,
  playerId: string,
  nowMs: number,
): InvitationDoc[] {
  return Array.from(db.invitations.values())
    .filter((doc) => doc.inviter_player_id === playerId && isInvitationActive(doc, nowMs))
    .sort(compareInvitationDesc)
    .map(cloneRecord);
}

function listActiveInvitationsByRegionSlotsInMemory(
  db: MemoryDatabase,
  slotIds: readonly string[],
  nowMs: number,
): InvitationDoc[] {
  if (slotIds.length === 0) return [];
  const slotSet = new Set(slotIds);
  return Array.from(db.invitations.values())
    .filter((doc) => slotSet.has(doc.target_slot_id) && isInvitationActive(doc, nowMs))
    .sort(compareInvitationDesc)
    .map(cloneRecord);
}

function createInvitationInMemory(db: MemoryDatabase, doc: InvitationDoc): boolean {
  const key = doc.code;
  if (db.invitations.has(key)) return false;
  db.invitations.set(key, cloneRecord({ ...doc, id: key }));
  return true;
}

function tryConsumeInvitationInMemory(
  db: MemoryDatabase,
  code: string,
  usedBy: string,
  usedAt: number,
): boolean {
  const doc = db.invitations.get(code);
  if (!doc || !isInvitationActive(doc, usedAt)) return false;
  doc.used_by = usedBy;
  doc.used_at = usedAt;
  return true;
}

function listExpiredInvitationsInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): InvitationDoc[] {
  const maxLimit = Math.max(1, Math.trunc(limit));
  return Array.from(db.invitations.values())
    .filter((doc) => doc.expires_at <= nowMs)
    .sort((a, b) => a.expires_at - b.expires_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, maxLimit)
    .map(cloneRecord);
}

function deleteExpiredInvitationsBatchInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): { deleted: number; hasMore: boolean } {
  const maxBatch = Math.max(1, Math.trunc(limit));
  const expiredIds: string[] = [];
  for (const [id, doc] of db.invitations.entries()) {
    if (doc.expires_at <= nowMs) {
      expiredIds.push(id);
      if (expiredIds.length > maxBatch) break;
    }
  }
  const hasMore = expiredIds.length > maxBatch;
  const toDelete = hasMore ? expiredIds.slice(0, maxBatch) : expiredIds;
  for (const id of toDelete) db.invitations.delete(id);
  return { deleted: toDelete.length, hasMore };
}

function releaseExpiredInviteSlotHoldsInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): number {
  const maxBatch = Math.max(1, Math.trunc(limit));
  let released = 0;
  for (const slot of db.slots.values()) {
    if (slot.held_for !== 'invite' || slot.held_until === null || slot.held_until > nowMs) continue;
    slot.held_by = null;
    slot.held_until = null;
    slot.held_for = null;
    released += 1;
    if (released >= maxBatch) break;
  }
  return released;
}

function releasePlayerInviteHoldsInMemory(db: MemoryDatabase, playerId: string): number {
  let released = 0;
  for (const slot of db.slots.values()) {
    if (slot.held_by === playerId && slot.held_for === 'invite') {
      slot.held_by = null;
      slot.held_until = null;
      slot.held_for = null;
      released += 1;
    }
  }
  for (const [id, doc] of db.invitations.entries()) {
    if (doc.inviter_player_id === playerId) {
      db.invitations.delete(id);
    }
  }
  return released;
}

function listFriendshipsByPlayerInMemory(
  db: MemoryDatabase,
  playerId: string,
  status?: FriendshipStatus,
): FriendshipDoc[] {
  return Array.from(db.friendships.values())
    .filter(
      (doc) =>
        (doc.player_a === playerId || doc.player_b === playerId) &&
        (status === undefined || doc.status === status),
    )
    .map(cloneRecord);
}

function listFriendshipsWithTargetsInMemory(
  db: MemoryDatabase,
  playerId: string,
  targetIds: readonly string[],
): FriendshipDoc[] {
  const seen = new Set<string>();
  const out: FriendshipDoc[] = [];
  for (const targetId of targetIds) {
    if (targetId === playerId) continue;
    const id = makeOrderedPairId(playerId, targetId);
    if (seen.has(id)) continue;
    seen.add(id);
    const found = db.friendships.get(id);
    if (found) out.push(cloneRecord(found));
  }
  return out;
}

function tryCreateFriendshipInMemory(db: MemoryDatabase, doc: FriendshipDoc): boolean {
  const orderedId = makeOrderedPairId(doc.player_a, doc.player_b);
  if (db.friendships.has(orderedId)) return false;
  const [playerA, playerB] =
    doc.player_a < doc.player_b ? [doc.player_a, doc.player_b] : [doc.player_b, doc.player_a];
  db.friendships.set(
    orderedId,
    cloneRecord({ ...doc, id: orderedId, player_a: playerA, player_b: playerB }),
  );
  return true;
}

function tryUpdateFriendshipInMemory(db: MemoryDatabase, input: TryUpdateFriendshipInput): boolean {
  const doc = db.friendships.get(input.id);
  if (doc?.status !== input.expectedStatus) return false;
  if (input.expectedRequestedBy !== undefined && doc.requested_by !== input.expectedRequestedBy) {
    return false;
  }
  Object.assign(doc, cloneRecord(input.next));
  return true;
}

/** 构造内存版邀请与好友仓储方法集合。 */
export function buildMemoryWorldSocialMethods(db: MemoryDatabase): MemoryWorldSocialMethods {
  return {
    findInvitationByCode(code) {
      if (code.length === 0) return Promise.resolve(null);
      const found = db.invitations.get(code);
      return Promise.resolve(found ? cloneRecord(found) : null);
    },
    listActiveInvitationsByInviter: (playerId, nowMs) =>
      Promise.resolve(listActiveInvitationsByInviterInMemory(db, playerId, nowMs)),
    listActiveInvitationsByRegionSlots: (slotIds, nowMs) =>
      Promise.resolve(listActiveInvitationsByRegionSlotsInMemory(db, slotIds, nowMs)),
    createInvitation: (doc) => Promise.resolve(createInvitationInMemory(db, doc)),
    tryConsumeInvitation: (code, usedBy, usedAt) =>
      Promise.resolve(tryConsumeInvitationInMemory(db, code, usedBy, usedAt)),
    revokeInvitation(code) {
      const doc = db.invitations.get(code);
      if (doc) doc.revoked = true;
      return Promise.resolve();
    },
    listExpiredInvitations: (nowMs, limit) =>
      Promise.resolve(listExpiredInvitationsInMemory(db, nowMs, limit)),
    deleteInvitationByCode(code) {
      db.invitations.delete(code);
      return Promise.resolve();
    },
    deleteExpiredInvitationsBatch: (nowMs, limit) =>
      Promise.resolve(deleteExpiredInvitationsBatchInMemory(db, nowMs, limit)),
    releaseExpiredInviteSlotHolds: (nowMs, limit) =>
      Promise.resolve(releaseExpiredInviteSlotHoldsInMemory(db, nowMs, limit)),
    releasePlayerInviteHolds: (playerId) =>
      Promise.resolve(releasePlayerInviteHoldsInMemory(db, playerId)),
    findFriendship(playerA, playerB) {
      const found = db.friendships.get(makeOrderedPairId(playerA, playerB));
      return Promise.resolve(found ? cloneRecord(found) : null);
    },
    listFriendshipsByPlayer: (playerId, status) =>
      Promise.resolve(listFriendshipsByPlayerInMemory(db, playerId, status)),
    listFriendshipsWithTargets: (playerId, targetIds) =>
      Promise.resolve(listFriendshipsWithTargetsInMemory(db, playerId, targetIds)),
    tryCreateFriendship: (doc) => Promise.resolve(tryCreateFriendshipInMemory(db, doc)),
    tryUpdateFriendship: (input) => Promise.resolve(tryUpdateFriendshipInMemory(db, input)),
  };
}
