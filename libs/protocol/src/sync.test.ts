import { describe, expect, it } from 'vitest';
import {
  adGrantPurposeSchema,
  baselineRebuildSchema,
  borderPortActiveHeadSchema,
  borderPortHeadSchema,
  budgetByServiceSchema,
  cityInboxSchema,
  citySyncRequestSchema,
  citySyncResultSchema,
  creditListRequestSchema,
  creditListResultSchema,
  executedAdResultSchema,
  gameRequestSchema,
  immediateOpReasonCodeSchema,
  immediateOpResultSchema,
  immediateOpSchema,
  MAX_CREDIT_LIST_LIMIT,
  MAX_SYNC_REQUEST_BYTES,
  MAX_SYNC_RESPONSE_BYTES,
  MIN_PROTOCOL_VERSION,
  offlineClaimSummarySchema,
  policyTierSchema,
  PROTOCOL_VERSION,
  regionResultSummarySchema,
  saveHeaderSchema,
  syncBuildingSchema,
  syncChangesSchema,
  syncConstructionSchema,
  syncFacilityObjectSchema,
  syncRailSegmentSchema,
  syncRoadSegmentSchema,
  syncSummaryReportSchema,
  taxRateByClassSchema,
  zonePatchSchema,
  type CitySyncRequest,
  type CitySyncResult,
  type SyncChanges,
} from './index';

const VALID_SHA256 = 'a'.repeat(64);

function buildEmptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: {
      cancelledIds: [],
      clientCancelledBorderConstructionIds: [],
    },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function buildCitySyncRequest(overrides: Partial<CitySyncRequest> = {}): CitySyncRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    action: 'city.sync',
    cityId: 'p_1_1',
    batchId: 'batch_001',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess_1',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: 1_700_000_000_000,
    moneyDelta: -50_000,
    taxReportedByClass: {
      residential: 12_000,
      commercial: 8_000,
      industrial: 5_000,
      agricultural: 1_500,
    },
    expenseReported: 76_500,
    xpDelta: 42,
    creditsApplied: 1,
    changes: buildEmptyChanges(),
    summaryReport: {
      unmetDemand: { consumerGood: 120, agriculture: 30 },
      throughRouteCongestion: [
        {
          fromPairId: 'c_1_1_1_c_1_1_2',
          fromKind: 'highway',
          toPairId: 'c_1_1_1_c_1_1_5',
          toKind: 'highway',
          factorMilli: 1250,
        },
      ],
    },
    ...overrides,
  };
}

function buildCitySyncResult(overrides: Partial<CitySyncResult> = {}): CitySyncResult {
  return {
    serverTime: 1_700_000_001_000,
    syncSeq: 1,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: {
      creditSeq: 2,
      portsVersion: 1,
      mailVersion: 0,
      adjustFlag: false,
      tollPending: 450,
    },
    newCredits: [
      {
        id: 'toll:p_1_1_5',
        seq: 2,
        source: 'toll',
        sourceId: 'p_1_1_5',
        amount: 3_200,
        gameDate: 5,
        createdAt: 1_700_000_000_500,
      },
    ],
    adResults: [],
    freeGrantRemaining: { video_money: 3, speed_up_construction: 2 },
    gameDate: 5,
    immediateOpResults: [],
    syncIntervalSec: 120,
    ...overrides,
  };
}

describe('同步与入账协议 v4（sync.ts）', () => {
  it('导出分批请求与回包体积上限常量', () => {
    expect(MAX_SYNC_REQUEST_BYTES).toBe(256 * 1024);
    expect(MAX_SYNC_RESPONSE_BYTES).toBe(512 * 1024);
    expect(MAX_CREDIT_LIST_LIMIT).toBe(100);
  });

  it('校验分区段、建筑、道路、铁路、设施与工程增量结构及边界条件', () => {
    expect(
      zonePatchSchema.parse({ start: 0, count: 65_536, zone: 'residential', densityCap: 'low' }),
    ).toEqual({ start: 0, count: 65_536, zone: 'residential', densityCap: 'low' });
    expect(
      zonePatchSchema.parse({ start: 65_535, count: 1, zone: 'park', densityCap: 'high' }),
    ).toBeDefined();
    expect(
      zonePatchSchema.safeParse({ start: 65_535, count: 2, zone: 'residential', densityCap: 'low' })
        .success,
    ).toBe(false);
    expect(
      zonePatchSchema.safeParse({ start: 0, count: 0, zone: 'none', densityCap: 'low' }).success,
    ).toBe(false);

    const building = {
      id: 101,
      type: 'residential' as const,
      anchorX: 10,
      anchorY: 20,
      width: 3,
      depth: 4,
      doorRoadId: 12,
      category: 'apartment',
      variant: 2,
      styleSeed: 987_654,
      growthCount: 3,
      density: 'medium' as const,
      stars: 2,
      residentsByEdu: [10, 20, 15, 5] as [number, number, number, number],
      jobsByStars: [0, 0, 0, 0] as [number, number, number, number],
      status: 'active' as const,
      statusSince: 1_700_000_000_000,
    };
    expect(syncBuildingSchema.parse(building)).toEqual(building);
    expect(syncBuildingSchema.safeParse({ ...building, anchorX: 254, width: 3 }).success).toBe(
      false,
    );
    expect(syncBuildingSchema.safeParse({ ...building, stars: 5 }).success).toBe(false);
    expect(syncBuildingSchema.safeParse({ ...building, residentsByEdu: [1, 2, 3] }).success).toBe(
      false,
    );

    const road = {
      id: 12,
      grade: 'four_lane' as const,
      elevated: false,
      tiles: [100, 101, 102],
      length: 3,
    };
    expect(syncRoadSegmentSchema.parse(road)).toEqual(road);
    expect(syncRoadSegmentSchema.safeParse({ ...road, tiles: [] }).success).toBe(false);
    expect(syncRoadSegmentSchema.safeParse({ ...road, tiles: [65_536] }).success).toBe(false);

    const rail = { id: 13, tiles: [200, 201], length: 2 };
    expect(syncRailSegmentSchema.parse(rail)).toEqual(rail);
    expect(syncRailSegmentSchema.safeParse({ ...rail, length: 0 }).success).toBe(false);

    const facility = {
      id: 201,
      kind: 'public_service' as const,
      subtype: 'police',
      level: 1,
      anchorX: 50,
      anchorY: 60,
      width: 4,
      depth: 4,
      status: 'constructing' as const,
      startedAt: 1_700_000_000_000,
      finishAt: 1_700_000_060_000,
    };
    expect(syncFacilityObjectSchema.parse(facility)).toEqual(facility);
    expect(
      syncFacilityObjectSchema.safeParse({ ...facility, finishAt: facility.startedAt - 1 }).success,
    ).toBe(false);
    expect(
      syncFacilityObjectSchema.safeParse({ ...facility, anchorY: 253, depth: 4 }).success,
    ).toBe(false);
    expect(
      syncFacilityObjectSchema.safeParse({
        ...facility,
        anchorX: 0,
        anchorY: 0,
        width: 64,
        depth: 64,
      }).success,
    ).toBe(true);
    expect(
      syncFacilityObjectSchema.safeParse({ ...facility, anchorX: 0, anchorY: 0, width: 65 })
        .success,
    ).toBe(false);
    expect(
      syncFacilityObjectSchema.safeParse({ ...facility, anchorX: 0, anchorY: 0, depth: 65 })
        .success,
    ).toBe(false);
    expect(
      syncFacilityObjectSchema.safeParse({ ...facility, anchorX: 0, anchorY: 0, width: 256 })
        .success,
    ).toBe(false);

    const construction = {
      id: 301,
      objectId: 201,
      kind: 'build' as const,
      fromLevel: 0,
      toLevel: 1,
      paid: 45_000,
      startedAt: 1_700_000_000_000,
      finishAt: 1_700_000_060_000,
      undoUntil: 1_700_000_010_000,
      borderPortRef: 'c_1_1_1_c_1_1_2:highway',
    };
    expect(syncConstructionSchema.parse(construction)).toEqual(construction);
    expect(
      syncConstructionSchema.safeParse({ ...construction, finishAt: construction.startedAt - 1 })
        .success,
    ).toBe(false);

    const fullChanges = buildEmptyChanges({
      zonePatches: [{ start: 10, count: 4, zone: 'commercial', densityCap: 'medium' }],
      buildingsUpsert: [building],
      buildingsRemove: [99],
      roadsUpsert: [road],
      roadsRemove: [11],
      railsUpsert: [rail],
      railsRemove: [10],
      objectsUpsert: [facility],
      objectsRemove: [200],
      constructionsUpsert: [construction],
      constructionsCancel: {
        cancelledIds: [299],
        clientCancelledBorderConstructionIds: [298],
      },
      clearedForestTiles: 12,
      opLogCount: 5,
      opLogDigest: 'deadbeef',
    });
    expect(syncChangesSchema.parse(fullChanges)).toEqual(fullChanges);
    expect(
      syncChangesSchema.safeParse({ ...fullChanges, clearedForestTiles: 65_537 }).success,
    ).toBe(false);
  });

  it('校验摘要上报、存档头、重建基线与当场确认操作及结果', () => {
    const summary = {
      unmetDemand: { consumerGood: 0, highTech: 45 },
      throughRouteCongestion: [
        {
          fromPairId: 'a_b',
          fromKind: 'highway' as const,
          toPairId: 'a_c',
          toKind: 'rail' as const,
          factorMilli: 1000,
        },
      ],
    };
    expect(syncSummaryReportSchema.parse(summary)).toEqual(summary);
    expect(
      syncSummaryReportSchema.safeParse({
        ...summary,
        throughRouteCongestion: [{ ...summary.throughRouteCongestion[0], factorMilli: 999 }],
      }).success,
    ).toBe(false);

    const header = {
      saveSeq: 3,
      saveFile: 'saves/p_1_1/full.ctsv.gz',
      saveHash: VALID_SHA256,
      saveMoney: -120_000,
      schemaVersion: 1,
      configVersion: 1,
    };
    expect(saveHeaderSchema.parse(header)).toEqual(header);
    expect(saveHeaderSchema.safeParse({ ...header, saveHash: 'A'.repeat(64) }).success).toBe(false);
    expect(saveHeaderSchema.safeParse({ ...header, saveHash: 'a'.repeat(63) }).success).toBe(false);

    const rebuild = {
      saveHash: VALID_SHA256,
      fullChanges: buildEmptyChanges(),
      creditsApplied: 4,
    };
    expect(baselineRebuildSchema.parse(rebuild)).toEqual(rebuild);
    expect(baselineRebuildSchema.safeParse({ ...rebuild, saveHash: 'bad' }).success).toBe(false);

    expect(borderPortHeadSchema.options).toEqual([
      'highway',
      'rail',
      'ramp',
      'freight_station',
      'none',
    ]);
    expect(borderPortActiveHeadSchema.options).toEqual([
      'highway',
      'rail',
      'ramp',
      'freight_station',
    ]);

    const v9Op = {
      opId: 'op_1',
      type: 'build_border' as const,
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'highway' as const,
      cell: 128,
      constructionId: 501,
      schemeCost: 120_000,
      schemeFinishAt: 1_700_000_120_000,
    };
    const op = { ...v9Op, head: 'highway' as const };
    expect(immediateOpSchema.parse(op)).toEqual(op);
    // 兼容省略 head 的 v9 请求
    expect(immediateOpSchema.parse(v9Op)).toEqual(v9Op);
    expect(immediateOpSchema.safeParse({ ...op, head: 'none' }).success).toBe(false);
    expect(immediateOpSchema.safeParse({ ...op, cell: 256 }).success).toBe(false);

    const reasons = [
      'TAKEN_BY_NEIGHBOR',
      'NEIGHBOR_PROTECTED',
      'NOT_CONNECTED_MAIN_NET',
      'CELL_UNBUILDABLE',
      'TOO_CLOSE',
      'COOLDOWN',
      'ALREADY_EXISTS',
      'OFFLINE_REQUIRED',
      'EMPTY_SLOT',
      'QUEUED_CANNOT_CONNECT',
      'LEVEL_REQUIRED',
    ] as const;
    expect(immediateOpReasonCodeSchema.options).toEqual(reasons);
    for (const reasonCode of reasons) {
      const result = {
        opId: 'op_1',
        type: 'build_border' as const,
        pairId: 'c_1_1_1_c_1_1_2',
        kind: 'highway' as const,
        status: 'rejected' as const,
        reasonCode,
      };
      expect(immediateOpResultSchema.parse(result)).toEqual(result);
    }

    const v10OpResult = {
      opId: 'op_2',
      type: 'connect_border' as const,
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'rail' as const,
      status: 'accepted' as const,
      freezesDeadline: true,
      cancelledRefund: 50_000,
    };
    expect(immediateOpResultSchema.parse(v10OpResult)).toEqual(v10OpResult);
    expect(immediateOpResultSchema.safeParse({ ...v10OpResult, cancelledRefund: -1 }).success).toBe(
      false,
    );
    expect(
      immediateOpResultSchema.safeParse({ ...v10OpResult, cancelledRefund: 12.5 }).success,
    ).toBe(false);
  });

  it('校验 cityInbox、offlineClaim、regionResult 与 executedAdResult 结构', () => {
    const inbox = {
      creditSeq: 10,
      portsVersion: 3,
      mailVersion: 7,
      adjustFlag: true,
      tollPending: 2500,
    };
    expect(cityInboxSchema.parse(inbox)).toEqual(inbox);

    const claim = {
      id: 'p_1_1_1700000000000',
      fromTime: 1_700_000_000_000,
      toTime: 1_700_003_600_000,
      capHours: 12,
      extraHours: 0,
      taxByClass: {
        residential: 50_000,
        commercial: 30_000,
        industrial: 20_000,
        agricultural: 10_000,
      },
      maintenance: 40_000,
      tollsShown: 5_000,
      doubled: false,
      extended: false,
    };
    expect(offlineClaimSummarySchema.parse(claim)).toEqual(claim);
    expect(
      offlineClaimSummarySchema.safeParse({ ...claim, toTime: claim.fromTime - 1 }).success,
    ).toBe(false);

    const regionResult = {
      regionId: 'c_1_1',
      gameDate: 12,
      saleRates: { 'consumerGood:2:region': 850, 'highTech:4:foreign': 1000 },
      visitorsShort: 320,
      visitorsLong: 80,
      shoppers: 150,
    };
    expect(regionResultSummarySchema.parse(regionResult)).toEqual(regionResult);
    expect(
      regionResultSummarySchema.safeParse({ ...regionResult, saleRates: { bad: 1001 } }).success,
    ).toBe(false);

    for (const purpose of adGrantPurposeSchema.options) {
      const adResult = {
        adGrantId: `ad_${purpose}`,
        purpose,
        targetId: 'obj_1',
        speedupSec: purpose === 'speed_up_construction' ? 1800 : undefined,
        creditSeq: purpose === 'video_money' ? 9 : undefined,
      };
      expect(executedAdResultSchema.parse(adResult)).toEqual(adResult);
    }
  });

  it('校验 city.sync 请求/响应与 credit.list 请求/响应并接入统一请求联合', () => {
    const syncReq = buildCitySyncRequest({
      partIndex: 2,
      partCount: 3,
      saveHeader: {
        saveSeq: 1,
        saveFile: 'saves/p_1_1/full.ctsv.gz',
        saveHash: VALID_SHA256,
        saveMoney: 3_450_000,
        schemaVersion: 1,
        configVersion: 1,
      },
      baselineRebuild: {
        saveHash: VALID_SHA256,
        fullChanges: buildEmptyChanges(),
        creditsApplied: 1,
      },
      immediateOps: [
        {
          opId: 'op_connect',
          type: 'connect_border',
          pairId: 'c_1_1_1_c_1_1_2',
          kind: 'rail',
          constructionId: 88,
          schemeCost: 60_000,
          schemeFinishAt: 1_700_000_090_000,
        },
      ],
    });
    expect(citySyncRequestSchema.parse(syncReq)).toEqual(syncReq);
    expect(gameRequestSchema.parse(syncReq)).toEqual(syncReq);

    expect(
      citySyncRequestSchema.safeParse(buildCitySyncRequest({ partIndex: 3, partCount: 2 })).success,
    ).toBe(false);
    expect(
      gameRequestSchema.safeParse(buildCitySyncRequest({ partIndex: 3, partCount: 2 })).success,
    ).toBe(false);
    expect(
      citySyncRequestSchema.safeParse(buildCitySyncRequest({ partIndex: 0, partCount: 1 })).success,
    ).toBe(false);
    expect(
      citySyncRequestSchema.safeParse(buildCitySyncRequest({ expenseReported: -1 })).success,
    ).toBe(false);

    const syncRes = buildCitySyncResult({
      adjustDelta: -5_000,
      adjustPending: 0,
      offlineClaim: {
        id: 'p_1_1_1700000000000',
        fromTime: 1_700_000_000_000,
        toTime: 1_700_001_200_000,
        capHours: 12,
        extraHours: 0,
        taxByClass: { residential: 100, commercial: 200, industrial: 300, agricultural: 400 },
        maintenance: 250,
        tollsShown: 0,
        doubled: false,
        extended: false,
      },
      regionResult: {
        regionId: 'c_1_1',
        gameDate: 5,
        saleRates: { 'agriculture:1:local': 1000 },
        visitorsShort: 10,
        visitorsLong: 2,
        shoppers: 5,
      },
      adResults: [
        {
          adGrantId: 'ad_1',
          purpose: 'speed_up_construction',
          targetId: '301',
          speedupSec: 1800,
        },
      ],
      immediateOpResults: [
        {
          opId: 'op_connect',
          type: 'connect_border',
          pairId: 'c_1_1_1_c_1_1_2',
          kind: 'rail',
          status: 'accepted',
        },
      ],
      maintenance: { active: true, until: '04:00' },
    });
    expect(citySyncResultSchema.parse(syncRes)).toEqual(syncRes);
    expect(
      citySyncResultSchema.safeParse(buildCitySyncResult({ syncIntervalSec: 0 })).success,
    ).toBe(false);

    const creditReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'credit.list' as const,
      cityId: 'p_1_1',
      afterSeq: 1,
    };
    expect(creditListRequestSchema.parse(creditReq)).toEqual(creditReq);
    expect(gameRequestSchema.parse(creditReq)).toEqual(creditReq);
    expect(creditListRequestSchema.safeParse({ ...creditReq, afterSeq: -1 }).success).toBe(false);

    const credits = Array.from({ length: MAX_CREDIT_LIST_LIMIT }, (_, idx) => ({
      id: `toll:p_1_1_${String(idx + 1)}`,
      seq: idx + 1,
      source: 'toll' as const,
      sourceId: `p_1_1_${String(idx + 1)}`,
      amount: 100,
      gameDate: 1,
      createdAt: 1_700_000_000_000 + idx,
    }));
    const creditRes = {
      serverTime: 1_700_000_001_000,
      credits,
      latestSeq: MAX_CREDIT_LIST_LIMIT,
    };
    expect(creditListResultSchema.parse(creditRes)).toEqual(creditRes);
    expect(
      creditListResultSchema.safeParse({
        ...creditRes,
        credits: [...credits, { ...credits[0], id: 'toll:overflow', seq: 101 }],
      }).success,
    ).toBe(false);
  });

  it('严格拒绝超出数量/尺寸/键格式上限的同步负载（防 DoS 与写放大）', () => {
    const validBuilding = {
      id: 1,
      type: 'residential' as const,
      anchorX: 0,
      anchorY: 0,
      width: 16,
      depth: 16,
      doorRoadId: 1,
      category: 'apartment',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low' as const,
      stars: 1,
      residentsByEdu: [1, 0, 0, 0] as [number, number, number, number],
      jobsByStars: [0, 0, 0, 0] as [number, number, number, number],
      status: 'active' as const,
      statusSince: 1_700_000_000_000,
    };
    expect(syncBuildingSchema.safeParse(validBuilding).success).toBe(true);
    expect(syncBuildingSchema.safeParse({ ...validBuilding, width: 17 }).success).toBe(false);
    expect(syncBuildingSchema.safeParse({ ...validBuilding, depth: 17 }).success).toBe(false);

    const overflowTiles = Array.from({ length: 4_097 }, (_, idx) => idx);
    expect(
      syncRoadSegmentSchema.safeParse({
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: overflowTiles,
        length: 4_097,
      }).success,
    ).toBe(false);
    expect(
      syncRailSegmentSchema.safeParse({ id: 1, tiles: overflowTiles, length: 4_097 }).success,
    ).toBe(false);

    const oneZonePatch = {
      start: 0,
      count: 1,
      zone: 'residential' as const,
      densityCap: 'low' as const,
    };
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({ zonePatches: Array.from({ length: 2_049 }, () => oneZonePatch) }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          buildingsUpsert: Array.from({ length: 2_001 }, (_, i) => ({
            ...validBuilding,
            id: i + 1,
          })),
        }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({ buildingsRemove: Array.from({ length: 2_001 }, (_, i) => i + 1) }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          roadsUpsert: Array.from({ length: 2_001 }, (_, i) => ({
            id: i + 1,
            grade: 'two_lane' as const,
            elevated: false,
            tiles: [1],
            length: 1,
          })),
        }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({ roadsRemove: Array.from({ length: 2_001 }, (_, i) => i + 1) }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          railsUpsert: Array.from({ length: 2_001 }, (_, i) => ({
            id: i + 1,
            tiles: [1],
            length: 1,
          })),
        }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({ railsRemove: Array.from({ length: 2_001 }, (_, i) => i + 1) }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          objectsUpsert: Array.from({ length: 1_001 }, (_, i) => ({
            id: i + 1,
            kind: 'park' as const,
            subtype: 'park',
            level: 1,
            anchorX: 0,
            anchorY: 0,
            width: 1,
            depth: 1,
            status: 'active' as const,
            startedAt: 1_700_000_000_000,
            finishAt: 1_700_000_000_000,
          })),
        }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({ objectsRemove: Array.from({ length: 1_001 }, (_, i) => i + 1) }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          constructionsUpsert: Array.from({ length: 501 }, (_, i) => ({
            id: i + 1,
            objectId: i + 1,
            kind: 'build' as const,
            fromLevel: 0,
            toLevel: 1,
            paid: 100,
            startedAt: 1_700_000_000_000,
            finishAt: 1_700_000_010_000,
            undoUntil: 1_700_000_010_000,
          })),
        }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          constructionsCancel: {
            cancelledIds: Array.from({ length: 501 }, (_, i) => i + 1),
            clientCancelledBorderConstructionIds: [],
          },
        }),
      ).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(
        buildEmptyChanges({
          constructionsCancel: {
            cancelledIds: [],
            clientCancelledBorderConstructionIds: Array.from({ length: 501 }, (_, i) => i + 1),
          },
        }),
      ).success,
    ).toBe(false);

    expect(
      citySyncRequestSchema.safeParse(
        buildCitySyncRequest({
          immediateOps: Array.from({ length: 17 }, (_, i) => ({
            opId: `op_${String(i)}`,
            type: 'build_border' as const,
            pairId: 'c_1_1_1_c_1_1_2',
            kind: 'highway' as const,
            cell: 10,
          })),
        }),
      ).success,
    ).toBe(false);

    expect(
      syncSummaryReportSchema.safeParse({
        unmetDemand: { 'bad.key': 10 },
        throughRouteCongestion: [],
      }).success,
    ).toBe(false);
    expect(
      syncSummaryReportSchema.safeParse({
        unmetDemand: { $set: 10 },
        throughRouteCongestion: [],
      }).success,
    ).toBe(false);
    const tooManyDemandKeys: Record<string, number> = {};
    for (let i = 0; i < 65; i++) {
      tooManyDemandKeys[`item_${String(i)}`] = i;
    }
    expect(
      syncSummaryReportSchema.safeParse({
        unmetDemand: tooManyDemandKeys,
        throughRouteCongestion: [],
      }).success,
    ).toBe(false);
    expect(
      syncSummaryReportSchema.safeParse({
        unmetDemand: {},
        throughRouteCongestion: Array.from({ length: 65 }, (_, i) => ({
          fromPairId: `p_${String(i)}`,
          fromKind: 'highway' as const,
          toPairId: `q_${String(i)}`,
          toKind: 'highway' as const,
          factorMilli: 1_000,
        })),
      }).success,
    ).toBe(false);
  });

  it('协议 v6 syncSummaryReport 支持可选 exportSupply 字段并兼容省略该字段的 v5 请求', () => {
    const v5Summary = { unmetDemand: { consumerGood: 10 }, throughRouteCongestion: [] };
    expect(syncSummaryReportSchema.parse(v5Summary)).toEqual(v5Summary);

    const v5Req = buildCitySyncRequest({ protocolVersion: 5, summaryReport: v5Summary });
    expect(citySyncRequestSchema.parse(v5Req)).toEqual(v5Req);

    const v6Summary = {
      unmetDemand: { buildingMaterial: 5 },
      exportSupply: {
        'consumerGood:2': 120,
        'officeService:3': 45,
        'agriculture:1': 80,
        'highTech:4': 0,
      },
      throughRouteCongestion: [],
    };
    expect(syncSummaryReportSchema.parse(v6Summary)).toEqual(v6Summary);

    // 非法键格式或星级范围被拒绝
    for (const badKey of ['consumerGood', 'consumerGood:0', 'consumerGood:5', 'bad-key:1', ':2']) {
      expect(
        syncSummaryReportSchema.safeParse({
          unmetDemand: {},
          exportSupply: { [badKey]: 10 },
          throughRouteCongestion: [],
        }).success,
      ).toBe(false);
    }

    // 负数或非整数值被拒绝
    expect(
      syncSummaryReportSchema.safeParse({
        unmetDemand: {},
        exportSupply: { 'consumerGood:1': -1 },
        throughRouteCongestion: [],
      }).success,
    ).toBe(false);

    // 键数超 64 上限被拒绝
    const tooManyExportKeys: Record<string, number> = {};
    for (let i = 0; i < 65; i++) {
      tooManyExportKeys[`item_${String(i)}:1`] = i;
    }
    expect(
      syncSummaryReportSchema.safeParse({
        unmetDemand: {},
        exportSupply: tooManyExportKeys,
        throughRouteCongestion: [],
      }).success,
    ).toBe(false);
  });

  it('city.sync 支持可选 budgetByService 字段，并接受上一版协议省略该字段的请求', () => {
    expect(policyTierSchema.options).toEqual(['low', 'normal', 'high']);

    // 省略 budgetByService 表示预算不变
    const withoutBudget = buildCitySyncRequest({ protocolVersion: MIN_PROTOCOL_VERSION });
    expect(withoutBudget.budgetByService).toBeUndefined();
    expect(citySyncRequestSchema.parse(withoutBudget)).toEqual(withoutBudget);

    // 携带四类公共服务预算
    const budget = {
      police: 'high' as const,
      fire: 'low' as const,
      hospital: 'normal' as const,
      school: 'high' as const,
    };
    expect(budgetByServiceSchema.parse(budget)).toEqual(budget);
    const withBudget = buildCitySyncRequest({ budgetByService: budget });
    expect(citySyncRequestSchema.parse(withBudget)).toEqual(withBudget);

    // 非法预算档位或缺少字段均被拒绝
    expect(budgetByServiceSchema.safeParse({ ...budget, police: 'very_high' }).success).toBe(false);
    expect(
      budgetByServiceSchema.safeParse({ police: 'normal', fire: 'normal', hospital: 'normal' })
        .success,
    ).toBe(false);
    expect(
      citySyncRequestSchema.safeParse(
        buildCitySyncRequest({
          budgetByService: { ...budget, school: 'invalid' as 'low' },
        }),
      ).success,
    ).toBe(false);
  });

  it('协议 v9 city.sync 请求支持可选 taxByClass，响应支持可选等级、经验、税率与破产保护字段', () => {
    // v8 客户端省略 taxByClass 仍通过校验
    const v8Req = buildCitySyncRequest({ protocolVersion: MIN_PROTOCOL_VERSION });
    expect(v8Req.taxByClass).toBeUndefined();
    expect(citySyncRequestSchema.parse(v8Req)).toEqual(v8Req);

    // v9 请求携带四类税率
    const taxByClass = {
      residential: 'normal' as const,
      commercial: 'high' as const,
      industrial: 'low' as const,
      agricultural: 'normal' as const,
    };
    expect(taxRateByClassSchema.parse(taxByClass)).toEqual(taxByClass);
    const v9Req = buildCitySyncRequest({ taxByClass });
    expect(citySyncRequestSchema.parse(v9Req)).toEqual(v9Req);
    expect(
      citySyncRequestSchema.safeParse(
        buildCitySyncRequest({ taxByClass: { ...taxByClass, agricultural: 'bad' as 'low' } }),
      ).success,
    ).toBe(false);

    // v9 city.sync 响应携带可选等级、经验、税率与破产保护字段（含 null 清除态）
    const baseResult = {
      serverTime: 1_700_000_000_000,
      syncSeq: 5,
      adjustDelta: 0,
      adjustPending: 0,
      cityInbox: {
        creditSeq: 1,
        portsVersion: 0,
        mailVersion: 2,
        adjustFlag: false,
        tollPending: 0,
      },
      newCredits: [],
      adResults: [],
      freeGrantRemaining: {},
      gameDate: 12,
      immediateOpResults: [],
      syncIntervalSec: 120,
    };
    const v9Result = {
      ...baseResult,
      level: 3,
      xp: 450,
      xpTotal: 620,
      taxByClass,
      bankruptSince: 1_700_000_000_000,
      bankruptDeadline: 1_700_043_200_000,
      bankruptOnlineLeftSec: 1_200,
    };
    expect(citySyncResultSchema.parse(v9Result)).toEqual(v9Result);
    expect(
      citySyncResultSchema.parse({
        ...baseResult,
        bankruptSince: null,
        bankruptDeadline: null,
        bankruptOnlineLeftSec: null,
      }),
    ).toMatchObject({
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
    });

    // 非法等级或负破产倒计时被拒绝
    expect(citySyncResultSchema.safeParse({ ...baseResult, level: 0 }).success).toBe(false);
    expect(citySyncResultSchema.safeParse({ ...baseResult, level: 11 }).success).toBe(false);
    expect(
      citySyncResultSchema.safeParse({ ...baseResult, bankruptOnlineLeftSec: -1 }).success,
    ).toBe(false);
  });
});
