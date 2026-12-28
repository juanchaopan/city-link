import type {
  AdBeginResult,
  AdCompleteResult,
  AdFreeClaimResult,
  AdRuntime,
  AdStatusResult,
  MailItem,
  PendingCredit,
  SlotPreviewResult,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import {
  encodeTerrain,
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
import { applyAdCreditsToSession, applyConstructionSpeedupToSession } from '../../game/ad-effects';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createEconomyController, type EconomyController } from '../../game/economy-controller';
import { createMailController } from '../../game/mail-controller';
import type { NotifySubscribeController } from '../../game/notify-subscribe';
import {
  type AdClient,
  createRewardedAdController,
  type RewardedAdController,
  type RewardedVideoAdPlayOutcome,
  type RewardedVideoAdPort,
} from '../../game/rewarded-ad-controller';
import {
  type CityScreenState,
  createStartFlow,
  type PreviewScreenState,
  type StartFlowController,
  type StartFlowStorage,
} from '../../game/start-flow';
import { createSyncController } from '../../game/sync-controller';
import { type GameClient, GameClientError } from '../../net/game-client';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { readAdTouchpointSnapshot } from './ad-touchpoint-ui';
import { createConstructionBubbleContent } from './build-bubbles';
import { createCityScreen } from './city-screen';
import { createEconomyMiniCard } from './economy-card';
import { createPreviewScreen } from './preview-screen';
import type { UiLayoutMetrics } from './types';

const TEST_METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const TEST_NOW = 1_730_000_000_000;
const BASE_QUOTAS: Readonly<Record<string, number>> = {
  video_money: 5,
  speed_up_construction: 5,
  reroll_slot: 3,
  double_offline: 2,
  extend_offline: 2,
  double_level_reward: 2,
};

function createDeferred<T>() {
  let resolveFn: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function mustNode(root: Container, label: string): Container {
  const node = findByLabel(root, label);
  if (!node) throw new Error(`missing node: ${label}`);
  return node;
}

function mustButton(root: Container, label: string): ButtonContainer {
  const node = mustNode(root, label);
  if (!(node instanceof ButtonContainer)) throw new Error(`not a button: ${label}`);
  return node;
}

function makeKvStore(): StartFlowStorage {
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

function makeAdTerrain(seed = 505): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: SIM_MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed,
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

function makeRuntime(
  patch: Partial<Omit<AdRuntime, 'freeGrantRemaining'>> & {
    readonly remainingPatch?: Readonly<Record<string, number>>;
  } = {},
): AdRuntime {
  const { remainingPatch, ...rest } = patch;
  return {
    adMode: 'fallback',
    freeGrantEnabled: true,
    freeGrantRemaining: { ...BASE_QUOTAS, ...remainingPatch },
    freeGrantLimits: { ...BASE_QUOTAS },
    videoMoneyAmount: 360_000,
    disabledPurposes: [],
    ...rest,
  };
}

function makeSlotResult(
  slotId: string,
  recentIds: readonly string[],
  adRuntime?: AdRuntime,
): SlotPreviewResult {
  const x = Number(slotId.at(-1) ?? 1) % 4;
  return {
    serverTime: TEST_NOW,
    previousSlotTaken: false,
    previousCityName: null,
    current: {
      offerId: `offer-${slotId}`,
      slotId,
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      slotX: x,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      hasMountain: true,
      hasForest: true,
      hasNavigableRiver: true,
      terrainScore: 85,
      terrainFileId: `file-${slotId}`,
      terrainCacheKey: `cache-${slotId}`,
      terrainVersion: 1,
      heldUntil: TEST_NOW + 1_800_000,
      legacyStubs: [],
    },
    recentOffers: recentIds.map((id, idx) => ({
      offerId: `offer-${id}`,
      slotId: id,
      regionName: '临江地区',
      slotX: idx % 4,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      heldUntil: TEST_NOW + (30 - idx * 5) * 60_000,
    })),
    regionMini: {
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryName: '青川联邦',
      climate: 'temperate',
      currentX: x,
      currentY: 0,
      cells: Array.from({ length: 16 }, (_, idx) => ({
        slotId: `c_1_1_${String(idx + 1)}`,
        x: idx % 4,
        y: Math.floor(idx / 4),
        status: idx === x ? 'current' : 'empty',
        coastal: false,
        gateway: false,
        hasRiver: false,
        riverEdges: [],
      })),
    },
    ...(adRuntime ? { adRuntime } : {}),
  };
}

function makeAdCityState(
  terrain: TerrainData,
  opts: {
    readonly money?: number;
    readonly level?: number;
    readonly pendingMailCount?: number;
  } = {},
): CityScreenState {
  const money = opts.money ?? 482_000;
  const level = opts.level ?? 4;
  return {
    screen: 'city',
    city: {
      cityId: 'city-ad-1',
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
      money,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: TEST_NOW,
      clockOrigin: TEST_NOW,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
    },
    sessionId: 'sess-ad-1',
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
    population: 845,
    satisfactionTier: 'good',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[level] ?? 0,
    netIncomeNegative: false,
    pendingMailCount: opts.pendingMailCount ?? 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: TEST_NOW,
  };
}

function createCityEnv(terrain: TerrainData, money: number, level = 4) {
  const session = createCitySimSession({ terrain, level, money });
  const syncCtrl = createSyncController({
    cityId: 'city-ad-1',
    sessionId: 'sess-ad-1',
    syncSeq: 0,
    money,
    creditsApplied: 0,
    client: { syncCity: vi.fn(), listCredits: vi.fn() },
    kvStorage: makeKvStore(),
    now: () => TEST_NOW,
  });
  const appliedXpSeqs = new Set<number>();
  const applyCredits = (credits: readonly PendingCredit[]) =>
    applyAdCreditsToSession({
      credits,
      cityId: 'city-ad-1',
      session,
      syncController: syncCtrl,
      appliedXpSeqs,
      nowMs: TEST_NOW,
    });
  return { session, syncCtrl, applyCredits };
}

function createAdMockPort(
  options: {
    configured?: boolean;
    playOutcome?: RewardedVideoAdPlayOutcome;
    adRuntime?: AdRuntime;
    adCompleteImpl?: AdClient['adComplete'];
    adFreeClaimImpl?: AdClient['adFreeClaim'];
    adStatusImpl?: AdClient['adStatus'];
  } = {},
) {
  let configured = options.configured ?? true;
  const runtime = options.adRuntime ?? makeRuntime();
  const adBegin = vi.fn<AdClient['adBegin']>(({ purpose, targetId }) =>
    Promise.resolve<AdBeginResult>({
      serverTime: TEST_NOW,
      adGrantId: `adg-${purpose}-1`,
      purpose,
      targetId: targetId ?? 'city-ad-1',
      adMode: runtime.adMode,
      ...(purpose === 'video_money' ? { videoMoneyAmount: runtime.videoMoneyAmount } : {}),
      freeGrantRemaining: { ...runtime.freeGrantRemaining },
    }),
  );
  const adComplete = vi.fn<AdClient['adComplete']>(
    options.adCompleteImpl ??
      ((adGrantId) =>
        Promise.resolve<AdCompleteResult>({
          serverTime: TEST_NOW,
          status: 'executed',
          adGrantId,
          purpose: 'video_money',
          targetId: 'city-ad-1',
          credit: {
            id: `ad_money:${adGrantId}`,
            seq: 1,
            source: 'ad_money',
            sourceId: adGrantId,
            amount: runtime.videoMoneyAmount ?? 360_000,
            gameDate: 1,
            createdAt: TEST_NOW,
          },
          adRuntime: makeRuntime({ ...runtime, remainingPatch: { video_money: 4 } }),
        })),
  );
  const adFreeClaim = vi.fn<AdClient['adFreeClaim']>(
    options.adFreeClaimImpl ??
      (({ purpose, targetId }) =>
        Promise.resolve<AdFreeClaimResult>({
          serverTime: TEST_NOW,
          freeGrantId: `fg-${purpose}-1`,
          purpose,
          targetId: targetId ?? 'city-ad-1',
          adRuntime: makeRuntime({
            ...runtime,
            remainingPatch: {
              [purpose]: Math.max(0, (runtime.freeGrantRemaining[purpose] ?? 1) - 1),
            },
          }),
        })),
  );
  const adStatus = vi.fn<AdClient['adStatus']>(
    options.adStatusImpl ??
      ((adGrantId) =>
        Promise.resolve<AdStatusResult>({
          serverTime: TEST_NOW,
          status: 'pending',
          adGrantId,
          purpose: 'video_money',
          targetId: 'city-ad-1',
          adRuntime: runtime,
        })),
  );
  const adPort: RewardedVideoAdPort = {
    isRewardedVideoAdConfigured: () => configured,
    showRewardedVideoAd: vi.fn<RewardedVideoAdPort['showRewardedVideoAd']>(() =>
      Promise.resolve(options.playOutcome ?? { status: 'completed' }),
    ),
  };
  return {
    client: { adBegin, adComplete, adFreeClaim, adStatus },
    adPort,
    setConfigured: (val: boolean) => {
      configured = val;
    },
  };
}

function mountPreviewForFlow(state: PreviewScreenState, flow: StartFlowController) {
  return createPreviewScreen(TEST_METRICS, state, {
    onConfirmSlot: () => undefined,
    onSelectOffer: (slotId) => {
      void flow.selectOffer(slotId);
    },
    onRerollSlot: () => {
      void flow.rerollSlot();
    },
    onRetryTerrain: () => undefined,
    onReturnToEndedCity: () => undefined,
    adController: flow.getRewardedAdController(),
  });
}

function renderEconomyBtn(
  econCtrl: EconomyController,
  adCtrl: RewardedAdController,
  level: number,
) {
  const card = createEconomyMiniCard({
    viewModel: econCtrl.getEconomyViewModel(TEST_NOW),
    cityLevel: level,
    isOnline: true,
    videoTouchpoint: readAdTouchpointSnapshot(adCtrl, 'video_money', {
      isOnline: true,
      cityLevel: level,
    }),
    anchorY: 120,
    viewportWidth: 390,
    instant: true,
    onOpenOverlay: () => undefined,
    onSetTaxTier: () => undefined,
    onPressWatchVideo: () => undefined,
  });
  const btn = mustButton(card.view, 'economy-video-money-btn');
  const text = collectTexts(btn).join(' ');
  const enabled = btn.enabled;
  card.destroy();
  return { text, enabled };
}

describe('激励视频全 UI 触点与运行时闭环（A1b / C1 / B6a / B6b / B4 / D8 / H1）', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('A1/A1b：启用换一个按钮，覆盖视频态、不可用剩 N 次/用完 0 次态，并通过 StartFlow 刷新预览与 3 留位，无候选不扣次', async () => {
    const bytesA = encodeTerrain(makeAdTerrain(11));
    const bytesB = encodeTerrain(makeAdTerrain(22));
    const preview1 = makeSlotResult('c_1_1_1', ['c_1_1_1'], makeRuntime());
    const preview2 = makeSlotResult(
      'c_1_1_2',
      ['c_1_1_2', 'c_1_1_1', 'c_1_1_3'],
      makeRuntime({ remainingPatch: { reroll_slot: 2 } }),
    );

    let rerollRemaining = 3;
    const selectSlot = vi.fn<GameClient['selectSlot']>().mockResolvedValue(preview1);
    const client = {
      enter: vi.fn().mockResolvedValue({
        serverTime: TEST_NOW,
        playerId: 'p1',
        privacyVersion: 1,
        requiredPrivacyVersion: 1,
        state: 'needs_slot',
        syncIntervalSec: 30,
        newPlayerPaused: false,
        adRuntime: makeRuntime(),
      }),
      previewSlot: vi.fn().mockResolvedValue(preview1),
      selectSlot,
      downloadTerrain: vi.fn((fileId: string) =>
        Promise.resolve(fileId === 'file-c_1_1_2' ? bytesB : bytesA),
      ),
      evictTerrainCache: vi.fn(),
      adBegin: vi.fn().mockImplementation(() =>
        Promise.resolve({
          serverTime: TEST_NOW,
          adGrantId: 'adg-reroll-1',
          purpose: 'reroll_slot',
          targetId: 'c_1_1_1',
          adMode: 'fallback',
          freeGrantRemaining: { ...BASE_QUOTAS, reroll_slot: rerollRemaining },
        }),
      ),
      adComplete: vi
        .fn()
        .mockImplementationOnce(() => {
          rerollRemaining = 2;
          return Promise.resolve({
            serverTime: TEST_NOW,
            status: 'executed',
            adGrantId: 'adg-reroll-1',
            purpose: 'reroll_slot',
            targetId: 'c_1_1_1',
            slotPreview: preview2,
            adRuntime: preview2.adRuntime ?? makeRuntime(),
          });
        })
        .mockRejectedValueOnce(
          new GameClientError({
            kind: 'server',
            code: 'NO_ALTERNATIVE_SLOT',
            message: '当前无其他空闲位置',
          }),
        ),
      adFreeClaim: vi.fn(),
      adStatus: vi.fn(),
    } as unknown as GameClient;

    const flow = createStartFlow({
      client,
      storage: makeKvStore(),
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: vi.fn().mockResolvedValue({ status: 'completed' }),
      },
      now: () => TEST_NOW,
    });
    await flow.start();
    const initialState = flow.store.get() as PreviewScreenState;

    const screen1 = mountPreviewForFlow(initialState, flow);
    const rerollBtn1 = mustButton(screen1.view, 'preview-reroll-btn');
    expect(rerollBtn1.enabled).toBe(true);
    expect(collectTexts(rerollBtn1)).toContain('▶ 换一个');
    expect(collectTexts(screen1.view).join(' ')).not.toContain('暂未开放');

    pressButton(rerollBtn1);
    await vi.waitFor(() => {
      const st = flow.store.get();
      expect(st.screen === 'preview' && st.current.slotId === 'c_1_1_2').toBe(true);
    });
    const rerolledState = flow.store.get() as PreviewScreenState;
    expect(rerolledState.recentOffers).toHaveLength(3);
    screen1.destroy();

    // 不可用态（剩 2 次，无 ▶）与用完 0 次灰态
    const adCtrl = flow.getRewardedAdController();
    adCtrl.setAdTemporarilyUnavailable(true);
    const screen2 = mountPreviewForFlow(rerolledState, flow);
    const rerollBtn2 = mustNode(screen2.view, 'preview-reroll-btn');
    expect(collectTexts(rerollBtn2)).toContain('换一个 今天还剩 2 次');
    expect(collectTexts(rerollBtn2).join('')).not.toContain('▶');
    expect(collectTexts(screen2.view)).toContain('正在看');

    adCtrl.updateAdRuntime(makeRuntime({ remainingPatch: { reroll_slot: 0 } }));
    const exhaustedBtn = mustButton(screen2.view, 'preview-reroll-btn');
    expect(exhaustedBtn.enabled).toBe(false);
    expect(collectTexts(exhaustedBtn)).toContain('换一个 今天还剩 0 次');

    // NO_ALTERNATIVE_SLOT 不扣次数且展示友好提示；点击旧留位调用 slot.select
    adCtrl.setAdTemporarilyUnavailable(false);
    adCtrl.updateAdRuntime(makeRuntime({ remainingPatch: { reroll_slot: 2 } }));
    await flow.rerollSlot();
    expect((flow.store.get() as PreviewScreenState).selectError).toBe('暂无其他空位');
    expect(adCtrl.getAdRuntime().freeGrantRemaining.reroll_slot).toBe(2);

    await flow.selectOffer('c_1_1_1');
    expect(selectSlot).toHaveBeenCalledWith('c_1_1_1');
    screen2.destroy();
    flow.dispose();
  });

  it('C1/B6b：展示服务端高税金额（>保底），覆盖广告不可用三态（剩 N 次 / 用完 0 次 / 转圈防连点）', async () => {
    const terrain = makeAdTerrain();
    const session = createCitySimSession({ terrain, level: 2, money: 500_000 });
    const econCtrl = createEconomyController({ session, now: () => TEST_NOW });
    const highTaxAmount = BALANCE_CONFIG_V1.money.videoMoneyFloors[1] * 3;
    const freeDeferred = createDeferred<AdFreeClaimResult>();

    const harness = createAdMockPort({
      configured: true,
      adRuntime: makeRuntime({ videoMoneyAmount: highTaxAmount }),
      adFreeClaimImpl: () => freeDeferred.promise,
    });
    const adCtrl = createRewardedAdController({
      client: harness.client,
      adPort: harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime({ videoMoneyAmount: highTaxAmount }),
    });

    // 1. 视频态显示服务端高税金额（非保底）
    const videoView = renderEconomyBtn(econCtrl, adCtrl, 2);
    expect(videoView.text).toContain(
      `▶ 看视频领 ¥${Math.trunc(highTaxAmount / 100).toLocaleString('en-US')}`,
    );

    // 2. B6b 广告不可用：金色不带 ▶，写剩余次数
    harness.setConfigured(false);
    adCtrl.updateAdRuntime(
      makeRuntime({ videoMoneyAmount: 360_000, remainingPatch: { video_money: 2 } }),
    );
    const readyView = renderEconomyBtn(econCtrl, adCtrl, 2);
    expect(readyView.text).toContain('直接领取 ¥3,600 今天还剩 2 次');
    expect(readyView.text).not.toContain('▶');
    expect(readyView.enabled).toBe(true);

    // 3. 点击等待转圈防连点
    const pending = adCtrl.trigger({
      purpose: 'video_money',
      cityId: 'city-ad-1',
      isOnline: true,
      cityLevel: 2,
    });
    const busyView = renderEconomyBtn(econCtrl, adCtrl, 2);
    expect(busyView.enabled).toBe(false);
    expect(busyView.text).toContain('直接领取');

    freeDeferred.resolve({
      serverTime: TEST_NOW,
      freeGrantId: 'fg-1',
      purpose: 'video_money',
      targetId: 'city-ad-1',
      adRuntime: makeRuntime({ videoMoneyAmount: 360_000, remainingPatch: { video_money: 0 } }),
    });
    await pending;

    // 4. 用完 0 次灰态不可点
    const exhaustedView = renderEconomyBtn(econCtrl, adCtrl, 2);
    expect(exhaustedView.enabled).toBe(false);
    expect(exhaustedView.text).toContain('直接领取 今天还剩 0 次');
  });

  it('B6a：到账中期间 HUD 显示转圈 + 飞金币飘字层出现、正式余额与破产红线不变，确认后正式入账；SSV 超时静默淡出', async () => {
    const terrain = makeAdTerrain();
    const initialMoney = 100_000;
    const rewardAmount = 360_000;
    const { session, syncCtrl, applyCredits } = createCityEnv(terrain, initialMoney, 4);
    const econCtrl = createEconomyController({ session, now: () => TEST_NOW });
    const completeDeferred = createDeferred<AdCompleteResult>();

    const harness = createAdMockPort({
      configured: true,
      adRuntime: makeRuntime({ videoMoneyAmount: rewardAmount }),
      adCompleteImpl: () => completeDeferred.promise,
    });
    const adCtrl = createRewardedAdController({
      client: harness.client,
      adPort: harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime({ videoMoneyAmount: rewardAmount }),
      onApplyCredits: (credits) => {
        applyCredits(credits);
      },
    });

    const screen = createCityScreen(
      TEST_METRICS,
      makeAdCityState(terrain, { money: initialMoney }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        economyController: econCtrl,
        adController: adCtrl,
        frozenSim: true,
        now: () => TEST_NOW,
      },
    );

    screen.openEconomyCard();
    pressButton(mustButton(screen.view, 'economy-video-money-btn'));
    await vi.waitFor(() => {
      expect(adCtrl.getPendingMoney()?.phase).toBe('pending');
    });

    // 关闭 C1 回主界面，顶栏资金后转圈 + 飞金币飘字显现；正式余额严禁提前入账
    expect(findByLabel(screen.view, 'economy-mini-card')).toBeNull();
    expect(findByLabel(screen.view, 'city-money-pending-spinner')?.visible).toBe(true);
    const fxLayer = mustNode(screen.view, 'ad-pending-fx-layer');
    expect(fxLayer.visible).toBe(true);
    expect(collectTexts(fxLayer)).toContain('+¥3,600');
    expect(session.getState().money).toBe(initialMoney);
    expect(econCtrl.canAffordAction(200_000)).toBe(false);

    completeDeferred.resolve({
      serverTime: TEST_NOW,
      status: 'executed',
      adGrantId: 'adg-video_money-1',
      purpose: 'video_money',
      targetId: 'city-ad-1',
      credit: {
        id: 'ad_money:adg-video_money-1',
        seq: 1,
        source: 'ad_money',
        sourceId: 'adg-video_money-1',
        amount: rewardAmount,
        gameDate: 1,
        createdAt: TEST_NOW,
      },
      adRuntime: makeRuntime({
        videoMoneyAmount: rewardAmount,
        remainingPatch: { video_money: 4 },
      }),
    });
    await vi.waitFor(() => {
      expect(session.getState().money).toBe(initialMoney + rewardAmount);
    });
    expect(syncCtrl.getStatus().creditsApplied).toBe(1);
    expect(findByLabel(screen.view, 'city-money-pending-spinner')?.visible).toBe(false);

    screen.tickFrame(600);
    expect(fxLayer.visible).toBe(false);
    expect(adCtrl.getPendingMoney()).toBeNull();

    // 确定性静态预览接口供单元 6 效果页截图
    screen.setAdPendingPreview({ amount: 360_000, progress01: 0.55 });
    expect(findByLabel(screen.view, 'city-money-pending-spinner')?.visible).toBe(true);
    expect(fxLayer.visible).toBe(true);
    screen.setAdPendingPreview(null);
    expect(fxLayer.visible).toBe(false);
    screen.destroy();
    syncCtrl.dispose();

    // SSV 超时静默淡出，余额不变且无弹窗提示
    let nowMs = TEST_NOW;
    const ssvRuntime = makeRuntime({ adMode: 'ssv', videoMoneyAmount: 360_000 });
    const ssvHarness = createAdMockPort({
      configured: true,
      adRuntime: ssvRuntime,
      adCompleteImpl: (adGrantId) =>
        Promise.resolve({
          serverTime: nowMs,
          status: 'pending',
          adGrantId,
          purpose: 'video_money',
          targetId: 'city-ad-1',
          adRuntime: ssvRuntime,
        }),
    });
    const ssvSession = createCitySimSession({ terrain, level: 4, money: 50_000 });
    const ssvAdCtrl = createRewardedAdController({
      client: ssvHarness.client,
      adPort: ssvHarness.adPort,
      getPlayerId: () => 'p1',
      now: () => nowMs,
      sleep: (ms) => {
        nowMs += ms;
        return Promise.resolve();
      },
      ssvPollIntervalMs: 3_000,
      ssvMaxPolls: 2,
      ssvWindowMs: 6_000,
      initialAdRuntime: ssvRuntime,
    });
    const ssvScreen = createCityScreen(TEST_METRICS, makeAdCityState(terrain, { money: 50_000 }), {
      onRetryTerrain: () => undefined,
      simSession: ssvSession,
      adController: ssvAdCtrl,
      frozenSim: true,
      now: () => nowMs,
    });
    const timeoutOutcome = await ssvAdCtrl.trigger({
      purpose: 'video_money',
      cityId: 'city-ad-1',
      isOnline: true,
      cityLevel: 4,
    });
    expect(timeoutOutcome.status).toBe('pending_timeout');
    expect(ssvSession.getState().money).toBe(50_000);
    ssvScreen.tickFrame(500);
    expect(findByLabel(ssvScreen.view, 'ad-pending-fx-layer')?.visible).toBe(false);
    expect(findByLabel(ssvScreen.view, 'build-toast-pill')).toBeNull();
    ssvScreen.destroy();
  });

  it('B4 缺钱价格气泡：显示真实 +¥N，到账中 ✓ 保持灰态不可点，确认入账后自动重算并点亮 ✓', async () => {
    const terrain = makeAdTerrain();
    const { session, syncCtrl, applyCredits } = createCityEnv(terrain, 5_000, 4);
    const completeDeferred = createDeferred<AdCompleteResult>();

    const harness = createAdMockPort({
      configured: true,
      adRuntime: makeRuntime({ videoMoneyAmount: 360_000 }),
      adCompleteImpl: () => completeDeferred.promise,
    });
    const adCtrl = createRewardedAdController({
      client: harness.client,
      adPort: harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime({ videoMoneyAmount: 360_000 }),
      onApplyCredits: (credits) => {
        applyCredits(credits);
      },
    });

    const screen = createCityScreen(TEST_METRICS, makeAdCityState(terrain, { money: 5_000 }), {
      onRetryTerrain: () => undefined,
      simSession: session,
      adController: adCtrl,
      frozenSim: true,
      now: () => TEST_NOW,
    });
    if (!screen.buildHost) throw new Error('expected buildHost');
    const buildCtrl = screen.buildHost.buildController;
    buildCtrl.selectTool('two_lane');
    buildCtrl.beginStroke(10, 50);
    buildCtrl.updateStroke(15, 50);
    buildCtrl.endStroke();

    const topUpBtn = mustButton(screen.view, 'build-price-video-topup');
    expect(collectTexts(topUpBtn)).toContain('▶ +¥3,600');
    expect(mustButton(screen.view, 'build-preview-confirm').enabled).toBe(false);

    // 到账中期间 ✓ 保持灰态不可点
    pressButton(topUpBtn);
    await vi.waitFor(() => {
      expect(adCtrl.getPendingMoney()?.phase).toBe('pending');
    });
    expect(mustButton(screen.view, 'build-preview-confirm').enabled).toBe(false);

    // 确认入账后自动重算差额并点亮 ✓
    completeDeferred.resolve({
      serverTime: TEST_NOW,
      status: 'executed',
      adGrantId: 'adg-video_money-1',
      purpose: 'video_money',
      targetId: 'city-ad-1',
      credit: {
        id: 'ad_money:adg-video_money-1',
        seq: 1,
        source: 'ad_money',
        sourceId: 'adg-video_money-1',
        amount: 360_000,
        gameDate: 1,
        createdAt: TEST_NOW,
      },
      adRuntime: makeRuntime({ videoMoneyAmount: 360_000, remainingPatch: { video_money: 4 } }),
    });
    await vi.waitFor(() => {
      expect(mustButton(screen.view, 'build-preview-confirm').enabled).toBe(true);
    });
    expect(findByLabel(screen.view, 'build-price-video-topup')).toBeNull();
    screen.destroy();
    syncCtrl.dispose();
  });

  it('D8 工地加速：<30分与>=30分双文案、视频态与不可用直接加速态，确认后扣减 finishAt 并入队同步或立刻完工', async () => {
    const terrain = makeAdTerrain();
    const { session, syncCtrl } = createCityEnv(terrain, 500_000, 4);
    const enqueueSpy = vi.spyOn(syncCtrl, 'enqueueLocalChanges');

    const state = session.getState();
    upsertFacility(state, {
      id: 901,
      kind: 'public_service',
      subtype: 'police_station',
      level: 1,
      anchorX: 20,
      anchorY: 40,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: TEST_NOW - 60_000,
      finishAt: TEST_NOW + 50 * 60_000,
    });
    state.constructions.set(701, {
      id: 701,
      objectId: 901,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: TEST_NOW - 60_000,
      finishAt: TEST_NOW + 50 * 60_000,
      undoUntil: TEST_NOW - 50_000,
      paid: 90_000,
    });
    session.notifyStateMutated(undefined, TEST_NOW);

    // 不可用直接加速态文案（不带 ▶）
    const freeBubble = createConstructionBubbleContent(
      {
        kind: 'construction',
        tileIndex: tileIndexOf(20, 40, SIM_MAP_SIZE),
        x: 20,
        y: 40,
        constructionId: 701,
        objectId: 901,
        constructionKind: 'build',
        title: '派出所',
        progress: 0.02,
        remainingMs: 50 * 60_000,
        startedAt: TEST_NOW - 60_000,
        finishAt: TEST_NOW + 50 * 60_000,
        undoUntil: TEST_NOW - 50_000,
        paid: 90_000,
        canFullUndo: false,
        estimatedCancelRefund: 80_000,
      },
      { onConfirmCancel: () => undefined },
      {
        speedUpTouchpoint: {
          state: {
            purpose: 'speed_up_construction',
            mode: 'free_claim',
            busy: false,
            remaining: 4,
            limit: 5,
          },
          isVideoAvailable: false,
        },
      },
    );
    const freeText = collectTexts(mustNode(freeBubble.content, 'construction-speedup-button')).join(
      ' ',
    );
    expect(freeText).toContain('−30 分钟 剩4次');
    expect(freeText).not.toContain('▶');
    freeBubble.destroy();

    let grantIdx = 0;
    const harness = createAdMockPort({
      configured: true,
      adCompleteImpl: (adGrantId) =>
        Promise.resolve({
          serverTime: TEST_NOW,
          status: 'executed',
          adGrantId,
          purpose: 'speed_up_construction',
          targetId: '701',
          speedupSec: 1_800,
          adRuntime: makeRuntime({ remainingPatch: { speed_up_construction: 5 - grantIdx } }),
        }),
    });
    harness.client.adBegin.mockImplementation(({ purpose, targetId }) => {
      grantIdx += 1;
      return Promise.resolve({
        serverTime: TEST_NOW,
        adGrantId: `adg-sp-${String(grantIdx)}`,
        purpose,
        targetId: targetId ?? '701',
        adMode: 'fallback',
        freeGrantRemaining: { ...BASE_QUOTAS },
      });
    });

    const adCtrl = createRewardedAdController({
      client: harness.client,
      adPort: harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime(),
      onSpeedupApplied: (ev) => {
        applyConstructionSpeedupToSession({
          targetId: ev.targetId,
          speedupSec: ev.speedupSec,
          session,
          syncController: syncCtrl,
          nowMs: TEST_NOW,
        });
      },
    });

    const screen = createCityScreen(TEST_METRICS, makeAdCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      adController: adCtrl,
      frozenSim: true,
      now: () => TEST_NOW,
    });
    if (!screen.buildHost) throw new Error('expected buildHost');
    expect(screen.buildHost.openInspectBubbleAtTile(tileIndexOf(20, 40, SIM_MAP_SIZE))).toBe(true);

    const btn1 = mustButton(screen.view, 'construction-speedup-button');
    expect(collectTexts(btn1)).toContain('▶ −30 分钟');
    pressButton(btn1);
    await vi.waitFor(() => {
      expect(state.constructions.get(701)?.finishAt).toBe(TEST_NOW + 20 * 60_000);
    });
    const upserted = enqueueSpy.mock.calls.flatMap(
      (call) => call[0].changes?.constructionsUpsert ?? [],
    );
    expect(
      upserted.some((item) => item.id === 701 && item.finishAt === TEST_NOW + 20 * 60_000),
    ).toBe(true);

    const btn2 = mustButton(screen.view, 'construction-speedup-button');
    expect(collectTexts(btn2)).toContain('▶ 立即完成');
    pressButton(btn2);
    await vi.waitFor(() => {
      expect(state.facilities.get(901)?.status).toBe('active');
    });
    expect(findByLabel(screen.view, 'construction-bubble-content')).toBeNull();
    screen.destroy();
    syncCtrl.dispose();
  });

  it('H1 升级奖励翻倍：双笔入账、信件移底变灰标已领取、红点减一并触发 B5 微信订阅授权', async () => {
    const terrain = makeAdTerrain();
    const { session, syncCtrl, applyCredits } = createCityEnv(terrain, 1_000_000, 4);
    const rewardMail: MailItem = {
      id: 'level_reward_p1_4',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 4, money: 500_000 },
      createdAt: TEST_NOW - 60_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const mailCtrl = createMailController({
      session,
      client: {
        listMails: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          items: [rewardMail],
          pendingCount: 1,
          unreadNoticeCount: 0,
          mailVersion: 1,
        }),
        markMailsRead: vi.fn(),
        claimMailReward: vi.fn(),
      },
      getIsOnline: () => true,
      now: () => TEST_NOW,
    });
    await mailCtrl.openMailbox(TEST_NOW);

    const triggerSubscribe = vi.fn().mockResolvedValue({ triggered: true });
    const notifySubCtrl = { triggerSubscribe } as unknown as NotifySubscribeController;
    const harness = createAdMockPort({
      configured: true,
      adCompleteImpl: (adGrantId) =>
        Promise.resolve({
          serverTime: TEST_NOW,
          status: 'executed',
          adGrantId,
          purpose: 'double_level_reward',
          targetId: 'level_reward_p1_4',
          extraCredit: {
            id: 'level_reward:level_reward_p1_4',
            seq: 1,
            source: 'level_reward',
            sourceId: 'level_reward_p1_4',
            amount: 500_000,
            gameDate: 1,
            createdAt: TEST_NOW,
          },
          credit: {
            id: 'level_reward_double:level_reward_p1_4',
            seq: 2,
            source: 'level_reward_double',
            sourceId: 'level_reward_p1_4',
            amount: 500_000,
            gameDate: 1,
            createdAt: TEST_NOW,
          },
          mail: { ...rewardMail, readAt: TEST_NOW, resolvedAt: TEST_NOW, rewardClaimed: true },
          mailVersion: 2,
          adRuntime: makeRuntime({ remainingPatch: { double_level_reward: 1 } }),
        }),
    });

    const adCtrl = createRewardedAdController({
      client: harness.client,
      adPort: harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime(),
      onApplyCredits: (credits) => {
        applyCredits(credits);
      },
      onMailUpdated: (mail, version) => {
        mailCtrl.applyExternalMailUpdate(mail, version);
      },
    });

    const screen = createCityScreen(
      TEST_METRICS,
      makeAdCityState(terrain, { pendingMailCount: 1 }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        mailController: mailCtrl,
        notifySubscribeController: notifySubCtrl,
        adController: adCtrl,
        frozenSim: true,
        now: () => TEST_NOW,
      },
    );

    screen.openMailScreen('pending');
    const doubleBtn = mustButton(screen.view, 'mail-reward-double-level_reward_p1_4');
    expect(doubleBtn.enabled).toBe(true);
    expect(collectTexts(doubleBtn)).toContain('▶ 翻倍');

    pressButton(doubleBtn);
    await vi.waitFor(() => {
      expect(findByLabel(screen.view, 'mail-reward-claimed-level_reward_p1_4')).not.toBeNull();
    });

    expect(session.getState().money).toBe(2_000_000);
    expect(syncCtrl.getStatus().creditsApplied).toBe(2);
    expect(mailCtrl.getMailViewModel(TEST_NOW).pendingCount).toBe(0);
    expect(triggerSubscribe).toHaveBeenCalledWith('claim_level_reward');
    screen.destroy();
    mailCtrl.dispose();
    syncCtrl.dispose();
  });

  it('应用级入账经验超保底计算与防重，以及 StartFlow enter(city_ended) 通知广告控制器', async () => {
    const terrain = makeAdTerrain();
    const lv1Floor = BALANCE_CONFIG_V1.money.videoMoneyFloors[0];
    const { session, syncCtrl, applyCredits } = createCityEnv(terrain, 0, 1);

    const creditAboveFloor: PendingCredit = {
      id: 'ad_money:g1',
      seq: 1,
      source: 'ad_money',
      sourceId: 'g1',
      amount: lv1Floor + 500_000,
      gameDate: 1,
      createdAt: TEST_NOW,
    };

    const first = applyCredits([creditAboveFloor]);
    expect(first.moneyAdded).toBe(lv1Floor + 500_000);
    expect(first.xpAdded).toBeGreaterThan(0);
    expect(session.getState().xpTotal).toBe(first.xpAdded);

    const dup = applyCredits([creditAboveFloor]);
    expect(dup.moneyAdded).toBe(0);
    expect(dup.xpAdded).toBe(0);
    syncCtrl.dispose();

    const enterRuntime = makeRuntime({ videoMoneyAmount: 980_000 });
    const flow = createStartFlow({
      client: {
        enter: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          playerId: 'p1',
          privacyVersion: 1,
          requiredPrivacyVersion: 1,
          state: 'city_ended',
          syncIntervalSec: 30,
          newPlayerPaused: false,
          endedCity: {
            cityId: 'city-old',
            name: '旧城',
            endReason: 'bankrupt',
            endedAt: TEST_NOW,
          },
          adRuntime: enterRuntime,
        }),
        downloadTerrain: vi.fn(),
        evictTerrainCache: vi.fn(),
      } as unknown as GameClient,
      storage: makeKvStore(),
      now: () => TEST_NOW,
    });
    const notifySpy = vi.spyOn(flow.getRewardedAdController(), 'notifyCityEnded');
    await flow.start();
    expect(flow.store.get().screen).toBe('city_ended');
    expect(flow.getRewardedAdController().getAdRuntime().videoMoneyAmount).toBe(980_000);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    flow.dispose();
  });
});
