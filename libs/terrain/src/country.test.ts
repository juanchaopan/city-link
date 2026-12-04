import { describe, expect, it } from 'vitest';
import {
  DIRS,
  DX,
  DY,
  OPP,
  REGION_SIZE,
  SLOTS_PER_REGION,
  computeCountryRegionSlotOrder,
  computeOrderKey,
  computeRegionSettleOffset,
  computeRegionSlotOrder,
  cornerHeightAt,
  createCountry,
  generateCountryName,
  generateRegionName,
} from './country';

import type { CountryLayout } from './country';

function countConnectedRegions(country: CountryLayout): number {
  const regCoords = new Map(country.regions.map((r) => [`${String(r.rx)},${String(r.ry)}`, r]));
  const seenRegs = new Set<number>([0]);
  const queue = [country.regions[0]];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    for (const dir of DIRS) {
      const next = regCoords.get(`${String(cur.rx + DX[dir])},${String(cur.ry + DY[dir])}`);
      if (next && !seenRegs.has(next.id)) {
        seenRegs.add(next.id);
        queue.push(next);
      }
    }
  }
  return seenRegs.size;
}

function countReachableRiverSlots(country: CountryLayout): number {
  const visited = new Set<number>([0]);
  const queue = [0];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) continue;
    const slot = country.slots[id];
    if (!slot) continue;
    for (const dir of DIRS) {
      const edge = slot.edges[dir];
      if (edge.riverOffset >= 0 && edge.neighborId >= 0 && !visited.has(edge.neighborId)) {
        visited.add(edge.neighborId);
        queue.push(edge.neighborId);
      }
    }
  }
  return visited.size;
}

function assertSharedEdgeSymmetry(country: CountryLayout): void {
  for (const slot of country.slots) {
    for (const dir of DIRS) {
      const edge = slot.edges[dir];
      if (edge.neighborId < 0) continue;
      const other = country.slots[edge.neighborId];
      expect(other).toBeDefined();
      if (!other) continue;
      const oppEdge = other.edges[OPP[dir]];
      expect(edge.riverOffset).toBe(oppEdge.riverOffset);
      expect(edge.corridorStart).toBe(oppEdge.corridorStart);
      expect(edge.corridorEnd).toBe(oppEdge.corridorEnd);
      expect(edge.corridorEnd - edge.corridorStart + 1).toBeGreaterThanOrEqual(28);
    }
  }
}

describe('国家骨架、口岸与全国河网', () => {
  it('同一种子确定性生成相同的 4 地区 64 位置国家结构', () => {
    const a = createCountry(20261204);
    const b = createCountry(20261204);
    expect(a.regions.length).toBe(4);
    expect(a.slots.length).toBe(64);
    expect(a.gateways).toEqual(b.gateways);
    expect(a.riverNetwork).toEqual(b.riverNetwork);
  });

  it('全部 6 种不规则国家形状满足地区连通、跨三气候带、海陆兼备与口岸对称', () => {
    for (let shapeIndex = 0; shapeIndex < 6; shapeIndex++) {
      const country = createCountry(1000 + shapeIndex * 97, { shapeIndex });
      expect(country.regions.length).toBe(4);
      expect(country.slots.length).toBe(64);
      expect(countConnectedRegions(country)).toBe(4);

      const climates = new Set(country.regions.map((r) => r.climate));
      expect(climates.has('cold')).toBe(true);
      expect(climates.has('temperate')).toBe(true);
      expect(climates.has('hot')).toBe(true);

      const coastalRegions = country.regions.filter((r) => r.slots.some((s) => s.coastal));
      expect(coastalRegions.length).toBeGreaterThanOrEqual(1);
      expect(coastalRegions.length).toBeLessThan(4);

      expect(country.gateways.length).toBeGreaterThanOrEqual(3);
      for (const gw of country.gateways) {
        const slotA = country.slots[gw.a];
        const slotB = country.slots[gw.b];
        expect(slotA?.gateway).toBe(true);
        expect(slotB?.gateway).toBe(true);
        expect(slotA?.edges[gw.dir].isGateway).toBe(true);
        expect(slotB?.edges[OPP[gw.dir]].isGateway).toBe(true);
        expect(slotA?.regionId).not.toBe(slotB?.regionId);
      }
    }
  });

  it('全国 64 格河网构成连通生成树且共享边参数完全对称', () => {
    const country = createCountry(424242);
    expect(country.riverNetwork.treeEdges.length).toBe(63);
    expect(country.riverNetwork.slotEntries.length).toBe(64);
    expect(countReachableRiverSlots(country)).toBe(64);
    assertSharedEdgeSymmetry(country);

    const coastalSlot = country.slots.find((s) => s.coastal);
    expect(coastalSlot).toBeDefined();
    if (coastalSlot) {
      const coastSide = DIRS.find((d) => coastalSlot.edges[d].type === 'coast');
      const gx = coastSide === 'N' || coastSide === 'W' ? coastalSlot.gx : coastalSlot.gx + 1;
      const gy = coastSide === 'N' || coastSide === 'W' ? coastalSlot.gy : coastalSlot.gy + 1;
      expect(cornerHeightAt(country, gx, gy, 4, 1)).toBe(0);
    }
  });
});

describe('地区 1..16 分配顺序与命名/排序键', () => {
  it('第 1 地区从 (0,0) 起步，每步紧邻已选区且优先选口岸、再选最紧凑、平手按 (y,x)', () => {
    const order = computeRegionSlotOrder({
      gatewayCoords: [
        { x: 0, y: 1 },
        { x: 3, y: 2 },
      ],
    });
    expect(order.length).toBe(SLOTS_PER_REGION);
    expect(order[0]).toEqual({ seq: 1, x: 0, y: 0 });
    // 第 2 步候选 (1,0) 和 (0,1)，因 (0,1) 是口岸格必须优先选中
    expect(order[1]).toEqual({ seq: 2, x: 0, y: 1 });
    // 第 3 步无口岸候选：候选 (1,0)[adj=1], (1,1)[adj=1], (0,2)[adj=1]，平手按 (y,x) 选 (1,0)
    expect(order[2]).toEqual({ seq: 3, x: 1, y: 0 });
    // 第 4 步候选 (1,1)[adj=2] 紧邻 (0,1) 和 (1,0)，最紧凑优先于 (2,0)[adj=1] 与 (0,2)[adj=1]
    expect(order[3]).toEqual({ seq: 4, x: 1, y: 1 });

    // 验证覆盖全部 16 格且每步 4-邻域紧邻已选集合
    const seen = new Set<string>(['0,0']);
    for (let i = 1; i < order.length; i++) {
      const cur = order[i];
      expect(cur).toBeDefined();
      if (!cur) continue;
      expect(cur.seq).toBe(i + 1);
      const hasAdj =
        seen.has(`${String(cur.x - 1)},${String(cur.y)}`) ||
        seen.has(`${String(cur.x + 1)},${String(cur.y)}`) ||
        seen.has(`${String(cur.x)},${String(cur.y - 1)}`) ||
        seen.has(`${String(cur.x)},${String(cur.y + 1)}`);
      expect(hasAdj).toBe(true);
      seen.add(`${String(cur.x)},${String(cur.y)}`);
    }
    expect(seen.size).toBe(REGION_SIZE * REGION_SIZE);
  });

  it('全部 6 种国家形状的前缀地区严格四连通且第 2..4 地区起点均为对着已开地区的口岸格', () => {
    for (let shapeIndex = 0; shapeIndex < 6; shapeIndex++) {
      const country = createCountry(202600 + shapeIndex * 131, { shapeIndex });
      const openedIds: number[] = [0];

      const reg0Order = computeCountryRegionSlotOrder(country, 0, []);
      expect(reg0Order[0]).toEqual({ seq: 1, x: 0, y: 0 });

      for (let k = 1; k < country.regions.length; k++) {
        const reg = country.regions[k];
        expect(reg).toBeDefined();
        if (!reg) continue;

        const adjacentToPrev = openedIds.some((prevId) => {
          const prev = country.regions[prevId];
          if (!prev) return false;
          return Math.abs(reg.rx - prev.rx) + Math.abs(reg.ry - prev.ry) === 1;
        });
        expect(adjacentToPrev).toBe(true);

        const order = computeCountryRegionSlotOrder(country, k, openedIds);
        const first = order[0];
        expect(first?.seq).toBe(1);
        if (!first) continue;

        const startSlot = reg.slots.find((s) => s.slotX === first.x && s.slotY === first.y);
        expect(startSlot?.gateway).toBe(true);
        const openedSet = new Set(openedIds);
        const facesOpened = DIRS.some((d) => {
          const edge = startSlot?.edges[d];
          if (!edge?.isGateway || edge.neighborId < 0) return false;
          const neighbor = country.slots[edge.neighborId];
          return neighbor !== undefined && openedSet.has(neighbor.regionId);
        });
        expect(facesOpened).toBe(true);
        openedIds.push(k);
      }
    }
  });

  it('后续地区从对着上一地区口岸的口岸格开始分配', () => {
    const country = createCountry(998877, { shapeIndex: 0 });
    const reg0Order = computeCountryRegionSlotOrder(country, 0, []);
    expect(reg0Order[0]).toEqual({ seq: 1, x: 0, y: 0 });

    const reg1Order = computeCountryRegionSlotOrder(country, 1, [0]);
    const first = reg1Order[0];
    expect(first).toBeDefined();
    if (!first) return;
    const reg1 = country.regions[1];
    const startSlot = reg1?.slots.find((s) => s.slotX === first.x && s.slotY === first.y);
    expect(startSlot?.gateway).toBe(true);
    const facesReg0 = DIRS.some((d) => {
      const e = startSlot?.edges[d];
      if (!e?.isGateway || e.neighborId < 0) return false;
      return country.slots[e.neighborId]?.regionId === 0;
    });
    expect(facesReg0).toBe(true);
  });

  it('系统命名确定且区内不重名，order_key 单调递增且结算偏移分散在 720 秒内', () => {
    expect(generateCountryName(1)).toBe(generateCountryName(1));
    expect(generateCountryName(1)).not.toBe(generateCountryName(2));

    const regionNames = [
      generateRegionName(1, 1, 'cold'),
      generateRegionName(1, 2, 'temperate'),
      generateRegionName(1, 3, 'temperate'),
      generateRegionName(1, 4, 'hot'),
    ];
    expect(new Set(regionNames).size).toBe(4);

    expect(computeOrderKey(1, 1, 1)).toBe(1_000_101);
    expect(computeOrderKey(1, 1, 16)).toBe(1_000_116);
    expect(computeOrderKey(1, 2, 1)).toBe(1_000_201);
    expect(computeOrderKey(2, 1, 1)).toBe(2_000_101);
    expect(computeOrderKey(1, 1, 16)).toBeLessThan(computeOrderKey(1, 2, 1));
    expect(computeOrderKey(1, 4, 16)).toBeLessThan(computeOrderKey(2, 1, 1));

    const offsets = [1, 2, 3, 4].map((r) => computeRegionSettleOffset(r));
    for (const off of offsets) {
      expect(off).toBeGreaterThanOrEqual(0);
      expect(off).toBeLessThan(720);
    }
    expect(new Set(offsets).size).toBe(4);
  });
});
