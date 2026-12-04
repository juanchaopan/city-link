import type { Adapter, ICanvas, ICanvasRenderingContext2D } from 'pixi.js';
import type { BinaryStorage, CloudFileDownloader, CloudFileUploader } from '../types';

// Pixi 用 instanceof 判断 WebGL 版本；微信的上下文不一定是全局类的实例，所以按能力判断。
const webGl1Probe = {
  [Symbol.hasInstance]: (context: object) => !('createVertexArray' in context),
};

function toResponse(statusCode: number, body: ArrayBuffer): Response {
  const response = {
    ok: statusCode < 400,
    status: statusCode,
    arrayBuffer: () => Promise.resolve(body),
  };
  return response as unknown as Response;
}

function request(input: RequestInfo): Promise<Response> {
  return new Promise((resolve, reject) => {
    wx.request({
      url: typeof input === 'string' ? input : input.url,
      responseType: 'arraybuffer',
      dataType: 'other',
      success: ({ statusCode, data }) => {
        resolve(toResponse(statusCode, data as ArrayBuffer));
      },
      fail: (error) => {
        reject(new Error(error.errMsg));
      },
    });
  });
}

/** Pixi 的 DOM 适配：画布、图片和网络都走微信接口。 */
export const wxAdapter: Adapter = {
  createCanvas(width, height) {
    const canvas = wx.createCanvas() as unknown as ICanvas;
    if (width) canvas.width = width;
    if (height) canvas.height = height;
    return canvas;
  },
  createImage: () => wx.createImage() as unknown as HTMLImageElement,
  getCanvasRenderingContext2D: () =>
    ({ prototype: {} }) as unknown as new () => ICanvasRenderingContext2D,
  getWebGLRenderingContext: () => webGl1Probe as unknown as typeof WebGLRenderingContext,
  getNavigator: () => navigator,
  getBaseUrl: () => '',
  getFontFaceSet: () => null,
  fetch: request,
  parseXML: () => {
    throw new Error('微信环境不支持解析 XML');
  },
};

export function sanitizeWxFileKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function ensureWxDirectory(fs: WechatMinigame.FileSystemManager, dirPath: string): void {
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

export function tryReadWxBinaryFile(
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

export function tryUnlinkWxFile(fs: WechatMinigame.FileSystemManager, filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // 文件不存在或删除失败时忽略。
  }
}

export function writeWxFileAtomically(
  fs: WechatMinigame.FileSystemManager,
  filePath: string,
  raw: ArrayBuffer,
): boolean {
  const tmpPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, raw);
  } catch {
    tryUnlinkWxFile(fs, tmpPath);
    return false;
  }

  try {
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    tryUnlinkWxFile(fs, tmpPath);
    try {
      fs.writeFileSync(filePath, raw);
      return true;
    } catch {
      return false;
    }
  }
}

/** 微信本地二进制存档存储：落盘至 USER_DATA_PATH/saves/<sanitizedKey>.bin，绕开 10 MB Storage 上限。 */
export function createWxBinaryStorage(fs: WechatMinigame.FileSystemManager): BinaryStorage {
  const savesDir = `${wx.env.USER_DATA_PATH}/saves`;
  const resolvePath = (key: string) => `${savesDir}/${sanitizeWxFileKey(key)}.bin`;

  return {
    readLocalBytes(key) {
      return tryReadWxBinaryFile(fs, resolvePath(key));
    },
    writeLocalBytes(key, bytes) {
      ensureWxDirectory(fs, savesDir);
      const ok = writeWxFileAtomically(fs, resolvePath(key), toExactArrayBuffer(bytes));
      if (!ok) {
        throw new Error(`微信写入本地存档失败：${key}`);
      }
    },
    removeLocalBytes(key) {
      tryUnlinkWxFile(fs, resolvePath(key));
    },
  };
}

/** 微信云存储文件直传与下载：经 FileSystemManager 临时文件中转，无 DOM/eval。 */
export function createWxCloudFiles(fs: WechatMinigame.FileSystemManager): {
  uploadCloudFile: CloudFileUploader;
  downloadCloudFile: CloudFileDownloader;
} {
  const uploadTmpDir = `${wx.env.USER_DATA_PATH}/saves_tmp`;
  let uploadSeq = 0;

  return {
    async uploadCloudFile(cloudPath, bytes) {
      uploadSeq += 1;
      ensureWxDirectory(fs, uploadTmpDir);
      const tmpPath = `${uploadTmpDir}/up_${String(uploadSeq)}_${sanitizeWxFileKey(cloudPath)}.tmp`;
      try {
        fs.writeFileSync(tmpPath, toExactArrayBuffer(bytes));
        const res = await wx.cloud.uploadFile({ cloudPath, filePath: tmpPath });
        if (res.statusCode < 200 || res.statusCode >= 300 || !res.fileID) {
          throw new Error(`微信上传云存档失败（状态码 ${String(res.statusCode)}）：${cloudPath}`);
        }
        return res.fileID;
      } finally {
        tryUnlinkWxFile(fs, tmpPath);
      }
    },
    async downloadCloudFile(fileIdOrPath) {
      const downloaded = await wx.cloud.downloadFile({ fileID: fileIdOrPath });
      if (downloaded.statusCode !== 200) {
        throw new Error(
          `微信下载云文件失败（状态码 ${String(downloaded.statusCode)}）：${fileIdOrPath}`,
        );
      }
      const raw = fs.readFileSync(downloaded.tempFilePath);
      if (!(raw instanceof ArrayBuffer)) {
        throw new Error(`微信读取云文件临时内容失败：${fileIdOrPath}`);
      }
      return new Uint8Array(raw);
    },
  };
}

interface MaybeUpdateManagerApi {
  getUpdateManager?: () => WechatMinigame.UpdateManager;
}

/** 安全接入微信版本更新管理器（N2）；低版本基础库无该 API 时静默降级不报错。 */
export function createWxUpdateManager(): {
  onAppUpdateReady: (listener: () => void) => () => void;
  applyAppUpdate: () => void;
} {
  const listeners = new Set<() => void>();
  let manager: WechatMinigame.UpdateManager | null = null;
  let bound = false;
  let ready = false;

  const ensureManager = (): WechatMinigame.UpdateManager | null => {
    if (manager) return manager;
    const wxApi = wx as unknown as MaybeUpdateManagerApi;
    if (typeof wxApi.getUpdateManager !== 'function') return null;
    try {
      manager = wxApi.getUpdateManager();
    } catch {
      manager = null;
    }
    return manager;
  };

  return {
    onAppUpdateReady(listener) {
      const mgr = ensureManager();
      if (!mgr) return () => undefined;

      listeners.add(listener);
      if (!bound) {
        bound = true;
        mgr.onUpdateReady(() => {
          ready = true;
          for (const cb of listeners) cb();
        });
      } else if (ready) {
        listener();
      }
      return () => {
        listeners.delete(listener);
      };
    },
    applyAppUpdate() {
      const mgr = ensureManager();
      if (!mgr) return;
      try {
        mgr.applyUpdate();
      } catch {
        // 忽略低版本或模拟环境的重启异常。
      }
    },
  };
}
