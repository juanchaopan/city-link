import { gunzipSync, gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ByteWriter, readSections, writeSection } from './binary-io';
import {
  decodeClearedForestSection,
  decodeIntersectionsSection,
  decodeRoadsSection,
  encodeClearedForestSection,
  encodeIntersectionsSection,
  encodeRoadsSection,
} from './codec-sections';
import { crc32 } from './crypto';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  computeSaveHash,
  createInitialCitySave,
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
} from './save-codec';
import type { CitySaveData } from './save-codec';
import {
  addRoadSegment,
  createCitySimState,
  setForestCleared,
  setIntersectionOverride,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';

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
  save.intersections = [
    { tileIndex: 2_570, kind: 'roundabout' },
    { tileIndex: 5_140, kind: 'signal' },
  ];
  save.clearedForestRuns = [
    { start: 100, count: 12 },
    { start: 512, count: 6 },
  ];
  return save;
}

describe('save-codec (CTSV v2 & v1 compat)', () => {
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

  it('兼容解码 CTSV v1 存档（缺省段默认空）并在未传 v2 可选字段时自动编码为 v2', () => {
    const sample = makeSampleSave();
    const { bytes: v2Bytes } = encodeCitySave(sample);
    const v2Raw = gunzipSync(v2Bytes);

    // 剥离 v2 的 8/9 两段并把头版本改为 1，构造真实 CTSV v1 字节流
    const v2Sections = readSections(v2Raw.subarray(SAVE_HEADER_BYTES));
    const v1PayloadWriter = new ByteWriter(512);
    for (let id = 1; id <= 7; id++) {
      const sec = v2Sections.get(id);
      if (!sec) throw new Error(`missing section ${String(id)}`);
      writeSection(v1PayloadWriter, id, sec);
    }
    const v1Payload = v1PayloadWriter.toUint8Array();
    const v1Raw = new Uint8Array(SAVE_HEADER_BYTES + v1Payload.byteLength);
    v1Raw.set(v2Raw.subarray(0, SAVE_HEADER_BYTES), 0);
    const v1View = new DataView(v1Raw.buffer);
    v1View.setUint16(4, 1, true);
    v1View.setUint32(32, v1Payload.byteLength, true);
    v1View.setUint32(36, crc32(v1Payload), true);
    v1Raw.set(v1Payload, SAVE_HEADER_BYTES);

    const decodedV1 = decodeCitySave(gzipSync(v1Raw, { mtime: 0 }));
    expect(decodedV1.header.schemaVersion).toBe(1);
    expect(decodedV1.roads).toEqual(sample.roads);
    expect(decodedV1.localState).toEqual(sample.localState);
    expect(decodedV1.intersections).toEqual([]);
    expect(decodedV1.clearedForestRuns).toEqual([]);

    // 构造未传 intersections / clearedForestRuns 的旧式对象直接编码，自动写出 v2
    const legacyShape: CitySaveData = {
      header: { ...decodedV1.header },
      zonePatches: decodedV1.zonePatches,
      buildings: decodedV1.buildings,
      roads: decodedV1.roads,
      rails: decodedV1.rails,
      objects: decodedV1.objects,
      constructions: decodedV1.constructions,
      localState: decodedV1.localState,
    };
    const reEncoded = encodeCitySave(legacyShape);
    const decodedReEncoded = decodeCitySave(reEncoded.bytes);
    expect(decodedReEncoded.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    expect(decodedReEncoded.intersections).toEqual([]);
    expect(decodedReEncoded.clearedForestRuns).toEqual([]);
  });

  it('exportCitySave + loadCitySaveIntoState 往返后路网图节点/边/连通分量与全部派生网格逐字节一致', () => {
    const state = createCitySimState({
      saveSeq: 9,
      simTime: 7_200,
      money: 1_800_000,
      creditsApplied: 3,
      flags: 2,
    });
    const t = (x: number, y: number): number => y * SIM_MAP_SIZE + x;

    // 十字普通路 + 地面高速 + 匝道 + 高架高速 + 在建道路
    addRoadSegment(state, {
      id: 10,
      grade: 'four_lane',
      elevated: false,
      tiles: [t(8, 10), t(9, 10), t(10, 10), t(11, 10), t(12, 10)],
    });
    addRoadSegment(state, {
      id: 11,
      grade: 'two_lane',
      elevated: false,
      tiles: [t(10, 8), t(10, 9), t(10, 10), t(10, 11), t(10, 12)],
    });
    addRoadSegment(state, {
      id: 12,
      grade: 'highway',
      elevated: false,
      tiles: [t(12, 6), t(12, 7), t(12, 8), t(12, 9), t(12, 10), t(12, 11)],
    });
    addRoadSegment(state, {
      id: 13,
      grade: 'highway',
      elevated: true,
      tiles: [t(20, 5), t(20, 6), t(20, 7)],
    });
    addRoadSegment(state, {
      id: 14,
      grade: 'two_lane',
      elevated: false,
      tiles: [t(30, 30), t(31, 30)],
      status: 'constructing',
    });
    upsertConstruction(state, {
      id: 40,
      objectId: 14,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 8_000,
      startedAt: 10_000,
      finishAt: 15_000,
      undoUntil: 20_000,
    });
    upsertFacility(state, {
      id: 20,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 12,
      anchorY: 10,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 30_000,
    });
    upsertRailSegment(state, { id: 30, tiles: [t(40, 40), t(41, 40)], length: 2 });
    upsertBuilding(state, {
      id: 50,
      type: 'residential',
      anchorX: 8,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 10,
      category: 'res_low',
      variant: 1,
      styleSeed: 42,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [12, 4, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 5_000,
    });

    setIntersectionOverride(state, t(10, 10), 'roundabout');
    setForestCleared(state, t(2, 2));
    setForestCleared(state, t(3, 2));
    setForestCleared(state, t(4, 2));
    setForestCleared(state, t(50, 50));

    const beforeGraph = rebuildRoadGridAndGraph(state);
    const exported = exportCitySave(state);
    const { bytes } = encodeCitySave(exported);
    const decoded = decodeCitySave(bytes);
    const restored = loadCitySaveIntoState(decoded);
    const afterGraph = restored.roadGraph;

    // 路网图节点、边、CSR、连通分量与路段分量映射完全一致
    expect(afterGraph.nodeCount).toBe(beforeGraph.nodeCount);
    expect(afterGraph.edgeCount).toBe(beforeGraph.edgeCount);
    expect(afterGraph.componentCount).toBe(beforeGraph.componentCount);
    expect(afterGraph.nodeTile).toEqual(beforeGraph.nodeTile);
    expect(afterGraph.nodeKind).toEqual(beforeGraph.nodeKind);
    expect(afterGraph.nodeLayer).toEqual(beforeGraph.nodeLayer);
    expect(afterGraph.nodeComponent).toEqual(beforeGraph.nodeComponent);
    expect(afterGraph.edgeFrom).toEqual(beforeGraph.edgeFrom);
    expect(afterGraph.edgeTo).toEqual(beforeGraph.edgeTo);
    expect(afterGraph.edgeSegmentId).toEqual(beforeGraph.edgeSegmentId);
    expect(afterGraph.edgeLength).toEqual(beforeGraph.edgeLength);
    expect(afterGraph.edgeGrade).toEqual(beforeGraph.edgeGrade);
    expect(afterGraph.edgeLanes).toEqual(beforeGraph.edgeLanes);
    expect(afterGraph.edgeBaseTravelTime).toEqual(beforeGraph.edgeBaseTravelTime);
    expect(afterGraph.adjOffset).toEqual(beforeGraph.adjOffset);
    expect(afterGraph.adjEdgeIndex).toEqual(beforeGraph.adjEdgeIndex);
    expect(afterGraph.adjNeighborNode).toEqual(beforeGraph.adjNeighborNode);
    expect(afterGraph.segmentComponent).toEqual(beforeGraph.segmentComponent);

    // 全部派生网格层与已清森林位图完全一致
    expect(restored.groundRoadGrid).toEqual(state.groundRoadGrid);
    expect(restored.elevatedRoadGrid).toEqual(state.elevatedRoadGrid);
    expect(restored.railGrid).toEqual(state.railGrid);
    expect(restored.intersectionGrid).toEqual(state.intersectionGrid);
    expect(restored.buildingGrid).toEqual(state.buildingGrid);
    expect(restored.facilityGrid).toEqual(state.facilityGrid);
    expect(restored.clearedForestBits).toEqual(state.clearedForestBits);
    expect(restored.clearedForestTiles).toBe(4);
    expect(restored.intersectionOverrides).toEqual(state.intersectionOverrides);
    expect(restored.nextObjectId).toBe(state.nextObjectId);
  });

  it('C17：道路段解码拒绝 id<1 / 重复 id / length<1 / 总格超限与尾随垃圾字节；v2 读档严格以 clearedForestRuns 位图为准', () => {
    // 1) decodeRoadsSection 校验 id >= 1、length >= 1、id 唯一与无尾随字节
    const makeRawRoadBytes = (
      roads: readonly { id: number; length: number; tiles: number[] }[],
      trailingBytes = 0,
    ): Uint8Array => {
      const w = new ByteWriter();
      w.writeU32(roads.length);
      for (const r of roads) {
        w.writeU32(r.id);
        w.writeU8(0);
        w.writeBool(false);
        w.writeU32(r.length);
        w.writeU16(r.tiles.length);
        for (const tile of r.tiles) w.writeU16(tile);
      }
      for (let i = 0; i < trailingBytes; i++) w.writeU8(0xff);
      return w.toUint8Array();
    };

    expect(() =>
      decodeRoadsSection(makeRawRoadBytes([{ id: 0, length: 2, tiles: [1, 2] }])),
    ).toThrow(/ID must be >= 1/);
    expect(() =>
      decodeRoadsSection(
        makeRawRoadBytes([
          { id: 1, length: 2, tiles: [1, 2] },
          { id: 1, length: 2, tiles: [3, 4] },
        ]),
      ),
    ).toThrow(/Duplicate road segment ID/);
    expect(() =>
      decodeRoadsSection(makeRawRoadBytes([{ id: 1, length: 0, tiles: [1, 2] }])),
    ).toThrow(/length must be >= 1/);
    expect(() =>
      decodeRoadsSection(makeRawRoadBytes([{ id: 1, length: 2, tiles: [1, 2] }], 1)),
    ).toThrow(/Trailing bytes/);

    // 其他段解码器同样拒绝尾随垃圾字节
    const goodRoads = encodeRoadsSection([
      { id: 1, grade: 'two_lane', elevated: false, length: 2, tiles: [1, 2] },
    ]);
    const trailingRoads = new Uint8Array(goodRoads.byteLength + 1);
    trailingRoads.set(goodRoads);
    expect(() => decodeRoadsSection(trailingRoads)).toThrow(/Trailing bytes/);

    const goodInter = encodeIntersectionsSection([{ tileIndex: 10, kind: 'signal' }]);
    const trailingInter = new Uint8Array(goodInter.byteLength + 1);
    trailingInter.set(goodInter);
    expect(() => decodeIntersectionsSection(trailingInter)).toThrow(/Trailing bytes/);

    const goodForest = encodeClearedForestSection([{ start: 5, count: 2 }]);
    const trailingForest = new Uint8Array(goodForest.byteLength + 1);
    trailingForest.set(goodForest);
    expect(() => decodeClearedForestSection(trailingForest)).toThrow(/Trailing bytes/);

    // 2) CTSV v2 读档时 clearedForestRuns 为空则 clearedForestTiles 必为 0，绝不回退信任 localState.clearedForestTiles
    const v2Save = createInitialCitySave();
    v2Save.localState.clearedForestTiles = 999;
    v2Save.clearedForestRuns = [];
    const loadedV2 = loadCitySaveIntoState(v2Save);
    expect(loadedV2.clearedForestTiles).toBe(0);

    // CTSV v1 读档仍兼容回退读取 localState.clearedForestTiles
    const v1Save = createInitialCitySave();
    v1Save.header.schemaVersion = 1;
    v1Save.localState.clearedForestTiles = 42;
    v1Save.clearedForestRuns = [];
    const loadedV1 = loadCitySaveIntoState(v1Save);
    expect(loadedV1.clearedForestTiles).toBe(42);
  });
});
