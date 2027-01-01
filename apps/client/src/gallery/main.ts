import { createMemoryServer } from '@city-link/server/memory';
import { runSimGoldenSuite, type SimGoldenSuiteResult } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics, Sprite } from 'pixi.js';
import { createStore } from '../game/store';
import { createWebPlatform } from '../platform/web';
import { createStage } from '../render/stage';
import { createRegionMiniMap, createTerrainSprite } from '../render/terrain-preview';
import { decodeTerrainBytes, FULL_TERRAIN_RASTER_SIZE } from '../render/terrain-raster';
import {
  createActionButton,
  createFeaturePill,
  createNavyBackdrop,
  createProgressBar,
} from '../ui/components';
import { createRootView } from '../ui/root-view';
import type { StartFlowUiActions, UiLayoutMetrics } from '../ui/screens/types';
import { createText } from '../ui/text';
import { tokens } from '../ui/tokens';
import { AD_GALLERY_SCREENS, type AdGalleryScreenId, buildAdGalleryShowcase } from './ad-showcase';
import {
  BORDER_GALLERY_SCREENS,
  type BorderGalleryScreenId,
  buildBorderGalleryShowcase,
} from './border-showcase';
import {
  BUILD_GALLERY_SCREENS,
  type BuildGalleryScreenId,
  buildRoadGalleryShowcase,
} from './build-showcase';
import {
  buildEconomyGalleryShowcase,
  ECONOMY_GALLERY_SCREENS,
  type EconomyGalleryScreenId,
} from './economy-showcase';
import {
  buildGalleryState,
  buildSampleRegionMini,
  GALLERY_FIXED_TIME,
  type GalleryScreenId,
} from './fixtures';
import {
  buildJunctionGalleryShowcase,
  JUNCTION_GALLERY_SCREENS,
  type JunctionGalleryScreenId,
} from './junction-showcase';
import {
  buildMyCityGalleryShowcase,
  MY_CITY_GALLERY_SCREENS,
  type MyCityGalleryScreenId,
} from './my-city-showcase';
import {
  buildOfflineGalleryShowcase,
  OFFLINE_GALLERY_SCREENS,
  type OfflineGalleryScreenId,
} from './offline-showcase';
import {
  buildOnboardingGalleryShowcase,
  ONBOARDING_GALLERY_SCREENS,
  type OnboardingGalleryScreenId,
} from './onboarding-showcase';
import { ROAD_GALLERY_SCREENS, type RoadGalleryScreenId } from './road-sheets';
import { buildRoadSheetShowcase, type CaptureView } from './road-showcase';
import {
  buildServiceGalleryShowcase,
  SERVICE_GALLERY_SCREENS,
  type ServiceGalleryScreenId,
} from './service-showcase';
import { buildS1EmptyStatesShowcase, buildS4AsyncStatesShowcase } from './showcase-views';
import {
  buildSocialMapGalleryShowcase,
  SOCIAL_MAP_GALLERY_SCREENS,
  type SocialMapGalleryScreenId,
} from './social-map-showcase';
import {
  buildTradeGalleryShowcase,
  TRADE_GALLERY_SCREENS,
  type TradeGalleryScreenId,
} from './trade-showcase';
import {
  buildTransportGalleryShowcase,
  TRANSPORT_GALLERY_SCREENS,
  type TransportGalleryScreenId,
} from './transport-showcase';
import {
  buildZoneGalleryShowcase,
  ZONE_GALLERY_SCREENS,
  type ZoneGalleryScreenId,
} from './zone-showcase';

declare global {
  interface Window {
    __runSimGoldenSuite?: () => SimGoldenSuiteResult;
  }
}

window.__runSimGoldenSuite = () => runSimGoldenSuite();

type AnyGalleryScreenId =
  | GalleryScreenId
  | BuildGalleryScreenId
  | ZoneGalleryScreenId
  | ServiceGalleryScreenId
  | TransportGalleryScreenId
  | JunctionGalleryScreenId
  | RoadGalleryScreenId
  | EconomyGalleryScreenId
  | AdGalleryScreenId
  | MyCityGalleryScreenId
  | SocialMapGalleryScreenId
  | OfflineGalleryScreenId
  | OnboardingGalleryScreenId
  | BorderGalleryScreenId
  | TradeGalleryScreenId;

const BUILD_SCREEN_SET = new Set<string>(BUILD_GALLERY_SCREENS);
const ZONE_SCREEN_SET = new Set<string>(ZONE_GALLERY_SCREENS);
const SERVICE_SCREEN_SET = new Set<string>(SERVICE_GALLERY_SCREENS);
const TRANSPORT_SCREEN_SET = new Set<string>(TRANSPORT_GALLERY_SCREENS);
const JUNCTION_SCREEN_SET = new Set<string>(JUNCTION_GALLERY_SCREENS);
const ROAD_SCREEN_SET = new Set<string>(ROAD_GALLERY_SCREENS);
const ECONOMY_SCREEN_SET = new Set<string>(ECONOMY_GALLERY_SCREENS);
const AD_SCREEN_SET = new Set<string>(AD_GALLERY_SCREENS);
const MY_CITY_SCREEN_SET = new Set<string>(MY_CITY_GALLERY_SCREENS);
const SOCIAL_MAP_SCREEN_SET = new Set<string>(SOCIAL_MAP_GALLERY_SCREENS);
const OFFLINE_SCREEN_SET = new Set<string>(OFFLINE_GALLERY_SCREENS);
const ONBOARDING_SCREEN_SET = new Set<string>(ONBOARDING_GALLERY_SCREENS);
const BORDER_SCREEN_SET = new Set<string>(BORDER_GALLERY_SCREENS);
const TRADE_SCREEN_SET = new Set<string>(TRADE_GALLERY_SCREENS);

const VALID_SCREENS = new Set<AnyGalleryScreenId>([
  'L1',
  'L1-offline',
  'L2',
  'L2-declined',
  'A1',
  'A1b',
  'A2',
  'A2-error',
  'N1',
  'city',
  'G4',
  'S1',
  'S4',
  'n2-optional',
  'n2-required',
  'n3-maintenance',
  'city-sync-pending',
  ...BUILD_GALLERY_SCREENS,
  ...ZONE_GALLERY_SCREENS,
  ...SERVICE_GALLERY_SCREENS,
  ...TRANSPORT_GALLERY_SCREENS,
  ...JUNCTION_GALLERY_SCREENS,
  ...ROAD_GALLERY_SCREENS,
  ...ECONOMY_GALLERY_SCREENS,
  ...AD_GALLERY_SCREENS,
  ...MY_CITY_GALLERY_SCREENS,
  ...SOCIAL_MAP_GALLERY_SCREENS,
  ...OFFLINE_GALLERY_SCREENS,
  ...ONBOARDING_GALLERY_SCREENS,
  ...BORDER_GALLERY_SCREENS,
  ...TRADE_GALLERY_SCREENS,
]);

const SWATCH_COLORS: readonly number[] = [
  tokens.color.navy,
  tokens.color.navySurface,
  tokens.color.skyTop,
  tokens.color.gold,
  tokens.color.parchment,
  tokens.color.brown,
  tokens.color.green,
  tokens.color.cyan,
  tokens.color.danger,
  tokens.color.amberBg,
];

const NOOP_ACTIONS: StartFlowUiActions = {
  onRetry: () => undefined,
  onReopenPrivacy: () => undefined,
  onAgreePrivacy: () => undefined,
  onDeclinePrivacy: () => undefined,
  onOpenDocument: () => undefined,
  onCloseDocument: () => undefined,
  onSelectOffer: () => undefined,
  onConfirmSlot: () => undefined,
  onRetryTerrain: () => undefined,
  onReturnToEndedCity: () => undefined,
  onRequestNameInput: () => undefined,
  onRollRandomName: () => undefined,
  onBackToPreview: () => undefined,
  onSubmitName: () => undefined,
  onTakeoverHere: () => undefined,
  onStartNewCity: () => undefined,
  onDismissUpdate: () => undefined,
  onRestartUpdate: () => undefined,
  now: () => GALLERY_FIXED_TIME,
};

function parseScreenParam(): AnyGalleryScreenId | null {
  const param = new URLSearchParams(window.location.search).get('screen');
  if (!param) return null;
  return VALID_SCREENS.has(param as AnyGalleryScreenId) ? (param as AnyGalleryScreenId) : null;
}

async function loadShowcaseTerrain(
  fileId = 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
): Promise<TerrainData> {
  const server = createMemoryServer({ now: () => GALLERY_FIXED_TIME });
  const bytes = await server.readTerrainFile(fileId);
  if (!bytes) throw new Error(`效果页无法加载示例地形：${fileId}`);
  return decodeTerrainBytes(bytes);
}

function addSectionTitle(parent: Container, text: string, y: number): void {
  const label = createText(
    text,
    { fill: tokens.color.goldLight, fontSize: tokens.fontSize.caption, fontWeight: 'bold' },
    false,
  );
  label.position.set(16, y);
  parent.addChild(label);
}

function addButtonAndPillShowcase(page: Container, width: number): void {
  addSectionTitle(page, '标准按钮与胶囊', 172);
  const btnW = Math.floor((width - 44) / 2);
  const buttons = [
    createActionButton({ label: '就这里', variant: 'green', width: btnW, height: 44 }),
    createActionButton({ label: '再看一次', variant: 'cyan', width: btnW, height: 44 }),
    createActionButton({
      label: '换一个（暂未开放）',
      variant: 'gray',
      width: btnW,
      disabled: true,
    }),
    createActionButton({ label: '开始建设', variant: 'green', width: btnW, loading: true }),
  ];
  buttons.forEach((btn, idx) => {
    btn.position.set(16 + (idx % 2) * (btnW + 12), 198 + Math.floor(idx / 2) * 54);
    page.addChild(btn);
  });

  let pillX = 16;
  for (const text of ['内陆', '温和', '有山 · 有森林', '能通航的河']) {
    const pill = createFeaturePill(text);
    pill.position.set(pillX, 314);
    page.addChild(pill);
    pillX += Math.ceil(pill.width) + 6;
  }

  const bar = createProgressBar(width - 32, 16, 0.68);
  bar.position.set(16, 358);
  page.addChild(bar);
}

function buildOverviewPage(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const page = new Container();
  page.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const heading = createText(
    '城市首席规划师 · 视觉与组件总览',
    { fill: tokens.color.goldBright, fontSize: tokens.fontSize.title, fontWeight: 'bold' },
    false,
  );
  heading.position.set(16, 18);
  page.addChild(heading);

  addSectionTitle(page, '核心色板', 54);
  SWATCH_COLORS.forEach((value, idx) => {
    const col = idx % 5;
    const row = Math.floor(idx / 5);
    page.addChild(
      new Graphics()
        .roundRect(16 + col * 72, 78 + row * 40, 62, 30, 8)
        .fill(value)
        .stroke({ color: tokens.color.gold, width: 1.5 }),
    );
  });

  addButtonAndPillShowcase(page, metrics.width);

  addSectionTitle(page, '256×256 等距地形与 4×4 地区缩略图', 392);
  const terrainHandle = createTerrainSprite(terrain, FULL_TERRAIN_RASTER_SIZE);
  const scale = Math.min((metrics.width - 150) / FULL_TERRAIN_RASTER_SIZE.width, 0.56);
  terrainHandle.view.scale.set(scale);
  terrainHandle.view.position.set(14, 424);
  page.addChild(terrainHandle.view);

  const mini = createRegionMiniMap(buildSampleRegionMini(1, 1));
  mini.position.set(metrics.width - 128, 434);
  page.addChild(mini);

  const hint = createText(
    '单屏预览：?screen=L1 | L2 | A1 | A1b | A2 | N1 | city | G4 | S1 | S4 | n2-optional | n2-required | n3-maintenance | city-sync-pending',
    {
      fill: tokens.color.textSecondary,
      fontSize: tokens.fontSize.xs,
      wordWrap: true,
      wordWrapWidth: metrics.width - 32,
    },
    false,
  );
  hint.position.set(16, 620);
  page.addChild(hint);
  return page;
}

/** 自带地形和组件的场景，不用等示例地形加载；不是这类场景时返回 null。 */
function buildSelfContainedShowcase(
  screenId: AnyGalleryScreenId,
  metrics: UiLayoutMetrics,
  capture: CaptureView,
): Container | null {
  if (screenId === 'S1') return buildS1EmptyStatesShowcase(metrics);
  if (screenId === 'S4') return buildS4AsyncStatesShowcase(metrics);
  if (ZONE_SCREEN_SET.has(screenId)) {
    return buildZoneGalleryShowcase(screenId as ZoneGalleryScreenId, metrics);
  }
  if (SERVICE_SCREEN_SET.has(screenId)) {
    return buildServiceGalleryShowcase(screenId as ServiceGalleryScreenId, metrics);
  }
  if (TRANSPORT_SCREEN_SET.has(screenId)) {
    return buildTransportGalleryShowcase(screenId as TransportGalleryScreenId, metrics);
  }
  if (JUNCTION_SCREEN_SET.has(screenId)) {
    return buildJunctionGalleryShowcase(screenId as JunctionGalleryScreenId, metrics);
  }
  if (ROAD_SCREEN_SET.has(screenId)) {
    return buildRoadSheetShowcase(screenId as RoadGalleryScreenId, metrics, capture);
  }
  if (ECONOMY_SCREEN_SET.has(screenId)) {
    return buildEconomyGalleryShowcase(screenId as EconomyGalleryScreenId, metrics);
  }
  if (OFFLINE_SCREEN_SET.has(screenId)) {
    return buildOfflineGalleryShowcase(screenId as OfflineGalleryScreenId, metrics);
  }
  return null;
}

function buildLoadedTerrainShowcase(
  screenId: AnyGalleryScreenId,
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
): Container | null {
  if (BUILD_SCREEN_SET.has(screenId)) {
    return buildRoadGalleryShowcase(screenId as BuildGalleryScreenId, metrics, terrain);
  }
  if (AD_SCREEN_SET.has(screenId)) {
    return buildAdGalleryShowcase(screenId as AdGalleryScreenId, metrics, terrain);
  }
  if (MY_CITY_SCREEN_SET.has(screenId)) {
    return buildMyCityGalleryShowcase(screenId as MyCityGalleryScreenId, metrics, terrain);
  }
  if (SOCIAL_MAP_SCREEN_SET.has(screenId)) {
    return buildSocialMapGalleryShowcase(screenId as SocialMapGalleryScreenId, metrics, terrain);
  }
  return null;
}

async function buildTerrainShowcase(
  screenId: AnyGalleryScreenId | null,
  metrics: UiLayoutMetrics,
): Promise<Container> {
  if (screenId && BORDER_SCREEN_SET.has(screenId)) {
    return buildBorderGalleryShowcase(screenId as BorderGalleryScreenId, metrics);
  }
  if (screenId && ONBOARDING_SCREEN_SET.has(screenId)) {
    return buildOnboardingGalleryShowcase(screenId as OnboardingGalleryScreenId, metrics);
  }
  if (screenId && TRADE_SCREEN_SET.has(screenId)) {
    return buildTradeGalleryShowcase(screenId as TradeGalleryScreenId, metrics);
  }
  const terrain = await loadShowcaseTerrain();
  if (!screenId) return buildOverviewPage(metrics, terrain);
  const custom = buildLoadedTerrainShowcase(screenId, metrics, terrain);
  if (custom) return custom;
  const neighborTerrain =
    screenId === 'G4'
      ? await loadShowcaseTerrain('memory://terrain/c1/v1/c_1_1_2.bin.gz')
      : undefined;
  const store = createStore(
    buildGalleryState(screenId as Exclude<GalleryScreenId, 'S1' | 'S4'>, terrain, neighborTerrain),
  );
  return createRootView(metrics, store, NOOP_ACTIONS).view;
}

const canvas = document.querySelector<HTMLCanvasElement>('#game');
if (!canvas) throw new Error('页面里没有 #game 画布');

const platform = createWebPlatform(canvas, () => Promise.reject(new Error('效果页不访问服务端')));
const app = await createStage(platform, tokens.color.navy);
const { width, height, resolution } = platform.viewport();
const metrics: UiLayoutMetrics = { width, height, ...platform.safeInsets() };
const screenParam = parseScreenParam();
const captureView: CaptureView = (target, frame) =>
  new Sprite(app.renderer.generateTexture({ target, frame, resolution }));

app.stage.addChild(
  (screenParam && buildSelfContainedShowcase(screenParam, metrics, captureView)) ??
    (await buildTerrainShowcase(screenParam, metrics)),
);

app.ticker.addOnce(() => {
  document.documentElement.dataset.ready = 'true';
});
