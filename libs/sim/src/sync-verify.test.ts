import type {
  CitySyncRequest,
  PendingCredit,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
} from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  calculateOfflineClaim,
  decayByHalfLife,
  verifyBaselineRebuild,
  verifySyncBatch,
} from './sync-verify';
import type { CityMetaForVerify } from './sync-verify';
import { createEmptyVerifiedState } from './verified-codec';

const BASE_TIME = 1_700_000_000_000;
const MINUTE_MS = 60_000;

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
    category: 'res_house',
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
            startedAt: serverNow + 30_000, // 伪造晚于 serverNow 的未来开工时刻
            finishAt: serverNow + 210_000,
          }),
        ],
      },
    });

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta(),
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
      cityMeta: makeCityMeta(),
      request: reqCheat,
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(resCheat.nextVerifiedState.objects[0]?.status).toBe('constructing');
    expect(resCheat.audit.reasons).toContain('PREMATURE_COMPLETION');

    // 有 1800 秒广告加速时允许合法完工
    const resSpeedup = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta(),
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
      cityMeta: makeCityMeta({ lastSyncAt: serverNow }),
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
            category: 'mall',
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
      cityMeta: makeCityMeta(),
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
          zonePatches: [{ start: 0, count: 10, zone: 'residential', densityCap: 'low' }],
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
      expect(res.creditsApplied).toBe(2);
      expect(res.verifiedState.syncSeq).toBe(15);
      expect(res.verifiedState.totals.totalPopulation).toBe(16);
      expect(res.verifiedState.totals.zoneTileCounts.residential).toBe(10);
      expect(res.verifiedState.buildings[0]?.stars).toBe(1);
      expect(res.audit.clipped).toBe(true);
    }
  });
});
