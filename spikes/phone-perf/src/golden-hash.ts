/**
 * 跨引擎确定性金标准测试套件（C5）。
 *
 * 覆盖 6 个共用规则与模拟模块：
 * 1. fixedMath（@city-link/sim 纯整数/定点数原语）
 * 2. saveCodec（@city-link/sim CTSV v1 1 万栋楼满城编码与 saveHash）
 * 3. syncVerify（@city-link/sim verifySyncBatch + calculateOfflineClaim）
 * 4. terrainCodec（@city-link/terrain 256×256 地形编解码与摘要）
 * 5. traffic（256 交通小区 3 轮逐次平均法交通分配）
 * 6. offlineCatchup（8 小时离线补算）
 */

import type { CitySyncRequest, SyncChanges } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  calculateOfflineClaim,
  ceilDiv,
  clampInt,
  crc32,
  createEmptyVerifiedState,
  decayByHalfLife,
  encodeUtf8,
  encodeVerifiedState,
  floorDiv,
  mulDivCeil,
  mulDivFloor,
  sha256Hex,
  verifySyncBatch,
} from '@city-link/sim';
import { computeTerrainSummary, decodeTerrain, encodeTerrain } from '@city-link/terrain';
import type { FullCityFixture } from './city-fixture';
import type { GoldenHashes } from './golden-expected';
import { NODE_GOLDEN_HASHES } from './golden-expected';
import { round2 } from './prng';

export interface GoldenComparison {
  hashes: GoldenHashes;
  expected: GoldenHashes | null;
  allMatch: boolean | null;
  mismatches: string[];
  elapsedMs: number;
}

function runFixedMathGolden(): string {
  const out: number[] = [];
  const pairs: readonly [number, number][] = [
    [0, 1],
    [1, 3],
    [1_000_000_007, 997],
    [9_007_199_254_740_991, 65_537],
    [123_456_789_012_345, 7_654_321],
  ];
  for (const [a, b] of pairs) {
    out.push(floorDiv(a, b));
    out.push(ceilDiv(a, b));
    out.push(clampInt(a - b, -1_000_000, 1_000_000));
  }
  const triples: readonly [number, number, number][] = [
    [123_456_789, 987_654_321, 100_000],
    [9_000_000_000_000, 777_777, 1_000_000],
    [4_503_599_627_370_495, 1_000_003, 1_000_007],
  ];
  for (const [a, b, d] of triples) {
    out.push(mulDivFloor(a, b, d));
    out.push(mulDivCeil(a, b, d));
  }
  for (let h = 0; h <= 720; h += 17) {
    out.push(decayByHalfLife(10_000_000, h, 120));
    out.push(decayByHalfLife(8_765_432, h, 48));
  }
  const bytes = encodeUtf8(out.join(','));
  return sha256Hex(encodeUtf8(`${sha256Hex(bytes)}:${String(crc32(bytes))}`));
}

function runSyncVerifyGolden(fixture: FullCityFixture): string {
  const baseTime = 1_760_000_000_000;
  const changes: SyncChanges = {
    zonePatches: fixture.saveData.zonePatches.slice(0, 12),
    buildingsUpsert: fixture.saveData.buildings.slice(0, 16),
    buildingsRemove: [],
    roadsUpsert: fixture.saveData.roads.slice(0, 12),
    roadsRemove: [],
    railsUpsert: fixture.saveData.rails.slice(0, 4),
    railsRemove: [],
    objectsUpsert: fixture.saveData.objects.slice(0, 6),
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 5,
    opLogCount: 24,
    opLogDigest: 'golden-digest-v1',
  };

  const request: CitySyncRequest = {
    protocolVersion: 4,
    action: 'city.sync',
    cityId: 'golden_city_1',
    batchId: 'golden-batch-1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'golden-sess',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: baseTime + 120_000,
    moneyDelta: -1_200_000,
    taxReportedByClass: {
      residential: 42_000,
      commercial: 31_000,
      industrial: 25_000,
      agricultural: 12_000,
    },
    expenseReported: 18_500,
    xpDelta: 450,
    creditsApplied: 1,
    changes,
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
  };

  const taxByClass = {
    residential: 'normal',
    commercial: 'normal',
    industrial: 'normal',
    agricultural: 'normal',
  } as const;

  const result = verifySyncBatch({
    verifiedState: createEmptyVerifiedState(),
    cityMeta: {
      level: 5,
      xp: 12_000,
      money: 50_000_000,
      creditsApplied: 1,
      lastSyncAt: baseTime,
      taxByClass,
      budgetByService: {
        police: 'normal',
        fire: 'normal',
        hospital: 'normal',
        school: 'normal',
      },
      verifiedTaxByClass: {
        residential: 1_200_000,
        commercial: 950_000,
        industrial: 780_000,
        agricultural: 410_000,
      },
      verifiedHoursMilli: 24_000,
      isBot: false,
    },
    request,
    serverNow: baseTime + 120_000,
    newlyAppliedCredits: [],
    config: BALANCE_CONFIG_V1,
  });

  const verifiedEncoded = encodeVerifiedState(result.nextVerifiedState);
  const offline = calculateOfflineClaim({
    cityId: 'golden_city_1',
    fromTime: baseTime + 120_000,
    toTime: baseTime + 120_000 + 8 * 3_600 * 1_000,
    isBot: false,
    taxRateByClass: taxByClass,
    verifiedTaxByClass: result.nextVerifiedTaxByClass,
    verifiedHoursMilli: result.nextVerifiedHoursMilli,
    hourlyMaintenanceFloor: 15_000,
    tollsShown: 8_000,
    config: BALANCE_CONFIG_V1,
  });

  const payload = JSON.stringify({
    money: result.nextMoney,
    adjustment: result.adjustDelta,
    xpDelta: result.verifiedXpDelta,
    audit: result.audit,
    verifiedHash: sha256Hex(verifiedEncoded),
    offline,
  });
  return sha256Hex(encodeUtf8(payload));
}

function runTerrainCodecGolden(fixture: FullCityFixture): string {
  const reEncoded = encodeTerrain(fixture.terrain);
  const decoded = decodeTerrain(reEncoded);
  const summary = computeTerrainSummary(decoded);
  return sha256Hex(
    encodeUtf8(`${sha256Hex(reEncoded)}:${JSON.stringify(summary)}`),
  );
}

/** 计算并校验全部 6 项跨引擎确定性金标准哈希。 */
export function runGoldenComparison(
  fixture: FullCityFixture,
  saveHash: string,
  trafficHash: string,
  offlineHash: string,
  nowMs: () => number,
): GoldenComparison {
  const t0 = nowMs();
  const fixedMath = runFixedMathGolden();
  const syncVerify = runSyncVerifyGolden(fixture);
  const terrainCodec = runTerrainCodecGolden(fixture);
  const master = sha256Hex(
    encodeUtf8(
      [fixedMath, saveHash, syncVerify, terrainCodec, trafficHash, offlineHash].join('|'),
    ),
  );

  const hashes: GoldenHashes = {
    fixedMath,
    saveCodec: saveHash,
    syncVerify,
    terrainCodec,
    traffic: trafficHash,
    offlineCatchup: offlineHash,
    master,
  };

  let allMatch: boolean | null = null;
  const mismatches: string[] = [];
  if (NODE_GOLDEN_HASHES) {
    const keys = Object.keys(hashes) as (keyof GoldenHashes)[];
    for (const k of keys) {
      if (hashes[k] !== NODE_GOLDEN_HASHES[k]) {
        mismatches.push(k);
      }
    }
    allMatch = mismatches.length === 0;
  }

  return {
    hashes,
    expected: NODE_GOLDEN_HASHES,
    allMatch,
    mismatches,
    elapsedMs: round2(nowMs() - t0),
  };
}
