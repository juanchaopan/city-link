/** 普通路、路口和环岛的尺寸和颜色。长度的单位是格，高度的单位是世界像素。 */

import type { RoadGrade } from '@city-link/protocol';

/** 地面普通路的等级。 */
export type RoadKind = Exclude<RoadGrade, 'highway'>;

/** 一种路的横断面，宽度都从路中心量到一侧的边。 */
export interface RoadSection {
  readonly deckHalf: number;
  readonly walkHalf: number;
  /** 每条车道的中心离路中心多远，外侧在前。 */
  readonly laneCenters: readonly number[];
  /** 斑马线一共几条白条。 */
  readonly crossingBars: number;
}

export const ROAD_SECTION: Readonly<Record<RoadKind, RoadSection>> = {
  two_lane: { deckHalf: 0.23, walkHalf: 0.33, laneCenters: [0.115], crossingBars: 6 },
  four_lane: { deckHalf: 0.33, walkHalf: 0.41, laneCenters: [0.25, 0.085], crossingBars: 8 },
};

/** 环岛：环道的中线半径、环道两侧的半宽，和绿岛的半径。 */
export const RING_SPEC = { laneRadius: 1.2, deckHalf: 0.26, walkHalf: 0.36, islandRadius: 0.9 };

/** 车道外面露出来的路缘宽度。 */
export const CURB_WIDTH = 0.028;

/** 路口转角的圆角从两条路的边线交点往外退多远。 */
export const CORNER_FILLET = 0.12;

/** 弯道从格子中心前后这么远开始转。 */
export const BEND_REACH = 0.32;

/** 斑马线、停车线的宽度，和两者之间的空隙。 */
export const CROSSING_WIDTH = 0.09;
export const STOP_LINE_GAP = 0.05;
export const STOP_LINE_WIDTH = 0.036;

/** 斑马线离路口中心至少这么远；环岛的斑马线在喇叭口外面。 */
export const MIN_CROSSING_START = 0.3;
export const RING_CROSSING_START = 1.7;

/** 虚线画一段空一段的总长，每段长度会微调到两头对称。 */
export const DASH_PERIOD = 0.34;

/** 桥面比水面高多少。 */
export const BRIDGE_LIFT = 4;

export const ROAD_COLOR = {
  walk: 0xdcddd6,
  curb: 0xb9bbb4,
  deck: 0x646b76,
  line: 0xfbf3d5,
  island: 0x8fcf6a,
  slopeWallLight: 0x998c74,
  slopeWallDark: 0x6f6350,
  bridgeFaceLight: 0x8b96a1,
  bridgeFaceDark: 0x6d7680,
  bridgePier: 0x5f6872,
  bridgeShadow: 0x162b3a,
  treeShade: 0x284628,
  treeDark: 0x3f8f4a,
  treeLight: 0x57a85a,
} as const;
