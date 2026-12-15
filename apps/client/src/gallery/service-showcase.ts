import type { SyncFacilityObject } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type CitySimState,
  markSeenNewTag,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeResidentialSatisfaction,
  recomputeServiceCoverage,
  recomputeUtilities,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import type { ServiceViewSubMode } from '../game/build-catalog';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import {
  type CityScreenState,
  computeXpForNextLevel,
  type SatisfactionTier,
} from '../game/start-flow';
import { tileToWorld } from '../render/map-camera';
import { createCityScreen } from '../ui/screens/city-screen';
import type { ActiveServiceDataViewMode } from '../ui/screens/service-views';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { simSatisfactionTierToUi } from '../ui/screens/zone-icons';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';
import {
  addRoadLine,
  type BuildingSeedSpec,
  createZoneShowcaseTerrain,
  seedBuilding,
} from './zone-showcase';

export type ServiceGalleryScreenId =
  | 'D2b'
  | 'D6'
  | 'C4'
  | 'E4'
  | 'E7'
  | 'E11'
  | 'E12-park'
  | 'E12-waste'
  | 'F0'
  | 'F2'
  | 'F2a'
  | 'F2b'
  | 'F3'
  | 'F5'
  | 'F6';

export const SERVICE_GALLERY_SCREENS: readonly ServiceGalleryScreenId[] = [
  'D2b',
  'D6',
  'C4',
  'E4',
  'E7',
  'E11',
  'E12-park',
  'E12-waste',
  'F0',
  'F2',
  'F2a',
  'F2b',
  'F3',
  'F5',
  'F6',
];

const PEAK_BLINK_FROZEN_MS = 600;
const RIPPLE_FROZEN_MS = 420;

const SERVICE_SHOWCASE_BUILDINGS: readonly BuildingSeedSpec[] = [
  {
    id: 2101,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 23,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 840,
    residentsByEdu: [10, 40, 30, 12],
  },
  {
    id: 2102,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 26,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 710,
    residentsByEdu: [12, 34, 24, 8],
  },
  {
    id: 2103,
    type: 'residential',
    category: 'residential',
    variant: 2,
    x: 23,
    y: 52,
    w: 2,
    d: 2,
    density: 'low',
    stars: 2,
    satisfaction: 530,
    residentsByEdu: [14, 22, 16, 4],
  },
  {
    id: 2104,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 33,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 1,
    satisfaction: 360,
    residentsByEdu: [24, 20, 8, 0],
  },
  {
    id: 2105,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 42,
    y: 49,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    satisfaction: 210,
    residentsByEdu: [28, 12, 4, 0],
  },
  {
    id: 2106,
    type: 'residential',
    category: 'residential',
    variant: 2,
    x: 42,
    y: 52,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    satisfaction: 480,
    residentsByEdu: [22, 16, 6, 0],
  },
  {
    id: 2201,
    type: 'commercial',
    category: 'retail',
    variant: 0,
    x: 26,
    y: 52,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 750,
    jobsByStars: [40, 30, 0, 0],
  },
  {
    id: 2301,
    type: 'industrial',
    category: 'heavyIndustry',
    variant: 0,
    x: 33,
    y: 58,
    w: 3,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 650,
    jobsByStars: [80, 60, 0, 0],
  },
];

function makeFacility(
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly d: number },
  level = 1,
): SyncFacilityObject {
  return {
    id,
    kind,
    subtype,
    level,
    anchorX: rect.x,
    anchorY: rect.y,
    width: rect.w,
    depth: rect.d,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

function seedCoreFacilities(state: CitySimState, opts?: { readonly omitGas?: boolean }): void {
  upsertFacility(
    state,
    makeFacility(601, 'utility_plant', 'groundwaterPlant', { x: 20, y: 49, w: 2, d: 2 }, 1),
  );
  upsertFacility(
    state,
    makeFacility(602, 'utility_plant', 'thermalPowerPlant', { x: 20, y: 57, w: 2, d: 2 }, 1),
  );
  if (!opts?.omitGas) {
    upsertFacility(
      state,
      makeFacility(603, 'utility_plant', 'gasPlant', { x: 20, y: 46, w: 2, d: 2 }, 1),
    );
  }
  upsertFacility(
    state,
    makeFacility(611, 'public_service', 'policeStation', { x: 23, y: 46, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFacility(612, 'public_service', 'hospital', { x: 26, y: 45, w: 3, d: 3 }),
  );
  upsertFacility(
    state,
    makeFacility(613, 'public_service', 'elementarySchool', { x: 29, y: 46, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFacility(614, 'public_service', 'middleSchool', { x: 20, y: 52, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFacility(621, 'reward_building', 'stadium', { x: 33, y: 44, w: 4, d: 4 }),
  );
  upsertFacility(state, makeFacility(631, 'park', 'park', { x: 29, y: 49, w: 2, d: 2 }));
  upsertFacility(
    state,
    makeFacility(641, 'waste_site', 'waste_site', { x: 29, y: 57, w: 2, d: 1 }),
  );
}

function populateServiceShowcaseState(
  session: ReturnType<typeof createCitySimSession>,
  opts: { readonly omitGas?: boolean; readonly seedFacilities?: boolean },
): void {
  const state = session.getState();
  addRoadLine(state, { x0: 18, y0: 48, x1: 46, y1: 48 }, 'four_lane');
  addRoadLine(state, { x0: 18, y0: 56, x1: 46, y1: 56 }, 'two_lane');
  addRoadLine(state, { x0: 22, y0: 42, x1: 22, y1: 62 }, 'two_lane');
  addRoadLine(state, { x0: 31, y0: 42, x1: 31, y1: 62 }, 'two_lane');
  addRoadLine(state, { x0: 40, y0: 42, x1: 40, y1: 62 }, 'two_lane');
  if (opts.seedFacilities !== false) seedCoreFacilities(state, { omitGas: opts.omitGas });
  for (const spec of SERVICE_SHOWCASE_BUILDINGS) seedBuilding(state, spec);
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeServiceCoverage(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(state, BALANCE_CONFIG_V1);
  recomputeEnvironmentField(state, session.getTerrainView(), BALANCE_CONFIG_V1);
  state.demandBars = [7_200, 4_800, 3_600, 5_500];
  session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, {
    zoneChanged: true,
    refreshDerived: true,
  });
}

function buildServiceShowcaseCityState(params: {
  readonly terrain: TerrainData;
  readonly level: number;
  readonly money: number;
  readonly population: number;
  readonly satisfactionTier: SatisfactionTier;
  readonly focusTile: { readonly x: number; readonly y: number };
  readonly zoom: number;
}): CityScreenState {
  const base = buildGalleryState('city', params.terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const focus = tileToWorld(params.focusTile.x, params.focusTile.y, 0);
  return {
    ...base,
    city: {
      ...base.city,
      level: params.level,
      xp: Math.floor(computeXpForNextLevel(params.level) * 0.6),
      protectedUntil: 0,
    },
    terrain: params.terrain,
    money: params.money,
    displayMoney: params.money,
    logicalMoney: params.money,
    protectionDaysLeft: 0,
    population: params.population,
    satisfactionTier: params.satisfactionTier,
    xpForNextLevel: computeXpForNextLevel(params.level),
    pendingMailCount: 3,
    clockNowMs: GALLERY_FIXED_TIME,
    initialCamera: { worldX: focus.x, worldY: focus.y, zoom: params.zoom },
  };
}

function createServiceShowcaseContext(params: {
  readonly metrics: UiLayoutMetrics;
  readonly level?: number;
  readonly money?: number;
  readonly focusTile: { readonly x: number; readonly y: number };
  readonly zoom?: number;
  readonly omitGas?: boolean;
  readonly seedFacilities?: boolean;
}) {
  const terrain = createZoneShowcaseTerrain(false);
  const level = params.level ?? 4;
  const money = params.money ?? 4_820_300;
  const session = createCitySimSession({
    terrain,
    climate: terrain.header.climate,
    money,
    level,
    xp: 0,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60 * 1_000,
    enableHourlyPipeline: false,
  });
  populateServiceShowcaseState(session, params);
  const controller = createBuildController({ session, nowMs: () => GALLERY_FIXED_TIME });
  const mount = () => {
    const snap = session.getRenderSnapshot(GALLERY_FIXED_TIME);
    const cityState = buildServiceShowcaseCityState({
      terrain,
      level,
      money,
      population: snap.populationSummary.totalPopulation || 8_450,
      satisfactionTier: simSatisfactionTierToUi(snap.averageSatisfactionTier),
      focusTile: params.focusTile,
      zoom: params.zoom ?? 0.94,
    });
    return createCityScreen(params.metrics, cityState, {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: controller,
      frozenSim: true,
      now: () => GALLERY_FIXED_TIME,
    });
  };
  return { session, controller, state: session.getState(), mount };
}

function buildD2bShowcase(metrics: UiLayoutMetrics): Container {
  const ctx = createServiceShowcaseContext({
    metrics,
    level: 2,
    focusTile: { x: 28, y: 50 },
    zoom: 0.94,
    seedFacilities: false,
  });
  // 同屏展示奖励建筑状态：市政厅=城里已有（built）、环保中心=在建 60%（constructing）、图书馆/交通指挥中心=Lv3 带锁（locked）
  upsertFacility(
    ctx.state,
    makeFacility(701, 'reward_building', 'city_hall', { x: 23, y: 45, w: 3, d: 3 }),
  );
  upsertFacility(ctx.state, {
    ...makeFacility(702, 'reward_building', 'eco_center', { x: 27, y: 46, w: 2, d: 2 }),
    status: 'constructing',
    startedAt: GALLERY_FIXED_TIME - 60_000,
    finishAt: GALLERY_FIXED_TIME + 40_000,
  });
  upsertConstruction(ctx.state, {
    id: 901,
    objectId: 702,
    kind: 'build',
    fromLevel: 0,
    toLevel: 1,
    startedAt: GALLERY_FIXED_TIME - 60_000,
    finishAt: GALLERY_FIXED_TIME + 40_000,
    undoUntil: GALLERY_FIXED_TIME - 50_000,
    paid: 800_000,
  });
  markSeenNewTag(ctx.state, 'city_hall');
  markSeenNewTag(ctx.state, 'eco_center');
  ctx.session.notifyStateMutated(undefined, GALLERY_FIXED_TIME);
  ctx.controller.openTray('rewards');

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D2b';
  return screen.view;
}

function buildD6Showcase(metrics: UiLayoutMetrics): Container {
  const ctx = createServiceShowcaseContext({
    metrics,
    level: 4,
    focusTile: { x: 27, y: 50 },
    zoom: 0.92,
  });
  ctx.controller.selectTool('hospital');
  ctx.controller.setFacilityPlacementAnchor(25, 49);

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D6';
  return screen.view;
}

function buildC4Showcase(metrics: UiLayoutMetrics): Container {
  const ctx = createServiceShowcaseContext({
    metrics,
    level: 4,
    focusTile: { x: 28, y: 51 },
    zoom: 0.94,
  });
  // 让等待期全部进入满权重，产生真实的加减分箭头
  for (const entry of Object.values(ctx.state.serviceGrace)) {
    entry.unlocked = true;
    entry.remainingOnlineHours = 0;
    entry.rampHours = BALANCE_CONFIG_V1.growth.satisfaction.newServiceRampGameHours;
  }
  recomputeResidentialSatisfaction(ctx.state, BALANCE_CONFIG_V1);
  ctx.session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, { refreshDerived: true });

  const screen = ctx.mount();
  screen.openSatisfactionCard();
  screen.view.label = 'gallery-screen-C4';
  return screen.view;
}

function buildFacilityInspectShowcase(
  metrics: UiLayoutMetrics,
  screenId: 'E4' | 'E7' | 'E11' | 'E12-park' | 'E12-waste',
): Container {
  const tileMap: Record<typeof screenId, { readonly x: number; readonly y: number }> = {
    E4: { x: 27, y: 46 },
    E7: { x: 21, y: 50 },
    E11: { x: 34, y: 45 },
    'E12-park': { x: 30, y: 50 },
    'E12-waste': { x: 30, y: 57 },
  };
  const target = tileMap[screenId];
  const ctx = createServiceShowcaseContext({
    metrics,
    level: 4,
    focusTile: { x: target.x + 1, y: target.y + 1 },
    zoom: 1.0,
  });
  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(target.x, target.y, SIM_MAP_SIZE));
  screen.view.label = `gallery-screen-${screenId}`;
  return screen.view;
}

function buildDataViewShowcase(
  metrics: UiLayoutMetrics,
  screenId: 'F2' | 'F2a' | 'F2b' | 'F3' | 'F5' | 'F6',
): Container {
  const modeMap: Record<
    typeof screenId,
    {
      readonly mode: ActiveServiceDataViewMode;
      readonly sub?: ServiceViewSubMode;
      readonly omitGas?: boolean;
      readonly frozenMs: number;
    }
  > = {
    F2: { mode: 'service', sub: 'hospital', frozenMs: PEAK_BLINK_FROZEN_MS },
    F2a: { mode: 'service', sub: 'school', frozenMs: PEAK_BLINK_FROZEN_MS },
    F2b: { mode: 'service', sub: 'waste', frozenMs: PEAK_BLINK_FROZEN_MS },
    F3: { mode: 'utilities', omitGas: true, frozenMs: RIPPLE_FROZEN_MS },
    F5: { mode: 'satisfaction', frozenMs: PEAK_BLINK_FROZEN_MS },
    F6: { mode: 'environment', frozenMs: RIPPLE_FROZEN_MS },
  };
  const cfg = modeMap[screenId];
  const ctx = createServiceShowcaseContext({
    metrics,
    level: 4,
    focusTile: { x: 30, y: 51 },
    zoom: 0.86,
    omitGas: cfg.omitGas,
  });
  const screen = ctx.mount();
  screen.openServiceDataView(cfg.mode, {
    ...(cfg.sub ? { serviceSubMode: cfg.sub } : {}),
    source: 'view-tray',
    frozenTimeMs: cfg.frozenMs,
  });
  screen.view.label = `gallery-screen-${screenId}`;
  return screen.view;
}

/** 构造本 Issue 全部确定性效果页场景（D2b / D6 / C4 / E4 / E7 / E11 / E12 / F0 / F2–F6）。 */
export function buildServiceGalleryShowcase(
  screenId: ServiceGalleryScreenId,
  metrics: UiLayoutMetrics,
): Container {
  if (screenId === 'D2b') return buildD2bShowcase(metrics);
  if (screenId === 'D6') return buildD6Showcase(metrics);
  if (screenId === 'C4') return buildC4Showcase(metrics);
  if (screenId === 'F0') {
    const ctx = createServiceShowcaseContext({
      metrics,
      level: 4,
      focusTile: { x: 28, y: 51 },
      zoom: 0.94,
    });
    const screen = ctx.mount();
    screen.openViewTray();
    screen.view.label = 'gallery-screen-F0';
    return screen.view;
  }
  if (
    screenId === 'E4' ||
    screenId === 'E7' ||
    screenId === 'E11' ||
    screenId === 'E12-park' ||
    screenId === 'E12-waste'
  ) {
    return buildFacilityInspectShowcase(metrics, screenId);
  }
  return buildDataViewShowcase(metrics, screenId);
}
