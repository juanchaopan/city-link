import type { SyncConstruction } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { commitRailPlan } from './rail-actions';
import { previewRailPlan } from './rail-planner';
import { cancelConstruction, computeRefundableCost } from './road-actions';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { CitySaveData } from './save-codec';
import { createCitySimState, SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { TERRAIN_SURFACE } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

const RAIL_TILE_COST = 22_000;
const NOW = 1_000_000;
const TERRAIN: SimTerrainView = {
  size: SIM_MAP_SIZE,
  heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)).fill(1),
  surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE).fill(TERRAIN_SURFACE.LAND),
};
const CROSSING_LINES = [
  [
    { x: 20, y: 30 },
    { x: 40, y: 30 },
  ],
  [
    { x: 30, y: 20 },
    { x: 30, y: 40 },
  ],
];

/** 两条互相交叉的铁轨都在建的城市，和先修的一条的工程。 */
function createBusyCity(): { readonly state: CitySimState; readonly work: SyncConstruction } {
  const state = createCitySimState({ level: 8, money: 50_000_000 });
  for (const waypoints of CROSSING_LINES) {
    const plan = previewRailPlan(state, TERRAIN, { waypoints });
    const result = commitRailPlan(state, TERRAIN, plan, NOW);
    if (!result.ok) throw new Error(result.errorCode);
  }
  const [work] = state.constructions.values();
  if (!work) throw new Error('没有开工');
  return { state, work };
}

function reload(save: CitySaveData): CitySimState {
  return loadCitySaveIntoState(decodeCitySave(encodeCitySave(save).bytes));
}

describe('存档里在建工程的账', () => {
  it('存取以后，取消能退的钱不变', () => {
    const { state, work } = createBusyCity();
    const refundable = computeRefundableCost(state, work);
    expect(refundable).toBe(work.paid - RAIL_TILE_COST);

    const restored = reload(exportCitySave(state));
    expect(restored.workLedgers).toEqual(state.workLedgers);
    const result = cancelConstruction(restored, work.id, NOW + 1_000);
    expect(result.ok && result.refunded).toBe(refundable);
  });

  it('存档里没有账时按平地造价估算', () => {
    const { state, work } = createBusyCity();
    const { workLedgers, ...withoutLedgers } = exportCitySave(state);
    expect(workLedgers).toHaveLength(2);

    const restored = reload(withoutLedgers);
    expect(restored.workLedgers.size).toBe(0);
    expect(computeRefundableCost(restored, work)).toBe(work.paid - RAIL_TILE_COST);
  });

  it('没有在建工程时不写账', () => {
    const save = exportCitySave(createCitySimState({ level: 8 }));
    expect(save).not.toHaveProperty('workLedgers');
    expect(decodeCitySave(encodeCitySave(save).bytes)).not.toHaveProperty('workLedgers');
  });
});
