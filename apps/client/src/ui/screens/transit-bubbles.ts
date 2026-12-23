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
import { createLineNumberChip, drawBrokenLinkBadge, drawLineColorDot } from './transport-icons';
import { drawPeopleIcon } from './zone-icons';

const { color, fontSize, size, space } = tokens;

const STOP_BUBBLE_WIDTH = 236;
const CHIP_WIDTH = 42;
const CHIP_HEIGHT = 28;
const CHIPS_PER_ROW = 4;
const CHIP_ROW_STEP = CHIP_HEIGHT + space.s;
const CARGO_BUBBLE_MIN_WIDTH = 150;
const CARGO_BUBBLE_HEIGHT = 72;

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

function mountLineInfo(content: Container, { line, name, dailyRiders }: StopLineInfo): void {
  const icons = new Graphics();
  drawLineColorDot(icons, space.m + 9, 22, transitLineColorOf(line));
  const title = createBubbleTitle(name);
  title.position.set(space.m + 26, 12);

  drawPeopleIcon(icons, space.m + 9, 50);
  const riders = createText(
    line.suspended ? '每天' : `每天 ${formatPopulation(dailyRiders)}`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  riders.label = 'transit-line-riders';
  riders.position.set(space.m + 26, 41);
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

/** 铁路线段、货运站和客运站的气泡：名字和每天的量；没连上时带断链图标。 */
function createCargoBubble(
  name: string,
  titleText: string,
  amountText: string,
  isLinked: boolean,
): BubbleContentResult {
  const content = new Container();
  content.label = name;
  const title = createBubbleTitle(titleText);
  title.position.set(space.l, space.m);
  const amount = createText(
    amountText,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  amount.position.set(space.l, 40);
  content.addChild(title, amount);

  let right = space.l + Math.ceil(Math.max(title.width, amount.width));
  if (!isLinked) {
    const badge = new Graphics();
    badge.label = 'broken-link-badge';
    drawBrokenLinkBadge(badge, 0, 0);
    badge.position.set(space.l + Math.ceil(amount.width) + space.l + 4, 50);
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
  return createCargoBubble(
    'rail-bubble-content',
    '铁路',
    `每天 ${formatPopulation(dailyTrains)} 趟`,
    true,
  );
}

/** 货运站写每天装卸的货，客运站写每天上下车的人。 */
export function createRailStationBubbleContent(params: {
  readonly name: string;
  readonly dailyAmount: number;
  readonly isLinked: boolean;
}): BubbleContentResult {
  return createCargoBubble(
    'rail-station-bubble-content',
    params.name,
    `每天 ${formatPopulation(params.dailyAmount)}`,
    params.isLinked,
  );
}
