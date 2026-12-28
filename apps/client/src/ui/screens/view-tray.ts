/** 视图托盘（F0）：两行四列的数据视图入口，没到等级的带锁。 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { FREIGHT_VIEW_UNLOCK_LEVEL } from '../../game/build-catalog';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { drawLockIcon } from './build-icons';
import {
  drawCommuteClockCarIcon,
  drawFreightBoxIcon,
  drawMetroIcon,
  drawPillarHallIcon,
  drawTreeIcon,
  drawUtilitiesTriIcon,
} from './service-icons';
import type { ActiveServiceDataViewMode } from './service-views';
import { drawPeopleIcon, drawSatisfactionFaceGlyph } from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

const COLUMN_COUNT = 4;
const ITEM_HEIGHT = 56;

/** 点了一项以后打开哪个视图；没有做的视图只有名字。 */
type ViewTrayTarget =
  | { readonly kind: 'data-view'; readonly mode: ActiveServiceDataViewMode }
  | { readonly kind: 'population' }
  | { readonly kind: 'coming-soon' };

interface ViewTrayItemDef {
  readonly id: string;
  readonly label: string;
  readonly unlockLevel: number;
  readonly newTag?: string;
  readonly target: ViewTrayTarget;
  readonly drawIcon: (g: Graphics, cx: number, cy: number) => void;
}

const VIEW_TRAY_ITEMS: readonly ViewTrayItemDef[] = [
  {
    id: 'traffic',
    label: '交通',
    unlockLevel: 1,
    target: { kind: 'data-view', mode: 'traffic' },
    drawIcon: (g, cx, cy) => {
      drawCommuteClockCarIcon(g, cx, cy, 0.95, false);
    },
  },
  {
    id: 'services',
    label: '公共服务',
    unlockLevel: 2,
    target: { kind: 'data-view', mode: 'service' },
    drawIcon: (g, cx, cy) => {
      drawPillarHallIcon(g, cx, cy, 0.95);
    },
  },
  {
    id: 'utilities',
    label: '水电燃气',
    unlockLevel: 1,
    target: { kind: 'data-view', mode: 'utilities' },
    drawIcon: (g, cx, cy) => {
      drawUtilitiesTriIcon(g, cx, cy, 0.92);
    },
  },
  {
    id: 'population',
    label: '人口岗位',
    unlockLevel: 1,
    target: { kind: 'population' },
    drawIcon: (g, cx, cy) => {
      drawPeopleIcon(g, cx, cy);
    },
  },
  {
    id: 'satisfaction',
    label: '满意度',
    unlockLevel: 1,
    target: { kind: 'data-view', mode: 'satisfaction' },
    drawIcon: (g, cx, cy) => {
      drawSatisfactionFaceGlyph(g, cx, cy, 10, 'good');
    },
  },
  {
    id: 'environment',
    label: '环境',
    unlockLevel: 1,
    target: { kind: 'data-view', mode: 'environment' },
    drawIcon: (g, cx, cy) => {
      drawTreeIcon(g, cx, cy);
    },
  },
  {
    id: 'freight',
    label: '货运',
    unlockLevel: FREIGHT_VIEW_UNLOCK_LEVEL,
    newTag: 'view:freight',
    target: { kind: 'data-view', mode: 'freight' },
    drawIcon: (g, cx, cy) => {
      drawFreightBoxIcon(g, cx, cy, 0.95);
    },
  },
  {
    id: 'metro',
    label: '地铁',
    unlockLevel: 6,
    newTag: 'view:metro',
    target: { kind: 'data-view', mode: 'metro' },
    drawIcon: (g, cx, cy) => {
      drawMetroIcon(g, cx, cy, 0.95);
    },
  },
];

export interface ViewTrayCallbacks {
  readonly onOpenDataView: (mode: ActiveServiceDataViewMode) => void;
  readonly onOpenPopulationView: () => void;
  readonly onShowToast: (message: string) => void;
  readonly seenNewTags?: ReadonlySet<string>;
  readonly onMarkNewSeen?: (tag: string) => void;
}

function createCenteredText(
  text: string,
  fill: number,
  width: number,
  y: number,
): ReturnType<typeof createText> {
  const node = createText(text, { fill, fontSize: fontSize.xs, fontWeight: 'bold' }, false);
  node.anchor.set(0.5, 0.5);
  node.position.set(width / 2, y);
  return node;
}

function createViewNewPill(itemId: string): Container {
  const pill = new Container();
  pill.label = `view-tray-new-${itemId}`;
  const label = createText(
    '新',
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.max(22, Math.ceil(label.width) + 8);
  const h = 16;
  pill.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, h / 2)
      .fill(color.starGold)
      .stroke({ color: color.starGoldStroke, width: 1.2 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(w / 2, h / 2);
  pill.addChild(label);
  return pill;
}

function createItemButton(
  def: ViewTrayItemDef,
  isUnlocked: boolean,
  showNewBadge: boolean,
  width: number,
  onPress: () => void,
): ButtonContainer {
  const isActive = isUnlocked && def.target.kind !== 'coming-soon';
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, width, ITEM_HEIGHT, radius.s)
    .fill(isActive ? color.inputBg : color.cardLockedBg)
    .stroke({
      color: isActive ? color.parchmentBorder : color.cardLockedBorder,
      width: isActive ? 1.8 : 1.2,
    });
  if (isUnlocked) def.drawIcon(g, width / 2, 20);
  else drawLockIcon(g, width / 2, 15, 0.85);
  visual.addChild(
    g,
    createCenteredText(
      def.label,
      isActive ? color.ink : color.grayText,
      width,
      isUnlocked ? 40 : 34,
    ),
  );
  if (!isUnlocked) {
    visual.addChild(createCenteredText(`Lv${String(def.unlockLevel)}`, color.grayText, width, 48));
  } else if (showNewBadge) {
    const newPill = createViewNewPill(def.id);
    newPill.position.set(width - Math.ceil(newPill.width) + 2, -5);
    visual.addChild(newPill);
  }

  const button = new ButtonContainer(visual);
  button.label = `view-tray-${def.id}`;
  button.hitArea = new Rectangle(0, 0, width, Math.max(size.minTouch, ITEM_HEIGHT));
  stopPointerDown(button);
  button.onPress.connect(onPress);
  return button;
}

function openItem(def: ViewTrayItemDef, isUnlocked: boolean, callbacks: ViewTrayCallbacks): void {
  if (!isUnlocked) {
    callbacks.onShowToast(`Lv${String(def.unlockLevel)} 解锁`);
    return;
  }
  if (def.newTag) {
    callbacks.onMarkNewSeen?.(def.newTag);
  }
  const { target } = def;
  if (target.kind === 'data-view') callbacks.onOpenDataView(target.mode);
  else if (target.kind === 'population') callbacks.onOpenPopulationView();
  else callbacks.onShowToast(`${def.label}视图将于后续版本开放`);
}

/** 创建视图托盘的内容。 */
export function createViewTrayBody(
  width: number,
  cityLevel: number,
  callbacks: ViewTrayCallbacks,
): Container {
  const content = new Container();
  content.label = 'view-tray-body';
  const itemWidth = Math.floor((width - space.m * 2 - space.s * (COLUMN_COUNT - 1)) / COLUMN_COUNT);
  VIEW_TRAY_ITEMS.forEach((def, index) => {
    const isUnlocked = cityLevel >= def.unlockLevel;
    const showNewBadge = Boolean(
      isUnlocked && def.newTag && callbacks.seenNewTags && !callbacks.seenNewTags.has(def.newTag),
    );
    const button = createItemButton(def, isUnlocked, showNewBadge, itemWidth, () => {
      openItem(def, isUnlocked, callbacks);
    });
    const column = index % COLUMN_COUNT;
    const row = Math.floor(index / COLUMN_COUNT);
    button.position.set(
      space.m + column * (itemWidth + space.s),
      space.m + row * (ITEM_HEIGHT + space.s),
    );
    content.addChild(button);
  });
  return content;
}
