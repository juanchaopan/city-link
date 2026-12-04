const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 10_000;

export interface RateLimiterOptions {
  windowMs?: number;
  maxBuckets?: number;
}

export interface RateLimiter {
  checkAndRecord(openidHash: string, limitPerMin: number, nowMs: number): boolean;
  size(): number;
  clear(): void;
}

function pruneExpiredTimestamps(timestamps: number[], cutoff: number): number[] {
  let firstValid = 0;
  while (firstValid < timestamps.length && (timestamps[firstValid] ?? 0) <= cutoff) {
    firstValid += 1;
  }
  return firstValid === 0 ? timestamps : timestamps.slice(firstValid);
}

function evictOverflowBuckets(
  buckets: Map<string, number[]>,
  maxBuckets: number,
  cutoff: number,
): void {
  for (const [key, list] of buckets) {
    const latest = list[list.length - 1] ?? 0;
    if (list.length === 0 || latest <= cutoff) {
      buckets.delete(key);
    }
  }
  while (buckets.size >= maxBuckets) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }
}

/**
 * 基于 openidHash 的云函数实例内存滑窗限流器（ADR-0013）。
 *
 * 60 秒滑窗统计，桶容量默认 10,000；满容量时先清过期桶，仍满再淘汰最旧桶。
 * 纯 JS 实现，不依赖 Node 专有 API，亦不记录明文 openid。
 */
export function createSlidingWindowRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const windowMs = Math.max(1, options.windowMs ?? DEFAULT_WINDOW_MS);
  const maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
  const buckets = new Map<string, number[]>();

  return {
    checkAndRecord(openidHash, limitPerMin, nowMs) {
      const cutoff = nowMs - windowMs;
      const existing = buckets.get(openidHash);
      const active = existing ? pruneExpiredTimestamps(existing, cutoff) : [];

      if (active.length >= limitPerMin) {
        if (active.length > 0) {
          buckets.delete(openidHash);
          buckets.set(openidHash, active);
        } else {
          buckets.delete(openidHash);
        }
        return false;
      }

      if (!existing && buckets.size >= maxBuckets) {
        evictOverflowBuckets(buckets, maxBuckets, cutoff);
      }

      active.push(nowMs);
      buckets.delete(openidHash);
      buckets.set(openidHash, active);
      return true;
    },

    size: () => buckets.size,
    clear: () => {
      buckets.clear();
    },
  };
}
