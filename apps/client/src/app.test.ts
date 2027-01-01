import type { ICanvas } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { bindPlatformEvents, createUiActions } from './app';
import {
  buildNamingState,
  makeLoadingState,
  type PrivacyAuthorizationHandle,
  type PrivacyAuthorizationInput,
  type StartFlowController,
  type StartFlowState,
} from './game/start-flow';
import { createStore } from './game/store';
import type { Platform, PrivacyAuthorizationRequest } from './platform/types';

function makeFakePlatform(): {
  platform: Platform;
  dismissTextInput: ReturnType<typeof vi.fn>;
  triggerPrivacy: (req: PrivacyAuthorizationRequest) => void;
  triggerAppUpdateReady: () => void;
  triggerNetworkOnline: () => void;
} {
  const dismissTextInput = vi.fn();
  let privacyHandler: ((req: PrivacyAuthorizationRequest) => void) | null = null;
  let updateHandler: (() => void) | null = null;
  let networkHandler: (() => void) | null = null;
  const platform: Platform = {
    canvas: {} as ICanvas,
    viewport: () => ({ width: 375, height: 667, resolution: 2 }),
    safeInsets: () => ({ top: 0, bottom: 0, capsuleRight: 0, capsuleTop: 0, capsuleBottom: 0 }),
    callGame: vi.fn(),
    storage: { get: () => null, set: () => undefined, remove: () => undefined },
    downloadTerrain: vi.fn(),
    evictTerrainCache: vi.fn(),
    uploadCloudFile: vi.fn(),
    downloadCloudFile: vi.fn(),
    downloadTempFile: vi.fn(),
    getLaunchInviteCode: () => null,
    onReceiveInviteCode: () => () => undefined,
    shareInviteCard: vi.fn<Platform['shareInviteCard']>((opt) =>
      Promise.resolve({ shared: true, query: `invite=${opt.code}` }),
    ),
    readLocalBytes: () => null,
    writeLocalBytes: vi.fn(),
    removeLocalBytes: vi.fn(),
    onAppUpdateReady: (listener) => {
      updateHandler = listener;
      return () => {
        updateHandler = null;
      };
    },
    applyAppUpdate: vi.fn(),
    onLifecycle: () => () => undefined,
    onNetworkOnline: (listener) => {
      networkHandler = listener;
      return () => {
        networkHandler = null;
      };
    },
    requestTextInput: vi.fn(),
    dismissTextInput,
    onNeedPrivacyAuthorization: (handler) => {
      privacyHandler = handler;
      return () => {
        privacyHandler = null;
      };
    },
    requestSubscribeMessage: vi.fn(() => Promise.resolve([])),
    showRewardedVideoAd: vi.fn(() => Promise.resolve({ status: 'completed' as const })),
    isRewardedVideoAdConfigured: () => true,
    getAppEnvVersion: () => 'web',
    reportAnalyticsEvent: vi.fn(),
    now: () => 0,
    monotonicNow: () => 0,
    connectInput: () => undefined,
    onWheelZoom: () => () => undefined,
    onPointerCancel: () => () => undefined,
  };
  return {
    platform,
    dismissTextInput,
    triggerPrivacy: (req) => {
      privacyHandler?.(req);
    },
    triggerAppUpdateReady: () => {
      updateHandler?.();
    },
    triggerNetworkOnline: () => {
      networkHandler?.();
    },
  };
}

describe('app.ts 平台事件绑定', () => {
  it('切离 naming 页或进入 naming.submitting 时自动调用 platform.dismissTextInput', () => {
    const store = createStore<StartFlowState>(makeLoadingState('connecting', 0, '连接中'));
    const controller = {
      store,
      handleHide: vi.fn(),
      handleShow: vi.fn(() => Promise.resolve()),
      handleNeedPrivacyAuthorization: vi.fn(),
      handleAppUpdateReady: vi.fn(),
    } as unknown as StartFlowController;

    const { platform, dismissTextInput } = makeFakePlatform();
    const unbind = bindPlatformEvents(controller, platform);

    // 进入 naming 页不触发关闭。
    const namingIdle = buildNamingState({
      slotId: 's1',
      regionName: '青川地区',
      countryName: '华夏联邦',
      inputText: '青川市',
    });
    store.set(namingIdle);
    expect(dismissTextInput).not.toHaveBeenCalled();

    // 提交中自动收起输入浮层/软键盘。
    store.set({ ...namingIdle, submitting: true, canSubmit: false });
    expect(dismissTextInput).toHaveBeenCalledTimes(1);

    // 提交失败回到可编辑态，再切离 naming 页同样自动关闭。
    store.set(namingIdle);
    expect(dismissTextInput).toHaveBeenCalledTimes(1);
    store.set(makeLoadingState('connecting', 50, '返回'));
    expect(dismissTextInput).toHaveBeenCalledTimes(2);

    unbind();
  });

  it('仅当当前确实处于 privacy 界面时才触发平台 notifyExposed', () => {
    const store = createStore<StartFlowState>(makeLoadingState('connecting', 0, '连接中'));
    let capturedHandle: PrivacyAuthorizationHandle | null = null;
    const controller = {
      store,
      handleHide: vi.fn(),
      handleShow: vi.fn(() => Promise.resolve()),
      handleNeedPrivacyAuthorization: vi.fn((input: PrivacyAuthorizationInput) => {
        capturedHandle = typeof input === 'function' ? { resolve: input } : input;
      }),
      handleAppUpdateReady: vi.fn(),
    } as unknown as StartFlowController;

    const { platform, triggerPrivacy } = makeFakePlatform();
    const unbind = bindPlatformEvents(controller, platform);

    const notifyExposed = vi.fn();
    const resolve = vi.fn();
    triggerPrivacy({ notifyExposed, resolve });

    const handle = capturedHandle as PrivacyAuthorizationHandle | null;
    expect(handle).not.toBeNull();
    // 仍处于 loading 页时调用 notifyExposed 不会误报曝光。
    handle?.notifyExposed?.();
    expect(notifyExposed).not.toHaveBeenCalled();

    // 切到 privacy 页后再调用才真正上报曝光。
    store.set({
      screen: 'privacy',
      requiredVersion: 1,
      submitting: false,
      errorText: null,
      activeDocument: null,
    });
    handle?.notifyExposed?.();
    expect(notifyExposed).toHaveBeenCalledTimes(1);

    handle?.resolve(true);
    expect(resolve).toHaveBeenCalledWith(true);
    unbind();
  });

  it('onAppUpdateReady 触发后通知状态机弹出 N2 兼容更新提示，解绑后不再转发', () => {
    const store = createStore<StartFlowState>(makeLoadingState('connecting', 0, '连接中'));
    const handleAppUpdateReady = vi.fn();
    const controller = {
      store,
      handleHide: vi.fn(),
      handleShow: vi.fn(() => Promise.resolve()),
      handleNeedPrivacyAuthorization: vi.fn(),
      handleAppUpdateReady,
    } as unknown as StartFlowController;

    const { platform, triggerAppUpdateReady } = makeFakePlatform();
    const unbind = bindPlatformEvents(controller, platform);
    triggerAppUpdateReady();
    expect(handleAppUpdateReady).toHaveBeenCalledTimes(1);

    unbind();
    triggerAppUpdateReady();
    expect(handleAppUpdateReady).toHaveBeenCalledTimes(1);
  });

  it('onNetworkOnline 触发后通知状态机执行网络恢复重连，解绑后不再转发', () => {
    const store = createStore<StartFlowState>(makeLoadingState('connecting', 0, '连接中'));
    const handleNetworkOnline = vi.fn(() => Promise.resolve());
    const controller = {
      store,
      handleHide: vi.fn(),
      handleShow: vi.fn(() => Promise.resolve()),
      handleNetworkOnline,
      handleNeedPrivacyAuthorization: vi.fn(),
      handleAppUpdateReady: vi.fn(),
    } as unknown as StartFlowController;

    const { platform, triggerNetworkOnline } = makeFakePlatform();
    const unbind = bindPlatformEvents(controller, platform);
    triggerNetworkOnline();
    expect(handleNetworkOnline).toHaveBeenCalledTimes(1);

    unbind();
    triggerNetworkOnline();
    expect(handleNetworkOnline).toHaveBeenCalledTimes(1);
  });

  it('createUiActions 将 N2 与邻居请求回调正确连接到 controller 对应方法', () => {
    const dismissUpdateOverlay = vi.fn();
    const applyAppUpdate = vi.fn();
    const requestNeighbors = vi.fn(() => Promise.resolve());
    const controller = {
      dismissUpdateOverlay,
      applyAppUpdate,
      requestNeighbors,
    } as unknown as StartFlowController;

    const { platform } = makeFakePlatform();
    const actions = createUiActions(controller, platform);

    actions.onDismissUpdate();
    expect(dismissUpdateOverlay).toHaveBeenCalledTimes(1);

    actions.onRestartUpdate();
    expect(applyAppUpdate).toHaveBeenCalledTimes(1);

    actions.onRequestNeighbors?.();
    expect(requestNeighbors).toHaveBeenCalledTimes(1);
    expect(actions.now?.()).toBe(0);
  });
});
