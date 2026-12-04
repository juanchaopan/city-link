import { splitGraphemes } from '@city-link/protocol';
import { Container, type FederatedPointerEvent, Graphics } from 'pixi.js';
import {
  type CityEndedScreenState,
  type CityScreenState,
  type ConnectionStatus,
  formatMaintenanceMessage,
} from '../../game/start-flow';
import { createTerrainSprite, type TerrainSpriteHandle } from '../../render/terrain-preview';
import { FULL_TERRAIN_RASTER_SIZE } from '../../render/terrain-raster';
import {
  createActionButton,
  createFeaturePill,
  createMaintenanceWrenchIcon,
  createNavyBackdrop,
  createOfflineBadge,
  createParchmentPanel,
  createSyncPendingBadge,
  createTerrainOverlayCard,
  formatMoneyYuan,
  resolveTopBarY,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createCityBottomDock } from './city-dock';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const PAN_LIMIT_X = 160;
const PAN_LIMIT_Y = 120;
const HUD_BADGE_OFFSET_X = 42;
const HUD_PLATE_HEIGHT = 40;
const HUD_PLATE_PAD_LEFT = 14;
const HUD_PLATE_PAD_RIGHT = 8;
const HUD_SPROUT_GAP = 8;
const HUD_OFFLINE_DIAMETER = 20;
const HUD_OFFLINE_GAP = 6;
const MAINTENANCE_BAR_HEIGHT = 34;
const MAINTENANCE_ICON_SIZE = 18;
const MAINTENANCE_RIGHT_RESERVE = 60;
const MAINTENANCE_MIN_WIDTH = 180;

export type CityStatusIndicator = 'none' | 'offline' | 'pending_sync';

export interface CityHudPlateLayout {
  readonly topY: number;
  readonly leftX: number;
  readonly plateX: number;
  readonly plateY: number;
  readonly plateW: number;
  readonly plateH: number;
  readonly nameMaxWidth: number;
}

export interface MaintenanceBannerLayout {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CityScreenView extends ScreenView {
  updateHud(next: CityScreenState): void;
}

const END_REASON_TEXT: Record<string, string> = {
  border_timeout: '邻居的线头 7 天没接上',
  bankrupt: '资金在红线以下过了 12 小时',
  inactive: '30 天没有打开游戏',
  player_ended: '你结束了这座城市',
  ended: '这座城市已经结束',
};

function attachPanHandlers(hitArea: Graphics, mapLayer: Container): () => void {
  let dragging = false;
  let startPointerX = 0;
  let startPointerY = 0;
  let startMapX = 0;
  let startMapY = 0;

  const onDown = (event: FederatedPointerEvent) => {
    dragging = true;
    startPointerX = event.global.x;
    startPointerY = event.global.y;
    startMapX = mapLayer.x;
    startMapY = mapLayer.y;
  };
  const onMove = (event: FederatedPointerEvent) => {
    if (!dragging) return;
    const nextX = startMapX + (event.global.x - startPointerX);
    const nextY = startMapY + (event.global.y - startPointerY);
    mapLayer.x = Math.max(-PAN_LIMIT_X, Math.min(PAN_LIMIT_X, nextX));
    mapLayer.y = Math.max(-PAN_LIMIT_Y, Math.min(PAN_LIMIT_Y, nextY));
  };
  const onUp = () => {
    dragging = false;
  };

  hitArea.eventMode = 'static';
  hitArea.on('pointerdown', onDown);
  hitArea.on('globalpointermove', onMove);
  hitArea.on('pointerup', onUp);
  hitArea.on('pointerupoutside', onUp);

  return () => {
    hitArea.off('pointerdown', onDown);
    hitArea.off('globalpointermove', onMove);
    hitArea.off('pointerup', onUp);
    hitArea.off('pointerupoutside', onUp);
  };
}

function createLevelBadge(level: number): Container {
  const badge = new Container();
  const r = 24;
  badge.addChild(
    new Graphics()
      .circle(r, r, r)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 3 })
      .circle(r, r, r - 4)
      .stroke({ color: color.goldLight, width: 1.5, alpha: 0.65 }),
  );
  const label = createText(
    `Lv${String(level)}`,
    { fill: color.goldLight, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(r, r);
  badge.addChild(label);
  return badge;
}

function createSproutTag(daysLeft: number): Container {
  const tag = new Container();
  const label = createText(
    `🌱 剩 ${String(daysLeft)} 天`,
    { fill: color.sproutText, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(label.width) + 14;
  const h = 22;
  tag.addChild(
    new Graphics().roundRect(0, 0, w, h, 11).fill({ color: color.sproutBg, alpha: 0.9 }),
  );
  label.position.set(7, Math.round((h - label.height) / 2));
  tag.addChild(label);
  return tag;
}

const MONEY_PILL_HEIGHT = 30;
const MONEY_PILL_MIN_WIDTH = 106;

interface MoneyPillHandle {
  readonly view: Container;
  update(moneyFen: number): void;
}

interface CityHudHandle {
  readonly view: Container;
  readonly structureKey: string;
  updateMoney(moneyFen: number): void;
}

function drawMoneyPillBg(bg: Graphics, width: number): void {
  bg.clear()
    .roundRect(10, 0, width - 10, MONEY_PILL_HEIGHT, 15)
    .fill({ color: color.navy, alpha: 0.92 })
    .stroke({ color: color.gold, width: 1.5 });
}

function createMoneyPill(moneyFen: number): MoneyPillHandle {
  const pill = new Container();
  let lastFormatted = formatMoneyYuan(moneyFen);
  const text = createText(
    lastFormatted,
    { fill: color.textPrimary, fontSize: fontSize.button, fontWeight: 'bold' },
    false,
  );
  let currentWidth = Math.max(MONEY_PILL_MIN_WIDTH, Math.ceil(text.width) + 46);

  const bg = new Graphics();
  drawMoneyPillBg(bg, currentWidth);
  pill.addChild(bg);

  pill.addChild(
    new Graphics()
      .circle(15, MONEY_PILL_HEIGHT / 2, 15)
      .fill(color.gold)
      .stroke({ color: color.goldDark, width: 2 })
      .circle(15, MONEY_PILL_HEIGHT / 2, 10)
      .stroke({ color: color.goldBright, width: 1.5 }),
  );
  const coinGlyph = createText('¥', { fill: color.brown, fontSize: 13, fontWeight: 'bold' }, false);
  coinGlyph.anchor.set(0.5, 0.5);
  coinGlyph.position.set(15, MONEY_PILL_HEIGHT / 2);
  pill.addChild(coinGlyph);

  text.position.set(36, Math.round((MONEY_PILL_HEIGHT - text.height) / 2));
  pill.addChild(text);

  return {
    view: pill,
    update(nextMoneyFen) {
      const formatted = formatMoneyYuan(nextMoneyFen);
      if (formatted === lastFormatted) return;
      lastFormatted = formatted;
      text.text = formatted;
      text.position.set(36, Math.round((MONEY_PILL_HEIGHT - text.height) / 2));
      const nextWidth = Math.max(MONEY_PILL_MIN_WIDTH, Math.ceil(text.width) + 46);
      if (nextWidth !== currentWidth) {
        currentWidth = nextWidth;
        drawMoneyPillBg(bg, nextWidth);
      }
    },
  };
}

/** 按实测宽度以字素为单位截断文本并追加省略号，不拆分代理对或组合表情。 */
export function truncateTextToWidth(
  text: string,
  maxWidth: number,
  measure: (candidate: string) => number,
): string {
  if (maxWidth <= 0) return '';
  if (measure(text) <= maxWidth) return text;
  const ellipsis = '…';
  if (measure(ellipsis) > maxWidth) return '';

  const graphemes = splitGraphemes(text);
  let low = 0;
  let high = graphemes.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${graphemes.slice(0, mid).join('')}${ellipsis}`;
    if (measure(candidate) <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${graphemes.slice(0, low).join('')}${ellipsis}`;
}

/** 归一化当前联网状态：优先采用同步控制器上报的 connectionStatus，兼容旧 offline 布尔位。 */
export function resolveConnectionStatus(state: CityScreenState): ConnectionStatus {
  if (state.connectionStatus) return state.connectionStatus;
  return state.offline ? 'offline' : 'online';
}

/** 判定城市名右侧状态位：断网/维护显示断线图标，在线有待同步批次或上传中显示待同步标记。 */
export function resolveCityStatusIndicator(state: CityScreenState): CityStatusIndicator {
  const conn = resolveConnectionStatus(state);
  if (conn === 'offline' || conn === 'maintenance') {
    return 'offline';
  }
  if ((state.pendingBatchCount ?? 0) > 0 || Boolean(state.isSyncing)) {
    return 'pending_sync';
  }
  return 'none';
}

/** 顶部资金优先展示平滑过渡中的 displayMoney，缺失时回退至逻辑资金 money。 */
export function resolveDisplayMoney(state: CityScreenState): number {
  return state.displayMoney ?? state.money;
}

/** 计算顶栏城市名牌尺寸与城市名可用最大宽度，优先保障保护期嫩芽标与状态图标完整展示。 */
export function computeCityHudPlateLayout(
  metrics: UiLayoutMetrics,
  reserved: { sproutWidth: number; hasOffline: boolean; statusWidth?: number },
): CityHudPlateLayout {
  const topY = Math.max(resolveTopBarY(metrics), metrics.top + 4);
  const leftX = space.s + 2;
  const overlapsCapsule = metrics.capsuleRight > 0 && topY < metrics.capsuleBottom;
  const rightReserve = overlapsCapsule ? metrics.capsuleRight + space.s : space.s + 2;
  const maxRowW = Math.max(180, metrics.width - leftX - rightReserve);
  const plateX = leftX + HUD_BADGE_OFFSET_X;
  const plateW = Math.max(124, maxRowW - HUD_BADGE_OFFSET_X);

  let rightBudget = HUD_PLATE_PAD_RIGHT;
  if (reserved.sproutWidth > 0) {
    rightBudget += HUD_SPROUT_GAP + Math.ceil(reserved.sproutWidth);
  }
  const effectiveStatusW = reserved.statusWidth ?? (reserved.hasOffline ? HUD_OFFLINE_DIAMETER : 0);
  if (effectiveStatusW > 0) {
    const gap = reserved.sproutWidth > 0 ? HUD_OFFLINE_GAP : HUD_SPROUT_GAP;
    rightBudget += gap + Math.ceil(effectiveStatusW);
  }

  const nameMaxWidth = Math.max(40, plateW - HUD_PLATE_PAD_LEFT - rightBudget);
  return {
    topY,
    leftX,
    plateX,
    plateY: topY + 4,
    plateW,
    plateH: HUD_PLATE_HEIGHT,
    nameMaxWidth,
  };
}

/** 计算 N3 顶部维护条排布：位于第二行信息下方，右侧预留空间避让信封/我的城市竖列。 */
export function computeMaintenanceBannerLayout(
  metrics: UiLayoutMetrics,
  row2Y: number,
): MaintenanceBannerLayout {
  const x = space.s + 2;
  const y = row2Y + size.pillHeight + space.s;
  const width = Math.max(MAINTENANCE_MIN_WIDTH, metrics.width - x - MAINTENANCE_RIGHT_RESERVE);
  return { x, y, width, height: MAINTENANCE_BAR_HEIGHT };
}

function createStatusBadgeForHud(state: CityScreenState): Container | null {
  const indicator = resolveCityStatusIndicator(state);
  if (indicator === 'offline') {
    const badge = createOfflineBadge(HUD_OFFLINE_DIAMETER);
    badge.label = 'city-status-offline';
    return badge;
  }
  if (indicator === 'pending_sync') {
    const badge = createSyncPendingBadge(state.pendingBatchCount ?? 0, HUD_OFFLINE_DIAMETER);
    badge.label = 'city-status-pending';
    return badge;
  }
  return null;
}

function createMaintenanceBanner(
  bannerLayout: MaintenanceBannerLayout,
  maintenanceUntil?: string,
): Container {
  const banner = new Container();
  banner.label = 'city-maintenance-banner';
  banner.position.set(bannerLayout.x, bannerLayout.y);

  banner.addChild(
    new Graphics()
      .roundRect(0, 0, bannerLayout.width, bannerLayout.height, radius.m)
      .fill({ color: color.maintenanceBg, alpha: 0.92 })
      .stroke({ color: color.maintenanceBorder, width: 1.5 }),
  );

  const icon = createMaintenanceWrenchIcon(MAINTENANCE_ICON_SIZE);
  const label = createText(
    formatMaintenanceMessage(maintenanceUntil),
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const contentW = MAINTENANCE_ICON_SIZE + space.s + Math.ceil(label.width);
  const startX = Math.max(space.m, Math.round((bannerLayout.width - contentW) / 2));

  icon.position.set(startX, Math.round((bannerLayout.height - MAINTENANCE_ICON_SIZE) / 2));
  banner.addChild(icon);

  label.position.set(
    startX + MAINTENANCE_ICON_SIZE + space.s,
    Math.round((bannerLayout.height - label.height) / 2),
  );
  banner.addChild(label);
  return banner;
}

function populateCityNamePlate(
  hud: Container,
  layout: CityHudPlateLayout,
  state: CityScreenState,
  extras: { sprout: Container | null; statusBadge: Container | null; statusWidth: number },
): void {
  const badge = createLevelBadge(state.city.level);
  badge.position.set(layout.leftX, layout.topY);
  hud.addChild(badge);

  hud.addChild(
    new Graphics()
      .roundRect(layout.plateX, layout.plateY, layout.plateW, layout.plateH, radius.m)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );

  let cursorX = layout.plateX + HUD_PLATE_PAD_LEFT;
  const nameText = createText(
    state.city.name,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  nameText.text = truncateTextToWidth(state.city.name, layout.nameMaxWidth, (candidate) => {
    nameText.text = candidate;
    return Math.ceil(nameText.width);
  });
  nameText.position.set(cursorX, layout.plateY + Math.round((layout.plateH - nameText.height) / 2));
  hud.addChild(nameText);
  cursorX += Math.ceil(nameText.width) + HUD_SPROUT_GAP;

  if (extras.sprout) {
    extras.sprout.position.set(cursorX, layout.plateY + Math.round((layout.plateH - 22) / 2));
    hud.addChild(extras.sprout);
    cursorX += Math.ceil(extras.sprout.width) + HUD_OFFLINE_GAP;
  }

  if (extras.statusBadge) {
    const maxBadgeX = layout.plateX + layout.plateW - extras.statusWidth - HUD_OFFLINE_GAP;
    extras.statusBadge.position.set(
      Math.min(cursorX, maxBadgeX),
      layout.plateY + Math.round((layout.plateH - HUD_OFFLINE_DIAMETER) / 2),
    );
    hud.addChild(extras.statusBadge);
  }
}

function buildCityHudStructureKey(state: CityScreenState): string {
  return JSON.stringify([
    state.city.level,
    state.city.name,
    state.protectionDaysLeft,
    resolveConnectionStatus(state),
    state.maintenanceUntil ?? '',
    state.pendingBatchCount ?? 0,
    Boolean(state.isSyncing),
    state.city.regionName,
  ]);
}

function createCityHud(metrics: UiLayoutMetrics, state: CityScreenState): CityHudHandle {
  const hud = new Container();
  hud.label = 'city-hud-root';
  const sprout = state.protectionDaysLeft > 0 ? createSproutTag(state.protectionDaysLeft) : null;
  const statusBadge = createStatusBadgeForHud(state);
  const statusWidth = statusBadge ? Math.ceil(statusBadge.width) : 0;
  const layout = computeCityHudPlateLayout(metrics, {
    sproutWidth: sprout ? sprout.width : 0,
    hasOffline: resolveCityStatusIndicator(state) === 'offline',
    statusWidth,
  });

  populateCityNamePlate(hud, layout, state, { sprout, statusBadge, statusWidth });

  const row2BaseX = layout.leftX + 44;
  const row2Y = Math.max(
    layout.topY + 54,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 8 : 0,
  );
  const moneyPill = createMoneyPill(resolveDisplayMoney(state));
  moneyPill.view.label = 'city-money-pill';
  moneyPill.view.position.set(row2BaseX, row2Y);
  hud.addChild(moneyPill.view);

  const regionPill = createFeaturePill(state.city.regionName);
  regionPill.label = 'city-region-pill';
  regionPill.position.set(row2BaseX + moneyPill.view.width + space.s, row2Y);
  hud.addChild(regionPill);

  const connectionStatus = resolveConnectionStatus(state);
  if (connectionStatus === 'maintenance') {
    const bannerLayout = computeMaintenanceBannerLayout(metrics, row2Y);
    hud.addChild(createMaintenanceBanner(bannerLayout, state.maintenanceUntil));
  }

  hud.addChild(createCityBottomDock(metrics, connectionStatus));

  return {
    view: hud,
    structureKey: buildCityHudStructureKey(state),
    updateMoney(moneyFen) {
      moneyPill.update(moneyFen);
      regionPill.x = row2BaseX + moneyPill.view.width + space.s;
    },
  };
}

/** 创建最小 1 级空城画面：可拖拽平移 256×256 等距地形，顶部避让安全区与胶囊展示城市信息。 */
export function createCityScreen(
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  actions: Pick<StartFlowUiActions, 'onRetryTerrain'>,
): CityScreenView {
  const view = new Container();
  const backdrop = new Graphics().rect(0, 0, metrics.width, metrics.height).fill(color.mapBackdrop);
  view.addChild(backdrop);

  const mapLayer = new Container();
  view.addChild(mapLayer);
  const detachPan = attachPanHandlers(backdrop, mapLayer);

  let terrainHandle: TerrainSpriteHandle | null = null;
  if (state.terrain) {
    terrainHandle = createTerrainSprite(state.terrain, FULL_TERRAIN_RASTER_SIZE);
    const scale = Math.max(1, (metrics.width * 1.12) / FULL_TERRAIN_RASTER_SIZE.width);
    terrainHandle.view.scale.set(scale);
    terrainHandle.view.position.set(
      Math.round((metrics.width - FULL_TERRAIN_RASTER_SIZE.width * scale) / 2),
      Math.round((metrics.height - FULL_TERRAIN_RASTER_SIZE.height * scale) / 2) + 20,
    );
    mapLayer.addChild(terrainHandle.view);
  } else {
    view.addChild(
      createTerrainOverlayCard({
        status: state.terrainStatus === 'error' ? 'error' : 'loading',
        loadingLabel: '正在加载城市地形…',
        errorLabel: state.terrainError ?? '地形加载失败',
        width: metrics.width,
        centerY: Math.round(metrics.height * 0.5),
        onRetry: actions.onRetryTerrain,
      }),
    );
  }

  const hudLayer = new Container();
  hudLayer.label = 'city-hud-layer';
  let currentHud = createCityHud(metrics, state);
  hudLayer.addChild(currentHud.view);
  view.addChild(hudLayer);

  return {
    view,
    updateHud(next) {
      const nextKey = buildCityHudStructureKey(next);
      if (nextKey === currentHud.structureKey) {
        currentHud.updateMoney(resolveDisplayMoney(next));
        return;
      }
      for (const child of hudLayer.removeChildren()) {
        child.destroy({ children: true });
      }
      currentHud = createCityHud(metrics, next);
      hudLayer.addChild(currentHud.view);
    },
    destroy() {
      detachPan();
      terrainHandle?.destroy();
      view.destroy({ children: true });
    },
  };
}

function populateEndedPanel(
  panel: ReturnType<typeof createParchmentPanel>,
  size: { w: number; h: number },
  state: CityEndedScreenState,
  onStartNewCity: () => void,
): void {
  const reason = END_REASON_TEXT[state.endedCity.endReason] ?? state.endedCity.endReason;
  const reasonLabel = createText(
    reason,
    {
      fill: color.brown,
      fontSize: fontSize.title,
      fontWeight: 'bold',
      wordWrap: true,
      wordWrapWidth: panel.contentWidth,
      align: 'center',
    },
    false,
  );
  reasonLabel.anchor.set(0.5, 0);
  reasonLabel.position.set(size.w / 2, panel.contentTop + 16);
  panel.view.addChild(reasonLabel);

  if (state.errorText) {
    const err = createText(
      state.errorText,
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    err.anchor.set(0.5, 0);
    err.position.set(size.w / 2, panel.contentTop + 56);
    panel.view.addChild(err);
  }

  const startBtn = createActionButton({
    label: state.loadingNewCity ? '准备中…' : '开新城',
    variant: 'green',
    width: panel.contentWidth,
    height: 48,
    loading: state.loadingNewCity,
    disabled: state.loadingNewCity,
    onPress: onStartNewCity,
  });
  startBtn.position.set(panel.contentPadding, size.h - space.l - 48);
  panel.view.addChild(startBtn);
}

/** 创建 K1 城市结束简要页：展示结束原因并提供“开新城”入口。 */
export function createCityEndedScreen(
  metrics: UiLayoutMetrics,
  state: CityEndedScreenState,
  actions: Pick<StartFlowUiActions, 'onStartNewCity'>,
): ScreenView {
  const view = new Container();
  view.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const panelW = Math.min(342, metrics.width - 44);
  const panelH = 224;
  const panel = createParchmentPanel({
    title: `${state.endedCity.name}结束了`,
    width: panelW,
    height: panelH,
  });
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round((metrics.height - panelH) / 2),
  );
  populateEndedPanel(panel, { w: panelW, h: panelH }, state, actions.onStartNewCity);
  view.addChild(panel.view);

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
