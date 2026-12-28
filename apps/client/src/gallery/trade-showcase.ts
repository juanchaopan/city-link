/** 地区结算与货运效果页 8 个场景（D15-river-port、D15-intl-port、D15-airport-upgrade、E2-neighbor、E2-sold、E10、E10-airport、F7）。 */

import type { RegionResultSummary, SyncFacilityObject } from '@city-link/protocol';
import {
  applyDeliveredRegionResult,
  type CitySimState,
  formatBorderPortKey,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import { type CityScreenState, computeXpForNextLevel } from '../game/start-flow';
import { FREIGHT_DEFAULT_FROZEN_PHASE } from '../render/freight-overlay';
import { tileToWorld } from '../render/map-camera';
import { createCityScreen } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import {
  addActiveRailLine,
  addFreightStation,
  addHighwayLine,
  buildNeighborEntries,
  createBorderShowcaseContext,
  makeBorderPairFixture,
  makeTestBorderPort,
  makeTestBorderSide,
  seedBorderDistrict,
} from './border-showcase-fixtures';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';
import { bakeOverviewChunks, refreshShowcaseSimSession } from './showcase-helpers';
import {
  addRoadLine,
  type BuildingSeedSpec,
  createZoneShowcaseTerrain,
  seedBuilding,
} from './zone-showcase';

export const TRADE_GALLERY_SCREENS = [
  'D15-river-port',
  'D15-intl-port',
  'D15-airport-upgrade',
  'E2-neighbor',
  'E2-sold',
  'E10',
  'E10-airport',
  'F7',
] as const;

export type TradeGalleryScreenId = (typeof TRADE_GALLERY_SCREENS)[number];

const TRADE_DEFAULT_MONEY = 68_420_000;
const NAV_RIVER_X0 = 60;
const NAV_RIVER_X1 = 64;

function setNavigableBit(bits: Uint8Array, tileIdx: number): void {
  bits[tileIdx >> 3] = (bits[tileIdx >> 3] ?? 0) | (1 << (tileIdx & 7));
}

/** 构造带通航河位图（及可选沿海海面）的确定性货运示范地形。 */
export function createTradeShowcaseTerrain(
  options: { readonly coastal?: boolean } = {},
): TerrainData {
  const base = createZoneShowcaseTerrain(false);
  const surface = new Uint8Array(base.surface);
  const navigableBits = new Uint8Array(base.navigableBits.length);
  const edgeBuildableBits = new Uint8Array(base.edgeBuildableBits.length);
  edgeBuildableBits.fill(0xff);

  for (let y = 0; y < SIM_MAP_SIZE; y += 1) {
    for (let x = NAV_RIVER_X0; x <= NAV_RIVER_X1; x += 1) {
      const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
      surface[idx] = TERRAIN_SURFACE.RIVER;
      setNavigableBit(navigableBits, idx);
    }
  }

  if (options.coastal) {
    for (let y = 32; y <= 68; y += 1) {
      for (let x = 34; x <= 48; x += 1) {
        surface[tileIndexOf(x, y, SIM_MAP_SIZE)] = TERRAIN_SURFACE.SEA;
      }
    }
  }

  return {
    header: {
      ...base.header,
      flags: {
        ...base.header.flags,
        coastal: Boolean(options.coastal),
        inland: !options.coastal,
      },
    },
    heights: base.heights,
    surface,
    navigableBits,
    edgeBuildableBits,
  };
}

function makeHubFacility(
  id: number,
  subtype: string,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly d: number },
): SyncFacilityObject {
  return {
    id,
    kind: 'transport_facility',
    subtype,
    level: 1,
    anchorX: rect.x,
    anchorY: rect.y,
    width: rect.w,
    depth: rect.d,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

function makeTradeCityState(
  terrain: TerrainData,
  opts: {
    readonly level: number;
    readonly money: number;
    readonly focusTile: { readonly x: number; readonly y: number };
    readonly zoom: number;
  },
): CityScreenState {
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const focus = tileToWorld(opts.focusTile.x, opts.focusTile.y, 0);
  return {
    ...base,
    city: {
      ...base.city,
      level: opts.level,
      xp: Math.floor(computeXpForNextLevel(opts.level) * 0.6),
      protectedUntil: 0,
    },
    terrain,
    money: opts.money,
    displayMoney: opts.money,
    logicalMoney: opts.money,
    protectionDaysLeft: 0,
    population: 8_450,
    satisfactionTier: 'good',
    xpForNextLevel: computeXpForNextLevel(opts.level),
    pendingMailCount: 3,
    clockNowMs: GALLERY_FIXED_TIME,
    initialCamera: { worldX: focus.x, worldY: focus.y, zoom: opts.zoom },
  };
}

function mountTradeContext(opts: {
  readonly metrics: UiLayoutMetrics;
  readonly terrain: TerrainData;
  readonly level: number;
  readonly money?: number;
  readonly focusTile: { readonly x: number; readonly y: number };
  readonly zoom: number;
  readonly seedCity: (state: CitySimState) => void;
}) {
  const money = opts.money ?? TRADE_DEFAULT_MONEY;
  const session = createCitySimSession({
    terrain: opts.terrain,
    climate: opts.terrain.header.climate,
    money,
    level: opts.level,
    xp: 0,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60_000,
    enableHourlyPipeline: false,
  });
  opts.seedCity(session.getState());
  refreshShowcaseSimSession(session, GALLERY_FIXED_TIME);
  const buildController = createBuildController({ session, nowMs: () => GALLERY_FIXED_TIME });
  const screen = createCityScreen(
    opts.metrics,
    makeTradeCityState(opts.terrain, {
      level: opts.level,
      money,
      focusTile: opts.focusTile,
      zoom: opts.zoom,
    }),
    {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController,
      frozenSim: true,
      now: () => GALLERY_FIXED_TIME,
    },
  );
  return { session, buildController, screen };
}

function seedWaterfrontDistrict(state: CitySimState): void {
  addRoadLine(state, { x0: 46, y0: 46, x1: 56, y1: 46 }, 'four_lane');
  addRoadLine(state, { x0: 56, y0: 40, x1: 56, y1: 58 }, 'two_lane');
  addRoadLine(state, { x0: 46, y0: 54, x1: 56, y1: 54 }, 'two_lane');
  seedBuilding(state, {
    id: 5001,
    type: 'industrial',
    category: 'consumerGood',
    variant: 2,
    x: 49,
    y: 48,
    w: 3,
    d: 2,
    density: 'medium',
    stars: 2,
    solidStars: 2,
    jobsByStars: [70, 60, 0, 0],
  });
  seedBuilding(state, {
    id: 5002,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 49,
    y: 51,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    residentsByEdu: [10, 30, 20, 6],
  });
}

function buildD15RiverPortScene(metrics: UiLayoutMetrics): Container {
  const terrain = createTradeShowcaseTerrain();
  const { screen, buildController } = mountTradeContext({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 59, y: 49 },
    zoom: 0.96,
    seedCity: seedWaterfrontDistrict,
  });
  buildController.selectTool('river_port');
  buildController.setFacilityHighlightViewport({ minX: 48, maxX: 68, minY: 38, maxY: 60 });
  buildController.setFacilityPlacementAnchor(57, 48);
  return screen.view;
}

function buildD15IntlPortScene(metrics: UiLayoutMetrics): Container {
  const terrain = createTradeShowcaseTerrain({ coastal: true });
  const { screen, buildController } = mountTradeContext({
    metrics,
    terrain,
    level: 10,
    money: 82_000_000,
    focusTile: { x: 33, y: 49 },
    zoom: 0.92,
    seedCity: (state) => {
      addRoadLine(state, { x0: 22, y0: 48, x1: 29, y1: 48 }, 'four_lane');
      addRoadLine(state, { x0: 29, y0: 40, x1: 29, y1: 58 }, 'two_lane');
      seedBuilding(state, {
        id: 5011,
        type: 'industrial',
        category: 'highTech',
        variant: 0,
        x: 24,
        y: 49,
        w: 3,
        d: 2,
        density: 'high',
        stars: 4,
        solidStars: 4,
        jobsByStars: [20, 40, 60, 80],
      });
    },
  });
  buildController.selectTool('international_port');
  buildController.setFacilityHighlightViewport({ minX: 22, maxX: 46, minY: 36, maxY: 62 });
  buildController.setFacilityPlacementAnchor(30, 47);
  return screen.view;
}

function buildD15AirportUpgradeScene(metrics: UiLayoutMetrics): Container {
  const terrain = createTradeShowcaseTerrain();
  const { screen, buildController } = mountTradeContext({
    metrics,
    terrain,
    level: 9,
    money: 52_000_000,
    focusTile: { x: 25, y: 50 },
    zoom: 0.72,
    seedCity: (state) => {
      addRoadLine(state, { x0: 14, y0: 45, x1: 38, y1: 45 }, 'four_lane');
      addRoadLine(state, { x0: 19, y0: 45, x1: 19, y1: 58 }, 'two_lane');
      upsertFacility(state, makeHubFacility(5021, 'domesticAirport', { x: 20, y: 46, w: 8, d: 6 }));
      seedBuilding(state, {
        id: 5022,
        type: 'residential',
        category: 'residential',
        variant: 1,
        x: 28,
        y: 48,
        w: 2,
        d: 2,
        density: 'medium',
        stars: 2,
        residentsByEdu: [12, 24, 18, 6],
      });
      seedBuilding(state, {
        id: 5023,
        type: 'commercial',
        category: 'retail',
        variant: 0,
        x: 24,
        y: 52,
        w: 2,
        d: 2,
        density: 'medium',
        stars: 2,
        jobsByStars: [28, 30, 0, 0],
      });
    },
  });
  buildController.selectTool('international_airport');
  buildController.setFacilityPlacementAnchor(20, 46);
  return screen.view;
}

function seedE2WorkDistrict(
  state: CitySimState,
  targetSpec: BuildingSeedSpec,
  options: { readonly withChannels?: boolean; readonly soldDestination?: string } = {},
): void {
  addRoadLine(state, { x0: 18, y0: 48, x1: 44, y1: 48 }, 'four_lane');
  addRoadLine(state, { x0: 18, y0: 56, x1: 44, y1: 56 }, 'two_lane');
  addRoadLine(state, { x0: 22, y0: 44, x1: 22, y1: 60 }, 'two_lane');
  addRoadLine(state, { x0: 30, y0: 44, x1: 30, y1: 60 }, 'two_lane');
  addRoadLine(state, { x0: 56, y0: 44, x1: 56, y1: 56 }, 'two_lane');
  addRoadLine(state, { x0: 44, y0: 48, x1: 56, y1: 48 }, 'two_lane');

  seedBuilding(state, {
    id: 5030,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 23,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    residentsByEdu: [16, 42, 34, 20],
  });
  seedBuilding(state, targetSpec);
  state.jobAssignments = [
    {
      residentialId: 5030,
      employerId: targetSpec.id,
      edu: 1,
      count: 112,
      transitRatioBps: 0,
      commuteMinutes: 14,
    },
  ];

  if (options.withChannels) {
    upsertFacility(state, makeHubFacility(5031, 'riverPort', { x: 57, y: 49, w: 3, d: 2 }));
    addFreightStation(state, { id: 5032, x: 35, y: 49, w: 4, d: 2 });
  }
  if (options.soldDestination) {
    const summary: RegionResultSummary = {
      regionId: 'r_qinchuan',
      gameDate: 12,
      saleRates: { 'consumerGood:2': 920 },
      tierSaleRates: {
        'consumerGood:2': { regionalMilli: 920, nationalMilli: 0, foreignMilli: 0 },
      },
      mainDestinations: { consumerGood: options.soldDestination },
      visitorsShort: 20,
      visitorsLong: 0,
      shoppers: 12,
    };
    state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, summary, 3);
  }
}

function buildE2VariantScene(metrics: UiLayoutMetrics, sold: boolean): Container {
  const terrain = createTradeShowcaseTerrain();
  const target: BuildingSeedSpec = {
    id: 5035,
    type: 'industrial',
    category: 'consumerGood',
    variant: 2,
    x: 31,
    y: 52,
    w: 3,
    d: 2,
    density: 'medium',
    stars: 2,
    solidStars: sold ? 2 : 1,
    jobsByStars: [70, 60, 0, 0],
  };
  const { screen } = mountTradeContext({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 32, y: 53 },
    zoom: 1.04,
    seedCity: (state) => {
      seedE2WorkDistrict(state, target, {
        withChannels: true,
        ...(sold ? { soldDestination: '云川地区' } : {}),
      });
    },
  });
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(31, 52, SIM_MAP_SIZE));
  return screen.view;
}

function buildE10RiverPortScene(metrics: UiLayoutMetrics): Container {
  const terrain = createTradeShowcaseTerrain();
  const { screen } = mountTradeContext({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 58, y: 49 },
    zoom: 0.96,
    seedCity: (state) => {
      seedWaterfrontDistrict(state);
      upsertFacility(state, makeHubFacility(5041, 'riverPort', { x: 57, y: 48, w: 3, d: 2 }));
      const summary: RegionResultSummary = {
        regionId: 'r_qinchuan',
        gameDate: 14,
        saleRates: { 'consumerGood:2': 650 },
        byPort: [
          {
            portKey: 'riverPort:5041',
            kind: 'riverPort',
            facilityId: 5041,
            outboundUnits: 120,
            inboundUnits: 45,
            transitUnits: 30,
            tollAmount: 9_500,
          },
        ],
        transitFlows: [
          {
            fromPortKey: 'waterway:river',
            toPortKey: 'riverPort:5041',
            mode: 'waterway',
            cargoUnits: 90,
            tollAmount: 9_500,
          },
        ],
        mainDestinations: { consumerGood: '北岭' },
        visitorsShort: 18,
        visitorsLong: 0,
        shoppers: 10,
      };
      state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, summary, 3);
    },
  });
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(58, 48, SIM_MAP_SIZE));
  return screen.view;
}

function buildE10AirportScene(metrics: UiLayoutMetrics): Container {
  const terrain = createTradeShowcaseTerrain();
  const { screen } = mountTradeContext({
    metrics,
    terrain,
    level: 9,
    money: 52_000_000,
    focusTile: { x: 25, y: 50 },
    zoom: 0.78,
    seedCity: (state) => {
      addRoadLine(state, { x0: 14, y0: 45, x1: 36, y1: 45 }, 'four_lane');
      addRoadLine(state, { x0: 19, y0: 45, x1: 19, y1: 56 }, 'two_lane');
      upsertFacility(
        state,
        makeHubFacility(5051, 'internationalAirport', { x: 20, y: 46, w: 10, d: 8 }),
      );
      seedBuilding(state, {
        id: 5052,
        type: 'industrial',
        category: 'highTech',
        variant: 0,
        x: 15,
        y: 54,
        w: 3,
        d: 2,
        density: 'high',
        stars: 4,
        solidStars: 4,
        jobsByStars: [20, 40, 60, 80],
      });
      const summary: RegionResultSummary = {
        regionId: 'r_qinchuan',
        gameDate: 15,
        saleRates: { 'highTech:4': 800 },
        byPort: [
          {
            portKey: 'internationalAirport:5051',
            kind: 'internationalAirport',
            facilityId: 5051,
            outboundUnits: 180,
            inboundUnits: 65,
            transitUnits: 40,
            tollAmount: 12_000,
          },
        ],
        mainDestinations: { highTech: '星海联邦' },
        visitorsShort: 30,
        visitorsLong: 120,
        shoppers: 24,
      };
      state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, summary, 3);
    },
  });
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 49, SIM_MAP_SIZE));
  return screen.view;
}

function buildF7BorderPairs() {
  return [
    makeBorderPairFixture('N', {
      gatewayId: 'gw_yunchuan',
      neighborRegionId: 'r_yunchuan',
      neighborRegionName: '云川地区',
      ports: {
        rail: makeTestBorderPort({
          cell: 28,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
      },
    }),
    makeBorderPairFixture('E', {
      ports: {
        highway: makeTestBorderPort({
          cell: 215,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
      },
    }),
    makeBorderPairFixture('W', {
      ports: {
        highway: makeTestBorderPort({
          cell: 64,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
      },
    }),
    makeBorderPairFixture('S', {
      ports: {
        rail: makeTestBorderPort({
          cell: 196,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
      },
    }),
  ];
}

const F7_HW_EAST = formatBorderPortKey('pair_E', 'highway');
const F7_HW_WEST = formatBorderPortKey('pair_W', 'highway');
const F7_RAIL_NORTH = formatBorderPortKey('pair_N', 'rail');
const F7_RAIL_SOUTH = formatBorderPortKey('pair_S', 'rail');

const F7_BY_PORT: NonNullable<RegionResultSummary['byPort']> = [
  {
    portKey: F7_HW_EAST,
    kind: 'highway',
    pairId: 'pair_E',
    outboundUnits: 210,
    inboundUnits: 60,
    transitUnits: 130,
    tollAmount: 29_000,
  },
  {
    portKey: F7_RAIL_NORTH,
    kind: 'rail',
    pairId: 'pair_N',
    outboundUnits: 160,
    inboundUnits: 40,
    transitUnits: 80,
    tollAmount: 14_000,
  },
  {
    portKey: 'riverPort:5101',
    kind: 'riverPort',
    facilityId: 5101,
    outboundUnits: 120,
    inboundUnits: 45,
    transitUnits: 30,
    tollAmount: 9_500,
  },
];

const F7_TRANSIT_FLOWS: NonNullable<RegionResultSummary['transitFlows']> = [
  {
    fromPortKey: F7_HW_WEST,
    toPortKey: F7_HW_EAST,
    mode: 'highway',
    cargoUnits: 130,
    tollAmount: 29_000,
  },
  {
    fromPortKey: F7_RAIL_SOUTH,
    toPortKey: F7_RAIL_NORTH,
    mode: 'rail',
    cargoUnits: 80,
    tollAmount: 14_000,
  },
  {
    fromPortKey: 'waterway:river',
    toPortKey: 'riverPort:5101',
    mode: 'waterway',
    cargoUnits: 65,
    tollAmount: 9_500,
  },
];

function buildF7RegionResult(): RegionResultSummary {
  return {
    regionId: 'r_qinchuan',
    gameDate: 16,
    saleRates: { 'consumerGood:2': 900, 'industrialGood:3': 850 },
    byPort: F7_BY_PORT,
    transitFlows: F7_TRANSIT_FLOWS,
    mainDestinations: { consumerGood: '北岭', industrialGood: '云川地区' },
    visitorsShort: 36,
    visitorsLong: 0,
    shoppers: 20,
  };
}

function seedF7City(state: CitySimState): void {
  seedBorderDistrict(state, { x: 96, y: 112 }, 5110);
  seedBuilding(state, {
    id: 5120,
    type: 'industrial',
    category: 'consumerGood',
    variant: 2,
    x: 102,
    y: 120,
    w: 3,
    d: 2,
    density: 'medium',
    stars: 3,
    solidStars: 3,
    jobsByStars: [60, 60, 40, 0],
  });
  addRoadLine(state, { x0: 56, y0: 152, x1: 118, y1: 152 }, 'four_lane');
  addHighwayLine(
    state,
    Array.from({ length: 16 }, (_, i) => [i * 17, Math.round(64 + (151 * i) / 15)] as const),
  );
  addActiveRailLine(
    state,
    5130,
    Array.from({ length: 16 }, (_, i) => [Math.round(28 + (168 * i) / 15), i * 17] as const),
  );
  upsertFacility(state, makeHubFacility(5101, 'riverPort', { x: 57, y: 152, w: 3, d: 2 }));
  addFreightStation(state, { id: 5102, x: 132, y: 118, w: 4, d: 2 });
  state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, buildF7RegionResult(), 3);
}

async function buildF7Scene(metrics: UiLayoutMetrics): Promise<Container> {
  const terrain = createTradeShowcaseTerrain();
  const neighbors = buildNeighborEntries(terrain);
  const { screen } = await createBorderShowcaseContext({
    metrics,
    terrain,
    level: 7,
    money: 12_800_000,
    pairs: buildF7BorderPairs(),
    neighbors,
    focusTile: { x: 128, y: 128 },
    zoom: 0.08,
    seedCity: seedF7City,
  });
  screen.openServiceDataView('freight', {
    freightSubMode: 'all',
    source: 'view-tray',
    freightAnimationPhase: FREIGHT_DEFAULT_FROZEN_PHASE,
  });
  bakeOverviewChunks(screen);
  return screen.view;
}

const SCENES: Readonly<
  Record<TradeGalleryScreenId, (metrics: UiLayoutMetrics) => Container | Promise<Container>>
> = {
  'D15-river-port': buildD15RiverPortScene,
  'D15-intl-port': buildD15IntlPortScene,
  'D15-airport-upgrade': buildD15AirportUpgradeScene,
  'E2-neighbor': (metrics) => buildE2VariantScene(metrics, false),
  'E2-sold': (metrics) => buildE2VariantScene(metrics, true),
  E10: buildE10RiverPortScene,
  'E10-airport': buildE10AirportScene,
  F7: buildF7Scene,
};

/** 构造地区结算与货运 8 个效果页场景。 */
export async function buildTradeGalleryShowcase(
  screenId: TradeGalleryScreenId,
  metrics: UiLayoutMetrics,
): Promise<Container> {
  const view = await SCENES[screenId](metrics);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
