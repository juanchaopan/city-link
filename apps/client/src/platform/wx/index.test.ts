import { MAX_CITY_NAME_CODE_UNITS } from '@city-link/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrivacyAuthorizationRequest } from '../types';

vi.mock('./env', () => ({
  screenCanvas: {},
  windowInfo: {
    windowWidth: 375,
    windowHeight: 812,
    pixelRatio: 2,
    safeArea: { top: 47, bottom: 778, left: 0, right: 375, width: 375, height: 731 },
  },
}));

vi.mock('./touches', () => ({
  connectTouches: vi.fn(),
}));

import type { Renderer } from 'pixi.js';
import { createWxSubscribeMessage } from './adapter';
import { createWxPlatform } from './index';
import { connectTouches } from './touches';

interface MockWxFs {
  files: Map<string, ArrayBuffer>;
  accessSync: ReturnType<typeof vi.fn>;
  mkdirSync: ReturnType<typeof vi.fn>;
  readFileSync: ReturnType<typeof vi.fn>;
  writeFileSync: ReturnType<typeof vi.fn>;
  renameSync: ReturnType<typeof vi.fn>;
  unlinkSync: ReturnType<typeof vi.fn>;
}

type MockUploadFn = ReturnType<
  typeof vi.fn<
    (param: {
      cloudPath: string;
      filePath: string;
    }) => Promise<{ fileID: string; statusCode: number }>
  >
>;

interface MockWxEnv {
  fs: MockWxFs;
  uploadFile: MockUploadFn;
  downloadFile: ReturnType<typeof vi.fn>;
  applyUpdate: ReturnType<typeof vi.fn>;
  triggerUpdateReady: () => void;
  showKeyboard: ReturnType<typeof vi.fn>;
  hideKeyboard: ReturnType<typeof vi.fn>;
  onKeyboardInput: ReturnType<typeof vi.fn>;
  offKeyboardInput: ReturnType<typeof vi.fn>;
  onKeyboardConfirm: ReturnType<typeof vi.fn>;
  offKeyboardConfirm: ReturnType<typeof vi.fn>;
  onKeyboardComplete: ReturnType<typeof vi.fn>;
  offKeyboardComplete: ReturnType<typeof vi.fn>;
  triggerNeedPrivacy: (resolve: (payload: { event: string }) => void) => void;
  triggerNetworkChange: (isConnected: boolean) => void;
  offNetworkStatusChange: ReturnType<typeof vi.fn>;
}

function toArrayBuffer(bytes: readonly number[]): ArrayBuffer {
  const arr = new Uint8Array(bytes);
  return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
}

function installMockWx(options: { withUpdateManager?: boolean } = {}): MockWxEnv {
  const files = new Map<string, ArrayBuffer>();
  const fs: MockWxFs = {
    files,
    accessSync: vi.fn(),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn((filePath: string) => {
      const hit = files.get(filePath);
      if (!hit) throw new Error(`ENOENT: ${filePath}`);
      return hit;
    }),
    writeFileSync: vi.fn((filePath: string, data: ArrayBuffer) => {
      files.set(filePath, data);
    }),
    renameSync: vi.fn((oldPath: string, newPath: string) => {
      const data = files.get(oldPath);
      if (!data) throw new Error(`ENOENT: ${oldPath}`);
      files.delete(oldPath);
      files.set(newPath, data);
    }),
    unlinkSync: vi.fn((filePath: string) => {
      if (!files.has(filePath)) throw new Error(`ENOENT: ${filePath}`);
      files.delete(filePath);
    }),
  };

  let privacyListener: ((resolve: (payload: { event: string }) => void) => void) | null = null;
  let updateReadyListener: (() => void) | null = null;
  let networkListener: ((res: { isConnected: boolean }) => void) | null = null;
  const offNetworkStatusChange = vi.fn((cb: (res: { isConnected: boolean }) => void) => {
    if (networkListener === cb) networkListener = null;
  });

  const uploadFile: MockUploadFn = vi.fn();
  const downloadFile = vi.fn();
  const applyUpdate = vi.fn();
  const showKeyboard = vi.fn();
  const hideKeyboard = vi.fn();
  const onKeyboardInput = vi.fn();
  const offKeyboardInput = vi.fn();
  const onKeyboardConfirm = vi.fn();
  const offKeyboardConfirm = vi.fn();
  const onKeyboardComplete = vi.fn();
  const offKeyboardComplete = vi.fn();

  const root = globalThis as unknown as Record<string, unknown>;
  root.__CLOUD_ENV__ = 'test-env';
  root.wx = {
    env: { USER_DATA_PATH: '/wxuser' },
    cloud: {
      init: vi.fn(),
      callFunction: vi.fn(),
      uploadFile,
      downloadFile,
    },
    getFileSystemManager: () => fs,
    getMenuButtonBoundingClientRect: () => ({
      top: 48,
      bottom: 80,
      left: 280,
      right: 367,
      width: 87,
      height: 32,
    }),
    ...(options.withUpdateManager === false
      ? {}
      : {
          getUpdateManager: () => ({
            onCheckForUpdate: vi.fn(),
            onUpdateFailed: vi.fn(),
            onUpdateReady: (cb: () => void) => {
              updateReadyListener = cb;
            },
            applyUpdate,
          }),
        }),
    getStorageSync: vi.fn(),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    onShow: vi.fn(),
    offShow: vi.fn(),
    onHide: vi.fn(),
    offHide: vi.fn(),
    onNetworkStatusChange: (cb: (res: { isConnected: boolean }) => void) => {
      networkListener = cb;
    },
    offNetworkStatusChange,
    onKeyboardInput,
    offKeyboardInput,
    onKeyboardConfirm,
    offKeyboardConfirm,
    onKeyboardComplete,
    offKeyboardComplete,
    showKeyboard,
    hideKeyboard,
    onNeedPrivacyAuthorization: (
      listener: (resolve: (payload: { event: string }) => void) => void,
    ) => {
      privacyListener = listener;
    },
  };

  return {
    fs,
    uploadFile,
    downloadFile,
    applyUpdate,
    triggerUpdateReady: () => {
      updateReadyListener?.();
    },
    showKeyboard,
    hideKeyboard,
    onKeyboardInput,
    offKeyboardInput,
    onKeyboardConfirm,
    offKeyboardConfirm,
    onKeyboardComplete,
    offKeyboardComplete,
    triggerNeedPrivacy: (resolve) => {
      privacyListener?.(resolve);
    },
    triggerNetworkChange: (isConnected) => {
      networkListener?.({ isConnected });
    },
    offNetworkStatusChange,
  };
}

describe('微信平台适配', () => {
  afterEach(() => {
    const root = globalThis as unknown as Record<string, unknown>;
    delete root.wx;
    delete root.__CLOUD_ENV__;
    vi.clearAllMocks();
  });

  it('downloadFile 非 200 状态码立即拒绝且绝不落盘', async () => {
    const env = installMockWx();
    env.downloadFile.mockResolvedValue({ tempFilePath: '/tmp/err.html', statusCode: 404 });
    env.fs.files.set('/tmp/err.html', toArrayBuffer([0x3c, 0x68, 0x74, 0x6d, 0x6c]));

    const platform = createWxPlatform();
    await expect(platform.downloadTerrain('cloud://bad', 'k_404')).rejects.toThrow('404');
    expect(env.fs.writeFileSync).not.toHaveBeenCalled();
    expect(env.fs.renameSync).not.toHaveBeenCalled();
  });

  it('非 gzip 魔数拒绝落盘；合法 gzip 原子写入 tmp 再 rename，并支持 evictTerrainCache', async () => {
    const env = installMockWx();
    env.fs.files.set('/tmp/plain.bin', toArrayBuffer([0x00, 0x01, 0x02]));
    env.downloadFile.mockResolvedValueOnce({ tempFilePath: '/tmp/plain.bin', statusCode: 200 });

    const platform = createWxPlatform();
    await expect(platform.downloadTerrain('cloud://not-gz', 'k_bad')).rejects.toThrow('格式无效');
    expect(env.fs.writeFileSync).not.toHaveBeenCalled();

    const gzBuf = toArrayBuffer([0x1f, 0x8b, 0x08, 0x00, 0x11, 0x22]);
    env.fs.files.set('/tmp/ok.bin.gz', gzBuf);
    env.downloadFile.mockResolvedValueOnce({ tempFilePath: '/tmp/ok.bin.gz', statusCode: 200 });

    const bytes = await platform.downloadTerrain('cloud://ok', 'k_ok');
    expect(Array.from(bytes)).toEqual([0x1f, 0x8b, 0x08, 0x00, 0x11, 0x22]);
    expect(env.fs.writeFileSync).toHaveBeenCalledWith('/wxuser/terrain/k_ok.bin.gz.tmp', gzBuf);
    expect(env.fs.renameSync).toHaveBeenCalledWith(
      '/wxuser/terrain/k_ok.bin.gz.tmp',
      '/wxuser/terrain/k_ok.bin.gz',
    );

    platform.evictTerrainCache('k_ok');
    expect(env.fs.unlinkSync).toHaveBeenCalledWith('/wxuser/terrain/k_ok.bin.gz');
    expect(env.fs.files.has('/wxuser/terrain/k_ok.bin.gz')).toBe(false);

    // 再次清理不存在文件不应抛错。
    expect(() => {
      platform.evictTerrainCache('k_ok');
    }).not.toThrow();
  });

  it('wx.showKeyboard 使用 MAX_CITY_NAME_CODE_UNITS 上限，并在 fail 或 dismissTextInput 时清理三套监听', () => {
    const env = installMockWx();
    const platform = createWxPlatform();

    platform.requestTextInput({
      value: '青川市',
      maxLength: 12,
      onConfirm: vi.fn(),
    });

    expect(env.showKeyboard).toHaveBeenCalledTimes(1);
    const callArg = env.showKeyboard.mock.calls[0]?.[0] as {
      maxLength: number;
      fail?: () => void;
    };
    expect(callArg.maxLength).toBe(MAX_CITY_NAME_CODE_UNITS);
    expect(typeof callArg.fail).toBe('function');

    // 拉起键盘失败必须解绑三个全局监听器，防止泄漏。
    callArg.fail?.();
    expect(env.offKeyboardInput).toHaveBeenCalledTimes(1);
    expect(env.offKeyboardConfirm).toHaveBeenCalledTimes(1);
    expect(env.offKeyboardComplete).toHaveBeenCalledTimes(1);

    // dismissTextInput 解绑当前监听并容错调用 hideKeyboard。
    env.hideKeyboard.mockImplementationOnce(() => {
      throw new Error('keyboard not visible');
    });
    platform.requestTextInput({ value: '海港', maxLength: 12, onConfirm: vi.fn() });
    expect(() => {
      platform.dismissTextInput();
    }).not.toThrow();
    expect(env.offKeyboardInput).toHaveBeenCalledTimes(2);
    expect(env.offKeyboardConfirm).toHaveBeenCalledTimes(2);
    expect(env.offKeyboardComplete).toHaveBeenCalledTimes(2);
    expect(env.hideKeyboard).toHaveBeenCalledTimes(1);
  });

  it('onNeedPrivacyAuthorization 不预先上报曝光，仅在调用 notifyExposed 后才上报', () => {
    const env = installMockWx();
    const platform = createWxPlatform();
    const captured: PrivacyAuthorizationRequest[] = [];

    platform.onNeedPrivacyAuthorization((req) => {
      captured.push(req);
    });

    const wxResolve = vi.fn();
    env.triggerNeedPrivacy(wxResolve);

    expect(captured).toHaveLength(1);
    expect(wxResolve).not.toHaveBeenCalled();

    captured[0]?.notifyExposed();
    captured[0]?.notifyExposed();
    expect(wxResolve).toHaveBeenCalledTimes(1);
    expect(wxResolve).toHaveBeenCalledWith({ event: 'exposureAuthorization' });

    captured[0]?.resolve(true);
    expect(wxResolve).toHaveBeenLastCalledWith({ event: 'agree' });
  });

  it('本地二进制存档落盘在 USER_DATA_PATH/saves 并走 tmp+rename 原子写入与清理', () => {
    const env = installMockWx();
    const platform = createWxPlatform();

    const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb]);
    platform.writeLocalBytes('city_save_p1_1_a', payload);
    expect(env.fs.files.has('/wxuser/saves/city_save_p1_1_a.bin')).toBe(true);
    expect(Array.from(platform.readLocalBytes('city_save_p1_1_a') ?? [])).toEqual(
      Array.from(payload),
    );

    platform.removeLocalBytes('city_save_p1_1_a');
    expect(platform.readLocalBytes('city_save_p1_1_a')).toBeNull();
  });

  it('uploadCloudFile / downloadCloudFile 经临时文件直传并在结束时清理临时文件', async () => {
    const env = installMockWx();
    const platform = createWxPlatform();
    const saveBytes = new Uint8Array([1, 2, 3, 4, 5]);
    let uploadedTmpPath = '';
    env.uploadFile.mockImplementationOnce(({ filePath }: { filePath: string }) => {
      uploadedTmpPath = filePath;
      expect(env.fs.files.has(filePath)).toBe(true);
      return Promise.resolve({ fileID: 'cloud://env/saves/p1_1/full.ctsv.gz', statusCode: 200 });
    });

    const fileId = await platform.uploadCloudFile('saves/p1_1/full.ctsv.gz', saveBytes);
    expect(fileId).toBe('cloud://env/saves/p1_1/full.ctsv.gz');
    expect(uploadedTmpPath).toContain('/wxuser/saves_tmp/');
    expect(env.fs.files.has(uploadedTmpPath)).toBe(false);

    env.fs.files.set('/tmp/cloud-save.gz', toArrayBuffer([9, 8, 7]));
    env.downloadFile.mockResolvedValueOnce({ tempFilePath: '/tmp/cloud-save.gz', statusCode: 200 });
    const downloaded = await platform.downloadCloudFile(fileId);
    expect(Array.from(downloaded)).toEqual([9, 8, 7]);

    env.downloadFile.mockResolvedValueOnce({ tempFilePath: '/tmp/404', statusCode: 404 });
    await expect(platform.downloadCloudFile('cloud://missing')).rejects.toThrow('404');
  });

  it('UpdateManager 正常转发更新就绪与重启，低版本无此 API 时静默降级不报错', () => {
    const env = installMockWx({ withUpdateManager: true });
    const platform = createWxPlatform();
    const onReady = vi.fn();
    const unsub = platform.onAppUpdateReady(onReady);
    env.triggerUpdateReady();
    expect(onReady).toHaveBeenCalledTimes(1);
    unsub();

    platform.applyAppUpdate();
    expect(env.applyUpdate).toHaveBeenCalledTimes(1);

    installMockWx({ withUpdateManager: false });
    const legacyPlatform = createWxPlatform();
    const legacyUnsub = legacyPlatform.onAppUpdateReady(vi.fn());
    expect(() => {
      legacyUnsub();
      legacyPlatform.applyAppUpdate();
    }).not.toThrow();
  });

  it('onNetworkOnline 仅在联网恢复时触发且支持注销；uploadCloudFile 写临时文件异常也自动清理', async () => {
    const env = installMockWx();
    const platform = createWxPlatform();

    const onOnline = vi.fn();
    const unsub = platform.onNetworkOnline(onOnline);
    env.triggerNetworkChange(false);
    expect(onOnline).not.toHaveBeenCalled();

    env.triggerNetworkChange(true);
    expect(onOnline).toHaveBeenCalledTimes(1);

    unsub();
    expect(env.offNetworkStatusChange).toHaveBeenCalledTimes(1);
    env.triggerNetworkChange(true);
    expect(onOnline).toHaveBeenCalledTimes(1);

    // writeFileSync 写入半截抛错时，finally 仍必须尝试清理临时文件。
    env.fs.writeFileSync.mockImplementationOnce((filePath: string) => {
      env.fs.files.set(filePath, toArrayBuffer([1, 2]));
      throw new Error('ENOSPC');
    });
    await expect(
      platform.uploadCloudFile('saves/p1_1/full.ctsv.gz', new Uint8Array([1, 2, 3])),
    ).rejects.toThrow('ENOSPC');
    expect(env.fs.unlinkSync).toHaveBeenCalledTimes(1);
    expect(env.fs.files.size).toBe(0);
  });

  it('safeInsets 透出 safeAreaTop 且 onPointerCancel 与 connectInput 触摸取消桥接一致', () => {
    installMockWx();
    const platform = createWxPlatform();
    expect(platform.safeInsets().safeAreaTop).toBe(47);

    const cancelled: (number | null)[] = [];
    const unsub = platform.onPointerCancel((id) => {
      cancelled.push(id);
    });
    const fakeRenderer = { events: {} } as unknown as Renderer;
    platform.connectInput(fakeRenderer);

    const connectMock = vi.mocked(connectTouches);
    const cancelCb = connectMock.mock.calls.at(-1)?.[2];
    expect(typeof cancelCb).toBe('function');
    cancelCb?.(5);
    cancelCb?.(null);
    expect(cancelled).toEqual([5, null]);

    unsub();
    cancelCb?.(9);
    expect(cancelled).toEqual([5, null]);
  });

  it('requestSubscribeMessage 过滤空模板，映射 accept 结果，并在无接口/拒绝/异常时静默返回空数组', async () => {
    installMockWx();
    const wxRoot = (globalThis as unknown as { wx: Record<string, unknown> }).wx;

    // 默认 wechat.json 模板 ID 为空字符串，不发起原生弹窗直接返回 []
    const defaultSubSpy = vi.fn();
    wxRoot.requestSubscribeMessage = defaultSubSpy;
    const platform = createWxPlatform();
    await expect(
      platform.requestSubscribeMessage(['border_deadline', 'bankrupt_deadline']),
    ).resolves.toEqual([]);
    expect(defaultSubSpy).not.toHaveBeenCalled();

    // 配置非空模板 ID：仅返回 accept 的种类并去重
    const cbSub = vi.fn(
      (opt: { tmplIds: string[]; success?: (res: Record<string, string>) => void }) => {
        opt.success?.({ TMPL_BORDER: 'accept', TMPL_BANKRUPT: 'reject' });
      },
    );
    wxRoot.requestSubscribeMessage = cbSub;
    const sub = createWxSubscribeMessage({
      borderDeadline: 'TMPL_BORDER',
      bankruptDeadline: 'TMPL_BANKRUPT',
    });
    await expect(sub(['border_deadline', 'border_deadline', 'bankrupt_deadline'])).resolves.toEqual(
      ['border_deadline'],
    );
    expect(cbSub).toHaveBeenCalledWith(
      expect.objectContaining({ tmplIds: ['TMPL_BORDER', 'TMPL_BANKRUPT'] }),
    );

    // fail 回调、Promise 拒绝或抛错均静默返回 []
    wxRoot.requestSubscribeMessage = vi.fn((opt: { fail?: (err: unknown) => void }) => {
      opt.fail?.({ errMsg: 'requestSubscribeMessage:fail cancel' });
    });
    await expect(sub(['border_deadline'])).resolves.toEqual([]);

    wxRoot.requestSubscribeMessage = vi.fn(() => {
      throw new Error('wx api error');
    });
    await expect(sub(['border_deadline'])).resolves.toEqual([]);

    // 低版本无 wx.requestSubscribeMessage 时安全返回 []
    delete wxRoot.requestSubscribeMessage;
    await expect(sub(['border_deadline'])).resolves.toEqual([]);
  });

  it('支持冷启动邀请码、onShow 热切前台去重且不干扰 onLifecycle、shareAppMessage 与 downloadTempFile', async () => {
    const env = installMockWx();
    const wxRoot = (globalThis as unknown as { wx: Record<string, unknown> }).wx;

    const showListeners = new Set<(res?: { query?: Record<string, unknown> }) => void>();
    wxRoot.getLaunchOptionsSync = vi.fn(() => ({ query: { invite: 'Cold_123456' } }));
    wxRoot.onShow = vi.fn((cb: (res?: { query?: Record<string, unknown> }) => void) => {
      showListeners.add(cb);
    });
    wxRoot.offShow = vi.fn((cb: (res?: { query?: Record<string, unknown> }) => void) => {
      showListeners.delete(cb);
    });
    const shareAppMessage = vi.fn();
    wxRoot.shareAppMessage = shareAppMessage;
    const httpDownloadFile = vi.fn(
      (opt: {
        url: string;
        success?: (res: { tempFilePath: string; statusCode: number }) => void;
        fail?: (err: { errMsg: string }) => void;
      }) => {
        if (opt.url.includes('404')) {
          env.fs.files.set('/tmp/bad', toArrayBuffer([0x3c, 0x68, 0x74, 0x6d, 0x6c]));
          opt.success?.({ tempFilePath: '/tmp/bad', statusCode: 404 });
          return;
        }
        env.fs.files.set('/tmp/visit-temp.gz', toArrayBuffer([0x1f, 0x8b, 0xaa, 0xbb]));
        opt.success?.({ tempFilePath: '/tmp/visit-temp.gz', statusCode: 200 });
      },
    );
    wxRoot.downloadFile = httpDownloadFile;

    const platform = createWxPlatform();

    // 1. 冷启动邀请码校验
    expect(platform.getLaunchInviteCode()).toBe('Cold_123456');
    wxRoot.getLaunchOptionsSync = vi.fn(() => ({ query: { invite: 'bad code!' } }));
    expect(platform.getLaunchInviteCode()).toBeNull();
    wxRoot.getLaunchOptionsSync = vi.fn(() => ({ query: { invite: 'Cold_123456' } }));

    // 2. 同时绑定 onLifecycle 与 onReceiveInviteCode，互不干扰，且平台层不过早吞码（交由上层状态机按消费去重）
    const onLifecycleShow = vi.fn();
    const unsubLifecycle = platform.onLifecycle({
      onShow: onLifecycleShow,
      onHide: vi.fn(),
    });
    const receivedCodes: string[] = [];
    const unsubInvite = platform.onReceiveInviteCode((code) => {
      receivedCodes.push(code);
    });

    for (const cb of showListeners) cb({ query: { invite: 'Cold_123456' } });
    expect(onLifecycleShow).toHaveBeenCalledTimes(1);

    // 合法码每次透传给上层，非法码忽略
    for (const cb of showListeners) cb({ query: { invite: 'Hot_998877' } });
    for (const cb of showListeners) cb({ query: { invite: 'Hot_998877' } });
    for (const cb of showListeners) cb({ query: { invite: '12' } });
    expect(receivedCodes).toEqual(['Cold_123456', 'Hot_998877', 'Hot_998877']);

    // 取消邀请监听不影响 onLifecycle
    unsubInvite();
    for (const cb of showListeners) cb({ query: { invite: 'AfterOff_11' } });
    expect(receivedCodes).toEqual(['Cold_123456', 'Hot_998877', 'Hot_998877']);
    expect(onLifecycleShow).toHaveBeenCalledTimes(5);
    unsubLifecycle();
    expect(showListeners.size).toBe(0);

    // 3. shareInviteCard 调用 wx.shareAppMessage
    const shareRes = await platform.shareInviteCard({
      code: 'WxInv_001',
      title: '滨海城邀请你来做邻居',
      imageUrl: 'https://cdn.example.com/card.jpg',
    });
    expect(shareRes).toEqual({ shared: true, query: 'invite=WxInv_001' });
    expect(shareAppMessage).toHaveBeenCalledWith({
      title: '滨海城邀请你来做邻居',
      query: 'invite=WxInv_001',
      imageUrl: 'https://cdn.example.com/card.jpg',
    });

    // 4. downloadTempFile：仅允许 https:// 走 wx.downloadFile + 读取并清理临时文件；cloud:// 回退 downloadCloudFile
    const httpBytes = await platform.downloadTempFile('https://tcb.qcloud.la/visit/1.gz');
    expect(Array.from(httpBytes)).toEqual([0x1f, 0x8b, 0xaa, 0xbb]);
    expect(env.fs.files.has('/tmp/visit-temp.gz')).toBe(false);

    // 非 200 响应在 reject 前必须清理 tempFilePath 对应的临时文件
    await expect(platform.downloadTempFile('https://tcb.qcloud.la/404.gz')).rejects.toThrow('404');
    expect(env.fs.files.has('/tmp/bad')).toBe(false);

    // 明文 http:// 与非法协议必须直接拒绝，不得调用 wx.downloadFile 或 wx.cloud.downloadFile
    const wxDownloadCallsBefore = httpDownloadFile.mock.calls.length;
    const cloudDownloadCallsBefore = env.downloadFile.mock.calls.length;
    await expect(platform.downloadTempFile('http://tcb.qcloud.la/visit/1.gz')).rejects.toThrow(
      '协议',
    );
    await expect(platform.downloadTempFile('file:///etc/passwd')).rejects.toThrow('协议');
    await expect(platform.downloadTempFile('visit/relative/1.gz')).rejects.toThrow('协议');
    expect(httpDownloadFile.mock.calls.length).toBe(wxDownloadCallsBefore);
    expect(env.downloadFile.mock.calls.length).toBe(cloudDownloadCallsBefore);

    env.fs.files.set('/tmp/cloud-visit.gz', toArrayBuffer([5, 6, 7]));
    env.downloadFile.mockResolvedValueOnce({
      tempFilePath: '/tmp/cloud-visit.gz',
      statusCode: 200,
    });
    const cloudBytes = await platform.downloadTempFile('cloud://env/visit/c1/1.bin.gz');
    expect(Array.from(cloudBytes)).toEqual([5, 6, 7]);
  });

  it('getAppEnvVersion 安全读取 develop/trial/release 并异常回退 release，reportAnalyticsEvent 异常静默降级', () => {
    installMockWx();
    const wxObj = (globalThis as unknown as { wx: Record<string, unknown> }).wx;
    const platform = createWxPlatform();

    // 接口缺失时回退 release
    expect(platform.getAppEnvVersion()).toBe('release');

    wxObj.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'develop' } });
    expect(platform.getAppEnvVersion()).toBe('develop');

    wxObj.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'trial' } });
    expect(platform.getAppEnvVersion()).toBe('trial');

    wxObj.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'unknown_env' } });
    expect(platform.getAppEnvVersion()).toBe('release');

    wxObj.getAccountInfoSync = () => {
      throw new Error('account info failed');
    };
    expect(platform.getAppEnvVersion()).toBe('release');

    // reportEvent 缺失时不抛错
    expect(() => {
      platform.reportAnalyticsEvent('first_tax_received', {
        duration_sec: 120,
        env_version: 'trial',
      });
    }).not.toThrow();

    // reportEvent 正常调用
    const reportEvent = vi.fn();
    wxObj.reportEvent = reportEvent;
    platform.reportAnalyticsEvent('first_tax_received', {
      duration_sec: 120,
      env_version: 'trial',
    });
    expect(reportEvent).toHaveBeenCalledWith('first_tax_received', {
      duration_sec: 120,
      env_version: 'trial',
    });

    // reportEvent 抛错静默降级
    wxObj.reportEvent = () => {
      throw new Error('reportEvent crashed');
    };
    expect(() => {
      platform.reportAnalyticsEvent('first_tax_received', {
        duration_sec: 120,
        env_version: 'release',
      });
    }).not.toThrow();
  });
});
