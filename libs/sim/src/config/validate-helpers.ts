import type { ValidationErrorCode, ValidationIssue, ValidationResult } from './types';

/** 金额（分）与累计经验的通用合理上界。 */
export const MAX_MONEY = 100_000_000_000;

const MAX_VALIDATION_ISSUES = 200;
const MAX_STRING_LENGTH = 128;
const MAX_ENUM_PREVIEW_LENGTH = 64;
const FORBIDDEN_RECORD_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

/** 整数字段批量校验规格：[字段名, 最小值, 最大值]。 */
export type IntFieldSpec = readonly [key: string, min: number, max: number];

/** 整数闭区间上下界：[最小值, 最大值]。 */
export type IntBounds = readonly [min: number, max: number];

/** 校验问题收集器，按顺序汇总配置错误并限制最大记录数防止内存放大。 */
export class ValidationCollector {
  private readonly issues: ValidationIssue[] = [];
  private readonly maxIssues: number;

  constructor(maxIssues = MAX_VALIDATION_ISSUES) {
    this.maxIssues = maxIssues;
  }

  add(path: string, code: ValidationErrorCode, message: string): void {
    if (this.issues.length >= this.maxIssues) {
      return;
    }
    this.issues.push({ path, code, message });
  }

  toResult(): ValidationResult {
    return {
      ok: this.issues.length === 0,
      issues: [...this.issues],
    };
  }
}

/** 递归冻结普通对象与数组，防止运行时篡改导出的只读配置。 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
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
  if (n === 0) {
    return 0;
  }
  if (n === 1) {
    return 1;
  }
  let current = intDiv(n, 2) + 1;
  let next = intDiv(current + intDiv(n, current), 2);
  while (next < current) {
    current = next;
    next = intDiv(current + intDiv(n, current), 2);
  }
  return current;
}

/** 仅读取对象自身属性，忽略原型链继承属性。 */
export function getOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** 校验值是否为原型安全且不含危险自有键的普通对象。 */
export function asRecord(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为普通对象');
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    collector.add(path, 'TYPE', '必须为普通对象');
    return undefined;
  }
  for (const forbidden of FORBIDDEN_RECORD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, forbidden)) {
      collector.add(path, 'TYPE', `禁止包含原型污染键 "${forbidden}"`);
      return undefined;
    }
  }
  return value as Record<string, unknown>;
}

/** 校验对象下的自有子字段是否为普通对象。 */
export function checkSubRecord(
  parent: Record<string, unknown>,
  key: string,
  basePath: string,
  collector: ValidationCollector,
): Record<string, unknown> | undefined {
  return asRecord(getOwn(parent, key), joinPath(basePath, key), collector);
}

/** 校验值是否为 [min, max] 范围内的安全整数。 */
export function checkIntRange(
  value: unknown,
  min: number,
  max: number,
  path: string,
  collector: ValidationCollector,
): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    collector.add(path, 'TYPE', '必须为安全整数');
    return;
  }
  if (value < min || value > max) {
    collector.add(
      path,
      'RANGE',
      `数值 ${String(value)} 超出允许范围 [${String(min)}, ${String(max)}]`,
    );
  }
}

/** 按表驱动规格批量校验对象上的多个自有整数字段。 */
export function checkIntFields(
  record: Record<string, unknown>,
  specs: readonly IntFieldSpec[],
  basePath: string,
  collector: ValidationCollector,
): void {
  for (const [key, min, max] of specs) {
    checkIntRange(getOwn(record, key), min, max, joinPath(basePath, key), collector);
  }
}

/** 校验固定长度数组的每一项。 */
export function checkFixedArray(
  value: unknown,
  expectedLen: number,
  path: string,
  checkItem: (item: unknown, itemPath: string, collector: ValidationCollector) => void,
  collector: ValidationCollector,
): void {
  if (!Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为数组');
    return;
  }
  if (value.length !== expectedLen) {
    collector.add(
      path,
      'LENGTH',
      `数组长度必须为 ${String(expectedLen)}，当前为 ${String(value.length)}`,
    );
    return;
  }
  for (let i = 0; i < expectedLen; i += 1) {
    checkItem(value[i], `${path}[${String(i)}]`, collector);
  }
}

/** 校验变长数组的长度范围及每一项（超长时跳过逐项遍历）。 */
export function checkBoundedArray(
  value: unknown,
  lenBounds: IntBounds,
  path: string,
  checkItem: (item: unknown, itemPath: string, collector: ValidationCollector) => void,
  collector: ValidationCollector,
): void {
  if (!Array.isArray(value)) {
    collector.add(path, 'TYPE', '必须为数组');
    return;
  }
  const [minLen, maxLen] = lenBounds;
  if (value.length < minLen || value.length > maxLen) {
    collector.add(
      path,
      'LENGTH',
      `数组长度必须在 [${String(minLen)}, ${String(maxLen)}] 范围内，当前为 ${String(value.length)}`,
    );
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    checkItem(value[i], `${path}[${String(i)}]`, collector);
  }
}

/** 校验固定长度整数数组的长度与每一项范围。 */
export function checkIntTuple(
  value: unknown,
  expectedLen: number,
  bounds: IntBounds,
  path: string,
  collector: ValidationCollector,
): void {
  const [min, max] = bounds;
  checkFixedArray(
    value,
    expectedLen,
    path,
    (item, itemPath, col) => {
      checkIntRange(item, min, max, itemPath, col);
    },
    collector,
  );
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
  checkFixedArray(
    value,
    rows,
    path,
    (row, rowPath, col) => {
      checkIntTuple(row, cols, bounds, rowPath, col);
    },
    collector,
  );
}

/** 校验非空且长度不超限的字符串。 */
export function checkNonEmptyString(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  if (typeof value !== 'string') {
    collector.add(path, 'TYPE', '必须为字符串');
    return;
  }
  if (value.trim().length === 0) {
    collector.add(path, 'LENGTH', '字符串不能为空');
    return;
  }
  if (value.length > MAX_STRING_LENGTH) {
    collector.add(path, 'LENGTH', `字符串长度不能超过 ${String(MAX_STRING_LENGTH)}`);
  }
}

/** 校验非空字符串数组的长度范围及每一项。 */
export function checkStringArray(
  value: unknown,
  lenBounds: IntBounds,
  path: string,
  collector: ValidationCollector,
): void {
  checkBoundedArray(value, lenBounds, path, checkNonEmptyString, collector);
}

/** 校验布尔值。 */
export function checkBoolean(value: unknown, path: string, collector: ValidationCollector): void {
  if (typeof value !== 'boolean') {
    collector.add(path, 'TYPE', '必须为布尔值');
  }
}

/** 转义并截断字符串用于错误回显，防止日志注入与超长输入整串序列化。 */
export function formatSafePreview(value: string): string {
  const escaped = JSON.stringify(value.slice(0, MAX_ENUM_PREVIEW_LENGTH));
  return escaped.length > MAX_ENUM_PREVIEW_LENGTH
    ? `${escaped.slice(0, MAX_ENUM_PREVIEW_LENGTH - 3)}...`
    : escaped;
}

/** 校验字符串枚举值（错误回显经转义与截断处理）。 */
export function checkEnumValue(
  value: unknown,
  allowed: readonly string[],
  path: string,
  collector: ValidationCollector,
): void {
  if (typeof value !== 'string') {
    collector.add(path, 'TYPE', '必须为枚举字符串');
    return;
  }
  if (!allowed.includes(value)) {
    collector.add(
      path,
      'ENUM',
      `非法枚举值 ${formatSafePreview(value)}，允许值：${allowed.join(' / ')}`,
    );
  }
}

/** 校验未知值为普通对象，并对其指定自有键逐一调用同一校验函数。 */
export function checkKeyedObjects(
  value: unknown,
  keys: readonly string[],
  basePath: string,
  checkItem: (item: unknown, itemPath: string, collector: ValidationCollector) => void,
  collector: ValidationCollector,
): void {
  const rec = asRecord(value, basePath, collector);
  if (!rec) {
    return;
  }
  for (const key of keys) {
    checkItem(getOwn(rec, key), joinPath(basePath, key), collector);
  }
}

/** 校验未知值为普通对象，并校验其若干同范围自有整数字段。 */
export function checkUniformIntRecord(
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
    checkIntRange(getOwn(rec, key), min, max, joinPath(path, key), collector);
  }
}

/** 校验建筑占地尺寸 { width, depth }。 */
export function checkFootprint(value: unknown, path: string, collector: ValidationCollector): void {
  checkUniformIntRecord(value, ['width', 'depth'], [1, 64], path, collector);
}

/** 校验建造成本与日维护费 { buildCost, dailyMaintenance }。 */
export function checkCostAndMaint(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  checkUniformIntRecord(value, ['buildCost', 'dailyMaintenance'], [0, MAX_MONEY], path, collector);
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
  checkUniformIntRecord(
    getOwn(rec, 'width'),
    ['min', 'max'],
    [1, 32],
    joinPath(path, 'width'),
    collector,
  );
  checkUniformIntRecord(
    getOwn(rec, 'depth'),
    ['min', 'max'],
    [1, 32],
    joinPath(path, 'depth'),
    collector,
  );
}

/** 校验按低/中/高密度区分的地块尺寸表。 */
export function checkDensityLotSizes(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  checkKeyedObjects(value, ['low', 'medium', 'high'], path, checkLotDimensionRange, collector);
}
