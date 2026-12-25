import { addRoadSegment, SIM_MAP_SIZE, tileIndexOf, upsertRailSegment } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createCitySimSession } from '../game/city-sim-bridge';
import { createZoneShowcaseTerrain } from '../gallery/zone-showcase';
import { withBakedRailColors } from './rail-draw';
import { buildBakedRoadColorLookup } from './road-layer';

const TERRAIN = createZoneShowcaseTerrain();
const RAIL_Y = 40;
const ROAD_X = 30;
/** 两条线从相交的一格往两边各伸出几格。 */
const ARM = 4;
const at = (x: number, y: number): number => tileIndexOf(x, y, SIM_MAP_SIZE);

/** 一条横向的铁轨和一条纵向的路相交，返回预画图上各格的颜色。 */
function bakeCrossing(grade: 'two_lane' | 'highway'): (tile: number) => number {
  const session = createCitySimSession({
    terrain: { size: SIM_MAP_SIZE, heights: TERRAIN.heights, surface: TERRAIN.surface },
    enableHourlyPipeline: false,
  });
  const state = session.getState();
  const offsets = Array.from({ length: ARM * 2 + 1 }, (_, i) => i - ARM);
  const railTiles = offsets.map((offset) => at(ROAD_X + offset, RAIL_Y));
  const roadTiles = offsets.map((offset) => at(ROAD_X, RAIL_Y + offset));
  upsertRailSegment(state, { id: 700, tiles: railTiles, length: railTiles.length });
  addRoadSegment(state, { grade, elevated: false, tiles: roadTiles });
  session.notifyStateMutated();
  const snapshot = session.getRenderSnapshot(0);
  return withBakedRailColors(snapshot, buildBakedRoadColorLookup(snapshot));
}

describe('预画图上铁轨和道路相交', () => {
  it('跨线桥上显示铁轨，平交道口上显示道路', () => {
    const overpass = bakeCrossing('highway');
    const level = bakeCrossing('two_lane');
    const railTile = at(ROAD_X + 2, RAIL_Y);
    const roadTile = at(ROAD_X, RAIL_Y + 2);
    const crossingTile = at(ROAD_X, RAIL_Y);
    expect(overpass(railTile)).not.toBe(overpass(roadTile));
    expect(overpass(crossingTile)).toBe(overpass(railTile));
    expect(level(crossingTile)).toBe(level(roadTile));
  });
});
