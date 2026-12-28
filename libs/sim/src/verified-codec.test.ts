import { gunzipSync, gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ByteWriter, readSections, writeMagic4, writeSection } from './binary-io';
import { crc32 } from './crypto';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
  VERIFIED_DATA_VERSION,
  VERIFIED_HEADER_BYTES,
} from './verified-codec';
import type { VerifiedCityState } from './verified-codec';

function makeSampleVerifiedState(): VerifiedCityState {
  return {
    verifiedVersion: VERIFIED_DATA_VERSION,
    configVersion: 1,
    syncSeq: 42,
    zonePatches: [
      { start: 10, count: 20, zone: 'residential', densityCap: 'medium' },
      { start: 300, count: 15, zone: 'industrial', densityCap: 'low' },
    ],
    buildings: [
      {
        id: 1,
        type: 'commercial',
        anchorX: 12,
        anchorY: 14,
        width: 2,
        depth: 2,
        doorRoadId: 100,
        category: 'mall_retail',
        variant: 1,
        styleSeed: 999,
        growthCount: 1,
        density: 'low',
        stars: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [6, 6, 0, 0],
        status: 'active',
        statusSince: 1_700_000_000_000,
      },
    ],
    objects: [
      {
        id: 200,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 2,
        anchorX: 50,
        anchorY: 60,
        width: 3,
        depth: 3,
        status: 'active',
        startedAt: 1_700_000_000_000,
        finishAt: 1_700_000_300_000,
      },
    ],
    roads: [{ id: 100, grade: 'two_lane', elevated: false, tiles: [10, 11, 12], length: 3 }],
    rails: [{ id: 101, tiles: [400, 401], length: 2 }],
    constructions: [
      {
        id: 300,
        objectId: 201,
        kind: 'upgrade',
        fromLevel: 1,
        toLevel: 2,
        paid: 1_550_000,
        startedAt: 1_700_000_100_000,
        finishAt: 1_700_000_400_000,
        undoUntil: 1_700_000_110_000,
      },
    ],
    totals: {
      residentsByEdu: [40, 60, 30, 10],
      totalPopulation: 140,
      commercialJobsByStars: [6, 6, 0, 0],
      industrialJobsByStars: [12, 0, 0, 0],
      agriculturalJobsByStars: [4, 0, 0, 0],
      agriculturalTiles: 16,
      zoneTileCounts: {
        residential: 20,
        commercial: 8,
        industrial: 15,
        agricultural: 16,
        waste: 2,
        park: 4,
      },
      hourlyMaintenanceFloor: 7_250,
    },
    ports: [
      { pairId: 'slot_1_slot_2', kind: 'highway', side: 'a' },
      { pairId: 'slot_2_slot_6', kind: 'rail', side: 'b' },
    ],
    saleCaps: {
      ratesMilli: {
        'commercial:1': 1000,
        'commercial:2': 750,
        'industrial:2': 600,
      },
      latestRegionGameDate: 19,
    },
    clearedForestRuns: [],
    paidForestCredit: 0,
    zoneUndoWindows: [],
    facilityUpgradeRollbacks: [],
    saleCapHistory: [],
  };
}

describe('verified-codec (CTVF v1)', () => {
  it('空城状态与完整已核状态编解码往返无损且字节流确定', () => {
    const empty = createEmptyVerifiedState();
    expect(decodeVerifiedState(encodeVerifiedState(empty))).toEqual(empty);

    const sample = makeSampleVerifiedState();
    const gz1 = encodeVerifiedState(sample);
    const gz2 = encodeVerifiedState(sample);
    expect(gz1).toEqual(gz2);

    const raw = gunzipSync(gz1);
    expect(raw.byteLength).toBeGreaterThan(VERIFIED_HEADER_BYTES);
    expect(String.fromCharCode(raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0, raw[3] ?? 0)).toBe('CTVF');

    expect(decodeVerifiedState(gz1)).toEqual(sample);
  });

  it('拒绝魔数错误、版本不支持、长度不匹配与 CRC32 损坏', () => {
    const gz = encodeVerifiedState(makeSampleVerifiedState());
    const raw = gunzipSync(gz);

    const badMagic = raw.slice();
    badMagic[3] = 0x5a;
    expect(() => decodeVerifiedState(gzipSync(badMagic, { mtime: 0 }))).toThrow(/magic/i);

    const badVer = raw.slice();
    new DataView(badVer.buffer).setUint16(4, VERIFIED_DATA_VERSION + 2, true);
    expect(() => decodeVerifiedState(gzipSync(badVer, { mtime: 0 }))).toThrow(/verifiedVersion/i);

    const badLen = raw.slice();
    new DataView(badLen.buffer).setUint32(12, 8, true);
    expect(() => decodeVerifiedState(gzipSync(badLen, { mtime: 0 }))).toThrow(/length mismatch/i);

    const badCrc = raw.slice();
    badCrc[badCrc.byteLength - 2] = (badCrc[badCrc.byteLength - 2] ?? 0) ^ 0xff;
    expect(() => decodeVerifiedState(gzipSync(badCrc, { mtime: 0 }))).toThrow(/CRC32/i);
  });

  it('拒绝超限解压炸弹与伪造 ISIZE 炸弹', () => {
    const bombRaw = new Uint8Array(8 * 1024 * 1024 + 32);
    const bombGz = gzipSync(bombRaw, { mtime: 0 });
    expect(() => decodeVerifiedState(bombGz)).toThrow(/Uncompressed size out of bounds/i);

    const forgedGz = gzipSync(new Uint8Array(12 * 1024 * 1024), { mtime: 0 }).slice();
    new DataView(forgedGz.buffer).setUint32(forgedGz.byteLength - 4, 128, true);
    expect(() => decodeVerifiedState(forgedGz)).toThrow(/exceeds bound/i);
  });

  it('编码侧对称校验上限，绝不写出解码侧无法读回的 CTVF', () => {
    const badRoad = makeSampleVerifiedState();
    badRoad.roads = [
      {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: Array.from({ length: 4_097 }, (_, i) => i),
        length: 4_097,
      },
    ];
    expect(() => encodeVerifiedState(badRoad)).toThrow(/segment\.tiles count out of range/i);

    const badPorts = makeSampleVerifiedState();
    badPorts.ports = Array.from({ length: 257 }, (_, i) => ({
      pairId: `p_${String(i)}`,
      kind: 'highway' as const,
      side: 'a' as const,
    }));
    expect(() => encodeVerifiedState(badPorts)).toThrow(/ports count out of range/i);

    const badSaleCaps = makeSampleVerifiedState();
    badSaleCaps.saleCaps = { latestRegionGameDate: 1, ratesMilli: {} };
    for (let i = 0; i < 1_025; i++) {
      badSaleCaps.saleCaps.ratesMilli[`k_${String(i)}`] = 1_000;
    }
    expect(() => encodeVerifiedState(badSaleCaps)).toThrow(/saleCaps count out of range/i);

    const badBuilding = makeSampleVerifiedState();
    const b0 = badBuilding.buildings[0];
    if (!b0) throw new Error('expected sample building');
    badBuilding.buildings = [{ ...b0, width: 17 }];
    expect(() => encodeVerifiedState(badBuilding)).toThrow(/footprint exceeds bounds/i);

    const maxFacilityState = makeSampleVerifiedState();
    const o0 = maxFacilityState.objects[0];
    if (!o0) throw new Error('expected sample facility');
    maxFacilityState.objects = [{ ...o0, anchorX: 0, anchorY: 0, width: 64, depth: 64 }];
    expect(decodeVerifiedState(encodeVerifiedState(maxFacilityState)).objects[0]).toMatchObject({
      width: 64,
      depth: 64,
    });

    const badFacility = makeSampleVerifiedState();
    badFacility.objects = [{ ...o0, anchorX: 0, anchorY: 0, width: 65, depth: 1 }];
    expect(() => encodeVerifiedState(badFacility)).toThrow(/footprint exceeds bounds/i);

    const truncatedFacility = makeSampleVerifiedState();
    truncatedFacility.objects = [{ ...o0, anchorX: 0, anchorY: 0, width: 256, depth: 256 }];
    expect(() => encodeVerifiedState(truncatedFacility)).toThrow(/footprint exceeds bounds/i);
  });

  it('向后兼容旧版 CTVF（无 10/11 段）并无损往返持久化 clearedForestRuns 与 paidForestCredit，严格校验边界与尾随字节', () => {
    // 1. 旧版格式（仅 1..9 段，不含段 10/11）：解码缺省 clearedForestRuns=[] 与 paidForestCredit=0
    const legacyState = makeSampleVerifiedState();
    const legacyGz = encodeVerifiedState(legacyState);
    const legacyRaw = gunzipSync(legacyGz);
    const legacySections = readSections(legacyRaw.subarray(VERIFIED_HEADER_BYTES));
    expect(legacySections.has(10)).toBe(false);
    expect(legacySections.has(11)).toBe(false);
    const decodedLegacy = decodeVerifiedState(legacyGz);
    expect(decodedLegacy.clearedForestRuns).toEqual([]);
    expect(decodedLegacy.paidForestCredit).toBe(0);

    // 2. 携带 clearedForestRuns 与 paidForestCredit 的完整往返
    const withForest = makeSampleVerifiedState();
    withForest.clearedForestRuns = [
      { start: 100, count: 5 },
      { start: 512, count: 12 },
    ];
    withForest.paidForestCredit = 7;
    const forestGz = encodeVerifiedState(withForest);
    const forestRaw = gunzipSync(forestGz);
    const forestSections = readSections(forestRaw.subarray(VERIFIED_HEADER_BYTES));
    expect(forestSections.has(10)).toBe(true);
    expect(forestSections.has(11)).toBe(true);
    expect(decodeVerifiedState(forestGz)).toEqual(withForest);

    // 3. 编码侧拒绝负值与超 65536 上限的 paidForestCredit
    const negCredit = makeSampleVerifiedState();
    negCredit.paidForestCredit = -1;
    expect(() => encodeVerifiedState(negCredit)).toThrow(/paidForestCredit count out of range/i);

    const hugeCredit = makeSampleVerifiedState();
    hugeCredit.paidForestCredit = 65_537;
    expect(() => encodeVerifiedState(hugeCredit)).toThrow(/paidForestCredit count out of range/i);

    // 4. 解码侧拒绝段 11 尾随多余字节与超上限值
    const rebuildWithBadSection11 = (section11Payload: Uint8Array): Uint8Array => {
      const payloadWriter = new ByteWriter(512);
      for (const [id, bytes] of legacySections.entries()) {
        writeSection(payloadWriter, id, bytes);
      }
      writeSection(payloadWriter, 11, section11Payload);
      const payload = payloadWriter.toUint8Array();
      const raw = new Uint8Array(VERIFIED_HEADER_BYTES + payload.byteLength);
      const view = new DataView(raw.buffer);
      writeMagic4(raw, 'CTVF');
      view.setUint16(4, VERIFIED_DATA_VERSION, true);
      view.setUint16(6, 1, true);
      view.setUint32(8, 42, true);
      view.setUint32(12, payload.byteLength, true);
      view.setUint32(16, crc32(payload), true);
      raw.set(payload, VERIFIED_HEADER_BYTES);
      return gzipSync(raw, { mtime: 0 });
    };

    // 5 字节（4 字节 u32 + 1 字节尾随垃圾）
    const trailingBytes = new Uint8Array([3, 0, 0, 0, 0xff]);
    expect(() => decodeVerifiedState(rebuildWithBadSection11(trailingBytes))).toThrow(
      /Trailing bytes in paidForestCredit/i,
    );

    // u32 值 70_000 超出 65_536 上限
    const outOfRangeWriter = new ByteWriter(4);
    outOfRangeWriter.writeU32(70_000);
    expect(() =>
      decodeVerifiedState(rebuildWithBadSection11(outOfRangeWriter.toUint8Array())),
    ).toThrow(/paidForestCredit count out of range/i);
  });

  it('支持 CTVF 可选段 12（zoneUndoWindows）无损往返、缺省向后兼容及超限/越界防 OOM 校验', () => {
    // 1. 空 zoneUndoWindows 不写入段 12，旧 CTVF 缺省解码为空数组
    const emptyWin = makeSampleVerifiedState();
    const emptyGz = encodeVerifiedState(emptyWin);
    const emptySections = readSections(gunzipSync(emptyGz).subarray(VERIFIED_HEADER_BYTES));
    expect(emptySections.has(12)).toBe(false);
    expect(decodeVerifiedState(emptyGz).zoneUndoWindows).toEqual([]);

    // 2. 非空 zoneUndoWindows 写入段 12 并无损往返
    const withWin = makeSampleVerifiedState();
    withWin.zoneUndoWindows = [
      {
        constructionId: 888,
        undoUntil: 1_700_000_010_000,
        paid: 64_000,
        forestTilesPaid: 4,
        runs: [
          { start: 100, count: 4, prevZone: 0, prevDensity: 0, newZone: 1, newDensity: 2 },
          { start: 356, count: 2, prevZone: 1, prevDensity: 2, newZone: 2, newDensity: 0 },
        ],
      },
    ];
    const winGz = encodeVerifiedState(withWin);
    const winSections = readSections(gunzipSync(winGz).subarray(VERIFIED_HEADER_BYTES));
    expect(winSections.has(12)).toBe(true);
    expect(decodeVerifiedState(winGz)).toEqual(withWin);

    // 3. 编码侧拒绝越界 run 与非法 zone 码
    const badRun = makeSampleVerifiedState();
    badRun.zoneUndoWindows = [
      {
        constructionId: 900,
        undoUntil: 10_000,
        paid: 0,
        forestTilesPaid: 0,
        runs: [
          { start: 65_530, count: 10, prevZone: 0, prevDensity: 0, newZone: 1, newDensity: 0 },
        ],
      },
    ];
    expect(() => encodeVerifiedState(badRun)).toThrow(/ZoneUndoRun out of bounds/i);

    // 4. 解码侧拒绝跨窗口累计 run 数超 65_536 上限（防 OOM）
    const buildCtvfWithSection12 = (sec12: Uint8Array): Uint8Array => {
      const payloadWriter = new ByteWriter(512);
      for (const [id, bytes] of emptySections.entries()) {
        writeSection(payloadWriter, id, bytes);
      }
      writeSection(payloadWriter, 12, sec12);
      const payload = payloadWriter.toUint8Array();
      const raw = new Uint8Array(VERIFIED_HEADER_BYTES + payload.byteLength);
      const view = new DataView(raw.buffer);
      writeMagic4(raw, 'CTVF');
      view.setUint16(4, VERIFIED_DATA_VERSION, true);
      view.setUint16(6, 1, true);
      view.setUint32(8, 42, true);
      view.setUint32(12, payload.byteLength, true);
      view.setUint32(16, crc32(payload), true);
      raw.set(payload, VERIFIED_HEADER_BYTES);
      return gzipSync(raw, { mtime: 0 });
    };

    const badSec12 = new ByteWriter(64);
    badSec12.writeU16(2);
    // Window 1: 40_000 runs (仅写头，在读取第 2 窗头之前或校验 runCount 时即拦截)
    badSec12.writeU32(1);
    badSec12.writeSafeInt64(10_000);
    badSec12.writeU32(0);
    badSec12.writeU32(0);
    badSec12.writeU32(65_537);
    expect(() => decodeVerifiedState(buildCtvfWithSection12(badSec12.toUint8Array()))).toThrow(
      /zoneUndoWindow\.runs count out of range/i,
    );
  });

  it('支持 CTVF 可选段 13（facilityUpgradeRollbacks）无损往返、缺省向后兼容及超限/重复/尾随字节校验', () => {
    // 1. 空数组不写入段 13，旧 CTVF 缺省解码为空数组
    const emptyState = makeSampleVerifiedState();
    const emptyGz = encodeVerifiedState(emptyState);
    const emptySections = readSections(gunzipSync(emptyGz).subarray(VERIFIED_HEADER_BYTES));
    expect(emptySections.has(13)).toBe(false);
    expect(decodeVerifiedState(emptyGz).facilityUpgradeRollbacks).toEqual([]);

    // 2. 非空回滚记录写入段 13 并无损往返
    const withRollbacks = makeSampleVerifiedState();
    withRollbacks.facilityUpgradeRollbacks = [
      {
        constructionId: 501,
        facilityId: 50,
        fromSubtype: 'thermalPowerPlant',
        fromLevel: 1,
        fromAnchorX: 10,
        fromAnchorY: 12,
        fromWidth: 2,
        fromDepth: 2,
        clearedForestTiles: [10 * 256 + 12, 11 * 256 + 12],
      },
    ];
    const rbGz = encodeVerifiedState(withRollbacks);
    const rbSections = readSections(gunzipSync(rbGz).subarray(VERIFIED_HEADER_BYTES));
    expect(rbSections.has(13)).toBe(true);
    expect(decodeVerifiedState(rbGz)).toEqual(withRollbacks);

    // 3. 编码侧拒绝超 1024 条、单条超 64 格森林、重复 constructionId 与越界锚点
    const tooMany = makeSampleVerifiedState();
    tooMany.facilityUpgradeRollbacks = Array.from({ length: 1_025 }, (_, i) => ({
      constructionId: i + 1,
      facilityId: i + 1,
      fromSubtype: 'waterPlant',
      fromLevel: 1,
      fromAnchorX: 0,
      fromAnchorY: 0,
      fromWidth: 2,
      fromDepth: 2,
      clearedForestTiles: [],
    }));
    expect(() => encodeVerifiedState(tooMany)).toThrow(
      /facilityUpgradeRollbacks count out of range/i,
    );

    const tooManyTiles = makeSampleVerifiedState();
    tooManyTiles.facilityUpgradeRollbacks = [
      {
        constructionId: 601,
        facilityId: 60,
        fromSubtype: 'waterPlant',
        fromLevel: 1,
        fromAnchorX: 10,
        fromAnchorY: 10,
        fromWidth: 2,
        fromDepth: 2,
        clearedForestTiles: Array.from({ length: 129 }, (_, i) => i),
      },
    ];
    expect(() => encodeVerifiedState(tooManyTiles)).toThrow(
      /facilityUpgradeRollback\.clearedForestTiles count out of range/i,
    );

    const dupIds = makeSampleVerifiedState();
    dupIds.facilityUpgradeRollbacks = [
      {
        constructionId: 701,
        facilityId: 70,
        fromSubtype: 'waterPlant',
        fromLevel: 1,
        fromAnchorX: 10,
        fromAnchorY: 10,
        fromWidth: 2,
        fromDepth: 2,
        clearedForestTiles: [],
      },
      {
        constructionId: 701,
        facilityId: 71,
        fromSubtype: 'waterPlant',
        fromLevel: 1,
        fromAnchorX: 20,
        fromAnchorY: 20,
        fromWidth: 2,
        fromDepth: 2,
        clearedForestTiles: [],
      },
    ];
    expect(() => encodeVerifiedState(dupIds)).toThrow(/Duplicate facilityUpgradeRollback/i);

    // 4. 解码侧拒绝段 13 尾随垃圾字节
    const sec13 = rbSections.get(13);
    if (!sec13) throw new Error('expected section 13');
    const trailingSec13 = new Uint8Array(sec13.byteLength + 1);
    trailingSec13.set(sec13, 0);
    const pw = new ByteWriter(512);
    for (const [id, bytes] of emptySections.entries()) {
      writeSection(pw, id, bytes);
    }
    writeSection(pw, 13, trailingSec13);
    const payload = pw.toUint8Array();
    const raw = new Uint8Array(VERIFIED_HEADER_BYTES + payload.byteLength);
    const view = new DataView(raw.buffer);
    writeMagic4(raw, 'CTVF');
    view.setUint16(4, VERIFIED_DATA_VERSION, true);
    view.setUint16(6, 1, true);
    view.setUint32(8, 42, true);
    view.setUint32(12, payload.byteLength, true);
    view.setUint32(16, crc32(payload), true);
    raw.set(payload, VERIFIED_HEADER_BYTES);
    expect(() => decodeVerifiedState(gzipSync(raw, { mtime: 0 }))).toThrow(
      /Trailing bytes in facilityUpgradeRollbacks/i,
    );
  });
});
