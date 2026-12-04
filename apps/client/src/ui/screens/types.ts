import type { Container } from 'pixi.js';
import type { PrivacyDocumentKind } from '../../game/start-flow';

/** 界面排布所需的视口与安全区尺寸（逻辑像素），与 platform/types 解耦。 */
export interface UiLayoutMetrics {
  readonly width: number;
  readonly height: number;
  readonly top: number;
  readonly bottom: number;
  readonly capsuleRight: number;
  readonly capsuleTop: number;
  readonly capsuleBottom: number;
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
}

/** 单个全屏视图句柄，切换页面时必须调用 destroy 释放纹理与监听。 */
export interface ScreenView {
  readonly view: Container;
  destroy(): void;
}
