import type { NotifyTemplate } from '@city-link/protocol';
import type {
  BinaryStorage,
  CallGame,
  CloudFileDownloader,
  CloudFileUploader,
  KeyValueStorage,
  LifecycleListener,
  Platform,
  RewardedVideoAdOptions,
  RewardedVideoAdOutcome,
  RewardedVideoAdUnavailableReason,
  SafeInsets,
  TerrainCacheEvictor,
  TerrainDownloader,
  TextInputRequest,
  WheelZoomEvent,
} from '../types';

/** 网页端按文件标识读取压缩地形字节的适配函数（通常接内存后端）。 */
export type ReadTerrainFile = (fileId: string) => Promise<Uint8Array | null>;

/** 网页端激励视频模拟播放模式。 */
export type WebRewardedAdMockMode = 'completed' | 'dismissed' | 'unavailable';

/** 网页端激励视频可控模拟配置（供开发调试、单测与视觉快照使用）。 */
export interface WebRewardedAdMockConfig {
  configured?: boolean;
  mode?: WebRewardedAdMockMode;
  unavailableReason?: RewardedVideoAdUnavailableReason;
  delayMs?: number;
}

/** 网页端可动态覆写的激励视频模拟句柄。 */
export interface WebRewardedAdMock {
  isRewardedVideoAdConfigured(): boolean;
  showRewardedVideoAd(options: RewardedVideoAdOptions): Promise<RewardedVideoAdOutcome>;
  setConfig(patch: WebRewardedAdMockConfig): void;
  getConfig(): Required<WebRewardedAdMockConfig>;
}

/** 网页端可选云存储与版本更新适配选项（便于内存后端和单测注入）。 */
export interface WebPlatformOptions {
  uploadCloudFile?: (cloudPath: string, bytes: Uint8Array) => Promise<string>;
  downloadCloudFile?: (fileIdOrPath: string) => Promise<Uint8Array | null>;
  subscribeAppUpdateReady?: (listener: () => void) => () => void;
  subscribeNetworkOnline?: (listener: () => void) => () => void;
  onApplyAppUpdate?: () => void;
  /** 网页开发/效果页/测试可注入模拟订阅授权结果（默认返回空数组）。 */
  requestSubscribeMessage?: (
    templates: readonly NotifyTemplate[],
  ) => Promise<readonly NotifyTemplate[]> | readonly NotifyTemplate[];
  /** 网页端激励视频初始模拟配置（默认 configured=true、mode='completed'、delayMs=0）。 */
  rewardedVideoAd?: WebRewardedAdMockConfig;
  /** 外部创建的可动态切换网页激励视频模拟句柄（优先于 `rewardedVideoAd` 静态配置）。 */
  rewardedVideoAdMock?: WebRewardedAdMock;
  /** 自定义网页端激励视频播放实现（优先于静态模拟模式）。 */
  showRewardedVideoAd?: (
    options: RewardedVideoAdOptions,
  ) => Promise<RewardedVideoAdOutcome> | RewardedVideoAdOutcome;
}

/** 创建可动态控制配置、结果与模拟延迟的网页端激励视频模拟器。 */
export function createWebRewardedAdMock(initial?: WebRewardedAdMockConfig): WebRewardedAdMock {
  let state: Required<WebRewardedAdMockConfig> = {
    configured: initial?.configured ?? true,
    mode: initial?.mode ?? 'completed',
    unavailableReason: initial?.unavailableReason ?? 'load_failed',
    delayMs: Math.max(0, Math.trunc(initial?.delayMs ?? 0)),
  };

  return {
    isRewardedVideoAdConfigured: () => state.configured,
    async showRewardedVideoAd() {
      if (!state.configured) {
        return { status: 'unavailable', reason: 'no_unit_id' };
      }
      if (state.delayMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, state.delayMs);
        });
      }
      if (state.mode === 'dismissed') return { status: 'dismissed' };
      if (state.mode === 'unavailable') {
        return { status: 'unavailable', reason: state.unavailableReason };
      }
      return { status: 'completed' };
    },
    setConfig(patch) {
      state = {
        configured: patch.configured ?? state.configured,
        mode: patch.mode ?? state.mode,
        unavailableReason: patch.unavailableReason ?? state.unavailableReason,
        delayMs:
          patch.delayMs !== undefined ? Math.max(0, Math.trunc(patch.delayMs)) : state.delayMs,
      };
    },
    getConfig: () => ({ ...state }),
  };
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE = buildBase64DecodeTable();

function buildBase64DecodeTable(): Int16Array {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
}

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const triple = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    chunks.push(
      BASE64_ALPHABET.charAt((triple >> 18) & 0x3f),
      BASE64_ALPHABET.charAt((triple >> 12) & 0x3f),
      i + 1 < len ? BASE64_ALPHABET.charAt((triple >> 6) & 0x3f) : '=',
      i + 2 < len ? BASE64_ALPHABET.charAt(triple & 0x3f) : '=',
    );
  }
  return chunks.join('');
}

function lookupBase64Code(charCode: number): number {
  return charCode < 128 ? (BASE64_DECODE[charCode] ?? -1) : -1;
}

function decodeBase64Quad(text: string, idx: number, out: Uint8Array, outPos: number): number {
  const c0 = lookupBase64Code(text.charCodeAt(idx));
  const c1 = lookupBase64Code(text.charCodeAt(idx + 1));
  const ch2 = text.charCodeAt(idx + 2);
  const ch3 = text.charCodeAt(idx + 3);
  const c2 = ch2 === 61 ? 0 : lookupBase64Code(ch2);
  const c3 = ch3 === 61 ? 0 : lookupBase64Code(ch3);
  if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return -1;

  const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
  let pos = outPos;
  out[pos++] = (triple >> 16) & 0xff;
  if (ch2 !== 61) out[pos++] = (triple >> 8) & 0xff;
  if (ch3 !== 61) out[pos++] = triple & 0xff;
  return pos;
}

function decodeBytesBase64(text: string): Uint8Array | null {
  if (text.length === 0) return new Uint8Array(0);
  if (text.length % 4 !== 0) return null;
  let padding = 0;
  if (text.endsWith('==')) padding = 2;
  else if (text.endsWith('=')) padding = 1;

  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let outPos = 0;
  for (let i = 0; i < text.length; i += 4) {
    outPos = decodeBase64Quad(text, i, out, outPos);
    if (outPos < 0) return null;
  }
  return out;
}

const WEB_SAFE_INSETS: SafeInsets = {
  top: 0,
  bottom: 0,
  capsuleRight: 0,
  capsuleTop: 0,
  capsuleBottom: 0,
  safeAreaTop: 0,
};

function createWebBinaryStorage(): BinaryStorage {
  const fallback = new Map<string, Uint8Array>();

  return {
    readLocalBytes(key) {
      const cached = fallback.get(key);
      if (cached) return cached.slice();
      try {
        const raw = window.localStorage.getItem(key);
        if (raw !== null) {
          return decodeBytesBase64(raw);
        }
      } catch {
        // localStorage 不可用时返回 null。
      }
      return null;
    },
    writeLocalBytes(key, bytes) {
      const encoded = encodeBytesBase64(bytes);
      try {
        window.localStorage.setItem(key, encoded);
        fallback.delete(key);
      } catch {
        fallback.set(key, bytes.slice());
      }
    },
    removeLocalBytes(key) {
      fallback.delete(key);
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 忽略清理异常。
      }
    },
  };
}

function createWebCloudFiles(options?: WebPlatformOptions): {
  uploadCloudFile: CloudFileUploader;
  downloadCloudFile: CloudFileDownloader;
} {
  const memoryFiles = new Map<string, Uint8Array>();

  return {
    async uploadCloudFile(cloudPath, bytes) {
      const copy = bytes.slice();
      const fileId = options?.uploadCloudFile
        ? await options.uploadCloudFile(cloudPath, copy)
        : cloudPath;
      memoryFiles.set(cloudPath, copy);
      memoryFiles.set(fileId, copy);
      return fileId;
    },
    async downloadCloudFile(fileIdOrPath) {
      if (options?.downloadCloudFile) {
        const remote = await options.downloadCloudFile(fileIdOrPath);
        if (remote) return remote.slice();
      }
      const local = memoryFiles.get(fileIdOrPath);
      if (local) return local.slice();
      throw new Error(`云存储文件不存在：${fileIdOrPath}`);
    },
  };
}

function createWebAppUpdate(options?: WebPlatformOptions): {
  onAppUpdateReady: (listener: () => void) => () => void;
  applyAppUpdate: () => void;
} {
  return {
    onAppUpdateReady(listener) {
      if (options?.subscribeAppUpdateReady) {
        return options.subscribeAppUpdateReady(listener);
      }
      return () => undefined;
    },
    applyAppUpdate() {
      if (options?.onApplyAppUpdate) {
        options.onApplyAppUpdate();
        return;
      }
      try {
        const loc = window.location as { reload?: () => void } | undefined;
        loc?.reload?.();
      } catch {
        // 测试或受限环境下忽略重载异常。
      }
    },
  };
}

function createWebStorage(): KeyValueStorage {
  const fallback = new Map<string, string>();

  return {
    get(key) {
      if (fallback.has(key)) {
        return fallback.get(key) ?? null;
      }
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        window.localStorage.setItem(key, value);
        fallback.delete(key);
      } catch {
        fallback.set(key, value);
      }
    },
    remove(key) {
      fallback.delete(key);
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 忽略清理异常。
      }
    },
  };
}

function createWebTerrainCache(readTerrainFile?: ReadTerrainFile): {
  downloadTerrain: TerrainDownloader;
  evictTerrainCache: TerrainCacheEvictor;
} {
  const cache = new Map<string, Uint8Array>();

  return {
    downloadTerrain: async (fileId, cacheKey) => {
      const cached = cache.get(cacheKey);
      if (cached) return cached;
      if (!readTerrainFile) {
        throw new Error('网页端未配置地形读取接口');
      }
      const bytes = await readTerrainFile(fileId);
      if (!bytes) {
        throw new Error(`地形文件不存在：${fileId}`);
      }
      cache.set(cacheKey, bytes);
      return bytes;
    },
    evictTerrainCache(cacheKey) {
      cache.delete(cacheKey);
    },
  };
}

function subscribeWebLifecycle(listener: LifecycleListener): () => void {
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      listener.onHide();
    } else {
      listener.onShow();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

function subscribeWebNetworkOnline(listener: () => void, options?: WebPlatformOptions): () => void {
  if (options?.subscribeNetworkOnline) {
    return options.subscribeNetworkOnline(listener);
  }
  const win = window as unknown as {
    addEventListener?: (event: string, fn: () => void) => void;
    removeEventListener?: (event: string, fn: () => void) => void;
  };
  if (typeof win.addEventListener !== 'function') {
    return () => undefined;
  }
  const onOnline = () => {
    listener();
  };
  win.addEventListener('online', onOnline);
  return () => {
    win.removeEventListener?.('online', onOnline);
  };
}

function createOverlayInputElements(request: TextInputRequest): {
  overlay: HTMLDivElement;
  input: HTMLInputElement;
  confirmBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
} {
  const overlay = document.createElement('div');
  overlay.dataset.cityLinkTextInput = 'true';
  Object.assign(overlay.style, {
    position: 'fixed',
    left: '0',
    right: '0',
    bottom: '0',
    display: 'flex',
    gap: '8px',
    padding: '12px',
    backgroundColor: 'rgba(15, 23, 42, 0.92)',
    zIndex: '9999',
  });

  const input = document.createElement('input');
  input.type = 'text';
  input.value = request.value;
  input.placeholder = request.placeholder ?? '';
  input.dataset.maxLength = String(request.maxLength);
  Object.assign(input.style, {
    flex: '1',
    height: '40px',
    padding: '0 12px',
    fontSize: '16px',
    borderRadius: '8px',
    border: '1px solid #94a3b8',
    outline: 'none',
  });

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.textContent = '确定';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = '取消';

  overlay.append(input, confirmBtn, cancelBtn);
  return { overlay, input, confirmBtn, cancelBtn };
}

function createWebTextInput(): {
  requestTextInput: (request: TextInputRequest) => void;
  dismissTextInput: () => void;
} {
  let activeDismiss: (() => void) | null = null;

  const dismissTextInput = () => {
    activeDismiss?.();
  };

  const requestTextInput = (request: TextInputRequest) => {
    dismissTextInput();

    const { overlay, input, confirmBtn, cancelBtn } = createOverlayInputElements(request);
    let settled = false;

    const cleanup = () => {
      overlay.remove();
      if (activeDismiss === dismiss) activeDismiss = null;
    };

    const dismiss = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const confirm = () => {
      if (settled) return;
      settled = true;
      cleanup();
      request.onConfirm(input.value);
    };

    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      request.onCancel?.();
    };

    activeDismiss = dismiss;
    input.addEventListener('input', () => {
      request.onInput?.(input.value);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') confirm();
      if (event.key === 'Escape') cancel();
    });
    confirmBtn.addEventListener('click', confirm);
    cancelBtn.addEventListener('click', cancel);

    document.body.append(overlay);
    input.focus();
  };

  return { requestTextInput, dismissTextInput };
}

function subscribeWebWheelZoom(
  canvas: HTMLCanvasElement,
  listener: (event: WheelZoomEvent) => void,
): () => void {
  const target = canvas as unknown as {
    addEventListener?: (
      type: string,
      fn: (event: WheelEvent) => void,
      options?: AddEventListenerOptions,
    ) => void;
    removeEventListener?: (type: string, fn: (event: WheelEvent) => void) => void;
    getBoundingClientRect?: () => { left: number; top: number };
  };
  if (typeof target.addEventListener !== 'function') {
    return () => undefined;
  }
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const rect =
      typeof target.getBoundingClientRect === 'function'
        ? target.getBoundingClientRect()
        : { left: 0, top: 0 };
    listener({
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      deltaY: event.deltaY,
    });
  };
  target.addEventListener('wheel', onWheel, { passive: false });
  return () => {
    target.removeEventListener?.('wheel', onWheel);
  };
}

interface EventTargetLike {
  addEventListener?: (type: string, fn: (event: unknown) => void) => void;
  removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
}

function dispatchWebTouchCancel(
  event: unknown,
  listener: (pointerId: number | null) => void,
): void {
  const touchEvent = event as { changedTouches?: ArrayLike<{ identifier?: number }> } | null;
  const changed = touchEvent?.changedTouches;
  if (changed && changed.length > 0) {
    for (const touch of Array.from(changed)) {
      listener(typeof touch.identifier === 'number' ? touch.identifier : null);
    }
    return;
  }
  listener(null);
}

function subscribeWebPointerCancel(
  canvas: HTMLCanvasElement,
  listener: (pointerId: number | null) => void,
): () => void {
  const targets: EventTargetLike[] = [
    window as unknown as EventTargetLike,
    canvas as unknown as EventTargetLike,
  ].filter((t) => typeof t.addEventListener === 'function');
  if (targets.length === 0) {
    return () => undefined;
  }

  let lastHandledEvent: unknown = null;
  const onPointerCancel = (event: unknown) => {
    if (event && event === lastHandledEvent) return;
    lastHandledEvent = event;
    const rawId = (event as { pointerId?: unknown } | null)?.pointerId;
    listener(typeof rawId === 'number' ? rawId : null);
  };
  const onTouchCancel = (event: unknown) => {
    if (event && event === lastHandledEvent) return;
    lastHandledEvent = event;
    dispatchWebTouchCancel(event, listener);
  };

  for (const target of targets) {
    target.addEventListener?.('pointercancel', onPointerCancel);
    target.addEventListener?.('touchcancel', onTouchCancel);
  }
  return () => {
    for (const target of targets) {
      target.removeEventListener?.('pointercancel', onPointerCancel);
      target.removeEventListener?.('touchcancel', onTouchCancel);
    }
  };
}

function createWebMessagingAndAdMethods(
  options?: WebPlatformOptions,
): Pick<
  Platform,
  'requestSubscribeMessage' | 'showRewardedVideoAd' | 'isRewardedVideoAdConfigured'
> {
  const rewardedAdMock =
    options?.rewardedVideoAdMock ?? createWebRewardedAdMock(options?.rewardedVideoAd);

  return {
    requestSubscribeMessage: async (templates) => {
      if (!options?.requestSubscribeMessage) return [];
      try {
        const accepted = await options.requestSubscribeMessage(templates);
        return Array.from(new Set(accepted));
      } catch {
        return [];
      }
    },
    showRewardedVideoAd: async (adOptions) => {
      if (options?.showRewardedVideoAd) {
        return await options.showRewardedVideoAd(adOptions);
      }
      return rewardedAdMock.showRewardedVideoAd(adOptions);
    },
    isRewardedVideoAdConfigured: () => rewardedAdMock.isRewardedVideoAdConfigured(),
  };
}

export function createWebPlatform(
  canvas: HTMLCanvasElement,
  callGame: CallGame,
  readTerrainFile?: ReadTerrainFile,
  options?: WebPlatformOptions,
): Platform {
  const size = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    resolution: window.devicePixelRatio,
  });

  const { width, height } = size();
  canvas.style.width = `${String(width)}px`;
  canvas.style.height = `${String(height)}px`;

  const terrainCache = createWebTerrainCache(readTerrainFile);
  const textInput = createWebTextInput();
  const binaryStorage = createWebBinaryStorage();
  const cloudFiles = createWebCloudFiles(options);
  const appUpdate = createWebAppUpdate(options);

  return {
    canvas,
    viewport: size,
    safeInsets: () => ({ ...WEB_SAFE_INSETS }),
    callGame,
    storage: createWebStorage(),
    downloadTerrain: terrainCache.downloadTerrain,
    evictTerrainCache: terrainCache.evictTerrainCache,
    uploadCloudFile: cloudFiles.uploadCloudFile,
    downloadCloudFile: cloudFiles.downloadCloudFile,
    readLocalBytes: binaryStorage.readLocalBytes,
    writeLocalBytes: binaryStorage.writeLocalBytes,
    removeLocalBytes: binaryStorage.removeLocalBytes,
    onAppUpdateReady: appUpdate.onAppUpdateReady,
    applyAppUpdate: appUpdate.applyAppUpdate,
    onLifecycle: subscribeWebLifecycle,
    onNetworkOnline: (listener) => subscribeWebNetworkOnline(listener, options),
    requestTextInput: textInput.requestTextInput,
    dismissTextInput: textInput.dismissTextInput,
    onNeedPrivacyAuthorization: () => () => undefined,
    ...createWebMessagingAndAdMethods(options),
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    connectInput: () => undefined,
    onWheelZoom: (listener) => subscribeWebWheelZoom(canvas, listener),
    onPointerCancel: (listener) => subscribeWebPointerCancel(canvas, listener),
  };
}
