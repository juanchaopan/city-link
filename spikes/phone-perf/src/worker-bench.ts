/**
 * wx.createWorker / Web Worker 传类型数组往返耗时实测（回答 ADR-0003 是否搬进 Worker）。
 * 测试 4 KB（增量变化帧）、64 KB、512 KB 与 4 MB（全城状态）各 10 次往返的 P50 / P95 延迟。
 */

import type { ProbeEnv } from './env-types';
import { round2, summarizeSamples } from './prng';
import type { SampleSummary } from './prng';

export interface WorkerPayloadResult {
  bytes: number;
  label: string;
  roundTripMs: SampleSummary;
  checksumOk: boolean;
}

export interface WorkerBenchmarkReport {
  supported: boolean;
  error: string | null;
  results: WorkerPayloadResult[];
}

export async function benchmarkWorkerTransfer(env: ProbeEnv): Promise<WorkerBenchmarkReport> {
  let handle = null;
  try {
    handle = env.createWorker();
  } catch (err) {
    return {
      supported: false,
      error: err instanceof Error ? err.message : String(err),
      results: [],
    };
  }
  if (!handle) {
    return { supported: false, error: '当前环境未启用 Worker', results: [] };
  }

  const worker = handle;
  const sizes: readonly [number, string][] = [
    [4 * 1024, '4 KB（增量变化帧）'],
    [64 * 1024, '64 KB（局部重算）'],
    [512 * 1024, '512 KB（交通/环境场）'],
    [4 * 1024 * 1024, '4 MB（全城模拟状态）'],
  ];

  const results: WorkerPayloadResult[] = [];
  let seq = 1;
  let pendingResolve: ((msg: Record<string, unknown>) => void) | null = null;

  worker.onMessage((msg) => {
    const r = pendingResolve;
    pendingResolve = null;
    r?.(msg);
  });

  const roundTrip = (bytes: number): Promise<{ ms: number; ok: boolean }> =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const buf = new ArrayBuffer(bytes);
      const u32 = new Uint32Array(buf);
      let expectedXor = 0;
      const step = Math.max(1, u32.length >> 10);
      for (let i = 0; i < u32.length; i += step) {
        const val = (id * 2654435761 + i) >>> 0;
        u32[i] = val;
        expectedXor = (expectedXor ^ val) >>> 0;
      }

      const timer = setTimeout(() => {
        pendingResolve = null;
        reject(new Error(`Worker 响应超时 (${String(bytes)}B)`));
      }, 8_000);

      const t0 = env.nowMs();
      pendingResolve = (msg) => {
        clearTimeout(timer);
        const dt = round2(env.nowMs() - t0);
        resolve({ ms: dt, ok: msg['id'] === id && msg['xor'] === expectedXor });
      };

      worker.postMessage({ id, buf, step });
    });

  try {
    // 预热 1 次
    await roundTrip(1024);

    for (const [bytes, label] of sizes) {
      const samples: number[] = [];
      let allOk = true;
      const rounds = bytes >= 4 * 1024 * 1024 ? 5 : 10;
      for (let i = 0; i < rounds; i++) {
        const r = await roundTrip(bytes);
        samples.push(r.ms);
        if (!r.ok) allOk = false;
      }
      results.push({
        bytes,
        label,
        roundTripMs: summarizeSamples(samples),
        checksumOk: allOk,
      });
    }
    return { supported: true, error: null, results };
  } catch (err) {
    return {
      supported: false,
      error: err instanceof Error ? err.message : String(err),
      results,
    };
  } finally {
    worker.terminate();
  }
}
