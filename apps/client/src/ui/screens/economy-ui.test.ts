import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  encodeZoneType,
  getBankruptcyRedline,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Text } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createEconomyController } from '../../game/economy-controller';
import type { CityScreenState } from '../../game/start-flow';
import { EconomyOverlay } from '../../render/economy-overlay';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { tokens } from '../tokens';
import { createMoneyPill } from './city-hud';
import { createCityScreen } from './city-screen';
import { createEconomyMiniCard } from './economy-card';
import type { UiLayoutMetrics } from './types';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const BASE_TIME = 1_730_000_000_000;

function makeTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 202,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  const money = overrides.money ?? 2_000_000;
  return {
    screen: 'city',
    city: {
      cityId: 'city-econ-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level: 4,
      xp: 120,
      money,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: BASE_TIME,
      clockOrigin: BASE_TIME,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
    },
    sessionId: 'sess-econ',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money,
    displayMoney: money,
    logicalMoney: money,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 420,
    satisfactionTier: 'good',
    xpForNextLevel: 1_500,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: BASE_TIME,
    ...overrides,
  };
}

function seedCityForEconomy(
  session: ReturnType<typeof createCitySimSession>,
  opts: { readonly withCityHall?: boolean; readonly withLedger?: boolean } = {},
): void {
  const state = session.getState();
  const roadTiles: number[] = [];
  for (let x = 20; x <= 32; x += 1) roadTiles.push(tileIndexOf(x, 40, SIM_MAP_SIZE));
  addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: roadTiles, status: 'active' });

  const res: SyncBuilding = {
    id: 301,
    type: 'residential',
    anchorX: 22,
    anchorY: 41,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [30, 30, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
  const com: SyncBuilding = {
    ...res,
    id: 302,
    type: 'commercial',
    anchorX: 25,
    anchorY: 41,
    category: 'commercial',
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [20, 20, 0, 0],
  };
  upsertBuilding(state, res);
  upsertBuilding(state, com);
  state.jobAssignments.push({
    residentialId: 301,
    employerId: 302,
    edu: 0,
    count: 40,
    transitRatioBps: 0,
    commuteMinutes: 5,
  });

  if (opts.withCityHall) {
    const hall: SyncFacilityObject = {
      id: 401,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 28,
      anchorY: 37,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    };
    upsertFacility(state, hall);
  }
  if (opts.withLedger) {
    state.recentHourlyLedger.push(
      {
        gameHour: 10,
        residentialTax: 4_000,
        commercialTax: 2_500,
        industrialTax: 1_500,
        agriculturalTax: 500,
        toll: 200,
        roads: 2_000,
        rail: 0,
        transit: 0,
        utilities: 1_200,
        publicServices: 800,
        wasteAndPark: 0,
        rewardBuildings: 0,
        endMoney: state.money + 20_000,
      },
      {
        gameHour: 11,
        residentialTax: 4_200,
        commercialTax: 2_600,
        industrialTax: 1_400,
        agriculturalTax: 400,
        toll: 200,
        roads: 2_200,
        rail: 0,
        transit: 0,
        utilities: 1_300,
        publicServices: 900,
        wasteAndPark: 0,
        rewardBuildings: 0,
        endMoney: state.money,
      },
    );
  }
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  session.notifyStateMutated(undefined, BASE_TIME, { zoneChanged: true, refreshDerived: true });
}

describe('顶栏资金状态、C1/C1a/C1b 经济小卡、C2/C2a/C2b 地图着色与调税反馈', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('顶栏资金 < 0 时数字变灰，破产保护时角上挂沙漏倒计时且不拉宽资金胶囊', () => {
    const posPill = createMoneyPill(182_000, false);
    const posText = findByLabel(posPill.view, 'city-money-text') as Text | null;
    expect(posText?.style.fill).toBe(tokens.color.textPrimary);
    expect(findByLabel(posPill.view, 'city-bankruptcy-badge')).toBeNull();

    const negPill = createMoneyPill(-182_000, true, undefined, {
      inProtection: true,
      remainingSec: 11 * 3_600 + 42 * 60,
    });
    const negText = findByLabel(negPill.view, 'city-money-text') as Text | null;
    expect(negText?.style.fill).toBe(tokens.color.netNegGray);
    expect(findByLabel(negPill.view, 'city-bankruptcy-badge')).not.toBeNull();
    expect(collectTexts(negPill.view)).toContain('11 时 42 分');

    const widthBeforeUpdate = negPill.getWidth();
    negPill.updateBankruptcy(true, 12 * 60 + 5);
    expect(collectTexts(negPill.view)).toContain('12:05');
    expect(negPill.getWidth()).toBe(widthBeforeUpdate);

    negPill.update(50_000);
    negPill.updateBankruptcy(false, 0);
    expect(negText?.style.fill).toBe(tokens.color.textPrimary);
    expect(findByLabel(negPill.view, 'city-bankruptcy-badge')).toBeNull();
    posPill.view.destroy({ children: true });
    negPill.view.destroy({ children: true });
  });

  it('C1a 1 级无历史不画空图表且仅显示统一总税率拨钮；建好市政厅后 C1 展示四类税率拨钮', () => {
    const terrain = makeTerrain();
    const lv1Session = createCitySimSession({ terrain, level: 1, money: 326_000 });
    const lv1Ctrl = createEconomyController({ session: lv1Session, now: () => BASE_TIME });
    const onSetTax = vi.fn();

    const c1a = createEconomyMiniCard({
      viewModel: lv1Ctrl.getEconomyViewModel(BASE_TIME),
      cityLevel: 1,
      isOnline: true,
      anchorY: 120,
      viewportWidth: 390,
      instant: true,
      onOpenOverlay: () => undefined,
      onSetTaxTier: onSetTax,
      onPressWatchVideo: () => undefined,
    });
    expect(findByLabel(c1a.view, 'economy-chart-section')).toBeNull();
    expect(findByLabel(c1a.view, 'economy-tax-row-all')).not.toBeNull();
    expect(findByLabel(c1a.view, 'economy-tax-row-residential')).toBeNull();
    pressButton(findByLabel(c1a.view, 'tax-toggle-all-high') as ButtonContainer);
    expect(onSetTax).toHaveBeenCalledWith('all', 'high');
    c1a.destroy();

    const lv4Session = createCitySimSession({ terrain, level: 4, money: 4_820_300 });
    seedCityForEconomy(lv4Session, { withCityHall: true, withLedger: true });
    const lv4Ctrl = createEconomyController({ session: lv4Session, now: () => BASE_TIME });
    const c1 = createEconomyMiniCard({
      viewModel: lv4Ctrl.getEconomyViewModel(BASE_TIME),
      cityLevel: 4,
      isOnline: false,
      anchorY: 120,
      viewportWidth: 390,
      instant: true,
      onOpenOverlay: () => undefined,
      onSetTaxTier: onSetTax,
      onPressWatchVideo: () => undefined,
    });
    expect(findByLabel(c1.view, 'economy-chart-section')).not.toBeNull();
    expect(findByLabel(c1.view, 'economy-tax-row-all')).toBeNull();
    expect(findByLabel(c1.view, 'economy-tax-row-residential')).not.toBeNull();
    expect(findByLabel(c1.view, 'economy-tax-row-commercial')).not.toBeNull();
    expect(findByLabel(c1.view, 'economy-tax-row-industrial')).not.toBeNull();
    expect(findByLabel(c1.view, 'economy-tax-row-agricultural')).not.toBeNull();
    // 断网时看视频领钱按钮置灰并带断网图标
    expect(findByLabel(c1.view, 'economy-video-offline-badge')).not.toBeNull();
    expect((findByLabel(c1.view, 'economy-video-money-btn') as ButtonContainer).enabled).toBe(
      false,
    );
    c1.destroy();
  });

  it('C1b 资金为负且处于破产保护时画出橙色虚线红线与沙漏倒计时（红线不标数字）', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: -250_000 });
    seedCityForEconomy(session, { withCityHall: true, withLedger: true });
    const state = session.getState();
    state.bankruptSince = BASE_TIME - 18 * 60_000;
    state.bankruptDeadline = BASE_TIME + (11 * 3_600 + 42 * 60) * 1_000;

    const ctrl = createEconomyController({ session, now: () => BASE_TIME });
    const vm = ctrl.getEconomyViewModel(BASE_TIME);
    const c1b = createEconomyMiniCard({
      viewModel: vm,
      cityLevel: 4,
      isOnline: true,
      anchorY: 120,
      viewportWidth: 390,
      instant: true,
      onOpenOverlay: () => undefined,
      onSetTaxTier: () => undefined,
      onPressWatchVideo: () => undefined,
    });
    expect(findByLabel(c1b.view, 'economy-chart-redline')).not.toBeNull();
    expect(findByLabel(c1b.view, 'economy-chart-hourglass')).not.toBeNull();
    const texts = collectTexts(c1b.view).join(' ');
    expect(texts).toContain('11 时 42 分');
    expect(texts).not.toContain(String(vm.redline));
    c1b.destroy();
  });

  it('在 CityScreen 中点击 C1 收支分段进入 C2 / C2a / C2b，左上角返回回到 C1，调税触发地图反馈', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 2_000_000 });
    seedCityForEconomy(session, { withCityHall: true, withLedger: true });
    const econCtrl = createEconomyController({ session, now: () => BASE_TIME });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      economyController: econCtrl,
      frozenSim: false,
      now: () => BASE_TIME,
    });

    // 点顶栏资金打开 C1
    pressButton(findByLabel(screen.view, 'city-money-pill') as ButtonContainer);
    expect(findByLabel(screen.view, 'economy-mini-card')).not.toBeNull();

    // 调住宅税率 → 更新状态并触发地图反馈（不报错）
    pressButton(findByLabel(screen.view, 'tax-toggle-residential-high') as ButtonContainer);
    expect(session.getState().taxByClass.residential).toBe('high');

    // 点收入住宅税分段 → 进入 C2
    pressButton(
      findByLabel(screen.view, 'economy-segment-income-residentialTax') as ButtonContainer,
    );
    expect(screen.getEconomyViewCategory()).toBe('residentialTax');
    expect(findByLabel(screen.view, 'economy-view-root')).not.toBeNull();
    expect(findByLabel(screen.view, 'economy-view-legend')).not.toBeNull();
    expect(collectTexts(screen.view).join(' ')).toContain('住宅税');

    // 点左上返回 → 回到 C1
    pressButton(findByLabel(screen.view, 'economy-view-back') as ButtonContainer);
    expect(screen.getEconomyViewCategory()).toBeNull();
    expect(findByLabel(screen.view, 'economy-mini-card')).not.toBeNull();

    // 点支出道路维护分段 → 进入 C2a
    pressButton(findByLabel(screen.view, 'economy-segment-expense-roads') as ButtonContainer);
    expect(screen.getEconomyViewCategory()).toBe('roads');
    expect(collectTexts(screen.view).join(' ')).toContain('道路维护');
    pressButton(findByLabel(screen.view, 'economy-view-back') as ButtonContainer);
    expect(findByLabel(screen.view, 'economy-mini-card')).not.toBeNull();

    // 直接进入 C2b 过路费视图（#36 前无过路费数据优雅空态）
    screen.openEconomyView('toll');
    expect(screen.getEconomyViewCategory()).toBe('toll');
    expect(findByLabel(screen.view, 'economy-view-empty-hint')).not.toBeNull();
    expect(collectTexts(screen.view).join(' ')).toContain('过路费');
    screen.destroy();
  });

  it('EconomyOverlay 渲染层仅使用 2 个 Graphics 容器（零逐格 Sprite）并正确响应动画开关', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 2_000_000 });
    seedCityForEconomy(session, { withCityHall: true, withLedger: true });
    const econCtrl = createEconomyController({ session, now: () => BASE_TIME });

    const overlay = new EconomyOverlay(terrain);
    expect(overlay.view.children).toHaveLength(2);
    overlay.setSnapshot(session.getRenderSnapshot(BASE_TIME));
    const overlayData = econCtrl.getEconomyOverlayData('residentialTax');
    overlay.setOverlayData(overlayData);
    // 相同引用短路，不重复清屏重绘
    overlay.setOverlayData(overlayData);
    expect(overlay.getStats()).toMatchObject({
      activeCategory: 'residentialTax',
      highlightedBuildingCount: 1,
    });

    const feedbackLayer = overlay.view.children[1];
    overlay.triggerTaxFeedback(['residential'], 'high');
    expect(overlay.getStats().activeTaxFeedbackCount).toBe(1);
    expect(feedbackLayer?.y).toBe(0);
    expect(feedbackLayer?.alpha).toBe(1);
    overlay.tick(450);
    expect(feedbackLayer?.y).toBeLessThan(0);
    expect(feedbackLayer?.alpha).toBeLessThan(1);
    overlay.tick(500);
    expect(overlay.getStats().activeTaxFeedbackCount).toBe(0);
    expect(feedbackLayer?.y).toBe(0);
    expect(feedbackLayer?.alpha).toBe(1);

    // 冻结模式关闭调税浮动动画
    overlay.setFrozenTimeMs(0);
    overlay.triggerTaxFeedback(['residential'], 'low');
    expect(overlay.getStats().activeTaxFeedbackCount).toBe(0);
    overlay.destroy();
  });

  it('破产保护写入状态后外部 HUD 刷新不擦除沙漏、不回滚本地经验，建造模式与 C1/C5 小卡同步避让', () => {
    const terrain = makeTerrain();
    const lv4Start = BALANCE_CONFIG_V1.experience.levelThresholds[3];
    const redline = getBankruptcyRedline(4, BALANCE_CONFIG_V1);
    const session = createCitySimSession({
      terrain,
      level: 4,
      xp: lv4Start + 1_000,
      xpTotal: lv4Start + 1_000,
      money: redline - 50_000,
    });
    seedCityForEconomy(session, { withCityHall: true, withLedger: true });
    const simState = session.getState();
    simState.bankruptSince = BASE_TIME - 60_000;
    simState.bankruptDeadline = BASE_TIME + 3_600_000;

    const econCtrl = createEconomyController({ session, now: () => BASE_TIME });
    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, {
        money: redline - 50_000,
        displayMoney: redline - 50_000,
        logicalMoney: redline - 50_000,
        city: {
          ...makeCityState(terrain).city,
          level: 4,
          xp: lv4Start + 1_000,
          xpTotal: lv4Start + 1_000,
        },
      }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        economyController: econCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );

    // 推进 1 秒：stepSecondTick 将破产保护同步回 rt.state 与顶栏
    screen.tickFrame(1_000);
    expect(findByLabel(screen.view, 'city-bankruptcy-badge')).not.toBeNull();

    // 模拟本地涨经验到 lv4Start + 5_000
    simState.xp = lv4Start + 5_000;
    simState.xpTotal = lv4Start + 5_000;

    // 外部同步 HUD 刷新（未携带 inBankruptcyProtection 且携带旧 xp）
    screen.updateHud(
      makeCityState(terrain, {
        money: redline - 50_000,
        displayMoney: redline - 49_000,
        logicalMoney: redline - 50_000,
        pendingBatchCount: 1,
        isSyncing: true,
        city: {
          ...makeCityState(terrain).city,
          level: 4,
          xp: lv4Start + 1_000,
          xpTotal: lv4Start + 1_000,
        },
      }),
    );

    // 沙漏不被擦除，且本地已涨的 xp 不被回滚
    expect(findByLabel(screen.view, 'city-bankruptcy-badge')).not.toBeNull();
    expect(session.getState().xpTotal).toBe(lv4Start + 5_000);
    expect(session.getState().xp).toBe(lv4Start + 5_000);

    // 打开 C1 资金小卡，验证断网/连网切换时实时更新看视频按钮置灰状态，且破产态锚点下移避让
    screen.openEconomyCard();
    const c1Card = findByLabel(screen.view, 'economy-mini-card');
    expect(c1Card).not.toBeNull();
    const bankruptY = c1Card?.children[0]?.y ?? 0;

    screen.updateHud(
      makeCityState(terrain, {
        money: redline - 50_000,
        displayMoney: redline - 50_000,
        logicalMoney: redline - 50_000,
        offline: true,
        connectionStatus: 'offline',
      }),
    );
    expect(findByLabel(screen.view, 'economy-video-offline-badge')).not.toBeNull();
    expect((findByLabel(screen.view, 'economy-video-money-btn') as ButtonContainer).enabled).toBe(
      false,
    );

    // 切回在线后看视频按钮立即恢复可点
    screen.updateHud(
      makeCityState(terrain, {
        money: redline - 50_000,
        displayMoney: redline - 50_000,
        logicalMoney: redline - 50_000,
        offline: false,
        connectionStatus: 'online',
      }),
    );
    expect(findByLabel(screen.view, 'economy-video-offline-badge')).toBeNull();
    expect((findByLabel(screen.view, 'economy-video-money-btn') as ButtonContainer).enabled).toBe(
      true,
    );

    // 进入建造模式：顶部资金格正常显示破产沙漏倒计时
    screen.buildHost?.buildController.selectTool('two_lane');
    const buildMoneyPill = findByLabel(screen.view, 'build-money-pill');
    expect(buildMoneyPill).not.toBeNull();
    expect(
      buildMoneyPill ? findByLabel(buildMoneyPill, 'city-bankruptcy-badge') : null,
    ).not.toBeNull();

    // 解除破产保护后再开 C1，小卡锚点回升 16px
    screen.buildHost?.buildController.exitBuildMode();
    simState.bankruptSince = null;
    simState.bankruptDeadline = null;
    screen.tickFrame(1_000);
    screen.openEconomyCard();
    const normalY = findByLabel(screen.view, 'economy-mini-card')?.children[0]?.y ?? 0;
    expect(bankruptY - normalY).toBe(16);

    screen.destroy();
  });

  it('C2/C2a/C2b 经济着色视图点目标对象冒气泡，点空地、空分区与非目标对象不响应', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 2_000_000 });
    seedCityForEconomy(session, { withCityHall: true, withLedger: true });
    // 在 (20, 42) 铺一块空住宅分区格（无建筑）
    const emptyZoneTile = tileIndexOf(20, 42, SIM_MAP_SIZE);
    session.getState().zoneGrid[emptyZoneTile] = encodeZoneType('residential');
    const econCtrl = createEconomyController({ session, now: () => BASE_TIME });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      economyController: econCtrl,
      frozenSim: true,
      now: () => BASE_TIME,
    });
    const host = screen.buildHost;
    expect(host).not.toBeNull();
    if (!host) return;

    const tap = (tileX: number, tileY: number) => ({
      tileX,
      tileY,
      screenX: 195,
      screenY: 422,
      worldX: 0,
      worldY: 0,
      inEdgeGuardZone: false,
    });

    // 1. C2 住宅税视图：点空地、空分区、商业楼、道路均不冒气泡；点目标住宅楼 (22, 41) 冒气泡
    screen.openEconomyView('residentialTax');
    const resOverlay = econCtrl.getEconomyOverlayData('residentialTax');
    expect(host.handleEconomyMapTap(tap(10, 10), resOverlay)).toBe(false);
    expect(host.handleEconomyMapTap(tap(20, 42), resOverlay)).toBe(false);
    expect(host.handleEconomyMapTap(tap(25, 41), resOverlay)).toBe(false);
    expect(host.handleEconomyMapTap(tap(22, 40), resOverlay)).toBe(false);
    expect(host.bubbleLayer.children).toHaveLength(0);

    expect(host.handleEconomyMapTap(tap(22, 41), resOverlay)).toBe(true);
    expect(host.bubbleLayer.children.length).toBeGreaterThan(0);
    host.dismissOverlay();

    // 2. C2a 道路维护视图：点住宅楼和空地不响应；点道路格 (22, 40) 冒道路气泡
    screen.openEconomyView('roads');
    const roadOverlay = econCtrl.getEconomyOverlayData('roads');
    expect(host.handleEconomyMapTap(tap(10, 10), roadOverlay)).toBe(false);
    expect(host.handleEconomyMapTap(tap(22, 41), roadOverlay)).toBe(false);
    expect(host.bubbleLayer.children).toHaveLength(0);

    expect(host.handleEconomyMapTap(tap(22, 40), roadOverlay)).toBe(true);
    expect(host.bubbleLayer.children.length).toBeGreaterThan(0);
    host.dismissOverlay();

    // 3. C2b 过路费空态：点空地、住宅、道路均不响应
    screen.openEconomyView('toll');
    const tollOverlay = econCtrl.getEconomyOverlayData('toll');
    expect(host.handleEconomyMapTap(tap(10, 10), tollOverlay)).toBe(false);
    expect(host.handleEconomyMapTap(tap(22, 41), tollOverlay)).toBe(false);
    expect(host.handleEconomyMapTap(tap(22, 40), tollOverlay)).toBe(false);
    expect(host.bubbleLayer.children).toHaveLength(0);

    screen.destroy();
  });
});
