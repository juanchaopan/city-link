import {
  type ActiveCityBootstrap,
  type AdBeginResult,
  type AdCompleteResult,
  type AdFreeClaimResult,
  type AdRuntime,
  type AdStatusResult,
  type CitySyncResult,
  type MailItem,
  type PendingCredit,
  type SlotPreviewResult,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  computeEligibleXpMoney,
  computeHourlyXpGain,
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
  buildLocalSaveMetaKey,
  buildLocalSaveSlotKey,
  type SaveBinaryStorage,
} from '../../game/save-manager';
import {
  type CityScreenState,
  createStartFlow,
  type PreviewScreenState,
  type StartFlowController,
  type StartFlowStorage,
} from '../../game/start-flow';
import { createSyncController } from '../../game/sync-controller';
import { type GameClient, GameClientError } from '../../net/game-client';
import { buildSyncQueueStorageKey } from '../../net/sync-queue';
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

  it('C9：在城播放视频期间收到 SESSION_EXPIRED 立即中止在途 adController，播完不发 adComplete', async () => {
    const terrainBytes = encodeTerrain(makeAdTerrain(515));
    const playDeferred = createDeferred<RewardedVideoAdPlayOutcome>();
    const adComplete = vi.fn();
    const adFreeClaim = vi.fn();
    const adStatus = vi.fn();

    const activeCity: ActiveCityBootstrap = {
      cityId: 'city-sess-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '会话城',
      nameStatus: 'approved',
      level: 1,
      xp: 0,
      money: 100_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: TEST_NOW,
      clockOrigin: TEST_NOW,
      syncSeq: 1,
      terrainFileId: 't-sess',
      terrainCacheKey: 'k-sess',
      terrainVersion: 1,
      slotX: 0,
      slotY: 0,
    };

    const flow = createStartFlow({
      client: {
        enter: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          playerId: 'p1',
          privacyVersion: 1,
          requiredPrivacyVersion: 1,
          state: 'active_city',
          syncIntervalSec: 30,
          newPlayerPaused: false,
          city: activeCity,
          sessionId: 'sess-a',
          adRuntime: makeRuntime(),
        }),
        downloadTerrain: vi.fn().mockResolvedValue(terrainBytes),
        evictTerrainCache: vi.fn(),
        resumeSession: vi.fn().mockRejectedValue(
          new GameClientError({
            kind: 'server',
            code: 'SESSION_EXPIRED',
            message: '已在另一台设备登录',
          }),
        ),
        adBegin: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          adGrantId: 'adg-sess-1',
          purpose: 'video_money',
          targetId: 'city-sess-1',
          adMode: 'fallback',
          freeGrantRemaining: { ...BASE_QUOTAS },
        }),
        adComplete,
        adFreeClaim,
        adStatus,
      } as unknown as GameClient,
      storage: makeKvStore(),
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: vi.fn(() => playDeferred.promise),
      },
      now: () => TEST_NOW,
    });

    await flow.start();
    const adCtrl = flow.getRewardedAdController();
    const adTask = adCtrl.trigger({
      purpose: 'video_money',
      cityId: 'city-sess-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(adCtrl.isBusy()).toBe(true);
    });

    // 播放视频期间触发会话过期
    await flow.verifySession();
    expect(flow.store.get().screen).toBe('session_conflict');
    expect(adCtrl.isBusy()).toBe(false);

    // 视频播完返回 completed 后不再发任何领奖请求
    playDeferred.resolve({ status: 'completed' });
    await expect(adTask).resolves.toEqual({ status: 'dismissed', purpose: 'video_money' });
    expect(adComplete).not.toHaveBeenCalled();
    expect(adFreeClaim).not.toHaveBeenCalled();
    expect(adStatus).not.toHaveBeenCalled();
    expect(adCtrl.getPendingMoney()).toBeNull();
    flow.dispose();
  });

  it('C10：city.sync 带旧 xp + 超保底 ad_money newCredits 时，入账新增经验不被旧 metaPatch 覆写', async () => {
    const terrain = makeAdTerrain(606);
    const terrainBytes = encodeTerrain(terrain);
    const lv1Floor = BALANCE_CONFIG_V1.money.videoMoneyFloors[0];
    const creditAmount = lv1Floor + 500_000;
    const expectedXpGain = computeHourlyXpGain({
      population: 0,
      satisfactionTier: 'neutral',
      money: creditAmount,
      eligibleIncomeCents: computeEligibleXpMoney('ad_money', creditAmount, 1, BALANCE_CONFIG_V1),
      config: BALANCE_CONFIG_V1,
    }).moneyXp;
    expect(expectedXpGain).toBeGreaterThan(0);

    const baseCity: ActiveCityBootstrap = {
      cityId: 'city-sync-xp',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '经验城',
      nameStatus: 'approved',
      level: 1,
      xp: 100,
      xpTotal: 100,
      money: 50_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: TEST_NOW,
      clockOrigin: TEST_NOW,
      syncSeq: 1,
      terrainFileId: 't-xp',
      terrainCacheKey: 'k-xp',
      terrainVersion: 1,
      slotX: 0,
      slotY: 0,
    };

    const syncResult: CitySyncResult = {
      serverTime: TEST_NOW + 1_000,
      syncSeq: 2,
      syncIntervalSec: 30,
      adjustDelta: 0,
      adjustPending: 0,
      freeGrantRemaining: { ...BASE_QUOTAS },
      gameDate: 1,
      newCredits: [
        {
          id: 'ad_money:adg-sync-1',
          seq: 1,
          source: 'ad_money',
          sourceId: 'adg-sync-1',
          cityId: 'city-sync-xp',
          amount: creditAmount,
          gameDate: 1,
          createdAt: TEST_NOW + 500,
        },
      ],
      adResults: [
        {
          adGrantId: 'adg-sync-1',
          purpose: 'video_money',
          targetId: 'city-sync-xp',
          creditSeq: 1,
        },
      ],
      xp: 120,
      xpTotal: 120,
      immediateOpResults: [],
      cityInbox: {
        creditSeq: 1,
        portsVersion: 1,
        mailVersion: 1,
        adjustFlag: false,
        tollPending: 0,
      },
      adRuntime: makeRuntime(),
    };

    const flow = createStartFlow({
      client: {
        enter: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          playerId: 'p1',
          privacyVersion: 1,
          requiredPrivacyVersion: 1,
          state: 'active_city',
          syncIntervalSec: 30,
          newPlayerPaused: false,
          city: baseCity,
          sessionId: 'sess-xp',
          adRuntime: makeRuntime(),
        }),
        downloadTerrain: vi.fn().mockResolvedValue(terrainBytes),
        evictTerrainCache: vi.fn(),
        syncCity: vi
          .fn()
          .mockResolvedValueOnce({
            ...syncResult,
            syncSeq: 1,
            newCredits: [],
            adResults: [],
            xp: 100,
            xpTotal: 100,
          })
          .mockResolvedValueOnce(syncResult),
        listCredits: vi.fn().mockResolvedValue({ serverTime: TEST_NOW, credits: [] }),
        listMails: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          items: [],
          pendingCount: 0,
          unreadNoticeCount: 0,
          mailVersion: 1,
        }),
        listBorderPorts: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          pairs: [],
          portsVersion: 1,
        }),
      } as unknown as GameClient,
      storage: makeKvStore(),
      now: () => TEST_NOW,
    });

    await flow.start();
    await flow.getSyncController()?.syncNow();

    const st = flow.store.get();
    expect(st.screen).toBe('city');
    if (st.screen === 'city') {
      expect(st.city.xp).toBe(120 + expectedXpGain);
      expect(st.city.xpTotal).toBe(120 + expectedXpGain);
    }
    expect(flow.getCitySimSession()?.getState().xpTotal).toBe(120 + expectedXpGain);
    flow.dispose();
  });

  it('C11：旧城 A 结束后开新城 B，新城 B 广告触发 CITY_ENDED 时展示新城 B 的 K1 并清理新城 B 缓存', async () => {
    const terrainBytes = encodeTerrain(makeAdTerrain(707));
    const kv = makeKvStore();
    const binMap = new Map<string, Uint8Array>();
    const binaryStorage: SaveBinaryStorage = {
      readLocalBytes: (k) => binMap.get(k) ?? null,
      writeLocalBytes: (k, bytes) => {
        binMap.set(k, bytes);
      },
      removeLocalBytes: (k) => {
        binMap.delete(k);
      },
    };

    const previewB = makeSlotResult('c_1_1_2', ['c_1_1_2'], makeRuntime());
    const cityB: ActiveCityBootstrap = {
      cityId: 'city-B',
      slotId: 'c_1_1_2',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '新城B',
      nameStatus: 'approved',
      level: 1,
      xp: 0,
      money: 200_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: TEST_NOW,
      clockOrigin: TEST_NOW,
      syncSeq: 0,
      terrainFileId: 'file-c_1_1_2',
      terrainCacheKey: 'cache-c_1_1_2',
      terrainVersion: 1,
      slotX: 1,
      slotY: 0,
    };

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
            cityId: 'city-A',
            name: '旧城A',
            endReason: 'bankrupt',
            endedAt: TEST_NOW - 10_000,
          },
          adRuntime: makeRuntime(),
        }),
        previewSlot: vi.fn().mockResolvedValue(previewB),
        createCity: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          city: cityB,
          sessionId: 'sess-B',
          usedDefaultName: false,
        }),
        downloadTerrain: vi.fn().mockResolvedValue(terrainBytes),
        evictTerrainCache: vi.fn(),
        adBegin: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          adGrantId: 'adg-cityB-1',
          purpose: 'video_money',
          targetId: 'city-B',
          adMode: 'fallback',
          freeGrantRemaining: { ...BASE_QUOTAS },
        }),
        adComplete: vi.fn().mockRejectedValue(
          new GameClientError({
            kind: 'server',
            code: 'CITY_ENDED',
            message: '城市已结束',
          }),
        ),
        adFreeClaim: vi.fn(),
        adStatus: vi.fn(),
      } as unknown as GameClient,
      storage: kv,
      binaryStorage,
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: vi.fn().mockResolvedValue({ status: 'completed' }),
      },
      now: () => TEST_NOW,
    });

    await flow.start();
    expect(flow.store.get().screen).toBe('city_ended');

    // 从旧城 A 的 K1 开新城 B
    await flow.startNewCity();
    flow.confirmSlot();
    flow.setInputText('新城B');
    await flow.submitName();
    expect(flow.store.get().screen).toBe('city');

    // 为旧城 A 与新城 B 各自写入哨兵存档/同步队列键，验证仅清理新城 B
    kv.set(buildSyncQueueStorageKey('city-A'), 'keep-a');
    kv.set(buildSyncQueueStorageKey('city-B'), 'clear-b');
    kv.set(buildLocalSaveMetaKey('city-B'), 'meta-b');
    binMap.set(buildLocalSaveSlotKey('city-B', 'a'), new Uint8Array([1]));
    binMap.set(buildLocalSaveSlotKey('city-B', 'b'), new Uint8Array([2]));

    const outcome = await flow.getRewardedAdController().trigger({
      purpose: 'video_money',
      cityId: 'city-B',
      isOnline: true,
    });
    expect(outcome).toEqual({ status: 'city_ended', purpose: 'video_money' });

    const ended = flow.store.get();
    expect(ended.screen).toBe('city_ended');
    if (ended.screen === 'city_ended') {
      expect(ended.endedCity.cityId).toBe('city-B');
      expect(ended.endedCity.name).toBe('新城B');
    }
    expect(kv.get(buildSyncQueueStorageKey('city-B'))).toBeNull();
    expect(kv.get(buildLocalSaveMetaKey('city-B'))).toBeNull();
    expect(binMap.has(buildLocalSaveSlotKey('city-B', 'a'))).toBe(false);
    expect(binMap.has(buildLocalSaveSlotKey('city-B', 'b'))).toBe(false);
    expect(kv.get(buildSyncQueueStorageKey('city-A'))).toBe('keep-a');
    flow.dispose();
  });

  it('C12：A1b 换位置在途时禁用底部最近留位卡、确认按钮与顶部返回按钮并阻止并发 slot.select，结束后自动恢复', async () => {
    const terrainBytes = encodeTerrain(makeAdTerrain(808));
    const preview1 = makeSlotResult('c_1_1_1', ['c_1_1_1', 'c_1_1_2', 'c_1_1_3'], makeRuntime());
    const preview2 = makeSlotResult(
      'c_1_1_4',
      ['c_1_1_4', 'c_1_1_1', 'c_1_1_2'],
      makeRuntime({ remainingPatch: { reroll_slot: 2 } }),
    );
    const completeDeferred = createDeferred<AdCompleteResult>();
    const selectSlot = vi.fn<GameClient['selectSlot']>().mockResolvedValue(preview1);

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
            cityId: 'city-prev',
            name: '前城',
            endReason: 'ended',
            endedAt: TEST_NOW - 5_000,
          },
          adRuntime: makeRuntime(),
        }),
        previewSlot: vi.fn().mockResolvedValue(preview1),
        selectSlot,
        downloadTerrain: vi.fn().mockResolvedValue(terrainBytes),
        evictTerrainCache: vi.fn(),
        adBegin: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          adGrantId: 'adg-reroll-lock',
          purpose: 'reroll_slot',
          targetId: 'c_1_1_1',
          adMode: 'fallback',
          freeGrantRemaining: { ...BASE_QUOTAS },
        }),
        adComplete: vi.fn().mockImplementation(() => completeDeferred.promise),
        adFreeClaim: vi.fn(),
        adStatus: vi.fn(),
      } as unknown as GameClient,
      storage: makeKvStore(),
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: vi.fn().mockResolvedValue({ status: 'completed' }),
      },
      now: () => TEST_NOW,
    });

    await flow.start();
    await flow.startNewCity();
    const initialPreview = flow.store.get() as PreviewScreenState;
    expect(initialPreview.canReturnToEnded).toBe(true);

    const screen = createPreviewScreen(TEST_METRICS, initialPreview, {
      onConfirmSlot: () => {
        flow.confirmSlot();
      },
      onSelectOffer: (slotId) => {
        void flow.selectOffer(slotId);
      },
      onRerollSlot: () => {
        void flow.rerollSlot();
      },
      onRetryTerrain: () => undefined,
      onReturnToEndedCity: () => {
        flow.returnToEndedCity();
      },
      adController: flow.getRewardedAdController(),
    });

    const offerCard2 = mustButton(screen.view, 'preview-offer-card-c_1_1_2');
    const backBtn = mustButton(screen.view, 'top-bar-back-btn');
    expect(offerCard2.enabled).toBe(true);
    expect(backBtn.enabled).toBe(true);

    // 发起换位置（在途）
    const rerollTask = flow.rerollSlot();
    await vi.waitFor(() => {
      expect(flow.getRewardedAdController().isBusy()).toBe(true);
    });

    expect(offerCard2.enabled).toBe(false);
    expect(backBtn.enabled).toBe(false);
    expect(mustButton(screen.view, 'preview-reroll-btn').enabled).toBe(false);

    // 尝试点击留位卡、确认、返回，全部被状态机守卫拦截
    await flow.selectOffer('c_1_1_2');
    flow.confirmSlot();
    flow.returnToEndedCity();
    expect(selectSlot).not.toHaveBeenCalled();
    expect(flow.store.get().screen).toBe('preview');

    // 换位置返回后恢复可点
    completeDeferred.resolve({
      serverTime: TEST_NOW,
      status: 'executed',
      adGrantId: 'adg-reroll-lock',
      purpose: 'reroll_slot',
      targetId: 'c_1_1_1',
      slotPreview: preview2,
      adRuntime: preview2.adRuntime ?? makeRuntime(),
    });
    await rerollTask;
    expect(flow.getRewardedAdController().isBusy()).toBe(false);
    expect(offerCard2.enabled).toBe(true);
    expect(backBtn.enabled).toBe(true);
    const updated = flow.store.get();
    expect(updated.screen === 'preview' && updated.current.slotId === 'c_1_1_4').toBe(true);

    screen.destroy();
    flow.dispose();
  });

  it('C13：CityBuildHost.destroy() 后 B4/D8 异步失败 resolve 不向已销毁 toast.layer 挂节点也不抛错，且 StartFlow.dispose() 立即取消 SSV 定时器', async () => {
    const terrain = makeAdTerrain(909);

    // 1. B4 补钱异步失败在 destroy() 之后到达
    const b4Deferred = createDeferred<AdCompleteResult>();
    const b4Env = createCityEnv(terrain, 5_000, 4);
    const b4Harness = createAdMockPort({
      configured: true,
      adRuntime: makeRuntime({ videoMoneyAmount: 360_000 }),
      adCompleteImpl: () => b4Deferred.promise,
    });
    const b4AdCtrl = createRewardedAdController({
      client: b4Harness.client,
      adPort: b4Harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime({ videoMoneyAmount: 360_000 }),
    });
    const b4Screen = createCityScreen(TEST_METRICS, makeAdCityState(terrain, { money: 5_000 }), {
      onRetryTerrain: () => undefined,
      simSession: b4Env.session,
      adController: b4AdCtrl,
      frozenSim: true,
      now: () => TEST_NOW,
    });
    if (!b4Screen.buildHost) throw new Error('expected buildHost');
    b4Screen.buildHost.buildController.selectTool('two_lane');
    b4Screen.buildHost.buildController.beginStroke(10, 50);
    b4Screen.buildHost.buildController.updateStroke(15, 50);
    b4Screen.buildHost.buildController.endStroke();

    pressButton(mustButton(b4Screen.view, 'build-price-video-topup'));
    await vi.waitFor(() => {
      expect(b4Harness.client.adComplete).toHaveBeenCalledTimes(1);
    });
    const b4ToastLayer = mustNode(b4Screen.view, 'city-build-toast-layer');
    b4Screen.destroy();
    // 模拟 B4 异步返回失败结果（reject 被 controller 转为 status: 'failed'）
    b4Harness.client.adComplete.mockReset();
    b4Deferred.resolve(
      Promise.reject(
        new GameClientError({ kind: 'network', message: 'net fail' }),
      ) as unknown as AdCompleteResult,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(b4ToastLayer.children).toHaveLength(0);
    b4Env.syncCtrl.dispose();

    // 2. D8 加速异步失败在 destroy() 之后到达
    const d8Deferred = createDeferred<AdCompleteResult>();
    const d8Env = createCityEnv(terrain, 500_000, 4);
    const d8State = d8Env.session.getState();
    upsertFacility(d8State, {
      id: 951,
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
    d8State.constructions.set(751, {
      id: 751,
      objectId: 951,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: TEST_NOW - 60_000,
      finishAt: TEST_NOW + 50 * 60_000,
      undoUntil: TEST_NOW - 50_000,
      paid: 90_000,
    });
    d8Env.session.notifyStateMutated(undefined, TEST_NOW);

    const d8Harness = createAdMockPort({
      configured: true,
      adCompleteImpl: () => d8Deferred.promise,
    });
    const d8AdCtrl = createRewardedAdController({
      client: d8Harness.client,
      adPort: d8Harness.adPort,
      getPlayerId: () => 'p1',
      now: () => TEST_NOW,
      initialAdRuntime: makeRuntime(),
    });
    const d8Screen = createCityScreen(TEST_METRICS, makeAdCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: d8Env.session,
      adController: d8AdCtrl,
      frozenSim: true,
      now: () => TEST_NOW,
    });
    if (!d8Screen.buildHost) throw new Error('expected buildHost');
    expect(d8Screen.buildHost.openInspectBubbleAtTile(tileIndexOf(20, 40, SIM_MAP_SIZE))).toBe(
      true,
    );
    pressButton(mustButton(d8Screen.view, 'construction-speedup-button'));
    await vi.waitFor(() => {
      expect(d8Harness.client.adComplete).toHaveBeenCalledTimes(1);
    });
    const d8ToastLayer = mustNode(d8Screen.view, 'city-build-toast-layer');
    d8Screen.destroy();
    d8Deferred.resolve(
      Promise.reject(
        new GameClientError({ kind: 'network', message: 'speedup net fail' }),
      ) as unknown as AdCompleteResult,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(d8ToastLayer.children).toHaveLength(0);
    d8Env.syncCtrl.dispose();

    // 3. StartFlow.dispose() 透传并取消在途 SSV setTimeout，不再发出任何 adStatus 请求
    const ssvRuntime = makeRuntime({ adMode: 'ssv' });
    const timers: { readonly handle: symbol; readonly fn: () => void }[] = [];
    const cancelled: unknown[] = [];
    const adStatus = vi.fn();
    const flow = createStartFlow({
      client: {
        enter: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          playerId: 'p1',
          privacyVersion: 1,
          requiredPrivacyVersion: 1,
          state: 'needs_slot',
          syncIntervalSec: 30,
          newPlayerPaused: false,
          adRuntime: ssvRuntime,
        }),
        previewSlot: vi.fn().mockResolvedValue(makeSlotResult('c_1_1_1', ['c_1_1_1'], ssvRuntime)),
        downloadTerrain: vi.fn().mockResolvedValue(encodeTerrain(terrain)),
        evictTerrainCache: vi.fn(),
        adBegin: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          adGrantId: 'adg-ssv-dispose',
          purpose: 'video_money',
          targetId: 'city-1',
          adMode: 'ssv',
          freeGrantRemaining: { ...BASE_QUOTAS },
        }),
        adComplete: vi.fn().mockResolvedValue({
          serverTime: TEST_NOW,
          status: 'pending',
          adGrantId: 'adg-ssv-dispose',
          purpose: 'video_money',
          targetId: 'city-1',
          adRuntime: ssvRuntime,
        }),
        adFreeClaim: vi.fn(),
        adStatus,
      } as unknown as GameClient,
      storage: makeKvStore(),
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: vi.fn().mockResolvedValue({ status: 'completed' }),
      },
      now: () => TEST_NOW,
      scheduleTimeout: (fn) => {
        const handle = Symbol('flow-ssv-timer');
        timers.push({ handle, fn });
        return handle;
      },
      cancelTimeout: (handle) => {
        cancelled.push(handle);
      },
    });
    await flow.start();

    const ssvTask = flow.getRewardedAdController().trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(timers.length).toBeGreaterThanOrEqual(1);
    });
    const lastTimer = timers[timers.length - 1];
    flow.dispose();
    expect(cancelled).toContain(lastTimer?.handle);
    await expect(ssvTask).resolves.toEqual({ status: 'dismissed', purpose: 'video_money' });
    lastTimer?.fn();
    await Promise.resolve();
    expect(adStatus).not.toHaveBeenCalled();
  });
});
