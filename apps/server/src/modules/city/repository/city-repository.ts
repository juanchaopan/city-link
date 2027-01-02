import type {
  BorderPortActiveHead,
  BorderPortKind,
  ImmediateOpReasonCode,
  ImmediateOpStatus,
  ImmediateOpType,
  NameStatus,
  NeighborTrunkLine,
  TaxByClass,
} from '@city-link/protocol';
import type {
  BudgetByService,
  SettlementHubFacility,
  SettlementRewardAttraction,
  TaxRateByClass,
} from '@city-link/sim';
import type { CreditCounterDoc, CreditDoc, OfflineClaimDraft } from '../../trade';

export type { CreditCounterDoc, CreditDoc };

/** 城市生命周期状态。 */
export type CityStatus = 'active' | 'ending' | 'history';

/** 边界接口单侧线头类型。 */
export type BorderPortHead = 'highway' | 'rail' | 'ramp' | 'freight_station' | 'none';

/** 边界接口单侧期限状态。 */
export type BorderPortSideState =
  'none' | 'waiting' | 'queued' | 'running' | 'frozen' | 'connected';

/** 城市当前正在走的边界接口期限引用。 */
export interface RunningPortRef {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
}

/** 线头宽限到期结束城市时的事务内二次核验条件，防止宽限末秒已接通/冻结被旧快照误杀。 */
export interface BorderExpiryGuard {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  minGraceExpiredAtMs?: number;
}

/** 盖章清单里的单条当场确认操作记录。 */
export interface LastBatchImmediateOpRecord {
  opId: string;
  type: ImmediateOpType;
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  head?: BorderPortActiveHead;
  cell?: number;
  constructionId?: number;
  /** 该边界工程是否为本批 `changes.constructionsUpsert` 新建（决定步骤 13 失败取消时能否写入 `cancelled_construction`）。 */
  constructionCreatedInBatch?: boolean;
  schemeCost?: number;
  schemeFinishAt?: number;
  status: ImmediateOpStatus;
  reasonCode?: ImmediateOpReasonCode;
  freezesDeadline?: boolean;
  cancelledRefund?: number;
}

/** 盖章时定下要转成入账的过路费。 */
export interface PlannedTollTransfer {
  amount: number;
  tollUpto: number;
}

/** 离开那一刻的城市状况，也就是 `last_sync_at` 之后第一片核对之前的数。 */
export interface DepartureState {
  /** 每小时维护费（整数分）。 */
  hourlyMaintenance: number;
  population: number;
  money: number;
}

/** 盖章时记在 city 文档里的批次结果与中断补做清单。 */
export interface LastBatchResult {
  syncSeq: number;
  adjustDelta: number;
  gameDate: number;
  offlineClaimDraft: OfflineClaimDraft | null;
  /**
   * 离线记录和离线维护费按这笔过路费已经到账来算，所以中断以后要照这个数补做。
   * 旧文档没有这个字段，按没有处理；没有要转的就显式写 `null`。
   */
  plannedTollTransfer?: PlannedTollTransfer | null;
  cityEndReason: string | null;
  expiredBorderPort?: BorderExpiryGuard | null;
  immediateOps: LastBatchImmediateOpRecord[];
  postCommitDone: boolean;
  /** 本批同步下发地区结算摘要时的对应游戏日，供同 batchId 回放重建完整 v11 regionResult。 */
  regionResultGameDate?: number;
  /** 中间分批（`partIndex < partCount`）盖章时间戳，末批显式写 `null`，供破产状态机推进时钟而不提前改写 `last_sync_at`。 */
  intermediateStampedAt?: number | null;
  /**
   * 中间分片会改已核数据和资金，所以把离开时的数记在这里，一片一片原样带到末批结离线段；末批显式写 `null`。
   * 旧文档没有这个字段，按没有处理。
   */
  departure?: DepartureState | null;
}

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
  end_step?: number;
  end_seen_at: number | null;
  session_id: string;
  session_at: number;
  config_version: number;
  schema_version: number;
  sync_seq: number;
  last_sync_at: number;
  last_batch_id: string | null;
  last_batch_result: LastBatchResult | null;
  /** 最近一张离线记录的编号；还没有离线记录的城市和旧文档没有这个字段，按空处理。 */
  last_offline_claim_id?: string | null;
  verified_file: string | null;
  verified_version: number;
  visit_file?: string | null;
  visit_sync_seq?: number;
  population?: number;
  save_file: string | null;
  save_seq: number;
  saved_at: number | null;
  save_hash: string | null;
  save_money: number | null;
  save_credits_applied: number | null;
  name: string;
  name_status: NameStatus;
  name_changed_at: number | null;
  tax_by_class: TaxRateByClass;
  budget_by_service: BudgetByService;
  level: number;
  xp: number;
  xp_total: number;
  xp_level_at?: number[];
  money: number;
  credits_applied: number;
  adjust_pending: number;
  verified_tax_by_class: TaxByClass;
  verified_hours_milli: number;
  running_port: RunningPortRef | null;
  bankrupt_since: number | null;
  bankrupt_deadline: number | null;
  bankrupt_online_left?: number | null;
  bankrupt_notified?: boolean;
}

/** city_summary 中的单条穿城路线（服务端基础代价 + 夹紧后拥堵系数）。 */
export interface CitySummaryThroughRoute {
  fromPairId: string;
  fromKind: BorderPortKind;
  toPairId: string;
  toKind: BorderPortKind;
  baseCostBps: number;
  factorMilli: number;
}

/** city_summary 集合文档（_id 为 `city_id`）。 */
export interface CitySummaryDoc {
  id: string;
  city_id: string;
  region_id: string;
  slot_id?: string;
  sync_seq: number;
  population: number;
  tax_per_game_day: number;
  online_until: number;
  ended: boolean;
  unmet_demand?: Record<string, number>;
  /** 客户端上报并夹紧到 `verified_supply` 的每日剩余供应（`category:star` → 数量）。 */
  export_supply?: Record<string, number>;
  /** 服务端按已核楼宇重算的每日权威供应上限。 */
  verified_supply?: Record<string, number>;
  through_routes?: CitySummaryThroughRoute[];
  /** 本城主路网/货运站可达的边界接口键列表（`${kind}:${pairId}`）。 */
  connected_port_keys?: string[];
  docks?: number;
  hub_facilities?: SettlementHubFacility[];
  facilities?: Record<string, number>;
  reward_attraction?: number;
  reward_attraction_detail?: SettlementRewardAttraction;
  has_logistics_park?: boolean;
  has_valid_passenger_station?: boolean;
  mall_cap_2plus?: number;
}

/** 判断城市摘要是否拥有在用海外口岸（国际机场或国际港）。 */
export function hasForeignGatewayInSummary(summary: CitySummaryDoc): boolean {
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

/** border_pair 单个接口单侧状态。 */
export interface BorderPortSideDoc {
  head: BorderPortHead;
  head_since?: number | null;
  matched?: boolean;
  since?: number | null;
  last_matched_at?: number | null;
  split_strikes?: number;
  state?: BorderPortSideState;
  deadline?: number | null;
  freeze_until?: number | null;
  remaining?: number | null;
  last_remaining?: number | null;
  notified?: number;
  connect_construction?: number | null;
  connect_finish?: number | null;
  cancelled_construction?: number | null;
  cooldown_until?: number | null;
}

/** border_pair 内单种接口（高速或铁路）对象。 */
export interface BorderPortDoc {
  cell: number;
  ever_connected?: boolean;
  side_a: BorderPortSideDoc;
  side_b: BorderPortSideDoc;
}

/** border_pair 集合文档（_id 为 `${slot_a}_${slot_b}`，`slot_a < slot_b`）。 */
export interface BorderPairDoc {
  id: string;
  slot_a: string;
  slot_b: string;
  region_a?: string;
  region_b?: string;
  city_a: string | null;
  city_b: string | null;
  gateway_id?: string | null;
  version: number;
  next_due_at?: number | null;
  /** 最近一次已完成暂停时长补回对应的 pause_border_deadlines.pausedAt 幂等标记。 */
  last_resume_paused_at?: number | null;
  ports: {
    highway?: BorderPortDoc;
    rail?: BorderPortDoc;
  };
}

/** sync_audit 集合文档（_id 为 `${city_id}_${game_date}`）。 */
export interface SyncAuditDoc {
  id: string;
  city_id: string;
  game_date: number;
  checks: number;
  clips: number;
  clipped_money: number;
  clipped_tax: number;
  clipped_xp: number;
  last_reasons: string[];
  updated_at: number;
}

/** city_snapshot 集合文档（_id 为 `city_id`）。 */
export interface CitySnapshotDoc {
  id: string;
  city_id: string;
  region_id: string;
  sync_seq: number;
  trunk_lines: NeighborTrunkLine[];
  name: string;
  level: number;
  avatar_id: number;
  protected_until: number;
  created_at: number;
}

/** mail 集合文档（入住信 _id 为 `move_in_${cityId}_${neighborCityId}`，线头信 _id 为 `${pairId}_${side}_${kind}`）。 */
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

/** 已核数据与参观快照文件云存储接口（路径如 `verified/<cityId>/...`、`visit/<cityId>/...`）。 */
export interface VerifiedDataStorage {
  read(fileId: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<string>;
  remove(fileId: string): Promise<void>;
  getTempFileUrl(fileIdOrPath: string): Promise<string | null>;
}

/** 7 文档开新城原子事务输入。 */
export interface CreateCityTxInput {
  slotId: string;
  playerId: string;
  nowMs: number;
  /** 受邀新玩家入住邀请留位格时，允许占用该邀请人持有的 invite 留位。 */
  allowedInviteHolderPlayerId?: string;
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
  | { ok: false; reason: 'SLOT_TAKEN' }
  | { ok: false; reason: 'ACCOUNT_RESTRICTED' };

/** 盖章条件更新 city 的输入。 */
export interface StampCitySyncInput {
  cityId: string;
  expectedSyncSeq: number;
  expectedSessionId: string;
  patch: {
    sync_seq: number;
    last_sync_at: number;
    last_batch_id: string;
    last_batch_result: LastBatchResult;
    last_offline_claim_id?: string;
    verified_file: string;
    verified_version: number;
    population?: number;
    money: number;
    xp: number;
    xp_total: number;
    xp_level_at?: number[];
    credits_applied: number;
    adjust_pending: number;
    tax_by_class?: TaxRateByClass;
    budget_by_service?: BudgetByService;
    verified_tax_by_class: TaxByClass;
    verified_hours_milli: number;
    bankrupt_since?: number | null;
    bankrupt_deadline?: number | null;
    bankrupt_online_left?: number | null;
    save_file?: string;
    save_seq?: number;
    saved_at?: number;
    save_hash?: string;
    save_money?: number;
    save_credits_applied?: number;
    schema_version?: number;
  };
}

/** 单个城市的 running_port 条件更新载荷。 */
export interface RunningPortUpdate {
  targetCityId: string;
  expectedRunningPort: RunningPortRef | null;
  nextRunningPort: RunningPortRef | null;
}

/** 单封线头信在事务内标记已解决的描述。 */
export interface ResolveLineHeadMailSpec {
  mailId: string;
  cityId: string;
  nowMs: number;
  /** 城市结束清理结束城侧旧线头信时剥离归属（player_id/city_id 置空，不递增结束城 mail_version）。 */
  detachOwner?: boolean;
}

/** 盖章后在单事务内更新 border_pair、对方 ports_version、线头信与 running_port 的输入。 */
export interface ApplyBorderPairMutationTxInput {
  actorCityId: string;
  expectedSyncSeq: number;
  pairId: string;
  expectedVersion: number;
  nextPair: BorderPairDoc;
  notifyCityId: string | null;
  lineHeadMail: {
    mail: MailDoc;
    recipientCityId: string;
  } | null;
  resolveLineHeadMail?: ResolveLineHeadMailSpec | null;
  noticeMail?: {
    mail: MailDoc;
    recipientCityId: string;
  } | null;
  runningPortUpdate: RunningPortUpdate | null;
  secondaryRunningPortUpdate?: RunningPortUpdate | null;
}

/** 定时任务或系统流程在单事务内更新 border_pair 及关联信箱/线头信/running_port 的输入。 */
export interface SystemBorderPairMutationTxInput {
  pairId: string;
  expectedVersion: number;
  nextPair: BorderPairDoc;
  notifyCityIds?: readonly string[];
  lineHeadMail?: {
    mail: MailDoc;
    recipientCityId: string;
  } | null;
  resolveLineHeadMail?: ResolveLineHeadMailSpec | null;
  resolveLineHeadMails?: readonly ResolveLineHeadMailSpec[];
  noticeMail?: {
    mail: MailDoc;
    recipientCityId: string;
  } | null;
  runningPortUpdate?: RunningPortUpdate | null;
  secondaryRunningPortUpdate?: RunningPortUpdate | null;
}

/** 系统边界接口原子事务结果。 */
export type SystemBorderPairMutationTxResult =
  | { status: 'committed'; pair: BorderPairDoc }
  | { status: 'version_conflict' }
  | { status: 'running_port_conflict' };

/** 边界接口原子事务结果。 */
export type ApplyBorderPairMutationTxResult =
  | { status: 'committed'; pair: BorderPairDoc }
  | { status: 'version_conflict' }
  | { status: 'running_port_conflict' }
  | { status: 'stale' };

/** 当场边界工程冲突取消事务输入（同事务写 cancelled_construction + 本城 ports_version+1 + 清单项改 cancelled）。 */
export interface CancelBorderConstructionTxInput {
  actorCityId: string;
  expectedSyncSeq: number;
  pairId: string;
  expectedVersion: number;
  nextPair: BorderPairDoc | null;
  opId: string;
  reasonCode: ImmediateOpReasonCode;
  cancelledRefund?: number;
}

/** 当场边界工程冲突取消事务结果。 */
export type CancelBorderConstructionTxResult =
  { status: 'committed' } | { status: 'version_conflict' } | { status: 'stale' };

/** 单事务升级城市等级并按需发奖发信的输入。 */
export interface UpgradeCityLevelTxInput {
  cityId: string;
  playerId: string;
  expectedLevel: number;
  expectedSessionId: string;
  /** 传入时事务内校验 city.sync_seq 仍等于该值，避免与并发盖章交错跳过中断补做。 */
  expectedSyncSeq?: number;
  rewardMoney: number;
  rewardMailId: string;
  nowMs: number;
}

/** 单事务升级城市等级结果。 */
export type UpgradeCityLevelTxResult =
  | {
      status: 'upgraded';
      level: number;
      syncSeq: number;
      xp: number;
      xpTotal: number;
      rewardGranted: boolean;
      rewardMoney: number;
      rewardMailId: string | null;
      mailVersion: number;
    }
  | { status: 'not_found' }
  | { status: 'city_ended' }
  | { status: 'session_expired' }
  | { status: 'level_conflict' }
  | { status: 'not_eligible' };

/** 城市结束阶段进度更新补丁。 */
export interface UpdateCityEndProgressPatch {
  end_step: number;
  save_file?: null;
  verified_file?: null;
}

/** 单事务原子改名与 30 天内扣费直扣的输入。 */
export interface RenameCityTxInput {
  cityId: string;
  playerId: string;
  name: string;
  serverNow: number;
  freeIntervalMs: number;
  renameFee: number;
}

/** 单事务原子改名结果。 */
export type RenameCityTxResult =
  | { status: 'not_found' }
  | { status: 'city_ended' }
  | { status: 'insufficient_money' }
  | {
      status: 'renamed';
      name: string;
      nameStatus: 'approved';
      nameChangedAt: number | null;
      feeCharged: number;
      money: number;
    };

/** 原子登记参观快照事务输入。 */
export interface RegisterCityVisitTxInput {
  cityId: string;
  playerId: string;
  visitFile: string;
  syncSeq: number;
}

/** 原子登记参观快照事务结果。 */
export type RegisterCityVisitTxResult =
  | { status: 'not_found' }
  | { status: 'updated'; visitFile: string; supersededVisitFile: string | null }
  | { status: 'skipped'; visitFile: string };

/** 每日同步审计累计增量。 */
export interface SyncAuditDelta {
  cityId: string;
  gameDate: number;
  clipped: boolean;
  clippedMoney: number;
  clippedTax: number;
  clippedXp: number;
  reasons: string[];
  nowMs: number;
}

/** 按更新时间窗分页扫描 sync_audit 统计同步次数的入参。 */
export interface ListSyncAuditsInTimeRangeInput {
  startMs: number;
  endMs: number;
  limit: number;
  afterId?: string;
}

/** 成本估算所需的轻量同步审计摘要。 */
export type SyncAuditCostRef = Pick<SyncAuditDoc, 'id' | 'city_id' | 'checks'>;

/** city 模块数据访问接口。 */
export interface CityRepository {
  createCityTransaction(input: CreateCityTxInput): Promise<CreateCityTxResult>;
  findCityById(cityId: string): Promise<CityDoc | null>;
  findCitiesByIds(cityIds: readonly string[]): Promise<CityDoc[]>;
  listCitiesByPlayer(playerId: string): Promise<CityDoc[]>;
  listCitiesByPlayerIds(playerIds: readonly string[]): Promise<CityDoc[]>;
  listCitiesByRegion(regionId: string): Promise<CityDoc[]>;
  listHistoryCitiesByPlayers(playerIds: readonly string[]): Promise<CityDoc[]>;
  findCitySummary(cityId: string): Promise<CitySummaryDoc | null>;
  findCitySummariesByIds(cityIds: readonly string[]): Promise<CitySummaryDoc[]>;
  updateCitySessionIfActive(
    cityId: string,
    sessionId: string,
    sessionAt: number,
  ): Promise<CityDoc | null>;
  updateCitySessionAt(cityId: string, sessionAt: number): Promise<void>;
  markHistoryCitiesEndSeen(playerId: string, seenAt: number): Promise<void>;
  findCityInbox(cityId: string): Promise<CityInboxDoc | null>;
  findBorderPairById(pairId: string): Promise<BorderPairDoc | null>;
  listBorderPairsByCity(cityId: string): Promise<BorderPairDoc[]>;
  backfillBorderPairCity(
    pairId: string,
    slotId: string,
    cityId: string,
  ): Promise<BorderPairDoc | null>;
  deliverMoveInMailIdempotent(mail: MailDoc, neighborCityId: string): Promise<boolean>;
  upsertCitySnapshotIfNewer(
    snapshot: CitySnapshotDoc,
    expectedSyncSeq?: number,
  ): Promise<'written' | 'skipped' | 'stale'>;
  findCitySnapshotsByIds(cityIds: readonly string[]): Promise<readonly CitySnapshotDoc[]>;
  stampCitySync(input: StampCitySyncInput): Promise<boolean>;
  markLastBatchPostCommitDone(cityId: string, expectedSyncSeq: number): Promise<boolean>;
  applyBorderPairMutationTx(
    input: ApplyBorderPairMutationTxInput,
  ): Promise<ApplyBorderPairMutationTxResult>;
  cancelBorderConstructionTx(
    input: CancelBorderConstructionTxInput,
  ): Promise<CancelBorderConstructionTxResult>;
  upsertCitySummaryConditional(
    summary: CitySummaryDoc,
    expectedSyncSeq: number,
  ): Promise<'written' | 'skipped' | 'stale'>;
  recordSyncAudit(delta: SyncAuditDelta): Promise<void>;
  beginCityEndTransaction(
    cityId: string,
    reason: string,
    nowMs: number,
    borderExpiryGuard?: BorderExpiryGuard,
  ): Promise<boolean>;
  listDueBorderPairs(nowMs: number, limit: number): Promise<BorderPairDoc[]>;
  listRunningBorderPairs(maxDueAt?: number): Promise<BorderPairDoc[]>;
  updateBorderPairSystemTx(
    input: SystemBorderPairMutationTxInput,
  ): Promise<SystemBorderPairMutationTxResult>;
  releaseEndedCitySlotAndPlayer(input: {
    cityId: string;
    slotId: string;
    playerId: string;
    regionId?: string;
  }): Promise<{ slotReleased: boolean }>;
  markCitySummaryEnded(cityId: string): Promise<void>;
  updateCityEndProgress(cityId: string, patch: UpdateCityEndProgressPatch): Promise<void>;
  markCityHistory(cityId: string): Promise<void>;
  renameCityTransaction(input: RenameCityTxInput): Promise<RenameCityTxResult>;
  updateCitySnapshotAvatar(cityId: string, avatarId: number): Promise<void>;
  registerCityVisitSnapshot(input: RegisterCityVisitTxInput): Promise<RegisterCityVisitTxResult>;
  purgeHistoryCityData(cityId: string): Promise<boolean>;
  listBorderPairsPaginated(limit: number, afterId?: string): Promise<BorderPairDoc[]>;
  reconcileBorderPairCities(
    pairId: string,
    expectedVersion: number,
    cityA: string | null,
    cityB: string | null,
  ): Promise<boolean>;
  listActiveCitiesWithBankruptDeadlineBefore(
    maxDeadlineMs: number,
    nowMs: number,
  ): Promise<CityDoc[]>;
  listActiveCitiesWithProtectionEndingSoon(nowMs: number, withinMs: number): Promise<CityDoc[]>;
  markCityBankruptNotified(cityId: string): Promise<void>;
  markBorderPortNotified(input: {
    pairId: string;
    side: 'a' | 'b';
    kind: BorderPortKind;
    notifiedDay: number;
  }): Promise<void>;
  upgradeCityLevelTransaction(input: UpgradeCityLevelTxInput): Promise<UpgradeCityLevelTxResult>;
  incrementCityMailVersion(cityId: string): Promise<number>;
  listCitySummariesByRegion(regionId: string): Promise<CitySummaryDoc[]>;
  listBorderPairsByRegion(regionId: string): Promise<BorderPairDoc[]>;
  incrementCityTollPending(cityId: string, deltaAmount: number, gameDate: number): Promise<void>;
  countActiveCitiesWithForeignGateway(regionIds: readonly string[]): Promise<number>;
  listSyncAuditsInTimeRange(input: ListSyncAuditsInTimeRangeInput): Promise<SyncAuditCostRef[]>;
  listOnlineRegionIds(regionIds: readonly string[], nowMs: number): Promise<string[]>;
}
