// 大样本验证脚本：默认 200 随机种子（200 个 4×4 地区 = 3,200 个 256×256 位置），
// 覆盖 3 气候带与 4 类位置，附带整国家跨地区连通抽检与逐字节确定性抽检。

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { createCountry } from './country.mjs';
import { DEFAULT_PARAMS, generateSlot } from './terrain.mjs';
import { verifyCountry } from './verify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(HERE, 'out', 'validate200.json');

function quantile(arr, q) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function parseArgs(argv) {
  const opts = {
    seeds: 200,
    fullCountries: 4,
    determinismSamples: 16,
    seedBase: 1000,
    params: { ...DEFAULT_PARAMS },
  };
  let bridgeExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seeds') opts.seeds = Number(argv[++i]);
    else if (a === '--full-countries') opts.fullCountries = Number(argv[++i]);
    else if (a === '--levels') opts.params.heightLevels = Number(argv[++i]);
    else if (a === '--slope-run') opts.params.slopeRun = Number(argv[++i]);
    else if (a === '--river-width') opts.params.riverWidth = Number(argv[++i]);
    else if (a === '--bridge-span') {
      opts.params.maxBridgeSpan = Number(argv[++i]);
      bridgeExplicit = true;
    } else if (a === '--buildable-floor') opts.params.buildableFloor = Number(argv[++i]);
    else if (a === '--seed-base') opts.seedBase = Number(argv[++i]);
  }
  if (!bridgeExplicit) opts.params.maxBridgeSpan = opts.params.riverWidth + 2;
  opts.fullCountries = Math.min(opts.fullCountries, opts.seeds);
  return opts;
}

function makeBucket() {
  return {
    count: 0,
    passed: 0,
    buildableSum: 0,
    buildableMin: 1,
    flatSum: 0,
    slopeSum: 0,
    hillSum: 0,
    waterSum: 0,
    riverSum: 0,
    lakeSum: 0,
    seaSum: 0,
    forestSum: 0,
    mineralSum: 0,
    scoreSum: 0,
    maxBestSpan: 0,
    maxBridgeGap: 0,
    bridgeGapSum: 0,
  };
}

function addToBucket(b, ok, m, score, NN) {
  b.count++;
  if (ok) b.passed++;
  b.buildableSum += m.buildableRatio;
  if (m.buildableRatio < b.buildableMin) b.buildableMin = m.buildableRatio;
  b.flatSum += m.flatRatio;
  b.slopeSum += m.slopeRatio;
  b.hillSum += m.hillRatio;
  b.waterSum += m.waterTiles / NN;
  b.riverSum += m.riverTiles / NN;
  b.lakeSum += m.lakeTiles / NN;
  b.seaSum += m.seaTiles / NN;
  b.forestSum += m.forestTiles / NN;
  b.mineralSum += m.mineralTiles / NN;
  b.scoreSum += score;
  if (m.maxBestSpan > b.maxBestSpan) b.maxBestSpan = m.maxBestSpan;
  if (m.maxBridgeGap > b.maxBridgeGap) b.maxBridgeGap = m.maxBridgeGap;
  b.bridgeGapSum += m.maxBridgeGap;
}

function summarizeBucket(b) {
  const n = b.count || 1;
  return {
    count: b.count,
    passRatePct: Number(((b.passed * 100) / n).toFixed(2)),
    buildableAvgPct: Number(((b.buildableSum * 100) / n).toFixed(2)),
    buildableMinPct: Number((b.buildableMin * 100).toFixed(2)),
    flatAvgPct: Number(((b.flatSum * 100) / n).toFixed(2)),
    slopeAvgPct: Number(((b.slopeSum * 100) / n).toFixed(2)),
    hillAvgPct: Number(((b.hillSum * 100) / n).toFixed(2)),
    waterAvgPct: Number(((b.waterSum * 100) / n).toFixed(2)),
    riverAvgPct: Number(((b.riverSum * 100) / n).toFixed(2)),
    lakeAvgPct: Number(((b.lakeSum * 100) / n).toFixed(2)),
    seaAvgPct: Number(((b.seaSum * 100) / n).toFixed(2)),
    forestAvgPct: Number(((b.forestSum * 100) / n).toFixed(2)),
    mineralAvgPct: Number(((b.mineralSum * 100) / n).toFixed(2)),
    terrainScoreAvg: Number((b.scoreSum / n).toFixed(1)),
    maxBestSpan: b.maxBestSpan,
    avgBridgeGap: Number((b.bridgeGapSum / n).toFixed(1)),
    maxBridgeGap: b.maxBridgeGap,
  };
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { params } = opts;
  const NN = params.N * params.N;
  const climates = ['cold', 'temperate', 'hot'];

  console.log(
    `Validating ${opts.seeds} seeds (${opts.seeds} regions = ${opts.seeds * 16} slots) + ${opts.fullCountries} full 4-region countries...`,
  );
  console.log(`Params:`, JSON.stringify(params));

  // 单项保底通过统计
  const checks = {
    totalSlots: 0,
    allPassed: 0,
    rangeOk: 0,
    slopeOk: 0,
    stepOk: 0,
    waterLevelOk: 0,
    buildableOk: 0,
    bridgeSpanOk: 0,
    bridgeGapOk: 0,
    connectivityOk: 0,
    edgeSpanOk: 0,
    edgeInwardOk: 0,
    edgeReachableOk: 0,
    climateRewardOk: 0,
    waterfront6x6Ok: 0,
    riverPort3x2Ok: 0,
    seaPort4x4Checked: 0,
    seaPort4x4Ok: 0,
  };

  const bySlotType = {
    coastal: makeBucket(),
    gateway: makeBucket(),
    confluence: makeBucket(),
    inland: makeBucket(),
  };
  const byClimate = {
    cold: makeBucket(),
    temperate: makeBucket(),
    hot: makeBucket(),
  };

  const totalMsList = [];
  const genOnlyMsList = [];
  const verifyMsList = [];
  const rawBytesList = [];
  const gzipBytesList = [];
  const brotliBytesList = [];
  const attemptHistogram = {};

  let regionSeamPairs = 0;
  let regionHeightSeamErr = 0;
  let regionWaterSeamErr = 0;
  let regionNavSeamErr = 0;
  let regionEdgeAlignErr = 0;

  let riverLoopsTotal = 0;
  let riverSharpSum = 0;
  let riverMaxStraightP95List = [];
  let maxBestSpanAll = 0;
  let maxOrthoSpanAll = 0;
  let maxNonJunctionOrthoSpanAll = 0;
  let maxBridgeGapAll = 0;
  let bridgeGapList = [];
  const hardFailureSamples = [];

  // 收集用于逐字节确定性抽检的样本
  const detTargets = [];

  for (let si = 0; si < opts.seeds; si++) {
    const seed = opts.seedBase + si * 131;
    const country = createCountry(seed, { N: params.N });
    const targetClimate = climates[si % 3];
    const region = country.regions.find((r) => r.climate === targetClimate) || country.regions[0];

    const regionGenMap = new Map();
    for (const slot of region.slots) {
      const res = generateSlot(country, slot, params);
      regionGenMap.set(slot.id, res.data);

      const m = res.report.metrics;
      checks.totalSlots++;
      if (res.report.ok) checks.allPassed++;
      else if (hardFailureSamples.length < 20) {
        hardFailureSamples.push({
          seed,
          slotId: slot.id,
          climate: slot.climate,
          coastal: slot.coastal,
          deg: slot.riverDegree,
          failures: res.report.failures,
        });
      }

      if (m.rangeViolations === 0) checks.rangeOk++;
      if (m.slopeViolations === 0) checks.slopeOk++;
      if (m.stepViolations === 0) checks.stepOk++;
      if (m.waterLevelViolations === 0) checks.waterLevelOk++;
      if (m.buildableRatio >= params.buildableFloor) checks.buildableOk++;
      if (m.unbridgeableCrossSections === 0) checks.bridgeSpanOk++;
      if (m.maxBridgeGap <= params.maxBridgeInterval) checks.bridgeGapOk++;
      if (m.mainComponentRatio >= 0.99 && m.isolatedIslandsOver25 === 0) checks.connectivityOk++;
      if (m.edgeSpanFailures === 0) checks.edgeSpanOk++;
      if (m.edgeInwardViolations === 0) checks.edgeInwardOk++;
      if (m.unreachableEdgeTiles === 0) checks.edgeReachableOk++;
      if (m.climateRewardOk) checks.climateRewardOk++;
      if (m.waterfront6x6Count >= 1) checks.waterfront6x6Ok++;
      if (m.riverPort3x2Count >= 1) checks.riverPort3x2Ok++;
      if (slot.coastal) {
        checks.seaPort4x4Checked++;
        if (m.seaPort4x4Count >= 1) checks.seaPort4x4Ok++;
      }

      if (slot.coastal) addToBucket(bySlotType.coastal, res.report.ok, m, res.data.terrainScore, NN);
      if (slot.gateway) addToBucket(bySlotType.gateway, res.report.ok, m, res.data.terrainScore, NN);
      if (slot.confluence) addToBucket(bySlotType.confluence, res.report.ok, m, res.data.terrainScore, NN);
      if (slot.inland) addToBucket(bySlotType.inland, res.report.ok, m, res.data.terrainScore, NN);
      addToBucket(byClimate[slot.climate], res.report.ok, m, res.data.terrainScore, NN);

      totalMsList.push(res.timings.totalMs);
      genOnlyMsList.push(res.timings.genOnlyMs);
      verifyMsList.push(res.timings.verifyMs);
      attemptHistogram[res.attempts] = (attemptHistogram[res.attempts] || 0) + 1;

      riverLoopsTotal += m.riverLook.loops;
      riverSharpSum += m.riverLook.sharpPer100;
      riverMaxStraightP95List.push(m.riverLook.maxStraight);
      if (m.maxBestSpan > maxBestSpanAll) maxBestSpanAll = m.maxBestSpan;
      if (m.maxOrthoSpan > maxOrthoSpanAll) maxOrthoSpanAll = m.maxOrthoSpan;
      if (m.maxNonJunctionOrthoSpan > maxNonJunctionOrthoSpanAll) {
        maxNonJunctionOrthoSpanAll = m.maxNonJunctionOrthoSpan;
      }
      if (m.maxBridgeGap > maxBridgeGapAll) maxBridgeGapAll = m.maxBridgeGap;
      bridgeGapList.push(m.maxBridgeGap);

      // 每 4 块测一次 gzip/brotli（大样本下提速同时仍有 800 块样本，小样本全测）
      if (opts.seeds <= 32 || (checks.totalSlots & 3) === 0) {
        rawBytesList.push(res.packed.length);
        gzipBytesList.push(gzipSync(res.packed, { level: 6 }).length);
        brotliBytesList.push(
          brotliCompressSync(res.packed, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          }).length,
        );
      }

      if (detTargets.length < opts.determinismSamples && slot.slotX === 1 && slot.slotY === 1) {
        detTargets.push({ seed, slotId: slot.id, hash: sha256Hex(res.packed) });
      }
    }

    // 检查该 4×4 地区内部全部 24 条共享边接缝
    const vReg = verifyCountry(country, regionGenMap, params);
    regionSeamPairs += vReg.seamPairsChecked;
    regionHeightSeamErr += vReg.heightSeamViolations;
    regionWaterSeamErr += vReg.waterSeamViolations;
    regionNavSeamErr += vReg.navSeamViolations;
    regionEdgeAlignErr += vReg.edgeBuildableMismatch;

    if ((si + 1) % 25 === 0 || si + 1 === opts.seeds) {
      process.stdout.write(
        `\r  Progress: ${si + 1}/${opts.seeds} regions (${checks.totalSlots} slots), pass=${checks.allPassed}/${checks.totalSlots}`,
      );
    }
  }
  console.log('');

  // 整国家跨地区 100% 通航河网与跨地区口岸接缝验证
  let fullCountriesChecked = 0;
  let fullCountriesOk = 0;
  let fullCountrySlotsTotal = 0;
  let fullCountrySlotsReached = 0;
  let fullCountrySeamErrors = 0;

  for (let ci = 0; ci < opts.fullCountries; ci++) {
    const seed = opts.seedBase + 50000 + ci * 257;
    const country = createCountry(seed, { N: params.N });
    const genMap = new Map();
    for (const slot of country.slots) {
      const res = generateSlot(country, slot, params, { pack: false });
      genMap.set(slot.id, res.data);
    }
    const vc = verifyCountry(country, genMap, params);
    fullCountriesChecked++;
    if (vc.ok) fullCountriesOk++;
    fullCountrySlotsTotal += vc.totalSlots;
    fullCountrySlotsReached += vc.slotsReached;
    fullCountrySeamErrors +=
      vc.heightSeamViolations + vc.waterSeamViolations + vc.navSeamViolations + vc.edgeBuildableMismatch;
  }

  // 逐字节确定性抽检：独立重新生成同一 (seed, slotId) 比对 SHA-256
  let determinismMatched = 0;
  for (const item of detTargets) {
    const c2 = createCountry(item.seed, { N: params.N });
    const s2 = c2.slots[item.slotId];
    const r2 = generateSlot(c2, s2, params);
    if (sha256Hex(r2.packed) === item.hash) determinismMatched++;
  }

  const pct = (ok, tot) => Number(((ok * 100) / (tot || 1)).toFixed(3));
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    params,
    seeds: opts.seeds,
    totalSlots: checks.totalSlots,
    passRatesPct: {
      overall: pct(checks.allPassed, checks.totalSlots),
      range: pct(checks.rangeOk, checks.totalSlots),
      slope: pct(checks.slopeOk, checks.totalSlots),
      stepConstraint: pct(checks.stepOk, checks.totalSlots),
      waterLevel: pct(checks.waterLevelOk, checks.totalSlots),
      buildableFloor: pct(checks.buildableOk, checks.totalSlots),
      bridgeSpan: pct(checks.bridgeSpanOk, checks.totalSlots),
      bridgeInterval: pct(checks.bridgeGapOk, checks.totalSlots),
      connectivity: pct(checks.connectivityOk, checks.totalSlots),
      edgeBuildableSpan: pct(checks.edgeSpanOk, checks.totalSlots),
      edgeInwardValid: pct(checks.edgeInwardOk, checks.totalSlots),
      edgeReachable: pct(checks.edgeReachableOk, checks.totalSlots),
      climateReward: pct(checks.climateRewardOk, checks.totalSlots),
      waterfront6x6: pct(checks.waterfront6x6Ok, checks.totalSlots),
      riverPort3x2: pct(checks.riverPort3x2Ok, checks.totalSlots),
      seaPort4x4: pct(checks.seaPort4x4Ok, checks.seaPort4x4Checked),
    },
    hardFailures: checks.totalSlots - checks.allPassed,
    hardFailureSamples,
    regionSeams: {
      pairsChecked: regionSeamPairs,
      heightViolations: regionHeightSeamErr,
      waterViolations: regionWaterSeamErr,
      navViolations: regionNavSeamErr,
      edgeBuildableMismatch: regionEdgeAlignErr,
    },
    fullCountryVerification: {
      countriesChecked: fullCountriesChecked,
      countriesOk: fullCountriesOk,
      totalSlots: fullCountrySlotsTotal,
      navigableSlotsReached: fullCountrySlotsReached,
      seamErrors: fullCountrySeamErrors,
    },
    determinismCheck: {
      samples: detTargets.length,
      byteIdentical: determinismMatched,
      ok: determinismMatched === detTargets.length,
    },
    slotTypeBalance: {
      coastal: summarizeBucket(bySlotType.coastal),
      gateway: summarizeBucket(bySlotType.gateway),
      confluence: summarizeBucket(bySlotType.confluence),
      inland: summarizeBucket(bySlotType.inland),
    },
    climateBreakdown: {
      cold: summarizeBucket(byClimate.cold),
      temperate: summarizeBucket(byClimate.temperate),
      hot: summarizeBucket(byClimate.hot),
    },
    riverMetrics: {
      designRiverWidth: params.riverWidth,
      maxBestSpan: maxBestSpanAll,
      maxNonJunctionOrthoSpan: maxNonJunctionOrthoSpanAll,
      maxOrthoSpan: maxOrthoSpanAll,
      recommendedBridgeSpan: Math.max(params.riverWidth + 2, maxBestSpanAll),
      bridgeGapAvg: Number(avg(bridgeGapList).toFixed(1)),
      bridgeGapP95: quantile(bridgeGapList, 0.95),
      maxBridgeGap: maxBridgeGapAll,
      loopsTotal: riverLoopsTotal,
      sharpPer100Avg: Number((riverSharpSum / checks.totalSlots).toFixed(3)),
      maxStraightP50: quantile(riverMaxStraightP95List, 0.5),
      maxStraightP95: quantile(riverMaxStraightP95List, 0.95),
      maxStraightMax: Math.max(...riverMaxStraightP95List),
    },
    timingMs: {
      total: {
        avg: Number(avg(totalMsList).toFixed(2)),
        p50: Number(quantile(totalMsList, 0.5).toFixed(2)),
        p95: Number(quantile(totalMsList, 0.95).toFixed(2)),
        p99: Number(quantile(totalMsList, 0.99).toFixed(2)),
        max: Number(Math.max(...totalMsList).toFixed(2)),
      },
      genOnly: {
        avg: Number(avg(genOnlyMsList).toFixed(2)),
        p50: Number(quantile(genOnlyMsList, 0.5).toFixed(2)),
        p95: Number(quantile(genOnlyMsList, 0.95).toFixed(2)),
        p99: Number(quantile(genOnlyMsList, 0.99).toFixed(2)),
        max: Number(Math.max(...genOnlyMsList).toFixed(2)),
      },
      verify: {
        avg: Number(avg(verifyMsList).toFixed(2)),
        p50: Number(quantile(verifyMsList, 0.5).toFixed(2)),
        p95: Number(quantile(verifyMsList, 0.95).toFixed(2)),
        max: Number(Math.max(...verifyMsList).toFixed(2)),
      },
      attemptHistogram,
    },
    fileSizeKB: {
      samples: rawBytesList.length,
      rawKB: Number((avg(rawBytesList) / 1024).toFixed(2)),
      gzipAvgKB: Number((avg(gzipBytesList) / 1024).toFixed(2)),
      gzipP95KB: Number((quantile(gzipBytesList, 0.95) / 1024).toFixed(2)),
      gzipMaxKB: Number((Math.max(...gzipBytesList) / 1024).toFixed(2)),
      brotliAvgKB: Number((avg(brotliBytesList) / 1024).toFixed(2)),
      brotliP95KB: Number((quantile(brotliBytesList, 0.95) / 1024).toFixed(2)),
    },
  };

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));

  console.log('\n=== Validation Summary ===');
  console.log(
    `Overall Pass: ${checks.allPassed}/${checks.totalSlots} (${report.passRatesPct.overall}%), Hard Failures: ${report.hardFailures}`,
  );
  console.log(
    `Region Seams (${regionSeamPairs} pairs): height=${regionHeightSeamErr}, water=${regionWaterSeamErr}, nav=${regionNavSeamErr}, edgeAlign=${regionEdgeAlignErr}`,
  );
  console.log(
    `Full Countries (${fullCountriesChecked}): ok=${fullCountriesOk}/${fullCountriesChecked}, navReached=${fullCountrySlotsReached}/${fullCountrySlotsTotal}, seamErr=${fullCountrySeamErrors}`,
  );
  console.log(
    `Determinism: ${determinismMatched}/${detTargets.length} byte-identical (${report.determinismCheck.ok ? 'PASS' : 'FAIL'})`,
  );
  console.log(
    `Timing (total ms): P50=${report.timingMs.total.p50}, P95=${report.timingMs.total.p95}, P99=${report.timingMs.total.p99}, Max=${report.timingMs.total.max}`,
  );
  console.log(
    `File Size: raw=${report.fileSizeKB.rawKB} KB, gzip avg=${report.fileSizeKB.gzipAvgKB} KB (P95=${report.fileSizeKB.gzipP95KB} KB), brotli avg=${report.fileSizeKB.brotliAvgKB} KB`,
  );
  console.log(
    `River & Bridges: W=${params.riverWidth}, maxBestSpan=${maxBestSpanAll}, maxNonJuncOrtho=${maxNonJunctionOrthoSpanAll}, recBridgeSpan=${report.riverMetrics.recommendedBridgeSpan}, bridgeGap avg/P95/max=${report.riverMetrics.bridgeGapAvg}/${report.riverMetrics.bridgeGapP95}/${maxBridgeGapAll}`,
  );
  console.log('\nSlot Type Balance (buildable = flat land per REQ-034):');
  console.log('Type       | Count | Pass%  | FlatAvg/Min   | Slope% | Hill% | Water% | Forest% | Min% | Score');
  for (const [k, v] of Object.entries(report.slotTypeBalance)) {
    console.log(
      `${k.padEnd(10)} | ${String(v.count).padStart(5)} | ${String(v.passRatePct.toFixed(1)).padStart(5)}% | ${v.buildableAvgPct.toFixed(1)}% / ${v.buildableMinPct.toFixed(1)}% |  ${v.slopeAvgPct.toFixed(1)}% | ${v.hillAvgPct.toFixed(1)}% |  ${v.waterAvgPct.toFixed(1)}% |  ${v.forestAvgPct.toFixed(1)}%  | ${v.mineralAvgPct.toFixed(1)}% | ${v.terrainScoreAvg}`,
    );
  }
  console.log(`\nSaved validation report to ${OUT_PATH}`);
}

main();
