/**
 * E10 交通枢纽气泡组件（内河码头、国内机场、国际机场、国际港）。
 *
 * 严格对照 `.docs/design/ui-screens/E10.jpg` 与 `region-settlement-and-freight.md` 第 1.1 节：
 * - 顶部：枢纽图标 + 设施名（未连路时右上显示“未连路”小签）；
 * - 中部：每日进出货量两根小柱状图（出、进两根，柱顶整数数字，基线与“货/天”单位）；
 * - 底部：“过路”徽标 + `+¥N/天`（无过路费时清晰展示弱化态 `+¥0/天`）；
 * - 无任何操作按钮。
 */

import type { TransportHubKey } from '@city-link/sim';
import { Container, Graphics } from 'pixi.js';
import { formatDailyTollBadgeText, type HubBubbleInfo } from '../../game/trade-controller';
import { formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { BubbleContentResult } from './bubble-parts';
import { drawHubIcon } from './build-icons';
import { drawCrateIcon } from './zone-icons';

const { color, fontSize, radius, space } = tokens;

const BUBBLE_WIDTH = 228;
const BUBBLE_HEIGHT = 152;
const BAR_WIDTH = 28;
const BAR_MAX_HEIGHT = 44;
const BAR_MIN_HEIGHT = 6;
const BAR_BASE_Y = 100;

export interface HubBubbleOptions {
  readonly connected?: boolean;
}

function attachHubDisconnectedBadge(content: Container, rightX: number, y: number): void {
  const tag = new Container();
  tag.label = 'hub-disconnected-badge';
  const txt = createText(
    '未连路',
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(txt.width) + 12;
  const h = 20;
  tag.addChild(new Graphics().roundRect(0, 0, w, h, h / 2).fill(color.danger));
  txt.anchor.set(0.5, 0.5);
  txt.position.set(w / 2, h / 2);
  tag.addChild(txt);
  tag.position.set(rightX - w, y);
  content.addChild(tag);
}

function computeBarHeight(units: number, maxUnits: number): number {
  if (units <= 0 || maxUnits <= 0) return BAR_MIN_HEIGHT;
  return Math.max(BAR_MIN_HEIGHT, Math.round((units / maxUnits) * BAR_MAX_HEIGHT));
}

function drawBarColumn(
  g: Graphics,
  content: Container,
  params: {
    readonly x: number;
    readonly units: number;
    readonly height: number;
    readonly fillColor: number;
    readonly valueLabel: string;
    readonly axisLabel: string;
  },
): void {
  const topY = BAR_BASE_Y - params.height;
  g.roundRect(params.x, topY, BAR_WIDTH, params.height, 4).fill(params.fillColor);

  const numText = createText(
    formatPopulation(params.units),
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  numText.label = params.valueLabel;
  numText.anchor.set(0.5, 1);
  numText.position.set(params.x + BAR_WIDTH / 2, topY - 2);

  const axisText = createText(
    params.axisLabel,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  axisText.anchor.set(0.5, 0);
  axisText.position.set(params.x + BAR_WIDTH / 2, BAR_BASE_Y + 2);
  content.addChild(numText, axisText);
}

function buildHubTollRow(tollAmount: number): Container {
  const row = new Container();
  row.label = 'hub-bubble-toll-row';
  const hasToll = tollAmount > 0;
  const fullText = formatDailyTollBadgeText(tollAmount);
  const amountPart = fullText.startsWith('过路 ') ? fullText.slice(3) : fullText;

  const pillW = BUBBLE_WIDTH - space.m * 2;
  const pillH = 26;
  const bg = new Graphics()
    .roundRect(0, 0, pillW, pillH, radius.s)
    .fill(hasToll ? color.navyDark : color.parchmentDark)
    .stroke({
      color: hasToll ? color.gold : color.parchmentBorder,
      width: 1.5,
    });

  const tagText = createText(
    '过路',
    { fill: hasToll ? color.ink : color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const tagW = Math.ceil(tagText.width) + 12;
  bg.roundRect(4, 4, tagW, pillH - 8, 6).fill(hasToll ? color.goldBright : color.inputBg);
  tagText.anchor.set(0.5, 0.5);
  tagText.position.set(4 + tagW / 2, pillH / 2);

  const valText = createText(
    amountPart,
    {
      fill: hasToll ? color.goldBright : color.brownMuted,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
    },
    false,
  );
  valText.label = 'hub-bubble-toll-text';
  valText.anchor.set(0, 0.5);
  valText.position.set(4 + tagW + 8, pillH / 2);

  row.addChild(bg, tagText, valText);
  return row;
}

function drawHubCargoBars(g: Graphics, content: Container, info: HubBubbleInfo): void {
  const maxUnits = Math.max(info.outboundUnits, info.inboundUnits, 1);
  const outH = computeBarHeight(info.outboundUnits, maxUnits);
  const inH = computeBarHeight(info.inboundUnits, maxUnits);

  drawBarColumn(g, content, {
    x: 24,
    units: info.outboundUnits,
    height: outH,
    fillColor: color.barPeopleOrange,
    valueLabel: 'hub-bubble-outbound-value',
    axisLabel: '出',
  });
  drawBarColumn(g, content, {
    x: 68,
    units: info.inboundUnits,
    height: inH,
    fillColor: color.barJobsBlue,
    valueLabel: 'hub-bubble-inbound-value',
    axisLabel: '进',
  });

  // 柱状图基线
  g.moveTo(space.m, BAR_BASE_Y)
    .lineTo(BUBBLE_WIDTH - space.m, BAR_BASE_Y)
    .stroke({ color: color.parchmentBorder, width: 1.6 });

  // 右侧“货/天”单位
  drawCrateIcon(g, 140, BAR_BASE_Y - 12);
  const unitText = createText(
    '货/天',
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  unitText.label = 'hub-bubble-unit-text';
  unitText.anchor.set(0, 0.5);
  unitText.position.set(152, BAR_BASE_Y - 12);
  content.addChild(unitText);
}

/** 创建 E10 交通枢纽气泡内容（无任何操作按钮）。 */
export function createHubBubbleContent(
  info: HubBubbleInfo,
  options?: HubBubbleOptions,
): BubbleContentResult {
  const content = new Container();
  content.label = 'hub-bubble-content';

  const g = new Graphics();
  drawHubIcon(g, info.hubKey, 24, 22, 0.92);
  const title = createText(
    info.displayName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'hub-bubble-title';
  title.position.set(42, 12);

  content.addChild(g, title);
  drawHubCargoBars(g, content, info);

  const tollRow = buildHubTollRow(info.tollAmount);
  tollRow.position.set(space.m, 118);
  content.addChild(tollRow);

  if (options?.connected === false) {
    attachHubDisconnectedBadge(content, BUBBLE_WIDTH - space.m, 12);
  }

  return { content, width: BUBBLE_WIDTH, height: BUBBLE_HEIGHT };
}

/** 根据枢纽类型返回 E10 气泡展示图标键（测试辅助）。 */
export function resolveHubBubbleKind(hubKey: TransportHubKey): TransportHubKey {
  return hubKey;
}
