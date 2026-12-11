/** 网页与微信小游戏探针共享的最小平台抽象。 */

import type { ICanvas } from 'pixi.js';

export interface SafeInsets {
  top: number;
  bottom: number;
  capsuleRight: number;
  capsuleTop: number;
  capsuleBottom: number;
}

export interface DeviceMeta {
  runtime: 'wx' | 'web';
  platform: string;
  brand: string;
  model: string;
  system: string;
  sdkVersion: string;
  benchmarkLevel: number | null;
  windowWidth: number;
  windowHeight: number;
  pixelRatio: number;
  safeInsets: SafeInsets;
  iOSHighPerformance: boolean | null;
  userAgent: string;
}

export interface RawTouchSample {
  type: 'start' | 'move' | 'end' | 'cancel';
  id: number;
  x: number;
  y: number;
  timeMs: number;
}

export interface WorkerHandle {
  postMessage(payload: Record<string, unknown>, transfer?: ArrayBuffer[]): void;
  onMessage(handler: (msg: Record<string, unknown>) => void): void;
  terminate(): void;
}

export interface ClockCalibration {
  dateDeltaMs: number;
  perfDeltaMs: number;
  wxPerfRawDelta: number | null;
  wxPerfDetectedUnit: 'ms' | 'us' | 'unavailable';
  /** 将原生时钟换算为毫秒的倍率（用于记录，不修改原环境）。 */
  scaleApplied: number;
}

export interface ProbeEnv {
  canvas: ICanvas;
  viewport(): { width: number; height: number; resolution: number };
  safeInsets(): SafeInsets;
  createCanvas2D(width: number, height: number): HTMLCanvasElement;
  getDeviceMeta(): DeviceMeta;
  nowMs(): number;
  calibrateClock(): Promise<ClockCalibration>;
  copyText(text: string): Promise<boolean>;
  onRawTouch(listener: (sample: RawTouchSample) => void): () => void;
  onHide(listener: () => void): () => void;
  onShow(listener: () => void): () => void;
  onMemoryWarning(listener: (level: number) => void): () => void;
  createWorker(): WorkerHandle | null;
  getJsHeapMb(): number | null;
}
