import type { CitySyncRequest, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { getBankruptcyRedline } from './bankruptcy';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { computeCreditXp } from './credit-xp';
import { computeOfflineExtendHours } from './economy';
import {
  calculateOfflineClaim,
  computeOfflinePopulationXp,
  resolveSyncWindow,
  settleOfflineGap,
} from './offline-settlement';
import type { SettleOfflineGapInput } from './offline-settlement';
import { makeChanges } from './sync-test-kit';
import { verifySyncBatch } from './sync-verify';
import type { CityMetaForVerify, VerifySyncBatchResult } from './sync-verify';
import { createEmptyVerifiedState } from './verified-codec';
import type { VerifiedCityState } from './verified-codec';

const LEFT_AT = 1_700_000_000_000;
const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const CAP_HOURS = BALANCE_CONFIG_V1.time.offlineCapGameHours;
const NO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const NORMAL_RATES = {
  residential: 'normal',
  commercial: 'normal',
  industrial: 'normal',
  agricultural: 'normal',
} as const;
const LEVEL = 3;
const START_MONEY = 3_500_000;
const HOURLY_MAINTENANCE = 6_000;
const POLICE_STATION_COST = 600_000;

function windowAfter(minutes: number, overrides: { isBot?: boolean; partCount?: number } = {}) {
  return resolveSyncWindow({
    lastSyncAt: LEFT_AT,
    serverNow: LEFT_AT + minutes * MINUTE_MS,
    isBot: false,
    partIndex: 1,
    partCount: 1,
    ...overrides,
  });
}

function makeFacility(overrides: Partial<SyncFacilityObject>): SyncFacilityObject {
  return {
    id: 50,
    kind: 'public_service',
    subtype: 'hospital',
    level: 1,
    anchorX: 30,
    anchorY: 30,
    width: 3,
    depth: 3,
    status: 'active',
    startedAt: LEFT_AT - DAY_MINUTES * MINUTE_MS,
    finishAt: LEFT_AT - DAY_MINUTES * MINUTE_MS,
    ...overrides,
  };
}

/** 离开时有一座医院的城市，每小时维护费是 `HOURLY_MAINTENANCE`。 */
function makeDepartureState(population = 0): VerifiedCityState {
  const state = createEmptyVerifiedState();
  state.objects = [makeFacility({})];
  state.totals.hourlyMaintenanceFloor = HOURLY_MAINTENANCE;
  state.totals.totalPopulation = population;
  return state;
}

/** 离开 `minutes` 分钟后同步一批。 */
function syncAfter(
  minutes: number,
  request: Partial<CitySyncRequest>,
  options: { meta?: Partial<CityMetaForVerify>; population?: number } = {},
): VerifySyncBatchResult {
  const serverNow = LEFT_AT + minutes * MINUTE_MS;
  return verifySyncBatch({
    verifiedState: makeDepartureState(options.population),
    cityMeta: {
      level: LEVEL,
      xp: 0,
      money: START_MONEY,
      creditsApplied: 1,
      lastSyncAt: LEFT_AT,
      taxByClass: NORMAL_RATES,
      budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      verifiedTaxByClass: { residential: 50_000, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 24_000,
      isBot: false,
      ...options.meta,
    },
    request: {
      protocolVersion: 13,
      action: 'city.sync',
      cityId: 'p1_1',
      batchId: 'batch-1',
      partIndex: 1,
      partCount: 1,
      sessionId: 'sess-1',
      syncSeq: 0,
      configVersion: 1,
      clientSentAt: serverNow,
      moneyDelta: 0,
      taxReportedByClass: NO_TAX,
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: 1,
      changes: makeChanges(),
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      ...request,
    },
    serverNow,
    newlyAppliedCredits: [],
  });
}

/** 没网时造一座警察局的改动，`minutes` 分钟后完工。 */
function buildPoliceStation(minutes: number) {
  return makeChanges({
    objectsUpsert: [
      makeFacility({
        id: 72,
        subtype: 'policeStation',
        anchorX: 60,
        width: 2,
        depth: 2,
        status: minutes < DAY_MINUTES ? 'active' : 'constructing',
        startedAt: LEFT_AT,
        finishAt: LEFT_AT + minutes * MINUTE_MS,
      }),
    ],
  });
}

/** 改过的客户端能报出来的收支组合；维护费不大于总支出，否则请求过不了协议校验。 */
function listForgedReports(): Partial<CitySyncRequest>[] {
  const amounts = [0, 1, 250_000, POLICE_STATION_COST, 5_000_000];
  const expenses = amounts.flatMap((expenseReported) =>
    amounts
      .filter((amount) => amount <= expenseReported)
      .map((maintenanceReported) => ({ expenseReported, maintenanceReported })),
  );
  return [-POLICE_STATION_COST, 0, 5_000_000].flatMap((moneyDelta) =>
    [0, 40_000].flatMap((residential) =>
      expenses.map((expense) => ({
        ...expense,
        moneyDelta,
        taxReportedByClass: { ...NO_TAX, residential },
      })),
    ),
  );
}

describe('resolveSyncWindow', () => {
  it('真人离开 9 分钟和刚好 10 分钟算在线，11 分钟算离线段', () => {
    expect(windowAfter(9)).toEqual({
      isOfflineGap: false,
      onlineHoursMilli: 9_000,
      xpHoursMilli: 9_000,
    });
    expect(windowAfter(10).isOfflineGap).toBe(false);
    expect(windowAfter(11)).toEqual({
      isOfflineGap: true,
      onlineHoursMilli: 0,
      xpHoursMilli: 11_000,
    });
  });

  it('机器人的门槛是 60 分钟', () => {
    expect(windowAfter(60, { isBot: true }).isOfflineGap).toBe(false);
    expect(windowAfter(61, { isBot: true }).isOfflineGap).toBe(true);
  });

  it('离开 2 天，经验只按上限的小时数算', () => {
    expect(windowAfter(2 * DAY_MINUTES).xpHoursMilli).toBe(CAP_HOURS * 1_000);
  });

  it('没盖章的中间分片既不算在线也不算离线段', () => {
    expect(windowAfter(2 * DAY_MINUTES, { partCount: 2 })).toEqual({
      isOfflineGap: false,
      onlineHoursMilli: 0,
      xpHoursMilli: 0,
    });
  });

  it('服务端时钟比上次同步早时按没有间隔算', () => {
    expect(windowAfter(-5)).toEqual({ isOfflineGap: false, onlineHoursMilli: 0, xpHoursMilli: 0 });
  });
});

describe('calculateOfflineClaim', () => {
  const base = {
    cityId: 'p1_1',
    fromTime: LEFT_AT,
    isBot: false,
    taxRateByClass: NORMAL_RATES,
    verifiedTaxByClass: { residential: 10_000, commercial: 20_000, industrial: 0, agricultural: 0 },
    verifiedHoursMilli: 10_000,
    hourlyMaintenanceFloor: 500,
  };

  it('未超过离线门槛返回 null', () => {
    expect(calculateOfflineClaim({ ...base, toTime: LEFT_AT + 10 * MINUTE_MS })).toBeNull();
    expect(
      calculateOfflineClaim({ ...base, toTime: LEFT_AT + 60 * MINUTE_MS, isBot: true }),
    ).toBeNull();
  });

  it('税率取离开档与正常档较低者，时长封顶；刚建的记录没有延长，extraHours 是 0', () => {
    const result = calculateOfflineClaim({
      ...base,
      toTime: LEFT_AT + 2 * DAY_MINUTES * MINUTE_MS,
      taxRateByClass: { ...NORMAL_RATES, residential: 'high', commercial: 'low' },
      tollsShown: 8_888,
    });
    expect(result).toEqual({
      claim: {
        id: `p1_1_${String(LEFT_AT)}`,
        fromTime: LEFT_AT,
        toTime: LEFT_AT + 2 * DAY_MINUTES * MINUTE_MS,
        capHours: 480,
        extraHours: 0,
        taxByClass: { ...NO_TAX, residential: 480 * 1_000, commercial: 480 * 1_500 },
        maintenance: 480 * 500,
        tollsShown: 8_888,
        doubled: false,
        extended: false,
      },
      totalTax: 1_200_000,
      netAmount: 960_000,
      canExtend: true,
    });
  });

  it('能不能延长和 computeOfflineExtendHours 一致：不满一小时不能延长', () => {
    for (const [elapsedMs, extendHours] of [
      [CAP_HOURS * MINUTE_MS + 30_000, 0],
      [(CAP_HOURS + 1) * MINUTE_MS, 1],
    ] as const) {
      const result = calculateOfflineClaim({ ...base, toTime: LEFT_AT + elapsedMs });
      expect(computeOfflineExtendHours(elapsedMs, CAP_HOURS)).toBe(extendHours);
      expect(result?.canExtend).toBe(extendHours > 0);
      expect(result?.claim.extraHours).toBe(0);
    }
  });
});

describe('settleOfflineGap', () => {
  const redline = getBankruptcyRedline(LEVEL);

  function settle(overrides: Partial<SettleOfflineGapInput> = {}) {
    const moneyBeforeMaintenance = overrides.moneyBeforeMaintenance ?? 1_000_000;
    return settleOfflineGap({
      cityId: 'p1_1',
      level: LEVEL,
      lastSyncAt: LEFT_AT,
      serverNow: LEFT_AT + 100 * MINUTE_MS,
      isBot: false,
      partIndex: 1,
      partCount: 1,
      departureMoney: moneyBeforeMaintenance,
      moneyBeforeMaintenance,
      hourlyMaintenanceFloor: HOURLY_MAINTENANCE,
      taxRateByClass: NORMAL_RATES,
      verifiedTaxByClass: { ...NO_TAX, residential: 10_000 },
      verifiedHoursMilli: 10_000,
      tollsTransferred: 0,
      ...overrides,
    });
  }

  it('资金够用时扣满离线维护费，过路费写进记录', () => {
    const res = settle({ tollsTransferred: 7_000 });
    expect(res?.claim.maintenance).toBe(600_000);
    expect(res?.claim.tollsShown).toBe(7_000);
    expect(res?.totalTax).toBe(100_000);
    expect(res?.nextMoney).toBe(400_000);
    expect(res?.bankruptcyMoney).toBe(507_000);
  });

  it('会跌破红线时少扣，加上离线税和过路费刚好停在红线上', () => {
    const res = settle({ moneyBeforeMaintenance: redline + 50_000, tollsTransferred: 7_000 });
    expect(res?.claim.maintenance).toBe(157_000);
    expect(res?.nextMoney).toBe(redline - 107_000);
    expect(res?.bankruptcyMoney).toBe(redline);
  });

  it('本来就在红线以下时不会更低，也不会被抬高', () => {
    const before = redline - 40_000;
    const res = settle({ moneyBeforeMaintenance: before });
    expect(res?.claim.maintenance).toBe(100_000);
    expect(res?.bankruptcyMoney).toBe(before);

    const noIncome = settle({ moneyBeforeMaintenance: before, verifiedHoursMilli: 0 });
    expect(noIncome?.claim.maintenance).toBe(0);
    expect(noIncome?.nextMoney).toBe(before);
  });

  it('扣掉的数始终在 0 到应扣数之间，资金和记录对得上', () => {
    for (let offset = -700_000; offset <= 700_000; offset += 35_000) {
      const before = redline + offset;
      const res = settle({ moneyBeforeMaintenance: before, tollsTransferred: 3_000 });
      if (!res) throw new Error('离开 100 分钟应当是离线段');
      expect(res.claim.maintenance).toBeGreaterThanOrEqual(0);
      expect(res.claim.maintenance).toBeLessThanOrEqual(600_000);
      expect(res.nextMoney).toBe(before - res.claim.maintenance);
      expect(res.bankruptcyMoney).toBe(res.nextMoney + res.totalTax + 3_000);
      expect(res.bankruptcyMoney).toBeGreaterThanOrEqual(Math.min(redline, before));
    }
  });

  it('离开 2 天只扣上限的小时数', () => {
    const res = settle({
      moneyBeforeMaintenance: 10_000_000,
      serverNow: LEFT_AT + 2 * DAY_MINUTES * MINUTE_MS,
    });
    expect(res?.claim.maintenance).toBe(CAP_HOURS * HOURLY_MAINTENANCE);
    expect(res?.totalTax).toBe(CAP_HOURS * 1_000);
  });

  it('离线段本批动工把资金压到红线以下，仍按离开时资金扣满离线维护费', () => {
    const res = settle({
      departureMoney: 1_000_000,
      moneyBeforeMaintenance: redline - 50_000,
      verifiedHoursMilli: 0,
    });
    expect(res?.claim.maintenance).toBe(600_000);
    expect(res?.nextMoney).toBe(redline - 650_000);
    expect(res?.bankruptcyMoney).toBe(redline - 650_000);
  });

  it('离开时已在红线以下且本批无离线税和过路费，即使前片转正也不多扣维护费', () => {
    const res = settle({
      departureMoney: redline - 40_000,
      moneyBeforeMaintenance: 1_000_000,
      verifiedHoursMilli: 0,
    });
    expect(res?.claim.maintenance).toBe(0);
    expect(res?.nextMoney).toBe(1_000_000);
    expect(res?.bankruptcyMoney).toBe(1_000_000);
  });

  it('没超过门槛、或者是没盖章的中间分片时不结', () => {
    expect(settle({ serverNow: LEFT_AT + 9 * MINUTE_MS })).toBeNull();
    expect(settle({ partCount: 2 })).toBeNull();
    expect(settle({ partIndex: 2, partCount: 2 })).not.toBeNull();
  });
});

describe('verifySyncBatch 结离线段', () => {
  const PLAYED_HOURS = 20;
  const TAX = 30_000;
  const MAINTENANCE = PLAYED_HOURS * HOURLY_MAINTENANCE;

  it('撤掉没网时记的税和维护费，不算作弊，也不进平均税收', () => {
    const res = syncAfter(PLAYED_HOURS, {
      moneyDelta: TAX - MAINTENANCE,
      taxReportedByClass: { ...NO_TAX, residential: TAX },
      expenseReported: MAINTENANCE,
      maintenanceReported: MAINTENANCE,
    });
    expect(res.isOfflineGap).toBe(true);
    expect(res.adjustDelta).toBe(MAINTENANCE - TAX);
    expect(res.nextMoney).toBe(START_MONEY);
    expect(res.cappedTotalTax).toBe(0);
    expect(res.nextVerifiedTaxByClass.residential).toBe(50_000);
    expect(res.nextVerifiedHoursMilli).toBe(24_000);
    expect(res.audit).toEqual({
      clipped: false,
      reasons: [],
      clippedMoney: 0,
      clippedTax: 0,
      clippedXp: 0,
    });
  });

  it('没网时造的东西照常付钱', () => {
    const res = syncAfter(PLAYED_HOURS, {
      changes: buildPoliceStation(DAY_MINUTES),
      moneyDelta: TAX - MAINTENANCE - POLICE_STATION_COST,
      taxReportedByClass: { ...NO_TAX, residential: TAX },
      expenseReported: MAINTENANCE + POLICE_STATION_COST,
      maintenanceReported: MAINTENANCE,
    });
    expect(res.minExpense).toBe(POLICE_STATION_COST);
    expect(res.nextMoney).toBe(START_MONEY - POLICE_STATION_COST);
    expect(res.audit.reasons).toEqual([]);
  });

  it('把建造费报成维护费，建造也不会变便宜，并且会被记下来', () => {
    for (const maintenanceReported of [1, 300_000, POLICE_STATION_COST]) {
      const res = syncAfter(200, {
        changes: buildPoliceStation(DAY_MINUTES),
        moneyDelta: -POLICE_STATION_COST,
        expenseReported: POLICE_STATION_COST,
        maintenanceReported,
      });
      expect(res.nextMoney).toBe(START_MONEY - POLICE_STATION_COST);
      expect(res.audit.reasons).toContain('MONEY_DELTA_CAPPED');
      expect(res.audit.reasons).toContain('EXPENSE_UNDERREPORTED');
      expect(res.audit.clippedMoney).toBe(maintenanceReported);
    }
  });

  it('没扣过钱却上报支出和维护费，撤不出钱来', () => {
    const res = syncAfter(200, { expenseReported: 900_000, maintenanceReported: 900_000 });
    expect(res.nextMoney).toBe(START_MONEY);
    expect(res.audit.clippedMoney).toBe(900_000);
  });

  it('不管怎么搭配上报的数，资金都不会多过照实付建造费的结果', () => {
    for (const report of listForgedReports()) {
      const res = syncAfter(200, { ...report, changes: buildPoliceStation(DAY_MINUTES) });
      expect(res.nextMoney).toBeLessThanOrEqual(START_MONEY - POLICE_STATION_COST);
    }
  });

  it('能撤的维护费不超过每小时维护费乘经过的小时数，零头按一小时算', () => {
    const spent = 2_000_000;
    const report = { moneyDelta: -spent, expenseReported: spent, maintenanceReported: spent };
    expect(syncAfter(20, report).adjustDelta).toBe(20 * HOURLY_MAINTENANCE);
    expect(syncAfter(20.5, report).adjustDelta).toBe(21 * HOURLY_MAINTENANCE);
  });

  it('没网时拆了设施，按离开时的维护费撤；造好了设施，按造好以后的撤', () => {
    const spent = 5_000_000;
    const report = { moneyDelta: -spent, expenseReported: spent, maintenanceReported: spent };
    const removed = syncAfter(20, { ...report, changes: makeChanges({ objectsRemove: [50] }) });
    expect(removed.nextVerifiedState.totals.hourlyMaintenanceFloor).toBe(0);
    expect(removed.adjustDelta).toBe(20 * HOURLY_MAINTENANCE);

    const built = syncAfter(200, { ...report, changes: buildPoliceStation(30) });
    const after = built.nextVerifiedState.totals.hourlyMaintenanceFloor;
    expect(after).toBeGreaterThan(HOURLY_MAINTENANCE);
    expect(built.adjustDelta).toBe(200 * after);
  });

  it('v12 客户端不带维护费时按 0 算，只撤税', () => {
    const res = syncAfter(PLAYED_HOURS, {
      moneyDelta: TAX - MAINTENANCE,
      taxReportedByClass: { ...NO_TAX, residential: TAX },
      expenseReported: MAINTENANCE,
    });
    expect(res.adjustDelta).toBe(-TAX);
    expect(res.nextMoney).toBe(START_MONEY - MAINTENANCE);
  });

  it('在线段和没盖章的中间分片不撤维护费', () => {
    const report = { moneyDelta: -54_000, expenseReported: 54_000, maintenanceReported: 54_000 };
    for (const res of [syncAfter(9, report), syncAfter(200, { ...report, partCount: 2 })]) {
      expect(res.isOfflineGap).toBe(false);
      expect(res.adjustDelta).toBe(0);
      expect(res.nextMoney).toBe(START_MONEY - 54_000);
    }
  });

  it('经验的人口项按离开的小时数放开，最多 480 小时，下限是 0', () => {
    const population = 10_000;
    const hourlyMax = 150;
    const capped = syncAfter(2 * DAY_MINUTES, { xpDelta: 10_000_000 }, { population });
    expect(capped.maxXpDelta).toBe(CAP_HOURS * hourlyMax);
    expect(capped.verifiedXpDelta).toBe(CAP_HOURS * hourlyMax);
    expect(capped.minXpDelta).toBe(0);

    const short = syncAfter(100, { xpDelta: 0 }, { population });
    expect(short.maxXpDelta).toBe(100 * hourlyMax);
    expect(short.verifiedXpDelta).toBe(0);
    expect(short.audit.reasons).toEqual([]);

    const broke = syncAfter(100, { xpDelta: 999 }, { population, meta: { money: -1 } });
    expect(broke.verifiedXpDelta).toBe(0);
  });

  it('手机按同一口径算出的经验不会被截断', () => {
    for (const minutes of [11, 100, 480, 2 * DAY_MINUTES]) {
      const xpDelta = computeOfflinePopulationXp(
        { population: 12_345, satisfactionTier: 'very_good', money: 1 },
        minutes,
      );
      const res = syncAfter(minutes, { xpDelta }, { population: 12_345 });
      expect(xpDelta).toBeGreaterThan(0);
      expect(res.verifiedXpDelta).toBe(xpDelta);
      expect(res.audit.reasons).toEqual([]);
    }
  });
});

describe('手机端的经验换算', () => {
  it('离开期间的人口项是每小时的值乘小时数，封顶 480 小时；欠债或很不满意时没有', () => {
    const departure = { population: 10_000, satisfactionTier: 'neutral', money: 0 } as const;
    const hourly = computeOfflinePopulationXp(departure, 1);
    expect(hourly).toBe(100);
    expect(computeOfflinePopulationXp(departure, 0)).toBe(0);
    expect(computeOfflinePopulationXp(departure, 90)).toBe(90 * hourly);
    expect(computeOfflinePopulationXp(departure, 2_880)).toBe(CAP_HOURS * hourly);
    expect(computeOfflinePopulationXp({ ...departure, money: -1 }, 90)).toBe(0);
    expect(computeOfflinePopulationXp({ ...departure, satisfactionTier: 'very_poor' }, 90)).toBe(0);
  });

  it('离线税、过路费全额换算，视频资金只算超出保底的部分，开局和升级奖励不算', () => {
    const { incomeXpRatePerYuanBps } = BALANCE_CONFIG_V1.experience;
    const fullXp = (3_000_000 / 100) * (incomeXpRatePerYuanBps / 10_000);
    for (const source of ['offline', 'offline_double', 'offline_extend', 'toll'] as const) {
      expect(computeCreditXp({ source, amount: 3_000_000 }, 1)).toBe(fullXp);
    }
    expect(computeCreditXp({ source: 'ad_money', amount: 2_200_000 }, 1)).toBe(30);
    for (const source of ['opening', 'level_reward', 'level_reward_double'] as const) {
      expect(computeCreditXp({ source, amount: 3_000_000 }, 1)).toBe(0);
    }
  });
});
