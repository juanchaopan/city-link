import {
  addRoadSegment,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  type SimTerrainView,
  tileIndexOf,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createBuildController } from '../../game/build-controller';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { resolveDemolishBubbleTitle } from './build-bubbles';
import { computeDemolishAnchorTile } from './demolish-anchor';

/** 一条横路 (10..30, 10) 在 x = 20 处被竖路穿过，分成左右两段。 */
function setup() {
  const terrain: SimTerrainView = {
    size: SIM_MAP_SIZE,
    heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)),
    surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE),
  };
  const session = createCitySimSession({ terrain, enableHourlyPipeline: false, level: 8 });
  const state = session.getState();
  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: Array.from({ length: 21 }, (_, i) => tileIndexOf(10 + i, 10, SIM_MAP_SIZE)),
  });
  addRoadSegment(state, {
    grade: 'four_lane',
    elevated: false,
    tiles: Array.from({ length: 11 }, (_, i) => tileIndexOf(20, 5 + i, SIM_MAP_SIZE)),
  });
  rebuildRoadGridAndGraph(state);
  const controller = createBuildController({ session, nowMs: () => 1_000 });
  controller.selectTool('demolish');
  return { session, controller };
}

describe('拆除气泡按选中的一段路显示', () => {
  it('点路口右边时，气泡指向右边那一段，标题写道路等级', () => {
    const { session, controller } = setup();
    const preview = controller.tapDemolishTile(28, 10);
    const simSnap = session.getRenderSnapshot();
    const anchor = computeDemolishAnchorTile(controller.getSnapshot(), simSnap);
    expect(anchor.y).toBe(10);
    expect(anchor.x).toBeGreaterThan(22);
    expect(anchor.x).toBeLessThan(28);
    expect(resolveDemolishBubbleTitle(preview, simSnap)).toBe('两车道');
  });

  it('框住同一条路的左右两段时按段数写标题，不按路的条数', () => {
    const { session, controller } = setup();
    const preview = controller.selectDemolishRect({ x0: 12, y0: 10, x1: 28, y1: 10 });
    const sections = preview.roadSections ?? [];
    expect(sections.length).toBeGreaterThan(preview.roadSegmentIds.length);
    expect(resolveDemolishBubbleTitle(preview, session.getRenderSnapshot())).toBe(
      `已选 ${String(sections.length)} 段路`,
    );
  });

  it('什么都没选中时指向框选的中心', () => {
    const { session, controller } = setup();
    controller.selectDemolishRect({ x0: 100, y0: 100, x1: 110, y1: 104 });
    expect(
      computeDemolishAnchorTile(controller.getSnapshot(), session.getRenderSnapshot()),
    ).toEqual({ x: 105, y: 102 });
  });
});
