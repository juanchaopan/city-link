/** 网页版探针入口（供本地桌面浏览器 / 无头回归验证）。 */

import type { ICanvas } from 'pixi.js';
import type { ClockCalibration, DeviceMeta, ProbeEnv, RawTouchSample, WorkerHandle } from './env-types';
import { round2 } from './prng';
import { startProbeApp } from './probe-app';

function createWebEnv(): ProbeEnv {
  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  document.body.appendChild(canvas);

  const touchListeners = new Set<(sample: RawTouchSample) => void>();
  let pointerDown = false;

  const emit = (type: RawTouchSample['type'], id: number, x: number, y: number): void => {
    const sample: RawTouchSample = { type, id, x, y, timeMs: performance.now() };
    for (const fn of touchListeners) fn(sample);
  };

  canvas.addEventListener('pointerdown', (e) => {
    pointerDown = true;
    emit('start', e.pointerId, e.clientX, e.clientY);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pointerDown) return;
    emit('move', e.pointerId, e.clientX, e.clientY);
  });
  canvas.addEventListener('pointerup', (e) => {
    pointerDown = false;
    emit('end', e.pointerId, e.clientX, e.clientY);
  });
  canvas.addEventListener('pointercancel', (e) => {
    pointerDown = false;
    emit('cancel', e.pointerId, e.clientX, e.clientY);
  });

  const safeInsets = () => ({
    top: 0,
    bottom: 0,
    capsuleRight: 0,
    capsuleTop: 0,
    capsuleBottom: 0,
  });

  return {
    canvas: canvas as unknown as ICanvas,
    viewport: () => ({
      width: window.innerWidth || 390,
      height: window.innerHeight || 844,
      resolution: Math.min(window.devicePixelRatio || 1, 3),
    }),
    safeInsets,
    createCanvas2D: (w, h) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      return c;
    },
    getDeviceMeta: (): DeviceMeta => ({
      runtime: 'web',
      platform: navigator.platform || 'web',
      brand: 'browser',
      model: 'desktop-web',
      system: navigator.userAgent.slice(0, 64),
      sdkVersion: 'web',
      benchmarkLevel: null,
      windowWidth: window.innerWidth || 390,
      windowHeight: window.innerHeight || 844,
      pixelRatio: window.devicePixelRatio || 1,
      safeInsets: safeInsets(),
      iOSHighPerformance: null,
      userAgent: navigator.userAgent,
    }),
    nowMs: () => performance.now(),
    calibrateClock: () =>
      new Promise<ClockCalibration>((resolve) => {
        const d0 = Date.now();
        const p0 = performance.now();
        setTimeout(() => {
          resolve({
            dateDeltaMs: Date.now() - d0,
            perfDeltaMs: round2(performance.now() - p0),
            wxPerfRawDelta: null,
            wxPerfDetectedUnit: 'unavailable',
            scaleApplied: 1,
          });
        }, 200);
      }),
    copyText: async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        console.log(text);
        return false;
      }
    },
    onRawTouch: (fn) => {
      touchListeners.add(fn);
      return () => touchListeners.delete(fn);
    },
    onHide: (fn) => {
      const h = () => {
        if (document.visibilityState === 'hidden') fn();
      };
      document.addEventListener('visibilitychange', h);
      return () => document.removeEventListener('visibilitychange', h);
    },
    onShow: (fn) => {
      const h = () => {
        if (document.visibilityState === 'visible') fn();
      };
      document.addEventListener('visibilitychange', h);
      return () => document.removeEventListener('visibilitychange', h);
    },
    onMemoryWarning: () => () => undefined,
    createWorker: (): WorkerHandle | null => {
      if (typeof Worker === 'undefined') return null;
      const w = new Worker('./web-worker.js');
      return {
        postMessage: (payload) => w.postMessage(payload),
        onMessage: (handler) => {
          w.onmessage = (ev) => handler(ev.data as Record<string, unknown>);
        },
        terminate: () => w.terminate(),
      };
    },
    getJsHeapMb: () => {
      const perf = performance as unknown as { memory?: { usedJSHeapSize?: number } };
      const bytes = perf.memory?.usedJSHeapSize;
      return typeof bytes === 'number' ? round2(bytes / (1024 * 1024)) : null;
    },
  };
}

const env = createWebEnv();
void startProbeApp(env, () => undefined).then((api) => {
  (window as unknown as Record<string, unknown>)['__PROBE_API__'] = api;
});
