import { gunzipSync, gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  computeSaveHash,
  createInitialCitySave,
  decodeCitySave,
  encodeCitySave,
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
} from './save-codec';
import type { CitySaveData } from './save-codec';

function makeSampleSave(): CitySaveData {
  const save = createInitialCitySave({
    saveSeq: 12,
    simTime: 48_120,
    money: -1_234_567_890_123,
    creditsApplied: 7,
    flags: 0x0000_0005,
  });
  save.zonePatches = [
    { start: 0, count: 32, zone: 'residential', densityCap: 'low' },
    { start: 256, count: 16, zone: 'commercial', densityCap: 'high' },
    { start: 65_500, count: 36, zone: 'park', densityCap: 'low' },
  ];
  save.buildings = [
    {
      id: 101,
      type: 'residential',
      anchorX: 4,
      anchorY: 8,
      width: 2,
      depth: 3,
      doorRoadId: 10,
      category: 'res_apt',
      variant: 3,
      styleSeed: 0x12345678,
      growthCount: 2,
      density: 'medium',
      stars: 2,
      residentsByEdu: [10, 20, 12, 6],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 1_700_000_000_000,
    },
  ];
  save.roads = [
    { id: 10, grade: 'four_lane', elevated: false, tiles: [100, 101, 102], length: 3 },
    { id: 11, grade: 'highway', elevated: true, tiles: [500, 501], length: 2 },
  ];
  save.rails = [{ id: 20, tiles: [900, 901, 902, 903], length: 4 }];
  save.objects = [
    {
      id: 30,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: 1_700_000_010_000,
      finishAt: 1_700_000_040_000,
    },
  ];
  save.constructions = [
    {
      id: 40,
      objectId: 30,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 600_000,
      startedAt: 1_700_000_010_000,
      finishAt: 1_700_000_040_000,
      undoUntil: 1_700_000_020_000,
      borderPortRef: 'slot_1_slot_2:highway',
    },
  ];
  save.localState = {
    localNetSinceAck: -45_678,
    tutorialStep: 4,
    firstTaxReported: true,
    seenNewTags: ['rail', '农业', 'metro_station'],
    taxHighDays: { residential: 2, commercial: 1, industrial: 0, agricultural: 3 },
    clearedForestTiles: 18,
    nextObjectId: 500,
  };
  return save;
}

describe('save-codec (CTSV v1)', () => {
  it('完整存档编解码往返无损、saveHash 确定且头部为 48 字节', () => {
    const sample = makeSampleSave();
    const first = encodeCitySave(sample);
    const second = encodeCitySave(sample);

    expect(first.bytes).toEqual(second.bytes);
    expect(first.saveHash).toBe(second.saveHash);
    expect(first.saveHash).toBe(computeSaveHash(first.bytes));
    expect(first.saveHash).toMatch(/^[0-9a-f]{64}$/);

    const raw = gunzipSync(first.bytes);
    expect(raw.byteLength).toBeGreaterThan(SAVE_HEADER_BYTES);
    expect(String.fromCharCode(raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0, raw[3] ?? 0)).toBe('CTSV');

    const decoded = decodeCitySave(first.bytes);
    expect(decoded).toEqual(sample);
  });

  it('支持超大安全正整数与负整数资金无损往返', () => {
    for (const money of [0, -1, 1, 9_007_199_254_740_991, -9_007_199_254_740_991]) {
      const save = createInitialCitySave({ money });
      const { bytes } = encodeCitySave(save);
      expect(decodeCitySave(bytes).header.money).toBe(money);
    }
  });

  it('拒绝魔数错误、不支持的 schemaVersion、长度不匹配和 CRC32 损坏', () => {
    const { bytes } = encodeCitySave(makeSampleSave());
    const raw = gunzipSync(bytes);

    // 魔数被破坏
    const badMagic = raw.slice();
    badMagic[0] = 0x58;
    expect(() => decodeCitySave(gzipSync(badMagic, { mtime: 0 }))).toThrow(/magic/i);

    // 版本号不支持
    const badVersion = raw.slice();
    new DataView(badVersion.buffer).setUint16(4, SAVE_SCHEMA_VERSION + 1, true);
    expect(() => decodeCitySave(gzipSync(badVersion, { mtime: 0 }))).toThrow(/schemaVersion/i);

    // 负载长度不匹配
    const badLen = raw.slice();
    new DataView(badLen.buffer).setUint32(32, 12, true);
    expect(() => decodeCitySave(gzipSync(badLen, { mtime: 0 }))).toThrow(/length mismatch/i);

    // 负载单比特篡改触发 CRC32 校验失败
    const badCrc = raw.slice();
    const lastIdx = badCrc.byteLength - 1;
    badCrc[lastIdx] = (badCrc[lastIdx] ?? 0) ^ 0x01;
    expect(() => decodeCitySave(gzipSync(badCrc, { mtime: 0 }))).toThrow(/CRC32/i);
  });

  it('拒绝非法 gzip 数据与超过解压上限的解压炸弹', () => {
    expect(() => decodeCitySave(new Uint8Array([1, 2, 3, 4]))).toThrow(/compressed byte length/i);
    expect(() => decodeCitySave(new Uint8Array(32))).toThrow(/gzip magic/i);

    // 构造合法 gzip 但解压字节数超 8MB 上限的零字节炸弹
    const bombRaw = new Uint8Array(8 * 1024 * 1024 + 64);
    const bombGz = gzipSync(bombRaw, { mtime: 0 });
    expect(() => decodeCitySave(bombGz)).toThrow(/Uncompressed size out of bounds/i);

    // 伪造 ISIZE 为合法小值但实际解压超限
    const forgedGz = gzipSync(new Uint8Array(10 * 1024 * 1024), { mtime: 0 }).slice();
    new DataView(forgedGz.buffer).setUint32(forgedGz.byteLength - 4, 128, true);
    expect(() => decodeCitySave(forgedGz)).toThrow(/exceeds bound/i);
  });

  it('编码侧对称校验上限，超限时立即抛错', () => {
    const badTags = makeSampleSave();
    badTags.localState.seenNewTags = Array.from({ length: 513 }, (_, i) => `tag_${String(i)}`);
    expect(() => encodeCitySave(badTags)).toThrow(/seenNewTags count out of range/i);

    const badRail = makeSampleSave();
    badRail.rails = [{ id: 1, tiles: Array.from({ length: 4_097 }, (_, i) => i), length: 4_097 }];
    expect(() => encodeCitySave(badRail)).toThrow(/segment\.tiles count out of range/i);

    const maxFacilitySave = makeSampleSave();
    const f0 = maxFacilitySave.objects[0];
    if (!f0) throw new Error('expected sample facility');
    maxFacilitySave.objects = [{ ...f0, anchorX: 0, anchorY: 0, width: 64, depth: 64 }];
    expect(decodeCitySave(encodeCitySave(maxFacilitySave).bytes).objects[0]).toMatchObject({
      width: 64,
      depth: 64,
    });

    const badFacilitySave = makeSampleSave();
    badFacilitySave.objects = [{ ...f0, anchorX: 0, anchorY: 0, width: 65, depth: 2 }];
    expect(() => encodeCitySave(badFacilitySave)).toThrow(/footprint exceeds bounds/i);
  });
});
