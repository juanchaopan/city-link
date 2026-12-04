import { describe, expect, it } from 'vitest';
import {
  BALANCE_CONFIG_V1,
  BPS_SCALE,
  CONFIG_VERSION,
  CURRENCY_SUBUNIT_PER_YUAN,
  DEFAULT_BALANCE_CONFIG,
  getBalanceConfig,
  isSupportedConfigVersion,
  REWARD_BUILDINGS_V1,
  SETTLEMENT_INTERVAL_MS,
  SUPPORTED_CONFIG_VERSIONS,
  SYNC_INTERVAL_MS,
} from './index';

function assertDeepFrozen(root: unknown): void {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== 'object') {
      continue;
    }
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    expect(Object.isFrozen(current)).toBe(true);
    for (const child of Object.values(current as Record<string, unknown>)) {
      stack.push(child);
    }
  }
}

describe('同步和结算周期', () => {
  it('由默认配置的秒数派生且保持整数倍关系', () => {
    expect(SYNC_INTERVAL_MS).toBe(120_000);
    expect(SETTLEMENT_INTERVAL_MS).toBe(1_440_000);
    expect(SETTLEMENT_INTERVAL_MS % SYNC_INTERVAL_MS).toBe(0);
  });
});

describe('数值配置版本注册表与运行时不可变性', () => {
  it('默认配置与 v1 版本注册一致', () => {
    expect(BPS_SCALE).toBe(10_000);
    expect(CURRENCY_SUBUNIT_PER_YUAN).toBe(100);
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

  it('导出的配置表、奖励建筑表与版本列表均深度冻结且不可原地篡改', () => {
    assertDeepFrozen(BALANCE_CONFIG_V1);
    assertDeepFrozen(REWARD_BUILDINGS_V1);
    assertDeepFrozen(SUPPORTED_CONFIG_VERSIONS);

    expect(() => {
      (BALANCE_CONFIG_V1.money as { startingMoney: number }).startingMoney = 0;
    }).toThrow(TypeError);
    expect(() => {
      (REWARD_BUILDINGS_V1[0] as { dailyMaintenance: number }).dailyMaintenance = 0;
    }).toThrow(TypeError);
    expect(() => {
      (SUPPORTED_CONFIG_VERSIONS as number[]).push(2);
    }).toThrow(TypeError);
  });

  it('BALANCE_CONFIG_V1 内部不存在共享对象或数组引用别名', () => {
    const visited = new Set<object>();
    const stack: unknown[] = [BALANCE_CONFIG_V1];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === null || typeof current !== 'object') {
        continue;
      }
      expect(visited.has(current)).toBe(false);
      visited.add(current);
      for (const child of Object.values(current as Record<string, unknown>)) {
        stack.push(child);
      }
    }

    expect(BALANCE_CONFIG_V1.money.utilities.windPowerPlant).not.toBe(
      BALANCE_CONFIG_V1.money.utilities.solarPowerPlant,
    );
    expect(BALANCE_CONFIG_V1.growth.lotSizes.mall).not.toBe(
      BALANCE_CONFIG_V1.growth.lotSizes.office,
    );
    expect(BALANCE_CONFIG_V1.map.utilities.waterPlant).not.toBe(
      BALANCE_CONFIG_V1.map.utilities.groundwaterPlant,
    );
    const iceWorld = REWARD_BUILDINGS_V1.find((b) => b.id === 'ice_world');
    const flowerSea = REWARD_BUILDINGS_V1.find((b) => b.id === 'flower_sea_park');
    expect(iceWorld?.modifiers).not.toBe(flowerSea?.modifiers);
  });
});

describe('Q-006 v1 核心数值核对（整数分）', () => {
  it('开局资金、税率基准、公共服务、公交免费与地铁造价符合设计', () => {
    const { money, demand } = BALANCE_CONFIG_V1;
    expect(money.startingMoney).toBe(3_500_000);
    expect(money.clearForestPerTile).toBe(1_500);
    expect(money.renameCityFee).toBe(500_000);
    expect(money.resBaseTaxPerPersonStarPerDay).toBe(1_200);
    expect(money.comBaseTaxPerJobStarPerDay).toBe(1_200);
    expect(money.indBaseTaxPerJobStarPerDay).toBe(1_200);
    expect(money.agrBaseTaxPerUnitStarPerDay).toBe(72);

    expect(money.transportInfra.busStop).toEqual({ buildCost: 0, dailyMaintenance: 12_000 });
    expect(money.transportInfra.busLine).toEqual({ buildCost: 0, dailyMaintenance: 1_000 });
    expect(money.transportInfra.metroStation).toEqual({
      buildCost: 3_000_000,
      dailyMaintenance: 480_000,
    });
    expect(money.transportInfra.metroLine).toEqual({
      buildCost: 45_000,
      dailyMaintenance: 6_000,
    });

    expect(money.publicServices.policeStation.perCoveredPopDailyMaintenance).toBe(85);
    expect(money.publicServices.fireStation.perCoveredPopDailyMaintenance).toBe(85);
    expect(money.publicServices.hospital.perCoveredPopDailyMaintenance).toBe(155);
    expect(money.publicServices.elementarySchool.perCoveredPopDailyMaintenance).toBe(75);
    expect(money.publicServices.middleSchool.perCoveredPopDailyMaintenance).toBe(100);

    expect(money.rewardPriceTiers).toEqual({
      small: 800_000,
      medium: 4_500_000,
      large: 16_000_000,
      xlarge: 45_000_000,
    });
    expect(demand.buildingMaterialSpendUnitPrice).toBe(15_000);

    expect(money.freight.waterwayDiscountBps).toBe(3_500);
    expect(money.freight.airportDiscountBps).toBe(2_000);
    expect(money.freight.portDiscountBps).toBe(1_000);
  });

  it('经验门槛与破产红线符合设计', () => {
    const { experience, money } = BALANCE_CONFIG_V1;
    expect(experience.levelThresholds[0]).toBe(0);
    expect(experience.levelThresholds[1]).toBe(110);
    expect(experience.levelThresholds[9]).toBe(38_600_000);
    expect(experience.incomeXpRatePerYuanBps).toBe(30);

    for (let i = 0; i < 10; i += 1) {
      const refMaint = money.referenceDailyMaintenance[i];
      const redline = money.bankruptcyRedlines[i];
      expect(refMaint).toBeDefined();
      expect(redline).toBe(-(refMaint ?? 0) * money.bankruptcyRedlineDays);
    }
  });

  it('30 座奖励建筑总数、单气候上限与 19 座服务端标记准确', () => {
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
      expect(totalMaint).toBe(39_948_000);
    }

    const serverUsedIds = REWARD_BUILDINGS_V1.filter((item) => item.usedByServer).map((b) => b.id);
    expect(serverUsedIds).toHaveLength(19);
    expect(serverUsedIds).toContain('city_hall');
    expect(serverUsedIds).toContain('library');
    expect(serverUsedIds).toContain('university');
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
