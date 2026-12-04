import { describe, expect, it } from 'vitest';
import { ceilDiv, clampInt, floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';

describe('fixed-math 安全整数运算', () => {
  it('denominator > 2^52 时 mulDivFloor 与 mulDivCeil 无精度丢失', () => {
    // 8_400_000_000_000_014 * 15 === 14 * 9_000_000_000_000_015（精确整除）
    expect(mulDivCeil(8_400_000_000_000_014, 15, 9_000_000_000_000_015)).toBe(14);
    expect(mulDivFloor(8_400_000_000_000_014, 15, 9_000_000_000_000_015)).toBe(14);

    // 非整除边界：余数 1 -> ceil = floor + 1
    expect(mulDivFloor(8_400_000_000_000_015, 15, 9_000_000_000_000_015)).toBe(14);
    expect(mulDivCeil(8_400_000_000_000_015, 15, 9_000_000_000_000_015)).toBe(15);

    // 紧贴 Number.MAX_SAFE_INTEGER 的分母
    const maxSafe = Number.MAX_SAFE_INTEGER;
    expect(mulDivFloor(maxSafe - 1, maxSafe - 1, maxSafe)).toBe(maxSafe - 2);
    expect(mulDivCeil(maxSafe - 1, maxSafe - 1, maxSafe)).toBe(maxSafe - 1);
    expect(mulDivFloor(maxSafe, maxSafe, maxSafe)).toBe(maxSafe);
    expect(mulDivCeil(maxSafe, maxSafe, maxSafe)).toBe(maxSafe);
  });

  it('floorDiv、ceilDiv 与 clampInt 边界行为正确', () => {
    expect(floorDiv(0, 7)).toBe(0);
    expect(floorDiv(15, 4)).toBe(3);
    expect(ceilDiv(0, 7)).toBe(0);
    expect(ceilDiv(12, 4)).toBe(3);
    expect(ceilDiv(13, 4)).toBe(4);
    expect(clampInt(5, 10, 20)).toBe(10);
    expect(clampInt(25, 10, 20)).toBe(20);
    expect(clampInt(15, 10, 20)).toBe(15);
  });
});
