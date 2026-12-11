import { splitGraphemes } from '@city-link/protocol';
import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../test-helpers';
import { resolveCityDockItems } from './city-dock';
import {
  computeCityHudPlateLayout,
  computeMaintenanceBannerLayout,
  createCityEndedScreen,
  createCityScreen,
  resolveCityStatusIndicator,
  resolveConnectionStatus,
  resolveDisplayMoney,
  truncateTextToWidth,
} from './city-screen';
import type { UiLayoutMetrics } from './types';

function approxMeasurePx(text: string): number {
  let width = 0;
  for (const ch of splitGraphemes(text)) {
    // 汉字与表情按 16px，ASCII 字母/数字按 9px，省略号按 12px 估算。
    if (ch === '…') {
      width += 12;
    } else if (/^[\u0020-\u007e]$/.test(ch)) {
      width += 9;
    } else {
      width += 16;
    }
  }
  return width;
}

describe('1 级空城顶栏 HUD 布局与长名截断', () => {
  it('topY 位于微信胶囊下方时不再扣除 capsuleRight，保证 375px 竖屏有充足名牌宽度', () => {
    const wxMetrics: UiLayoutMetrics = {
      width: 375,
      height: 812,
      top: 80,
      bottom: 34,
      capsuleRight: 95,
      capsuleTop: 48,
      capsuleBottom: 80,
    };

    const layout = computeCityHudPlateLayout(wxMetrics, { sproutWidth: 70, hasOffline: false });
    expect(layout.topY).toBeGreaterThanOrEqual(wxMetrics.capsuleBottom);
    expect(layout.plateW).toBe(313);
    expect(layout.nameMaxWidth).toBe(313 - 14 - 8 - 8 - 70);
  });

  it('当顶栏与胶囊同行时正确避让 capsuleRight，但仍优先保留保护期嫩芽标与断网图标空间', () => {
    const tightMetrics: UiLayoutMetrics = {
      width: 375,
      height: 667,
      top: 20,
      bottom: 0,
      capsuleRight: 95,
      capsuleTop: 24,
      capsuleBottom: 56,
    };

    const layout = computeCityHudPlateLayout(tightMetrics, { sproutWidth: 70, hasOffline: true });
    expect(layout.topY).toBeLessThan(tightMetrics.capsuleBottom);
    expect(layout.plateW).toBe(375 - 10 - (95 + 8) - 42);
    // 名牌左内边距 + 城市名最大宽度 + 嫩芽标 + 间距 + 断网图标 + 右内边距 不超过名牌总宽。
    const usedWidth = 14 + layout.nameMaxWidth + 8 + 70 + 6 + 20 + 8;
    expect(usedWidth).toBeLessThanOrEqual(layout.plateW);
  });

  it('短名青川市完整保留，10–12 字长名与降级默认名在窄宽度下按字素安全截断加省略号', () => {
    expect(truncateTextToWidth('青川市', 200, approxMeasurePx)).toBe('青川市');
    expect(truncateTextToWidth('规划师1234的城市', 200, approxMeasurePx)).toBe('规划师1234的城市');

    const truncatedDefault = truncateTextToWidth('规划师1234的城市', 96, approxMeasurePx);
    expect(truncatedDefault.endsWith('…')).toBe(true);
    expect(approxMeasurePx(truncatedDefault)).toBeLessThanOrEqual(96);

    // 含 ZWJ 组合表情与国旗的 12 字素名称截断时绝不拆分表情序列。
    const emojiCity = '海港👨‍👩‍👧‍👦🇨🇳超级大都会城市名';
    const truncatedEmoji = truncateTextToWidth(emojiCity, 80, approxMeasurePx);
    expect(truncatedEmoji.endsWith('…')).toBe(true);
    expect(approxMeasurePx(truncatedEmoji)).toBeLessThanOrEqual(80);
    expect(truncatedEmoji).toContain('👨‍👩‍👧‍👦');
  });
});

function makeCityScreenState(overrides?: Partial<CityScreenState>): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'city-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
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
    terrainStatus: 'loading',
    terrain: null,
    terrainError: null,
    money: 3_500_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    pendingBatchCount: 0,
    isSyncing: false,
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
    ...overrides,
  };
}

describe('N3 断网与维护条、顶部待同步标记、底部置灰与平滑资金', () => {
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

  it('准确判定连接态、顶部状态位与平滑资金优先级', () => {
    const clean = makeCityScreenState();
    expect(resolveConnectionStatus(clean)).toBe('online');
    expect(resolveCityStatusIndicator(clean)).toBe('none');
    expect(resolveDisplayMoney(clean)).toBe(3_500_000);

    const pending = makeCityScreenState({
      pendingBatchCount: 2,
      displayMoney: 4_685_000,
      money: 4_820_300,
    });
    expect(resolveCityStatusIndicator(pending)).toBe('pending_sync');
    expect(resolveDisplayMoney(pending)).toBe(4_685_000);

    const syncing = makeCityScreenState({ isSyncing: true, pendingBatchCount: 0 });
    expect(resolveCityStatusIndicator(syncing)).toBe('pending_sync');

    const legacyOffline = makeCityScreenState({ connectionStatus: undefined, offline: true });
    expect(resolveConnectionStatus(legacyOffline)).toBe('offline');
    expect(resolveCityStatusIndicator(legacyOffline)).toBe('offline');

    const maint = makeCityScreenState({ connectionStatus: 'maintenance', pendingBatchCount: 3 });
    expect(resolveCityStatusIndicator(maint)).toBe('offline');
  });

  it('维护条位于第二行下方且右侧避让信封/我的城市列，断网与维护时仅置灰需联网的地区入口', () => {
    const bannerLayout = computeMaintenanceBannerLayout(metrics, 102);
    expect(bannerLayout.y).toBeGreaterThan(102);
    expect(bannerLayout.x + bannerLayout.width).toBeLessThanOrEqual(metrics.width - 60);

    const onlineDock = resolveCityDockItems('online');
    expect(onlineDock.every((item) => !item.disabled && !item.showOfflineBadge)).toBe(true);

    for (const status of ['offline', 'maintenance'] as const) {
      const dock = resolveCityDockItems(status);
      expect(dock.find((i) => i.id === 'build')).toMatchObject({
        disabled: false,
        showOfflineBadge: false,
      });
      expect(dock.find((i) => i.id === 'view')).toMatchObject({
        disabled: false,
        showOfflineBadge: false,
      });
      expect(dock.find((i) => i.id === 'region')).toMatchObject({
        disabled: true,
        showOfflineBadge: true,
      });
    }
  });

  it('维护态渲染断线图标、预计结束维护条与置灰地区按钮；切回在线待同步态后动态切换并反映 displayMoney', () => {
    const screen = createCityScreen(
      metrics,
      makeCityScreenState({
        offline: true,
        connectionStatus: 'maintenance',
        maintenanceUntil: '03:00',
        money: 3_500_000,
      }),
      { onRetryTerrain: vi.fn() },
    );

    expect(findByLabel(screen.view, 'city-status-offline')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-status-pending')).toBeNull();
    expect(findByLabel(screen.view, 'city-maintenance-banner')).not.toBeNull();
    expect(collectTexts(screen.view)).toContain('维护中，预计 03:00 结束');
    expect(collectTexts(screen.view)).toContain('¥35,000');

    const regionMaint = findByLabel(screen.view, 'city-dock-region') as ButtonContainer | null;
    const buildMaint = findByLabel(screen.view, 'city-dock-build') as ButtonContainer | null;
    expect(regionMaint?.enabled).toBe(false);
    expect(buildMaint?.enabled).toBe(true);
    expect(findByLabel(screen.view, 'city-dock-offline-badge')).not.toBeNull();

    // 无预计结束时间时降级为默认维护文案
    screen.updateHud(
      makeCityScreenState({
        offline: true,
        connectionStatus: 'maintenance',
        maintenanceUntil: undefined,
      }),
    );
    expect(collectTexts(screen.view)).toContain('服务器维护中，请稍候');

    // 恢复在线但仍有待同步批次：显示待同步小标、隐藏维护条、地区按钮恢复可用并展示 displayMoney
    screen.updateHud(
      makeCityScreenState({
        offline: false,
        connectionStatus: 'online',
        pendingBatchCount: 2,
        isSyncing: true,
        money: 4_820_300,
        displayMoney: 4_685_000,
      }),
    );
    expect(findByLabel(screen.view, 'city-status-offline')).toBeNull();
    expect(findByLabel(screen.view, 'city-status-pending')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-maintenance-banner')).toBeNull();
    expect(findByLabel(screen.view, 'city-dock-offline-badge')).toBeNull();
    expect((findByLabel(screen.view, 'city-dock-region') as ButtonContainer | null)?.enabled).toBe(
      true,
    );
    expect(collectTexts(screen.view)).toContain('¥46,850');

    // 队列清零且空闲后待同步小标自动消失
    screen.updateHud(
      makeCityScreenState({
        offline: false,
        connectionStatus: 'online',
        pendingBatchCount: 0,
        isSyncing: false,
        money: 4_820_300,
        displayMoney: 4_820_300,
      }),
    );
    expect(findByLabel(screen.view, 'city-status-pending')).toBeNull();
    expect(collectTexts(screen.view)).toContain('¥48,203');

    screen.destroy();
  });

  it('资金平滑期间仅 displayMoney 变化时原地更新金额与胶囊位置，不销毁重建 hudLayer', () => {
    const initial = makeCityScreenState({
      money: 3_500_000,
      displayMoney: 3_500_000,
      connectionStatus: 'online',
      pendingBatchCount: 0,
      isSyncing: false,
    });
    const screen = createCityScreen(metrics, initial, { onRetryTerrain: vi.fn() });

    const hudRootBefore = findByLabel(screen.view, 'city-hud-root');
    const moneyPillBefore = findByLabel(screen.view, 'city-money-pill');
    const regionPillBefore = findByLabel(screen.view, 'city-region-pill');
    expect(hudRootBefore).not.toBeNull();
    expect(moneyPillBefore).not.toBeNull();
    expect(regionPillBefore).not.toBeNull();
    const initialRegionX = regionPillBefore?.x ?? 0;

    // 仅资金变化（数字位数拉长，胶囊变宽），HUD 容器与子胶囊实例必须保持同一引用。
    screen.updateHud(
      makeCityScreenState({
        money: 123_456_789_000,
        displayMoney: 123_456_789_000,
        connectionStatus: 'online',
        pendingBatchCount: 0,
        isSyncing: false,
      }),
    );
    expect(findByLabel(screen.view, 'city-hud-root')).toBe(hudRootBefore);
    expect(findByLabel(screen.view, 'city-money-pill')).toBe(moneyPillBefore);
    expect(findByLabel(screen.view, 'city-region-pill')).toBe(regionPillBefore);
    expect(collectTexts(screen.view)).toContain('¥1,234,567,890');
    expect(regionPillBefore?.x ?? 0).toBeGreaterThanOrEqual(initialRegionX);

    // 结构字段（pendingBatchCount）变化时才重建 HUD。
    screen.updateHud(
      makeCityScreenState({
        money: 123_456_789_000,
        displayMoney: 123_456_789_000,
        connectionStatus: 'online',
        pendingBatchCount: 1,
        isSyncing: false,
      }),
    );
    expect(findByLabel(screen.view, 'city-hud-root')).not.toBe(hudRootBefore);
    expect(findByLabel(screen.view, 'city-status-pending')).not.toBeNull();

    screen.destroy();
  });

  it('K1 结束页按统一结束原因键名展示对应文案', () => {
    const cases: readonly [string, string][] = [
      ['border_timeout', '邻居的线头 7 天没接上'],
      ['bankrupt', '资金在红线以下过了 12 小时'],
      ['inactive', '30 天没有打开游戏'],
      ['player_ended', '你结束了这座城市'],
    ];

    for (const [endReason, expectedText] of cases) {
      const state: CityEndedScreenState = {
        screen: 'city_ended',
        endedCity: {
          cityId: 'city-1',
          name: '青川市',
          endReason,
          endedAt: 1_700_000_000_000,
        },
        loadingNewCity: false,
        errorText: null,
      };
      const screen = createCityEndedScreen(metrics, state, { onStartNewCity: vi.fn() });
      expect(collectTexts(screen.view)).toContain(expectedText);
      screen.destroy();
    }
  });
});
