import type { Container } from 'pixi.js';
import type { BorderController } from '../../game/border-controller';
import type { BuildController, BuildSyncSink } from '../../game/build-controller';
import type { CitySimSession } from '../../game/city-sim-bridge';
import type { ClientSettingsStore } from '../../game/client-settings';
import type { EconomyController } from '../../game/economy-controller';
import type { LevelController } from '../../game/level-controller';
import type { MailController } from '../../game/mail-controller';
import type { MyCityController } from '../../game/my-city-controller';
import type { NotifySubscribeController } from '../../game/notify-subscribe';
import type { OfflineReturnController } from '../../game/offline-return-controller';
import type { OnboardingController } from '../../game/onboarding-controller';
import type { RewardedAdController } from '../../game/rewarded-ad-controller';
import type { SocialMapController } from '../../game/social-map-controller';
import type { PrivacyDocumentKind } from '../../game/start-flow';

/** 自定义弹窗软键盘输入请求结构（与 platform/types 解耦）。 */
export interface CustomTextInputRequest {
  readonly value: string;
  readonly maxLength: number;
  readonly placeholder?: string;
  readonly onInput: (text: string) => void;
  readonly onConfirm: (text: string) => void;
}

/** 滚轮缩放输入结构（与 platform/types 的 WheelZoomEvent 结构兼容，避免 ui 反向依赖 platform）。 */
export interface WheelZoomInput {
  readonly x: number;
  readonly y: number;
  readonly deltaY: number;
}

/** 界面排布所需的视口与安全区尺寸（逻辑像素），与 platform/types 解耦。 */
export interface UiLayoutMetrics {
  readonly width: number;
  readonly height: number;
  readonly top: number;
  readonly bottom: number;
  readonly capsuleRight: number;
  readonly capsuleTop: number;
  readonly capsuleBottom: number;
  readonly safeAreaTop?: number;
}

/** 由 app.ts 注入到界面的交互回调表，ui 层不直接访问 net 与 platform。 */
export interface StartFlowUiActions {
  readonly onRetry: () => void;
  readonly onReopenPrivacy: () => void;
  readonly onAgreePrivacy: () => void;
  readonly onDeclinePrivacy: () => void;
  readonly onOpenDocument: (doc: PrivacyDocumentKind) => void;
  readonly onCloseDocument: () => void;
  readonly onSelectOffer: (slotId: string) => void;
  readonly onRerollSlot?: () => void;
  readonly onConfirmSlot: () => void;
  readonly onRetryTerrain: () => void;
  readonly onReturnToEndedCity: () => void;
  readonly onRequestNameInput: (currentText: string, maxLength: number) => void;
  readonly onRollRandomName: () => void;
  readonly onBackToPreview: () => void;
  readonly onSubmitName: () => void;
  readonly onTakeoverHere: () => void;
  readonly onStartNewCity: () => void;
  readonly onDismissUpdate: () => void;
  readonly onRestartUpdate: () => void;
  readonly onRequestNeighbors?: () => void;
  readonly getBuildSyncSink?: () => BuildSyncSink | undefined;
  readonly getSimSession?: () => CitySimSession | undefined;
  readonly getEconomyController?: () => EconomyController | undefined;
  readonly getLevelController?: () => LevelController | undefined;
  readonly getMailController?: () => MailController | undefined;
  readonly getBorderController?: () => BorderController | undefined;
  readonly getNotifySubscribeController?: () => NotifySubscribeController | undefined;
  readonly getRewardedAdController?: () => RewardedAdController | undefined;
  readonly getOfflineReturnController?: () => OfflineReturnController | undefined;
  readonly getOnboardingController?: () => OnboardingController | undefined;
  readonly getMyCityController?: () => MyCityController | undefined;
  readonly getSocialMapController?: () => SocialMapController | undefined;
  readonly getClientSettingsStore?: () => ClientSettingsStore | undefined;
  readonly onDismissInviteNotice?: () => void;
  readonly onDismissReplacedTakenNotice?: () => void;
  readonly onRequestCustomTextInput?: (request: CustomTextInputRequest) => void;
  readonly onDismissTextInput?: () => void;
  readonly onOfflineCardGateChange?: (patch: {
    readonly hasBlockingUiOverlay?: boolean;
    readonly isDrawingOnMap?: boolean;
  }) => void;
  readonly onSpeedUpRequest?: (constructionId: number) => void;
  readonly simSession?: CitySimSession;
  readonly economyController?: EconomyController;
  readonly levelController?: LevelController;
  readonly mailController?: MailController;
  readonly borderController?: BorderController;
  readonly notifySubscribeController?: NotifySubscribeController;
  readonly adController?: RewardedAdController;
  readonly offlineReturnController?: OfflineReturnController;
  readonly onboardingController?: OnboardingController;
  readonly myCityController?: MyCityController;
  readonly socialMapController?: SocialMapController;
  readonly clientSettingsStore?: ClientSettingsStore;
  readonly buildController?: BuildController;
  readonly frozenSim?: boolean;
  readonly now?: () => number;
}

/** 单个全屏视图句柄，切换页面时必须调用 destroy 释放纹理与监听。 */
export interface ScreenView {
  readonly view: Container;
  tickFrame?(deltaMs: number): void;
  handleWheelZoom?(event: WheelZoomInput): void;
  handlePointerCancel?(pointerId: number | null): void;
  destroy(): void;
}
