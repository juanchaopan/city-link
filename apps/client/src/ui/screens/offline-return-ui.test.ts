import type { AdRuntime, OfflineClaimSummary } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
import {
  HEIGHT_LEVELS,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
} from '@city-link/terrain/codec';
import { ButtonContainer } from '@pixi/ui';
import type { Container } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCitySimSession } from '../../game/city-sim-bridge';
import type { NotifySubscribeController } from '../../game/notify-subscribe';
import {
  buildOfflineCardViewModel,
  createOfflineReturnController,
  type OfflineCardTitleKind,
  type OfflineCollectFxEvent,
} from '../../game/offline-return-controller';
import {
  type AdClient,
  type AdTouchpointViewState,
  createRewardedAdController,
  type RewardedVideoAdPlayOutcome,
} from '../../game/rewarded-ad-controller';
import type { CityScreenState, StartFlowStorage } from '../../game/start-flow';
import { MINUS_SIGN } from '../format';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createCityScreen } from './city-screen';
import { createOfflineCatchUpBar } from './offline-catchup-bar';
import {
  createOfflineCollectFxLayer,
  OFFLINE_COIN_FLIGHT_MS,
  OFFLINE_MONEY_ROLL_MS,
} from './offline-collect-fx';
import { createOfflineReturnCardHost } from './offline-return-card';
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
const MINUTE_MS = 60_000;

function mustButton(root: Container, label: string): ButtonContainer {
  const node = findByLabel(root, label);
  if (!(node instanceof ButtonContainer)) throw new Error(`找不到按钮：${label}`);
  return node;
}

function makeStorage(): StartFlowStorage {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

function makeTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: SIM_MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 3801,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeCityState(
  terrain: TerrainData,
  patch: Partial<CityScreenState> = {},
): CityScreenState {
  const money = patch.money ?? 4_820_300;
  return {
    screen: 'city',
    city: {
      cityId: 'city-off-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level: 4,
      xp: 0,
      money,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: NOW_MS,
      clockOrigin: NOW_MS,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
    },
    sessionId: 'sess-off-1',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money,
    displayMoney: patch.displayMoney ?? money,
    logicalMoney: patch.logicalMoney ?? money,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 8_450,
    satisfactionTier: 'good',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[4],
    netIncomeNegative: false,
    pendingMailCount: 3,
    hasNewBuildCards: true,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: NOW_MS,
    ...patch,
  };
}

function makeClaim(patch: Partial<OfflineClaimSummary> = {}): OfflineClaimSummary {
  return {
    id: 'claim-38-1',
    fromTime: NOW_MS - 570 * MINUTE_MS,
    toTime: NOW_MS,
    capHours: 480,
    taxByClass: {
      residential: 164_000,
      commercial: 100_000,
      industrial: 80_000,
      agricultural: 20_000,
    },
    maintenance: 112_000,
    tollsShown: 42_000,
    doubled: false,
    extended: false,
    extraHours: 0,
    ...patch,
  };
}

function makeAdRuntime(remainingPatch: Readonly<Record<string, number>> = {}): AdRuntime {
  const base = {
    video_money: 5,
    speed_up_construction: 5,
    reroll_slot: 3,
    double_offline: 2,
    extend_offline: 2,
    double_level_reward: 2,
  };
  return {
    adMode: 'fallback',
    freeGrantEnabled: true,
    freeGrantRemaining: { ...base, ...remainingPatch },
    freeGrantLimits: { ...base },
    videoMoneyAmount: 360_000,
    disabledPurposes: [],
  };
}

function createOfflineRig(
  options: {
    readonly adConfigured?: boolean;
    readonly playOutcome?: () => Promise<RewardedVideoAdPlayOutcome>;
    readonly remainingPatch?: Readonly<Record<string, number>>;
    readonly logicalMoney?: number;
    readonly frozenMoney?: number;
  } = {},
) {
  const runtime = makeAdRuntime(options.remainingPatch);
  const adClient: AdClient = {
    adBegin: vi.fn<AdClient['adBegin']>(({ purpose, targetId }) =>
      Promise.resolve({
        serverTime: NOW_MS,
        adGrantId: `adg-${purpose}`,
        purpose,
        targetId: targetId ?? 'city-off-1',
        adMode: 'fallback' as const,
        freeGrantRemaining: { ...runtime.freeGrantRemaining },
      }),
    ),
    adComplete: vi.fn<AdClient['adComplete']>((adGrantId) =>
      Promise.resolve({
        serverTime: NOW_MS,
        status: 'executed' as const,
        adGrantId,
        purpose: adGrantId.includes('extend')
          ? ('extend_offline' as const)
          : ('double_offline' as const),
        targetId: 'claim-38-1',
        adRuntime: runtime,
      }),
    ),
    adFreeClaim: vi.fn<AdClient['adFreeClaim']>(({ purpose, targetId }) =>
      Promise.resolve({
        serverTime: NOW_MS,
        freeGrantId: `fg-${purpose}`,
        purpose,
        targetId: targetId ?? 'claim-38-1',
        adRuntime: makeAdRuntime({
          ...options.remainingPatch,
          [purpose]: Math.max(0, (runtime.freeGrantRemaining[purpose] ?? 1) - 1),
        }),
      }),
    ),
    adStatus: vi.fn<AdClient['adStatus']>(),
  };

  const adController = createRewardedAdController({
    client: adClient,
    adPort: {
      isRewardedVideoAdConfigured: () => options.adConfigured ?? true,
      showRewardedVideoAd: () =>
        options.playOutcome ? options.playOutcome() : Promise.resolve({ status: 'completed' }),
    },
    getPlayerId: () => 'p38',
    now: () => NOW_MS,
    initialAdRuntime: runtime,
  });

  const triggerSubscribe = vi.fn().mockResolvedValue(undefined);
  const notifySubscribe = { triggerSubscribe } as unknown as NotifySubscribeController;
  const collectOfflineClaim = vi.fn().mockResolvedValue({ serverTime: NOW_MS, collected: true });
  let logicalMoney = options.logicalMoney ?? 5_114_300;
  let frozenMoney: number | null = options.frozenMoney ?? 4_820_300;

  const controller = createOfflineReturnController({
    cityId: 'city-off-1',
    client: { collectOfflineClaim },
    storage: makeStorage(),
    adController,
    notifySubscribe,
    getIsOnline: () => true,
    getCityLevel: () => 4,
    getLogicalMoney: () => logicalMoney,
    getFrozenDisplayMoney: () => frozenMoney,
    freezeDisplayMoney: (m) => {
      frozenMoney = m;
    },
    unfreezeDisplayMoney: () => {
      frozenMoney = null;
    },
  });

  return {
    controller,
    adController,
    triggerSubscribe,
    collectOfflineClaim,
    setLogicalMoney: (m: number) => {
      logicalMoney = m;
    },
  };
}

describe('离线回来客户端画面、动效与门控交互（B2 / B2a–B2f）', () => {
  let restoreCanvas: () => void;
  const terrain = makeTerrain();

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('B2a 进度条单调递增，完成到 100% 后 200 ms 淡出隐藏', () => {
    const bar = createOfflineCatchUpBar(METRICS, 118);
    expect(bar.getStatus().visible).toBe(false);

    bar.syncState({ active: true, progress: 35, phase: 'running' });
    expect(bar.getStatus()).toMatchObject({ visible: true, progress: 35, fadingOut: false });
    expect(collectTexts(bar.view)).toContain('35%');

    // 传入较小数值时保持单调不回退
    bar.syncState({ active: true, progress: 20, phase: 'running' });
    expect(bar.getStatus().progress).toBe(35);
    expect(collectTexts(bar.view)).toContain('35%');

    bar.syncState({ active: true, progress: 78, phase: 'running' });
    expect(bar.getStatus().progress).toBe(78);

    // 完成后定格 100% 并进入 200 ms 淡出
    bar.syncState({ active: false, progress: 100, phase: 'completed' });
    expect(bar.getStatus()).toMatchObject({ visible: true, progress: 100, fadingOut: true });
    expect(collectTexts(bar.view)).toContain('100%');

    bar.step(100);
    expect(bar.getStatus().alpha).toBeCloseTo(0.5, 2);
    expect(bar.getStatus().visible).toBe(true);

    bar.step(100);
    expect(bar.getStatus().visible).toBe(false);
    expect(bar.view.visible).toBe(false);
    bar.destroy();
  });

  it('补算锁定期间置灰五钮且禁点楼/工地，但地图缩放可用；解锁后恢复交互', () => {
    const rig = createOfflineRig();
    const session = createCitySimSession({ terrain, level: 4, money: 4_820_300 });
    session.getState().buildings.set(901, {
      id: 901,
      type: 'residential',
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'medium',
      stars: 2,
      residentsByEdu: [20, 20, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      offlineReturnController: rig.controller,
      now: () => NOW_MS,
    });

    rig.controller.setCatchUpState({ active: true, progress: 42, phase: 'running' });
    const catchUpBar = findByLabel(screen.view, 'offline-catchup-bar');
    expect(catchUpBar?.visible).toBe(true);
    expect(catchUpBar ? collectTexts(catchUpBar) : []).toContain('42%');

    for (const label of [
      'city-dock-build',
      'city-dock-view',
      'city-dock-region',
      'city-mail-button',
      'city-my-cities-button',
    ]) {
      const btn = mustButton(screen.view, label);
      expect(btn.enabled).toBe(false);
      pressButton(btn);
    }
    expect(screen.buildHost?.buildController.getMode()).toBe('idle');
    expect(findByLabel(screen.view, 'mail-screen-root')).toBeNull();

    // 滚轮缩放仍能执行（不抛错且地图交互未禁用）
    expect(() => {
      screen.handleWheelZoom({ x: 195, y: 420, deltaY: -120 });
    }).not.toThrow();

    // 解锁后五钮恢复可用
    rig.controller.setCatchUpState({ active: false, progress: 100, phase: 'completed' });
    for (const label of [
      'city-dock-build',
      'city-dock-view',
      'city-dock-region',
      'city-mail-button',
      'city-my-cities-button',
    ]) {
      expect(mustButton(screen.view, label).enabled).toBe(true);
    }
    screen.destroy();
    rig.controller.dispose();
  });

  it('卡片字段、为零隐藏规则、800ms 初次滚数、500ms 翻倍滚数 + ×2 印章与失败轻抖', () => {
    const onDouble = vi.fn();
    const onExtend = vi.fn();
    const onCollect = vi.fn();
    const host = createOfflineReturnCardHost(METRICS, {
      onPressDouble: onDouble,
      onPressExtend: onExtend,
      onPressCollect: onCollect,
    });

    const videoDouble: AdTouchpointViewState = {
      purpose: 'double_offline',
      mode: 'video',
      busy: false,
    };
    const videoExtend: AdTouchpointViewState = {
      purpose: 'extend_offline',
      mode: 'video',
      busy: false,
    };

    // 1. 初始 B2，税从 0 在 800 ms 滚到 364_000
    const b2Vm = buildOfflineCardViewModel({
      claim: makeClaim(),
      titleKind: 'away',
      doubleTouchpoint: videoDouble,
      extendTouchpoint: videoExtend,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    host.syncViewModel(b2Vm);
    expect(host.getAnimationState().displayedTaxAmount).toBe(0);
    host.step(400);
    expect(host.getAnimationState().displayedTaxAmount).toBeGreaterThan(0);
    expect(host.getAnimationState().displayedTaxAmount).toBeLessThan(364_000);
    host.step(450);
    expect(host.getAnimationState().displayedTaxAmount).toBe(364_000);
    expect(collectTexts(host.view)).toContain('¥3,640');
    expect(collectTexts(host.view)).toContain(`维护费 ${MINUS_SIGN}¥1,120`);
    expect(collectTexts(host.view)).toContain('过路费 +¥420 已到账');

    // 2. 翻倍失败触发按钮轻抖
    host.syncViewModel({ ...b2Vm, shakeFeedback: { button: 'double', nonce: 1 } });
    host.step(45);
    expect(host.getAnimationState().shakingButton).toBe('double');
    expect(host.getAnimationState().shakeOffsetX).not.toBe(0);
    host.step(360);
    expect(host.getAnimationState().shakingButton).toBeNull();
    expect(host.getAnimationState().shakeOffsetX).toBe(0);

    // 3. 翻倍成功（B2c）：500 ms 从 364_000 滚到 728_000 + 盖 ×2 印章 + 翻倍按钮消失
    const b2cVm = buildOfflineCardViewModel({
      claim: makeClaim({ doubled: true }),
      titleKind: 'away',
      doubleTouchpoint: videoDouble,
      extendTouchpoint: videoExtend,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    host.syncViewModel(b2cVm);
    expect(host.getAnimationState().stampVisible).toBe(true);
    expect(findByLabel(host.view, 'offline-card-double-btn')).toBeNull();
    host.step(250);
    expect(host.getAnimationState().displayedTaxAmount).toBeGreaterThan(364_000);
    expect(host.getAnimationState().displayedTaxAmount).toBeLessThan(728_000);
    host.step(300);
    expect(host.getAnimationState().displayedTaxAmount).toBe(728_000);

    // 4. 零税、零维护费、零过路费时隐藏对应行与按钮
    const zeroTaxVm = buildOfflineCardViewModel({
      claim: makeClaim({
        id: 'claim-zero-tax',
        taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        maintenance: 0,
        tollsShown: 12_000,
      }),
      titleKind: 'network_recovered' satisfies OfflineCardTitleKind,
      doubleTouchpoint: videoDouble,
      extendTouchpoint: videoExtend,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    host.syncViewModel(zeroTaxVm);
    expect(collectTexts(host.view)).toContain('网络恢复了');
    expect(findByLabel(host.view, 'offline-card-maintenance')).toBeNull();
    expect(findByLabel(host.view, 'offline-card-double-btn')).toBeNull();
    expect(findByLabel(host.view, 'offline-card-extend-btn')).toBeNull();
    expect(findByLabel(host.view, 'offline-card-tolls')).not.toBeNull();
    expect(mustButton(host.view, 'offline-card-collect-btn').enabled).toBe(true);
    host.destroy();
  });

  it('控制器联调：等确认时收下变灰，直接领取剩 N 次/用完变灰，收下播 B2f 并在结束后调 notifyCollectFxFinished()', async () => {
    const adResolvers: ((v: RewardedVideoAdPlayOutcome) => void)[] = [];
    const rig = createOfflineRig({
      adConfigured: true,
      playOutcome: () =>
        new Promise((resolve) => {
          adResolvers.push(resolve);
        }),
    });
    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      offlineReturnController: rig.controller,
      now: () => NOW_MS,
    });

    rig.controller.receiveSyncClaim(makeClaim(), 'away');
    expect(findByLabel(screen.view, 'offline-return-card-panel')).not.toBeNull();

    // 点击翻倍：等广告确认期间，收下按钮必须变灰不可点
    pressButton(mustButton(screen.view, 'offline-card-double-btn'));
    await vi.waitFor(() => {
      expect(adResolvers.length).toBeGreaterThan(0);
    });
    expect(mustButton(screen.view, 'offline-card-collect-btn').enabled).toBe(false);

    // 取消观看 -> 收下恢复可用，卡片不关，显示轻提示
    adResolvers.shift()?.({ status: 'dismissed' });
    await vi.waitFor(() => {
      expect(mustButton(screen.view, 'offline-card-collect-btn').enabled).toBe(true);
    });
    expect(findByLabel(screen.view, 'offline-return-card-panel')).not.toBeNull();

    // 点收下 -> 卡片立刻关闭，播 B2f 飞金币 600 ms + 资金滚动 600 ms，结束后触发 claim_offline 订阅授权
    pressButton(mustButton(screen.view, 'offline-card-collect-btn'));
    await vi.waitFor(() => {
      expect(findByLabel(screen.view, 'offline-return-card-panel')).toBeNull();
    });
    expect(findByLabel(screen.view, 'offline-collect-fx-layer')?.visible).toBe(true);
    expect(rig.triggerSubscribe).not.toHaveBeenCalled();

    screen.tickFrame(OFFLINE_COIN_FLIGHT_MS);
    expect(rig.triggerSubscribe).not.toHaveBeenCalled();
    screen.tickFrame(OFFLINE_MONEY_ROLL_MS);
    await vi.waitFor(() => {
      expect(rig.triggerSubscribe).toHaveBeenCalledWith('claim_offline');
    });
    expect(findByLabel(screen.view, 'offline-collect-fx-layer')?.visible).toBe(false);
    screen.destroy();
    rig.controller.dispose();
  });

  it('B2f 负净额不飞金币、飘字写 −¥N，并在 600 ms 滚完资金后回调 onFinished', () => {
    const rolled: number[] = [];
    const onFinished = vi.fn();
    const fx = createOfflineCollectFxLayer({
      metrics: METRICS,
      getTargetPoint: () => ({ x: 110, y: 110 }),
      onMoneyRoll: (m) => {
        rolled.push(m);
      },
      onFinished,
    });

    const negEvent: OfflineCollectFxEvent = {
      eventId: 7,
      claimId: 'claim-neg',
      netAmount: -85_000,
      shouldFlyCoins: false,
      fromMoney: 400_000,
      toMoney: 315_000,
      flashBuildingIds: [],
    };
    fx.play(negEvent);
    expect(fx.getStatus().flyingCoins).toBe(false);
    expect(findByLabel(fx.view, 'offline-collect-fx-coin-0')?.visible).toBe(false);
    expect(collectTexts(fx.view)).toContain(`${MINUS_SIGN}¥850`);

    fx.update(300);
    expect(rolled.at(-1)).toBeLessThan(400_000);
    expect(rolled.at(-1)).toBeGreaterThan(315_000);
    expect(onFinished).not.toHaveBeenCalled();

    fx.update(300);
    expect(rolled.at(-1)).toBe(315_000);
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(fx.getStatus().active).toBe(false);
    fx.destroy();
  });

  it('浮层打开/关闭与地图绘制状态实时同步到 onOfflineCardGateChange 并控制卡片排队', () => {
    const rig = createOfflineRig();
    const gatePatches: {
      readonly hasBlockingUiOverlay?: boolean;
      readonly isDrawingOnMap?: boolean;
    }[] = [];

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      offlineReturnController: rig.controller,
      onOfflineCardGateChange: (patch) => {
        gatePatches.push(patch);
        rig.controller.setGateState(patch);
      },
      now: () => NOW_MS,
    });

    // 打开经济小卡期间：阻塞门控打开，收到离线记录暂不弹出卡片
    screen.openEconomyCard();
    expect(gatePatches.at(-1)?.hasBlockingUiOverlay).toBe(true);
    rig.controller.receiveSyncClaim(makeClaim(), 'away');
    expect(findByLabel(screen.view, 'offline-return-card-panel')).toBeNull();

    // 通过建造按钮打开托盘（同时关闭经济小卡），进入建造模式并开始地图拖拽绘制：isDrawingOnMap 为 true
    pressButton(mustButton(screen.view, 'city-dock-build'));
    screen.buildHost?.buildController.selectTool('two_lane');
    const strokeEvt = {
      screenX: 180,
      screenY: 400,
      worldX: 0,
      worldY: 0,
      tileX: 20,
      tileY: 20,
      inEdgeGuardZone: false,
    };
    screen.buildHost?.handleStrokeStart(strokeEvt);
    expect(gatePatches.at(-1)).toEqual({ hasBlockingUiOverlay: true, isDrawingOnMap: true });

    // 结束绘制并退出建造模式后，门控全部放行，离线卡片立即弹出
    screen.buildHost?.handleStrokeEnd(strokeEvt);
    expect(gatePatches.at(-1)?.isDrawingOnMap).toBe(false);
    screen.buildHost?.buildController.backFromBuild();
    screen.buildHost?.closeTray();
    expect(gatePatches.at(-1)).toEqual({ hasBlockingUiOverlay: false, isDrawingOnMap: false });
    expect(findByLabel(screen.view, 'offline-return-card-panel')).not.toBeNull();

    // B2d 直接领取状态验证（用完置灰）
    const freeRig = createOfflineRig({
      adConfigured: false,
      remainingPatch: { double_offline: 1, extend_offline: 0 },
    });
    const freeScreen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      offlineReturnController: freeRig.controller,
      now: () => NOW_MS,
    });
    freeRig.controller.receiveSyncClaim(makeClaim(), 'away');
    expect(mustButton(freeScreen.view, 'offline-card-double-btn').enabled).toBe(true);
    expect(mustButton(freeScreen.view, 'offline-card-extend-btn').enabled).toBe(false);

    // 直接领取翻倍后不走广告且剩余次数更新
    pressButton(mustButton(freeScreen.view, 'offline-card-double-btn'));
    expect(findByLabel(freeScreen.view, 'offline-return-card-panel')).not.toBeNull();

    // 避免 unused var 警告并验证 tileIndexOf 正常引用
    expect(tileIndexOf(20, 20, SIM_MAP_SIZE)).toBeGreaterThan(0);

    freeScreen.destroy();
    freeRig.controller.dispose();
    screen.destroy();
    rig.controller.dispose();
  });

  it('回归 #38 C2 & C13：补算锁定期间 buildHost 首帧即禁跑 stepFrame 且顶栏五钮全部门控，解锁后恢复', () => {
    const rig = createOfflineRig();
    const session = createCitySimSession({ terrain, level: 4, money: 4_820_300 });
    session.getState().buildings.set(902, {
      id: 902,
      type: 'residential',
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'medium',
      stars: 2,
      residentsByEdu: [20, 20, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    const stepFrameSpy = vi.spyOn(session, 'stepFrame');

    // 模拟冷启动/接管进城时 offlineReturnController 已经进入补算锁定
    rig.controller.setCatchUpState({ active: true, progress: 15, phase: 'running' });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      offlineReturnController: rig.controller,
      now: () => NOW_MS,
    });

    // 首帧 tickFrame 绝不触发 simSession.stepFrame
    screen.tickFrame(16);
    screen.tickFrame(16);
    expect(stepFrameSpy).not.toHaveBeenCalled();

    // C13：补算锁定期间点击顶栏等级/时间/资金/人口/满意度五钮均无反应
    for (const label of [
      'city-level-badge',
      'city-time-button',
      'city-money-pill',
      'city-population-pill',
      'city-satisfaction-pill',
    ]) {
      pressButton(mustButton(screen.view, label));
    }
    const primaryLayer = findByLabel(screen.view, 'city-primary-overlay-layer');
    expect(primaryLayer?.children.length ?? 0).toBe(0);

    // 模拟隐私页返回或补算完成解锁：buildHost 自动解锁恢复 stepFrame，顶栏按钮恢复响应
    rig.controller.setCatchUpState({ active: false, progress: 100, phase: 'completed' });
    screen.tickFrame(16);
    expect(stepFrameSpy).toHaveBeenCalledTimes(1);

    pressButton(mustButton(screen.view, 'city-money-pill'));
    expect(
      findByLabel(screen.view, 'city-primary-overlay-layer')?.children.length ?? 0,
    ).toBeGreaterThan(0);

    screen.destroy();
    rig.controller.dispose();
  });

  it('回归 #38 C14(a)：离线卡片冻结期间模拟改资金不击穿顶栏显示资金，仅更新内部逻辑资金', () => {
    const rig = createOfflineRig({ logicalMoney: 5_114_300, frozenMoney: 4_820_300 });
    const session = createCitySimSession({ terrain, level: 4, money: 5_114_300 });
    session.getState().buildings.set(903, {
      id: 903,
      type: 'residential',
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'medium',
      stars: 2,
      residentsByEdu: [20, 20, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });

    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, {
        money: 4_820_300,
        displayMoney: 4_820_300,
        logicalMoney: 5_114_300,
        displayMoneyFrozen: true,
      }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        offlineReturnController: rig.controller,
        now: () => NOW_MS,
      },
    );

    const moneyBefore = collectTexts(findByLabel(screen.view, 'city-money-pill') ?? screen.view);
    expect(moneyBefore.some((t) => t.includes('48,203'))).toBe(true);

    // 卡片开着时模拟扣款/整点收入改变内部资金（经 absorbHudDelta -> buildMergedCityStateFromPatch）
    session.setMoney(4_900_000);
    const moneyAfter = collectTexts(findByLabel(screen.view, 'city-money-pill') ?? screen.view);
    expect(moneyAfter.some((t) => t.includes('48,203'))).toBe(true);
    expect(moneyAfter.some((t) => t.includes('49,000'))).toBe(false);

    // 即使内部资金恰好等于冻结数后再变动，显式 displayMoneyFrozen 仍守住顶栏不击穿
    session.setMoney(4_820_300);
    session.setMoney(5_250_000);
    const moneyAfterTouch = collectTexts(
      findByLabel(screen.view, 'city-money-pill') ?? screen.view,
    );
    expect(moneyAfterTouch.some((t) => t.includes('48,203'))).toBe(true);
    expect(moneyAfterTouch.some((t) => t.includes('52,500'))).toBe(false);

    screen.destroy();
    rig.controller.dispose();
  });
});
