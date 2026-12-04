import { gunzipSync, gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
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
});
