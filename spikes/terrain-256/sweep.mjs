// 256×256 地形参数扫描：高度层(4/5/6) × 一层坡占格(1/2) × 通航河宽(4/5/6) 对比汇总。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createCountry } from './country.mjs';
import { DEFAULT_PARAMS, generateSlot } from './terrain.mjs';
import { verifyCountry } from './verify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(HERE, 'out', 'sweep.json');

function quantile(arr, q) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function parseArgs(argv) {
  const opts = {
    countries: 1, // 每组参数跑几个完整 4 地区国家（1 国家 = 64 个 256×256 位置）
    quick: false,
    seedBase: 100,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--countries') opts.countries = Number(argv[++i]);
    else if (argv[i] === '--quick') opts.quick = true;
    else if (argv[i] === '--seed') opts.seedBase = Number(argv[++i]);
  }
  return opts;
}

function runCombo(combo, countriesCount, seedBase) {
  const params = {
    ...DEFAULT_PARAMS,
    heightLevels: combo.heightLevels,
    slopeRun: combo.slopeRun,
    riverWidth: combo.riverWidth,
    maxBridgeSpan: combo.riverWidth + 2,
  };

  let totalSlots = 0;
  let passedSlots = 0;
  let retriedSlots = 0;
  let totalAttempts = 0;
  let countryChecksOk = 0;
  let seamErrors = 0;

  let buildableSum = 0;
  let buildableMin = 1;
  let flatSum = 0;
  let slopeSum = 0;
  let hillSum = 0;
  let saddleSum = 0;
  let waterSum = 0;
  let forestSum = 0;
  let mineralSum = 0;
  let maxBestSpan = 0;
  let maxOrthoSpan = 0;
  let maxNonJunctionOrthoSpan = 0;
  let maxBridgeGap = 0;
  let bridgeGapSum = 0;
  let loopsSum = 0;
  let sharpPer100Sum = 0;
  let maxStraightMax = 0;
  let gzipBytesSum = 0;
  const times = [];

  for (let ci = 0; ci < countriesCount; ci++) {
    const country = createCountry(seedBase + ci * 97, { N: params.N });
    const genMap = new Map();

    for (const slot of country.slots) {
      const res = generateSlot(country, slot, params);
      genMap.set(slot.id, res.data);
      totalSlots++;
      totalAttempts += res.attempts;
      if (res.attempts > 1) retriedSlots++;
      if (res.report.ok) passedSlots++;

      const m = res.report.metrics;
      buildableSum += m.buildableRatio;
      if (m.buildableRatio < buildableMin) buildableMin = m.buildableRatio;
      flatSum += m.flatRatio;
      slopeSum += m.slopeRatio;
      hillSum += m.hillRatio;
      saddleSum += m.saddleTiles;
      waterSum += m.waterRatio;
      forestSum += m.forestRatio;
      mineralSum += m.mineralRatio;
      if (m.maxBestSpan > maxBestSpan) maxBestSpan = m.maxBestSpan;
      if (m.maxOrthoSpan > maxOrthoSpan) maxOrthoSpan = m.maxOrthoSpan;
      if (m.maxNonJunctionOrthoSpan > maxNonJunctionOrthoSpan) maxNonJunctionOrthoSpan = m.maxNonJunctionOrthoSpan;
      if (m.maxBridgeGap > maxBridgeGap) maxBridgeGap = m.maxBridgeGap;
      bridgeGapSum += m.maxBridgeGap;
      loopsSum += m.riverLook.loops;
      sharpPer100Sum += m.riverLook.sharpPer100;
      if (m.riverLook.maxStraight > maxStraightMax) maxStraightMax = m.riverLook.maxStraight;

      times.push(res.timings.totalMs);
      gzipBytesSum += gzipSync(res.packed, { level: 6 }).length;
    }

    const vc = verifyCountry(country, genMap, params);
    if (vc.ok) countryChecksOk++;
    seamErrors += vc.heightSeamViolations + vc.waterSeamViolations + vc.navSeamViolations + vc.edgeBuildableMismatch;
  }

  return {
    params: {
      heightLevels: params.heightLevels,
      slopeRun: params.slopeRun,
      riverWidth: params.riverWidth,
      maxBridgeSpan: params.maxBridgeSpan,
    },
    slots: totalSlots,
    passRate: Number(((passedSlots * 100) / totalSlots).toFixed(2)),
    hardFailures: totalSlots - passedSlots,
    retryRate: Number(((retriedSlots * 100) / totalSlots).toFixed(2)),
    avgAttempts: Number((totalAttempts / totalSlots).toFixed(2)),
    countryChecksOk,
    countries: countriesCount,
    seamErrors,
    buildableAvgPct: Number(((buildableSum * 100) / totalSlots).toFixed(2)),
    buildableMinPct: Number((buildableMin * 100).toFixed(2)),
    flatAvgPct: Number(((flatSum * 100) / totalSlots).toFixed(2)),
    slopeAvgPct: Number(((slopeSum * 100) / totalSlots).toFixed(2)),
    hillAvgPct: Number(((hillSum * 100) / totalSlots).toFixed(2)),
    saddleAvg: Number((saddleSum / totalSlots).toFixed(2)),
    waterAvgPct: Number(((waterSum * 100) / totalSlots).toFixed(2)),
    forestAvgPct: Number(((forestSum * 100) / totalSlots).toFixed(2)),
    mineralAvgPct: Number(((mineralSum * 100) / totalSlots).toFixed(2)),
    maxBestSpan,
    maxNonJunctionOrthoSpan,
    maxOrthoSpan,
    recommendedBridgeSpan: Math.max(params.riverWidth + 2, maxBestSpan),
    avgBridgeGap: Number((bridgeGapSum / totalSlots).toFixed(1)),
    maxBridgeGap,
    riverLoopsTotal: loopsSum,
    riverSharpPer100Avg: Number((sharpPer100Sum / totalSlots).toFixed(3)),
    riverMaxStraightMax: maxStraightMax,
    msP50: Number(quantile(times, 0.5).toFixed(1)),
    msP95: Number(quantile(times, 0.95).toFixed(1)),
    msMax: Number(Math.max(...times).toFixed(1)),
    gzipAvgKB: Number((gzipBytesSum / totalSlots / 1024).toFixed(2)),
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const combos = opts.quick
    ? [
        { heightLevels: 4, slopeRun: 1, riverWidth: 4 },
        { heightLevels: 5, slopeRun: 1, riverWidth: 4 },
        { heightLevels: 5, slopeRun: 1, riverWidth: 5 },
        { heightLevels: 5, slopeRun: 2, riverWidth: 5 },
        { heightLevels: 5, slopeRun: 1, riverWidth: 6 },
        { heightLevels: 6, slopeRun: 1, riverWidth: 5 },
      ]
    : [4, 5, 6].flatMap((heightLevels) =>
        [1, 2].flatMap((slopeRun) =>
          [4, 5, 6].map((riverWidth) => ({ heightLevels, slopeRun, riverWidth })),
        ),
      );

  console.log(
    `Running parameter sweep (${combos.length} combinations × ${opts.countries * 64} slots each)...`,
  );
  console.log(
    'Lvl | Run | W | Span | Pass%  | Retry% | FlatAvg/Min   | Slope% | Hill% | Water% | Span(8/NJ) | GapAvg/Max | Loops | P50/P95ms   | GzipKB',
  );
  console.log('-'.repeat(138));

  const results = [];
  for (const combo of combos) {
    const row = runCombo(combo, opts.countries, opts.seedBase);
    results.push(row);
    console.log(
      ` ${row.params.heightLevels}  |  ${row.params.slopeRun}  | ${row.params.riverWidth} |  ${String(row.params.maxBridgeSpan).padStart(2)}  | ${String(row.passRate.toFixed(1)).padStart(5)}% | ${String(row.retryRate.toFixed(1)).padStart(5)}% | ${row.buildableAvgPct.toFixed(1)}% / ${row.buildableMinPct.toFixed(1)}% |  ${row.slopeAvgPct.toFixed(1)}% | ${row.hillAvgPct.toFixed(1)}% |  ${row.waterAvgPct.toFixed(1)}% |   ${String(row.maxBestSpan).padStart(2)} / ${String(row.maxNonJunctionOrthoSpan).padStart(2)}   | ${String(row.avgBridgeGap.toFixed(1)).padStart(4)} / ${String(row.maxBridgeGap).padStart(2)}  |  ${String(row.riverLoopsTotal).padStart(3)}  | ${String(row.msP50).padStart(5)}/${String(row.msP95).padStart(5)} |  ${row.gzipAvgKB.toFixed(1)}`,
    );
  }

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        nodeVersion: process.version,
        countriesPerCombo: opts.countries,
        slotsPerCombo: opts.countries * 64,
        results,
      },
      null,
      2,
    ),
  );
  console.log(`\nSaved sweep results to ${OUT_PATH}`);
}

main();
