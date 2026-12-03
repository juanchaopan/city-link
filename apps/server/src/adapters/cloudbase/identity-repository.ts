import { randomUUID } from 'node:crypto';
import type {
  IdentityRepository,
  NewPlayerRecord,
  PlayerDoc,
} from '../../modules/identity/repository/identity-repository';
import { cloud } from './cloud';

const PLAYER_COLLECTION = 'player';
const PLAYER_OPENID_COLLECTION = 'player_openid';

const DUPLICATE_CONFLICT_CODES = new Set<number | string>([
  11000,
  '11000',
  -502001,
  '-502001',
  -502003,
  '-502003',
  'DOCUMENT_ID_EXIST',
  'DuplicateKey',
  'TransactionConflict',
]);

const DUPLICATE_CONFLICT_PATTERNS = [
  'e11000',
  '11000',
  'document_id_exist',
  'duplicatekey',
  '-502001',
  '-502003',
  'transactionconflict',
  'duplicate',
];

interface CloudbaseQueryResult<T> {
  data: T[];
}

interface CloudbaseQuery {
  limit(max: number): CloudbaseQuery;
  get<T>(): Promise<CloudbaseQueryResult<T>>;
}

interface CloudbaseDocument {
  update(options: { data: Record<string, unknown> }): Promise<unknown>;
}

interface CloudbaseCollection {
  where(condition: Record<string, unknown>): CloudbaseQuery;
  doc(id: string): CloudbaseDocument;
  add(options: { data: Record<string, unknown> }): Promise<unknown>;
}

interface CloudbaseTransaction {
  collection(name: string): Pick<CloudbaseCollection, 'add'>;
}

interface CloudbaseDatabase {
  collection(name: string): CloudbaseCollection;
  runTransaction<T>(run: (transaction: CloudbaseTransaction) => Promise<T>): Promise<T>;
}

interface PlayerOpenidRecord {
  _id: string;
  player_id: string;
}

interface StoredPlayerRecord extends NewPlayerRecord {
  _id: string;
}

function getDatabase(): CloudbaseDatabase {
  return cloud.database() as unknown as CloudbaseDatabase;
}

function toPlayerDoc(record: StoredPlayerRecord): PlayerDoc {
  const { _id, ...fields } = record;
  return {
    id: _id,
    ...fields,
    levels_rewarded: [...fields.levels_rewarded],
  };
}

function extractErrorText(error: unknown): string {
  if (error instanceof Error) {
    const withErrMsg = error as Error & { errMsg?: unknown };
    const extra = typeof withErrMsg.errMsg === 'string' ? ` ${withErrMsg.errMsg}` : '';
    return `${error.message}${extra}`;
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const parts = [record.message, record.errMsg].filter(
      (value): value is string => typeof value === 'string',
    );
    return parts.join(' ');
  }
  return typeof error === 'string' ? error : '';
}

function hasConflictCode(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as Record<string, unknown>;
  for (const key of ['errCode', 'code']) {
    const value = record[key];
    if (
      (typeof value === 'string' || typeof value === 'number') &&
      DUPLICATE_CONFLICT_CODES.has(value)
    ) {
      return true;
    }
  }
  return false;
}

function isDuplicateKeyOrConflictError(error: unknown): boolean {
  if (hasConflictCode(error)) return true;
  const normalized = extractErrorText(error).toLowerCase();
  return DUPLICATE_CONFLICT_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/** 微信云数据库版 identity 仓储：使用事务写入 player_openid 与 player 集合。 */
export function createCloudbaseIdentityRepository(): IdentityRepository {
  return {
    async findPlayerByOpenidHash(openidHash) {
      const db = getDatabase();
      const mappingResult = await db
        .collection(PLAYER_OPENID_COLLECTION)
        .where({ _id: openidHash })
        .limit(1)
        .get<PlayerOpenidRecord>();
      const mapping = mappingResult.data[0];
      if (!mapping) return null;

      const playerResult = await db
        .collection(PLAYER_COLLECTION)
        .where({ _id: mapping.player_id })
        .limit(1)
        .get<StoredPlayerRecord>();
      const playerRecord = playerResult.data[0];
      return playerRecord ? toPlayerDoc(playerRecord) : null;
    },

    async createPlayerWithOpenid(openidHash, player) {
      const db = getDatabase();
      const playerId = randomUUID();

      try {
        await db.runTransaction(async (transaction) => {
          await transaction.collection(PLAYER_OPENID_COLLECTION).add({
            data: { _id: openidHash, player_id: playerId },
          });
          await transaction.collection(PLAYER_COLLECTION).add({
            data: { _id: playerId, ...player },
          });
        });
      } catch (error) {
        if (isDuplicateKeyOrConflictError(error)) {
          return { created: false, reason: 'openid_exists' };
        }
        throw error;
      }

      return {
        created: true,
        player: {
          id: playerId,
          ...player,
          levels_rewarded: [...player.levels_rewarded],
        },
      };
    },

    async updateLastOnlineAt(playerId, lastOnlineAt) {
      await getDatabase()
        .collection(PLAYER_COLLECTION)
        .doc(playerId)
        .update({ data: { last_online_at: lastOnlineAt } });
    },
  };
}
