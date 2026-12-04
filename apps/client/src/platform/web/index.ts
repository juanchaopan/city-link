import type {
  CallGame,
  KeyValueStorage,
  LifecycleListener,
  Platform,
  SafeInsets,
  TerrainCacheEvictor,
  TerrainDownloader,
  TextInputRequest,
} from '../types';

/** 网页端按文件标识读取压缩地形字节的适配函数（通常接内存后端）。 */
export type ReadTerrainFile = (fileId: string) => Promise<Uint8Array | null>;

const WEB_SAFE_INSETS: SafeInsets = {
  top: 0,
  bottom: 0,
  capsuleRight: 0,
  capsuleTop: 0,
  capsuleBottom: 0,
};

function createWebStorage(): KeyValueStorage {
  const fallback = new Map<string, string>();

  return {
    get(key) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return fallback.get(key) ?? null;
      }
    },
    set(key, value) {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        fallback.set(key, value);
      }
    },
    remove(key) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        fallback.delete(key);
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

export function createWebPlatform(
  canvas: HTMLCanvasElement,
  callGame: CallGame,
  readTerrainFile?: ReadTerrainFile,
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

  return {
    canvas,
    viewport: size,
    safeInsets: () => ({ ...WEB_SAFE_INSETS }),
    callGame,
    storage: createWebStorage(),
    downloadTerrain: terrainCache.downloadTerrain,
    evictTerrainCache: terrainCache.evictTerrainCache,
    onLifecycle: subscribeWebLifecycle,
    requestTextInput: textInput.requestTextInput,
    dismissTextInput: textInput.dismissTextInput,
    onNeedPrivacyAuthorization: () => () => undefined,
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    connectInput: () => undefined,
  };
}
