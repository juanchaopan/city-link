import type { ValidationErrorCode, ValidationIssue, ValidationResult } from './types';

/** 金额与累计经验的通用合理上界。 */
export const MAX_MONEY = 1_000_000_000;

/** 整数字段批量校验规格：[字段名, 最小值, 最大值]。 */
export type IntFieldSpec = readonly [key: string, min: number, max: number];

/** 整数闭区间上下界：[最小值, 最大值]。 */
export type IntBounds = readonly [min: number, max: number];

/** 校验问题收集器，按顺序汇总全部配置错误。 */
export class ValidationCollector {
  private readonly issues: ValidationIssue[] = [];

  add(path: string, code: ValidationErrorCode, message: string): void {
    this.issues.push({ path, code, message });
  }

  toResult(): ValidationResult {
    return {
      ok: this.issues.length === 0,
      issues: [...this.issues],
    };
  }
}

/** 拼接配置字段路径。 */
export function joinPath(base: string, key: string): string {
  return base === '' ? key : `${base}.${key}`;
}

/**
 * 纯整数截断除法（向零取整），避免大安全整数浮点除法舍入误差。
 * 调用方须保证 denominator 为正整数。
 */
export function intDiv(numerator: number, denominator: number): number {
  const remainder = numerator % denominator;
  return (numerator - remainder) / denominator;
}

/**
 * 纯整数牛顿迭代开方，返回 floor(sqrt(n))，保证跨引擎完全一致。
 * 仅接受非负安全整数，否则抛出 RangeError。
 */
export function integerSqrt(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError('integerSqrt 仅接受非负安全整数');
  }
  if (n < 2) {
    return n;
  }
  let current = intDiv(n, 2) + 1;
  let next = intDiv(current + intDiv(n, current), 2);
  while (next < current) {
    current = next;
    next = intDiv(current + intDiv(n, current), 2);
  }
  return current;
}

/** 校验值是否为非 null、非数组的普通对象。 */
export function asRecord(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为普通对象');
    return undefined;
  }
  return value as Record<string, unknown>;
}

/** 校验对象下的子字段是否为普通对象。 */
export function checkSubRecord(
  parent: Record<string, unknown>,
  key: string,
  basePath: string,
  collector: ValidationCollector,
): Record<string, unknown> | undefined {
  return asRecord(parent[key], joinPath(basePath, key), collector);
}

/** 校验值是否为 [min, max] 范围内的安全整数。 */
export function checkIntRange(
  value: unknown,
  min: number,
  max: number,
  path: string,
  collector: ValidationCollector,
): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    collector.add(path, 'TYPE', '必须为安全整数');
    return undefined;
  }
  if (value < min || value > max) {
    collector.add(
      path,
      'RANGE',
      `数值 ${String(value)} 超出允许范围 [${String(min)}, ${String(max)}]`,
    );
    return undefined;
  }
  return value;
}

/** 按表驱动规格批量校验对象上的多个整数字段。 */
export function checkIntFields(
  record: Record<string, unknown>,
  specs: readonly IntFieldSpec[],
  basePath: string,
  collector: ValidationCollector,
): void {
  for (const [key, min, max] of specs) {
    checkIntRange(record[key], min, max, joinPath(basePath, key), collector);
  }
}

/** 校验固定长度整数数组的长度与每一项范围。 */
export function checkIntTuple(
  value: unknown,
  expectedLen: number,
  bounds: IntBounds,
  path: string,
  collector: ValidationCollector,
): readonly number[] | undefined {
  if (!Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为数组');
    return undefined;
  }
  if (value.length !== expectedLen) {
    collector.add(
      path,
      'LENGTH',
      `数组长度必须为 ${String(expectedLen)}，当前为 ${String(value.length)}`,
    );
    return undefined;
  }
  const [min, max] = bounds;
  const result: number[] = [];
  for (let i = 0; i < expectedLen; i += 1) {
    const checked = checkIntRange(value[i], min, max, `${path}[${String(i)}]`, collector);
    if (checked !== undefined) {
      result.push(checked);
    }
  }
  return result.length === expectedLen ? result : undefined;
}

/** 校验二维固定尺寸整数矩阵。 */
export function checkIntMatrix(
  value: unknown,
  dims: readonly [rows: number, cols: number],
  bounds: IntBounds,
  path: string,
  collector: ValidationCollector,
): void {
  const [rows, cols] = dims;
  if (!Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为二维数组');
    return;
  }
  if (value.length !== rows) {
    collector.add(path, 'LENGTH', `矩阵行数必须为 ${String(rows)}，当前为 ${String(value.length)}`);
    return;
  }
  for (let i = 0; i < rows; i += 1) {
    checkIntTuple(value[i], cols, bounds, `${path}[${String(i)}]`, collector);
  }
}

/** 校验非空字符串。 */
export function checkNonEmptyString(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): string | undefined {
  if (typeof value !== 'string') {
    collector.add(path, 'TYPE', '必须为字符串');
    return undefined;
  }
  if (value.trim().length === 0) {
    collector.add(path, 'LENGTH', '字符串不能为空');
    return undefined;
  }
  return value;
}

/** 校验非空字符串数组（至少包含 minLen 项）。 */
export function checkStringArray(
  value: unknown,
  minLen: number,
  path: string,
  collector: ValidationCollector,
): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为字符串数组');
    return undefined;
  }
  if (value.length < minLen) {
    collector.add(
      path,
      'LENGTH',
      `数组长度至少为 ${String(minLen)}，当前为 ${String(value.length)}`,
    );
    return undefined;
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = checkNonEmptyString(value[i], `${path}[${String(i)}]`, collector);
    if (item !== undefined) {
      result.push(item);
    }
  }
  return result.length === value.length ? result : undefined;
}

/** 校验布尔值。 */
export function checkBoolean(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): boolean | undefined {
  if (typeof value !== 'boolean') {
    collector.add(path, 'TYPE', '必须为布尔值');
    return undefined;
  }
  return value;
}

/** 校验字符串枚举值。 */
export function checkEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  collector: ValidationCollector,
): T | undefined {
  if (typeof value !== 'string') {
    collector.add(path, 'TYPE', '必须为枚举字符串');
    return undefined;
  }
  const allowedList: readonly string[] = allowed;
  if (!allowedList.includes(value)) {
    collector.add(path, 'ENUM', `非法枚举值 "${value}"，允许值：${allowed.join(' / ')}`);
    return undefined;
  }
  return value as T;
}

/** 对对象的指定键逐一调用同一校验函数。 */
export function checkKeyedObjects(
  record: Record<string, unknown>,
  keys: readonly string[],
  basePath: string,
  checkItem: (value: unknown, itemPath: string, collector: ValidationCollector) => void,
  collector: ValidationCollector,
): void {
  for (const key of keys) {
    checkItem(record[key], joinPath(basePath, key), collector);
  }
}

/** 校验建筑占地尺寸 { width, depth }。 */
export function checkFootprint(value: unknown, path: string, collector: ValidationCollector): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  checkIntFields(
    rec,
    [
      ['width', 1, 64],
      ['depth', 1, 64],
    ],
    path,
    collector,
  );
}

/** 校验建造成本与日维护费 { buildCost, dailyMaintenance }。 */
export function checkCostAndMaint(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  checkIntFields(
    rec,
    [
      ['buildCost', 0, MAX_MONEY],
      ['dailyMaintenance', 0, MAX_MONEY],
    ],
    path,
    collector,
  );
}

/** 校验对象上若干个同范围整数字段。 */
function checkUniformIntRecord(
  value: unknown,
  keys: readonly string[],
  bounds: IntBounds,
  path: string,
  collector: ValidationCollector,
): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  const [min, max] = bounds;
  for (const key of keys) {
    checkIntRange(rec[key], min, max, joinPath(path, key), collector);
  }
}

/** 校验三档政策数值 { low, normal, high }。 */
export function checkTieredPolicy(
  value: unknown,
  path: string,
  bounds: IntBounds,
  collector: ValidationCollector,
): void {
  checkUniformIntRecord(value, ['low', 'normal', 'high'], bounds, path, collector);
}

/** 校验三档密度整数值 { low, medium, high }。 */
export function checkDensityValues(
  value: unknown,
  path: string,
  bounds: IntBounds,
  collector: ValidationCollector,
): void {
  checkUniformIntRecord(value, ['low', 'medium', 'high'], bounds, path, collector);
}

/** 校验满意度五档整数值 { veryPoor, poor, neutral, good, veryGood }。 */
export function checkSatisfactionTiers(
  value: unknown,
  path: string,
  bounds: IntBounds,
  collector: ValidationCollector,
): void {
  checkUniformIntRecord(
    value,
    ['veryPoor', 'poor', 'neutral', 'good', 'veryGood'],
    bounds,
    path,
    collector,
  );
}

/** 校验闭区间整数范围 { min, max }。 */
function checkIntRangeObject(
  value: unknown,
  path: string,
  bounds: IntBounds,
  collector: ValidationCollector,
): void {
  checkUniformIntRecord(value, ['min', 'max'], bounds, path, collector);
}

/** 校验地块宽深尺寸范围 { width: { min, max }, depth: { min, max } }。 */
export function checkLotDimensionRange(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  checkIntRangeObject(rec.width, joinPath(path, 'width'), [1, 32], collector);
  checkIntRangeObject(rec.depth, joinPath(path, 'depth'), [1, 32], collector);
}

/** 校验按低/中/高密度区分的地块尺寸表。 */
export function checkDensityLotSizes(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  checkKeyedObjects(rec, ['low', 'medium', 'high'], path, checkLotDimensionRange, collector);
}
