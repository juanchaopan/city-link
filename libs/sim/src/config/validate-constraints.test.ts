import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './balance-v1';
import type { BalanceConfig } from './types';
import { validateBalanceConstraints } from './validate-constraints';

type DeepMutable<T> = T extends object ? { -readonly [K in keyof T]: DeepMutable<T[K]> } : T;

function cloneConfig(): DeepMutable<BalanceConfig> {
  return JSON.parse(JSON.stringify(BALANCE_CONFIG_V1)) as DeepMutable<BalanceConfig>;
}

function scaleMaintenance(cfg: DeepMutable<BalanceConfig>, factor: number): void {
  const { transportInfra: ti, zoning, utilities: u, publicServices: ps, hubs } = cfg.money;
  for (const item of Object.values(ti)) {
    item.dailyMaintenance = Math.round(item.dailyMaintenance * factor);
  }
  zoning.park.dailyMaintenance = Math.round(zoning.park.dailyMaintenance * factor);
  zoning.wasteLand.dailyMaintenance = Math.round(zoning.wasteLand.dailyMaintenance * factor);
  for (const tiers of Object.values(u)) {
    for (const tier of tiers) {
      tier.dailyMaintenance = Math.round(tier.dailyMaintenance * factor);
    }
  }
  for (const svc of Object.values(ps)) {
    svc.fixedDailyMaintenance = Math.round(svc.fixedDailyMaintenance * factor);
    svc.perPopDailyMaintenanceBps = Math.round(svc.perPopDailyMaintenanceBps * factor);
  }
  for (const hub of Object.values(hubs)) {
    hub.dailyMaintenance = Math.round(hub.dailyMaintenance * factor);
  }
}

describe('validateBalanceConstraints 硬约束校验', () => {
  it('BALANCE_CONFIG_V1 通过全部跨字段与 Q-006 硬约束校验', () => {
    const result = validateBalanceConstraints(BALANCE_CONFIG_V1);
    expect(result).toEqual({ ok: true, issues: [] });
  });

  it.each<readonly [string, (cfg: DeepMutable<BalanceConfig>) => void, string]>([
    [
      '地区结算周期不是同步间隔整数倍',
      (cfg) => {
        cfg.time.settlementIntervalSec = 1_500;
      },
      'time.settlementIntervalSec',
    ],
    [
      '每游戏日小时数不为 24',
      (cfg) => {
        cfg.time.calendar.gameHoursPerDay = 20;
      },
      'time.calendar.gameHoursPerDay',
    ],
    [
      '每游戏小时秒数不为 60',
      (cfg) => {
        cfg.time.calendar.secPerGameHour = 30;
      },
      'time.calendar.secPerGameHour',
    ],
    [
      '在市场有效时长与离线封顶不一致',
      (cfg) => {
        cfg.time.inMarketWindowSec = 14_400;
      },
      'time.inMarketWindowSec',
    ],
    [
      '单城单日过路费上限超过 10%（15%）',
      (cfg) => {
        cfg.money.freight.dailyTollCapOfTaxBps = 1_500;
      },
      'money.freight.dailyTollCapOfTaxBps',
    ],
    [
      '公路过路费率低于 5%',
      (cfg) => {
        cfg.money.freight.tollRateBps.road = 400;
      },
      'money.freight.tollRateBps.road',
    ],
    [
      '铁路过路费率超过 10%',
      (cfg) => {
        cfg.money.freight.tollRateBps.rail = 1_200;
      },
      'money.freight.tollRateBps.rail',
    ],
    [
      '港口出口折扣高于机场出口折扣',
      (cfg) => {
        cfg.money.freight.portDiscountBps = 2_500;
      },
      'money.freight.portDiscountBps',
    ],
    [
      '水运折扣低于 2 座公路城过路费',
      (cfg) => {
        cfg.money.freight.waterwayDiscountBps = 1_500;
      },
      'money.freight.waterwayDiscountBps',
    ],
    [
      '水运折扣超过 50%',
      (cfg) => {
        cfg.money.freight.waterwayDiscountBps = 5_500;
      },
      'money.freight.waterwayDiscountBps',
    ],
    [
      '税率正常档偏离 10000 bps',
      (cfg) => {
        cfg.money.taxRateMultipliersBps.normal = 9_500;
      },
      'money.taxRateMultipliersBps.normal',
    ],
    [
      '预算维护倍率未严格递增',
      (cfg) => {
        cfg.money.budgetMaintMultipliersBps.high = 10_000;
      },
      'money.budgetMaintMultipliersBps',
    ],
    [
      '公交站建造价非 0',
      (cfg) => {
        cfg.money.transportInfra.busStop.buildCost = 500;
      },
      'money.transportInfra',
    ],
    [
      '公交线建造价非 0',
      (cfg) => {
        cfg.money.transportInfra.busLine.buildCost = 20;
      },
      'money.transportInfra',
    ],
    [
      '地铁站建造价为 0',
      (cfg) => {
        cfg.money.transportInfra.metroStation.buildCost = 0;
      },
      'money.transportInfra',
    ],
    [
      '地铁线建造价为 0',
      (cfg) => {
        cfg.money.transportInfra.metroLine.buildCost = 0;
      },
      'money.transportInfra',
    ],
    [
      '破产红线与参考日维护费公式不匹配',
      (cfg) => {
        cfg.money.bankruptcyRedlines[3] = -100_000;
      },
      'money.bankruptcyRedlines[3]',
    ],
    [
      '参考日维护费未随等级递增',
      (cfg) => {
        cfg.money.referenceDailyMaintenance[4] = cfg.money.referenceDailyMaintenance[3];
      },
      'money.referenceDailyMaintenance[4]',
    ],
    [
      '1 级升级奖励非 0',
      (cfg) => {
        cfg.money.levelUpRewards[0] = 1_000;
      },
      'money.levelUpRewards[0]',
    ],
    [
      '视频保底未严格递增',
      (cfg) => {
        cfg.money.videoMoneyFloors[5] = cfg.money.videoMoneyFloors[4];
      },
      'money.videoMoneyFloors[5]',
    ],
    [
      '岗位星级分配行之和不为 10000',
      (cfg) => {
        cfg.growth.jobStarDistributionBps[2][0] = 2_500;
      },
      'growth.jobStarDistributionBps[2]',
    ],
    [
      '新居民学历分配行之和不为 10000',
      (cfg) => {
        cfg.growth.newResidentEducationBps[5][3] = 1_000;
      },
      'growth.newResidentEducationBps[5]',
    ],
    [
      '满意度五档门槛未严格递增',
      (cfg) => {
        cfg.growth.satisfaction.thresholds[2] = cfg.growth.satisfaction.thresholds[1];
      },
      'growth.satisfaction.thresholds[2]',
    ],
    [
      '很差满意度经验系数非 0',
      (cfg) => {
        cfg.experience.satisfactionXpMultipliersBps.veryPoor = 1_000;
      },
      'experience.satisfactionXpMultipliersBps.veryPoor',
    ],
    [
      '搬入率随满意度倒挂',
      (cfg) => {
        cfg.growth.moveInRateBySatBps.good = 1_000;
      },
      'growth.moveInRateBySatBps',
    ],
    [
      '图书馆中学上限不高于基础上限',
      (cfg) => {
        cfg.growth.educationCapBps.middleWithLibrary = cfg.growth.educationCapBps.middle;
      },
      'growth.educationCapBps.middleWithLibrary',
    ],
    [
      '图书馆中学升学率不高于基础升学率',
      (cfg) => {
        cfg.growth.educationAdvanceRateBps.middleWithLibrary =
          cfg.growth.educationAdvanceRateBps.middle;
      },
      'growth.educationAdvanceRateBps.middleWithLibrary',
    ],
    [
      '桥最大跨度小于通航河最宽处 + 2',
      (cfg) => {
        cfg.map.terrain.maxBridgeSpan = 7;
      },
      'map.terrain.maxBridgeSpan',
    ],
    [
      '共享边连续可建地段保底不足 24 格',
      (cfg) => {
        cfg.map.terrain.minSharedEdgeBuildableSpan = 20;
      },
      'map.terrain.minSharedEdgeBuildableSpan',
    ],
    [
      '可建纯平地保底低于 60%',
      (cfg) => {
        cfg.map.terrain.minBuildableRatioBps = 5_500;
      },
      'map.terrain.minBuildableRatioBps',
    ],
    [
      '可架桥最大间隔超过 32 格',
      (cfg) => {
        cfg.map.terrain.maxBridgeableGap = 36;
      },
      'map.terrain.maxBridgeableGap',
    ],
    [
      '地块深度超过刷子深度',
      (cfg) => {
        cfg.growth.lotSizes.residential.high.depth.max = 4;
      },
      'growth.lotSizes.residential.high.depth.max',
    ],
    [
      '尺寸表缩成 1×1 导致满城超 1 万栋',
      (cfg) => {
        const oneByOne = { width: { min: 1, max: 1 }, depth: { min: 1, max: 1 } };
        cfg.growth.lotSizes.residential.low = { ...oneByOne };
        cfg.growth.lotSizes.mall.low = { ...oneByOne };
        cfg.growth.lotSizes.office.low = { ...oneByOne };
        cfg.growth.lotSizes.industrial.low = { ...oneByOne };
      },
      'growth.lotSizes.low',
    ],
    [
      '删除一座奖励建筑破坏 30 座与单气候 26 座约束',
      (cfg) => {
        cfg.map.rewardBuildings.pop();
      },
      'map.rewardBuildings',
    ],
    [
      '奖励建筑 ID 重复',
      (cfg) => {
        const second = cfg.map.rewardBuildings[1];
        if (second) {
          second.id = 'city_hall';
        }
      },
      'map.rewardBuildings[1].id',
    ],
    [
      '市政厅日维护费高于同级建筑',
      (cfg) => {
        const hall = cfg.map.rewardBuildings.find((b) => b.id === 'city_hall');
        if (hall) {
          hall.dailyMaintenance = 480;
        }
      },
      'map.rewardBuildings.city_hall',
    ],
    [
      '2 级经验门槛过高导致首开 10 分钟无法升级',
      (cfg) => {
        cfg.experience.levelThresholds[1] = 500;
      },
      'experience.levelThresholds[1]',
    ],
    [
      '2 级经验门槛过低导致第 1 分钟瞬间升级',
      (cfg) => {
        cfg.experience.levelThresholds[1] = 5;
      },
      'experience.levelThresholds[1]',
    ],
    [
      '单座奖励建筑日维护费超过解锁该级新增日税',
      (cfg) => {
        const hall = cfg.map.rewardBuildings.find((b) => b.id === 'city_hall');
        if (hall) {
          hall.dailyMaintenance = 10_000;
        }
      },
      'map.rewardBuildings.city_hall.dailyMaintenance',
    ],
    [
      '10 级奖励建筑维护暴增导致全造齐 26 座亏损',
      (cfg) => {
        const tower = cfg.map.rewardBuildings.find((b) => b.id === 'sightseeing_tower');
        if (tower) {
          tower.dailyMaintenance = 9_000_000;
        }
      },
      'map.rewardBuildings',
    ],
    [
      '开局资金归零导致第二座城现金流为负',
      (cfg) => {
        cfg.money.startingMoney = 0;
      },
      'money.startingMoney',
    ],
  ])('逐条破坏硬约束：%s', (_label, mutate, expectedPath) => {
    const cfg = cloneConfig();
    mutate(cfg);
    const result = validateBalanceConstraints(cfg);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ path: expectedPath, code: 'CONSTRAINT' }),
    );
  });

  it('维护费翻倍同时触发维护占比超限、仅水运亏损、孤岛城亏损与第二座城现金为负', () => {
    const cfg = cloneConfig();
    scaleMaintenance(cfg, 2);
    const result = validateBalanceConstraints(cfg);
    expect(result.ok).toBe(false);
    const paths = result.issues.map((issue) => issue.path);
    expect(result.issues.every((issue) => issue.code === 'CONSTRAINT')).toBe(true);
    expect(paths).toContain('money.referenceDailyMaintenance[0]');
    expect(paths).toContain('money.freight.waterwayDiscountBps');
    expect(paths).toContain('money');
    expect(paths).toContain('money.startingMoney');
  });

  it('维护费大幅缩水触发维护占税比低于下限', () => {
    const cfg = cloneConfig();
    scaleMaintenance(cfg, 0.2);
    const result = validateBalanceConstraints(cfg);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ path: 'money.referenceDailyMaintenance[0]', code: 'CONSTRAINT' }),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({ path: 'money.referenceDailyMaintenance[4]', code: 'CONSTRAINT' }),
    );
  });
});
