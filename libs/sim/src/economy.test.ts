import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { MAX_HOURLY_LEDGER_ENTRIES } from './codec-economy';
import type { HourlyLedgerEntry } from './codec-economy';
import { MAX_LOCAL_MAILS } from './codec-local-mail';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  addLocalMail,
  appendHourlyLedgerEntry,
  areTaxRatesUniform,
  buildHourlyLedgerEntry,
  classifyFacilityMaintenanceCategory,
  computeBuildingHourlyTaxContributions,
  computeDailyTollCap,
  computeMaintenanceByCategory,
  computeOfflineExtendHours,
  computeOfflineExtendTax,
  computeVideoMoneyAmount,
  getDefaultFreeGrantLimits,
  getHourlyLedgerEntryExpense,
  getHourlyLedgerEntryIncome,
  getHourlyLedgerEntryNet,
  getVideoMoneyFloor,
  hasActiveCityHall,
  listMaintenanceObjectContributions,
  normalizeTaxRateByClass,
  pruneExpiredLocalMails,
  setTaxRateByClass,
  summarizeHourlyLedger,
} from './economy';
import { computeEligibleXpMoney } from './level-unlocks';
import { computeLocalMarket } from './local-market';
import { rebuildRoadGridAndGraph } from './road-graph';
import { ensureBuildingRuntime } from './sim-helpers';
import {
  addRoadSegment,
  createCitySimState,
  upsertBuilding,
  upsertFacility,
  upsertRailSegment,
  upsertTransitLine,
} from './sim-state';
import { tileIndexOf } from './terrain-view';

function makeRoadTiles(x0: number, y0: number, len: number): number[] {
  return Array.from({ length: len }, (_, i) => tileIndexOf(x0 + i, y0));
}

function makeBuilding(overrides: Partial<SyncBuilding> & Pick<SyncBuilding, 'id'>): SyncBuilding {
  return {
    type: 'residential',
    anchorX: 10,
    anchorY: 18,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: overrides.id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [40, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
    ...overrides,
  };
}

function makeFacility(
  overrides: Partial<SyncFacilityObject> &
    Pick<SyncFacilityObject, 'id' | 'kind' | 'subtype' | 'anchorX' | 'anchorY'>,
): SyncFacilityObject {
  return {
    level: 1,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
    ...overrides,
  };
}

describe('economy: 市政厅分税门控', () => {
  it('市政厅未建、在建或未连路时强制统一四类税率，连路生效后允许分开调整', () => {
    const state = createCitySimState({ level: 2 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 20),
    });
    rebuildRoadGridAndGraph(state);

    expect(hasActiveCityHall(state)).toBe(false);
    expect(
      areTaxRatesUniform({
        residential: 'low',
        commercial: 'high',
        industrial: 'normal',
        agricultural: 'low',
      }),
    ).toBe(false);
    expect(
      normalizeTaxRateByClass(
        { residential: 'low', commercial: 'high', industrial: 'normal', agricultural: 'high' },
        false,
      ),
    ).toEqual({
      residential: 'low',
      commercial: 'low',
      industrial: 'low',
      agricultural: 'low',
    });

    // 在建市政厅仍不解锁分税
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'reward_building',
        subtype: 'city_hall',
        anchorX: 12,
        anchorY: 21,
        width: 3,
        depth: 3,
        status: 'constructing',
        startedAt: 0,
        finishAt: 600_000,
      }),
    );
    expect(hasActiveCityHall(state)).toBe(false);
    const appliedBefore = setTaxRateByClass(state, {
      residential: 'high',
      commercial: 'low',
      industrial: 'normal',
      agricultural: 'low',
    });
    expect(appliedBefore).toEqual({
      residential: 'high',
      commercial: 'high',
      industrial: 'high',
      agricultural: 'high',
    });

    // 市政厅完工且贴路后解锁分税
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'reward_building',
        subtype: 'city_hall',
        anchorX: 12,
        anchorY: 21,
        width: 3,
        depth: 3,
        status: 'active',
      }),
    );
    expect(hasActiveCityHall(state)).toBe(true);
    const appliedAfter = setTaxRateByClass(state, {
      residential: 'low',
      commercial: 'high',
      industrial: 'normal',
      agricultural: 'high',
    });
    expect(appliedAfter).toEqual({
      residential: 'low',
      commercial: 'high',
      industrial: 'normal',
      agricultural: 'high',
    });
    expect(state.taxByClass).toEqual(appliedAfter);
  });
});

describe('economy: 7 类维护费、市政服务中心折扣与 C2/C2a 按对象贡献', () => {
  it('正确归类 7 类维护费，市政服务中心对常规项打 8 折且奖励建筑不打折，7 项小时之和严格等于总小时维护费', () => {
    const state = createCitySimState({ level: 10, money: 50_000_000 });
    const roadTiles = makeRoadTiles(10, 20, 24);
    addRoadSegment(state, { id: 1, grade: 'four_lane', elevated: false, tiles: roadTiles });
    upsertRailSegment(state, { id: 2, tiles: makeRoadTiles(10, 25, 12), length: 12 });
    upsertTransitLine(state, {
      id: 3,
      mode: 'bus',
      number: 1,
      loop: false,
      stops: [roadTiles[1] ?? 0, roadTiles[10] ?? 0],
      path: roadTiles.slice(1, 11),
      suspended: false,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(
      state,
      makeFacility({
        id: 10,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        anchorX: 10,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 11,
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 13,
        anchorY: 21,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 12,
        kind: 'park',
        subtype: 'park',
        anchorX: 16,
        anchorY: 21,
        width: 2,
        depth: 2,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 13,
        kind: 'waste_site',
        subtype: 'waste_site',
        anchorX: 19,
        anchorY: 21,
        width: 2,
        depth: 1,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 14,
        kind: 'transport_facility',
        subtype: 'railFreightStation',
        anchorX: 10,
        anchorY: 26,
        width: 4,
        depth: 2,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 15,
        kind: 'transport_facility',
        subtype: 'ramp',
        anchorX: 22,
        anchorY: 21,
        width: 1,
        depth: 1,
      }),
    );
    rebuildRoadGridAndGraph(state);

    const before = computeMaintenanceByCategory(state);
    expect(before.civicDiscountBps).toBe(10_000);
    expect(before.daily.roads).toBe(24 * 1_200 + 6_000);
    expect(before.daily.rail).toBe(12 * 2_000 + 144_000);
    expect(before.daily.transit).toBeGreaterThan(0);
    expect(before.daily.utilities).toBe(54_000);
    expect(before.daily.publicServices).toBe(48_000);
    expect(before.daily.wasteAndPark).toBe(4 * 200 + 2 * 1_200);
    expect(before.daily.rewardBuildings).toBe(0);
    const hourlySumBefore =
      before.hourly.roads +
      before.hourly.rail +
      before.hourly.transit +
      before.hourly.utilities +
      before.hourly.publicServices +
      before.hourly.wasteAndPark +
      before.hourly.rewardBuildings;
    expect(hourlySumBefore).toBe(before.totalHourly);

    // 建造连路市政服务中心：常规维护费打 8 折，奖励建筑 3,600,000 不打折
    upsertFacility(
      state,
      makeFacility({
        id: 20,
        kind: 'reward_building',
        subtype: 'civic_service_center',
        anchorX: 25,
        anchorY: 21,
        width: 4,
        depth: 4,
      }),
    );
    const after = computeMaintenanceByCategory(state);
    expect(after.civicDiscountBps).toBe(8_000);
    expect(after.daily.rewardBuildings).toBe(3_600_000);
    expect(after.daily.utilities).toBe(Math.trunc((54_000 * 8_000) / 10_000));
    const hourlySumAfter =
      after.hourly.roads +
      after.hourly.rail +
      after.hourly.transit +
      after.hourly.utilities +
      after.hourly.publicServices +
      after.hourly.wasteAndPark +
      after.hourly.rewardBuildings;
    expect(hourlySumAfter).toBe(after.totalHourly);

    // C2a 对象贡献查询按分类筛选
    const roadObjs = listMaintenanceObjectContributions(state, 'roads');
    expect(roadObjs.map((o) => o.objectId)).toContain(1);
    expect(roadObjs.map((o) => o.objectId)).toContain(15);
    const rewardObjs = listMaintenanceObjectContributions(state, 'rewardBuildings');
    expect(rewardObjs).toHaveLength(1);
    expect(rewardObjs[0]?.dailyMaintenance).toBe(3_600_000);
    expect(
      classifyFacilityMaintenanceCategory({ kind: 'transport_facility', subtype: 'riverPort' }),
    ).toBe('transit');
  });

  it('C2 按楼税收贡献与本城市场总税收一致，失业居民不交税且受环境星级上限约束', () => {
    const state = createCitySimState({ level: 5 });
    upsertBuilding(state, makeBuilding({ id: 1, residentsByEdu: [100, 0, 0, 0] }));
    const resB = state.buildings.get(1);
    if (!resB) throw new Error('missing res');
    ensureBuildingRuntime(state, resB).envAvg = -20; // 环境上限 1★

    upsertBuilding(
      state,
      makeBuilding({
        id: 2,
        type: 'industrial',
        anchorX: 14,
        category: 'mineral',
        stars: 2,
        residentsByEdu: [0, 0, 0, 0],
        jobsByStars: [50, 50, 0, 0],
      }),
    );
    // 只有 40 人在岗，其余 60 人失业不交税
    state.jobAssignments = [
      { residentialId: 1, employerId: 2, edu: 0, count: 40, transitRatioBps: 0, commuteMinutes: 5 },
    ];
    const market = computeLocalMarket(state, undefined, {
      regionSaleRates: { 'mineral:2': { regionalBps: 10_000 } },
    });
    const resContribs = computeBuildingHourlyTaxContributions(state, 'residential');
    expect(resContribs).toHaveLength(1);
    // 40 人 × min(2★, 1★环境上限) × 50 分 = 2,000 分
    expect(resContribs[0]?.hourlyTax).toBe(2_000);
    expect(market.hourlyTaxByClass.residential).toBe(2_000);

    const indContribs = computeBuildingHourlyTaxContributions(state, 'industrial');
    expect(indContribs).toHaveLength(1);
    expect(indContribs[0]?.hourlyTax).toBe(market.hourlyTaxByClass.industrial);
  });
});

describe('economy: 过路费上限、24h 环形账本与本地通知信', () => {
  it('computeDailyTollCap 按纯整数滑动平均与 10% 上限计算且零小时返回 0', () => {
    expect(
      computeDailyTollCap(
        { residential: 100_000, commercial: 50_000, industrial: 0, agricultural: 0 },
        0,
      ),
    ).toBe(0);
    // sum = 100_000, verifiedHoursMilli = 10_000 -> avgHourly = 10_000
    // dailyTollCap = floor(10_000 * 24 * 1_000 / 10_000) = 24_000
    expect(
      computeDailyTollCap(
        { residential: 40_000, commercial: 30_000, industrial: 20_000, agricultural: 10_000 },
        10_000,
      ),
    ).toBe(24_000);
    // 非整除向下取整：sum = 100, hoursMilli = 3_000 -> avgHourly = floor(100_000 / 3_000) = 33
    // dailyTollCap = floor(33 * 24 * 1_000 / 10_000) = floor(79.2) = 79
    expect(
      computeDailyTollCap(
        { residential: 100, commercial: 0, industrial: 0, agricultural: 0 },
        3_000,
      ),
    ).toBe(79);
  });

  it('24h 环形账本超 24 条淘汰最早记录，并正确汇总收支净额', () => {
    const ledger: HourlyLedgerEntry[] = [];
    for (let h = 1; h <= 30; h++) {
      appendHourlyLedgerEntry(
        ledger,
        buildHourlyLedgerEntry({
          gameHour: h,
          hourlyTaxByClass: {
            residential: 100 * h,
            commercial: 50,
            industrial: 25,
            agricultural: 10,
          },
          toll: 5,
          hourlyMaintenance: {
            roads: 10,
            rail: 2,
            transit: 3,
            utilities: 4,
            publicServices: 5,
            wasteAndPark: 1,
            rewardBuildings: 5,
          },
          endMoney: 1_000 + h,
        }),
      );
    }
    expect(ledger).toHaveLength(MAX_HOURLY_LEDGER_ENTRIES);
    expect(ledger[0]?.gameHour).toBe(7);
    expect(ledger[23]?.gameHour).toBe(30);

    const last = ledger[23];
    if (!last) throw new Error('missing last ledger');
    expect(getHourlyLedgerEntryIncome(last)).toBe(3_000 + 50 + 25 + 10 + 5);
    expect(getHourlyLedgerEntryExpense(last)).toBe(30);
    expect(getHourlyLedgerEntryNet(last)).toBe(3_060);

    const summary = summarizeHourlyLedger(ledger);
    expect(summary.hoursCount).toBe(24);
    expect(summary.totalExpense).toBe(24 * 30);
    expect(summary.totalNet).toBe(summary.totalIncome - summary.totalExpense);
    expect(summary.latestNet).toBe(3_060);
  });

  it('本地通知信按上限 64 条淘汰最早记录并支持按时间清理过期信', () => {
    const state = createCitySimState();
    for (let i = 1; i <= 70; i++) {
      addLocalMail(state, {
        id: `m_${String(i)}`,
        kind: 'money_negative',
        title: `通知 ${String(i)}`,
        createdAt: i * 1_000,
        readAt: null,
        expiresAt: i * 1_000 + 100_000,
      });
    }
    expect(state.localMails).toHaveLength(MAX_LOCAL_MAILS);
    expect(state.localMails[0]?.id).toBe('m_7');
    expect(state.localMails[63]?.id).toBe('m_70');

    const pruned = pruneExpiredLocalMails(state.localMails, 150_000);
    expect(pruned.every((m) => m.expiresAt > 150_000)).toBe(true);
    expect(pruned[0]?.id).toBe('m_51');
  });
});

describe('economy: 视频资金与离线延长纯整数计算', () => {
  it('computeVideoMoneyAmount 覆盖 1–10 级保底、EMA 稳态还原、刚开城 0.5h 边界、负值/0 税兜底与非法等级夹紧', () => {
    const zeroTax = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
    for (let level = 1; level <= 10; level++) {
      expect(computeVideoMoneyAmount(zeroTax, 1_000, level)).toBe(
        BALANCE_CONFIG_V1.money.videoMoneyFloors[level - 1],
      );
      expect(computeVideoMoneyAmount(zeroTax, 0, level)).toBe(
        BALANCE_CONFIG_V1.money.videoMoneyFloors[level - 1],
      );
    }

    // 负税归 0、小数截断，且不拉低其他正类税（1 游戏小时 verifiedHoursMilli = 1_000）
    expect(
      computeVideoMoneyAmount(
        { residential: -50_000, commercial: 10_000.9, industrial: 20_000.8, agricultural: -1 },
        1_000,
        1,
      ),
    ).toBe(30_000 * 48);

    // EMA 稳态还原：verifiedHoursMilli = 103_874，累计四类税 1_038_740 -> 每小时平均税 10_000（¥100），
    // 10_000 * 48 = 480_000 < 1 级保底 1_200_000（¥12,000），绝不能放大 104 倍
    expect(
      computeVideoMoneyAmount(
        { residential: 400_000, commercial: 300_000, industrial: 200_000, agricultural: 138_740 },
        103_874,
        1,
      ),
    ).toBe(BALANCE_CONFIG_V1.money.videoMoneyFloors[0]);

    // 刚开城 0.5h 边界（verifiedHoursMilli = 500）：累计税 15_000 -> 每小时平均 30_000 -> 30_000 * 48 = 1_440_000
    expect(
      computeVideoMoneyAmount(
        { residential: 10_000, commercial: 5_000, industrial: 0, agricultural: 0 },
        500,
        1,
      ),
    ).toBe(30_000 * 48);

    // verifiedHoursMilli <= 0 时一律回退保底（即使累计税非零也不除零）
    expect(
      computeVideoMoneyAmount(
        { residential: 999_999, commercial: 0, industrial: 0, agricultural: 0 },
        0,
        2,
      ),
    ).toBe(BALANCE_CONFIG_V1.money.videoMoneyFloors[1]);
    expect(
      computeVideoMoneyAmount(
        { residential: 999_999, commercial: 0, industrial: 0, agricultural: 0 },
        -500,
        2,
      ),
    ).toBe(BALANCE_CONFIG_V1.money.videoMoneyFloors[1]);

    // 高税城超过本级保底（3 级保底 6_000_000，EMA 10h 累计税 2_000_000 -> 小时税 200_000 × 48 = 9_600_000）
    expect(
      computeVideoMoneyAmount(
        { residential: 800_000, commercial: 600_000, industrial: 400_000, agricultural: 200_000 },
        10_000,
        3,
      ),
    ).toBe(9_600_000);

    // 非法等级夹紧到 [1, 10]
    expect(computeVideoMoneyAmount(zeroTax, 1_000, 0)).toBe(
      BALANCE_CONFIG_V1.money.videoMoneyFloors[0],
    );
    expect(computeVideoMoneyAmount(zeroTax, 1_000, -5)).toBe(
      BALANCE_CONFIG_V1.money.videoMoneyFloors[0],
    );
    expect(computeVideoMoneyAmount(zeroTax, 1_000, 11)).toBe(
      BALANCE_CONFIG_V1.money.videoMoneyFloors[9],
    );
    expect(computeVideoMoneyAmount(zeroTax, 1_000, 99)).toBe(
      BALANCE_CONFIG_V1.money.videoMoneyFloors[9],
    );
  });

  it('computeOfflineExtendHours 按整游戏小时向下取整并夹紧在 [0, 240]', () => {
    const msPerGameHour = BALANCE_CONFIG_V1.time.calendar.secPerGameHour * 1_000;
    const capHours = BALANCE_CONFIG_V1.time.offlineCapGameHours; // 480
    expect(computeOfflineExtendHours(0, capHours)).toBe(0);
    expect(computeOfflineExtendHours(-10_000, capHours)).toBe(0);
    expect(computeOfflineExtendHours(capHours * msPerGameHour, capHours)).toBe(0);
    // 480h + 30s 仍不足 481 整游戏小时 -> 0
    expect(computeOfflineExtendHours(capHours * msPerGameHour + 30_000, capHours)).toBe(0);
    // 481h -> 1
    expect(computeOfflineExtendHours((capHours + 1) * msPerGameHour, capHours)).toBe(1);
    // 720h -> 240，1000h -> 封顶 240
    expect(computeOfflineExtendHours((capHours + 240) * msPerGameHour, capHours)).toBe(240);
    expect(computeOfflineExtendHours((capHours + 520) * msPerGameHour, capHours)).toBe(240);
  });

  it('getVideoMoneyFloor、getDefaultFreeGrantLimits 与 computeEligibleXpMoney 口径一致', () => {
    for (let level = 1; level <= 10; level++) {
      const floor = BALANCE_CONFIG_V1.money.videoMoneyFloors[level - 1] ?? 0;
      expect(getVideoMoneyFloor(level)).toBe(floor);
      for (const amount of [-100, 0, floor - 1, floor, floor + 1, floor + 500_000]) {
        const expected = Math.max(0, amount - floor);
        expect(computeEligibleXpMoney('ad_money', amount, level)).toBe(expected);
        expect(computeEligibleXpMoney('free_grant', amount, level)).toBe(expected);
      }
    }
    expect(getVideoMoneyFloor(0)).toBe(BALANCE_CONFIG_V1.money.videoMoneyFloors[0]);
    expect(getVideoMoneyFloor(99)).toBe(BALANCE_CONFIG_V1.money.videoMoneyFloors[9]);
    expect(computeEligibleXpMoney('ad_money', 1_500_000, 1)).toBe(300_000);
    expect(computeEligibleXpMoney('ad_money', 1_200_000, 1)).toBe(0);
    expect(getDefaultFreeGrantLimits()).toEqual({
      video_money: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.videoMoney,
      speed_up_construction: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.speedUpConstruction,
      reroll_slot: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.rerollSlot,
      double_offline: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.doubleOffline,
      extend_offline: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.extendOffline,
      double_level_reward: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.doubleLevelUpReward,
    });
  });

  it('computeOfflineExtendTax 覆盖整除、逐类向下取整、0/负边界与大数防溢出', () => {
    // 整除：240 / 480 = 1/2
    expect(
      computeOfflineExtendTax(
        { residential: 100_000, commercial: 80_000, industrial: 60_000, agricultural: 40_000 },
        480,
        240,
      ),
    ).toEqual({
      taxByClass: {
        residential: 50_000,
        commercial: 40_000,
        industrial: 30_000,
        agricultural: 20_000,
      },
      totalTax: 140_000,
    });

    // 非整除按四类分别向下取整：每类 floor(10 * 1 / 3) = 3，总计 12（而非 floor(40 / 3) = 13）
    expect(
      computeOfflineExtendTax(
        { residential: 10, commercial: 10, industrial: 10, agricultural: 10 },
        3,
        1,
      ),
    ).toEqual({
      taxByClass: { residential: 3, commercial: 3, industrial: 3, agricultural: 3 },
      totalTax: 12,
    });

    // 0 小时或非法上限返回全 0
    const zeroResult = {
      taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      totalTax: 0,
    };
    expect(
      computeOfflineExtendTax(
        { residential: 10_000, commercial: 20_000, industrial: 30_000, agricultural: 40_000 },
        480,
        0,
      ),
    ).toEqual(zeroResult);
    expect(
      computeOfflineExtendTax(
        { residential: 10_000, commercial: 20_000, industrial: 30_000, agricultural: 40_000 },
        480,
        -10,
      ),
    ).toEqual(zeroResult);
    expect(
      computeOfflineExtendTax(
        { residential: 10_000, commercial: 20_000, industrial: 30_000, agricultural: 40_000 },
        0,
        120,
      ),
    ).toEqual(zeroResult);

    // 负税归 0 与大整数乘除防溢出
    expect(
      computeOfflineExtendTax(
        { residential: 100_000_000_000, commercial: -500, industrial: 0, agricultural: 480 },
        480,
        240,
      ),
    ).toEqual({
      taxByClass: {
        residential: 50_000_000_000,
        commercial: 0,
        industrial: 0,
        agricultural: 240,
      },
      totalTax: 50_000_000_240,
    });
  });
});
