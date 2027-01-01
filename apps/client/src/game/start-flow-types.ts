import {
  type ActiveCityBootstrap,
  activeCityBootstrapSchema,
  buildViolatedCityDisplayName,
  type CityNameValidationResult,
  type EndedCitySummary,
  type InviteOutcome,
  MAX_CITY_NAME_LENGTH,
  type NameStatus,
  type RecentOfferSummary,
  type RegionMiniMap,
  type SlotPreviewItem,
  validateCityName,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, type VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { GameClientError } from '../net/game-client';
import type {
  DownsampledTerrain,
  NeighborMapEntry,
  NeighborTerrainStatus,
} from './neighbor-loader';
import type { OfflineCatchUpUiState } from './offline-catch-up-runner';
import type { ConnectionStatus, UpdatePromptMode, UpdateReason } from './sync-controller';

export type {
  ConnectionStatus,
  DownsampledTerrain,
  NeighborMapEntry,
  NeighborTerrainStatus,
  UpdatePromptMode,
  UpdateReason,
};
export type UpdateOverlayMode = UpdatePromptMode;

/** 满意度五档（对应界面词：很差 / 较差 / 一般 / 好 / 很好）。 */
export type SatisfactionTier = 'terrible' | 'poor' | 'normal' | 'good' | 'great';

/** 城市邻居列表加载状态。 */
export type NeighborsLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export const DAY_MS = 86_400_000;
export const PRIVACY_VERSION_STORAGE_KEY = 'city-link:privacy-version';
export const LOCAL_CITY_STORAGE_KEY = 'city-link:local-city';

/** 游戏状态机所需的轻量键值存储契约（与平台层结构兼容，避免 game 反向依赖 platform）。 */
export interface StartFlowStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** 微信隐私授权事件句柄（与平台层结构兼容，避免 game 反向依赖 platform）。 */
export interface PrivacyAuthorizationHandle {
  notifyExposed?(): void;
  resolve(agreed: boolean): void;
}

export type PrivacyAuthorizationInput = ((agreed: boolean) => void) | PrivacyAuthorizationHandle;

export interface LocalCityCache {
  readonly playerId: string;
  readonly city: ActiveCityBootstrap;
  readonly money: number;
  readonly savedAt: number;
}

export type LoadingReason =
  | 'connecting'
  | 'restoring'
  | 'offline_no_save'
  | 'maintenance'
  | 'world_preparing'
  | 'privacy_declined'
  | 'client_outdated'
  | 'config_outdated'
  | 'new_player_paused'
  | 'account_restricted'
  | 'error';

export type PrivacyDocumentKind = 'privacy' | 'terms';
export type TerrainLoadStatus = 'loading' | 'ready' | 'error';

/** A2 受邀建城态展示的邀请人公开信息（仅含系统动物头像与公开名，不含微信资料）。 */
export interface InvitedByInfo {
  readonly displayName: string;
  readonly avatarId: number;
  readonly inviteCode: string;
}

/** 携带邀请码冷启动或热切前台后的轻量一次性提示。 */
export interface InviteNotice {
  readonly kind: 'friend_requested' | 'already_friends' | 'cooldown';
  readonly message: string;
  readonly inviterDisplayName?: string;
  readonly cooldownDaysLeft?: number;
}

/** 全局 N2 版本更新浮层与一次性邀请提示状态（兼容小卡 optional / 强制整屏 required）。 */
export interface UpdateOverlayFields {
  readonly updateOverlay?: UpdateOverlayMode;
  readonly updateReason?: UpdateReason;
  readonly inviteNotice?: InviteNotice | null;
}

export interface LoadingScreenState extends UpdateOverlayFields {
  readonly screen: 'loading';
  readonly progress: number;
  readonly reason: LoadingReason;
  readonly message: string;
  readonly actionLabel: string | null;
  readonly canRetry: boolean;
  readonly canReopenPrivacy: boolean;
  readonly maintenanceUntil?: string;
}

export interface PrivacyScreenState extends UpdateOverlayFields {
  readonly screen: 'privacy';
  readonly requiredVersion: number;
  readonly submitting: boolean;
  readonly errorText: string | null;
  readonly activeDocument: PrivacyDocumentKind | null;
}

export interface PreviewScreenState extends UpdateOverlayFields {
  readonly screen: 'preview';
  readonly current: SlotPreviewItem;
  readonly recentOffers: readonly RecentOfferSummary[];
  readonly regionMini: RegionMiniMap;
  readonly previousSlotTaken: boolean;
  readonly previousCityName: string | null;
  readonly terrainStatus: TerrainLoadStatus;
  readonly terrain: TerrainData | null;
  readonly terrainError: string | null;
  readonly selectError: string | null;
  readonly selectingSlotId: string | null;
  readonly canReturnToEnded: boolean;
  readonly holdRemainingSec: number;
  readonly serverTimeOffsetMs: number;
}

export interface NamingScreenState extends UpdateOverlayFields {
  readonly screen: 'naming';
  readonly slotId: string;
  readonly regionName: string;
  readonly countryName: string;
  readonly inputText: string;
  readonly graphemeCount: number;
  readonly maxLength: number;
  readonly validation: CityNameValidationResult;
  readonly canSubmit: boolean;
  readonly submitting: boolean;
  readonly errorText: string | null;
  readonly invitedBy?: InvitedByInfo;
  readonly canBackToPreview: boolean;
}

/** S2 强制免费改名卡片目标队列（城市名优先于昵称）。 */
export type ForcedRenameTarget = 'city' | 'nickname' | null;

/** 根据城市审核状态和头像解析当前展示城市名：违规态回退为“<头像动物名>的城市”。 */
export function resolveCityDisplayName(
  city: Pick<ActiveCityBootstrap, 'name' | 'nameStatus'>,
  avatarId: number,
): string {
  return city.nameStatus === 'violated' ? buildViolatedCityDisplayName(avatarId) : city.name;
}

export interface CityScreenState extends UpdateOverlayFields {
  readonly screen: 'city';
  readonly city: ActiveCityBootstrap;
  readonly sessionId: string | null;
  readonly terrainStatus: TerrainLoadStatus;
  readonly terrain: TerrainData | null;
  readonly terrainError: string | null;
  readonly money: number;
  readonly displayMoney?: number;
  readonly logicalMoney?: number;
  readonly displayMoneyFrozen?: boolean;
  readonly usedDefaultName: boolean;
  readonly nameStatus?: NameStatus;
  readonly nameChangedAt?: number | null;
  readonly displayCityName?: string;
  readonly playerNickname?: string | null;
  readonly playerNameStatus?: NameStatus;
  readonly avatarId?: number;
  readonly forcedRenameTarget?: ForcedRenameTarget;
  readonly offline: boolean;
  readonly connectionStatus?: ConnectionStatus;
  readonly maintenanceUntil?: string;
  readonly pendingBatchCount?: number;
  readonly isSyncing?: boolean;
  readonly serverTimeOffsetMs: number;
  readonly protectionDaysLeft: number;
  readonly population: number;
  readonly satisfactionTier: SatisfactionTier;
  readonly xpForNextLevel: number;
  readonly canLevelUp?: boolean;
  readonly badgeGlowFrozenPhase?: number;
  readonly inBankruptcyProtection?: boolean;
  readonly bankruptcyRemainingSec?: number;
  readonly netIncomeNegative: boolean;
  readonly pendingMailCount: number;
  readonly hasNewBuildCards: boolean;
  readonly neighbors: readonly NeighborMapEntry[];
  readonly neighborsStatus: NeighborsLoadStatus;
  readonly initialCamera?: {
    readonly worldX: number;
    readonly worldY: number;
    readonly zoom: number;
  };
  readonly clockNowMs?: number;
  readonly offlineCatchUp?: OfflineCatchUpUiState;
  readonly cityInteractionLocked?: boolean;
  readonly replacedTakenNotice?: string | null;
}

export interface SessionConflictScreenState extends UpdateOverlayFields {
  readonly screen: 'session_conflict';
  readonly cityId: string;
  readonly cityName: string;
  readonly takingOver: boolean;
  readonly errorText: string | null;
}

export interface CityEndedScreenState extends UpdateOverlayFields {
  readonly screen: 'city_ended';
  readonly endedCity: EndedCitySummary;
  readonly visitSnapshot?: VisitSnapshotData | null;
  readonly terrain?: TerrainData | null;
  readonly playerNickname?: string | null;
  readonly playerNameStatus?: NameStatus;
  readonly avatarId?: number;
  readonly isOnline?: boolean;
  readonly loadingNewCity: boolean;
  readonly errorText: string | null;
}

export type StartFlowState =
  | LoadingScreenState
  | PrivacyScreenState
  | PreviewScreenState
  | NamingScreenState
  | CityScreenState
  | SessionConflictScreenState
  | CityEndedScreenState;

/** 计算新手保护期剩余天数（向上取整，最低为 0；新建城为 3）。 */
export function computeProtectionDaysLeft(protectedUntil: number, serverNow: number): number {
  return Math.max(0, Math.ceil((protectedUntil - serverNow) / DAY_MS));
}

/** 计算城市当前可用资金（整数分）：底账资金加上尚未核销的入账记录（新建城含开局资金 3,500,000 分）。 */
export function computeCityMoney(
  city: Pick<ActiveCityBootstrap, 'money' | 'pendingCredits'>,
): number {
  let total = city.money;
  for (const credit of city.pendingCredits) {
    total += credit.amount;
  }
  return total;
}

/** 读取下一级所需累计经验门槛；满级（或超出范围）返回 0。 */
export function computeXpForNextLevel(level: number): number {
  const thresholds = BALANCE_CONFIG_V1.experience.levelThresholds;
  if (!Number.isInteger(level) || level < 1 || level >= thresholds.length) {
    return 0;
  }
  return thresholds[level] ?? 0;
}

/** 计算开局留位剩余秒数（向上取整，最低为 0）。 */
export function computeHoldRemainingSec(heldUntil: number, serverNow: number): number {
  return Math.max(0, Math.ceil((heldUntil - serverNow) / 1_000));
}

const RETRYABLE_LOADING_REASONS = new Set<LoadingReason>([
  'offline_no_save',
  'maintenance',
  'world_preparing',
  'new_player_paused',
  'error',
]);

/** 构造加载页状态。 */
export function makeLoadingState(
  reason: LoadingReason,
  progress: number,
  message: string,
  actionLabel: string | null = null,
  extras?: {
    maintenanceUntil?: string;
    updateOverlay?: UpdateOverlayMode;
    updateReason?: UpdateReason;
  },
): LoadingScreenState {
  const base: LoadingScreenState = {
    screen: 'loading',
    progress,
    reason,
    message,
    actionLabel,
    canRetry: RETRYABLE_LOADING_REASONS.has(reason),
    canReopenPrivacy: reason === 'privacy_declined',
    updateOverlay: extras?.updateOverlay ?? 'none',
  };
  return {
    ...base,
    ...(extras?.maintenanceUntil ? { maintenanceUntil: extras.maintenanceUntil } : {}),
    ...(extras?.updateReason ? { updateReason: extras.updateReason } : {}),
  };
}

function buildCooldownInviteNotice(
  name: string | undefined,
  cooldownDaysLeft: number | undefined,
): InviteNotice {
  const days = Math.max(1, Math.ceil(cooldownDaysLeft ?? 1));
  return {
    kind: 'cooldown',
    message: `还需等待 ${String(days)} 天后才能再次申请`,
    ...(name ? { inviterDisplayName: name } : {}),
    cooldownDaysLeft: days,
  };
}

/** 将老玩家携带邀请码进入后的 inviteOutcome 映射为轻量一次性提示；无需提示的状态返回 null。 */
export function buildInviteOutcomeNotice(outcome: InviteOutcome | undefined): InviteNotice | null {
  if (!outcome) return null;
  const name = outcome.inviterDisplayName?.trim() ?? undefined;
  const inviterField = name ? { inviterDisplayName: name } : {};
  switch (outcome.status) {
    case 'friend_requested':
      return {
        kind: 'friend_requested',
        message: name ? `已向${name}发送好友申请` : '已发送好友申请',
        ...inviterField,
      };
    case 'already_friends':
      return {
        kind: 'already_friends',
        message: name ? `你和${name}已经是好友了` : '你们已经是好友了',
        ...inviterField,
      };
    case 'cooldown':
      return buildCooldownInviteNotice(name, outcome.cooldownDaysLeft);
    default:
      return null;
  }
}

/** 构造 A2 取名页状态，实时应用共享字素校验规则。 */
export function buildNamingState(params: {
  slotId: string;
  regionName: string;
  countryName: string;
  inputText: string;
  submitting?: boolean;
  errorText?: string | null;
  invitedBy?: InvitedByInfo;
  canBackToPreview?: boolean;
}): NamingScreenState {
  const validation = validateCityName(params.inputText);
  const submitting = params.submitting ?? false;
  let errorText = params.errorText ?? null;
  if (errorText === null && !validation.ok) {
    if (validation.reason === 'too_long') {
      errorText = `最多 ${String(MAX_CITY_NAME_LENGTH)} 个字`;
    } else if (validation.reason === 'control_char') {
      errorText = '名称包含不支持的字符';
    }
  }
  return {
    screen: 'naming',
    slotId: params.slotId,
    regionName: params.regionName,
    countryName: params.countryName,
    inputText: params.inputText,
    graphemeCount: validation.length,
    maxLength: MAX_CITY_NAME_LENGTH,
    validation,
    canSubmit: validation.ok && !submitting,
    submitting,
    errorText,
    ...(params.invitedBy ? { invitedBy: params.invitedBy } : {}),
    canBackToPreview: params.canBackToPreview ?? !params.invitedBy,
  };
}

export function readStoredPrivacyVersion(storage: StartFlowStorage): number {
  const raw = storage.get(PRIVACY_VERSION_STORAGE_KEY);
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function writeStoredPrivacyVersion(storage: StartFlowStorage, version: number): void {
  storage.set(PRIVACY_VERSION_STORAGE_KEY, String(version));
}

export function readLocalCityCache(storage: StartFlowStorage): LocalCityCache | null {
  const raw = storage.get(LOCAL_CITY_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const cityParsed = activeCityBootstrapSchema.safeParse(record.city);
    if (
      !cityParsed.success ||
      typeof record.playerId !== 'string' ||
      typeof record.money !== 'number' ||
      typeof record.savedAt !== 'number'
    ) {
      return null;
    }
    return {
      playerId: record.playerId,
      city: cityParsed.data,
      money: record.money,
      savedAt: record.savedAt,
    };
  } catch {
    return null;
  }
}

export function writeLocalCityCache(storage: StartFlowStorage, cache: LocalCityCache): void {
  storage.set(LOCAL_CITY_STORAGE_KEY, JSON.stringify(cache));
}

export function clearLocalCityCache(storage: StartFlowStorage): void {
  storage.remove(LOCAL_CITY_STORAGE_KEY);
}

/** 格式化 N3 服务器维护提示文案。 */
export function formatMaintenanceMessage(maintenanceUntil?: string): string {
  return maintenanceUntil ? `维护中，预计 ${maintenanceUntil} 结束` : '服务器维护中，请稍候';
}

/** 将请求错误映射为 L1 加载页展示态。 */
export function mapErrorToLoadingState(error: GameClientError): LoadingScreenState {
  if (error.kind === 'network' || error.kind === 'timeout') {
    return makeLoadingState('offline_no_save', 0, '连不上服务器，需要联网才能生成城市', '重试');
  }
  switch (error.code) {
    case 'MAINTENANCE':
      return makeLoadingState(
        'maintenance',
        0,
        formatMaintenanceMessage(error.maintenanceUntil),
        '重试',
        { maintenanceUntil: error.maintenanceUntil },
      );
    case 'WORLD_PREPARING':
      return makeLoadingState('world_preparing', 0, '新地区正在规划中，请稍后重试', '重试');
    case 'CLIENT_OUTDATED':
      return makeLoadingState('client_outdated', 0, '版本过旧，请重启更新后再进入', null, {
        updateOverlay: 'required',
        updateReason: 'client_outdated',
      });
    case 'CONFIG_OUTDATED':
      return makeLoadingState('config_outdated', 0, '游戏配置已更新，请重启后再进入', null, {
        updateOverlay: 'required',
        updateReason: 'config_outdated',
      });
    case 'NEW_PLAYER_PAUSED':
      return makeLoadingState('new_player_paused', 0, '新玩家暂缓进入，请稍后再试', '重试');
    case 'ACCOUNT_RESTRICTED':
      return makeLoadingState('account_restricted', 0, '当前账号状态受限，无法进入游戏');
    default:
      return makeLoadingState('error', 0, '连接服务器失败，请稍后重试', '重试');
  }
}
