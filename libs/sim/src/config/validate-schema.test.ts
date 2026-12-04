import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './balance-v1';
import type { ValidationErrorCode } from './types';
import { getOwn, integerSqrt, ValidationCollector } from './validate-helpers';
import { validateBalanceConfig } from './validate-schema';

function cloneRawConfig(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(BALANCE_CONFIG_V1)) as Record<string, unknown>;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.');
  let current: unknown = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg === undefined || current === null || typeof current !== 'object') {
      throw new Error(`无效路径段：${path}`);
    }
    current = (current as Record<string, unknown>)[seg];
  }
  const last = segments[segments.length - 1];
  if (last === undefined || current === null || typeof current !== 'object') {
    throw new Error(`无法写入路径：${path}`);
  }
  (current as Record<string, unknown>)[last] = value;
}

function assertMutationFails(
  mutatePath: string,
  badValue: unknown,
  expectedCode: ValidationErrorCode,
  expectedPath: string,
): void {
  const raw = cloneRawConfig();
  setPath(raw, mutatePath, badValue);
  const result = validateBalanceConfig(raw);
  expect(result.ok).toBe(false);
  expect(result.issues).toContainEqual(
    expect.objectContaining({ path: expectedPath, code: expectedCode }),
  );
}

describe('integerSqrt 纯整数开方', () => {
  it('对非负安全整数返回精确 floor(sqrt(n))，且 -0 归一为 +0', () => {
    expect(Object.is(integerSqrt(-0), 0)).toBe(true);
    const cases: readonly (readonly [number, number])[] = [
      [0, 0],
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 2],
      [15, 3],
      [16, 4],
      [140, 11],
      [115_000, 339],
      [1_000_000_000_000, 1_000_000],
      [Number.MAX_SAFE_INTEGER, 94_906_265],
    ];
    for (const [input, expected] of cases) {
      expect(integerSqrt(input)).toBe(expected);
      expect(expected * expected <= input).toBe(true);
      if (expected < 94_906_265) {
        expect((expected + 1) * (expected + 1) > input).toBe(true);
      }
    }
  });

  it('负数、小数或非有限数抛出 RangeError', () => {
    for (const bad of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => integerSqrt(bad)).toThrow(RangeError);
    }
  });
});

describe('安全边界：原型校验、自有属性、错误上限与安全回显', () => {
  it('Object.create(null) 顶层普通对象允许通过，非普通对象原型被拒绝', () => {
    const nullProtoRoot = Object.assign(
      Object.create(null) as Record<string, unknown>,
      cloneRawConfig(),
    );
    expect(validateBalanceConfig(nullProtoRoot)).toEqual({ ok: true, issues: [] });

    class CustomConfig {
      readonly tag = 'custom';
    }
    for (const badObj of [new Date(), new Map(), new Set(), new CustomConfig()]) {
      const result = validateBalanceConfig(badObj);
      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ path: '', code: 'TYPE' }));
    }

    assertMutationFails('money', new Date(), 'TYPE', 'money');
    assertMutationFails('money.freight', new Map(), 'TYPE', 'money.freight');
  });

  it('包含 __proto__ / constructor / prototype 自有键的对象被拒绝', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const rootBad = cloneRawConfig();
      Object.defineProperty(rootBad, key, { value: {}, enumerable: true, configurable: true });
      const rootRes = validateBalanceConfig(rootBad);
      expect(rootRes.ok).toBe(false);
      expect(rootRes.issues).toContainEqual(expect.objectContaining({ path: '', code: 'TYPE' }));

      const nestedBad = cloneRawConfig();
      const money = nestedBad.money as Record<string, unknown>;
      Object.defineProperty(money, key, { value: {}, enumerable: true, configurable: true });
      const nestedRes = validateBalanceConfig(nestedBad);
      expect(nestedRes.ok).toBe(false);
      expect(nestedRes.issues).toContainEqual(
        expect.objectContaining({ path: 'money', code: 'TYPE' }),
      );
    }
  });

  it('getOwn 仅读取自身属性，忽略原型链继承属性', () => {
    const proto = { inherited: 123 };
    const child = Object.create(proto) as Record<string, unknown>;
    child.own = 456;
    expect(getOwn(child, 'own')).toBe(456);
    expect(getOwn(child, 'inherited')).toBeUndefined();
    expect(getOwn(child, 'toString')).toBeUndefined();
  });

  it('ValidationCollector 默认最多收集 200 条错误以防止内存放大', () => {
    const collector = new ValidationCollector();
    for (let i = 0; i < 300; i += 1) {
      collector.add(`field.${String(i)}`, 'TYPE', '错误');
    }
    const directRes = collector.toResult();
    expect(directRes.ok).toBe(false);
    expect(directRes.issues).toHaveLength(200);

    const brokenRoot = {
      version: 0,
      money: {},
      experience: {},
      growth: {},
      map: {},
      demand: {},
      traffic: {},
      time: {},
    };
    const schemaRes = validateBalanceConfig(brokenRoot);
    expect(schemaRes.ok).toBe(false);
    expect(schemaRes.issues.length).toBeLessThanOrEqual(200);
  });

  it('变长数组超长直接报 LENGTH 且跳过逐项遍历，字符串超 128 字符报 LENGTH', () => {
    const tooManyRewards = Array.from({ length: 65 }, () => null);
    const rawRewards = cloneRawConfig();
    setPath(rawRewards, 'map.rewardBuildings', tooManyRewards);
    const rewardRes = validateBalanceConfig(rawRewards);
    expect(rewardRes.ok).toBe(false);
    expect(rewardRes.issues).toEqual([
      expect.objectContaining({ path: 'map.rewardBuildings', code: 'LENGTH' }),
    ]);

    assertMutationFails(
      'map.rewardBuildings.0.modifiers',
      Array.from({ length: 17 }, () => null),
      'LENGTH',
      'map.rewardBuildings[0].modifiers',
    );
    assertMutationFails(
      'map.rewardBuildings.0.sideEffects',
      Array.from({ length: 17 }, () => 'noise'),
      'LENGTH',
      'map.rewardBuildings[0].sideEffects',
    );
    assertMutationFails(
      'demand.foreignDestinationNames',
      Array.from({ length: 65 }, () => '国'),
      'LENGTH',
      'demand.foreignDestinationNames',
    );
    assertMutationFails(
      'map.rewardBuildings.0.id',
      'a'.repeat(129),
      'LENGTH',
      'map.rewardBuildings[0].id',
    );
    assertMutationFails(
      'demand.foreignDestinationNames',
      ['a'.repeat(129)],
      'LENGTH',
      'demand.foreignDestinationNames[0]',
    );
  });

  it('非法枚举值回显会转义控制字符并截断至最多 64 字符', () => {
    const raw = cloneRawConfig();
    const malicious = `\n\r\t\u001b[31m${'x'.repeat(100)}`;
    setPath(raw, 'map.rewardBuildings.0.climate', malicious);
    const result = validateBalanceConfig(raw);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((i) => i.path === 'map.rewardBuildings[0].climate');
    expect(issue?.code).toBe('ENUM');
    expect(issue?.message).toContain('\\n\\r\\t\\u001b');
    expect(issue?.message).toContain('...');
    expect(issue?.message).not.toContain('\n');
    expect(issue?.message).not.toContain('\r');
    expect(issue?.message).not.toContain('\u001b');
  });
});

describe('validateBalanceConfig Schema 校验', () => {
  it('BALANCE_CONFIG_V1 全字段通过 Schema 校验', () => {
    const result = validateBalanceConfig(BALANCE_CONFIG_V1);
    expect(result).toEqual({ ok: true, issues: [] });
  });

  it('非对象根节点返回 TYPE 错误', () => {
    for (const badRoot of [null, undefined, 42, 'v1', []]) {
      const result = validateBalanceConfig(badRoot);
      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ path: '', code: 'TYPE' }));
    }
  });

  it('非法版本号返回 VERSION 错误', () => {
    for (const badVersion of [0, -1, 1.5, '1', Number.NaN, Number.POSITIVE_INFINITY]) {
      const raw = cloneRawConfig();
      raw.version = badVersion;
      const result = validateBalanceConfig(raw);
      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ path: 'version', code: 'VERSION' }),
      );
    }
  });

  it.each<readonly [string, string, unknown, ValidationErrorCode, string]>([
    ['缺失顶层 money 分组', 'money', undefined, 'TYPE', 'money'],
    ['缺失顶层 experience 分组', 'experience', null, 'TYPE', 'experience'],
    ['缺失顶层 growth 分组', 'growth', [], 'TYPE', 'growth'],
    ['缺失顶层 map 分组', 'map', 'bad', 'TYPE', 'map'],
    ['缺失顶层 demand 分组', 'demand', 1, 'TYPE', 'demand'],
    ['缺失顶层 traffic 分组', 'traffic', undefined, 'TYPE', 'traffic'],
    ['缺失顶层 time 分组', 'time', undefined, 'TYPE', 'time'],
    ['浮点数开局资金', 'money.startingMoney', 3_500_000.5, 'TYPE', 'money.startingMoney'],
    ['NaN 清森林费用', 'money.clearForestPerTile', Number.NaN, 'TYPE', 'money.clearForestPerTile'],
    [
      'Infinity 改名费',
      'money.renameCityFee',
      Number.POSITIVE_INFINITY,
      'TYPE',
      'money.renameCityFee',
    ],
    ['负开局资金越界', 'money.startingMoney', -1, 'RANGE', 'money.startingMoney'],
    [
      '过路费上限超过 10000',
      'money.freight.dailyTollCapOfTaxBps',
      10_001,
      'RANGE',
      'money.freight.dailyTollCapOfTaxBps',
    ],
    ['升级奖励数组类型错误', 'money.levelUpRewards', 'bad', 'TYPE', 'money.levelUpRewards'],
    [
      '升级奖励数组长度错误',
      'money.levelUpRewards',
      [0, 1_500_000],
      'LENGTH',
      'money.levelUpRewards',
    ],
    [
      '货值数组长度错误',
      'money.freight.unitCargoValue.agriculture',
      [1_000, 1_800, 3_000],
      'LENGTH',
      'money.freight.unitCargoValue.agriculture',
    ],
    [
      '水厂造价数组类型错误',
      'money.utilities.waterPlant',
      {},
      'TYPE',
      'money.utilities.waterPlant',
    ],
    [
      '水厂造价数组长度错误',
      'money.utilities.waterPlant',
      [{ buildCost: 1, dailyMaintenance: 1 }],
      'LENGTH',
      'money.utilities.waterPlant',
    ],
    [
      '公共服务配置非对象',
      'money.publicServices.policeStation',
      null,
      'TYPE',
      'money.publicServices.policeStation',
    ],
    [
      '星级上限超出 4★',
      'experience.resComStarCaps',
      [1, 1, 2, 2, 3, 3, 3, 4, 4, 5],
      'RANGE',
      'experience.resComStarCaps[9]',
    ],
    [
      '岗位分配矩阵类型错误',
      'growth.jobStarDistributionBps',
      'bad',
      'TYPE',
      'growth.jobStarDistributionBps',
    ],
    [
      '岗位分配矩阵行数错误',
      'growth.jobStarDistributionBps',
      [[10_000, 0, 0, 0]],
      'LENGTH',
      'growth.jobStarDistributionBps',
    ],
    [
      '新居民学历矩阵列数错误',
      'growth.newResidentEducationBps.0',
      [5_000, 5_000],
      'LENGTH',
      'growth.newResidentEducationBps[0]',
    ],
    [
      '满意度缺水扣分填正数',
      'growth.satisfaction.factors.missingWaterPenalty',
      10,
      'RANGE',
      'growth.satisfaction.factors.missingWaterPenalty',
    ],
    [
      '满意度派出所满足加分填负数',
      'growth.satisfaction.factors.policeSatisfiedBonus',
      -5,
      'RANGE',
      'growth.satisfaction.factors.policeSatisfiedBonus',
    ],
    ['地图边长过小越界', 'map.terrain.mapSize', 16, 'RANGE', 'map.terrain.mapSize'],
    [
      '海外虚构国名列表类型错误',
      'demand.foreignDestinationNames',
      'bad',
      'TYPE',
      'demand.foreignDestinationNames',
    ],
    [
      '海外虚构国名列表为空',
      'demand.foreignDestinationNames',
      [],
      'LENGTH',
      'demand.foreignDestinationNames',
    ],
    [
      '海外虚构国名含空白项',
      'demand.foreignDestinationNames',
      ['海蓝联邦', '   '],
      'LENGTH',
      'demand.foreignDestinationNames[1]',
    ],
    [
      '交通路段车道数为 0',
      'traffic.roadSegments.twoLane.lanes',
      0,
      'RANGE',
      'traffic.roadSegments.twoLane.lanes',
    ],
    [
      '工期秒数为 0',
      'time.constructionSec.twoLaneRoad',
      0,
      'RANGE',
      'time.constructionSec.twoLaneRoad',
    ],
    ['保留天数为负数', 'time.retentionDays.mail', -3, 'RANGE', 'time.retentionDays.mail'],
  ])('单项字段篡改检测：%s', (_label, mutatePath, badValue, expectedCode, expectedPath) => {
    assertMutationFails(mutatePath, badValue, expectedCode, expectedPath);
  });

  it.each<readonly [string, string, unknown, ValidationErrorCode, string]>([
    [
      '气候枚举非字符串',
      'map.rewardBuildings.0.climate',
      123,
      'TYPE',
      'map.rewardBuildings[0].climate',
    ],
    [
      '非法气候枚举',
      'map.rewardBuildings.0.climate',
      'arctic',
      'ENUM',
      'map.rewardBuildings[0].climate',
    ],
    [
      '非法价格档枚举',
      'map.rewardBuildings.0.priceTier',
      'mega',
      'ENUM',
      'map.rewardBuildings[0].priceTier',
    ],
    [
      '非法地形条件枚举',
      'map.rewardBuildings.0.terrainCondition',
      'volcano',
      'ENUM',
      'map.rewardBuildings[0].terrainCondition',
    ],
    [
      '非法修正类型枚举',
      'map.rewardBuildings.0.modifiers.0.modifierType',
      'replace',
      'ENUM',
      'map.rewardBuildings[0].modifiers[0].modifierType',
    ],
    [
      'unlock 修正值不为 1',
      'map.rewardBuildings.0.modifiers.0.value',
      2,
      'RANGE',
      'map.rewardBuildings[0].modifiers[0].value',
    ],
    [
      'multiply 修正值为 0 越界',
      'map.rewardBuildings.1.modifiers.0.value',
      0,
      'RANGE',
      'map.rewardBuildings[1].modifiers[0].value',
    ],
    [
      'zero_radius 修正值超 128 越界',
      'map.rewardBuildings.12.modifiers.0.value',
      129,
      'RANGE',
      'map.rewardBuildings[12].modifiers[0].value',
    ],
    [
      'add 修正值低于 -100000 越界',
      'map.rewardBuildings.2.modifiers.0.value',
      -100_001,
      'RANGE',
      'map.rewardBuildings[2].modifiers[0].value',
    ],
    [
      '非法副作用枚举',
      'map.rewardBuildings.0.sideEffects',
      ['radiation'],
      'ENUM',
      'map.rewardBuildings[0].sideEffects[0]',
    ],
    ['空奖励建筑 ID', 'map.rewardBuildings.0.id', '', 'LENGTH', 'map.rewardBuildings[0].id'],
    [
      '奖励建筑名称非字符串',
      'map.rewardBuildings.0.name',
      123,
      'TYPE',
      'map.rewardBuildings[0].name',
    ],
    [
      '奖励建筑修正项非数组',
      'map.rewardBuildings.0.modifiers',
      'bad',
      'TYPE',
      'map.rewardBuildings[0].modifiers',
    ],
    [
      '奖励建筑无修正项',
      'map.rewardBuildings.0.modifiers',
      [],
      'LENGTH',
      'map.rewardBuildings[0].modifiers',
    ],
    [
      '奖励建筑副作用非数组',
      'map.rewardBuildings.0.sideEffects',
      'bad',
      'TYPE',
      'map.rewardBuildings[0].sideEffects',
    ],
    [
      'usedByServer 非布尔值',
      'map.rewardBuildings.0.usedByServer',
      'yes',
      'TYPE',
      'map.rewardBuildings[0].usedByServer',
    ],
    ['奖励建筑列表非数组', 'map.rewardBuildings', {}, 'TYPE', 'map.rewardBuildings'],
    ['奖励建筑列表为空', 'map.rewardBuildings', [], 'LENGTH', 'map.rewardBuildings'],
  ])('奖励建筑项篡改检测：%s', (_label, mutatePath, badValue, expectedCode, expectedPath) => {
    assertMutationFails(mutatePath, badValue, expectedCode, expectedPath);
  });
});
