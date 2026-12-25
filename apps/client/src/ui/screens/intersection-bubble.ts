/** 点路口的气泡（E8）：现在是红绿灯还是环岛，换成另一种要多少钱、拆什么，或者为什么放不下。 */

import type { IntersectionConversionPreview, IntersectionKind } from '@city-link/sim';
import { Container, Graphics } from 'pixi.js';
import { createActionButton } from '../components';
import { formatCardMoney, formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { type BubbleContentResult, createBubbleTitle, stopPointerDown } from './bubble-parts';
import { drawIntersectionGlyph } from './build-icons';
import { ROUNDABOUT_SITE_LABELS } from './roundabout-text';

const { color, fontSize, size, space } = tokens;

const BUBBLE_WIDTH = 216;
const TITLE_ROW_HEIGHT = 48;
const NOTE_ROW_HEIGHT = 22;

const KIND_LABELS: Readonly<Record<IntersectionKind, string>> = {
  signal: '红绿灯',
  roundabout: '环岛',
};

const NOTE_COLORS = { danger: color.danger, reason: color.brownMuted } as const;

/** 标题下面的一行：要拆的楼用红字，放不下的原因用棕字。 */
interface IntersectionBubbleNote {
  readonly text: string;
  readonly tone: keyof typeof NOTE_COLORS;
}

export interface IntersectionBubbleModel {
  readonly kind: IntersectionKind;
  readonly title: string;
  readonly note: IntersectionBubbleNote | null;
  readonly buttonLabel: string;
  readonly canPress: boolean;
}

function resolveNote({
  failure,
  expropriatedBuildingIds,
  expropriatedPopulation,
}: IntersectionConversionPreview): IntersectionBubbleNote | null {
  if (failure?.siteReason) {
    return { text: ROUNDABOUT_SITE_LABELS[failure.siteReason], tone: 'reason' };
  }
  const count = expropriatedBuildingIds.length;
  if (count === 0) return null;
  const people = formatPopulation(expropriatedPopulation);
  return { text: `拆 ${String(count)} 栋楼，搬走 ${people} 人`, tone: 'danger' };
}

export function formatIntersectionBubble(
  conversion: IntersectionConversionPreview,
): IntersectionBubbleModel {
  const { currentKind, nextKind, cost, failure } = conversion;
  return {
    kind: currentKind,
    title: KIND_LABELS[currentKind],
    note: resolveNote(conversion),
    buttonLabel: `换成 ${KIND_LABELS[nextKind]} · ${formatCardMoney(cost)}`,
    canPress: failure === undefined,
  };
}

function createNoteText({ text, tone }: IntersectionBubbleNote): Container {
  const note = createText(
    text,
    { fill: NOTE_COLORS[tone], fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  note.label = 'intersection-note-text';
  note.position.set(space.m, TITLE_ROW_HEIGHT - space.s);
  return note;
}

export function createIntersectionBubbleContent(
  conversion: IntersectionConversionPreview,
  onConvert: () => void,
): BubbleContentResult {
  const model = formatIntersectionBubble(conversion);
  const content = new Container();
  content.label = 'intersection-bubble-content';

  const icon = new Graphics();
  drawIntersectionGlyph(icon, 22, 24, model.kind);
  const title = createBubbleTitle(model.title);
  title.position.set(38, 14);
  content.addChild(icon, title);
  if (model.note) content.addChild(createNoteText(model.note));

  const buttonY = TITLE_ROW_HEIGHT + (model.note ? NOTE_ROW_HEIGHT : 0);
  const button = createActionButton({
    label: model.buttonLabel,
    variant: 'cyan',
    width: BUBBLE_WIDTH - space.m * 2,
    height: size.minTouch,
    fontSize: fontSize.caption,
    disabled: !model.canPress,
    onPress: onConvert,
  });
  button.label = 'intersection-toggle-button';
  button.position.set(space.m, buttonY);
  stopPointerDown(button);
  content.addChild(button);
  return { content, width: BUBBLE_WIDTH, height: buttonY + size.minTouch + space.m };
}
