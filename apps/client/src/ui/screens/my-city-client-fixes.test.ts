import {
  buildViolatedCityDisplayName,
  type HistoryCitySummary,
  type MyCitySummary,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, createGoldenTestTerrain, SIM_MAP_SIZE } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HistoryVisitData, MyCityController } from '../../game/my-city-controller';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createAccountScreen } from './account-screen';
import { createCityEndConfirmScreen } from './city-end-confirm-screen';
import { createCityEndedScreen, createCityScreen } from './city-screen';
import { createHistoryVisitScreen } from './history-visit-screen';
import { createHoldButton, HOLD_CONFIRM_DURATION_MS } from './hold-button';
import { createMyCitiesScreen } from './my-cities-screen';
import { createMyCityFlowHost, type MyCityFlowContext } from './my-city-flow-host';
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

const SAMPLE_TIME = Date.UTC(2026, 10, 10, 0, 0, 0);

function makePointer(pointerId: number, x = 16, y = 16): FederatedPointerEvent {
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
      seed: 901,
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

function makeHistory(overrides: Partial<HistoryCitySummary> = {}): HistoryCitySummary {
  return {
    cityId: 'hist-1',
    name: '南屿',
    nameStatus: 'approved',
    nameChangedAt: null,
    level: 3,
    population: 4_200,
    regionName: '临江地区',
    climate: 'temperate',
    terrainFileId: 't-hist',
    terrainCacheKey: 'k-hist',
    terrainVersion: 1,
    endedAt: Date.UTC(2026, 8, 12, 4, 0, 0),
    endReason: 'inactive',
    ...overrides,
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
    terrainFileId: 't-1',
    terrainCacheKey: 'k-1',
    terrainVersion: 1,
    ...overrides,
  };
}

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'city-active',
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
      money: 2_000_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: SAMPLE_TIME,
      clockOrigin: SAMPLE_TIME,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
      ...overrides.city,
    },
    sessionId: 'sess-1',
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
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[4],
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: SAMPLE_TIME,
    ...overrides,
  };
}

function holdFull(node: Container | null, tick: (ms: number) => void, pointerId = 1): void {
  if (!node) throw new Error('expected hold button node');
  node.emit('pointerdown', makePointer(pointerId));
  tick(HOLD_CONFIRM_DURATION_MS);
  node.emit('pointerup', makePointer(pointerId));
}

describe('客户端正确性审查回归测试（Batch B）', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('#10 HoldButton.resetHold 在触发后可重新武装，K2/J3/J1 失败或取消后均可再次长按', async () => {
    // 1. HoldButton 单元测试：cancelHold 保持已触发态，resetHold 归零并允许再次触发
    const onConfirmed = vi.fn();
    const hb = createHoldButton({
      name: 'test-hold',
      text: '按住',
      width: 140,
      onConfirmed,
    });
    holdFull(hb.view, (ms) => {
      hb.step(ms);
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(hb.getHoldProgress()).toBe(1);

    hb.cancelHold();
    expect(hb.getHoldProgress()).toBe(1);
    holdFull(
      hb.view,
      (ms) => {
        hb.step(ms);
      },
      2,
    );
    expect(onConfirmed).toHaveBeenCalledTimes(1);

    hb.resetHold();
    expect(hb.getHoldProgress()).toBe(0);
    holdFull(
      hb.view,
      (ms) => {
        hb.step(ms);
      },
      3,
    );
    expect(onConfirmed).toHaveBeenCalledTimes(2);
    hb.view.destroy({ children: true });

    // 2. K2 视频中途关闭后可再次长按重试
    const onConfirmEnd = vi
      .fn()
      .mockResolvedValueOnce({ status: 'dismissed' as const })
      .mockResolvedValueOnce({ status: 'unavailable' as const, message: '广告暂不可用' })
      .mockResolvedValueOnce({
        status: 'ended' as const,
        endedCity: {
          cityId: 'c1',
          name: '青川市',
          endReason: 'player_ended',
          endedAt: SAMPLE_TIME,
        },
      });
    const k2 = createCityEndConfirmScreen({
      metrics: METRICS,
      cityName: '青川市',
      level: 4,
      population: 8_450,
      isOnline: true,
      adAvailable: true,
      onBack: vi.fn(),
      onConfirmEnd,
    });
    const k2Hold = findByLabel(k2.view, 'end-confirm-hold-btn');
    holdFull(k2Hold, (ms) => k2.tickFrame?.(ms), 1);
    await vi.waitFor(() => {
      expect(k2.holdButton.getHoldProgress()).toBe(0);
    });
    holdFull(k2Hold, (ms) => k2.tickFrame?.(ms), 2);
    await vi.waitFor(() => {
      expect(onConfirmEnd).toHaveBeenCalledTimes(2);
      expect(k2.holdButton.getHoldProgress()).toBe(0);
    });
    holdFull(k2Hold, (ms) => k2.tickFrame?.(ms), 3);
    await vi.waitFor(() => {
      expect(onConfirmEnd).toHaveBeenCalledTimes(3);
    });
    k2.destroy();

    // 3. J3 注销失败后可再次长按重试
    const onConfirmDeleteAccount = vi
      .fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(undefined);
    const j3 = createAccountScreen({
      metrics: METRICS,
      initialState: { displayNickname: '老城主', avatarId: 2, isOnline: true },
      onBack: vi.fn(),
      onSubmitNickname: vi.fn().mockResolvedValue({ ok: true }),
      onSelectAvatar: vi.fn().mockResolvedValue(undefined),
      onConfirmDeleteAccount,
    });
    j3.openDeleteConfirm();
    const j3Hold = findByLabel(j3.view, 'account-delete-confirm-hold');
    holdFull(j3Hold, (ms) => j3.tickFrame?.(ms), 1);
    await vi.waitFor(() => {
      expect(collectTexts(j3.view)).toContain('按住注销');
    });
    holdFull(j3Hold, (ms) => j3.tickFrame?.(ms), 2);
    await vi.waitFor(() => {
      expect(onConfirmDeleteAccount).toHaveBeenCalledTimes(2);
    });
    j3.destroy();

    // 4. J1 删除历史城市失败后（经 flow host 抛错并提示），该卡片 🗑 按钮自动复位可再次长按重试
    const hist = makeHistory({ cityId: 'h-retry' });
    const deleteHistoryCity = vi
      .fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ serverTime: SAMPLE_TIME, cityId: 'h-retry', deleted: true });
    const onShowToast = vi.fn();
    const host = createMyCityFlowHost({
      metrics: METRICS,
      getContext: () => ({
        isOnline: true,
        activeCity: null,
        playerNickname: '老城主',
        playerNameStatus: 'approved',
        avatarId: 2,
      }),
      getMyCityController: () =>
        ({
          listMyCities: vi.fn().mockResolvedValue({
            serverTime: SAMPLE_TIME,
            activeCity: null,
            historyCities: [hist],
          }),
          loadHistoryVisit: vi.fn().mockResolvedValue({
            summary: hist,
            visitSnapshot: null,
            terrain: null,
          }),
          deleteHistoryCity,
        }) as unknown as MyCityController,
      onShowToast,
    });
    host.openMyCities();
    await vi.waitFor(() => {
      expect(findByLabel(host.view, 'history-delete-btn-h-retry')).not.toBeNull();
    });
    const trashBtn = findByLabel(host.view, 'history-delete-btn-h-retry');
    holdFull(
      trashBtn,
      (ms) => {
        host.tickFrame(ms);
      },
      1,
    );
    await vi.waitFor(() => {
      expect(onShowToast).toHaveBeenCalledWith('删除历史城市失败，请稍后重试');
    });
    holdFull(
      trashBtn,
      (ms) => {
        host.tickFrame(ms);
      },
      2,
    );
    await vi.waitFor(() => {
      expect(deleteHistoryCity).toHaveBeenCalledTimes(2);
    });
    host.destroy();
  });

  it('#12 主城 HUD 资金/时钟跳动触发 syncExternalState 时，不重建 J1 也不中断正在按住的 1 秒删除', async () => {
    const terrain = makeTerrain();
    const hist = makeHistory({ cityId: 'h-keep-hold' });
    const deleteHistoryCity = vi.fn().mockResolvedValue({
      serverTime: SAMPLE_TIME,
      cityId: 'h-keep-hold',
      deleted: true,
    });
    const fakeMyCity = {
      listMyCities: vi.fn().mockResolvedValue({
        serverTime: SAMPLE_TIME,
        activeCity: makeActiveSummary(),
        historyCities: [hist],
      }),
      loadHistoryVisit: vi.fn().mockResolvedValue({
        summary: hist,
        visitSnapshot: null,
        terrain: null,
      }),
      deleteHistoryCity,
    } as unknown as MyCityController;

    const initial = makeCityState(terrain);
    const screen = createCityScreen(METRICS, initial, {
      onRetryTerrain: vi.fn(),
      myCityController: fakeMyCity,
      frozenSim: true,
      now: () => SAMPLE_TIME,
    });

    pressButton(findByLabel(screen.view, 'city-my-cities-button') as ButtonContainer);
    await vi.waitFor(() => {
      expect(findByLabel(screen.view, 'history-delete-btn-h-keep-hold')).not.toBeNull();
    });

    // 开始按住 🗑 600ms（尚未满 1 秒）
    const trashBefore = findByLabel(screen.view, 'history-delete-btn-h-keep-hold');
    trashBefore?.emit('pointerdown', makePointer(1));
    screen.tickFrame(600);
    expect(deleteHistoryCity).not.toHaveBeenCalled();

    // 外部推送多次无关的 HUD 资金与时钟更新
    screen.updateHud({ ...initial, money: 2_120_000, displayMoney: 2_120_000 });
    screen.updateHud({
      ...initial,
      money: 2_250_000,
      displayMoney: 2_250_000,
      clockNowMs: SAMPLE_TIME + 5_000,
    });

    // 同一按钮实例保持挂载，继续按 500ms 顺利完成删除
    expect(findByLabel(screen.view, 'history-delete-btn-h-keep-hold')).toBe(trashBefore);
    screen.tickFrame(500);
    await vi.waitFor(() => {
      expect(deleteHistoryCity).toHaveBeenCalledWith('h-keep-hold');
    });
    screen.destroy();
  });

  it('#13 K1 → J1 → J2 → J3 读取实时昵称、头像与在线状态，且原地更新立即同步到 J3', async () => {
    const endedState: CityEndedScreenState = {
      screen: 'city_ended',
      endedCity: {
        cityId: 'city-e-live',
        name: '青川市',
        endReason: 'player_ended',
        endedAt: SAMPLE_TIME,
        level: 5,
        population: 9_000,
      },
      playerNickname: '星海市长',
      playerNameStatus: 'approved',
      avatarId: 6,
      isOnline: true,
      loadingNewCity: false,
      errorText: null,
    };
    const fakeMyCity = {
      listMyCities: vi.fn().mockResolvedValue({
        serverTime: SAMPLE_TIME,
        activeCity: null,
        historyCities: [],
      }),
      getCityRenameFeeInfo: vi.fn().mockReturnValue(null),
    } as unknown as MyCityController;

    const k1 = createCityEndedScreen(METRICS, endedState, {
      onStartNewCity: vi.fn(),
      myCityController: fakeMyCity,
    });

    pressButton(findByLabel(k1.view, 'city-ended-history-btn') as ButtonContainer);
    await vi.waitFor(() => {
      expect(findByLabel(k1.view, 'my-cities-screen')).not.toBeNull();
    });
    pressButton(findByLabel(k1.view, 'my-cities-settings-btn') as ButtonContainer);
    pressButton(findByLabel(k1.view, 'settings-account-row') as ButtonContainer);
    expect(collectTexts(k1.view)).toContain('星海市长');
    expect(
      (findByLabel(k1.view, 'account-edit-nickname-btn') as ButtonContainer | null)?.enabled,
    ).toBe(true);

    // 实时资料更新 + 断网同步
    k1.updateState({ ...endedState, playerNickname: '云端市长', avatarId: 10, isOnline: false });
    expect(collectTexts(k1.view)).toContain('云端市长');
    expect(
      (findByLabel(k1.view, 'account-edit-nickname-btn') as ButtonContainer | null)?.enabled,
    ).toBe(false);
    k1.destroy();
  });

  it('#15 onVisitHistory 使用 visitToken 与栈顶校验，防止快速连点重复入栈或离开 J1 后迟到入栈', async () => {
    const histA = makeHistory({ cityId: 'h-a', name: '甲城' });
    const histB = makeHistory({ cityId: 'h-b', name: '乙城' });

    const pending = new Map<string, (data: HistoryVisitData) => void>();
    const loadHistoryVisit = vi.fn(
      (summary: HistoryCitySummary) =>
        new Promise<HistoryVisitData>((resolve) => {
          pending.set(summary.cityId, resolve);
        }),
    );

    const host = createMyCityFlowHost({
      metrics: METRICS,
      getContext: () => ({
        isOnline: true,
        activeCity: null,
        playerNickname: '老城主',
        playerNameStatus: 'approved',
        avatarId: 1,
      }),
      getMyCityController: () =>
        ({
          listMyCities: vi.fn().mockResolvedValue({
            serverTime: SAMPLE_TIME,
            activeCity: null,
            historyCities: [histA, histB],
          }),
          getCityRenameFeeInfo: vi.fn().mockReturnValue(null),
          loadHistoryVisit,
        }) as unknown as MyCityController,
      frozenSim: true,
    });

    host.openMyCities();
    await vi.waitFor(() => {
      expect(findByLabel(host.view, 'history-visit-btn-h-a')).not.toBeNull();
    });

    // 场景 1：先点 A 再立刻点 B；B 先回来进 I3b 后，A 再回来不得覆盖或重复压栈
    pressButton(findByLabel(host.view, 'history-visit-btn-h-a') as ButtonContainer);
    pressButton(findByLabel(host.view, 'history-visit-btn-h-b') as ButtonContainer);
    pending.get('h-b')?.({ summary: histB, visitSnapshot: null, terrain: null });
    await vi.waitFor(() => {
      expect(collectTexts(host.view)).toContain('乙城 · Lv3');
    });

    pending.get('h-a')?.({ summary: histA, visitSnapshot: null, terrain: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(collectTexts(host.view)).toContain('乙城 · Lv3');
    expect(collectTexts(host.view)).not.toContain('甲城 · Lv3');

    // 点一次返回直接回到 J1（证明没有多压一层 I3b）
    pressButton(findByLabel(host.view, 'history-visit-back-btn') as ButtonContainer);
    await vi.waitFor(() => {
      expect(findByLabel(host.view, 'my-cities-screen')).not.toBeNull();
    });

    // 场景 2：点 A 后立刻进 J2 设置，A 迟到返回不得把 I3b 压到 J2 上方
    pending.clear();
    pressButton(findByLabel(host.view, 'history-visit-btn-h-a') as ButtonContainer);
    pressButton(findByLabel(host.view, 'my-cities-settings-btn') as ButtonContainer);
    expect(findByLabel(host.view, 'settings-screen')).not.toBeNull();

    pending.get('h-a')?.({ summary: histA, visitSnapshot: null, terrain: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(findByLabel(host.view, 'settings-screen')).not.toBeNull();
    expect(findByLabel(host.view, 'history-visit-screen')).toBeNull();

    host.destroy();
  });

  it('#17 J3 注销进行中禁用取消按钮、销毁后迟到失败不崩，且快速切头像忽略乱序旧响应', async () => {
    // 1. 注销进行中禁用取消按钮，销毁后迟到拒错不抛出
    let rejectDelete!: (err: Error) => void;
    const onConfirmDeleteAccount = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectDelete = reject;
        }),
    );
    const j3 = createAccountScreen({
      metrics: METRICS,
      initialState: { displayNickname: '老城主', avatarId: 1, isOnline: true },
      onBack: vi.fn(),
      onSubmitNickname: vi.fn().mockResolvedValue({ ok: true }),
      onSelectAvatar: vi.fn().mockResolvedValue(undefined),
      onConfirmDeleteAccount,
    });
    j3.openDeleteConfirm();
    const cancelBtn = findByLabel(j3.view, 'account-delete-cancel-btn') as ButtonContainer | null;
    expect(cancelBtn?.enabled).toBe(true);

    holdFull(findByLabel(j3.view, 'account-delete-confirm-hold'), (ms) => j3.tickFrame?.(ms));
    expect(cancelBtn?.enabled).toBe(false);

    // 即使强行触发取消回调，注销中也不会关闭弹窗
    pressButton(cancelBtn);
    expect(findByLabel(j3.view, 'account-delete-confirm-modal')).not.toBeNull();

    // 注销进行中页面被销毁，随后请求失败也不得触碰已销毁节点
    j3.destroy();
    rejectDelete(new Error('late failure'));
    await Promise.resolve();
    await Promise.resolve();

    // 2. 快速切换头像：旧请求晚返回失败也不弹错误 toast，也不覆盖新头像
    let rejectSlow!: (err: Error) => void;
    let resolveFast!: () => void;
    let reqIdx = 0;
    let liveAvatarId = 1;
    const onShowToast = vi.fn();
    const host = createMyCityFlowHost({
      metrics: METRICS,
      getContext: (): MyCityFlowContext => ({
        isOnline: true,
        activeCity: null,
        playerNickname: '老城主',
        playerNameStatus: 'approved',
        avatarId: liveAvatarId,
      }),
      getMyCityController: () =>
        ({
          listMyCities: vi.fn().mockResolvedValue({
            serverTime: SAMPLE_TIME,
            activeCity: null,
            historyCities: [],
          }),
          getCityRenameFeeInfo: vi.fn().mockReturnValue(null),
          updateProfile: vi.fn((input: { avatarId?: number }) => {
            reqIdx += 1;
            if (reqIdx === 1) {
              return new Promise((_, reject) => {
                rejectSlow = reject;
              });
            }
            return new Promise((resolve) => {
              resolveFast = () => {
                liveAvatarId = input.avatarId ?? liveAvatarId;
                resolve({
                  serverTime: SAMPLE_TIME,
                  nickname: '老城主',
                  nameStatus: 'approved',
                  avatarId: liveAvatarId,
                });
              };
            });
          }),
        }) as unknown as MyCityController,
      onShowToast,
    });

    host.openMyCities();
    await vi.waitFor(() => {
      expect(findByLabel(host.view, 'my-cities-settings-btn')).not.toBeNull();
    });
    pressButton(findByLabel(host.view, 'my-cities-settings-btn') as ButtonContainer);
    pressButton(findByLabel(host.view, 'settings-account-row') as ButtonContainer);

    pressButton(findByLabel(host.view, 'account-avatar-2') as ButtonContainer);
    pressButton(findByLabel(host.view, 'account-avatar-5') as ButtonContainer);
    resolveFast();
    await Promise.resolve();
    await Promise.resolve();

    // 旧请求迟到失败，不得弹错 toast
    rejectSlow(new Error('stale fail'));
    await Promise.resolve();
    await Promise.resolve();
    expect(onShowToast).not.toHaveBeenCalled();
    host.destroy();
  });

  it('#9 J1 历史卡片与 I3b 顶栏对 nameStatus === violated 防御性展示动物默认城名', () => {
    const violatedHist = makeHistory({
      cityId: 'h-viol',
      name: '违规原名',
      nameStatus: 'violated',
      level: 6,
    });
    const expectedMasked = buildViolatedCityDisplayName(5);

    const j1 = createMyCitiesScreen({
      metrics: METRICS,
      initialState: {
        activeCity: null,
        historyCities: [violatedHist],
        avatarId: 5,
        isOnline: true,
        loading: false,
        errorText: null,
      },
      onBack: vi.fn(),
      onReturnToMap: vi.fn(),
      onVisitHistory: vi.fn(),
      onDeleteHistory: vi.fn().mockResolvedValue(undefined),
      onOpenSettings: vi.fn(),
      onRetry: vi.fn(),
    });
    const j1Texts = collectTexts(j1.view);
    expect(j1Texts).toContain(expectedMasked);
    expect(j1Texts).not.toContain('违规原名');
    j1.destroy();

    const i3b = createHistoryVisitScreen({
      metrics: METRICS,
      summary: violatedHist,
      visitSnapshot: null,
      terrain: null,
      avatarId: 5,
      instant: true,
      onBack: vi.fn(),
    });
    const i3bTexts = collectTexts(i3b.view);
    expect(i3bTexts).toContain(`${expectedMasked} · Lv6`);
    expect(i3bTexts).not.toContain('违规原名 · Lv6');
    i3b.destroy();
  });
});
