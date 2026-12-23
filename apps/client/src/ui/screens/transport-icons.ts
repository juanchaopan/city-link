/** 铁路、公交、地铁和交通视图用到的图标，以及线路色块。 */

import { type Container, Graphics } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawFreightBoxIcon } from './service-icons';

const { color, fontSize } = tokens;

type GlyphDrawer = (g: Graphics, cx: number, cy: number, scale?: number) => void;

/** 正面的火车头，下面带两根铁轨。 */
export const drawTrainIcon: GlyphDrawer = (g, cx, cy, scale = 1) => {
  const s = scale;
  g.roundRect(cx - 9 * s, cy - 11 * s, 18 * s, 17 * s, 5 * s).fill(color.refreshBlue);
  g.roundRect(cx - 6 * s, cy - 8 * s, 12 * s, 7 * s, 2 * s).fill(color.skyMid);
  g.circle(cx - 4 * s, cy + 2 * s, 1.8 * s).fill(color.goldBright);
  g.circle(cx + 4 * s, cy + 2 * s, 1.8 * s).fill(color.goldBright);
  g.moveTo(cx - 8 * s, cy + 8 * s)
    .lineTo(cx - 12 * s, cy + 13 * s)
    .moveTo(cx + 8 * s, cy + 8 * s)
    .lineTo(cx + 12 * s, cy + 13 * s)
    .stroke({ color: color.roadAsphalt, width: 2 * s });
};

/** 侧面的公交车。 */
export const drawBusIcon: GlyphDrawer = (g, cx, cy, scale = 1) => {
  const s = scale;
  g.roundRect(cx - 10 * s, cy - 7 * s, 20 * s, 13 * s, 3 * s)
    .fill(color.warningAmber)
    .stroke({ color: color.brown, width: 1 * s });
  g.rect(cx - 7.5 * s, cy - 4.5 * s, 4 * s, 4.5 * s).fill(color.skyMid);
  g.rect(cx - 2 * s, cy - 4.5 * s, 4 * s, 4.5 * s).fill(color.skyMid);
  g.rect(cx + 3.5 * s, cy - 4.5 * s, 4 * s, 4.5 * s).fill(color.skyMid);
  g.circle(cx - 5.5 * s, cy + 6.5 * s, 2.4 * s).fill(color.navyDark);
  g.circle(cx + 5.5 * s, cy + 6.5 * s, 2.4 * s).fill(color.navyDark);
};

/** 侧面的货车。 */
export const drawTruckIcon: GlyphDrawer = (g, cx, cy, scale = 1) => {
  const s = scale;
  g.roundRect(cx - 10 * s, cy - 6 * s, 12 * s, 11 * s, 1.5 * s)
    .fill(color.zoneAgriculture)
    .stroke({ color: color.brown, width: 1 * s });
  g.poly([
    cx + 3 * s,
    cy - 2.5 * s,
    cx + 7 * s,
    cy - 2.5 * s,
    cx + 10 * s,
    cy + 1 * s,
    cx + 10 * s,
    cy + 5 * s,
    cx + 3 * s,
    cy + 5 * s,
  ]).fill(color.gold);
  g.circle(cx - 5.5 * s, cy + 6 * s, 2.4 * s).fill(color.navyDark);
  g.circle(cx + 6 * s, cy + 6 * s, 2.4 * s).fill(color.navyDark);
};

/** 货运站：一只货箱压在铁轨上。 */
export const drawFreightStationIcon: GlyphDrawer = (g, cx, cy, scale = 1) => {
  drawFreightBoxIcon(g, cx, cy - 2 * scale, 1.1 * scale);
  drawTrackBase(g, cx, cy, scale);
};

/** 客运站：站房带一个钟，下面是铁轨。 */
export const drawPassengerStationIcon: GlyphDrawer = (g, cx, cy, scale = 1) => {
  const s = scale;
  g.poly([cx - 11 * s, cy - 3 * s, cx, cy - 12 * s, cx + 11 * s, cy - 3 * s]).fill(color.danger);
  g.rect(cx - 9 * s, cy - 3 * s, 18 * s, 9 * s).fill(color.parchmentDark);
  g.circle(cx, cy - 5 * s, 2.6 * s)
    .fill(color.textPrimary)
    .stroke({ color: color.brown, width: 1 * s });
  g.rect(cx - 2 * s, cy, 4 * s, 6 * s).fill(color.brown);
  drawTrackBase(g, cx, cy, s);
};

function drawTrackBase(g: Graphics, cx: number, cy: number, s: number): void {
  for (let i = -2; i <= 2; i += 1) {
    g.rect(cx + i * 5 * s - 1 * s, cy + 7 * s, 2 * s, 5 * s).fill(color.brown);
  }
  g.moveTo(cx - 12 * s, cy + 8.5 * s)
    .lineTo(cx + 12 * s, cy + 8.5 * s)
    .stroke({ color: color.roadAsphalt, width: 1.8 * s });
}

/** 断链：没接上路或没接上邻居的铁路网，线路暂停时也用它。 */
export const drawBrokenLinkBadge: GlyphDrawer = (g, cx, cy, scale = 1) => {
  const s = scale;
  g.circle(cx, cy, 11 * s)
    .fill(color.danger)
    .stroke({ color: color.dangerBorder, width: 1.6 * s });
  g.roundRect(cx - 8 * s, cy - 3 * s, 6.4 * s, 6 * s, 3 * s)
    .roundRect(cx + 1.6 * s, cy - 3 * s, 6.4 * s, 6 * s, 3 * s)
    .stroke({ color: color.textPrimary, width: 1.7 * s });
  g.moveTo(cx - 1.4 * s, cy + 5 * s)
    .lineTo(cx + 1.4 * s, cy - 5 * s)
    .stroke({ color: color.textPrimary, width: 1.5 * s });
};

/** 线路的颜色圆点，用在工具名和气泡标题前面。 */
export function drawLineColorDot(g: Graphics, cx: number, cy: number, lineColor: number): void {
  g.circle(cx, cy, 8).fill(lineColor).stroke({ color: color.textPrimary, width: 2 });
}

/** 写着线路编号的色块；选中的一块带金边。 */
export function createLineNumberChip(params: {
  readonly number: number;
  readonly lineColor: number;
  readonly selected: boolean;
  readonly width: number;
  readonly height: number;
}): Container {
  const { width, height, selected } = params;
  const chip = new Graphics()
    .roundRect(0, 0, width, height, height / 2)
    .fill(params.lineColor)
    .stroke({ color: selected ? color.goldStroke : color.textPrimary, width: selected ? 3 : 1.5 });
  const text = createText(
    String(params.number),
    { fill: color.textPrimary, fontSize: fontSize.button, fontWeight: 'bold' },
    false,
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(width / 2, height / 2);
  const view = chip as Container;
  view.addChild(text);
  view.alpha = selected ? 1 : 0.7;
  return view;
}
