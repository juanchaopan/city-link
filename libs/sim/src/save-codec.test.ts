import { gunzipSync, gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ByteWriter, readSections, writeSection } from './binary-io';
import {
  createDefaultEconomyProgress,
  decodeEconomyProgressSection,
  encodeEconomyProgressSection,
} from './codec-economy';
import { decodeLocalMailSection, encodeLocalMailSection } from './codec-local-mail';
import {
  createDefaultBudgetByService,
  createDefaultServiceGrace,
  decodeBuildingRuntimeSection,
  decodeClearedForestSection,
  decodeDensityTier,
  decodeIntersectionsSection,
  decodeJobAssignmentsSection,
  decodeRoadsSection,
  decodeServiceStateSection,
  decodeZoneType,
  encodeBuildingRuntimeSection,
  encodeClearedForestSection,
  encodeIntersectionsSection,
  encodeJobAssignmentsSection,
  encodeRoadsSection,
  encodeServiceStateSection,
  SERVICE_GRACE_KEYS,
} from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { crc32 } from './crypto';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  computeSaveHash,
  createInitialCitySave,
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
  restoreCitySimState,
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
  snapshotCitySimState,
} from './save-codec';
import type { CitySaveData } from './save-codec';
import { SimScheduler } from './scheduler';
import { applyVacatingProgress } from './sim-helpers';
import {
  addRoadSegment,
  createCitySimState,
  isZoneForestPaid,
  setForestCleared,
  setIntersectionOverride,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
  upsertTransitLine,
} from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { createEmptyTrafficState } from './traffic-state';
import { applyZoneBrush, applyZoneOrBuildingDemolish } from './zone-actions';

const LAST_SECTION_BY_VERSION = { 1: 7, 2: 9, 3: 11, 4: 12, 5: 14 } as const;

/** 用一份当前版本存档的头和指定的段重新打包，长度和 CRC 都按新负载算好。 */
function repackSave(
  bytes: Uint8Array,
  version: number,
  pickSections: (sections: Map<number, Uint8Array>) => Iterable<readonly [number, Uint8Array]>,
): Uint8Array {
  const source = gunzipSync(bytes);
  const writer = new ByteWriter(512);
  for (const [id, section] of pickSections(readSections(source.subarray(SAVE_HEADER_BYTES)))) {
    writeSection(writer, id, section);
  }
  const payload = writer.toUint8Array();
  const raw = new Uint8Array(SAVE_HEADER_BYTES + payload.byteLength);
  raw.set(source.subarray(0, SAVE_HEADER_BYTES), 0);
  const view = new DataView(raw.buffer);
  view.setUint16(4, version, true);
  view.setUint32(32, payload.byteLength, true);
  view.setUint32(36, crc32(payload), true);
  raw.set(payload, SAVE_HEADER_BYTES);
  return gzipSync(raw, { mtime: 0 });
}

/** 把当前版本的存档裁成某个旧版本：只留那一版已有的段，v1、v2 的本地状态段换成没有尾部扩展的旧格式。 */
function downgradeSave(
  bytes: Uint8Array,
  version: keyof typeof LAST_SECTION_BY_VERSION,
  legacyLocalState?: Uint8Array,
): Uint8Array {
  return repackSave(bytes, version, (sections) =>
    Array.from({ length: LAST_SECTION_BY_VERSION[version] }, (_, i) => {
      const id = i + 1;
      const section = id === 7 && legacyLocalState ? legacyLocalState : sections.get(id);
      if (!section) throw new Error(`missing section ${String(id)}`);
      return [id, section] as const;
    }),
  );
}

function withTrailingByte(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.byteLength + 1);
  out.set(bytes);
  return out;
}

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
    taxByClass: {
      residential: 'low',
      commercial: 'normal',
      industrial: 'high',
      agricultural: 'low',
    },
    simHourCount: 128,
    recentBuildSpend: [120_000, 45_000, 0],
    demandBars: [7_200, 4_500, 3_100, 1_800],
  };
  save.intersections = [
    { tileIndex: 2_570, kind: 'roundabout' },
    { tileIndex: 5_140, kind: 'signal' },
  ];
  save.clearedForestRuns = [
    { start: 100, count: 12 },
    { start: 512, count: 6 },
  ];
  save.buildingRuntime = [
    {
      buildingId: 101,
      doorDir: 2,
      visualStars: 2,
      lowPerfDays: 1,
      flags: 3,
      densitySince: 1_200,
      starsSince: 2_400,
      visualStarSince: 3_600,
      incomeDayRing: [1_800, 2_000, 2_150],
      satisfaction: 640,
      envAvg: -15,
    },
  ];
  save.jobAssignments = [
    {
      residentialId: 101,
      employerId: 202,
      edu: 1,
      count: 14,
      transitRatioBps: 3_500,
      commuteMinutes: 28,
    },
  ];
  return save;
}

describe('save-codec（CTSV 当前版本与旧版本兼容）', () => {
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

  it('兼容解码 CTSV v1 与 v2 存档（旧 localState 无尾扩展、没有后来的段），重新编码后是当前版本', () => {
    const sample = makeSampleSave();
    const { bytes } = encodeCitySave(sample);

    const legacyLocalWriter = new ByteWriter(128);
    legacyLocalWriter.writeSafeInt64(sample.localState.localNetSinceAck);
    legacyLocalWriter.writeU16(sample.localState.tutorialStep);
    legacyLocalWriter.writeBool(sample.localState.firstTaxReported);
    legacyLocalWriter.writeU16(sample.localState.taxHighDays.residential);
    legacyLocalWriter.writeU16(sample.localState.taxHighDays.commercial);
    legacyLocalWriter.writeU16(sample.localState.taxHighDays.industrial);
    legacyLocalWriter.writeU16(sample.localState.taxHighDays.agricultural);
    legacyLocalWriter.writeU32(sample.localState.clearedForestTiles);
    legacyLocalWriter.writeU32(sample.localState.nextObjectId);
    legacyLocalWriter.writeU16(sample.localState.seenNewTags.length);
    for (const tag of sample.localState.seenNewTags) legacyLocalWriter.writeString(tag);
    const legacyLocalBytes = legacyLocalWriter.toUint8Array();

    // 1) CTSV v1（仅段 1..7）
    const decodedV1 = decodeCitySave(downgradeSave(bytes, 1, legacyLocalBytes));
    expect(decodedV1.header.schemaVersion).toBe(1);
    expect(decodedV1.roads).toEqual(sample.roads);
    expect(decodedV1.intersections).toEqual([]);
    expect(decodedV1.clearedForestRuns).toEqual([]);
    expect(decodedV1.buildingRuntime).toEqual([]);
    expect(decodedV1.jobAssignments).toEqual([]);
    expect(decodedV1.localState.taxByClass).toEqual({
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    });
    expect(decodedV1.localState.simHourCount).toBe(0);
    expect(decodedV1.localState.recentBuildSpend).toEqual([0, 0, 0]);
    expect(decodedV1.localState.demandBars).toEqual([0, 0, 0, 0]);

    // 2) CTSV v2（段 1..9，无段 10/11 与 localState 尾扩展）
    const decodedV2 = decodeCitySave(downgradeSave(bytes, 2, legacyLocalBytes));
    expect(decodedV2.header.schemaVersion).toBe(2);
    expect(decodedV2.intersections).toEqual(sample.intersections);
    expect(decodedV2.clearedForestRuns).toEqual(sample.clearedForestRuns);
    expect(decodedV2.buildingRuntime).toEqual([]);
    expect(decodedV2.jobAssignments).toEqual([]);

    // 读旧 v2 档到模拟状态：自动为无运行态的楼补默认运行态，并从 zonePatches 重建 zoneGrid/densityGrid
    const restoredFromV2 = restoreCitySimState(decodedV2);
    expect(restoredFromV2.buildingRuntime.get(101)?.visualStars).toBe(2);
    expect(decodeZoneType(restoredFromV2.zoneGrid[0] ?? 0)).toBe('residential');
    expect(decodeZoneType(restoredFromV2.zoneGrid[256] ?? 0)).toBe('commercial');
    expect(decodeDensityTier(restoredFromV2.densityGrid[256] ?? 0)).toBe('high');

    // 3) 没带可选字段的旧对象直接编码，写出当前版本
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
    expect(decodedReEncoded.buildingRuntime).toEqual([]);
    expect(decodedReEncoded.jobAssignments).toEqual([]);
    expect(decodedReEncoded.transitLines).toEqual([]);
    expect(decodedReEncoded.traffic).toEqual(createEmptyTrafficState());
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
    expect(() => decodeRoadsSection(withTrailingByte(goodRoads))).toThrow(/Trailing bytes/);

    const goodInter = encodeIntersectionsSection([{ tileIndex: 10, kind: 'signal' }]);
    expect(() => decodeIntersectionsSection(withTrailingByte(goodInter))).toThrow(/Trailing bytes/);

    const goodForest = encodeClearedForestSection([{ start: 5, count: 2 }]);
    expect(() => decodeClearedForestSection(withTrailingByte(goodForest))).toThrow(
      /Trailing bytes/,
    );

    // 2) CTSV v2 起读档时 clearedForestRuns 为空则 clearedForestTiles 必为 0，绝不回退信任 localState.clearedForestTiles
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

  it('段 10（建筑运行态）与段 11（就业分配）往返无损、校验非法值并通过 snapshot/restore 完整保留', () => {
    const rtBytes = encodeBuildingRuntimeSection([
      {
        buildingId: 10,
        doorDir: 3,
        visualStars: 4,
        lowPerfDays: 2,
        flags: 1,
        densitySince: 100,
        starsSince: 200,
        visualStarSince: 300,
        incomeDayRing: [3_500, 3_800, 4_000],
        satisfaction: 810,
        envAvg: -45,
      },
    ]);
    expect(rtBytes.byteLength).toBe(4 + 30);
    expect(decodeBuildingRuntimeSection(rtBytes)[0]?.envAvg).toBe(-45);
    expect(() => decodeBuildingRuntimeSection(withTrailingByte(rtBytes))).toThrow(/Trailing bytes/);

    const jobBytes = encodeJobAssignmentsSection([
      {
        residentialId: 10,
        employerId: 20,
        edu: 2,
        count: 18,
        transitRatioBps: 4_250,
        commuteMinutes: 35,
      },
    ]);
    expect(jobBytes.byteLength).toBe(4 + 16);
    expect(decodeJobAssignmentsSection(jobBytes)[0]?.commuteMinutes).toBe(35);
    expect(() => decodeJobAssignmentsSection(withTrailingByte(jobBytes))).toThrow(/Trailing bytes/);

    // snapshotCitySimState + restoreCitySimState 往返保留运行态、就业分配、税率、需求条与派生分区网格
    const state = createCitySimState({ simTime: 7_200, money: 900_000 });
    state.zonePatches = [{ start: 100, count: 4, zone: 'industrial', densityCap: 'medium' }];
    state.taxByClass.industrial = 'high';
    state.simHourCount = 48;
    state.recentBuildSpend = [50_000, 20_000, 10_000];
    state.demandBars = [8_000, 6_000, 5_000, 2_000];
    upsertBuilding(state, {
      id: 10,
      type: 'residential',
      anchorX: 2,
      anchorY: 2,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 7,
      growthCount: 1,
      density: 'low',
      stars: 2,
      residentsByEdu: [4, 4, 4, 4],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 1_000,
    });
    upsertBuilding(state, {
      id: 20,
      type: 'industrial',
      anchorX: 6,
      anchorY: 2,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'consumerGood',
      variant: 0,
      styleSeed: 9,
      growthCount: 1,
      density: 'low',
      stars: 2,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [6, 6, 0, 0],
      status: 'active',
      statusSince: 1_000,
    });
    state.buildingRuntime.set(10, {
      buildingId: 10,
      doorDir: 1,
      visualStars: 2,
      lowPerfDays: 0,
      flags: 0,
      densitySince: 100,
      starsSince: 200,
      visualStarSince: 300,
      incomeDayRing: [2_000, 2_000, 2_000],
      satisfaction: 710,
      envAvg: 25,
    });
    state.jobAssignments.push({
      residentialId: 10,
      employerId: 20,
      edu: 1,
      count: 6,
      transitRatioBps: 2_500,
      commuteMinutes: 19,
    });

    const snap = snapshotCitySimState(state);
    const { bytes } = encodeCitySave(snap);
    const restored = restoreCitySimState(decodeCitySave(bytes));
    expect(restored.taxByClass.industrial).toBe('high');
    expect(restored.simHourCount).toBe(48);
    expect(restored.recentBuildSpend).toEqual([50_000, 20_000, 10_000]);
    expect(restored.demandBars).toEqual([8_000, 6_000, 5_000, 2_000]);
    expect(restored.buildingRuntime.get(10)?.satisfaction).toBe(710);
    expect(restored.buildingRuntime.get(20)?.visualStars).toBe(2);
    expect(restored.jobAssignments).toEqual([
      {
        residentialId: 10,
        employerId: 20,
        edu: 1,
        count: 6,
        transitRatioBps: 2_500,
        commuteMinutes: 19,
      },
    ]);
    expect(decodeZoneType(restored.zoneGrid[100] ?? 0)).toBe('industrial');
    expect(decodeDensityTier(restored.densityGrid[103] ?? 0)).toBe('medium');
  });

  it('持久化 pendingZoneDemolitions 与 vacatingBaselines，读档恢复 paidZoneForestBits 不重复扣林费', () => {
    const terrain = {
      size: SIM_MAP_SIZE,
      heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)).fill(1),
      surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE).fill(TERRAIN_SURFACE.LAND),
    };
    const t = (x: number, y: number) => tileIndexOf(x, y, SIM_MAP_SIZE);
    terrain.surface[t(10, 11)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[t(11, 11)] = TERRAIN_SURFACE.FOREST;

    const state = createCitySimState({ level: 4, money: 500_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [t(10, 10), t(11, 10), t(12, 10), t(13, 10)],
    });
    rebuildRoadGridAndGraph(state);

    // 1. 森林格划住宅区 + 预付清林费
    const z1 = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 11, x1: 11, y1: 11 } },
      1_000,
    );
    expect(z1.ok).toBe(true);
    expect(isZoneForestPaid(state, t(10, 11))).toBe(true);

    // 2. 在 (12..13, 11) 划区并挂入待拆批次（10s undoUntil=20_000）
    applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 12, y0: 11, x1: 13, y1: 11 } },
      2_000,
    );
    const dem = applyZoneOrBuildingDemolish(
      state,
      { rect: { x0: 12, y0: 11, x1: 13, y1: 11 } },
      10_000,
    );
    expect(dem.ok).toBe(true);

    // 3. 搬空中住宅在 60s 时由 100 人减半至 50 人，然后存盘读档
    upsertBuilding(state, {
      id: 50,
      type: 'residential',
      anchorX: 10,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [100, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'vacating',
      statusSince: 0,
    });
    applyVacatingProgress(state, 60_000);
    expect(state.buildings.get(50)?.residentsByEdu[0]).toBe(50);

    // 编码再解码读档
    const encoded = encodeCitySave(exportCitySave(state));
    const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes));
    reloaded.level = 4;

    // A. 读档后继续在 60s 推进搬空，绝不二次腰斩（仍为 50）；90s 时线性为 25
    applyVacatingProgress(reloaded, 60_000);
    expect(reloaded.buildings.get(50)?.residentsByEdu[0]).toBe(50);
    applyVacatingProgress(reloaded, 90_000);
    expect(reloaded.buildings.get(50)?.residentsByEdu[0]).toBe(25);

    // B. 读档后 paidZoneForestBits 已恢复，升级密度不再二次扣森林费
    expect(isZoneForestPaid(reloaded, t(10, 11))).toBe(true);
    const up = applyZoneBrush(
      reloaded,
      terrain,
      { zone: 'residential', densityCap: 'medium', rect: { x0: 10, y0: 11, x1: 11, y1: 11 } },
      65_000,
    );
    expect(up.ok).toBe(true);
    if (up.ok) {
      expect(up.preview.forestCost).toBe(0);
    }

    // C. 读档后 pendingZoneDemolitions 完整保留，过 10s（20_001ms）由调度器清空
    expect(reloaded.pendingZoneDemolitions.size).toBe(1);
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    scheduler.tick(reloaded, 20_500);
    expect(decodeZoneType(reloaded.zoneGrid[t(12, 11)] ?? 0)).toBe('none');
    expect(decodeZoneType(reloaded.zoneGrid[t(13, 11)] ?? 0)).toBe('none');
  });

  it('编码与解码严格强制 pendingZoneDemolitions 跨条目累计格数与建筑数上限（防 OOM）', () => {
    // 1. 两条各 40_000 格（单条合法 < 65_536，累计 80_000 > 65_536）-> 编码直接拒绝
    const tiles40k = Array.from({ length: 40_000 }, (_, i) => i);
    const overTilesSave = createInitialCitySave({ saveSeq: 1 });
    overTilesSave.localState.pendingZoneDemolitions = [
      { batchId: 1, undoUntil: 10_000, zoneTiles: tiles40k, buildingIds: [] },
      { batchId: 2, undoUntil: 10_000, zoneTiles: tiles40k, buildingIds: [] },
    ];
    expect(() => encodeCitySave(overTilesSave)).toThrow(
      /pendingZoneDemolitions\.totalZoneTiles count out of range/i,
    );

    // 2. 两条各 10_000 栋楼（单条合法 < 16_384，累计 20_000 > 16_384）-> 编码直接拒绝
    const blds10k = Array.from({ length: 10_000 }, (_, i) => i + 1);
    const overBldsSave = createInitialCitySave({ saveSeq: 1 });
    overBldsSave.localState.pendingZoneDemolitions = [
      { batchId: 1, undoUntil: 10_000, zoneTiles: [], buildingIds: blds10k },
      { batchId: 2, undoUntil: 10_000, zoneTiles: [], buildingIds: blds10k },
    ];
    expect(() => encodeCitySave(overBldsSave)).toThrow(
      /pendingZoneDemolitions\.totalBuildingIds count out of range/i,
    );

    // 3. 伪造二进制流绕过编码器直接喂给解码器：累计格数超 65_536 与累计建筑数超 16_384 均立即抛错
    const baseEncoded = encodeCitySave(createInitialCitySave({ saveSeq: 1 }));
    const rebuildWithLocalTail = (extTail: Uint8Array): Uint8Array =>
      repackSave(baseEncoded.bytes, SAVE_SCHEMA_VERSION, (sections) =>
        Array.from(sections, ([id, section]) => {
          if (id !== 7) return [id, section] as const;
          const merged = new Uint8Array(section.byteLength + extTail.byteLength);
          merged.set(section, 0);
          merged.set(extTail, section.byteLength);
          return [id, merged] as const;
        }),
      );

    // 伪造 2 条 pendingZoneDemolitions，每条 40_000 格
    const badTilesTail = new ByteWriter(160_064);
    badTilesTail.writeU16(2);
    for (let item = 0; item < 2; item++) {
      badTilesTail.writeU32(item + 1);
      badTilesTail.writeSafeInt64(10_000);
      badTilesTail.writeU32(40_000);
      for (let t = 0; t < 40_000; t++) badTilesTail.writeU16(t);
      badTilesTail.writeU16(0);
    }
    badTilesTail.writeU16(0);
    expect(() => decodeCitySave(rebuildWithLocalTail(badTilesTail.toUint8Array()))).toThrow(
      /pendingZoneDemolitions\.totalZoneTiles count out of range/i,
    );

    // 伪造 2 条 pendingZoneDemolitions，每条 10_000 栋建筑
    const badBldsTail = new ByteWriter(80_064);
    badBldsTail.writeU16(2);
    for (let item = 0; item < 2; item++) {
      badBldsTail.writeU32(item + 1);
      badBldsTail.writeSafeInt64(10_000);
      badBldsTail.writeU32(0);
      badBldsTail.writeU16(10_000);
      for (let b = 0; b < 10_000; b++) badBldsTail.writeU32(b + 1);
    }
    badBldsTail.writeU16(0);
    expect(() => decodeCitySave(rebuildWithLocalTail(badBldsTail.toUint8Array()))).toThrow(
      /pendingZoneDemolitions\.totalBuildingIds count out of range/i,
    );
  });

  it('段 12 往返保留预算、八项在线等待期与换厂元数据，且兼容读取缺失段 12 的 v3 存档', () => {
    const state = createCitySimState({ level: 4, simTime: 3_600, money: 900_000 });
    state.budgetByService.police = 'high';
    state.budgetByService.fire = 'low';
    state.budgetByService.hospital = 'high';
    state.budgetByService.school = 'normal';
    state.serviceGrace.nearbyMall = { unlocked: true, remainingOnlineHours: 0, rampHours: 24 };
    state.serviceGrace.police = { unlocked: true, remainingOnlineHours: 15, rampHours: 0 };
    state.serviceGrace.fire = { unlocked: true, remainingOnlineHours: 0, rampHours: 12 };
    state.serviceGrace.gas = { unlocked: true, remainingOnlineHours: 70, rampHours: 0 };

    upsertFacility(state, {
      id: 400,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 12,
      anchorY: 14,
      width: 2,
      depth: 2,
      status: 'upgrading',
      startedAt: 10_000,
      finishAt: 310_000,
    });
    upsertConstruction(state, {
      id: 401,
      objectId: 400,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      paid: 1_700_000,
      startedAt: 10_000,
      finishAt: 310_000,
      undoUntil: 20_000,
    });
    state.pendingFacilityUpgrades.set(401, {
      constructionId: 401,
      facilityId: 400,
      fromSubtype: 'thermalPowerPlant',
      fromLevel: 1,
      fromAnchorX: 11,
      fromAnchorY: 13,
      fromWidth: 2,
      fromDepth: 2,
      toSubtype: 'windPowerPlant',
      toLevel: 2,
      toAnchorX: 12,
      toAnchorY: 14,
      toWidth: 3,
      toDepth: 3,
    });

    const exported = exportCitySave(state);
    expect(exported.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    const encoded = encodeCitySave(exported);
    const decoded = decodeCitySave(encoded.bytes);
    expect(decoded.budgetByService).toEqual({
      police: 'high',
      fire: 'low',
      hospital: 'high',
      school: 'normal',
    });
    expect(decoded.serviceGrace).toEqual(state.serviceGrace);
    expect(decoded.pendingFacilityUpgrades).toEqual([state.pendingFacilityUpgrades.get(401)]);

    const restored = loadCitySaveIntoState(decoded, BALANCE_CONFIG_V1, 4);
    expect(restored.budgetByService).toEqual(state.budgetByService);
    expect(restored.serviceGrace).toEqual(state.serviceGrace);
    expect(restored.pendingFacilityUpgrades.get(401)).toEqual(
      state.pendingFacilityUpgrades.get(401),
    );
    expect(restored.serviceCoverageGrid).toBeInstanceOf(Uint8Array);
    expect(restored.serviceCoverageGrid.length).toBe(65_536);
    expect(restored.gasMask.length).toBe(65_536);
    expect(restored.envGreenGrid.length).toBe(65_536);
    expect(restored.envNoiseGrid.length).toBe(65_536);
    expect(restored.envPollutionGrid.length).toBe(65_536);
    expect(restored.envExhaustGrid.length).toBe(65_536);
    expect(restored.serviceCoverageDirty).toBe(true);

    // 不含段 12 的 CTSV v3 存档按城市等级恢复默认服务状态
    const decodedV3 = decodeCitySave(downgradeSave(encoded.bytes, 3));
    expect(decodedV3.header.schemaVersion).toBe(3);
    expect(decodedV3.budgetByService).toEqual(createDefaultBudgetByService());
    expect(decodedV3.serviceGrace).toBeUndefined();
    expect(decodedV3.pendingFacilityUpgrades).toEqual([]);

    // 按 Lv3 恢复：Lv1-3 项 unlocked=true, remaining=72, ramp=0；Lv4 项（hospital/gas）unlocked=false
    const restoredFromV3 = loadCitySaveIntoState(decodedV3, BALANCE_CONFIG_V1, 3);
    expect(restoredFromV3.budgetByService).toEqual(createDefaultBudgetByService());
    expect(restoredFromV3.pendingFacilityUpgrades.size).toBe(0);
    expect(restoredFromV3.serviceGrace).toEqual(createDefaultServiceGrace(3));
    expect(restoredFromV3.serviceGrace.police).toEqual({
      unlocked: true,
      remainingOnlineHours: 72,
      rampHours: 0,
    });
    expect(restoredFromV3.serviceGrace.fire).toEqual({
      unlocked: true,
      remainingOnlineHours: 72,
      rampHours: 0,
    });
    expect(restoredFromV3.serviceGrace.hospital).toEqual({
      unlocked: false,
      remainingOnlineHours: 0,
      rampHours: 0,
    });
    expect(restoredFromV3.serviceGrace.gas).toEqual({
      unlocked: false,
      remainingOnlineHours: 0,
      rampHours: 0,
    });

    // 验证段 12 严格上限与异常防御
    expect(SERVICE_GRACE_KEYS).toEqual([
      'nearbyMall',
      'elementary',
      'police',
      'waste',
      'middle',
      'fire',
      'hospital',
      'gas',
    ]);
    const validSec = encodeServiceStateSection({
      budgetByService: createDefaultBudgetByService(),
      serviceGrace: createDefaultServiceGrace(2),
      pendingFacilityUpgrades: [],
    });
    expect(validSec.byteLength).toBe(4 + 8 * 4 + 2);
    expect(decodeServiceStateSection(validSec).pendingFacilityUpgrades).toEqual([]);

    // 尾随垃圾字节抛错
    expect(() => decodeServiceStateSection(withTrailingByte(validSec))).toThrow(/Trailing bytes/i);

    // 超过 1024 条换厂记录抛错
    const tooMany = Array.from({ length: 1_025 }, (_, i) => ({
      constructionId: i + 1,
      facilityId: i + 1,
      fromSubtype: 'waterPlant',
      fromLevel: 1,
      fromAnchorX: 0,
      fromAnchorY: 0,
      fromWidth: 2,
      fromDepth: 2,
      toSubtype: 'waterPlant',
      toLevel: 2,
      toAnchorX: 0,
      toAnchorY: 0,
      toWidth: 3,
      toDepth: 3,
    }));
    expect(() =>
      encodeServiceStateSection({
        budgetByService: createDefaultBudgetByService(),
        serviceGrace: createDefaultServiceGrace(1),
        pendingFacilityUpgrades: tooMany,
      }),
    ).toThrow(/pendingFacilityUpgrades count out of range/i);
  });

  it('CTSV v5 往返保留线路、改线中的原线路和交通进度；缺段 13/14 的 v4 存档按没有线路、零负荷恢复', () => {
    expect(SAVE_SCHEMA_VERSION).toBe(6);
    const state = createCitySimState();
    const original = {
      id: 60,
      mode: 'bus' as const,
      number: 1,
      stops: [1_000, 1_002],
      path: [1_000, 1_001, 1_002],
      loop: false,
      suspended: false,
      status: 'active' as const,
      startedAt: 1_000,
      finishAt: 2_000,
    };
    const rerouted = {
      ...original,
      stops: [1_000, 1_003],
      path: [1_000, 1_001, 1_002, 1_003],
      status: 'upgrading' as const,
      startedAt: 5_000,
      finishAt: 9_000,
    };
    upsertTransitLine(state, rerouted);
    state.transitLineOriginals.set(60, original);
    state.traffic.published = {
      ...state.traffic.published,
      loads: {
        keys: { layer: Uint8Array.of(0), head: Uint32Array.of(10), tail: Uint32Array.of(14) },
        forward: Uint32Array.of(120),
        backward: Uint32Array.of(80),
      },
      intersections: { tiles: Uint16Array.of(14), loads: Uint32Array.of(200) },
      unroutedTrips: 9,
    };

    const { bytes } = encodeCitySave(exportCitySave(state));
    const restored = loadCitySaveIntoState(decodeCitySave(bytes));
    expect([...restored.transitLines.values()]).toEqual([rerouted]);
    expect(restored.transitLineOriginals.get(60)).toEqual(original);
    expect(restored.traffic).toEqual(state.traffic);
    expect(restored.nextObjectId).toBe(61);

    const fromV4 = loadCitySaveIntoState(decodeCitySave(downgradeSave(bytes, 4)));
    expect(fromV4.transitLines.size).toBe(0);
    expect(fromV4.transitLineOriginals.size).toBe(0);
    expect(fromV4.traffic).toEqual(createEmptyTrafficState());

    // 自称 v5 却缺新段的存档按损坏拒绝
    const missingTraffic = repackSave(bytes, SAVE_SCHEMA_VERSION, (sections) =>
      Array.from(sections).filter(([id]) => id !== 14),
    );
    expect(() => decodeCitySave(missingTraffic)).toThrow(/section/i);
  });

  it('在建铁路按工程记录恢复成在建，拆除中的铁路仍算在用', () => {
    const state = createCitySimState();
    upsertRailSegment(state, { id: 1, tiles: [900, 901], length: 2 });
    upsertRailSegment(state, { id: 2, tiles: [901, 902], length: 2 }, true);
    const construction = {
      fromLevel: 0,
      toLevel: 1,
      paid: 100,
      startedAt: 0,
      finishAt: 5_000,
      undoUntil: 10_000,
    };
    upsertConstruction(state, { ...construction, id: 11, objectId: 1, kind: 'demolish' });
    upsertConstruction(state, { ...construction, id: 12, objectId: 2, kind: 'build' });

    const restored = loadCitySaveIntoState(
      decodeCitySave(encodeCitySave(exportCitySave(state)).bytes),
    );
    expect([...restored.rails.keys()]).toEqual([1]);
    expect([...restored.pendingRails.keys()]).toEqual([2]);
    expect(restored.railGrid).toEqual(state.railGrid);
    expect(restored.railGrid[901]).toBe(2);
  });

  it('CTSV v6 往返保留经济进度、破产本地计时、24h 账本与本城通知信，兼容读取 v1–v5 补默认值并校验越界与尾随字节', () => {
    const state = createCitySimState({ level: 4, money: -20_000_000 });
    state.xp = 260_000;
    state.xpTotal = 310_000;
    state.xpLevelAt = [0, 1_000, 2_000, 3_000, 4_000, 0, 0, 0, 0, 0];
    state.bankruptSince = 1_700_000_000_000;
    state.bankruptDeadline = 1_700_043_200_000;
    state.bankruptOnlineLeftSec = 1_200;
    state.recentHourlyLedger = [
      {
        gameHour: 10,
        residentialTax: 1_000,
        commercialTax: 2_000,
        industrialTax: 3_000,
        agriculturalTax: 400,
        toll: 500,
        roads: 100,
        rail: 200,
        transit: 300,
        utilities: 400,
        publicServices: 500,
        wasteAndPark: 50,
        rewardBuildings: 1_000,
        endMoney: -20_000_000,
      },
    ];
    state.localMails = [
      {
        id: 'local_build_1',
        kind: 'build_complete',
        title: '国内机场完工',
        targetX: 120,
        targetY: 88,
        createdAt: 1_700_000_010_000,
        readAt: null,
        expiresAt: 1_702_592_010_000,
      },
      {
        id: 'local_bankrupt_1',
        kind: 'bankruptcy_protection',
        title: '城市进入破产保护',
        createdAt: 1_700_000_020_000,
        readAt: 1_700_000_030_000,
        expiresAt: 1_702_592_020_000,
      },
    ];

    const { bytes } = encodeCitySave(exportCitySave(state));
    const decoded = decodeCitySave(bytes);
    expect(decoded.header.schemaVersion).toBe(6);
    const restored = loadCitySaveIntoState(decoded, BALANCE_CONFIG_V1, 4);
    expect(restored.xp).toBe(state.xp);
    expect(restored.xpTotal).toBe(state.xpTotal);
    expect(restored.xpLevelAt).toEqual(state.xpLevelAt);
    expect(restored.bankruptSince).toBe(state.bankruptSince);
    expect(restored.bankruptDeadline).toBe(state.bankruptDeadline);
    expect(restored.bankruptOnlineLeftSec).toBe(state.bankruptOnlineLeftSec);
    expect(restored.recentHourlyLedger).toEqual(state.recentHourlyLedger);
    expect(restored.localMails).toEqual(state.localMails);

    // 降级为 v1–v5（不含段 18/19）均能正常解码并填充默认空值
    for (const ver of [1, 2, 3, 4, 5] as const) {
      const legacyDecoded = decodeCitySave(downgradeSave(bytes, ver));
      expect(legacyDecoded.economyProgress).toEqual(createDefaultEconomyProgress());
      expect(legacyDecoded.localMails).toEqual([]);
      const legacyState = loadCitySaveIntoState(legacyDecoded, BALANCE_CONFIG_V1, 4);
      expect(legacyState.xpTotal).toBe(0);
      expect(legacyState.xpLevelAt).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(legacyState.bankruptSince).toBeNull();
      expect(legacyState.recentHourlyLedger).toEqual([]);
      expect(legacyState.localMails).toEqual([]);
    }

    // 自称 v6 却缺少段 18 或段 19 必须拒绝
    const missingEcon = repackSave(bytes, SAVE_SCHEMA_VERSION, (sections) =>
      Array.from(sections).filter(([id]) => id !== 18),
    );
    expect(() => decodeCitySave(missingEcon)).toThrow(/section/i);
    const missingMail = repackSave(bytes, SAVE_SCHEMA_VERSION, (sections) =>
      Array.from(sections).filter(([id]) => id !== 19),
    );
    expect(() => decodeCitySave(missingMail)).toThrow(/section/i);

    // 段 18 与段 19 边界与尾随字节校验
    const validEcon = encodeEconomyProgressSection(createDefaultEconomyProgress());
    expect(() => decodeEconomyProgressSection(withTrailingByte(validEcon))).toThrow(/Trailing/i);
    expect(() =>
      encodeEconomyProgressSection({
        ...createDefaultEconomyProgress(),
        xpLevelAt: [0, 0],
      }),
    ).toThrow(/length 10/i);
    expect(() =>
      encodeEconomyProgressSection({
        ...createDefaultEconomyProgress(),
        recentHourlyLedger: Array.from({ length: 25 }, (_, i) => ({
          gameHour: i,
          residentialTax: 0,
          commercialTax: 0,
          industrialTax: 0,
          agriculturalTax: 0,
          toll: 0,
          roads: 0,
          rail: 0,
          transit: 0,
          utilities: 0,
          publicServices: 0,
          wasteAndPark: 0,
          rewardBuildings: 0,
          endMoney: 0,
        })),
      }),
    ).toThrow(/recentHourlyLedger/i);

    const validMail = encodeLocalMailSection(state.localMails);
    expect(() => decodeLocalMailSection(withTrailingByte(validMail))).toThrow(/Trailing/i);
    expect(() =>
      encodeLocalMailSection(
        Array.from({ length: 65 }, (_, i) => ({
          id: `m_${String(i)}`,
          kind: 'money_negative' as const,
          title: '资金为负',
          createdAt: 100,
          readAt: null,
          expiresAt: 200,
        })),
      ),
    ).toThrow(/localMails/i);
    expect(() =>
      encodeLocalMailSection([
        {
          id: 'bad_coord',
          kind: 'build_complete',
          title: '越界坐标',
          targetX: 256,
          targetY: 0,
          createdAt: 100,
          readAt: null,
          expiresAt: 200,
        },
      ]),
    ).toThrow(/bounds/i);
  });
});
