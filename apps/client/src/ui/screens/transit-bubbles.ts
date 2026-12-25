/** 公交站、地铁站的气泡（E9），以及铁路线段、货运站和客运站的气泡（E12）。 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { TransportInspectResult } from '../../game/build-controller';
import { transitLineColorOf } from '../../render/transit-draw';
import { createActionButton } from '../components';
import { formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { type BubbleContentResult, createBubbleTitle, stopPointerDown } from './bubble-parts';
import { createHoldButton, type HoldButtonHandle } from './hold-button';
import { drawFreightBoxIcon } from './service-icons';
import {
  createLineNumberChip,
  drawBrokenLinkBadge,
  drawFreightStationIcon,
  drawLineColorDot,
  drawPassengerStationIcon,
  drawTrainIcon,
} from './transport-icons';
import { drawPeopleIcon } from './zone-icons';

const { color, fontSize, size, space } = tokens;

const STOP_BUBBLE_WIDTH = 236;
const CHIP_WIDTH = 42;
const CHIP_HEIGHT = 28;
const CHIPS_PER_ROW = 4;
const CHIP_ROW_STEP = CHIP_HEIGHT + space.s;
const CARGO_BUBBLE_MIN_WIDTH = 150;
const CARGO_BUBBLE_HEIGHT = 72;
/** 气泡左边一列图标的中心，和图标右边文字的起点。 */
const ICON_CENTER_X = space.m + 9;
const ICON_TEXT_X = space.m + 26;

export type TransitStopInspectInfo = Extract<TransportInspectResult, { kind: 'transit_stop' }>;
type StopLineInfo = TransitStopInspectInfo['lines'][number];

export interface TransitStopBubbleCallbacks {
  readonly onSelectLine: (lineId: number) => void;
  readonly onEditLine: (lineId: number) => void;
  readonly onDemolishLine: (lineId: number) => void;
}

export interface TransitStopBubbleHandle extends BubbleContentResult {
  readonly holdButton: HoldButtonHandle;
}

function createChipButton(info: StopLineInfo, selected: boolean, onPress: () => void): Container {
  const chip = createLineNumberChip({
    number: info.line.number,
    lineColor: transitLineColorOf(info.line),
    selected,
    width: CHIP_WIDTH,
    height: CHIP_HEIGHT,
  });
  const button = new ButtonContainer(chip);
  button.label = `transit-line-chip-${String(info.line.id)}`;
  const padY = (size.minTouch - CHIP_HEIGHT) / 2;
  button.hitArea = new Rectangle(-1, -padY, CHIP_WIDTH + 2, size.minTouch);
  stopPointerDown(button);
  button.onPress.connect(onPress);
  return button;
}

/** 几条线合用一站时，最上面排开各条线的色块；返回占的高度。 */
function mountLineChips(
  content: Container,
  lines: readonly StopLineInfo[],
  selected: StopLineInfo,
  onSelectLine: (lineId: number) => void,
): number {
  if (lines.length < 2) return 0;
  lines.forEach((info, index) => {
    const chip = createChipButton(info, info === selected, () => {
      onSelectLine(info.line.id);
    });
    const column = index % CHIPS_PER_ROW;
    const row = Math.floor(index / CHIPS_PER_ROW);
    chip.position.set(space.m + column * (CHIP_WIDTH + space.s), space.m + row * CHIP_ROW_STEP);
    content.addChild(chip);
  });
  return Math.ceil(lines.length / CHIPS_PER_ROW) * CHIP_ROW_STEP;
}

/** “每天多少”这一行的文字。 */
function createAmountText(text: string): ReturnType<typeof createText> {
  return createText(
    text,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
}

function mountLineInfo(content: Container, { line, name, dailyRiders }: StopLineInfo): void {
  const icons = new Graphics();
  drawLineColorDot(icons, ICON_CENTER_X, 22, transitLineColorOf(line));
  const title = createBubbleTitle(name);
  title.position.set(ICON_TEXT_X, 12);

  drawPeopleIcon(icons, ICON_CENTER_X, 50);
  const riders = createAmountText(
    line.suspended ? '每天' : `每天 ${formatPopulation(dailyRiders)}`,
  );
  riders.label = 'transit-line-riders';
  riders.position.set(ICON_TEXT_X, 41);
  content.addChild(icons, title, riders);
  if (!line.suspended) return;
  const badge = new Graphics();
  badge.label = 'transit-line-suspended-badge';
  drawBrokenLinkBadge(badge, 0, 0, 0.9);
  badge.position.set(riders.x + Math.ceil(riders.width) + space.l, 50);
  content.addChild(badge);
}

/**
 * 创建站的气泡：线路名、每天坐这条线的人、“改线路”和“按住 拆线”。
 *
 * 还在施工的线不能改也不能拆，两个按钮变灰。
 */
export function createTransitStopBubbleContent(
  info: TransitStopInspectInfo,
  callbacks: TransitStopBubbleCallbacks,
  options: { readonly selectedLineId?: number; readonly initialHoldProgress?: number } = {},
): TransitStopBubbleHandle | null {
  const [firstLine] = info.lines;
  if (!firstLine) return null;
  const selected = info.lines.find(({ line }) => line.id === options.selectedLineId) ?? firstLine;
  const { id, status } = selected.line;
  const content = new Container();
  content.label = 'transit-stop-bubble-content';
  const chipsHeight = mountLineChips(content, info.lines, selected, callbacks.onSelectLine);

  const lineInfo = new Container();
  lineInfo.y = chipsHeight;
  mountLineInfo(lineInfo, selected);

  const buttonWidth = Math.floor((STOP_BUBBLE_WIDTH - space.m * 3) / 2);
  const buttonY = chipsHeight + 72;
  const isBusy = status !== 'active';
  const editButton = createActionButton({
    label: '改线路',
    variant: 'cyan',
    width: buttonWidth,
    height: size.minTouch,
    fontSize: fontSize.caption,
    disabled: isBusy,
    onPress: () => {
      callbacks.onEditLine(id);
    },
  });
  editButton.label = 'transit-line-edit-button';
  editButton.position.set(space.m, buttonY);
  stopPointerDown(editButton);
  const holdButton = createHoldButton({
    name: 'transit-line-demolish-hold-button',
    text: '按住 拆线',
    width: buttonWidth,
    disabled: isBusy,
    initialProgress: options.initialHoldProgress,
    onConfirmed: () => {
      callbacks.onDemolishLine(id);
    },
  });
  holdButton.view.position.set(space.m * 2 + buttonWidth, buttonY);
  content.addChild(lineInfo, editButton, holdButton.view);
  return {
    content,
    width: STOP_BUBBLE_WIDTH,
    height: buttonY + size.minTouch + space.m,
    holdButton,
  };
}

interface CargoBubbleParams {
  /** 节点名。 */
  readonly name: string;
  readonly title: string;
  readonly amount: string;
  /** 没连上时在每天的量后面带断链图标。 */
  readonly isLinked: boolean;
  readonly drawIcons: (g: Graphics, x: number, titleY: number, amountY: number) => void;
}

/** 铁路线段、货运站和客运站的气泡：两行都是图标加文字，上面是名字，下面是每天的量。 */
function createCargoBubble(params: CargoBubbleParams): BubbleContentResult {
  const content = new Container();
  content.label = params.name;
  const icons = new Graphics();
  params.drawIcons(icons, ICON_CENTER_X, 22, 50);
  const title = createBubbleTitle(params.title);
  title.position.set(ICON_TEXT_X, 12);
  const amount = createAmountText(params.amount);
  amount.position.set(ICON_TEXT_X, 41);
  content.addChild(icons, title, amount);

  let right = ICON_TEXT_X + Math.ceil(Math.max(title.width, amount.width));
  if (!params.isLinked) {
    const badge = new Graphics();
    badge.label = 'broken-link-badge';
    drawBrokenLinkBadge(badge, 0, 0);
    badge.position.set(ICON_TEXT_X + Math.ceil(amount.width) + space.l + 4, 50);
    content.addChild(badge);
    right = Math.max(right, badge.x + 12);
  }
  return {
    content,
    width: Math.max(CARGO_BUBBLE_MIN_WIDTH, right + space.l),
    height: CARGO_BUBBLE_HEIGHT,
  };
}

/** 铁路线段：每天经过的列车。 */
export function createRailBubbleContent(dailyTrains: number): BubbleContentResult {
  return createCargoBubble({
    name: 'rail-bubble-content',
    title: '铁路',
    amount: `每天 ${formatPopulation(dailyTrains)} 趟`,
    isLinked: true,
    drawIcons: (g, x, titleY, amountY) => {
      drawTrainIcon(g, x, titleY, 0.75);
      drawTrainIcon(g, x, amountY, 0.55);
    },
  });
}

/** 货运站写每天装卸的货，客运站写每天上下车的人。 */
export function createRailStationBubbleContent(params: {
  readonly title: string;
  readonly isFreight: boolean;
  readonly dailyAmount: number;
  readonly isLinked: boolean;
}): BubbleContentResult {
  const drawStation = params.isFreight ? drawFreightStationIcon : drawPassengerStationIcon;
  const drawLoad = params.isFreight ? drawFreightBoxIcon : drawPeopleIcon;
  return createCargoBubble({
    name: 'rail-station-bubble-content',
    title: params.title,
    amount: `每天 ${formatPopulation(params.dailyAmount)}`,
    isLinked: params.isLinked,
    drawIcons: (g, x, titleY, amountY) => {
      drawStation(g, x, titleY, 0.75);
      drawLoad(g, x, amountY);
    },
  });
}
