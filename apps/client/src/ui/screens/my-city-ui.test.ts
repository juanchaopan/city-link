import { type HistoryCitySummary, type MyCitySummary, SYSTEM_AVATARS } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, createGoldenTestTerrain, SIM_MAP_SIZE } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClientSettingsStore } from '../../game/client-settings';
import {
  HELP_PAGE_ORDER,
  resolveHelpPageForBuildTool,
  resolveHelpPageForUnlockItem,
} from '../../game/help-catalog';
import { createLevelController } from '../../game/level-controller';
import type { MyCityController } from '../../game/my-city-controller';
import { createCitySimSession } from '../../game/city-sim-bridge';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createAccountScreen } from './account-screen';
import { createCityEndConfirmScreen } from './city-end-confirm-screen';
import { createCityEndedScreen, createCityScreen } from './city-screen';
import { createForcedRenameModal } from './forced-rename-modal';
import { createHelpScreen } from './help-screen';
import { createHistoryVisitScreen } from './history-visit-screen';
import { HOLD_CONFIRM_DURATION_MS } from './hold-button';
import { createMyCitiesScreen } from './my-cities-screen';
import { createSettingsScreen } from './settings-screen';
import { createTutorialDemoScreen, TUTORIAL_DEMO_STEP_MS } from './tutorial-demo-screen';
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

// 2026-11-10 08:00:00 UTC+8 (Beijing)
const SAMPLE_ENDED_AT_MS = Date.UTC(2026, 10, 10, 0, 0, 0);

function makePointerEvent(pointerId: number, x = 20, y = 20): FederatedPointerEvent {
  return {
    pointerId,
    global: { x, y },
    stopPropagation: vi.fn(),
  } as unknown as FederatedPointerEvent;
}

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
      seed: 707,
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

function makeActiveSummary(overrides: Partial<MyCitySummary> = {}): MyCitySummary {
  return {
    cityId: 'city-active',
    name: '青川市',
    nameStatus: 'approved',
    nameChangedAt: null,
    level: 4,
    population: 8_450,
    regionName: '临江地区',
    climate: 'temperate',
    terrainFileId: 't-active',
    terrainCacheKey: 'k-active',
    terrainVersion: 1,
    ...overrides,
  };
}

function makeHistorySummary(overrides: Partial<HistoryCitySummary> = {}): HistoryCitySummary {
  return {
    cityId: 'city-hist-1',
    name: '南屿',
    nameStatus: 'approved',
    nameChangedAt: null,
    level: 3,
    population: 4_200,
    regionName: '临江地区',
    climate: 'temperate',
    terrainFileId: 't-hist-1',
    terrainCacheKey: 'k-hist-1',
    terrainVersion: 1,
    endedAt: Date.UTC(2026, 8, 12, 4, 0, 0),
    endReason: 'inactive',
    ...overrides,
  };
}

function makeMemorySettingsStore() {
  const map = new Map<string, string>();
  return createClientSettingsStore({
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  });
}

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  const level = overrides.city?.level ?? 4;
  return {
    screen: 'city',
    city: {
      cityId: 'city-u5-1',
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
      money: 2_000_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: SAMPLE_ENDED_AT_MS,
      clockOrigin: SAMPLE_ENDED_AT_MS,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
      ...overrides.city,
    },
    sessionId: 'sess-u5',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money: 2_000_000,
    displayMoney: 2_000_000,
    logicalMoney: 2_000_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 8_450,
    satisfactionTier: 'good',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[level] ?? 0,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: SAMPLE_ENDED_AT_MS,
    ...overrides,
  };
}

function holdToConfirm(
  node: Container | null,
  step: (ms: number) => void,
  durationMs: number,
): void {
  if (!node) throw new Error('expected hold button node');
  node.emit('pointerdown', makePointerEvent(1));
  step(durationMs);
}

describe('Unit 5 UI：K1 / K2 / J1 / I3b / J2 / J2-Demo / J3 / J4 / S2', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('K1 城市结束整屏：四种原因短语与图标、北京日期、开新城与看历史城市进 J1 并返回 K1', async () => {
    const cases: readonly [string, string][] = [
      ['border_deadline', '邻居的线头 7 天没接上'],
      ['bankrupt', '资金在红线以下过了 12 小时'],
      ['inactive', '30 天没有打开游戏'],
      ['player_ended', '你结束了这座城市'],
    ];

    for (const [endReason, expectedPhrase] of cases) {
      const state: CityEndedScreenState = {
        screen: 'city_ended',
        endedCity: {
          cityId: 'city-e',
          name: '青川市',
          endReason,
          endedAt: SAMPLE_ENDED_AT_MS,
          level: 4,
          population: 8_450,
        },
        loadingNewCity: false,
        errorText: null,
      };
      const screen = createCityEndedScreen(METRICS, state, { onStartNewCity: vi.fn() });
      const texts = collectTexts(screen.view);
      expect(texts).toContain('青川市结束了');
      expect(texts).toContain(expectedPhrase);
      expect(texts).toContain('2026-11-10 · Lv4 · 8,450 人');
      expect(findByLabel(screen.view, `city-ended-reason-icon-${endReason}`)).not.toBeNull();
      screen.destroy();
    }

    const onStartNewCity = vi.fn();
    const listCities = vi.fn().mockResolvedValue({
      serverTime: SAMPLE_ENDED_AT_MS,
      activeCity: null,
      historyCities: [makeHistorySummary()],
    });
    const fakeMyCity = {
      listMyCities: listCities,
      loadHistoryVisit: vi.fn().mockResolvedValue({
        summary: makeHistorySummary(),
        visitSnapshot: null,
        terrain: null,
      }),
    } as unknown as MyCityController;

    const ended = createCityEndedScreen(
      METRICS,
      {
        screen: 'city_ended',
        endedCity: {
          cityId: 'city-e',
          name: '青川市',
          endReason: 'player_ended',
          endedAt: SAMPLE_ENDED_AT_MS,
          level: 4,
          population: 8_450,
        },
        loadingNewCity: false,
        errorText: null,
      },
      { onStartNewCity, myCityController: fakeMyCity },
    );

    pressButton(findByLabel(ended.view, 'city-ended-new-city-btn') as ButtonContainer);
    expect(onStartNewCity).toHaveBeenCalledTimes(1);

    // 点“看历史城市”进入 J1，点返回回到 K1
    pressButton(findByLabel(ended.view, 'city-ended-history-btn') as ButtonContainer);
    await vi.waitFor(() => {
      expect(findByLabel(ended.view, 'my-cities-screen')).not.toBeNull();
      expect(collectTexts(ended.view)).toContain('南屿');
    });
    expect(findByLabel(ended.view, 'my-cities-current-card')).toBeNull();

    pressButton(findByLabel(ended.view, 'top-bar-back-btn') as ButtonContainer);
    expect(findByLabel(ended.view, 'my-cities-screen')).toBeNull();
    ended.destroy();
  });

  it('K2 结束确认整屏：有广告/无广告文案、长按 1 秒确认与中途松手回零、返回回调', async () => {
    const onBack = vi.fn();
    const onConfirmEnd = vi.fn().mockResolvedValue({ status: 'dismissed' as const });

    const withAd = createCityEndConfirmScreen({
      metrics: METRICS,
      cityName: '青川市',
      level: 4,
      population: 8_450,
      isOnline: true,
      adAvailable: true,
      onBack,
      onConfirmEnd,
    });
    expect(collectTexts(withAd.view)).toContain('结束这座城市');
    expect(collectTexts(withAd.view)).toContain('青川市 ✓');
    expect(collectTexts(withAd.view)).toContain('▶ 按住结束');
    expect(collectTexts(withAd.view)).toContain('按住约 1 秒，再看一次视频');

    // 未按满松手回零，不触发
    const holdNode = findByLabel(withAd.view, 'end-confirm-hold-btn');
    holdNode?.emit('pointerdown', makePointerEvent(1));
    withAd.tickFrame?.(500);
    holdNode?.emit('pointerup', makePointerEvent(1));
    expect(withAd.holdButton.getHoldProgress()).toBe(0);
    expect(onConfirmEnd).not.toHaveBeenCalled();

    // 按满 1 秒触发确认；视频中途关闭后进度归零
    holdToConfirm(holdNode, (ms) => withAd.tickFrame?.(ms), HOLD_CONFIRM_DURATION_MS);
    await vi.waitFor(() => {
      expect(onConfirmEnd).toHaveBeenCalledTimes(1);
    });
    pressButton(findByLabel(withAd.view, 'top-bar-back-btn') as ButtonContainer);
    expect(onBack).toHaveBeenCalledTimes(1);
    withAd.destroy();

    // 无广告可用态与断网态
    const noAd = createCityEndConfirmScreen({
      metrics: METRICS,
      cityName: '青川市',
      level: 4,
      population: 8_450,
      isOnline: true,
      adAvailable: false,
      onBack: vi.fn(),
      onConfirmEnd: vi.fn(),
    });
    expect(collectTexts(noAd.view)).toContain('按住结束');
    expect(collectTexts(noAd.view)).toContain('按住就结束，不限次数');
    noAd.destroy();

    const offline = createCityEndConfirmScreen({
      metrics: METRICS,
      cityName: '青川市',
      level: 4,
      population: 8_450,
      isOnline: false,
      adAvailable: true,
      onBack: vi.fn(),
      onConfirmEnd: vi.fn(),
    });
    expect(findByLabel(offline.view, 'end-confirm-offline-badge')).not.toBeNull();
    offline.destroy();
  });

  it('J1 我的城市：正在经营卡、历史双列卡片（眼看 I3b + 长按 1 秒删除）、空状态与齿轮进设置', () => {
    const onBack = vi.fn();
    const onReturnToMap = vi.fn();
    const onVisitHistory = vi.fn();
    const onDeleteHistory = vi.fn().mockResolvedValue(undefined);
    const onOpenSettings = vi.fn();
    const hist1 = makeHistorySummary({ cityId: 'h1', name: '南屿' });
    const hist2 = makeHistorySummary({ cityId: 'h2', name: '石湾', endReason: 'player_ended' });

    const screen = createMyCitiesScreen({
      metrics: METRICS,
      initialState: {
        activeCity: makeActiveSummary(),
        historyCities: [hist1, hist2],
        isOnline: true,
        loading: false,
        errorText: null,
      },
      onBack,
      onReturnToMap,
      onVisitHistory,
      onDeleteHistory,
      onOpenSettings,
      onRetry: vi.fn(),
    });

    const texts = collectTexts(screen.view);
    expect(texts).toContain('正在经营');
    expect(texts).toContain('历史城市');
    expect(texts).toContain('青川市');
    expect(texts).toContain('南屿');
    expect(texts).toContain('石湾');

    pressButton(findByLabel(screen.view, 'my-cities-current-card') as ButtonContainer);
    expect(onReturnToMap).toHaveBeenCalledTimes(1);

    pressButton(findByLabel(screen.view, 'history-visit-btn-h1') as ButtonContainer);
    expect(onVisitHistory).toHaveBeenCalledWith(hist1);

    // 红色垃圾桶长按 1 秒删除
    holdToConfirm(
      findByLabel(screen.view, 'history-delete-btn-h2'),
      (ms) => screen.tickFrame?.(ms),
      HOLD_CONFIRM_DURATION_MS,
    );
    expect(onDeleteHistory).toHaveBeenCalledWith('h2');

    pressButton(findByLabel(screen.view, 'my-cities-settings-btn') as ButtonContainer);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    pressButton(findByLabel(screen.view, 'top-bar-back-btn') as ButtonContainer);
    expect(onBack).toHaveBeenCalledTimes(1);

    // 切换为空历史与无在用城
    screen.update({
      activeCity: null,
      historyCities: [],
      isOnline: true,
      loading: false,
      errorText: null,
    });
    expect(findByLabel(screen.view, 'my-cities-current-card')).toBeNull();
    expect(collectTexts(screen.view)).toContain('还没有结束过的城市');
    screen.destroy();
  });

  it('I3b 历史城市只读参观：顶部返回、城名等级、北京日期，只读气泡不含税率资金与按钮', () => {
    const onBack = vi.fn();
    const summary = makeHistorySummary({
      name: '南屿',
      level: 3,
      endedAt: Date.UTC(2026, 8, 12, 4, 0, 0),
    });
    const screen = createHistoryVisitScreen({
      metrics: METRICS,
      summary,
      visitSnapshot: null,
      terrain: null,
      instant: true,
      onBack,
    });

    const bannerTexts = collectTexts(screen.view);
    expect(bannerTexts).toContain('南屿 · Lv3');
    expect(bannerTexts).toContain('2026-09-12');
    expect(findByLabel(screen.view, 'city-hud-root')).toBeNull();

    // 点中一栋住宅楼：弹出只读气泡（无税、无 ¥、无操作按钮）
    screen.showInspectTarget({
      kind: 'building',
      title: '住宅建筑',
      category: 'low_house',
      stars: 3,
      populationOrJobs: 120,
      isResidential: true,
      worldX: 0,
      worldY: 2048,
      screenX: 195,
      screenY: 420,
    });
    const bubble = findByLabel(screen.view, 'history-visit-inspect-bubble');
    expect(bubble).not.toBeNull();
    const bubbleText = bubble ? collectTexts(bubble).join(' ') : '';
    expect(bubbleText).toContain('住宅建筑');
    expect(bubbleText).toContain('居民 120 人');
    expect(bubbleText).not.toContain('¥');
    expect(bubbleText).not.toContain('税');

    pressButton(findByLabel(screen.view, 'history-visit-back-btn') as ButtonContainer);
    expect(onBack).toHaveBeenCalledTimes(1);
    screen.destroy();
  });

  it('J2 设置页与 J2-Demo 重看引导：声音三开关、画质两档、改名免费/¥5,000、拒审红字与五步演示', async () => {
    const settingsStore = makeMemorySettingsStore();
    const onReauth = vi.fn().mockResolvedValue(undefined);
    const onSubmitRename = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, errorText: '名称未通过检查，换一个吧' })
      .mockResolvedValueOnce({ ok: true });
    const onOpenTutorial = vi.fn();
    const onOpenHelp = vi.fn();
    const onOpenAccount = vi.fn();
    const onOpenEnd = vi.fn();

    const j2 = createSettingsScreen({
      metrics: METRICS,
      initialState: {
        settings: settingsStore.get(),
        isOnline: true,
        hasActiveCity: true,
        displayCityName: '青川市',
        renameFeeInfo: { isFree: true, fee: 0, daysUntilFree: 0 },
      },
      onBack: vi.fn(),
      onToggleMusic: (v) => {
        settingsStore.setMusicEnabled(v);
      },
      onToggleAmbient: (v) => {
        settingsStore.setAmbientEnabled(v);
      },
      onToggleSfx: (v) => {
        settingsStore.setSfxEnabled(v);
      },
      onChangeQuality: (q) => {
        settingsStore.setGraphicsQuality(q);
      },
      onReauthSubscribe: onReauth,
      onSubmitCityRename: onSubmitRename,
      onOpenTutorialDemo: onOpenTutorial,
      onOpenHelp,
      onOpenAccount,
      onOpenEndCityConfirm: onOpenEnd,
    });

    expect(collectTexts(j2.view)).toContain('改名 · 免费');

    pressButton(findByLabel(j2.view, 'settings-toggle-sfx') as ButtonContainer);
    expect(settingsStore.get().sfxEnabled).toBe(false);
    expect(settingsStore.getVibrationEnabled()).toBe(false);

    pressButton(findByLabel(j2.view, 'settings-quality-standard') as ButtonContainer);
    expect(settingsStore.get().graphicsQuality).toBe('standard');

    pressButton(findByLabel(j2.view, 'settings-subscribe-btn') as ButtonContainer);
    expect(onReauth).toHaveBeenCalledTimes(1);

    // 30 天内付费改名文案验证
    j2.update({
      settings: settingsStore.get(),
      isOnline: true,
      hasActiveCity: true,
      displayCityName: '青川市',
      renameFeeInfo: { isFree: false, fee: 500_000, daysUntilFree: 12 },
    });
    expect(collectTexts(j2.view)).toContain('改名 · ¥5,000');

    // 打开改名输入卡：首次被拒展示红字，再次成功关闭
    pressButton(findByLabel(j2.view, 'settings-rename-btn') as ButtonContainer);
    expect(findByLabel(j2.view, 'settings-rename-modal')).not.toBeNull();
    pressButton(findByLabel(j2.view, 'settings-rename-submit-btn') as ButtonContainer);
    await vi.waitFor(() => {
      expect(collectTexts(j2.view)).toContain('▲ 名称未通过检查，换一个吧');
    });
    pressButton(findByLabel(j2.view, 'settings-rename-submit-btn') as ButtonContainer);
    await vi.waitFor(() => {
      expect(findByLabel(j2.view, 'settings-rename-modal')).toBeNull();
    });

    pressButton(findByLabel(j2.view, 'settings-tutorial-row') as ButtonContainer);
    pressButton(findByLabel(j2.view, 'settings-help-row') as ButtonContainer);
    pressButton(findByLabel(j2.view, 'settings-account-row') as ButtonContainer);
    pressButton(findByLabel(j2.view, 'settings-end-city-btn') as ButtonContainer);
    expect(onOpenTutorial).toHaveBeenCalledTimes(1);
    expect(onOpenHelp).toHaveBeenCalledTimes(1);
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
    expect(onOpenEnd).toHaveBeenCalledTimes(1);

    // 无在用城时隐藏改名与结束城行
    j2.update({
      settings: settingsStore.get(),
      isOnline: true,
      hasActiveCity: false,
    });
    expect(findByLabel(j2.view, 'settings-rename-row')).toBeNull();
    expect(findByLabel(j2.view, 'settings-end-city-row')).toBeNull();
    j2.destroy();

    // J2-Demo 五步自动演示与退出演示
    const onExitDemo = vi.fn();
    const demo = createTutorialDemoScreen({ metrics: METRICS, onExit: onExitDemo });
    expect(demo.getStepIndex()).toBe(0);
    expect(collectTexts(demo.view)).toContain('1. 修路');
    demo.tickFrame?.(TUTORIAL_DEMO_STEP_MS);
    expect(demo.getStepIndex()).toBe(1);
    expect(collectTexts(demo.view)).toContain('2. 造水厂和电厂');
    demo.tickFrame?.(TUTORIAL_DEMO_STEP_MS * 3);
    expect(demo.getStepIndex()).toBe(4);
    expect(collectTexts(demo.view)).toContain('5. 升到 2 级');
    pressButton(findByLabel(demo.view, 'tutorial-demo-exit-btn') as ButtonContainer);
    expect(onExitDemo).toHaveBeenCalledTimes(1);
    demo.destroy();
  });

  it('J3 账号页：12 动物头像选择、改昵称、隐私/用户协议全文、无撤回期二次确认长按注销', async () => {
    const onSelectAvatar = vi.fn().mockResolvedValue(undefined);
    const onSubmitNickname = vi.fn().mockResolvedValue({ ok: true });
    const onConfirmDelete = vi.fn().mockResolvedValue(undefined);

    const j3 = createAccountScreen({
      metrics: METRICS,
      initialState: { displayNickname: '青川市长', avatarId: 1, isOnline: true },
      onBack: vi.fn(),
      onSubmitNickname,
      onSelectAvatar,
      onConfirmDeleteAccount: onConfirmDelete,
    });

    for (const avatar of SYSTEM_AVATARS) {
      expect(findByLabel(j3.view, `account-avatar-${String(avatar.id)}`)).not.toBeNull();
    }
    pressButton(findByLabel(j3.view, 'account-avatar-5') as ButtonContainer);
    expect(onSelectAvatar).toHaveBeenCalledWith(5);

    // 打开隐私指引全文
    pressButton(findByLabel(j3.view, 'account-privacy-row') as ButtonContainer);
    expect(collectTexts(j3.view)).toContain('用户隐私保护指引');

    // 打开用户协议全文
    pressButton(findByLabel(j3.view, 'account-terms-row') as ButtonContainer);
    expect(collectTexts(j3.view)).toContain('用户协议');

    // 打开注销二次确认，检查无撤回期说明并按住 1 秒确认
    pressButton(findByLabel(j3.view, 'account-delete-row') as ButtonContainer);
    const delTexts = collectTexts(j3.view).join(' ');
    expect(delTexts).toContain('注销账号？');
    expect(delTexts).toContain('不设撤回期，确认后立即注销');

    holdToConfirm(
      findByLabel(j3.view, 'account-delete-confirm-hold'),
      (ms) => j3.tickFrame?.(ms),
      HOLD_CONFIRM_DURATION_MS,
    );
    await vi.waitFor(() => {
      expect(onConfirmDelete).toHaveBeenCalledTimes(1);
    });
    j3.destroy();
  });

  it('J4 帮助页 12 系统渲染与相关页跳转，以及 C5/建造托盘 `?` 和满级开新城直通接线', () => {
    const j4 = createHelpScreen({
      metrics: METRICS,
      initialPageId: 'rail',
      showPageTabs: true,
      onBack: vi.fn(),
    });
    expect(collectTexts(j4.view)).toContain('帮助 · 铁路与货运站');
    expect(findByLabel(j4.view, 'help-diagram-rail')).not.toBeNull();

    // 点底部相关页签直接切换
    pressButton(findByLabel(j4.view, 'help-related-borders') as ButtonContainer);
    expect(j4.getCurrentPageId()).toBe('borders');
    expect(collectTexts(j4.view)).toContain('帮助 · 边界接口与线头');

    // 遍历验证全部 12 页矢量示意图与 3 步均无报错
    for (const pageId of HELP_PAGE_ORDER) {
      j4.selectPage(pageId);
      expect(findByLabel(j4.view, `help-diagram-${pageId}`)).not.toBeNull();
    }
    j4.destroy();

    // 主城内接线：C5 等级小卡 `?` → J4、满级开新城 → K2、建造托盘 `?` → J4
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 10, money: 2_000_000 });
    const levelCtrl = createLevelController({
      session,
      client: { levelUp: vi.fn() },
      getContext: () => ({
        cityId: 'city-u5-1',
        sessionId: 'sess-u5',
        isOnline: true,
        coastal: false,
      }),
      now: () => SAMPLE_ENDED_AT_MS,
    });
    const cityScreen = createCityScreen(
      METRICS,
      makeCityState(terrain, { city: { ...makeCityState(terrain).city, level: 10 } }),
      {
        onRetryTerrain: vi.fn(),
        simSession: session,
        levelController: levelCtrl,
        frozenSim: true,
        now: () => SAMPLE_ENDED_AT_MS,
      },
    );

    // 1. C5 解锁项 `?` → J4，`<` 返回回 C5
    cityScreen.openLevelCard();
    const firstUnlock = levelCtrl.getLevelViewModel().currentLevelUnlocks[0];
    if (!firstUnlock) throw new Error('expected lv10 unlock');
    pressButton(
      findByLabel(cityScreen.view, `level-unlock-item-${firstUnlock.id}`) as ButtonContainer,
    );
    pressButton(findByLabel(cityScreen.view, 'level-unlock-help-btn') as ButtonContainer);
    expect(findByLabel(cityScreen.view, 'help-screen')).not.toBeNull();
    const expectedUnlockHelp = resolveHelpPageForUnlockItem(firstUnlock.id);
    expect(findByLabel(cityScreen.view, `help-diagram-${expectedUnlockHelp}`)).not.toBeNull();
    pressButton(findByLabel(cityScreen.view, 'top-bar-back-btn') as ButtonContainer);
    expect(findByLabel(cityScreen.view, 'help-screen')).toBeNull();
    expect(findByLabel(cityScreen.view, 'level-mini-card')).not.toBeNull();

    // 2. C5 满级“开新城” → K2，`<` 返回回 C5
    pressButton(findByLabel(cityScreen.view, 'level-new-city-btn') as ButtonContainer);
    expect(findByLabel(cityScreen.view, 'city-end-confirm-screen')).not.toBeNull();
    pressButton(findByLabel(cityScreen.view, 'top-bar-back-btn') as ButtonContainer);
    expect(findByLabel(cityScreen.view, 'city-end-confirm-screen')).toBeNull();

    // 3. 建造托盘卡片角 `?` → J4，`<` 返回回建造托盘
    cityScreen.buildHost?.openTray();
    const helpBadge = findByLabel(cityScreen.view, 'build-card-help-two_lane');
    expect(helpBadge).not.toBeNull();
    helpBadge?.emit('pointerup', makePointerEvent(1));
    expect(findByLabel(cityScreen.view, 'help-screen')).not.toBeNull();
    expect(
      findByLabel(cityScreen.view, `help-diagram-${resolveHelpPageForBuildTool('two_lane')}`),
    ).not.toBeNull();
    pressButton(findByLabel(cityScreen.view, 'top-bar-back-btn') as ButtonContainer);
    expect(findByLabel(cityScreen.view, 'help-screen')).toBeNull();
    expect(findByLabel(cityScreen.view, 'build-tray-root')).not.toBeNull();

    cityScreen.destroy();
  });

  it('S2 强制免费改名卡：无关闭按钮、点遮罩关不掉、违规城名顶栏显示“考拉的城市”、拒审红字与提交成功', async () => {
    const onSubmit = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, errorText: '名称未通过检查，换一个吧' })
      .mockResolvedValueOnce({ ok: true });

    const modal = createForcedRenameModal({
      metrics: METRICS,
      target: 'city',
      onSubmit,
    });

    expect(collectTexts(modal.view)).toContain('城市名要改一下');
    expect(collectTexts(modal.view)).toContain('原来的名字没通过检查，换一个吧');
    expect(collectTexts(modal.view)).toContain('免费改名');
    expect(findByLabel(modal.view, 'forced-rename-cancel-btn')).toBeNull();

    // 点外部遮罩不关闭
    const scrim = findByLabel(modal.view, 'forced-rename-scrim');
    scrim?.emit('pointerdown', makePointerEvent(1));
    expect(findByLabel(modal.view, 'forced-rename-panel')).not.toBeNull();

    // 点骰子随机填名，提交被拒展示红字，再提交通过
    pressButton(findByLabel(modal.view, 'forced-rename-dice-btn') as ButtonContainer);
    expect(modal.getInputText().length).toBeGreaterThan(0);

    await modal.triggerSubmit();
    expect(collectTexts(modal.view)).toContain('▲ 名称未通过检查，换一个吧');

    await modal.triggerSubmit();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    modal.destroy();

    // CityScreen 集成：违规态显示“考拉的城市”并自动挂出 S2 强制改名浮层
    const terrain = makeTerrain();
    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, {
        displayCityName: '考拉的城市',
        nameStatus: 'violated',
        forcedRenameTarget: 'city',
      }),
      { onRetryTerrain: vi.fn(), frozenSim: true },
    );
    const hudRoot = findByLabel(screen.view, 'city-hud-root');
    expect(hudRoot).not.toBeNull();
    expect(hudRoot ? collectTexts(hudRoot) : []).toContain('考拉的城市');
    expect(findByLabel(screen.view, 'forced-rename-modal-city')).not.toBeNull();
    screen.destroy();
  });
});
