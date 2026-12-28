import { MAX_CITY_NAME_CODE_UNITS } from '@city-link/protocol';
import type { ICanvas } from 'pixi.js';
import type {
  KeyValueStorage,
  LifecycleListener,
  Platform,
  PrivacyAuthorizationRequest,
  SafeInsets,
  TerrainCacheEvictor,
  TerrainDownloader,
  TextInputRequest,
} from '../types';
import {
  createWxBinaryStorage,
  createWxCloudFiles,
  createWxRewardedVideoAd,
  createWxSubscribeMessage,
  createWxUpdateManager,
  ensureWxDirectory,
  sanitizeWxFileKey,
  tryReadWxBinaryFile,
  tryUnlinkWxFile,
  writeWxFileAtomically,
} from './adapter';
import { screenCanvas, windowInfo } from './env';
import { connectTouches } from './touches';

declare const __CLOUD_ENV__: string;

const CLOUD_FUNCTION = 'game';

interface WxPrivacyResolvePayload {
  event: 'agree' | 'disagree' | 'exposureAuthorization';
}

type WxPrivacyListener = (
  resolve: (payload: WxPrivacyResolvePayload) => void,
  eventInfo?: unknown,
) => void;

// 顶部同时避开刘海与右上角胶囊（实测 menuButton.top < safeArea.top < menuButton.bottom），底部避开 Home 指示条。
function safeInsets(): SafeInsets {
  const { safeArea, windowWidth, windowHeight } = windowInfo;
  const menuButton = wx.getMenuButtonBoundingClientRect();
  return {
    top: Math.max(safeArea.top, menuButton.bottom),
    bottom: Math.max(0, windowHeight - safeArea.bottom),
    capsuleRight: Math.max(0, windowWidth - menuButton.left),
    capsuleTop: menuButton.top,
    capsuleBottom: menuButton.bottom,
    safeAreaTop: safeArea.top,
  };
}

/** 轻量键值存储，仅用于隐私版本与本地存档摘要。 */
function createWxStorage(): KeyValueStorage {
  return {
    get(key) {
      try {
        const value: unknown = wx.getStorageSync(key);
        return typeof value === 'string' && value.length > 0 ? value : null;
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        wx.setStorageSync(key, value);
      } catch {
        // 存储不可用或达到上限时静默降级，不中断主流程。
      }
    },
    remove(key) {
      try {
        wx.removeStorageSync(key);
      } catch {
        // 忽略清理异常。
      }
    },
  };
}

function hasGzipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** 微信地形下载与本地文件缓存：存入 USER_DATA_PATH/terrain/，避免占用 wx.getStorage 10 MB 配额。 */
function createWxTerrainCache(fs: WechatMinigame.FileSystemManager): {
  downloadTerrain: TerrainDownloader;
  evictTerrainCache: TerrainCacheEvictor;
} {
  const terrainDir = `${wx.env.USER_DATA_PATH}/terrain`;
  const resolveCachePath = (cacheKey: string) =>
    `${terrainDir}/${sanitizeWxFileKey(cacheKey)}.bin.gz`;

  return {
    downloadTerrain: async (fileId, cacheKey) => {
      const cachePath = resolveCachePath(cacheKey);
      const cached = tryReadWxBinaryFile(fs, cachePath);
      if (cached) return cached;

      const downloaded = await wx.cloud.downloadFile({ fileID: fileId });
      if (downloaded.statusCode !== 200) {
        throw new Error(`微信下载地形失败（状态码 ${String(downloaded.statusCode)}）：${fileId}`);
      }
      const raw = fs.readFileSync(downloaded.tempFilePath);
      if (!(raw instanceof ArrayBuffer)) {
        throw new Error(`微信读取地形临时文件失败：${fileId}`);
      }
      const bytes = new Uint8Array(raw);
      if (!hasGzipMagic(bytes)) {
        throw new Error(`微信下载地形文件格式无效：${fileId}`);
      }

      ensureWxDirectory(fs, terrainDir);
      writeWxFileAtomically(fs, cachePath, raw);
      return bytes;
    },
    evictTerrainCache(cacheKey) {
      tryUnlinkWxFile(fs, resolveCachePath(cacheKey));
    },
  };
}

function subscribeWxLifecycle(listener: LifecycleListener): () => void {
  const handleShow = () => {
    listener.onShow();
  };
  const handleHide = () => {
    listener.onHide();
  };
  wx.onShow(handleShow);
  wx.onHide(handleHide);
  return () => {
    wx.offShow(handleShow);
    wx.offHide(handleHide);
  };
}

interface MaybeWxNetworkApi {
  onNetworkStatusChange?: (cb: (res: { isConnected: boolean }) => void) => void;
  offNetworkStatusChange?: (cb: (res: { isConnected: boolean }) => void) => void;
}

function subscribeWxNetworkOnline(listener: () => void): () => void {
  const wxApi = wx as unknown as MaybeWxNetworkApi;
  if (typeof wxApi.onNetworkStatusChange !== 'function') {
    return () => undefined;
  }
  let active = true;
  const handleChange = (res: { isConnected: boolean }) => {
    if (active && res.isConnected) {
      listener();
    }
  };
  wxApi.onNetworkStatusChange(handleChange);
  return () => {
    active = false;
    wxApi.offNetworkStatusChange?.(handleChange);
  };
}

function safeHideKeyboard(): void {
  try {
    wx.hideKeyboard({
      fail: () => undefined,
    });
  } catch {
    // 键盘未展开或基础库异常时忽略。
  }
}

function showWxKeyboard(request: TextInputRequest, detach: () => void): void {
  try {
    wx.showKeyboard({
      defaultValue: request.value,
      maxLength: Math.max(request.maxLength, MAX_CITY_NAME_CODE_UNITS),
      multiple: false,
      confirmHold: false,
      confirmType: 'done',
      keyboardType: 'text',
      fail: () => {
        detach();
      },
    });
  } catch {
    detach();
  }
}

function createWxTextInput(): {
  requestTextInput: (request: TextInputRequest) => void;
  dismissTextInput: () => void;
} {
  let detachActive: (() => void) | null = null;

  const dismissTextInput = () => {
    detachActive?.();
    safeHideKeyboard();
  };

  const requestTextInput = (request: TextInputRequest) => {
    detachActive?.();
    let settled = false;

    const onInput = (res: WechatMinigame.OnKeyboardInputListenerResult) => {
      request.onInput?.(res.value);
    };

    const detach = () => {
      wx.offKeyboardInput(onInput);
      wx.offKeyboardConfirm(onConfirm);
      wx.offKeyboardComplete(onComplete);
      if (detachActive === detach) detachActive = null;
    };

    const onConfirm = (res: WechatMinigame.OnKeyboardInputListenerResult) => {
      if (settled) return;
      settled = true;
      detach();
      safeHideKeyboard();
      request.onConfirm(res.value);
    };

    const onComplete = () => {
      if (settled) return;
      settled = true;
      detach();
      request.onCancel?.();
    };

    detachActive = detach;
    wx.onKeyboardInput(onInput);
    wx.onKeyboardConfirm(onConfirm);
    wx.onKeyboardComplete(onComplete);
    showWxKeyboard(request, detach);
  };

  return { requestTextInput, dismissTextInput };
}

function subscribeWxPrivacyAuthorization(
  handler: (request: PrivacyAuthorizationRequest) => void,
): () => void {
  const wxApi = wx as unknown as {
    onNeedPrivacyAuthorization?: (listener: WxPrivacyListener) => void;
  };
  if (typeof wxApi.onNeedPrivacyAuthorization !== 'function') {
    return () => undefined;
  }

  let active = true;
  wxApi.onNeedPrivacyAuthorization((wxResolve) => {
    if (!active) return;
    let exposed = false;
    let settled = false;
    handler({
      notifyExposed() {
        if (exposed || settled) return;
        exposed = true;
        wxResolve({ event: 'exposureAuthorization' });
      },
      resolve(agreed) {
        if (settled) return;
        settled = true;
        wxResolve({ event: agreed ? 'agree' : 'disagree' });
      },
    });
  });

  return () => {
    active = false;
  };
}

export function createWxPlatform(): Platform {
  wx.cloud.init({ env: __CLOUD_ENV__ });
  const canvas = screenCanvas as unknown as ICanvas;
  const fs = wx.getFileSystemManager();
  const terrainCache = createWxTerrainCache(fs);
  const binaryStorage = createWxBinaryStorage(fs);
  const cloudFiles = createWxCloudFiles(fs);
  const updateManager = createWxUpdateManager();
  const textInput = createWxTextInput();
  const rewardedAd = createWxRewardedVideoAd();
  const pointerCancelListeners = new Set<(pointerId: number | null) => void>();

  return {
    canvas,
    viewport: () => ({
      width: windowInfo.windowWidth,
      height: windowInfo.windowHeight,
      resolution: windowInfo.pixelRatio,
    }),
    safeInsets,
    callGame: async (request) => {
      const { result } = await wx.cloud.callFunction({ name: CLOUD_FUNCTION, data: request });
      return result;
    },
    storage: createWxStorage(),
    downloadTerrain: terrainCache.downloadTerrain,
    evictTerrainCache: terrainCache.evictTerrainCache,
    uploadCloudFile: cloudFiles.uploadCloudFile,
    downloadCloudFile: cloudFiles.downloadCloudFile,
    readLocalBytes: binaryStorage.readLocalBytes,
    writeLocalBytes: binaryStorage.writeLocalBytes,
    removeLocalBytes: binaryStorage.removeLocalBytes,
    onAppUpdateReady: updateManager.onAppUpdateReady,
    applyAppUpdate: updateManager.applyAppUpdate,
    onLifecycle: subscribeWxLifecycle,
    onNetworkOnline: subscribeWxNetworkOnline,
    requestTextInput: textInput.requestTextInput,
    dismissTextInput: textInput.dismissTextInput,
    onNeedPrivacyAuthorization: subscribeWxPrivacyAuthorization,
    requestSubscribeMessage: createWxSubscribeMessage(),
    showRewardedVideoAd: rewardedAd.showRewardedVideoAd,
    isRewardedVideoAdConfigured: rewardedAd.isRewardedVideoAdConfigured,
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    connectInput: (renderer) => {
      connectTouches(renderer.events, canvas, (pointerId) => {
        for (const listener of pointerCancelListeners) {
          listener(pointerId);
        }
      });
    },
    onWheelZoom: () => () => undefined,
    onPointerCancel: (listener) => {
      pointerCancelListeners.add(listener);
      return () => {
        pointerCancelListeners.delete(listener);
      };
    },
  };
}
