/** 道路效果页的内容：每张图放哪些小图，各是什么路、什么地形、哪一刻。 */

import { TERRAIN_SURFACE } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { MAP_SIZE } from '../render/map-camera';
import {
  type Point,
  ROAD_SHAPES,
  type RoadShape,
  type RoadSketch,
  sketch,
} from '../render/road-test-kit';

export const ROAD_GALLERY_SCREENS = [
  'road-shapes-1',
  'road-shapes-2',
  'road-detail',
  'road-cycle',
  'road-slope',
  'road-zoom',
] as const;

export type RoadGalleryScreenId = (typeof ROAD_GALLERY_SCREENS)[number];

export interface RoadCell {
  readonly title: string;
  readonly roads: readonly RoadSketch[];
  readonly zoom: number;
  readonly roundabouts?: readonly Point[];
  /** 画面正中是草图上的哪里。 */
  readonly focus?: Point;
  readonly timeMs?: number;
  readonly shapeTerrain?: (terrain: TerrainData) => void;
}

interface RoadSheet {
  readonly columns: number;
  readonly cells: readonly RoadCell[];
}

/** 草图上的 (0, 0) 落在这一格。 */
export const SHEET_ORIGIN: Point = [72, 72];

/** 路口从这一刻起开始新的一轮。 */
const CYCLE_START_MS = 28_000;
const SHAPES_PER_SHEET = 10;
const SHAPE_ZOOM = 2;
/** 灯头画得够大，错一盏灯就会超过截图比对容许的误差。 */
const CYCLE_ZOOM = 3.2;
const SLOPE_ZOOM = 2.6;
const RIVER_WIDTH = 4;

function createShapeCell({ name, roads, isRoundabout }: RoadShape, zoom: number): RoadCell {
  return { title: name, roads, zoom, roundabouts: isRoundabout ? [[0, 0]] : [] };
}

function findShapeCell(name: string, zoom: number): RoadCell {
  const shape = ROAD_SHAPES.find((candidate) => candidate.name === name);
  if (!shape) throw new Error(`没有叫${name}的路口形状`);
  return createShapeCell(shape, zoom);
}

function createShapeSheet(from: number): RoadSheet {
  const shapes = ROAD_SHAPES.slice(from, from + SHAPES_PER_SHEET);
  return { columns: 2, cells: shapes.map((shape) => createShapeCell(shape, SHAPE_ZOOM)) };
}

/** 同一个路口在一轮里的几个时刻，单位是秒。 */
function createCycleCells(title: string, shape: string, seconds: readonly number[]): RoadCell[] {
  return seconds.map((second) => ({
    ...findShapeCell(shape, CYCLE_ZOOM),
    title: `${title} ${String(second)} 秒`,
    timeMs: CYCLE_START_MS + second * 1_000,
  }));
}

/** 往东升两级的坡。 */
function raiseEast({ heights }: TerrainData): void {
  const stride = MAP_SIZE + 1;
  heights.forEach((_, i) => {
    heights[i] = Math.max(0, Math.min(2, (i % stride) - SHEET_ORIGIN[0] - 1));
  });
}

/** 北边高一级的坡，坡面朝着镜头。 */
function raiseNorth({ heights }: TerrainData): void {
  const stride = MAP_SIZE + 1;
  heights.forEach((_, i) => {
    heights[i] = Math.floor(i / stride) > SHEET_ORIGIN[1] + 1 ? 0 : 1;
  });
}

/** 从草图中间往东一条南北向的河。 */
function floodMiddle({ surface }: TerrainData): void {
  surface.forEach((_, i) => {
    const x = (i % MAP_SIZE) - SHEET_ORIGIN[0];
    if (x >= 0 && x < RIVER_WIDTH) surface[i] = TERRAIN_SURFACE.RIVER;
  });
}

const EASTWARD_ROADS = [sketch('two_lane', [-5, 0], [9, 0]), sketch('four_lane', [-5, 3], [9, 3])];
const SOUTHWARD_ROADS = [sketch('two_lane', [0, -5], [0, 9]), sketch('four_lane', [3, -5], [3, 9])];
const DISTRICT_ROADS = [
  sketch('four_lane', [-12, 0], [14, 0]),
  sketch('two_lane', [-12, -7], [14, -7]),
  sketch('two_lane', [-12, 7], [14, 7]),
  sketch('two_lane', [-7, -12], [-7, 14]),
  sketch('two_lane', [0, -12], [0, 14]),
  sketch('four_lane', [7, -12], [7, 14]),
  sketch('two_lane', [0, 7], [7, 14]),
];

export const ROAD_SHEETS: Readonly<Record<RoadGalleryScreenId, RoadSheet>> = {
  'road-shapes-1': createShapeSheet(0),
  'road-shapes-2': createShapeSheet(SHAPES_PER_SHEET),
  'road-detail': {
    columns: 1,
    cells: [
      findShapeCell('十字', 5),
      findShapeCell('45° 三岔', 5),
      findShapeCell('四车道十字', 5),
      findShapeCell('隔 1 格合并', 4.5),
      findShapeCell('五岔环岛', 4),
    ],
  },
  'road-cycle': {
    columns: 2,
    cells: [
      ...createCycleCells('两车道', '十字', [1.5, 4.5, 6, 8.5, 11.5, 13]),
      ...createCycleCells('四车道', '四车道十字', [1.5, 5.5, 8.5, 12.5, 15.5, 22.5]),
    ],
  },
  'road-slope': {
    columns: 1,
    cells: [
      { title: '东西向的坡', roads: EASTWARD_ROADS, shapeTerrain: raiseEast },
      { title: '南北向的坡', roads: SOUTHWARD_ROADS, shapeTerrain: raiseNorth },
      { title: '过河的桥', roads: EASTWARD_ROADS, shapeTerrain: floodMiddle },
    ].map((cell) => ({ ...cell, focus: [1.5, 1.5], zoom: SLOPE_ZOOM })),
  },
  'road-zoom': {
    columns: 1,
    cells: [0.85, 1.5, 2].map((zoom) => ({
      title: `缩放 ${String(zoom)}`,
      roads: DISTRICT_ROADS,
      roundabouts: [[0, 7]],
      focus: [3, 3],
      zoom,
    })),
  },
};
