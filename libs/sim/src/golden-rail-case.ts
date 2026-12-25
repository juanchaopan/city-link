/**
 * 金标准套件的铁路用例：坡、桥、道口、跨线桥、车站、切段拆除、连通分片和存档往返。
 */

import { commitRailPlan, commitRailStation } from './rail-actions';
import { getRailNetwork } from './rail-network';
import { previewRailPlan } from './rail-planner';
import type { RailPlanPreview } from './rail-planner';
import { previewRailStation } from './rail-station-planner';
import { commitDemolish } from './road-actions';
import { previewDemolish } from './road-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { SimScheduler } from './scheduler';
import { addRoadSegment, createCitySimState, listRailSegments } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function addCrossingRoad(state: CitySimState, grade: 'two_lane' | 'highway', x: number): void {
  addRoadSegment(state, {
    grade,
    elevated: false,
    tiles: Array.from({ length: 11 }, (_, i) => tileIndexOf(x, 55 + i)),
    status: 'active',
  });
}

function buildRail(
  state: CitySimState,
  terrain: SimTerrainView,
  waypoints: readonly { x: number; y: number }[],
): RailPlanPreview {
  const preview = previewRailPlan(state, terrain, { waypoints });
  commitRailPlan(state, terrain, preview, 1_000);
  return preview;
}

function summarizeRailPlan(preview: RailPlanPreview): Record<string, unknown> {
  return {
    errorCodes: preview.errorCodes,
    tiles: preview.tiles.map((tile) => [tile.tileIndex, tile.terrainKind, tile.tileCost]),
    levelCrossingTiles: preview.levelCrossingTiles,
    junctionTiles: preview.junctionTiles,
    durationSec: preview.durationSec,
  };
}

/** 在独立的城市里跑一遍铁路流程，返回参与哈希的结果。 */
export function runGoldenRailScenario(
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): Record<string, unknown> {
  const state = createCitySimState({ level: 7, money: 50_000_000 });
  addCrossingRoad(state, 'two_lane', 54);
  addCrossingRoad(state, 'highway', 70);

  const plans = [
    [
      { x: 50, y: 60 },
      { x: 80, y: 60 },
    ],
    [
      { x: 76, y: 60 },
      { x: 76, y: 70 },
    ],
    [
      { x: 36, y: 18 },
      { x: 50, y: 18 },
    ],
  ].map((waypoints) => summarizeRailPlan(buildRail(state, terrain, waypoints)));
  scheduler.tick(state, 1_000_000);

  const station = previewRailStation(state, terrain, {
    kind: 'rail_freight_station',
    anchorX: 55,
    anchorY: 60,
  });
  const stationResult = commitRailStation(state, terrain, station, 1_000_000);
  const demolish = previewDemolish(state, { railTiles: [tileIndexOf(78, 60)] });
  const demolishResult = commitDemolish(state, demolish, 1_100_000);
  scheduler.tick(state, 2_000_000);

  const encoded = encodeCitySave(exportCitySave(state));
  const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes));
  return {
    plans,
    stationCost: station.totalCost,
    stationTrack: station.trackTiles,
    commitsOk: [stationResult.ok, demolishResult.ok],
    railSections: demolish.railSections,
    components: getRailNetwork(state).components,
    rails: listRailSegments(state),
    reloadedRails: listRailSegments(reloaded),
    reloadedComponents: getRailNetwork(reloaded).components,
    saveHash: encoded.saveHash,
    money: state.money,
  };
}
