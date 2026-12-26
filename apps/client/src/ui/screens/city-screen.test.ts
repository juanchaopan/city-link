import { splitGraphemes } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent, Rectangle, Text } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { createOverlayStack } from '../overlay';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { tokens } from '../tokens';
import { resolveCityDockItems } from './city-dock';
import { createCityOverlayHost } from './city-overlays';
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

function makeSmallTerrain(seed = 1): TerrainData {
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
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: new Uint8Array(17 * 17),
    surface: new Uint8Array(16 * 16),
    navigableBits: new Uint8Array(32),
    edgeBuildableBits: new Uint8Array(8),
  };
}

function makeNeighborEntry(edge: 'N' | 'E' | 'S' | 'W'): NeighborMapEntry {
  return {
    edge,
    slotId: `slot-${edge}`,
    slotX: 1,
    slotY: 0,
    status: 'occupied',
    city: {
      cityId: `city-${edge}`,
      name: '北岭',
      level: 8,
      avatarId: 1,
      protectedUntil: 0,
      trunkLines: [],
    },
    terrainStatus: 'idle',
    terrain: null,
  };
}

describe('主界面顶栏 HUD 布局与长名截断', () => {
  it('网页端无胶囊时 topY 维持 8px 且名牌不额外扣除胶囊宽度', () => {
    const webMetrics: UiLayoutMetrics = {
      width: 375,
      height: 812,
      top: 0,
      bottom: 0,
      capsuleRight: 0,
      capsuleTop: 0,
      capsuleBottom: 0,
      safeAreaTop: 0,
    };

    const layout = computeCityHudPlateLayout(webMetrics, { sproutWidth: 70, hasOffline: false });
    expect(layout.topY).toBe(8);
    expect(layout.plateW).toBe(313);
    expect(layout.nameMaxWidth).toBe(313 - 14 - 8 - 6 - 70);
  });

  it.each<{
    readonly device: string;
    readonly expectedTopY: number;
    readonly metrics: UiLayoutMetrics;
  }>([
    {
      device: '刘海屏',
      expectedTopY: 55,
      metrics: {
        width: 375,
        height: 812,
        top: 83,
        bottom: 34,
        capsuleRight: 95,
        capsuleTop: 51,
        capsuleBottom: 83,
        safeAreaTop: 47,
      },
    },
    {
      device: '灵动岛',
      expectedTopY: 63,
      metrics: {
        width: 393,
        height: 852,
        top: 86,
        bottom: 34,
        capsuleRight: 95,
        capsuleTop: 54,
        capsuleBottom: 86,
        safeAreaTop: 59,
      },
    },
  ])(
    '微信$device按真实 safeInsets 将顶栏置于胶囊左侧并同时避让安全区与胶囊',
    ({ expectedTopY, metrics }) => {
      const safeAreaTop = metrics.safeAreaTop ?? 0;
      const layout = computeCityHudPlateLayout(metrics, { sproutWidth: 70, hasOffline: true });
      expect(layout.topY).toBe(expectedTopY);
      expect(layout.topY).toBeGreaterThanOrEqual(safeAreaTop + 4);
      expect(layout.topY).toBeLessThan(metrics.capsuleBottom);
      expect(layout.plateX + layout.plateW).toBeLessThanOrEqual(
        metrics.width - metrics.capsuleRight - tokens.space.s,
      );
      const usedWidth = 14 + layout.nameMaxWidth + 6 + 70 + 6 + 20 + 8;
      expect(usedWidth).toBeLessThanOrEqual(layout.plateW);
    },
  );

  it('360px 基准宽下 12 字城市名完整容纳，窄宽度下按字素安全截断不拆分表情', () => {
    const base360: UiLayoutMetrics = {
      width: 360,
      height: 640,
      top: 20,
      bottom: 0,
      capsuleRight: 95,
      capsuleTop: 24,
      capsuleBottom: 56,
    };
    const layout = computeCityHudPlateLayout(base360, { sproutWidth: 0, hasOffline: false });
    // 14px 字体 12 汉字宽 168px，nameMaxWidth 必须容纳
    expect(layout.nameMaxWidth).toBeGreaterThanOrEqual(168);

    expect(truncateTextToWidth('青川市', 200, approxMeasurePx)).toBe('青川市');
    expect(truncateTextToWidth('规划师1234的城市', 200, approxMeasurePx)).toBe('规划师1234的城市');

    const truncatedDefault = truncateTextToWidth('规划师1234的城市', 96, approxMeasurePx);
    expect(truncatedDefault.endsWith('…')).toBe(true);
    expect(approxMeasurePx(truncatedDefault)).toBeLessThanOrEqual(96);

    const emojiCity = '海港👨‍👩‍👧‍👦🇨🇳超级大都会城市名';
    const truncatedEmoji = truncateTextToWidth(emojiCity, 80, approxMeasurePx);
    expect(truncatedEmoji.endsWith('…')).toBe(true);
    expect(approxMeasurePx(truncatedEmoji)).toBeLessThanOrEqual(80);
    expect(truncatedEmoji).toContain('👨‍👩‍👧‍👦');
  });
});

function makeCityScreenState(overrides?: Partial<CityScreenState>): CityScreenState {
  const origin = 1_700_000_000_000;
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
      protectedUntil: origin + 3 * 86_400_000,
      createdAt: origin,
      clockOrigin: origin,
      syncSeq: 0,
      terrainFileId: 'f1',
      terrainCacheKey: 'k1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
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
    // 14:00 (14 * 60 游戏分钟 = 14 * 60_000 ms)
    clockNowMs: origin + 14 * 60_000,
    ...overrides,
  };
}

describe('B1/B1a/N3 主界面顶底栏、浮层交互与 2.5D 分块地图整合', () => {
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

  it('维护条位于第二行下方且避让右侧竖列；底栏按状态控制金色小星与断网置灰', () => {
    const bannerLayout = computeMaintenanceBannerLayout(metrics, 102);
    expect(bannerLayout.y).toBeGreaterThan(102);
    expect(bannerLayout.x + bannerLayout.width).toBeLessThanOrEqual(metrics.width - 60);

    const onlineDock = resolveCityDockItems('online', { hasNewBuildCards: true });
    expect(onlineDock.find((i) => i.id === 'build')?.showNewStar).toBe(true);
    expect(onlineDock.every((item) => !item.disabled && !item.showOfflineBadge)).toBe(true);

    for (const status of ['offline', 'maintenance'] as const) {
      const dock = resolveCityDockItems(status, { hasNewBuildCards: false });
      expect(dock.find((i) => i.id === 'build')).toMatchObject({
        disabled: false,
        showOfflineBadge: false,
        showNewStar: false,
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

  it('展示 B1 顶栏全元素、右侧信封红点/断网置灰、底栏小星与回到全城，支持 N3 维护态与待同步动态切换', () => {
    const screen = createCityScreen(
      metrics,
      makeCityScreenState({
        offline: true,
        connectionStatus: 'maintenance',
        maintenanceUntil: '03:00',
        money: 3_500_000,
        population: 8_450,
        satisfactionTier: 'good',
        netIncomeNegative: true,
        pendingMailCount: 3,
        hasNewBuildCards: true,
      }),
      { onRetryTerrain: vi.fn() },
    );

    const texts = collectTexts(screen.view);
    expect(texts).toContain('Lv1');
    expect(texts).toContain('14:00');
    expect(texts).toContain('35,000');
    expect(texts).not.toContain('¥35,000');
    expect(texts).toContain('8,450');
    expect(texts).toContain('好');
    expect(texts).toContain('维护中，预计 03:00 结束');
    expect(findByLabel(screen.view, 'city-net-negative-indicator')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-status-offline')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-dock-new-star')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-dock-overview')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-mail-offline-badge')).not.toBeNull();
    expect((findByLabel(screen.view, 'city-mail-button') as ButtonContainer | null)?.enabled).toBe(
      false,
    );
    expect((findByLabel(screen.view, 'city-dock-region') as ButtonContainer | null)?.enabled).toBe(
      false,
    );

    // 切回在线且有待同步批次：显示红点、待同步小标、移除维护条并展示 displayMoney
    screen.updateHud(
      makeCityScreenState({
        offline: false,
        connectionStatus: 'online',
        pendingBatchCount: 2,
        isSyncing: true,
        money: 4_820_300,
        displayMoney: 4_685_000,
        population: 8_450,
        satisfactionTier: 'good',
        pendingMailCount: 3,
      }),
    );
    expect(findByLabel(screen.view, 'city-status-offline')).toBeNull();
    expect(findByLabel(screen.view, 'city-status-pending')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-maintenance-banner')).toBeNull();
    expect(findByLabel(screen.view, 'city-mail-badge')).not.toBeNull();
    expect((findByLabel(screen.view, 'city-mail-button') as ButtonContainer | null)?.enabled).toBe(
      true,
    );
    expect(collectTexts(screen.view)).toContain('46,850');
    expect(collectTexts(screen.view)).toContain('3');

    screen.destroy();
  });

  it('仅资金变化时原地更新金额与第二行位置，不销毁重建 hudLayer', () => {
    const initial = makeCityScreenState({
      money: 3_500_000,
      displayMoney: 3_500_000,
    });
    const screen = createCityScreen(metrics, initial, { onRetryTerrain: vi.fn() });

    const hudRootBefore = findByLabel(screen.view, 'city-hud-root');
    const moneyPillBefore = findByLabel(screen.view, 'city-money-pill');
    const popPillBefore = findByLabel(screen.view, 'city-population-pill');
    expect(hudRootBefore).not.toBeNull();
    expect(moneyPillBefore).not.toBeNull();
    expect(popPillBefore).not.toBeNull();

    // 金额位数拉长至 1.2 亿（顶部不带 ¥），HUD 容器与胶囊保持同一实例
    screen.updateHud(
      makeCityScreenState({
        money: 12_000_000_000,
        displayMoney: 12_000_000_000,
      }),
    );
    expect(findByLabel(screen.view, 'city-hud-root')).toBe(hudRootBefore);
    expect(findByLabel(screen.view, 'city-money-pill')).toBe(moneyPillBefore);
    expect(findByLabel(screen.view, 'city-population-pill')).toBe(popPillBefore);
    expect(collectTexts(screen.view)).toContain('1.2亿');

    // 结构字段变化时才重建 HUD
    screen.updateHud(
      makeCityScreenState({
        money: 12_000_000_000,
        displayMoney: 12_000_000_000,
        pendingBatchCount: 1,
      }),
    );
    expect(findByLabel(screen.view, 'city-hud-root')).not.toBe(hudRootBefore);
    expect(findByLabel(screen.view, 'city-status-pending')).not.toBeNull();

    screen.destroy();
  });

  it('点击时间冒日期气泡、点顶底栏直切小卡、点信封/我的城市/地区压入整屏含 S1 空状态并可返回', () => {
    const screen = createCityScreen(metrics, makeCityScreenState(), { onRetryTerrain: vi.fn() });

    // 点击游戏时间冒出日期气泡
    pressButton(findByLabel(screen.view, 'city-time-button') as ButtonContainer | null);
    expect(findByLabel(screen.view, 'bubble-overlay')).not.toBeNull();
    expect(collectTexts(screen.view)).toContain('第 1 年 1 月 1 日');

    // 直接点资金胶囊切换为资金小卡（替换气泡，不叠加）
    pressButton(findByLabel(screen.view, 'city-money-pill') as ButtonContainer | null);
    expect(findByLabel(screen.view, 'bubble-overlay')).toBeNull();
    expect(findByLabel(screen.view, 'economy-mini-card')).not.toBeNull();
    expect(collectTexts(screen.view).join(' ')).toContain('每小时');

    // 点信封压入站内信整屏（自动收起小卡），展示待处理/通知页签与 S1 空信箱
    pressButton(findByLabel(screen.view, 'city-mail-button') as ButtonContainer | null);
    expect(findByLabel(screen.view, 'economy-mini-card')).toBeNull();
    expect(findByLabel(screen.view, 'fullscreen-overlay')).not.toBeNull();
    expect(collectTexts(screen.view)).toContain('待处理');
    expect(collectTexts(screen.view)).toContain('通知');
    expect(collectTexts(screen.view)).toContain('信都处理完了');

    // 左上角返回关闭整屏
    pressButton(findByLabel(screen.view, 'fullscreen-back-button') as ButtonContainer | null);
    expect(findByLabel(screen.view, 'fullscreen-overlay')).toBeNull();

    // 点我的城市压入整屏展示 S1 无历史城市，点击当前城卡清空整屏回地图
    pressButton(findByLabel(screen.view, 'city-my-cities-button') as ButtonContainer | null);
    expect(collectTexts(screen.view)).toContain('还没有结束过的城市');
    pressButton(findByLabel(screen.view, 'my-cities-current-card') as ButtonContainer | null);
    expect(findByLabel(screen.view, 'fullscreen-overlay')).toBeNull();

    // 点地区压入地区整屏，展示 S1 无好友空态
    pressButton(findByLabel(screen.view, 'city-dock-region') as ButtonContainer | null);
    expect(collectTexts(screen.view)).toContain('+ 邀请好友');

    screen.destroy();
  });

  it('接入 2.5D 分块地图后，neighbors 增量更新复用同一地图实例且回到全城按钮驱动平滑飞行', () => {
    const terrain = makeSmallTerrain(7);
    const onRequestNeighbors = vi.fn();
    const screen = createCityScreen(
      metrics,
      makeCityScreenState({
        terrainStatus: 'ready',
        terrain,
        initialCamera: { worldX: 0, worldY: 2048, zoom: 0.42 },
      }),
      { onRetryTerrain: vi.fn(), onRequestNeighbors },
    );

    const mapViewBefore = findByLabel(screen.view, 'city-map-view');
    expect(mapViewBefore).not.toBeNull();

    // 增量更新邻居列表：复用同一个 CityMapView 实例并渲染邻居浮标
    screen.updateHud(
      makeCityScreenState({
        terrainStatus: 'ready',
        terrain,
        initialCamera: { worldX: 0, worldY: 2048, zoom: 0.42 },
        neighbors: [makeNeighborEntry('N')],
        neighborsStatus: 'ready',
      }),
    );
    expect(findByLabel(screen.view, 'city-map-view')).toBe(mapViewBefore);
    expect(findByLabel(screen.view, 'neighbor-badge-N')).not.toBeNull();

    // 点击「回到全城」并推进 tickFrame 与滚轮缩放，不抛错且正常步进
    pressButton(findByLabel(screen.view, 'city-dock-overview') as ButtonContainer | null);
    screen.tickFrame(160);
    screen.tickFrame(200);
    screen.handleWheelZoom({ x: 195, y: 422, deltaY: -120 });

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

  it('360px 基准宽大数值第二行严格避让右侧信封列，时间按钮热区 >= 44px 且全顶栏字号 >= 12px', () => {
    const base360: UiLayoutMetrics = {
      width: 360,
      height: 640,
      top: 20,
      bottom: 0,
      capsuleRight: 95,
      capsuleTop: 24,
      capsuleBottom: 56,
    };
    const screen = createCityScreen(
      base360,
      makeCityScreenState({
        money: 9_999_900_000, // 9999.9万
        displayMoney: 9_999_900_000,
        netIncomeNegative: true,
        population: 125_000, // 12.5万
        satisfactionTier: 'normal',
        pendingMailCount: 99,
      }),
      { onRetryTerrain: vi.fn() },
    );

    // 时间按钮点击热区高度 >= 44px
    const timeBtn = findByLabel(screen.view, 'city-time-button');
    const timeHit = timeBtn?.hitArea as Rectangle | null | undefined;
    expect(timeHit?.height ?? 0).toBeGreaterThanOrEqual(44);

    // 顶栏所有文本节点字号均 >= 12px
    const hudRoot = findByLabel(screen.view, 'city-hud-root');
    expect(hudRoot).not.toBeNull();
    const collectFontSizes = (node: Container, out: number[]): void => {
      if ('text' in node && 'style' in node) {
        const fs = (node as unknown as Text).style.fontSize;
        if (Number.isFinite(fs)) out.push(fs);
      }
      for (const child of node.children) collectFontSizes(child, out);
    };
    const fontSizes: number[] = [];
    if (hudRoot) collectFontSizes(hudRoot, fontSizes);
    expect(fontSizes.length).toBeGreaterThan(0);
    for (const fs of fontSizes) {
      expect(fs).toBeGreaterThanOrEqual(12);
    }

    // 第二行在 360px 基准宽大数值下右缘严格 <= 300px（右侧信封 x=308，间距 8px）
    const row2 = findByLabel(screen.view, 'city-hud-row2');
    const mailBtn = findByLabel(screen.view, 'city-mail-button');
    const satPill = findByLabel(screen.view, 'city-satisfaction-pill');
    expect(row2).not.toBeNull();
    expect(mailBtn).not.toBeNull();
    expect(satPill).not.toBeNull();
    if (row2 && mailBtn && satPill) {
      const satRightLocal = satPill.x + (satPill.hitArea as Rectangle).width;
      const row2RightPx = row2.x + satRightLocal * row2.scale.x;
      expect(row2RightPx).toBeLessThanOrEqual(mailBtn.x - 8 + 0.5);
      expect(row2RightPx).toBeLessThanOrEqual(300.5);
    }

    screen.destroy();
  });

  it('半露邻居名牌点击可正常弹出气泡、主浮层打开时点邻居名牌仅关浮层、整屏打开后阻断地图拖拽与滚轮', () => {
    const terrain = makeSmallTerrain(11);
    const north = makeNeighborEntry('N');
    const screen = createCityScreen(
      metrics,
      makeCityScreenState({
        terrainStatus: 'ready',
        terrain,
        initialCamera: { worldX: 0, worldY: 2048, zoom: 0.42 },
        neighbors: [north],
        neighborsStatus: 'ready',
      }),
      { onRetryTerrain: vi.fn() },
    );

    const badge = findByLabel(screen.view, 'neighbor-badge-N');
    const mapView = findByLabel(screen.view, 'city-map-view');
    const mapWorld = findByLabel(screen.view, 'city-map-world');
    expect(badge).not.toBeNull();
    expect(mapView).not.toBeNull();
    expect(mapWorld).not.toBeNull();
    if (!badge || !mapView || !mapWorld) return;

    const makeEvt = (pointerId: number, x: number, y: number) =>
      ({
        pointerId,
        global: { x, y },
        stopPropagation: vi.fn(),
      }) as unknown as FederatedPointerEvent;

    // 1. 半露名牌（中心略微在左屏外 x=-10，但右半露在屏内）：点击弹出气泡且留在 primaryLayer
    badge.position.set(-10, 220);
    badge.emit('pointerdown', makeEvt(1, 12, 220));
    badge.emit('pointerup', makeEvt(1, 14, 220));
    expect(findByLabel(screen.view, 'bubble-overlay')).not.toBeNull();

    // 2. 主浮层（气泡）已打开时再次点击邻居名牌：仅关闭当前浮层，不重新打开气泡
    badge.position.set(180, 220);
    badge.emit('pointerdown', makeEvt(2, 180, 220));
    badge.emit('pointerup', makeEvt(2, 181, 220));
    expect(findByLabel(screen.view, 'bubble-overlay')).toBeNull();

    // 3. 在途拖拽期间打开整屏：立即中止拖拽且后续移动/滚轮不再平移或缩放地图
    mapView.emit('pointerdown', makeEvt(3, 180, 400));
    mapView.emit('globalpointermove', makeEvt(3, 220, 400));
    pressButton(findByLabel(screen.view, 'city-mail-button') as ButtonContainer | null);
    expect(findByLabel(screen.view, 'fullscreen-overlay')).not.toBeNull();

    const posAfterOpen = { x: mapWorld.x, y: mapWorld.y, scale: mapWorld.scale.x };
    mapView.emit('globalpointermove', makeEvt(3, 300, 400));
    mapView.emit('pointerup', makeEvt(3, 300, 400));
    screen.handleWheelZoom({ x: 195, y: 422, deltaY: -200 });
    expect(mapWorld.x).toBe(posAfterOpen.x);
    expect(mapWorld.y).toBe(posAfterOpen.y);
    expect(mapWorld.scale.x).toBe(posAfterOpen.scale);

    screen.destroy();
  });

  it('CityOverlayHost 挂载初始锚点在屏外的气泡时立即销毁句柄并清栈，不泄漏进 primaryLayer', () => {
    const stack = createOverlayStack();
    const host = createCityOverlayHost(metrics, stack);
    const state = makeCityScreenState();
    const clock = { year: 1, month: 1, day: 1, hour: 12, minute: 0, isNight: false };
    const unsub = stack.subscribe(() => {
      host.syncFromStack(state, clock, 120);
    });

    stack.openPrimary({
      kind: 'bubble',
      id: 'neighbor',
      meta: { anchor: { x: -300, y: 200 }, neighbor: makeNeighborEntry('N') },
    });

    expect(stack.hasPrimary()).toBe(false);
    expect(host.primaryLayer.children).toHaveLength(0);

    unsub();
    host.destroy();
  });
});
