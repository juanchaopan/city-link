import {
  type ClientSettingsStore,
  createClientSettingsStore,
  type GraphicsQuality,
} from './game/client-settings';
import { createStartFlow, type StartFlowController } from './game/start-flow';
import { createGameClient } from './net/game-client';
import type { Platform } from './platform/types';
import { createStage } from './render/stage';
import { createRootView } from './ui/root-view';
import type { StartFlowUiActions, UiLayoutMetrics } from './ui/screens/types';
import { tokens } from './ui/tokens';

function requestCityNameInput(
  controller: StartFlowController,
  platform: Platform,
): StartFlowUiActions['onRequestNameInput'] {
  return (currentText, maxLength) => {
    const apply = (text: string) => {
      controller.setInputText(text);
    };
    platform.requestTextInput({
      value: currentText,
      maxLength,
      placeholder: '输入城市名（最多12字）',
      onInput: apply,
      onConfirm: apply,
    });
  };
}

function createControllerGetters(
  controller: StartFlowController,
  platform: Platform,
  settingsStore?: ClientSettingsStore,
) {
  return {
    onRequestCustomTextInput: (request: Parameters<Platform['requestTextInput']>[0]) => {
      platform.requestTextInput(request);
    },
    onDismissTextInput: () => {
      platform.dismissTextInput();
    },
    getBuildSyncSink: () => controller.getSyncController() ?? undefined,
    getSimSession: () => controller.getCitySimSession() ?? undefined,
    getEconomyController: () => controller.getEconomyController() ?? undefined,
    getLevelController: () => controller.getLevelController() ?? undefined,
    getMailController: () => controller.getMailController() ?? undefined,
    getBorderController: () => controller.getBorderController() ?? undefined,
    getNotifySubscribeController: () => controller.getNotifySubscribeController(),
    getRewardedAdController: () => controller.getRewardedAdController(),
    getOfflineReturnController: () => controller.getOfflineReturnController() ?? undefined,
    getOnboardingController: () => controller.getOnboardingController() ?? undefined,
    getMyCityController: () => controller.getMyCityController(),
    getSocialMapController: () => controller.getSocialMapController(),
    getClientSettingsStore: () => settingsStore,
    onDismissInviteNotice: () => {
      controller.dismissInviteNotice();
    },
    onDismissReplacedTakenNotice: () => {
      controller.dismissReplacedTakenNotice();
    },
    onOfflineCardGateChange: (patch: {
      readonly hasBlockingUiOverlay?: boolean;
      readonly isDrawingOnMap?: boolean;
    }) => {
      controller.setUiOfflineCardGate(patch);
    },
  };
}

/** 将状态机控制方法与平台输入能力适配为 ui 层动作回调表。 */
export function createUiActions(
  controller: StartFlowController,
  platform: Platform,
  settingsStore?: ClientSettingsStore,
): StartFlowUiActions {
  const fire = (task: () => Promise<void>) => () => {
    void task();
  };

  return {
    onRetry: fire(() => controller.retry()),
    onReopenPrivacy: () => {
      controller.reopen();
    },
    onAgreePrivacy: fire(() => controller.agree()),
    onDeclinePrivacy: () => {
      controller.decline();
    },
    onOpenDocument: (doc) => {
      controller.openDocument(doc);
    },
    onCloseDocument: () => {
      controller.closeDocument();
    },
    onSelectOffer: (slotId) => {
      void controller.selectOffer(slotId);
    },
    onRerollSlot: fire(() => controller.rerollSlot()),
    onConfirmSlot: () => {
      controller.confirmSlot();
    },
    onRetryTerrain: fire(() => controller.retryTerrain()),
    onReturnToEndedCity: () => {
      controller.returnToEndedCity();
    },
    onRequestNameInput: requestCityNameInput(controller, platform),
    onRollRandomName: () => {
      controller.rollRandomName();
    },
    onBackToPreview: () => {
      controller.backToPreview();
    },
    onSubmitName: fire(() => controller.submitName()),
    onTakeoverHere: fire(() => controller.takeoverHere()),
    onStartNewCity: fire(() => controller.startNewCity()),
    onDismissUpdate: () => {
      controller.dismissUpdateOverlay();
    },
    onRestartUpdate: () => {
      controller.applyAppUpdate();
    },
    onRequestNeighbors: fire(() => controller.requestNeighbors()),
    ...createControllerGetters(controller, platform, settingsStore),
    now: () => platform.now(),
  };
}

/** 绑定平台前后台生命周期、隐私授权曝光衔接与离页自动收起软键盘。 */
export function bindPlatformEvents(
  controller: StartFlowController,
  platform: Platform,
): () => void {
  let prevState = controller.store.get();
  const unsubStore = controller.store.subscribe((next) => {
    const wasNamingEditable = prevState.screen === 'naming' && !prevState.submitting;
    const isNamingEditable = next.screen === 'naming' && !next.submitting;
    if (wasNamingEditable && !isNamingEditable) {
      platform.dismissTextInput();
    }
    prevState = next;
  });

  const unsubLifecycle = platform.onLifecycle({
    onHide: () => {
      controller.handleHide();
    },
    onShow: () => {
      void controller.handleShow();
    },
  });

  const unsubPrivacy = platform.onNeedPrivacyAuthorization((request) => {
    controller.handleNeedPrivacyAuthorization({
      notifyExposed: () => {
        if (controller.store.get().screen === 'privacy') {
          request.notifyExposed();
        }
      },
      resolve: (agreed) => {
        request.resolve(agreed);
      },
    });
  });

  const unsubUpdate = platform.onAppUpdateReady(() => {
    controller.handleAppUpdateReady();
  });

  const unsubNetwork = platform.onNetworkOnline(() => {
    void controller.handleNetworkOnline();
  });

  return () => {
    unsubStore();
    unsubLifecycle();
    unsubPrivacy();
    unsubUpdate();
    unsubNetwork();
  };
}

function applyGraphicsQualityToApp(
  app: Awaited<ReturnType<typeof createStage>>,
  viewport: { readonly width: number; readonly height: number; readonly resolution: number },
  quality: GraphicsQuality,
): void {
  app.ticker.maxFPS = quality === 'smooth' ? 30 : 60;
  const targetResolution =
    quality === 'smooth'
      ? Math.max(1, Number((viewport.resolution * 0.75).toFixed(2)))
      : viewport.resolution;
  if (app.renderer.resolution !== targetResolution) {
    app.renderer.resize(viewport.width, viewport.height, targetResolution);
  }
}

function createAppController(platform: Platform): StartFlowController {
  const client = createGameClient({
    callGame: platform.callGame,
    downloadTerrain: platform.downloadTerrain,
    downloadTempFile: platform.downloadTempFile,
    evictTerrainCache: platform.evictTerrainCache,
  });
  return createStartFlow({
    client,
    storage: platform.storage,
    binaryStorage: platform,
    cloudStorage: platform,
    adPort: platform,
    requestSubscribeMessage: (templates) => platform.requestSubscribeMessage(templates),
    getLaunchInviteCode: () => platform.getLaunchInviteCode(),
    onReceiveInviteCode: (listener) => platform.onReceiveInviteCode(listener),
    shareInviteCard: (options) => platform.shareInviteCard(options),
    getAppEnvVersion: () => platform.getAppEnvVersion(),
    reportAnalyticsEvent: (eventName, data) => {
      platform.reportAnalyticsEvent(eventName, data);
    },
    applyAppUpdate: () => {
      platform.applyAppUpdate();
    },
    now: () => platform.now(),
    monotonicNow: () => platform.monotonicNow(),
  });
}

/** 组装各层并启动。网页版和微信版共用这里，只是传入的 platform 不同。 */
export async function startApp(platform: Platform): Promise<void> {
  const app = await createStage(platform, tokens.color.navy);
  const viewport = platform.viewport();
  const { width, height } = viewport;
  const insets = platform.safeInsets();
  const metrics: UiLayoutMetrics = { width, height, ...insets };

  const settingsStore = createClientSettingsStore(platform.storage);
  applyGraphicsQualityToApp(app, viewport, settingsStore.get().graphicsQuality);
  settingsStore.store.subscribe((next) => {
    applyGraphicsQualityToApp(app, viewport, next.graphicsQuality);
  });

  const controller = createAppController(platform);

  const rootView = createRootView(
    metrics,
    controller.store,
    createUiActions(controller, platform, settingsStore),
  );
  app.stage.addChild(rootView.view);

  bindPlatformEvents(controller, platform);
  platform.onWheelZoom((event) => {
    rootView.handleWheelZoom(event);
  });
  platform.onPointerCancel((pointerId) => {
    rootView.handlePointerCancel(pointerId);
  });

  let elapsedMs = 0;
  app.ticker.add((ticker) => {
    controller.tick(platform.now());
    rootView.tickFrame(ticker.deltaMS);
    elapsedMs += ticker.deltaMS;
    if (elapsedMs >= 1_000) {
      elapsedMs %= 1_000;
      controller.refreshCountdown();
    }
  });

  await controller.start();
  await new Promise<void>((resolve) => {
    app.ticker.addOnce(() => {
      resolve();
    });
  });
}
