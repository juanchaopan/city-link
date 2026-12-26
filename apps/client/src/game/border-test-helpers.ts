import type { BorderPairView, BorderPortSideView, BorderPortView } from '@city-link/protocol';
import { SIM_MAP_SIZE } from '@city-link/sim';
import { packNavigableBits, type TerrainData } from '@city-link/terrain/codec';
import { type CitySimSession, createCitySimSession } from './city-sim-bridge';
import type { StartFlowStorage } from './start-flow-types';

export const TEST_BORDER_BASE_TIME = 1_700_000_000_000;

export function makeFlatTestTerrain(): TerrainData {
  const size = SIM_MAP_SIZE;
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 101,
      salt: 0,
      terrainScore: 900,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: new Uint8Array((size + 1) * (size + 1)),
    surface: new Uint8Array(size * size),
    navigableBits: packNavigableBits(new Uint8Array(size * size)),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

export function makeBorderTestSession(
  options: { level?: number; money?: number } = {},
): CitySimSession {
  return createCitySimSession({
    terrain: makeFlatTestTerrain(),
    level: options.level ?? 3,
    money: options.money ?? 5_000_000,
    enableHourlyPipeline: false,
  });
}

export function makeMemoryTestStorage(): StartFlowStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

export function makeTestBorderSide(
  overrides: Partial<BorderPortSideView> = {},
): BorderPortSideView {
  return {
    head: 'none',
    headSince: null,
    matched: false,
    since: null,
    lastMatchedAt: null,
    state: 'none',
    waitingReason: null,
    deadline: null,
    freezeUntil: null,
    remaining: null,
    connectConstruction: null,
    connectFinish: null,
    cancelledConstruction: null,
    cooldownUntil: null,
    ...overrides,
  };
}

export function makeTestBorderPort(overrides: Partial<BorderPortView> = {}): BorderPortView {
  return {
    cell: 100,
    everConnected: false,
    ourSide: makeTestBorderSide(),
    neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
    dailyFreight: 0,
    dailyToll: 0,
    ...overrides,
  };
}

export function makeTestBorderPair(overrides: Partial<BorderPairView> = {}): BorderPairView {
  return {
    pairId: 'c_1_1_1_c_1_1_2',
    edge: 'N',
    ourSide: 'a',
    neighborSlotId: 'c_1_1_2',
    neighborCityId: 'p2_1',
    neighborName: '北岭城',
    neighborAvatarId: 4,
    neighborProtectedUntil: TEST_BORDER_BASE_TIME - 1_000,
    gatewayId: null,
    neighborRegionId: null,
    neighborRegionName: null,
    version: 1,
    ports: {
      highway: makeTestBorderPort(),
    },
    ...overrides,
  };
}
