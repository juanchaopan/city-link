import { describe, expect, it } from 'vitest';
import { fbm2D } from './fixed';

function sampleFbmMaxForSeed(seed: number, octaves: number): number {
  let maxSeen = 0;
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const val = fbm2D(seed, x * 19, y * 23, 5, octaves);
      expect(Number.isInteger(val)).toBe(true);
      expect(val).toBeGreaterThanOrEqual(0);
      expect(val).toBeLessThanOrEqual(65535);
      if (val > maxSeen) maxSeen = val;
    }
  }
  return maxSeen;
}

describe('定点数噪声 fbm2D', () => {
  it('octaves = 0 时安全返回 0', () => {
    expect(fbm2D(12345, 10, 20, 5, 0)).toBe(0);
  });

  it('octaves = 1..8 在大范围采样与多组种子下返回值严格落在整数区间 [0, 65535]', () => {
    const seeds = [0, 1, 42, 0x1234abcd, 0x9e3779b1];
    for (let octaves = 1; octaves <= 8; octaves++) {
      let maxSeen = 0;
      for (const seed of seeds) {
        maxSeen = Math.max(maxSeen, sampleFbmMaxForSeed(seed, octaves));
      }
      // 确认采样覆盖到高值区间（旧版 norm >> 13 在 octaves >= 4 时此处会溢出 65535）
      expect(maxSeen).toBeGreaterThan(50_000);
    }
  });
});
