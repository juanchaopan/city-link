import { createStartFlow, type StartFlowController } from './game/start-flow';
import { createGameClient } from './net/game-client';
import type { Platform } from './platform/types';
import { createStage } from './render/stage';
import { createRootView } from './ui/root-view';
import type { StartFlowUiActions, UiLayoutMetrics } from './ui/screens/types';
import { tokens } from './ui/tokens';

function createUiActions(controller: StartFlowController, platform: Platform): StartFlowUiActions {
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
    onConfirmSlot: () => {
      controller.confirmSlot();
    },
    onRetryTerrain: fire(() => controller.retryTerrain()),
    onReturnToEndedCity: () => {
      controller.returnToEndedCity();
    },
    onRequestNameInput: (currentText, maxLength) => {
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
    },
    onRollRandomName: () => {
      controller.rollRandomName();
    },
    onBackToPreview: () => {
      controller.backToPreview();
    },
    onSubmitName: fire(() => controller.submitName()),
    onTakeoverHere: fire(() => controller.takeoverHere()),
    onStartNewCity: fire(() => controller.startNewCity()),
  };
}

/** 组装各层并启动。网页版和微信版共用这里，只是传入的 platform 不同。 */
export async function startApp(platform: Platform): Promise<void> {
  const app = await createStage(platform, tokens.color.navy);
  const { width, height } = platform.viewport();
  const insets = platform.safeInsets();
  const metrics: UiLayoutMetrics = { width, height, ...insets };

  const client = createGameClient({
    callGame: platform.callGame,
    downloadTerrain: platform.downloadTerrain,
  });
  const controller = createStartFlow({
    client,
    storage: platform.storage,
    now: () => platform.now(),
    monotonicNow: () => platform.monotonicNow(),
  });

  const rootView = createRootView(metrics, controller.store, createUiActions(controller, platform));
  app.stage.addChild(rootView.view);

  platform.onLifecycle({
    onHide: () => {
      controller.handleHide();
    },
    onShow: () => {
      void controller.handleShow();
    },
  });
  platform.onNeedPrivacyAuthorization((resolve) => {
    controller.handleNeedPrivacyAuthorization(resolve);
  });

  let elapsedMs = 0;
  app.ticker.add((ticker) => {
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
