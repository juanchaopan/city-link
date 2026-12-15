import type { BuildingType, DensityTier, SyncBuilding } from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  type CitySimState,
  createGoldenTestTerrain,
  rebuildRoadGridAndGraph,
  recomputeNearbyMallMask,
  recomputeUtilities,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import { type CityScreenState, computeXpForNextLevel } from '../game/start-flow';
import { tileToWorld } from '../render/map-camera';
import { createCityScreen } from '../ui/screens/city-screen';
import type { ActivePopulationViewMode } from '../ui/screens/population-view';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';

export type ZoneGalleryScreenId =
  'D5' | 'E1' | 'E2' | 'E6' | 'E12-zone' | 'C3' | 'F4' | 'F4a' | 'F4b';

export const ZONE_GALLERY_SCREENS: readonly ZoneGalleryScreenId[] = [
  'D5',
  'E1',
  'E2',
  'E6',
  'E12-zone',
  'C3',
  'F4',
  'F4a',
  'F4b',
];

const F4B_PEAK_BLINK_TIME_MS = 600;

export function createZoneShowcaseTerrain(withLocalSlope = false): TerrainData {
  const golden = createGoldenTestTerrain();
  const heights = new Uint8Array(golden.heights);
  const surface = new Uint8Array(golden.surface);
  const stride = SIM_MAP_SIZE + 1;

  if (withLocalSlope) {
    // 在示范街区东南角造一处平缓高台，使 D5 划区刷子同时展示平地虚影与坡地淡化格
    for (let vy = 56; vy <= 60; vy += 1) {
      for (let vx = 31; vx <= 36; vx += 1) {
        heights[vy * stride + vx] = 2;
      }
    }
  }

  // 在河西加几片点缀森林丰富视觉层次
  for (let y = 42; y <= 45; y += 1) {
    for (let x = 35; x <= 38; x += 1) {
      surface[tileIndexOf(x, y, SIM_MAP_SIZE)] = TERRAIN_SURFACE.FOREST;
    }
  }

  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 31_001,
      salt: 0,
      terrainScore: 90,
      mineralArea: 12,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

export interface BuildingSeedSpec {
  readonly id: number;
  readonly type: BuildingType;
  readonly category: string;
  readonly variant: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly d: number;
  readonly density: DensityTier;
  readonly stars: number;
  readonly solidStars?: number;
  readonly visualStars?: number;
  readonly satisfaction?: number;
  readonly residentsByEdu?: [number, number, number, number];
  readonly jobsByStars?: [number, number, number, number];
}

export function addRoadLine(
  state: CitySimState,
  line: { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number },
  grade: 'two_lane' | 'four_lane' = 'two_lane',
): void {
  const { x0, y0, x1, y1 } = line;
  const tiles: number[] = [];
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  for (let i = 0; i <= steps; i += 1) {
    const x = Math.round(x0 + ((x1 - x0) * i) / Math.max(1, steps));
    const y = Math.round(y0 + ((y1 - y0) * i) / Math.max(1, steps));
    const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
    if (tiles[tiles.length - 1] !== idx) tiles.push(idx);
  }
  addRoadSegment(state, { grade, elevated: false, tiles, status: 'active' });
}

export function seedBuilding(state: CitySimState, spec: BuildingSeedSpec): void {
  const b: SyncBuilding = {
    id: spec.id,
    type: spec.type,
    anchorX: spec.x,
    anchorY: spec.y,
    width: spec.w,
    depth: spec.d,
    doorRoadId: 0,
    category: spec.category,
    variant: spec.variant,
    styleSeed: spec.id * 37 + 11,
    growthCount: 2,
    density: spec.density,
    stars: spec.stars,
    residentsByEdu: spec.residentsByEdu ?? [0, 0, 0, 0],
    jobsByStars: spec.jobsByStars ?? [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
  upsertBuilding(state, b);
  state.buildingRuntime.set(spec.id, {
    buildingId: spec.id,
    doorDir: 0,
    densitySince: 0,
    starsSince: 0,
    visualStars: spec.visualStars ?? spec.stars,
    visualStarSince: 0,
    incomeDayRing: [spec.stars * 1000, spec.stars * 1000, spec.stars * 1000],
    lowPerfDays: 0,
    flags: 0,
    satisfaction: spec.satisfaction ?? 780,
    envAvg: 12,
  });
  if (spec.solidStars !== undefined) {
    state.localMarketSnapshot.buildingSolidStars.set(spec.id, spec.solidStars);
  }
}

function seedUtilities(state: CitySimState): void {
  upsertFacility(state, {
    id: 501,
    kind: 'utility_plant',
    subtype: 'water_plant',
    level: 2,
    anchorX: 19,
    anchorY: 46,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
  upsertFacility(state, {
    id: 502,
    kind: 'utility_plant',
    subtype: 'thermal_power_plant',
    level: 2,
    anchorX: 19,
    anchorY: 57,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

function seedShowcaseRoadGrid(state: CitySimState): void {
  addRoadLine(state, { x0: 18, y0: 48, x1: 44, y1: 48 }, 'four_lane');
  addRoadLine(state, { x0: 18, y0: 56, x1: 44, y1: 56 }, 'two_lane');
  addRoadLine(state, { x0: 22, y0: 42, x1: 22, y1: 62 }, 'two_lane');
  addRoadLine(state, { x0: 30, y0: 42, x1: 30, y1: 62 }, 'two_lane');
  addRoadLine(state, { x0: 38, y0: 42, x1: 38, y1: 62 }, 'two_lane');
}

const SHOWCASE_NEIGHBORHOOD_BUILDINGS: readonly BuildingSeedSpec[] = [
  // 住宅群：覆盖四档主导学历、有/缺就近商场与不同人口密度
  {
    id: 1001,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 23,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    visualStars: 2,
    satisfaction: 790,
    residentsByEdu: [6, 20, 14, 6],
  },
  {
    id: 1002,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 26,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    visualStars: 2,
    satisfaction: 810,
    residentsByEdu: [4, 14, 34, 12],
  },
  {
    id: 1003,
    type: 'residential',
    category: 'residential',
    variant: 2,
    x: 23,
    y: 52,
    w: 2,
    d: 2,
    density: 'low',
    stars: 2,
    visualStars: 2,
    satisfaction: 760,
    residentsByEdu: [2, 8, 12, 28],
  },
  {
    id: 1004,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 23,
    y: 44,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    visualStars: 1,
    satisfaction: 720,
    residentsByEdu: [22, 10, 4, 0],
  },
  {
    id: 1005,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 26,
    y: 44,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    visualStars: 2,
    satisfaction: 770,
    residentsByEdu: [8, 36, 14, 4],
  },
  {
    id: 1006,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 41,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    visualStars: 2,
    satisfaction: 680,
    residentsByEdu: [10, 26, 18, 6],
  },
  {
    id: 1007,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 41,
    y: 52,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    visualStars: 1,
    satisfaction: 650,
    residentsByEdu: [18, 14, 4, 0],
  },
  {
    id: 2001,
    type: 'commercial',
    category: 'retail',
    variant: 0,
    x: 26,
    y: 52,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    solidStars: 2,
    jobsByStars: [30, 30, 0, 0],
  },
  {
    id: 2002,
    type: 'commercial',
    category: 'dining',
    variant: 0,
    x: 31,
    y: 49,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    solidStars: 1,
    jobsByStars: [28, 0, 0, 0],
  },
  {
    id: 3001,
    type: 'industrial',
    category: 'consumerGood',
    variant: 2,
    x: 31,
    y: 52,
    w: 3,
    d: 2,
    density: 'medium',
    stars: 2,
    solidStars: 1,
    jobsByStars: [70, 60, 0, 0],
  },
  {
    id: 3002,
    type: 'industrial',
    category: 'industrialGood',
    variant: 0,
    x: 34,
    y: 49,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    solidStars: 1,
    jobsByStars: [44, 0, 0, 0],
  },
];

const SHOWCASE_JOB_ASSIGNMENTS: CitySimState['jobAssignments'] = [
  {
    residentialId: 1001,
    employerId: 2001,
    edu: 1,
    count: 18,
    transitRatioBps: 0,
    commuteMinutes: 12,
  },
  {
    residentialId: 1001,
    employerId: 3001,
    edu: 2,
    count: 14,
    transitRatioBps: 0,
    commuteMinutes: 18,
  },
  {
    residentialId: 1002,
    employerId: 3001,
    edu: 2,
    count: 32,
    transitRatioBps: 0,
    commuteMinutes: 16,
  },
  {
    residentialId: 1002,
    employerId: 2001,
    edu: 1,
    count: 14,
    transitRatioBps: 0,
    commuteMinutes: 14,
  },
  {
    residentialId: 1003,
    employerId: 3001,
    edu: 3,
    count: 24,
    transitRatioBps: 0,
    commuteMinutes: 20,
  },
  {
    residentialId: 1004,
    employerId: 3001,
    edu: 0,
    count: 20,
    transitRatioBps: 0,
    commuteMinutes: 22,
  },
  {
    residentialId: 1005,
    employerId: 3001,
    edu: 1,
    count: 22,
    transitRatioBps: 0,
    commuteMinutes: 19,
  },
  {
    residentialId: 1005,
    employerId: 2002,
    edu: 1,
    count: 14,
    transitRatioBps: 0,
    commuteMinutes: 15,
  },
  {
    residentialId: 1006,
    employerId: 3002,
    edu: 1,
    count: 24,
    transitRatioBps: 0,
    commuteMinutes: 16,
  },
  {
    residentialId: 1006,
    employerId: 2001,
    edu: 2,
    count: 16,
    transitRatioBps: 0,
    commuteMinutes: 24,
  },
];

const E6_FARM_SPECS: readonly BuildingSeedSpec[] = [
  {
    id: 4001,
    type: 'agricultural',
    category: 'grain',
    variant: 0,
    x: 49,
    y: 53,
    w: 5,
    d: 4,
    density: 'low',
    stars: 1,
    solidStars: 1,
    jobsByStars: [20, 0, 0, 0],
  },
  {
    id: 4002,
    type: 'agricultural',
    category: 'vegetable',
    variant: 0,
    x: 49,
    y: 47,
    w: 5,
    d: 4,
    density: 'low',
    stars: 1,
    solidStars: 1,
    jobsByStars: [20, 0, 0, 0],
  },
  {
    id: 4003,
    type: 'agricultural',
    category: 'grain',
    variant: 1,
    x: 54,
    y: 53,
    w: 4,
    d: 4,
    density: 'low',
    stars: 1,
    solidStars: 1,
    jobsByStars: [16, 0, 0, 0],
  },
];

function seedShowcaseNeighborhoodBuildings(state: CitySimState): void {
  for (const spec of SHOWCASE_NEIGHBORHOOD_BUILDINGS) {
    seedBuilding(state, spec);
  }
  state.jobAssignments = SHOWCASE_JOB_ASSIGNMENTS.map((row) => ({ ...row }));
}

function finalizeNeighborhoodState(state: CitySimState): void {
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(state, BALANCE_CONFIG_V1);
  state.demandBars = [7_600, 4_200, 2_600, 6_200];
}

function makeZoneCityState(
  terrain: TerrainData,
  overrides: {
    readonly level: number;
    readonly money: number;
    readonly population: number;
    readonly focusTile: { readonly x: number; readonly y: number };
    readonly zoom: number;
  },
): CityScreenState {
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const focus = tileToWorld(overrides.focusTile.x, overrides.focusTile.y, 0);
  return {
    ...base,
    city: {
      ...base.city,
      level: overrides.level,
      xp: Math.floor(computeXpForNextLevel(overrides.level) * 0.6),
      protectedUntil: 0,
    },
    terrain,
    money: overrides.money,
    displayMoney: overrides.money,
    logicalMoney: overrides.money,
    protectionDaysLeft: 0,
    population: overrides.population,
    satisfactionTier: 'good',
    xpForNextLevel: computeXpForNextLevel(overrides.level),
    pendingMailCount: 3,
    clockNowMs: GALLERY_FIXED_TIME,
    initialCamera: {
      worldX: focus.x,
      worldY: focus.y,
      zoom: overrides.zoom,
    },
  };
}

function createNeighborhoodContext(params: {
  readonly metrics: UiLayoutMetrics;
  readonly terrain: TerrainData;
  readonly level?: number;
  readonly money?: number;
  readonly focusTile: { readonly x: number; readonly y: number };
  readonly zoom?: number;
  readonly seedDefaultBuildings?: boolean;
}) {
  const level = params.level ?? 4;
  const money = params.money ?? 4_820_300;
  const session = createCitySimSession({
    terrain: params.terrain,
    climate: params.terrain.header.climate,
    money,
    level,
    xp: 0,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60 * 1_000,
    enableHourlyPipeline: false,
  });
  const state = session.getState();
  seedShowcaseRoadGrid(state);
  seedUtilities(state);
  if (params.seedDefaultBuildings !== false) {
    seedShowcaseNeighborhoodBuildings(state);
  }
  finalizeNeighborhoodState(state);
  session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, { zoneChanged: true });

  const controller = createBuildController({
    session,
    nowMs: () => GALLERY_FIXED_TIME,
  });

  const mount = () => {
    const snap = session.getRenderSnapshot(GALLERY_FIXED_TIME);
    const cityState = makeZoneCityState(params.terrain, {
      level,
      money,
      population: snap.populationSummary.totalPopulation || 8_450,
      focusTile: params.focusTile,
      zoom: params.zoom ?? 0.96,
    });
    return createCityScreen(params.metrics, cityState, {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: controller,
      frozenSim: true,
      now: () => GALLERY_FIXED_TIME,
    });
  };

  return { session, controller, state, mount };
}

function buildD5Showcase(metrics: UiLayoutMetrics): Container {
  const terrain = createZoneShowcaseTerrain(true);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 31, y: 54 },
    zoom: 1.0,
  });
  ctx.controller.selectTool('zone_residential');
  ctx.controller.setZoneDensityCap('medium');
  ctx.controller.beginStroke(28, 50);
  ctx.controller.updateStroke(35, 58);
  ctx.controller.endStroke();

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D5';
  return screen.view;
}

function buildE1Showcase(metrics: UiLayoutMetrics): Container {
  const terrain = createZoneShowcaseTerrain(false);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 25, y: 51 },
    zoom: 1.04,
  });
  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(23, 49, SIM_MAP_SIZE));
  screen.view.label = 'gallery-screen-E1';
  return screen.view;
}

function buildE2Showcase(metrics: UiLayoutMetrics): Container {
  const terrain = createZoneShowcaseTerrain(false);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 32, y: 53 },
    zoom: 1.04,
  });
  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(31, 52, SIM_MAP_SIZE));
  screen.view.label = 'gallery-screen-E2';
  return screen.view;
}

function buildE6Showcase(metrics: UiLayoutMetrics): Container {
  const terrain = createZoneShowcaseTerrain(false);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 52, y: 53 },
    zoom: 0.98,
    seedDefaultBuildings: false,
  });
  addRoadLine(ctx.state, { x0: 44, y0: 52, x1: 58, y1: 52 }, 'two_lane');
  for (const f of E6_FARM_SPECS) seedBuilding(ctx.state, f);
  finalizeNeighborhoodState(ctx.state);
  ctx.session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, { zoneChanged: true });

  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(51, 54, SIM_MAP_SIZE));
  screen.view.label = 'gallery-screen-E6';
  return screen.view;
}

function buildE12ZoneShowcase(metrics: UiLayoutMetrics): Container {
  const terrain = createZoneShowcaseTerrain(false);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 26, y: 53 },
    zoom: 1.04,
    seedDefaultBuildings: false,
  });
  // 移除水电厂，且把住宅需求条压低，使空分区格同时呈现缺水、缺电、需求短三项原因图标
  ctx.state.facilities.clear();
  ctx.controller.selectTool('zone_residential');
  ctx.controller.beginStroke(24, 51);
  ctx.controller.updateStroke(28, 54);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 30_000);
  ctx.controller.exitBuildMode();
  recomputeUtilities(ctx.state, BALANCE_CONFIG_V1);
  ctx.state.demandBars = [0, 4_200, 2_600, 6_200];
  ctx.session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, { zoneChanged: true });

  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(26, 53, SIM_MAP_SIZE));
  screen.view.label = 'gallery-screen-E12-zone';
  return screen.view;
}

function buildC3Showcase(metrics: UiLayoutMetrics): Container {
  const terrain = createZoneShowcaseTerrain(false);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 28, y: 52 },
    zoom: 0.92,
  });
  // 通过标准读档保留 Lv4 并重置整点基线，再以单次整点推进产生 +32/小时 真实人口增量
  ctx.session.loadSave(ctx.session.exportSave(), { level: 4, money: 4_820_300 });
  let appliedDelta = false;
  ctx.session.registerHourlyStep('showcase_c3_delta', (stepCtx) => {
    if (appliedDelta) return;
    appliedDelta = true;
    const res1 = stepCtx.state.buildings.get(1001);
    if (res1) {
      res1.residentsByEdu[1] += 20;
      res1.residentsByEdu[2] += 12;
    }
    stepCtx.state.simHourCount += 1;
  });
  ctx.session.stepFrame(GALLERY_FIXED_TIME - 60_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  const screen = ctx.mount();
  screen.openPopulationCard();
  screen.view.label = 'gallery-screen-C3';
  return screen.view;
}

function buildPopulationViewShowcase(
  metrics: UiLayoutMetrics,
  screenId: 'F4' | 'F4a' | 'F4b',
  mode: ActivePopulationViewMode,
  frozenTimeMs?: number,
): Container {
  const terrain = createZoneShowcaseTerrain(false);
  const ctx = createNeighborhoodContext({
    metrics,
    terrain,
    level: 4,
    focusTile: { x: 31, y: 50 },
    zoom: 0.88,
  });
  const screen = ctx.mount();
  screen.openPopulationView(mode, {
    source: 'c3',
    ...(frozenTimeMs !== undefined ? { frozenTimeMs } : {}),
  });
  screen.view.label = `gallery-screen-${screenId}`;
  return screen.view;
}

/** 构造 D5 / E1 / E2 / E6 / E12-zone / C3 / F4 / F4a / F4b 确定性效果页视图。 */
export function buildZoneGalleryShowcase(
  screenId: ZoneGalleryScreenId,
  metrics: UiLayoutMetrics,
): Container {
  if (screenId === 'D5') return buildD5Showcase(metrics);
  if (screenId === 'E1') return buildE1Showcase(metrics);
  if (screenId === 'E2') return buildE2Showcase(metrics);
  if (screenId === 'E6') return buildE6Showcase(metrics);
  if (screenId === 'E12-zone') return buildE12ZoneShowcase(metrics);
  if (screenId === 'C3') return buildC3Showcase(metrics);
  if (screenId === 'F4') return buildPopulationViewShowcase(metrics, 'F4', 'population');
  if (screenId === 'F4a') return buildPopulationViewShowcase(metrics, 'F4a', 'education');
  return buildPopulationViewShowcase(metrics, 'F4b', 'mall', F4B_PEAK_BLINK_TIME_MS);
}
