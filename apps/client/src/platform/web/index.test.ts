import {
  cityCreateResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import { CONFIG_VERSION, createInitialCitySave, encodeCitySave } from '@city-link/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EDGE_GUARD_PX, isInEdgeGuardZone } from '../types';
import {
  createWebAnalyticsBridge,
  createWebInviteBridge,
  createWebPlatform,
  createWebRewardedAdMock,
  WEB_INVITE_CODE_EVENT,
} from './index';

interface FakeElement {
  tagName: string;
  type?: string;
  value: string;
  placeholder: string;
  textContent: string | null;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeElement[];
  removed: boolean;
  focused: boolean;
  listeners: Map<string, ((event: { key?: string }) => void)[]>;
  append: (...nodes: FakeElement[]) => void;
  remove: () => void;
  focus: () => void;
  addEventListener: (event: string, fn: (e: { key?: string }) => void) => void;
}

function makeFakeElement(tagName: string): FakeElement {
  const el: FakeElement = {
    tagName,
    value: '',
    placeholder: '',
    textContent: null,
    dataset: {},
    style: {},
    children: [],
    removed: false,
    focused: false,
    listeners: new Map(),
    append(...nodes) {
      el.children.push(...nodes);
    },
    remove() {
      el.removed = true;
    },
    focus() {
      el.focused = true;
    },
    addEventListener(event, fn) {
      const list = el.listeners.get(event) ?? [];
      list.push(fn);
      el.listeners.set(event, list);
    },
  };
  return el;
}

describe('网页平台适配', () => {
  afterEach(() => {
    const root = globalThis as unknown as Record<string, unknown>;
    delete root.window;
    delete root.document;
    vi.clearAllMocks();
  });

  it('evictTerrainCache 清除内存缓存后再次下载重新调用 readTerrainFile，dismissTextInput 移除输入浮层', async () => {
    const body = makeFakeElement('body');
    const createdOverlays: FakeElement[] = [];
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    };
    root.document = {
      body,
      createElement: (tag: string) => {
        const node = makeFakeElement(tag);
        if (tag === 'div') createdOverlays.push(node);
        return node;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const firstBytes = new Uint8Array([1, 2, 3]);
    const secondBytes = new Uint8Array([4, 5, 6]);
    const readTerrainFile = vi
      .fn()
      .mockResolvedValueOnce(firstBytes)
      .mockResolvedValueOnce(secondBytes);

    const canvas = { style: {} } as unknown as HTMLCanvasElement;
    const platform = createWebPlatform(canvas, vi.fn(), readTerrainFile);

    await expect(platform.downloadTerrain('f1', 'k1')).resolves.toBe(firstBytes);
    await expect(platform.downloadTerrain('f1', 'k1')).resolves.toBe(firstBytes);
    expect(readTerrainFile).toHaveBeenCalledTimes(1);

    platform.evictTerrainCache('k1');
    await expect(platform.downloadTerrain('f1', 'k1')).resolves.toBe(secondBytes);
    expect(readTerrainFile).toHaveBeenCalledTimes(2);

    const onCancel = vi.fn();
    platform.requestTextInput({
      value: '青川市',
      maxLength: 12,
      onConfirm: vi.fn(),
      onCancel,
    });
    expect(body.children).toHaveLength(1);
    expect(createdOverlays[0]?.removed).toBe(false);

    platform.dismissTextInput();
    expect(createdOverlays[0]?.removed).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('支持本地二进制 base64 持久化、localStorage 异常内存兜底与云文件上传下载', async () => {
    const lsData = new Map<string, string>();
    let throwQuota = false;
    const reload = vi.fn();
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      location: { reload },
      localStorage: {
        getItem: (k: string) => lsData.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (throwQuota) throw new Error('QuotaExceededError');
          lsData.set(k, v);
        },
        removeItem: (k: string) => {
          lsData.delete(k);
        },
      },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const canvas = { style: {} } as unknown as HTMLCanvasElement;
    const platform = createWebPlatform(canvas, vi.fn());

    // 二进制读写覆盖 0/1/2/3 字节余数边界与全字节域 0..255。
    const fullBytes = Uint8Array.from({ length: 257 }, (_, idx) => idx & 0xff);
    platform.writeLocalBytes('save_a', fullBytes);
    expect(lsData.has('save_a')).toBe(true);
    expect(Array.from(platform.readLocalBytes('save_a') ?? [])).toEqual(Array.from(fullBytes));

    // 损坏的 base64 返回 null。
    lsData.set('bad_b64', '%%%invalid%%%');
    expect(platform.readLocalBytes('bad_b64')).toBeNull();

    // localStorage 满额抛错时自动回退内存兜底，removeLocalBytes 同步清理。
    throwQuota = true;
    const fallbackBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x99]);
    platform.writeLocalBytes('save_b', fallbackBytes);
    expect(Array.from(platform.readLocalBytes('save_b') ?? [])).toEqual([0x1f, 0x8b, 0x08, 0x99]);
    platform.removeLocalBytes('save_b');
    expect(platform.readLocalBytes('save_b')).toBeNull();

    // 云存储内存 Map 上传返回标准相对路径（与服务端 saveHeader 路径校验一致）并支持按路径下载。
    const cloudPayload = new Uint8Array([10, 20, 30, 40, 50]);
    const fileId = await platform.uploadCloudFile('saves/p1_1/full.ctsv.gz', cloudPayload);
    expect(fileId).toBe('saves/p1_1/full.ctsv.gz');
    expect(Array.from(await platform.downloadCloudFile(fileId))).toEqual([10, 20, 30, 40, 50]);
    await expect(platform.downloadCloudFile('saves/missing.gz')).rejects.toThrow('不存在');

    // 默认 applyAppUpdate 调用 window.location.reload。
    platform.applyAppUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('支持通过 WebPlatformOptions 注入云存储后端与版本更新监听', async () => {
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const remoteBytes = new Uint8Array([7, 8, 9]);
    let updateListener: (() => void) | null = null;
    const onApplyAppUpdate = vi.fn();
    const platform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
      undefined,
      {
        uploadCloudFile: vi.fn(() => Promise.resolve('cloud://remote/save.gz')),
        downloadCloudFile: vi.fn(() => Promise.resolve(remoteBytes)),
        subscribeAppUpdateReady: (cb) => {
          updateListener = cb;
          return () => {
            updateListener = null;
          };
        },
        onApplyAppUpdate,
      },
    );

    await expect(
      platform.uploadCloudFile('saves/c1/full.ctsv.gz', new Uint8Array([1, 2])),
    ).resolves.toBe('cloud://remote/save.gz');
    await expect(platform.downloadCloudFile('cloud://other/file.gz')).resolves.toEqual(remoteBytes);

    const onReady = vi.fn();
    const unsub = platform.onAppUpdateReady(onReady);
    (updateListener as (() => void) | null)?.();
    expect(onReady).toHaveBeenCalledTimes(1);
    unsub();
    expect(updateListener).toBeNull();

    platform.applyAppUpdate();
    expect(onApplyAppUpdate).toHaveBeenCalledTimes(1);
  });

  it('localStorage 已有旧数据时满额降级写入内存优先返回新数据，恢复可写后重新落盘', () => {
    const lsData = new Map<string, string>();
    let throwQuota = false;
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: {
        getItem: (k: string) => lsData.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (throwQuota) throw new Error('QuotaExceededError');
          lsData.set(k, v);
        },
        removeItem: (k: string) => {
          lsData.delete(k);
        },
      },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const platform = createWebPlatform({ style: {} } as unknown as HTMLCanvasElement, vi.fn());
    platform.writeLocalBytes('slot_a', new Uint8Array([1, 2, 3]));
    platform.storage.set('meta_a', 'old-meta');

    // 满额触发内存兜底，读回必须是最新内存数据而非 localStorage 里的旧数据。
    throwQuota = true;
    platform.writeLocalBytes('slot_a', new Uint8Array([9, 8, 7, 6]));
    platform.storage.set('meta_a', 'new-meta');
    expect(Array.from(platform.readLocalBytes('slot_a') ?? [])).toEqual([9, 8, 7, 6]);
    expect(platform.storage.get('meta_a')).toBe('new-meta');

    // 空间恢复后重新写入，落盘并清掉内存兜底。
    throwQuota = false;
    platform.writeLocalBytes('slot_a', new Uint8Array([5, 5]));
    expect(Array.from(platform.readLocalBytes('slot_a') ?? [])).toEqual([5, 5]);
    expect(lsData.get('slot_a')).toBeTruthy();
  });

  it('onNetworkOnline 订阅 window online 事件并在注销时移除，同时支持选项注入', () => {
    const onlineListeners = new Set<() => void>();
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      addEventListener: (event: string, fn: () => void) => {
        if (event === 'online') onlineListeners.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        if (event === 'online') onlineListeners.delete(fn);
      },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const platform = createWebPlatform({ style: {} } as unknown as HTMLCanvasElement, vi.fn());
    const onOnline = vi.fn();
    const unsub = platform.onNetworkOnline(onOnline);
    expect(onlineListeners.size).toBe(1);
    for (const cb of onlineListeners) cb();
    expect(onOnline).toHaveBeenCalledTimes(1);

    unsub();
    expect(onlineListeners.size).toBe(0);

    // 通过 WebPlatformOptions 注入自定义订阅。
    let injectedCb: (() => void) | null = null;
    const customPlatform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
      undefined,
      {
        subscribeNetworkOnline: (cb) => {
          injectedCb = cb;
          return () => {
            injectedCb = null;
          };
        },
      },
    );
    const customOnline = vi.fn();
    const unsubCustom = customPlatform.onNetworkOnline(customOnline);
    (injectedCb as (() => void) | null)?.();
    expect(customOnline).toHaveBeenCalledTimes(1);
    unsubCustom();
    expect(injectedCb).toBeNull();
  });

  it('网页版默认上传存档生成的 saveFile 直接通过服务端 city.sync 的 saveHeader 路径校验', async () => {
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const platform = createWebPlatform({ style: {} } as unknown as HTMLCanvasElement, (req) =>
      server.call(req, 'openid-web-save'),
    );

    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'openid-web-save');
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'openid-web-save',
    );
    const preview = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-web-save',
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const slotId = slotPreviewResultSchema.parse(preview.data).current.slotId;
    const createdRes = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: '网页存档城' },
      'openid-web-save',
    );
    expect(createdRes.ok).toBe(true);
    if (!createdRes.ok) return;
    const created = cityCreateResultSchema.parse(createdRes.data);
    const cityId = created.city.cityId;

    const save = createInitialCitySave({
      saveSeq: 1,
      money: 3_500_000,
      creditsApplied: 1,
      configVersion: CONFIG_VERSION,
    });
    const encoded = encodeCitySave(save);
    const saveFile = await platform.uploadCloudFile(`saves/${cityId}/full.ctsv.gz`, encoded.bytes);
    expect(saveFile).toBe(`saves/${cityId}/full.ctsv.gz`);

    const syncRes = await server.call(
      {
        action: 'city.sync',
        protocolVersion: PROTOCOL_VERSION,
        cityId,
        batchId: 'web-save-header-1',
        partIndex: 1,
        partCount: 1,
        sessionId: created.sessionId,
        syncSeq: 0,
        configVersion: CONFIG_VERSION,
        clientSentAt: nowMs + 60_000,
        moneyDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 0,
        xpDelta: 0,
        creditsApplied: 1,
        changes: {
          zonePatches: [],
          buildingsUpsert: [],
          buildingsRemove: [],
          roadsUpsert: [],
          roadsRemove: [],
          railsUpsert: [],
          railsRemove: [],
          objectsUpsert: [],
          objectsRemove: [],
          constructionsUpsert: [],
          constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
          clearedForestTiles: 0,
          opLogCount: 0,
          opLogDigest: '',
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
        saveHeader: {
          saveSeq: 1,
          saveFile,
          saveHash: encoded.saveHash,
          saveMoney: 3_500_000,
          schemaVersion: save.header.schemaVersion,
          configVersion: CONFIG_VERSION,
        },
      },
      'openid-web-save',
    );
    expect(syncRes.ok).toBe(true);
    expect(server.database.cities.get(cityId)?.save_file).toBe(`saves/${cityId}/full.ctsv.gz`);
  });

  it('onWheelZoom 以 passive=false 监听画布滚轮事件、阻止默认滚动并换算画布逻辑坐标', () => {
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    let registeredHandler: ((e: WheelEvent) => void) | null = null;
    let registeredOptions: AddEventListenerOptions | undefined;
    const removeEventListener = vi.fn((type: string, fn: (e: WheelEvent) => void) => {
      if (type === 'wheel' && registeredHandler === fn) registeredHandler = null;
    });

    const canvas = {
      style: {},
      getBoundingClientRect: () => ({ left: 20, top: 40 }),
      addEventListener: (
        type: string,
        fn: (e: WheelEvent) => void,
        options?: AddEventListenerOptions,
      ) => {
        if (type === 'wheel') {
          registeredHandler = fn;
          registeredOptions = options;
        }
      },
      removeEventListener,
    } as unknown as HTMLCanvasElement;

    const platform = createWebPlatform(canvas, vi.fn());
    const received: { x: number; y: number; deltaY: number }[] = [];
    const unsub = platform.onWheelZoom((ev) => {
      received.push(ev);
    });

    expect(registeredOptions).toEqual({ passive: false });
    expect(registeredHandler).not.toBeNull();

    const preventDefault = vi.fn();
    (registeredHandler as ((e: WheelEvent) => void) | null)?.({
      clientX: 170,
      clientY: 290,
      deltaY: -120,
      preventDefault,
    } as unknown as WheelEvent);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{ x: 150, y: 250, deltaY: -120 }]);

    unsub();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(registeredHandler).toBeNull();

    // 画布缺少 addEventListener 时降级返回空注销函数。
    const minimalPlatform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
    );
    expect(() => {
      minimalPlatform.onWheelZoom(vi.fn())();
    }).not.toThrow();
  });

  it('isInEdgeGuardZone 准确判定左/右/底 16px 边缘防误触区边界', () => {
    expect(EDGE_GUARD_PX).toBe(16);
    const vp = { width: 390, height: 844 };

    // 左边缘 <= 16
    expect(isInEdgeGuardZone(0, 400, vp)).toBe(true);
    expect(isInEdgeGuardZone(16, 400, vp)).toBe(true);
    expect(isInEdgeGuardZone(17, 400, vp)).toBe(false);

    // 右边缘 >= width - 16
    expect(isInEdgeGuardZone(373, 400, vp)).toBe(false);
    expect(isInEdgeGuardZone(374, 400, vp)).toBe(true);
    expect(isInEdgeGuardZone(390, 400, vp)).toBe(true);

    // 底边缘 >= height - 16
    expect(isInEdgeGuardZone(200, 827, vp)).toBe(false);
    expect(isInEdgeGuardZone(200, 828, vp)).toBe(true);
    expect(isInEdgeGuardZone(200, 844, vp)).toBe(true);

    // 顶部与中央安全区不在边缘防误触区
    expect(isInEdgeGuardZone(200, 0, vp)).toBe(false);
    expect(isInEdgeGuardZone(200, 16, vp)).toBe(false);
  });

  it('onPointerCancel 监听 pointercancel 与 touchcancel、去重冒泡事件并正确注销', () => {
    const winHandlers = new Map<string, Set<(ev: unknown) => void>>();
    const canvasHandlers = new Map<string, Set<(ev: unknown) => void>>();
    const bindMap = (map: Map<string, Set<(ev: unknown) => void>>) => ({
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const set = map.get(type) ?? new Set();
        set.add(fn);
        map.set(type, set);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        map.get(type)?.delete(fn);
      },
    });
    const emitTo = (map: Map<string, Set<(ev: unknown) => void>>, type: string, ev: unknown) => {
      for (const fn of map.get(type) ?? []) {
        fn(ev);
      }
    };

    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      ...bindMap(winHandlers),
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const canvas = {
      style: {},
      ...bindMap(canvasHandlers),
    } as unknown as HTMLCanvasElement;

    const platform = createWebPlatform(canvas, vi.fn());
    expect(platform.safeInsets().safeAreaTop).toBe(0);

    const received: (number | null)[] = [];
    const unsub = platform.onPointerCancel((id) => {
      received.push(id);
    });

    // 同一 pointercancel 事件先经 canvas 再冒泡到 window，仅回调一次
    const pointerEvt = { pointerId: 11 };
    emitTo(canvasHandlers, 'pointercancel', pointerEvt);
    emitTo(winHandlers, 'pointercancel', pointerEvt);

    // touchcancel 逐个派发 changedTouches 的 identifier
    const touchEvt = { changedTouches: [{ identifier: 3 }, { identifier: 4 }] };
    emitTo(winHandlers, 'touchcancel', touchEvt);

    expect(received).toEqual([11, 3, 4]);

    unsub();
    expect(
      [
        winHandlers.get('pointercancel'),
        canvasHandlers.get('pointercancel'),
        winHandlers.get('touchcancel'),
        canvasHandlers.get('touchcancel'),
      ].every((set) => (set?.size ?? 0) === 0),
    ).toBe(true);
  });

  it('requestSubscribeMessage 默认返回空数组，支持注入模拟授权并容错异常', async () => {
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const defaultPlatform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
    );
    await expect(
      defaultPlatform.requestSubscribeMessage(['border_deadline', 'bankrupt_deadline']),
    ).resolves.toEqual([]);

    const injectedPlatform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
      undefined,
      {
        requestSubscribeMessage: (templates) => [...templates, 'border_deadline'],
      },
    );
    await expect(
      injectedPlatform.requestSubscribeMessage(['border_deadline', 'bankrupt_deadline']),
    ).resolves.toEqual(['border_deadline', 'bankrupt_deadline']);

    const throwingPlatform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
      undefined,
      {
        requestSubscribeMessage: () => Promise.reject(new Error('denied')),
      },
    );
    await expect(throwingPlatform.requestSubscribeMessage(['border_deadline'])).resolves.toEqual(
      [],
    );
  });

  it('激励视频模拟默认可用且返回 completed，支持动态切换三态、未配置与模拟延迟', async () => {
    vi.useFakeTimers();
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    try {
      const sampleReq = {
        adGrantId: 'adg-1',
        playerId: 'p1',
        purpose: 'video_money' as const,
      };

      // 默认配置：可用且返回 completed
      const defaultPlatform = createWebPlatform(
        { style: {} } as unknown as HTMLCanvasElement,
        vi.fn(),
      );
      expect(defaultPlatform.isRewardedVideoAdConfigured()).toBe(true);
      await expect(defaultPlatform.showRewardedVideoAd(sampleReq)).resolves.toEqual({
        status: 'completed',
      });

      // 通过 createWebRewardedAdMock 动态切换 dismissed / unavailable / configured=false / delayMs
      const adMock = createWebRewardedAdMock({ mode: 'dismissed', delayMs: 200 });
      const controlledPlatform = createWebPlatform(
        { style: {} } as unknown as HTMLCanvasElement,
        vi.fn(),
        undefined,
        { rewardedVideoAdMock: adMock },
      );
      expect(controlledPlatform.isRewardedVideoAdConfigured()).toBe(true);

      let settled = false;
      const delayedPromise = controlledPlatform.showRewardedVideoAd(sampleReq).then((res) => {
        settled = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await expect(delayedPromise).resolves.toEqual({ status: 'dismissed' });

      adMock.setConfig({ mode: 'unavailable', unavailableReason: 'show_failed', delayMs: 0 });
      await expect(controlledPlatform.showRewardedVideoAd(sampleReq)).resolves.toEqual({
        status: 'unavailable',
        reason: 'show_failed',
      });

      adMock.setConfig({ configured: false, mode: 'completed' });
      expect(controlledPlatform.isRewardedVideoAdConfigured()).toBe(false);
      await expect(controlledPlatform.showRewardedVideoAd(sampleReq)).resolves.toEqual({
        status: 'unavailable',
        reason: 'no_unit_id',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('支持 URL 邀请码冷启动解析与热切前台事件/桥接去重', () => {
    const winHandlers = new Map<string, Set<(ev: unknown) => void>>();
    const emitWin = (type: string, ev: unknown) => {
      for (const fn of winHandlers.get(type) ?? []) fn(ev);
    };
    let locationSearch = '?invite=AbCd_1234';
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 2,
      location: {
        get search() {
          return locationSearch;
        },
      },
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const set = winHandlers.get(type) ?? new Set();
        set.add(fn);
        winHandlers.set(type, set);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        winHandlers.get(type)?.delete(fn);
      },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const bridge = createWebInviteBridge();
    const platform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
      undefined,
      { inviteBridge: bridge },
    );

    expect(platform.getLaunchInviteCode()).toBe('AbCd_1234');
    locationSearch = '?invite=bad!';
    expect(platform.getLaunchInviteCode()).toBeNull();
    locationSearch = '?invite=AbCd_1234';

    const received: string[] = [];
    const unsub = platform.onReceiveInviteCode((code) => {
      received.push(code);
    });
    // 平台层不过早吞码：重复合法码均透传给上层状态机按消费结果去重，非法码忽略
    emitWin('popstate', {});
    emitWin(WEB_INVITE_CODE_EVENT, { detail: { code: 'NewCode_99' } });
    emitWin(WEB_INVITE_CODE_EVENT, { detail: { code: 'NewCode_99' } });
    emitWin(WEB_INVITE_CODE_EVENT, { detail: { code: 'short' } });
    bridge.emitReceiveInviteCode('Bridge_8888');
    bridge.emitReceiveInviteCode('Bridge_8888');
    locationSearch = '?invite=PopCode_777';
    emitWin('popstate', {});
    expect(received).toEqual([
      'AbCd_1234',
      'NewCode_99',
      'NewCode_99',
      'Bridge_8888',
      'Bridge_8888',
      'PopCode_777',
    ]);

    unsub();
    bridge.emitReceiveInviteCode('AfterUnsub_123');
    expect(received).toEqual([
      'AbCd_1234',
      'NewCode_99',
      'NewCode_99',
      'Bridge_8888',
      'Bridge_8888',
      'PopCode_777',
    ]);
    expect(winHandlers.get('popstate')?.size ?? 0).toBe(0);
    expect(winHandlers.get(WEB_INVITE_CODE_EVENT)?.size ?? 0).toBe(0);
  });

  it('支持模拟分享卡片记录与 downloadTempFile 双路径下载', async () => {
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 2,
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    };
    root.document = {
      body: makeFakeElement('body'),
      createElement: makeFakeElement,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const bridge = createWebInviteBridge();
    const fetchTempFile = vi.fn(() => Promise.resolve(new Uint8Array([9, 8, 7])));
    const downloadCloudFile = vi.fn((path: string) =>
      Promise.resolve(path === 'visit/c1/2.bin.gz' ? new Uint8Array([1, 2, 3]) : null),
    );
    const platform = createWebPlatform(
      { style: {} } as unknown as HTMLCanvasElement,
      vi.fn(),
      undefined,
      { inviteBridge: bridge, fetchTempFile, downloadCloudFile },
    );

    const shareRes = await platform.shareInviteCard({
      code: 'Share_001',
      title: '青川城邀请你来做邻居',
    });
    expect(shareRes).toEqual({ shared: true, query: 'invite=Share_001' });
    expect(bridge.getLastShare()).toMatchObject({
      code: 'Share_001',
      title: '青川城邀请你来做邻居',
      shared: true,
      query: 'invite=Share_001',
    });

    await expect(platform.downloadTempFile('https://cdn.example.com/visit.gz')).resolves.toEqual(
      new Uint8Array([9, 8, 7]),
    );
    expect(fetchTempFile).toHaveBeenCalledWith('https://cdn.example.com/visit.gz');

    // 明文 http:// 必须拒绝，不调用 fetchTempFile 或 downloadCloudFile
    await expect(platform.downloadTempFile('http://cdn.example.com/visit.gz')).rejects.toThrow(
      'HTTPS',
    );
    expect(fetchTempFile).toHaveBeenCalledTimes(1);
    expect(downloadCloudFile).not.toHaveBeenCalled();

    await expect(platform.downloadTempFile('visit/c1/2.bin.gz')).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(downloadCloudFile).toHaveBeenCalledWith('visit/c1/2.bin.gz');
  });

  it('getAppEnvVersion 支持默认值 web 与覆写，reportAnalyticsEvent 写入内存队列与回调', () => {
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    };
    const canvas = { style: {} } as unknown as HTMLCanvasElement;

    const defaultPlatform = createWebPlatform(canvas, vi.fn());
    expect(defaultPlatform.getAppEnvVersion()).toBe('web');

    const analyticsBridge = createWebAnalyticsBridge();
    const onAnalyticsEvent = vi.fn();
    const customPlatform = createWebPlatform(canvas, vi.fn(), undefined, {
      envVersion: 'trial',
      analyticsBridge,
      onAnalyticsEvent,
    });
    expect(customPlatform.getAppEnvVersion()).toBe('trial');

    customPlatform.reportAnalyticsEvent('first_tax_received', {
      duration_sec: 180,
      env_version: 'trial',
    });
    expect(analyticsBridge.getEvents()).toHaveLength(1);
    expect(analyticsBridge.getEvents()[0]).toMatchObject({
      eventName: 'first_tax_received',
      data: { duration_sec: 180, env_version: 'trial' },
    });
    expect(onAnalyticsEvent).toHaveBeenCalledTimes(1);

    analyticsBridge.clear();
    expect(analyticsBridge.getEvents()).toEqual([]);
  });
});
