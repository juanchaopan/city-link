import { describe, expect, it } from 'vitest';
import {
  isInsidePolygon,
  offsetPoint,
  type PlaneVector,
  sampleSurfacePath,
  type SurfacePolygon,
} from './plane-geometry';
import type { RoadPlan } from './road-approach';
import { buildNodeOutlines, type LayerWidth } from './road-outline';
import { ROAD_SECTION, type RoadKind } from './road-spec';
import { planSnapshot, type Point, sketch, snapshotRoads } from './road-test-kit';
import { CENTER } from './street-test-kit';

const WALK: LayerWidth = {
  halfWidthOf: (kind) => ROAD_SECTION[kind].walkHalf,
  ringHalfWidth: 0,
};
const DECK: LayerWidth = {
  halfWidthOf: (kind) => ROAD_SECTION[kind].deckHalf,
  ringHalfWidth: 0,
};

/** 两条夹 45° 的路，至少一条在下一格就转弯。 */
interface BentShape {
  readonly name: string;
  readonly bent: readonly Point[];
  readonly other: readonly Point[];
}

const BENT_SHAPES: readonly BentShape[] = [
  {
    name: '往外弯 45°',
    bent: [
      [0, 0],
      [1, 0],
      [5, -4],
    ],
    other: [
      [0, 0],
      [5, 5],
    ],
  },
  {
    name: '往外弯 90°',
    bent: [
      [0, 0],
      [1, 0],
      [1, -4],
    ],
    other: [
      [0, 0],
      [5, 5],
    ],
  },
  {
    name: '斜路弯向南',
    bent: [
      [0, 0],
      [1, 1],
      [1, 5],
    ],
    other: [
      [0, 0],
      [5, 0],
    ],
  },
  {
    name: '两条都往外弯',
    bent: [
      [0, 0],
      [1, 0],
      [5, -4],
    ],
    other: [
      [0, 0],
      [1, 1],
      [1, 5],
    ],
  },
];
const KINDS: readonly (readonly [bent: RoadKind, other: RoadKind])[] = [
  ['four_lane', 'four_lane'],
  ['two_lane', 'four_lane'],
  ['two_lane', 'two_lane'],
];
const CASES = BENT_SHAPES.flatMap((shape) =>
  KINDS.map((kinds) => ({ ...shape, name: `${shape.name}，${kinds.join(' 和 ')}`, kinds })),
);

const outlinesOf = ({ network }: RoadPlan, width: LayerWidth): SurfacePolygon[] =>
  [...network.nodes.values()].flatMap((node) => buildNodeOutlines(node, width));

const isCovered = (point: PlaneVector, polygons: readonly SurfacePolygon[]): boolean =>
  polygons.some((polygon) => isInsidePolygon(point, polygon));

/** 在 `point` 四周一小圈里，路面占几成；边缘是直的时候占一半。 */
function measureShare(
  point: PlaneVector,
  radius: number,
  polygons: readonly SurfacePolygon[],
): number {
  const angles = Array.from({ length: 72 }, (_, i) => ((i + 0.5) * Math.PI) / 36);
  const covered = angles.filter((angle) => {
    const x = point.x + Math.cos(angle) * radius;
    const y = point.y + Math.sin(angle) * radius;
    return isCovered({ x, y }, polygons);
  });
  return covered.length / angles.length;
}

/** 路口附近，正好在路面边缘上的每个顶点四周，路面占几成。 */
function listRimShares(polygons: readonly SurfacePolygon[]): number[] {
  return polygons
    .flat()
    .filter(({ x, y }) => Math.hypot(x - CENTER[0], y - CENTER[1]) < 2.2)
    .filter((point) => measureShare(point, 0.002, polygons) < 1)
    .map((point) => measureShare(point, 0.03, polygons));
}

describe.each(CASES)('下一格就转弯的 45° 路口：$name', ({ kinds, bent, other }) => {
  const [bentKind, otherKind] = kinds;
  const roads = [
    sketch(bentKind, ...bent),
    sketch(otherKind, ...other),
    sketch(otherKind, [0, 0], [-5, 0]),
  ];
  const plan = planSnapshot(snapshotRoads(roads, CENTER));

  it.each([
    ['人行道', WALK],
    ['车道', DECK],
  ])('%s的边缘没有尖角，也没有露出草地的洞', (_, width) => {
    const shares = listRimShares(outlinesOf(plan, width));
    expect(shares.length).toBeGreaterThan(20);
    expect(Math.min(...shares)).toBeGreaterThan(0.25);
    expect(Math.max(...shares)).toBeLessThan(0.75);
  });

  it('车道处处在人行道里面', () => {
    const walks = outlinesOf(plan, WALK);
    for (const point of outlinesOf(plan, DECK).flat()) expect(isCovered(point, walks)).toBe(true);
  });

  it('斑马线和停车线在车道上、在转角外面', () => {
    const decks = outlinesOf(plan, DECK);
    for (const { leg, path, crossing, stop } of plan.approaches.values()) {
      const { deckHalf } = ROAD_SECTION[leg.kind];
      const [start, end] = crossing ?? [stop, stop];
      expect(end).toBeGreaterThan(start);
      for (const along of [(start + end) / 2, stop]) {
        const { point, direction } = sampleSurfacePath(path, along);
        const at = (lateral: number): PlaneVector => offsetPoint(point, direction, 0, lateral);
        expect(isCovered(at(0), decks)).toBe(true);
        expect(isCovered(at(deckHalf + 0.015), decks)).toBe(false);
        expect(isCovered(at(-deckHalf - 0.015), decks)).toBe(false);
      }
    }
  });
});
