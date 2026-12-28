import type { Climate, RecentOfferSummary, SlotPreviewItem } from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, type Text } from 'pixi.js';
import type { RewardedAdController } from '../../game/rewarded-ad-controller';
import type { PreviewScreenState } from '../../game/start-flow';
import {
  createLegacyStubMarker,
  createRegionMiniMap,
  createTerrainSprite,
  type TerrainSpriteHandle,
} from '../../render/terrain-preview';
import { FULL_TERRAIN_RASTER_SIZE, THUMB_TERRAIN_RASTER_SIZE } from '../../render/terrain-raster';
import {
  createActionButton,
  createFeaturePill,
  createOfflineBadge,
  createTerrainOverlayCard,
  createTopBar,
  formatCountdownMmSs,
} from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { readAdTouchpointSnapshot, resolveRerollButtonSpec } from './ad-touchpoint-ui';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './types';

const { color, fontSize, radius, space } = tokens;

const CLIMATE_LABELS: Record<Climate, string> = {
  cold: '寒冷',
  temperate: '温和',
  hot: '炎热',
};

const CLIMATE_THUMB_BG: Record<Climate, number> = {
  cold: 0x89bba4,
  temperate: 0xa5cf87,
  hot: 0xbcc57a,
};

export interface PreviewScreenView extends ScreenView {
  updateState(next: PreviewScreenState): void;
}

interface OfferCardHandle {
  readonly view: ButtonContainer;
  update(selectingSlotId: string | null, serverNowApprox: number): void;
}

interface PreviewBottomControlsHandle {
  update(next: PreviewScreenState): void;
  refreshReroll(): void;
  stepShake(deltaMs: number): void;
  dispose(): void;
}

function buildFeatureLabels(item: SlotPreviewItem): string[] {
  const labels: string[] = [];
  if (item.flags.gateway && item.flags.coastal) {
    labels.push('沿海 · 口岸');
  } else if (item.flags.gateway) {
    labels.push('口岸');
  } else if (item.flags.coastal) {
    labels.push('沿海');
  } else {
    labels.push('内陆');
  }

  labels.push(CLIMATE_LABELS[item.climate]);

  if (item.hasMountain && item.hasForest) {
    labels.push('有山 · 有森林');
  } else if (item.hasMountain) {
    labels.push('有山');
  } else if (item.hasForest) {
    labels.push('有森林');
  } else {
    labels.push('平原');
  }

  if (item.hasNavigableRiver) {
    labels.push('能通航的河');
  }
  return labels;
}

function createNoticePill(options: {
  text: string;
  maxWidth: number;
  fill: number;
  stroke: number;
  padX: number;
  pillCorner?: boolean;
}): Container {
  const wrap = new Container();
  const label = createText(
    options.text,
    {
      fill: color.textPrimary,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: Math.max(120, options.maxWidth - space.l),
    },
    false,
  );
  const w = Math.min(options.maxWidth, Math.ceil(label.width) + options.padX * 2);
  const h = Math.ceil(label.height) + space.m;
  const corner = options.pillCorner ? h / 2 : radius.m;
  wrap.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, corner)
      .fill({ color: options.fill, alpha: 0.94 })
      .stroke({ color: options.stroke, width: 1.5 }),
  );
  label.position.set(options.padX, Math.round((h - label.height) / 2));
  wrap.addChild(label);
  return wrap;
}

function createTakenBanner(maxWidth: number): Container {
  return createNoticePill({
    text: '原来的位置被占了，换成了下一个空位',
    maxWidth,
    fill: color.amberBg,
    stroke: color.gold,
    padX: space.s + 2,
  });
}

function createStylizedThumbGraphic(offer: RecentOfferSummary, w: number, h: number): Graphics {
  const g = new Graphics();
  g.roundRect(0, 0, w, h, radius.s).fill(CLIMATE_THUMB_BG[offer.climate]);
  const shift = ((offer.slotX * 13 + offer.slotY * 7) % 18) - 9;
  g.moveTo(0, h * 0.65 + shift * 0.4)
    .lineTo(w, h * 0.3 + shift * 0.4)
    .stroke({ color: 0x4698cc, width: 7 });
  g.roundRect(0, 0, w, h, radius.s).stroke({ color: color.navySurface, width: 1.5 });
  return g;
}

function createOfferThumbContent(params: {
  offer: RecentOfferSummary;
  isCurrent: boolean;
  thumbW: number;
  thumbH: number;
  currentTerrain: PreviewScreenState['terrain'];
  spriteHandles: TerrainSpriteHandle[];
}): Container {
  const { offer, isCurrent, thumbW, thumbH, currentTerrain, spriteHandles } = params;
  const thumbWrap = new Container();
  thumbWrap.position.set(4, 4);
  if (!isCurrent || !currentTerrain) {
    thumbWrap.addChild(createStylizedThumbGraphic(offer, thumbW, thumbH));
    return thumbWrap;
  }

  thumbWrap.addChild(
    new Graphics().roundRect(0, 0, thumbW, thumbH, radius.s).fill(color.mapBackdrop),
  );
  const handle = createTerrainSprite(currentTerrain, THUMB_TERRAIN_RASTER_SIZE);
  spriteHandles.push(handle);
  const scale = Math.min(
    thumbW / THUMB_TERRAIN_RASTER_SIZE.width,
    thumbH / THUMB_TERRAIN_RASTER_SIZE.height,
  );
  handle.view.scale.set(scale);
  handle.view.position.set(
    Math.round((thumbW - THUMB_TERRAIN_RASTER_SIZE.width * scale) / 2),
    Math.round((thumbH - THUMB_TERRAIN_RASTER_SIZE.height * scale) / 2),
  );
  thumbWrap.addChild(handle.view);
  thumbWrap.addChild(
    new Graphics().roundRect(0, 0, thumbW, thumbH, radius.s).stroke({
      color: color.navySurface,
      width: 1.5,
    }),
  );
  return thumbWrap;
}

function formatOfferBadgeLabel(
  isCurrent: boolean,
  selecting: boolean,
  remainMinutes: number,
): string {
  if (selecting) return '切换中…';
  if (isCurrent) return '正在看';
  return `剩 ${String(remainMinutes)} 分`;
}

function renderOfferCardBadge(badgeLayer: Container, cardWidth: number, label: string): void {
  for (const child of badgeLayer.removeChildren()) {
    child.destroy({ children: true });
  }
  const badgeText = createText(
    label,
    { fill: color.goldLight, fontSize: 11, fontWeight: 'bold' },
    false,
  );
  const badgeW = Math.ceil(badgeText.width) + 12;
  const badgeX = cardWidth - badgeW - 6;
  badgeLayer.addChild(
    new Graphics().roundRect(badgeX, 6, badgeW, 20, 8).fill({ color: color.navy, alpha: 0.92 }),
  );
  badgeText.position.set(badgeX + 6, 6 + Math.round((20 - badgeText.height) / 2));
  badgeLayer.addChild(badgeText);
}

function createRecentOfferCard(params: {
  offer: RecentOfferSummary;
  isCurrent: boolean;
  selectingSlotId: string | null;
  serverNowApprox: number;
  width: number;
  height: number;
  currentTerrain: PreviewScreenState['terrain'];
  spriteHandles: TerrainSpriteHandle[];
  onSelect: (slotId: string) => void;
}): OfferCardHandle {
  const { offer, isCurrent, width, height, currentTerrain } = params;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, width, height, radius.m)
      .fill(color.parchment)
      .stroke({
        color: isCurrent ? color.goldBright : color.parchmentBorder,
        width: isCurrent ? 3 : 2,
      }),
  );

  visual.addChild(
    createOfferThumbContent({
      offer,
      isCurrent,
      thumbW: width - 8,
      thumbH: height - 8,
      currentTerrain,
      spriteHandles: params.spriteHandles,
    }),
  );

  const badgeLayer = new Container();
  visual.addChild(badgeLayer);

  const button = new ButtonContainer(visual);
  button.onPress.connect(() => {
    params.onSelect(offer.slotId);
  });

  let lastLabel = '';
  const update = (selectingSlotId: string | null, serverNowApprox: number) => {
    const remainSec = Math.max(0, Math.ceil((offer.heldUntil - serverNowApprox) / 1_000));
    const remainMinutes = Math.max(1, Math.ceil(remainSec / 60));
    const label = formatOfferBadgeLabel(isCurrent, selectingSlotId === offer.slotId, remainMinutes);
    if (label !== lastLabel) {
      lastLabel = label;
      renderOfferCardBadge(badgeLayer, width, label);
    }
    button.enabled = !isCurrent && selectingSlotId === null;
  };

  update(params.selectingSlotId, params.serverNowApprox);
  return { view: button, update };
}

function addTerrainLayer(
  view: Container,
  metrics: UiLayoutMetrics,
  state: PreviewScreenState,
  spriteHandles: TerrainSpriteHandle[],
  onRetryTerrain: () => void,
): void {
  const centerY = Math.round(metrics.height * 0.49);
  if (state.terrain) {
    const handle = createTerrainSprite(state.terrain, FULL_TERRAIN_RASTER_SIZE);
    spriteHandles.push(handle);
    const scale = Math.min((metrics.width - 12) / FULL_TERRAIN_RASTER_SIZE.width, 1);
    const spriteX = Math.round((metrics.width - FULL_TERRAIN_RASTER_SIZE.width * scale) / 2);
    const spriteY = Math.round(centerY - (FULL_TERRAIN_RASTER_SIZE.height * scale) / 2);
    handle.view.scale.set(scale);
    handle.view.position.set(spriteX, spriteY);
    view.addChild(handle.view);

    for (const stub of state.current.legacyStubs) {
      view.addChild(
        createLegacyStubMarker({
          stub,
          mapSize: state.terrain.header.mapSize,
          metrics: handle.metrics,
          spriteX,
          spriteY,
          displayScale: scale,
          viewportWidth: metrics.width,
        }),
      );
    }
    return;
  }

  view.addChild(
    createTerrainOverlayCard({
      status: state.terrainStatus === 'error' ? 'error' : 'loading',
      loadingLabel: '正在加载地形…',
      errorLabel: state.terrainError ?? '地形加载失败',
      width: metrics.width,
      centerY,
      onRetry: onRetryTerrain,
    }),
  );
}

function addRecentOffersStrip(
  view: Container,
  metrics: UiLayoutMetrics,
  state: PreviewScreenState,
  bottomY: number,
  params: { spriteHandles: TerrainSpriteHandle[]; onSelectOffer: (slotId: string) => void },
): OfferCardHandle[] {
  const offers = state.recentOffers.slice(0, 3);
  if (offers.length === 0) return [];
  const gap = space.s;
  const rowW = metrics.width - space.m * 2;
  const cardW = Math.floor((rowW - gap * (offers.length - 1)) / offers.length);
  const cardH = 72;
  const serverNowApprox = state.current.heldUntil - state.holdRemainingSec * 1_000;

  return offers.map((offer, idx) => {
    const card = createRecentOfferCard({
      offer,
      isCurrent: offer.slotId === state.current.slotId,
      selectingSlotId: state.selectingSlotId,
      serverNowApprox,
      width: cardW,
      height: cardH,
      currentTerrain: state.terrain,
      spriteHandles: params.spriteHandles,
      onSelect: params.onSelectOffer,
    });
    card.view.position.set(space.m + idx * (cardW + gap), bottomY - cardH);
    view.addChild(card.view);
    return card;
  });
}

function createSelectErrorPill(message: string, maxWidth: number): Container {
  return createNoticePill({
    text: `▲ ${message}`,
    maxWidth,
    fill: color.danger,
    stroke: color.dangerLight,
    padX: space.m,
    pillCorner: true,
  });
}

function renderSelectErrorLayer(
  layer: Container,
  metrics: UiLayoutMetrics,
  bottomY: number,
  selectError: string | null,
): void {
  for (const child of layer.removeChildren()) {
    child.destroy({ children: true });
  }
  if (!selectError) return;
  const pill = createSelectErrorPill(selectError, metrics.width - space.l * 2);
  pill.position.set(Math.round((metrics.width - pill.width) / 2), bottomY - pill.height);
  layer.addChild(pill);
}

function renderConfirmButtonSlot(
  slot: Container,
  size: { w: number; h: number },
  disabled: boolean,
  onConfirmSlot: () => void,
): void {
  for (const child of slot.removeChildren()) {
    child.destroy({ children: true });
  }
  slot.addChild(
    createActionButton({
      label: '就这里',
      variant: 'green',
      width: size.w,
      height: size.h,
      disabled,
      onPress: onConfirmSlot,
    }),
  );
}

function createCountdownBar(
  metrics: UiLayoutMetrics,
  holdRemainingSec: number,
  y: number,
): { view: Container; label: Text } {
  const wrap = new Container();
  const label = createText(
    `这块位置给你留 ${formatCountdownMmSs(holdRemainingSec)}`,
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const pillW = Math.max(186, Math.ceil(label.width) + 28);
  const pillH = 30;
  wrap.addChild(
    new Graphics()
      .roundRect(0, 0, pillW, pillH, 15)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(pillW / 2, pillH / 2);
  wrap.addChild(label);
  wrap.position.set(Math.round((metrics.width - pillW) / 2), y);
  return { view: wrap, label };
}

const REROLL_SHAKE_DURATION_MS = 320;

function renderRerollButtonSlot(params: {
  readonly slot: Container;
  readonly size: { readonly w: number; readonly h: number };
  readonly adController: RewardedAdController | null;
  readonly selectingOtherOffer: boolean;
  readonly onReroll: () => void;
}): string {
  const touchpoint = readAdTouchpointSnapshot(params.adController, 'reroll_slot', {
    isOnline: true,
  });
  const spec = resolveRerollButtonSpec(touchpoint, params.selectingOtherOffer);
  const key = JSON.stringify(spec);
  for (const child of params.slot.removeChildren()) {
    child.destroy({ children: true });
  }
  const btn = createActionButton({
    label: spec.label,
    variant: spec.variant,
    width: params.size.w,
    height: params.size.h,
    disabled: spec.disabled,
    loading: spec.loading,
    fontSize: spec.compactFont ? fontSize.xs : fontSize.button,
    onPress: params.onReroll,
  });
  btn.label = 'preview-reroll-btn';
  params.slot.addChild(btn);
  if (spec.showOfflineBadge) {
    const off = createOfflineBadge(18);
    off.label = 'preview-reroll-offline-badge';
    off.position.set(params.size.w - 14, -4);
    params.slot.addChild(off);
  }
  return key;
}

function createHorizontalShakeHandle(target: Container, baseX: number) {
  let remainMs = 0;
  return {
    trigger() {
      remainMs = REROLL_SHAKE_DURATION_MS;
    },
    step(deltaMs: number) {
      if (remainMs <= 0 || deltaMs <= 0) return;
      remainMs = Math.max(0, remainMs - deltaMs);
      const offset =
        remainMs > 0
          ? Math.round(Math.sin((remainMs / REROLL_SHAKE_DURATION_MS) * Math.PI * 4) * 5)
          : 0;
      target.x = baseX + offset;
    },
  };
}

function mountBottomButtonSlots(
  view: Container,
  metrics: UiLayoutMetrics,
  state: PreviewScreenState,
  deps: {
    readonly adController: RewardedAdController | null;
    readonly onReroll: () => void;
    readonly onConfirmSlot: () => void;
  },
) {
  const btnH = 48;
  const btnY = metrics.height - metrics.bottom - space.m - btnH;
  const btnW = Math.floor((metrics.width - space.l * 2 - space.m) / 2);

  const rerollSlot = new Container();
  rerollSlot.label = 'preview-reroll-slot';
  rerollSlot.position.set(space.l, btnY);
  const lastRerollKey = renderRerollButtonSlot({
    slot: rerollSlot,
    size: { w: btnW, h: btnH },
    adController: deps.adController,
    selectingOtherOffer: state.selectingSlotId !== null,
    onReroll: deps.onReroll,
  });

  const confirmSlot = new Container();
  confirmSlot.position.set(space.l + btnW + space.m, btnY);
  const lastDisabled = state.selectingSlotId !== null || Boolean(deps.adController?.isBusy());
  renderConfirmButtonSlot(confirmSlot, { w: btnW, h: btnH }, lastDisabled, deps.onConfirmSlot);
  view.addChild(rerollSlot, confirmSlot);
  return { btnW, btnH, btnY, rerollSlot, confirmSlot, lastRerollKey, lastDisabled };
}

function createBottomButtonRow(
  view: Container,
  metrics: UiLayoutMetrics,
  state: PreviewScreenState,
  deps: {
    readonly adController: RewardedAdController | null;
    readonly onReroll: () => void;
    readonly onConfirmSlot: () => void;
  },
) {
  const mounted = mountBottomButtonSlots(view, metrics, state, deps);
  let lastRerollKey = mounted.lastRerollKey;
  let lastDisabled = mounted.lastDisabled;
  const size = { w: mounted.btnW, h: mounted.btnH };
  const shake = createHorizontalShakeHandle(mounted.rerollSlot, space.l);

  return {
    btnY: mounted.btnY,
    updateConfirm(disabled: boolean) {
      const effectiveDisabled = disabled || Boolean(deps.adController?.isBusy());
      if (effectiveDisabled === lastDisabled) return;
      lastDisabled = effectiveDisabled;
      renderConfirmButtonSlot(mounted.confirmSlot, size, effectiveDisabled, deps.onConfirmSlot);
    },
    updateReroll(selectingOtherOffer: boolean) {
      const touchpoint = readAdTouchpointSnapshot(deps.adController, 'reroll_slot', {
        isOnline: true,
      });
      const nextKey = JSON.stringify(resolveRerollButtonSpec(touchpoint, selectingOtherOffer));
      if (nextKey === lastRerollKey) return;
      lastRerollKey = renderRerollButtonSlot({
        slot: mounted.rerollSlot,
        size,
        adController: deps.adController,
        selectingOtherOffer,
        onReroll: deps.onReroll,
      });
    },
    triggerRerollShake: () => {
      shake.trigger();
    },
    stepShake: (deltaMs: number) => {
      shake.step(deltaMs);
    },
  };
}

type PreviewActions = Pick<
  StartFlowUiActions,
  | 'onConfirmSlot'
  | 'onSelectOffer'
  | 'onRerollSlot'
  | 'onRetryTerrain'
  | 'onReturnToEndedCity'
  | 'adController'
  | 'getRewardedAdController'
>;

function buildRerollPressAction(params: {
  readonly actions: PreviewActions;
  readonly adController: RewardedAdController | null;
  readonly getState: () => PreviewScreenState;
  readonly onLocalError: (message: string | null) => void;
}): () => void {
  return () => {
    if (params.actions.onRerollSlot) {
      params.actions.onRerollSlot();
      return;
    }
    if (!params.adController) return;
    params.onLocalError(null);
    void params.adController
      .trigger({
        purpose: 'reroll_slot',
        targetId: params.getState().current.slotId,
        isOnline: true,
      })
      .then((outcome) => {
        if (outcome.status === 'failed') {
          const msg =
            outcome.error.code === 'NO_ALTERNATIVE_SLOT'
              ? '暂无其他空位'
              : outcome.userMessage || '换位置失败，请重试';
          params.onLocalError(msg);
        } else if (outcome.status === 'unavailable') {
          params.onLocalError('当前广告暂不可用');
        }
      });
  };
}

function mountOffersOrCountdownStrip(params: {
  readonly view: Container;
  readonly metrics: UiLayoutMetrics;
  readonly initialState: PreviewScreenState;
  readonly btnY: number;
  readonly showOffers: boolean;
  readonly spriteHandles: TerrainSpriteHandle[];
  readonly onSelectOffer: (slotId: string) => void;
}): { readonly offerCards: OfferCardHandle[]; readonly countdownLabel: Text | null } {
  if (params.showOffers) {
    return {
      offerCards: addRecentOffersStrip(
        params.view,
        params.metrics,
        params.initialState,
        params.btnY - space.m,
        { spriteHandles: params.spriteHandles, onSelectOffer: params.onSelectOffer },
      ),
      countdownLabel: null,
    };
  }
  const bar = createCountdownBar(
    params.metrics,
    params.initialState.holdRemainingSec,
    params.btnY - 42,
  );
  params.view.addChild(bar.view);
  return { offerCards: [], countdownLabel: bar.label };
}

function createSelectErrorController(params: {
  readonly view: Container;
  readonly metrics: UiLayoutMetrics;
  readonly errorBottomY: number;
  readonly initialError: string | null;
  readonly onTriggerShake: () => void;
}) {
  const layer = new Container();
  let lastError = params.initialError;
  renderSelectErrorLayer(layer, params.metrics, params.errorBottomY, lastError);
  params.view.addChild(layer);
  return (nextError: string | null) => {
    if (nextError === lastError) return;
    if (nextError !== null) params.onTriggerShake();
    lastError = nextError;
    renderSelectErrorLayer(layer, params.metrics, params.errorBottomY, nextError);
  };
}

function buildPreviewControlsHandle(params: {
  readonly row: ReturnType<typeof createBottomButtonRow>;
  readonly offerCards: OfferCardHandle[];
  readonly countdownLabel: Text | null;
  readonly syncErrorLayer: (nextError: string | null) => void;
  readonly adController: RewardedAdController | null;
  readonly stateBox: { cur: PreviewScreenState; localError: string | null };
}): PreviewBottomControlsHandle {
  const { row, offerCards, countdownLabel, syncErrorLayer, adController, stateBox } = params;
  const refreshReroll = () => {
    row.updateReroll(stateBox.cur.selectingSlotId !== null);
    row.updateConfirm(stateBox.cur.selectingSlotId !== null);
  };
  const unsubAd = adController?.subscribe(refreshReroll);
  return {
    update(next) {
      stateBox.cur = next;
      if (countdownLabel) {
        countdownLabel.text = `这块位置给你留 ${formatCountdownMmSs(next.holdRemainingSec)}`;
      }
      const serverNowApprox = next.current.heldUntil - next.holdRemainingSec * 1_000;
      for (const card of offerCards) card.update(next.selectingSlotId, serverNowApprox);
      refreshReroll();
      syncErrorLayer(next.selectError ?? stateBox.localError);
    },
    refreshReroll,
    stepShake: (deltaMs) => {
      row.stepShake(deltaMs);
    },
    dispose() {
      unsubAd?.();
    },
  };
}

function addPreviewBottomControls(
  view: Container,
  metrics: UiLayoutMetrics,
  initialState: PreviewScreenState,
  actions: PreviewActions,
  spriteHandles: TerrainSpriteHandle[],
): PreviewBottomControlsHandle {
  const adController = actions.adController ?? actions.getRewardedAdController?.() ?? null;
  const stateBox: { cur: PreviewScreenState; localError: string | null } = {
    cur: initialState,
    localError: null,
  };
  const showOffers = initialState.recentOffers.length > 1 || initialState.previousSlotTaken;

  const row = createBottomButtonRow(view, metrics, initialState, {
    adController,
    onReroll: buildRerollPressAction({
      actions,
      adController,
      getState: () => stateBox.cur,
      onLocalError: (msg) => {
        stateBox.localError = msg;
        syncErrorLayer(msg ?? stateBox.cur.selectError);
      },
    }),
    onConfirmSlot: actions.onConfirmSlot,
  });
  const errorBottomY = showOffers ? row.btnY - space.m - 72 - space.s : row.btnY - 42 - space.s;
  const syncErrorLayer = createSelectErrorController({
    view,
    metrics,
    errorBottomY,
    initialError: initialState.selectError,
    onTriggerShake: () => {
      row.triggerRerollShake();
    },
  });
  const { offerCards, countdownLabel } = mountOffersOrCountdownStrip({
    view,
    metrics,
    initialState,
    btnY: row.btnY,
    showOffers,
    spriteHandles,
    onSelectOffer: actions.onSelectOffer,
  });
  return buildPreviewControlsHandle({
    row,
    offerCards,
    countdownLabel,
    syncErrorLayer,
    adController,
    stateBox,
  });
}

/** 创建 A1 / A1b 开局位置预览页（整块 256×256 地形、特征胶囊、4×4 缩略图、旧线头与留位条）。 */
export function createPreviewScreen(
  metrics: UiLayoutMetrics,
  state: PreviewScreenState,
  actions: PreviewActions,
): PreviewScreenView {
  const view = new Container();
  const spriteHandles: TerrainSpriteHandle[] = [];

  view.addChild(new Graphics().rect(0, 0, metrics.width, metrics.height).fill(color.mapBackdrop));
  addTerrainLayer(view, metrics, state, spriteHandles, actions.onRetryTerrain);

  const topBar = createTopBar({
    title: '选一块地方',
    metrics,
    showBack: state.canReturnToEnded,
    onBack: actions.onReturnToEndedCity,
  });
  view.addChild(topBar.view);

  let leftY = topBar.bottomY + space.s;
  if (state.previousSlotTaken) {
    const banner = createTakenBanner(metrics.width - 138);
    banner.position.set(space.s + 2, leftY);
    view.addChild(banner);
    leftY += banner.height + space.s;
  }

  for (const tag of buildFeatureLabels(state.current)) {
    const pill = createFeaturePill(tag);
    pill.position.set(space.s + 2, leftY);
    view.addChild(pill);
    leftY += pill.height + 6;
  }

  const mini = createRegionMiniMap(state.regionMini);
  mini.position.set(metrics.width - 120, topBar.bottomY + space.s);
  view.addChild(mini);

  const bottomControls = addPreviewBottomControls(view, metrics, state, actions, spriteHandles);

  return {
    view,
    updateState(next) {
      bottomControls.update(next);
    },
    tickFrame(deltaMs) {
      bottomControls.stepShake(deltaMs);
    },
    destroy() {
      bottomControls.dispose();
      for (const handle of spriteHandles) {
        handle.destroy();
      }
      view.destroy({ children: true });
    },
  };
}
