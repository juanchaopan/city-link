import {
  addRoadSegment,
  commitDemolish,
  commitRoadPlan,
  createCitySimState,
  type DemolishSelectionInput,
  listRoundaboutTiles,
  previewDemolish,
  previewRoadPlan,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  toggleIntersectionKind,
  undoLastAction,
  type UndoRecord,
  upsertRailSegment,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { collectDemolishTiles, collectRoadPlanTiles, collectUndoTiles } from './build-dirty-tiles';
import { createForestTerrain, rectTiles } from './honest-player-test-kit';

const NOW_MS = 10_000;
const RAIL_Y = 40;
const CENTER_TILE = tileIndexOf(40, 40, SIM_MAP_SIZE);
const FOOTPRINT = listRoundaboutTiles(CENTER_TILE);

const rowTiles = (x0: number, x1: number, y: number): number[] =>
  Array.from({ length: x1 - x0 + 1 }, (_, i) => tileIndexOf(x0 + i, y, SIM_MAP_SIZE));

function demolishRail(selection: DemolishSelectionInput) {
  const state = createCitySimState();
  const tiles = rowTiles(20, 30, RAIL_Y);
  const branch = [tileIndexOf(25, RAIL_Y, SIM_MAP_SIZE), ...rowTiles(26, 28, RAIL_Y + 1)];
  upsertRailSegment(state, { id: 1, tiles, length: tiles.length });
  upsertRailSegment(state, { id: 2, tiles: branch, length: branch.length });
  const preview = previewDemolish(state, selection);
  const dirtyTiles = collectDemolishTiles(state, preview);
  const result = commitDemolish(state, preview, NOW_MS);
  if (!result.ok) throw new Error(result.errorCode);
  return { state, tiles, dirtyTiles, undoRecord: result.undoRecord };
}

/** 一座有钱的城，东西向和（可选的）南北向的路在中心相交，环岛的占地全是森林。 */
function createWoodedCity(hasCrossRoad: boolean) {
  const state = createCitySimState({ level: 8, money: 10_000_000 });
  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: rectTiles([30, 40], [50, 40]),
  });
  if (hasCrossRoad) {
    const tiles = rectTiles([40, 30], [40, 50]);
    addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles });
  }
  rebuildRoadGridAndGraph(state);
  return { state, terrain: createForestTerrain(FOOTPRINT) };
}

function sortedSet(tiles: readonly number[]): number[] {
  return [...new Set(tiles)].sort((a, b) => a - b);
}

describe('撤销拆铁轨时要重画的格子', () => {
  it.each([
    { name: '整条拆', railTiles: rowTiles(20, 30, RAIL_Y) },
    { name: '只拆一段', railTiles: rowTiles(27, 29, RAIL_Y) },
  ])('$name：拆除时重画过的格子，撤销时都再重画', ({ railTiles }) => {
    const { state, tiles, dirtyTiles, undoRecord } = demolishRail({ railTiles });
    expect(sortedSet(dirtyTiles)).toEqual(sortedSet(tiles));
    const undoTiles = collectUndoTiles(state, undoRecord satisfies UndoRecord);
    expect(sortedSet(undoTiles)).toEqual(sortedSet(dirtyTiles));
    expect(undoLastAction(state, undoRecord, NOW_MS + 1).ok).toBe(true);
  });
});

describe('环岛占地里的树清掉和恢复时要重画的格子', () => {
  it('修路时选环岛，确认和撤销都重画整块占地', () => {
    const { state, terrain } = createWoodedCity(false);
    const plan = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 40, y: 30 },
        { x: 40, y: 50 },
      ],
      intersectionOverrides: { [CENTER_TILE]: 'roundabout' },
    });
    expect(collectRoadPlanTiles(state, plan)).toEqual(expect.arrayContaining(FOOTPRINT));
    const result = commitRoadPlan(state, terrain, plan, NOW_MS);
    if (!result.ok) throw new Error(result.errorCode);
    expect(collectUndoTiles(state, result.undoRecord)).toEqual(expect.arrayContaining(FOOTPRINT));
  });

  it('撤销换环岛时重画整块占地', () => {
    const { state, terrain } = createWoodedCity(true);
    const result = toggleIntersectionKind(state, terrain, CENTER_TILE, NOW_MS);
    if (!result.ok) throw new Error(result.errorCode);
    expect(sortedSet(collectUndoTiles(state, result.undoRecord))).toEqual(sortedSet(FOOTPRINT));
  });
});
