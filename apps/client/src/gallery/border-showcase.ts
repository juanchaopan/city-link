/** 邻居和线头效果页 14 个场景（B5、D3b、D3c、D4b、D10、G1、G2、G2a、G2b、G2c、G2d、G3、G5、G6）。 */

import { applyDeliveredRegionResult, formatBorderPortKey } from '@city-link/sim';
import type { Container } from 'pixi.js';
import { createSubscribePromptOverlay } from '../ui/screens/subscribe-prompt';
import type { UiLayoutMetrics } from '../ui/screens/types';
import {
  addActiveRailLine,
  addFreightStation,
  addHighwayLine,
  BORDER_DAY_MS,
  BORDER_G1_PULSE_PHASE,
  BORDER_HOUR_MS,
  buildB5PendingMailViewModel,
  buildNeighborEntries,
  createBorderShowcaseContext,
  createBorderShowcaseTerrain,
  makeBorderPairFixture,
  makeTestBorderPort,
  makeTestBorderSide,
  seedBorderDistrict,
} from './border-showcase-fixtures';
import { GALLERY_FIXED_TIME } from './fixtures';
import {
  bakeOverviewChunks,
  createStaticMailController,
  pressButtonByLabel,
} from './showcase-helpers';
import { addRoadLine } from './zone-showcase';

export const BORDER_GALLERY_SCREENS = [
  'B5',
  'D3b',
  'D3c',
  'D4b',
  'D10',
  'G1',
  'G2',
  'G2a',
  'G2b',
  'G2c',
  'G2d',
  'G3',
  'G5',
  'G6',
] as const;

export type BorderGalleryScreenId = (typeof BORDER_GALLERY_SCREENS)[number];

async function buildB5Scene(metrics: UiLayoutMetrics): Promise<Container> {
  const mailController = createStaticMailController(buildB5PendingMailViewModel());
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [],
    focusTile: { x: 128, y: 128 },
    zoom: 0.9,
    mailController,
  });
  screen.openMailScreen('pending');
  const prompt = createSubscribePromptOverlay({
    metrics,
    onAllow: () => undefined,
    onCancel: () => undefined,
  });
  screen.view.addChild(prompt.view);
  return screen.view;
}

async function buildD3bScene(metrics: UiLayoutMetrics): Promise<Container> {
  const pairE = makeBorderPairFixture('E');
  const { screen, borderController } = await createBorderShowcaseContext({
    metrics,
    pairs: [pairE],
    checkEdgeResult: (edge, kind) => ({
      serverTime: GALLERY_FIXED_TIME,
      edge,
      kind,
      pairId: 'pair_E',
      allowed: true,
      allowedCellRanges: [
        { start: 100, end: 132 },
        { start: 146, end: 200 },
      ],
    }),
    focusTile: { x: 251, y: 132 },
    zoom: 0.85,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 234, y: 124 }, 4100);
      addRoadLine(state, { x0: 242, y0: 130, x1: 248, y1: 130 }, 'two_lane');
      addFreightStation(state, { id: 4180, x: 243, y: 128, w: 4, d: 2 });
      addActiveRailLine(state, 4181, [
        [243, 128],
        [244, 128],
        [245, 128],
        [246, 128],
      ]);
    },
  });
  await borderController.checkEdgeForStroke('E', 'rail');
  const buildCtrl = screen.buildHost?.buildController;
  if (!buildCtrl) throw new Error('D3b 缺少 buildController');
  buildCtrl.selectTool('rail_track');
  buildCtrl.beginStroke(246, 128);
  buildCtrl.updateStroke(255, 128);
  buildCtrl.endStroke();
  return screen.view;
}

async function buildD3cScene(metrics: UiLayoutMetrics): Promise<Container> {
  const terrain = createBorderShowcaseTerrain();
  const neighbors = buildNeighborEntries(terrain, { protectedEastDays: 2 });
  const pairE = makeBorderPairFixture('E', {
    neighborProtectedUntil: GALLERY_FIXED_TIME + 2 * BORDER_DAY_MS,
  });
  const { screen, borderController } = await createBorderShowcaseContext({
    metrics,
    terrain,
    pairs: [pairE],
    neighbors,
    checkEdgeResult: (edge, kind) => ({
      serverTime: GALLERY_FIXED_TIME,
      edge,
      kind,
      pairId: 'pair_E',
      allowed: false,
      blockReason: 'NEIGHBOR_PROTECTED',
      allowedCellRanges: [],
    }),
    focusTile: { x: 250, y: 129 },
    zoom: 0.72,
    seedCity: (state) => {
      // 主路网在西北方向；靠近东边的货运站位于孤立断路上，不连主片
      seedBorderDistrict(state, { x: 228, y: 118 }, 4200);
      addRoadLine(state, { x0: 244, y0: 132, x1: 249, y1: 132 }, 'two_lane');
      addFreightStation(state, { id: 4280, x: 245, y: 130, w: 4, d: 2 });
      addActiveRailLine(state, 4281, [
        [245, 130],
        [246, 130],
        [247, 130],
        [248, 130],
      ]);
    },
  });
  await borderController.checkEdgeForStroke('E', 'rail');
  const buildCtrl = screen.buildHost?.buildController;
  if (!buildCtrl) throw new Error('D3c 缺少 buildController');
  buildCtrl.selectTool('rail_track');
  buildCtrl.beginStroke(248, 130);
  buildCtrl.updateStroke(255, 130);
  buildCtrl.endStroke();
  return screen.view;
}

async function buildD4bScene(metrics: UiLayoutMetrics): Promise<Container> {
  const pairS = makeBorderPairFixture('S', {
    ports: {
      highway: makeTestBorderPort({
        cell: 128,
        ourSide: makeTestBorderSide({
          state: 'running',
          deadline: GALLERY_FIXED_TIME + 5 * BORDER_DAY_MS,
        }),
        neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
      }),
    },
  });
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [pairS],
    runningPort: { pairId: 'pair_S', kind: 'highway', side: 'a' },
    focusTile: { x: 128, y: 251 },
    zoom: 0.9,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 118, y: 240 }, 4300);
      addRoadLine(state, { x0: 122, y0: 246, x1: 132, y1: 246 }, 'two_lane');
    },
  });
  screen.openBorderPortById('pair_S', 'highway');
  pressButtonByLabel(screen.view, 'border-connect-button');
  const buildCtrl = screen.buildHost?.buildController;
  if (!buildCtrl) throw new Error('D4b 缺少 buildController');
  buildCtrl.beginStroke(128, 246);
  buildCtrl.updateStroke(128, 254);
  buildCtrl.endStroke();
  return screen.view;
}

async function buildD10Scene(metrics: UiLayoutMetrics): Promise<Container> {
  const pairE = makeBorderPairFixture('E', {
    ports: {
      highway: makeTestBorderPort({
        cell: 128,
        everConnected: true,
        ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
      }),
    },
  });
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [pairE],
    focusTile: { x: 252, y: 129 },
    zoom: 0.95,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 230, y: 120 }, 4400);
      addHighwayLine(state, [
        [244, 128],
        [245, 128],
        [246, 128],
        [247, 128],
        [248, 128],
        [249, 128],
        [250, 128],
        [251, 128],
        [252, 128],
        [253, 128],
        [254, 128],
        [255, 128],
      ]);
    },
  });
  const buildCtrl = screen.buildHost?.buildController;
  if (!buildCtrl) throw new Error('D10 缺少 buildController');
  buildCtrl.selectTool('demolish');
  buildCtrl.tapDemolishTile(252, 128);
  return screen.view;
}

function buildG1NorthAndEastPairs() {
  return [
    makeBorderPairFixture('N', {
      gatewayId: 'gw_yunchuan',
      neighborRegionId: 'r_yunchuan',
      neighborRegionName: '云川地区',
      ports: {
        rail: makeTestBorderPort({
          cell: 20,
          ourSide: makeTestBorderSide({
            state: 'running',
            deadline: GALLERY_FIXED_TIME + 5 * BORDER_DAY_MS,
          }),
          neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
        highway: makeTestBorderPort({
          cell: 104,
          ourSide: makeTestBorderSide({
            state: 'frozen',
            since: GALLERY_FIXED_TIME - 270_000,
            connectConstruction: 901,
            connectFinish: GALLERY_FIXED_TIME + 330_000,
            freezeUntil: GALLERY_FIXED_TIME + 3_930_000,
            remaining: 5 * BORDER_DAY_MS,
          }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
      },
    }),
    makeBorderPairFixture('E', {
      neighborProtectedUntil: GALLERY_FIXED_TIME + 2 * BORDER_DAY_MS,
      ports: {
        highway: makeTestBorderPort({
          cell: 184,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
        rail: makeTestBorderPort({
          cell: 224,
          ourSide: makeTestBorderSide({ head: 'rail', matched: false, state: 'none' }),
          neighborSide: makeTestBorderSide({
            state: 'running',
            deadline: GALLERY_FIXED_TIME + 4 * BORDER_DAY_MS,
          }),
        }),
      },
    }),
  ];
}

function buildG1SouthAndWestPairs() {
  return [
    makeBorderPairFixture('S', {
      ports: {
        highway: makeTestBorderPort({
          cell: 176,
          ourSide: makeTestBorderSide({
            state: 'running',
            deadline: GALLERY_FIXED_TIME + 9 * BORDER_HOUR_MS,
          }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
        rail: makeTestBorderPort({
          cell: 224,
          ourSide: makeTestBorderSide({ state: 'queued', waitingReason: 'queued' }),
          neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
      },
    }),
    makeBorderPairFixture('W', {
      neighborCityId: null,
      neighborName: null,
      neighborAvatarId: null,
      ports: {
        rail: makeTestBorderPort({
          cell: 44,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'rail', matched: false, state: 'none' }),
          neighborSide: makeTestBorderSide(),
        }),
        highway: makeTestBorderPort({
          cell: 88,
          everConnected: false,
          ourSide: makeTestBorderSide({ head: 'highway', matched: false, state: 'none' }),
          neighborSide: makeTestBorderSide(),
        }),
      },
    }),
  ];
}

async function buildG1Scene(metrics: UiLayoutMetrics): Promise<Container> {
  const terrain = createBorderShowcaseTerrain();
  const neighbors = buildNeighborEntries(terrain, { emptyWest: true, protectedEastDays: 2 });
  const pairs = [...buildG1NorthAndEastPairs(), ...buildG1SouthAndWestPairs()];
  const { screen } = await createBorderShowcaseContext({
    metrics,
    terrain,
    pairs,
    runningPort: { pairId: 'pair_N', kind: 'rail', side: 'a' },
    neighbors,
    focusTile: { x: 128, y: 128 },
    zoom: 0.08,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 118, y: 118 }, 4500);
      seedBorderDistrict(state, { x: 96, y: 104 }, 4520);
      seedBorderDistrict(state, { x: 138, y: 132 }, 4540);
    },
  });
  screen.setBorderFrozenTime(GALLERY_FIXED_TIME, BORDER_G1_PULSE_PHASE);
  bakeOverviewChunks(screen);
  return screen.view;
}

function buildG2OurSide(variant: 'G2' | 'G2a' | 'G2b' | 'G2c') {
  if (variant === 'G2a') {
    return makeTestBorderSide({ state: 'queued', waitingReason: 'queued' });
  }
  if (variant === 'G2b') {
    return makeTestBorderSide({
      state: 'frozen',
      since: GALLERY_FIXED_TIME - (4 * 60_000 + 30_000),
      connectConstruction: 4680,
      connectFinish: GALLERY_FIXED_TIME + 5 * 60_000 + 30_000,
      freezeUntil: GALLERY_FIXED_TIME + 65 * 60_000 + 30_000,
      remaining: 5 * BORDER_DAY_MS,
    });
  }
  return makeTestBorderSide({
    state: 'running',
    deadline: GALLERY_FIXED_TIME + 5 * BORDER_DAY_MS,
  });
}

async function buildG2VariantScene(
  metrics: UiLayoutMetrics,
  variant: 'G2' | 'G2a' | 'G2b' | 'G2c',
): Promise<Container> {
  const isWest = variant === 'G2a';
  const edge = isWest ? 'W' : 'N';
  const pair = makeBorderPairFixture(edge, {
    ports: {
      rail: makeTestBorderPort({
        cell: 128,
        ourSide: buildG2OurSide(variant),
        neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
      }),
    },
  });
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [pair],
    runningPort: variant === 'G2a' ? null : { pairId: `pair_${edge}`, kind: 'rail', side: 'a' },
    isOnline: variant !== 'G2c',
    focusTile: isWest ? { x: 8, y: 128 } : { x: 128, y: 8 },
    zoom: 0.78,
    seedCity: (state) => {
      if (isWest) {
        seedBorderDistrict(state, { x: 6, y: 122 }, 4600);
        return;
      }
      seedBorderDistrict(state, { x: 120, y: 6 }, 4600);
      if (variant === 'G2b') {
        addFreightStation(state, {
          id: 4680,
          x: 126,
          y: 0,
          w: 4,
          d: 2,
          status: 'constructing',
          startedAt: GALLERY_FIXED_TIME - 4 * 60_000 - 30_000,
          finishAt: GALLERY_FIXED_TIME + 5 * 60_000 + 30_000,
        });
      }
    },
  });
  screen.openBorderPortById(`pair_${edge}`, 'rail');
  return screen.view;
}

async function buildG2dOrG3Scene(
  metrics: UiLayoutMetrics,
  disconnected: boolean,
): Promise<Container> {
  const pairN = makeBorderPairFixture('N', {
    ports: {
      rail: makeTestBorderPort({
        cell: 128,
        ourSide: makeTestBorderSide({
          state: 'running',
          deadline: GALLERY_FIXED_TIME + 5 * BORDER_DAY_MS,
        }),
        neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
      }),
    },
  });
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [pairN],
    runningPort: { pairId: 'pair_N', kind: 'rail', side: 'a' },
    focusTile: disconnected ? { x: 124, y: 8 } : { x: 128, y: 6 },
    zoom: disconnected ? 0.65 : 0.9,
    seedCity: (state) => {
      if (disconnected) {
        // 主路网在西南方向，离北边 (128, 0) 较远，货运站放在边界线头旁不连主片
        seedBorderDistrict(state, { x: 112, y: 10 }, 4700);
      } else {
        seedBorderDistrict(state, { x: 120, y: 4 }, 4700);
        addRoadLine(state, { x0: 122, y0: 2, x1: 134, y1: 2 }, 'two_lane');
        addRoadLine(state, { x0: 124, y0: 2, x1: 124, y1: 4 }, 'two_lane');
      }
    },
  });
  screen.openBorderPortById('pair_N', 'rail');
  pressButtonByLabel(screen.view, 'border-connect-button');
  const buildCtrl = screen.buildHost?.buildController;
  if (!buildCtrl) throw new Error('G2d/G3 缺少 buildController');
  buildCtrl.setRailStationAnchor(126, 0);
  return screen.view;
}

const G5_DELIVERED_RESULT = {
  regionId: 'r_qinchuan',
  gameDate: 12,
  saleRates: { 'consumerGood:2': 880 },
  byPort: [
    {
      portKey: formatBorderPortKey('pair_E', 'highway'),
      kind: 'highway' as const,
      pairId: 'pair_E',
      outboundUnits: 120,
      inboundUnits: 80,
      transitUnits: 140,
      tollAmount: 29_000,
    },
  ],
  mainDestinations: { consumerGood: '北岭' },
  visitorsShort: 24,
  visitorsLong: 0,
  shoppers: 14,
};

async function buildG5Scene(metrics: UiLayoutMetrics): Promise<Container> {
  const pairE = makeBorderPairFixture('E', {
    ports: {
      highway: makeTestBorderPort({
        cell: 128,
        everConnected: true,
        ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        dailyFreight: 340,
        dailyToll: 29_000,
      }),
    },
  });
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [pairE],
    focusTile: { x: 252, y: 129 },
    zoom: 0.9,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 230, y: 122 }, 4800);
      addHighwayLine(
        state,
        Array.from({ length: 12 }, (_, i) => [244 + i, 128] as const),
      );
      state.tradeDelivered = applyDeliveredRegionResult(
        state.tradeDelivered,
        G5_DELIVERED_RESULT,
        3,
      );
    },
  });
  screen.openBorderPortById('pair_E', 'highway');
  return screen.view;
}

async function buildG6Scene(metrics: UiLayoutMetrics): Promise<Container> {
  const pairE = makeBorderPairFixture('E', {
    ports: {
      rail: makeTestBorderPort({
        cell: 128,
        ourSide: makeTestBorderSide({ head: 'rail', matched: false, state: 'none' }),
        neighborSide: makeTestBorderSide({
          state: 'running',
          deadline: GALLERY_FIXED_TIME + 4 * BORDER_DAY_MS,
        }),
      }),
    },
  });
  const { screen } = await createBorderShowcaseContext({
    metrics,
    pairs: [pairE],
    focusTile: { x: 250, y: 129 },
    zoom: 0.85,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 230, y: 122 }, 4900);
      addRoadLine(state, { x0: 240, y0: 130, x1: 246, y1: 130 }, 'two_lane');
      addFreightStation(state, { id: 4980, x: 242, y: 128, w: 4, d: 2 });
      addActiveRailLine(state, 4981, [
        [246, 128],
        [247, 128],
        [248, 128],
        [249, 128],
        [250, 128],
        [251, 128],
        [252, 128],
        [253, 128],
        [254, 128],
        [255, 128],
      ]);
    },
  });
  screen.openBorderPortById('pair_E', 'rail');
  return screen.view;
}

const SCENES: Readonly<
  Record<BorderGalleryScreenId, (metrics: UiLayoutMetrics) => Promise<Container>>
> = {
  B5: buildB5Scene,
  D3b: buildD3bScene,
  D3c: buildD3cScene,
  D4b: buildD4bScene,
  D10: buildD10Scene,
  G1: buildG1Scene,
  G2: (metrics) => buildG2VariantScene(metrics, 'G2'),
  G2a: (metrics) => buildG2VariantScene(metrics, 'G2a'),
  G2b: (metrics) => buildG2VariantScene(metrics, 'G2b'),
  G2c: (metrics) => buildG2VariantScene(metrics, 'G2c'),
  G2d: (metrics) => buildG2dOrG3Scene(metrics, true),
  G3: (metrics) => buildG2dOrG3Scene(metrics, false),
  G5: buildG5Scene,
  G6: buildG6Scene,
};

/** 构造邻居和线头 14 个效果页场景。 */
export async function buildBorderGalleryShowcase(
  screenId: BorderGalleryScreenId,
  metrics: UiLayoutMetrics,
): Promise<Container> {
  const view = await SCENES[screenId](metrics);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
