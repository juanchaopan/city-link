import type { CreditSource, NameStatus } from '@city-link/protocol';

/** 城市生命周期状态。 */
export type CityStatus = 'active' | 'ending' | 'history';

/** city 集合文档（_id 为 `${player_id}_${seq}`）。 */
export interface CityDoc {
  id: string;
  player_id: string;
  slot_id: string;
  region_id: string;
  country_id: string;
  seed: number;
  created_at: number;
  protected_until: number;
  status: CityStatus;
  ended_at: number | null;
  end_reason: string | null;
  end_seen_at: number | null;
  session_id: string;
  session_at: number;
  config_version: number;
  schema_version: number;
  sync_seq: number;
  last_sync_at: number;
  name: string;
  name_status: NameStatus;
  name_changed_at: number | null;
  level: number;
  xp: number;
  xp_total: number;
  money: number;
  credits_applied: number;
  adjust_pending: number;
}

/** city_summary 集合文档（_id 为 `city_id`）。 */
export interface CitySummaryDoc {
  id: string;
  city_id: string;
  region_id: string;
  sync_seq: number;
  population: number;
  tax_per_game_day: number;
  online_until: number;
  ended: boolean;
}

/** city_inbox 集合文档（_id 为 `city_id`）。 */
export interface CityInboxDoc {
  id: string;
  city_id: string;
  credit_seq: number;
  ports_version: number;
  mail_version: number;
  adjust_flag: boolean;
  toll_pending: number;
  toll_upto: number;
  toll_credited_at: number;
}

/** credit_counter 集合文档（_id 为 `city_id`）。 */
export interface CreditCounterDoc {
  id: string;
  city_id: string;
  next_seq: number;
}

/** credit 集合文档（_id 为 `${source}:${source_id}`）。 */
export interface CreditDoc {
  id: string;
  city_id: string;
  seq: number;
  source: CreditSource;
  source_id: string;
  amount: number;
  game_date: number;
  created_at: number;
}

/** city_snapshot 集合文档（_id 为 `city_id`）。 */
export interface CitySnapshotDoc {
  id: string;
  city_id: string;
  region_id: string;
  sync_seq: number;
  trunk_lines: unknown[];
  name: string;
  level: number;
  avatar_id: number;
  protected_until: number;
  created_at: number;
}

/** mail 集合文档（入住信 _id 为 `move_in_${cityId}_${neighborCityId}`）。 */
export interface MailDoc {
  id: string;
  player_id: string;
  city_id: string;
  category: 'notice' | 'action_required';
  kind: string;
  payload: Record<string, unknown>;
  created_at: number;
  read_at: number | null;
  resolved_at: number | null;
  expires_at: number | null;
}

/** 7 文档开新城原子事务输入。 */
export interface CreateCityTxInput {
  slotId: string;
  playerId: string;
  nowMs: number;
  syncPlayerNickname: { nickname: string; nameStatus: NameStatus } | null;
  city: CityDoc;
  citySummary: CitySummaryDoc;
  cityInbox: CityInboxDoc;
  creditCounter: CreditCounterDoc;
  openingCredit: CreditDoc;
}

/** 7 文档开新城原子事务结果。 */
export type CreateCityTxResult =
  | { ok: true }
  | { ok: false; reason: 'PLAYER_ALREADY_HAS_CITY' }
  | { ok: false; reason: 'SLOT_TAKEN' };

/** city 模块数据访问接口。 */
export interface CityRepository {
  createCityTransaction(input: CreateCityTxInput): Promise<CreateCityTxResult>;
  findCityById(cityId: string): Promise<CityDoc | null>;
  findCitiesByIds(cityIds: readonly string[]): Promise<CityDoc[]>;
  listCitiesByPlayer(playerId: string): Promise<CityDoc[]>;
  updateCitySession(cityId: string, sessionId: string, sessionAt: number): Promise<void>;
  updateCitySessionAt(cityId: string, sessionAt: number): Promise<void>;
  markHistoryCitiesEndSeen(playerId: string, seenAt: number): Promise<void>;
  listPendingCredits(cityId: string, afterSeq: number): Promise<CreditDoc[]>;
  backfillBorderPairCity(pairId: string, slotId: string, cityId: string): Promise<boolean>;
  deliverMoveInMailIdempotent(mail: MailDoc, neighborCityId: string): Promise<boolean>;
  upsertCitySnapshot(snapshot: CitySnapshotDoc): Promise<void>;
}
