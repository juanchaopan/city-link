/** 建造预览旁边的价格气泡：画出来，并找一个不挡住路口图标的位置。 */

import { Container, Graphics, Rectangle } from 'pixi.js';
import { DEFAULT_MARKER_HIT_RADIUS_PX } from '../../render/road-preview-markers';
import { createActionButton } from '../components';
import type { Point2D } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import type { PriceBubbleModel } from './price-bubble-model';

const { color, fontSize, radius, size } = tokens;

const BUBBLE_EDGE_PAD = 10;
const GAP_ABOVE = 26;
const GAP_BELOW = 24;
/** 路口图标四周要留出来的半径：能点中图标的地方都不挡。 */
const KEEP_CLEAR_RADIUS = DEFAULT_MARKER_HIT_RADIUS_PX;

export interface PriceBubbleView {
  readonly view: Container;
  readonly width: number;
  readonly height: number;
}

/** 气泡指着的点，和不能挡住的图标。 */
export interface PreviewAnchor extends Point2D {
  readonly keepClear?: readonly Point2D[];
}

/** 气泡可以放的范围。 */
export interface BubbleArea {
  readonly width: number;
  readonly top: number;
  readonly bottom: number;
}

export function buildPriceBubbleView(
  model: PriceBubbleModel,
  onPressVideoTopUp?: () => void,
): PriceBubbleView {
  const view = new Container();
  view.label = 'build-price-bubble';
  const content = new Container();
  let cursorY = 8;
  let maxTextW = 0;

  const pushLine = (str: string, fillColor: number, fSize: number) => {
    const t = createText(str, { fill: fillColor, fontSize: fSize, fontWeight: 'bold' }, false);
    t.position.set(12, cursorY);
    content.addChild(t);
    maxTextW = Math.max(maxTextW, Math.ceil(t.width));
    cursorY += Math.ceil(t.height) + 4;
  };

  pushLine(model.primaryLine, color.goldBright, fontSize.body);
  if (model.detailLine) pushLine(model.detailLine, color.textSecondary, fontSize.xs);
  if (model.expropriatedCount > 0) {
    pushLine(
      `🏠 ×${String(model.expropriatedCount)}  👥 ${String(model.expropriatedPopulation)}`,
      color.dangerLight,
      fontSize.xs,
    );
  }
  if (model.shortfallText) pushLine(model.shortfallText, color.dangerLight, fontSize.caption);
  if (model.errorText) pushLine(model.errorText, color.dangerLight, fontSize.xs);

  const width = Math.max(model.showVideoTopUp ? 168 : 136, maxTextW + 24);
  if (model.showVideoTopUp) {
    const topUpBtn = createActionButton({
      label: '▶ 看视频补钱',
      variant: 'gold',
      width: width - 24,
      height: size.minTouch,
      fontSize: fontSize.caption,
      onPress: onPressVideoTopUp,
    });
    topUpBtn.label = 'build-price-video-topup';
    topUpBtn.position.set(12, cursorY + 2);
    stopPointerDown(topUpBtn);
    content.addChild(topUpBtn);
    cursorY += size.minTouch + 8;
  }

  const height = cursorY + 4;
  view.addChild(
    new Graphics()
      .roundRect(0, 2, width, height, radius.m)
      .fill({ color: color.scrim, alpha: 0.3 })
      .roundRect(0, 0, width, height, radius.m)
      .fill({ color: color.navyDark, alpha: 0.95 })
      .stroke({ color: model.canConfirm ? color.gold : color.danger, width: 1.8 }),
    content,
  );
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, width, height);
  stopPointerDown(view);
  return { view, width, height };
}

/** 先放在指着的点上方；会挡住路口图标时，挪到最低的那个图标下面。 */
export function computePriceBubblePosition(
  size: Pick<PriceBubbleView, 'width' | 'height'>,
  { x: anchorX, y: anchorY, keepClear = [] }: PreviewAnchor,
  area: BubbleArea,
): Point2D {
  const maxX = Math.max(BUBBLE_EDGE_PAD, area.width - size.width - BUBBLE_EDGE_PAD);
  const x = Math.max(BUBBLE_EDGE_PAD, Math.min(maxX, Math.round(anchorX - size.width / 2)));
  const maxY = Math.max(area.top, area.bottom - size.height);
  const clampY = (y: number): number => Math.max(area.top, Math.min(maxY, Math.round(y)));

  const aboveY = anchorY - size.height - GAP_ABOVE;
  const preferredY = clampY(aboveY >= area.top ? aboveY : anchorY + GAP_BELOW);
  const covers = (y: number): boolean =>
    keepClear.some(
      (icon) =>
        icon.x > x - KEEP_CLEAR_RADIUS &&
        icon.x < x + size.width + KEEP_CLEAR_RADIUS &&
        icon.y > y - KEEP_CLEAR_RADIUS &&
        icon.y < y + size.height + KEEP_CLEAR_RADIUS,
    );
  if (!covers(preferredY)) return { x, y: preferredY };
  const lowestIconY = Math.max(...keepClear.map((icon) => icon.y));
  const belowIcons = clampY(Math.ceil(lowestIconY) + KEEP_CLEAR_RADIUS);
  return { x, y: covers(belowIcons) ? preferredY : belowIcons };
}
