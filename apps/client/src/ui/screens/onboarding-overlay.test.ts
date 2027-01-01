import type { BorderPairView, BorderPortView, EdgeDirection } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  upsertBuilding,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBorderController } from '../../game/border-controller';
import {
  makeMemoryTestStorage,
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
} from '../../game/border-test-helpers';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createOnboardingController, TUTORIAL_STEP } from '../../game/onboarding-controller';
import type { CityScreenState } from '../../game/start-flow';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createCityHud } from './city-hud';
import { createCityScreen } from './city-screen';
import { ONBOARDING_OUTRO_DURATION_MS } from './onboarding-map-guide';
import { createDocumentModal } from './privacy-screen';
import { createTutorialDemoScreen } from './tutorial-demo-screen';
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

const NOW_MS = 1_730_000_000_000;
const DAY_MS = 86_400_000;

function makeRiverTerrain(withNavigableRiver = true): TerrainData {
  const golden = createGoldenTestTerrain();
  const navigableBits = new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8));
  if (withNavigableRiver) {
    for (let idx = 0; idx < golden.surface.length; idx += 1) {
      if (((golden.surface[idx] ?? 0) & TERRAIN_SURFACE.WATER_MASK) === TERRAIN_SURFACE.RIVER) {
        navigableBits[idx >> 3] = (navigableBits[idx >> 3] ?? 0) | (1 << (idx & 7));
      }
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
      seed: 4101,
      salt: 0,
      terrainScore: 85,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits,
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  const level = overrides.city?.level ?? 1;
  return {
    screen: 'city',
    city: {
      cityId: 'city-onb-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level,
      xp: 0,
      xpTotal: 0,
      money: 3_500_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: NOW_MS + 3 * DAY_MS,
      createdAt: NOW_MS,
      clockOrigin: NOW_MS,
      syncSeq: 0,
      terrainFileId: 't-onb',
      terrainCacheKey: 'k-onb',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
      ...overrides.city,
    },
    sessionId: 'sess-onb',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money: 3_500_000,
    displayMoney: 3_500_000,
    logicalMoney: 3_500_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 3,
    population: 0,
    satisfactionTier: 'normal',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[level] ?? 0,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: NOW_MS,
    ...overrides,
  };
}

function makeIncomingPair(edge: EdgeDirection): BorderPairView {
  const port: BorderPortView = makeTestBorderPort({
    cell: 120,
    ourSide: makeTestBorderSide({ state: 'running', deadline: NOW_MS + 5 * DAY_MS }),
    neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
  });
  return makeTestBorderPair({
    pairId: `pair_${edge}`,
    edge,
    neighborSlotId: `slot_${edge}`,
    neighborCityId: `city_${edge}`,
    neighborName: '云港市',
    neighborAvatarId: 2,
    neighborProtectedUntil: 0,
    ports: { rail: port },
  });
}

describe('工作单元 4 UI：跳过按钮排布、A3/A3b/A3c 引导层、结束河船动效与首次“去接上”提示', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('city-hud 引导期间右侧竖排为 信封 → 跳过 → 我的城市，第二行胶囊位置保持不变且触控区 ≥ 44px', () => {
    const terrain = makeRiverTerrain();
    const hud = createCityHud(METRICS, makeCityState(terrain), {
      year: 1,
      month: 1,
      day: 1,
      hour: 14,
      minute: 0,
      isNight: false,
    });
    const row2 = findByLabel(hud.view, 'city-hud-row2');
    const mailBtn = findByLabel(hud.view, 'city-mail-button');
    const skipBtn = findByLabel(hud.view, 'city-onboarding-skip-button');
    const myCitiesBtn = findByLabel(hud.view, 'city-my-cities-button');
    expect(row2).not.toBeNull();
    expect(mailBtn).not.toBeNull();
    expect(skipBtn).not.toBeNull();
    expect(myCitiesBtn).not.toBeNull();
    if (!row2 || !mailBtn || !skipBtn || !myCitiesBtn) return;

    const row2Before = { x: row2.x, y: row2.y };
    const myCitiesNormalY = myCitiesBtn.y;
    expect(skipBtn.visible).toBe(false);

    hud.setOnboardingSkipVisible(true);
    expect(skipBtn.visible).toBe(true);
    expect(skipBtn.y).toBeGreaterThan(mailBtn.y);
    expect(myCitiesBtn.y).toBeGreaterThan(skipBtn.y);
    expect(myCitiesBtn.y).toBeGreaterThan(myCitiesNormalY);
    expect({ x: row2.x, y: row2.y }).toEqual(row2Before);
    expect((skipBtn.hitArea as Rectangle).height).toBeGreaterThanOrEqual(44);

    // 锚点查询覆盖 4 个目标
    expect(hud.getOnboardingTargetRect('build_button')).not.toBeNull();
    expect(hud.getOnboardingTargetRect('level_badge')).not.toBeNull();
    expect(hud.getOnboardingTargetRect('mail_button')).not.toBeNull();
    expect(hud.getOnboardingTargetRect('skip_button')).not.toBeNull();

    // 引导结束后恢复我的城市原位
    hud.setOnboardingSkipVisible(false);
    expect(skipBtn.visible).toBe(false);
    expect(myCitiesBtn.y).toBe(myCitiesNormalY);
    hud.view.destroy({ children: true });
  });

  it('A3 遮罩挖空放行建造按钮与跳过按钮、拦截其余区域，并支持跳过二次确认取消与确认', () => {
    const terrain = makeRiverTerrain();
    const session = createCitySimSession({ terrain, level: 1, money: 3_500_000 });
    const onGuideEnd = vi.fn();
    const onboardingController = createOnboardingController({
      terrain,
      getState: () => session.getState(),
      onGuideEnd,
    });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      onboardingController,
      frozenSim: true,
      now: () => NOW_MS,
    });

    const scrim = findByLabel(screen.view, 'onboarding-dimmed-scrim') as Graphics | null;
    expect(scrim).not.toBeNull();
    if (!scrim?.hitArea) return;
    const hitArea = scrim.hitArea;
    // 屏幕空白处被遮罩拦截
    expect(hitArea.contains(195, 420)).toBe(true);
    // 建造按钮与跳过按钮挖空区放行真实点击
    const buildBtn = findByLabel(screen.view, 'city-dock-build');
    const skipBtn = findByLabel(screen.view, 'city-onboarding-skip-button');
    expect(buildBtn).not.toBeNull();
    expect(skipBtn).not.toBeNull();
    if (buildBtn && skipBtn) {
      expect(hitArea.contains(buildBtn.x + 28, buildBtn.y + 28)).toBe(false);
      expect(hitArea.contains(skipBtn.x + 26, skipBtn.y + 18)).toBe(false);
    }

    // 点跳过弹出二次确认卡；点“接着学”关闭并保持引导激活
    pressButton(skipBtn as ButtonContainer);
    expect(findByLabel(screen.view, 'onboarding-skip-confirm-card')).not.toBeNull();
    expect(collectTexts(screen.view)).toContain('跳过新手引导?');
    expect(collectTexts(screen.view)).toContain('设置里可以重看');

    pressButton(findByLabel(screen.view, 'onboarding-skip-continue-btn') as ButtonContainer);
    expect(findByLabel(screen.view, 'onboarding-skip-confirm-card')).toBeNull();
    expect(onboardingController.getViewModel().active).toBe(true);

    // 再次点跳过并确认“跳过”：写入 SKIPPED、撤除遮罩并进入河船结束动效
    pressButton(findByLabel(screen.view, 'city-onboarding-skip-button') as ButtonContainer);
    pressButton(findByLabel(screen.view, 'onboarding-skip-confirm-btn') as ButtonContainer);
    expect(onboardingController.getViewModel().tutorialStep).toBe(TUTORIAL_STEP.SKIPPED);
    expect(onboardingController.getViewModel().outroActive).toBe(true);
    expect(findByLabel(screen.view, 'onboarding-dimmed-scrim')).toBeNull();
    expect(findByLabel(screen.view, 'onboarding-guide-banner')).toBeNull();

    // 推进 2,400 ms 播完河船动效后触发一次 guide_end 回调
    screen.tickFrame(ONBOARDING_OUTRO_DURATION_MS + 100);
    expect(onboardingController.getViewModel().outroActive).toBe(false);
    expect(onGuideEnd).toHaveBeenCalledTimes(1);

    screen.destroy();
    onboardingController.dispose();
  });

  it('A3c 推荐路线引导 + 确认画路推进至第 2 步，以及结束河船 0.0 / 0.5 / 1.0 关键帧与无河优雅降级', () => {
    const terrain = makeRiverTerrain(true);
    const session = createCitySimSession({ terrain, level: 1, money: 3_500_000 });
    const onboardingController = createOnboardingController({
      terrain,
      getState: () => session.getState(),
    });
    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      onboardingController,
      frozenSim: true,
      now: () => NOW_MS,
    });

    // 点建造打开托盘，选两车道进入 A3c 地图引导态
    pressButton(findByLabel(screen.view, 'city-dock-build') as ButtonContainer);
    expect(onboardingController.getViewModel().spotlightTarget).toBe('tool_two_lane');

    screen.buildHost?.buildController.selectTool('two_lane');
    expect(onboardingController.getViewModel().maskMode).toBe('map_guided');
    expect(findByLabel(screen.view, 'onboarding-dimmed-scrim')).toBeNull();
    expect(findByLabel(screen.view, 'onboarding-map-pointer')?.visible).toBe(true);
    expect(findByLabel(screen.view, 'onboarding-build-skip-button')).not.toBeNull();

    // 在推荐路附近拖画并点 ✓ 确认，自动推进至 WATER_PLANT
    const rec = onboardingController.getRecommendedRoad();
    expect(rec).not.toBeNull();
    if (rec && screen.buildHost) {
      screen.buildHost.buildController.beginStroke(rec.start.x, rec.start.y);
      screen.buildHost.buildController.updateStroke(rec.end.x, rec.end.y);
      screen.buildHost.buildController.endStroke();
      pressButton(findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer);
      expect(onboardingController.getViewModel().tutorialStep).toBe(TUTORIAL_STEP.WATER_PLANT);
    }

    // 关键帧 0.0 / 0.5 / 1.0 暂停控制
    screen.setOnboardingOutroPaused(true);
    onboardingController.confirmSkip();
    for (const k of [0, 0.5, 1]) {
      screen.setOnboardingOutroProgress(k);
      expect(findByLabel(screen.view, 'onboarding-outro-boat')).not.toBeNull();
    }
    screen.destroy();
    onboardingController.dispose();

    // 无通航河格地形：结束动效不抛错且正常收尾
    const dryTerrain = makeRiverTerrain(false);
    const drySession = createCitySimSession({ terrain: dryTerrain, level: 1, money: 3_500_000 });
    const onDryEnd = vi.fn();
    const dryCtrl = createOnboardingController({
      terrain: dryTerrain,
      getState: () => drySession.getState(),
      onGuideEnd: onDryEnd,
    });
    const dryScreen = createCityScreen(METRICS, makeCityState(dryTerrain), {
      onRetryTerrain: () => undefined,
      simSession: drySession,
      onboardingController: dryCtrl,
      frozenSim: true,
      now: () => NOW_MS,
    });
    dryCtrl.confirmSkip();
    dryScreen.tickFrame(ONBOARDING_OUTRO_DURATION_MS + 50);
    expect(onDryEnd).toHaveBeenCalledTimes(1);
    dryScreen.destroy();
    dryCtrl.dispose();
  });

  it('A3b 第 4–5 步无遮罩目标小签逐项推进，B3 仪式关闭推进至领奖/完成态', () => {
    const terrain = makeRiverTerrain();
    const session = createCitySimSession({ terrain, level: 1, xp: 0, money: 3_500_000 });
    session.getState().tutorialStep = TUTORIAL_STEP.WAIT_BUILDING_AND_TAX;
    const onboardingController = createOnboardingController({
      terrain,
      getState: () => session.getState(),
    });
    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      onboardingController,
      frozenSim: true,
      now: () => NOW_MS,
    });

    expect(findByLabel(screen.view, 'onboarding-dimmed-scrim')).toBeNull();
    expect(findByLabel(screen.view, 'onboarding-goal-chips')).not.toBeNull();
    expect(onboardingController.getViewModel().goalChips).toMatchObject({
      visible: true,
      buildingGrown: false,
      firstTaxReceived: false,
      level2Reached: false,
    });

    // 长楼并收到首笔税后推进到第 5 步
    upsertBuilding(session.getState(), {
      id: 701,
      type: 'residential',
      category: 'apartment',
      variant: 0,
      styleSeed: 1,
      anchorX: 120,
      anchorY: 120,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      density: 'low',
      stars: 1,
      growthCount: 1,
      status: 'active',
      statusSince: NOW_MS,
      residentsByEdu: [20, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
    });
    onboardingController.onPositiveTaxReceived();
    expect(onboardingController.getViewModel().tutorialStep).toBe(TUTORIAL_STEP.LEVEL_UP_2);
    expect(onboardingController.getViewModel().goalChips).toMatchObject({
      buildingGrown: true,
      firstTaxReceived: true,
      level2Reached: false,
    });

    // 打开 2 级升级仪式（首城 rewardGranted=true）并关闭 → 推进至 CLAIM_LEVEL2_REWARD，手指指向信封
    screen.openLevelUpRitual({
      level: 2,
      ritualUnlocks: [],
      rewardGranted: true,
      initialProgress: 1,
      paused: true,
    });
    const ritual = findByLabel(screen.view, 'level-up-ritual-b3');
    expect(ritual).not.toBeNull();
    ritual?.emit('pointerup', { stopPropagation: vi.fn() } as unknown as FederatedPointerEvent);
    expect(onboardingController.getViewModel().tutorialStep).toBe(
      TUTORIAL_STEP.CLAIM_LEVEL2_REWARD,
    );
    expect(onboardingController.getViewModel().spotlightTarget).toBe('mail_button');
    expect(findByLabel(screen.view, 'onboarding-hud-pointer')?.visible).toBe(true);

    screen.destroy();
    onboardingController.dispose();
  });

  it('首次“去接上”两段轻引导条与 × 关闭按钮：点 × 立即持久化不再弹出', async () => {
    const terrain = makeRiverTerrain();
    const storage = makeMemoryTestStorage();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const onCompleteConnectGuide = vi.fn().mockResolvedValue(true);
    const borderController = createBorderController({
      cityId: 'city-onb-1',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            portsVersion: 1,
            runningPort: { pairId: 'pair_N', kind: 'rail' as const, side: 'a' as const },
            pairs: [makeIncomingPair('N')],
          }),
        ),
        checkBorderEdge: vi.fn(),
      },
      storage,
      getPlayerId: () => 'player_onb',
      getIsOnline: () => true,
      onCompleteConnectGuide,
      now: () => NOW_MS,
    });
    await borderController.refreshBorderPorts();

    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, { city: { ...makeCityState(terrain).city, level: 4 } }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        borderController,
        frozenSim: true,
        now: () => NOW_MS,
      },
    );

    // 打开 G2 气泡 → 展示第 1 段轻提示 + 手指指向“去接上”
    expect(screen.openBorderPortById('pair_N', 'rail')).toBe(true);
    expect(findByLabel(screen.view, 'onboarding-first-connect-g2_button')).not.toBeNull();
    expect(findByLabel(screen.view, 'onboarding-first-connect-pointer')?.visible).toBe(true);

    // 点“去接上”进入 G3 → 展示第 2 段底部轻提示
    pressButton(findByLabel(screen.view, 'border-connect-button') as ButtonContainer);
    expect(findByLabel(screen.view, 'onboarding-first-connect-g3_d4b_place')).not.toBeNull();
    expect(collectTexts(screen.view)).toContain('放到高亮位置并点 ✓ 确认，就能和邻居连通');

    // 点 × 主动关闭 → 立即关闭并调用持久化回写
    pressButton(findByLabel(screen.view, 'onboarding-first-connect-close') as ButtonContainer);
    expect(findByLabel(screen.view, 'onboarding-first-connect-g3_d4b_place')).toBeNull();
    expect(borderController.shouldShowFirstConnectStubGuide()).toBe(false);
    await vi.waitFor(() => {
      expect(onCompleteConnectGuide).toHaveBeenCalledTimes(1);
    });

    screen.destroy();
    borderController.dispose();
  });

  it('J2-Demo 第 5 步渲染河面小船，L2 隐私指引正文包含匿名上手时长统计声明', () => {
    const demo = createTutorialDemoScreen({
      metrics: METRICS,
      initialStepIndex: 4,
      paused: true,
      onExit: vi.fn(),
    });
    expect(findByLabel(demo.view, 'tutorial-demo-boat')).not.toBeNull();
    demo.destroy();

    const privacyModal = createDocumentModal(METRICS, 'privacy', vi.fn());
    const text = collectTexts(privacyModal).join(' ');
    expect(text).toContain('微信自定义事件');
    expect(text).toContain('上手时长');
    expect(text).toContain('不含个人身份信息');
    privacyModal.destroy({ children: true });
  });
});
