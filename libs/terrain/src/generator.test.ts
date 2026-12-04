import { describe, expect, it } from 'vitest';
import {
  MAX_BRIDGE_SPAN,
  MAX_BRIDGEABLE_GAP,
  MIN_BUILDABLE_RATIO_BPS,
  MIN_SHARED_EDGE_BUILDABLE_SPAN,
  TERRAIN_VERSION,
  computeTerrainSummary,
  decodeTerrain,
  extractEdgeSpans,
} from './codec';
import type { TerrainData } from './codec';
import { createCountry } from './country';
import type { CountryLayout, CountrySlot } from './country';
import { generateSlot } from './generator';
import type { GeneratedSlotTerrain } from './generator';
import { verifyCountry, verifyTerrainData } from './verify';

function assertSlotHardInvariants(slot: CountrySlot, result: GeneratedSlotTerrain): void {
  expect(result.report.failures).toEqual([]);
  expect(result.report.ok).toBe(true);
  expect(result.attempts).toBeLessThanOrEqual(6);
  expect(result.encoded.byteLength).toBeLessThan(15_000);

  const m = result.report.metrics;
  expect(m.rangeViolations).toBe(0);
  expect(m.slopeViolations).toBe(0);
  expect(m.waterLevelViolations).toBe(0);
  expect(m.buildableRatioBps).toBeGreaterThanOrEqual(MIN_BUILDABLE_RATIO_BPS);
  expect(m.maxBestSpan).toBeLessThanOrEqual(MAX_BRIDGE_SPAN);
  expect(m.maxBridgeGap).toBeLessThanOrEqual(MAX_BRIDGEABLE_GAP);
  expect(m.unbridgeableCrossSections).toBe(0);
  expect(m.edgeSpanFailures).toBe(0);
  expect(m.edgeInwardViolations).toBe(0);
  expect(m.unreachableEdgeTiles).toBe(0);
  expect(m.waterfront6x6Count).toBeGreaterThanOrEqual(1);
  expect(m.riverPort3x2Count).toBeGreaterThanOrEqual(1);
  expect(m.climateRewardOk).toBe(true);
  if (slot.coastal) expect(m.seaPort4x4Count).toBeGreaterThanOrEqual(1);

  for (const side of ['N', 'E', 'S', 'W'] as const) {
    if (slot.edges[side].neighborId >= 0) {
      const maxSpan = result.edgeBuildable[side].reduce(
        (best, sp) => Math.max(best, sp.end - sp.start + 1),
        0,
      );
      expect(maxSpan).toBeGreaterThanOrEqual(MIN_SHARED_EDGE_BUILDABLE_SPAN);
    }
  }
}

function expectedRegionRiverComponentSize(
  country: CountryLayout,
  regionSlotIds: Set<number>,
  firstSlotId: number,
): number {
  const expectedComp = new Set<number>([firstSlotId]);
  const q = [firstSlotId];
  while (q.length > 0) {
    const cid = q.shift();
    if (cid === undefined) continue;
    const meta = country.slots[cid];
    if (!meta) continue;
    for (const side of ['N', 'E', 'S', 'W'] as const) {
      const edge = meta.edges[side];
      if (
        edge.riverOffset >= 0 &&
        regionSlotIds.has(edge.neighborId) &&
        !expectedComp.has(edge.neighborId)
      ) {
        expectedComp.add(edge.neighborId);
        q.push(edge.neighborId);
      }
    }
  }
  return expectedComp.size;
}

describe('256×256 独立位置地形生成与 15 项验收', () => {
  it('同一种子两次生成 .bin.gz 逐字节一致且跨调用无残留污染', () => {
    const country = createCountry(20261204, { shapeIndex: 0 });
    const slotA = country.slots[0];
    const slotB = country.slots[5];
    expect(slotA).toBeDefined();
    expect(slotB).toBeDefined();
    if (!slotA || !slotB) return;

    const firstA = generateSlot(country, slotA);
    generateSlot(country, slotB);
    const secondA = generateSlot(country, slotA);

    expect(firstA.report.ok).toBe(true);
    expect(secondA.encoded).toEqual(firstA.encoded);
    expect(firstA.encoded.byteLength).toBeGreaterThan(1000);
    expect(firstA.encoded.byteLength).toBeLessThan(15_000);

    const decoded = decodeTerrain(firstA.encoded);
    expect(decoded.header.terrainVersion).toBe(TERRAIN_VERSION);
    expect(decoded.heights).toEqual(firstA.terrain.heights);
    expect(decoded.surface).toEqual(firstA.terrain.surface);
    expect(decoded.navigableBits).toEqual(firstA.terrain.navigableBits);
    expect(decoded.edgeBuildableBits).toEqual(firstA.terrain.edgeBuildableBits);

    expect(extractEdgeSpans(decoded.edgeBuildableBits, 256)).toEqual(firstA.edgeBuildable);
    const summary = computeTerrainSummary(decoded);
    expect(summary.hasMountain).toBe(firstA.hasMountain);
    expect(summary.hasForest).toBe(firstA.hasForest);
    expect(summary.hasNavigableRiver).toBe(firstA.hasNavigableRiver);
    expect(summary.mineralArea).toBe(firstA.mineralArea);
    expect(summary.terrainScore).toBe(firstA.terrainScore);

    const reVerified = verifyTerrainData(decoded, slotA, {}, firstA.riverLines);
    expect(reVerified.ok).toBe(true);
    expect(reVerified.failures).toEqual([]);
  });

  it('完整 4×4 地区 16 个位置全部通过 15 项验收且共享边 0 错位、通航河 100% 连通', () => {
    const country = createCountry(778899, { shapeIndex: 2 });
    const region = country.regions[1];
    expect(region).toBeDefined();
    if (!region) return;

    const decodedMap = new Map<number, TerrainData>();
    for (const slot of region.slots) {
      const result = generateSlot(country, slot);
      assertSlotHardInvariants(slot, result);
      decodedMap.set(slot.id, decodeTerrain(result.encoded));
    }

    const countryReport = verifyCountry(country, decodedMap);
    expect(countryReport.seamPairsChecked).toBe(24);
    expect(countryReport.heightSeamViolations).toBe(0);
    expect(countryReport.waterSeamViolations).toBe(0);
    expect(countryReport.navSeamViolations).toBe(0);
    expect(countryReport.edgeBuildableMismatch).toBe(0);

    const regionSlotIds = new Set(region.slots.map((s) => s.id));
    const firstSlotId = region.slots[0]?.id ?? -1;
    expect(countryReport.slotsReached).toBe(
      expectedRegionRiverComponentSize(country, regionSlotIds, firstSlotId),
    );
  }, 20_000);

  it('寒冷、温和、炎热三气候及沿海与跨地区口岸对均满足全部硬验收与零接缝', () => {
    const country = createCountry(314159, { shapeIndex: 0 });
    const coldSlot = country.slots.find((s) => s.climate === 'cold');
    const tempSlot = country.slots.find((s) => s.climate === 'temperate');
    const hotInlandSlot = country.slots.find((s) => s.climate === 'hot' && !s.coastal);
    const coastalSlot = country.slots.find((s) => s.coastal);
    const gwPair = country.gateways[0];
    expect(coldSlot && tempSlot && coastalSlot && gwPair).toBeTruthy();

    const samples = [coldSlot, tempSlot, hotInlandSlot, coastalSlot].filter(
      (s): s is NonNullable<typeof s> => s !== undefined,
    );
    for (const slot of samples) {
      const res = generateSlot(country, slot);
      expect(res.report.failures).toEqual([]);
      expect(res.report.ok).toBe(true);
      expect(res.report.metrics.climateRewardOk).toBe(true);
      expect(res.encoded.byteLength).toBeLessThan(15_000);
    }

    if (gwPair) {
      const slotA = country.slots[gwPair.a];
      const slotB = country.slots[gwPair.b];
      if (slotA && slotB) {
        const resA = generateSlot(country, slotA);
        const resB = generateSlot(country, slotB);
        expect(resA.report.ok).toBe(true);
        expect(resB.report.ok).toBe(true);
        const map = new Map<number, TerrainData>([
          [slotA.id, decodeTerrain(resA.encoded)],
          [slotB.id, decodeTerrain(resB.encoded)],
        ]);
        const seamReport = verifyCountry(country, map);
        expect(seamReport.seamPairsChecked).toBe(1);
        expect(seamReport.heightSeamViolations).toBe(0);
        expect(seamReport.waterSeamViolations).toBe(0);
        expect(seamReport.navSeamViolations).toBe(0);
        expect(seamReport.edgeBuildableMismatch).toBe(0);
      }
    }
  });
});
