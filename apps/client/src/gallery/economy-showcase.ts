/** 经济、等级与站内信效果页场景（C1/C1a/C1b、C2/C2a/C2b、C5/C5-mid、B3 关键帧/B3b、H1/H1-empty/H2、B4、city-level-glow、D1b）。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type CitySimState,
  getBankruptcyRedline,
  listUnlocksAtLevel,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeServiceCoverage,
  recomputeUtilities,
  setTaxRateByClass,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { ButtonContainer } from '@pixi/ui';
import type { Container } from 'pixi.js';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession } from '../game/city-sim-bridge';
import { createEconomyController } from '../game/economy-controller';
import { createLevelController } from '../game/level-controller';
import type {
  MailController,
  MailViewModel,
  NoticeMailViewItem,
  PendingMailViewItem,
} from '../game/mail-controller';
import { type CityScreenState, computeXpForNextLevel } from '../game/start-flow';
import { createStore } from '../game/store';
import { MAX_BAKE_PER_FRAME } from '../render/chunk-atlas';
import { tileToWorld, TOTAL_CHUNKS } from '../render/map-camera';
import { type CityScreenView, createCityScreen } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';
import {
  addRoadLine,
  type BuildingSeedSpec,
  createZoneShowcaseTerrain,
  seedBuilding,
} from './zone-showcase';

export const ECONOMY_GALLERY_SCREENS = [
  'C1',
  'C1a',
  'C1b',
  'C2',
  'C2a',
  'C2b',
  'C5',
  'C5-mid',
  'B3-0',
  'B3-45',
  'B3-80',
  'B3',
  'B3b',
  'H1',
  'H1-empty',
  'H2',
  'B4',
  'city-level-glow',
  'D1b',
] as const;

export type EconomyGalleryScreenId = (typeof ECONOMY_GALLERY_SCREENS)[number];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DEFAULT_MONEY_FEN = 4_820_300;
const LEVEL1_MONEY_FEN = 326_000;
const BANKRUPTCY_REMAINING_SEC = 11 * 3_600 + 42 * 60;
const FOCUS_TILE = { x: 28, y: 50 } as const;
const OVERVIEW_TICK_MS = 1_200;

const ECONOMY_BUILDINGS: readonly BuildingSeedSpec[] = [
  {
    id: 3101,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 23,
    y: 49,
    w: 2,
    d: 2,
    density: 'high',
    stars: 3,
    satisfaction: 850,
    residentsByEdu: [30, 60, 50, 40],
  },
  {
    id: 3102,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 26,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 740,
    residentsByEdu: [20, 40, 20, 0],
  },
  {
    id: 3103,
    type: 'residential',
    category: 'residential',
    variant: 2,
    x: 23,
    y: 52,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
    satisfaction: 620,
    residentsByEdu: [24, 16, 0, 0],
  },
  {
    id: 3104,
    type: 'residential',
    category: 'residential',
    variant: 0,
    x: 29,
    y: 49,
    w: 2,
    d: 2,
    density: 'high',
    stars: 3,
    satisfaction: 820,
    residentsByEdu: [20, 50, 40, 30],
  },
  {
    id: 3105,
    type: 'residential',
    category: 'residential',
    variant: 1,
    x: 33,
    y: 49,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 710,
    residentsByEdu: [18, 30, 12, 0],
  },
  {
    id: 3201,
    type: 'commercial',
    category: 'retail',
    variant: 0,
    x: 26,
    y: 52,
    w: 2,
    d: 2,
    density: 'high',
    stars: 3,
    satisfaction: 780,
    jobsByStars: [80, 90, 90, 0],
  },
  {
    id: 3202,
    type: 'commercial',
    category: 'businessService',
    variant: 1,
    x: 29,
    y: 52,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 760,
    jobsByStars: [60, 80, 0, 0],
  },
  {
    id: 3301,
    type: 'industrial',
    category: 'consumerGood',
    variant: 0,
    x: 33,
    y: 57,
    w: 3,
    d: 2,
    density: 'medium',
    stars: 2,
    satisfaction: 680,
    jobsByStars: [90, 70, 0, 0],
  },
];

interface ShowcaseOptions {
  readonly metrics: UiLayoutMetrics;
  readonly level?: number;
  readonly money?: number;
  readonly xpTotal?: number;
  readonly withCityHall?: boolean;
  readonly ledgerMode?: 'positive' | 'negative' | 'empty';
  readonly inBankruptcy?: boolean;
  readonly protectionDaysLeft?: number;
  readonly canLevelUp?: boolean;
  readonly badgeGlowFrozenPhase?: number;
  readonly pendingMailCount?: number;
  readonly hasNewBuildCards?: boolean;
  readonly mailViewModel?: MailViewModel;
  readonly zoom?: number;
}

function makeFacility(
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly d: number },
): SyncFacilityObject {
  return {
    id,
    kind,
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

const ECONOMY_JOB_ASSIGNMENTS = [
  {
    residentialId: 3101,
    employerId: 3201,
    edu: 2,
    count: 140,
    transitRatioBps: 0,
    commuteMinutes: 4,
  },
  {
    residentialId: 3102,
    employerId: 3202,
    edu: 1,
    count: 68,
    transitRatioBps: 0,
    commuteMinutes: 5,
  },
  {
    residentialId: 3103,
    employerId: 3301,
    edu: 0,
    count: 28,
    transitRatioBps: 0,
    commuteMinutes: 6,
  },
  {
    residentialId: 3104,
    employerId: 3201,
    edu: 2,
    count: 120,
    transitRatioBps: 0,
    commuteMinutes: 5,
  },
  {
    residentialId: 3105,
    employerId: 3301,
    edu: 1,
    count: 44,
    transitRatioBps: 0,
    commuteMinutes: 6,
  },
] as const;

function seedEconomyCityObjects(state: CitySimState, withCityHall: boolean): void {
  addRoadLine(state, { x0: 18, y0: 48, x1: 42, y1: 48 }, 'four_lane');
  addRoadLine(state, { x0: 18, y0: 55, x1: 42, y1: 55 }, 'two_lane');
  addRoadLine(state, { x0: 22, y0: 44, x1: 22, y1: 60 }, 'two_lane');
  addRoadLine(state, { x0: 32, y0: 44, x1: 32, y1: 60 }, 'four_lane');
  addRoadLine(state, { x0: 38, y0: 44, x1: 38, y1: 60 }, 'two_lane');

  upsertFacility(
    state,
    makeFacility(801, 'utility_plant', 'groundwaterPlant', { x: 19, y: 49, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFacility(802, 'utility_plant', 'thermalPowerPlant', { x: 19, y: 56, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFacility(803, 'public_service', 'policeStation', { x: 23, y: 45, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFacility(804, 'public_service', 'elementarySchool', { x: 26, y: 45, w: 2, d: 2 }),
  );
  if (withCityHall) {
    upsertFacility(
      state,
      makeFacility(805, 'reward_building', 'city_hall', { x: 29, y: 44, w: 3, d: 3 }),
    );
  }
  for (const spec of ECONOMY_BUILDINGS) seedBuilding(state, spec);
  state.jobAssignments = ECONOMY_JOB_ASSIGNMENTS.map((item) => ({ ...item }));
}

function seedPositiveLedger(state: CitySimState): void {
  state.recentHourlyLedger.length = 0;
  const startMoney = state.money - 24 * 26_000;
  for (let h = 0; h < 24; h += 1) {
    const wave = (h % 4) * 800;
    state.recentHourlyLedger.push({
      gameHour: 100 + h,
      residentialTax: 22_000 + wave,
      commercialTax: 12_000 + Math.floor(wave / 2),
      industrialTax: 16_000 + wave,
      agriculturalTax: 2_200,
      toll: 1_200,
      roads: 9_800,
      rail: 0,
      transit: 1_800,
      utilities: 5_400,
      publicServices: 7_200,
      wasteAndPark: 0,
      rewardBuildings: 1_100,
      endMoney: startMoney + (h + 1) * 26_000 + (h % 3) * 14_000,
    });
  }
}

function seedNegativeLedger(state: CitySimState): void {
  state.recentHourlyLedger.length = 0;
  const startMoney = 260_000;
  const step = Math.round((state.money - startMoney) / 24);
  for (let h = 0; h < 24; h += 1) {
    state.recentHourlyLedger.push({
      gameHour: 100 + h,
      residentialTax: 11_000,
      commercialTax: 5_000,
      industrialTax: 6_500,
      agriculturalTax: 1_100,
      toll: 600,
      roads: 24_000,
      rail: 0,
      transit: 2_100,
      utilities: 11_000,
      publicServices: 17_500,
      wasteAndPark: 0,
      rewardBuildings: 1_600,
      endMoney: h === 23 ? state.money : startMoney + (h + 1) * step,
    });
  }
}

function createStaticMailController(vm: MailViewModel): MailController {
  const store = createStore(vm);
  return {
    store,
    getMailViewModel: () => store.get(),
    observeMailVersion: () => Promise.resolve(),
    notifyOnline: () => Promise.resolve(),
    openMailbox: () => Promise.resolve(),
    refreshMails: () => Promise.resolve(),
    markNoticeRead: () => Promise.resolve({ ok: true, source: 'local', updated: false }),
    claimLevelReward: () =>
      Promise.resolve({ ok: false, reason: 'offline', message: '效果页只读' }),
    syncLocalState: () => undefined,
    dispose: () => undefined,
  };
}

function buildSamplePendingMails(): readonly PendingMailViewItem[] {
  return [
    {
      id: 'stub_1',
      source: 'server',
      kind: 'border_stub',
      payload: { title: '云港市的铁路对着你', daysLeft: 5, targetX: 0, targetY: 40 },
      createdAt: GALLERY_FIXED_TIME - 15 * 60_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      isResolved: false,
      isClaimed: false,
      isClaiming: false,
    },
    {
      id: 'friend_1',
      source: 'server',
      kind: 'friend_request',
      payload: { title: '桃溪想加你为好友' },
      createdAt: GALLERY_FIXED_TIME - 45 * 60_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      isResolved: false,
      isClaimed: false,
      isClaiming: false,
    },
    {
      id: 'level_reward_p1_4',
      source: 'server',
      kind: 'level_reward',
      payload: { level: 4, money: 500_000 },
      createdAt: GALLERY_FIXED_TIME - HOUR_MS,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      isResolved: false,
      isClaimed: false,
      isClaiming: false,
      rewardLevel: 4,
      rewardMoney: 500_000,
    },
    {
      id: 'level_reward_p1_3',
      source: 'server',
      kind: 'level_reward',
      payload: { level: 3, money: 300_000 },
      createdAt: GALLERY_FIXED_TIME - 2 * DAY_MS,
      readAt: GALLERY_FIXED_TIME - 2 * DAY_MS,
      resolvedAt: GALLERY_FIXED_TIME - 2 * DAY_MS,
      expiresAt: GALLERY_FIXED_TIME + 28 * DAY_MS,
      isResolved: true,
      isClaimed: true,
      isClaiming: false,
      rewardLevel: 3,
      rewardMoney: 300_000,
    },
  ];
}

function makeNoticeItem(
  spec: Pick<
    NoticeMailViewItem,
    'id' | 'source' | 'kind' | 'title' | 'body' | 'targetX' | 'targetY'
  > & {
    readonly ageMs: number;
    readonly readAgeMs?: number;
  },
): NoticeMailViewItem {
  const createdAt = GALLERY_FIXED_TIME - spec.ageMs;
  const readAt = spec.readAgeMs === undefined ? null : GALLERY_FIXED_TIME - spec.readAgeMs;
  return {
    id: spec.id,
    source: spec.source,
    kind: spec.kind,
    title: spec.title,
    ...(spec.body ? { body: spec.body } : {}),
    ...(spec.targetX !== undefined && spec.targetY !== undefined
      ? { targetX: spec.targetX, targetY: spec.targetY }
      : {}),
    createdAt,
    readAt,
    isUnread: readAt === null,
    expiresAt: createdAt + 30 * DAY_MS,
  };
}

function buildSampleNoticeMails(): readonly NoticeMailViewItem[] {
  return [
    makeNoticeItem({
      id: 'local_build_1',
      source: 'local',
      kind: 'build_complete',
      title: '铁路线完工',
      targetX: 28,
      targetY: 50,
      ageMs: 2 * HOUR_MS,
    }),
    makeNoticeItem({
      id: 'notice_neighbor_1',
      source: 'server',
      kind: 'neighbor_removed',
      title: '江屿市拆了他那头的铁路',
      targetX: 0,
      targetY: 50,
      ageMs: DAY_MS,
    }),
    makeNoticeItem({
      id: 'notice_neighbor_2',
      source: 'server',
      kind: 'neighbor_connected',
      title: '江屿市接好了你的铁路',
      targetX: 0,
      targetY: 50,
      ageMs: 2 * DAY_MS,
      readAgeMs: DAY_MS,
    }),
    makeNoticeItem({
      id: 'notice_protection_1',
      source: 'server',
      kind: 'protection_ending',
      title: '保护期明天结束',
      ageMs: 3 * DAY_MS,
      readAgeMs: 2 * DAY_MS,
    }),
    makeNoticeItem({
      id: 'notice_ann_1',
      source: 'server',
      kind: 'announcement',
      title: '系统公告：维护通知',
      body: '11 月 15 日 2:00 到 3:00 停服维护。维护期间城市照常在手机上运行，联网后自动同步。',
      ageMs: 5 * DAY_MS,
      readAgeMs: 4 * DAY_MS,
    }),
  ];
}

function buildMailViewModel(empty: boolean): MailViewModel {
  if (empty) {
    return {
      pendingItems: [],
      noticeItems: [],
      pendingCount: 0,
      unreadNoticeCount: 0,
      isLoading: false,
      claimingMailIds: [],
      isOffline: false,
      mailVersion: 1,
      errorMessage: null,
    };
  }
  const pendingItems = buildSamplePendingMails();
  const noticeItems = buildSampleNoticeMails();
  return {
    pendingItems,
    noticeItems,
    pendingCount: pendingItems.filter((item) => !item.isResolved).length,
    unreadNoticeCount: noticeItems.filter((item) => item.isUnread).length,
    isLoading: false,
    claimingMailIds: [],
    isOffline: false,
    mailVersion: 3,
    errorMessage: null,
  };
}

function buildShowcaseCityState(params: {
  readonly terrain: TerrainData;
  readonly opts: ShowcaseOptions;
  readonly level: number;
  readonly money: number;
  readonly xp: number;
  readonly population: number;
}): CityScreenState {
  const { terrain, opts, level, money, xp, population } = params;
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const focus = tileToWorld(FOCUS_TILE.x, FOCUS_TILE.y, 0);
  const xpForNextLevel = computeXpForNextLevel(level);
  const protectionDaysLeft = opts.protectionDaysLeft ?? 0;

  return {
    ...base,
    city: {
      ...base.city,
      level,
      xp,
      protectedUntil: protectionDaysLeft > 0 ? GALLERY_FIXED_TIME + protectionDaysLeft * DAY_MS : 0,
    },
    terrain,
    money,
    displayMoney: money,
    logicalMoney: money,
    protectionDaysLeft,
    population,
    satisfactionTier: 'good',
    xpForNextLevel,
    netIncomeNegative: opts.ledgerMode === 'negative',
    inBankruptcyProtection: Boolean(opts.inBankruptcy),
    bankruptcyRemainingSec: opts.inBankruptcy ? BANKRUPTCY_REMAINING_SEC : 0,
    canLevelUp: opts.canLevelUp,
    badgeGlowFrozenPhase: opts.badgeGlowFrozenPhase,
    pendingMailCount: opts.pendingMailCount ?? 3,
    hasNewBuildCards: opts.hasNewBuildCards ?? false,
    clockNowMs: GALLERY_FIXED_TIME,
    initialCamera: { worldX: focus.x, worldY: focus.y, zoom: opts.zoom ?? 0.96 },
  };
}

function populateShowcaseSession(
  session: ReturnType<typeof createCitySimSession>,
  opts: ShowcaseOptions,
): void {
  const state = session.getState();
  if (opts.xpTotal !== undefined) {
    state.xpTotal = opts.xpTotal;
    state.xp = opts.xpTotal;
  }
  const hasCityHall = opts.withCityHall !== false;
  seedEconomyCityObjects(state, hasCityHall);
  if (hasCityHall) {
    setTaxRateByClass(
      state,
      { residential: 'normal', commercial: 'normal', industrial: 'high', agricultural: 'low' },
      BALANCE_CONFIG_V1,
    );
  }
  if (opts.ledgerMode === 'positive') seedPositiveLedger(state);
  else if (opts.ledgerMode === 'negative') seedNegativeLedger(state);
  if (opts.inBankruptcy) {
    state.bankruptSince = GALLERY_FIXED_TIME - 18 * 60_000;
    state.bankruptDeadline = GALLERY_FIXED_TIME + BANKRUPTCY_REMAINING_SEC * 1_000;
  }
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeServiceCoverage(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(state, BALANCE_CONFIG_V1);
  recomputeEnvironmentField(state, session.getTerrainView(), BALANCE_CONFIG_V1);
  session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, {
    zoneChanged: true,
    refreshDerived: true,
  });
}

function createEconomyShowcaseContext(opts: ShowcaseOptions) {
  const terrain = createZoneShowcaseTerrain(false);
  const level = opts.level ?? 4;
  const money = opts.money ?? DEFAULT_MONEY_FEN;
  const session = createCitySimSession({
    terrain,
    climate: terrain.header.climate,
    money,
    level,
    xp: opts.xpTotal ?? 0,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60 * 1_000,
    enableHourlyPipeline: false,
  });
  populateShowcaseSession(session, opts);

  const economyController = createEconomyController({ session, now: () => GALLERY_FIXED_TIME });
  const levelController = createLevelController({
    session,
    client: { levelUp: () => Promise.reject(new Error('效果页不发网络请求')) },
    getContext: () => ({
      cityId: 'city-demo-1',
      sessionId: 'sess-demo',
      isOnline: true,
      coastal: false,
    }),
    now: () => GALLERY_FIXED_TIME,
  });
  const mailController = createStaticMailController(
    opts.mailViewModel ?? buildMailViewModel(false),
  );
  const buildController = createBuildController({ session, nowMs: () => GALLERY_FIXED_TIME });

  const mount = (): CityScreenView => {
    const snap = session.getRenderSnapshot(GALLERY_FIXED_TIME);
    const levelVm = levelController.getLevelViewModel();
    const cityState = buildShowcaseCityState({
      terrain,
      opts,
      level,
      money,
      xp: levelVm.xp,
      population: snap.populationSummary.totalPopulation || 8_450,
    });
    return createCityScreen(opts.metrics, cityState, {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController,
      economyController,
      levelController,
      mailController,
      frozenSim: true,
      now: () => GALLERY_FIXED_TIME,
    });
  };
  return { session, buildController, levelController, mount };
}

function pressButtonByLabel(root: Container, label: string): void {
  const node = root.getChildByLabel(label, true);
  if (!(node instanceof ButtonContainer)) throw new Error(`效果页找不到按钮：${label}`);
  node.onPress.emit(node.button);
}

function buildEconomyCardScene(
  metrics: UiLayoutMetrics,
  variant: 'C1' | 'C1a' | 'C1b',
): CityScreenView {
  if (variant === 'C1a') {
    const ctx = createEconomyShowcaseContext({
      metrics,
      level: 1,
      money: LEVEL1_MONEY_FEN,
      withCityHall: false,
      ledgerMode: 'empty',
      protectionDaysLeft: 3,
    });
    const screen = ctx.mount();
    screen.openEconomyCard();
    return screen;
  }
  if (variant === 'C1b') {
    const redline = getBankruptcyRedline(4, BALANCE_CONFIG_V1);
    const negMoney = Math.min(-182_000, redline - 24_000);
    const ctx = createEconomyShowcaseContext({
      metrics,
      level: 4,
      money: negMoney,
      withCityHall: true,
      ledgerMode: 'negative',
      inBankruptcy: true,
    });
    const screen = ctx.mount();
    screen.openEconomyCard();
    return screen;
  }
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: DEFAULT_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
  });
  const screen = ctx.mount();
  screen.openEconomyCard();
  return screen;
}

function buildEconomyOverlayScene(
  metrics: UiLayoutMetrics,
  variant: 'C2' | 'C2a' | 'C2b',
): CityScreenView {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: DEFAULT_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
    zoom: variant === 'C2b' ? 0.5 : 0.96,
  });
  const screen = ctx.mount();
  if (variant === 'C2') {
    screen.openEconomyView('residentialTax');
    screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 50, SIM_MAP_SIZE));
    return screen;
  }
  if (variant === 'C2a') {
    screen.openEconomyView('roads');
    return screen;
  }
  screen.openEconomyView('toll');
  screen.tickFrame(OVERVIEW_TICK_MS);
  for (let baked = 0; baked < TOTAL_CHUNKS; baked += MAX_BAKE_PER_FRAME) {
    screen.tickFrame(16);
  }
  return screen;
}

function buildLevelCardScene(metrics: UiLayoutMetrics, maxLevel: boolean): CityScreenView {
  const lv5Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[4];
  const lv10Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[9];
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: maxLevel ? 10 : 4,
    xpTotal: maxLevel ? lv10Threshold : lv5Threshold + 500,
    canLevelUp: !maxLevel,
    withCityHall: true,
    ledgerMode: 'positive',
  });
  const screen = ctx.mount();
  screen.openLevelCard();
  const vm = ctx.levelController.getLevelViewModel();
  const firstUnlock = (maxLevel ? vm.currentLevelUnlocks : vm.nextUnlocks)[0];
  if (firstUnlock) pressButtonByLabel(screen.view, `level-unlock-item-${firstUnlock.id}`);
  return screen;
}

function buildRitualScene(
  metrics: UiLayoutMetrics,
  params: { readonly level: number; readonly rewardGranted: boolean; readonly progress: number },
): CityScreenView {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: params.level,
    withCityHall: true,
    ledgerMode: 'positive',
    pendingMailCount: params.rewardGranted ? 3 : 1,
  });
  const screen = ctx.mount();
  const ritualUnlocks = listUnlocksAtLevel(params.level, {
    climate: 'temperate',
    coastal: false,
    ritualOnly: true,
  });
  screen.openLevelUpRitual({
    level: params.level,
    ritualUnlocks,
    rewardGranted: params.rewardGranted,
    pendingMailCountBefore: params.rewardGranted ? 3 : 1,
    initialProgress: params.progress,
    paused: true,
  });
  return screen;
}

function buildMailScene(
  metrics: UiLayoutMetrics,
  variant: 'H1' | 'H1-empty' | 'H2',
): CityScreenView {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    withCityHall: true,
    ledgerMode: 'positive',
    mailViewModel: buildMailViewModel(variant === 'H1-empty'),
    pendingMailCount: variant === 'H1-empty' ? 0 : 3,
  });
  const screen = ctx.mount();
  screen.openMailScreen(variant === 'H2' ? 'notice' : 'pending');
  if (variant === 'H2') {
    pressButtonByLabel(screen.view, 'mail-notice-btn-notice_ann_1');
  }
  return screen;
}

function buildBankruptBuildScene(metrics: UiLayoutMetrics): CityScreenView {
  const redline = getBankruptcyRedline(4, BALANCE_CONFIG_V1);
  const negMoney = Math.min(-182_000, redline - 24_000);
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: negMoney,
    withCityHall: true,
    ledgerMode: 'negative',
    inBankruptcy: true,
    zoom: 0.94,
  });
  ctx.buildController.selectTool('police_station');
  ctx.buildController.setFacilityPlacementAnchor(36, 49);
  return ctx.mount();
}

function buildLevelGlowScene(metrics: UiLayoutMetrics): CityScreenView {
  const lv5Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[4];
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    xpTotal: lv5Threshold + 200,
    canLevelUp: true,
    badgeGlowFrozenPhase: 0.5,
    pendingMailCount: 3,
    hasNewBuildCards: true,
    withCityHall: true,
    ledgerMode: 'positive',
  });
  return ctx.mount();
}

function buildNewTagTrayScene(metrics: UiLayoutMetrics): CityScreenView {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 3,
    withCityHall: true,
    ledgerMode: 'positive',
    hasNewBuildCards: true,
  });
  ctx.buildController.openTray('services');
  return ctx.mount();
}

const SCENES: Readonly<
  Record<EconomyGalleryScreenId, (metrics: UiLayoutMetrics) => CityScreenView>
> = {
  C1: (metrics) => buildEconomyCardScene(metrics, 'C1'),
  C1a: (metrics) => buildEconomyCardScene(metrics, 'C1a'),
  C1b: (metrics) => buildEconomyCardScene(metrics, 'C1b'),
  C2: (metrics) => buildEconomyOverlayScene(metrics, 'C2'),
  C2a: (metrics) => buildEconomyOverlayScene(metrics, 'C2a'),
  C2b: (metrics) => buildEconomyOverlayScene(metrics, 'C2b'),
  C5: (metrics) => buildLevelCardScene(metrics, true),
  'C5-mid': (metrics) => buildLevelCardScene(metrics, false),
  'B3-0': (metrics) => buildRitualScene(metrics, { level: 5, rewardGranted: true, progress: 0 }),
  'B3-45': (metrics) =>
    buildRitualScene(metrics, { level: 5, rewardGranted: true, progress: 0.45 }),
  'B3-80': (metrics) => buildRitualScene(metrics, { level: 5, rewardGranted: true, progress: 0.8 }),
  B3: (metrics) => buildRitualScene(metrics, { level: 5, rewardGranted: true, progress: 1 }),
  B3b: (metrics) => buildRitualScene(metrics, { level: 3, rewardGranted: false, progress: 1 }),
  H1: (metrics) => buildMailScene(metrics, 'H1'),
  'H1-empty': (metrics) => buildMailScene(metrics, 'H1-empty'),
  H2: (metrics) => buildMailScene(metrics, 'H2'),
  B4: buildBankruptBuildScene,
  'city-level-glow': buildLevelGlowScene,
  D1b: buildNewTagTrayScene,
};

/** 构造经济、等级与站内信效果页场景。 */
export function buildEconomyGalleryShowcase(
  screenId: EconomyGalleryScreenId,
  metrics: UiLayoutMetrics,
): Container {
  const { view } = SCENES[screenId](metrics);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
