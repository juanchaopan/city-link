import { Container, type FederatedPointerEvent, Graphics } from 'pixi.js';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { createTerrainSprite, type TerrainSpriteHandle } from '../../render/terrain-preview';
import { FULL_TERRAIN_RASTER_SIZE } from '../../render/terrain-raster';
import {
  createActionButton,
  createFeaturePill,
  createNavyBackdrop,
  createOfflineBadge,
  createParchmentPanel,
  formatMoneyYuan,
  resolveTopBarY,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, radius, space } = tokens;

const PAN_LIMIT_X = 160;
const PAN_LIMIT_Y = 120;

const END_REASON_TEXT: Record<string, string> = {
  border_timeout: '邻居的线头 7 天没接上',
  bankrupt: '资金在红线以下过了 12 小时',
  inactive: '30 天没有打开游戏',
  manual: '你结束了这座城市',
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

function createMoneyPill(moneyFen: number): Container {
  const pill = new Container();
  const text = createText(
    formatMoneyYuan(moneyFen),
    { fill: color.textPrimary, fontSize: fontSize.button, fontWeight: 'bold' },
    false,
  );
  const w = Math.max(106, Math.ceil(text.width) + 46);
  const h = 30;
  pill.addChild(
    new Graphics()
      .roundRect(10, 0, w - 10, h, 15)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );
  pill.addChild(
    new Graphics()
      .circle(15, h / 2, 15)
      .fill(color.gold)
      .stroke({ color: color.goldDark, width: 2 })
      .circle(15, h / 2, 10)
      .stroke({ color: color.goldBright, width: 1.5 }),
  );
  const coinGlyph = createText('¥', { fill: color.brown, fontSize: 13, fontWeight: 'bold' }, false);
  coinGlyph.anchor.set(0.5, 0.5);
  coinGlyph.position.set(15, h / 2);
  pill.addChild(coinGlyph);

  text.position.set(36, Math.round((h - text.height) / 2));
  pill.addChild(text);
  return pill;
}

function createCityHud(metrics: UiLayoutMetrics, state: CityScreenState): Container {
  const hud = new Container();
  const topY = Math.max(resolveTopBarY(metrics), metrics.top + 4);
  const leftX = space.s + 2;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.s + 2;
  const maxRowW = Math.max(180, metrics.width - leftX - rightReserve);

  const badge = createLevelBadge(state.city.level);
  badge.position.set(leftX, topY);
  hud.addChild(badge);

  const plateX = leftX + 42;
  const plateW = Math.max(124, maxRowW - 42);
  const plateH = 40;
  const plateY = topY + 4;
  hud.addChild(
    new Graphics()
      .roundRect(plateX, plateY, plateW, plateH, radius.m)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );

  let cursorX = plateX + 14;
  const nameText = createText(
    state.city.name,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  nameText.position.set(cursorX, plateY + Math.round((plateH - nameText.height) / 2));
  hud.addChild(nameText);
  cursorX += Math.ceil(nameText.width) + 8;

  if (state.protectionDaysLeft > 0) {
    const sprout = createSproutTag(state.protectionDaysLeft);
    if (cursorX + sprout.width < plateX + plateW - 6) {
      sprout.position.set(cursorX, plateY + Math.round((plateH - 22) / 2));
      hud.addChild(sprout);
      cursorX += Math.ceil(sprout.width) + 6;
    }
  }

  if (state.offline) {
    const off = createOfflineBadge(20);
    off.position.set(Math.min(cursorX, plateX + plateW - 26), plateY + 10);
    hud.addChild(off);
  }

  const row2Y = Math.max(topY + 54, metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 8 : 0);
  const moneyPill = createMoneyPill(state.money);
  moneyPill.position.set(leftX + 44, row2Y);
  hud.addChild(moneyPill);

  const regionPill = createFeaturePill(state.city.regionName);
  regionPill.position.set(leftX + 44 + moneyPill.width + space.s, row2Y);
  hud.addChild(regionPill);

  return hud;
}

/** 创建最小 1 级空城画面：可拖拽平移 256×256 等距地形，顶部避让安全区与胶囊展示城市信息。 */
export function createCityScreen(
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  actions: Pick<StartFlowUiActions, 'onRetryTerrain'>,
): ScreenView {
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
  } else if (state.terrainStatus === 'error') {
    const errPill = createFeaturePill(state.terrainError ?? '地形加载失败');
    errPill.position.set(
      Math.round((metrics.width - errPill.width) / 2),
      Math.round(metrics.height * 0.45),
    );
    view.addChild(errPill);
    const retryBtn = createActionButton({
      label: '重试加载地形',
      variant: 'green',
      width: 150,
      height: 44,
      onPress: actions.onRetryTerrain,
    });
    retryBtn.position.set(Math.round((metrics.width - 150) / 2), Math.round(metrics.height * 0.52));
    view.addChild(retryBtn);
  } else {
    const loadingPill = createFeaturePill('正在加载城市地形…');
    loadingPill.position.set(
      Math.round((metrics.width - loadingPill.width) / 2),
      Math.round(metrics.height * 0.48),
    );
    view.addChild(loadingPill);
  }

  view.addChild(createCityHud(metrics, state));

  return {
    view,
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
