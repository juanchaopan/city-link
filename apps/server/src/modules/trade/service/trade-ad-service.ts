import type {
  AdBeginResult,
  AdCompleteResult,
  AdFreeClaimResult,
  AdGrantPurpose,
  AdMode,
  AdRuntime,
  AdStatusResult,
  MailItem,
  PendingCredit,
  SlotPreviewResult,
  TaxByClass,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, computeVideoMoneyAmount } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import {
  AppError,
  BEIJING_OFFSET_MS,
  computeOfflineExtendHours,
  DEFAULT_FREE_GRANT_LIMITS,
  isAppError,
  LIMITED_AD_GRANT_PURPOSES,
  MAIL_RETENTION_MS,
  parseValidConstructionId,
  toMailItem,
  type IdGenerator,
  type LimitedAdPurposeKey,
} from '../../shared';
import type {
  AdGrantDoc,
  CreditDoc,
  ExecuteAdGrantTxResult,
  ExecuteFreeGrantTxResult,
  FreeGrantCreditPurpose,
  TradeRepository,
  VerifyAdGrantByCallbackInput,
  VerifyAdGrantResult,
} from '../repository/trade-repository';

const STALE_VERIFIED_AD_GRANT_AGE_MS = 120_000;
const STALE_VERIFIED_AD_GRANT_BATCH_LIMIT = 20;
const STALE_VERIFIED_AD_GRANT_MAX_ROUNDS = 5;
const STALE_REROLL_MAX_AGE_MS = 24 * 3_600_000;
const ZERO_TAX_BY_CLASS: TaxByClass = {
  residential: 0,
  commercial: 0,
  industrial: 0,
  agricultural: 0,
};

/** 判断 ad_grant 事务失败状态是否属于永久不可执行（需终结为 cancelled 以免队头阻塞）。 */
export function isPermanentAdTxFailure(status: ExecuteAdGrantTxResult['status']): boolean {
  return status === 'already_consumed' || status === 'city_ended' || status === 'invalid_target';
}

/** `trade` 激励视频服务查询城市状态所需的只读摘要。 */
export interface TradeAdCityInfo {
  id: string;
  playerId: string;
  status: 'active' | 'ending' | 'history';
  level: number;
  gameDate: number;
  verifiedTaxByClass: TaxByClass;
  verifiedHoursMilli: number;
  isEndingOrEnded: boolean;
}

/** `trade` 访问 `city` 模块的窄端口接口。 */
export interface TradeAdCityPort {
  getCityAdInfo(cityId: string): Promise<TradeAdCityInfo | null>;
  findLatestHistoryCityName?(playerId: string): Promise<string | null>;
  hasActiveConstruction?(cityId: string, constructionId: number): Promise<boolean>;
  getPlayerMailVersion?(cityId: string | null): Promise<number>;
}

/** `trade` 访问 `world` 模块的窄端口接口。 */
export interface TradeAdWorldPort {
  previewSlot?(input: {
    player: PlayerDoc;
    newPlayerPaused: boolean;
    previousCityName: string | null;
  }): Promise<SlotPreviewResult>;
  rerollSlot(input: {
    player: PlayerDoc;
    currentSlotId: string;
    newPlayerPaused: boolean;
    previousCityName: string | null;
    viaAdGrantId?: string | null;
    isNewCity: boolean;
    deferHoldLimit?: boolean;
  }): Promise<SlotPreviewResult>;
  finalizeRerollHoldLimit?(playerId: string): Promise<void>;
  releaseSlotOfferHold?(playerId: string, slotId: string, offerId: string): Promise<void>;
}

/** `trade` 访问 `ops` 广告开关与任务入队的窄端口接口。 */
export interface TradeAdOpsPort {
  getAdMode(): Promise<AdMode>;
  isAdFreeGrantEnabled(): Promise<boolean>;
  getAdFreeGrantLimits(): Promise<Record<LimitedAdPurposeKey, number>>;
  getAdDisabledPurposes(): Promise<AdGrantPurpose[]>;
  isNewPlayerPaused(): Promise<boolean>;
  enqueueCityEndJob(cityId: string, endReason: string): Promise<unknown>;
}

/** `trade` 访问 `identity` 模块的窄端口接口（供 tick 2 分钟兜底查询玩家信息）。 */
export interface TradeAdIdentityPort {
  findPlayerById(playerId: string): Promise<PlayerDoc | null>;
}

export interface TradeAdServiceDeps {
  repository: TradeRepository;
  now: () => number;
  generateId?: IdGenerator;
  adCity?: TradeAdCityPort;
  adWorld?: TradeAdWorldPort;
  adOps?: TradeAdOpsPort;
  adIdentity?: TradeAdIdentityPort;
}

export interface GetAdRuntimeInput {
  playerId: string;
  cityId?: string | null;
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  level?: number;
  nowMs?: number;
}

export interface BeginAdInput {
  player: PlayerDoc;
  purpose: AdGrantPurpose;
  cityId?: string;
  targetId?: string;
  nowMs?: number;
}

export interface CompleteAdInput {
  player: PlayerDoc;
  adGrantId: string;
  nowMs?: number;
}

export interface FreeClaimAdInput {
  player: PlayerDoc;
  purpose: AdGrantPurpose;
  cityId?: string;
  targetId?: string;
  nowMs?: number;
}

export interface GetAdStatusInput {
  player: PlayerDoc;
  adGrantId: string;
  nowMs?: number;
}

export interface RunStaleVerifiedAdGrantsTickInput {
  nowMs: number;
  budgetDeadlineMs: number;
}

export interface RunStaleVerifiedAdGrantsTickOutcome {
  executed: number;
}

interface AdOpsSnapshot {
  adMode: AdMode;
  freeGrantEnabled: boolean;
  limits: Record<LimitedAdPurposeKey, number>;
  disabledPurposes: AdGrantPurpose[];
}

interface ResolvedTarget {
  cityId: string;
  targetId: string;
  gameDate: number;
  level?: number;
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  videoMoneyAmount?: number;
}

interface ExecutionOutputFields {
  credit?: PendingCredit;
  extraCredit?: PendingCredit;
  speedupSec?: number;
  slotPreview?: SlotPreviewResult;
  mail?: MailItem;
  mailVersion?: number;
  offlineDoubled?: boolean;
  offlineExtended?: boolean;
  cityEndEnqueued?: boolean;
}

/** 将时间戳转换为北京时间 YYYY-MM-DD 日期串（显式按 UTC+8，不依赖容器时区）。 */
export function formatBeijingDate(timestampMs: number): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const year = String(shifted.getUTCFullYear());
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 将领域 CreditDoc 转换为协议 PendingCredit。 */
export function toPendingCredit(doc: CreditDoc): PendingCredit {
  return {
    id: doc.id,
    cityId: doc.city_id,
    seq: doc.seq,
    source: doc.source,
    sourceId: doc.source_id,
    amount: doc.amount,
    gameDate: doc.game_date,
    createdAt: doc.created_at,
  };
}

let fallbackIdSeq = 0;
function nextAdId(deps: TradeAdServiceDeps): string {
  if (deps.generateId) return deps.generateId();
  fallbackIdSeq += 1;
  return `ad_${String(deps.now())}_${String(fallbackIdSeq)}`;
}

async function loadAdOpsSnapshot(adOps?: TradeAdOpsPort): Promise<AdOpsSnapshot> {
  if (!adOps) {
    return {
      adMode: 'fallback',
      freeGrantEnabled: true,
      limits: { ...DEFAULT_FREE_GRANT_LIMITS },
      disabledPurposes: [],
    };
  }
  const [adMode, freeGrantEnabled, limits, disabledPurposes] = await Promise.all([
    adOps.getAdMode(),
    adOps.isAdFreeGrantEnabled(),
    adOps.getAdFreeGrantLimits(),
    adOps.getAdDisabledPurposes(),
  ]);
  return { adMode, freeGrantEnabled, limits, disabledPurposes };
}

function assertActivePlayer(player: PlayerDoc): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
}

function assertPurposeEnabled(purpose: AdGrantPurpose, disabled: readonly AdGrantPurpose[]): void {
  if (disabled.includes(purpose)) {
    throw new AppError('AD_DISABLED', '该激励视频触点暂不可用');
  }
}

async function requireActiveCityInfo(
  deps: TradeAdServiceDeps,
  playerId: string,
  cityId: string | null | undefined,
): Promise<TradeAdCityInfo> {
  if (!cityId) {
    throw new AppError('CITY_ENDED', '当前没有在用城市');
  }
  if (!deps.adCity) {
    throw new AppError('INTERNAL', '城市查询服务未配置');
  }
  const info = await deps.adCity.getCityAdInfo(cityId);
  if (info?.playerId !== playerId) {
    throw new AppError('NOT_FOUND', '目标城市不存在');
  }
  if (info.isEndingOrEnded || info.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  return info;
}

async function validateSpeedupTarget(
  deps: TradeAdServiceDeps,
  cityInfo: TradeAdCityInfo,
  targetId: string | undefined,
): Promise<ResolvedTarget> {
  const constructionId = parseValidConstructionId(targetId ?? '');
  if (constructionId === null) {
    throw new AppError('BAD_REQUEST', '工地编号无效');
  }
  if (deps.adCity?.hasActiveConstruction) {
    const active = await deps.adCity.hasActiveConstruction(cityInfo.id, constructionId);
    if (!active) {
      throw new AppError('AD_GRANT_NOT_FOUND', '目标工地不存在或已取消');
    }
  }
  return {
    cityId: cityInfo.id,
    targetId: String(constructionId),
    gameDate: cityInfo.gameDate,
    level: cityInfo.level,
    verifiedTaxByClass: cityInfo.verifiedTaxByClass,
    verifiedHoursMilli: cityInfo.verifiedHoursMilli,
  };
}

function assertOfflineClaimEligible(
  purpose: 'double_offline' | 'extend_offline',
  claim: {
    doubled: boolean;
    extended: boolean;
    from_time: number;
    to_time: number;
    cap_hours: number;
  },
): void {
  if (purpose === 'double_offline') {
    if (claim.doubled) throw new AppError('AD_ALREADY_CONSUMED', '该离线收益已完成翻倍');
    return;
  }
  if (claim.extended) {
    throw new AppError('AD_ALREADY_CONSUMED', '该离线收益已完成延长');
  }
  if (computeOfflineExtendHours(claim) <= 0) {
    throw new AppError('BAD_REQUEST', '离线时长未超过基础上限，无需延长');
  }
}

async function validateOfflineTarget(
  deps: TradeAdServiceDeps,
  purpose: 'double_offline' | 'extend_offline',
  cityInfo: TradeAdCityInfo,
  targetId: string | undefined,
): Promise<ResolvedTarget> {
  const claimId = targetId?.trim() ?? '';
  if (!claimId) throw new AppError('BAD_REQUEST', '离线收益记录编号不能为空');
  const claim = await deps.repository.findOfflineClaimById(claimId);
  if (claim?.city_id !== cityInfo.id) {
    throw new AppError('NOT_FOUND', '离线收益记录不存在');
  }
  assertOfflineClaimEligible(purpose, claim);
  return {
    cityId: cityInfo.id,
    targetId: claim.id,
    gameDate: cityInfo.gameDate,
    level: cityInfo.level,
    verifiedTaxByClass: cityInfo.verifiedTaxByClass,
    verifiedHoursMilli: cityInfo.verifiedHoursMilli,
  };
}

async function validateLevelRewardTarget(
  deps: TradeAdServiceDeps,
  player: PlayerDoc,
  targetId: string | undefined,
): Promise<ResolvedTarget> {
  const mailId = targetId?.trim() ?? '';
  if (!mailId) throw new AppError('BAD_REQUEST', '升级奖励编号不能为空');
  const reward = await deps.repository.findRewardByMailId(mailId);
  if (reward?.player_id !== player.id) {
    throw new AppError('NOT_FOUND', '升级奖励不存在');
  }
  if (reward.claimed_at !== null || reward.doubled) {
    throw new AppError('AD_ALREADY_CONSUMED', '该升级奖励已领取或已翻倍');
  }
  const cityInfo = await requireActiveCityInfo(deps, player.id, player.city_id);
  return {
    cityId: cityInfo.id,
    targetId: mailId,
    gameDate: cityInfo.gameDate,
    level: cityInfo.level,
    verifiedTaxByClass: cityInfo.verifiedTaxByClass,
    verifiedHoursMilli: cityInfo.verifiedHoursMilli,
  };
}

async function validateRerollTarget(
  deps: TradeAdServiceDeps,
  player: PlayerDoc,
  targetId: string | undefined,
): Promise<ResolvedTarget> {
  if (player.city_id !== null) {
    throw new AppError('SYNC_CONFLICT', '当前已有在用城市，无法换位置');
  }
  const isNewCity = player.city_count > 0;
  if (!isNewCity && deps.adOps && (await deps.adOps.isNewPlayerPaused())) {
    throw new AppError('NEW_PLAYER_PAUSED', '新玩家暂缓进入');
  }
  return { cityId: '', targetId: targetId?.trim() ?? '', gameDate: 0 };
}

function nonEmptyOrDefault(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : fallback;
}

async function resolveCityBoundTarget(
  deps: TradeAdServiceDeps,
  cityInfo: TradeAdCityInfo,
  purpose: Exclude<AdGrantPurpose, 'reroll_slot' | 'double_level_reward'>,
  targetId: string | undefined,
): Promise<ResolvedTarget> {
  if (purpose === 'speed_up_construction') {
    return validateSpeedupTarget(deps, cityInfo, targetId);
  }
  if (purpose === 'double_offline' || purpose === 'extend_offline') {
    return validateOfflineTarget(deps, purpose, cityInfo, targetId);
  }
  const base: ResolvedTarget = {
    cityId: cityInfo.id,
    targetId: nonEmptyOrDefault(targetId, cityInfo.id),
    gameDate: cityInfo.gameDate,
    level: cityInfo.level,
    verifiedTaxByClass: cityInfo.verifiedTaxByClass,
    verifiedHoursMilli: cityInfo.verifiedHoursMilli,
  };
  if (purpose === 'video_money') {
    base.videoMoneyAmount = computeVideoMoneyAmount(
      cityInfo.verifiedTaxByClass,
      cityInfo.verifiedHoursMilli,
      cityInfo.level,
    );
  }
  return base;
}

async function validateAndResolveTarget(
  deps: TradeAdServiceDeps,
  params: { player: PlayerDoc; purpose: AdGrantPurpose; cityId?: string; targetId?: string },
): Promise<ResolvedTarget> {
  const { player, purpose, targetId } = params;
  if (purpose === 'reroll_slot') return validateRerollTarget(deps, player, targetId);
  if (purpose === 'double_level_reward') return validateLevelRewardTarget(deps, player, targetId);

  const cityInfo = await requireActiveCityInfo(deps, player.id, params.cityId ?? player.city_id);
  return resolveCityBoundTarget(deps, cityInfo, purpose, targetId);
}

/** 计算各限次用途当日剩余次数。 */
export async function computeFreeGrantRemainingWithLimits(
  repository: TradeRepository,
  playerId: string,
  timestampMs: number,
  limits: Readonly<Record<LimitedAdPurposeKey, number>>,
): Promise<Record<string, number>> {
  const usedByPurpose = await repository.countFreeGrantsByDate(
    playerId,
    formatBeijingDate(timestampMs),
  );
  const remaining: Record<string, number> = {};
  for (const purpose of LIMITED_AD_GRANT_PURPOSES) {
    const limit = limits[purpose];
    remaining[purpose] = Math.max(0, limit - (usedByPurpose[purpose] ?? 0));
  }
  return remaining;
}

interface AdExecutionOutcome {
  fields: ExecutionOutputFields;
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  level?: number;
}

function buildRuntimeInputWithCityMeta(
  player: PlayerDoc,
  nowMs: number,
  meta?: { verifiedTaxByClass?: TaxByClass; verifiedHoursMilli?: number; level?: number },
): GetAdRuntimeInput {
  return {
    playerId: player.id,
    cityId: player.city_id,
    nowMs,
    ...(meta?.verifiedTaxByClass !== undefined
      ? { verifiedTaxByClass: meta.verifiedTaxByClass }
      : {}),
    ...(meta?.verifiedHoursMilli !== undefined
      ? { verifiedHoursMilli: meta.verifiedHoursMilli }
      : {}),
    ...(meta?.level !== undefined ? { level: meta.level } : {}),
  };
}

function fetchCityAdInfoIfNeeded(
  deps: TradeAdServiceDeps,
  input: GetAdRuntimeInput,
): Promise<TradeAdCityInfo | null> {
  const hasCityMeta =
    input.verifiedTaxByClass !== undefined &&
    input.verifiedHoursMilli !== undefined &&
    input.level !== undefined;
  if (hasCityMeta || !input.cityId || !deps.adCity) {
    return Promise.resolve(null);
  }
  return deps.adCity.getCityAdInfo(input.cityId);
}

function resolveRuntimeVideoMoneyAmount(
  input: GetAdRuntimeInput,
  fetchedCity: TradeAdCityInfo | null,
): number | undefined {
  if (
    input.verifiedTaxByClass !== undefined &&
    input.verifiedHoursMilli !== undefined &&
    input.level !== undefined
  ) {
    return computeVideoMoneyAmount(input.verifiedTaxByClass, input.verifiedHoursMilli, input.level);
  }
  if (fetchedCity && !fetchedCity.isEndingOrEnded && fetchedCity.status === 'active') {
    return computeVideoMoneyAmount(
      fetchedCity.verifiedTaxByClass,
      fetchedCity.verifiedHoursMilli,
      fetchedCity.level,
    );
  }
  return undefined;
}

/** 组装下发给客户端的 `AdRuntime` 运行时配置与当日剩余次数，支持复用已读 ops 与城市税/等级。 */
export async function loadAdRuntime(
  deps: TradeAdServiceDeps,
  input: GetAdRuntimeInput,
  preloadedOps?: AdOpsSnapshot,
): Promise<AdRuntime> {
  const nowMs = input.nowMs ?? deps.now();
  const ops = preloadedOps ?? (await loadAdOpsSnapshot(deps.adOps));
  const [freeGrantRemaining, fetchedCity] = await Promise.all([
    computeFreeGrantRemainingWithLimits(deps.repository, input.playerId, nowMs, ops.limits),
    fetchCityAdInfoIfNeeded(deps, input),
  ]);
  const videoMoneyAmount = resolveRuntimeVideoMoneyAmount(input, fetchedCity);
  return {
    adMode: ops.adMode,
    freeGrantEnabled: ops.freeGrantEnabled,
    freeGrantRemaining,
    freeGrantLimits: { ...ops.limits },
    ...(videoMoneyAmount !== undefined ? { videoMoneyAmount } : {}),
    disabledPurposes: [...ops.disabledPurposes],
  };
}

/** 发起一次激励视频播放：校验归属与前置条件，作废旧 pending 并创建新记录。 */
export async function executeBeginAd(
  deps: TradeAdServiceDeps,
  input: BeginAdInput,
): Promise<AdBeginResult> {
  assertActivePlayer(input.player);
  const nowMs = input.nowMs ?? deps.now();
  const ops = await loadAdOpsSnapshot(deps.adOps);
  assertPurposeEnabled(input.purpose, ops.disabledPurposes);

  const resolved = await validateAndResolveTarget(deps, {
    player: input.player,
    purpose: input.purpose,
    cityId: input.cityId,
    targetId: input.targetId,
  });
  const doc: AdGrantDoc = {
    id: nextAdId(deps),
    player_id: input.player.id,
    city_id: resolved.cityId,
    purpose: input.purpose,
    target_id: resolved.targetId,
    state: 'pending',
    transaction_id: null,
    shown_at: nowMs,
    verified_at: null,
    executed_at: null,
    result: null,
  };
  await deps.repository.createAdGrant(doc);
  const freeGrantRemaining = await computeFreeGrantRemainingWithLimits(
    deps.repository,
    input.player.id,
    nowMs,
    ops.limits,
  );
  return {
    serverTime: nowMs,
    adGrantId: doc.id,
    purpose: doc.purpose,
    targetId: doc.target_id,
    adMode: ops.adMode,
    ...(resolved.videoMoneyAmount !== undefined
      ? { videoMoneyAmount: resolved.videoMoneyAmount }
      : {}),
    freeGrantRemaining,
  };
}

/** 委托仓储完成 SSV 回调单文档核验。 */
export function executeVerifyAdCallback(
  deps: TradeAdServiceDeps,
  input: VerifyAdGrantByCallbackInput,
): Promise<VerifyAdGrantResult> {
  return deps.repository.verifyAdGrantByCallback(input);
}

function throwForFailedTxStatus(
  status: Exclude<ExecuteAdGrantTxResult['status'], 'executed'>,
): never {
  if (status === 'already_consumed') {
    throw new AppError('AD_ALREADY_CONSUMED', '该激励视频奖励已发放或目标已消耗');
  }
  if (status === 'city_ended') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  if (status === 'invalid_target') {
    throw new AppError('BAD_REQUEST', '激励视频目标无效');
  }
  throw new AppError('AD_GRANT_NOT_FOUND', '激励视频凭据不存在或状态不匹配');
}

function extractTxOutputFields(
  outcome: Extract<ExecuteAdGrantTxResult, { status: 'executed' }>,
  slotPreview?: SlotPreviewResult,
): ExecutionOutputFields {
  const fields: ExecutionOutputFields = extractStoredGrantSummary(outcome.adGrant);
  if (outcome.credit) fields.credit = toPendingCredit(outcome.credit);
  if (outcome.extraCredit) fields.extraCredit = toPendingCredit(outcome.extraCredit);
  if (slotPreview) fields.slotPreview = slotPreview;
  if (outcome.mail) fields.mail = toMailItem(outcome.mail);
  if (outcome.mailVersion !== undefined) fields.mailVersion = outcome.mailVersion;
  return fields;
}

function extractStoredGrantSummary(grant: AdGrantDoc): ExecutionOutputFields {
  const r = grant.result;
  return {
    ...(r?.speedupSec !== undefined ? { speedupSec: r.speedupSec } : {}),
    ...(r?.offlineDoubled !== undefined ? { offlineDoubled: r.offlineDoubled } : {}),
    ...(r?.offlineExtended !== undefined ? { offlineExtended: r.offlineExtended } : {}),
    ...(r?.cityEndEnqueued !== undefined ? { cityEndEnqueued: r.cityEndEnqueued } : {}),
  };
}

async function safeReleaseSlotOfferHold(
  deps: TradeAdServiceDeps,
  playerId: string,
  slotId: string,
  offerId: string,
): Promise<void> {
  if (!deps.adWorld?.releaseSlotOfferHold) return;
  try {
    await deps.adWorld.releaseSlotOfferHold(playerId, slotId, offerId);
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'ad_release_slot_hold_failed',
        playerId,
        slotId,
        offerId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

async function safeReleaseFreeGrantSlot(
  deps: TradeAdServiceDeps,
  freeGrantId: string | null,
): Promise<void> {
  if (!freeGrantId) return;
  try {
    await deps.repository.releaseFreeGrantSlot(freeGrantId);
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'ad_release_free_grant_failed',
        freeGrantId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

async function loadRerollPreviewContext(deps: TradeAdServiceDeps, player: PlayerDoc) {
  const isNewCity = player.city_count > 0;
  const [newPlayerPaused, previousCityName] = await Promise.all([
    isNewCity
      ? Promise.resolve(false)
      : deps.adOps
        ? deps.adOps.isNewPlayerPaused()
        : Promise.resolve(false),
    deps.adCity?.findLatestHistoryCityName
      ? deps.adCity.findLatestHistoryCityName(player.id)
      : Promise.resolve(null),
  ]);
  return { isNewCity, newPlayerPaused, previousCityName };
}

function firstNonEmptyString(...values: readonly (string | null | undefined)[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return '';
}

async function replayLevelRewardFields(
  deps: TradeAdServiceDeps,
  player: PlayerDoc,
  grant: AdGrantDoc,
  fields: ExecutionOutputFields,
): Promise<string> {
  const mailId = grant.result?.mailId;
  if (grant.purpose !== 'double_level_reward' || !mailId) {
    return firstNonEmptyString(grant.city_id, player.city_id);
  }
  const mailVersionPromise = deps.adCity?.getPlayerMailVersion
    ? deps.adCity.getPlayerMailVersion(player.city_id)
    : Promise.resolve(undefined);
  const [reward, mail, mailVersion] = await Promise.all([
    deps.repository.findRewardByMailId(mailId),
    deps.repository.findMailById(mailId),
    mailVersionPromise,
  ]);
  if (mail) fields.mail = toMailItem(mail);
  if (mailVersion !== undefined) fields.mailVersion = mailVersion;
  return firstNonEmptyString(reward?.credited_city_id, grant.city_id, player.city_id);
}

async function replayCreditsBySeqs(
  deps: TradeAdServiceDeps,
  cityId: string,
  grant: AdGrantDoc,
  fields: ExecutionOutputFields,
): Promise<void> {
  const creditSeq = grant.result?.creditSeq;
  const extraCreditSeq = grant.result?.extraCreditSeq;
  const seqs = [creditSeq, extraCreditSeq].filter((seq): seq is number => seq !== undefined);
  if (cityId.length === 0 || seqs.length === 0) return;

  const docs = await deps.repository.findCreditsByCityAndSeqs(cityId, seqs);
  const bySeq = new Map<number, CreditDoc>(docs.map((doc) => [doc.seq, doc]));
  if (creditSeq !== undefined) {
    const primary = bySeq.get(creditSeq);
    if (primary) fields.credit = toPendingCredit(primary);
  }
  if (extraCreditSeq !== undefined) {
    const extra = bySeq.get(extraCreditSeq);
    if (extra) fields.extraCredit = toPendingCredit(extra);
  }
}

async function replayRerollSlotPreview(
  deps: TradeAdServiceDeps,
  player: PlayerDoc,
  fields: ExecutionOutputFields,
): Promise<void> {
  if (player.city_id !== null || !deps.adWorld?.previewSlot) return;
  try {
    const { newPlayerPaused, previousCityName } = await loadRerollPreviewContext(deps, player);
    fields.slotPreview = await deps.adWorld.previewSlot({
      player,
      newPlayerPaused,
      previousCityName,
    });
  } catch {
    // 选址预览不可用时回退已存储摘要字段，不阻断幂等回放。
  }
}

async function buildExecutedGrantReplayFields(
  deps: TradeAdServiceDeps,
  player: PlayerDoc,
  grant: AdGrantDoc,
): Promise<ExecutionOutputFields> {
  const fields = extractStoredGrantSummary(grant);
  const creditCityId = await replayLevelRewardFields(deps, player, grant, fields);
  await replayCreditsBySeqs(deps, creditCityId, grant, fields);
  if (grant.purpose === 'reroll_slot') {
    await replayRerollSlotPreview(deps, player, fields);
  }
  return fields;
}

async function performRerollViaWorld(
  deps: TradeAdServiceDeps,
  player: PlayerDoc,
  currentSlotId: string,
  viaAdGrantId: string | null,
): Promise<SlotPreviewResult> {
  if (!deps.adWorld) {
    throw new AppError('INTERNAL', '世界换位置服务未配置');
  }
  const { isNewCity, newPlayerPaused, previousCityName } = await loadRerollPreviewContext(
    deps,
    player,
  );
  return deps.adWorld.rerollSlot({
    player,
    currentSlotId,
    newPlayerPaused,
    previousCityName,
    viaAdGrantId,
    isNewCity,
    deferHoldLimit: true,
  });
}

async function ensureQuotaPrecheck(
  deps: TradeAdServiceDeps,
  playerId: string,
  purpose: LimitedAdPurposeKey,
  nowMs: number,
  limits: Readonly<Record<LimitedAdPurposeKey, number>>,
): Promise<void> {
  const remaining = await computeFreeGrantRemainingWithLimits(
    deps.repository,
    playerId,
    nowMs,
    limits,
  );
  if ((remaining[purpose] ?? 0) <= 0) {
    throw new AppError('AD_LIMIT_REACHED', '今日该用途次数已用完');
  }
}

async function rerollSlotWithQuota(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    targetId: string;
    viaAdGrantId: string | null;
    consumeQuota: boolean;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<{ slotPreview: SlotPreviewResult; claimedFreeId: string | null }> {
  const { player, targetId, viaAdGrantId, consumeQuota, limits, nowMs } = params;
  if (consumeQuota) {
    await ensureQuotaPrecheck(deps, player.id, 'reroll_slot', nowMs, limits);
  }
  const slotPreview = await performRerollViaWorld(deps, player, targetId, viaAdGrantId);
  if (!consumeQuota) {
    return { slotPreview, claimedFreeId: null };
  }
  let claimed;
  try {
    claimed = await deps.repository.claimFreeGrantSlot({
      playerId: player.id,
      cityId: '',
      purpose: 'reroll_slot',
      targetId,
      date: formatBeijingDate(nowMs),
      limit: limits.reroll_slot,
    });
  } catch (error) {
    await safeReleaseSlotOfferHold(
      deps,
      player.id,
      slotPreview.current.slotId,
      slotPreview.current.offerId,
    );
    throw error;
  }
  if (claimed.status === 'limit_reached') {
    await safeReleaseSlotOfferHold(
      deps,
      player.id,
      slotPreview.current.slotId,
      slotPreview.current.offerId,
    );
    throw new AppError('AD_LIMIT_REACHED', '今日换位置次数已用完');
  }
  return { slotPreview, claimedFreeId: claimed.doc.id };
}

async function executeAdGrantReroll(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    grant: AdGrantDoc;
    requireState: 'verified' | 'pending';
    consumeQuota: boolean;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<AdExecutionOutcome> {
  const { player, grant, requireState, consumeQuota, limits, nowMs } = params;
  const { slotPreview, claimedFreeId } = await rerollSlotWithQuota(deps, {
    player,
    targetId: grant.target_id,
    viaAdGrantId: grant.id,
    consumeQuota,
    limits,
    nowMs,
  });

  const rollbackReroll = async () => {
    await safeReleaseSlotOfferHold(
      deps,
      player.id,
      slotPreview.current.slotId,
      slotPreview.current.offerId,
    );
    await safeReleaseFreeGrantSlot(deps, claimedFreeId);
  };

  let txOutcome: ExecuteAdGrantTxResult;
  try {
    txOutcome = await deps.repository.executeAdGrantTransaction({
      adGrantId: grant.id,
      cityId: '',
      playerId: player.id,
      requireState,
      nowMs,
      gameDate: 0,
      slotId: slotPreview.current.slotId,
      offerId: slotPreview.current.offerId,
    });
  } catch (error) {
    await rollbackReroll();
    throw error;
  }
  if (txOutcome.status !== 'executed') {
    await rollbackReroll();
    throwForFailedTxStatus(txOutcome.status);
  }
  await deps.adWorld?.finalizeRerollHoldLimit?.(player.id);
  return { fields: extractTxOutputFields(txOutcome, slotPreview) };
}

async function executeAdGrantEndCity(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    grant: AdGrantDoc;
    requireState: 'verified' | 'pending';
    nowMs: number;
  },
): Promise<AdExecutionOutcome> {
  const cityInfo = await requireActiveCityInfo(deps, params.player.id, params.grant.city_id);
  const outcome = await deps.repository.executeAdGrantTransaction({
    adGrantId: params.grant.id,
    cityId: cityInfo.id,
    playerId: params.player.id,
    requireState: params.requireState,
    nowMs: params.nowMs,
    gameDate: cityInfo.gameDate,
    cityEndEnqueued: true,
  });
  if (outcome.status !== 'executed') throwForFailedTxStatus(outcome.status);
  return {
    fields: extractTxOutputFields(outcome),
    verifiedTaxByClass: cityInfo.verifiedTaxByClass,
    verifiedHoursMilli: cityInfo.verifiedHoursMilli,
    level: cityInfo.level,
  };
}

function buildStandardAdOutcome(
  txOutcome: Extract<ExecuteAdGrantTxResult, { status: 'executed' }>,
  resolved: ResolvedTarget,
): AdExecutionOutcome {
  return {
    fields: extractTxOutputFields(txOutcome),
    ...(resolved.verifiedTaxByClass !== undefined
      ? { verifiedTaxByClass: resolved.verifiedTaxByClass }
      : {}),
    ...(resolved.verifiedHoursMilli !== undefined
      ? { verifiedHoursMilli: resolved.verifiedHoursMilli }
      : {}),
    ...(resolved.level !== undefined ? { level: resolved.level } : {}),
  };
}

async function claimStandardAdQuotaIfNeeded(
  deps: TradeAdServiceDeps,
  params: {
    playerId: string;
    grant: AdGrantDoc;
    resolved: ResolvedTarget;
    consumeQuota: boolean;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<string | null> {
  if (!params.consumeQuota || params.grant.purpose === 'end_city') return null;
  const claimed = await deps.repository.claimFreeGrantSlot({
    playerId: params.playerId,
    cityId: params.resolved.cityId,
    purpose: params.grant.purpose,
    targetId: params.resolved.targetId,
    date: formatBeijingDate(params.nowMs),
    limit: params.limits[params.grant.purpose],
  });
  if (claimed.status === 'limit_reached') {
    throw new AppError('AD_LIMIT_REACHED', '今日该用途次数已用完');
  }
  return claimed.doc.id;
}

async function executeAdGrantStandard(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    grant: AdGrantDoc;
    requireState: 'verified' | 'pending';
    consumeQuota: boolean;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<AdExecutionOutcome> {
  const { player, grant, requireState, consumeQuota, limits, nowMs } = params;
  const resolved = await validateAndResolveTarget(deps, {
    player,
    purpose: grant.purpose,
    cityId: grant.city_id || undefined,
    targetId: grant.target_id,
  });
  const claimedFreeId = await claimStandardAdQuotaIfNeeded(deps, {
    playerId: player.id,
    grant,
    resolved,
    consumeQuota,
    limits,
    nowMs,
  });

  let outcome: ExecuteAdGrantTxResult;
  try {
    outcome = await deps.repository.executeAdGrantTransaction({
      adGrantId: grant.id,
      cityId: resolved.cityId,
      playerId: player.id,
      requireState,
      nowMs,
      gameDate: resolved.gameDate,
      mailExpiresAt: nowMs + MAIL_RETENTION_MS,
      ...(grant.purpose === 'speed_up_construction'
        ? { speedupSec: BALANCE_CONFIG_V1.time.operation.videoSpeedUpReductionSec }
        : {}),
      ...(resolved.videoMoneyAmount !== undefined
        ? { creditAmount: resolved.videoMoneyAmount }
        : {}),
    });
  } catch (error) {
    await safeReleaseFreeGrantSlot(deps, claimedFreeId);
    throw error;
  }
  if (outcome.status !== 'executed') {
    await safeReleaseFreeGrantSlot(deps, claimedFreeId);
    throwForFailedTxStatus(outcome.status);
  }
  return buildStandardAdOutcome(outcome, resolved);
}

async function executeAdGrantByPurpose(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    grant: AdGrantDoc;
    requireState: 'verified' | 'pending';
    consumeQuota: boolean;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<AdExecutionOutcome> {
  if (params.grant.purpose === 'reroll_slot') {
    return executeAdGrantReroll(deps, params);
  }
  if (params.grant.purpose === 'end_city') {
    return executeAdGrantEndCity(deps, params);
  }
  return executeAdGrantStandard(deps, params);
}

async function executeGrantWithRaceReplay(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    grant: AdGrantDoc;
    requireState: 'verified' | 'pending';
    consumeQuota: boolean;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
    allowExecutedReplay: boolean;
  },
): Promise<AdExecutionOutcome> {
  try {
    return await executeAdGrantByPurpose(deps, params);
  } catch (error) {
    if (!params.allowExecutedReplay || !isAppError(error) || error.code !== 'AD_ALREADY_CONSUMED') {
      throw error;
    }
    const latest = await deps.repository.findAdGrantById(params.grant.id);
    if (latest?.player_id === params.player.id && latest.state === 'executed') {
      return { fields: await buildExecutedGrantReplayFields(deps, params.player, latest) };
    }
    throw error;
  }
}

async function loadOwnedActiveOrExecutedGrant(
  deps: TradeAdServiceDeps,
  playerId: string,
  adGrantId: string,
): Promise<AdGrantDoc> {
  const grant = await deps.repository.findAdGrantById(adGrantId);
  if (grant?.player_id !== playerId || grant.state === 'cancelled') {
    throw new AppError('AD_GRANT_NOT_FOUND', '激励视频凭据不存在或已失效');
  }
  return grant;
}

async function handleEarlyCompleteAdState(
  deps: TradeAdServiceDeps,
  params: { player: PlayerDoc; grant: AdGrantDoc; ops: AdOpsSnapshot; nowMs: number },
): Promise<AdCompleteResult | null> {
  const { player, grant, ops, nowMs } = params;
  if (grant.state === 'executed') {
    if (ops.adMode !== 'ssv') {
      throw new AppError('AD_ALREADY_CONSUMED', '该激励视频奖励已发放');
    }
    const [fields, adRuntime] = await Promise.all([
      buildExecutedGrantReplayFields(deps, player, grant),
      loadAdRuntime(deps, buildRuntimeInputWithCityMeta(player, nowMs), ops),
    ]);
    return {
      serverTime: nowMs,
      status: 'executed',
      adGrantId: grant.id,
      purpose: grant.purpose,
      targetId: grant.target_id,
      ...fields,
      adRuntime,
    };
  }
  if (ops.adMode === 'ssv' && grant.state === 'pending') {
    const adRuntime = await loadAdRuntime(deps, buildRuntimeInputWithCityMeta(player, nowMs), ops);
    return {
      serverTime: nowMs,
      status: 'pending',
      adGrantId: grant.id,
      purpose: grant.purpose,
      targetId: grant.target_id,
      adRuntime,
    };
  }
  return null;
}

/** 处理客户端完成上报：fallback 模式按天限次执行，ssv 模式仅在回调已确认时执行并支持并发已执行幂等回放。 */
export async function executeCompleteAd(
  deps: TradeAdServiceDeps,
  input: CompleteAdInput,
): Promise<AdCompleteResult> {
  assertActivePlayer(input.player);
  const nowMs = input.nowMs ?? deps.now();
  const grant = await loadOwnedActiveOrExecutedGrant(deps, input.player.id, input.adGrantId);
  const ops = await loadAdOpsSnapshot(deps.adOps);
  const earlyResult = await handleEarlyCompleteAdState(deps, {
    player: input.player,
    grant,
    ops,
    nowMs,
  });
  if (earlyResult) return earlyResult;

  const isFallbackPending = ops.adMode === 'fallback' && grant.state === 'pending';
  if (isFallbackPending) assertPurposeEnabled(grant.purpose, ops.disabledPurposes);
  const outcome = await executeGrantWithRaceReplay(deps, {
    player: input.player,
    grant,
    requireState: grant.state === 'verified' ? 'verified' : 'pending',
    consumeQuota: isFallbackPending && grant.purpose !== 'end_city',
    limits: ops.limits,
    nowMs,
    allowExecutedReplay: ops.adMode === 'ssv',
  });
  const adRuntime = await loadAdRuntime(
    deps,
    buildRuntimeInputWithCityMeta(input.player, nowMs, outcome),
    ops,
  );
  return {
    serverTime: nowMs,
    status: 'executed',
    adGrantId: grant.id,
    purpose: grant.purpose,
    targetId: grant.target_id,
    ...outcome.fields,
    adRuntime,
  };
}

function throwForFreeGrantTxStatus(
  status: Exclude<ExecuteFreeGrantTxResult['status'], 'executed'>,
): never {
  if (status === 'already_consumed') {
    throw new AppError('AD_ALREADY_CONSUMED', '目标已完成翻倍、延长或领取');
  }
  if (status === 'city_ended') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  throw new AppError('BAD_REQUEST', '直接领取目标无效');
}

async function runFreeClaimReroll(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    targetId: string;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<{ freeGrantId: string; fields: ExecutionOutputFields }> {
  const { slotPreview, claimedFreeId } = await rerollSlotWithQuota(deps, {
    player: params.player,
    targetId: params.targetId,
    viaAdGrantId: null,
    consumeQuota: true,
    limits: params.limits,
    nowMs: params.nowMs,
  });
  if (!claimedFreeId) {
    await safeReleaseSlotOfferHold(
      deps,
      params.player.id,
      slotPreview.current.slotId,
      slotPreview.current.offerId,
    );
    throw new AppError('INTERNAL', '未能分配换位置直接领取配额');
  }
  await deps.adWorld?.finalizeRerollHoldLimit?.(params.player.id);
  return { freeGrantId: claimedFreeId, fields: { slotPreview } };
}

function extractFreeGrantOutputFields(
  txOutcome: Extract<ExecuteFreeGrantTxResult, { status: 'executed' }>,
): ExecutionOutputFields {
  const fields: ExecutionOutputFields = {};
  if (txOutcome.credit) fields.credit = toPendingCredit(txOutcome.credit);
  if (txOutcome.extraCredit) fields.extraCredit = toPendingCredit(txOutcome.extraCredit);
  if (txOutcome.mail) fields.mail = toMailItem(txOutcome.mail);
  if (txOutcome.mailVersion !== undefined) fields.mailVersion = txOutcome.mailVersion;
  if (txOutcome.offlineDoubled !== undefined) fields.offlineDoubled = txOutcome.offlineDoubled;
  if (txOutcome.offlineExtended !== undefined) fields.offlineExtended = txOutcome.offlineExtended;
  return fields;
}

async function runFreeClaimCreditPurpose(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    purpose: FreeGrantCreditPurpose;
    resolved: ResolvedTarget;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<{ freeGrantId: string; fields: ExecutionOutputFields }> {
  const claimed = await deps.repository.claimFreeGrantSlot({
    playerId: params.player.id,
    cityId: params.resolved.cityId,
    purpose: params.purpose,
    targetId: params.resolved.targetId,
    date: formatBeijingDate(params.nowMs),
    limit: params.limits[params.purpose],
  });
  if (claimed.status === 'limit_reached') {
    throw new AppError('AD_LIMIT_REACHED', '今日该用途次数已用完');
  }

  let txOutcome: ExecuteFreeGrantTxResult;
  try {
    txOutcome = await deps.repository.executeFreeGrantPurposeTransaction({
      freeGrantId: claimed.doc.id,
      purpose: params.purpose,
      playerId: params.player.id,
      cityId: params.resolved.cityId,
      targetId: params.resolved.targetId,
      nowMs: params.nowMs,
      gameDate: params.resolved.gameDate,
      mailExpiresAt: params.nowMs + MAIL_RETENTION_MS,
      ...(params.resolved.videoMoneyAmount !== undefined
        ? { creditAmount: params.resolved.videoMoneyAmount }
        : {}),
    });
  } catch (error) {
    await safeReleaseFreeGrantSlot(deps, claimed.doc.id);
    throw error;
  }
  if (txOutcome.status !== 'executed') {
    await safeReleaseFreeGrantSlot(deps, claimed.doc.id);
    throwForFreeGrantTxStatus(txOutcome.status);
  }
  return {
    freeGrantId: claimed.doc.id,
    fields: extractFreeGrantOutputFields(txOutcome),
  };
}

async function dispatchFreeClaimPurpose(
  deps: TradeAdServiceDeps,
  params: {
    player: PlayerDoc;
    purpose: AdGrantPurpose;
    resolved: ResolvedTarget;
    limits: Readonly<Record<LimitedAdPurposeKey, number>>;
    nowMs: number;
  },
): Promise<{ freeGrantId: string; fields: ExecutionOutputFields }> {
  const { player, purpose, resolved, limits, nowMs } = params;
  if (purpose === 'end_city') {
    if (!deps.adOps) throw new AppError('INTERNAL', '运营任务服务未配置');
    await deps.adOps.enqueueCityEndJob(resolved.cityId, 'player_ended');
    return { freeGrantId: `free_end_city_${nextAdId(deps)}`, fields: { cityEndEnqueued: true } };
  }
  if (purpose === 'reroll_slot') {
    return runFreeClaimReroll(deps, { player, targetId: resolved.targetId, limits, nowMs });
  }
  if (purpose === 'speed_up_construction') {
    const speedupSec = BALANCE_CONFIG_V1.time.operation.videoSpeedUpReductionSec;
    const claimed = await deps.repository.claimFreeGrantSlot({
      playerId: player.id,
      cityId: resolved.cityId,
      purpose: 'speed_up_construction',
      targetId: resolved.targetId,
      date: formatBeijingDate(nowMs),
      limit: limits.speed_up_construction,
      speedupSec,
    });
    if (claimed.status === 'limit_reached') {
      throw new AppError('AD_LIMIT_REACHED', '今日加速次数已用完');
    }
    return { freeGrantId: claimed.doc.id, fields: { speedupSec } };
  }
  return runFreeClaimCreditPurpose(deps, { player, purpose, resolved, limits, nowMs });
}

/** 广告不可用时的每日限次直接领取或直接执行（end_city 不受开关与每日次数限制）。 */
export async function executeFreeClaimAd(
  deps: TradeAdServiceDeps,
  input: FreeClaimAdInput,
): Promise<AdFreeClaimResult> {
  assertActivePlayer(input.player);
  const nowMs = input.nowMs ?? deps.now();
  const ops = await loadAdOpsSnapshot(deps.adOps);
  assertPurposeEnabled(input.purpose, ops.disabledPurposes);
  if (input.purpose !== 'end_city' && !ops.freeGrantEnabled) {
    throw new AppError('AD_DISABLED', '直接领取开关已关闭');
  }

  const resolved = await validateAndResolveTarget(deps, {
    player: input.player,
    purpose: input.purpose,
    cityId: input.cityId,
    targetId: input.targetId,
  });
  const { freeGrantId, fields } = await dispatchFreeClaimPurpose(deps, {
    player: input.player,
    purpose: input.purpose,
    resolved,
    limits: ops.limits,
    nowMs,
  });
  const adRuntime = await loadAdRuntime(
    deps,
    buildRuntimeInputWithCityMeta(input.player, nowMs, resolved),
    ops,
  );
  return {
    serverTime: nowMs,
    freeGrantId,
    purpose: input.purpose,
    targetId: resolved.targetId,
    ...fields,
    adRuntime,
  };
}

/** SSV 模式下轻量查询指定 adGrantId 状态，若已由回调确认则立即执行并返回结果。 */
export async function executeGetAdStatus(
  deps: TradeAdServiceDeps,
  input: GetAdStatusInput,
): Promise<AdStatusResult> {
  assertActivePlayer(input.player);
  const nowMs = input.nowMs ?? deps.now();
  const grant = await deps.repository.findAdGrantById(input.adGrantId);
  if (grant?.player_id !== input.player.id) {
    throw new AppError('AD_GRANT_NOT_FOUND', '激励视频凭据不存在');
  }

  let status: AdStatusResult['status'];
  let fields: ExecutionOutputFields = {};
  let preloadedOps: AdOpsSnapshot | undefined;
  let cityMeta:
    { verifiedTaxByClass?: TaxByClass; verifiedHoursMilli?: number; level?: number } | undefined;
  if (grant.state === 'cancelled') {
    status = 'expired';
  } else if (grant.state === 'pending') {
    status = 'pending';
  } else if (grant.state === 'executed') {
    status = 'executed';
    fields = await buildExecutedGrantReplayFields(deps, input.player, grant);
  } else {
    preloadedOps = await loadAdOpsSnapshot(deps.adOps);
    const outcome = await executeGrantWithRaceReplay(deps, {
      player: input.player,
      grant,
      requireState: 'verified',
      consumeQuota: false,
      limits: preloadedOps.limits,
      nowMs,
      allowExecutedReplay: true,
    });
    fields = outcome.fields;
    cityMeta = outcome;
    status = 'executed';
  }

  const adRuntime = await loadAdRuntime(
    deps,
    buildRuntimeInputWithCityMeta(input.player, nowMs, cityMeta),
    preloadedOps,
  );
  return {
    serverTime: nowMs,
    status,
    adGrantId: grant.id,
    purpose: grant.purpose,
    targetId: grant.target_id,
    ...fields,
    adRuntime,
  };
}

type StaleGrantStepResult = 'executed' | 'cancelled' | 'deferred';

async function cancelStaleGrantWithLog(
  deps: TradeAdServiceDeps,
  grant: AdGrantDoc,
  nowMs: number,
  reason: string,
): Promise<StaleGrantStepResult> {
  const cancelled = await deps.repository.cancelVerifiedAdGrant(grant.id, nowMs, reason);
  if (cancelled) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'stale_ad_grant_cancelled',
        adGrantId: grant.id,
        purpose: grant.purpose,
        reason,
      }),
    );
    return 'cancelled';
  }
  return 'deferred';
}

async function finalizeStaleTxOutcome(
  deps: TradeAdServiceDeps,
  grant: AdGrantDoc,
  outcome: ExecuteAdGrantTxResult,
  nowMs: number,
): Promise<StaleGrantStepResult> {
  if (outcome.status === 'executed') return 'executed';
  if (isPermanentAdTxFailure(outcome.status)) {
    return cancelStaleGrantWithLog(deps, grant, nowMs, outcome.status);
  }
  return 'deferred';
}

async function handleStaleRerollWorldError(
  deps: TradeAdServiceDeps,
  grant: AdGrantDoc,
  nowMs: number,
  error: unknown,
): Promise<StaleGrantStepResult> {
  if (isAppError(error) && error.code === 'NO_ALTERNATIVE_SLOT') {
    const expired =
      grant.verified_at !== null && nowMs - grant.verified_at >= STALE_REROLL_MAX_AGE_MS;
    if (expired) {
      return cancelStaleGrantWithLog(deps, grant, nowMs, 'no_alternative_slot_expired');
    }
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'stale_ad_grant_deferred',
        adGrantId: grant.id,
        purpose: grant.purpose,
        reason: 'no_alternative_slot',
      }),
    );
    return 'deferred';
  }
  if (
    isAppError(error) &&
    (error.code === 'SYNC_CONFLICT' || error.code === 'ACCOUNT_RESTRICTED')
  ) {
    return cancelStaleGrantWithLog(deps, grant, nowMs, error.code);
  }
  throw error;
}

async function executeStaleRerollGrant(
  deps: TradeAdServiceDeps,
  grant: AdGrantDoc,
  nowMs: number,
): Promise<StaleGrantStepResult> {
  if (!deps.adIdentity) return 'deferred';
  const player = await deps.adIdentity.findPlayerById(grant.player_id);
  if (!player) {
    return cancelStaleGrantWithLog(deps, grant, nowMs, 'player_not_found');
  }
  if (player.city_id !== null) {
    return cancelStaleGrantWithLog(deps, grant, nowMs, 'player_has_city');
  }

  let preview: SlotPreviewResult;
  try {
    preview = await performRerollViaWorld(deps, player, grant.target_id, grant.id);
  } catch (error) {
    return handleStaleRerollWorldError(deps, grant, nowMs, error);
  }

  let outcome: ExecuteAdGrantTxResult;
  try {
    outcome = await deps.repository.executeAdGrantTransaction({
      adGrantId: grant.id,
      cityId: '',
      playerId: grant.player_id,
      requireState: 'verified',
      nowMs,
      gameDate: 0,
      slotId: preview.current.slotId,
      offerId: preview.current.offerId,
    });
  } catch (error) {
    await safeReleaseSlotOfferHold(
      deps,
      grant.player_id,
      preview.current.slotId,
      preview.current.offerId,
    );
    throw error;
  }

  if (outcome.status !== 'executed') {
    await safeReleaseSlotOfferHold(
      deps,
      grant.player_id,
      preview.current.slotId,
      preview.current.offerId,
    );
    return finalizeStaleTxOutcome(deps, grant, outcome, nowMs);
  }
  await deps.adWorld?.finalizeRerollHoldLimit?.(grant.player_id);
  return 'executed';
}

async function executeSingleStaleGrant(
  deps: TradeAdServiceDeps,
  grant: AdGrantDoc,
  nowMs: number,
): Promise<StaleGrantStepResult> {
  if (grant.purpose === 'reroll_slot') {
    return executeStaleRerollGrant(deps, grant, nowMs);
  }
  if (grant.purpose === 'double_level_reward') {
    const outcome = await deps.repository.executeAdGrantTransaction({
      adGrantId: grant.id,
      cityId: grant.city_id,
      playerId: grant.player_id,
      requireState: 'verified',
      nowMs,
      gameDate: 0,
      mailExpiresAt: nowMs + MAIL_RETENTION_MS,
    });
    return finalizeStaleTxOutcome(deps, grant, outcome, nowMs);
  }

  if (!deps.adCity) return 'deferred';
  const cityInfo = await deps.adCity.getCityAdInfo(grant.city_id);
  if (!cityInfo || cityInfo.isEndingOrEnded) {
    return cancelStaleGrantWithLog(deps, grant, nowMs, !cityInfo ? 'city_not_found' : 'city_ended');
  }

  const execParams = buildConfirmedAdExecutionParams(
    grant,
    cityInfo.level,
    cityInfo.verifiedTaxByClass,
    cityInfo.verifiedHoursMilli,
  );
  const outcome = await deps.repository.executeAdGrantTransaction({
    adGrantId: grant.id,
    cityId: cityInfo.id,
    playerId: grant.player_id,
    requireState: 'verified',
    nowMs,
    gameDate: cityInfo.gameDate,
    mailExpiresAt: nowMs + MAIL_RETENTION_MS,
    ...execParams,
    ...(grant.purpose === 'end_city' ? { cityEndEnqueued: true } : {}),
  });
  return finalizeStaleTxOutcome(deps, grant, outcome, nowMs);
}

async function runStaleAdGrantsRound(
  deps: TradeAdServiceDeps,
  staleGrants: readonly AdGrantDoc[],
  budgetDeadlineMs: number,
): Promise<{ executed: number; progressed: number }> {
  let executed = 0;
  let progressed = 0;
  for (const grant of staleGrants) {
    if (deps.now() >= budgetDeadlineMs) break;
    try {
      const res = await executeSingleStaleGrant(deps, grant, deps.now());
      if (res === 'executed') {
        executed += 1;
        progressed += 1;
      } else if (res === 'cancelled') {
        progressed += 1;
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'stale_ad_grant_failed',
          adGrantId: grant.id,
          purpose: grant.purpose,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return { executed, progressed };
}

/** tick 第 4 步：在预算内扫描并兜底执行已确认超过 2 分钟的 ad_grant（终结永久不可执行记录，单条异常隔离）。 */
export async function runStaleVerifiedAdGrantsTick(
  deps: TradeAdServiceDeps,
  input: RunStaleVerifiedAdGrantsTickInput,
): Promise<RunStaleVerifiedAdGrantsTickOutcome> {
  if (input.nowMs >= input.budgetDeadlineMs) return { executed: 0 };
  const verifiedBeforeMs = input.nowMs - STALE_VERIFIED_AD_GRANT_AGE_MS;
  let executed = 0;

  for (let round = 0; round < STALE_VERIFIED_AD_GRANT_MAX_ROUNDS; round += 1) {
    if (round > 0 && deps.now() >= input.budgetDeadlineMs) break;
    const staleGrants = await deps.repository.listStaleVerifiedAdGrants(
      verifiedBeforeMs,
      STALE_VERIFIED_AD_GRANT_BATCH_LIMIT,
    );
    if (staleGrants.length === 0) break;

    const roundRes = await runStaleAdGrantsRound(deps, staleGrants, input.budgetDeadlineMs);
    executed += roundRes.executed;
    if (staleGrants.length < STALE_VERIFIED_AD_GRANT_BATCH_LIMIT || roundRes.progressed === 0) {
      break;
    }
  }
  return { executed };
}

/** 计算 `executeConfirmedAdGrants` 的用途执行参数（使用服务端 `computeVideoMoneyAmount`）。 */
export function buildConfirmedAdExecutionParams(
  grant: AdGrantDoc,
  level: number,
  verifiedTaxByClass?: TaxByClass,
  verifiedHoursMilli = 0,
): { speedupSec?: number; creditAmount?: number } {
  if (grant.purpose === 'speed_up_construction') {
    return { speedupSec: BALANCE_CONFIG_V1.time.operation.videoSpeedUpReductionSec };
  }
  if (grant.purpose === 'video_money') {
    return {
      creditAmount: computeVideoMoneyAmount(
        verifiedTaxByClass ?? ZERO_TAX_BY_CLASS,
        verifiedHoursMilli,
        level,
      ),
    };
  }
  return {};
}
