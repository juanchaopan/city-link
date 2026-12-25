import {
  addRoadSegment,
  type CitySimState,
  rebuildRoadGridAndGraph,
  setIntersectionOverride,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createBuildController } from './build-controller';
import type { BuildController } from './build-types';
import { createCitySimSession } from './city-sim-bridge';
import { createForestTerrain } from './honest-player-test-kit';

const CENTER_TILE = tileIndexOf(40, 40);

/** 平地上一条东西向的路，正画着一条从北边来、画到第 `endY` 行的新路。 */
function drawRoadSouthTo(
  endY: number,
  prepare: (state: CitySimState) => void = () => undefined,
): BuildController {
  const session = createCitySimSession({
    terrain: createForestTerrain(),
    money: 10_000_000,
    level: 4,
  });
  const state = session.getState();
  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: Array.from({ length: 21 }, (_, i) => tileIndexOf(30 + i, 40)),
  });
  prepare(state);
  rebuildRoadGridAndGraph(state);
  const controller = createBuildController({ session, nowMs: () => 1_000 });
  controller.selectTool('two_lane');
  controller.beginStroke(40, 30);
  controller.updateStroke(40, endY);
  controller.endStroke();
  return controller;
}

function kindOfCenter(controller: BuildController): string | undefined {
  const preview = controller.getSnapshot().roadPreview;
  return preview?.intersections.find(({ tileIndex }) => tileIndex === CENTER_TILE)?.kind;
}

describe('在道路虚影上换路口类型', () => {
  it('放得下时在环岛和红绿灯之间来回换', () => {
    const controller = drawRoadSouthTo(50);
    for (const nextKind of ['roundabout', 'signal']) {
      expect(controller.togglePreviewIntersectionKind(CENTER_TILE)).toEqual({
        kind: 'changed',
        nextKind,
      });
      expect(kindOfCenter(controller)).toBe(nextKind);
    }
  });

  it('占地放不下环岛时点了不换，给出原因', () => {
    const controller = drawRoadSouthTo(50, (state) => {
      upsertFacility(state, {
        id: 900,
        kind: 'park',
        subtype: 'park',
        level: 1,
        anchorX: 42,
        anchorY: 42,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: 0,
        finishAt: 0,
      });
    });
    expect(controller.togglePreviewIntersectionKind(CENTER_TILE)).toEqual({
      kind: 'blocked',
      siteReason: 'HAS_PUBLIC_BUILDING',
    });
    expect(kindOfCenter(controller)).toBe('signal');
  });

  it('接到已有的环岛上时点了不换', () => {
    const controller = drawRoadSouthTo(40, (state) => {
      addRoadSegment(state, {
        grade: 'two_lane',
        elevated: false,
        tiles: Array.from({ length: 11 }, (_, i) => tileIndexOf(40, 40 + i)),
      });
      setIntersectionOverride(state, CENTER_TILE, 'roundabout');
    });
    expect(controller.togglePreviewIntersectionKind(CENTER_TILE)).toEqual({ kind: 'ignored' });
    expect(kindOfCenter(controller)).toBe('roundabout');
  });

  it('不在路口上的格子没有反应', () => {
    const controller = drawRoadSouthTo(50);
    expect(controller.togglePreviewIntersectionKind(tileIndexOf(40, 35))).toEqual({
      kind: 'ignored',
    });
  });
});
