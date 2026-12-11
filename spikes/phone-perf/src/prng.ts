/**
 * 确定性整数 PRNG、二进制最小堆与延迟/帧率统计工具。
 * 绝不使用 Math.random、Date 或浮点超越函数，保证跨引擎逐位一致。
 */

export interface DeterministicRng {
  nextU32(): number;
  nextInt(maxExclusive: number): number;
  range(minInclusive: number, maxInclusive: number): number;
}

/** 32 位 Mulberry32 整数伪随机数发生器。 */
export function createDeterministicRng(seed: number): DeterministicRng {
  let state = seed | 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextU32,
    nextInt(maxExclusive: number): number {
      if (maxExclusive <= 1) return 0;
      return nextU32() % maxExclusive;
    },
    range(minInclusive: number, maxInclusive: number): number {
      if (maxInclusive <= minInclusive) return minInclusive;
      return minInclusive + (nextU32() % (maxInclusive - minInclusive + 1));
    },
  };
}

/** 零 GC 预分配的整数优先级队列（Dijkstra 专用）。 */
export class IntPriorityQueue {
  private readonly keys: Int32Array;
  private readonly nodes: Int32Array;
  private length = 0;

  constructor(capacity: number) {
    this.keys = new Int32Array(capacity);
    this.nodes = new Int32Array(capacity);
  }

  get size(): number {
    return this.length;
  }

  clear(): void {
    this.length = 0;
  }

  push(key: number, node: number): void {
    let i = this.length++;
    const keys = this.keys;
    const nodes = this.nodes;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent]! <= key) break;
      keys[i] = keys[parent]!;
      nodes[i] = nodes[parent]!;
      i = parent;
    }
    keys[i] = key;
    nodes[i] = node;
  }

  popNode(): number {
    const keys = this.keys;
    const nodes = this.nodes;
    const topNode = nodes[0]!;
    const last = --this.length;
    if (last > 0) {
      const lastKey = keys[last]!;
      const lastNode = nodes[last]!;
      let i = 0;
      const half = last >> 1;
      while (i < half) {
        let child = (i << 1) + 1;
        const right = child + 1;
        if (right < last && keys[right]! < keys[child]!) {
          child = right;
        }
        if (lastKey <= keys[child]!) break;
        keys[i] = keys[child]!;
        nodes[i] = nodes[child]!;
        i = child;
      }
      keys[i] = lastKey;
      nodes[i] = lastNode;
    }
    return topNode;
  }
}

export interface SampleSummary {
  count: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  avg: number;
}

export function percentile(sorted: readonly number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * ratio)),
  );
  return sorted[idx]!;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function summarizeSamples(values: readonly number[]): SampleSummary {
  if (values.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, max: 0, avg: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i]!;
  }
  return {
    count: sorted.length,
    min: round2(sorted[0]!),
    p50: round2(percentile(sorted, 0.5)),
    p95: round2(percentile(sorted, 0.95)),
    max: round2(sorted[sorted.length - 1]!),
    avg: round2(sum / sorted.length),
  };
}
