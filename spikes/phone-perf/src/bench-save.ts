/**
 * 256×256 满城存档大小实测（对齐 C4：压缩后目标 300–600 KB）。
 *
 * 同时测量：
 * 1. 当前仓库 CTSV v1 核心存档（1 万栋楼 + 2500 路段 + 200 铁路 + 150 设施 + 分区 RLE）
 * 2. 附加模拟段（4 万组就业分配表 + 1.4 万条路负荷 + 256×256 小区通行时间表）：
 *    - 朴素行式打包 + gzip
 *    - 列式差分编码（columnar delta）+ gzip（验证若朴素打包超标时的低成本优化空间）
 */

import { decodeCitySave, encodeCitySave, sha256Hex } from '@city-link/sim';
import { gunzipSync, gzipSync } from 'fflate';
import type { FullCityFixture } from './city-fixture';
import { round2 } from './prng';

export interface SaveSizeBenchmarkReport {
  buildingCount: number;
  roadCount: number;
  assignmentCount: number;
  edgeCount: number;
  /** CTSV v1 核心存档（不含就业分配表与交通负荷段）。 */
  coreCtsvV1: {
    rawBytes: number;
    gzipBytes: number;
    gzipKb: number;
    encodeMs: number;
    decodeMs: number;
    saveHash: string;
    roundTripOk: boolean;
  };
  /** 满城完整存档（CTSV v1 + 朴素行式就业分配表 + 交通负荷与时间表）。 */
  fullNaiveCombined: {
    rawBytes: number;
    gzipBytes: number;
    gzipKb: number;
    encodeMs: number;
    decodeMs: number;
    hash: string;
  };
  /** 满城完整存档（CTSV v1 + 列式排序就业分配表 + 差分交通时间表）。 */
  fullColumnarCombined: {
    rawBytes: number;
    gzipBytes: number;
    gzipKb: number;
    encodeMs: number;
    decodeMs: number;
    hash: string;
  };
}

function packSimExtensionsNaive(
  fixture: FullCityFixture,
  edgeLoad: Uint32Array,
  zoneTravelTime: Uint16Array,
): Uint8Array {
  const { assignments } = fixture;
  const assignBytes = assignments.count * 10; // res(2)+biz(2)+edu(1)+workers(2)+transit(2)+commute(1)
  const total = assignBytes + edgeLoad.byteLength + zoneTravelTime.byteLength;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  let off = 0;

  for (let i = 0; i < assignments.count; i++) {
    dv.setUint16(off, assignments.resIndex[i]!, true);
    dv.setUint16(off + 2, assignments.bizIndex[i]!, true);
    buf[off + 4] = assignments.eduTier[i]!;
    dv.setUint16(off + 5, assignments.workers[i]!, true);
    dv.setUint16(off + 7, assignments.transitPermille[i]!, true);
    buf[off + 9] = Math.min(255, assignments.commuteMin[i]!);
    off += 10;
  }
  for (let i = 0; i < edgeLoad.length; i++) {
    dv.setUint32(off, edgeLoad[i]!, true);
    off += 4;
  }
  for (let i = 0; i < zoneTravelTime.length; i++) {
    dv.setUint16(off, zoneTravelTime[i]!, true);
    off += 2;
  }
  return buf;
}

function packSimExtensionsColumnar(
  fixture: FullCityFixture,
  edgeLoad: Uint32Array,
  zoneTravelTime: Uint16Array,
): Uint8Array {
  const { assignments } = fixture;
  const n = assignments.count;
  // 按 resIndex 排序后列式存储，并对单调递增列做一阶差分，显著提升 gzip 压缩率
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => {
    const dr = assignments.resIndex[a]! - assignments.resIndex[b]!;
    if (dr !== 0) return dr;
    return assignments.bizIndex[a]! - assignments.bizIndex[b]!;
  });

  // 量化 transitPermille 到 0..100（1% 精度）与 commuteMin 到 1 字节，列式排布
  const total = n * 9 + edgeLoad.length * 2 + zoneTravelTime.byteLength;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  let off = 0;

  let prevRes = 0;
  for (let i = 0; i < n; i++) {
    const r = assignments.resIndex[order[i]!]!;
    dv.setUint16(off, (r - prevRes) & 0xffff, true);
    prevRes = r;
    off += 2;
  }
  for (let i = 0; i < n; i++) {
    dv.setUint16(off, assignments.bizIndex[order[i]!]!, true);
    off += 2;
  }
  for (let i = 0; i < n; i++) {
    buf[off++] = assignments.eduTier[order[i]!]!;
  }
  for (let i = 0; i < n; i++) {
    dv.setUint16(off, assignments.workers[order[i]!]!, true);
    off += 2;
  }
  for (let i = 0; i < n; i++) {
    buf[off++] = Math.min(100, Math.floor(assignments.transitPermille[order[i]!]! / 10));
  }
  for (let i = 0; i < n; i++) {
    buf[off++] = Math.min(255, assignments.commuteMin[order[i]!]!);
  }
  // 路段负荷存 16 位饱和整数（单位：2 辆车），足够覆盖 13 万车次
  for (let i = 0; i < edgeLoad.length; i++) {
    dv.setUint16(off, Math.min(65_535, edgeLoad[i]! >> 1), true);
    off += 2;
  }
  // 256×256 小区通行时间表按行一阶差分（同起点相邻到达小区时间极接近）
  let prevT = 0;
  for (let i = 0; i < zoneTravelTime.length; i++) {
    const t = zoneTravelTime[i]!;
    dv.setUint16(off, (t - prevT) & 0xffff, true);
    prevT = t;
    off += 2;
  }
  return buf;
}

export function benchmarkSaveSize(
  fixture: FullCityFixture,
  edgeLoad: Uint32Array,
  zoneTravelTime: Uint16Array,
  nowMs: () => number,
): SaveSizeBenchmarkReport {
  const tEnc0 = nowMs();
  const encoded = encodeCitySave(fixture.saveData);
  const encodeMs = round2(nowMs() - tEnc0);

  const coreRaw = gunzipSync(encoded.bytes);
  const tDec0 = nowMs();
  const decoded = decodeCitySave(encoded.bytes);
  const decodeMs = round2(nowMs() - tDec0);
  const roundTripOk =
    decoded.buildings.length === fixture.saveData.buildings.length &&
    decoded.roads.length === fixture.saveData.roads.length &&
    decoded.header.money === fixture.saveData.header.money;

  // 朴素合并压缩
  const tN0 = nowMs();
  const extNaive = packSimExtensionsNaive(fixture, edgeLoad, zoneTravelTime);
  const mergedNaive = new Uint8Array(coreRaw.byteLength + extNaive.byteLength);
  mergedNaive.set(coreRaw, 0);
  mergedNaive.set(extNaive, coreRaw.byteLength);
  const gzNaive = gzipSync(mergedNaive, { level: 6, mtime: 0 });
  const naiveEncMs = round2(encodeMs + (nowMs() - tN0));
  const tNd0 = nowMs();
  const unNaive = gunzipSync(gzNaive);
  const naiveDecMs = round2(nowMs() - tNd0);

  // 列式差分合并压缩
  const tC0 = nowMs();
  const extCol = packSimExtensionsColumnar(fixture, edgeLoad, zoneTravelTime);
  const mergedCol = new Uint8Array(coreRaw.byteLength + extCol.byteLength);
  mergedCol.set(coreRaw, 0);
  mergedCol.set(extCol, coreRaw.byteLength);
  const gzCol = gzipSync(mergedCol, { level: 6, mtime: 0 });
  const colEncMs = round2(encodeMs + (nowMs() - tC0));
  const tCd0 = nowMs();
  const unCol = gunzipSync(gzCol);
  const colDecMs = round2(nowMs() - tCd0);

  return {
    buildingCount: fixture.saveData.buildings.length,
    roadCount: fixture.saveData.roads.length,
    assignmentCount: fixture.assignments.count,
    edgeCount: edgeLoad.length,
    coreCtsvV1: {
      rawBytes: coreRaw.byteLength,
      gzipBytes: encoded.bytes.byteLength,
      gzipKb: round2(encoded.bytes.byteLength / 1024),
      encodeMs,
      decodeMs,
      saveHash: encoded.saveHash,
      roundTripOk,
    },
    fullNaiveCombined: {
      rawBytes: unNaive.byteLength,
      gzipBytes: gzNaive.byteLength,
      gzipKb: round2(gzNaive.byteLength / 1024),
      encodeMs: naiveEncMs,
      decodeMs: naiveDecMs,
      hash: sha256Hex(gzNaive),
    },
    fullColumnarCombined: {
      rawBytes: unCol.byteLength,
      gzipBytes: gzCol.byteLength,
      gzipKb: round2(gzCol.byteLength / 1024),
      encodeMs: colEncMs,
      decodeMs: colDecMs,
      hash: sha256Hex(gzCol),
    },
  };
}
