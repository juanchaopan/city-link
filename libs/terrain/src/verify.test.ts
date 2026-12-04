import { describe, expect, it } from 'vitest';
import {
  HEIGHT_LEVELS,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  WATER_LAKE,
  WATER_NONE,
  encodeSurfaceByte,
} from './codec';
import type { TerrainData } from './codec';
import { createCountry } from './country';
import { verifyCountry, verifySlot } from './verify';

function makeEmptyTerrainData(mapSize = 16): TerrainData {
  const v = mapSize + 1;
  const tileCount = mapSize * mapSize;
  return {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 1,
      salt: 0,
      terrainScore: 0,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(v * v),
    surface: new Uint8Array(tileCount),
    navigableBits: new Uint8Array(tileCount >> 3),
    edgeBuildableBits: new Uint8Array((mapSize >> 3) * 4),
  };
}

describe('地形独立验收器边界保护', () => {
  it('verifyCountry 遇到空 Map 或无匹配 slotId 时安全返回合法空报告而不抛出 RangeError', () => {
    const country = createCountry(20261204, { shapeIndex: 0 });
    const expectedEmpty = {
      ok: true,
      totalSlots: 0,
      slotsReached: 0,
      unreachedSlotIds: [],
      seamPairsChecked: 0,
      heightSeamViolations: 0,
      waterSeamViolations: 0,
      navSeamViolations: 0,
      edgeBuildableMismatch: 0,
    };

    expect(verifyCountry(country, new Map())).toEqual(expectedEmpty);

    const unmatched = new Map<number, TerrainData>([[9999, makeEmptyTerrainData(16)]]);
    expect(verifyCountry(country, unmatched, 16)).toEqual(expectedEmpty);
  });

  it('verifySlot 在极端高斜坡地形每格 8 方向入队超过 nn*4 时不发生静默队列截断', () => {
    const n = 16;
    const v = n + 1;
    const heights = new Uint8Array(v * v);
    const surface = new Uint8Array(n * n).fill(encodeSurfaceByte(WATER_NONE, false, 0));

    // 上半区 [0..13]x[0..15]：四边为平地框，内部 12x14 格全部为角坡（每格可沿 8 方向各入队一次，共约 1344 > 256*4=1024）
    for (let vy = 2; vy <= 12; vy++) {
      for (let vx = 2; vx <= 14; vx++) {
        if ((vx & 1) === 0 && (vy & 1) === 0) {
          heights[vy * v + vx] = 1;
        }
      }
    }

    // 第 14 行放湖泊隔离，仅留 (15, 14) 通道连接到第 15 行平地走廊，使其在队列尾端入队
    for (let x = 0; x < n - 1; x++) {
      surface[14 * n + x] = encodeSurfaceByte(WATER_LAKE, false, 0);
    }

    const country = createCountry(42, { shapeIndex: 0 });
    const slotMeta = country.slots[0];
    expect(slotMeta).toBeDefined();
    if (!slotMeta) return;

    const report = verifySlot(
      {
        heights,
        surface,
        navigable: new Uint8Array(n * n),
        edgeBuildableBits: new Uint8Array((n >> 3) * 4),
      },
      slotMeta,
      { mapSize: n },
    );

    expect(report.metrics.slopeViolations).toBe(0);
    expect(report.metrics.saddleTiles).toBe(0);
    expect(report.metrics.slopeTiles).toBe(12 * 14);
    expect(report.metrics.mainComponentRatioBps).toBe(10_000);
    expect(report.metrics.secondCompFlat).toBe(0);
  });
});
