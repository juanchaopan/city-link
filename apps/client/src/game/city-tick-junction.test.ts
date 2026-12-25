/** 换环岛等楼搬空，完工那一帧地图和环境跟着变。 */

import {
  isForestCleared,
  listRoundaboutTiles,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import {
  createForestTerrain,
  createHonestCity,
  makeHouse,
  mustDraw,
  pass,
} from './honest-player-test-kit';

const VACATE_SEC = 120;
/** 中心落在四个分块交界的地方，占地跨着四个分块。 */
const CENTER_TILE = tileIndexOf(48, 48, SIM_MAP_SIZE);
const FOOTPRINT = listRoundaboutTiles(CENTER_TILE);
/** 占地外、绿岛影响得到的一格。 */
const NEARBY_TILE = tileIndexOf(45, 48, SIM_MAP_SIZE);

/** 占地全是森林、还有一栋住宅的十字路口，已经按下换环岛。 */
function createConvertingCity() {
  const city = createHonestCity(createForestTerrain(FOOTPRINT));
  mustDraw(city, 'two_lane', [
    [38, 48],
    [58, 48],
  ]);
  mustDraw(city, 'two_lane', [
    [48, 38],
    [48, 58],
  ]);
  pass(city, 60);
  const state = city.session.getState();
  upsertBuilding(state, makeHouse(9_000, [49, 49]));
  const result = city.controller.toggleBuiltIntersectionKind(CENTER_TILE, city.now);
  if (!result.ok) throw new Error(result.errorCode);
  return { city, state };
}

describe('换环岛完工的那一帧', () => {
  it('清掉占地里的森林，四个分块都重画，环境马上重算', () => {
    const { city, state } = createConvertingCity();
    const countCleared = () => FOOTPRINT.filter((tile) => isForestCleared(state, tile)).length;
    pass(city, VACATE_SEC - 1);
    expect(countCleared()).toBeLessThan(FOOTPRINT.length);
    city.session.consumeDirtyChunks();

    city.now += 1_000;
    city.session.stepFrame(city.now);
    expect(countCleared()).toBe(FOOTPRINT.length);
    expect(city.session.consumeDirtyChunks()).toHaveLength(4);
    expect(state.envTerrainDirty || state.envDynamicDirty).toBe(false);
    // 占地里的森林都清了，剩下的绿化分只来自绿岛
    expect(state.envScoreGrid[NEARBY_TILE]).toBeGreaterThan(0);
  });
});
