import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createInitialCitySave, type CitySaveData } from './save-codec';
import {
  buildVisitSnapshotFromSave,
  decodeVisitSnapshot,
  encodeVisitSnapshot,
  VISIT_SNAPSHOT_GRID_SIZE,
  VISIT_SNAPSHOT_HEADER_BYTES,
  VISIT_SNAPSHOT_VERSION,
  type VisitBuildingRecord,
  type VisitSnapshotData,
} from './visit-snapshot';

const TILE_COUNT = VISIT_SNAPSHOT_GRID_SIZE * VISIT_SNAPSHOT_GRID_SIZE;

function createEmptySnapshot(overrides: Partial<VisitSnapshotData> = {}): VisitSnapshotData {
  return {
    gridSize: VISIT_SNAPSHOT_GRID_SIZE,
    level: 1,
    population: 0,
    satisfactionTier: 2,
    simTime: 0,
    climate: 'temperate',
    zones: new Uint8Array(TILE_COUNT),
    densityCaps: new Uint8Array(TILE_COUNT),
    clearedForest: new Uint8Array(TILE_COUNT),
    buildings: [],
    farms: [],
    roads: [],
    junctions: [],
    rails: [],
    facilities: [],
    areas: [],
    ...overrides,
  };
}

describe('CTVS v1 参观快照编解码器', () => {
  it('空城编码与解码完全往返一致且确定性字节相同', () => {
    const empty = createEmptySnapshot();
    const bytesA = encodeVisitSnapshot(empty);
    const bytesB = encodeVisitSnapshot(empty);

    expect(bytesA).toEqual(bytesB);
    expect(bytesA.byteLength).toBeLessThan(1_024);

    const decoded = decodeVisitSnapshot(bytesA);
    expect(decoded).toEqual(empty);
  });

  it('包含建筑、农田、道路、路口、铁路、设施与面状用地的丰富城市完全往返一致', () => {
    const zones = new Uint8Array(TILE_COUNT);
    const densityCaps = new Uint8Array(TILE_COUNT);
    const clearedForest = new Uint8Array(TILE_COUNT);
    zones.fill(1, 100, 140);
    densityCaps.fill(2, 100, 140);
    zones.fill(2, 200, 220);
    densityCaps.fill(1, 200, 220);
    clearedForest.fill(1, 50, 80);
    clearedForest[65_535] = 1;

    const rich: VisitSnapshotData = {
      gridSize: VISIT_SNAPSHOT_GRID_SIZE,
      level: 7,
      population: 48_320,
      satisfactionTier: 4,
      simTime: 864_000,
      climate: 'cold',
      zones,
      densityCaps,
      clearedForest,
      buildings: [
        {
          id: 101,
          type: 'residential',
          category: 'residential',
          variant: 3,
          styleSeed: 0x12345678,
          anchorX: 10,
          anchorY: 12,
          width: 2,
          height: 2,
          stars: 3,
          density: 'medium',
          residentsOrJobs: 240,
        },
        {
          id: 102,
          type: 'commercial',
          category: 'mall_general',
          variant: 1,
          styleSeed: 0x9abcdef0,
          anchorX: 15,
          anchorY: 12,
          width: 3,
          height: 2,
          stars: 4,
          density: 'high',
          residentsOrJobs: 180,
        },
        {
          id: 103,
          type: 'industrial',
          category: 'electronics',
          variant: 2,
          styleSeed: 42,
          anchorX: 30,
          anchorY: 40,
          width: 4,
          height: 3,
          stars: 2,
          density: 'low',
          residentsOrJobs: 95,
        },
      ],
      farms: [
        {
          id: 201,
          category: 'grain_farm',
          variant: 0,
          anchorX: 80,
          anchorY: 90,
          width: 4,
          height: 4,
          stars: 2,
        },
      ],
      roads: [
        { id: 1, grade: 'two_lane', elevated: false, tiles: [100, 101, 102] },
        { id: 2, grade: 'highway', elevated: true, tiles: [500, 501, 502, 503] },
      ],
      junctions: [
        { id: 1, kind: 'signal', tiles: [101] },
        { id: 2, kind: 'roundabout', tiles: [256 * 10 + 10, 256 * 10 + 11] },
      ],
      rails: [{ id: 10, tiles: [256 * 50 + 1, 256 * 50 + 2, 256 * 50 + 3] }],
      facilities: [
        {
          id: 301,
          kind: 'public_service',
          level: 1,
          anchorX: 20,
          anchorY: 20,
          width: 2,
          height: 2,
          subtype: 'hospital',
        },
        {
          id: 302,
          kind: 'metro_station',
          level: 1,
          anchorX: 25,
          anchorY: 25,
          width: 2,
          height: 2,
        },
        {
          id: 303,
          kind: 'reward_building',
          level: 1,
          anchorX: 40,
          anchorY: 40,
          width: 4,
          height: 4,
          subtype: 'city_hall',
        },
      ],
      areas: [
        { kind: 'park', tiles: [1024, 1025, 1280, 1281], variant: 'small_park' },
        { kind: 'waste', tiles: [2048, 2049] },
      ],
    };

    const bytes = encodeVisitSnapshot(rich);
    const decoded = decodeVisitSnapshot(bytes);
    expect(decoded).toEqual(rich);
  });

  it('满城规模（8,000 栋楼 + 路网 + 设施）压缩后体积远低于 100 KB 且不含敏感字段', () => {
    const zones = new Uint8Array(TILE_COUNT);
    const densityCaps = new Uint8Array(TILE_COUNT);
    const clearedForest = new Uint8Array(TILE_COUNT);
    const categories = ['residential', 'mall_general', 'electronics', 'office_tech'];
    const types = ['residential', 'commercial', 'industrial', 'commercial'] as const;
    const densities = ['low', 'medium', 'high'] as const;
    const buildings: VisitBuildingRecord[] = [];

    let id = 1;
    for (let y = 0; y < 200; y += 2) {
      for (let x = 0; x < 160; x += 2) {
        const idx = id % categories.length;
        const tile = y * 256 + x;
        zones[tile] = (idx % 3) + 1;
        densityCaps[tile] = id % 3;
        clearedForest[tile] = 1;
        buildings.push({
          id,
          type: types[idx] ?? 'residential',
          category: categories[idx] ?? 'residential',
          variant: id % 6,
          styleSeed: (id * 2654435761) >>> 0,
          anchorX: x,
          anchorY: y,
          width: 2,
          height: 2,
          stars: (id % 4) + 1,
          density: densities[id % 3] ?? 'low',
          residentsOrJobs: 20 + (id % 150),
        });
        id += 1;
      }
    }
    expect(buildings).toHaveLength(8_000);

    const snapshot = createEmptySnapshot({
      level: 10,
      population: 650_000,
      satisfactionTier: 3,
      simTime: 2_000_000,
      climate: 'hot',
      zones,
      densityCaps,
      clearedForest,
      buildings,
      roads: [
        {
          id: 90_001,
          grade: 'four_lane',
          elevated: false,
          tiles: Array.from({ length: 200 }, (_, i) => i),
        },
      ],
    });

    const encoded = encodeVisitSnapshot(snapshot);
    expect(encoded.byteLength).toBeLessThan(100 * 1024);

    const decoded = decodeVisitSnapshot(encoded);
    expect(decoded.buildings).toHaveLength(8_000);
    expect(decoded.population).toBe(650_000);
    expect(decoded).toEqual(snapshot);

    // 验证只读结构键集不含任何敏感或自由文本字段
    const keys = Object.keys(decoded);
    expect(keys).not.toContain('money');
    expect(keys).not.toContain('taxByClass');
    expect(keys).not.toContain('jobAssignments');
    expect(keys).not.toContain('recentHourlyLedger');
    expect(keys).not.toContain('localMails');
    expect(keys).not.toContain('cityName');
    expect(keys).not.toContain('nickname');
  });

  it('拒绝非法魔数、不支持的版本、截断与损坏的 CRC32 字节流', () => {
    const validBytes = encodeVisitSnapshot(createEmptySnapshot());

    // 非 gzip 字节
    expect(() => decodeVisitSnapshot(new Uint8Array([1, 2, 3, 4]))).toThrow();

    // 截断的 gzip
    expect(() => decodeVisitSnapshot(validBytes.subarray(0, validBytes.byteLength - 6))).toThrow();

    // 构造非法魔数（CTSV 而非 CTVS）
    const badMagicRaw = new Uint8Array(VISIT_SNAPSHOT_HEADER_BYTES);
    badMagicRaw.set([0x43, 0x54, 0x53, 0x56], 0);
    expect(() => decodeVisitSnapshot(gzipSync(badMagicRaw, { mtime: 0 }))).toThrow(/magic/i);

    // 构造不支持的版本号（v2）
    const badVerRaw = new Uint8Array(VISIT_SNAPSHOT_HEADER_BYTES);
    badVerRaw.set([0x43, 0x54, 0x56, 0x53], 0);
    const verView = new DataView(badVerRaw.buffer);
    verView.setUint16(4, VISIT_SNAPSHOT_VERSION + 1, true);
    verView.setUint16(6, VISIT_SNAPSHOT_GRID_SIZE, true);
    verView.setUint8(8, 1);
    verView.setUint8(9, 2);
    verView.setUint8(10, 1);
    expect(() => decodeVisitSnapshot(gzipSync(badVerRaw, { mtime: 0 }))).toThrow(/version/i);

    // 构造 CRC32 不匹配的载荷
    const badCrcRaw = new Uint8Array(VISIT_SNAPSHOT_HEADER_BYTES + 4);
    badCrcRaw.set([0x43, 0x54, 0x56, 0x53], 0);
    const crcView = new DataView(badCrcRaw.buffer);
    crcView.setUint16(4, VISIT_SNAPSHOT_VERSION, true);
    crcView.setUint16(6, VISIT_SNAPSHOT_GRID_SIZE, true);
    crcView.setUint8(8, 1);
    crcView.setUint8(9, 2);
    crcView.setUint8(10, 1);
    crcView.setUint32(20, 4, true);
    crcView.setUint32(24, 0xdeadbeef, true);
    expect(() => decodeVisitSnapshot(gzipSync(badCrcRaw, { mtime: 0 }))).toThrow(/CRC32/i);
  });

  it('buildVisitSnapshotFromSave 准确提取全量视觉层并屏蔽资金与模拟敏感状态', () => {
    const save: CitySaveData = createInitialCitySave({
      simTime: 432_000,
      money: 99_999_999,
      saveSeq: 12,
    });
    save.zonePatches = [
      { start: 10, count: 4, zone: 'residential', densityCap: 'high' },
      { start: 30, count: 2, zone: 'agricultural', densityCap: 'low' },
    ];
    save.clearedForestRuns = [{ start: 100, count: 5 }];
    save.buildings = [
      {
        id: 1,
        type: 'residential',
        anchorX: 10,
        anchorY: 0,
        width: 2,
        depth: 2,
        doorRoadId: 10,
        category: 'residential',
        variant: 1,
        styleSeed: 777,
        growthCount: 3,
        density: 'high',
        stars: 2,
        residentsByEdu: [10, 20, 30, 40],
        jobsByStars: [0, 0, 0, 0],
        status: 'active',
        statusSince: 1000,
      },
      {
        id: 2,
        type: 'commercial',
        anchorX: 14,
        anchorY: 0,
        width: 2,
        depth: 3,
        doorRoadId: 10,
        category: 'mall_general',
        variant: 2,
        styleSeed: 888,
        growthCount: 1,
        density: 'medium',
        stars: 3,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [5, 15, 25, 5],
        status: 'active',
        statusSince: 2000,
      },
      {
        id: 3,
        type: 'agricultural',
        anchorX: 30,
        anchorY: 0,
        width: 3,
        depth: 3,
        doorRoadId: 10,
        category: 'grain_farm',
        variant: 0,
        styleSeed: 999,
        growthCount: 1,
        density: 'low',
        stars: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [12, 0, 0, 0],
        status: 'active',
        statusSince: 3000,
      },
    ];
    save.buildingRuntime = [
      {
        buildingId: 1,
        doorDir: 0,
        visualStars: 4,
        lowPerfDays: 0,
        flags: 0,
        densitySince: 0,
        starsSince: 0,
        visualStarSince: 0,
        incomeDayRing: [0, 0, 0],
        satisfaction: 820,
        envAvg: 100,
      },
    ];
    save.roads = [{ id: 10, grade: 'four_lane', elevated: false, tiles: [1, 2, 3], length: 3 }];
    save.intersections = [{ tileIndex: 2, kind: 'roundabout' }];
    save.rails = [{ id: 20, tiles: [256, 257], length: 2 }];
    save.objects = [
      {
        id: 30,
        kind: 'public_service',
        subtype: 'policeStation',
        level: 1,
        anchorX: 50,
        anchorY: 50,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: 0,
        finishAt: 100,
      },
      {
        id: 31,
        kind: 'park',
        subtype: 'park',
        level: 1,
        anchorX: 60,
        anchorY: 60,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: 0,
        finishAt: 100,
      },
      {
        id: 32,
        kind: 'waste_site',
        subtype: 'waste_site',
        level: 1,
        anchorX: 70,
        anchorY: 70,
        width: 2,
        depth: 1,
        status: 'active',
        startedAt: 0,
        finishAt: 100,
      },
    ];
    save.jobAssignments = [
      {
        residentialId: 1,
        employerId: 2,
        edu: 2,
        count: 30,
        transitRatioBps: 5000,
        commuteMinutes: 15,
      },
    ];
    save.localMails = [
      {
        id: 'lm_1',
        kind: 'money_negative',
        title: '私密标题不应泄漏',
        createdAt: 1000,
        readAt: null,
        expiresAt: 100_000,
      },
    ];

    const snapshot = buildVisitSnapshotFromSave(save, { level: 5, climate: 'temperate' });
    expect(snapshot.gridSize).toBe(256);
    expect(snapshot.level).toBe(5);
    expect(snapshot.climate).toBe('temperate');
    expect(snapshot.simTime).toBe(432_000);
    expect(snapshot.population).toBe(100);
    expect(snapshot.satisfactionTier).toBe(4);
    expect(snapshot.zones[10]).toBe(1);
    expect(snapshot.densityCaps[10]).toBe(2);
    expect(snapshot.zones[30]).toBe(4);
    expect(snapshot.clearedForest[100]).toBe(1);
    expect(snapshot.clearedForest[105]).toBe(0);

    expect(snapshot.buildings).toEqual([
      {
        id: 1,
        type: 'residential',
        category: 'residential',
        variant: 1,
        styleSeed: 777,
        anchorX: 10,
        anchorY: 0,
        width: 2,
        height: 2,
        stars: 4,
        density: 'high',
        residentsOrJobs: 100,
      },
      {
        id: 2,
        type: 'commercial',
        category: 'mall_general',
        variant: 2,
        styleSeed: 888,
        anchorX: 14,
        anchorY: 0,
        width: 2,
        height: 3,
        stars: 3,
        density: 'medium',
        residentsOrJobs: 50,
      },
    ]);
    expect(snapshot.farms).toEqual([
      {
        id: 3,
        category: 'grain_farm',
        variant: 0,
        anchorX: 30,
        anchorY: 0,
        width: 3,
        height: 3,
        stars: 2,
      },
    ]);
    expect(snapshot.roads).toEqual([
      { id: 10, grade: 'four_lane', elevated: false, tiles: [1, 2, 3] },
    ]);
    expect(snapshot.junctions).toEqual([{ id: 1, kind: 'roundabout', tiles: [2] }]);
    expect(snapshot.rails).toEqual([{ id: 20, tiles: [256, 257] }]);
    expect(snapshot.facilities).toEqual([
      {
        id: 30,
        kind: 'public_service',
        level: 1,
        anchorX: 50,
        anchorY: 50,
        width: 2,
        height: 2,
        subtype: 'policeStation',
      },
    ]);
    expect(snapshot.areas).toEqual([
      {
        kind: 'park',
        tiles: [60 * 256 + 60, 60 * 256 + 61, 61 * 256 + 60, 61 * 256 + 61],
        variant: 'small_park',
      },
      {
        kind: 'waste',
        tiles: [70 * 256 + 70, 70 * 256 + 71],
        variant: 'landfill',
      },
    ]);

    // 确认编码后能无损解码，且编码内容中不含任何本地通知私密文字
    const encoded = encodeVisitSnapshot(snapshot);
    expect(decodeVisitSnapshot(encoded)).toEqual(snapshot);
    expect(JSON.stringify(snapshot)).not.toContain('私密');
    expect(JSON.stringify(snapshot)).not.toContain('99999999');
  });
});
