import type { AdGrantPurpose, AdMode, SlotPreviewResult, TaxByClass } from '@city-link/protocol';
import { computeVideoMoneyAmount } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import {
  AppError,
  computeOfflineExtendHours,
  isOfflineClaimOpen,
  parseValidConstructionId,
  type IdGenerator,
  type LimitedAdPurposeKey,
} from '../../shared';
import type { OfflineClaimDoc, TradeRepository } from '../repository/trade-repository';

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
  /** 最近一张离线记录的编号，没有就是空。 */
  lastOfflineClaimId: string | null;
}

/** `trade` 访问 `city` 模块的窄端口接口。 */
export interface TradeAdCityPort {
  getCityAdInfo(cityId: string): Promise<TradeAdCityInfo | null>;
  findLatestHistoryCityName?(playerId: string): Promise<string | null>;
  hasActiveConstruction?(cityId: string, constructionId: number): Promise<boolean>;
  getPlayerMailVersion?(cityId: string | null): Promise<number>;
  runCityEndFastPath?(cityId: string, endReason: string): Promise<void>;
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
  isAdEnabled(): Promise<boolean>;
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

/** 核对过归属和前置条件的激励视频目标。 */
export interface ResolvedTarget {
  cityId: string;
  targetId: string;
  gameDate: number;
  level?: number;
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  videoMoneyAmount?: number;
}

/** 核对激励视频目标的输入。 */
export interface ResolveTargetParams {
  player: PlayerDoc;
  purpose: AdGrantPurpose;
  cityId?: string;
  targetId?: string;
  /** 离线翻倍、延长只认最近一张还没收下的记录；已经开始看的视频传 false。 */
  onlyOpenClaim: boolean;
}

type OfflineBonusPurpose = 'double_offline' | 'extend_offline';

/** 读取玩家自己的在用城市，不符合时抛出对应的领域错误。 */
export async function requireActiveCityInfo(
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

function toCityTarget(cityInfo: TradeAdCityInfo, targetId: string): ResolvedTarget {
  return {
    cityId: cityInfo.id,
    targetId,
    gameDate: cityInfo.gameDate,
    level: cityInfo.level,
    verifiedTaxByClass: cityInfo.verifiedTaxByClass,
    verifiedHoursMilli: cityInfo.verifiedHoursMilli,
  };
}

async function resolveSpeedupTarget(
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
  return toCityTarget(cityInfo, String(constructionId));
}

function assertOfflineClaimEligible(purpose: OfflineBonusPurpose, claim: OfflineClaimDoc): void {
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

async function resolveOfflineTarget(
  deps: TradeAdServiceDeps,
  purpose: OfflineBonusPurpose,
  cityInfo: TradeAdCityInfo,
  params: ResolveTargetParams,
): Promise<ResolvedTarget> {
  const claimId = params.targetId?.trim() ?? '';
  if (!claimId) throw new AppError('BAD_REQUEST', '离线收益记录编号不能为空');
  const claim = await deps.repository.findOfflineClaimById(claimId);
  if (claim?.city_id !== cityInfo.id) {
    throw new AppError('NOT_FOUND', '离线收益记录不存在');
  }
  if (params.onlyOpenClaim && !isOfflineClaimOpen(cityInfo.lastOfflineClaimId, claim)) {
    throw new AppError('AD_ALREADY_CONSUMED', '该离线收益已收下或已过期');
  }
  assertOfflineClaimEligible(purpose, claim);
  return toCityTarget(cityInfo, claim.id);
}

async function resolveLevelRewardTarget(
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
  return toCityTarget(await requireActiveCityInfo(deps, player.id, player.city_id), mailId);
}

async function resolveRerollTarget(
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

/** 核对激励视频目标的归属和前置条件，返回执行要用的城市数据。 */
export async function resolveAdTarget(
  deps: TradeAdServiceDeps,
  params: ResolveTargetParams,
): Promise<ResolvedTarget> {
  const { player, purpose, targetId } = params;
  if (purpose === 'reroll_slot') return resolveRerollTarget(deps, player, targetId);
  if (purpose === 'double_level_reward') return resolveLevelRewardTarget(deps, player, targetId);

  const cityInfo = await requireActiveCityInfo(deps, player.id, params.cityId ?? player.city_id);
  if (purpose === 'speed_up_construction') return resolveSpeedupTarget(deps, cityInfo, targetId);
  if (purpose === 'double_offline' || purpose === 'extend_offline') {
    return resolveOfflineTarget(deps, purpose, cityInfo, params);
  }
  const base = toCityTarget(cityInfo, nonEmptyOrDefault(targetId, cityInfo.id));
  if (purpose !== 'video_money') return base;
  return {
    ...base,
    videoMoneyAmount: computeVideoMoneyAmount(
      cityInfo.verifiedTaxByClass,
      cityInfo.verifiedHoursMilli,
      cityInfo.level,
    ),
  };
}
