// 单线程分阶段耗时剖析、内存峰值、压缩体积与 Worker CPU 竞争对照实验（模拟微信云函数低核配额）。

import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { createCountry } from './country.mjs';
import { DEFAULT_PARAMS, generateSlot } from './terrain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(HERE, 'out', 'bench.json');

function quantile(arr, q) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function parseArgs(argv) {
  const opts = {
    slots: 32,
    contentionSlots: 16,
    burners: Math.max(4, cpus().length * 2),
    params: { ...DEFAULT_PARAMS },
  };
  let bridgeExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slots') opts.slots = Number(argv[++i]);
    else if (a === '--contention-slots') opts.contentionSlots = Number(argv[++i]);
    else if (a === '--burners') opts.burners = Number(argv[++i]);
    else if (a === '--levels') opts.params.heightLevels = Number(argv[++i]);
    else if (a === '--slope-run') opts.params.slopeRun = Number(argv[++i]);
    else if (a === '--river-width') opts.params.riverWidth = Number(argv[++i]);
    else if (a === '--bridge-span') {
      opts.params.maxBridgeSpan = Number(argv[++i]);
      bridgeExplicit = true;
    }
  }
  if (!bridgeExplicit) opts.params.maxBridgeSpan = opts.params.riverWidth + 2;
  return opts;
}

function runBatch(count, seed, params, measureProfile) {
  const country = createCountry(seed, { N: params.N });
  const stageSums = {
    boundary: 0,
    coast: 0,
    riverRoute: 0,
    riverCarve: 0,
    lakes: 0,
    heightAndPropagate: 0,
    forestAndMineral: 0,
    edgeAndScore: 0,
    verify: 0,
    pack: 0,
  };
  const totalTimes = [];
  const rawSizes = [];
  const gzipSizes = [];
  const brotliSizes = [];

  let peakRss = process.memoryUsage().rss;
  let peakHeapUsed = process.memoryUsage().heapUsed;
  let attemptsSum = 0;

  const limit = Math.min(count, country.slots.length);
  for (let i = 0; i < limit; i++) {
    const slot = country.slots[i];
    const res = generateSlot(country, slot, params, { profile: measureProfile, pack: true });
    totalTimes.push(res.timings.totalMs);
    attemptsSum += res.attempts;

    if (measureProfile && res.timings.stages) {
      for (const k of Object.keys(stageSums)) {
        stageSums[k] += res.timings.stages[k];
      }
      rawSizes.push(res.packed.length);
      gzipSizes.push(gzipSync(res.packed, { level: 6 }).length);
      brotliSizes.push(
        brotliCompressSync(res.packed, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        }).length,
      );
    }

    const mem = process.memoryUsage();
    if (mem.rss > peakRss) peakRss = mem.rss;
    if (mem.heapUsed > peakHeapUsed) peakHeapUsed = mem.heapUsed;
  }

  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const stagesAvgMs = {};
  for (const k of Object.keys(stageSums)) {
    stagesAvgMs[k] = Number((stageSums[k] / limit).toFixed(2));
  }

  return {
    slots: limit,
    avgAttempts: Number((attemptsSum / limit).toFixed(2)),
    ms: {
      avg: Number(avg(totalTimes).toFixed(2)),
      p50: Number(quantile(totalTimes, 0.5).toFixed(2)),
      p95: Number(quantile(totalTimes, 0.95).toFixed(2)),
      max: Number(Math.max(...totalTimes).toFixed(2)),
    },
    stagesAvgMs: measureProfile ? stagesAvgMs : undefined,
    memoryPeakMB: {
      rss: Number((peakRss / 1024 / 1024).toFixed(1)),
      heapUsed: Number((peakHeapUsed / 1024 / 1024).toFixed(1)),
    },
    fileSizeKB: measureProfile
      ? {
          rawKB: Number((avg(rawSizes) / 1024).toFixed(2)),
          gzipAvgKB: Number((avg(gzipSizes) / 1024).toFixed(2)),
          gzipMaxKB: Number((Math.max(...gzipSizes) / 1024).toFixed(2)),
          brotliAvgKB: Number((avg(brotliSizes) / 1024).toFixed(2)),
          brotliMaxKB: Number((Math.max(...brotliSizes) / 1024).toFixed(2)),
        }
      : undefined,
  };
}

async function runContention(opts) {
  const burnerCode = `
    let x = 0x12345678;
    const buf = new Int32Array(65536);
    for (;;) {
      for (let i = 0; i < 65536; i++) {
        x = (Math.imul(x ^ (x >>> 15), 0x85ebca6b) + i) | 0;
        buf[i] = x;
      }
    }
  `;

  const workers = [];
  for (let i = 0; i < opts.burners; i++) {
    workers.push(new Worker(burnerCode, { eval: true }));
  }

  // 等待干扰线程完全拉满 CPU
  await new Promise((r) => setTimeout(r, 800));
  const t0 = performance.now();
  const loaded = runBatch(opts.contentionSlots, 7777, opts.params, false);
  const wallMs = performance.now() - t0;

  await Promise.all(workers.map((w) => w.terminate()));
  return {
    burners: opts.burners,
    wallMs: Number(wallMs.toFixed(1)),
    ...loaded,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cpuInfo = cpus();
  console.log(`CPU: ${cpuInfo[0]?.model || 'unknown'} (${cpuInfo.length} threads), Node ${process.version}`);
  console.log(`Params:`, JSON.stringify(opts.params));

  // 预热 V8 JIT
  runBatch(4, 123, opts.params, false);

  console.log(`\n1) Single-thread stage profiling (${opts.slots} slots)...`);
  const singleThread = runBatch(opts.slots, 7777, opts.params, true);

  console.log('Stage Breakdown (avg ms / slot):');
  for (const [stage, ms] of Object.entries(singleThread.stagesAvgMs)) {
    console.log(`  ${stage.padEnd(20)}: ${String(ms.toFixed(2)).padStart(6)} ms`);
  }
  console.log(
    `Total ms/slot: avg=${singleThread.ms.avg}, P50=${singleThread.ms.p50}, P95=${singleThread.ms.p95}, Max=${singleThread.ms.max}`,
  );
  console.log(
    `Memory peak: RSS=${singleThread.memoryPeakMB.rss} MB, heapUsed=${singleThread.memoryPeakMB.heapUsed} MB`,
  );
  console.log(
    `File size: raw=${singleThread.fileSizeKB.rawKB} KB, gzip=${singleThread.fileSizeKB.gzipAvgKB} KB, brotli=${singleThread.fileSizeKB.brotliAvgKB} KB`,
  );

  console.log(`\n2) Quiet baseline (${opts.contentionSlots} slots) vs CPU contention (${opts.burners} worker threads)...`);
  const quiet = runBatch(opts.contentionSlots, 7777, opts.params, false);
  const contended = await runContention(opts);

  const p50Amp = Number((contended.ms.p50 / (quiet.ms.p50 || 1)).toFixed(2));
  const p95Amp = Number((contended.ms.p95 / (quiet.ms.p95 || 1)).toFixed(2));
  const maxAmp = Number((contended.ms.max / (quiet.ms.max || 1)).toFixed(2));

  console.log(`Quiet    : P50=${quiet.ms.p50}ms, P95=${quiet.ms.p95}ms, Max=${quiet.ms.max}ms`);
  console.log(`Contended: P50=${contended.ms.p50}ms, P95=${contended.ms.p95}ms, Max=${contended.ms.max}ms`);
  console.log(`Amplification: P50=${p50Amp}x, P95=${p95Amp}x, Max=${maxAmp}x`);

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    cpu: {
      model: cpuInfo[0]?.model || 'unknown',
      logicalCores: cpuInfo.length,
    },
    params: opts.params,
    singleThread,
    contention: {
      quiet,
      contended,
      amplification: { p50: p50Amp, p95: p95Amp, max: maxAmp },
      cloudbaseEstimateMs: {
        // 按弱 CPU 4x ~ 8x 保守估算单块与 4 块分段任务耗时
        singleSlotP95At4x: Number((singleThread.ms.p95 * 4).toFixed(0)),
        singleSlotP95At8x: Number((singleThread.ms.p95 * 8).toFixed(0)),
        chunk4SlotsAt8x: Number((singleThread.ms.avg * 4 * 8).toFixed(0)),
      },
    },
  };

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nSaved benchmark report to ${OUT_PATH}`);
}

main();
