import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  canCityLevelUp,
  capDisplayXp,
  computeEligibleXpMoney,
  computeHourlyXpGain,
  getStarCapForCity,
  getUnlockRequirement,
  LEVEL_UNLOCK_CATALOG,
  listUnlocksAtLevel,
  updateXpLevelMilestones,
} from './level-unlocks';

describe('level-unlocks: 经验来源过滤与每小时经验公式', () => {
  it('computeEligibleXpMoney 严格区分全额、超保底与不计入来源', () => {
    const lv2Floor = BALANCE_CONFIG_V1.money.videoMoneyFloors[1]; // 2_500_000
    for (const src of ['tax', 'offline', 'offline_double', 'offline_extend', 'toll'] as const) {
      expect(computeEligibleXpMoney(src, 1_234_567, 2)).toBe(1_234_567);
    }
    for (const src of ['opening', 'refund', 'level_reward', 'level_reward_double'] as const) {
      expect(computeEligibleXpMoney(src, 9_999_999, 2)).toBe(0);
    }
    // 视频资金和直接领取仅超出本级保底部分计入
    expect(computeEligibleXpMoney('ad_money', lv2Floor, 2)).toBe(0);
    expect(computeEligibleXpMoney('ad_money', lv2Floor - 1, 2)).toBe(0);
    expect(computeEligibleXpMoney('ad_money', lv2Floor + 500_000, 2)).toBe(500_000);
    expect(computeEligibleXpMoney('free_grant', lv2Floor + 123_456, 2)).toBe(123_456);
    expect(computeEligibleXpMoney('tax', -100, 1)).toBe(0);
  });

  it('computeHourlyXpGain 在负资或很差满意度时人口项归零，资金项正常计入', () => {
    // 人口 10,000 -> sqrt = 100；很好 15,000 bps -> popXp = 150；1,000,000 分 * 30 / 1,000,000 = 30
    expect(
      computeHourlyXpGain({
        population: 10_000,
        satisfactionTier: 'very_good',
        money: 0,
        eligibleIncomeCents: 1_000_000,
      }),
    ).toEqual({ popXp: 150, moneyXp: 30, totalXp: 180 });

    // 支持数值档位 0..4
    expect(
      computeHourlyXpGain({
        population: 10_000,
        satisfactionTier: 3,
        money: 500,
        eligibleIncomeCents: 0,
      }),
    ).toEqual({ popXp: 125, moneyXp: 0, totalXp: 125 });

    // 满意度很差 -> 人口项强制为 0
    expect(
      computeHourlyXpGain({
        population: 10_000,
        satisfactionTier: 'very_poor',
        money: 500_000,
        eligibleIncomeCents: 1_000_000,
      }),
    ).toEqual({ popXp: 0, moneyXp: 30, totalXp: 30 });
    expect(
      computeHourlyXpGain({
        population: 10_000,
        satisfactionTier: 0,
        money: 500_000,
        eligibleIncomeCents: 1_000_000,
      }),
    ).toEqual({ popXp: 0, moneyXp: 30, totalXp: 30 });

    // 资金为负 -> 人口项强制为 0，但资金项照常算
    expect(
      computeHourlyXpGain({
        population: 10_000,
        satisfactionTier: 'very_good',
        money: -1,
        eligibleIncomeCents: 1_000_000,
      }),
    ).toEqual({ popXp: 0, moneyXp: 30, totalXp: 30 });
  });

  it('capDisplayXp、canCityLevelUp 与 updateXpLevelMilestones 覆盖全部边界', () => {
    const t = BALANCE_CONFIG_V1.experience.levelThresholds;
    // L < 9 封顶在 levelThresholds[L + 1]
    expect(capDisplayXp(999_999, 1)).toBe(t[2]);
    expect(capDisplayXp(999_999, 2)).toBe(t[3]);
    expect(capDisplayXp(99_999_999, 8)).toBe(t[9]);
    // L >= 9 封顶在 levelThresholds[9]
    expect(capDisplayXp(99_999_999, 9)).toBe(t[9]);
    expect(capDisplayXp(99_999_999, 10)).toBe(t[9]);
    expect(capDisplayXp(50, 1)).toBe(50);

    // 升级判定
    expect(canCityLevelUp(1, t[1] - 1)).toBe(false);
    expect(canCityLevelUp(1, t[1])).toBe(true);
    expect(canCityLevelUp(9, t[9])).toBe(true);
    expect(canCityLevelUp(10, 999_999_999)).toBe(false);

    // 首次达标时刻表：跨多级同时写入，且后续不覆盖已记录时刻
    const m1 = updateXpLevelMilestones([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 3_000, 10_000);
    expect(m1).toEqual([0, 10_000, 10_000, 0, 0, 0, 0, 0, 0, 0]);
    const m2 = updateXpLevelMilestones(m1, 80_000, 20_000);
    expect(m2).toEqual([0, 10_000, 10_000, 20_000, 0, 0, 0, 0, 0, 0]);
  });
});

describe('level-unlocks: 十级解锁目录与星级上限', () => {
  it('目录涵盖 30 座奖励建筑并支持别名查询', () => {
    const rewardItems = LEVEL_UNLOCK_CATALOG.filter((i) => i.kind === 'reward_building');
    expect(rewardItems).toHaveLength(30);
    expect(getUnlockRequirement('four_lane')?.unlockLevel).toBe(2);
    expect(getUnlockRequirement('river_port')?.id).toBe('riverPort');
    expect(getUnlockRequirement('police_station')?.unlockLevel).toBe(2);
    expect(getUnlockRequirement('civic_service_center')?.unlockLevel).toBe(10);
    expect(getUnlockRequirement('unknown_item')).toBeUndefined();
  });

  it('2 级仪式不展示内河码头，10 级内陆城不展示国际港且按气候精确过滤奖励建筑', () => {
    const lv2All = listUnlocksAtLevel(2).map((i) => i.id);
    const lv2Ritual = listUnlocksAtLevel(2, { ritualOnly: true }).map((i) => i.id);
    expect(lv2All).toContain('riverPort');
    expect(lv2Ritual).not.toContain('riverPort');
    expect(lv2Ritual).toEqual(
      expect.arrayContaining([
        'four_lane',
        'agricultural',
        'elementarySchool',
        'policeStation',
        'waste_site',
        'city_hall',
        'eco_center',
      ]),
    );

    const lv6Cold = listUnlocksAtLevel(6, { climate: 'cold', ritualOnly: true }).map((i) => i.id);
    expect(lv6Cold).toContain('ice_world');
    expect(lv6Cold).not.toContain('flower_sea_park');
    expect(lv6Cold).not.toContain('tropical_garden');

    const lv10Inland = listUnlocksAtLevel(10, {
      climate: 'temperate',
      coastal: false,
      ritualOnly: true,
    }).map((i) => i.id);
    expect(lv10Inland).toEqual(['sightseeing_tower', 'civic_service_center', 'lakeside_old_town']);
    expect(lv10Inland).not.toContain('internationalPort');

    const lv10CoastalHot = listUnlocksAtLevel(10, {
      climate: 'hot',
      coastal: true,
      ritualOnly: true,
    }).map((i) => i.id);
    expect(lv10CoastalHot).toEqual([
      'internationalPort',
      'sightseeing_tower',
      'civic_service_center',
      'seaside_resort',
    ]);
  });

  it('getStarCapForCity 与配置表四类星级上限逐级一致', () => {
    for (let lvl = 1; lvl <= 10; lvl++) {
      expect(getStarCapForCity(lvl, 'residential')).toBe(
        BALANCE_CONFIG_V1.experience.resComStarCaps[lvl - 1],
      );
      expect(getStarCapForCity(lvl, 'commercial')).toBe(
        BALANCE_CONFIG_V1.experience.resComStarCaps[lvl - 1],
      );
      expect(getStarCapForCity(lvl, 'industrial')).toBe(
        BALANCE_CONFIG_V1.experience.indStarCaps[lvl - 1],
      );
      expect(getStarCapForCity(lvl, 'agricultural', false)).toBe(
        BALANCE_CONFIG_V1.experience.agrStarCaps[lvl - 1],
      );
      expect(getStarCapForCity(lvl, 'agricultural', true)).toBe(
        BALANCE_CONFIG_V1.experience.agrStarCapsWithTechPark[lvl - 1],
      );
    }
  });
});
