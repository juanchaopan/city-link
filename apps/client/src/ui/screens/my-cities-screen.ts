/**
 * J1 我的城市整屏（对齐 J1.jpg）。
 *
 * - 上部“正在经营”横向羊皮纸卡片（彩色缩略图、城名、等级、人口、地区名，点一下回地图；无在用城时隐藏）；
 * - 下部“历史城市”双列卡片（灰色缩略图、城名、LvN + 原因图标 + 北京时间日期，青色 👁 进 I3b，红色 🗑 长按 1 秒永久删除）；
 * - 无历史城市时展示 S1 空状态插画（`还没有结束过的城市`）；
 * - 右下角金色边框圆形齿轮按钮进 J2 设置页。
 */

import type { HistoryCitySummary, MyCitySummary } from '@city-link/protocol';
import type { VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import { resolveCityDisplayName } from '../../game/start-flow-types';
import { createVisitThumbnail, type VisitThumbnailHandle } from '../../render/visit-thumbnail';
import { createNavyBackdrop, createOfflineBadge, createTopBar } from '../components';
import { formatPopulation } from '../format';
import { createAsyncScreenState, createEmptyStateView } from '../state-views';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createHoldButton, type HoldButtonHandle } from './hold-button';
import {
  createSectionDivider,
  drawEndReasonIcon,
  drawEyeIcon,
  drawGearIcon,
  drawTrashIcon,
  formatBeijingDate,
} from './my-city-icons';
import type { ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';

const { color, fontSize, radius, size, space } = tokens;

export interface CityCardMedia {
  readonly visitSnapshot?: VisitSnapshotData | null;
  readonly terrain?: TerrainData | null;
}

export interface MyCitiesScreenState {
  readonly activeCity: MyCitySummary | null;
  readonly activeCityDisplayName?: string;
  readonly activeCityMedia?: CityCardMedia;
  readonly historyCities: readonly HistoryCitySummary[];
  readonly historyMediaByCityId?: ReadonlyMap<string, CityCardMedia>;
  readonly avatarId?: number;
  readonly isOnline: boolean;
  readonly loading: boolean;
  readonly errorText: string | null;
}

export interface MyCitiesScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialState: MyCitiesScreenState;
  readonly onBack: () => void;
  readonly onReturnToMap: () => void;
  readonly onVisitHistory: (summary: HistoryCitySummary) => void;
  readonly onDeleteHistory: (cityId: string) => Promise<void>;
  readonly onOpenSettings: () => void;
  readonly onRetry: () => void;
}

export interface MyCitiesScreenHandle extends ScreenView {
  update(next: MyCitiesScreenState): void;
}

const GEAR_DIAMETER = 52;

function addActiveCardLabels(
  visual: Container,
  activeCity: MyCitySummary,
  displayName: string,
  textX: number,
): void {
  const nameText = createText(
    displayName,
    { fill: color.ink, fontSize: fontSize.heading - 2, fontWeight: 'bold' },
    false,
  );
  nameText.position.set(textX, 14);
  const statsText = createText(
    `Lv${String(activeCity.level)} · ${formatPopulation(activeCity.population)} 人`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  statsText.position.set(textX, 46);
  const regionText = createText(
    activeCity.regionName,
    { fill: color.brownMuted, fontSize: fontSize.caption },
    false,
  );
  regionText.position.set(textX, 72);
  visual.addChild(nameText, statsText, regionText);
}

function createActiveCityCard(params: {
  readonly activeCity: MyCitySummary;
  readonly displayName: string;
  readonly width: number;
  readonly media: CityCardMedia | undefined;
  readonly ownedThumbs: VisitThumbnailHandle[];
  readonly onReturnToMap: () => void;
}): ButtonContainer {
  const { activeCity, displayName, width, media, ownedThumbs, onReturnToMap } = params;
  const height = 104;
  const thumbW = Math.min(132, Math.round(width * 0.4));
  const thumbH = height - 16;

  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, width, height, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.5 }),
  );
  const thumb = createVisitThumbnail({
    width: thumbW,
    height: thumbH,
    visitSnapshot: media?.visitSnapshot,
    terrain: media?.terrain,
    grayscale: false,
    cornerRadius: radius.s,
  });
  ownedThumbs.push(thumb);
  thumb.view.position.set(8, 8);
  visual.addChild(
    thumb.view,
    new Graphics()
      .roundRect(8, 8, thumbW, thumbH, radius.s)
      .stroke({ color: color.brown, width: 1.4 }),
  );
  addActiveCardLabels(visual, activeCity, displayName, thumbW + 18);

  const btn = new ButtonContainer(visual);
  btn.label = 'my-cities-current-card';
  btn.hitArea = new Rectangle(0, 0, width, height);
  btn.onPress.connect(onReturnToMap);
  return btn;
}

function createCyanEyeButton(cityId: string, width: number, onPress: () => void): ButtonContainer {
  const height = size.minTouch;
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 3, width, height - 3, radius.m)
    .fill(color.cyanDark)
    .roundRect(0, 0, width, height - 3, radius.m)
    .fill(color.cyan)
    .stroke({ color: color.navyDark, width: 1.8 })
    .roundRect(4, 3, Math.max(0, width - 8), Math.max(6, (height - 3) * 0.34), radius.s)
    .fill({ color: color.cyanLight, alpha: 0.3 });
  drawEyeIcon(g, width / 2, (height - 3) / 2, 11);
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = `history-visit-btn-${cityId}`;
  btn.hitArea = new Rectangle(0, 0, width, height);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(onPress);
  return btn;
}

function attachHistoryCardMeta(
  card: Container,
  city: HistoryCitySummary,
  displayName: string,
  pad: number,
  nameY: number,
): void {
  const nameText = createText(
    displayName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  nameText.position.set(pad + 2, nameY);

  const metaY = nameY + 24;
  const lvText = createText(
    `Lv${String(city.level)} ·`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  lvText.position.set(pad + 2, metaY);

  const iconX = pad + 2 + Math.ceil(lvText.width) + 9;
  const reasonG = new Graphics();
  drawEndReasonIcon(reasonG, city.endReason, iconX, metaY + 7, 6.5);

  const dateText = createText(
    formatBeijingDate(city.endedAt),
    { fill: color.brownMuted, fontSize: fontSize.xs },
    false,
  );
  dateText.position.set(iconX + 10, metaY);
  card.addChild(nameText, lvText, reasonG, dateText);
}

function attachHistoryCardButtons(params: {
  readonly card: Container;
  readonly cityId: string;
  readonly pad: number;
  readonly thumbW: number;
  readonly btnY: number;
  readonly isOnline: boolean;
  readonly holdButtons: HoldButtonHandle[];
  readonly isAlive: () => boolean;
  readonly onVisit: () => void;
  readonly onDelete: () => Promise<void>;
}): void {
  const { card, cityId, pad, thumbW, btnY, isOnline, holdButtons, isAlive, onVisit, onDelete } =
    params;
  const btnGap = 6;
  const btnW = Math.floor((thumbW - btnGap) / 2);
  const eyeBtn = createCyanEyeButton(cityId, btnW, onVisit);
  eyeBtn.position.set(pad, btnY);
  card.addChild(eyeBtn);

  let deleting = false;
  const trashHold = createHoldButton({
    name: `history-delete-btn-${cityId}`,
    text: '',
    width: btnW,
    disabled: !isOnline,
    onConfirmed: () => {
      if (deleting || !isAlive()) return;
      deleting = true;
      void onDelete().catch(() => {
        deleting = false;
        if (isAlive()) trashHold.resetHold();
      });
    },
  });
  const trashIcon = new Graphics();
  drawTrashIcon(trashIcon, btnW / 2, (size.minTouch - 3) / 2, 9);
  trashHold.view.addChild(trashIcon);
  trashHold.view.position.set(pad + btnW + btnGap, btnY);
  card.addChild(trashHold.view);
  holdButtons.push(trashHold);

  if (!isOnline) {
    const offBadge = createOfflineBadge(16);
    offBadge.position.set(pad + btnW + btnGap + btnW - 12, btnY - 5);
    card.addChild(offBadge);
  }
}

interface HistoryCardParams {
  readonly city: HistoryCitySummary;
  readonly displayName: string;
  readonly width: number;
  readonly isOnline: boolean;
  readonly media?: CityCardMedia;
  readonly ownedThumbs: VisitThumbnailHandle[];
  readonly holdButtons: HoldButtonHandle[];
  readonly isAlive: () => boolean;
  readonly onVisit: () => void;
  readonly onDelete: () => Promise<void>;
}

function createHistoryCard(params: HistoryCardParams): Container {
  const { city, displayName, width, isOnline, media, ownedThumbs, holdButtons } = params;
  const pad = 8;
  const thumbW = width - pad * 2;
  const thumbH = Math.round(thumbW * 0.66);
  const cardH = pad + thumbH + 54 + size.minTouch + pad;

  const card = new Container();
  card.label = `history-city-card-${city.cityId}`;
  card.addChild(
    new Graphics()
      .roundRect(0, 0, width, cardH, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.2 }),
  );

  const thumb = createVisitThumbnail({
    width: thumbW,
    height: thumbH,
    visitSnapshot: media?.visitSnapshot,
    terrain: media?.terrain,
    grayscale: true,
    cornerRadius: radius.s,
    seed: city.endedAt % 97,
  });
  ownedThumbs.push(thumb);
  thumb.view.position.set(pad, pad);
  card.addChild(
    thumb.view,
    new Graphics()
      .roundRect(pad, pad, thumbW, thumbH, radius.s)
      .stroke({ color: color.brownMuted, width: 1.2 }),
  );
  attachHistoryCardMeta(card, city, displayName, pad, pad + thumbH + 8);
  attachHistoryCardButtons({
    card,
    cityId: city.cityId,
    pad,
    thumbW,
    btnY: cardH - pad - size.minTouch,
    isOnline,
    holdButtons,
    isAlive: params.isAlive,
    onVisit: params.onVisit,
    onDelete: params.onDelete,
  });
  return card;
}

function createSettingsGearButton(onPress: () => void): ButtonContainer {
  const r = GEAR_DIAMETER / 2;
  const visual = new Container();
  const g = new Graphics()
    .circle(r, r + 2, r)
    .fill({ color: color.scrim, alpha: 0.35 })
    .circle(r, r, r)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2.5 });
  drawGearIcon(g, r, r, 14, color.goldLight);
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = 'my-cities-settings-btn';
  btn.hitArea = new Rectangle(0, 0, GEAR_DIAMETER, GEAR_DIAMETER);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(onPress);
  return btn;
}

interface ScrollCtx {
  scrollY: number;
  maxScrollY: number;
  dragging: boolean;
  lastGlobalY: number;
}

function bindVerticalScroll(viewport: Container, content: Container, scroll: ScrollCtx): void {
  viewport.on('pointerdown', (e: FederatedPointerEvent) => {
    scroll.dragging = true;
    scroll.lastGlobalY = e.global.y;
  });
  viewport.on('globalpointermove', (e: FederatedPointerEvent) => {
    if (!scroll.dragging || scroll.maxScrollY <= 0) return;
    const dy = e.global.y - scroll.lastGlobalY;
    scroll.lastGlobalY = e.global.y;
    scroll.scrollY = Math.max(-scroll.maxScrollY, Math.min(0, scroll.scrollY + dy));
    content.y = Math.round(scroll.scrollY);
  });
  const end = () => {
    scroll.dragging = false;
  };
  viewport.on('pointerup', end);
  viewport.on('pointerupoutside', end);
  viewport.on('pointercancel', end);
}

function populateHistoryCardsGrid(params: {
  readonly content: Container;
  readonly startY: number;
  readonly innerW: number;
  readonly state: MyCitiesScreenState;
  readonly ownedThumbs: VisitThumbnailHandle[];
  readonly holdButtons: HoldButtonHandle[];
  readonly isAlive: () => boolean;
  readonly options: MyCitiesScreenOptions;
}): number {
  const { content, innerW, state, ownedThumbs, holdButtons, isAlive, options } = params;
  const avatarId = state.avatarId ?? 1;
  let y = params.startY;
  const colGap = space.m;
  const cardW = Math.floor((innerW - colGap) / 2);
  let rowHeight = 0;
  state.historyCities.forEach((city, idx) => {
    const col = idx % 2;
    const card = createHistoryCard({
      city,
      displayName: resolveCityDisplayName(city, avatarId),
      width: cardW,
      isOnline: state.isOnline,
      media: state.historyMediaByCityId?.get(city.cityId),
      ownedThumbs,
      holdButtons,
      isAlive,
      onVisit: () => {
        options.onVisitHistory(city);
      },
      onDelete: () => options.onDeleteHistory(city.cityId),
    });
    card.position.set(space.m + col * (cardW + colGap), y);
    content.addChild(card);
    rowHeight = Math.max(rowHeight, Math.ceil(card.height));
    if (col === 1 || idx === state.historyCities.length - 1) {
      y += rowHeight + space.m;
      rowHeight = 0;
    }
  });
  return y + 72;
}

function populateHistorySection(params: {
  readonly content: Container;
  readonly startY: number;
  readonly innerW: number;
  readonly state: MyCitiesScreenState;
  readonly ownedThumbs: VisitThumbnailHandle[];
  readonly holdButtons: HoldButtonHandle[];
  readonly isAlive: () => boolean;
  readonly options: MyCitiesScreenOptions;
}): number {
  const { content, innerW, state, options } = params;
  const divider = createSectionDivider('历史城市', innerW);
  divider.position.set(space.m, params.startY);
  content.addChild(divider);
  const y = params.startY + 28;

  if (state.loading) {
    const asyncView = createAsyncScreenState({ width: innerW, height: 220, phase: 'skeleton' });
    asyncView.view.position.set(space.m, y);
    content.addChild(asyncView.view);
    return y + 230;
  }
  if (state.errorText) {
    const errView = createAsyncScreenState({
      width: innerW,
      height: 180,
      phase: 'error',
      onRetry: options.onRetry,
    });
    errView.view.position.set(space.m, y);
    content.addChild(errView.view);
    return y + 190;
  }
  if (state.historyCities.length === 0) {
    const empty = createEmptyStateView({
      kind: 'no_history',
      width: innerW,
      height: 168,
      message: '还没有结束过的城市',
    });
    empty.position.set(space.m, y);
    content.addChild(empty);
    return y + 180;
  }
  return populateHistoryCardsGrid({ ...params, startY: y });
}

function buildMyCitiesChrome(options: MyCitiesScreenOptions) {
  const { metrics } = options;
  const view = new Container();
  view.label = 'my-cities-screen';
  const bg = createNavyBackdrop(metrics.width, metrics.height);
  bg.eventMode = 'static';
  bg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  bg.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  const topBar = createTopBar({
    title: '我的城市',
    metrics,
    showBack: true,
    onBack: options.onBack,
  });
  const viewportTop = topBar.bottomY + space.m;
  const viewportH = Math.max(180, metrics.height - metrics.bottom - viewportTop);
  const scrollViewport = new Container();
  scrollViewport.position.set(0, viewportTop);
  scrollViewport.eventMode = 'static';
  scrollViewport.hitArea = new Rectangle(0, 0, metrics.width, viewportH);

  const scrollContent = new Container();
  const scrollMask = new Graphics().rect(0, 0, metrics.width, viewportH).fill(0xffffff);
  scrollViewport.addChild(scrollContent, scrollMask);
  scrollContent.mask = scrollMask;

  const gearBtn = createSettingsGearButton(options.onOpenSettings);
  gearBtn.position.set(
    metrics.width - space.l - GEAR_DIAMETER,
    metrics.height - metrics.bottom - space.l - GEAR_DIAMETER,
  );
  view.addChild(bg, topBar.view, scrollViewport, gearBtn);
  return { view, scrollViewport, scrollContent, viewportH };
}

interface RenderedCardSnapshot {
  readonly key: string;
  readonly visitSnapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
}

interface RenderedMyCitiesSnapshot {
  readonly headerKey: string;
  readonly active: RenderedCardSnapshot | null;
  readonly history: readonly RenderedCardSnapshot[];
}

function buildRenderSnapshot(state: MyCitiesScreenState): RenderedMyCitiesSnapshot {
  const avatarId = state.avatarId ?? 1;
  const active = state.activeCity
    ? {
        key: JSON.stringify([
          state.activeCity.cityId,
          state.activeCityDisplayName ?? resolveCityDisplayName(state.activeCity, avatarId),
          state.activeCity.level,
          state.activeCity.population,
          state.activeCity.regionName,
        ]),
        visitSnapshot: state.activeCityMedia?.visitSnapshot ?? null,
        terrain: state.activeCityMedia?.terrain ?? null,
      }
    : null;
  const history = state.historyCities.map((city) => {
    const media = state.historyMediaByCityId?.get(city.cityId);
    return {
      key: JSON.stringify([
        city.cityId,
        resolveCityDisplayName(city, avatarId),
        city.level,
        city.endReason,
        city.endedAt,
      ]),
      visitSnapshot: media?.visitSnapshot ?? null,
      terrain: media?.terrain ?? null,
    };
  });
  return {
    headerKey: JSON.stringify([state.isOnline, state.loading, state.errorText]),
    active,
    history,
  };
}

function sameCardSnapshot(a: RenderedCardSnapshot | null, b: RenderedCardSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.key === b.key && a.visitSnapshot === b.visitSnapshot && a.terrain === b.terrain;
}

function areMyCitiesSnapshotsEqual(
  prev: RenderedMyCitiesSnapshot | null,
  next: RenderedMyCitiesSnapshot,
): boolean {
  if (prev?.headerKey !== next.headerKey) return false;
  if (!sameCardSnapshot(prev.active, next.active)) return false;
  if (prev.history.length !== next.history.length) return false;
  return prev.history.every((item, idx) => sameCardSnapshot(item, next.history[idx] ?? null));
}

function renderMyCitiesContent(params: {
  readonly scrollContent: Container;
  readonly scroll: ScrollCtx;
  readonly viewportH: number;
  readonly state: MyCitiesScreenState;
  readonly options: MyCitiesScreenOptions;
  readonly ownedThumbs: VisitThumbnailHandle[];
  readonly holdButtons: HoldButtonHandle[];
  readonly isAlive: () => boolean;
}): void {
  const { scrollContent, scroll, viewportH, state, options, ownedThumbs, holdButtons, isAlive } =
    params;
  const avatarId = state.avatarId ?? 1;
  const innerW = Math.max(240, options.metrics.width - space.m * 2);
  let y = 0;
  if (state.activeCity) {
    const divider = createSectionDivider('正在经营', innerW);
    divider.position.set(space.m, y);
    const activeCard = createActiveCityCard({
      activeCity: state.activeCity,
      displayName:
        state.activeCityDisplayName ?? resolveCityDisplayName(state.activeCity, avatarId),
      width: innerW,
      media: state.activeCityMedia,
      ownedThumbs,
      onReturnToMap: options.onReturnToMap,
    });
    activeCard.position.set(space.m, y + 28);
    scrollContent.addChild(divider, activeCard);
    y += 132 + space.l;
  }
  const totalH = populateHistorySection({
    content: scrollContent,
    startY: y,
    innerW,
    state,
    ownedThumbs,
    holdButtons,
    isAlive,
    options,
  });
  scroll.maxScrollY = Math.max(0, totalH - viewportH);
  scroll.scrollY = Math.max(-scroll.maxScrollY, Math.min(0, scroll.scrollY));
  scrollContent.y = Math.round(scroll.scrollY);
}

function applyWheelScroll(scroll: ScrollCtx, content: Container, deltaY: number): void {
  if (scroll.maxScrollY <= 0) return;
  scroll.scrollY = Math.max(-scroll.maxScrollY, Math.min(0, scroll.scrollY - deltaY * 0.4));
  content.y = Math.round(scroll.scrollY);
}

/** 创建 J1 我的城市整屏。 */
export function createMyCitiesScreen(options: MyCitiesScreenOptions): MyCitiesScreenHandle {
  const { view, scrollViewport, scrollContent, viewportH } = buildMyCitiesChrome(options);
  const scroll: ScrollCtx = { scrollY: 0, maxScrollY: 0, dragging: false, lastGlobalY: 0 };
  bindVerticalScroll(scrollViewport, scrollContent, scroll);

  const ownedThumbs: VisitThumbnailHandle[] = [];
  const holdButtons: HoldButtonHandle[] = [];
  let destroyed = false;
  let renderGeneration = 0;
  let lastSnapshot: RenderedMyCitiesSnapshot | null = null;

  const clearDynamic = () => {
    renderGeneration += 1;
    for (const thumb of ownedThumbs.splice(0)) thumb.destroy();
    holdButtons.splice(0);
    for (const child of scrollContent.removeChildren()) child.destroy({ children: true });
  };
  const render = (state: MyCitiesScreenState) => {
    if (destroyed) return;
    const nextSnapshot = buildRenderSnapshot(state);
    if (areMyCitiesSnapshotsEqual(lastSnapshot, nextSnapshot)) return;
    lastSnapshot = nextSnapshot;
    clearDynamic();
    const generation = renderGeneration;
    renderMyCitiesContent({
      scrollContent,
      scroll,
      viewportH,
      state,
      options,
      ownedThumbs,
      holdButtons,
      isAlive: () => !destroyed && renderGeneration === generation,
    });
  };

  render(options.initialState);
  return {
    view,
    update: render,
    tickFrame: (deltaMs) => {
      for (const hb of holdButtons) hb.step(deltaMs);
    },
    handleWheelZoom: (event: WheelZoomInput) => {
      applyWheelScroll(scroll, scrollContent, event.deltaY);
    },
    handlePointerCancel() {
      scroll.dragging = false;
      for (const hb of holdButtons) hb.cancelHold();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      scrollContent.mask = null;
      clearDynamic();
      view.destroy({ children: true });
    },
  };
}
