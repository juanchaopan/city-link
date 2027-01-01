/** 新手引导与首次“去接上” 8 个效果页场景（A3 / 跳过确认 / A3c / A3b / 结束河船 0.0-0.5-1.0 / 首次接线头）。 */

import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  type CitySimState,
  encodeZoneType,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import {
  createOnboardingController,
  findRecommendedRoadSegment,
  type OnboardingController,
  TUTORIAL_STEP,
} from '../game/onboarding-controller';
import { type CityScreenState, computeXpForNextLevel } from '../game/start-flow';
import { tileToWorld } from '../render/map-camera';
import { type CityScreenView, createCityScreen } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import {
  BORDER_DAY_MS,
  createBorderShowcaseContext,
  makeBorderPairFixture,
  makeTestBorderPort,
  makeTestBorderSide,
  seedBorderDistrict,
} from './border-showcase-fixtures';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';
import { refreshShowcaseSimSession } from './showcase-helpers';
import { createZoneShowcaseTerrain, seedBuilding } from './zone-showcase';

export const ONBOARDING_GALLERY_SCREENS = [
  'onboarding-a3-step1',
  'onboarding-a3-skip-confirm',
  'onboarding-a3c-road-guide',
  'onboarding-a3b-step5',
  'onboarding-outro-k0',
  'onboarding-outro-k5',
  'onboarding-outro-k10',
  'onboarding-first-connect',
] as const;

export type OnboardingGalleryScreenId = (typeof ONBOARDING_GALLERY_SCREENS)[number];

/** 构造带通航河位图的确定性示范地形，供推荐路线、沿河水厂与河船航行使用。 */
export function createOnboardingShowcaseTerrain(): TerrainData {
  const terrain = createZoneShowcaseTerrain(false);
  const navigableBits = new Uint8Array(terrain.navigableBits.length);
  for (let idx = 0; idx < terrain.surface.length; idx += 1) {
    if (((terrain.surface[idx] ?? 0) & TERRAIN_SURFACE.WATER_MASK) === TERRAIN_SURFACE.RIVER) {
      navigableBits[idx >> 3] = (navigableBits[idx >> 3] ?? 0) | (1 << (idx & 7));
    }
  }
  return { ...terrain, navigableBits };
}

interface OnboardingShowcaseSeed {
  readonly tutorialStep: number;
  readonly level?: number;
  readonly xp?: number;
  readonly hasNewBuildCards?: boolean;
  readonly seedStarterCity?: boolean;
  readonly withTaxLedger?: boolean;
}

function seedStarterRoadsAndUtilities(
  state: CitySimState,
  roadOrigin: { x: number; y: number },
): void {
  const tiles: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    tiles.push(tileIndexOf(roadOrigin.x + i, roadOrigin.y, SIM_MAP_SIZE));
  }
  addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles, status: 'active' });
  upsertFacility(state, {
    id: 501,
    kind: 'utility_plant',
    subtype: 'waterPlant',
    level: 1,
    anchorX: roadOrigin.x,
    anchorY: roadOrigin.y + 1,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
  upsertFacility(state, {
    id: 502,
    kind: 'utility_plant',
    subtype: 'thermalPowerPlant',
    level: 1,
    anchorX: roadOrigin.x + 3,
    anchorY: roadOrigin.y + 1,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

function seedStarterNeighborhood(state: CitySimState, roadOrigin: { x: number; y: number }): void {
  seedStarterRoadsAndUtilities(state, roadOrigin);
  const resCode = encodeZoneType('residential');
  const indCode = encodeZoneType('industrial');
  for (let dx = 0; dx < 4; dx += 1) {
    for (let dy = 1; dy <= 2; dy += 1) {
      state.zoneGrid[tileIndexOf(roadOrigin.x + dx, roadOrigin.y - dy, SIM_MAP_SIZE)] = resCode;
      state.zoneGrid[tileIndexOf(roadOrigin.x + 5 + dx, roadOrigin.y - dy, SIM_MAP_SIZE)] = indCode;
    }
  }
  seedBuilding(state, {
    id: 601,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: roadOrigin.x,
    y: roadOrigin.y - 2,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    residentsByEdu: [32, 16, 0, 0],
  });
  seedBuilding(state, {
    id: 602,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: roadOrigin.x + 2,
    y: roadOrigin.y - 2,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    residentsByEdu: [24, 8, 0, 0],
  });
  seedBuilding(state, {
    id: 603,
    type: 'industrial',
    category: 'consumerGood',
    variant: 0,
    x: roadOrigin.x + 5,
    y: roadOrigin.y - 2,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    jobsByStars: [36, 0, 0, 0],
  });
}

function buildOnboardingCityState(
  terrain: TerrainData,
  opts: {
    readonly level: number;
    readonly xp: number;
    readonly canLevelUp: boolean;
    readonly hasNewBuildCards: boolean;
    readonly population: number;
    readonly money: number;
    readonly focusTile: { readonly x: number; readonly y: number };
    readonly zoom: number;
  },
): CityScreenState {
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const world = tileToWorld(opts.focusTile.x, opts.focusTile.y, 0);
  return {
    ...base,
    city: {
      ...base.city,
      level: opts.level,
      xp: opts.xp,
      xpTotal: opts.xp,
      protectedUntil: GALLERY_FIXED_TIME + 3 * BORDER_DAY_MS,
    },
    terrain,
    money: opts.money,
    displayMoney: opts.money,
    logicalMoney: opts.money,
    offline: false,
    connectionStatus: 'online',
    protectionDaysLeft: 3,
    population: opts.population,
    satisfactionTier: opts.population > 0 ? 'good' : 'normal',
    xpForNextLevel: computeXpForNextLevel(opts.level),
    canLevelUp: opts.canLevelUp,
    badgeGlowFrozenPhase: opts.canLevelUp ? 0.5 : undefined,
    pendingMailCount: 0,
    hasNewBuildCards: opts.hasNewBuildCards,
    clockNowMs: GALLERY_FIXED_TIME,
    initialCamera: { worldX: world.x, worldY: world.y, zoom: opts.zoom },
  };
}

function seedOnboardingShowcaseSession(
  terrain: TerrainData,
  seed: OnboardingShowcaseSeed,
): {
  readonly session: ReturnType<typeof createCitySimSession>;
  readonly focusTile: { readonly x: number; readonly y: number };
} {
  const xp = seed.xp ?? 0;
  const session = createCitySimSession({
    terrain,
    climate: 'temperate',
    money: seed.seedStarterCity ? 2_820_000 : 3_500_000,
    level: 1,
    xp,
    xpTotal: xp,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60_000,
    enableHourlyPipeline: false,
  });
  const state = session.getState();
  state.tutorialStep = seed.tutorialStep;

  const recRoad = findRecommendedRoadSegment(terrain);
  const focusTile = recRoad
    ? {
        x: Math.round((recRoad.start.x + recRoad.end.x) / 2),
        y: Math.round((recRoad.start.y + recRoad.end.y) / 2),
      }
    : { x: 128, y: 128 };

  if (seed.seedStarterCity) {
    seedStarterNeighborhood(state, recRoad?.start ?? { x: 120, y: 120 });
  }
  if (seed.withTaxLedger) {
    state.recentHourlyLedger.push({
      gameHour: 1,
      residentialTax: 1_200,
      commercialTax: 0,
      industrialTax: 800,
      agriculturalTax: 0,
      toll: 0,
      roads: 100,
      rail: 0,
      transit: 0,
      utilities: 300,
      publicServices: 0,
      wasteAndPark: 0,
      rewardBuildings: 0,
      endMoney: state.money,
    });
  }
  if (seed.seedStarterCity) refreshShowcaseSimSession(session, GALLERY_FIXED_TIME);
  state.tutorialStep = seed.tutorialStep;
  return { session, focusTile };
}

function createOnboardingSceneContext(
  metrics: UiLayoutMetrics,
  seed: OnboardingShowcaseSeed,
): {
  readonly screen: CityScreenView;
  readonly onboardingController: OnboardingController;
  readonly session: ReturnType<typeof createCitySimSession>;
} {
  const terrain = createOnboardingShowcaseTerrain();
  const level = seed.level ?? 1;
  const xp = seed.xp ?? 0;
  const { session, focusTile } = seedOnboardingShowcaseSession(terrain, seed);
  const onboardingController = createOnboardingController({
    terrain,
    getState: () => session.getState(),
    getConfig: () => session.getConfig(),
    getClimate: () => session.getClimate(),
    initialTutorialEnabled: true,
    initialIsOnline: true,
  });
  if (level > 1) {
    session.syncMeta({ level });
    session.getState().seenNewTags.delete('river_port');
  }

  const canLevelUp = level === 1 && xp >= BALANCE_CONFIG_V1.experience.levelThresholds[1];
  const screen = createCityScreen(
    metrics,
    buildOnboardingCityState(terrain, {
      level,
      xp,
      canLevelUp,
      hasNewBuildCards: Boolean(seed.hasNewBuildCards),
      population: seed.seedStarterCity ? 80 : 0,
      money: session.getState().money,
      focusTile,
      zoom: 0.9,
    }),
    {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: createBuildController({ session, nowMs: () => GALLERY_FIXED_TIME }),
      onboardingController,
      frozenSim: true,
      now: () => GALLERY_FIXED_TIME,
    },
  );
  screen.setOnboardingPointerPhase(0.5);
  return { screen, onboardingController, session };
}

function buildA3Step1Scene(metrics: UiLayoutMetrics, openSkipConfirm: boolean): Container {
  const { screen, onboardingController } = createOnboardingSceneContext(metrics, {
    tutorialStep: TUTORIAL_STEP.ROAD,
  });
  if (openSkipConfirm) onboardingController.requestSkip();
  screen.setOnboardingPointerPhase(0.5);
  return screen.view;
}

function buildA3cRoadGuideScene(metrics: UiLayoutMetrics): Container {
  const { screen } = createOnboardingSceneContext(metrics, {
    tutorialStep: TUTORIAL_STEP.ROAD,
  });
  screen.buildHost?.buildController.selectTool('two_lane');
  screen.setOnboardingPointerPhase(0.5);
  return screen.view;
}

function buildA3bStep5Scene(metrics: UiLayoutMetrics): Container {
  const { screen } = createOnboardingSceneContext(metrics, {
    tutorialStep: TUTORIAL_STEP.LEVEL_UP_2,
    xp: 120,
    seedStarterCity: true,
    withTaxLedger: true,
  });
  screen.setBadgeGlowProgress(0.5);
  screen.setOnboardingPointerPhase(0.5);
  return screen.view;
}

function buildOutroKeyframeScene(metrics: UiLayoutMetrics, progress01: number): Container {
  const { screen, onboardingController } = createOnboardingSceneContext(metrics, {
    tutorialStep: TUTORIAL_STEP.LEVEL_UP_2,
    level: 2,
    xp: 120,
    hasNewBuildCards: true,
    seedStarterCity: true,
    withTaxLedger: true,
  });
  screen.setOnboardingOutroPaused(true);
  onboardingController.onLevelUpRitualClosed(false);
  screen.setOnboardingOutroProgress(progress01);
  return screen.view;
}

async function buildFirstConnectScene(metrics: UiLayoutMetrics): Promise<Container> {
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
    focusTile: { x: 128, y: 8 },
    zoom: 0.8,
    showFirstConnectGuide: true,
    seedCity: (state) => {
      seedBorderDistrict(state, { x: 120, y: 6 }, 5100);
    },
  });
  screen.openBorderPortById('pair_N', 'rail');
  screen.setOnboardingPointerPhase(0.5);
  return screen.view;
}

/** 构造新手引导与首次“去接上” 8 个效果页场景。 */
export async function buildOnboardingGalleryShowcase(
  screenId: OnboardingGalleryScreenId,
  metrics: UiLayoutMetrics,
): Promise<Container> {
  let view: Container;
  switch (screenId) {
    case 'onboarding-a3-step1':
      view = buildA3Step1Scene(metrics, false);
      break;
    case 'onboarding-a3-skip-confirm':
      view = buildA3Step1Scene(metrics, true);
      break;
    case 'onboarding-a3c-road-guide':
      view = buildA3cRoadGuideScene(metrics);
      break;
    case 'onboarding-a3b-step5':
      view = buildA3bStep5Scene(metrics);
      break;
    case 'onboarding-outro-k0':
      view = buildOutroKeyframeScene(metrics, 0);
      break;
    case 'onboarding-outro-k5':
      view = buildOutroKeyframeScene(metrics, 0.5);
      break;
    case 'onboarding-outro-k10':
      view = buildOutroKeyframeScene(metrics, 1);
      break;
    case 'onboarding-first-connect':
      view = await buildFirstConnectScene(metrics);
      break;
  }
  view.label = `gallery-screen-${screenId}`;
  return view;
}
