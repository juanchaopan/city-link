/** 道路上两个路口或端点之间的一段：点选、拆除切段，以及拆掉以后还剩哪些路面。 */

import type { RoadGrade } from '@city-link/protocol';
import { containsSection, stepDir } from './line-path';
import { isSectionHit, planLineCuts, splitIntoSections } from './line-sections';
import type { LineCut, LineSection } from './line-sections';
import { forEachPathEdge } from './rail-network';
import { collectOperationalNormalRoadTiles } from './road-geometry';
import {
  getRoadSegment,
  getRoadSegmentTiles,
  OBJECT_STATUS_CODE,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadSegmentView } from './sim-state';

/** 道路上的一段。 */
export interface RoadSection extends LineSection {
  readonly roadId: number;
}

/** 普通路、地面高速、高架高速各成一层，只有同一层的路才会相接成路口。 */
const LAYER_COUNT = 3;
const DIR_SOUTH_EAST = 1 << 7;
const DIR_SOUTH_WEST = 1 << 5;

function roadLayerBase(state: CitySimState, slot: number): number {
  const isHighway = state.roads.grade[slot] === ROAD_GRADE_CODE.HIGHWAY;
  return (isHighway ? 1 + (state.roads.elevated[slot] ?? 0) : 0) * SIM_TILE_COUNT;
}

/** 每层每格上道路通向的方向。 */
function readRoadDirMasks(state: CitySimState): Uint8Array {
  const masks = new Uint8Array(LAYER_COUNT * SIM_TILE_COUNT);
  for (let slot = 0; slot < state.roads.count; slot++) {
    const base = roadLayerBase(state, slot);
    forEachPathEdge(getRoadSegmentTiles(state, slot), (from, to) => {
      const dir = stepDir(from, to);
      if (dir < 0) return;
      masks[base + from] = (masks[base + from] ?? 0) | (1 << dir);
      masks[base + to] = (masks[base + to] ?? 0) | (1 << (7 - dir));
    });
  }
  return masks;
}

function hasThreeArms(mask: number): boolean {
  const withoutLowest = mask & (mask - 1);
  return (withoutLowest & (withoutLowest - 1)) !== 0;
}

/** 三条腿以上的格子，以及两条斜路在四格中间交叉时的那四格，都是路口。 */
function isRoadJunction(masks: Uint8Array, key: number): boolean {
  if (hasThreeArms(masks[key] ?? 0)) return true;
  const x = key & 255;
  const y = (key >> 8) & 255;
  const isCrossing = (left: number, top: number): boolean => {
    if (left < 0 || top < 0 || left >= SIM_MAP_SIZE - 1) return false;
    const corner = key + (top - y) * SIM_MAP_SIZE + (left - x);
    return (
      ((masks[corner] ?? 0) & DIR_SOUTH_EAST) !== 0 &&
      ((masks[corner + 1] ?? 0) & DIR_SOUTH_WEST) !== 0
    );
  };
  return (
    isCrossing(x - 1, y - 1) || isCrossing(x, y - 1) || isCrossing(x - 1, y) || isCrossing(x, y)
  );
}

/** 选区命中的道路：按编号选中整条，或按格子选中其中几段。 */
export interface RoadHitInput {
  readonly roadIds: ReadonlySet<number>;
  readonly tiles: ReadonlySet<number>;
}

interface RoadSectionCandidate {
  readonly section: RoadSection;
  readonly isHit: boolean;
}

/** 一条路上被点到的段；`isHit` 为假的只点到了路口。 */
function listHitSections(
  state: CitySimState,
  slot: number,
  hits: RoadHitInput,
  masks: Uint8Array,
): RoadSectionCandidate[] {
  const roadId = state.roads.id[slot] ?? 0;
  const tiles = getRoadSegmentTiles(state, slot);
  const isWhole = hits.roadIds.has(roadId);
  const isTouched = (tile: number): boolean => hits.tiles.has(tile);
  if (!isWhole && !tiles.some(isTouched)) return [];
  const base = roadLayerBase(state, slot);
  const isJunction = (tile: number): boolean => isRoadJunction(masks, base + tile);
  return splitIntoSections(Array.from(tiles), isJunction)
    .filter((section) => isWhole || section.tiles.some(isTouched))
    .map((section) => ({
      section: { roadId, ...section },
      isHit: isWhole || isSectionHit(section, isJunction, hits.tiles),
    }));
}

function listActiveRoadSlots(state: CitySimState): number[] {
  return Array.from({ length: state.roads.count }, (_, slot) => slot).filter(
    (slot) => state.roads.status[slot] === OBJECT_STATUS_CODE.ACTIVE,
  );
}

/** 选中的路段，按道路编号和起始下标升序；只点到路口时，选中接到这个路口的每一段。 */
export function selectRoadSections(state: CitySimState, hits: RoadHitInput): RoadSection[] {
  if (state.roads.count === 0 || hits.roadIds.size + hits.tiles.size === 0) return [];
  const masks = readRoadDirMasks(state);
  const candidates = listActiveRoadSlots(state).flatMap((slot) =>
    listHitSections(state, slot, hits, masks),
  );
  const selected = candidates.filter(({ isHit }) => isHit);
  return (selected.length > 0 ? selected : candidates)
    .map(({ section }) => section)
    .sort((a, b) => a.roadId - b.roadId || a.startIndex - b.startIndex);
}

function findRoadByTiles(
  state: CitySimState,
  part: readonly number[],
): RoadSegmentView | undefined {
  const slot = listActiveRoadSlots(state).find((candidate) =>
    containsSection(Array.from(getRoadSegmentTiles(state, candidate)), part),
  );
  return slot === undefined ? undefined : getRoadSegment(state, state.roads.id[slot] ?? 0);
}

/** 算出拆掉这些段时每条路怎么切。 */
export function planRoadCuts(
  state: CitySimState,
  sections: readonly RoadSection[],
): LineCut<RoadSegmentView>[] {
  return planLineCuts(
    sections.map(({ roadId, tiles }) => ({ lineId: roadId, tiles })),
    {
      byId: (id) => getRoadSegment(state, id),
      byTiles: (tiles) => findRoadByTiles(state, tiles),
    },
  );
}

/** 拆完以后留下的一截路。 */
export interface KeptRoadPiece {
  readonly grade: RoadGrade;
  readonly tiles: readonly number[];
}

/** 拆掉一部分以后的路网，用来预览影响。 */
export interface RemainingRoads {
  /** 被切开或整条拆掉的路。 */
  readonly cutRoadIds: ReadonlySet<number>;
  /** 这些路上留下的部分。 */
  readonly keptPieces: readonly KeptRoadPiece[];
}

/** 列出拆掉这些段以后，被切开的路和它们留下的部分。 */
export function listRemainingRoads(
  state: CitySimState,
  sections: readonly RoadSection[],
): RemainingRoads {
  const cuts = planRoadCuts(state, sections);
  return {
    cutRoadIds: new Set(cuts.map(({ line }) => line.id)),
    keptPieces: cuts.flatMap(({ line, pieces }) =>
      pieces.filter(({ removed }) => !removed).map(({ tiles }) => ({ grade: line.grade, tiles })),
    ),
  };
}

/** 拆完以后楼还能贴着开门的路面。 */
export function collectRemainingNormalRoadTiles(
  state: CitySimState,
  { cutRoadIds, keptPieces }: RemainingRoads,
): Uint8Array {
  const mask = collectOperationalNormalRoadTiles(state, cutRoadIds);
  for (const { grade, tiles } of keptPieces) {
    if (grade === 'highway') continue;
    for (const tile of tiles) mask[tile] = 1;
  }
  return mask;
}
