import type { ICanvas } from 'pixi.js';
import type {
  KeyValueStorage,
  LifecycleListener,
  Platform,
  SafeInsets,
  TerrainDownloader,
  TextInputRequest,
} from '../types';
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

function sanitizeCacheKey(cacheKey: string): string {
  return cacheKey.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function ensureTerrainDirectory(fs: WechatMinigame.FileSystemManager, dirPath: string): void {
  try {
    fs.accessSync(dirPath);
  } catch {
    try {
      fs.mkdirSync(dirPath, true);
    } catch {
      // 并发建目录若已存在则忽略。
    }
  }
}

function tryReadBinaryFile(
  fs: WechatMinigame.FileSystemManager,
  filePath: string,
): Uint8Array | null {
  try {
    const raw = fs.readFileSync(filePath);
    if (raw instanceof ArrayBuffer) {
      return new Uint8Array(raw);
    }
    return null;
  } catch {
    return null;
  }
}

/** 微信地形下载与本地文件缓存：存入 USER_DATA_PATH/terrain/，避免占用 wx.getStorage 10 MB 配额。 */
function createWxTerrainDownloader(): TerrainDownloader {
  const fs = wx.getFileSystemManager();
  const terrainDir = `${wx.env.USER_DATA_PATH}/terrain`;

  return async (fileId, cacheKey) => {
    const cachePath = `${terrainDir}/${sanitizeCacheKey(cacheKey)}.bin.gz`;
    const cached = tryReadBinaryFile(fs, cachePath);
    if (cached) return cached;

    const downloaded = await wx.cloud.downloadFile({ fileID: fileId });
    const raw = fs.readFileSync(downloaded.tempFilePath);
    if (!(raw instanceof ArrayBuffer)) {
      throw new Error(`微信读取地形临时文件失败：${fileId}`);
    }

    ensureTerrainDirectory(fs, terrainDir);
    try {
      fs.writeFileSync(cachePath, raw);
    } catch {
      // 缓存写入失败不阻断本次解码展示。
    }
    return new Uint8Array(raw);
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

function createWxTextInput(): (request: TextInputRequest) => void {
  let detachActive: (() => void) | null = null;

  return (request) => {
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
      void wx.hideKeyboard({});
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

    void wx.showKeyboard({
      defaultValue: request.value,
      maxLength: request.maxLength,
      multiple: false,
      confirmHold: false,
      confirmType: 'done',
      keyboardType: 'text',
    });
  };
}

function subscribeWxPrivacyAuthorization(
  handler: (resolve: (agreed: boolean) => void) => void,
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
    wxResolve({ event: 'exposureAuthorization' });
    handler((agreed) => {
      wxResolve({ event: agreed ? 'agree' : 'disagree' });
    });
  });

  return () => {
    active = false;
  };
}

export function createWxPlatform(): Platform {
  wx.cloud.init({ env: __CLOUD_ENV__ });
  const canvas = screenCanvas as unknown as ICanvas;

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
    downloadTerrain: createWxTerrainDownloader(),
    onLifecycle: subscribeWxLifecycle,
    requestTextInput: createWxTextInput(),
    onNeedPrivacyAuthorization: subscribeWxPrivacyAuthorization,
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    connectInput: (renderer) => {
      connectTouches(renderer.events, canvas);
    },
  };
}
