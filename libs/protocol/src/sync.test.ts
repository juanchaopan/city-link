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
  MAX_REGION_RESULT_MAIN_DESTINATIONS,
  MAX_REGION_RESULT_PORTS,
  MAX_REGION_RESULT_TIER_KEYS,
  MAX_REGION_RESULT_TRANSIT_FLOWS,
  MAX_SYNC_REQUEST_BYTES,
  MAX_SYNC_RESPONSE_BYTES,
  MIN_PROTOCOL_VERSION,
  offlineClaimSummarySchema,
  policyTierSchema,
  PROTOCOL_VERSION,
  regionResultPortKindSchema,
  regionResultPortMetricSchema,
  regionResultSummarySchema,
  regionResultTransitFlowSchema,
  regionResultTransitModeSchema,
  saveHeaderSchema,
  syncBuildingSchema,
  syncChangesSchema,
  syncConstructionSchema,
  syncFacilityObjectSchema,
  syncRailSegmentSchema,
  syncRoadSegmentSchema,
  syncSummaryReportSchema,
  taxRateByClassSchema,
  tierSaleRateEntrySchema,
  zonePatchSchema,
  type CitySyncRequest,
  type CitySyncResult,
  type RegionResultPortMetric,
  type RegionResultSummary,
  type RegionResultTransitFlow,
  type SyncChanges,
  type TierSaleRateEntry,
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

  it('协议 v11 regionResultSummary 兼容 v10 旧字段并严格校验新增分档售出率、按口统计、过境货流与主要去向', () => {
    expect(MAX_REGION_RESULT_TIER_KEYS).toBe(64);
    expect(MAX_REGION_RESULT_PORTS).toBe(32);
    expect(MAX_REGION_RESULT_TRANSIT_FLOWS).toBe(64);
    expect(MAX_REGION_RESULT_MAIN_DESTINATIONS).toBe(16);
    expect(regionResultPortKindSchema.options).toEqual([
      'highway',
      'rail',
      'riverPort',
      'domesticAirport',
      'internationalAirport',
      'internationalPort',
    ]);
    expect(regionResultTransitModeSchema.options).toEqual(['highway', 'rail', 'waterway', 'air']);

    // v10 仅含既有必填字段完全通过
    const v10Summary: RegionResultSummary = {
      regionId: 'c_1_1',
      gameDate: 20,
      saleRates: { 'consumerGood:2': 850, 'highTech:4': 900 },
      visitorsShort: 120,
      visitorsLong: 30,
      shoppers: 60,
    };
    expect(regionResultSummarySchema.parse(v10Summary)).toEqual(v10Summary);

    // v11 完整新增字段通过（覆盖全部口/设施枚举与过境方式枚举）
    const entry: TierSaleRateEntry = {
      regionalMilli: 400,
      nationalMilli: 350,
      foreignMilli: 250,
    };
    expect(tierSaleRateEntrySchema.parse(entry)).toEqual(entry);
    expect(
      tierSaleRateEntrySchema.parse({ regionalMilli: 0, nationalMilli: 0, foreignMilli: 1000 }),
    ).toEqual({ regionalMilli: 0, nationalMilli: 0, foreignMilli: 1000 });

    const byPort: RegionResultPortMetric[] = [
      {
        portKey: 'highway:c_1_1_1_c_1_1_2',
        kind: 'highway',
        pairId: 'c_1_1_1_c_1_1_2',
        outboundUnits: 320,
        inboundUnits: 180,
        transitUnits: 90,
        tollAmount: 14_500,
      },
      {
        portKey: 'rail:c_1_1_1_c_1_1_5',
        kind: 'rail',
        pairId: 'c_1_1_1_c_1_1_5',
        outboundUnits: 500,
        inboundUnits: 210,
        transitUnits: 400,
        tollAmount: 22_000,
      },
      {
        portKey: 'facility:riverPort:101',
        kind: 'riverPort',
        facilityId: 101,
        outboundUnits: 150,
        inboundUnits: 60,
        transitUnits: 40,
        tollAmount: 3_200,
      },
      {
        portKey: 'facility:domesticAirport:102',
        kind: 'domesticAirport',
        facilityId: 102,
        outboundUnits: 80,
        inboundUnits: 0,
        transitUnits: 0,
        tollAmount: 0,
      },
      {
        portKey: 'facility:internationalAirport:103',
        kind: 'internationalAirport',
        facilityId: 103,
        outboundUnits: 200,
        inboundUnits: 0,
        transitUnits: 30,
        tollAmount: 4_800,
      },
      {
        portKey: 'facility:internationalPort:104',
        kind: 'internationalPort',
        facilityId: 104,
        outboundUnits: 600,
        inboundUnits: 0,
        transitUnits: 120,
        tollAmount: 9_600,
      },
    ];
    for (const metric of byPort) {
      expect(regionResultPortMetricSchema.parse(metric)).toEqual(metric);
    }

    const transitFlows: RegionResultTransitFlow[] = [
      {
        fromPortKey: 'highway:c_1_1_1_c_1_1_2',
        toPortKey: 'highway:c_1_1_1_c_1_1_5',
        mode: 'highway',
        cargoUnits: 90,
        tollAmount: 4_200,
      },
      {
        fromPortKey: 'rail:c_1_1_1_c_1_1_2',
        toPortKey: 'rail:c_1_1_1_c_1_1_5',
        mode: 'rail',
        cargoUnits: 400,
        tollAmount: 18_000,
      },
      {
        fromPortKey: 'river:N',
        toPortKey: 'river:S',
        mode: 'waterway',
        cargoUnits: 40,
        tollAmount: 1_500,
      },
      {
        fromPortKey: 'highway:c_1_1_1_c_1_1_2',
        toPortKey: 'facility:internationalAirport:103',
        mode: 'air',
        cargoUnits: 30,
        tollAmount: 2_400,
      },
    ];
    for (const flow of transitFlows) {
      expect(regionResultTransitFlowSchema.parse(flow)).toEqual(flow);
    }

    const v11Summary: RegionResultSummary = {
      ...v10Summary,
      tierSaleRates: {
        'consumerGood:2': entry,
        'highTech:4': { regionalMilli: 100, nationalMilli: 200, foreignMilli: 600 },
      },
      tierAverage: {
        'consumerGood:2': { regionalMilli: 350, nationalMilli: 300, foreignMilli: 200 },
      },
      byPort,
      transitFlows,
      mainDestinations: {
        consumerGood: '青川地区',
        highTech: '星海联邦',
      },
    };
    expect(regionResultSummarySchema.parse(v11Summary)).toEqual(v11Summary);
    expect(citySyncResultSchema.parse(buildCitySyncResult({ regionResult: v11Summary }))).toEqual(
      buildCitySyncResult({ regionResult: v11Summary }),
    );

    // 售出率超 1000、负数或非整数均拒绝
    for (const badEntry of [
      { regionalMilli: 1001, nationalMilli: 0, foreignMilli: 0 },
      { regionalMilli: 0, nationalMilli: 1001, foreignMilli: 0 },
      { regionalMilli: 0, nationalMilli: 0, foreignMilli: 1001 },
      { regionalMilli: -1, nationalMilli: 0, foreignMilli: 0 },
      { regionalMilli: 0, nationalMilli: -1, foreignMilli: 0 },
      { regionalMilli: 0, nationalMilli: 0, foreignMilli: -1 },
      { regionalMilli: 12.5, nationalMilli: 0, foreignMilli: 0 },
    ]) {
      expect(tierSaleRateEntrySchema.safeParse(badEntry).success).toBe(false);
      expect(
        regionResultSummarySchema.safeParse({
          ...v10Summary,
          tierSaleRates: { 'consumerGood:2': badEntry },
        }).success,
      ).toBe(false);
    }

    // 非法 tierSaleRates / tierAverage 键（缺星级、0★、5★、非法字符）全部拒绝
    for (const badKey of ['consumerGood', 'consumerGood:0', 'consumerGood:5', 'bad-key:2', ':1']) {
      expect(
        regionResultSummarySchema.safeParse({
          ...v10Summary,
          tierSaleRates: { [badKey]: entry },
        }).success,
      ).toBe(false);
      expect(
        regionResultSummarySchema.safeParse({
          ...v10Summary,
          tierAverage: { [badKey]: entry },
        }).success,
      ).toBe(false);
    }

    // tierSaleRates / tierAverage 键数上限：64 通过，65 拒绝
    const maxTierMap: Record<string, TierSaleRateEntry> = {};
    for (let i = 0; i < MAX_REGION_RESULT_TIER_KEYS; i += 1) {
      maxTierMap[`cat_${String(i)}:2`] = entry;
    }
    expect(
      regionResultSummarySchema.safeParse({
        ...v10Summary,
        tierSaleRates: maxTierMap,
        tierAverage: maxTierMap,
      }).success,
    ).toBe(true);
    const overflowTierMap = { ...maxTierMap, overflow_cat: entry };
    const overflowValidKeyTierMap = { ...maxTierMap, 'cat_64:2': entry };
    expect(
      regionResultSummarySchema.safeParse({ ...v10Summary, tierSaleRates: overflowTierMap })
        .success,
    ).toBe(false);
    expect(
      regionResultSummarySchema.safeParse({ ...v10Summary, tierSaleRates: overflowValidKeyTierMap })
        .success,
    ).toBe(false);
    expect(
      regionResultSummarySchema.safeParse({ ...v10Summary, tierAverage: overflowValidKeyTierMap })
        .success,
    ).toBe(false);

    // byPort：32 项通过，33 项、非法枚举、空键或负数值拒绝
    const maxPorts = Array.from({ length: MAX_REGION_RESULT_PORTS }, (_, i) => ({
      portKey: `port_${String(i)}`,
      kind: 'highway' as const,
      outboundUnits: 0,
      inboundUnits: 0,
      transitUnits: 0,
      tollAmount: 0,
    }));
    expect(regionResultSummarySchema.safeParse({ ...v10Summary, byPort: maxPorts }).success).toBe(
      true,
    );
    expect(
      regionResultSummarySchema.safeParse({
        ...v10Summary,
        byPort: [...maxPorts, { ...maxPorts[0], portKey: 'port_overflow' }],
      }).success,
    ).toBe(false);
    for (const badPort of [
      { ...byPort[0], portKey: '' },
      { ...byPort[0], portKey: 'p'.repeat(65) },
      { ...byPort[0], kind: 'bus' },
      { ...byPort[0], pairId: '' },
      { ...byPort[2], facilityId: 0 },
      { ...byPort[0], outboundUnits: -1 },
      { ...byPort[0], inboundUnits: -1 },
      { ...byPort[0], transitUnits: -1 },
      { ...byPort[0], tollAmount: -1 },
    ]) {
      expect(regionResultPortMetricSchema.safeParse(badPort).success).toBe(false);
    }

    // transitFlows：64 项通过，65 项、非法方式、空键或负数值拒绝
    const maxFlows = Array.from({ length: MAX_REGION_RESULT_TRANSIT_FLOWS }, (_, i) => ({
      fromPortKey: `from_${String(i)}`,
      toPortKey: `to_${String(i)}`,
      mode: 'rail' as const,
      cargoUnits: 10,
      tollAmount: 100,
    }));
    expect(
      regionResultSummarySchema.safeParse({ ...v10Summary, transitFlows: maxFlows }).success,
    ).toBe(true);
    expect(
      regionResultSummarySchema.safeParse({
        ...v10Summary,
        transitFlows: [...maxFlows, { ...maxFlows[0], fromPortKey: 'from_overflow' }],
      }).success,
    ).toBe(false);
    for (const badFlow of [
      { ...transitFlows[0], fromPortKey: '' },
      { ...transitFlows[0], toPortKey: '' },
      { ...transitFlows[0], mode: 'sea' },
      { ...transitFlows[0], cargoUnits: -1 },
      { ...transitFlows[0], tollAmount: -1 },
    ]) {
      expect(regionResultTransitFlowSchema.safeParse(badFlow).success).toBe(false);
    }

    // mainDestinations：16 项通过，17 项、非法键、空值或超 64 字值拒绝
    const maxDestinations: Record<string, string> = {};
    for (let i = 0; i < MAX_REGION_RESULT_MAIN_DESTINATIONS; i += 1) {
      maxDestinations[`cat_${String(i)}`] = `地区${String(i)}`;
    }
    expect(
      regionResultSummarySchema.safeParse({ ...v10Summary, mainDestinations: maxDestinations })
        .success,
    ).toBe(true);
    expect(
      regionResultSummarySchema.safeParse({
        ...v10Summary,
        mainDestinations: { ...maxDestinations, cat_16: '超限地区' },
      }).success,
    ).toBe(false);
    for (const badDestinations of [
      { consumerGood: '' },
      { consumerGood: '地'.repeat(65) },
      { 'bad.key': '青川地区' },
      { $set: '青川地区' },
    ]) {
      expect(
        regionResultSummarySchema.safeParse({ ...v10Summary, mainDestinations: badDestinations })
          .success,
      ).toBe(false);
    }
  });
});
