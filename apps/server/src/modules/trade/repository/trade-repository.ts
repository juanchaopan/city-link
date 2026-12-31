import type {
  AdGrantPurpose,
  CreditSource,
  RegionResultPortMetric,
  RegionResultTransitFlow,
  TaxByClass,
  TierSaleRateEntry,
} from '@city-link/protocol';
import type { RegionSettlementLinks, TaxRateByClass } from '@city-link/sim';
import type { ServerMailDoc } from '../../shared';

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

/** offline_claim 集合文档（_id 为 `${city_id}_${from_time}`）。 */
export interface OfflineClaimDoc {
  id: string;
  city_id: string;
  from_time: number;
  to_time: number;
  cap_hours: number;
  extra_hours: number;
  tax_rate_by_class: TaxRateByClass;
  tax_by_class: TaxByClass;
  /** 盖章时真正扣掉的离线维护费。 */
  maintenance: number;
  tolls_shown: number;
  doubled: boolean;
  extended: boolean;
  /** 玩家收下的时刻；旧文档可能没有这个字段，按空处理。 */
  claimed_at?: number | null;
}

/** 盖章阶段记录在 last_batch_result 里的离线收益草案，供盖章后与中断补做建档。 */
export interface OfflineClaimDraft {
  id: string;
  city_id: string;
  from_time: number;
  to_time: number;
  cap_hours: number;
  extra_hours: number;
  tax_rate_by_class: TaxRateByClass;
  tax_by_class: TaxByClass;
  maintenance: number;
  tolls_shown: number;
  total_tax: number;
  game_date: number;
}

/** 激励视频授权状态。 */
export type AdGrantState = 'pending' | 'verified' | 'executed' | 'cancelled';

/** 除 end_city 外的每日限次激励视频用途。 */
export type LimitedAdGrantPurpose = Exclude<AdGrantPurpose, 'end_city'>;

/** 激励视频执行后的结构化结果。 */
export interface AdGrantResultPayload {
  speedupSec?: number;
  creditSeq?: number;
  extraCreditSeq?: number;
  slotId?: string;
  offerId?: string;
  mailId?: string;
  offlineDoubled?: boolean;
  offlineExtended?: boolean;
  cityEndEnqueued?: boolean;
}

/** ad_grant 集合文档。 */
export interface AdGrantDoc {
  id: string;
  player_id: string;
  city_id: string;
  purpose: AdGrantPurpose;
  target_id: string;
  state: AdGrantState;
  transaction_id: string | null;
  shown_at: number;
  verified_at: number | null;
  executed_at: number | null;
  result: AdGrantResultPayload | null;
}

/** free_grant 集合文档（_id 为 `${player_id}_${purpose}_${date}_${seq}`）。 */
export interface FreeGrantDoc {
  id: string;
  player_id: string;
  city_id: string;
  purpose: AdGrantPurpose;
  target_id: string;
  date: string;
  seq: number;
  speedup_sec?: number;
}

/** 已执行的工地加速汇总条目（合并 ad_grant 与 free_grant 两类来源）。 */
export interface SpeedupGrantSummary {
  id: string;
  city_id: string;
  target_id: string;
  speedup_sec: number;
  source: 'ad_grant' | 'free_grant';
}

/** SSV 回调单文档核验输入。 */
export interface VerifyAdGrantByCallbackInput {
  adGrantId: string;
  playerId: string;
  transactionId: string;
  nowMs: number;
}

/** SSV 回调单文档核验拒绝原因。 */
export type VerifyAdGrantRejectReason =
  'transaction_conflict' | 'not_found' | 'player_mismatch' | 'invalid_state' | 'state_conflict';

/** SSV 回调单文档核验结果。 */
export type VerifyAdGrantResult =
  | { status: 'verified'; adGrant: AdGrantDoc }
  | { status: 'already_verified'; adGrant: AdGrantDoc }
  | { status: 'rejected'; reason: VerifyAdGrantRejectReason };

/** 原子占用当日 free_grant 配额输入。 */
export interface ClaimFreeGrantSlotInput {
  playerId: string;
  cityId: string;
  purpose: LimitedAdGrantPurpose;
  targetId: string;
  date: string;
  limit: number;
  speedupSec?: number;
}

/** 原子占用当日 free_grant 配额结果。 */
export type ClaimFreeGrantSlotResult =
  { status: 'claimed'; doc: FreeGrantDoc } | { status: 'limit_reached' };

/** reward 集合文档（_id 为 `mail_id` = `level_reward_${player_id}_${level}`）。 */
export interface RewardDoc {
  id: string;
  mail_id: string;
  player_id: string;
  city_id: string;
  credited_city_id?: string | null;
  level: number;
  money: number;
  claimed_at: number | null;
  doubled: boolean;
  created_at: number;
}

/** 单事务领取升级奖励、入账当前活跃城并更新站内信与 mail_version 的输入。 */
export interface ClaimLevelRewardTxInput {
  mailId: string;
  playerId: string;
  nowMs: number;
  gameDate: number;
  mailExpiresAt: number;
}

/** 单事务领取升级奖励的结果。 */
export interface ClaimLevelRewardTxResult {
  alreadyClaimed: boolean;
  reward: RewardDoc;
  credit: CreditDoc;
  mail: ServerMailDoc;
  mailVersion: number;
}

/** 盖章后第 13 步事务的城市同步序号守卫：事务开头校验 city 仍在用且 sync_seq 未被推进。 */
export interface CitySyncGuard {
  expectedSyncSeq: number;
}

/** 原子防重入账事务输入。 */
export interface GrantCreditTxInput {
  cityId: string;
  source: CreditSource;
  sourceId: string;
  amount: number;
  gameDate: number;
  nowMs: number;
  cityGuard?: CitySyncGuard;
}

/** 原子防重入账事务结果。 */
export type GrantCreditTxResult =
  | { status: 'created'; credit: CreditDoc }
  | { status: 'existing'; credit: CreditDoc }
  | { status: 'stale' };

/** 离线收益与离线入账同事务写入输入。 */
export interface CreateOfflineClaimTxInput {
  claim: OfflineClaimDoc;
  totalTax: number;
  gameDate: number;
  nowMs: number;
  cityGuard?: CitySyncGuard;
}

/** 离线收益与离线入账同事务写入结果。 */
export type CreateOfflineClaimTxResult =
  | { status: 'created'; claim: OfflineClaimDoc; credit: CreditDoc }
  | { status: 'existing'; claim: OfflineClaimDoc; credit: CreditDoc }
  | { status: 'stale' };

/** 收下离线记录的事务输入。 */
export interface CollectOfflineClaimTxInput {
  playerId: string;
  cityId: string;
  offlineClaimId: string;
  nowMs: number;
}

/** 收下离线记录的事务结果；不是最近一张或已经收下的也算 `collected`，只是不改数据。 */
export interface CollectOfflineClaimTxResult {
  status: 'collected' | 'not_found' | 'city_ended';
}

/** 过路费转入账同事务输入：仅当 credit 首次写入成功时才扣减 toll_pending。 */
export interface TransferTollTxInput {
  cityId: string;
  amount: number;
  tollUpto: number;
  gameDate: number;
  nowMs: number;
  cityGuard?: CitySyncGuard;
}

/** 过路费转入账同事务结果。 */
export type TransferTollTxResult =
  | { status: 'created'; credit: CreditDoc }
  | { status: 'already_credited'; credit: CreditDoc }
  | { status: 'skipped' }
  | { status: 'stale' };

/** 执行单条 ad_grant 的原子事务输入（支持 SSV verified -> executed 与退路 pending -> executed）。 */
export interface ExecuteAdGrantTxInput {
  adGrantId: string;
  cityId: string;
  playerId?: string;
  requireState?: 'verified' | 'pending';
  nowMs: number;
  gameDate: number;
  mailExpiresAt?: number;
  speedupSec?: number;
  creditAmount?: number;
  slotId?: string;
  offerId?: string;
  cityEndEnqueued?: boolean;
  cityGuard?: CitySyncGuard;
}

/** 执行单条 ad_grant 的原子事务结果。 */
export type ExecuteAdGrantTxResult =
  | {
      status: 'executed';
      adGrant: AdGrantDoc;
      credit?: CreditDoc;
      extraCredit?: CreditDoc;
      mail?: ServerMailDoc;
      mailVersion?: number;
    }
  | { status: 'skipped' }
  | { status: 'stale' }
  | { status: 'already_consumed' }
  | { status: 'invalid_target' }
  | { status: 'city_ended' };

/** 直接领取中需要入账事务的四种用途。 */
export type FreeGrantCreditPurpose =
  'video_money' | 'double_level_reward' | 'double_offline' | 'extend_offline';

/** 直接领取中走原子事务执行的用途（含入账用途与主动结束城市）。 */
export type FreeGrantTxPurpose = FreeGrantCreditPurpose | 'end_city';

/** 执行直接领取事务用途的原子事务输入。 */
export interface ExecuteFreeGrantTxInput {
  freeGrantId: string;
  purpose: FreeGrantTxPurpose;
  playerId: string;
  cityId: string;
  targetId: string;
  nowMs: number;
  gameDate: number;
  mailExpiresAt?: number;
  creditAmount?: number;
}

/** 执行直接领取事务用途的原子事务结果。 */
export type ExecuteFreeGrantTxResult =
  | {
      status: 'executed';
      credit?: CreditDoc;
      extraCredit?: CreditDoc;
      mail?: ServerMailDoc;
      mailVersion?: number;
      offlineDoubled?: boolean;
      offlineExtended?: boolean;
      cityEndEnqueued?: boolean;
    }
  | { status: 'already_consumed' }
  | { status: 'invalid_target' }
  | { status: 'city_ended' };

/** 入账列表分页查询结果。 */
export interface CreditListPage {
  credits: CreditDoc[];
  latestSeq: number;
}

/** 地区结算 inputs 中的单城签名（用于判断 inputs 未变时跳过重算）。 */
export interface RegionResultCityInputSig {
  city_id: string;
  sync_seq: number;
  in_market: boolean;
}

/** 地区结算确定性输入签名。 */
export interface RegionResultInputs {
  cities: RegionResultCityInputSig[];
  national_demand_game_date: number;
  foreign_market_updated_at: number;
}

/** region_result 集合中的单城结果条目。 */
export interface RegionResultCityEntry {
  sale_rates: Record<string, number>;
  tier_sale_rates?: Record<string, TierSaleRateEntry>;
  by_port?: RegionResultPortMetric[];
  transit_flows?: RegionResultTransitFlow[];
  main_destinations?: Record<string, string>;
  total_toll?: number;
  visitors_short: number;
  visitors_long: number;
  shoppers: number;
}

/** region_result 集合文档（_id 为 `${region_id}_${game_date}`）。 */
export interface RegionResultDoc {
  id: string;
  region_id: string;
  country_id?: string;
  game_date: number;
  inputs?: RegionResultInputs;
  per_city: Record<string, RegionResultCityEntry>;
  tier_average?: Record<string, TierSaleRateEntry>;
  links?: RegionSettlementLinks;
  leftover_demand?: Record<string, number>;
  leftover_supply?: Record<string, number>;
  foreign_leftover_supply?: Record<string, number>;
  created_at?: number;
}

/** national_demand 中单个地区分得的全国与外国市场份额。 */
export interface NationalDemandRegionShare {
  national: Record<string, number>;
  foreign: Record<string, number>;
}

/** national_demand 集合文档（_id 为 `${country_id}_${game_date}`）。 */
export interface NationalDemandDoc {
  id: string;
  country_id: string;
  game_date: number;
  by_region: Record<string, NationalDemandRegionShare>;
  region_leftover_demand?: Record<string, Record<string, number>>;
  created_at: number;
}

/** foreign_market 集合文档（_id 为 `${country_id}_${category}`）。 */
export interface ForeignMarketDoc {
  id: string;
  country_id: string;
  category: string;
  demand_cap: number;
  cities_with_gateway: number;
  price_factor_airport: number;
  price_factor_port: number;
  foreign_names: string[];
  updated_at: number;
}

/** 有界分批清理过期 region_result 的返回结果。 */
export interface DeleteExpiredRegionResultsOutcome {
  deleted: number;
  hasMore: boolean;
}

/** trade 模块数据访问接口：负责入账、离线收益、过路费入账、地区结算结果、国家汇总、外国市场、广告与直接领取记录。 */
export interface TradeRepository {
  grantCreditIdempotent(input: GrantCreditTxInput): Promise<GrantCreditTxResult>;
  listCredits(cityId: string, afterSeq: number, limit: number): Promise<CreditListPage>;
  findCreditsByCityAndSeqs(cityId: string, seqs: readonly number[]): Promise<CreditDoc[]>;
  createOfflineClaimWithCredit(
    input: CreateOfflineClaimTxInput,
  ): Promise<CreateOfflineClaimTxResult>;
  collectOfflineClaim(input: CollectOfflineClaimTxInput): Promise<CollectOfflineClaimTxResult>;
  transferTollToCredit(input: TransferTollTxInput): Promise<TransferTollTxResult>;
  createAdGrant(doc: AdGrantDoc): Promise<AdGrantDoc>;
  findAdGrantById(adGrantId: string): Promise<AdGrantDoc | null>;
  findAdGrantByTransactionId(transactionId: string): Promise<AdGrantDoc | null>;
  verifyAdGrantByCallback(input: VerifyAdGrantByCallbackInput): Promise<VerifyAdGrantResult>;
  cancelVerifiedAdGrant(adGrantId: string, nowMs: number, reason: string): Promise<boolean>;
  listVerifiedAdGrants(playerId: string, cityId: string): Promise<AdGrantDoc[]>;
  listStaleVerifiedAdGrants(verifiedBeforeMs: number, limit: number): Promise<AdGrantDoc[]>;
  listExecutedSpeedupGrants(cityId: string): Promise<SpeedupGrantSummary[]>;
  executeAdGrantTransaction(input: ExecuteAdGrantTxInput): Promise<ExecuteAdGrantTxResult>;
  claimFreeGrantSlot(input: ClaimFreeGrantSlotInput): Promise<ClaimFreeGrantSlotResult>;
  releaseFreeGrantSlot(id: string): Promise<void>;
  executeFreeGrantPurposeTransaction(
    input: ExecuteFreeGrantTxInput,
  ): Promise<ExecuteFreeGrantTxResult>;
  countFreeGrantsByDate(playerId: string, date: string): Promise<Record<string, number>>;
  findOfflineClaimById(id: string): Promise<OfflineClaimDoc | null>;
  findRewardByMailId(mailId: string): Promise<RewardDoc | null>;
  findMailById(mailId: string): Promise<ServerMailDoc | null>;
  saveRegionResult(doc: RegionResultDoc): Promise<void>;
  findRegionResultById(id: string): Promise<RegionResultDoc | null>;
  findLatestRegionResult(regionId: string, gameDate?: number): Promise<RegionResultDoc | null>;
  listRegionResultsByCountryGameDate(
    countryId: string,
    gameDate: number,
    regionIds?: readonly string[],
  ): Promise<RegionResultDoc[]>;
  deleteExpiredRegionResults(
    beforeMs: number,
    limit?: number,
  ): Promise<DeleteExpiredRegionResultsOutcome>;
  saveNationalDemand(doc: NationalDemandDoc): Promise<void>;
  findNationalDemandById(id: string): Promise<NationalDemandDoc | null>;
  listExistingNationalDemandIds(ids: readonly string[]): Promise<Set<string>>;
  findLatestNationalDemand(countryId: string): Promise<NationalDemandDoc | null>;
  listForeignMarketsByCountry(countryId: string): Promise<ForeignMarketDoc[]>;
  upsertForeignMarkets(docs: readonly ForeignMarketDoc[]): Promise<void>;
  claimLevelRewardTransaction(input: ClaimLevelRewardTxInput): Promise<ClaimLevelRewardTxResult>;
  deleteRewardsByPlayer(playerId: string): Promise<number>;
  anonymizePlayerGrantsBatch(
    playerId: string,
    limit: number,
  ): Promise<{ anonymizedAdGrants: number; anonymizedFreeGrants: number; hasMore: boolean }>;
  listOldCreditsBatch(
    createdBeforeMs: number,
    limit: number,
    afterId?: string,
  ): Promise<CreditDoc[]>;
  deleteCreditsByIds(ids: readonly string[]): Promise<number>;
}
