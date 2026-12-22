/** 铁轨上两个交汇点或端点之间的一段：点选、框选，以及车站压着的铁轨什么时候能拆。 */

import { containsSection } from './line-path';
import { isSectionHit, planLineCuts, splitIntoSections } from './line-sections';
import type { LineCut, LineSection } from './line-sections';
import { buildRailLayout, collectDemolishingRailIds } from './rail-network';
import { findRailStationsOnTiles } from './rail-station-rules';
import { getRailSegment, listRailSegments } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SyncRailSegment } from '@city-link/protocol';

/** 铁轨上的一段。 */
export interface RailSection extends LineSection {
  readonly railId: number;
}

/** 选中的铁轨。 */
export interface RailSelection {
  /** 按铁轨编号和起始下标升序。 */
  readonly railSections: readonly RailSection[];
  /** 压着选中铁轨、必须先拆的车站，升序。 */
  readonly blockingStationIds: readonly number[];
}

/** 选区命中的铁轨和车站。 */
export interface RailHitInput {
  readonly tiles: ReadonlySet<number>;
  /** 框里一起选中的车站，它们压着的铁轨可以跟着拆；点单个车站时为空。 */
  readonly boxedStationIds: ReadonlySet<number>;
}

/**
 * 车站压着的一段只拆框里的部分：每一截往框外多带一格，和留下的铁轨共用切口。
 */
function clipToBox(section: RailSection, boxTiles: ReadonlySet<number>): RailSection[] {
  const { tiles, railId, startIndex } = section;
  const clipped: RailSection[] = [];
  for (let from = 0; from < tiles.length; from++) {
    if (!boxTiles.has(tiles[from] ?? -1)) continue;
    let to = from;
    while (to + 1 < tiles.length && boxTiles.has(tiles[to + 1] ?? -1)) to += 1;
    const start = Math.max(0, from - 1);
    const end = Math.min(tiles.length - 1, to + 1);
    clipped.push({
      railId,
      startIndex: startIndex + start,
      endIndex: startIndex + end,
      tiles: tiles.slice(start, end + 1),
    });
    from = to;
  }
  return clipped;
}

interface SectionChoice {
  readonly sections: readonly RailSection[];
  readonly blockedBy: readonly number[];
}

/** 车站两头接出去的铁轨和车站共用交汇点，拆它不影响车站，所以交汇点不算被车站压着。 */
function chooseSection(
  state: CitySimState,
  section: RailSection,
  isJunction: (tile: number) => boolean,
  hits: RailHitInput,
): SectionChoice {
  const innerTiles = section.tiles.filter((tile) => !isJunction(tile));
  const stationIds = findRailStationsOnTiles(state, innerTiles);
  if (stationIds.length === 0) return { sections: [section], blockedBy: [] };
  if (!stationIds.some((id) => hits.boxedStationIds.has(id))) {
    return { sections: [], blockedBy: stationIds };
  }
  const blockedBy: number[] = [];
  const sections = clipToBox(section, hits.tiles).filter(({ tiles }) => {
    const boxed = tiles.filter((tile) => hits.tiles.has(tile) && !isJunction(tile));
    const remaining = findRailStationsOnTiles(state, boxed).filter(
      (id) => !hits.boxedStationIds.has(id),
    );
    blockedBy.push(...remaining);
    return remaining.length === 0;
  });
  return { sections, blockedBy };
}

/** 选中的铁轨段；正在拆除的铁轨选不到。 */
export function selectRailSections(state: CitySimState, hits: RailHitInput): RailSelection {
  const railSections: RailSection[] = [];
  const blockingIds = new Set<number>();
  const demolishingIds = collectDemolishingRailIds(state);
  const { junctionTiles } = buildRailLayout(listRailSegments(state).map((rail) => rail.tiles));
  const isJunction = (tile: number): boolean => junctionTiles.has(tile);
  const activeRails = [...state.rails.values()]
    .filter((rail) => !demolishingIds.has(rail.id))
    .sort((a, b) => a.id - b.id);
  for (const { id, tiles } of activeRails) {
    for (const part of splitIntoSections(tiles, isJunction)) {
      if (!isSectionHit(part, isJunction, hits.tiles)) continue;
      const choice = chooseSection(state, { railId: id, ...part }, isJunction, hits);
      railSections.push(...choice.sections);
      for (const stationId of choice.blockedBy) blockingIds.add(stationId);
    }
  }
  return { railSections, blockingStationIds: [...blockingIds].sort((a, b) => a - b) };
}

/** 算出拆掉这些段时每条铁轨怎么切。 */
export function planRailCuts(
  state: CitySimState,
  sections: readonly RailSection[],
): LineCut<SyncRailSegment>[] {
  return planLineCuts(
    sections.map(({ railId, tiles }) => ({ lineId: railId, tiles })),
    {
      byId: (id) => getRailSegment(state, id),
      byTiles: (tiles) =>
        listRailSegments(state).find((rail) => containsSection(rail.tiles, tiles)),
    },
  );
}
