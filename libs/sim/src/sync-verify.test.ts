import type {
  CitySyncRequest,
  PendingCredit,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
} from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { computeOfflineExtendHours } from './economy';
import {
  cancelConstruction,
  commitClearForest,
  commitRoadPlan,
  type SimSyncDelta,
  undoLastAction,
} from './road-actions';
import { previewClearForest, previewRoadPlan } from './road-planner';
import { rebuildRoadGridAndGraph } from './road-graph';
import { createInitialCitySave } from './save-codec';
import { SimScheduler } from './scheduler';
import { createCitySimState, getRoadSegment, listRoadSegments } from './sim-state';
import { estimateChangesBuildCostFloor } from './sync-costs';
import {
  MutableRoadOccupancy,
  recordCancelledBuildRoadTileCredits,
  recordRemovedRoadTileCredits,
  roadLayerTileKey,
  verifySingleRoadUpsert,
} from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import {
  buildBaselineChangesFromSave,
  calculateOfflineClaim,
  decayByHalfLife,
  verifyBaselineRebuild,
  verifySyncBatch,
} from './sync-verify';
import type { CityMetaForVerify } from './sync-verify';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';
import type { VerifiedCityState } from './verified-codec';

const BASE_TIME = 1_700_000_000_000;
const MINUTE_MS = 60_000;

function makeRectZonePatches(params: {
  x: number;
  y: number;
  width: number;
  depth: number;
  zone: 'residential' | 'commercial' | 'industrial' | 'agricultural';
  densityCap?: 'low' | 'medium' | 'high';
}) {
  const { x, y, width, depth, zone, densityCap = 'low' } = params;
  return Array.from({ length: depth }, (_, dy) => ({
    start: (y + dy) * 256 + x,
    count: width,
    zone,
    densityCap,
  }));
}

function emptyChanges(): SyncChanges {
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
  };
}

function makeCityMeta(overrides: Partial<CityMetaForVerify> = {}): CityMetaForVerify {
  return {
    level: 1,
    xp: 0,
    money: 3_500_000,
    creditsApplied: 1,
    lastSyncAt: BASE_TIME,
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    budgetByService: {
      police: 'normal',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    },
    verifiedTaxByClass: {
      residential: 0,
      commercial: 0,
      industrial: 0,
      agricultural: 0,
    },
    verifiedHoursMilli: 0,
    isBot: false,
    ...overrides,
  };
}

function makeSyncRequest(overrides: Partial<CitySyncRequest> = {}): CitySyncRequest {
  return {
    protocolVersion: 4,
    action: 'city.sync',
    cityId: 'p1_1',
    batchId: 'batch-1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess-1',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: BASE_TIME + 2 * MINUTE_MS,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: emptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function makeResBuilding(overrides: Partial<SyncBuilding> = {}): SyncBuilding {
  return {
    id: 1,
    type: 'residential',
    anchorX: 10,
    anchorY: 10,
    width: 2,
    depth: 2,
    doorRoadId: 100,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [10, 6, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: BASE_TIME,
    ...overrides,
  };
}

function makeFacility(overrides: Partial<SyncFacilityObject> = {}): SyncFacilityObject {
  return {
    id: 50,
    kind: 'public_service',
    subtype: 'hospital',
    level: 1,
    anchorX: 30,
    anchorY: 30,
    width: 3,
    depth: 3,
    status: 'constructing',
    startedAt: BASE_TIME + 10_000,
    finishAt: BASE_TIME + 190_000,
    ...overrides,
  };
}

describe('decayByHalfLife (pure integer Q16 fixed-point exponential decay)', () => {
  it('在整数与小数半衰期点相对误差小于 0.05%', () => {
    const value = 10_000_000;
    const halfLife = 72;

    expect(decayByHalfLife(value, 0, halfLife)).toBe(value);
    expect(decayByHalfLife(value, halfLife * 1_000, halfLife)).toBe(5_000_000);
    expect(decayByHalfLife(value, halfLife * 2_000, halfLife)).toBe(2_500_000);
    expect(decayByHalfLife(value, halfLife * 3_000, halfLife)).toBe(1_250_000);

    // 抽样测试多个小数进度，与解析 0.5^(h / 72) 比对误差 < 0.05%
    const testHours = [1, 2, 5, 12, 24, 36, 50, 71, 90, 180, 300];
    for (const h of testHours) {
      const actual = decayByHalfLife(value, h * 1_000, halfLife);
      // 仅在测试断言中用解析参考值验证定点表精度
      const expected = value * 2 ** (-h / halfLife);
      const relErr = Math.abs(actual - expected) / expected;
      expect(relErr).toBeLessThan(0.0005);
    }
  });

  it('极大衰减倍数归零且零值保持零', () => {
    expect(decayByHalfLife(0, 12_000, 72)).toBe(0);
    expect(decayByHalfLife(9_000_000, 72 * 60 * 1_000, 72)).toBe(0);
  });
});

describe('verifySyncBatch', () => {
  it('开工时刻夹紧到 [lastSyncAt, serverNow] 区间', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const req = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        objectsUpsert: [
          makeFacility({
            id: 51,
            startedAt: BASE_TIME - 60_000, // 伪造早于 lastSyncAt 的开工时刻
            finishAt: BASE_TIME + 120_000,
          }),
          makeFacility({
            id: 52,
            anchorX: 40,
            anchorY: 30,
            startedAt: serverNow + 30_000, // 伪造晚于 serverNow 的未来开工时刻
            finishAt: serverNow + 210_000,
          }),
        ],
      },
    });

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
    });

    const obj51 = res.nextVerifiedState.objects.find((o) => o.id === 51);
    const obj52 = res.nextVerifiedState.objects.find((o) => o.id === 52);
    expect(obj51?.startedAt).toBe(BASE_TIME);
    expect(obj52?.startedAt).toBe(serverNow);
    expect(res.audit.reasons).toContain('STARTED_AT_CLAMPED');
  });

  it('未到认定完工时刻上报 active 时降级为 constructing，有广告加速则允许提前完工且已完工不回退', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    // 医院配置工期 180 秒；在 BASE_TIME 开工，serverNow 才过 120 秒，未完工却报 active
    const reqCheat = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        objectsUpsert: [
          makeFacility({
            id: 60,
            status: 'active',
            startedAt: BASE_TIME,
            finishAt: BASE_TIME + 180_000,
          }),
        ],
        constructionsUpsert: [
          {
            id: 600,
            objectId: 60,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost,
            startedAt: BASE_TIME,
            finishAt: BASE_TIME + 180_000,
            undoUntil: BASE_TIME + 10_000,
          },
        ],
      },
    });

    const resCheat = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: reqCheat,
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(resCheat.nextVerifiedState.objects[0]?.status).toBe('constructing');
    expect(resCheat.audit.reasons).toContain('PREMATURE_COMPLETION');

    // 有 1800 秒广告加速时允许合法完工
    const resSpeedup = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: reqCheat,
      serverNow,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 600: 1_800 },
    });
    expect(resSpeedup.nextVerifiedState.objects[0]?.status).toBe('active');
    expect(resSpeedup.audit.reasons).not.toContain('PREMATURE_COMPLETION');

    // 已完工对象在后续同步不会回退
    const resNext = verifySyncBatch({
      verifiedState: resSpeedup.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: serverNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 60,
              status: 'active',
              startedAt: BASE_TIME,
              finishAt: serverNow + 999_999,
            }),
          ],
        },
      }),
      serverNow: serverNow + 2 * MINUTE_MS,
      newlyAppliedCredits: [],
    });
    expect(resNext.nextVerifiedState.objects[0]?.status).toBe('active');
  });

  it('截断建筑星级、住宅人数与岗位超限', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    // 1 级城市住宅/商业最高 1★；2×2 低密度住宅最多 4*4*1 = 16 人
    const req = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        zonePatches: [
          ...makeRectZonePatches({ x: 10, y: 10, width: 2, depth: 2, zone: 'residential' }),
          ...makeRectZonePatches({ x: 20, y: 20, width: 2, depth: 2, zone: 'commercial' }),
        ],
        buildingsUpsert: [
          makeResBuilding({
            id: 1,
            width: 2,
            depth: 2,
            density: 'low',
            stars: 4, // 超过 1 级上限 1★
            residentsByEdu: [10, 10, 10, 10], // 40 人 > 16 上限
          }),
          {
            id: 2,
            type: 'commercial',
            anchorX: 20,
            anchorY: 20,
            width: 2,
            depth: 2,
            doorRoadId: 100,
            category: 'retail',
            variant: 0,
            styleSeed: 2,
            growthCount: 1,
            density: 'low',
            stars: 3, // 超过 1★
            residentsByEdu: [0, 0, 0, 0],
            jobsByStars: [20, 10, 5, 0], // 超 1★ 与超 2*2*3=12 岗位上限
            status: 'active',
            statusSince: BASE_TIME,
          },
        ],
      },
    });

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
    });

    const b1 = res.nextVerifiedState.buildings.find((b) => b.id === 1);
    const b2 = res.nextVerifiedState.buildings.find((b) => b.id === 2);
    expect(b1?.stars).toBe(1);
    expect(res.nextVerifiedState.totals.totalPopulation).toBe(16);
    expect(b1?.residentsByEdu).toEqual([10, 6, 0, 0]); // 从高学历往下截断
    expect(b2?.stars).toBe(1);
    expect(b2?.jobsByStars).toEqual([12, 0, 0, 0]);
    expect(res.audit.reasons).toContain('BUILDING_STAR_CAPPED');
    expect(res.audit.reasons).toContain('BUILDING_RESIDENTS_CAPPED');
    expect(res.audit.reasons).toContain('BUILDING_JOB_STAR_CAPPED');
    expect(res.audit.reasons).toContain('BUILDING_JOBS_CAPPED');
  });

  it('拒绝类别不在目录内的建筑并记 BUILDING_CATEGORY_INVALID，不留占位类别后门', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          zonePatches: makeRectZonePatches({
            x: 10,
            y: 10,
            width: 4,
            depth: 2,
            zone: 'residential',
          }),
          buildingsUpsert: [
            makeResBuilding({ id: 1, category: 'res_house' }),
            makeResBuilding({ id: 2, anchorX: 12, category: 'residential' }),
          ],
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.nextVerifiedState.buildings.map((b) => b.id)).toEqual([2]);
    expect(res.audit.reasons).toContain('BUILDING_CATEGORY_INVALID');
  });

  it('超报税收或少报支出时触发截断并严格满足资金守恒不变量', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS; // 2 个游戏小时
    const state = createEmptyVerifiedState();
    state.buildings = [makeResBuilding({ id: 1, residentsByEdu: [10, 6, 0, 0] })]; // 16 人 1★
    state.totals.totalPopulation = 16;

    // 16 人 × 1★ × 1200 分/日 × (2/24) = 1600 分；同时修 5 格两车道造价 5 * 4000 = 20000 分
    const req = makeSyncRequest({
      taxReportedByClass: {
        residential: 500_000, // 虚报巨额住宅税
        commercial: 100_000,
        industrial: 0,
        agricultural: 0,
      },
      expenseReported: 0, // 漏报建路费用
      moneyDelta: 600_000, // 虚报净增资金
      changes: {
        ...emptyChanges(),
        roadsUpsert: [
          { id: 10, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4, 5], length: 5 },
        ],
      },
    });

    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta(),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.maxTaxByClass.residential).toBe(1_600);
    expect(res.cappedTaxByClass.residential).toBe(1_600);
    expect(res.cappedTaxByClass.commercial).toBe(0);
    expect(res.minExpense).toBeGreaterThanOrEqual(20_000);
    expect(res.adjustDelta).toBeLessThan(0);
    // 核心不变量：截断后资金净变化严格等于服务端认定的最大合法变化量
    expect(req.moneyDelta + res.adjustDelta).toBe(res.expectedMaxMoneyDelta);
    expect(res.audit.clipped).toBe(true);
    expect(res.audit.clippedMoney).toBe(-res.adjustDelta);
    expect(res.audit.reasons).toContain('TAX_CAPPED_RESIDENTIAL');
    expect(res.audit.reasons).toContain('EXPENSE_UNDERREPORTED');
    expect(res.audit.reasons).toContain('MONEY_DELTA_CAPPED');
  });

  it('取消服务端未见过的工程不得冲减支出，合法撤销在建工程允许全额冲减', () => {
    const serverNow = BASE_TIME + 5_000;
    const state = createEmptyVerifiedState();
    state.objects = [
      makeFacility({
        id: 71,
        kind: 'public_service',
        subtype: 'policeStation',
        status: 'constructing',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 30_000,
      }),
    ];
    state.constructions = [
      {
        id: 701,
        objectId: 71,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: 500_000,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 30_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];

    // 尝试同时取消未见过工程 999（应被拒）和合法撤销窗口内工程 701（应冲减 500_000）
    const req = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        objectsUpsert: [
          makeFacility({
            id: 72,
            kind: 'public_service',
            subtype: 'policeStation', // 600_000 分
            width: 2,
            depth: 2,
            startedAt: serverNow,
            finishAt: serverNow + 30_000,
          }),
        ],
        constructionsCancel: {
          cancelledIds: [999, 701],
          clientCancelledBorderConstructionIds: [],
        },
      },
    });

    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2 }),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.audit.reasons).toContain('UNKNOWN_CANCELLED_CONSTRUCTION');
    // 建造费 600_000 - 合法撤销退款 500_000 = 100_000（不含未见过工程 999 的任何退款）
    expect(res.minExpense).toBe(100_000);
    expect(res.nextVerifiedState.constructions).toHaveLength(0);
  });

  it('经验上限仅计入符合条件的入账（排除开局/升级奖励与视频资金保底部分）并截断虚报经验', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const credits: PendingCredit[] = [
      {
        id: 'opening:p1_1',
        seq: 2,
        source: 'opening',
        sourceId: 'p1_1',
        amount: 3_500_000, // 不算经验
        gameDate: 1,
        createdAt: BASE_TIME,
      },
      {
        id: 'ad_money:ad1',
        seq: 3,
        source: 'ad_money',
        sourceId: 'ad1',
        amount: 2_200_000, // 1 级保底 1_200_000，仅超出 1_000_000 分（10000 元）算经验
        gameDate: 1,
        createdAt: BASE_TIME + 10_000,
      },
    ];

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({ xpDelta: 99_999, creditsApplied: 3 }),
      serverNow,
      newlyAppliedCredits: credits,
    });

    // 人口 0 -> 人口项 0；进账算经验 1_000_000 分 × 30 / (10_000 * 100) = 30
    expect(res.maxXpDelta).toBe(30);
    expect(res.verifiedXpDelta).toBe(30);
    expect(res.audit.reasons).toContain('XP_DELTA_CAPPED');
  });

  it('在线时段按高税率折回正常档更新滑动平均，超过离线门槛时段不更新滑动平均', () => {
    const state = createEmptyVerifiedState();
    state.buildings = [makeResBuilding({ id: 1, residentsByEdu: [10, 6, 0, 0] })];
    state.totals.totalPopulation = 16;

    // 1. 在线 2 分钟（高税率 125% -> 2000 分税折回正常档 1600 分）
    const onlineNow = BASE_TIME + 2 * MINUTE_MS;
    const resOnline = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({
        taxByClass: {
          residential: 'high',
          commercial: 'normal',
          industrial: 'normal',
          agricultural: 'normal',
        },
        verifiedTaxByClass: { residential: 10_000, commercial: 0, industrial: 0, agricultural: 0 },
        verifiedHoursMilli: 10_000,
      }),
      request: makeSyncRequest({
        taxReportedByClass: { residential: 2_000, commercial: 0, industrial: 0, agricultural: 0 },
        moneyDelta: 2_000,
      }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });

    expect(resOnline.isOfflineGap).toBe(false);
    expect(resOnline.onlineHoursMilli).toBe(2_000);
    const expectedDecayedTax = decayByHalfLife(10_000, 2_000, 72);
    expect(resOnline.nextVerifiedTaxByClass.residential).toBe(expectedDecayedTax + 1_600);
    expect(resOnline.nextVerifiedHoursMilli).toBe(decayByHalfLife(10_000, 2_000, 72) + 2_000);

    // 2. 离线 15 分钟（超过真人 10 分钟门槛）-> 在线小时为 0，滑动平均原样保留
    const offlineNow = BASE_TIME + 15 * MINUTE_MS;
    const resOffline = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({
        verifiedTaxByClass: {
          residential: 50_000,
          commercial: 20_000,
          industrial: 0,
          agricultural: 0,
        },
        verifiedHoursMilli: 24_000,
      }),
      request: makeSyncRequest({
        taxReportedByClass: { residential: 5_000, commercial: 0, industrial: 0, agricultural: 0 },
      }),
      serverNow: offlineNow,
      newlyAppliedCredits: [],
    });

    expect(resOffline.isOfflineGap).toBe(true);
    expect(resOffline.onlineHoursMilli).toBe(0);
    expect(resOffline.nextVerifiedTaxByClass).toEqual({
      residential: 50_000,
      commercial: 20_000,
      industrial: 0,
      agricultural: 0,
    });
    expect(resOffline.nextVerifiedHoursMilli).toBe(24_000);
  });
});

describe('calculateOfflineClaim', () => {
  it('未超过离线门槛返回 null，机器人门槛为 60 分钟', () => {
    expect(
      calculateOfflineClaim({
        cityId: 'p1_1',
        fromTime: BASE_TIME,
        toTime: BASE_TIME + 10 * MINUTE_MS, // 正好 10 分钟不超门槛
        isBot: false,
        taxRateByClass: {
          residential: 'normal',
          commercial: 'normal',
          industrial: 'normal',
          agricultural: 'normal',
        },
        verifiedTaxByClass: { residential: 100_000, commercial: 0, industrial: 0, agricultural: 0 },
        verifiedHoursMilli: 10_000,
        hourlyMaintenanceFloor: 1_000,
      }),
    ).toBeNull();

    // 机器人 30 分钟不算离线
    expect(
      calculateOfflineClaim({
        cityId: 'bot_1',
        fromTime: BASE_TIME,
        toTime: BASE_TIME + 30 * MINUTE_MS,
        isBot: true,
        taxRateByClass: {
          residential: 'normal',
          commercial: 'normal',
          industrial: 'normal',
          agricultural: 'normal',
        },
        verifiedTaxByClass: { residential: 100_000, commercial: 0, industrial: 0, agricultural: 0 },
        verifiedHoursMilli: 10_000,
        hourlyMaintenanceFloor: 1_000,
      }),
    ).toBeNull();
  });

  it('按四类滑动平均税率取离开档与正常档较低者，并受 capHours 封顶约束', () => {
    // 离开 10 现实小时 = 600 游戏小时，受 capHours = 480 封顶，可延长
    const result = calculateOfflineClaim({
      cityId: 'p1_1',
      fromTime: BASE_TIME,
      toTime: BASE_TIME + 600 * MINUTE_MS,
      isBot: false,
      taxRateByClass: {
        residential: 'high', // 高档应按 normal (100%) 折算，不享受 125%
        commercial: 'low', // 低档按 75% 折算
        industrial: 'normal',
        agricultural: 'normal',
      },
      verifiedTaxByClass: {
        residential: 10_000, // 1000 分/游戏小时
        commercial: 20_000, // 2000 分/游戏小时
        industrial: 0,
        agricultural: 0,
      },
      verifiedHoursMilli: 10_000, // 10 游戏小时
      hourlyMaintenanceFloor: 500,
      tollsShown: 8_888,
    });

    expect(result).not.toBeNull();
    if (!result) throw new Error('expected offline claim');
    expect(result.claim.id).toBe(`p1_1_${String(BASE_TIME)}`);
    expect(result.claim.capHours).toBe(480);
    expect(result.claim.extraHours).toBe(240);
    expect(result.claim.taxByClass.residential).toBe(480 * 1_000);
    expect(result.claim.taxByClass.commercial).toBe(480 * 2_000 * 0.75);
    expect(result.claim.maintenance).toBe(480 * 500);
    expect(result.claim.tollsShown).toBe(8_888);
    expect(result.totalTax).toBe(480_000 + 720_000);
    expect(result.netAmount).toBe(1_200_000 - 240_000);
    expect(result.canExtend).toBe(true);
  });

  it('canExtend 与 computeOfflineExtendHours 单一真源一致：480h+30s 不可延长，481h 可延长 1h', () => {
    const msPerGameHour = BALANCE_CONFIG_V1.time.calendar.secPerGameHour * 1_000;
    const baseInput = {
      cityId: 'p1_1',
      fromTime: BASE_TIME,
      isBot: false,
      taxRateByClass: {
        residential: 'normal' as const,
        commercial: 'normal' as const,
        industrial: 'normal' as const,
        agricultural: 'normal' as const,
      },
      verifiedTaxByClass: { residential: 10_000, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 10_000,
      hourlyMaintenanceFloor: 100,
    };

    const elapsed480h30s = 480 * msPerGameHour + 30_000;
    const claim480h30s = calculateOfflineClaim({
      ...baseInput,
      toTime: BASE_TIME + elapsed480h30s,
    });
    expect(claim480h30s).not.toBeNull();
    expect(computeOfflineExtendHours(elapsed480h30s, 480)).toBe(0);
    expect(claim480h30s?.canExtend).toBe(false);

    const elapsed481h = 481 * msPerGameHour;
    const claim481h = calculateOfflineClaim({
      ...baseInput,
      toTime: BASE_TIME + elapsed481h,
    });
    expect(claim481h).not.toBeNull();
    expect(computeOfflineExtendHours(elapsed481h, 480)).toBe(1);
    expect(claim481h?.canExtend).toBe(true);
  });
});

describe('verifyBaselineRebuild', () => {
  it('saveHash 不匹配时明确拒绝', () => {
    const res = verifyBaselineRebuild({
      rebuild: {
        saveHash: '0'.repeat(64),
        fullChanges: emptyChanges(),
        creditsApplied: 2,
      },
      expectedSaveHash: 'a'.repeat(64),
      saveMoney: 1_000_000,
      cityMeta: {
        level: 2,
        budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      },
      unappliedCredits: [],
      nextSyncSeq: 10,
      serverNow: BASE_TIME,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errorCode).toBe('SAVE_HASH_MISMATCH');
    }
  });

  it('saveHash 匹配时重建全量已核状态并按 saveMoney + 后续未计入 credits 建立资金基线', () => {
    const expectedHash = 'f'.repeat(64);
    const credits: PendingCredit[] = [
      {
        id: 'opening:p1_1',
        seq: 1,
        source: 'opening',
        sourceId: 'p1_1',
        amount: 3_500_000,
        gameDate: 1,
        createdAt: BASE_TIME,
      },
      {
        id: 'toll:p1_1_2',
        seq: 3,
        source: 'toll',
        sourceId: 'p1_1_2',
        amount: 45_000,
        gameDate: 2,
        createdAt: BASE_TIME + 10_000,
      },
      {
        id: 'offline:p1_1_1',
        seq: 4,
        source: 'offline',
        sourceId: 'p1_1_1',
        amount: 120_000,
        gameDate: 2,
        createdAt: BASE_TIME + 20_000,
      },
    ];

    const res = verifyBaselineRebuild({
      rebuild: {
        saveHash: expectedHash,
        fullChanges: {
          ...emptyChanges(),
          zonePatches: [
            ...makeRectZonePatches({ x: 10, y: 10, width: 5, depth: 2, zone: 'residential' }), // 10 格住宅分区覆盖 (10,10)..(11,11)
          ],
          buildingsUpsert: [
            makeResBuilding({ id: 1, stars: 3, residentsByEdu: [30, 0, 0, 0] }), // 2 级上限 1★，2×2 低密上限 16 人
          ],
          roadsUpsert: [{ id: 10, grade: 'two_lane', elevated: false, tiles: [0, 1], length: 2 }],
        },
        creditsApplied: 2, // seq 1 已计入，seq 3、4 未计入
      },
      expectedSaveHash: expectedHash,
      saveMoney: 2_000_000,
      cityMeta: {
        level: 2,
        budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      },
      unappliedCredits: credits,
      nextSyncSeq: 15,
      serverNow: BASE_TIME + 30_000,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.baselineMoney).toBe(2_000_000);
      expect(res.unappliedCreditsTotal).toBe(165_000);
      expect(res.expectedMoneyAfterCredits).toBe(2_165_000);
      expect(res.creditsApplied).toBe(4);
      expect(res.verifiedState.syncSeq).toBe(15);
      expect(res.verifiedState.totals.totalPopulation).toBe(16);
      expect(res.verifiedState.totals.zoneTileCounts.residential).toBe(10);
      expect(res.verifiedState.buildings[0]?.stars).toBe(1);
      expect(res.audit.clipped).toBe(true);
    }
  });

  it('支持 adSpeedups、targetCreditsApplied 及 buildBaselineChangesFromSave，且未完工 active 设施强制降级为 constructing', () => {
    const save = createInitialCitySave({ money: 1_500_000, creditsApplied: 1 });
    save.zonePatches = makeRectZonePatches({
      x: 10,
      y: 10,
      width: 2,
      depth: 2,
      zone: 'residential',
    });
    save.buildings = [makeResBuilding({ id: 1 })];
    save.objects = [
      makeFacility({
        id: 60,
        status: 'active',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 180_000,
      }),
    ];
    save.constructions = [
      {
        id: 600,
        objectId: 60,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 180_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];
    const fullChanges = buildBaselineChangesFromSave(save);
    const expectedHash = 'e'.repeat(64);
    const serverNow = BASE_TIME + 60_000; // 医院 180 秒工期未满

    // 无广告加速时，即使云存档里写了 active 也必须降级为 constructing 并记 PREMATURE_COMPLETION
    const resPremature = verifyBaselineRebuild({
      rebuild: { saveHash: expectedHash, fullChanges, creditsApplied: 1 },
      expectedSaveHash: expectedHash,
      saveMoney: save.header.money,
      cityMeta: {
        level: 4,
        budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      },
      unappliedCredits: [],
      nextSyncSeq: 5,
      serverNow,
    });
    expect(resPremature.ok).toBe(true);
    if (resPremature.ok) {
      expect(resPremature.verifiedState.objects[0]?.status).toBe('constructing');
      expect(resPremature.audit.reasons).toContain('PREMATURE_COMPLETION');
    }

    // 存在已核广告加速或真实已满工期时保留 active；同时验证 targetCreditsApplied 仅核销上限内入账
    const resWithAd = verifyBaselineRebuild({
      rebuild: { saveHash: expectedHash, fullChanges, creditsApplied: 1 },
      expectedSaveHash: expectedHash,
      saveMoney: save.header.money,
      cityMeta: {
        level: 4,
        budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      },
      unappliedCredits: [
        {
          id: 'toll:2',
          seq: 2,
          source: 'toll',
          sourceId: 't2',
          amount: 50_000,
          gameDate: 1,
          createdAt: BASE_TIME,
        },
        {
          id: 'toll:3',
          seq: 3,
          source: 'toll',
          sourceId: 't3',
          amount: 100_000,
          gameDate: 1,
          createdAt: BASE_TIME + 10_000,
        },
      ],
      targetCreditsApplied: 2,
      nextSyncSeq: 5,
      serverNow,
      adSpeedups: { 600: 1_800 },
    });
    expect(resWithAd.ok).toBe(true);
    if (resWithAd.ok) {
      expect(resWithAd.verifiedState.objects[0]?.status).toBe('active');
      expect(resWithAd.unappliedCreditsTotal).toBe(50_000);
      expect(resWithAd.expectedMoneyAfterCredits).toBe(save.header.money + 50_000);
      expect(resWithAd.creditsApplied).toBe(2);
    }
  });
});

describe('安全与边界回归测试（C7/C8/C9/C14 与防作弊）', () => {
  it('C8：合法纯退款时保留完整净退款额度，不误截断或没收退款', () => {
    const serverNow = BASE_TIME + 5_000;
    const state = createEmptyVerifiedState();
    state.objects = [
      makeFacility({
        id: 71,
        kind: 'public_service',
        subtype: 'policeStation',
        status: 'constructing',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
      }),
    ];
    state.constructions = [
      {
        id: 701,
        objectId: 71,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: 500_000,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];
    const req = makeSyncRequest({
      moneyDelta: 500_000,
      expenseReported: 0,
      changes: {
        ...emptyChanges(),
        constructionsCancel: {
          cancelledIds: [701],
          clientCancelledBorderConstructionIds: [],
        },
      },
    });
    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta(),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(res.minExpense).toBe(-500_000);
    expect(res.expectedMaxMoneyDelta).toBe(500_000);
    expect(res.adjustDelta).toBe(0);
    expect(res.audit.clipped).toBe(false);
  });

  it('C7：分批同步中间批不推进在线窗口和 EMA，但仍严格核对实体造价下限', () => {
    const serverNow = BASE_TIME + 20 * MINUTE_MS; // 虽超过离线门槛，但中间批不触发离线结算
    const changes = {
      ...emptyChanges(),
      roadsUpsert: [
        { id: 10, grade: 'two_lane' as const, elevated: false, tiles: [1, 2, 3], length: 3 },
      ],
    };
    expect(estimateChangesBuildCostFloor(changes)).toBe(
      3 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost,
    );

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({
        verifiedTaxByClass: { residential: 5_000, commercial: 0, industrial: 0, agricultural: 0 },
        verifiedHoursMilli: 4_000,
      }),
      request: makeSyncRequest({
        partIndex: 1,
        partCount: 2,
        moneyDelta: 0, // 企图在中间批免费白嫖道路
        expenseReported: 0,
        changes,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.isOfflineGap).toBe(false);
    expect(res.onlineHoursMilli).toBe(0);
    expect(res.nextVerifiedHoursMilli).toBe(4_000);
    expect(res.nextVerifiedTaxByClass.residential).toBe(5_000);
    expect(res.minExpense).toBe(12_000);
    expect(res.adjustDelta).toBe(-12_000);
    expect(res.audit.reasons).toContain('MONEY_DELTA_CAPPED');
  });

  it('防伪造 constructionsUpsert：禁止同批取消重插、服务端强制 undoUntil、夹紧 paid、仅服务端边界取消享全额退款、完工后退款归零', () => {
    const serverNow = BASE_TIME + 5_000;
    const state = createEmptyVerifiedState();
    state.objects = [
      makeFacility({
        id: 81,
        kind: 'public_service',
        subtype: 'policeStation',
        status: 'constructing',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
      }),
      makeFacility({
        id: 82,
        kind: 'public_service',
        subtype: 'policeStation',
        status: 'active',
        startedAt: BASE_TIME - 120_000,
        finishAt: BASE_TIME - 10_000,
      }),
      makeFacility({
        id: 83,
        kind: 'transport_facility',
        subtype: 'ramp',
        status: 'constructing',
        startedAt: BASE_TIME - 120_000,
        finishAt: BASE_TIME - 10_000,
      }),
    ];
    state.constructions = [
      {
        id: 801,
        objectId: 81,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: 600_000,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
        undoUntil: BASE_TIME + 10_000,
      },
      {
        id: 802,
        objectId: 82,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: 400_000,
        startedAt: BASE_TIME - 120_000,
        finishAt: BASE_TIME - 10_000, // 已完工
        undoUntil: serverNow + 999_999, // 异常过大的 undoUntil 也不得退款
        borderPortRef: 'forged_pair:highway', // 伪造 borderPortRef 不得免检全退
      },
      {
        id: 803,
        objectId: 83,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: 300_000,
        startedAt: BASE_TIME - 120_000,
        finishAt: BASE_TIME - 10_000,
        undoUntil: BASE_TIME - 110_000,
        borderPortRef: 'real_pair:highway',
      },
    ];

    const req = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        objectsUpsert: [
          makeFacility({
            id: 90,
            kind: 'public_service',
            subtype: 'policeStation', // 600_000
            anchorX: 50,
            anchorY: 50,
            width: 2,
            depth: 2,
            startedAt: serverNow,
            finishAt: serverNow + 30_000,
          }),
        ],
        constructionsUpsert: [
          // 1. 企图同批取消 801 又重新插入 801 -> 必须拒绝
          {
            id: 801,
            objectId: 90,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: 600_000,
            startedAt: serverNow,
            finishAt: serverNow + 30_000,
            undoUntil: serverNow + 999_999,
          },
          // 2. 新建工程虚报 paid=9_999_999 与 undoUntil=+999_999 -> paid 夹紧到 600_000，undoUntil 强制为 startedAt+10s
          {
            id: 900,
            objectId: 90,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: 9_999_999,
            startedAt: serverNow,
            finishAt: serverNow + 30_000,
            undoUntil: serverNow + 999_999,
          },
          // 3. 指向不存在对象 9999 -> 必须拒绝
          {
            id: 901,
            objectId: 9999,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: 500_000,
            startedAt: serverNow,
            finishAt: serverNow + 30_000,
            undoUntil: serverNow + 10_000,
          },
        ],
        constructionsCancel: {
          cancelledIds: [801, 802],
          clientCancelledBorderConstructionIds: [803],
        },
      },
    });

    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2 }),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
      serverCancelledConstructionIds: new Set([803]),
    });

    // 退款：801(撤销窗口内 600_000) + 802(已完工且不在服务端集合 -> 0) + 803(服务端确认边界取消 300_000) = 900_000
    // 建造成本：policeStation = 600_000 -> netMinExpense = 600_000 - 900_000 = -300_000
    expect(res.minExpense).toBe(-300_000);
    expect(res.nextVerifiedState.constructions.map((c) => c.id)).toEqual([900]);
    const c900 = res.nextVerifiedState.constructions[0];
    expect(c900?.paid).toBe(600_000);
    expect(c900?.undoUntil).toBe(
      serverNow + BALANCE_CONFIG_V1.time.operation.undoWindowSec * 1_000,
    );
    expect(res.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(res.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
  });

  it('C9：广告加速不双倍累加且跨同步不重复扣减工期', () => {
    // 医院工期 180 秒，在 BASE_TIME 开工，广告累计加速 60 秒 -> 最早完工 BASE_TIME + 120s
    const sync1Now = BASE_TIME + 30_000;
    const req1 = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        objectsUpsert: [
          makeFacility({
            id: 60,
            status: 'constructing',
            startedAt: BASE_TIME,
            finishAt: BASE_TIME + 120_000,
          }),
        ],
        constructionsUpsert: [
          {
            id: 600,
            objectId: 60,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost,
            startedAt: BASE_TIME,
            finishAt: BASE_TIME + 120_000,
            undoUntil: BASE_TIME + 10_000,
          },
        ],
      },
    });
    const res1 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: req1,
      serverNow: sync1Now,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 600: 60 },
    });
    expect(res1.nextVerifiedState.objects[0]?.finishAt).toBe(BASE_TIME + 120_000);

    // 第 2 次同步在 BASE_TIME + 90s（未到 120s），客户端重复带上 constructionsUpsert[600] 并报 active
    const sync2Now = BASE_TIME + 90_000;
    const req2 = makeSyncRequest({
      syncSeq: 1,
      changes: {
        ...emptyChanges(),
        objectsUpsert: [
          makeFacility({
            id: 60,
            status: 'active',
            startedAt: BASE_TIME,
            finishAt: BASE_TIME + 60_000, // 企图再次扣减 60 秒
          }),
        ],
        constructionsUpsert: [
          {
            id: 600,
            objectId: 60,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost,
            startedAt: BASE_TIME,
            finishAt: BASE_TIME + 60_000,
            undoUntil: BASE_TIME + 10_000,
          },
        ],
      },
    });
    const res2 = verifySyncBatch({
      verifiedState: res1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: sync1Now }),
      request: req2,
      serverNow: sync2Now,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 600: 60 },
    });
    expect(res2.nextVerifiedState.objects[0]?.finishAt).toBe(BASE_TIME + 120_000);
    expect(res2.nextVerifiedState.objects[0]?.status).toBe('constructing');
    expect(res2.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(res2.audit.reasons).toContain('FINISH_AT_CLAMPED');
  });

  it('安全 #3：拒绝无匹配分区、超密度上限、重叠占地与超尺寸建筑', () => {
    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta(),
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          zonePatches: makeRectZonePatches({
            x: 10,
            y: 10,
            width: 4,
            depth: 4,
            zone: 'residential',
          }),
          buildingsUpsert: [
            makeResBuilding({
              id: 1,
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
              density: 'low',
            }),
            // 与 #1 重叠
            makeResBuilding({
              id: 2,
              anchorX: 11,
              anchorY: 10,
              width: 2,
              depth: 2,
              density: 'low',
            }),
            // 密度超分区上限 low
            makeResBuilding({
              id: 3,
              anchorX: 12,
              anchorY: 12,
              width: 2,
              depth: 2,
              density: 'high',
            }),
            // 落在未划区格上
            makeResBuilding({
              id: 4,
              anchorX: 50,
              anchorY: 50,
              width: 2,
              depth: 2,
              density: 'low',
            }),
            // 超过 16×16 尺寸上限
            makeResBuilding({
              id: 5,
              anchorX: 10,
              anchorY: 10,
              width: 17,
              depth: 2,
              density: 'low',
            }),
          ],
        },
      }),
      serverNow: BASE_TIME + MINUTE_MS,
      newlyAppliedCredits: [],
    });

    expect(res.nextVerifiedState.buildings.map((b) => b.id)).toEqual([1]);
    expect(res.audit.reasons).toContain('BUILDING_OVERLAP');
    expect(res.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(res.audit.reasons).toContain('BUILDING_FOOTPRINT_INVALID');
  });

  it('安全 #4：拒绝未知设施与未解锁/重复奖励建筑；设施原地变形与升级均重计费并核工期；道路按有效长度与升级差价计费', () => {
    const state = createEmptyVerifiedState();
    state.objects = [
      {
        id: 100,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      },
      {
        id: 101,
        kind: 'park',
        subtype: 'park',
        level: 1,
        anchorX: 20,
        anchorY: 20,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 600_000,
      },
    ];
    state.roads = [{ id: 200, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 }];

    const serverNow = BASE_TIME + 30_000;
    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 5 }), // 5 级允许 city_hall、hospital 与水厂 2 级，不允许 unlockLevel=6 的 university
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            // 未知 subtype -> 拒绝
            makeFacility({
              id: 300,
              kind: 'public_service',
              subtype: 'fake_cheat',
              status: 'active',
            }),
            // 未解锁奖励建筑（unlockLevel=6）-> 拒绝
            makeFacility({
              id: 301,
              kind: 'reward_building',
              subtype: 'university',
              width: 4,
              depth: 4,
              status: 'active',
            }),
            // 同 ID 合法奖励建筑第一座与第二座重复 -> 仅保留第一座
            makeFacility({
              id: 302,
              kind: 'reward_building',
              subtype: 'city_hall',
              startedAt: BASE_TIME,
              finishAt: BASE_TIME + 300_000,
            }),
            makeFacility({
              id: 303,
              kind: 'reward_building',
              subtype: 'city_hall',
              startedAt: BASE_TIME,
              finishAt: BASE_TIME + 300_000,
            }),
            // 已有 active 水厂升级到 2 级（3x3）并宣称立即 active -> 扣差价且降级为 upgrading
            {
              id: 100,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: serverNow,
              finishAt: serverNow,
            },
            // 已有 park 原地变形为 hospital 并宣称 active -> 按新造全额计费并降级为 constructing
            {
              id: 101,
              kind: 'public_service',
              subtype: 'hospital',
              level: 1,
              anchorX: 20,
              anchorY: 20,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: serverNow,
              finishAt: serverNow,
            },
          ],
          roadsUpsert: [
            // 道路 200 从 two_lane 升级为 four_lane，同时故意少报 length: 1 配 6 格 tiles
            { id: 200, grade: 'four_lane', elevated: false, tiles: [1, 2, 3, 4, 5, 6], length: 1 },
          ],
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.audit.reasons).toContain('FACILITY_REJECTED');
    expect(res.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(res.nextVerifiedState.objects.find((o) => o.id === 300)).toBeUndefined();
    expect(res.nextVerifiedState.objects.find((o) => o.id === 301)).toBeUndefined();
    expect(res.nextVerifiedState.objects.find((o) => o.id === 302)).toBeDefined();
    expect(res.nextVerifiedState.objects.find((o) => o.id === 303)).toBeUndefined();
    expect(res.nextVerifiedState.objects.find((o) => o.id === 100)?.status).toBe('upgrading');
    expect(res.nextVerifiedState.objects.find((o) => o.id === 100)?.level).toBe(1);
    expect(res.nextVerifiedState.objects.find((o) => o.id === 101)?.status).toBe('constructing');

    const waterDelta =
      BALANCE_CONFIG_V1.money.utilities.waterPlant[1].buildCost -
      BALANCE_CONFIG_V1.money.utilities.waterPlant[0].buildCost;
    const hospitalCost = BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost;
    const cityHallCost = BALANCE_CONFIG_V1.money.rewardPriceTiers.small;
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const fourLane = BALANCE_CONFIG_V1.money.transportInfra.fourLaneRoad.buildCost;
    const roadCost = 4 * (fourLane - twoLane) + 2 * fourLane;
    expect(res.minExpense).toBe(waterDelta + hospitalCost + cityHallCost + roadCost);
    expect(res.nextVerifiedState.roads[0]?.length).toBe(6);
  });

  it('C14：窗口末尾拆楼保留窗口前半段税上限、新建不收整段窗口维护费、农业取 1..agrMaxStar 最大售出率', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS; // 2 游戏小时
    const state = createEmptyVerifiedState();
    state.zonePatches = makeRectZonePatches({
      x: 10,
      y: 10,
      width: 2,
      depth: 2,
      zone: 'agricultural',
    });
    state.buildings = [
      makeResBuilding({ id: 1, residentsByEdu: [10, 6, 0, 0] }),
      {
        id: 2,
        type: 'agricultural',
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        doorRoadId: 100,
        category: 'grain',
        variant: 0,
        styleSeed: 1,
        growthCount: 1,
        density: 'low',
        stars: 1,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [2, 0, 0, 0],
        status: 'active',
        statusSince: BASE_TIME,
      },
    ];
    state.totals.totalPopulation = 16;
    state.totals.agriculturalTiles = 4;
    state.totals.hourlyMaintenanceFloor = 0;
    state.saleCaps = {
      latestRegionGameDate: 5,
      ratesMilli: { 'agricultural:1': 900, 'agricultural:2': 200 },
    };

    // 窗口末尾拆掉住宅 #1 并新建高维护公路（不应收整段 2 小时维护费），城市 5 级农业最高 2★ 但 1★ 售出率 900‰ > 2★ 200‰
    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 5 }),
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          buildingsRemove: [1],
          roadsUpsert: [
            { id: 10, grade: 'four_lane', elevated: false, tiles: [1, 2, 3, 4, 5], length: 5 },
          ],
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    // 窗口前半段 16 人 3★(5级上限) 的住宅税上限应保留非零
    expect(res.maxTaxByClass.residential).toBeGreaterThan(0);
    // 窗口末尾新建四车道不计入本批在线维护费：minExpense 严格等于建造成本
    expect(res.minExpense).toBe(5 * BALANCE_CONFIG_V1.money.transportInfra.fourLaneRoad.buildCost);
    // 农业税上限按 max(900, 200) = 900‰ 计算（明显高于仅查 2★ 的 200‰）
    const agrOut = 4 * BALANCE_CONFIG_V1.growth.lowDensityBasePerTile.agricultureOutputPerDay;
    const expectedAgrAt900 = Math.ceil(
      (Math.ceil((agrOut * 2 * BALANCE_CONFIG_V1.money.agrBaseTaxPerUnitStarPerDay * 900) / 1_000) *
        2_000) /
        24_000,
    );
    expect(res.maxTaxByClass.agricultural).toBe(expectedAgrAt900);
  });

  it('zonePatches 单批覆盖总格数超 262_144 时截断保护并记录 clip', () => {
    const hugePatches = Array.from({ length: 5 }, () => ({
      start: 0,
      count: 65_536,
      zone: 'residential' as const,
      densityCap: 'low' as const,
    }));
    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta(),
      request: makeSyncRequest({
        changes: { ...emptyChanges(), zonePatches: hugePatches },
      }),
      serverNow: BASE_TIME + MINUTE_MS,
      newlyAppliedCredits: [],
    });
    expect(res.audit.reasons).toContain('ZONE_PATCH_LIMIT_EXCEEDED');
  });

  it('入账资金契约：newlyAppliedCredits 单独累加到 nextMoney、不放宽本地 moneyDelta 上限，仍照旧计入经验上限', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const credits: PendingCredit[] = [
      {
        id: 'opening:p1_1',
        seq: 1,
        source: 'opening',
        sourceId: 'p1_1',
        amount: 3_500_000,
        gameDate: 0,
        createdAt: BASE_TIME,
      },
      {
        id: 'toll:p1_1_2',
        seq: 2,
        source: 'toll',
        sourceId: 'p1_1_2',
        amount: 100_000,
        gameDate: 1,
        createdAt: BASE_TIME + 10_000,
      },
    ];

    // 正常客户端：moneyDelta 只报本地税费净变化（0），服务端独立把 3_600_000 入账累加进 nextMoney
    const resNormal = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ money: 0, creditsApplied: 0 }),
      request: makeSyncRequest({ moneyDelta: 0, creditsApplied: 2, xpDelta: 3 }),
      serverNow,
      newlyAppliedCredits: credits,
    });
    expect(resNormal.expectedMaxMoneyDelta).toBe(0);
    expect(resNormal.newlyAppliedCreditsTotal).toBe(3_600_000);
    expect(resNormal.adjustDelta).toBe(0);
    expect(resNormal.nextMoney).toBe(3_600_000);
    expect(resNormal.maxXpDelta).toBe(3);
    expect(resNormal.verifiedXpDelta).toBe(3);

    // 作弊客户端企图把入账额度混进 moneyDelta 双拿资金 -> 必须被截断到 0，nextMoney 仍严格等于 3_600_000
    const resCheat = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ money: 0, creditsApplied: 0 }),
      request: makeSyncRequest({ moneyDelta: 3_600_000, creditsApplied: 2 }),
      serverNow,
      newlyAppliedCredits: credits,
    });
    expect(resCheat.expectedMaxMoneyDelta).toBe(0);
    expect(resCheat.adjustDelta).toBe(-3_600_000);
    expect(resCheat.nextMoney).toBe(3_600_000);
    expect(resCheat.audit.reasons).toContain('MONEY_DELTA_CAPPED');
  });

  it('拦截新建设施报 upgrading/demolishing 绕过工期白嫖奖励建筑效果，且既有设施升级完工前保持旧等级', () => {
    const serverNow = BASE_TIME + 30_000;
    const state = createEmptyVerifiedState();
    state.roads = [{ id: 10, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 }];
    state.objects = [
      {
        id: 200,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      },
    ];
    const baseMaintWithoutDiscount = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({}),
      serverNow,
      newlyAppliedCredits: [],
    }).nextVerifiedState.totals.hourlyMaintenanceFloor;

    const waterDelta =
      BALANCE_CONFIG_V1.money.utilities.waterPlant[1].buildCost -
      BALANCE_CONFIG_V1.money.utilities.waterPlant[0].buildCost;
    const waterL2DurMs = BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * 1_000;

    // 1. 新建 civic_service_center 报 upgrading、新建 agri_tech_park 报 demolishing 试图白嫖折扣与农科加成
    // 2. 既有 waterPlant 1→2 正常报 upgrading，在完工前 level 保持 1
    // 3. 超 64 格尺寸的设施直接拒绝
    const res1 = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          zonePatches: makeRectZonePatches({
            x: 50,
            y: 50,
            width: 2,
            depth: 2,
            zone: 'agricultural',
          }),
          objectsUpsert: [
            makeFacility({
              id: 301,
              kind: 'reward_building',
              subtype: 'civic_service_center',
              width: 4,
              depth: 4,
              status: 'upgrading',
              startedAt: serverNow,
              finishAt: serverNow,
            }),
            makeFacility({
              id: 302,
              kind: 'reward_building',
              subtype: 'agri_tech_park',
              anchorX: 40,
              anchorY: 30,
              width: 3,
              depth: 3,
              status: 'demolishing',
              startedAt: serverNow,
              finishAt: serverNow,
            }),
            {
              id: 200,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: serverNow,
              finishAt: serverNow + waterL2DurMs,
            },
            makeFacility({
              id: 303,
              kind: 'park',
              subtype: 'park',
              anchorX: 0,
              anchorY: 0,
              width: 65,
              depth: 2,
              status: 'active',
            }),
          ],
          constructionsUpsert: [
            {
              id: 700,
              objectId: 200,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: waterDelta,
              startedAt: serverNow,
              finishAt: serverNow + waterL2DurMs,
              undoUntil: serverNow + 10_000,
            },
          ],
          buildingsUpsert: [
            {
              id: 401,
              type: 'agricultural',
              anchorX: 50,
              anchorY: 50,
              width: 2,
              depth: 2,
              doorRoadId: 10,
              category: 'orchard',
              variant: 0,
              styleSeed: 1,
              growthCount: 1,
              density: 'low',
              stars: 3, // 无生效 agri_tech_park 时 10 级农业上限应为 2★，不可白嫖 3★
              residentsByEdu: [0, 0, 0, 0],
              jobsByStars: [0, 0, 2, 0],
              status: 'active',
              statusSince: serverNow,
            },
          ],
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res1.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(res1.audit.reasons).toContain('FACILITY_REJECTED');
    expect(res1.nextVerifiedState.objects.find((o) => o.id === 301)?.status).toBe('constructing');
    expect(res1.nextVerifiedState.objects.find((o) => o.id === 302)?.status).toBe('constructing');
    expect(res1.nextVerifiedState.objects.find((o) => o.id === 303)).toBeUndefined();
    // 市政服务中心未生效，常规维护费未享受折扣
    expect(res1.nextVerifiedState.totals.hourlyMaintenanceFloor).toBe(baseMaintWithoutDiscount);
    // 农业科技园未生效，农业建筑星级被截断至 2★
    expect(res1.nextVerifiedState.buildings.find((b) => b.id === 401)?.stars).toBe(2);
    // 既有水厂升级中仍保留旧等级 1
    expect(res1.nextVerifiedState.objects.find((o) => o.id === 200)).toMatchObject({
      status: 'upgrading',
      level: 1,
    });

    // 工期结束后再次同步报 active + level 2：正式生效且不重复收升级差价（minExpense 仅含本窗口维护费）
    const afterUpgradeNow = serverNow + waterL2DurMs;
    const expectedWindowMaint = Math.floor(
      (baseMaintWithoutDiscount *
        Math.floor(waterL2DurMs / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
        1_000,
    );
    const res2 = verifySyncBatch({
      verifiedState: res1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: serverNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -expectedWindowMaint,
        expenseReported: expectedWindowMaint,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            {
              id: 200,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: serverNow,
              finishAt: afterUpgradeNow,
            },
          ],
        },
      }),
      serverNow: afterUpgradeNow,
      newlyAppliedCredits: [],
    });
    expect(res2.nextVerifiedState.objects.find((o) => o.id === 200)).toMatchObject({
      status: 'active',
      level: 2,
    });
    expect(res2.minExpense).toBe(expectedWindowMaint);
    expect(res2.adjustDelta).toBe(0);
  });

  it('升级工单按 toLevel 夹紧工期，且升级完工/删除/变形后立即清理残留工单防止同 ID 免费瞬间升级', () => {
    const startNow = BASE_TIME + 30_000;
    const state = createEmptyVerifiedState();
    state.objects = [
      {
        id: 210,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      },
      {
        id: 211,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: 20,
        anchorY: 20,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      },
    ];

    const waterL1Cost = BALANCE_CONFIG_V1.money.utilities.waterPlant[0].buildCost;
    const waterL2Cost = BALANCE_CONFIG_V1.money.utilities.waterPlant[1].buildCost;
    const waterDelta = waterL2Cost - waterL1Cost;
    const waterL1DurMs = BALANCE_CONFIG_V1.time.constructionSec.utilityTier1 * 1_000;
    const waterL2DurMs = BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * 1_000;
    const waterUpgradeDurMs =
      Math.ceil((BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * waterDelta) / waterL2Cost) *
      1_000;
    expect(waterL2DurMs).toBeGreaterThan(waterL1DurMs);

    // 1. 发起 1→2 升级，但客户端故意按 1 级短工期报 finishAt -> 升级工单必须按比例工期夹紧
    const resStart = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        moneyDelta: -(waterDelta * 2),
        expenseReported: waterDelta * 2,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            {
              id: 210,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: startNow,
              finishAt: startNow + waterL1DurMs,
            },
            {
              id: 211,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 20,
              anchorY: 20,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: startNow,
              finishAt: startNow + waterL2DurMs,
            },
          ],
          constructionsUpsert: [
            {
              id: 710,
              objectId: 210,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: waterDelta,
              startedAt: startNow,
              finishAt: startNow + waterL1DurMs, // 企图用旧 1 级短工期
              undoUntil: startNow + 10_000,
            },
            {
              id: 711,
              objectId: 211,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: waterDelta,
              startedAt: startNow,
              finishAt: startNow + waterL2DurMs,
              undoUntil: startNow + 10_000,
            },
          ],
        },
      }),
      serverNow: startNow,
      newlyAppliedCredits: [],
    });

    const c710 = resStart.nextVerifiedState.constructions.find((c) => c.id === 710);
    expect(c710?.finishAt).toBe(startNow + waterUpgradeDurMs);
    expect(resStart.audit.reasons).toContain('FINISH_AT_CLAMPED');

    // 2. 210 升级完工后工单 710 立即消费删除；211 发生变形（改为医院）后工单 711 立即清理
    const finishNow = startNow + waterL2DurMs;
    const resFinish = verifySyncBatch({
      verifiedState: resStart.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: startNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            {
              id: 210,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: startNow,
              finishAt: finishNow,
            },
            {
              id: 211,
              kind: 'public_service',
              subtype: 'hospital',
              level: 1,
              anchorX: 20,
              anchorY: 20,
              width: 3,
              depth: 3,
              status: 'constructing',
              startedAt: finishNow,
              finishAt: finishNow + 180_000,
            },
          ],
        },
      }),
      serverNow: finishNow,
      newlyAppliedCredits: [],
    });
    expect(resFinish.nextVerifiedState.constructions).toEqual([]);

    // 3. 删除 210 后再同 ID 新建 1 级水厂并完工，再发起 1→2 升级不得复用旧工单 0 元 0 秒瞬间完工
    const rebuildNow = finishNow + waterL1DurMs + 10_000;
    const resRebuilt = verifySyncBatch({
      verifiedState: resFinish.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: finishNow }),
      request: makeSyncRequest({
        syncSeq: 2,
        changes: {
          ...emptyChanges(),
          objectsRemove: [210],
          objectsUpsert: [
            {
              id: 210,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 1,
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
              status: 'active',
              startedAt: finishNow,
              finishAt: finishNow + waterL1DurMs,
            },
          ],
        },
      }),
      serverNow: rebuildNow,
      newlyAppliedCredits: [],
    });
    expect(resRebuilt.nextVerifiedState.objects.find((o) => o.id === 210)).toMatchObject({
      level: 1,
      status: 'active',
    });

    const cheatNow = rebuildNow + 1_000;
    const resCheatUpgrade = verifySyncBatch({
      verifiedState: resRebuilt.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: rebuildNow }),
      request: makeSyncRequest({
        syncSeq: 3,
        moneyDelta: 0,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            {
              id: 210,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: cheatNow,
              finishAt: cheatNow,
            },
          ],
        },
      }),
      serverNow: cheatNow,
      newlyAppliedCredits: [],
    });
    expect(resCheatUpgrade.nextVerifiedState.objects.find((o) => o.id === 210)).toMatchObject({
      level: 1,
      status: 'upgrading',
    });
    expect(resCheatUpgrade.minExpense).toBeGreaterThanOrEqual(waterDelta);
    expect(resCheatUpgrade.adjustDelta).toBeLessThanOrEqual(-waterDelta);
    expect(resCheatUpgrade.audit.reasons).toContain('PREMATURE_COMPLETION');

    // 4. 在升级进行中通过 objectsRemove 删除设施也必须清空该设施的残留升级工单
    const resRemovePending = verifySyncBatch({
      verifiedState: resStart.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: startNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: {
          ...emptyChanges(),
          objectsRemove: [210],
        },
      }),
      serverNow: startNow + 5_000,
      newlyAppliedCredits: [],
    });
    expect(resRemovePending.nextVerifiedState.constructions.map((c) => c.id)).toEqual([711]);
  });

  it('取消 build 设施/道路工单不传 Remove 时强制移除对象，后续同 ID 上报按新造重计费重算工期，且 upgrade 取消恢复 active', () => {
    const startNow = BASE_TIME + 10_000;
    const hospitalCost = BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost;
    const roadCost = 4 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const waterDelta =
      BALANCE_CONFIG_V1.money.utilities.waterPlant[1].buildCost -
      BALANCE_CONFIG_V1.money.utilities.waterPlant[0].buildCost;

    const state = createEmptyVerifiedState();
    state.objects = [
      makeFacility({
        id: 501,
        kind: 'public_service',
        subtype: 'hospital',
        status: 'constructing',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 180_000,
      }),
      {
        id: 503,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: 40,
        anchorY: 40,
        width: 2,
        depth: 2,
        status: 'upgrading',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 120_000,
      },
    ];
    state.roads = [{ id: 502, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 }];
    state.constructions = [
      {
        id: 1501,
        objectId: 501,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: hospitalCost,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 180_000,
        undoUntil: BASE_TIME + 10_000,
      },
      {
        id: 1502,
        objectId: 502,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: roadCost,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
        undoUntil: BASE_TIME + 10_000,
      },
      {
        id: 1503,
        objectId: 503,
        kind: 'upgrade',
        fromLevel: 1,
        toLevel: 2,
        paid: waterDelta,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 120_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];

    // 撤销窗口内取消 3 个工单，但故意不传 objectsRemove / roadsRemove
    const resCancel = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta(),
      request: makeSyncRequest({
        moneyDelta: hospitalCost + roadCost + waterDelta,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [1501, 1502, 1503],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: startNow,
      newlyAppliedCredits: [],
    });

    // 设施 501 和道路 502 已被强制移除；升级设施 503 恢复为 active + 1 级
    expect(resCancel.nextVerifiedState.objects.find((o) => o.id === 501)).toBeUndefined();
    expect(resCancel.nextVerifiedState.roads.find((r) => r.id === 502)).toBeUndefined();
    expect(resCancel.nextVerifiedState.objects.find((o) => o.id === 503)).toMatchObject({
      status: 'active',
      level: 1,
    });
    expect(resCancel.minExpense).toBe(-(hospitalCost + roadCost + waterDelta));
    expect(resCancel.adjustDelta).toBe(0);

    // 后续同 ID 重新上报 501（声称 active）与 502：必须按全新对象全额计费并重算工期
    const nextNow = startNow + 10_000;
    const resReinsert = verifySyncBatch({
      verifiedState: resCancel.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: startNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: 0,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 501,
              kind: 'public_service',
              subtype: 'hospital',
              status: 'active',
              startedAt: BASE_TIME,
              finishAt: nextNow,
            }),
          ],
          roadsUpsert: [
            { id: 502, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 },
          ],
        },
      }),
      serverNow: nextNow,
      newlyAppliedCredits: [],
    });

    expect(resReinsert.nextVerifiedState.objects.find((o) => o.id === 501)?.status).toBe(
      'constructing',
    );
    expect(resReinsert.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(resReinsert.minExpense).toBeGreaterThanOrEqual(hospitalCost + roadCost);
    expect(resReinsert.adjustDelta).toBeLessThanOrEqual(-(hospitalCost + roadCost));
  });

  it('已完工 active 设施取消旧 build 工单退款为 0 且不删除已完工设施', () => {
    const serverNow = BASE_TIME + 5_000;
    const state = createEmptyVerifiedState();
    state.objects = [
      makeFacility({
        id: 601,
        kind: 'public_service',
        subtype: 'hospital',
        status: 'active',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 180_000,
      }),
    ];
    state.constructions = [
      {
        id: 1601,
        objectId: 601,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 180_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];

    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta(),
      request: makeSyncRequest({
        moneyDelta: BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [1601],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.minExpense).toBe(0);
    expect(res.adjustDelta).toBe(-BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost);
    expect(res.nextVerifiedState.objects.find((o) => o.id === 601)?.status).toBe('active');
    expect(res.nextVerifiedState.constructions).toHaveLength(0);
  });

  it('demolish 工单不窃取同批新建设施预算，且取消 demolish 工单退款恒为 0', () => {
    const serverNow = BASE_TIME + 5_000;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;

    // 1. 同批新建警局 701，先插 demolish 工单企图窃取预算，再插合法 build 工单
    const resInsert = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -policeCost,
        expenseReported: policeCost,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 701,
              kind: 'public_service',
              subtype: 'policeStation',
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: serverNow,
              finishAt: serverNow + 60_000,
            }),
          ],
          constructionsUpsert: [
            {
              id: 1701,
              objectId: 701,
              kind: 'demolish',
              fromLevel: 1,
              toLevel: 0,
              paid: policeCost,
              startedAt: serverNow,
              finishAt: serverNow + 30_000,
              undoUntil: serverNow + 10_000,
            },
            {
              id: 1702,
              objectId: 701,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: policeCost,
              startedAt: serverNow,
              finishAt: serverNow + 60_000,
              undoUntil: serverNow + 10_000,
            },
          ],
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });

    const demoOrder = resInsert.nextVerifiedState.constructions.find((c) => c.id === 1701);
    const buildOrder = resInsert.nextVerifiedState.constructions.find((c) => c.id === 1702);
    expect(demoOrder?.paid).toBe(0);
    expect(buildOrder?.paid).toBe(policeCost);
    expect(resInsert.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');

    // 2. 即使手工构造带非零 paid 的旧 demolish 工单，取消时退款也恒为 0 且不删对象
    const stateWithPaidDemo = createEmptyVerifiedState();
    stateWithPaidDemo.objects = [
      makeFacility({
        id: 701,
        kind: 'public_service',
        subtype: 'policeStation',
        status: 'demolishing',
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
      }),
    ];
    stateWithPaidDemo.constructions = [
      {
        id: 1701,
        objectId: 701,
        kind: 'demolish',
        fromLevel: 1,
        toLevel: 0,
        paid: policeCost,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 60_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];
    const resCancelDemo = verifySyncBatch({
      verifiedState: stateWithPaidDemo,
      cityMeta: makeCityMeta(),
      request: makeSyncRequest({
        moneyDelta: policeCost,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [1701],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
      serverCancelledConstructionIds: new Set([1701]),
    });

    expect(resCancelDemo.minExpense).toBe(0);
    expect(resCancelDemo.adjustDelta).toBe(-policeCost);
    expect(resCancelDemo.nextVerifiedState.objects.find((o) => o.id === 701)).toBeDefined();
  });

  it('objectsUpsert 传入原型链键名 subtype 时全部被白名单拒绝记 clip，不抛异常且不产生 NaN', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const protoSubtypes = ['toString', 'constructor', 'valueOf', '__proto__'] as const;
    const kinds = [
      'public_service',
      'utility_plant',
      'transport_facility',
      'reward_building',
    ] as const;

    let nextId = 800;
    const poisonedObjects: SyncFacilityObject[] = [];
    for (const kind of kinds) {
      for (const subtype of protoSubtypes) {
        nextId += 1;
        poisonedObjects.push(
          makeFacility({
            id: nextId,
            kind,
            subtype,
            level: 1,
            status: 'active',
            startedAt: BASE_TIME,
            finishAt: serverNow,
          }),
        );
      }
    }

    const req = makeSyncRequest({
      changes: {
        ...emptyChanges(),
        objectsUpsert: poisonedObjects,
      },
    });

    expect(() => estimateChangesBuildCostFloor(req.changes)).not.toThrow();
    expect(estimateChangesBuildCostFloor(req.changes)).toBe(0);

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 10 }),
      request: req,
      serverNow,
      newlyAppliedCredits: [],
    });

    expect(res.nextVerifiedState.objects).toHaveLength(0);
    expect(res.audit.clipped).toBe(true);
    expect(res.audit.reasons).toContain('FACILITY_REJECTED');
    expect(Number.isFinite(res.minExpense)).toBe(true);
    expect(Number.isFinite(res.adjustDelta)).toBe(true);
    expect(Number.isFinite(res.nextMoney)).toBe(true);
    expect(Number.isFinite(res.nextVerifiedState.totals.hourlyMaintenanceFloor)).toBe(true);
    expect(res.minExpense).toBe(0);
    expect(res.nextVerifiedState.totals.hourlyMaintenanceFloor).toBe(0);
  });

  it('constructionsUpsert 道路工期按等级夹紧（10 秒撤销窗内全退、过窗完工后为 0），设施 finishAt 夹紧上界且只减不增', () => {
    const roadCost = 5 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const twoLaneDurMs = BALANCE_CONFIG_V1.time.constructionSec.twoLaneRoad * 1_000;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const policeDurMs = BALANCE_CONFIG_V1.time.constructionSec.policeStation * 1_000;
    const vacateMs = BALANCE_CONFIG_V1.time.constructionSec.expropriateOrDisconnectVacate * 1_000;
    const startNow = BASE_TIME + 10_000;

    // 1. 道路上报超大 finishAt -> 夹紧到两车道标准工期 5s；
    //    无征收警局 920 上报 30s，有征收搬空楼重叠的警局 921 上报超大 finishAt -> 夹紧到 max(30s, 120s) = 120s
    const baseState = createEmptyVerifiedState();
    baseState.zonePatches = makeRectZonePatches({
      x: 40,
      y: 30,
      width: 2,
      depth: 2,
      zone: 'residential',
    });
    baseState.buildings = [
      {
        id: 9921,
        type: 'residential',
        anchorX: 40,
        anchorY: 30,
        width: 2,
        depth: 2,
        doorRoadId: 1,
        category: 'residential',
        variant: 0,
        styleSeed: 1,
        growthCount: 1,
        density: 'low',
        stars: 1,
        residentsByEdu: [4, 0, 0, 0],
        jobsByStars: [0, 0, 0, 0],
        status: 'vacating',
        statusSince: startNow,
      },
    ];
    const resInsert = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -(roadCost * 2 + policeCost * 2),
        expenseReported: roadCost * 2 + policeCost * 2,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 910, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4, 5], length: 5 },
            { id: 911, grade: 'two_lane', elevated: false, tiles: [6, 7, 8, 9, 10], length: 5 },
          ],
          objectsUpsert: [
            makeFacility({
              id: 920,
              kind: 'public_service',
              subtype: 'policeStation',
              anchorX: 30,
              anchorY: 30,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: startNow,
              finishAt: startNow + policeDurMs,
            }),
            makeFacility({
              id: 921,
              kind: 'public_service',
              subtype: 'policeStation',
              anchorX: 40,
              anchorY: 30,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: startNow,
              finishAt: startNow + vacateMs,
            }),
          ],
          constructionsUpsert: [
            {
              id: 1910,
              objectId: 910,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadCost,
              startedAt: startNow,
              finishAt: startNow + 86_400_000, // 企图伪造超大工期
              undoUntil: startNow + 10_000,
            },
            {
              id: 1911,
              objectId: 911,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadCost,
              startedAt: startNow,
              finishAt: startNow + 86_400_000,
              undoUntil: startNow + 10_000,
            },
            {
              id: 1920,
              objectId: 920,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: policeCost,
              startedAt: startNow,
              finishAt: startNow + policeDurMs,
              undoUntil: startNow + 10_000,
            },
            {
              id: 1921,
              objectId: 921,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: policeCost,
              startedAt: startNow,
              finishAt: startNow + 86_400_000, // 超过搬空上限 120s
              undoUntil: startNow + 10_000,
            },
          ],
        },
      }),
      serverNow: startNow,
      newlyAppliedCredits: [],
    });

    expect(resInsert.audit.reasons).toContain('FINISH_AT_CLAMPED');
    expect(resInsert.nextVerifiedState.constructions.find((c) => c.id === 1910)?.finishAt).toBe(
      startNow + twoLaneDurMs,
    );
    expect(resInsert.nextVerifiedState.constructions.find((c) => c.id === 1911)?.finishAt).toBe(
      startNow + twoLaneDurMs,
    );
    expect(resInsert.nextVerifiedState.constructions.find((c) => c.id === 1920)?.finishAt).toBe(
      startNow + policeDurMs,
    );
    expect(resInsert.nextVerifiedState.constructions.find((c) => c.id === 1921)?.finishAt).toBe(
      startNow + vacateMs,
    );

    // 2. 道路 1910 在 10 秒撤销窗内（+5s）取消：允许全额退款（净支出 = 剩余道路 5 秒维护费 - roadCost）
    const undoNow = startNow + 5_000;
    const roadUndoMaint = Math.floor(
      (Math.floor((5 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance) / 24) *
        Math.floor(5_000 / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
        1_000,
    );
    const resRoadUndo = verifySyncBatch({
      verifiedState: resInsert.nextVerifiedState,
      cityMeta: makeCityMeta({ lastSyncAt: startNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: roadCost - roadUndoMaint,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [1910],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: undoNow,
      newlyAppliedCredits: [],
    });
    expect(resRoadUndo.minExpense).toBe(roadUndoMaint - roadCost);
    expect(resRoadUndo.adjustDelta).toBe(0);

    // 3. 道路 1911 超过 10 秒撤销窗（+20s）取消：退款恒为 0；同时在建警局 1920（30s 工期，剩 10s）试图通过 constructionsUpsert 延长 finishAt 至 +120s
    const extendNow = startNow + 20_000;
    const resExtendAndLateRoad = verifySyncBatch({
      verifiedState: resRoadUndo.nextVerifiedState,
      cityMeta: makeCityMeta({ lastSyncAt: undoNow }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: roadCost, // 企图退掉超时道路费
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 1920,
              objectId: 920,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: policeCost,
              startedAt: startNow,
              finishAt: startNow + vacateMs, // 企图将 30s 延长到 120s 套取更高退款比例
              undoUntil: startNow + 10_000,
            },
          ],
          constructionsCancel: {
            cancelledIds: [1911],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: extendNow,
      newlyAppliedCredits: [],
    });
    // 超时道路退款为 0，虚报的 roadCost 退款被全额负向纠偏
    expect(resExtendAndLateRoad.minExpense).toBeGreaterThanOrEqual(0);
    expect(resExtendAndLateRoad.adjustDelta).toBeLessThanOrEqual(-roadCost);
    // 警局 1920 的 finishAt 严格保持原 startNow + 30s，拒绝延长
    expect(
      resExtendAndLateRoad.nextVerifiedState.constructions.find((c) => c.id === 1920)?.finishAt,
    ).toBe(startNow + policeDurMs);
    expect(resExtendAndLateRoad.audit.reasons).toContain('FINISH_AT_CLAMPED');

    // 4. 在 +24s（真实剩余 6s / 30s = 20%）取消警局 1920：仅退 20% = 120_000，而非延长后的 80%
    const cancelFacNow = startNow + 24_000;
    const expectedRefund = Math.floor((policeCost * 6_000) / policeDurMs);
    const resCancelFac = verifySyncBatch({
      verifiedState: resExtendAndLateRoad.nextVerifiedState,
      cityMeta: makeCityMeta({ lastSyncAt: extendNow }),
      request: makeSyncRequest({
        syncSeq: 3,
        moneyDelta: expectedRefund,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [1920],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: cancelFacNow,
      newlyAppliedCredits: [],
    });
    expect(resCancelFac.minExpense).toBeLessThanOrEqual(-expectedRefund + 100);
    expect(resCancelFac.expectedMaxMoneyDelta).toBeLessThanOrEqual(expectedRefund);
    // 若客户端企图按延长后的 80% 申请退款，必然被截断
    const resCheatCancelFac = verifySyncBatch({
      verifiedState: resExtendAndLateRoad.nextVerifiedState,
      cityMeta: makeCityMeta({ lastSyncAt: extendNow }),
      request: makeSyncRequest({
        syncSeq: 3,
        moneyDelta: Math.floor((policeCost * 96_000) / vacateMs),
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [1920],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: cancelFacNow,
      newlyAppliedCredits: [],
    });
    expect(resCheatCancelFac.adjustDelta).toBeLessThan(0);
    expect(resCheatCancelFac.audit.reasons).toContain('MONEY_DELTA_CAPPED');
  });
});

function createFlatTestTerrain(size = 256): SimTerrainView {
  return {
    size,
    heights: new Uint8Array((size + 1) * (size + 1)),
    surface: new Uint8Array(size * size),
  };
}

function setVertexHeight(terrain: SimTerrainView, vx: number, vy: number, h: number): void {
  terrain.heights[vy * (terrain.size + 1) + vx] = h;
}

function setRectPlateauHeight(
  terrain: SimTerrainView,
  rect: { x0: number; y0: number; x1: number; y1: number },
  h: number,
): void {
  for (let vy = rect.y0; vy <= rect.y1; vy++) {
    for (let vx = rect.x0; vx <= rect.x1; vx++) {
      setVertexHeight(terrain, vx, vy, h);
    }
  }
}

describe('道路地形与等级解锁校验（#30）', () => {
  it('按平地 1.0×、坡地 1.5×、过河桥 2.5× 计算权威造价下限并对欠报资金触发负向截断', () => {
    const terrain = createFlatTestTerrain();
    // 在 x >= 12 处抬高一层（h = 1），使 (11, 10) 成为直坡（西 0 东 1）
    setRectPlateauHeight(terrain, { x0: 12, y0: 8, x1: 18, y1: 12 }, 1);
    // 在 y = 20, x = 11..13 放 3 格河流（两岸 (10,20) 和 (14,20) 同高平地 h = 0）
    for (let x = 11; x <= 13; x++) {
      terrain.surface[tileIndexOf(x, 20)] = TERRAIN_SURFACE.RIVER;
    }

    const slopeRoadTiles = [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)];
    const bridgeRoadTiles = [
      tileIndexOf(10, 20),
      tileIndexOf(11, 20),
      tileIndexOf(12, 20),
      tileIndexOf(13, 20),
      tileIndexOf(14, 20),
    ];
    const baseTwoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    // 坡路：2 格平地(4_000*2) + 1 格坡地(6_000) = 14_000
    // 桥路：2 格平地(4_000*2) + 3 格河桥(10_000*3) = 38_000
    const expectedCost = 14_000 + 38_000;
    const flatReportedCost = (slopeRoadTiles.length + bridgeRoadTiles.length) * baseTwoLane; // 32_000

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        moneyDelta: -flatReportedCost,
        expenseReported: flatReportedCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 1, grade: 'two_lane', elevated: false, tiles: slopeRoadTiles, length: 3 },
            { id: 2, grade: 'two_lane', elevated: false, tiles: bridgeRoadTiles, length: 5 },
          ],
        },
      }),
      serverNow: BASE_TIME + 10_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.minExpense).toBe(expectedCost);
    expect(res.adjustDelta).toBe(flatReportedCost - expectedCost);
    expect(res.audit.reasons).toContain('EXPENSE_UNDERREPORTED');
    expect(res.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    expect(res.nextVerifiedState.roads).toHaveLength(2);
  });

  it('跨地面高速跨线桥按 2.5× 计费，而高架高速过普通路不叠加桥倍率', () => {
    const terrain = createFlatTestTerrain();
    const state = createEmptyVerifiedState();
    // 已有地面高速（y = 10, x = 8..12）与普通路（y = 20, x = 8..12）
    state.roads = [
      {
        id: 1,
        grade: 'highway',
        elevated: false,
        tiles: [
          tileIndexOf(8, 10),
          tileIndexOf(9, 10),
          tileIndexOf(10, 10),
          tileIndexOf(11, 10),
          tileIndexOf(12, 10),
        ],
        length: 5,
      },
      {
        id: 2,
        grade: 'two_lane',
        elevated: false,
        tiles: [
          tileIndexOf(8, 20),
          tileIndexOf(9, 20),
          tileIndexOf(10, 20),
          tileIndexOf(11, 20),
          tileIndexOf(12, 20),
        ],
        length: 5,
      },
    ];

    const infra = BALANCE_CONFIG_V1.money.transportInfra;
    // 1. 四车道南北跨过已有地面高速 (10, 10)：2 格平地(10_000*2) + 1 格跨线桥(25_000) = 45_000
    // 2. 地面高速南北跨过已有普通路 (9, 20)：2 格平地(35_000*2) + 1 格跨线桥(87_500) = 157_500
    // 3. 高架高速南北跨过已有普通路 (11, 20)：3 格均按 1.0×(85_000*3) = 255_000（不叠 2.5×）
    const expectedTotal =
      infra.fourLaneRoad.buildCost * 2 +
      Math.floor((infra.fourLaneRoad.buildCost * 25_000) / 10_000) +
      infra.highwayGround.buildCost * 2 +
      Math.floor((infra.highwayGround.buildCost * 25_000) / 10_000) +
      infra.highwayElevated.buildCost * 3;

    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 7 }),
      request: makeSyncRequest({
        moneyDelta: -expectedTotal,
        expenseReported: expectedTotal,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 3,
              grade: 'four_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 9), tileIndexOf(10, 10), tileIndexOf(10, 11)],
              length: 3,
            },
            {
              id: 4,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(9, 19), tileIndexOf(9, 20), tileIndexOf(9, 21)],
              length: 3,
            },
            {
              id: 5,
              grade: 'highway',
              elevated: true,
              tiles: [tileIndexOf(11, 19), tileIndexOf(11, 20), tileIndexOf(11, 21)],
              length: 3,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.minExpense).toBe(expectedTotal);
    expect(res.adjustDelta).toBe(0);
    expect(res.audit.clipped).toBe(false);
  });

  it('两车道升四车道按地形逐格差价加新增格计费，四车道降两车道差价为 0', () => {
    const terrain = createFlatTestTerrain();
    setRectPlateauHeight(terrain, { x0: 12, y0: 8, x1: 18, y1: 12 }, 1); // (11,10) 为直坡
    terrain.surface[tileIndexOf(15, 20)] = TERRAIN_SURFACE.RIVER; // (15,20) 为河桥

    const state = createEmptyVerifiedState();
    const baseTiles = [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)];
    const bridgeTiles = [tileIndexOf(14, 20), tileIndexOf(15, 20), tileIndexOf(16, 20)];
    state.roads = [
      { id: 10, grade: 'two_lane', elevated: false, tiles: baseTiles, length: 3 },
      { id: 11, grade: 'four_lane', elevated: false, tiles: bridgeTiles, length: 3 },
    ];

    // 路段 10 升级为四车道并延长 1 格平地 (13, 10)：
    // 2 格旧平地差价 (10_000 - 4_000)*2 = 12_000 + 1 格旧坡地差价 (15_000 - 6_000) = 9_000 + 1 格新平地 10_000 = 31_000
    // 路段 11 四车道降为两车道：差价 0（不退款）
    const expectedDelta = 12_000 + 9_000 + 10_000;
    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -expectedDelta,
        expenseReported: expectedDelta,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 10,
              grade: 'four_lane',
              elevated: false,
              tiles: [...baseTiles, tileIndexOf(13, 10)],
              length: 4,
            },
            {
              id: 11,
              grade: 'two_lane',
              elevated: false,
              tiles: bridgeTiles,
              length: 3,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.minExpense).toBe(expectedDelta);
    expect(res.adjustDelta).toBe(0);
    expect(res.nextVerifiedState.roads.find((r) => r.id === 10)?.grade).toBe('four_lane');
    expect(res.nextVerifiedState.roads.find((r) => r.id === 11)?.grade).toBe('two_lane');
  });

  it('拦截越级道路与越级立交（interchange Lv7），允许任意等级修建匝道（ramp）与已有同级道路续传', () => {
    const terrain = createFlatTestTerrain();
    const state = createEmptyVerifiedState();
    state.roads = [
      {
        id: 1,
        grade: 'four_lane',
        elevated: false,
        tiles: [tileIndexOf(5, 5), tileIndexOf(6, 5)],
        length: 2,
      },
    ];

    // Lv1 城市：越级新建四车道/高速被 ROAD_REJECTED；已有四车道同级更新放行；新建 ramp 允许
    const resLv1 = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        moneyDelta: -BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
        expenseReported: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 1,
              grade: 'four_lane',
              elevated: false,
              tiles: [tileIndexOf(5, 5), tileIndexOf(6, 5)],
              length: 2,
            },
            {
              id: 2,
              grade: 'four_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
              length: 2,
            },
            {
              id: 3,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(10, 15), tileIndexOf(11, 15)],
              length: 2,
            },
          ],
          objectsUpsert: [
            makeFacility({
              id: 50,
              kind: 'transport_facility',
              subtype: 'ramp',
              status: 'constructing',
              startedAt: BASE_TIME + 5_000,
              finishAt: BASE_TIME + 35_000,
            }),
          ],
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(resLv1.audit.reasons).toContain('ROAD_REJECTED');
    expect(resLv1.nextVerifiedState.roads.map((r) => r.id)).toEqual([1]);
    expect(resLv1.nextVerifiedState.objects.map((o) => o.id)).toEqual([50]);
    expect(resLv1.minExpense).toBe(BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost);

    // Lv6 城市：上报 interchange 与 highway 均被拒绝
    const resLv6 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 6 }),
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 10,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(20, 20), tileIndexOf(21, 20)],
              length: 2,
            },
          ],
          objectsUpsert: [
            makeFacility({
              id: 60,
              kind: 'transport_facility',
              subtype: 'interchange',
              width: 4,
              depth: 4,
              status: 'constructing',
              startedAt: BASE_TIME + 5_000,
              finishAt: BASE_TIME + 1_805_000,
            }),
          ],
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(resLv6.audit.reasons).toContain('ROAD_REJECTED');
    expect(resLv6.audit.reasons).toContain('FACILITY_REJECTED');
    expect(resLv6.nextVerifiedState.roads).toHaveLength(0);
    expect(resLv6.nextVerifiedState.objects).toHaveLength(0);

    // Lv7 城市：interchange 合法放行并计入 4_500_000 下限
    const resLv7 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 7 }),
      request: makeSyncRequest({
        moneyDelta: -BALANCE_CONFIG_V1.money.transportInfra.interchange.buildCost,
        expenseReported: BALANCE_CONFIG_V1.money.transportInfra.interchange.buildCost,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 61,
              kind: 'transport_facility',
              subtype: 'interchange',
              width: 4,
              depth: 4,
              status: 'constructing',
              startedAt: BASE_TIME + 5_000,
              finishAt: BASE_TIME + 1_805_000,
            }),
          ],
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(resLv7.audit.clipped).toBe(false);
    expect(resLv7.nextVerifiedState.objects.map((o) => o.id)).toEqual([61]);
    expect(resLv7.minExpense).toBe(BALANCE_CONFIG_V1.money.transportInfra.interchange.buildCost);
  });

  it('拒绝踩鞍形格、湖泊、海洋及桥跨超 8 格的非法道路，并在基线重建中同样生效', () => {
    const terrain = createFlatTestTerrain();
    // 鞍形格 (10, 10)：nw=1, ne=0, se=1, sw=0
    setVertexHeight(terrain, 10, 10, 1);
    setVertexHeight(terrain, 11, 11, 1);
    // 湖泊格 (20, 20) 与海洋格 (30, 30)
    terrain.surface[tileIndexOf(20, 20)] = TERRAIN_SURFACE.LAKE;
    terrain.surface[tileIndexOf(30, 30)] = TERRAIN_SURFACE.SEA;
    // 9 格连续河道 y = 40, x = 11..19（超 maxBridgeSpan = 8）
    for (let x = 11; x <= 19; x++) {
      terrain.surface[tileIndexOf(x, 40)] = TERRAIN_SURFACE.RIVER;
    }

    const illegalRoads = [
      {
        id: 1,
        grade: 'two_lane' as const,
        elevated: false,
        tiles: [tileIndexOf(9, 10), tileIndexOf(10, 10), tileIndexOf(11, 10)],
        length: 3,
      },
      {
        id: 2,
        grade: 'two_lane' as const,
        elevated: false,
        tiles: [tileIndexOf(19, 20), tileIndexOf(20, 20), tileIndexOf(21, 20)],
        length: 3,
      },
      {
        id: 3,
        grade: 'two_lane' as const,
        elevated: false,
        tiles: [tileIndexOf(29, 30), tileIndexOf(30, 30), tileIndexOf(31, 30)],
        length: 3,
      },
      {
        id: 4,
        grade: 'two_lane' as const,
        elevated: false,
        tiles: Array.from({ length: 11 }, (_, idx) => tileIndexOf(10 + idx, 40)),
        length: 11,
      },
    ];

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 7 }),
      request: makeSyncRequest({
        changes: { ...emptyChanges(), roadsUpsert: illegalRoads },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.audit.reasons).toContain('ROAD_REJECTED');
    expect(res.nextVerifiedState.roads).toHaveLength(0);
    expect(res.minExpense).toBe(0);

    // 基线重建同样执行地形与等级校验
    const rebuild = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'hash-1',
        fullChanges: { ...emptyChanges(), roadsUpsert: illegalRoads },
        creditsApplied: 1,
      },
      expectedSaveHash: 'hash-1',
      saveMoney: 100_000,
      cityMeta: { level: 7, budgetByService: makeCityMeta().budgetByService },
      unappliedCredits: [],
      nextSyncSeq: 1,
      serverNow: BASE_TIME + 5_000,
      terrain,
    });
    expect(rebuild.ok).toBe(true);
    if (rebuild.ok) {
      expect(rebuild.verifiedState.roads).toHaveLength(0);
      expect(rebuild.audit.reasons).toContain('ROAD_REJECTED');
    }
  });

  it('清森林费按地形森林总格数夹紧上界并准确计入 minExpense', () => {
    const terrain = createFlatTestTerrain();
    for (let x = 0; x < 5; x++) {
      terrain.surface[tileIndexOf(x, 5)] = TERRAIN_SURFACE.FOREST;
    }
    const perTile = BALANCE_CONFIG_V1.money.clearForestPerTile;

    const resNormal = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        moneyDelta: 0,
        expenseReported: 0,
        changes: { ...emptyChanges(), clearedForestTiles: 3 },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resNormal.minExpense).toBe(3 * perTile);
    expect(resNormal.adjustDelta).toBe(-(3 * perTile));

    // 上报超过地形总森林数（5 格）时夹紧至 5 格
    const resClamped = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        moneyDelta: -(5 * perTile),
        expenseReported: 5 * perTile,
        changes: { ...emptyChanges(), clearedForestTiles: 500 },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resClamped.minExpense).toBe(5 * perTile);
    expect(resClamped.adjustDelta).toBe(0);
  });

  it('S1 & S2：禁止在地面高速上临时交叉便宜两车道虚高旧价 0 元升高速高架；高架高速跨坡地普通路保留 1.5× 倍率', () => {
    const terrain = createFlatTestTerrain();
    setRectPlateauHeight(terrain, { x0: 21, y0: 18, x1: 26, y1: 24 }, 1); // (20, 20) 为直坡
    const state = createEmptyVerifiedState();
    // 已有地面高速 (10,10)..(12,10)（平地，历史单价 35,000）与横穿它的两车道 (11,9)..(11,11)
    // 以及坡地普通路 (19,20)..(21,20)
    state.roads = [
      {
        id: 1,
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
        length: 3,
      },
      {
        id: 2,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(11, 9), tileIndexOf(11, 10), tileIndexOf(11, 11)],
        length: 3,
      },
      {
        id: 3,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(19, 20), tileIndexOf(20, 20), tileIndexOf(21, 20)],
        length: 3,
      },
    ];

    // S1：把地面高速 1 升为高架高速，3 格每格真实差价 85,000 - 35,000 = 50,000，合计 150,000
    // 若旧价误按跨线桥 87,500 算则中间格会漏收 50,000
    // S2：新建高架高速 4 沿坡边 (20,19)-(20,20)-(20,21) 跨坡地普通路 (20,20)：3 格均保留坡地 1.5× (127,500 * 3 = 382,500)
    const expectedS1Delta = 3 * (85_000 - 35_000);
    const expectedS2Cost = 127_500 * 3;
    const expectedTotal = expectedS1Delta + expectedS2Cost;

    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 7 }),
      request: makeSyncRequest({
        moneyDelta: -(expectedTotal - 50_000), // 企图在交叉格逃费 50,000
        expenseReported: expectedTotal - 50_000,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 1,
              grade: 'highway',
              elevated: true,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
            {
              id: 4,
              grade: 'highway',
              elevated: true,
              tiles: [tileIndexOf(20, 19), tileIndexOf(20, 20), tileIndexOf(20, 21)],
              length: 3,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.minExpense).toBe(expectedTotal);
    expect(res.adjustDelta).toBe(-50_000);
    expect(res.audit.reasons).toContain('MONEY_DELTA_CAPPED');
  });

  it('S3：上报 clearedForestTiles=0 但新建道路与匝道踩中原森林格时强制计入去重清森林造价下限，既有已覆盖格不重复计费', () => {
    const terrain = createFlatTestTerrain();
    // 森林在 (10,10), (11,10), (12,10), (12,11) 共 4 格
    terrain.surface[tileIndexOf(10, 10)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(11, 10)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(12, 10)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(12, 11)] = TERRAIN_SURFACE.FOREST;

    const state = createEmptyVerifiedState();
    // 已有道路 1 已覆盖 (10, 10)（历史批次已清林）
    state.roads = [
      {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(9, 10), tileIndexOf(10, 10)],
        length: 2,
      },
    ];

    const perTileForest = BALANCE_CONFIG_V1.money.clearForestPerTile;
    const twoLaneCost = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const rampCost = BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost;
    // 新增道路 2 覆盖 (10,10)-(11,10)-(12,10)，其中 (10,10) 与已有道路 1 同层共享不重复计路费；新踩森林 (11,10), (12,10)
    // 新增匝道 50 覆盖 (12,10)-(13,11) -> 与路重叠 (12,10) 去重，额外新踩森林 (12,11)
    // 去重后 requiredForestTiles = 3（不含已核路网覆盖的 (10,10)）
    const roadAndRampOnly = 2 * twoLaneCost + rampCost;
    const res = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -roadAndRampOnly,
        expenseReported: roadAndRampOnly,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 2,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
          ],
          objectsUpsert: [
            makeFacility({
              id: 50,
              kind: 'transport_facility',
              subtype: 'ramp',
              anchorX: 12,
              anchorY: 10,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: BASE_TIME + 5_000,
              finishAt: BASE_TIME + 35_000,
            }),
          ],
          clearedForestTiles: 0, // 恶意谎报 0
        },
      }),
      serverNow: BASE_TIME + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.minExpense).toBe(roadAndRampOnly + 3 * perTileForest);
    expect(res.adjustDelta).toBe(-(3 * perTileForest));
  });

  it('C1 & C2 & C8 & C9：短工期 9.9s 全退、道路换等级两批闭环与中途取消恢复、清森林与拆楼工程放行、跨笔坡地转向拒收', () => {
    const terrain = createFlatTestTerrain();
    setRectPlateauHeight(terrain, { x0: 21, y0: 18, x1: 26, y1: 24 }, 1); // (20, 20) 为直坡
    terrain.surface[tileIndexOf(3, 3)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(4, 3)] = TERRAIN_SURFACE.FOREST;

    const state = createEmptyVerifiedState();
    const startAt = BASE_TIME + 1_000;
    const twoLaneTiles = [tileIndexOf(5, 5), tileIndexOf(6, 5), tileIndexOf(7, 5)];
    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile;

    // 1) 短工期 5s 两车道 + 2 格独立清森林工程（6s）+ 拆楼工程（finishAt === startedAt）+ 坡地第一笔直路
    state.zonePatches = makeRectZonePatches({
      x: 10,
      y: 10,
      width: 2,
      depth: 2,
      zone: 'residential',
    });
    state.buildings = [makeResBuilding({ id: 400, anchorX: 10, anchorY: 10 })];
    const roadCost = 3 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const slopeRoadCost = 4_000 * 2 + 6_000;
    const forestCost = 2 * perForest;
    const batch1Cost = roadCost + slopeRoadCost + forestCost;
    const res1 = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({
        moneyDelta: -batch1Cost,
        expenseReported: batch1Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 10, grade: 'two_lane', elevated: false, tiles: twoLaneTiles, length: 3 },
            {
              id: 11,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(18, 20), tileIndexOf(19, 20), tileIndexOf(20, 20)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 100,
              objectId: 10,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadCost,
              startedAt: startAt,
              finishAt: startAt + 5_000,
              undoUntil: startAt + 10_000,
            },
            {
              id: 101,
              objectId: 999,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: forestCost,
              startedAt: startAt,
              finishAt: startAt + 6_000,
              undoUntil: startAt + 10_000,
            },
            {
              id: 102,
              objectId: 400,
              kind: 'demolish',
              fromLevel: 1,
              toLevel: 0,
              paid: 0,
              startedAt: startAt,
              finishAt: startAt,
              undoUntil: startAt + 10_000,
            },
          ],
          clearedForestTiles: 2,
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(res1.audit.clipped).toBe(false);
    expect(res1.nextVerifiedState.constructions.map((c) => c.id)).toEqual([100, 101, 102]);

    // 2) C1：在 9.9s（已超 5s/6s finishAt，仍在 10s undoUntil 内）撤销两车道 100 与清森林 101 -> 两项均 100% 全退（扣除留存道路 11 的 9.9s 维护费）
    const undoTime = startAt + 9_900;
    const maint99 = Math.floor(
      (Math.floor((3 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance) / 24) *
        Math.floor(9_900 / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
        1_000,
    );
    const resUndo = verifySyncBatch({
      verifiedState: res1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: startAt }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: roadCost + forestCost - maint99,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [100, 101],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: undoTime,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUndo.adjustDelta).toBe(0);
    expect(resUndo.minExpense).toBe(maint99 - (roadCost + forestCost));

    // 3) C9：从坡地端点 (20, 20) 第二笔向南转向 -> 服务端拒收 ROAD_REJECTED
    const resSlopeTurn = verifySyncBatch({
      verifiedState: resUndo.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: undoTime }),
      request: makeSyncRequest({
        syncSeq: 2,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 12,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(20, 20), tileIndexOf(20, 21), tileIndexOf(20, 22)],
              length: 3,
            },
          ],
        },
      }),
      serverNow: undoTime + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSlopeTurn.audit.reasons).toContain('ROAD_REJECTED');
    expect(resSlopeTurn.nextVerifiedState.roads.find((r) => r.id === 12)).toBeUndefined();

    // 4) C8 & C2：道路 11 升四车道（开工保持 two_lane + upgrade 工程 1->2），完工后不重复收费
    const upStart = undoTime + 10_000;
    const upDelta = 2 * (10_000 - 4_000) + (15_000 - 6_000); // 2 平地 + 1 坡地 = 21_000
    const resUpStart = verifySyncBatch({
      verifiedState: resSlopeTurn.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: upStart }),
      request: makeSyncRequest({
        syncSeq: 3,
        moneyDelta: -upDelta,
        expenseReported: upDelta,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 11,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(18, 20), tileIndexOf(19, 20), tileIndexOf(20, 20)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 200,
              objectId: 11,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: upDelta,
              startedAt: upStart,
              finishAt: upStart + 18_000,
              undoUntil: upStart + 10_000,
            },
          ],
        },
      }),
      serverNow: upStart,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUpStart.audit.clipped).toBe(false);
    expect(resUpStart.minExpense).toBe(upDelta);
    expect(resUpStart.nextVerifiedState.roads.find((r) => r.id === 11)?.grade).toBe('two_lane');

    // 完工后（+18s）上报目标等级 four_lane -> 核销 paid 不重复收费且清理工程 200
    const upDone = upStart + 18_000;
    const resUpDone = verifySyncBatch({
      verifiedState: resUpStart.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: upDone }),
      request: makeSyncRequest({
        syncSeq: 4,
        moneyDelta: 0,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 11,
              grade: 'four_lane',
              elevated: false,
              tiles: [tileIndexOf(18, 20), tileIndexOf(19, 20), tileIndexOf(20, 20)],
              length: 3,
            },
          ],
        },
      }),
      serverNow: upDone,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUpDone.nextVerifiedState.roads.find((r) => r.id === 11)?.grade).toBe('four_lane');
    expect(resUpDone.nextVerifiedState.constructions.find((c) => c.id === 200)).toBeUndefined();
    expect(resUpDone.adjustDelta).toBe(0);
  });

  it('C2 & C3：道路穿森林工程 paid 由清森林池覆盖不误夹紧，道路升级取消按 fromLevel 退费，局部拆分换等级服务端零误截断', () => {
    const terrain = createFlatTestTerrain();
    terrain.surface[tileIndexOf(10, 30)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(11, 30)] = TERRAIN_SURFACE.FOREST;

    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile;
    const roadPaid = 2 * 4_000 + 2 * perForest;
    const startAt = BASE_TIME + 2_000;

    // 1) 道路穿 2 格森林，道路工程 paid 包含 2 格清森林费，不触发 CONSTRUCTION_PAID_CLAMPED 或 FINISH_AT_CLAMPED
    const resForestRoad = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({
        moneyDelta: -roadPaid,
        expenseReported: roadPaid,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 30,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 30), tileIndexOf(11, 30)],
              length: 2,
            },
          ],
          constructionsUpsert: [
            {
              id: 300,
              objectId: 30,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadPaid,
              startedAt: startAt,
              finishAt: startAt + 11_000, // 5s + 6s
              undoUntil: startAt + 10_000,
            },
          ],
          clearedForestTiles: 2,
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resForestRoad.audit.clipped).toBe(false);
    expect(resForestRoad.nextVerifiedState.constructions[0]?.paid).toBe(roadPaid);

    // 2) 局部拆分换等级：已有 4 格两车道 [40..43] -> 拆为裁剪段 [40],[43] + 升级段 [41,42] (upgrade 1->2, paid=12_000)
    const splitBase = createEmptyVerifiedState();
    splitBase.roads = [
      {
        id: 40,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(10, 40), tileIndexOf(11, 40), tileIndexOf(12, 40), tileIndexOf(13, 40)],
        length: 4,
      },
    ];
    const upPaid = 2 * (10_000 - 4_000);
    const resSplit = verifySyncBatch({
      verifiedState: splitBase,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({
        moneyDelta: -upPaid,
        expenseReported: upPaid,
        changes: {
          ...emptyChanges(),
          roadsRemove: [40],
          roadsUpsert: [
            { id: 41, grade: 'two_lane', elevated: false, tiles: [tileIndexOf(10, 40)], length: 1 },
            { id: 42, grade: 'two_lane', elevated: false, tiles: [tileIndexOf(13, 40)], length: 1 },
            {
              id: 43,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(11, 40), tileIndexOf(12, 40)],
              length: 2,
            },
          ],
          constructionsUpsert: [
            {
              id: 400,
              objectId: 43,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: upPaid,
              startedAt: startAt,
              finishAt: startAt + 18_000,
              undoUntil: startAt + 10_000,
            },
          ],
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSplit.audit.clipped).toBe(false);
    expect(resSplit.minExpense).toBe(upPaid);
    expect(resSplit.adjustDelta).toBe(0);

    // 3) 道路升级在 10s 撤销窗内取消 -> 退还全额 upPaid（扣 5s 在线维护费）且保持旧等级 two_lane
    const maint5s = Math.floor(
      (Math.floor((4 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance) / 24) *
        Math.floor(5_000 / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
        1_000,
    );
    const resCancelUp = verifySyncBatch({
      verifiedState: resSplit.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: startAt }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: upPaid - maint5s,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [400], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: startAt + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelUp.adjustDelta).toBe(0);
    expect(resCancelUp.nextVerifiedState.roads.find((r) => r.id === 43)?.grade).toBe('two_lane');
  });

  it('绝不信任客户端 fromLevel，拒绝同级/越级升级工程并防止取消升级 0 元变高架高速', () => {
    const terrain = createFlatTestTerrain();
    const startAt = BASE_TIME + 1_000;
    const roadTiles = [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)];

    // 1. Lv1 城市企图伪造 fromLevel=4(高架高速) + toLevel=1(同级 two_lane) 0 元入库再取消白嫖高架高速 -> 直接拒绝
    const lv1State = createEmptyVerifiedState();
    lv1State.roads = [{ id: 10, grade: 'two_lane', elevated: false, tiles: roadTiles, length: 3 }];
    const resSameLevel = verifySyncBatch({
      verifiedState: lv1State,
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 500,
              objectId: 10,
              kind: 'upgrade',
              fromLevel: 4, // 恶意伪造高架高速
              toLevel: 1, // 与当前 two_lane 同级
              paid: 0,
              startedAt: startAt,
              finishAt: startAt + 5_000,
              undoUntil: startAt + 10_000,
            },
          ],
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSameLevel.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(resSameLevel.nextVerifiedState.constructions).toHaveLength(0);

    // 2. Lv2 城市合法升级 two_lane -> four_lane 但恶意把 fromLevel 改为 4 -> 服务端强制落盘权威 fromLevel=1，取消后仍为 two_lane
    const deltaCost = 3 * (10_000 - 4_000);
    const resForgedFrom = verifySyncBatch({
      verifiedState: lv1State,
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -deltaCost,
        expenseReported: deltaCost,
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 501,
              objectId: 10,
              kind: 'upgrade',
              fromLevel: 4, // 恶意伪造高架高速
              toLevel: 2, // four_lane
              paid: deltaCost,
              startedAt: startAt,
              finishAt: startAt + 18_000,
              undoUntil: startAt + 10_000,
            },
          ],
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resForgedFrom.nextVerifiedState.constructions[0]?.fromLevel).toBe(1);

    const resCancelForged = verifySyncBatch({
      verifiedState: resForgedFrom.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: deltaCost,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [501], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: startAt + 2_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelForged.nextVerifiedState.roads[0]?.grade).toBe('two_lane');
    expect(resCancelForged.nextVerifiedState.roads[0]?.elevated).toBe(false);

    // 3. 纵深防御：即使历史脏状态中已存在 fromLevel=4 的工程，Lv1 城市取消时也绝不能把道路改成未解锁的高架高速
    const legacyCorrupted = createEmptyVerifiedState();
    legacyCorrupted.roads = [
      { id: 10, grade: 'two_lane', elevated: false, tiles: roadTiles, length: 3 },
      { id: 11, grade: 'four_lane', elevated: false, tiles: [tileIndexOf(20, 20)], length: 1 },
    ];
    legacyCorrupted.constructions = [
      {
        id: 600,
        objectId: 10,
        kind: 'upgrade',
        fromLevel: 4,
        toLevel: 2,
        paid: 18_000,
        startedAt: startAt,
        finishAt: startAt + 18_000,
        undoUntil: startAt + 10_000,
      },
      {
        id: 601,
        objectId: 11,
        kind: 'upgrade',
        fromLevel: 4,
        toLevel: 2,
        paid: 0,
        startedAt: startAt,
        finishAt: startAt + 5_000,
        undoUntil: startAt + 10_000,
      },
    ];
    const resDefensive = verifySyncBatch({
      verifiedState: legacyCorrupted,
      cityMeta: makeCityMeta({ level: 1, lastSyncAt: startAt }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [600, 601],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: startAt + 6_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resDefensive.nextVerifiedState.roads.find((r) => r.id === 10)).toMatchObject({
      grade: 'two_lane',
      elevated: false,
    });
    expect(resDefensive.nextVerifiedState.roads.find((r) => r.id === 11)).toMatchObject({
      grade: 'four_lane',
      elevated: false,
    });
  });

  it('先独立清森林再修路、森林格拆路重修均不二次扣费；取消清森林扣回额度并阻止逃费与白嫖', () => {
    const terrain = createFlatTestTerrain();
    // 5 格原生森林：(10,10)..(14,10)
    for (let x = 10; x <= 14; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile;
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const startAt = BASE_TIME + 1_000;

    // 1. 诚实玩家先用独立清森林刷子清 4 格森林 -> 记入 paidForestCredit=4
    const brushCost = 4 * perForest;
    const resBrush = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -brushCost,
        expenseReported: brushCost,
        changes: {
          ...emptyChanges(),
          clearedForestTiles: 4,
          constructionsUpsert: [
            {
              id: 700,
              objectId: 9001,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: brushCost,
              startedAt: startAt,
              finishAt: startAt + 12_000,
              undoUntil: startAt + 10_000,
            },
          ],
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBrush.adjustDelta).toBe(0);
    expect(resBrush.nextVerifiedState.paidForestCredit).toBe(4);

    // 2. 下一批在其中 3 格已清森林上修路（客户端报 clearedForestTiles=0）-> 优先抵扣额度 3，不重复收清森林费
    const road3Cost = 3 * twoLane;
    const resRoadOnCleared = verifySyncBatch({
      verifiedState: resBrush.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt + 20_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -road3Cost,
        expenseReported: road3Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 1,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: startAt + 20_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resRoadOnCleared.adjustDelta).toBe(0);
    expect(resRoadOnCleared.minExpense).toBe(road3Cost);
    expect(resRoadOnCleared.nextVerifiedState.paidForestCredit).toBe(1);
    expect(resRoadOnCleared.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(10, 10), count: 3 },
    ]);

    // 3. 拆掉路 1 再原地重修路 2（clearedForestTiles=0）-> 3 格已永久记录在 clearedForestRuns，不二次扣费且剩余额度 1 不消耗
    const resDemolish = verifySyncBatch({
      verifiedState: resRoadOnCleared.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt + 30_000 }),
      request: makeSyncRequest({
        syncSeq: 2,
        changes: { ...emptyChanges(), roadsRemove: [1] },
      }),
      serverNow: startAt + 30_000,
      newlyAppliedCredits: [],
      terrain,
    });
    const resRebuild = verifySyncBatch({
      verifiedState: resDemolish.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt + 35_000 }),
      request: makeSyncRequest({
        syncSeq: 3,
        moneyDelta: -road3Cost,
        expenseReported: road3Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 2,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: startAt + 35_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resRebuild.adjustDelta).toBe(0);
    expect(resRebuild.minExpense).toBe(road3Cost);
    expect(resRebuild.nextVerifiedState.paidForestCredit).toBe(1);

    // 4. 在剩余 2 格未清森林 (13,10),(14,10) 上修路且谎报 clearedForestTiles=0 -> 抵扣 1 格额度后仍强追 1 格清林费
    const road2Cost = 2 * twoLane;
    const resPartialCheat = verifySyncBatch({
      verifiedState: resRebuild.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt + 40_000 }),
      request: makeSyncRequest({
        syncSeq: 4,
        moneyDelta: -road2Cost,
        expenseReported: road2Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 3,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(13, 10), tileIndexOf(14, 10)],
              length: 2,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: startAt + 40_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resPartialCheat.minExpense).toBe(road2Cost + perForest);
    expect(resPartialCheat.adjustDelta).toBe(-perForest);
    expect(resPartialCheat.nextVerifiedState.paidForestCredit).toBe(0);

    // 5. 防刷额度：独立清 3 格森林后 10s 内取消 -> 退还全款并扣回全部 3 格额度；随后跨森林修路仍全额追缴
    const resBrush2 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -(3 * perForest),
        expenseReported: 3 * perForest,
        changes: {
          ...emptyChanges(),
          clearedForestTiles: 3,
          constructionsUpsert: [
            {
              id: 701,
              objectId: 9002,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: 3 * perForest,
              startedAt: startAt,
              finishAt: startAt + 9_000,
              undoUntil: startAt + 10_000,
            },
          ],
        },
      }),
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
    });
    const resCancelBrush2 = verifySyncBatch({
      verifiedState: resBrush2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: 3 * perForest,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [701], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: startAt + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelBrush2.adjustDelta).toBe(0);
    expect(resCancelBrush2.nextVerifiedState.paidForestCredit).toBe(0);

    const resAfterCancelCheat = verifySyncBatch({
      verifiedState: resCancelBrush2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt + 3_000 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: -road3Cost,
        expenseReported: road3Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 10,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: startAt + 4_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resAfterCancelCheat.adjustDelta).toBe(-(3 * perForest));

    // 6. 防双吃：清森林后先把额度花在修路上，再在 10s 内取消清森林工程 -> 退款封顶为 0，禁止白嫖清森林
    const resSpendCredit = verifySyncBatch({
      verifiedState: resBrush2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -road3Cost,
        expenseReported: road3Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 20,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: startAt + 2_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSpendCredit.nextVerifiedState.paidForestCredit).toBe(0);
    const resDoubleDip = verifySyncBatch({
      verifiedState: resSpendCredit.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 2, lastSyncAt: startAt + 2_000 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: 3 * perForest,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [701], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: startAt + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resDoubleDip.adjustDelta).toBeLessThanOrEqual(-(3 * perForest));
  });

  it('短工期道路换等级在 5–10s 撤销窗内完工同步后保留撤销资格，撤销恢复原等级零误扣且超窗后惰性清理', () => {
    const terrain = createFlatTestTerrain();
    const t0 = BASE_TIME + 1_000;
    const roadTiles = Array.from({ length: 10 }, (_, idx) => tileIndexOf(10 + idx, 10));
    const baseState = createEmptyVerifiedState();
    baseState.roads = [
      { id: 10, grade: 'four_lane', elevated: false, tiles: roadTiles, length: 10 },
    ];

    // Batch 1 (t=0s)：10 格四车道降级为两车道（工期 5s，撤销窗 10s，造价 0）
    const resB1 = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 0,
        moneyDelta: 0,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 10, grade: 'four_lane', elevated: false, tiles: roadTiles, length: 10 },
          ],
          constructionsUpsert: [
            {
              id: 800,
              objectId: 10,
              kind: 'upgrade',
              fromLevel: 2,
              toLevel: 1,
              paid: 0,
              startedAt: t0,
              finishAt: t0 + 5_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resB1.audit.clipped).toBe(false);
    expect(resB1.adjustDelta).toBe(0);
    expect(resB1.nextVerifiedState.roads[0]?.grade).toBe('four_lane');
    expect(resB1.nextVerifiedState.constructions.map((c) => c.id)).toEqual([800]);

    // Batch 2 (t=5.5s)：降级完工同步，道路切为 two_lane，因仍在 10s 撤销窗内保留工程 800
    const t55 = t0 + 5_500;
    const maint55 = Math.floor(
      (Math.floor((10 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance) / 24) *
        Math.floor(5_500 / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
        1_000,
    );
    const resB2 = verifySyncBatch({
      verifiedState: resB1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -maint55,
        expenseReported: maint55,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 10, grade: 'two_lane', elevated: false, tiles: roadTiles, length: 10 },
          ],
        },
      }),
      serverNow: t55,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resB2.audit.clipped).toBe(false);
    expect(resB2.adjustDelta).toBe(0);
    expect(resB2.nextVerifiedState.roads[0]?.grade).toBe('two_lane');
    expect(resB2.nextVerifiedState.constructions.map((c) => c.id)).toEqual([800]);

    // Batch 3 (t=7.0s)：在撤销窗内撤销降级（同时上报 cancelledIds:[800] 与恢复 four_lane 的 roadsUpsert）-> 恢复 four_lane 且不错收 60,000 差价
    const t70 = t0 + 7_000;
    const maint15 = Math.floor(
      (Math.floor((10 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance) / 24) *
        Math.floor(1_500 / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
        1_000,
    );
    const resB3 = verifySyncBatch({
      verifiedState: resB2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t55 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: -maint15,
        expenseReported: maint15,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [800], clientCancelledBorderConstructionIds: [] },
          roadsUpsert: [
            { id: 10, grade: 'four_lane', elevated: false, tiles: roadTiles, length: 10 },
          ],
        },
      }),
      serverNow: t70,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resB3.audit.clipped).toBe(false);
    expect(resB3.adjustDelta).toBe(0);
    expect(resB3.nextVerifiedState.roads[0]?.grade).toBe('four_lane');
    expect(resB3.nextVerifiedState.constructions).toHaveLength(0);

    // 支线验证 1：若未撤销并在超窗后 (t=12s) 同步 -> 保留的已完工工程 800 自动惰性清理
    const resPruned = verifySyncBatch({
      verifiedState: resB2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 12_000 }),
      request: makeSyncRequest({ syncSeq: 2 }),
      serverNow: t0 + 12_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resPruned.nextVerifiedState.constructions).toHaveLength(0);

    // 支线验证 2：已完工保留期内篡改路段延长格数企图撤销白嫖四车道 -> 延长时失效已完工工程，撤销不得白嫖
    const extendedTiles = [...roadTiles, tileIndexOf(20, 10), tileIndexOf(21, 10)];
    const resExtended = verifySyncBatch({
      verifiedState: resB2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t55 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: -(2 * 4_000 + maint15),
        expenseReported: 2 * 4_000 + maint15,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 10, grade: 'two_lane', elevated: false, tiles: extendedTiles, length: 12 },
          ],
        },
      }),
      serverNow: t70,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resExtended.nextVerifiedState.constructions).toHaveLength(0);
  });

  it('新建费池与升级差价池严格隔离，阻止同批建路叠加降级工程 0 元白嫖与设施跨池挪用', () => {
    const terrain = createFlatTestTerrain();
    const t0 = BASE_TIME + 1_000;
    const hwTiles = [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)];
    const hwBuildCost = 3 * BALANCE_CONFIG_V1.money.transportInfra.highwayElevated.buildCost; // 255_000
    const waterL1Cost = BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[0].buildCost;

    // 1. 同批新建高架高速 + 叠加 0 元降级工程（企图挪用 255_000 建路费）+ 合法 build 工程
    //    同时新建 1 级地下水厂 + 企图用 upgrade 工程挪用其建设费
    const resBuild = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(hwBuildCost + waterL1Cost),
        expenseReported: hwBuildCost + waterL1Cost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [{ id: 10, grade: 'highway', elevated: true, tiles: hwTiles, length: 3 }],
          objectsUpsert: [
            makeFacility({
              id: 20,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 1,
              anchorX: 30,
              anchorY: 30,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: t0,
              finishAt: t0 + BALANCE_CONFIG_V1.time.constructionSec.utilityTier1 * 1_000,
            }),
          ],
          constructionsUpsert: [
            {
              id: 1001,
              objectId: 10,
              kind: 'upgrade',
              fromLevel: 4,
              toLevel: 1,
              paid: hwBuildCost,
              startedAt: t0,
              finishAt: t0 + 5_000,
              undoUntil: t0 + 10_000,
            },
            {
              id: 1002,
              objectId: 10,
              kind: 'build',
              fromLevel: 0,
              toLevel: 4,
              paid: hwBuildCost,
              startedAt: t0,
              finishAt: t0 + 120_000,
              undoUntil: t0 + 10_000,
            },
            {
              id: 1003,
              objectId: 20,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: waterL1Cost,
              startedAt: t0,
              finishAt: t0 + 120_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBuild.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resBuild.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(resBuild.nextVerifiedState.constructions.find((c) => c.id === 1001)?.paid).toBe(0);
    expect(resBuild.nextVerifiedState.constructions.find((c) => c.id === 1002)?.paid).toBe(
      hwBuildCost,
    );
    expect(resBuild.nextVerifiedState.constructions.find((c) => c.id === 1003)).toBeUndefined();

    // 取消降级工程 1001 并企图套现 255_000 -> 退款为 0，全额负向截断
    const resCancelDowngrade = verifySyncBatch({
      verifiedState: resBuild.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: hwBuildCost,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [1001], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 2_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelDowngrade.adjustDelta).toBeLessThanOrEqual(-hwBuildCost);
    expect(resCancelDowngrade.nextVerifiedState.roads.find((r) => r.id === 10)).toMatchObject({
      grade: 'highway',
      elevated: true,
    });

    // 2. 既有 1 级地下水厂升级 2 级时，同批 build 工程不得窃取升级差价，upgrade 工程完整拿到差价
    const gwDelta =
      BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[1].buildCost -
      BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[0].buildCost;
    const upgradeBase = createEmptyVerifiedState();
    upgradeBase.objects = [
      makeFacility({
        id: 21,
        kind: 'utility_plant',
        subtype: 'groundwaterPlant',
        level: 1,
        anchorX: 40,
        anchorY: 40,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      }),
    ];
    const resFacUpgrade = verifySyncBatch({
      verifiedState: upgradeBase,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -gwDelta,
        expenseReported: gwDelta,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 21,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 2,
              anchorX: 40,
              anchorY: 40,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: t0,
              finishAt: t0 + BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * 1_000,
            }),
          ],
          constructionsUpsert: [
            {
              id: 1004,
              objectId: 21,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: gwDelta,
              startedAt: t0,
              finishAt: t0 + BALANCE_CONFIG_V1.time.constructionSec.utilityTier1 * 1_000,
              undoUntil: t0 + 10_000,
            },
            {
              id: 1005,
              objectId: 21,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: gwDelta,
              startedAt: t0,
              finishAt: t0 + BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * 1_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resFacUpgrade.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resFacUpgrade.nextVerifiedState.constructions.find((c) => c.id === 1004)?.paid).toBe(0);
    expect(resFacUpgrade.nextVerifiedState.constructions.find((c) => c.id === 1005)?.paid).toBe(
      gwDelta,
    );
  });

  it('道路随建清林费池与独立清林刷子费池严格隔离，杜绝 0 元刷满 paidForestCredit 与 objectId 冲突绕过', () => {
    const terrain = createFlatTestTerrain();
    // (0..24, 5) 共 25 格原生森林，(10..11, 30) 共 2 格原生森林
    for (let x = 0; x < 25; x++) {
      terrain.surface[tileIndexOf(x, 5)] = TERRAIN_SURFACE.FOREST;
    }
    terrain.surface[tileIndexOf(10, 30)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(11, 30)] = TERRAIN_SURFACE.FOREST;

    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile;
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const t0 = BASE_TIME + 1_000;

    // 1. 非森林平地建 2 格路 + 上报 clearedForestTiles=20（全为 extraPaidForest）
    //    企图把 20 格独立清林费塞进建路 build 工程再取消退钱保留 paidForestCredit=20 -> 建路工程 paid 必须夹紧至纯路费
    const roadCost = 2 * twoLane;
    const extraForestCost = 20 * perForest;
    const resRoadTryStealExtra = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(roadCost + extraForestCost),
        expenseReported: roadCost + extraForestCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 20,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 20), tileIndexOf(11, 20)],
              length: 2,
            },
          ],
          clearedForestTiles: 20,
          constructionsUpsert: [
            {
              id: 2001,
              objectId: 20,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadCost + extraForestCost,
              startedAt: t0,
              finishAt: t0 + 5_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resRoadTryStealExtra.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resRoadTryStealExtra.nextVerifiedState.constructions[0]?.paid).toBe(roadCost);
    expect(resRoadTryStealExtra.nextVerifiedState.paidForestCredit).toBe(20);

    // 2. 道路 upgrade 工程绝不得吸收任何清林费（包括 extraPaidForest）
    const existingRoadState = createEmptyVerifiedState();
    existingRoadState.roads = [
      {
        id: 21,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(10, 22), tileIndexOf(11, 22)],
        length: 2,
      },
    ];
    const upDelta = 2 * (10_000 - 4_000);
    const resUpgradeNoForest = verifySyncBatch({
      verifiedState: existingRoadState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(upDelta + 10 * perForest),
        expenseReported: upDelta + 10 * perForest,
        changes: {
          ...emptyChanges(),
          clearedForestTiles: 10,
          constructionsUpsert: [
            {
              id: 2002,
              objectId: 21,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: upDelta + 10 * perForest,
              startedAt: t0,
              finishAt: t0 + 18_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUpgradeNoForest.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resUpgradeNoForest.nextVerifiedState.constructions[0]?.paid).toBe(upDelta);

    // 3. 道路踩 2 格原生森林（clearedForestTiles=2，extraPaidForest=0）时，同批独立清林工程不得抢占道路随建清林费池
    const resBrushCannotStealRoad = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(roadCost + 2 * perForest),
        expenseReported: roadCost + 2 * perForest,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 22,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 30), tileIndexOf(11, 30)],
              length: 2,
            },
          ],
          clearedForestTiles: 2,
          constructionsUpsert: [
            {
              id: 2003,
              objectId: 9099,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: 2 * perForest,
              startedAt: t0,
              finishAt: t0 + 6_000,
              undoUntil: t0 + 10_000,
            },
            {
              id: 2004,
              objectId: 22,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadCost + 2 * perForest,
              startedAt: t0,
              finishAt: t0 + 11_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBrushCannotStealRoad.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(
      resBrushCannotStealRoad.nextVerifiedState.constructions.find((c) => c.id === 2003)?.paid,
    ).toBe(0);
    expect(
      resBrushCannotStealRoad.nextVerifiedState.constructions.find((c) => c.id === 2004)?.paid,
    ).toBe(roadCost + 2 * perForest);

    // 4. 独立清林工程故意碰撞已有道路 objectId=21，取消时仍必须走 cancelClearForestConstruction 扣回 paidForestCredit 且不误删道路
    const resBrushCollision = verifySyncBatch({
      verifiedState: existingRoadState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(5 * perForest),
        expenseReported: 5 * perForest,
        changes: {
          ...emptyChanges(),
          clearedForestTiles: 5,
          constructionsUpsert: [
            {
              id: 2005,
              objectId: 21, // 恶意碰撞道路 21 的 ID
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: 5 * perForest,
              startedAt: t0,
              finishAt: t0 + 15_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBrushCollision.nextVerifiedState.paidForestCredit).toBe(5);

    const resCancelBrushCollision = verifySyncBatch({
      verifiedState: resBrushCollision.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 2_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: 5 * perForest,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [2005], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 2_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelBrushCollision.adjustDelta).toBe(0);
    expect(resCancelBrushCollision.nextVerifiedState.paidForestCredit).toBe(0);
    expect(resCancelBrushCollision.nextVerifiedState.roads.find((r) => r.id === 21)).toBeDefined();
  });

  it('强制单条道路最多 1 条 upgrade 工程不变量（拒收并发在建升级、新升级清除旧保留升级防双取消白嫖）', () => {
    const terrain = createFlatTestTerrain();
    const t0 = BASE_TIME + 1_000;
    const roadTiles = [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)];
    const upDelta = 3 * (10_000 - 4_000); // 18_000

    const baseState = createEmptyVerifiedState();
    baseState.roads = [{ id: 30, grade: 'two_lane', elevated: false, tiles: roadTiles, length: 3 }];

    // 1. 发起尚未完工的 1->2 升级 3001，同时试图对同一道路叠加第二条 1->3 升级 3002 -> 3002 必须被拒绝
    const resConcurrent = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -upDelta,
        expenseReported: upDelta,
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 3001,
              objectId: 30,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: upDelta,
              startedAt: t0,
              finishAt: t0 + 18_000,
              undoUntil: t0 + 10_000,
            },
            {
              id: 3002,
              objectId: 30,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 3,
              paid: 3 * (35_000 - 4_000),
              startedAt: t0,
              finishAt: t0 + 60_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resConcurrent.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(resConcurrent.nextVerifiedState.constructions.map((c) => c.id)).toEqual([3001]);
    expect(resConcurrent.minExpense).toBe(upDelta);

    // 2. 通过合法广告加速 13s 使 3001 在 t=5.5s 完工（仍在 10s 撤销窗内，保留为已完工 upgrade 工程）
    const t55 = t0 + 5_500;
    const resSettled = verifySyncBatch({
      verifiedState: resConcurrent.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t55 }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            { id: 30, grade: 'four_lane', elevated: false, tiles: roadTiles, length: 3 },
          ],
        },
      }),
      serverNow: t55,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 3001: 13 },
      terrain,
    });
    expect(resSettled.nextVerifiedState.roads[0]?.grade).toBe('four_lane');
    expect(resSettled.nextVerifiedState.constructions.map((c) => c.id)).toEqual([3001]);

    // 3. t=6.0s 对同一道路发起 0 元降级工程 3003 (2->1) -> 必须立即删除旧保留工程 3001，仅剩 3003
    const t60 = t0 + 6_000;
    const resNewDowngrade = verifySyncBatch({
      verifiedState: resSettled.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t60 }),
      request: makeSyncRequest({
        syncSeq: 2,
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 3003,
              objectId: 30,
              kind: 'upgrade',
              fromLevel: 2,
              toLevel: 1,
              paid: 0,
              startedAt: t60,
              finishAt: t60 + 5_000,
              undoUntil: t60 + 10_000,
            },
          ],
        },
      }),
      serverNow: t60,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resNewDowngrade.nextVerifiedState.constructions.map((c) => c.id)).toEqual([3003]);

    // 4. t=7.0s 企图同时取消 [3001, 3003] 退回 18_000 并保留四车道 -> 3001 已失效，退款为 0
    const resDoubleCancel = verifySyncBatch({
      verifiedState: resNewDowngrade.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 + 7_000 }),
      request: makeSyncRequest({
        syncSeq: 3,
        moneyDelta: upDelta,
        changes: {
          ...emptyChanges(),
          constructionsCancel: {
            cancelledIds: [3001, 3003],
            clientCancelledBorderConstructionIds: [],
          },
        },
      }),
      serverNow: t0 + 7_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resDoubleCancel.audit.reasons).toContain('UNKNOWN_CANCELLED_CONSTRUCTION');
    expect(resDoubleCancel.adjustDelta).toBe(-upDelta);
  });

  it('撤销建路/建设施仅按实际退还清林费回滚 clearedForestSet，不误伤已清林地与设施重修', () => {
    const terrain = createFlatTestTerrain();
    // 坡地 (11, 10) + 森林 (10..12, 10)
    setRectPlateauHeight(terrain, { x0: 12, y0: 8, x1: 18, y1: 12 }, 1);
    for (let x = 10; x <= 12; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    // 设施森林 (20..21, 20..21) 共 4 格
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        terrain.surface[tileIndexOf(20 + dx, 20 + dy)] = TERRAIN_SURFACE.FOREST;
      }
    }
    // 部分新清森林 (30..32, 30) 共 3 格；四车道超窗部分退款测试 (40..41, 40) 共 2 格
    for (let x = 30; x <= 32; x++) {
      terrain.surface[tileIndexOf(x, 30)] = TERRAIN_SURFACE.FOREST;
    }
    terrain.surface[tileIndexOf(40, 40)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(41, 40)] = TERRAIN_SURFACE.FOREST;

    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const t0 = BASE_TIME + 1_000;

    // 1. 设施建在 4 格森林上并支付清林费 -> 10s 内撤销仅退设施费（未退清林费）-> 不得删除 clearedForestSet，原址重修 0 二次清林费
    const resBuildFac = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(policeCost + 4 * perForest),
        expenseReported: policeCost + 4 * perForest,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 50,
              kind: 'public_service',
              subtype: 'policeStation',
              anchorX: 20,
              anchorY: 20,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: t0,
              finishAt: t0 + 30_000,
            }),
          ],
          constructionsUpsert: [
            {
              id: 5001,
              objectId: 50,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: policeCost,
              startedAt: t0,
              finishAt: t0 + 30_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 4,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBuildFac.adjustDelta).toBe(0);

    const resCancelFac = verifySyncBatch({
      verifiedState: resBuildFac.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: policeCost,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [5001], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelFac.adjustDelta).toBe(0);
    expect(resCancelFac.nextVerifiedState.clearedForestRuns).toHaveLength(2);

    const resRebuildFac = verifySyncBatch({
      verifiedState: resCancelFac.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 5_000 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: -policeCost,
        expenseReported: policeCost,
        changes: {
          ...emptyChanges(),
          objectsUpsert: [
            makeFacility({
              id: 51,
              kind: 'public_service',
              subtype: 'policeStation',
              anchorX: 20,
              anchorY: 20,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: t0 + 5_000,
              finishAt: t0 + 35_000,
            }),
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: t0 + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resRebuildFac.minExpense).toBe(policeCost);
    expect(resRebuildFac.adjustDelta).toBe(0);

    // 2. 坡路建在历史已清的 3 格森林 (10..12, 10) 上（paid = 14_000 = 坡路纯造价下限）-> 10s 内撤销不得误删 clearedForestSet
    const slopeBase = createEmptyVerifiedState();
    slopeBase.clearedForestRuns = [{ start: tileIndexOf(10, 10), count: 3 }];
    const slopeRoadCost = 2 * 4_000 + 6_000; // 14_000
    const resSlopeRoad = verifySyncBatch({
      verifiedState: slopeBase,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -slopeRoadCost,
        expenseReported: slopeRoadCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 52,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 5002,
              objectId: 52,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: slopeRoadCost,
              startedAt: t0,
              finishAt: t0 + 5_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    const resCancelSlope = verifySyncBatch({
      verifiedState: resSlopeRoad.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: slopeRoadCost,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [5002], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelSlope.adjustDelta).toBe(0);
    expect(resCancelSlope.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(10, 10), count: 3 },
    ]);

    // 3. 3 格平地路续接已有路 53 端点 (30,30)（同层共享格免路费，2 格新路费 + 2 格新清林费） -> 撤销仅回滚 2 格，保留 1 格已清；重修只追 2 格清林费
    const partialBase = createEmptyVerifiedState();
    partialBase.clearedForestRuns = [{ start: tileIndexOf(30, 30), count: 1 }];
    partialBase.roads = [
      {
        id: 53,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(29, 30), tileIndexOf(30, 30)],
        length: 2,
      },
    ];
    const road3With2Forest = 2 * 4_000 + 2 * perForest;
    const resPartialRoad = verifySyncBatch({
      verifiedState: partialBase,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -road3With2Forest,
        expenseReported: road3With2Forest,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 54,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(30, 30), tileIndexOf(31, 30), tileIndexOf(32, 30)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 5003,
              objectId: 54,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: road3With2Forest,
              startedAt: t0,
              finishAt: t0 + 11_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 2,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resPartialRoad.audit.clipped).toBe(false);
    expect(resPartialRoad.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(30, 30), count: 3 },
    ]);

    const resCancelPartial = verifySyncBatch({
      verifiedState: resPartialRoad.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: road3With2Forest,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [5003], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelPartial.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(30, 30), count: 1 },
    ]);

    // 重修路段 54 且谎报 clearedForestTiles=0 -> 精确只追缴被回滚的 2 格清林费
    const resRebuildPartial = verifySyncBatch({
      verifiedState: resCancelPartial.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 5_000 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: -(2 * 4_000),
        expenseReported: 2 * 4_000,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 54,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(30, 30), tileIndexOf(31, 30), tileIndexOf(32, 30)],
              length: 3,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: t0 + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resRebuildPartial.adjustDelta).toBe(-(2 * perForest));

    // 4. 四车道建在 2 格未清森林上（20_000 + 3_000 = 23_000，工期 30s），超 10s 撤销窗在 +15s 部分退款 11_500 <= 20_000 -> 不回滚 clearedForestSet
    const fourLaneWith2Forest = 2 * 10_000 + 2 * perForest;
    const resFourLane = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -fourLaneWith2Forest,
        expenseReported: fourLaneWith2Forest,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 55,
              grade: 'four_lane',
              elevated: false,
              tiles: [tileIndexOf(40, 40), tileIndexOf(41, 40)],
              length: 2,
            },
          ],
          constructionsUpsert: [
            {
              id: 5004,
              objectId: 55,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: fourLaneWith2Forest,
              startedAt: t0,
              finishAt: t0 + 30_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 2,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    const partialRefund = Math.floor((fourLaneWith2Forest * 15_000) / 30_000);
    const resLateCancelFourLane = verifySyncBatch({
      verifiedState: resFourLane.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 15_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: partialRefund,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [5004], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 15_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resLateCancelFourLane.adjustDelta).toBe(0);
    expect(resLateCancelFourLane.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(40, 40), count: 2 },
    ]);
  });

  it('道路随建清林费池与清林额外工期按 roadId 严格隔离，同时受全局 paidForestCredit 抵扣后上限约束', () => {
    const terrain = createFlatTestTerrain();
    for (let x = 10; x <= 13; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    for (let x = 30; x <= 33; x++) {
      terrain.surface[tileIndexOf(x, 30)] = TERRAIN_SURFACE.FOREST;
    }
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile; // 1_500
    const twoLaneDurMs = BALANCE_CONFIG_V1.time.constructionSec.twoLaneRoad * 1_000; // 5_000
    const forestPerTileMs = BALANCE_CONFIG_V1.time.constructionSec.clearForestPerTile * 1_000; // 3_000
    const t0 = BASE_TIME + 1_000;

    // 同批修无森林路 601（2 格平地）与 4 格森林路 602：
    // 企图把 602 的 4 格清林费（6_000）与 12s 工期挪用到无森林路 601 上
    const resIsolated = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(6 * twoLane + 4 * perForest),
        expenseReported: 6 * twoLane + 4 * perForest,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 601,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(20, 20), tileIndexOf(21, 20)],
              length: 2,
            },
            {
              id: 602,
              grade: 'two_lane',
              elevated: false,
              tiles: [
                tileIndexOf(10, 10),
                tileIndexOf(11, 10),
                tileIndexOf(12, 10),
                tileIndexOf(13, 10),
              ],
              length: 4,
            },
          ],
          constructionsUpsert: [
            {
              id: 6101,
              objectId: 601,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 2 * twoLane + 4 * perForest,
              startedAt: t0,
              finishAt: t0 + twoLaneDurMs + 4 * forestPerTileMs,
              undoUntil: t0 + 10_000,
            },
            {
              id: 6102,
              objectId: 602,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 4 * twoLane + 4 * perForest,
              startedAt: t0,
              finishAt: t0 + twoLaneDurMs + 4 * forestPerTileMs,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 4,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(resIsolated.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resIsolated.audit.reasons).toContain('FINISH_AT_CLAMPED');
    const c6101 = resIsolated.nextVerifiedState.constructions.find((c) => c.id === 6101);
    const c6102 = resIsolated.nextVerifiedState.constructions.find((c) => c.id === 6102);
    expect(c6101?.paid).toBe(2 * twoLane);
    expect(c6101?.finishAt).toBe(t0 + twoLaneDurMs);
    expect(c6102?.paid).toBe(4 * twoLane + 4 * perForest);
    expect(c6102?.finishAt).toBe(t0 + twoLaneDurMs + 4 * forestPerTileMs);

    // 历史 paidForestCredit=2 抵扣后，4 格森林路 603 实际只需付 2 格清林费，paid 受全局池双重约束
    const stateWithCredit = createEmptyVerifiedState();
    stateWithCredit.paidForestCredit = 2;
    const resCreditCapped = verifySyncBatch({
      verifiedState: stateWithCredit,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(4 * twoLane + 2 * perForest),
        expenseReported: 4 * twoLane + 2 * perForest,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 603,
              grade: 'two_lane',
              elevated: false,
              tiles: [
                tileIndexOf(30, 30),
                tileIndexOf(31, 30),
                tileIndexOf(32, 30),
                tileIndexOf(33, 30),
              ],
              length: 4,
            },
          ],
          constructionsUpsert: [
            {
              id: 6103,
              objectId: 603,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 4 * twoLane + 4 * perForest,
              startedAt: t0,
              finishAt: t0 + twoLaneDurMs + 4 * forestPerTileMs,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 2,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCreditCapped.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resCreditCapped.nextVerifiedState.constructions.find((c) => c.id === 6103)?.paid).toBe(
      4 * twoLane + 2 * perForest,
    );
  });

  it('更新既有道路 upgrade 工程时伪装 kind=build 仍加载 occupancy，无法缩短跨线桥升级工期', () => {
    const terrain = createFlatTestTerrain();
    const t0 = BASE_TIME + 1_000;
    const baseState = createEmptyVerifiedState();
    // 已有地面高速 701 (8..12, 10) 与跨过它的两车道 702 (10, 9..11)
    baseState.roads = [
      {
        id: 701,
        grade: 'highway',
        elevated: false,
        tiles: [
          tileIndexOf(8, 10),
          tileIndexOf(9, 10),
          tileIndexOf(10, 10),
          tileIndexOf(11, 10),
          tileIndexOf(12, 10),
        ],
        length: 5,
      },
      {
        id: 702,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(10, 9), tileIndexOf(10, 10), tileIndexOf(10, 11)],
        length: 3,
      },
    ];

    // 跨线桥格 (10,10) 升四车道：full=10_000+25_000+10_000=45_000，delta=6_000+21_000+6_000=33_000
    // 权威工期 = ceil(30 * 33_000 / 45_000) = 22s（无 occupancy 退化平地则仅 18s）
    const upgradeDelta = 33_000;
    const resStart = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -upgradeDelta,
        expenseReported: upgradeDelta,
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 7101,
              objectId: 702,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: upgradeDelta,
              startedAt: t0,
              finishAt: t0 + 22_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resStart.audit.clipped).toBe(false);
    expect(resStart.nextVerifiedState.constructions.find((c) => c.id === 7101)?.finishAt).toBe(
      t0 + 22_000,
    );

    // 下一批不传 roadsUpsert，仅更新 7101 并伪装 kind='build' 试图把 finishAt 压短为 18s
    const resSpoof = verifySyncBatch({
      verifiedState: resStart.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 + 5_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: {
          ...emptyChanges(),
          constructionsUpsert: [
            {
              id: 7101,
              objectId: 702,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: upgradeDelta,
              startedAt: t0,
              finishAt: t0 + 18_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0 + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSpoof.audit.reasons).toContain('FINISH_AT_CLAMPED');
    expect(resSpoof.nextVerifiedState.constructions.find((c) => c.id === 7101)?.finishAt).toBe(
      t0 + 22_000,
    );
  });

  it('撤销跨线桥建路计入 overpass 溢价不误删已清森林，且回滚格严格排除既有道路与设施占地', () => {
    const terrain = createFlatTestTerrain();
    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile; // 1_500
    const t0 = BASE_TIME + 1_000;

    // 场景 A：跨地面高速的 3 格四车道建在历史已清森林上（45_000 纯路费、0 清林费）
    for (let y = 9; y <= 11; y++) {
      terrain.surface[tileIndexOf(10, y)] = TERRAIN_SURFACE.FOREST;
    }
    const stateOverpass = createEmptyVerifiedState();
    stateOverpass.clearedForestRuns = [
      { start: tileIndexOf(10, 9), count: 1 },
      { start: tileIndexOf(10, 10), count: 1 },
      { start: tileIndexOf(10, 11), count: 1 },
    ];
    stateOverpass.roads = [
      {
        id: 801,
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(9, 10), tileIndexOf(10, 10), tileIndexOf(11, 10)],
        length: 3,
      },
    ];
    const overpassCost = 10_000 + 25_000 + 10_000;
    const resBuildOverpass = verifySyncBatch({
      verifiedState: stateOverpass,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -overpassCost,
        expenseReported: overpassCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 802,
              grade: 'four_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 9), tileIndexOf(10, 10), tileIndexOf(10, 11)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 8102,
              objectId: 802,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: overpassCost,
              startedAt: t0,
              finishAt: t0 + 30_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBuildOverpass.audit.clipped).toBe(false);

    const resCancelOverpass = verifySyncBatch({
      verifiedState: resBuildOverpass.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 7, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: overpassCost,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [8102], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCancelOverpass.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(10, 9), count: 1 },
      { start: tileIndexOf(10, 10), count: 1 },
      { start: tileIndexOf(10, 11), count: 1 },
    ]);

    // 场景 B：即使 candidates.length <= maxRollback，仍严格排除已被既有道路或设施占用的格
    for (let x = 30; x <= 32; x++) {
      terrain.surface[tileIndexOf(x, 30)] = TERRAIN_SURFACE.FOREST;
    }
    const road3ForestCost = 3 * 4_000 + 3 * perForest;
    const resBuild3Forest = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -road3ForestCost,
        expenseReported: road3ForestCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 804,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(30, 30), tileIndexOf(31, 30), tileIndexOf(32, 30)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 8104,
              objectId: 804,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: road3ForestCost,
              startedAt: t0,
              finishAt: t0 + 14_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 3,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBuild3Forest.audit.clipped).toBe(false);

    // 在撤销 8104 前，(30,30) 落了设施 820，(31,30) 落了相交道路 805；此时候选 3 格 <= maxRollback(3)
    const stateWithOccupied: VerifiedCityState = {
      ...resBuild3Forest.nextVerifiedState,
      objects: [
        makeFacility({
          id: 820,
          kind: 'public_service',
          subtype: 'policeStation',
          anchorX: 30,
          anchorY: 30,
          width: 1,
          depth: 1,
          status: 'active',
          startedAt: t0,
          finishAt: t0,
        }),
      ],
      roads: [
        ...resBuild3Forest.nextVerifiedState.roads,
        {
          id: 805,
          grade: 'two_lane',
          elevated: false,
          tiles: [tileIndexOf(31, 29), tileIndexOf(31, 30), tileIndexOf(31, 31)],
          length: 3,
        },
      ],
    };
    const resCancelOccupied = verifySyncBatch({
      verifiedState: stateWithOccupied,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: road3ForestCost,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [8104], clientCancelledBorderConstructionIds: [] },
        },
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    // 仅独占格 (32, 30) 被回滚；设施占用的 (30, 30) 与既有道路占用的 (31, 30) 均保持已清林状态
    expect(resCancelOccupied.nextVerifiedState.clearedForestRuns).toEqual([
      { start: tileIndexOf(30, 30), count: 2 },
    ]);
  });

  it('独立清林工程碰撞设施或道路 objectId 时不得拉长工期至 120s 或叠加道路清林工期', () => {
    const terrain = createFlatTestTerrain();
    terrain.surface[tileIndexOf(5, 5)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(6, 5)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(10, 10)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(11, 10)] = TERRAIN_SURFACE.FOREST;

    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile; // 1_500
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    const t0 = BASE_TIME + 1_000;

    const baseState = createEmptyVerifiedState();
    baseState.objects = [
      makeFacility({
        id: 901,
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 50,
        anchorY: 50,
        width: 2,
        depth: 2,
        status: 'constructing',
        startedAt: t0 - 1_000,
        finishAt: t0 + 29_000,
      }),
    ];

    // 同批：新建踩 2 格森林的道路 902 + 2 格独立清林（上报 clearedForestTiles=4，其中 2 格给道路、2 格给独立清林）
    // 独立清林工程 9101 故意碰撞设施 objectId=901 谎报 120s；9102 故意碰撞道路 objectId=902 谎报 9s
    const totalCost = 2 * twoLane + 4 * perForest;
    const res = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -totalCost,
        expenseReported: totalCost,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 902,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
              length: 2,
            },
          ],
          constructionsUpsert: [
            {
              id: 9101,
              objectId: 901,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: perForest,
              startedAt: t0,
              finishAt: t0 + 120_000,
              undoUntil: t0 + 10_000,
            },
            {
              id: 9102,
              objectId: 902,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: perForest,
              startedAt: t0,
              finishAt: t0 + 9_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 4,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });

    expect(res.audit.reasons).toContain('FINISH_AT_CLAMPED');
    expect(res.nextVerifiedState.constructions.find((c) => c.id === 9101)?.finishAt).toBe(
      t0 + 3_000,
    );
    expect(res.nextVerifiedState.constructions.find((c) => c.id === 9102)?.finishAt).toBe(
      t0 + 3_000,
    );
  });

  it('混合升级+新建、同级续画覆盖与混合降级+延伸经 10 秒撤销同步全程 adjustDelta === 0，且服务端纵深防御兜底历史混合段', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const runScenario = (
      baseGrade: 'two_lane' | 'four_lane',
      overlayGrade: 'two_lane' | 'four_lane',
    ) => {
      const sim = createCitySimState({ level: 4, money: 500_000 });
      let verified = createEmptyVerifiedState();
      let serverMoney = 500_000;
      let lastSyncAt = BASE_TIME;
      let syncSeq = 0;

      const applyDeltaToServer = (
        delta: {
          moneyDelta: number;
          expenseReported: number;
          roadsUpsert: SyncRoadSegment[];
          roadsRemove: number[];
          objectsUpsert: SyncFacilityObject[];
          objectsRemove: number[];
          buildingsUpsert: SyncBuilding[];
          buildingsRemove: number[];
          constructionsUpsert: SyncConstruction[];
          cancelledConstructionIds: number[];
          clearedForestTiles: number;
        },
        nowMs: number,
        expectedMaint = 0,
      ) => {
        const res = verifySyncBatch({
          verifiedState: verified,
          cityMeta: makeCityMeta({ level: 4, money: serverMoney, lastSyncAt }),
          request: makeSyncRequest({
            syncSeq,
            moneyDelta: delta.moneyDelta - expectedMaint,
            expenseReported: delta.expenseReported + expectedMaint,
            changes: {
              ...emptyChanges(),
              roadsUpsert: delta.roadsUpsert,
              roadsRemove: delta.roadsRemove,
              objectsUpsert: delta.objectsUpsert,
              objectsRemove: delta.objectsRemove,
              buildingsUpsert: delta.buildingsUpsert,
              buildingsRemove: delta.buildingsRemove,
              constructionsUpsert: delta.constructionsUpsert,
              constructionsCancel: {
                cancelledIds: delta.cancelledConstructionIds,
                clientCancelledBorderConstructionIds: [],
              },
              clearedForestTiles: delta.clearedForestTiles,
            },
          }),
          serverNow: nowMs,
          newlyAppliedCredits: [],
          terrain,
        });
        verified = res.nextVerifiedState;
        serverMoney = res.nextMoney;
        lastSyncAt = nowMs;
        syncSeq += 1;
        return res;
      };

      // 先建旧路段 [10..13] 并完工
      const tBase = BASE_TIME + 1_000;
      const cBase = commitRoadPlan(
        sim,
        terrain,
        previewRoadPlan(sim, terrain, {
          grade: baseGrade,
          waypoints: [
            { x: 10, y: 10 },
            { x: 13, y: 10 },
          ],
        }),
        tBase,
      );
      expect(cBase.ok).toBe(true);
      if (!cBase.ok) return;
      const rBase = applyDeltaToServer(cBase.syncDelta, tBase);
      expect(rBase.adjustDelta).toBe(0);
      expect(rBase.audit.clipped).toBe(false);

      const tDone = tBase + 40_000;
      scheduler.tick(sim, tDone);
      const tMix = tDone + 1_000;
      lastSyncAt = tMix;
      const moneyBeforeMix = sim.money;

      // Batch 1：在 [12..15] 混合重叠+延伸并同步
      const cMix = commitRoadPlan(
        sim,
        terrain,
        previewRoadPlan(sim, terrain, {
          grade: overlayGrade,
          waypoints: [
            { x: 12, y: 10 },
            { x: 15, y: 10 },
          ],
        }),
        tMix,
      );
      expect(cMix.ok).toBe(true);
      if (!cMix.ok) return;
      const rMix = applyDeltaToServer(cMix.syncDelta, tMix);
      expect(rMix.adjustDelta).toBe(0);
      expect(rMix.audit.clipped).toBe(false);

      // Batch 2：2 秒后撤销并同步（扣除 2 秒既有路段在线维护费），验证 adjustDelta === 0、原路段完整恢复、资金守恒
      const tUndo = tMix + 2_000;
      const uMix = undoLastAction(sim, cMix.undoRecord, tUndo);
      expect(uMix.ok).toBe(true);
      if (!uMix.ok) return;
      const baseDailyMaint =
        baseGrade === 'two_lane'
          ? BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance
          : BALANCE_CONFIG_V1.money.transportInfra.fourLaneRoad.dailyMaintenance;
      const undoWindowMaint = Math.floor(
        (Math.floor((4 * baseDailyMaint) / 24) *
          Math.floor(2_000 / BALANCE_CONFIG_V1.time.calendar.secPerGameHour)) /
          1_000,
      );
      const rUndo = applyDeltaToServer(uMix.syncDelta, tUndo, undoWindowMaint);
      expect(rUndo.adjustDelta).toBe(0);
      expect(rUndo.audit.clipped).toBe(false);
      expect(sim.money).toBe(moneyBeforeMix);
      expect(serverMoney).toBe(moneyBeforeMix - undoWindowMaint);
      expect(verified.roads).toHaveLength(1);
      expect(verified.roads[0]).toMatchObject({
        grade: baseGrade,
        tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10), tileIndexOf(13, 10)],
      });
    };

    runScenario('two_lane', 'four_lane');
    runScenario('two_lane', 'two_lane');
    runScenario('four_lane', 'two_lane');

    // 纵深防御：历史旧客户端单段混合 build 道路（roadOnlyCostFloor=40,000, paid=32,000）撤销恢复旧两车道 [10..13]
    const legacyState = createEmptyVerifiedState();
    legacyState.roads = [
      {
        id: 2,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
        length: 2,
      },
      {
        id: 3,
        grade: 'four_lane',
        elevated: false,
        tiles: [tileIndexOf(12, 10), tileIndexOf(13, 10), tileIndexOf(14, 10), tileIndexOf(15, 10)],
        length: 4,
      },
    ];
    legacyState.constructions = [
      {
        id: 103,
        objectId: 3,
        kind: 'build',
        fromLevel: 0,
        toLevel: 2,
        paid: 32_000,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 30_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];
    const resLegacyUndo = verifySyncBatch({
      verifiedState: legacyState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: BASE_TIME }),
      request: makeSyncRequest({
        moneyDelta: 32_000,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [103], clientCancelledBorderConstructionIds: [] },
          roadsRemove: [2, 3],
          roadsUpsert: [
            {
              id: 1,
              grade: 'two_lane',
              elevated: false,
              tiles: [
                tileIndexOf(10, 10),
                tileIndexOf(11, 10),
                tileIndexOf(12, 10),
                tileIndexOf(13, 10),
              ],
              length: 4,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 2_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resLegacyUndo.adjustDelta).toBe(0);
    expect(resLegacyUndo.audit.clipped).toBe(false);

    // 防绕过按比例惩罚：纯新建 4 格四车道（paid===roadOnlyCostFloor=40,000）15s 取消退 20,000，同批重修 4 格四车道不得获得免费抵扣
    const pureState = createEmptyVerifiedState();
    pureState.roads = [
      {
        id: 50,
        grade: 'four_lane',
        elevated: false,
        tiles: [tileIndexOf(20, 20), tileIndexOf(21, 20), tileIndexOf(22, 20), tileIndexOf(23, 20)],
        length: 4,
      },
    ];
    pureState.constructions = [
      {
        id: 150,
        objectId: 50,
        kind: 'build',
        fromLevel: 0,
        toLevel: 2,
        paid: 40_000,
        startedAt: BASE_TIME,
        finishAt: BASE_TIME + 30_000,
        undoUntil: BASE_TIME + 10_000,
      },
    ];
    const resNoBypass = verifySyncBatch({
      verifiedState: pureState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: BASE_TIME }),
      request: makeSyncRequest({
        moneyDelta: 0, // 企图抵消重修 40,000 与退 20,000 的差额 -20,000
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [150], clientCancelledBorderConstructionIds: [] },
          roadsUpsert: [
            {
              id: 51,
              grade: 'four_lane',
              elevated: false,
              tiles: [
                tileIndexOf(20, 20),
                tileIndexOf(21, 20),
                tileIndexOf(22, 20),
                tileIndexOf(23, 20),
              ],
              length: 4,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 15_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resNoBypass.adjustDelta).toBeLessThanOrEqual(-20_000);
  });

  it('存在历史 paidForestCredit=4 时在另一片森林修路不误触 CONSTRUCTION_PAID_CLAMPED，四类森林场景全通过', () => {
    const terrain = createFlatTestTerrain();
    for (let x = 5; x <= 8; x++) terrain.surface[tileIndexOf(x, 5)] = TERRAIN_SURFACE.FOREST;
    for (let x = 30; x <= 33; x++) terrain.surface[tileIndexOf(x, 30)] = TERRAIN_SURFACE.FOREST;
    for (let x = 40; x <= 41; x++) terrain.surface[tileIndexOf(x, 40)] = TERRAIN_SURFACE.FOREST;
    for (let y = 50; y < 70; y++) {
      for (let x = 50; x < 80; x++) terrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.FOREST;
    }

    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile; // 1_500
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    const t0 = BASE_TIME + 1_000;

    // Batch 1：森林 A 独立清林 4 格 -> paidForestCredit = 4
    const resClearA = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: BASE_TIME }),
      request: makeSyncRequest({
        moneyDelta: -(4 * perForest),
        expenseReported: 4 * perForest,
        changes: {
          ...emptyChanges(),
          clearedForestTiles: 4,
          constructionsUpsert: [
            {
              id: 8001,
              objectId: 8000,
              kind: 'build',
              fromLevel: 0,
              toLevel: 0,
              paid: 4 * perForest,
              startedAt: t0,
              finishAt: t0 + 12_000,
              undoUntil: t0 + 10_000,
            },
          ],
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resClearA.adjustDelta).toBe(0);
    expect(resClearA.audit.clipped).toBe(false);
    expect(resClearA.nextVerifiedState.paidForestCredit).toBe(4);

    // Batch 2（场景 ①）：森林 B 修 4 格两车道并付 4 格路费 + 4 格清林费
    const t1 = t0 + 20_000;
    const roadBTotal = 4 * twoLane + 4 * perForest;
    const resBuildB = verifySyncBatch({
      verifiedState: resClearA.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -roadBTotal,
        expenseReported: roadBTotal,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 8010,
              grade: 'two_lane',
              elevated: false,
              tiles: [
                tileIndexOf(30, 30),
                tileIndexOf(31, 30),
                tileIndexOf(32, 30),
                tileIndexOf(33, 30),
              ],
              length: 4,
            },
          ],
          constructionsUpsert: [
            {
              id: 8011,
              objectId: 8010,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: roadBTotal,
              startedAt: t1,
              finishAt: t1 + 17_000,
              undoUntil: t1 + 10_000,
            },
          ],
          clearedForestTiles: 4,
        },
      }),
      serverNow: t1,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resBuildB.audit.reasons).not.toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resBuildB.audit.clipped).toBe(false);
    expect(resBuildB.adjustDelta).toBe(0);
    expect(resBuildB.nextVerifiedState.paidForestCredit).toBe(4);
    expect(resBuildB.nextVerifiedState.constructions.find((c) => c.id === 8011)?.paid).toBe(
      roadBTotal,
    );

    // Batch 3：10 秒内撤销森林 B 建路 -> 全额退、paidForestCredit 仍为 4、adjustDelta === 0
    const t2 = t1 + 3_000;
    const resUndoB = verifySyncBatch({
      verifiedState: resBuildB.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t1 }),
      request: makeSyncRequest({
        syncSeq: 2,
        moneyDelta: roadBTotal,
        expenseReported: 0,
        changes: {
          ...emptyChanges(),
          constructionsCancel: { cancelledIds: [8011], clientCancelledBorderConstructionIds: [] },
          roadsRemove: [8010],
        },
      }),
      serverNow: t2,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUndoB.adjustDelta).toBe(0);
    expect(resUndoB.audit.clipped).toBe(false);
    expect(resUndoB.nextVerifiedState.paidForestCredit).toBe(4);
    expect(resUndoB.nextVerifiedState.clearedForestRuns).toEqual([]);

    // 场景 ②：有额度 4（森林 A）+ 在已清森林 A 修 4 格路报 clearedForestTiles=0 -> 消费 4 额度、0 扣费、adjustDelta === 0
    const resUseCreditA = verifySyncBatch({
      verifiedState: resClearA.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -(4 * twoLane),
        expenseReported: 4 * twoLane,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 8020,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(5, 5), tileIndexOf(6, 5), tileIndexOf(7, 5), tileIndexOf(8, 5)],
              length: 4,
            },
          ],
          constructionsUpsert: [
            {
              id: 8021,
              objectId: 8020,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 4 * twoLane,
              startedAt: t1,
              finishAt: t1 + 5_000,
              undoUntil: t1 + 10_000,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: t1,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUseCreditA.adjustDelta).toBe(0);
    expect(resUseCreditA.nextVerifiedState.paidForestCredit).toBe(0);

    // 场景 ③：无额度 + 森林 B 修 4 格路逃费报 0 -> 全额追缴 4 格清林费
    const resCheatZero = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(4 * twoLane),
        expenseReported: 4 * twoLane,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 8030,
              grade: 'two_lane',
              elevated: false,
              tiles: [
                tileIndexOf(30, 30),
                tileIndexOf(31, 30),
                tileIndexOf(32, 30),
                tileIndexOf(33, 30),
              ],
              length: 4,
            },
          ],
          clearedForestTiles: 0,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resCheatZero.adjustDelta).toBe(-(4 * perForest));

    // 场景 ④：2 格林路谎报 500 格清林 -> 道路工单仅允许领 2 格清林费，498 格严格隔离进独立清林池
    const resSplitPool = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -(2 * twoLane + 500 * perForest),
        expenseReported: 2 * twoLane + 500 * perForest,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 8040,
              grade: 'two_lane',
              elevated: false,
              tiles: [tileIndexOf(40, 40), tileIndexOf(41, 40)],
              length: 2,
            },
          ],
          constructionsUpsert: [
            {
              id: 8041,
              objectId: 8040,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 2 * twoLane + 100 * perForest,
              startedAt: t0,
              finishAt: t0 + 11_000,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 500,
        },
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSplitPool.audit.reasons).toContain('CONSTRUCTION_PAID_CLAMPED');
    expect(resSplitPool.nextVerifiedState.constructions.find((c) => c.id === 8041)?.paid).toBe(
      2 * twoLane + 2 * perForest,
    );
    expect(resSplitPool.nextVerifiedState.paidForestCredit).toBe(498);
  });

  it('4 格森林建四车道 -> 10 秒内 D8 cancelConstruction -> 同址重修同步全程对称且 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    for (let x = 10; x <= 13; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    const sim = createCitySimState({ level: 4, money: 500_000 });
    let verified = createEmptyVerifiedState();
    let serverMoney = 500_000;
    let lastSyncAt = BASE_TIME;
    let syncSeq = 0;

    const pushToServer = (delta: SimSyncDelta, nowMs: number) => {
      const res = verifySyncBatch({
        verifiedState: verified,
        cityMeta: makeCityMeta({ level: 4, money: serverMoney, lastSyncAt }),
        request: makeSyncRequest({
          syncSeq,
          moneyDelta: delta.moneyDelta,
          expenseReported: delta.expenseReported,
          changes: {
            ...emptyChanges(),
            roadsUpsert: delta.roadsUpsert,
            roadsRemove: delta.roadsRemove,
            objectsUpsert: delta.objectsUpsert,
            objectsRemove: delta.objectsRemove,
            buildingsUpsert: delta.buildingsUpsert,
            buildingsRemove: delta.buildingsRemove,
            constructionsUpsert: delta.constructionsUpsert,
            constructionsCancel: {
              cancelledIds: delta.cancelledConstructionIds,
              clientCancelledBorderConstructionIds: [],
            },
            clearedForestTiles: delta.clearedForestTiles,
          },
        }),
        serverNow: nowMs,
        newlyAppliedCredits: [],
        terrain,
      });
      verified = res.nextVerifiedState;
      serverMoney = res.nextMoney;
      lastSyncAt = nowMs;
      syncSeq += 1;
      return res;
    };

    // Batch 1：4 格森林建四车道（46,000）
    const t1 = BASE_TIME + 1_000;
    const c1 = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'four_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 13, y: 10 },
        ],
      }),
      t1,
    );
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const r1 = pushToServer(c1.syncDelta, t1);
    expect(r1.adjustDelta).toBe(0);
    expect(r1.audit.clipped).toBe(false);

    // Batch 2：10 秒内通过 D8 cancelConstruction 取消 -> 客户端与服务端对称回滚 4 格森林
    const t2 = t1 + 4_000;
    const cancelRes = cancelConstruction(sim, c1.createdConstructionIds[0] ?? 0, t2);
    expect(cancelRes.ok).toBe(true);
    if (!cancelRes.ok) return;
    const r2 = pushToServer(cancelRes.syncDelta, t2);
    expect(r2.adjustDelta).toBe(0);
    expect(r2.audit.clipped).toBe(false);
    expect(sim.clearedForestTiles).toBe(0);
    expect(verified.clearedForestRuns).toEqual([]);

    // Batch 3：同址重修四车道 -> 客户端正常收取 4 格清林费并同步，服务端 adjustDelta === 0
    const t3 = t2 + 2_000;
    const replan = previewRoadPlan(sim, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 13, y: 10 },
      ],
    });
    expect(replan.clearedForestTiles).toHaveLength(4);
    expect(replan.totalCost).toBe(46_000);
    const c3 = commitRoadPlan(sim, terrain, replan, t3);
    expect(c3.ok).toBe(true);
    if (!c3.ok) return;
    const r3 = pushToServer(c3.syncDelta, t3);
    expect(r3.adjustDelta).toBe(0);
    expect(r3.audit.clipped).toBe(false);
    expect(sim.money).toBe(454_000);
    expect(serverMoney).toBe(454_000);
  });

  function createSimSyncServerHarness(params: {
    level: number;
    initialMoney: number;
    terrain: SimTerrainView;
  }) {
    let verified = createEmptyVerifiedState();
    let serverMoney = params.initialMoney;
    let syncSeq = 0;

    return {
      push(delta: SimSyncDelta, nowMs: number) {
        const res = verifySyncBatch({
          verifiedState: verified,
          cityMeta: makeCityMeta({ level: params.level, money: serverMoney, lastSyncAt: nowMs }),
          request: makeSyncRequest({
            syncSeq,
            moneyDelta: delta.moneyDelta,
            expenseReported: delta.expenseReported,
            changes: {
              ...emptyChanges(),
              roadsUpsert: delta.roadsUpsert,
              roadsRemove: delta.roadsRemove,
              objectsUpsert: delta.objectsUpsert,
              objectsRemove: delta.objectsRemove,
              buildingsUpsert: delta.buildingsUpsert,
              buildingsRemove: delta.buildingsRemove,
              constructionsUpsert: delta.constructionsUpsert,
              constructionsCancel: {
                cancelledIds: delta.cancelledConstructionIds,
                clientCancelledBorderConstructionIds: [],
              },
              clearedForestTiles: delta.clearedForestTiles,
            },
          }),
          serverNow: nowMs,
          newlyAppliedCredits: [],
          terrain: params.terrain,
        });
        verified = res.nextVerifiedState;
        serverMoney = res.nextMoney;
        syncSeq += 1;
        return res;
      },
      getState: () => ({ verified, serverMoney }),
    };
  }

  it('两车道十字路口、丁字路口、端点单格续画与四车道跨两车道十字路口建+10秒撤全程 adjustDelta === 0 且森林零错回滚', () => {
    const terrain = createFlatTestTerrain();
    // 在十字路口非重叠格放森林以验证撤销时森林零错回滚
    terrain.surface[tileIndexOf(12, 8)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(12, 9)] = TERRAIN_SURFACE.FOREST;

    const sim = createCitySimState({ level: 4, money: 2_000_000 });
    const harness = createSimSyncServerHarness({ level: 4, initialMoney: 2_000_000, terrain });

    // 先建主干两车道 (10,10)..(14,10) 并同步
    let now = BASE_TIME + 1_000;
    const baseCommit = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'two_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      }),
      now,
    );
    expect(baseCommit.ok).toBe(true);
    if (!baseCommit.ok) return;
    const rBase = harness.push(baseCommit.syncDelta, now);
    expect(rBase.adjustDelta).toBe(0);
    expect(rBase.audit.clipped).toBe(false);

    // 完工主干道
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    now += 10_000;
    scheduler.tick(sim, now);

    const cases: readonly {
      label: string;
      grade: 'two_lane' | 'four_lane';
      waypoints: readonly { x: number; y: number }[];
      expectedRoadCost: number;
    }[] = [
      {
        label: '两车道十字路口（含 2 格森林）',
        grade: 'two_lane',
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
        expectedRoadCost: 4 * 4_000,
      },
      {
        label: '两车道丁字路口',
        grade: 'two_lane',
        waypoints: [
          { x: 11, y: 10 },
          { x: 11, y: 13 },
        ],
        expectedRoadCost: 3 * 4_000,
      },
      {
        label: '两车道端点单格续画',
        grade: 'two_lane',
        waypoints: [
          { x: 14, y: 10 },
          { x: 17, y: 10 },
        ],
        expectedRoadCost: 3 * 4_000,
      },
      {
        label: '四车道跨两车道十字路口（补差价 6,000）',
        grade: 'four_lane',
        waypoints: [
          { x: 13, y: 8 },
          { x: 13, y: 12 },
        ],
        expectedRoadCost: 4 * 10_000 + 6_000,
      },
    ];

    for (const tc of cases) {
      now += 2_000;
      const moneyBefore = sim.money;
      const plan = previewRoadPlan(sim, terrain, { grade: tc.grade, waypoints: tc.waypoints });
      expect(plan.roadCost, tc.label).toBe(tc.expectedRoadCost);
      const built = commitRoadPlan(sim, terrain, plan, now);
      expect(built.ok, tc.label).toBe(true);
      if (!built.ok) return;
      const rBuild = harness.push(built.syncDelta, now);
      expect(rBuild.adjustDelta, `${tc.label}-build`).toBe(0);
      expect(rBuild.audit.clipped, `${tc.label}-build-clipped`).toBe(false);
      expect(harness.getState().serverMoney, `${tc.label}-build-money`).toBe(sim.money);

      now += 3_000;
      const undone = undoLastAction(sim, built.undoRecord, now);
      expect(undone.ok, tc.label).toBe(true);
      if (!undone.ok) return;
      const rUndo = harness.push(undone.syncDelta, now);
      expect(rUndo.adjustDelta, `${tc.label}-undo`).toBe(0);
      expect(rUndo.audit.clipped, `${tc.label}-undo-clipped`).toBe(false);
      expect(sim.money, `${tc.label}-undo-sim-money`).toBe(moneyBefore);
      expect(harness.getState().serverMoney, `${tc.label}-undo-server-money`).toBe(moneyBefore);
      expect(harness.getState().verified.clearedForestRuns, `${tc.label}-undo-forest`).toEqual([]);
    }
  });

  it('10 格独立清森林刷子第 12 秒 D8 按比例取消（退 9,000）客户端保留 4 格与服务端 paidForestCredit=4 严格对称，随后建路 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    for (let x = 10; x < 20; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    const sim = createCitySimState({ level: 4, money: 500_000 });
    const harness = createSimSyncServerHarness({ level: 4, initialMoney: 500_000, terrain });

    // Batch 1：独立清 10 格森林（15,000，工期 30s）
    const t1 = BASE_TIME + 1_000;
    const brush = previewClearForest(sim, terrain, { x0: 10, y0: 10, x1: 19, y1: 10 });
    const c1 = commitClearForest(sim, terrain, brush, t1);
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const r1 = harness.push(c1.syncDelta, t1);
    expect(r1.adjustDelta).toBe(0);
    expect(harness.getState().verified.paidForestCredit).toBe(10);

    // Batch 2：第 12 秒（剩 18/30 -> 退 9,000）D8 按比例取消 -> 两端对称保留 4 格已清额度
    const t2 = t1 + 12_000;
    const cancelRes = cancelConstruction(sim, c1.createdConstructionIds[0] ?? 0, t2);
    expect(cancelRes).toMatchObject({ ok: true, fullRefund: false, refunded: 9_000 });
    if (!cancelRes.ok) return;
    const r2 = harness.push(cancelRes.syncDelta, t2);
    expect(r2.adjustDelta).toBe(0);
    expect(r2.audit.clipped).toBe(false);
    expect(sim.clearedForestTiles).toBe(4);
    expect(harness.getState().verified.paidForestCredit).toBe(4);
    expect(harness.getState().serverMoney).toBe(sim.money);

    // Batch 3：在这 10 格上修两车道 -> 客户端只付剩余 6 格清林费，服务端扣减 4 格 credit 后精确对齐 adjustDelta === 0
    const t3 = t2 + 2_000;
    const roadPlan = previewRoadPlan(sim, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 19, y: 10 },
      ],
    });
    expect(roadPlan.clearedForestTiles).toHaveLength(6);
    const c3 = commitRoadPlan(sim, terrain, roadPlan, t3);
    expect(c3.ok).toBe(true);
    if (!c3.ok) return;
    const r3 = harness.push(c3.syncDelta, t3);
    expect(r3.adjustDelta).toBe(0);
    expect(r3.audit.clipped).toBe(false);
    expect(harness.getState().verified.paidForestCredit).toBe(0);
    expect(harness.getState().serverMoney).toBe(sim.money);
  });

  it('森林上自动匝道与自动立交将设施占地清林费纳入工单 paid，建+10秒撤销全程 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    // 在大范围铺森林，覆盖自动匝道与自动立交占地
    for (let y = 18; y <= 45; y++) {
      for (let x = 18; x <= 45; x++) {
        terrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.FOREST;
      }
    }
    const sim = createCitySimState({ level: 8, money: 50_000_000 });
    const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });

    // 先建南北向地面高速 x=24, y=15..45 并完工
    let now = BASE_TIME + 1_000;
    const hw1 = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 24, y: 15 },
          { x: 24, y: 45 },
        ],
      }),
      now,
    );
    expect(hw1.ok).toBe(true);
    if (!hw1.ok) return;
    expect(harness.push(hw1.syncDelta, now).adjustDelta).toBe(0);
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    now += 600_000;
    scheduler.tick(sim, now);

    // 1) 普通路靠近高速生成自动匝道（匝道占地覆盖未清森林）-> 建 + 10 秒撤销同步 adjustDelta === 0
    now += 1_000;
    const moneyBeforeRamp = sim.money;
    const rampPlan = previewRoadPlan(sim, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 28, y: 24 },
        { x: 25, y: 24 },
      ],
    });
    expect(rampPlan.ramps.some((r) => r.status === 'valid')).toBe(true);
    const rampCommit = commitRoadPlan(sim, terrain, rampPlan, now);
    expect(rampCommit.ok).toBe(true);
    if (!rampCommit.ok) return;
    const sumRampPaid = rampCommit.syncDelta.constructionsUpsert.reduce(
      (acc, c) => acc + c.paid,
      0,
    );
    expect(sumRampPaid).toBe(rampPlan.totalCost);
    const rRampBuild = harness.push(rampCommit.syncDelta, now);
    expect(rRampBuild.adjustDelta).toBe(0);
    expect(rRampBuild.audit.clipped).toBe(false);

    now += 3_000;
    const rampUndo = undoLastAction(sim, rampCommit.undoRecord, now);
    expect(rampUndo.ok).toBe(true);
    if (!rampUndo.ok) return;
    const rRampUndo = harness.push(rampUndo.syncDelta, now);
    expect(rRampUndo.adjustDelta).toBe(0);
    expect(rRampUndo.audit.clipped).toBe(false);
    expect(sim.money).toBe(moneyBeforeRamp);
    expect(harness.getState().serverMoney).toBe(moneyBeforeRamp);

    // 2) 东西向地面高速跨越已有高速生成自动立交（立交 5×5 占地覆盖大量未清森林）-> 建 + 10 秒撤销同步 adjustDelta === 0
    now += 2_000;
    const moneyBeforeIc = sim.money;
    const icPlan = previewRoadPlan(sim, terrain, {
      grade: 'highway',
      elevated: false,
      interchangeTemplate: 'cloverleaf',
      waypoints: [
        { x: 18, y: 34 },
        { x: 30, y: 34 },
      ],
    });
    expect(icPlan.interchanges.some((ic) => ic.status === 'valid')).toBe(true);
    const icCommit = commitRoadPlan(sim, terrain, icPlan, now);
    expect(icCommit.ok).toBe(true);
    if (!icCommit.ok) return;
    const sumIcPaid = icCommit.syncDelta.constructionsUpsert.reduce((acc, c) => acc + c.paid, 0);
    expect(sumIcPaid).toBe(icPlan.totalCost);
    const rIcBuild = harness.push(icCommit.syncDelta, now);
    expect(rIcBuild.adjustDelta).toBe(0);
    expect(rIcBuild.audit.clipped).toBe(false);

    now += 3_000;
    const icUndo = undoLastAction(sim, icCommit.undoRecord, now);
    expect(icUndo.ok).toBe(true);
    if (!icUndo.ok) return;
    const rIcUndo = harness.push(icUndo.syncDelta, now);
    expect(rIcUndo.adjustDelta).toBe(0);
    expect(rIcUndo.audit.clipped).toBe(false);
    expect(sim.money).toBe(moneyBeforeIc);
    expect(harness.getState().serverMoney).toBe(moneyBeforeIc);
  });

  it('跨高程高速端点 90°/45° 拐弯、同高程 90° 续画、单格高速换高程与 L 形拐角对角穿过全链路建/撤/D8 取消 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const runScenario = (params: {
      label: string;
      baseElevated: boolean;
      baseWaypoints: readonly { x: number; y: number }[];
      planElevated: boolean;
      planWaypoints: readonly { x: number; y: number }[];
      expectedRoadCost: number;
      expectedInterchangeCount: number;
    }) => {
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
      let now = BASE_TIME + 1_000;

      const basePlan = previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: params.baseElevated,
        waypoints: params.baseWaypoints,
      });
      const baseCommit = commitRoadPlan(sim, terrain, basePlan, now);
      expect(baseCommit.ok, `${params.label}-base`).toBe(true);
      if (!baseCommit.ok) return;
      const rBase = harness.push(baseCommit.syncDelta, now);
      expect(rBase.adjustDelta, `${params.label}-base-sync`).toBe(0);
      expect(rBase.audit.clipped, `${params.label}-base-clipped`).toBe(false);

      now += 1_000_000;
      scheduler.tick(sim, now);

      // 1) 预览 -> 提交 -> 同步 -> 10 秒撤销 -> 同步
      now += 2_000;
      const moneyBefore = sim.money;
      const plan = previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: params.planElevated,
        waypoints: params.planWaypoints,
      });
      expect(plan.canConfirm, `${params.label}-canConfirm`).toBe(true);
      expect(plan.roadCost, `${params.label}-roadCost`).toBe(params.expectedRoadCost);
      expect(plan.interchanges, `${params.label}-interchanges`).toHaveLength(
        params.expectedInterchangeCount,
      );

      const committed = commitRoadPlan(sim, terrain, plan, now);
      expect(committed.ok, `${params.label}-commit`).toBe(true);
      if (!committed.ok) return;
      const rBuild = harness.push(committed.syncDelta, now);
      expect(rBuild.adjustDelta, `${params.label}-build-adjust`).toBe(0);
      expect(rBuild.audit.clipped, `${params.label}-build-clipped`).toBe(false);
      expect(harness.getState().serverMoney, `${params.label}-build-money`).toBe(sim.money);

      now += 3_000;
      const undone = undoLastAction(sim, committed.undoRecord, now);
      expect(undone.ok, `${params.label}-undo`).toBe(true);
      if (!undone.ok) return;
      const rUndo = harness.push(undone.syncDelta, now);
      expect(rUndo.adjustDelta, `${params.label}-undo-adjust`).toBe(0);
      expect(rUndo.audit.clipped, `${params.label}-undo-clipped`).toBe(false);
      expect(sim.money, `${params.label}-undo-sim-money`).toBe(moneyBefore);
      expect(harness.getState().serverMoney, `${params.label}-undo-server-money`).toBe(moneyBefore);

      // 2) 再次提交 -> 超 10 秒后逐个 D8 按比例取消 -> 同步
      now += 2_000;
      const plan2 = previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: params.planElevated,
        waypoints: params.planWaypoints,
      });
      const committed2 = commitRoadPlan(sim, terrain, plan2, now);
      expect(committed2.ok, `${params.label}-commit2`).toBe(true);
      if (!committed2.ok) return;
      const rBuild2 = harness.push(committed2.syncDelta, now);
      expect(rBuild2.adjustDelta, `${params.label}-build2-adjust`).toBe(0);
      expect(rBuild2.audit.clipped, `${params.label}-build2-clipped`).toBe(false);

      now += 20_000;
      for (const cId of committed2.createdConstructionIds) {
        const cancelled = cancelConstruction(sim, cId, now);
        expect(cancelled.ok, `${params.label}-d8-${String(cId)}`).toBe(true);
        if (!cancelled.ok) return;
        const rCancel = harness.push(cancelled.syncDelta, now);
        expect(rCancel.adjustDelta, `${params.label}-d8-adjust-${String(cId)}`).toBe(0);
        expect(rCancel.audit.clipped, `${params.label}-d8-clipped-${String(cId)}`).toBe(false);
        expect(harness.getState().serverMoney, `${params.label}-d8-money-${String(cId)}`).toBe(
          sim.money,
        );
      }
    };

    // 1) 地面高速端点 90° 拐弯接高架高速：不跨高程互抵，3 格高架 255,000 + 自动立交
    runScenario({
      label: '地面高速端点90°接高架高速',
      baseElevated: false,
      baseWaypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
      ],
      planElevated: true,
      planWaypoints: [
        { x: 12, y: 10 },
        { x: 12, y: 12 },
      ],
      expectedRoadCost: 3 * 85_000,
      expectedInterchangeCount: 1,
    });

    // 2) 高架高速端点 90° 拐弯接地面高速：不跨高程互抵，3 格地面 105,000 + 自动立交
    runScenario({
      label: '高架高速端点90°接地面高速',
      baseElevated: true,
      baseWaypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
      ],
      planElevated: false,
      planWaypoints: [
        { x: 12, y: 10 },
        { x: 12, y: 12 },
      ],
      expectedRoadCost: 3 * 35_000,
      expectedInterchangeCount: 1,
    });

    // 3) 地面高速端点 45° 拐弯接高架高速：不跨高程互抵，3 格高架 255,000 + 自动立交
    runScenario({
      label: '地面高速端点45°接高架高速',
      baseElevated: false,
      baseWaypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
      ],
      planElevated: true,
      planWaypoints: [
        { x: 12, y: 10 },
        { x: 14, y: 12 },
      ],
      expectedRoadCost: 3 * 85_000,
      expectedInterchangeCount: 1,
    });

    // 4) 同高程地面高速端点 90° 拐弯续画：正常抵扣共享格 (12,10)，仅付 2 格 70,000 且不弹立交
    runScenario({
      label: '同高程地面高速端点90°续画',
      baseElevated: false,
      baseWaypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
      ],
      planElevated: false,
      planWaypoints: [
        { x: 12, y: 10 },
        { x: 12, y: 12 },
      ],
      expectedRoadCost: 2 * 35_000,
      expectedInterchangeCount: 0,
    });

    // 5a) 单格地面高速原地共线升级为高架高速：补差价 50,000，不弹立交
    runScenario({
      label: '单格地面高速原地升级为高架',
      baseElevated: false,
      baseWaypoints: [{ x: 12, y: 10 }],
      planElevated: true,
      planWaypoints: [{ x: 12, y: 10 }],
      expectedRoadCost: 50_000,
      expectedInterchangeCount: 0,
    });

    // 5b) 单格地面高速端点接高架高速 90° L 形拐弯：拆旧单格走升级差价 50,000 + 2 格新建 170,000 = 220,000
    runScenario({
      label: '单格地面高速端点接高架高速90°拐弯',
      baseElevated: false,
      baseWaypoints: [{ x: 12, y: 10 }],
      planElevated: true,
      planWaypoints: [
        { x: 12, y: 10 },
        { x: 12, y: 11 },
        { x: 13, y: 11 },
      ],
      expectedRoadCost: 50_000 + 2 * 85_000,
      expectedInterchangeCount: 0,
    });

    // 6) 单段 L 形地面高速拐角 (11,10) 被对角地面高速穿过：不误判共线、不误抵扣，3 格 105,000 + 自动立交
    runScenario({
      label: 'L形地面高速拐角被对角地面高速穿过',
      baseElevated: false,
      baseWaypoints: [
        { x: 10, y: 10 },
        { x: 11, y: 10 },
        { x: 11, y: 11 },
      ],
      planElevated: false,
      planWaypoints: [
        { x: 10, y: 9 },
        { x: 12, y: 11 },
      ],
      expectedRoadCost: 3 * 35_000,
      expectedInterchangeCount: 1,
    });
  });

  it('反作弊检验：跨高程非共线端点拐弯与 L 形折线拐角对角穿过伪造抵扣少报支出均被服务端扣回 -35,000', () => {
    const terrain = createFlatTestTerrain();

    // 场景 A：已有地面高速 [(10,10),(11,10),(12,10)]，伪造高架高速 90° 拐弯少报 35,000（按 220,000 报）
    const groundSeg: SyncRoadSegment = {
      id: 1,
      grade: 'highway',
      elevated: false,
      tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
      length: 3,
    };
    const verifiedA: VerifiedCityState = {
      ...createEmptyVerifiedState(),
      roads: [groundSeg],
    };
    const resA = verifySyncBatch({
      verifiedState: verifiedA,
      cityMeta: makeCityMeta({ level: 8, money: 5_000_000 }),
      request: makeSyncRequest({
        moneyDelta: -220_000,
        expenseReported: 220_000,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 2,
              grade: 'highway',
              elevated: true,
              tiles: [tileIndexOf(12, 10), tileIndexOf(12, 11), tileIndexOf(12, 12)],
              length: 3,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 10_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resA.minExpense).toBe(255_000);
    expect(resA.adjustDelta).toBe(-35_000);
    expect(resA.audit.reasons).toContain('EXPENSE_UNDERREPORTED');

    // 场景 B：已有单段 L 形地面高速 [(10,10),(11,10),(11,11)]，伪造对角地面高速穿过拐角少报 35,000（按 70,000 报）
    const lShapeSeg: SyncRoadSegment = {
      id: 1,
      grade: 'highway',
      elevated: false,
      tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(11, 11)],
      length: 3,
    };
    const verifiedB: VerifiedCityState = {
      ...createEmptyVerifiedState(),
      roads: [lShapeSeg],
    };
    const resB = verifySyncBatch({
      verifiedState: verifiedB,
      cityMeta: makeCityMeta({ level: 8, money: 5_000_000 }),
      request: makeSyncRequest({
        moneyDelta: -70_000,
        expenseReported: 70_000,
        changes: {
          ...emptyChanges(),
          roadsUpsert: [
            {
              id: 2,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(10, 9), tileIndexOf(11, 10), tileIndexOf(12, 11)],
              length: 3,
            },
          ],
        },
      }),
      serverNow: BASE_TIME + 10_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resB.minExpense).toBe(105_000);
    expect(resB.adjustDelta).toBe(-35_000);
    expect(resB.audit.reasons).toContain('EXPENSE_UNDERREPORTED');
  });

  it('正交高速立交升级与延长、双段 L 拐角擦角/共线延长、十字普通路升级与单格交叉升级全链路 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const assertZeroClip = (res: ReturnType<typeof verifySyncBatch>, label: string) => {
      expect(res.adjustDelta, `${label}-adjustDelta`).toBe(0);
      expect(res.audit.clipped, `${label}-clipped`).toBe(false);
    };

    const verifyBuildUndoAndD8Cancel = (params: {
      label: string;
      sim: ReturnType<typeof createCitySimState>;
      harness: ReturnType<typeof createSimSyncServerHarness>;
      nowRef: { value: number };
      planInput: Parameters<typeof previewRoadPlan>[2];
      afterCommitCheck: (
        committed: Extract<ReturnType<typeof commitRoadPlan>, { ok: true }>,
        plan: ReturnType<typeof previewRoadPlan>,
      ) => void;
    }) => {
      const { label, sim, harness, nowRef, planInput, afterCommitCheck } = params;
      nowRef.value += 2_000;
      const moneyBefore = sim.money;
      const plan1 = previewRoadPlan(sim, terrain, planInput);
      expect(plan1.canConfirm, `${label}-plan1`).toBe(true);
      const commit1 = commitRoadPlan(sim, terrain, plan1, nowRef.value);
      expect(commit1.ok, `${label}-commit1`).toBe(true);
      if (!commit1.ok) return;
      afterCommitCheck(commit1, plan1);
      assertZeroClip(harness.push(commit1.syncDelta, nowRef.value), `${label}-sync1`);
      expect(harness.getState().serverMoney, `${label}-money1`).toBe(sim.money);

      nowRef.value += 3_000;
      const undo1 = undoLastAction(sim, commit1.undoRecord, nowRef.value);
      expect(undo1.ok, `${label}-undo1`).toBe(true);
      if (!undo1.ok) return;
      assertZeroClip(harness.push(undo1.syncDelta, nowRef.value), `${label}-syncUndo`);
      expect(sim.money, `${label}-undoSimMoney`).toBe(moneyBefore);
      expect(harness.getState().serverMoney, `${label}-undoServerMoney`).toBe(moneyBefore);

      nowRef.value += 2_000;
      const plan2 = previewRoadPlan(sim, terrain, planInput);
      const commit2 = commitRoadPlan(sim, terrain, plan2, nowRef.value);
      expect(commit2.ok, `${label}-commit2`).toBe(true);
      if (!commit2.ok) return;
      assertZeroClip(harness.push(commit2.syncDelta, nowRef.value), `${label}-sync2`);

      nowRef.value += 14_000;
      for (const cId of commit2.createdConstructionIds) {
        const cancelled = cancelConstruction(sim, cId, nowRef.value);
        expect(cancelled.ok, `${label}-cancel-${String(cId)}`).toBe(true);
        if (!cancelled.ok) return;
        assertZeroClip(harness.push(cancelled.syncDelta, nowRef.value), `${label}-syncCancel`);
        expect(harness.getState().serverMoney, `${label}-cancelMoney`).toBe(sim.money);
      }
    };

    const setupTwoBaseRoads = (
      roadA: Parameters<typeof previewRoadPlan>[2],
      roadB: Parameters<typeof previewRoadPlan>[2],
    ) => {
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
      const nowRef = { value: BASE_TIME + 1_000 };
      const cA = commitRoadPlan(sim, terrain, previewRoadPlan(sim, terrain, roadA), nowRef.value);
      expect(cA.ok).toBe(true);
      if (!cA.ok) throw new Error('baseA failed');
      assertZeroClip(harness.push(cA.syncDelta, nowRef.value), 'baseA');
      nowRef.value += 2_000;
      const cB = commitRoadPlan(sim, terrain, previewRoadPlan(sim, terrain, roadB), nowRef.value);
      expect(cB.ok).toBe(true);
      if (!cB.ok) throw new Error('baseB failed');
      assertZeroClip(harness.push(cB.syncDelta, nowRef.value), 'baseB');
      nowRef.value += 2_000_000;
      scheduler.tick(sim, nowRef.value);
      return {
        sim,
        harness,
        nowRef,
        segAId: cA.createdRoadIds[0] ?? 0,
        segBId: cB.createdRoadIds[0] ?? 0,
        facBId: cB.createdFacilityIds[0] ?? 0,
      };
    };

    // 1) 正交地面高速立交处升级东西向为高架（含整段 5 格升级与局部 4 格拆段升级）
    const crossHw = setupTwoBaseRoads(
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      },
    );
    expect(crossHw.facBId).toBeGreaterThan(0);

    verifyBuildUndoAndD8Cancel({
      label: '正交高速立交整段升级东西向为高架',
      sim: crossHw.sim,
      harness: crossHw.harness,
      nowRef: crossHw.nowRef,
      planInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(5 * 50_000);
        expect(plan.interchanges).toHaveLength(0);
        expect(committed.syncDelta.constructionsUpsert).toHaveLength(1);
        expect(committed.syncDelta.constructionsUpsert[0]).toMatchObject({
          kind: 'upgrade',
          fromLevel: 3,
          toLevel: 4,
          paid: 5 * 50_000,
        });
        expect(getRoadSegment(crossHw.sim, crossHw.segBId)?.tiles).toHaveLength(5);
        expect(crossHw.sim.facilities.has(crossHw.facBId)).toBe(true);
      },
    });

    const crossHwPartial = setupTwoBaseRoads(
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '正交高速立交局部拆段升级东西向为高架',
      sim: crossHwPartial.sim,
      harness: crossHwPartial.harness,
      nowRef: crossHwPartial.nowRef,
      planInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 11, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(4 * 50_000);
        expect(committed.syncDelta.roadsRemove).toEqual([crossHwPartial.segAId]);
        expect(committed.syncDelta.constructionsUpsert).toHaveLength(1);
        expect(committed.syncDelta.constructionsUpsert[0]).toMatchObject({
          kind: 'upgrade',
          paid: 4 * 50_000,
        });
        expect(getRoadSegment(crossHwPartial.sim, crossHwPartial.segBId)?.tiles).toHaveLength(5);
      },
    });

    // 2) 正交地面高速立交处同高程延长东西向：仅新建延伸格、无 0 元幽灵 build 段
    const extendHw = setupTwoBaseRoads(
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '正交高速立交同高程延长东西向',
      sim: extendHw.sim,
      harness: extendHw.harness,
      nowRef: extendHw.nowRef,
      planInput: {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 15, y: 10 },
        ],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(35_000);
        expect(committed.syncDelta.constructionsUpsert).toHaveLength(1);
        expect(committed.syncDelta.constructionsUpsert[0]).toMatchObject({
          kind: 'build',
          paid: 35_000,
        });
        expect(getRoadSegment(extendHw.sim, committed.createdRoadIds[0] ?? 0)?.tiles).toEqual([
          tileIndexOf(15, 10),
        ]);
        expect(getRoadSegment(extendHw.sim, extendHw.segBId)?.tiles).toHaveLength(5);
      },
    });

    // 3) 双段地面高速 L 拐角被高架高速 L 折线擦角穿过：3 × 85,000 + 弹立交，两段地面高速完好
    const lCornerGraze = setupTwoBaseRoads(
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 10 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '双段地面高速L拐角被高架L折线擦角穿过',
      sim: lCornerGraze.sim,
      harness: lCornerGraze.harness,
      nowRef: lCornerGraze.nowRef,
      planInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 13, y: 10 },
          { x: 12, y: 10 },
          { x: 12, y: 9 },
        ],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(3 * 85_000);
        expect(plan.interchanges).toHaveLength(1);
        expect(committed.syncDelta.roadsRemove).toEqual([]);
        expect(getRoadSegment(lCornerGraze.sim, lCornerGraze.segAId)?.tiles).toHaveLength(3);
        expect(getRoadSegment(lCornerGraze.sim, lCornerGraze.segBId)?.tiles).toHaveLength(3);
      },
    });

    // 4) 双段地面高速 L 拐角处沿其中一臂直线共线延长为高架：仅拆共线臂，另一垂直臂完整 3 格
    const lCornerCollinear = setupTwoBaseRoads(
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 10 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '双段地面高速L拐角沿水平臂共线延长为高架',
      sim: lCornerCollinear.sim,
      harness: lCornerCollinear.harness,
      nowRef: lCornerCollinear.nowRef,
      planInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 12, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(50_000 + 2 * 85_000);
        expect(plan.interchanges).toHaveLength(0);
        expect(committed.syncDelta.roadsRemove).toEqual([lCornerCollinear.segAId]);
        expect(getRoadSegment(lCornerCollinear.sim, lCornerCollinear.segBId)?.tiles).toEqual([
          tileIndexOf(12, 10),
          tileIndexOf(12, 11),
          tileIndexOf(12, 12),
        ]);
      },
    });

    // 5) 两条正交两车道普通路十字路口，将东西向升级为四车道：南北向完整 5 格，东西向单一连续 5 格 upgrade 工单
    const crossNormal = setupTwoBaseRoads(
      {
        grade: 'two_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      {
        grade: 'two_lane',
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '正交两车道十字路口升级东西向为四车道',
      sim: crossNormal.sim,
      harness: crossNormal.harness,
      nowRef: crossNormal.nowRef,
      planInput: {
        grade: 'four_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(5 * 6_000);
        expect(committed.syncDelta.roadsRemove).toEqual([crossNormal.segAId]);
        expect(committed.syncDelta.constructionsUpsert).toHaveLength(1);
        expect(committed.syncDelta.constructionsUpsert[0]).toMatchObject({
          kind: 'upgrade',
          fromLevel: 1,
          toLevel: 2,
          paid: 5 * 6_000,
        });
        expect(getRoadSegment(crossNormal.sim, crossNormal.segBId)?.tiles).toHaveLength(5);
        const upgradingRoad = getRoadSegment(
          crossNormal.sim,
          committed.syncDelta.constructionsUpsert[0]?.objectId ?? 0,
        );
        expect(upgradingRoad).toMatchObject({
          grade: 'two_lane',
          status: 'upgrading',
          tiles: [
            tileIndexOf(10, 10),
            tileIndexOf(11, 10),
            tileIndexOf(12, 10),
            tileIndexOf(13, 10),
            tileIndexOf(14, 10),
          ],
        });
      },
    });

    // 6) 单格计划落在多段相交格上（普通路十字路口单格升四车道 & 高速立交单格升高架）
    const singleNormal = setupTwoBaseRoads(
      {
        grade: 'two_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      {
        grade: 'two_lane',
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '正交两车道十字格单格升四车道',
      sim: singleNormal.sim,
      harness: singleNormal.harness,
      nowRef: singleNormal.nowRef,
      planInput: {
        grade: 'four_lane',
        waypoints: [{ x: 12, y: 10 }],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(6_000);
        expect(committed.syncDelta.constructionsUpsert).toHaveLength(1);
        expect(committed.syncDelta.constructionsUpsert[0]).toMatchObject({
          kind: 'upgrade',
          paid: 6_000,
        });
      },
    });

    const singleHw = setupTwoBaseRoads(
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      },
    );
    verifyBuildUndoAndD8Cancel({
      label: '正交地面高速立交格单格新高架不截断双地面段',
      sim: singleHw.sim,
      harness: singleHw.harness,
      nowRef: singleHw.nowRef,
      planInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [{ x: 12, y: 10 }],
      },
      afterCommitCheck: (committed, plan) => {
        expect(plan.roadCost).toBe(85_000);
        expect(plan.interchanges).toHaveLength(0);
        expect(committed.syncDelta.roadsRemove).toEqual([]);
        expect(committed.syncDelta.constructionsUpsert).toHaveLength(1);
        expect(committed.syncDelta.constructionsUpsert[0]).toMatchObject({
          kind: 'build',
          paid: 85_000,
        });
        expect(getRoadSegment(singleHw.sim, singleHw.segAId)?.tiles).toHaveLength(5);
        expect(getRoadSegment(singleHw.sim, singleHw.segBId)?.tiles).toHaveLength(5);
      },
    });
  });

  it('双段共线端接地面高速与两车道普通路先升后建段再升先建段全链路零残骸且 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const assertZeroClip = (res: ReturnType<typeof verifySyncBatch>, label: string) => {
      expect(res.adjustDelta, `${label}-adjustDelta`).toBe(0);
      expect(res.audit.clipped, `${label}-clipped`).toBe(false);
    };

    const commitAndSync = (
      sim: ReturnType<typeof createCitySimState>,
      harness: ReturnType<typeof createSimSyncServerHarness>,
      input: Parameters<typeof previewRoadPlan>[2],
      nowMs: number,
      label: string,
    ) => {
      const committed = commitRoadPlan(sim, terrain, previewRoadPlan(sim, terrain, input), nowMs);
      if (!committed.ok) throw new Error(`${label} failed: ${committed.errorCode}`);
      assertZeroClip(harness.push(committed.syncDelta, nowMs), label);
      return committed;
    };

    const syncCompletedRoad = (
      sim: ReturnType<typeof createCitySimState>,
      harness: ReturnType<typeof createSimSyncServerHarness>,
      roadId: number,
      nowMs: number,
      label: string,
    ) => {
      const seg = getRoadSegment(sim, roadId);
      if (!seg) throw new Error(`${label} missing road ${String(roadId)}`);
      assertZeroClip(
        harness.push(
          {
            moneyDelta: 0,
            expenseReported: 0,
            roadsUpsert: [
              {
                id: seg.id,
                grade: seg.grade,
                elevated: seg.elevated,
                tiles: [...seg.tiles],
                length: seg.length,
              },
            ],
            roadsRemove: [],
            objectsUpsert: [],
            objectsRemove: [],
            buildingsUpsert: [],
            buildingsRemove: [],
            constructionsUpsert: [],
            cancelledConstructionIds: [],
            clearedForestTiles: 0,
          },
          nowMs,
        ),
        label,
      );
    };

    const undoAndSync = (
      sim: ReturnType<typeof createCitySimState>,
      harness: ReturnType<typeof createSimSyncServerHarness>,
      undoRecord: Parameters<typeof undoLastAction>[1],
      nowMs: number,
      label: string,
    ) => {
      const res = undoLastAction(sim, undoRecord, nowMs);
      if (!res.ok) throw new Error(`${label} failed`);
      assertZeroClip(harness.push(res.syncDelta, nowMs), label);
    };

    const cancelAndSync = (
      sim: ReturnType<typeof createCitySimState>,
      harness: ReturnType<typeof createSimSyncServerHarness>,
      constructionId: number | undefined,
      nowMs: number,
      label: string,
    ) => {
      const res = cancelConstruction(sim, constructionId ?? 0, nowMs);
      if (!res.ok) throw new Error(`${label} failed`);
      assertZeroClip(harness.push(res.syncDelta, nowMs), label);
    };

    const runCollinearUpgradeLifecycle = (params: {
      label: string;
      level: number;
      initialMoney: number;
      baseGrade: 'highway' | 'two_lane';
      targetGrade: 'highway' | 'four_lane';
      targetElevated: boolean;
      buildTickMs: number;
      upgradeTickMs: number;
      d8CancelDelayMs: number;
      expectedDailyMaintPerTile: number;
      afterFirstUpgradeDone?: (sim: ReturnType<typeof createCitySimState>) => void;
    }) => {
      const sim = createCitySimState({ level: params.level, money: params.initialMoney });
      const harness = createSimSyncServerHarness({
        level: params.level,
        initialMoney: params.initialMoney,
        terrain,
      });
      let now = BASE_TIME + 1_000;
      const segA = commitAndSync(
        sim,
        harness,
        {
          grade: params.baseGrade,
          elevated: false,
          waypoints: [
            { x: 10, y: 10 },
            { x: 12, y: 10 },
          ],
        },
        now,
        `${params.label}-buildA`,
      );
      now += params.buildTickMs;
      scheduler.tick(sim, now);

      const segB = commitAndSync(
        sim,
        harness,
        {
          grade: params.baseGrade,
          elevated: false,
          waypoints: [
            { x: 12, y: 10 },
            { x: 14, y: 10 },
          ],
        },
        now,
        `${params.label}-buildB`,
      );
      now += params.buildTickMs;
      scheduler.tick(sim, now);

      const [segAId = 0] = segA.createdRoadIds;
      const [segBId = 0] = segB.createdRoadIds;
      const upBInput = {
        grade: params.targetGrade,
        elevated: params.targetElevated,
        waypoints: [
          { x: 12, y: 10 },
          { x: 14, y: 10 },
        ],
      };

      // 升后建段 segB + 10s 撤销
      const moneyBeforeUp = sim.money;
      now += 2_000;
      const upB1 = commitAndSync(sim, harness, upBInput, now, `${params.label}-upB1`);
      expect(upB1.syncDelta.roadsRemove).toEqual([segAId, segBId]);
      expect(harness.getState().serverMoney).toBe(sim.money);

      now += 3_000;
      undoAndSync(sim, harness, upB1.undoRecord, now, `${params.label}-undoB1`);
      expect(sim.money).toBe(moneyBeforeUp);
      expect(harness.getState().serverMoney).toBe(moneyBeforeUp);
      expect(getRoadSegment(sim, segAId)?.tiles).toHaveLength(3);
      expect(getRoadSegment(sim, segBId)?.tiles).toHaveLength(3);

      // 重升 segB + 超过 10s 后 D8 按比例取消并校验 RoadGraph 连通
      now += 2_000;
      const upB2 = commitAndSync(sim, harness, upBInput, now, `${params.label}-upB2`);
      now += params.d8CancelDelayMs;
      cancelAndSync(sim, harness, upB2.createdConstructionIds[0], now, `${params.label}-cancelB2`);
      expect(harness.getState().serverMoney).toBe(sim.money);
      expect(rebuildRoadGridAndGraph(sim).componentCount).toBe(1);

      // 再次升 segB 完工 -> 再升 segA 完工 -> 全网精确 5 格目标规格与维护费
      now += 2_000;
      const upB3 = commitAndSync(sim, harness, upBInput, now, `${params.label}-upB3`);
      now += params.upgradeTickMs;
      scheduler.tick(sim, now);
      syncCompletedRoad(
        sim,
        harness,
        upB3.syncDelta.constructionsUpsert[0]?.objectId ?? 0,
        now,
        `${params.label}-upB3-done`,
      );
      params.afterFirstUpgradeDone?.(sim);

      now += 2_000;
      const upA = commitAndSync(
        sim,
        harness,
        {
          grade: params.targetGrade,
          elevated: params.targetElevated,
          waypoints: [
            { x: 10, y: 10 },
            { x: 12, y: 10 },
          ],
        },
        now,
        `${params.label}-upA`,
      );
      now += params.upgradeTickMs;
      scheduler.tick(sim, now);
      syncCompletedRoad(
        sim,
        harness,
        upA.syncDelta.constructionsUpsert[0]?.objectId ?? 0,
        now,
        `${params.label}-upA-done`,
      );

      const verifiedRoads = harness.getState().verified.roads;
      expect(
        verifiedRoads.every(
          (r) => r.grade === params.targetGrade && r.elevated === params.targetElevated,
        ),
      ).toBe(true);
      expect(verifiedRoads.reduce((sum, r) => sum + r.tiles.length, 0)).toBe(5);
      expect(harness.getState().verified.totals.hourlyMaintenanceFloor).toBe(
        Math.floor((5 * params.expectedDailyMaintPerTile) / 24),
      );
      expect(listRoadSegments(sim).reduce((sum, r) => sum + r.tiles.length, 0)).toBe(5);
      expect(rebuildRoadGridAndGraph(sim).componentCount).toBe(1);
    };

    runCollinearUpgradeLifecycle({
      label: 'hw',
      level: 8,
      initialMoney: 50_000_000,
      baseGrade: 'highway',
      targetGrade: 'highway',
      targetElevated: true,
      buildTickMs: 200_000,
      upgradeTickMs: 500_000,
      d8CancelDelayMs: 14_000,
      expectedDailyMaintPerTile:
        BALANCE_CONFIG_V1.money.transportInfra.highwayElevated.dailyMaintenance,
      afterFirstUpgradeDone: (sim) => {
        const crossAt12 = previewRoadPlan(sim, terrain, {
          grade: 'two_lane',
          waypoints: [
            { x: 12, y: 8 },
            { x: 12, y: 12 },
          ],
        });
        expect(crossAt12.tiles.find((t) => t.tileIndex === tileIndexOf(12, 10))?.isOverpass).toBe(
          false,
        );
        expect(crossAt12.roadCost).toBe(5 * 4_000);
      },
    });

    runCollinearUpgradeLifecycle({
      label: 'norm',
      level: 4,
      initialMoney: 500_000,
      baseGrade: 'two_lane',
      targetGrade: 'four_lane',
      targetElevated: false,
      buildTickMs: 20_000,
      upgradeTickMs: 60_000,
      d8CancelDelayMs: 12_000,
      expectedDailyMaintPerTile:
        BALANCE_CONFIG_V1.money.transportInfra.fourLaneRoad.dailyMaintenance,
    });
  });

  it('闭合方块折线（普通路正逆向与高架高速逆向）裁剪共线邻段端点并同步校验 adjustDelta === 0', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    const verifyClosedUpgradeCase = (params: {
      label: string;
      level: number;
      initialMoney: number;
      baseGrade: 'two_lane' | 'highway';
      targetGrade: 'four_lane' | 'highway';
      targetElevated: boolean;
      buildTickMs: number;
      waypoints: readonly { x: number; y: number }[];
    }) => {
      const sim = createCitySimState({ level: params.level, money: params.initialMoney });
      const harness = createSimSyncServerHarness({
        level: params.level,
        initialMoney: params.initialMoney,
        terrain,
      });
      let now = BASE_TIME + 1_000;

      const commitSync = (input: Parameters<typeof previewRoadPlan>[2], stepLabel: string) => {
        const plan = previewRoadPlan(sim, terrain, input);
        expect(plan.valid, `${stepLabel}-valid`).toBe(true);
        const committed = commitRoadPlan(sim, terrain, plan, now);
        if (!committed.ok) throw new Error(`${stepLabel} failed: ${committed.errorCode}`);
        const syncRes = harness.push(committed.syncDelta, now);
        expect(syncRes.adjustDelta, `${stepLabel}-adjustDelta`).toBe(0);
        expect(syncRes.audit.clipped, `${stepLabel}-clipped`).toBe(false);
        return committed;
      };

      const segA = commitSync(
        {
          grade: params.baseGrade,
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        `${params.label}-segA`,
      );
      now += params.buildTickMs;
      scheduler.tick(sim, now);

      const segB = commitSync(
        {
          grade: params.baseGrade,
          elevated: false,
          waypoints: [
            { x: 10, y: 10 },
            { x: 12, y: 10 },
          ],
        },
        `${params.label}-segB`,
      );
      now += params.buildTickMs;
      scheduler.tick(sim, now);

      now += 2_000;
      const closedCommit = commitSync(
        {
          grade: params.targetGrade,
          elevated: params.targetElevated,
          waypoints: params.waypoints,
        },
        `${params.label}-closed`,
      );
      expect(closedCommit.syncDelta.roadsRemove).toEqual([
        segA.createdRoadIds[0] ?? 0,
        segB.createdRoadIds[0] ?? 0,
      ]);
      expect(harness.getState().serverMoney).toBe(sim.money);

      const trimmedA = listRoadSegments(sim).find(
        (r) =>
          getRoadSegment(sim, r.id)?.status === 'active' &&
          r.grade === params.baseGrade &&
          !r.elevated &&
          r.tiles.includes(tileIndexOf(8, 10)),
      );
      expect(trimmedA?.tiles).toEqual([tileIndexOf(8, 10), tileIndexOf(9, 10)]);
      const verifiedTrimmedA = harness
        .getState()
        .verified.roads.find((r) => r.tiles.includes(tileIndexOf(8, 10)));
      expect(verifiedTrimmedA?.tiles).toEqual([tileIndexOf(8, 10), tileIndexOf(9, 10)]);
    };

    verifyClosedUpgradeCase({
      label: 'norm-forward',
      level: 4,
      initialMoney: 1_000_000,
      baseGrade: 'two_lane',
      targetGrade: 'four_lane',
      targetElevated: false,
      buildTickMs: 20_000,
      waypoints: forwardSquare,
    });
    verifyClosedUpgradeCase({
      label: 'norm-reverse',
      level: 4,
      initialMoney: 1_000_000,
      baseGrade: 'two_lane',
      targetGrade: 'four_lane',
      targetElevated: false,
      buildTickMs: 20_000,
      waypoints: reverseSquare,
    });
    verifyClosedUpgradeCase({
      label: 'hw-forward',
      level: 8,
      initialMoney: 50_000_000,
      baseGrade: 'highway',
      targetGrade: 'highway',
      targetElevated: true,
      buildTickMs: 200_000,
      waypoints: forwardSquare,
    });
    verifyClosedUpgradeCase({
      label: 'hw-reverse',
      level: 8,
      initialMoney: 50_000_000,
      baseGrade: 'highway',
      targetGrade: 'highway',
      targetElevated: true,
      buildTickMs: 200_000,
      waypoints: reverseSquare,
    });
  });

  it('闭合既有普通路与闭合既有地面高速在起终点相交或换级时与服务端校验完全对齐（adjustDelta === 0）', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const closedLoop = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;

    const runClosedExistingScenario = (params: {
      label: string;
      level: number;
      initialMoney: number;
      baseGrade: 'two_lane' | 'highway';
      buildTickMs: number;
      crossInput: Parameters<typeof previewRoadPlan>[2];
      expectClosedSplit: boolean;
      expectedRoadCost: number;
      expectedInterchangeCount?: number;
      expectedCreatedRoadTileCount?: number;
    }) => {
      const sim = createCitySimState({ level: params.level, money: params.initialMoney });
      const harness = createSimSyncServerHarness({
        level: params.level,
        initialMoney: params.initialMoney,
        terrain,
      });
      let now = BASE_TIME + 1_000;

      const commitSync = (input: Parameters<typeof previewRoadPlan>[2], stepLabel: string) => {
        const plan = previewRoadPlan(sim, terrain, input);
        expect(plan.valid, `${stepLabel}-valid`).toBe(true);
        const committed = commitRoadPlan(sim, terrain, plan, now);
        if (!committed.ok) throw new Error(`${stepLabel} failed: ${committed.errorCode}`);
        const syncRes = harness.push(committed.syncDelta, now);
        expect(syncRes.adjustDelta, `${stepLabel}-adjustDelta`).toBe(0);
        expect(syncRes.audit.clipped, `${stepLabel}-clipped`).toBe(false);
        return { plan, committed };
      };

      const { committed: closedCommit } = commitSync(
        { grade: params.baseGrade, elevated: false, waypoints: closedLoop },
        `${params.label}-closed`,
      );
      const closedId = closedCommit.createdRoadIds[0] ?? 0;
      now += params.buildTickMs;
      scheduler.tick(sim, now);

      now += 2_000;
      const { plan: crossPlan, committed: crossCommit } = commitSync(
        params.crossInput,
        `${params.label}-cross`,
      );
      expect(crossPlan.roadCost, `${params.label}-roadCost`).toBe(params.expectedRoadCost);
      if (params.expectedInterchangeCount !== undefined) {
        expect(crossPlan.interchanges).toHaveLength(params.expectedInterchangeCount);
      }
      if (params.expectClosedSplit) {
        expect(crossCommit.syncDelta.roadsRemove).toEqual([closedId]);
      } else {
        expect(crossCommit.syncDelta.roadsRemove).toEqual([]);
        expect(getRoadSegment(sim, closedId)?.tiles).toHaveLength(9);
      }
      if (params.expectedCreatedRoadTileCount !== undefined) {
        expect(crossCommit.createdRoadIds).toHaveLength(1);
        expect(getRoadSegment(sim, crossCommit.createdRoadIds[0] ?? 0)?.tiles).toHaveLength(
          params.expectedCreatedRoadTileCount,
        );
      }
      expect(harness.getState().serverMoney).toBe(sim.money);
    };

    // 1) 闭合两车道普通路被同级斜路在 (10,10) 单格交叉：斜路完整 3 格、闭合段不拆段
    runClosedExistingScenario({
      label: 'closed-norm-diag',
      level: 4,
      initialMoney: 1_000_000,
      baseGrade: 'two_lane',
      buildTickMs: 25_000,
      crossInput: {
        grade: 'two_lane',
        waypoints: [
          { x: 9, y: 9 },
          { x: 11, y: 11 },
        ],
      },
      expectClosedSplit: false,
      expectedRoadCost: 2 * 4_000,
      expectedCreatedRoadTileCount: 3,
    });

    // 2) 闭合两车道普通路被非共线四车道拐角在 (10,10) 单格交叉：闭合段不拆段
    runClosedExistingScenario({
      label: 'closed-norm-noncollinear-4lane',
      level: 4,
      initialMoney: 1_000_000,
      baseGrade: 'two_lane',
      buildTickMs: 25_000,
      crossInput: {
        grade: 'four_lane',
        waypoints: [
          { x: 9, y: 10 },
          { x: 10, y: 10 },
          { x: 10, y: 9 },
        ],
      },
      expectClosedSplit: false,
      expectedRoadCost: 2 * 10_000 + 6_000,
      expectedCreatedRoadTileCount: 3,
    });

    // 3) 闭合地面高速被非共线高架拐角穿过 (10,10)：全价 3×85,000 + 立交、不拆段
    runClosedExistingScenario({
      label: 'closed-hw-noncollinear-corner',
      level: 8,
      initialMoney: 50_000_000,
      baseGrade: 'highway',
      buildTickMs: 300_000,
      crossInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 9, y: 10 },
          { x: 10, y: 10 },
          { x: 10, y: 9 },
        ],
      },
      expectClosedSplit: false,
      expectedRoadCost: 3 * 85_000,
      expectedInterchangeCount: 1,
      expectedCreatedRoadTileCount: 3,
    });

    // 4) 闭合地面高速被水平共线高架穿过 (10,10)->(11,10)：命中跨高程换级并裁剪闭合段
    runClosedExistingScenario({
      label: 'closed-hw-collinear-horiz',
      level: 8,
      initialMoney: 50_000_000,
      baseGrade: 'highway',
      buildTickMs: 300_000,
      crossInput: {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 9, y: 10 },
          { x: 11, y: 10 },
        ],
      },
      expectClosedSplit: true,
      expectedRoadCost: 85_000 + 2 * 50_000,
      expectedInterchangeCount: 0,
    });
  });

  it('P 字形同高程高速（高架与地面）建与 10s 撤销同步全程零纠偏', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const pWaypoints = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 9 },
    ] as const;

    for (const [label, elevated, unitCost] of [
      ['p-elevated', true, 85_000],
      ['p-ground', false, 35_000],
    ] as const) {
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
      let now = BASE_TIME + 1_000;

      const baseCommit = commitRoadPlan(
        sim,
        terrain,
        previewRoadPlan(sim, terrain, {
          grade: 'highway',
          elevated,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        }),
        now,
      );
      if (!baseCommit.ok) throw new Error(`${label}-base failed`);
      const baseSync = harness.push(baseCommit.syncDelta, now);
      expect(baseSync.adjustDelta, `${label}-base`).toBe(0);
      expect(baseSync.audit.clipped, `${label}-base`).toBe(false);

      now += 300_000;
      scheduler.tick(sim, now);

      now += 2_000;
      const pPlan = previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated,
        waypoints: pWaypoints,
      });
      expect(pPlan.valid, label).toBe(true);
      expect(pPlan.roadCost, label).toBe(9 * unitCost);
      expect(pPlan.interchanges, label).toHaveLength(1);
      const pCommit = commitRoadPlan(sim, terrain, pPlan, now);
      if (!pCommit.ok) throw new Error(`${label}-p failed`);
      const pSync = harness.push(pCommit.syncDelta, now);
      expect(pSync.adjustDelta, `${label}-commit`).toBe(0);
      expect(pSync.audit.clipped, `${label}-commit`).toBe(false);
      expect(harness.getState().serverMoney).toBe(sim.money);

      now += 4_000;
      const undoRes = undoLastAction(sim, pCommit.undoRecord, now);
      if (!undoRes.ok) throw new Error(`${label}-undo failed`);
      const undoSync = harness.push(undoRes.syncDelta, now);
      expect(undoSync.adjustDelta, `${label}-undo-sync`).toBe(0);
      expect(undoSync.audit.clipped, `${label}-undo-sync`).toBe(false);
      expect(harness.getState().serverMoney).toBe(sim.money);
    }
  });

  it('闭合高架单边共线接水平地面高速（正逆向）建/10s 撤销/D8 取消全链路零纠偏', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    const setupCollinearLoop = (label: string, waypoints: readonly { x: number; y: number }[]) => {
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
      let now = BASE_TIME + 1_000;

      const baseCommit = commitRoadPlan(
        sim,
        terrain,
        previewRoadPlan(sim, terrain, {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        }),
        now,
      );
      if (!baseCommit.ok) throw new Error(`${label}-base failed`);
      const segAId = baseCommit.createdRoadIds[0];
      expect(harness.push(baseCommit.syncDelta, now).adjustDelta).toBe(0);

      now += 300_000;
      scheduler.tick(sim, now);

      now += 2_000;
      const loopPlan = previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: true,
        waypoints,
      });
      expect(loopPlan.valid, label).toBe(true);
      expect(loopPlan.roadCost, label).toBe(50_000 + 8 * 85_000);
      expect(loopPlan.interchanges, label).toHaveLength(0);

      const loopCommit = commitRoadPlan(sim, terrain, loopPlan, now);
      if (!loopCommit.ok) throw new Error(`${label}-loop failed`);
      expect(loopCommit.syncDelta.roadsRemove).toEqual([segAId]);
      const upOrder = loopCommit.syncDelta.constructionsUpsert.find((c) => c.kind === 'upgrade');
      const buildOrder = loopCommit.syncDelta.constructionsUpsert.find((c) => c.kind === 'build');
      expect(upOrder).toMatchObject({ paid: 50_000 });
      expect(buildOrder).toMatchObject({ paid: 8 * 85_000 });

      const loopSync = harness.push(loopCommit.syncDelta, now);
      expect(loopSync.adjustDelta, `${label}-commit`).toBe(0);
      expect(loopSync.audit.clipped, `${label}-commit`).toBe(false);
      expect(harness.getState().serverMoney).toBe(sim.money);

      const verifiedTrimmed = harness
        .getState()
        .verified.roads.find((r) => r.tiles.includes(tileIndexOf(8, 10)));
      expect(verifiedTrimmed?.tiles).toEqual([tileIndexOf(8, 10), tileIndexOf(9, 10)]);
      return { sim, harness, now, loopCommit, orderIds: [upOrder?.id ?? 0, buildOrder?.id ?? 0] };
    };

    const runUndoCase = (label: string, waypoints: readonly { x: number; y: number }[]) => {
      const ctx = setupCollinearLoop(`${label}-undo`, waypoints);
      const undoNow = ctx.now + 4_000;
      const undoRes = undoLastAction(ctx.sim, ctx.loopCommit.undoRecord, undoNow);
      if (!undoRes.ok) throw new Error(`${label}-undo failed`);
      const undoSync = ctx.harness.push(undoRes.syncDelta, undoNow);
      expect(undoSync.adjustDelta, `${label}-undo-sync`).toBe(0);
      expect(undoSync.audit.clipped, `${label}-undo-sync`).toBe(false);
      expect(ctx.harness.getState().serverMoney).toBe(ctx.sim.money);
    };

    const runD8CancelCase = (label: string, waypoints: readonly { x: number; y: number }[]) => {
      const ctx = setupCollinearLoop(`${label}-d8`, waypoints);
      const cancelNow = ctx.now + 15_000;
      for (const cId of ctx.orderIds) {
        const cancelRes = cancelConstruction(ctx.sim, cId, cancelNow);
        if (!cancelRes.ok) throw new Error(`${label}-d8-${String(cId)} failed`);
        expect(cancelRes.fullRefund).toBe(false);
        const cancelSync = ctx.harness.push(cancelRes.syncDelta, cancelNow);
        expect(cancelSync.adjustDelta, `${label}-d8-sync-${String(cId)}`).toBe(0);
        expect(cancelSync.audit.clipped, `${label}-d8-sync-${String(cId)}`).toBe(false);
        expect(ctx.harness.getState().serverMoney).toBe(ctx.sim.money);
      }
    };

    runUndoCase('closed-collinear-fwd', forwardSquare);
    runD8CancelCase('closed-collinear-fwd', forwardSquare);
    runUndoCase('closed-collinear-rev', reverseSquare);
    runD8CancelCase('closed-collinear-rev', reverseSquare);
  });

  it('闭合高架吸收共线水平高速后对角地面高速反例与同格双高程混叠正逆向同步零纠偏', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    const commitAndSync = (
      sim: ReturnType<typeof createCitySimState>,
      harness: ReturnType<typeof createSimSyncServerHarness>,
      input: Parameters<typeof previewRoadPlan>[2],
      nowMs: number,
      tag: string,
    ) => {
      const plan = previewRoadPlan(sim, terrain, input);
      expect(plan.valid, tag).toBe(true);
      const committed = commitRoadPlan(sim, terrain, plan, nowMs);
      if (!committed.ok) throw new Error(`${tag} commit failed`);
      const syncRes = harness.push(committed.syncDelta, nowMs);
      expect(syncRes.adjustDelta, `${tag}-adjustDelta`).toBe(0);
      expect(syncRes.audit.clipped, `${tag}-clipped`).toBe(false);
      expect(harness.getState().serverMoney, `${tag}-money`).toBe(sim.money);
      return { plan, committed };
    };

    // 1) 反例：同格同时存在水平地面高速 segA 与对角地面高速 segD，吸收 segA 后仍与 segD 生成立交
    for (const [label, waypoints] of [
      ['diag-counter-fwd', forwardSquare],
      ['diag-counter-rev', reverseSquare],
    ] as const) {
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
      let now = BASE_TIME + 1_000;
      const { committed: segA } = commitAndSync(
        sim,
        harness,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        now,
        `${label}-segA`,
      );
      now += 300_000;
      scheduler.tick(sim, now);

      now += 2_000;
      commitAndSync(
        sim,
        harness,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 8 },
            { x: 10, y: 10 },
          ],
        },
        now,
        `${label}-segD`,
      );
      now += 300_000;
      scheduler.tick(sim, now);

      now += 2_000;
      const { plan, committed } = commitAndSync(
        sim,
        harness,
        { grade: 'highway', elevated: true, waypoints },
        now,
        `${label}-loop`,
      );
      expect(plan.interchanges, label).toHaveLength(1);
      expect(plan.interchanges[0]?.centerTile, label).toBe(tileIndexOf(10, 10));
      expect(committed.syncDelta.roadsRemove, label).toEqual([segA.createdRoadIds[0] ?? 0]);
    }

    // 2) 同格双高程混叠（水平地面 segA + 垂直高架 segE）：正逆向建与 10s 撤销均零纠偏
    for (const [label, waypoints] of [
      ['dual-elev-fwd', forwardSquare],
      ['dual-elev-rev', reverseSquare],
    ] as const) {
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
      let now = BASE_TIME + 1_000;
      commitAndSync(
        sim,
        harness,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        now,
        `${label}-segA`,
      );
      now += 300_000;
      scheduler.tick(sim, now);

      now += 2_000;
      commitAndSync(
        sim,
        harness,
        {
          grade: 'highway',
          elevated: true,
          waypoints: [
            { x: 10, y: 8 },
            { x: 10, y: 14 },
          ],
        },
        now,
        `${label}-segE`,
      );
      now += 3_000_000;
      scheduler.tick(sim, now);

      now += 2_000;
      const { plan, committed } = commitAndSync(
        sim,
        harness,
        { grade: 'highway', elevated: true, waypoints },
        now,
        `${label}-loop`,
      );
      expect(plan.roadCost, label).toBe(50_000 + 6 * 85_000);
      expect(plan.interchanges, label).toHaveLength(0);

      now += 4_000;
      const undoRes = undoLastAction(sim, committed.undoRecord, now);
      if (!undoRes.ok) throw new Error(`${label}-undo failed`);
      const undoSync = harness.push(undoRes.syncDelta, now);
      expect(undoSync.adjustDelta, `${label}-undo-sync`).toBe(0);
      expect(undoSync.audit.clipped, `${label}-undo-sync`).toBe(false);
      expect(harness.getState().serverMoney).toBe(sim.money);
    }
  });

  it('三段弯折地面高速中未命中对角段（活跃或在建）跨升级格提交及同步零纠偏且工单完整', () => {
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const elevatedLoop = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 13 },
      { x: 11, y: 13 },
      { x: 11, y: 11 },
    ] as const;

    const pushPlanAt = (args: {
      sim: ReturnType<typeof createCitySimState>;
      harness: ReturnType<typeof createSimSyncServerHarness>;
      caseTerrain: SimTerrainView;
      input: Parameters<typeof previewRoadPlan>[2];
      nowMs: number;
      tag: string;
    }) => {
      const { sim, harness, caseTerrain, input, nowMs, tag } = args;
      const plan = previewRoadPlan(sim, caseTerrain, input);
      expect(plan.valid, tag).toBe(true);
      const committed = commitRoadPlan(sim, caseTerrain, plan, nowMs);
      if (!committed.ok) throw new Error(`${tag} commit failed`);
      const syncRes = harness.push(committed.syncDelta, nowMs);
      expect(syncRes.adjustDelta, `${tag}-adjustDelta`).toBe(0);
      expect(syncRes.audit.clipped, `${tag}-clipped`).toBe(false);
      expect(harness.getState().serverMoney, `${tag}-money`).toBe(sim.money);
      return committed;
    };

    interface DiagSetupCtx {
      sim: ReturnType<typeof createCitySimState>;
      harness: ReturnType<typeof createSimSyncServerHarness>;
      caseTerrain: SimTerrainView;
      baseNow: number;
      label: string;
      keepDiagConstructing: boolean;
    }

    const setupTwoTileSync = (ctx: DiagSetupCtx) => {
      const { sim, harness, caseTerrain, label, keepDiagConstructing } = ctx;
      let now = ctx.baseNow + 2_000;
      const segD = pushPlanAt({
        sim,
        harness,
        caseTerrain,
        input: {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 10, y: 10 },
            { x: 11, y: 11 },
          ],
        },
        nowMs: now,
        tag: `${label}-segD`,
      });
      now += 1_000;
      const segB = pushPlanAt({
        sim,
        harness,
        caseTerrain,
        input: {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 11, y: 11 },
            { x: 11, y: 13 },
          ],
        },
        nowMs: now,
        tag: `${label}-segB`,
      });
      const segBOrder = sim.constructions.get(segB.createdConstructionIds[0] ?? 0);
      now = keepDiagConstructing && segBOrder ? segBOrder.finishAt + 1_000 : now + 300_000;
      scheduler.tick(sim, now);
      return {
        segBId: segB.createdRoadIds[0] ?? 0,
        segDId: segD.createdRoadIds[0] ?? 0,
        segDOrderId: segD.createdConstructionIds[0] ?? 0,
        now,
      };
    };

    const setupFourTileSync = (ctx: DiagSetupCtx) => {
      const { sim, harness, caseTerrain, label, keepDiagConstructing } = ctx;
      let now = ctx.baseNow + 2_000;
      const segB = pushPlanAt({
        sim,
        harness,
        caseTerrain,
        input: {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 11, y: 11 },
            { x: 11, y: 13 },
          ],
        },
        nowMs: now,
        tag: `${label}-segB`,
      });
      now += 300_000;
      scheduler.tick(sim, now);
      now += 2_000;
      const segD = pushPlanAt({
        sim,
        harness,
        caseTerrain,
        input: {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 9, y: 9 },
            { x: 12, y: 12 },
          ],
        },
        nowMs: now,
        tag: `${label}-segD`,
      });
      if (!keepDiagConstructing) {
        now += 300_000;
        scheduler.tick(sim, now);
      }
      return {
        segBId: segB.createdRoadIds[0] ?? 0,
        segDId: segD.createdRoadIds[0] ?? 0,
        segDOrderId: segD.createdConstructionIds[0] ?? 0,
        now,
      };
    };

    const runScenario = (sc: {
      label: string;
      isTwoTile: boolean;
      expectedDiagTiles: readonly number[];
      keepDiagConstructing: boolean;
    }) => {
      const caseTerrain = createFlatTestTerrain();
      if (sc.keepDiagConstructing && sc.isTwoTile) {
        caseTerrain.surface[tileIndexOf(11, 11)] = TERRAIN_SURFACE.FOREST;
      }
      const sim = createCitySimState({ level: 8, money: 50_000_000 });
      const harness = createSimSyncServerHarness({
        level: 8,
        initialMoney: 50_000_000,
        terrain: caseTerrain,
      });
      let now = BASE_TIME + 1_000;
      const segA = pushPlanAt({
        sim,
        harness,
        caseTerrain,
        input: {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        nowMs: now,
        tag: `${sc.label}-segA`,
      });
      now += 300_000;
      scheduler.tick(sim, now);

      const setupCtx: DiagSetupCtx = {
        sim,
        harness,
        caseTerrain,
        baseNow: now,
        label: sc.label,
        keepDiagConstructing: sc.keepDiagConstructing,
      };
      const setup = sc.isTwoTile ? setupTwoTileSync(setupCtx) : setupFourTileSync(setupCtx);
      const loopCommit = pushPlanAt({
        sim,
        harness,
        caseTerrain,
        input: { grade: 'highway', elevated: true, waypoints: elevatedLoop },
        nowMs: setup.now + 1_000,
        tag: `${sc.label}-loop`,
      });
      expect(loopCommit.syncDelta.roadsRemove, sc.label).toEqual(
        [segA.createdRoadIds[0] ?? 0, setup.segBId].sort((a, b) => a - b),
      );
      const verifiedSegD = harness.getState().verified.roads.find((r) => r.id === setup.segDId);
      expect(verifiedSegD?.tiles, sc.label).toEqual(sc.expectedDiagTiles);
      if (sc.keepDiagConstructing) {
        expect(
          harness.getState().verified.constructions.some((c) => c.id === setup.segDOrderId),
          sc.label,
        ).toBe(true);
      }
    };

    const twoTiles = [tileIndexOf(10, 10), tileIndexOf(11, 11)];
    const fourTiles = [
      tileIndexOf(9, 9),
      tileIndexOf(10, 10),
      tileIndexOf(11, 11),
      tileIndexOf(12, 12),
    ];
    runScenario({
      label: '2-tile-active',
      isTwoTile: true,
      expectedDiagTiles: twoTiles,
      keepDiagConstructing: false,
    });
    runScenario({
      label: '2-tile-constructing',
      isTwoTile: true,
      expectedDiagTiles: twoTiles,
      keepDiagConstructing: true,
    });
    runScenario({
      label: '4-tile-active',
      isTwoTile: false,
      expectedDiagTiles: fourTiles,
      keepDiagConstructing: false,
    });
    runScenario({
      label: '4-tile-constructing',
      isTwoTile: false,
      expectedDiagTiles: fourTiles,
      keepDiagConstructing: true,
    });
  });

  it('双交叉地面高速同时被 P 字形高架升级拆段与 10 秒撤销均零纠偏，单删双报交点升级仍拦截作弊', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const sim = createCitySimState({ level: 8, money: 50_000_000 });
    const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
    let now = BASE_TIME + 1_000;

    const segACommit = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 8, y: 10 },
          { x: 11, y: 10 },
        ],
      }),
      now,
    );
    if (!segACommit.ok) throw new Error('segA commit failed');
    const segAId = segACommit.createdRoadIds[0] ?? 0;
    expect(harness.push(segACommit.syncDelta, now).adjustDelta).toBe(0);
    now += 300_000;
    scheduler.tick(sim, now);

    now += 2_000;
    const segBCommit = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 9 },
          { x: 10, y: 12 },
        ],
      }),
      now,
    );
    if (!segBCommit.ok) throw new Error('segB commit failed');
    const segBId = segBCommit.createdRoadIds[0] ?? 0;
    expect(harness.push(segBCommit.syncDelta, now).adjustDelta).toBe(0);
    now += 3_000_000;
    scheduler.tick(sim, now);

    // 1) P 字形高架同时局部升级拆段 segA 与 segB：合计实付 625,000，同步零纠偏
    now += 2_000;
    const pPlan = previewRoadPlan(sim, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
        { x: 12, y: 12 },
        { x: 10, y: 12 },
        { x: 10, y: 9 },
      ],
    });
    expect(pPlan.valid).toBe(true);
    expect(pPlan.roadCost).toBe(625_000);
    expect(pPlan.totalCost).toBe(625_000);

    const pCommit = commitRoadPlan(sim, terrain, pPlan, now);
    if (!pCommit.ok) throw new Error('P-shape commit failed');
    expect(pCommit.syncDelta.roadsRemove).toEqual([segAId, segBId]);
    const pSync = harness.push(pCommit.syncDelta, now);
    expect(pSync.adjustDelta).toBe(0);
    expect(pSync.audit.clipped).toBe(false);
    expect(harness.getState().serverMoney).toBe(sim.money);

    // 2) 10 秒内撤销恢复 segA 与 segB：交点双凭证出桶归零，同步零纠偏
    now += 4_000;
    const undoRes = undoLastAction(sim, pCommit.undoRecord, now);
    if (!undoRes.ok) throw new Error('P-shape undo failed');
    const undoSync = harness.push(undoRes.syncDelta, now);
    expect(undoSync.adjustDelta).toBe(0);
    expect(undoSync.audit.clipped).toBe(false);
    expect(harness.getState().serverMoney).toBe(sim.money);
    expect(harness.getState().verified.roads.find((r) => r.id === segAId)?.tiles).toHaveLength(4);
    expect(harness.getState().verified.roads.find((r) => r.id === segBId)?.tiles).toHaveLength(4);

    // 3) 反作弊检验：仅删 1 条已核地面高速却在交点上报 2 条互相垂直的地面高速升级子段，服务端准确扣回 35,000
    const singleRoadState = createEmptyVerifiedState();
    singleRoadState.roads = [
      {
        id: 1,
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(8, 10), tileIndexOf(9, 10), tileIndexOf(10, 10), tileIndexOf(11, 10)],
        length: 4,
      },
    ];
    const cheatNow = BASE_TIME + 10_000;
    const cheatRes = verifySyncBatch({
      verifiedState: singleRoadState,
      cityMeta: makeCityMeta({ level: 8, lastSyncAt: cheatNow }),
      request: makeSyncRequest({
        syncSeq: 0,
        moneyDelta: -250_000,
        expenseReported: 250_000,
        changes: {
          ...emptyChanges(),
          roadsRemove: [1],
          roadsUpsert: [
            {
              id: 2,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
              length: 2,
            },
            {
              id: 3,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(10, 9), tileIndexOf(10, 10), tileIndexOf(10, 11)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 101,
              objectId: 2,
              kind: 'upgrade',
              fromLevel: 3,
              toLevel: 4,
              paid: 100_000,
              startedAt: cheatNow,
              finishAt: cheatNow + 120_000,
              undoUntil: cheatNow + 10_000,
            },
            {
              id: 102,
              objectId: 3,
              kind: 'upgrade',
              fromLevel: 3,
              toLevel: 4,
              paid: 150_000,
              startedAt: cheatNow,
              finishAt: cheatNow + 120_000,
              undoUntil: cheatNow + 10_000,
            },
          ],
        },
      }),
      serverNow: cheatNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(cheatRes.audit.clipped).toBe(true);
    expect(cheatRes.audit.reasons).toContain('EXPENSE_UNDERREPORTED');
    // 除交点复用被扣 35,000 外，未曾存在过的 (10,9) 与 (10,11) 也各需补 35,000；
    // 再单独验证仅交点 (10,10) 重复消费的纯 35,000 差额场景
    expect(cheatRes.adjustDelta).toBe(-3 * 35_000);

    const exactCrossCheatState = createEmptyVerifiedState();
    exactCrossCheatState.roads = [
      {
        id: 1,
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
        length: 2,
      },
      {
        id: 2,
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(10, 9)],
        length: 1,
      },
      {
        id: 3,
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(10, 11)],
        length: 1,
      },
    ];
    const exactCheatRes = verifySyncBatch({
      verifiedState: exactCrossCheatState,
      cityMeta: makeCityMeta({ level: 8, lastSyncAt: cheatNow }),
      request: makeSyncRequest({
        syncSeq: 0,
        moneyDelta: -250_000,
        expenseReported: 250_000,
        changes: {
          ...emptyChanges(),
          roadsRemove: [1, 2, 3],
          roadsUpsert: [
            {
              id: 10,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
              length: 2,
            },
            {
              id: 11,
              grade: 'highway',
              elevated: false,
              tiles: [tileIndexOf(10, 9), tileIndexOf(10, 10), tileIndexOf(10, 11)],
              length: 3,
            },
          ],
          constructionsUpsert: [
            {
              id: 201,
              objectId: 10,
              kind: 'upgrade',
              fromLevel: 3,
              toLevel: 4,
              paid: 100_000,
              startedAt: cheatNow,
              finishAt: cheatNow + 120_000,
              undoUntil: cheatNow + 10_000,
            },
            {
              id: 202,
              objectId: 11,
              kind: 'upgrade',
              fromLevel: 3,
              toLevel: 4,
              paid: 150_000,
              startedAt: cheatNow,
              finishAt: cheatNow + 120_000,
              undoUntil: cheatNow + 10_000,
            },
          ],
        },
      }),
      serverNow: cheatNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(exactCheatRes.audit.clipped).toBe(true);
    expect(exactCheatRes.audit.reasons).toContain('EXPENSE_UNDERREPORTED');
    expect(exactCheatRes.adjustDelta).toBe(-35_000);
  });

  it('同格历史凭证桶按最高合法抵扣额优先弹出，等额时优先无预算上限完整凭证且不受入桶顺序影响', () => {
    const terrain = createFlatTestTerrain();
    const tile = tileIndexOf(20, 20);
    const tile2 = tileIndexOf(21, 20);
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    const fourLane = BALANCE_CONFIG_V1.money.transportInfra.fourLaneRoad.buildCost; // 10_000

    // 1) 同桶混存封顶四车道 (budget=8_000) 与完整两车道 (4_000)，无论谁先入桶均优先给出 8_000 抵扣
    for (const cancelledFirst of [true, false]) {
      const credits: RemovedRoadTileCreditMap = new Map();
      const budgetSeg: SyncRoadSegment = {
        id: 1,
        grade: 'four_lane',
        elevated: false,
        tiles: [tile],
        length: 1,
      };
      const twoLaneSeg: SyncRoadSegment = {
        id: 2,
        grade: 'two_lane',
        elevated: false,
        tiles: [tile],
        length: 1,
      };
      if (cancelledFirst) {
        recordCancelledBuildRoadTileCredits(budgetSeg, 8_000, credits);
        recordRemovedRoadTileCredits(twoLaneSeg, credits);
      } else {
        recordRemovedRoadTileCredits(twoLaneSeg, credits);
        recordCancelledBuildRoadTileCredits(budgetSeg, 8_000, credits);
      }
      const res = verifySingleRoadUpsert({
        road: { id: 10, grade: 'four_lane', elevated: false, tiles: [tile], length: 1 },
        prev: undefined,
        cityLevel: 8,
        terrain,
        occupancy: new MutableRoadOccupancy([]),
        removedCredits: credits,
        config: BALANCE_CONFIG_V1,
      });
      expect(res.accepted).toBe(true);
      if (res.accepted) {
        expect(res.costFloor).toBe(fourLane - 8_000);
      }
    }

    // 2) 同桶混存共享预算四车道 (budget=10_000 覆盖 tile & tile2) 与完整四车道 (tile)：
    //    先在 tile 上弹出无上限完整凭证，保留共享预算 10_000 供 tile2 使用，总造价差为 0
    const tieCredits: RemovedRoadTileCreditMap = new Map();
    recordCancelledBuildRoadTileCredits(
      { id: 3, grade: 'four_lane', elevated: false, tiles: [tile, tile2], length: 2 },
      fourLane,
      tieCredits,
    );
    recordRemovedRoadTileCredits(
      { id: 4, grade: 'four_lane', elevated: false, tiles: [tile], length: 1 },
      tieCredits,
    );
    const resBoth = verifySingleRoadUpsert({
      road: { id: 11, grade: 'four_lane', elevated: false, tiles: [tile, tile2], length: 2 },
      prev: undefined,
      cityLevel: 8,
      terrain,
      occupancy: new MutableRoadOccupancy([]),
      removedCredits: tieCredits,
      config: BALANCE_CONFIG_V1,
    });
    expect(resBoth.accepted).toBe(true);
    if (resBoth.accepted) {
      expect(resBoth.costFloor).toBe(0);
    }

    // 3) 预算耗尽后回退至剩余完整两车道凭证
    const exhaustedCredits: RemovedRoadTileCreditMap = new Map();
    recordCancelledBuildRoadTileCredits(
      { id: 5, grade: 'four_lane', elevated: false, tiles: [tile, tile2], length: 2 },
      fourLane,
      exhaustedCredits,
    );
    recordRemovedRoadTileCredits(
      { id: 6, grade: 'two_lane', elevated: false, tiles: [tile2], length: 1 },
      exhaustedCredits,
    );
    const resFallback = verifySingleRoadUpsert({
      road: { id: 12, grade: 'four_lane', elevated: false, tiles: [tile, tile2], length: 2 },
      prev: undefined,
      cityLevel: 8,
      terrain,
      occupancy: new MutableRoadOccupancy([]),
      removedCredits: exhaustedCredits,
      config: BALANCE_CONFIG_V1,
    });
    expect(resFallback.accepted).toBe(true);
    if (resFallback.accepted) {
      expect(resFallback.costFloor).toBe(fourLane - twoLane);
    }
  });

  it('离线合批续接水平地面高速并局部升级交叉垂直高速中段时，交点凭证不被空耗且同步零纠偏', () => {
    const terrain = createFlatTestTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const sim = createCitySimState({ level: 8, money: 50_000_000 });
    const harness = createSimSyncServerHarness({ level: 8, initialMoney: 50_000_000, terrain });
    let now = BASE_TIME + 1_000;

    // 1) 建立既有水平地面高速 segH = [(8,10),(9,10),(10,10)] 与垂直地面高速 segV = [(10,8)..(10,12)]
    const segHCommit = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 8, y: 10 },
          { x: 10, y: 10 },
        ],
      }),
      now,
    );
    if (!segHCommit.ok) throw new Error('segH commit failed');
    expect(harness.push(segHCommit.syncDelta, now).adjustDelta).toBe(0);
    now += 300_000;
    scheduler.tick(sim, now);

    now += 2_000;
    const segVCommit = commitRoadPlan(
      sim,
      terrain,
      previewRoadPlan(sim, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 8 },
          { x: 10, y: 12 },
        ],
      }),
      now,
    );
    if (!segVCommit.ok) throw new Error('segV commit failed');
    const segVId = segVCommit.createdRoadIds[0] ?? 0;
    expect(harness.push(segVCommit.syncDelta, now).adjustDelta).toBe(0);
    now += 3_000_000;
    scheduler.tick(sim, now);

    // 2) 离线同批操作 A：从 segH 端点向东续接 [(10,10),(11,10),(12,10)]（实付 70,000）
    now += 2_000;
    const extPlan = previewRoadPlan(sim, terrain, {
      grade: 'highway',
      elevated: false,
      waypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
      ],
    });
    expect(extPlan.valid).toBe(true);
    expect(extPlan.roadCost).toBe(70_000);
    const extCommit = commitRoadPlan(sim, terrain, extPlan, now);
    if (!extCommit.ok) throw new Error('segH extension commit failed');
    expect(extCommit.syncDelta.expenseReported).toBe(70_000);
    expect(extCommit.syncDelta.roadsUpsert[0]?.tiles).toEqual([
      tileIndexOf(10, 10),
      tileIndexOf(11, 10),
      tileIndexOf(12, 10),
    ]);

    // 3) 离线同批操作 B：将 segV 中段 (10,9)-(10,10)-(10,11) 局部升级为高架（实付 150,000）
    const upgPlan = previewRoadPlan(sim, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 10, y: 9 },
        { x: 10, y: 11 },
      ],
    });
    expect(upgPlan.valid).toBe(true);
    expect(upgPlan.roadCost).toBe(150_000);
    const upgCommit = commitRoadPlan(sim, terrain, upgPlan, now);
    if (!upgCommit.ok) throw new Error('segV partial upgrade commit failed');
    expect(upgCommit.syncDelta.expenseReported).toBe(150_000);
    expect(upgCommit.syncDelta.roadsRemove).toContain(segVId);

    // 4) 合并两步离线增量为单批上报：road1 排在 segV 拆分升级段之前，交点 (10,10) 既有 segH 静态抵扣不应空耗 segV 凭证
    const mergedDelta: SimSyncDelta = {
      moneyDelta: extCommit.syncDelta.moneyDelta + upgCommit.syncDelta.moneyDelta,
      expenseReported: extCommit.syncDelta.expenseReported + upgCommit.syncDelta.expenseReported,
      roadsUpsert: [...extCommit.syncDelta.roadsUpsert, ...upgCommit.syncDelta.roadsUpsert],
      roadsRemove: [...extCommit.syncDelta.roadsRemove, ...upgCommit.syncDelta.roadsRemove],
      objectsUpsert: [...extCommit.syncDelta.objectsUpsert, ...upgCommit.syncDelta.objectsUpsert],
      objectsRemove: [...extCommit.syncDelta.objectsRemove, ...upgCommit.syncDelta.objectsRemove],
      buildingsUpsert: [
        ...extCommit.syncDelta.buildingsUpsert,
        ...upgCommit.syncDelta.buildingsUpsert,
      ],
      buildingsRemove: [
        ...extCommit.syncDelta.buildingsRemove,
        ...upgCommit.syncDelta.buildingsRemove,
      ],
      constructionsUpsert: [
        ...extCommit.syncDelta.constructionsUpsert,
        ...upgCommit.syncDelta.constructionsUpsert,
      ],
      cancelledConstructionIds: [
        ...extCommit.syncDelta.cancelledConstructionIds,
        ...upgCommit.syncDelta.cancelledConstructionIds,
      ],
      clearedForestTiles:
        extCommit.syncDelta.clearedForestTiles + upgCommit.syncDelta.clearedForestTiles,
    };
    const mergedSync = harness.push(mergedDelta, now);
    expect(mergedSync.adjustDelta).toBe(0);
    expect(mergedSync.audit.clipped).toBe(false);
    expect(harness.getState().serverMoney).toBe(sim.money);
  });

  it('同桶普通路混合凭证优先消耗低规格并保留高规格，且封顶凭证不高于既有同层造价时不弹出', () => {
    const terrain = createFlatTestTerrain();
    const tile = tileIndexOf(20, 20);
    const tile2 = tileIndexOf(21, 20);
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    const fourLane = BALANCE_CONFIG_V1.money.transportInfra.fourLaneRoad.buildCost; // 10_000
    const now = BASE_TIME + 5_000;

    // 1) 同格同时移除已核 two_lane (4,000) 与 four_lane (10,000)，无论入桶顺序如何：
    //    先 roadsUpsert two_lane 优先弹出 two_lane 凭证，保留 four_lane 凭证供后续 four_lane 使用，总差价为 0
    for (const removeOrder of [
      [1, 2],
      [2, 1],
    ]) {
      const state = createEmptyVerifiedState();
      state.roads = [
        { id: 1, grade: 'two_lane', elevated: false, tiles: [tile], length: 1 },
        { id: 2, grade: 'four_lane', elevated: false, tiles: [tile], length: 1 },
      ];
      const res = verifySyncBatch({
        verifiedState: state,
        cityMeta: makeCityMeta({ level: 8, money: 500_000, lastSyncAt: now }),
        request: makeSyncRequest({
          syncSeq: 0,
          moneyDelta: 0,
          expenseReported: 0,
          changes: {
            ...emptyChanges(),
            roadsRemove: removeOrder,
            roadsUpsert: [
              { id: 10, grade: 'two_lane', elevated: false, tiles: [tile], length: 1 },
              { id: 11, grade: 'four_lane', elevated: false, tiles: [tile], length: 1 },
            ],
          },
        }),
        serverNow: now,
        newlyAppliedCredits: [],
        terrain,
      });
      expect(res.minExpense).toBe(0);
      expect(res.adjustDelta).toBe(0);
      expect(res.audit.clipped).toBe(false);
    }

    // 2) 封顶预算凭证未能严格超过既有同层静态抵扣 (existingStaticUnitCost = 4,000) 时不弹出、不扣预算
    for (const cappedBudget of [3_000, twoLane]) {
      for (const useTerrain of [true, false]) {
        const credits: RemovedRoadTileCreditMap = new Map();
        recordCancelledBuildRoadTileCredits(
          { id: 3, grade: 'four_lane', elevated: false, tiles: [tile, tile2], length: 2 },
          cappedBudget,
          credits,
        );
        const occupancy = new MutableRoadOccupancy([
          { id: 4, grade: 'two_lane', elevated: false, tiles: [tile], length: 1 },
        ]);
        const keyTile = roadLayerTileKey('four_lane', false, tile);

        const firstRes = verifySingleRoadUpsert({
          road: { id: 20, grade: 'four_lane', elevated: false, tiles: [tile], length: 1 },
          prev: undefined,
          cityLevel: 8,
          terrain: useTerrain ? terrain : undefined,
          occupancy,
          removedCredits: credits,
          config: BALANCE_CONFIG_V1,
        });
        expect(firstRes.accepted).toBe(true);
        if (firstRes.accepted) {
          expect(firstRes.costFloor).toBe(fourLane - twoLane);
        }
        // tile 桶内凭证未被弹出
        expect(credits.get(keyTile)?.length).toBe(1);

        // 完整共享预算仍可用于空格 tile2 的四车道建设
        const secondRes = verifySingleRoadUpsert({
          road: { id: 21, grade: 'four_lane', elevated: false, tiles: [tile2], length: 1 },
          prev: undefined,
          cityLevel: 8,
          terrain: useTerrain ? terrain : undefined,
          occupancy,
          removedCredits: credits,
          config: BALANCE_CONFIG_V1,
        });
        expect(secondRes.accepted).toBe(true);
        if (secondRes.accepted) {
          expect(secondRes.costFloor).toBe(fourLane - cappedBudget);
        }
      }
    }
  });

  it('无 active 市政厅时拦截分税请求并记 TAX_SPLIT_LOCKED，建成市政厅后放行四类分税', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const state = createEmptyVerifiedState();
    state.buildings = [makeResBuilding({ id: 1, residentsByEdu: [16, 0, 0, 0] })];
    state.totals.totalPopulation = 16;

    // 1. 无市政厅时上报四类不一致税率 -> 统一按 residential('low') 生效并记 TAX_SPLIT_LOCKED
    const resLocked = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({
        level: 2,
        taxByClass: {
          residential: 'low',
          commercial: 'low',
          industrial: 'low',
          agricultural: 'low',
        },
      }),
      request: makeSyncRequest({
        protocolVersion: 9,
        taxByClass: {
          residential: 'low',
          commercial: 'high',
          industrial: 'high',
          agricultural: 'normal',
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(resLocked.effectiveTaxByClass).toEqual({
      residential: 'low',
      commercial: 'low',
      industrial: 'low',
      agricultural: 'low',
    });
    expect(resLocked.audit.reasons).toContain('TAX_SPLIT_LOCKED');

    // 2. 拥有 active 市政厅后放行四类分开调税
    const stateWithHall = createEmptyVerifiedState();
    stateWithHall.objects = [
      makeFacility({
        id: 80,
        kind: 'reward_building',
        subtype: 'city_hall',
        anchorX: 10,
        anchorY: 10,
        width: 3,
        depth: 3,
        status: 'active',
        startedAt: 0,
        finishAt: 0,
      }),
    ];
    const resAllowed = verifySyncBatch({
      verifiedState: stateWithHall,
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        protocolVersion: 9,
        taxByClass: {
          residential: 'low',
          commercial: 'high',
          industrial: 'normal',
          agricultural: 'high',
        },
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(resAllowed.effectiveTaxByClass).toEqual({
      residential: 'low',
      commercial: 'high',
      industrial: 'normal',
      agricultural: 'high',
    });
    expect(resAllowed.audit.reasons).not.toContain('TAX_SPLIT_LOCKED');
  });

  it('起止资金均为负时经验人口项上限归零，且升级奖励与其翻倍不计入经验上限', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS;
    const state = createEmptyVerifiedState();
    state.buildings = [makeResBuilding({ id: 1, residentsByEdu: [100, 0, 0, 0] })];
    state.totals.totalPopulation = 100;

    const credits: PendingCredit[] = [
      {
        id: 'level_reward:p1_2',
        seq: 2,
        source: 'level_reward',
        sourceId: 'p1_2',
        amount: 1_500_000,
        gameDate: 1,
        createdAt: BASE_TIME,
      },
      {
        id: 'level_reward_double:p1_2',
        seq: 3,
        source: 'level_reward_double',
        sourceId: 'p1_2',
        amount: 1_500_000,
        gameDate: 1,
        createdAt: BASE_TIME + 5_000,
      },
      {
        id: 'toll:p1_1_1',
        seq: 4,
        source: 'toll',
        sourceId: 'p1_1_1',
        amount: 1_000_000, // 仅过路费算经验：1_000_000 * 30 / 1_000_000 = 30
        gameDate: 1,
        createdAt: BASE_TIME + 10_000,
      },
    ];

    // 起始 -10,000,000，加 4,000,000 入账后仍为 -6,000,000（起止均为负）-> 人口项上限必须为 0
    const resNeg = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2, money: -10_000_000 }),
      request: makeSyncRequest({ protocolVersion: 9, xpDelta: 999, creditsApplied: 4 }),
      serverNow,
      newlyAppliedCredits: credits,
    });
    expect(resNeg.nextMoney).toBe(-6_000_000);
    expect(resNeg.maxXpDelta).toBe(30);
    expect(resNeg.verifiedXpDelta).toBe(30);
    expect(resNeg.audit.reasons).toContain('XP_DELTA_CAPPED');
  });

  it('已核连路市政服务中心使常规维护费下限打 8 折，自身奖励建筑维护费不打折', () => {
    const serverNow = BASE_TIME + 24 * MINUTE_MS; // 离线门槛超过？用 2 分钟在线测
    const onlineNow = BASE_TIME + 2 * MINUTE_MS;
    const road: SyncRoadSegment = {
      id: 1,
      grade: 'four_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(10 + i, 20)),
      length: 10,
    };
    const waterPlant = makeFacility({
      id: 2,
      kind: 'utility_plant',
      subtype: 'waterPlant',
      level: 2,
      anchorX: 10,
      anchorY: 21,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    const civic = makeFacility({
      id: 3,
      kind: 'reward_building',
      subtype: 'civic_service_center',
      level: 1,
      anchorX: 14,
      anchorY: 21,
      width: 4,
      depth: 4,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });

    const baseState = createEmptyVerifiedState();
    baseState.roads = [road];
    baseState.objects = [waterPlant];
    baseState.totals.hourlyMaintenanceFloor = 1_000_000;
    const withCivicState = createEmptyVerifiedState();
    withCivicState.roads = [road];
    withCivicState.objects = [waterPlant, civic];
    withCivicState.totals.hourlyMaintenanceFloor = 1_000_000;

    const resNoCivic = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({ clientSentAt: onlineNow }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });
    const resWithCivic = verifySyncBatch({
      verifiedState: withCivicState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({ clientSentAt: onlineNow }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });

    // 10 格四车道 12,000 + 2 级水厂 156,000 = 168,000/日 -> 无市政服务中心 7,000/小时
    expect(resNoCivic.nextVerifiedState.totals.hourlyMaintenanceFloor).toBe(7_000);
    // 有市政服务中心：常规 168,000 * 0.8 = 134,400 + 奖励 3,600,000 = 3,734,400/日 -> 155,600/小时
    expect(resWithCivic.nextVerifiedState.totals.hourlyMaintenanceFloor).toBe(155_600);
    expect(serverNow).toBeGreaterThan(onlineNow);
  });

  it('拆除市政厅同批平滑归并税率且不误报 TAX_SPLIT_LOCKED，无市政厅重报仍记审计，v8 缺省税率亦平滑归并', () => {
    const onlineNow = BASE_TIME + 2 * MINUTE_MS;
    const splitTax = {
      residential: 'high' as const,
      commercial: 'low' as const,
      industrial: 'normal' as const,
      agricultural: 'low' as const,
    };
    const unifiedHigh = {
      residential: 'high' as const,
      commercial: 'high' as const,
      industrial: 'high' as const,
      agricultural: 'high' as const,
    };
    const cityHall = makeFacility({
      id: 500,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 2,
      anchorX: 120,
      anchorY: 120,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });

    // 1. 本批前有生效市政厅、本批拆除市政厅且上报分税 -> 平滑归并为 residential 档，不记 TAX_SPLIT_LOCKED
    const stateWithHall = createEmptyVerifiedState();
    stateWithHall.objects = [cityHall];
    const demolishRes = verifySyncBatch({
      verifiedState: stateWithHall,
      cityMeta: makeCityMeta({ level: 2, taxByClass: splitTax }),
      request: makeSyncRequest({
        clientSentAt: onlineNow,
        taxByClass: splitTax,
        changes: { ...emptyChanges(), objectsRemove: [500] },
      }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });
    expect(demolishRes.effectiveTaxByClass).toEqual(unifiedHigh);
    expect(demolishRes.audit.reasons).not.toContain('TAX_SPLIT_LOCKED');

    // 2. 本批前已无生效市政厅、仍上报非统一 taxByClass -> 照常记录 TAX_SPLIT_LOCKED 并归并
    const lockedRes = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({ clientSentAt: onlineNow, taxByClass: splitTax }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });
    expect(lockedRes.effectiveTaxByClass).toEqual(unifiedHigh);
    expect(lockedRes.audit.reasons).toContain('TAX_SPLIT_LOCKED');

    // 3. v8 客户端不传 taxByClass、无生效市政厅但 cityMeta.taxByClass 非统一 -> 平滑归并为 residential 档且不误报
    const v8Res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 2, taxByClass: splitTax }),
      request: makeSyncRequest({ clientSentAt: onlineNow }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });
    expect(v8Res.effectiveTaxByClass).toEqual(unifiedHigh);
    expect(v8Res.audit.reasons).not.toContain('TAX_SPLIT_LOCKED');
  });

  it('调税窗口 high→low / normal→low 反归一化按窗口最高倍率计，绝不把 verifiedTaxByClass 虚增到 166.7%', () => {
    const onlineNow = BASE_TIME + 2 * MINUTE_MS;
    const state = createEmptyVerifiedState();
    state.zonePatches = makeRectZonePatches({
      x: 50,
      y: 50,
      width: 10,
      depth: 4,
      zone: 'agricultural',
    });
    state.buildings = [
      makeResBuilding({
        id: 1,
        type: 'residential',
        category: 'residential',
        residentsByEdu: [400, 0, 0, 0],
        jobsByStars: [0, 0, 0, 0],
      }),
      makeResBuilding({
        id: 2,
        type: 'commercial',
        anchorX: 14,
        anchorY: 10,
        category: 'daily_goods',
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [200, 0, 0, 0],
      }),
      makeResBuilding({
        id: 3,
        type: 'industrial',
        anchorX: 18,
        anchorY: 10,
        category: 'mineral',
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [200, 0, 0, 0],
      }),
    ];
    state.totals.totalPopulation = 400;
    state.totals.commercialJobsByStars = [200, 0, 0, 0];
    state.totals.industrialJobsByStars = [200, 0, 0, 0];
    state.totals.agriculturalTiles = 40;

    const allHigh = {
      residential: 'high' as const,
      commercial: 'high' as const,
      industrial: 'high' as const,
      agricultural: 'high' as const,
    };
    const allNormal = {
      residential: 'normal' as const,
      commercial: 'normal' as const,
      industrial: 'normal' as const,
      agricultural: 'normal' as const,
    };
    const allLow = {
      residential: 'low' as const,
      commercial: 'low' as const,
      industrial: 'low' as const,
      agricultural: 'low' as const,
    };

    // 基准：全程正常税率上报满额税
    const hugeTax = {
      residential: 99_999_999,
      commercial: 99_999_999,
      industrial: 99_999_999,
      agricultural: 99_999_999,
    };
    const normalRes = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2, taxByClass: allNormal }),
      request: makeSyncRequest({
        clientSentAt: onlineNow,
        taxByClass: allNormal,
        taxReportedByClass: hugeTax,
      }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });

    // 攻击场景 1：窗口起初 high，本批降到 low，同时上报按 high 放行的满额税
    const highToLowRes = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2, taxByClass: allHigh }),
      request: makeSyncRequest({
        clientSentAt: onlineNow,
        taxByClass: allLow,
        taxReportedByClass: hugeTax,
      }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });
    expect(highToLowRes.effectiveTaxByClass).toEqual(allLow);
    expect(highToLowRes.cappedTaxByClass.residential).toBeGreaterThan(
      normalRes.cappedTaxByClass.residential,
    );
    // 反归一化按 max(12500, 7500) = 12500，不得超出正常税率上限（绝不会出现 166.7% 虚增）
    for (const cls of ['residential', 'commercial', 'industrial', 'agricultural'] as const) {
      expect(highToLowRes.cappedTaxByClass[cls]).toBeGreaterThan(0);
      expect(highToLowRes.nextVerifiedTaxByClass[cls]).toBeLessThanOrEqual(
        normalRes.nextVerifiedTaxByClass[cls],
      );
      expect(highToLowRes.nextVerifiedTaxByClass[cls]).toBe(
        Math.floor((highToLowRes.cappedTaxByClass[cls] * 10_000) / 12_500),
      );
    }

    // 攻击场景 2：窗口起初 normal，本批降到 low，反归一化按 max(10000, 7500) = 10000（绝不出现 133.3% 虚增）
    const normalToLowRes = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 2, taxByClass: allNormal }),
      request: makeSyncRequest({
        clientSentAt: onlineNow,
        taxByClass: allLow,
        taxReportedByClass: hugeTax,
      }),
      serverNow: onlineNow,
      newlyAppliedCredits: [],
    });
    for (const cls of ['residential', 'commercial', 'industrial', 'agricultural'] as const) {
      expect(normalToLowRes.cappedTaxByClass[cls]).toBeGreaterThan(0);
      expect(normalToLowRes.nextVerifiedTaxByClass[cls]).toBe(
        normalRes.nextVerifiedTaxByClass[cls],
      );
    }
  });

  it('安全防作弊 1：无对外通道的城市伪造 4★ 高科技/办公与 3★ 农业满税必被截断，矿产保底 1★ 与商场不被误裁，有高售出率地区结算放行合法税收', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS; // 2 游戏小时
    const state = createEmptyVerifiedState();
    state.objects = [
      {
        id: 90,
        kind: 'reward_building',
        subtype: 'agri_tech_park',
        level: 1,
        anchorX: 50,
        anchorY: 50,
        width: 3,
        depth: 3,
        status: 'active',
        startedAt: BASE_TIME - 100_000,
        finishAt: BASE_TIME - 10_000,
      },
    ];
    state.buildings = [
      makeResBuilding({ id: 1, residentsByEdu: [10, 0, 0, 0] }), // 仅 10 人，本地高星需求极低
      {
        id: 2,
        type: 'industrial',
        anchorX: 20,
        anchorY: 10,
        width: 4,
        depth: 4,
        doorRoadId: 100,
        category: 'highTech',
        variant: 0,
        styleSeed: 2,
        growthCount: 1,
        density: 'high',
        stars: 4,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [40, 50, 50, 60], // 200 岗，4★ 高科技日供应 320
        status: 'active',
        statusSince: BASE_TIME,
      },
      {
        id: 3,
        type: 'commercial',
        anchorX: 30,
        anchorY: 10,
        width: 4,
        depth: 3,
        doorRoadId: 100,
        category: 'fintech',
        variant: 0,
        styleSeed: 3,
        growthCount: 1,
        density: 'high',
        stars: 4,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [40, 50, 50, 60], // 200 岗，4★ 办公日供应 400
        status: 'active',
        statusSince: BASE_TIME,
      },
      {
        id: 4,
        type: 'agricultural',
        anchorX: 40,
        anchorY: 10,
        width: 8,
        depth: 8,
        doorRoadId: 100,
        category: 'orchard',
        variant: 0,
        styleSeed: 4,
        growthCount: 1,
        density: 'low',
        stars: 3,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [16, 0, 0, 0], // 64 格 3★ 果园（含农业科技园加成日产 1036）
        status: 'active',
        statusSince: BASE_TIME,
      },
    ];
    state.totals = {
      ...state.totals,
      residentsByEdu: [10, 0, 0, 0],
      totalPopulation: 10,
      commercialJobsByStars: [40, 50, 50, 60],
      industrialJobsByStars: [40, 50, 50, 60],
      agriculturalJobsByStars: [16, 0, 0, 0],
      agriculturalTiles: 64,
    };

    // 2 游戏小时满星税（商业 200×4×1200×2/24 = 80_000；工业同 80_000；农业 1036×3×72×2/24 = 18_648）
    const forgedFullCom = 80_000;
    const forgedFullInd = 80_000;
    const forgedFullAgr = 18_648;

    // 1. 无对外通道（ports 为空且无对外交通枢纽），攻击者上报 100% 满星税收 -> 必须被显著截断并产生负 adjustDelta
    const noChannelRes = verifySyncBatch({
      verifiedState: state,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: forgedFullCom,
          industrial: forgedFullInd,
          agricultural: forgedFullAgr,
        },
        moneyDelta: forgedFullCom + forgedFullInd + forgedFullAgr,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(noChannelRes.maxTaxByClass.commercial).toBeLessThan(forgedFullCom / 4);
    expect(noChannelRes.maxTaxByClass.industrial).toBeLessThan(forgedFullInd / 4);
    expect(noChannelRes.maxTaxByClass.agricultural).toBeLessThan(forgedFullAgr / 3);
    expect(noChannelRes.adjustDelta).toBeLessThan(0);
    expect(noChannelRes.audit.reasons).toContain('TAX_CAPPED_COMMERCIAL');
    expect(noChannelRes.audit.reasons).toContain('TAX_CAPPED_INDUSTRIAL');
    expect(noChannelRes.audit.reasons).toContain('TAX_CAPPED_AGRICULTURAL');

    // 2. 验证 2★ 矿产保底 1★（无对外通道时不低于 1★ 但无法伪造 2★ 满税）与 4★ 商场不依赖对外通道放行满税
    const mineralAndMallState = createEmptyVerifiedState();
    mineralAndMallState.buildings = [
      {
        id: 11,
        type: 'industrial',
        anchorX: 10,
        anchorY: 10,
        width: 3,
        depth: 3,
        doorRoadId: 100,
        category: 'mineral',
        variant: 0,
        styleSeed: 11,
        growthCount: 1,
        density: 'low',
        stars: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [50, 50, 0, 0], // 100 岗 2★ 矿产
        status: 'active',
        statusSince: BASE_TIME,
      },
      {
        id: 12,
        type: 'commercial',
        anchorX: 20,
        anchorY: 10,
        width: 3,
        depth: 3,
        doorRoadId: 100,
        category: 'hospitality',
        variant: 0,
        styleSeed: 12,
        growthCount: 1,
        density: 'high',
        stars: 4,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [20, 25, 25, 30], // 100 岗 4★ 商场
        status: 'active',
        statusSince: BASE_TIME,
      },
    ];
    mineralAndMallState.totals.industrialJobsByStars = [50, 50, 0, 0];
    mineralAndMallState.totals.commercialJobsByStars = [20, 25, 25, 30];
    const mineralFloorTax2h = 10_000; // 100 × 1★ × 1200 × 2/24
    const mallFullTax2h = 40_000; // 100 × 4★ × 1200 × 2/24
    const mmRes = verifySyncBatch({
      verifiedState: mineralAndMallState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: mallFullTax2h,
          industrial: mineralFloorTax2h,
          agricultural: 0,
        },
        moneyDelta: mallFullTax2h + mineralFloorTax2h,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(mmRes.maxTaxByClass.industrial).toBe(mineralFloorTax2h);
    expect(mmRes.maxTaxByClass.commercial).toBe(mallFullTax2h);
    expect(mmRes.adjustDelta).toBe(0);

    // 3. 已接入地区结算且具有 900‰ 售出率时：合法 90% 税不被截断，超报 100% 满星税仍被截断；缺失键不放行 1000‰
    const settledState: VerifiedCityState = {
      ...state,
      objects: [
        ...state.objects,
        {
          id: 91,
          kind: 'transport_facility',
          subtype: 'internationalAirport',
          level: 2,
          anchorX: 70,
          anchorY: 70,
          width: 10,
          depth: 8,
          status: 'active',
          startedAt: BASE_TIME - 100_000,
          finishAt: BASE_TIME - 10_000,
        },
      ],
      saleCaps: {
        latestRegionGameDate: 6,
        ratesMilli: {
          'highTech:4': 900,
          'officeService:4': 900,
          // 故意缺失 agriculture:3，验证已接入结算时缺失键按 0‰ 处理而非 1000‰
        },
      },
    };
    const honestCom900 = Math.floor((forgedFullCom * 900) / 1_000);
    const honestInd900 = Math.floor((forgedFullInd * 900) / 1_000);
    const settledHonest = verifySyncBatch({
      verifiedState: settledState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: honestCom900,
          industrial: honestInd900,
          agricultural: 0,
        },
        moneyDelta: honestCom900 + honestInd900,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(settledHonest.adjustDelta).toBe(0);
    expect(settledHonest.audit.reasons).not.toContain('TAX_CAPPED_COMMERCIAL');
    expect(settledHonest.audit.reasons).not.toContain('TAX_CAPPED_INDUSTRIAL');
    // 缺失键 agriculture:3 外部上限 0‰，农业税上限远低于 3★ 满税
    expect(settledHonest.maxTaxByClass.agricultural).toBeLessThan(forgedFullAgr / 3);

    // 尝试在 900‰ 地区结算下仍伪造 100% 满星高科技税 -> 被精准截断在 900‰
    const settledCheat = verifySyncBatch({
      verifiedState: settledState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: forgedFullInd,
          agricultural: 0,
        },
        moneyDelta: forgedFullInd,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(settledCheat.cappedTaxByClass.industrial).toBe(honestInd900);
    expect(settledCheat.adjustDelta).toBe(honestInd900 - forgedFullInd);
  });

  it('安全防作弊 2：按 saleCapHistory 三阶分档权重核验税上限，禁止 4★ 仅卖本地区/全国时虚报 4★ 满税', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS; // 2 游戏小时
    const buildHighTechState = (
      tierRates: { regionalMilli: number; nationalMilli: number; foreignMilli: number },
      extraBuildings: SyncBuilding[] = [],
    ): VerifiedCityState => {
      const s = createEmptyVerifiedState();
      s.buildings = [
        {
          id: 2,
          type: 'industrial',
          anchorX: 20,
          anchorY: 10,
          width: 4,
          depth: 4,
          doorRoadId: 100,
          category: 'highTech',
          variant: 0,
          styleSeed: 2,
          growthCount: 1,
          density: 'high',
          stars: 4,
          residentsByEdu: [0, 0, 0, 0],
          jobsByStars: [40, 50, 50, 60], // 200 岗 4★ 高科技
          status: 'active',
          statusSince: BASE_TIME,
        },
        ...extraBuildings,
      ];
      s.totals.industrialJobsByStars = [40, 50, 50, 60];
      s.ports = [{ pairId: 'pair_e', kind: 'highway', side: 'a' }];
      s.saleCapHistory = [
        {
          gameDate: 5,
          tierSaleRates: {
            'highTech:4': tierRates,
          },
        },
      ];
      s.saleCaps = {
        latestRegionGameDate: 5,
        ratesMilli: {
          'highTech:4': Math.min(
            1_000,
            tierRates.regionalMilli + tierRates.nationalMilli + tierRates.foreignMilli,
          ),
        },
      };
      return s;
    };

    // 200 岗 × 1200 分/日 × (2/24)：1★=20_000，2★=40_000，3★=60_000，4★=80_000
    const taxAt2Star = 40_000;
    const taxAt3Star = 60_000;
    const taxAt4Star = 80_000;

    // 1. 4★ 高科技仅卖本地区（regionalMilli: 1000, nationalMilli: 0, foreignMilli: 0）：
    //    上报 2.0★ 通过，上报 4.0★ 被精确截断至 2.0★（正好一半）
    const regOnlyState = buildHighTechState({
      regionalMilli: 1_000,
      nationalMilli: 0,
      foreignMilli: 0,
    });
    const regHonest = verifySyncBatch({
      verifiedState: regOnlyState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: taxAt2Star,
          agricultural: 0,
        },
        moneyDelta: taxAt2Star,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(regHonest.maxTaxByClass.industrial).toBe(taxAt2Star);
    expect(regHonest.adjustDelta).toBe(0);

    const regCheat = verifySyncBatch({
      verifiedState: regOnlyState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: taxAt4Star,
          agricultural: 0,
        },
        moneyDelta: taxAt4Star,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(regCheat.cappedTaxByClass.industrial).toBe(taxAt2Star);
    expect(regCheat.adjustDelta).toBe(taxAt2Star - taxAt4Star);
    expect(regCheat.audit.reasons).toContain('TAX_CAPPED_INDUSTRIAL');

    // 2. 4★ 高科技仅卖全国（nationalMilli: 1000）：上报 3.0★ 通过，上报 4.0★ 被精确截断至 3.0★
    const natOnlyState = buildHighTechState({
      regionalMilli: 0,
      nationalMilli: 1_000,
      foreignMilli: 0,
    });
    const natHonest = verifySyncBatch({
      verifiedState: natOnlyState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: taxAt3Star,
          agricultural: 0,
        },
        moneyDelta: taxAt3Star,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(natHonest.maxTaxByClass.industrial).toBe(taxAt3Star);
    expect(natHonest.adjustDelta).toBe(0);

    const natCheat = verifySyncBatch({
      verifiedState: natOnlyState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: taxAt4Star,
          agricultural: 0,
        },
        moneyDelta: taxAt4Star,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(natCheat.cappedTaxByClass.industrial).toBe(taxAt3Star);
    expect(natCheat.adjustDelta).toBe(taxAt3Star - taxAt4Star);
    expect(natCheat.audit.reasons).toContain('TAX_CAPPED_INDUSTRIAL');

    // 3. 2★ 矿产 500‰ 地区售出（其余 500‰ 按 1★ 保底收购 -> 1.5★ 有效税）：诚实 1.5★ 不被误裁，伪造 2.0★ 被截断
    const mineralState = createEmptyVerifiedState();
    mineralState.buildings = [
      {
        id: 21,
        type: 'industrial',
        anchorX: 10,
        anchorY: 10,
        width: 3,
        depth: 3,
        doorRoadId: 100,
        category: 'mineral',
        variant: 0,
        styleSeed: 21,
        growthCount: 1,
        density: 'low',
        stars: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [50, 50, 0, 0], // 100 岗：1.5★ 2h = 15_000，2.0★ 2h = 20_000
        status: 'active',
        statusSince: BASE_TIME,
      },
    ];
    mineralState.totals.industrialJobsByStars = [50, 50, 0, 0];
    mineralState.ports = [{ pairId: 'pair_e', kind: 'highway', side: 'a' }];
    mineralState.saleCapHistory = [
      {
        gameDate: 5,
        tierSaleRates: {
          'mineral:2': { regionalMilli: 500, nationalMilli: 0, foreignMilli: 0 },
        },
      },
    ];
    mineralState.saleCaps = { latestRegionGameDate: 5, ratesMilli: { 'mineral:2': 500 } };
    const mineralHonest = verifySyncBatch({
      verifiedState: mineralState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 15_000, agricultural: 0 },
        moneyDelta: 15_000,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(mineralHonest.maxTaxByClass.industrial).toBe(15_000);
    expect(mineralHonest.adjustDelta).toBe(0);
  });

  it('安全防作弊 3：拆对外通道并报空 exportSupply 推进满 3 个结算游戏日后，saleCapHistory 过期归 0，无法永久套取 4★ 满税', () => {
    const serverNow = BASE_TIME + 2 * MINUTE_MS; // 2 游戏小时
    // 准备 1000 居民（本地 highTech 上限 ceil(1000 * 0.5) = 500）与 1 栋 4★ 高科技（200 岗，日产 320 -> localCapMilli = 1000 -> 1★ 上限 20_000）
    const makeDemolishedChannelState = (latestRegionGameDate: number): VerifiedCityState => {
      const s = createEmptyVerifiedState();
      s.buildings = [
        makeResBuilding({ id: 1, residentsByEdu: [1000, 0, 0, 0] }),
        {
          id: 2,
          type: 'industrial',
          anchorX: 20,
          anchorY: 10,
          width: 4,
          depth: 4,
          doorRoadId: 100,
          category: 'highTech',
          variant: 0,
          styleSeed: 2,
          growthCount: 1,
          density: 'high',
          stars: 4,
          residentsByEdu: [0, 0, 0, 0],
          jobsByStars: [40, 50, 50, 60], // 200 岗：1★ 本地满税 20_000，4★ 满税 80_000
          status: 'active',
          statusSince: BASE_TIME,
        },
      ];
      s.totals.residentsByEdu = [1000, 0, 0, 0];
      s.totals.totalPopulation = 1000;
      s.totals.industrialJobsByStars = [40, 50, 50, 60];
      // 第 2 天已拆掉全部对外通道（ports 为空且无对外交通枢纽），同时由于后续上报 exportSupply={}，
      // saleCapHistory 仍停留在第 1 天的 foreignMilli=1000，saleCaps.ratesMilli 仍残存 1000，仅 latestRegionGameDate 推进
      s.ports = [];
      s.objects = [];
      s.saleCapHistory = [
        {
          gameDate: 1,
          tierSaleRates: {
            'highTech:4': { regionalMilli: 0, nationalMilli: 0, foreignMilli: 1_000 },
          },
        },
      ];
      s.saleCaps = {
        latestRegionGameDate,
        ratesMilli: { 'highTech:4': 1_000 },
      };
      return s;
    };

    const local1StarTax = 20_000;
    const forged4StarTax = 80_000;

    // 第 2 天、第 3 天（diff = 1, 2 < 3）：诚实玩家 3 日平滑衰减期内不误裁
    for (const day of [2, 3]) {
      const decayRes = verifySyncBatch({
        verifiedState: makeDemolishedChannelState(day),
        cityMeta: makeCityMeta({ level: 10 }),
        request: makeSyncRequest({
          taxReportedByClass: {
            residential: 0,
            commercial: 0,
            industrial: forged4StarTax,
            agricultural: 0,
          },
          moneyDelta: forged4StarTax,
        }),
        serverNow,
        newlyAppliedCredits: [],
      });
      expect(decayRes.maxTaxByClass.industrial).toBe(forged4StarTax);
      expect(decayRes.adjustDelta).toBe(0);
    }

    // 第 4 天（latestRegionGameDate = 4，4 - 1 >= 3）：第 1 天历史彻底过期归 0，且不回退读陈旧 saleCaps.ratesMilli
    const expiredRes = verifySyncBatch({
      verifiedState: makeDemolishedChannelState(4),
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: forged4StarTax,
          agricultural: 0,
        },
        moneyDelta: forged4StarTax,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(expiredRes.maxTaxByClass.industrial).toBe(local1StarTax);
    expect(expiredRes.cappedTaxByClass.industrial).toBe(local1StarTax);
    expect(expiredRes.adjustDelta).toBe(local1StarTax - forged4StarTax);
    expect(expiredRes.audit.reasons).toContain('TAX_CAPPED_INDUSTRIAL');

    // 旧 CTVF 无 saleCapHistory 且已拆通道、latestRegionGameDate > 0 时，同样不得读取陈旧 saleCaps.ratesMilli
    const legacyDemolished = makeDemolishedChannelState(4);
    legacyDemolished.saleCapHistory = [];
    const legacyRes = verifySyncBatch({
      verifiedState: legacyDemolished,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        taxReportedByClass: {
          residential: 0,
          commercial: 0,
          industrial: forged4StarTax,
          agricultural: 0,
        },
        moneyDelta: forged4StarTax,
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(legacyRes.maxTaxByClass.industrial).toBe(local1StarTax);
    expect(legacyRes.adjustDelta).toBe(local1StarTax - forged4StarTax);
  });
});
