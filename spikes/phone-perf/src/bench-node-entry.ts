/**
 * Node 端基线探针入口：运行地形生成、1 万栋楼满城构建、交通分配、离线 8 小时补算、
 * 存档大小实测与跨引擎金标准哈希，并输出 JSON 基线与 golden-expected.ts。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { benchmarkOfflineCatchup } from './bench-offline';
import { benchmarkSaveSize } from './bench-save';
import { benchmarkTraffic } from './bench-traffic';
import { buildFullCityFixture } from './city-fixture';
import { runGoldenComparison } from './golden-hash';
import { round2 } from './prng';

const nowMs = () => performance.now();

const tFixture0 = nowMs();
const fixture = buildFullCityFixture();
const fixtureBuildMs = round2(nowMs() - tFixture0);

const traffic = benchmarkTraffic(fixture, nowMs);
const save = benchmarkSaveSize(
  fixture,
  traffic.standardEdgeLoad,
  traffic.standardZoneTravelTime,
  nowMs,
);
const offline = benchmarkOfflineCatchup(fixture, nowMs);
const golden = runGoldenComparison(
  fixture,
  save.coreCtsvV1.saveHash,
  traffic.standard256x3.hash,
  offline.hash,
  nowMs,
);

const report = {
  runtime: {
    engine: 'node',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
    timestamp: new Date().toISOString(),
  },
  fixtureBuildMs,
  terrainGzBytes: fixture.terrainGzBytes.byteLength,
  traffic: {
    nodeCount: traffic.nodeCount,
    edgeCount: traffic.edgeCount,
    standard256x3: traffic.standard256x3,
    fallback256x2: traffic.fallback256x2,
    fallback64x3: traffic.fallback64x3,
  },
  offline,
  save,
  golden: {
    hashes: golden.hashes,
    elapsedMs: golden.elapsedMs,
  },
};

const outDir = path.resolve('spikes/phone-perf/out');
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, 'node-baseline.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

// 同步写入预生成的地形 gzip 字节（供客户端快速加载，避免手机端跑服务端地形生成器）
const terrainB64 = Buffer.from(fixture.terrainGzBytes).toString('base64');
writeFileSync(
  path.resolve('spikes/phone-perf/src/terrain-asset.ts'),
  `/** 预生成的 256×256 确定性地形（seed=20261210，与 Node 基线逐字节一致）。 */\nexport const PREBUILT_TERRAIN_GZ_BASE64 = ${JSON.stringify(terrainB64)};\n`,
  'utf8',
);

// 写入 Node 金标准哈希供真机探针实时比对
writeFileSync(
  path.resolve('spikes/phone-perf/src/golden-expected.ts'),
  `/** 由 Node 基线运行自动生成的金标准哈希（供真机实时比对）。 */\nexport interface GoldenHashes {\n  fixedMath: string;\n  saveCodec: string;\n  syncVerify: string;\n  terrainCodec: string;\n  traffic: string;\n  offlineCatchup: string;\n  master: string;\n}\n\nexport const NODE_GOLDEN_HASHES: GoldenHashes | null = ${JSON.stringify(golden.hashes, null, 2)};\n`,
  'utf8',
);

console.log(JSON.stringify(report, null, 2));
