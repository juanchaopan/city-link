import { describe, expect, it } from 'vitest';
import {
  distanceToPolygon,
  isInsidePolygon,
  offsetPoint,
  type PlaneVector,
  sampleSurfacePath,
  type SurfacePolygon,
} from './plane-geometry';
import { planRoads, type RoadApproach, type RoadPlan } from './road-approach';
import { buildCrossing, buildNodeMarkings, buildStopLine } from './road-markings';
import type { RoadNetworkInput, RoadNode } from './road-network';
import { buildNodeOutlines } from './road-outline';
import {
  CROSSING_WIDTH,
  RING_SPEC,
  ROAD_SECTION,
  STOP_LINE_GAP,
  STOP_LINE_WIDTH,
} from './road-spec';
import {
  planShape,
  planSnapshot,
  type Point,
  ROAD_SHAPES,
  sketch,
  snapshotRoads,
  star,
  tileAt,
} from './road-test-kit';
import { listIslandTrees, traceRingRoute, traceRoundaboutFootprint } from './roundabout-geometry';
import { createPoleLocator } from './signal-pole';

const CENTER: Point = [64, 64];
const DECK = {
  halfWidthOf: (kind: RoadNode['kind']) => ROAD_SECTION[kind].deckHalf,
  ringHalfWidth: RING_SPEC.deckHalf,
};
const WALK = {
  halfWidthOf: (kind: RoadNode['kind']) => ROAD_SECTION[kind].walkHalf,
  ringHalfWidth: RING_SPEC.walkHalf,
};
const TOUCH = 1e-6;

function outlinesOf(plan: RoadPlan, width: typeof DECK): SurfacePolygon[] {
  return [...plan.network.nodes.values()].flatMap((node) => buildNodeOutlines(node, width));
}

function isCovered(point: PlaneVector, polygons: readonly SurfacePolygon[]): boolean {
  return polygons.some((polygon) => isInsidePolygon(point, polygon));
}

function distanceToNearest(point: PlaneVector, polygons: readonly SurfacePolygon[]): number {
  return Math.min(...polygons.map((polygon) => distanceToPolygon(point, polygon)));
}

/** 进路上离路口中心 `along`、往外看右手边 `lateral` 的位置。 */
function locate({ path }: RoadApproach, along: number, lateral: number): PlaneVector {
  const { point, direction } = sampleSurfacePath(path, along);
  return offsetPoint(point, direction, 0, lateral);
}

function listMarkings(plan: RoadPlan): SurfacePolygon[] {
  return [...plan.network.nodes.values()].flatMap((node) => buildNodeMarkings(node, plan));
}

/** 中心线、车道线，不含斑马线和停车线。 */
function listLaneLines(plan: RoadPlan): SurfacePolygon[] {
  const junctionPaint = [...plan.approaches.values()].flatMap((approach) => [
    ...buildCrossing(approach),
    buildStopLine(approach),
  ]);
  const known = new Set(junctionPaint.map((polygon) => JSON.stringify(polygon)));
  return listMarkings(plan).filter((polygon) => !known.has(JSON.stringify(polygon)));
}

function range(from: number, to: number, step: number): number[] {
  const count = Math.max(0, Math.floor((to - from) / step + TOUCH) + 1);
  return Array.from({ length: count }, (_, i) => from + i * step);
}

describe.each(ROAD_SHAPES)('路口形状：$name', (shape) => {
  const plan = planShape(shape, CENTER);
  const approaches = [...plan.approaches.values()];
  const decks = outlinesOf(plan, DECK);
  const walks = outlinesOf(plan, WALK);

  it('只有一个路口，进路数对，类型对', () => {
    expect(plan.network.junctions).toHaveLength(1);
    expect(plan.network.junctions[0]?.kind).toBe(shape.isRoundabout ? 'roundabout' : 'signal');
    expect(approaches).toHaveLength(shape.approachCount);
  });

  it('每条进路有斑马线，停车线在它外面，尺寸按设计，中间不断开', () => {
    for (const approach of approaches) {
      const [start, end] = approach.crossing ?? [0, 0];
      expect(end - start).toBeCloseTo(CROSSING_WIDTH);
      expect(approach.stop - end).toBeCloseTo(STOP_LINE_GAP);
      const { deckHalf, crossingBars } = ROAD_SECTION[approach.leg.kind];
      expect(buildCrossing(approach)).toHaveLength(crossingBars);
      const line = buildStopLine(approach);
      for (const lateral of range(-deckHalf + 0.02, -0.02, 0.01)) {
        expect(isInsidePolygon(locate(approach, approach.stop, lateral), line)).toBe(true);
      }
      expect(isInsidePolygon(locate(approach, approach.stop, 0.02), line)).toBe(false);
    }
  });

  it('斑马线和停车线都在车道上、在转角外面，互相不重叠', () => {
    const paint = approaches.map((a) => [...buildCrossing(a), buildStopLine(a)]);
    for (const [i, approach] of approaches.entries()) {
      const { deckHalf } = ROAD_SECTION[approach.leg.kind];
      const others = paint.filter((_, j) => j !== i).flat();
      const [start] = approach.crossing ?? [0];
      for (const along of range(start, approach.stop + STOP_LINE_WIDTH / 2, 0.02)) {
        for (const lateral of range(-deckHalf + 0.01, deckHalf - 0.01, 0.02)) {
          const point = locate(approach, along, lateral);
          expect(isCovered(point, decks)).toBe(true);
          expect(isCovered(point, others)).toBe(false);
        }
        for (const side of [-1, 1]) {
          const beside = locate(approach, along + 0.01, side * (deckHalf + 0.015));
          expect(isCovered(beside, decks)).toBe(false);
        }
      }
    }
  });

  it('路口里面没有标线，出了停车线马上接上', () => {
    const lines = listLaneLines(plan);
    for (const approach of approaches) {
      for (const along of range(0, approach.stop, 0.02)) {
        for (const lateral of [-0.17, -0.02, 0, 0.02, 0.17]) {
          expect(isCovered(locate(approach, along, lateral), lines)).toBe(false);
        }
      }
      const isWide = approach.leg.kind === 'four_lane';
      const beyond = range(approach.stop + 0.05, approach.end - 0.5, 0.01);
      const painted = beyond.filter((along) => {
        const point = locate(approach, along, isWide ? 0.02 : 0);
        return distanceToNearest(point, lines) < TOUCH;
      });
      // 四车道的双实线一路不断；两车道的虚线一半是线一半是空
      const share = painted.length / beyond.length;
      if (isWide) expect(share).toBe(1);
      else expect(Math.abs(share - 0.5)).toBeLessThan(0.1);
    }
  });

  it('每条进路一根灯杆，在进路右侧的人行道上、停车线外面，不压任何车道；环岛没有', () => {
    const locatePole = createPoleLocator(plan);
    for (const approach of approaches) {
      const pole = locatePole(approach);
      if (shape.isRoundabout) {
        expect(pole).toBeNull();
        continue;
      }
      if (!pole) throw new Error('这条进路没有灯杆');
      expect(pole.along).toBeGreaterThan(approach.stop + STOP_LINE_WIDTH / 2);
      const { point } = sampleSurfacePath(approach.path, pole.along);
      const toPole = { x: pole.base.x - point.x, y: pole.base.y - point.y };
      // 平面的 y 朝下，前进方向的右手边是 (-y, x)
      expect(toPole.x * -pole.travel.y + toPole.y * pole.travel.x).toBeCloseTo(pole.reach);
      expect(pole.reach).toBeGreaterThan(ROAD_SECTION[approach.leg.kind].deckHalf);
      expect(isCovered(pole.base, walks)).toBe(true);
      expect(distanceToNearest(pole.base, decks)).toBeGreaterThanOrEqual(0.02);
    }
  });
});

describe('合并的大路口', () => {
  it.each(['隔 1 格合并', '相邻合并'])('%s：连接段上没有进路和标线', (name) => {
    const shape = ROAD_SHAPES.find((s) => s.name === name);
    if (!shape) throw new Error(name);
    const plan = planShape(shape, CENTER);
    const { innerLegs } = plan.network;
    expect(innerLegs.size).toBeGreaterThan(0);
    const markings = listMarkings(plan);
    for (const leg of innerLegs) {
      expect(plan.approaches.has(leg)).toBe(false);
      for (const along of range(0, leg.length, 0.02)) {
        for (const lateral of range(-0.2, 0.2, 0.02)) {
          const point = offsetPoint(leg.from, leg.unit, along, lateral);
          expect(isCovered(point, markings)).toBe(false);
        }
      }
    }
  });
});

describe('两个路口离得太近', () => {
  /** 东西向的路上，x = 64 和往东 `gap` 格各是一个路口，各往 `arms` 的方向接一条路，没有合并。 */
  function planPair(gap: number, arms: readonly Point[]): RoadPlan {
    const [x0, y0] = CENTER;
    const main = range(x0 - 5, x0 + gap + 5, 1).map((x) => tileAt(x, y0));
    const sides = arms.map(([dx, dy], i) =>
      range(0, 5, 1).map((n) => tileAt(x0 + gap * i + dx * n, y0 + dy * n)),
    );
    const input: RoadNetworkInput = {
      roads: [main, ...sides].map((tiles, id) => ({
        id,
        grade: 'four_lane',
        elevated: false,
        tiles,
      })),
      endpointLinks: new Map(),
      intersections: [x0, x0 + gap].map((x, id) => ({
        id,
        tileIndex: tileAt(x, y0),
        tiles: [tileAt(x, y0)],
        kind: 'signal',
      })),
      levelOf: () => ({ z: 0, isBridge: false }),
    };
    return planRoads(input);
  }

  /** 两个路口中间那一段上面对面的两条进路。 */
  function findFacingPair(plan: RoadPlan, gap: number): RoadApproach[] {
    return [...plan.approaches.values()].filter(
      ({ leg, path }) => leg.unit.y === 0 && Math.abs(path.length - gap) < TOUCH,
    );
  }

  it('停车线放不下时两边都退到中点，斑马线不画', () => {
    const plan = planPair(1, [
      [1, 1],
      [-1, -1],
    ]);
    const facing = findFacingPair(plan, 1);
    expect(facing).toHaveLength(2);
    for (const { stop, crossing } of facing) {
      expect(stop).toBeCloseTo(0.5);
      expect(crossing).toBeNull();
    }
  });

  it('放得下时两边各有斑马线，停车线不越过对方', () => {
    const plan = planPair(2, [
      [0, 1],
      [0, -1],
    ]);
    const facing = findFacingPair(plan, 2);
    expect(facing).toHaveLength(2);
    expect(facing.every(({ crossing }) => crossing !== null)).toBe(true);
    expect(facing.reduce((sum, { stop }) => sum + stop, 0)).toBeLessThan(2);
  });
});

describe('灯杆旁边有别的路', () => {
  it('挨着平行的斜路时，不压那条路的车道，也还在停车线外面', () => {
    const roads = [...star([1, 3, 5], [1, 5]), sketch('four_lane', [-5, -6], [6, 5])];
    const plan = planSnapshot(snapshotRoads(roads, CENTER));
    const decks = outlinesOf(plan, DECK);
    const locatePole = createPoleLocator(plan);
    const approaches = [...plan.approaches.values()];
    expect(approaches.length).toBeGreaterThanOrEqual(3);
    for (const approach of approaches) {
      const pole = locatePole(approach);
      if (!pole) throw new Error('这条进路没有灯杆');
      expect(pole.along).toBeGreaterThan(approach.stop);
      expect(distanceToNearest(pole.base, decks)).toBeGreaterThanOrEqual(0.02);
    }
  });
});

describe('环岛', () => {
  const shape = ROAD_SHAPES.find(({ name }) => name === '八岔环岛');
  if (!shape) throw new Error('缺少八岔环岛');
  const center = planShape(shape, CENTER).network.nodes.get(tileAt(...CENTER));
  if (!center) throw new Error('缺少环岛中心');
  const [east, , south] = center.legs;
  if (!east || !south) throw new Error('缺少进路');

  it('占地是以路口为中心的 5×5 格', () => {
    const footprint = traceRoundaboutFootprint(center);
    expect(footprint.map(({ x, y }) => [x - CENTER[0], y - CENTER[1]])).toEqual([
      [-2.5, -2.5],
      [2.5, -2.5],
      [2.5, 2.5],
      [-2.5, 2.5],
    ]);
  });

  it('环道一圈都是车道，树都在绿岛上', () => {
    const decks = buildNodeOutlines(center, DECK);
    for (const angle of range(0, Math.PI * 2, 0.1)) {
      const toward = { x: Math.cos(angle), y: Math.sin(angle) };
      for (const radius of [0.95, 1.2, 1.44]) {
        expect(isCovered(offsetPoint(center, toward, radius), decks)).toBe(true);
      }
    }
    for (const { x, y } of listIslandTrees(center)) {
      expect(Math.hypot(x - center.x, y - center.y)).toBeLessThan(RING_SPEC.islandRadius);
    }
  });

  it('沿环道中线逆时针绕，从同一条路出去要绕一整圈', () => {
    const sweepOf = (route: SurfacePolygon): number =>
      route.slice(1).reduce((sum, p, i) => {
        const q = route[i] ?? p;
        const cross = (q.x - center.x) * (p.y - center.y) - (q.y - center.y) * (p.x - center.x);
        return sum + Math.asin(cross / RING_SPEC.laneRadius ** 2);
      }, 0);
    for (const { x, y } of traceRingRoute(south, east)) {
      expect(Math.hypot(x - center.x, y - center.y)).toBeCloseTo(RING_SPEC.laneRadius);
    }
    // 平面的 y 朝下，角度变小在画面上就是逆时针
    expect(sweepOf(traceRingRoute(south, east))).toBeCloseTo(-Math.PI / 2);
    expect(sweepOf(traceRingRoute(east, south))).toBeCloseTo((-Math.PI * 3) / 2);
    expect(sweepOf(traceRingRoute(east, east))).toBeCloseTo(-Math.PI * 2);
  });
});

describe('弯道、断头和换等级', () => {
  it('车道处处在人行道里面，断头也被人行道包住', () => {
    const roads = [
      sketch('four_lane', [-6, 0], [0, 0], [0, 6]),
      sketch('two_lane', [3, -6], [3, 0], [8, 5]),
      sketch('two_lane', [-6, -4], [-3, -4]),
      sketch('four_lane', [-2, -4], [1, -4]),
      sketch('two_lane', [-6, 6], [-6, 6]),
    ];
    const plan = planSnapshot(snapshotRoads(roads, CENTER));
    const walks = outlinesOf(plan, WALK);
    for (const point of outlinesOf(plan, DECK).flat()) expect(isCovered(point, walks)).toBe(true);
    const deadEnd = plan.network.nodes.get(tileAt(CENTER[0], CENTER[1] + 6));
    if (!deadEnd) throw new Error('缺少断头');
    const tip = { x: CENTER[0], y: CENTER[1] + 6 + ROAD_SECTION.four_lane.deckHalf + 0.04 };
    expect(isCovered(tip, buildNodeOutlines(deadEnd, WALK))).toBe(true);
    expect(isCovered(tip, buildNodeOutlines(deadEnd, DECK))).toBe(false);
  });

  it('四车道拐弯时双实线跟着圆角走，不断开', () => {
    const roads = [sketch('four_lane', [-6, 0], [0, 0], [0, 6])];
    const plan = planSnapshot(snapshotRoads(roads, CENTER));
    const lines = listLaneLines(plan);
    // 圆角的中点：两头在 0.32 格外，控制点在格子中心
    const middle = { x: CENTER[0] - 0.08, y: CENTER[1] + 0.08 };
    const outward = { x: Math.SQRT1_2, y: -Math.SQRT1_2 };
    for (const side of [-0.02, 0.02]) {
      const point = { x: middle.x + outward.x * side, y: middle.y + outward.y * side };
      expect(distanceToNearest(point, lines)).toBeLessThan(0.005);
    }
  });
});
