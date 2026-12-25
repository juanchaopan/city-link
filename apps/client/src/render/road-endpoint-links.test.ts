import { describe, expect, it } from 'vitest';
import type { ReadonlyRoadRenderItem } from '../game/city-sim-bridge';
import { linkRoadEndpoints } from './road-endpoint-links';
import { tileAt } from './road-test-kit';

function road(
  id: number,
  grade: ReadonlyRoadRenderItem['grade'],
  y: number,
  xs: readonly number[],
): ReadonlyRoadRenderItem {
  const tiles = xs.map((x) => tileAt(x, y));
  return { id, grade, elevated: false, status: 'active', tiles, length: tiles.length };
}

describe('linkRoadEndpoints', () => {
  it('连上拆段和换级后挨着的端点，不连平行挨着的路和不同层的路', () => {
    const links = linkRoadEndpoints([
      road(1, 'two_lane', 10, [10, 11]),
      road(2, 'four_lane', 10, [12, 13]),
      road(3, 'two_lane', 11, [10, 11, 12, 13]),
      road(4, 'highway', 10, [14, 15]),
    ]);
    expect(links.get(1)).toEqual([{ endpointIdx: 1, neighborTile: tileAt(12, 10) }]);
    expect(links.get(2)).toEqual([{ endpointIdx: 0, neighborTile: tileAt(11, 10) }]);
    expect(links.has(3)).toBe(false);
    expect(links.has(4)).toBe(false);
  });
});
