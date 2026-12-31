import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type CityEndedScreenState,
  type CityScreenState,
  makeLoadingState,
  type PreviewScreenState,
  type StartFlowState,
} from '../game/start-flow';
import type { MyCityController } from '../game/my-city-controller';
import { createStore } from '../game/store';
import {
  canUpdateCityEndedInPlace,
  canUpdateCityHudInPlace,
  canUpdatePreviewInPlace,
  createRootView,
  resolveUpdateOverlayMode,
} from './root-view';
import type { StartFlowUiActions, UiLayoutMetrics } from './screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from './test-helpers';

function makeDummyTerrain(seed: number): TerrainData {
  return {
    header: {
      formatVersion: 1,
      mapSize: 16,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: true, gateway: false, confluence: false, inland: false },
      terrainVersion: 1,
    },
    heights: new Uint8Array(17 * 17),
    surface: new Uint8Array(16 * 16),
    navigableBits: new Uint8Array(32),
    edgeBuildableBits: new Uint8Array(8),
  };
}

function makePreviewState(terrain: TerrainData | null): PreviewScreenState {
  return {
    screen: 'preview',
    current: {
      offerId: 'o1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '华夏联邦',
      slotX: 0,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: true, gateway: false, confluence: false, inland: false },
      hasMountain: false,
      hasForest: true,
      hasNavigableRiver: true,
      terrainScore: 80,
      terrainFileId: 'f1',
      terrainCacheKey: 'k1',
      terrainVersion: 1,
      heldUntil: 1_700_001_800_000,
      legacyStubs: [],
    },
    recentOffers: [
      {
        offerId: 'o1',
        slotId: 'c_1_1_1',
        regionName: '青川地区',
        slotX: 0,
        slotY: 0,
        climate: 'temperate',
        flags: { coastal: true, gateway: false, confluence: false, inland: false },
        heldUntil: 1_700_001_800_000,
      },
      {
        offerId: 'o2',
        slotId: 'c_1_1_2',
        regionName: '青川地区',
        slotX: 1,
        slotY: 0,
        climate: 'temperate',
        flags: { coastal: false, gateway: true, confluence: false, inland: false },
        heldUntil: 1_700_001_200_000,
      },
    ],
    regionMini: {
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryName: '华夏联邦',
      climate: 'temperate',
      currentX: 0,
      currentY: 0,
      cells: Array.from({ length: 16 }, (_, idx) => ({
        slotId: `c_1_1_${String(idx + 1)}`,
        x: idx % 4,
        y: Math.floor(idx / 4),
        status: idx === 0 ? 'current' : 'empty',
        coastal: false,
        gateway: false,
        hasRiver: false,
        riverEdges: [],
      })),
    },
    previousSlotTaken: false,
    previousCityName: null,
    terrainStatus: terrain ? 'ready' : 'loading',
    terrain,
    terrainError: null,
    selectError: null,
    selectingSlotId: null,
    canReturnToEnded: false,
    holdRemainingSec: 1_800,
    serverTimeOffsetMs: 0,
  };
}

function makeCityState(terrain: TerrainData | null): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'city-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '华夏联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level: 1,
      xp: 0,
      money: 0,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 1_700_259_200_000,
      createdAt: 1_700_000_000_000,
      clockOrigin: 1_700_000_000_000,
      syncSeq: 0,
      terrainFileId: 'f1',
      terrainCacheKey: 'k1',
      terrainVersion: 1,
      slotX: 0,
      slotY: 0,
    },
    sessionId: 'sess-1',
    terrainStatus: terrain ? 'ready' : 'loading',
    terrain,
    terrainError: null,
    money: 3_500_000,
    usedDefaultName: false,
    offline: false,
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 3,
    population: 0,
    satisfactionTier: 'normal',
    xpForNextLevel: 110,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: true,
    neighbors: [],
    neighborsStatus: 'idle',
  };
}

describe('root-view 纹理复用判定', () => {
  it('preview 仅倒计时、selectingSlotId 或 selectError 变化时允许原地复用地形纹理', () => {
    const terrainA = makeDummyTerrain(1);
    const terrainB = makeDummyTerrain(2);
    const prev = makePreviewState(terrainA);

    expect(canUpdatePreviewInPlace(prev, { ...prev, holdRemainingSec: 1_799 })).toBe(true);
    expect(canUpdatePreviewInPlace(prev, { ...prev, selectingSlotId: 'c_1_1_2' })).toBe(true);
    expect(canUpdatePreviewInPlace(prev, { ...prev, selectError: '切换位置失败，请重试' })).toBe(
      true,
    );

    // 地形引用或当前位置变化必须重建并销毁旧纹理。
    expect(canUpdatePreviewInPlace(prev, { ...prev, terrain: terrainB })).toBe(false);
    expect(
      canUpdatePreviewInPlace(prev, { ...prev, current: { ...prev.current, slotId: 'c_1_1_2' } }),
    ).toBe(false);
  });

  it('city 仅 HUD 或 neighbors 变化且 terrain/initialCamera 未变时复用分块地图与相机状态', () => {
    const terrainA = makeDummyTerrain(1);
    const terrainB = makeDummyTerrain(2);
    const prev = makeCityState(terrainA);

    expect(
      canUpdateCityHudInPlace(prev, {
        ...prev,
        serverTimeOffsetMs: 5_000,
        offline: true,
        money: 3_600_000,
        protectionDaysLeft: 2,
        neighborsStatus: 'ready',
      }),
    ).toBe(true);

    expect(
      canUpdateCityHudInPlace(prev, {
        ...prev,
        initialCamera: { worldX: 0, worldY: 2048, zoom: 0.12 },
      }),
    ).toBe(false);
    expect(canUpdateCityHudInPlace(prev, { ...prev, terrain: terrainB })).toBe(false);
    expect(canUpdateCityHudInPlace(makeCityState(null), prev)).toBe(false);
    // 不同 cityId（即使同为 terrain: null）不得原地复用旧城视图与浮层
    expect(
      canUpdateCityHudInPlace(makeCityState(null), {
        ...makeCityState(null),
        city: { ...prev.city, cityId: 'city-2' },
      }),
    ).toBe(false);
  });

  it('city_ended 同一 cityId 异步更新快照/地形/原因/档案时允许原地更新，不同 cityId 必须重建', () => {
    const base: CityEndedScreenState = {
      screen: 'city_ended',
      endedCity: {
        cityId: 'city-e1',
        name: '青川市',
        endReason: 'ended',
        endedAt: 1_700_000_000_000,
        level: 4,
        population: 5_000,
      },
      visitSnapshot: null,
      terrain: null,
      playerNickname: '老规划师',
      playerNameStatus: 'approved',
      avatarId: 3,
      isOnline: true,
      loadingNewCity: false,
      errorText: null,
    };

    expect(
      canUpdateCityEndedInPlace(base, {
        ...base,
        terrain: makeDummyTerrain(3),
        endedCity: { ...base.endedCity, endReason: 'bankrupt' },
        playerNickname: '新规划师',
        avatarId: 7,
      }),
    ).toBe(true);

    expect(
      canUpdateCityEndedInPlace(base, {
        ...base,
        endedCity: { ...base.endedCity, cityId: 'city-e2' },
      }),
    ).toBe(false);
    expect(canUpdateCityEndedInPlace(makeCityState(null), base)).toBe(false);
  });
});

function makeRootViewActions(overrides?: Partial<StartFlowUiActions>): StartFlowUiActions {
  return {
    onRetry: vi.fn(),
    onReopenPrivacy: vi.fn(),
    onAgreePrivacy: vi.fn(),
    onDeclinePrivacy: vi.fn(),
    onOpenDocument: vi.fn(),
    onCloseDocument: vi.fn(),
    onSelectOffer: vi.fn(),
    onConfirmSlot: vi.fn(),
    onRetryTerrain: vi.fn(),
    onReturnToEndedCity: vi.fn(),
    onRequestNameInput: vi.fn(),
    onRollRandomName: vi.fn(),
    onBackToPreview: vi.fn(),
    onSubmitName: vi.fn(),
    onTakeoverHere: vi.fn(),
    onStartNewCity: vi.fn(),
    onDismissUpdate: vi.fn(),
    onRestartUpdate: vi.fn(),
    ...overrides,
  };
}

describe('root-view 顶层 N2 版本更新覆盖层挂载与切换', () => {
  let restoreAdapter: (() => void) | null = null;

  beforeAll(() => {
    restoreAdapter = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreAdapter?.();
  });

  const metrics: UiLayoutMetrics = {
    width: 390,
    height: 844,
    top: 44,
    bottom: 34,
    capsuleRight: 95,
    capsuleTop: 48,
    capsuleBottom: 80,
  };

  it('在任意主场景之上按 state.updateOverlay 挂载/卸载 N2 覆盖层，并正确转发按钮回调', () => {
    const onDismissUpdate = vi.fn();
    const onRestartUpdate = vi.fn();
    const initialCity = makeCityState(null);
    expect(resolveUpdateOverlayMode(initialCity)).toBe('none');

    const store = createStore<StartFlowState>(initialCity);
    const root = createRootView(
      metrics,
      store,
      makeRootViewActions({ onDismissUpdate, onRestartUpdate }),
    );

    const screenLayer = findByLabel(root.view, 'root-screen-layer');
    const overlayLayer = findByLabel(root.view, 'root-overlay-layer');
    expect(screenLayer?.children.length).toBe(1);
    expect(overlayLayer?.children.length).toBe(0);
    const initialCityView = screenLayer?.children[0];

    // 主城原地更新叠加 optional 小卡时，主城视图实例保持复用不被销毁。
    store.set({ ...initialCity, updateOverlay: 'optional', updateReason: 'app_update' });
    expect(screenLayer?.children[0]).toBe(initialCityView);
    expect(findByLabel(root.view, 'update-overlay-optional')).not.toBeNull();

    pressButton(findByLabel(root.view, 'update-btn-dismiss') as ButtonContainer | null);
    expect(onDismissUpdate).toHaveBeenCalledTimes(1);

    // 关闭小卡后覆盖层移除。
    store.set({ ...initialCity, updateOverlay: 'none' });
    expect(overlayLayer?.children.length).toBe(0);

    // 即使在 loading 场景下，required 协议不兼容整屏仍挂载在最顶层。
    store.set(
      makeLoadingState('client_outdated', 0, '版本过旧', null, {
        updateOverlay: 'required',
        updateReason: 'client_outdated',
      }),
    );
    expect(findByLabel(root.view, 'update-overlay-required')).not.toBeNull();
    expect(findByLabel(root.view, 'update-btn-dismiss')).toBeNull();

    pressButton(findByLabel(root.view, 'update-btn-restart') as ButtonContainer | null);
    expect(onRestartUpdate).toHaveBeenCalledTimes(1);

    // L2 隐私页期间暂缓 optional 兼容小卡，离开隐私页后显示；required 强制更新仍立即显示。
    const privacyOptional: StartFlowState = {
      screen: 'privacy',
      requiredVersion: 1,
      submitting: false,
      errorText: null,
      activeDocument: null,
      updateOverlay: 'optional',
      updateReason: 'app_update',
    };
    expect(resolveUpdateOverlayMode(privacyOptional)).toBe('none');
    store.set(privacyOptional);
    expect(findByLabel(root.view, 'update-overlay-optional')).toBeNull();

    const privacyRequired: StartFlowState = {
      ...privacyOptional,
      updateOverlay: 'required',
      updateReason: 'client_outdated',
    };
    expect(resolveUpdateOverlayMode(privacyRequired)).toBe('required');
    store.set(privacyRequired);
    expect(findByLabel(root.view, 'update-overlay-required')).not.toBeNull();

    root.tickFrame(16);
    root.handleWheelZoom({ x: 195, y: 422, deltaY: -60 });

    root.destroy();
  });

  it('主城视图存在地形时，tickFrame 与 handleWheelZoom 正确驱动地图且仅 neighbors 更新复用视图', () => {
    const terrain = makeDummyTerrain(9);
    const cityState = makeCityState(terrain);
    const store = createStore<StartFlowState>(cityState);
    const root = createRootView(metrics, store, makeRootViewActions());

    const mapBefore = findByLabel(root.view, 'city-map-view');
    expect(mapBefore).not.toBeNull();

    store.set({ ...cityState, neighborsStatus: 'ready', money: 4_000_000 });
    expect(findByLabel(root.view, 'city-map-view')).toBe(mapBefore);

    root.tickFrame(16);
    root.handleWheelZoom({ x: 195, y: 422, deltaY: -100 });

    // N2 系统强提示期间忽略滚轮缩放（地图缩放容器保持不变）且支持 pointerCancel 转发
    const mapWorld = findByLabel(root.view, 'city-map-world');
    expect(mapWorld).not.toBeNull();
    const scaleBeforeN2 = mapWorld?.scale.x ?? 0;

    store.set({ ...cityState, updateOverlay: 'required', updateReason: 'client_outdated' });
    root.handleWheelZoom({ x: 195, y: 422, deltaY: -300 });
    expect(mapWorld?.scale.x).toBe(scaleBeforeN2);

    root.handlePointerCancel(null);
    root.destroy();
  });

  it('city_ended 异步补齐地形、原因与账号资料时原地更新 K1，不踢出已打开的 J1/J2/J3 叠层', async () => {
    const initialEnded: CityEndedScreenState = {
      screen: 'city_ended',
      endedCity: {
        cityId: 'city-e-inplace',
        name: '青川市',
        endReason: 'ended',
        endedAt: Date.UTC(2026, 10, 10, 0, 0, 0),
        level: 4,
        population: 8_450,
      },
      visitSnapshot: null,
      terrain: null,
      playerNickname: '老城主',
      playerNameStatus: 'approved',
      avatarId: 4,
      isOnline: true,
      loadingNewCity: false,
      errorText: null,
    };
    const fakeMyCity = {
      listMyCities: vi.fn().mockResolvedValue({
        serverTime: Date.UTC(2026, 10, 10, 0, 0, 0),
        activeCity: null,
        historyCities: [],
      }),
      getCityRenameFeeInfo: vi.fn().mockReturnValue(null),
    } as unknown as MyCityController;

    const store = createStore<StartFlowState>(initialEnded);
    const root = createRootView(
      metrics,
      store,
      makeRootViewActions({ myCityController: fakeMyCity }),
    );
    const screenLayer = findByLabel(root.view, 'root-screen-layer');
    const endedViewBefore = screenLayer?.children[0];

    // 打开 K1 → J1 → J2 → J3
    pressButton(findByLabel(root.view, 'city-ended-history-btn') as ButtonContainer);
    await vi.waitFor(() => {
      expect(findByLabel(root.view, 'my-cities-screen')).not.toBeNull();
    });
    pressButton(findByLabel(root.view, 'my-cities-settings-btn') as ButtonContainer);
    pressButton(findByLabel(root.view, 'settings-account-row') as ButtonContainer);
    expect(findByLabel(root.view, 'account-screen')).not.toBeNull();
    expect(collectTexts(root.view)).toContain('老城主');

    // 后台异步补齐地形、权威结束原因与更新后的昵称
    store.set({
      ...initialEnded,
      terrain: makeDummyTerrain(11),
      endedCity: { ...initialEnded.endedCity, endReason: 'bankrupt' },
      playerNickname: '新城主',
      avatarId: 8,
    });

    // K1 视图实例被原地复用，J3 账号页保持打开不被踢出，且 K1 原因与 J3 昵称均已同步
    expect(screenLayer?.children[0]).toBe(endedViewBefore);
    expect(findByLabel(root.view, 'account-screen')).not.toBeNull();
    expect(collectTexts(root.view)).toContain('资金在红线以下过了 12 小时');
    expect(collectTexts(root.view)).toContain('新城主');

    root.destroy();
  });
});
