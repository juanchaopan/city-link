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
    svc.perCoveredPopDailyMaintenance = Math.round(svc.perCoveredPopDailyMaintenance * factor);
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
      '机场出口折扣达到 10000 bps',
      (cfg) => {
        cfg.money.freight.airportDiscountBps = 10_000;
      },
      'money.freight.airportDiscountBps',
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
      '农业单格税不低于低密工业单格税',
      (cfg) => {
        cfg.money.agrBaseTaxPerUnitStarPerDay = 300;
      },
      'money.agrBaseTaxPerUnitStarPerDay',
    ],
    [
      '住宅分区中密度造价低于低密度',
      (cfg) => {
        cfg.money.zoning.residentialBuildCost.medium = 2_000;
      },
      'money.zoning.residentialBuildCost',
    ],
    [
      '商业分区高密度造价低于中密度',
      (cfg) => {
        cfg.money.zoning.commercialBuildCost.high = 5_000;
      },
      'money.zoning.commercialBuildCost',
    ],
    [
      '工业分区低密度造价高于中密度',
      (cfg) => {
        cfg.money.zoning.industrialBuildCost.low = 10_000;
      },
      'money.zoning.industrialBuildCost',
    ],
    [
      '四车道造价低于两车道',
      (cfg) => {
        cfg.money.transportInfra.fourLaneRoad.buildCost = 3_000;
      },
      'money.transportInfra.fourLaneRoad.buildCost',
    ],
    [
      '国际机场造价低于国内机场',
      (cfg) => {
        cfg.money.hubs.internationalAirport.buildCost = 10_000_000;
      },
      'money.hubs.internationalAirport.buildCost',
    ],
    [
      '水厂 2 级造价低于 1 级',
      (cfg) => {
        cfg.money.utilities.waterPlant[1].buildCost = 200_000;
      },
      'money.utilities.waterPlant',
    ],
    [
      '破产红线与参考日维护费公式不匹配',
      (cfg) => {
        cfg.money.bankruptcyRedlines[3] = -10_000_000;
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
      '参考日维护费与实算总维护费偏差超过 5%',
      (cfg) => {
        cfg.money.referenceDailyMaintenance[2] = 2_800_000;
        cfg.money.bankruptcyRedlines[2] = -2_800_000 * cfg.money.bankruptcyRedlineDays;
      },
      'money.referenceDailyMaintenance[2]',
    ],
    [
      '1 级升级奖励非 0',
      (cfg) => {
        cfg.money.levelUpRewards[0] = 100_000;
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
      '1 级经验门槛非 0',
      (cfg) => {
        cfg.experience.levelThresholds[0] = 10;
      },
      'experience.levelThresholds[0]',
    ],
    [
      '住宅商业星级上限随等级倒退',
      (cfg) => {
        cfg.experience.resComStarCaps[4] = 1;
      },
      'experience.resComStarCaps[4]',
    ],
    [
      '含科技园农业星级上限低于基础上限',
      (cfg) => {
        cfg.experience.agrStarCapsWithTechPark[4] = 1;
      },
      'experience.agrStarCapsWithTechPark[4]',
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
      '满意度基础分超出 [minScore, maxScore]',
      (cfg) => {
        cfg.growth.satisfaction.baseScore = 1_200;
      },
      'growth.satisfaction.baseScore',
    ],
    [
      '满意度五档门槛未严格递增',
      (cfg) => {
        cfg.growth.satisfaction.thresholds[2] = cfg.growth.satisfaction.thresholds[1];
      },
      'growth.satisfaction.thresholds[2]',
    ],
    [
      '满意度门槛未严格位于 minScore 与 maxScore 之间',
      (cfg) => {
        cfg.growth.satisfaction.thresholds[0] = 0;
      },
      'growth.satisfaction.thresholds',
    ],
    [
      '环境收入星级门槛未严格递增',
      (cfg) => {
        cfg.growth.environment.envIncomeStarThresholds[2] = 0;
      },
      'growth.environment.envIncomeStarThresholds[2]',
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
      '人才中心学历转移分量之和不等于 totalShift',
      (cfg) => {
        cfg.growth.talentCenterShiftBps.toMiddle = 400;
      },
      'growth.talentCenterShiftBps',
    ],
    [
      '拥堵系数上限低于下限',
      (cfg) => {
        cfg.traffic.congestion.maxBps = 5_000;
      },
      'traffic.congestion.maxBps',
    ],
    [
      '客户端穿城拥堵系数上限低于下限',
      (cfg) => {
        cfg.traffic.congestion.clientTransitMaxBps = 5_000;
      },
      'traffic.congestion.clientTransitMaxBps',
    ],
    [
      '通航河宽大于弯道最宽处',
      (cfg) => {
        cfg.map.terrain.navigableRiverWidth = 7;
      },
      'map.terrain.navigableRiverBendMaxWidth',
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
      '地块宽度 min 大于 max',
      (cfg) => {
        cfg.growth.lotSizes.residential.low.width.min = 3;
      },
      'growth.lotSizes.residential.low',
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
      'growth.lotSizes',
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
        const hall = cfg.map.rewardBuildings[0];
        if (hall) {
          hall.dailyMaintenance = 48_000;
        }
      },
      'map.rewardBuildings[0].dailyMaintenance',
    ],
    [
      '市政服务中心维护倍率超过 10000 bps',
      (cfg) => {
        const civic = cfg.map.rewardBuildings[26];
        if (civic?.modifiers[0]) {
          civic.modifiers[0].value = 12_000;
        }
      },
      'map.rewardBuildings[26]',
    ],
    [
      '农业科技园产量倍率与 growth 配置不一致',
      (cfg) => {
        const park = cfg.map.rewardBuildings[10];
        if (park?.modifiers[1]) {
          park.modifiers[1].value = 14_000;
        }
      },
      'map.rewardBuildings[10]',
    ],
    [
      '图书馆中学上限增量与 growth 配置不一致',
      (cfg) => {
        const lib = cfg.map.rewardBuildings[2];
        if (lib?.modifiers[0]) {
          lib.modifiers[0].value = 600;
        }
      },
      'map.rewardBuildings[2]',
    ],
    [
      '图书馆中学升学率增量与 growth 配置不一致',
      (cfg) => {
        const lib = cfg.map.rewardBuildings[2];
        if (lib?.modifiers[1]) {
          lib.modifiers[1].value = 40;
        }
      },
      'map.rewardBuildings[2]',
    ],
    [
      '人才中心学历上移与 growth 配置不一致',
      (cfg) => {
        const tc = cfg.map.rewardBuildings[16];
        if (tc?.modifiers[0]) {
          tc.modifiers[0].value = 600;
        }
      },
      'map.rewardBuildings[16]',
    ],
    [
      '会展中心办公学历倍率与 growth 配置不一致',
      (cfg) => {
        const cc = cfg.map.rewardBuildings[20];
        if (cc?.modifiers[0]) {
          cc.modifiers[0].value = 7_500;
        }
      },
      'map.rewardBuildings[20]',
    ],
    [
      '科技园高科技权重倍率与 growth 配置不一致',
      (cfg) => {
        const tp = cfg.map.rewardBuildings[19];
        if (tp?.modifiers[0]) {
          tp.modifiers[0].value = 25_000;
        }
      },
      'map.rewardBuildings[19]',
    ],
    [
      '博物馆环境收入放宽与 growth 配置不一致',
      (cfg) => {
        const museum = cfg.map.rewardBuildings[21];
        if (museum?.modifiers[0]) {
          museum.modifiers[0].value = -20;
        }
      },
      'map.rewardBuildings[21]',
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
      '10 级奖励建筑维护暴增导致全造齐 26 座亏损',
      (cfg) => {
        const tower = cfg.map.rewardBuildings[25];
        if (tower) {
          tower.dailyMaintenance = 900_000_000;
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

  it('维护费翻倍同时触发维护占比超限、参考日维护偏差、仅水运亏损、孤岛城亏损与第二座城现金为负', () => {
    const cfg = cloneConfig();
    scaleMaintenance(cfg, 2);
    const result = validateBalanceConstraints(cfg);
    expect(result.ok).toBe(false);
    const paths = result.issues.map((issue) => issue.path);
    expect(result.issues.every((issue) => issue.code === 'CONSTRAINT')).toBe(true);
    expect(paths).toContain('money.maintenanceRatio[0]');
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
      expect.objectContaining({ path: 'money.maintenanceRatio[0]', code: 'CONSTRAINT' }),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({ path: 'money.maintenanceRatio[4]', code: 'CONSTRAINT' }),
    );
  });

  it('单座奖励建筑日维护费超过解锁该级新增日税触发上限约束', () => {
    const cfg = cloneConfig();
    const eco = cfg.map.rewardBuildings[1];
    expect(eco?.id).toBe('eco_center');
    if (eco) {
      eco.dailyMaintenance = 1_000_000;
    }
    const result = validateBalanceConstraints(cfg);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        path: 'map.rewardBuildings[1].dailyMaintenance',
        code: 'CONSTRAINT',
      }),
    );
    const capIssue = result.issues.find(
      (i) =>
        i.path === 'map.rewardBuildings[1].dailyMaintenance' &&
        i.code === 'CONSTRAINT' &&
        i.message.includes('新增日税'),
    );
    expect(capIssue).toBeDefined();
  });

  it('奖励建筑 ID 含控制字符或超长时，重复 ID 与维护费超限报错均安全转义并截断', () => {
    const cfg = cloneConfig();
    const maliciousId = `bad\nid\r\u001b[31m_${'x'.repeat(100)}`;
    const first = cfg.map.rewardBuildings[1];
    const second = cfg.map.rewardBuildings[3];
    if (first && second) {
      first.id = maliciousId;
      first.dailyMaintenance = 1_000_000;
      second.id = maliciousId;
    }
    const result = validateBalanceConstraints(cfg);
    expect(result.ok).toBe(false);

    const dupIssue = result.issues.find(
      (i) => i.path === 'map.rewardBuildings[3].id' && i.code === 'CONSTRAINT',
    );
    const maintIssue = result.issues.find(
      (i) =>
        i.path === 'map.rewardBuildings[1].dailyMaintenance' &&
        i.code === 'CONSTRAINT' &&
        i.message.includes('新增日税'),
    );
    for (const issue of [dupIssue, maintIssue]) {
      const msg = issue?.message ?? '';
      expect(issue).toBeDefined();
      expect(msg).toContain('\\n');
      expect(msg).toContain('\\r');
      expect(msg).toContain('\\u001b');
      expect(msg).toContain('...');
      expect(msg).not.toContain('\n');
      expect(msg).not.toContain('\r');
      expect(msg).not.toContain('\u001b');
    }
  });
});
