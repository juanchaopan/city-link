import type { NotifyTemplate } from '@city-link/protocol';
import type { Adapter, ICanvas, ICanvasRenderingContext2D } from 'pixi.js';
import wechatConfig from '../../../config/wechat.json';
import type {
  AnalyticsEventData,
  AppEnvVersion,
  BinaryStorage,
  CloudFileDownloader,
  CloudFileUploader,
  InviteShareOptions,
  InviteShareResult,
  TempFileDownloader,
} from '../types';
import { parseInviteCode } from '../types';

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

/** 判断是否为安全的 HTTPS 临时下载链接（严禁明文 HTTP）。 */
function isHttpsUrl(urlOrFileId: string): boolean {
  return /^https:\/\//i.test(urlOrFileId);
}

/** 判断是否为微信云存储文件 ID。 */
function isCloudFileId(urlOrFileId: string): boolean {
  return /^cloud:\/\//i.test(urlOrFileId);
}

interface MaybeWxDownloadFileApi {
  downloadFile?: (option: {
    url: string;
    success?: (res: { tempFilePath?: string; statusCode?: number }) => void;
    fail?: (err: { errMsg?: string }) => void;
  }) => void;
}

function downloadWxHttpsTempFile(
  fs: WechatMinigame.FileSystemManager,
  url: string,
): Promise<Uint8Array> {
  const wxApi = wx as unknown as MaybeWxDownloadFileApi;
  if (typeof wxApi.downloadFile !== 'function') {
    return Promise.reject(new Error('当前微信基础库不支持 downloadFile'));
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    wxApi.downloadFile?.({
      url,
      success: (res) => {
        const tempPath = res.tempFilePath ?? '';
        if (res.statusCode !== 200 || tempPath.length === 0) {
          if (tempPath.length > 0) tryUnlinkWxFile(fs, tempPath);
          reject(new Error(`微信下载临时文件失败（状态码 ${String(res.statusCode)}）`));
          return;
        }
        try {
          const raw = fs.readFileSync(tempPath);
          if (!(raw instanceof ArrayBuffer)) {
            reject(new Error('微信读取临时文件内容失败'));
            return;
          }
          resolve(new Uint8Array(raw).slice());
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        } finally {
          tryUnlinkWxFile(fs, tempPath);
        }
      },
      fail: (err) => {
        reject(new Error(err.errMsg ?? '微信下载临时文件失败'));
      },
    });
  });
}

/** 微信云存储与临时链接下载：仅允许 HTTPS 走 wx.downloadFile 或 cloud:// 走云存储下载，其余拒绝。 */
export function createWxCloudFiles(fs: WechatMinigame.FileSystemManager): {
  uploadCloudFile: CloudFileUploader;
  downloadCloudFile: CloudFileDownloader;
  downloadTempFile: TempFileDownloader;
} {
  const uploadTmpDir = `${wx.env.USER_DATA_PATH}/saves_tmp`;
  let uploadSeq = 0;

  const downloadCloudFile: CloudFileDownloader = async (fileIdOrPath) => {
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
  };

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
    downloadCloudFile,
    downloadTempFile: (urlOrFileId) => {
      if (isHttpsUrl(urlOrFileId)) return downloadWxHttpsTempFile(fs, urlOrFileId);
      if (isCloudFileId(urlOrFileId)) return downloadCloudFile(urlOrFileId);
      return Promise.reject(new Error('临时文件仅支持 HTTPS 或云存储协议'));
    },
  };
}

interface MaybeWxLaunchAndShareApi {
  getLaunchOptionsSync?: () => { readonly query?: Readonly<Record<string, unknown>> } | undefined;
  shareAppMessage?: (option: { title: string; query: string; imageUrl?: string }) => void;
  onShow?: (
    listener: (res?: { readonly query?: Readonly<Record<string, unknown>> }) => void,
  ) => void;
  offShow?: (
    listener: (res?: { readonly query?: Readonly<Record<string, unknown>> }) => void,
  ) => void;
}

/** 安全读取微信冷启动参数中的合法邀请码（query.invite）。 */
export function readWxLaunchInviteCode(): string | null {
  try {
    const wxApi = wx as unknown as MaybeWxLaunchAndShareApi;
    if (typeof wxApi.getLaunchOptionsSync !== 'function') return null;
    const launch = wxApi.getLaunchOptionsSync();
    return parseInviteCode(launch?.query?.invite);
  } catch {
    return null;
  }
}

/** 订阅微信热切前台（wx.onShow）携带的合法邀请码，独立于 onLifecycle，交由上层状态机按消费结果去重。 */
export function subscribeWxReceiveInviteCode(listener: (code: string) => void): () => void {
  const wxApi = wx as unknown as MaybeWxLaunchAndShareApi;
  if (typeof wxApi.onShow !== 'function') {
    return () => undefined;
  }
  const handleShow = (res?: { readonly query?: Readonly<Record<string, unknown>> }) => {
    const code = parseInviteCode(res?.query?.invite);
    if (!code) return;
    listener(code);
  };
  wxApi.onShow(handleShow);
  return () => {
    wxApi.offShow?.(handleShow);
  };
}

/** 调起微信转发分享卡片（仅透传公开标题、邀请码 query 与可选预览图）。 */
export function shareWxInviteCard(options: InviteShareOptions): Promise<InviteShareResult> {
  const query = `invite=${options.code}`;
  const wxApi = wx as unknown as MaybeWxLaunchAndShareApi;
  if (typeof wxApi.shareAppMessage !== 'function') {
    return Promise.resolve({ shared: false, query });
  }
  try {
    wxApi.shareAppMessage({
      title: options.title,
      query,
      ...(options.imageUrl ? { imageUrl: options.imageUrl } : {}),
    });
    return Promise.resolve({ shared: true, query });
  } catch {
    return Promise.resolve({ shared: false, query });
  }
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

/** 微信订阅消息模板 ID 配置（来源 `apps/client/config/wechat.json`）。 */
export interface WechatSubscribeTemplates {
  readonly borderDeadline?: string;
  readonly bankruptDeadline?: string;
}

interface MaybeWxSubscribeApi {
  requestSubscribeMessage?: (option: {
    tmplIds: string[];
    success?: (res: Record<string, unknown>) => void;
    fail?: (err: unknown) => void;
  }) => unknown;
}

function resolveTemplateId(
  template: NotifyTemplate,
  config: WechatSubscribeTemplates | undefined,
): string {
  const raw = template === 'border_deadline' ? config?.borderDeadline : config?.bankruptDeadline;
  return typeof raw === 'string' ? raw.trim() : '';
}

function collectValidTemplatePairs(
  templates: readonly NotifyTemplate[],
  config: WechatSubscribeTemplates | undefined,
): { readonly template: NotifyTemplate; readonly tmplId: string }[] {
  const seen = new Set<NotifyTemplate>();
  const pairs: { readonly template: NotifyTemplate; readonly tmplId: string }[] = [];
  for (const template of templates) {
    if (seen.has(template)) continue;
    seen.add(template);
    const tmplId = resolveTemplateId(template, config);
    if (tmplId.length > 0) pairs.push({ template, tmplId });
  }
  return pairs;
}

function extractAcceptedTemplates(
  pairs: readonly { readonly template: NotifyTemplate; readonly tmplId: string }[],
  res: unknown,
): NotifyTemplate[] {
  if (typeof res !== 'object' || res === null) return [];
  const record = res as Record<string, unknown>;
  return pairs.filter(({ tmplId }) => record[tmplId] === 'accept').map(({ template }) => template);
}

function invokeWxSubscribeMessage(
  api: NonNullable<MaybeWxSubscribeApi['requestSubscribeMessage']>,
  tmplIds: string[],
): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const ret = api({
        tmplIds,
        success: (res) => {
          finish(res);
        },
        fail: () => {
          finish(null);
        },
      });
      if (typeof (ret as { then?: unknown } | undefined)?.then === 'function') {
        void Promise.resolve(ret).then(finish, () => {
          finish(null);
        });
      }
    } catch {
      finish(null);
    }
  });
}

/**
 * 微信订阅消息授权封装（B5）：
 * - 从 `config/wechat.json` 读取模板 ID 并过滤空值；
 * - 无有效模板、低版本无接口、用户拒绝或异常时均静默返回 `[]`。
 */
export function createWxSubscribeMessage(
  templatesOverride?: WechatSubscribeTemplates,
): (templates: readonly NotifyTemplate[]) => Promise<NotifyTemplate[]> {
  const configTemplates: WechatSubscribeTemplates | undefined =
    templatesOverride ??
    (wechatConfig as { readonly subscribeTemplates?: WechatSubscribeTemplates }).subscribeTemplates;

  return async (templates) => {
    const pairs = collectValidTemplatePairs(templates, configTemplates);
    if (pairs.length === 0) return [];
    const wxApi = wx as unknown as MaybeWxSubscribeApi;
    if (typeof wxApi.requestSubscribeMessage !== 'function') return [];
    const res = await invokeWxSubscribeMessage(
      wxApi.requestSubscribeMessage,
      pairs.map(({ tmplId }) => tmplId),
    );
    return extractAcceptedTemplates(pairs, res);
  };
}

interface MaybeWxAnalyticsApi {
  getAccountInfoSync?: () => { readonly miniProgram?: { readonly envVersion?: unknown } } | null;
  reportEvent?: (eventName: string, data: Record<string, string | number | boolean>) => void;
}

/** 安全读取微信小游戏运行版本类型，仅接受 develop / trial / release，其余情况回退 release。 */
export function readWxAppEnvVersion(): AppEnvVersion {
  try {
    const wxApi = wx as unknown as MaybeWxAnalyticsApi;
    if (typeof wxApi.getAccountInfoSync !== 'function') return 'release';
    const envVersion = wxApi.getAccountInfoSync()?.miniProgram?.envVersion;
    if (envVersion === 'develop' || envVersion === 'trial' || envVersion === 'release') {
      return envVersion;
    }
    return 'release';
  } catch {
    return 'release';
  }
}

/** 安全上报微信自定义分析事件；接口缺失或抛错时静默降级、不打日志、不中断主循环。 */
export function reportWxAnalyticsEvent(eventName: string, data: AnalyticsEventData): void {
  try {
    const wxApi = wx as unknown as MaybeWxAnalyticsApi;
    if (typeof wxApi.reportEvent !== 'function') return;
    wxApi.reportEvent(eventName, { ...data });
  } catch {
    // 静默降级，不打日志也不中断主循环。
  }
}

export {
  createWxRewardedVideoAd,
  getWxRewardedVideoAdUnitId,
  isWechatSdkVersionAtLeast,
  MIN_WX_REWARDED_AD_SDK_VERSION,
  type WxRewardedVideoAdAdapter,
  type WxRewardedVideoAdConfig,
} from './rewarded-ad';
