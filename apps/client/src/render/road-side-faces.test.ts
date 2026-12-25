import { encodeSurfaceByte, MINERAL_NONE, WATER_RIVER } from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { ELEV_STEP, MAP_SIZE } from './map-camera';
import { planRoads, type RoadPlan } from './road-approach';
import { buildNodeMarkings } from './road-markings';
import type { RoadSurfaceLevel } from './road-network';
import { buildNodeOutlines } from './road-outline';
import { buildSideFaces } from './road-side-faces';
import { BRIDGE_LIFT, ROAD_COLOR } from './road-spec';
import {
  createFlatTerrain,
  planSnapshot,
  type Point,
  sketch,
  snapshotRoads,
  tileAt,
} from './road-test-kit';

const Y = 64;

/** 东西向的一条路，路面高度由 `levelOf` 按 x 给出。 */
function planAlongX(levelOf: (x: number) => RoadSurfaceLevel): RoadPlan {
  return planRoads({
    roads: [
      {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: Array.from({ length: 8 }, (_, i) => tileAt(60 + i, Y)),
      },
    ],
    endpointLinks: new Map(),
    intersections: [],
    levelOf: (tile) => levelOf(tile % MAP_SIZE),
  });
}

function facesAt(plan: RoadPlan, x: number, y = Y): ReturnType<typeof buildSideFaces> {
  const node = plan.network.nodes.get(tileAt(x, y));
  if (!node) throw new Error('这一格没有路');
  return buildSideFaces(node);
}

describe('坡', () => {
  const plan = planAlongX((x) => ({ z: x >= 64 ? ELEV_STEP : 0, isBridge: false }));

  it('路面和标线的高度都顺着坡走', () => {
    const levelAt = (x: number): number => Math.min(1, Math.max(0, x - 63)) * ELEV_STEP;
    const width = { halfWidthOf: () => 0.3, ringHalfWidth: 0 };
    const points = [...plan.network.nodes.values()].flatMap((node) =>
      [...buildNodeOutlines(node, width), ...buildNodeMarkings(node, plan)].flat(),
    );
    expect(points.some(({ z }) => z > 0 && z < ELEV_STEP)).toBe(true);
    for (const { x, z } of points) expect(z).toBeCloseTo(levelAt(x), 5);
  });

  it('只有坡段有挡墙，在朝镜头的南侧，同一面颜色一样', () => {
    expect(facesAt(plan, 61)).toEqual([]);
    expect(facesAt(plan, 66)).toEqual([]);
    const walls = [...facesAt(plan, 63), ...facesAt(plan, 64)];
    expect(walls).toHaveLength(2);
    for (const { polygon, color } of walls) {
      expect(polygon.every(({ y }) => y > Y)).toBe(true);
      expect(color).toBe(ROAD_COLOR.slopeWallLight);
    }
  });
});

describe('过河的桥', () => {
  it('桥面抬高，有影子、桥墩和侧面，岸上的平路没有', () => {
    const terrain = createFlatTerrain();
    for (let y = 0; y < MAP_SIZE; y += 1) {
      for (let x = 64; x < 67; x += 1) {
        terrain.surface[tileAt(x, y)] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
      }
    }
    const center: Point = [64, Y];
    const roads = [sketch('two_lane', [-4, 0], [6, 0])];
    const plan = planSnapshot(snapshotRoads(roads, center, [], terrain), terrain);
    expect(plan.network.nodes.get(tileAt(65, Y))?.z).toBe(BRIDGE_LIFT);
    expect(plan.network.nodes.get(tileAt(62, Y))?.z).toBe(0);
    expect(facesAt(plan, 61)).toEqual([]);
    const colors = facesAt(plan, 65).map(({ color }) => color);
    expect(colors).toContain(ROAD_COLOR.bridgeShadow);
    expect(colors.filter((color) => color === ROAD_COLOR.bridgePier)).toHaveLength(1);
    expect(colors.filter((color) => color === ROAD_COLOR.bridgeFaceLight)).toHaveLength(2);
  });
});
