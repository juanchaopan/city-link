import type { SyncBuilding } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  markSeenNewTag,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import { type CityScreenState, computeXpForNextLevel } from '../game/start-flow';
import { tileToWorld } from '../render/map-camera';
import { createCityScreen } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';

export type BuildGalleryScreenId =
  'D1' | 'D2' | 'D3' | 'D4' | 'D7' | 'D8' | 'D9' | 'D12' | 'D15' | 'E3' | 'E8';

export const BUILD_GALLERY_SCREENS: readonly BuildGalleryScreenId[] = [
  'D1',
  'D2',
  'D3',
  'D4',
  'D7',
  'D8',
  'D9',
  'D12',
  'D15',
  'E3',
  'E8',
];

function createBuildShowcaseTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 30_001,
      salt: 0,
      terrainScore: 88,
      mineralArea: 12,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeDemoBuilding(
  id: number,
  anchorX: number,
  anchorY: number,
  residents: number,
): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
    styleSeed: id * 19,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [residents, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeBaseCityState(
  terrain: TerrainData,
  overrides: {
    readonly level: number;
    readonly money: number;
    readonly focusTile: { readonly x: number; readonly y: number };
    readonly zoom?: number;
    readonly clockNowMs?: number;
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
      xp: Math.floor(computeXpForNextLevel(overrides.level) * 0.55),
      protectedUntil: 0,
    },
    terrain,
    money: overrides.money,
    displayMoney: overrides.money,
    logicalMoney: overrides.money,
    protectionDaysLeft: 0,
    population: 8_450,
    satisfactionTier: 'good',
    xpForNextLevel: computeXpForNextLevel(overrides.level),
    pendingMailCount: 3,
    clockNowMs: overrides.clockNowMs ?? GALLERY_FIXED_TIME,
    initialCamera: {
      worldX: focus.x,
      worldY: focus.y,
      zoom: overrides.zoom ?? 0.92,
    },
  };
}

function mountShowcaseCity(params: {
  readonly metrics: UiLayoutMetrics;
  readonly terrain: TerrainData;
  readonly level: number;
  readonly money: number;
  readonly focusTile: { readonly x: number; readonly y: number };
  readonly zoom?: number;
  readonly clockNowMs?: number;
}) {
  const nowMs = params.clockNowMs ?? GALLERY_FIXED_TIME;
  const session = createCitySimSession({
    terrain: params.terrain,
    climate: params.terrain.header.climate,
    money: params.money,
    level: params.level,
    xp: 0,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60 * 1_000,
  });
  const controller = createBuildController({
    session,
    nowMs: () => nowMs,
  });
  const cityState = makeBaseCityState(params.terrain, {
    level: params.level,
    money: params.money,
    focusTile: params.focusTile,
    zoom: params.zoom,
    clockNowMs: nowMs,
  });
  return {
    session,
    controller,
    mount: () =>
      createCityScreen(params.metrics, cityState, {
        onRetryTerrain: () => undefined,
        simSession: session,
        buildController: controller,
        frozenSim: true,
        now: () => nowMs,
      }),
  };
}

function buildD1Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 128, y: 128 },
    zoom: 0.48,
  });
  markSeenNewTag(ctx.session.getState(), 'two_lane');
  ctx.controller.openTray('roads');
  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D1';
  return screen.view;
}

function seedD2RewardBuildings(
  state: ReturnType<ReturnType<typeof createCitySimSession>['getState']>,
): void {
  const unlocked = BALANCE_CONFIG_V1.map.rewardBuildings.filter(
    (r) => (r.climate === 'all' || r.climate === 'temperate') && r.unlockLevel <= 4,
  );
  const builtDef = unlocked[0];
  if (builtDef) {
    upsertFacility(state, {
      id: 700,
      kind: 'reward_building',
      subtype: builtDef.id,
      level: 1,
      anchorX: 30,
      anchorY: 30,
      width: builtDef.footprint.width,
      depth: builtDef.footprint.depth,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
  }
  const buildingDef = unlocked[1];
  if (buildingDef) {
    upsertFacility(state, {
      id: 701,
      kind: 'reward_building',
      subtype: buildingDef.id,
      level: 1,
      anchorX: 36,
      anchorY: 30,
      width: buildingDef.footprint.width,
      depth: buildingDef.footprint.depth,
      status: 'constructing',
      startedAt: GALLERY_FIXED_TIME - 40_000,
      finishAt: GALLERY_FIXED_TIME + 60_000,
    });
    upsertConstruction(state, {
      id: 702,
      objectId: 701,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 200_000,
      startedAt: GALLERY_FIXED_TIME - 40_000,
      finishAt: GALLERY_FIXED_TIME + 60_000,
      undoUntil: GALLERY_FIXED_TIME - 30_000,
    });
  }
}

function buildD2Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 128, y: 128 },
    zoom: 0.48,
  });
  seedD2RewardBuildings(ctx.session.getState());
  ctx.controller.openTray('rewards');
  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D2';
  return screen.view;
}

function buildD3Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 24, y: 50 },
    zoom: 1.05,
  });
  const state = ctx.session.getState();
  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(18, 50);
  ctx.controller.updateStroke(30, 50);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 60_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  upsertBuilding(state, makeDemoBuilding(901, 24, 46, 48));
  upsertBuilding(state, makeDemoBuilding(902, 24, 52, 78));
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(24, 44);
  ctx.controller.updateStroke(24, 56);
  ctx.controller.endStroke();

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D3';
  return screen.view;
}

function buildD4Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 8,
    money: 4_820_300,
    focusTile: { x: 26, y: 56 },
    zoom: 1.0,
  });
  ctx.controller.selectTool('highway');
  ctx.controller.beginStroke(24, 46);
  ctx.controller.updateStroke(24, 66);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 200_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(32, 56);
  ctx.controller.updateStroke(25, 56);
  ctx.controller.endStroke();

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D4';
  return screen.view;
}

function buildD7Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const commitTime = GALLERY_FIXED_TIME - 3_000;
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 24, y: 52 },
    zoom: 1.0,
    clockNowMs: GALLERY_FIXED_TIME,
  });
  ctx.controller.selectTool('four_lane');
  ctx.controller.beginStroke(18, 52);
  ctx.controller.updateStroke(30, 52);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(commitTime);

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D7';
  return screen.view;
}

function buildD8Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const commitTime = GALLERY_FIXED_TIME - 12_000;
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 24, y: 52 },
    zoom: 1.0,
    clockNowMs: GALLERY_FIXED_TIME,
  });
  ctx.controller.selectTool('four_lane');
  ctx.controller.beginStroke(18, 52);
  ctx.controller.updateStroke(30, 52);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(commitTime);
  ctx.controller.exitBuildMode();

  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 52, SIM_MAP_SIZE), {
    initialHoldProgress: 0.5,
  });
  screen.view.label = 'gallery-screen-D8';
  return screen.view;
}

function buildD9Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 24, y: 52 },
    zoom: 1.05,
  });
  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(18, 52);
  ctx.controller.updateStroke(30, 52);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 60_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  const state = ctx.session.getState();
  upsertBuilding(state, makeDemoBuilding(910, 21, 53, 46));
  upsertBuilding(state, makeDemoBuilding(911, 25, 53, 42));
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

  ctx.controller.selectTool('demolish');
  ctx.controller.tapDemolishTile(24, 52);

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D9';
  return screen.view;
}

function buildD12Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 8,
    money: 18_640_000,
    focusTile: { x: 24, y: 56 },
    zoom: 0.92,
  });
  ctx.controller.selectTool('highway');
  ctx.controller.beginStroke(24, 44);
  ctx.controller.updateStroke(24, 68);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 200_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  ctx.controller.selectTool('highway');
  ctx.controller.setHighwayElevated(true);
  ctx.controller.setInterchangeTemplate('cloverleaf');
  ctx.controller.beginStroke(16, 56);
  ctx.controller.updateStroke(32, 56);
  ctx.controller.endStroke();

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D12';
  return screen.view;
}

function buildD15Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  // 在克隆的确定性地形上把河岸西侧局部设为森林与高台，同屏展示清森林、过河成桥、切坡与换等级
  const heights = new Uint8Array(terrain.heights);
  const surface = new Uint8Array(terrain.surface);
  const stride = SIM_MAP_SIZE + 1;
  for (let y = 39; y <= 42; y += 1) {
    for (let x = 56; x <= 58; x += 1) {
      surface[tileIndexOf(x, y, SIM_MAP_SIZE)] = TERRAIN_SURFACE.FOREST;
    }
  }
  for (let vy = 35; vy <= 38; vy += 1) {
    for (let vx = 52; vx <= 55; vx += 1) {
      heights[vy * stride + vx] = 2;
    }
  }
  const d15Terrain: TerrainData = { ...terrain, heights, surface };

  const ctx = mountShowcaseCity({
    metrics,
    terrain: d15Terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 60, y: 40 },
    zoom: 0.95,
  });
  // 已建两车道（用于演示原处换等级为四车道）
  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(53, 40);
  ctx.controller.updateStroke(56, 40);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 60_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  // 已建过坡与过河桥示范道路
  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(51, 36);
  ctx.controller.updateStroke(67, 36);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 60_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);

  // 选四车道从既有两车道延伸穿过森林与 5 格通航河，同屏展示换等级 + 清森林 + 过河成桥
  ctx.controller.selectTool('four_lane');
  ctx.controller.beginStroke(53, 40);
  ctx.controller.updateStroke(67, 40);
  ctx.controller.endStroke();

  const screen = ctx.mount();
  screen.view.label = 'gallery-screen-D15';
  return screen.view;
}

function buildE3Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 24, y: 52 },
    zoom: 1.05,
  });
  ctx.controller.selectTool('four_lane');
  ctx.controller.beginStroke(18, 52);
  ctx.controller.updateStroke(30, 52);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 120_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);
  ctx.controller.exitBuildMode();

  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 52, SIM_MAP_SIZE));
  screen.view.label = 'gallery-screen-E3';
  return screen.view;
}

function buildE8Showcase(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const ctx = mountShowcaseCity({
    metrics,
    terrain,
    level: 4,
    money: 4_820_300,
    focusTile: { x: 24, y: 52 },
    zoom: 1.05,
  });
  ctx.controller.selectTool('two_lane');
  ctx.controller.beginStroke(18, 52);
  ctx.controller.updateStroke(30, 52);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 60_000);

  ctx.controller.beginStroke(24, 46);
  ctx.controller.updateStroke(24, 58);
  ctx.controller.endStroke();
  ctx.controller.confirmPreview(GALLERY_FIXED_TIME - 60_000);
  ctx.session.stepFrame(GALLERY_FIXED_TIME);
  ctx.controller.exitBuildMode();

  const screen = ctx.mount();
  screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 52, SIM_MAP_SIZE));
  screen.view.label = 'gallery-screen-E8';
  return screen.view;
}

const ROAD_SHOWCASE_BUILDERS: Record<
  Exclude<BuildGalleryScreenId, 'D1' | 'D2'>,
  (metrics: UiLayoutMetrics, terrain: TerrainData) => Container
> = {
  D3: buildD3Showcase,
  D4: buildD4Showcase,
  D7: buildD7Showcase,
  D8: buildD8Showcase,
  D9: buildD9Showcase,
  D12: buildD12Showcase,
  D15: buildD15Showcase,
  E3: buildE3Showcase,
  E8: buildE8Showcase,
};

/** 构造 D1 / D2 / D3 / D4 / D7 / D8 / D9 / D12 / D15 / E3 / E8 确定性道路建造效果页视图。 */
export function buildRoadGalleryShowcase(
  screenId: BuildGalleryScreenId,
  metrics: UiLayoutMetrics,
  baseTerrain: TerrainData,
): Container {
  if (screenId === 'D1') return buildD1Showcase(metrics, baseTerrain);
  if (screenId === 'D2') return buildD2Showcase(metrics, baseTerrain);
  return ROAD_SHOWCASE_BUILDERS[screenId](metrics, createBuildShowcaseTerrain());
}
