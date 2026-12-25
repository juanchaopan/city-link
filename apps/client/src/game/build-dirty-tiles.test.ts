import {
  commitDemolish,
  createCitySimState,
  type DemolishSelectionInput,
  previewDemolish,
  SIM_MAP_SIZE,
  tileIndexOf,
  undoLastAction,
  type UndoRecord,
  upsertRailSegment,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { collectDemolishTiles, collectUndoTiles } from './build-dirty-tiles';

const NOW_MS = 10_000;
const RAIL_Y = 40;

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
