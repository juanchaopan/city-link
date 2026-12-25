/** 测试道路画法用的小城：在平地上按草图修路，返回会话、快照和算好的几何。 */

import type { ObjectStatus, RoadGrade } from '@city-link/protocol';
import { addRoadSegment, rebuildRoadGridAndGraph, setIntersectionOverride } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { createCitySimSession, type ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { MAP_SIZE } from './map-camera';
import type { RoadPlan } from './road-approach';
import { linkRoadEndpoints } from './road-endpoint-links';
import { RoadPlanTracker } from './road-plan-tracker';

export type Point = readonly [x: number, y: number];

/** 一段路：等级，和依次经过的拐点。 */
export interface RoadSketch {
  readonly grade: RoadGrade;
  readonly path: readonly Point[];
  readonly status?: ObjectStatus;
}

export interface RoadShape {
  readonly name: string;
  readonly roads: readonly RoadSketch[];
  /** 一共有几条进路，连接段不算。 */
  readonly approachCount: number;
  readonly isRoundabout?: boolean;
}

/** 从东开始顺时针的八个方向。 */
const DIRECTIONS: readonly Point[] = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];
const ARM_LENGTH = 6;

export const tileAt = (x: number, y: number): number => y * MAP_SIZE + x;

export function sketch(grade: RoadGrade, ...path: readonly Point[]): RoadSketch {
  return { grade, path };
}

/** 从中心往几个方向各修一条路，`wide` 里的方向是四车道。 */
export function star(directions: readonly number[], wide: readonly number[] = []): RoadSketch[] {
  return directions.map((direction) => {
    const [dx, dy] = DIRECTIONS[direction] ?? [1, 0];
    const grade = wide.includes(direction) ? 'four_lane' : 'two_lane';
    return sketch(grade, [0, 0], [dx * ARM_LENGTH, dy * ARM_LENGTH]);
  });
}

/** 设计图上的 20 种路口形状。 */
export const ROAD_SHAPES: readonly RoadShape[] = [
  { name: '十字', roads: star([0, 2, 4, 6]), approachCount: 4 },
  { name: '斜十字', roads: star([1, 3, 5, 7]), approachCount: 4 },
  { name: '丁字', roads: star([0, 2, 4]), approachCount: 3 },
  { name: '斜丁字', roads: star([1, 3, 5]), approachCount: 3 },
  { name: '45° 三岔', roads: star([0, 1, 4]), approachCount: 3 },
  { name: '45° 四岔', roads: star([0, 1, 4, 5]), approachCount: 4 },
  { name: 'Y 形', roads: star([0, 3, 5]), approachCount: 3 },
  { name: '箭头形', roads: star([1, 2, 3]), approachCount: 3 },
  { name: '一侧三条', roads: star([0, 1, 2, 4]), approachCount: 4 },
  { name: '四车道十字', roads: star([0, 2, 4, 6], [0, 2, 4, 6]), approachCount: 4 },
  { name: '四车道接两车道', roads: star([0, 2, 4, 6], [0, 4]), approachCount: 4 },
  { name: '四车道 45°', roads: star([0, 1, 4], [0, 1, 4]), approachCount: 3 },
  {
    name: '斜路在格角交叉',
    roads: [sketch('two_lane', [-5, -5], [6, 6]), sketch('two_lane', [6, -5], [-5, 6])],
    approachCount: 4,
  },
  {
    name: '隔 1 格合并',
    roads: [
      sketch('two_lane', [-6, 0], [6, 0]),
      sketch('two_lane', [-1, -5], [-1, 5]),
      sketch('two_lane', [1, -5], [1, 5]),
    ],
    approachCount: 6,
  },
  {
    name: '相邻合并',
    roads: [
      sketch('two_lane', [-5, 0], [6, 0]),
      sketch('two_lane', [0, 0], [0, -5]),
      sketch('two_lane', [1, 0], [1, 5]),
    ],
    approachCount: 4,
  },
  { name: '五岔放不下环岛', roads: star([0, 2, 3, 4, 6]), approachCount: 5 },
  { name: '五岔环岛', roads: star([0, 2, 3, 4, 6]), approachCount: 5, isRoundabout: true },
  {
    name: '八岔环岛',
    roads: star([0, 1, 2, 3, 4, 5, 6, 7]),
    approachCount: 8,
    isRoundabout: true,
  },
  {
    name: '四车道环岛',
    roads: star([0, 2, 4, 6], [0, 4]),
    approachCount: 4,
    isRoundabout: true,
  },
  {
    name: '弯道接路口',
    roads: [sketch('two_lane', [-5, 0], [1, 0], [5, 4]), sketch('two_lane', [0, -5], [0, 5])],
    approachCount: 4,
  },
];

export function createFlatTerrain(): TerrainData {
  const size = MAP_SIZE;
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 4,
      climate: 'temperate',
      seed: 123,
      salt: 0,
      terrainScore: 880,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: new Uint8Array((size + 1) * (size + 1)),
    surface: new Uint8Array(size * size),
    navigableBits: new Uint8Array((size * size) >> 3),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

/** 从第一个拐点一格一格走到最后一个，拐点之间是八个方向的直线。 */
function listTiles(path: readonly Point[], [cx, cy]: Point): number[] {
  const [first = [0, 0], ...rest] = path;
  let [x, y] = first;
  const tiles = [tileAt(x + cx, y + cy)];
  for (const [toX, toY] of rest) {
    while (x !== toX || y !== toY) {
      x += Math.sign(toX - x);
      y += Math.sign(toY - y);
      tiles.push(tileAt(x + cx, y + cy));
    }
  }
  return tiles;
}

/** 修一座小城，草图上的 (0, 0) 落在 `center`；`roundabouts` 是换成环岛的路口。 */
export function snapshotRoads(
  roads: readonly RoadSketch[],
  center: Point,
  roundabouts: readonly Point[] = [],
  terrain: TerrainData = createFlatTerrain(),
): ReadonlyRoadRenderSnapshot {
  const session = createCitySimSession({ terrain, money: 1_000_000, level: 10 });
  const state = session.getState();
  for (const { grade, path, status } of roads) {
    addRoadSegment(state, {
      grade,
      elevated: false,
      tiles: listTiles(path, center),
      ...(status ? { status } : {}),
    });
  }
  for (const [x, y] of roundabouts) {
    setIntersectionOverride(state, tileAt(x + center[0], y + center[1]), 'roundabout');
  }
  rebuildRoadGridAndGraph(state);
  return session.getRenderSnapshot(1_000);
}

export function planSnapshot(
  snapshot: ReadonlyRoadRenderSnapshot,
  terrain: TerrainData = createFlatTerrain(),
): RoadPlan {
  const tracker = new RoadPlanTracker(terrain);
  tracker.sync(snapshot, linkRoadEndpoints(snapshot.roads));
  return tracker.plan;
}

export function planShape({ roads, isRoundabout }: RoadShape, center: Point): RoadPlan {
  return planSnapshot(snapshotRoads(roads, center, isRoundabout ? [[0, 0]] : []));
}
