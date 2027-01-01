/**
 * 地区地图（I1 / I1b）、全国地图（I2）、好友与参观（I3 / I3a / I3b / I3c）控制器的类型与纯格式化函数。
 */

import type {
  CityVisitResult,
  FriendRelationStatus,
  FriendSummary,
  InviteCreateResult,
  RegionMapInviteHold,
  RegionMapSlotCity,
  VisitMode,
  WorldCountryMapResult,
  WorldRegionMapResult,
} from '@city-link/protocol';
import type { VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { GameClient, GameClientError } from '../net/game-client';
import type { Store } from './store';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** 好友城市参观媒体缓存的最大城市条数（有界 LRU，防内存膨胀）。 */
export const MAX_FRIEND_PREVIEW_CACHE_ENTRIES = 12;

/** 邀请分享参数（与 platform/types 的 InviteShareOptions 结构兼容，避免 game 反向依赖 platform）。 */
export interface SocialInviteShareOptions {
  readonly code: string;
  readonly title: string;
  readonly imageUrl?: string;
}

/** 邀请分享结果（与 platform/types 的 InviteShareResult 结构兼容）。 */
export interface SocialInviteShareResult {
  readonly shared: boolean;
  readonly query: string;
}

/** 社交地图当前展示视图。 */
export type SocialMapActiveView = 'none' | 'region' | 'country' | 'visit';

/** I1 地区地图中的互斥浮层选中态：同时最多展开一个。 */
export type RegionMapSelection =
  | { readonly kind: 'none' }
  | { readonly kind: 'city'; readonly slotId: string; readonly city: RegionMapSlotCity }
  | {
      readonly kind: 'hold';
      readonly slotId: string;
      readonly isCrossRegion: boolean;
      readonly hold: RegionMapInviteHold;
    }
  | { readonly kind: 'friend'; readonly playerId: string };

/** 参观结束后的返回目标页面。 */
export type VisitReturnTarget = 'region' | 'city';

/** 已下载解码的参观快照与地形媒体包。 */
export interface FriendCityMedia {
  readonly cityId: string;
  readonly syncSeq: number;
  readonly snapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
}

/** I1 好友缩略图浮层中单座城市的按需加载态。 */
export interface FriendCityPreviewState {
  readonly cityId: string;
  readonly syncSeq: number;
  readonly mode: 'full' | 'history';
  readonly status: 'loading' | 'ready' | 'error';
  readonly snapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
  readonly error: string | null;
}

/** I3 / I3a / I3b 参观态视图数据。 */
export interface VisitViewState {
  readonly cityId: string;
  readonly mode: VisitMode;
  readonly returnTarget: VisitReturnTarget;
  readonly loading: boolean;
  readonly error: string | null;
  readonly meta: CityVisitResult | null;
  readonly terrain: TerrainData | null;
  readonly visitSnapshot: VisitSnapshotData | null;
  readonly profilePopoverOpen: boolean;
}

/** 最近一次邀请分享回执（供网页版联调提示与 UI 展示）。 */
export interface LastInviteShareFeedback {
  readonly code: string;
  readonly targetSlotId: string;
  readonly shareTitle: string;
  readonly reused: boolean;
  readonly shared: boolean;
}

/** 社交地图控制器向 UI 暴露的只读视图模型。 */
export interface SocialMapViewModel {
  readonly activeView: SocialMapActiveView;
  readonly regionMap: WorldRegionMapResult | null;
  readonly regionMapLoading: boolean;
  readonly regionMapError: string | null;
  readonly regionMapOffline: boolean;
  readonly selection: RegionMapSelection;
  readonly holdLimitHintVisible: boolean;
  readonly invitingSlotId: string | null;
  readonly lastShareFeedback: LastInviteShareFeedback | null;
  readonly countryMap: WorldCountryMapResult | null;
  readonly countryMapLoading: boolean;
  readonly countryMapError: string | null;
  readonly selectedCountryRegionId: string | null;
  readonly friends: readonly FriendSummary[];
  readonly friendPreviews: Readonly<Record<string, FriendCityPreviewState>>;
  readonly friendActionInFlightIds: readonly string[];
  readonly visit: VisitViewState | null;
  readonly notice: string | null;
}

export type InviteSlotOutcome =
  | {
      readonly ok: true;
      readonly invite: InviteCreateResult;
      readonly share: SocialInviteShareResult;
    }
  | {
      readonly ok: false;
      readonly reason:
        'offline' | 'in_flight' | 'hold_limit' | 'slot_unavailable' | 'no_slot' | 'error';
      readonly message: string;
      readonly error?: GameClientError;
    };

export type SendFriendRequestOutcome =
  | {
      readonly ok: true;
      readonly friendStatus: FriendRelationStatus;
      readonly cooldownDaysLeft?: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'offline' | 'in_flight' | 'cooldown' | 'error';
      readonly message: string;
      readonly cooldownDaysLeft?: number;
      readonly error?: GameClientError;
    };

export type RespondFriendRequestOutcome =
  | {
      readonly ok: true;
      readonly friendStatus: FriendRelationStatus;
      readonly mailVersion: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'offline' | 'in_flight' | 'error';
      readonly message: string;
      readonly error?: GameClientError;
    };

export type OpenVisitOutcome =
  | {
      readonly ok: true;
      readonly meta: CityVisitResult;
      readonly terrain: TerrainData | null;
      readonly visitSnapshot: VisitSnapshotData | null;
    }
  | {
      readonly ok: false;
      readonly reason: 'offline' | 'forbidden' | 'not_found' | 'stale' | 'error';
      readonly message: string;
      readonly error?: GameClientError;
    };

export type SocialMapClient = Pick<
  GameClient,
  | 'getRegionMap'
  | 'getCountryMap'
  | 'createInvite'
  | 'requestFriend'
  | 'respondFriend'
  | 'listFriends'
  | 'visitCity'
  | 'downloadTerrain'
  | 'evictTerrainCache'
> &
  Partial<Pick<GameClient, 'downloadTempFile'>>;

export interface SocialMapControllerOptions {
  readonly client: SocialMapClient;
  readonly getIsOnline: () => boolean;
  readonly shareInviteCard?: (
    options: SocialInviteShareOptions,
  ) => Promise<SocialInviteShareResult>;
  readonly downloadTempFile?: (urlOrFileId: string) => Promise<Uint8Array>;
  readonly now?: () => number;
  readonly onFriendStatusChanged?: (
    targetPlayerId: string,
    friendStatus: FriendRelationStatus,
    cooldownDaysLeft?: number,
  ) => void;
  readonly onMailVersionUpdated?: (mailVersion: number) => void;
  readonly onServerError?: (error: GameClientError) => void;
}

export interface SocialMapController {
  readonly store: Store<SocialMapViewModel>;
  getViewModel(): SocialMapViewModel;
  openRegionMap(regionId?: string): Promise<boolean>;
  refreshRegionMap(regionId?: string): Promise<boolean>;
  closeMap(): void;
  selectRegionCity(slotId: string): void;
  selectRegionHold(slotId: string, isCrossRegion?: boolean): void;
  selectFriend(playerId: string): void;
  clearSelection(): void;
  clearHoldLimitHint(): void;
  clearNotice(): void;
  clearLastShareFeedback(): void;
  inviteSlot(targetSlotId?: string): Promise<InviteSlotOutcome>;
  openCountryMap(): Promise<boolean>;
  selectCountryRegion(regionId: string | null): void;
  returnToRegionMap(): void;
  refreshFriends(): Promise<boolean>;
  sendFriendRequest(targetPlayerId: string): Promise<SendFriendRequestOutcome>;
  respondFriendRequest(
    requesterPlayerId: string,
    accept: boolean,
    mailId?: string,
  ): Promise<RespondFriendRequestOutcome>;
  loadFriendCityPreview(
    cityId: string,
    mode: 'full' | 'history',
    knownSyncSeq?: number,
  ): Promise<FriendCityPreviewState>;
  getCachedFriendCityPreview(cityId: string, syncSeq: number): FriendCityMedia | null;
  openVisit(
    cityId: string,
    mode: VisitMode,
    returnTarget?: VisitReturnTarget,
  ): Promise<OpenVisitOutcome>;
  switchVisitToFull(): Promise<OpenVisitOutcome>;
  toggleVisitProfilePopover(open?: boolean): void;
  closeVisit(): void;
  reset(): void;
  dispose(): void;
}

/**
 * 格式化邀请留位剩余时间（对齐设计第 2 节）：
 * - `>= 24 小时` 向上取整显示 `剩 N 天`；
 * - `< 24 小时` 向上取整显示 `剩 N 小时`（最少 `剩 1 小时`）。
 */
export function formatInviteRemainingTime(expiresAt: number, nowMs: number): string {
  const remMs = Math.max(0, expiresAt - nowMs);
  if (remMs >= DAY_MS) {
    return `剩 ${String(Math.ceil(remMs / DAY_MS))} 天`;
  }
  return `剩 ${String(Math.max(1, Math.ceil(remMs / HOUR_MS)))} 小时`;
}

/** 格式化好友申请被拒 7 天冷却期按钮文案（最少 1 天）：`加好友 ⏱ N 天`。 */
export function formatFriendCooldownLabel(days: number): string {
  return `加好友 ⏱ ${String(Math.max(1, Math.ceil(days)))} 天`;
}
