/** 把路面几何投影到画布：每一层各画进一个 Graphics，全图按层叠放，邻路和邻块的人行道就不会盖住车道。 */

import type { Graphics } from 'pixi.js';
import { TILE_H, TILE_W, type WorldPoint } from './map-camera';
import type { SurfacePoint, SurfacePolygon } from './plane-geometry';
import type { RoadPlan } from './road-approach';
import { buildNodeMarkings } from './road-markings';
import { isRoundabout, type RoadNode } from './road-network';
import { buildNodeOutlines, type LayerWidth } from './road-outline';
import { buildSideFaces } from './road-side-faces';
import { CURB_WIDTH, RING_SPEC, ROAD_COLOR, ROAD_SECTION } from './road-spec';
import { listIslandTrees, traceCircle } from './roundabout-geometry';

/** 路面的层，从下往上：坡和桥的侧面、人行道、路缘、车道、标线和绿岛。 */
export const ROAD_SURFACE_LAYERS = ['faces', 'walk', 'curb', 'deck', 'marks'] as const;

export type RoadSurfaceLayer = (typeof ROAD_SURFACE_LAYERS)[number];

const LAYER_WIDTH: Readonly<Record<'walk' | 'curb' | 'deck', LayerWidth>> = {
  walk: {
    halfWidthOf: (kind) => ROAD_SECTION[kind].walkHalf,
    ringHalfWidth: RING_SPEC.walkHalf,
  },
  curb: {
    halfWidthOf: (kind) => ROAD_SECTION[kind].deckHalf + CURB_WIDTH,
    ringHalfWidth: RING_SPEC.deckHalf + CURB_WIDTH,
  },
  deck: {
    halfWidthOf: (kind) => ROAD_SECTION[kind].deckHalf,
    ringHalfWidth: RING_SPEC.deckHalf,
  },
};

/** 绿岛外面一圈路缘的宽度，正好补到环道的内边。 */
const ISLAND_CURB_WIDTH = RING_SPEC.laneRadius - RING_SPEC.deckHalf - RING_SPEC.islandRadius;
/** 树冠的大小，世界像素。 */
const TREE_SCALE = 1.1;

/** 路面上一点的世界坐标。 */
export function surfaceToWorld({ x, y, z }: SurfacePoint): WorldPoint {
  return { x: ((x - y) * TILE_W) / 2, y: ((x + y) * TILE_H) / 2 + TILE_H / 2 - z };
}

function tracePolygon(g: Graphics, polygon: SurfacePolygon): void {
  const flat = polygon.flatMap((point) => {
    const { x, y } = surfaceToWorld(point);
    return [x, y];
  });
  g.poly(flat);
}

/** 同色的多边形一次填完。 */
function fillPolygons(g: Graphics, polygons: readonly SurfacePolygon[], color: number): void {
  if (polygons.length === 0) return;
  for (const polygon of polygons) tracePolygon(g, polygon);
  g.fill({ color });
}

function drawFaces(g: Graphics, nodes: readonly RoadNode[]): void {
  for (const { polygon, color, alpha } of nodes.flatMap(buildSideFaces)) {
    tracePolygon(g, polygon);
    g.fill({ color, alpha });
  }
}

function drawTree(g: Graphics, at: SurfacePoint): void {
  const { x, y } = surfaceToWorld(at);
  const s = TREE_SCALE;
  g.ellipse(x + 1, y + 0.3, 2.6 * s, 1.2 * s).fill({ color: ROAD_COLOR.treeShade, alpha: 0.25 });
  g.circle(x, y - 2.6 * s, 2.4 * s).fill({ color: ROAD_COLOR.treeDark });
  g.circle(x - 0.6 * s, y - 3.4 * s, 1.6 * s).fill({ color: ROAD_COLOR.treeLight });
}

function drawIslands(g: Graphics, centers: readonly RoadNode[]): void {
  const { islandRadius } = RING_SPEC;
  const discs = (radius: number): SurfacePolygon[] => centers.map((c) => traceCircle(c, radius));
  fillPolygons(g, discs(islandRadius + ISLAND_CURB_WIDTH), ROAD_COLOR.curb);
  fillPolygons(g, discs(islandRadius), ROAD_COLOR.island);
  for (const tree of centers.flatMap((center) => listIslandTrees(center))) drawTree(g, tree);
}

/** 画一批格子在某一层上的部分。 */
export function drawRoadSurface(
  g: Graphics,
  layer: RoadSurfaceLayer,
  nodes: readonly RoadNode[],
  plan: RoadPlan,
): void {
  if (layer === 'faces') {
    drawFaces(g, nodes);
    return;
  }
  if (layer === 'marks') {
    drawIslands(g, nodes.filter(isRoundabout));
    const markings = nodes.flatMap((node) => buildNodeMarkings(node, plan));
    fillPolygons(g, markings, ROAD_COLOR.line);
    return;
  }
  const outlines = nodes.flatMap((node) => buildNodeOutlines(node, LAYER_WIDTH[layer]));
  fillPolygons(g, outlines, ROAD_COLOR[layer]);
}
