/**
 * 微信小游戏真机探针入口。
 * 复用 apps/client/src/platform/wx 的最小 DOM 补丁与 Pixi unsafe-eval，
 * 并额外校准 wx.getPerformance().now() 真实单位（微秒 vs 毫秒）。
 */

// --- 必须在导入 Pixi 之前初始化微信全局环境 ---
const root = globalThis as unknown as Record<string, unknown>;
const wxAny = wx as unknown as Record<string, unknown>;
const windowInfo = wx.getWindowInfo();
const screenCanvas = wx.createCanvas() as WechatMinigame.Canvas & Record<string, unknown>;
screenCanvas.width = windowInfo.windowWidth * windowInfo.pixelRatio;
screenCanvas.height = windowInfo.windowHeight * windowInfo.pixelRatio;
screenCanvas.style ??= {};
screenCanvas.addEventListener ??= () => undefined;
screenCanvas.removeEventListener ??= () => undefined;
screenCanvas.isConnected = true;
screenCanvas.getBoundingClientRect = () => ({
  left: 0,
  top: 0,
  x: 0,
  y: 0,
  width: windowInfo.windowWidth,
  height: windowInfo.windowHeight,
  right: windowInfo.windowWidth,
  bottom: windowInfo.windowHeight,
});

const wxPerf = typeof wx.getPerformance === 'function' ? wx.getPerformance() : null;
// 先检测是否已有全局 performance.now；若无则暂按 Date.now 兜底，随后在校准阶段精确测量 wxPerf 单位
let perfScale = 1;
const hasGlobalPerf =
  typeof (root['performance'] as { now?: unknown } | undefined)?.now === 'function';
if (!hasGlobalPerf) {
  root['performance'] = {
    now: () => (wxPerf ? wxPerf.now() * perfScale : Date.now()),
  };
}
root['navigator'] ??= { userAgent: 'Mozilla/5.0 (Linux; Android 13; Mobile) wechat-minigame' };
root['document'] ??= { addEventListener: () => undefined, removeEventListener: () => undefined };
root['addEventListener'] ??= () => undefined;
root['removeEventListener'] ??= () => undefined;

// --- 导入 PixiJS v8 unsafe-eval 与自定义微信 Adapter ---
import 'pixi.js/unsafe-eval';
import { DOMAdapter } from 'pixi.js';
import type { Adapter, ICanvas, ICanvasRenderingContext2D } from 'pixi.js';
import type {
  ClockCalibration,
  DeviceMeta,
  ProbeEnv,
  RawTouchSample,
  SafeInsets,
  WorkerHandle,
} from './env-types';
import { round2 } from './prng';
import { startProbeApp } from './probe-app';

const webGl1Probe = {
  [Symbol.hasInstance]: (context: object) => !('createVertexArray' in context),
};

const wxProbeAdapter: Adapter = {
  createCanvas(width, height) {
    const c = wx.createCanvas() as unknown as ICanvas;
    if (width) c.width = width;
    if (height) c.height = height;
    return c;
  },
  createImage: () => wx.createImage() as unknown as HTMLImageElement,
  getCanvasRenderingContext2D: () =>
    ({ prototype: {} }) as unknown as new () => ICanvasRenderingContext2D,
  getWebGLRenderingContext: () => webGl1Probe as unknown as typeof WebGLRenderingContext,
  getNavigator: () => navigator,
  getBaseUrl: () => '',
  getFontFaceSet: () => null,
  fetch: () => Promise.reject(new Error('探针不使用网络 fetch')),
  parseXML: () => {
    throw new Error('微信环境不支持 XML');
  },
};

DOMAdapter.set(wxProbeAdapter);

function getSafeInsets(): SafeInsets {
  const { safeArea, windowWidth, windowHeight } = windowInfo;
  const menu = wx.getMenuButtonBoundingClientRect();
  return {
    top: Math.max(safeArea.top, menu.bottom),
    bottom: Math.max(0, windowHeight - safeArea.bottom),
    capsuleRight: Math.max(0, windowWidth - menu.left),
    capsuleTop: menu.top,
    capsuleBottom: menu.bottom,
  };
}

function readDeviceMeta(): DeviceMeta {
  const devFn = wxAny['getDeviceInfo'] as (() => Record<string, unknown>) | undefined;
  const appFn = wxAny['getAppBaseInfo'] as (() => Record<string, unknown>) | undefined;
  const dev = typeof devFn === 'function' ? devFn() : {};
  const appBase = typeof appFn === 'function' ? appFn() : {};
  return {
    runtime: 'wx',
    platform: String(dev['platform'] ?? 'unknown'),
    brand: String(dev['brand'] ?? 'unknown'),
    model: String(dev['model'] ?? 'unknown'),
    system: String(dev['system'] ?? 'unknown'),
    sdkVersion: String(appBase['SDKVersion'] ?? 'unknown'),
    benchmarkLevel: typeof dev['benchmarkLevel'] === 'number' ? dev['benchmarkLevel'] : null,
    windowWidth: windowInfo.windowWidth,
    windowHeight: windowInfo.windowHeight,
    pixelRatio: windowInfo.pixelRatio,
    safeInsets: getSafeInsets(),
    iOSHighPerformance: true,
    userAgent: String(navigator.userAgent ?? ''),
  };
}

// 统一用高精度且经过单位校准的毫秒时钟
let calibratedUnit: 'ms' | 'us' | 'unavailable' = 'unavailable';
let globalPerfScale = 1;

function monotonicMs(): number {
  if (hasGlobalPerf) {
    return (root['performance'] as { now: () => number }).now() * globalPerfScale;
  }
  if (wxPerf) {
    return wxPerf.now() * perfScale;
  }
  return Date.now();
}

function runClockCalibration(delayMs: number): Promise<ClockCalibration> {
  return new Promise<ClockCalibration>((resolve) => {
    const d0 = Date.now();
    const p0 = hasGlobalPerf ? (root['performance'] as { now: () => number }).now() : d0;
    const w0 = wxPerf ? wxPerf.now() : null;
    setTimeout(() => {
      const dateDelta = Date.now() - d0;
      const rawPerfDelta = hasGlobalPerf
        ? (root['performance'] as { now: () => number }).now() - p0
        : dateDelta;
      if (hasGlobalPerf && dateDelta > 0) {
        globalPerfScale = rawPerfDelta / dateDelta > 200 ? 0.001 : 1;
      }
      const wxRaw = wxPerf && w0 !== null ? wxPerf.now() - w0 : null;
      if (wxRaw !== null && dateDelta > 0) {
        const ratio = wxRaw / dateDelta;
        if (ratio > 200) {
          calibratedUnit = 'us';
          perfScale = 0.001;
        } else {
          calibratedUnit = 'ms';
          perfScale = 1;
        }
      }
      resolve({
        dateDeltaMs: dateDelta,
        perfDeltaMs: round2(rawPerfDelta * globalPerfScale),
        wxPerfRawDelta: wxRaw !== null ? round2(wxRaw) : null,
        wxPerfDetectedUnit: calibratedUnit,
        scaleApplied: hasGlobalPerf ? globalPerfScale : perfScale,
      });
    }, delayMs);
  });
}

function createWxProbeEnv(): ProbeEnv {
  return {
    canvas: screenCanvas as unknown as ICanvas,
    viewport: () => ({
      width: windowInfo.windowWidth,
      height: windowInfo.windowHeight,
      resolution: windowInfo.pixelRatio,
    }),
    safeInsets: getSafeInsets,
    createCanvas2D: (w, h) => {
      const c = wx.createCanvas() as unknown as HTMLCanvasElement;
      c.width = w;
      c.height = h;
      return c;
    },
    getDeviceMeta: readDeviceMeta,
    nowMs: monotonicMs,
    calibrateClock: () => runClockCalibration(250),
    copyText: (text) =>
      new Promise<boolean>((resolve) => {
        wx.setClipboardData({
          data: text,
          success: () => resolve(true),
          fail: () => resolve(false),
        });
      }),
    onRawTouch: (listener) => {
      const dispatch =
        (type: RawTouchSample['type']) => (ev: WechatMinigame.OnTouchStartListenerResult) => {
          const now = monotonicMs();
          for (const t of ev.changedTouches) {
            listener({
              type,
              id: t.identifier,
              x: t.clientX,
              y: t.clientY,
              timeMs: now,
            });
          }
        };
      const onStart = dispatch('start');
      const onMove = dispatch('move');
      const onEnd = dispatch('end');
      const onCancel = dispatch('cancel');
      wx.onTouchStart(onStart);
      wx.onTouchMove(onMove);
      wx.onTouchEnd(onEnd);
      wx.onTouchCancel(onCancel);
      return () => {
        wx.offTouchStart(onStart);
        wx.offTouchMove(onMove);
        wx.offTouchEnd(onEnd);
        wx.offTouchCancel(onCancel);
      };
    },
    onHide: (listener) => {
      wx.onHide(listener);
      return () => wx.offHide(listener);
    },
    onShow: (listener) => {
      wx.onShow(listener);
      return () => wx.offShow(listener);
    },
    onMemoryWarning: (listener) => {
      const cb = (res: { level: number }) => listener(res.level);
      if (typeof wx.onMemoryWarning === 'function') {
        wx.onMemoryWarning(cb);
        return () => {
          if (typeof wx.offMemoryWarning === 'function') {
            wx.offMemoryWarning(cb);
          }
        };
      }
      return () => undefined;
    },
    createWorker: (): WorkerHandle | null => {
      const createFn = wxAny['createWorker'] as
        | ((scriptPath: string, opts?: Record<string, unknown>) => {
            postMessage: (msg: Record<string, unknown>) => void;
            onMessage: (cb: (msg: Record<string, unknown>) => void) => void;
            terminate: () => void;
          })
        | undefined;
      if (typeof createFn !== 'function') return null;
      const w = createFn('workers/sim-worker.js');
      return {
        postMessage: (payload) => w.postMessage(payload),
        onMessage: (handler) => w.onMessage(handler),
        terminate: () => w.terminate(),
      };
    },
    getJsHeapMb: () => null,
  };
}

// 保持屏幕常亮便于连续测量
if (typeof wx.setKeepScreenOn === 'function') {
  wx.setKeepScreenOn({ keepScreenOn: true });
}

const env = createWxProbeEnv();
void runClockCalibration(120)
  .then(() => startProbeApp(env, () => undefined))
  .catch((err: unknown) => {
    console.error('探针启动失败:', err);
  });
