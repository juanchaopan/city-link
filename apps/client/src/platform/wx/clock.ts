const CALIBRATION_MIN_WALL_MS = 5;
const MICROSECOND_RATIO_THRESHOLD = 100;
const MILLISECOND_RATIO_THRESHOLD = 10;
const MICROSECOND_TO_MS = 0.001;

export interface WxMonotonicClockDeps {
  /** 宿主已提供的原生 performance.now（单位毫秒），若存在则优先使用。 */
  readonly nativePerformanceNow?: () => number;
  /** 微信 wx.getPerformance().now()，真机返回微秒而部分开发者工具返回毫秒。 */
  readonly wxPerformanceNow?: () => number;
  /** 墙钟毫秒读数（默认 Date.now），仅用于启动期校准 wxPerformanceNow 的单位。 */
  readonly wallNow?: () => number;
}

function createNativeMonotonicClock(readNative: () => number): () => number {
  let initialized = false;
  let lastMs = 0;
  return () => {
    const current = readNative();
    if (!Number.isFinite(current)) {
      return lastMs;
    }
    if (!initialized || current > lastMs) {
      lastMs = current;
      initialized = true;
    }
    return lastMs;
  };
}

function createWallFallbackClock(readWall: () => number): () => number {
  let prevWall = readWall();
  let elapsedMs = 0;
  return () => {
    const wall = readWall();
    if (Number.isFinite(wall) && wall > prevWall) {
      elapsedMs += wall - prevWall;
    }
    if (Number.isFinite(wall)) {
      prevWall = wall;
    }
    return elapsedMs;
  };
}

interface CalibrationState {
  calibrated: boolean;
  scale: number;
  anchorRaw: number;
  anchorWall: number;
}

function tryCalibrateScale(state: CalibrationState, raw: number, wall: number): void {
  if (state.calibrated) return;
  const wallDelta = wall - state.anchorWall;
  if (wallDelta < 0) {
    state.anchorRaw = raw;
    state.anchorWall = wall;
    return;
  }
  const rawDelta = raw - state.anchorRaw;
  if (wallDelta < CALIBRATION_MIN_WALL_MS || rawDelta <= 0) return;

  const ratio = rawDelta / wallDelta;
  if (ratio >= MICROSECOND_RATIO_THRESHOLD) {
    state.scale = MICROSECOND_TO_MS;
    state.calibrated = true;
  } else if (ratio <= MILLISECOND_RATIO_THRESHOLD) {
    state.scale = 1;
    state.calibrated = true;
  } else {
    state.anchorRaw = raw;
    state.anchorWall = wall;
  }
}

/**
 * 创建微信单调毫秒时钟：
 * 1. 宿主已有原生 `performance.now` 时优先使用；
 * 2. 否则读取 `wx.getPerformance().now()`，并在启动期/首跳结合 `Date.now()` 校准微秒或毫秒单位；
 * 3. 全程保持单调非递减，防止 1000 倍单位误差与负跳变。
 */
export function createWxMonotonicClock(deps: WxMonotonicClockDeps): () => number {
  if (deps.nativePerformanceNow) {
    return createNativeMonotonicClock(deps.nativePerformanceNow);
  }
  const readWall = deps.wallNow ?? (() => Date.now());
  if (!deps.wxPerformanceNow) {
    return createWallFallbackClock(readWall);
  }

  const readWx = deps.wxPerformanceNow;
  const initialRaw = readWx();
  const initialWall = readWall();
  let initialized = Number.isFinite(initialRaw);
  const cal: CalibrationState = {
    calibrated: false,
    scale: MICROSECOND_TO_MS,
    anchorRaw: initialized ? initialRaw : Number.NaN,
    anchorWall: Number.isFinite(initialWall) ? initialWall : Number.NaN,
  };
  let prevRaw = initialized ? initialRaw : Number.NaN;
  let elapsedMs = 0;

  return () => {
    const raw = readWx();
    if (!Number.isFinite(raw)) {
      return elapsedMs;
    }
    const wall = readWall();
    if (!initialized) {
      initialized = true;
      cal.anchorRaw = raw;
      if (Number.isFinite(wall)) {
        cal.anchorWall = wall;
      }
      prevRaw = raw;
      return elapsedMs;
    }
    if (Number.isFinite(wall)) {
      if (!Number.isFinite(cal.anchorWall)) {
        cal.anchorRaw = raw;
        cal.anchorWall = wall;
      } else {
        tryCalibrateScale(cal, raw, wall);
      }
    }
    const rawStep = raw - prevRaw;
    if (rawStep > 0) {
      elapsedMs += rawStep * cal.scale;
    }
    prevRaw = raw;
    return elapsedMs;
  };
}
