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

import { createWxPlatform } from './index';

interface MockWxFs {
  files: Map<string, ArrayBuffer>;
  accessSync: ReturnType<typeof vi.fn>;
  mkdirSync: ReturnType<typeof vi.fn>;
  readFileSync: ReturnType<typeof vi.fn>;
  writeFileSync: ReturnType<typeof vi.fn>;
  renameSync: ReturnType<typeof vi.fn>;
  unlinkSync: ReturnType<typeof vi.fn>;
}

interface MockWxEnv {
  fs: MockWxFs;
  downloadFile: ReturnType<typeof vi.fn>;
  showKeyboard: ReturnType<typeof vi.fn>;
  hideKeyboard: ReturnType<typeof vi.fn>;
  onKeyboardInput: ReturnType<typeof vi.fn>;
  offKeyboardInput: ReturnType<typeof vi.fn>;
  onKeyboardConfirm: ReturnType<typeof vi.fn>;
  offKeyboardConfirm: ReturnType<typeof vi.fn>;
  onKeyboardComplete: ReturnType<typeof vi.fn>;
  offKeyboardComplete: ReturnType<typeof vi.fn>;
  triggerNeedPrivacy: (resolve: (payload: { event: string }) => void) => void;
}

function toArrayBuffer(bytes: readonly number[]): ArrayBuffer {
  const arr = new Uint8Array(bytes);
  return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
}

function installMockWx(): MockWxEnv {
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

  const downloadFile = vi.fn();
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
    getStorageSync: vi.fn(),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    onShow: vi.fn(),
    offShow: vi.fn(),
    onHide: vi.fn(),
    offHide: vi.fn(),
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
    downloadFile,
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
  };
}

describe('微信平台适配（COR-12 / COR-13 / COR-18）', () => {
  afterEach(() => {
    const root = globalThis as unknown as Record<string, unknown>;
    delete root.wx;
    delete root.__CLOUD_ENV__;
    vi.clearAllMocks();
  });

  it('COR-12：downloadFile 非 200 状态码立即拒绝且绝不落盘', async () => {
    const env = installMockWx();
    env.downloadFile.mockResolvedValue({ tempFilePath: '/tmp/err.html', statusCode: 404 });
    env.fs.files.set('/tmp/err.html', toArrayBuffer([0x3c, 0x68, 0x74, 0x6d, 0x6c]));

    const platform = createWxPlatform();
    await expect(platform.downloadTerrain('cloud://bad', 'k_404')).rejects.toThrow('404');
    expect(env.fs.writeFileSync).not.toHaveBeenCalled();
    expect(env.fs.renameSync).not.toHaveBeenCalled();
  });

  it('COR-12：非 gzip 魔数拒绝落盘；合法 gzip 原子写入 tmp 再 rename，并支持 evictTerrainCache', async () => {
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

  it('COR-13：wx.showKeyboard 使用 MAX_CITY_NAME_CODE_UNITS 上限，并在 fail 或 dismissTextInput 时清理三套监听', () => {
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

  it('COR-18：onNeedPrivacyAuthorization 不预先上报曝光，仅在调用 notifyExposed 后才上报', () => {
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
});
