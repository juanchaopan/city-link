import {
  type AdGrantPurpose,
  type GameRequest,
  inviteCodeSchema,
  type NotifyTemplate,
} from '@city-link/protocol';
import type { ICanvas, Renderer } from 'pixi.js';

export interface Viewport {
  width: number;
  height: number;
  resolution: number;
}

/** 屏幕左、右、底三侧边缘防误触区宽度（逻辑像素），供建造画线避让系统手势。 */
export const EDGE_GUARD_PX = 16;

/** 判断屏幕逻辑坐标是否落入左/右/底边缘防误触区。 */
export function isInEdgeGuardZone(
  x: number,
  y: number,
  viewport: Pick<Viewport, 'width' | 'height'>,
): boolean {
  return (
    x <= EDGE_GUARD_PX ||
    x >= viewport.width - EDGE_GUARD_PX ||
    y >= viewport.height - EDGE_GUARD_PX
  );
}

/** 网页端画布滚轮缩放事件（坐标已换算为画布逻辑像素）。 */
export interface WheelZoomEvent {
  x: number;
  y: number;
  deltaY: number;
}

/** 顶部与底部安全区及微信右上角胶囊区域（逻辑像素）。 */
export interface SafeInsets {
  top: number;
  bottom: number;
  capsuleRight: number;
  capsuleTop: number;
  capsuleBottom: number;
  safeAreaTop?: number;
}

export type CallGame = (request: GameRequest) => Promise<unknown>;

/** 轻量键值存储接口：仅存隐私版本与本地存档摘要，严禁存大块地形二进制。 */
export interface KeyValueStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** 按云存储文件标识与缓存键下载压缩地形二进制。 */
export type TerrainDownloader = (fileId: string, cacheKey: string) => Promise<Uint8Array>;

/** 按缓存键清除已损坏或失效的本地地形缓存。 */
export type TerrainCacheEvictor = (cacheKey: string) => void;

/** 上传云存储二进制文件（如完整城市存档），返回云存储 fileID 或路径。 */
export type CloudFileUploader = (cloudPath: string, bytes: Uint8Array) => Promise<string>;

/** 下载云存储二进制文件（支持 fileID 或云存储路径）。 */
export type CloudFileDownloader = (fileIdOrPath: string) => Promise<Uint8Array>;

/** 下载临时下载链接（https://）或云存储路径的二进制文件（用于参观快照等）。 */
export type TempFileDownloader = (urlOrFileId: string) => Promise<Uint8Array>;

/** 邀请分享卡片参数（仅含公开文案与短码，严禁携带微信头像或昵称）。 */
export interface InviteShareOptions {
  readonly code: string;
  readonly title: string;
  readonly imageUrl?: string;
}

/** 邀请分享卡片调用结果。 */
export interface InviteShareResult {
  readonly shared: boolean;
  readonly query: string;
}

/** 校验并提取合法邀请短码（6–32 位 `[A-Za-z0-9_-]`），非法值统一返回 `null`。 */
export function parseInviteCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parsed = inviteCodeSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : null;
}

/** 本地二进制存储接口（供 A/B 双份存档写入与回退读取使用）。 */
export interface BinaryStorage {
  readLocalBytes: (key: string) => Uint8Array | null;
  writeLocalBytes: (key: string, bytes: Uint8Array) => void;
  removeLocalBytes: (key: string) => void;
}

/** 前后台切换监听。 */
export interface LifecycleListener {
  onShow: () => void;
  onHide: () => void;
}

/** 平台文本输入请求（网页用浮层输入框，微信用原生软键盘）。 */
export interface TextInputRequest {
  value: string;
  maxLength: number;
  placeholder?: string;
  onInput?: (text: string) => void;
  onConfirm: (text: string) => void;
  onCancel?: () => void;
}

/** 微信隐私授权事件句柄：仅在实际展示 L2 隐私指引页面后触发曝光上报。 */
export interface PrivacyAuthorizationRequest {
  notifyExposed(): void;
  resolve(agreed: boolean): void;
}

/** 激励视频播放参数（含服务端回调透传用的 adGrantId 与 playerId）。 */
export interface RewardedVideoAdOptions {
  adGrantId: string;
  playerId: string;
  purpose: AdGrantPurpose;
}

/** 激励视频不可用原因。 */
export type RewardedVideoAdUnavailableReason =
  'no_unit_id' | 'sdk_too_old' | 'load_failed' | 'show_failed';

/** 激励视频单次播放结果。 */
export type RewardedVideoAdOutcome =
  | { status: 'completed' }
  | { status: 'dismissed' }
  | { status: 'unavailable'; reason: RewardedVideoAdUnavailableReason };

/** 小游戏或网页运行版本类型（供 REQ-028 首笔税时长上报使用）。 */
export type AppEnvVersion = 'develop' | 'trial' | 'release' | 'web';

/** 自定义分析事件载荷（仅限匿名基础标量，严禁携带 openid、playerId、城名或昵称）。 */
export type AnalyticsEventData = Readonly<Record<string, string | number | boolean>>;

/** 网页端内存队列记录的分析事件条目（供单测与本地调试读取）。 */
export interface AnalyticsEventRecord {
  readonly eventName: string;
  readonly data: AnalyticsEventData;
  readonly timestamp: number;
}

/** 微信和网页各实现一份，上层只依赖这个接口。 */
export interface Platform extends BinaryStorage {
  readonly canvas: ICanvas;
  viewport(): Viewport;
  safeInsets(): SafeInsets;
  callGame: CallGame;
  storage: KeyValueStorage;
  downloadTerrain: TerrainDownloader;
  evictTerrainCache: TerrainCacheEvictor;
  uploadCloudFile: CloudFileUploader;
  downloadCloudFile: CloudFileDownloader;
  downloadTempFile: TempFileDownloader;
  getLaunchInviteCode(): string | null;
  onReceiveInviteCode(listener: (code: string) => void): () => void;
  shareInviteCard(options: InviteShareOptions): Promise<InviteShareResult>;
  onAppUpdateReady(listener: () => void): () => void;
  applyAppUpdate(): void;
  onLifecycle(listener: LifecycleListener): () => void;
  onNetworkOnline(listener: () => void): () => void;
  requestTextInput(request: TextInputRequest): void;
  dismissTextInput(): void;
  onNeedPrivacyAuthorization(handler: (request: PrivacyAuthorizationRequest) => void): () => void;
  requestSubscribeMessage(templates: readonly NotifyTemplate[]): Promise<NotifyTemplate[]>;
  showRewardedVideoAd(options: RewardedVideoAdOptions): Promise<RewardedVideoAdOutcome>;
  isRewardedVideoAdConfigured(): boolean;
  getAppEnvVersion(): AppEnvVersion;
  reportAnalyticsEvent(eventName: string, data: AnalyticsEventData): void;
  now(): number;
  monotonicNow(): number;
  connectInput(renderer: Renderer): void;
  onWheelZoom(listener: (event: WheelZoomEvent) => void): () => void;
  onPointerCancel(listener: (pointerId: number | null) => void): () => void;
}
