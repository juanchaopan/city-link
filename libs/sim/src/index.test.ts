import { describe, expect, it } from 'vitest';
import {
  BALANCE_CONFIG_V1,
  BPS_SCALE,
  CONFIG_VERSION,
  DEFAULT_BALANCE_CONFIG,
  getBalanceConfig,
  isSupportedConfigVersion,
  REWARD_BUILDINGS_V1,
  SETTLEMENT_INTERVAL_MS,
  SUPPORTED_CONFIG_VERSIONS,
  SYNC_INTERVAL_MS,
} from './index';

describe('同步和结算周期', () => {
  it('由默认配置的秒数派生且保持整数倍关系', () => {
    expect(SYNC_INTERVAL_MS).toBe(120_000);
    expect(SETTLEMENT_INTERVAL_MS).toBe(1_440_000);
    expect(SETTLEMENT_INTERVAL_MS % SYNC_INTERVAL_MS).toBe(0);
  });
});

describe('数值配置版本注册表', () => {
  it('默认配置与 v1 版本注册一致', () => {
    expect(BPS_SCALE).toBe(10_000);
    expect(CONFIG_VERSION).toBe(1);
    expect(SUPPORTED_CONFIG_VERSIONS).toEqual([1]);
    expect(DEFAULT_BALANCE_CONFIG).toBe(BALANCE_CONFIG_V1);
    expect(getBalanceConfig(1)).toBe(BALANCE_CONFIG_V1);
    expect(isSupportedConfigVersion(1)).toBe(true);
  });

  it('不支持或非法的版本号返回 undefined 和 false', () => {
    for (const badVersion of [0, -1, 2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(getBalanceConfig(badVersion)).toBeUndefined();
      expect(isSupportedConfigVersion(badVersion)).toBe(false);
    }
  });
});

describe('Q-006 v1 核心数值核对', () => {
  it('开局资金、公交免费与地铁造价符合设计', () => {
    const { money } = BALANCE_CONFIG_V1;
    expect(money.startingMoney).toBe(35_000);
    expect(money.clearForestPerTile).toBe(15);
    expect(money.renameCityFee).toBe(5_000);

    expect(money.transportInfra.busStop).toEqual({ buildCost: 0, dailyMaintenance: 120 });
    expect(money.transportInfra.busLine).toEqual({ buildCost: 0, dailyMaintenance: 10 });
    expect(money.transportInfra.metroStation).toEqual({
      buildCost: 30_000,
      dailyMaintenance: 4_800,
    });
    expect(money.transportInfra.metroLine).toEqual({ buildCost: 450, dailyMaintenance: 60 });

    expect(money.freight.waterwayDiscountBps).toBe(3_500);
    expect(money.freight.airportDiscountBps).toBe(2_000);
    expect(money.freight.portDiscountBps).toBe(1_000);
  });

  it('经验门槛与破产红线符合设计', () => {
    const { experience, money } = BALANCE_CONFIG_V1;
    expect(experience.levelThresholds[0]).toBe(0);
    expect(experience.levelThresholds[1]).toBe(110);
    expect(experience.levelThresholds[9]).toBe(38_600_000);
    expect(experience.incomeXpRateBps).toBe(30);

    for (let i = 0; i < 10; i += 1) {
      const refMaint = money.referenceDailyMaintenance[i];
      const redline = money.bankruptcyRedlines[i];
      expect(refMaint).toBeDefined();
      expect(redline).toBe(-(refMaint ?? 0) * money.bankruptcyRedlineDays);
    }
  });

  it('30 座奖励建筑总数、单气候上限与服务端标记准确', () => {
    expect(BALANCE_CONFIG_V1.map.rewardBuildings).toBe(REWARD_BUILDINGS_V1);
    expect(REWARD_BUILDINGS_V1).toHaveLength(30);

    const uniqueIds = new Set(REWARD_BUILDINGS_V1.map((item) => item.id));
    expect(uniqueIds.size).toBe(30);

    for (const climate of ['cold', 'temperate', 'hot'] as const) {
      const available = REWARD_BUILDINGS_V1.filter(
        (item) => item.climate === 'all' || item.climate === climate,
      );
      expect(available).toHaveLength(26);
      const totalMaint = available.reduce((sum, item) => sum + item.dailyMaintenance, 0);
      expect(totalMaint).toBe(399_480);
    }

    const serverUsedCount = REWARD_BUILDINGS_V1.filter((item) => item.usedByServer).length;
    expect(serverUsedCount).toBe(16);
  });

  it('#23 定型地形参数与虚构海外目的地准确', () => {
    const { terrain } = BALANCE_CONFIG_V1.map;
    expect(terrain).toEqual({
      mapSize: 256,
      regionGridSize: 4,
      heightLevels: 5,
      slopeRunTiles: 1,
      navigableRiverWidth: 5,
      navigableRiverBendMaxWidth: 6,
      maxBridgeSpan: 8,
      maxBridgeableGap: 24,
      minBuildableRatioBps: 6_000,
      minSharedEdgeBuildableSpan: 24,
      minSharedEdgeInwardDepth: 6,
      waterfrontFlatLotSize: { width: 6, depth: 6 },
      largeLakeMinTiles: 1_200,
      riverPortMinWaterfrontFootprint: { width: 3, depth: 2 },
      internationalPortMinWaterfrontFootprint: { width: 4, depth: 4 },
      regionBatchGenerateSize: 4,
      regionPregenerateRemainingSlots: 4,
    });

    expect(BALANCE_CONFIG_V1.demand.foreignDestinationNames).toEqual([
      '海蓝联邦',
      '银帆共和国',
      '星港联盟',
      '琥珀群岛',
      '青岚合众国',
      '白鸥自由港',
    ]);
  });

  it('概率分布矩阵每行之和严格等于 BPS_SCALE', () => {
    for (const row of BALANCE_CONFIG_V1.growth.jobStarDistributionBps) {
      expect(row.reduce((sum, v) => sum + v, 0)).toBe(BPS_SCALE);
    }
    for (const row of BALANCE_CONFIG_V1.growth.newResidentEducationBps) {
      expect(row.reduce((sum, v) => sum + v, 0)).toBe(BPS_SCALE);
    }
  });
});
