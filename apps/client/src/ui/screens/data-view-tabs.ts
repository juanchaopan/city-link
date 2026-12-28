/** 数据视图顶上的一排圆形分项按钮：公共服务五项（F2），交通三项（F1）。 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import {
  type FreightViewSubMode,
  getFreightViewSubModeUnlockLevel,
  type ServiceViewSubMode,
} from '../../game/build-catalog';
import type { TrafficSubMode } from '../../render/traffic-overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { drawAirplaneIcon, drawCargoShipIcon, drawLockIcon } from './build-icons';
import { drawRecycleIcon } from './service-icons';
import { drawBusIcon, drawTrainIcon, drawTruckIcon } from './transport-icons';
import { drawServiceIcon } from './zone-icons';

const { color, fontSize, space } = tokens;

export const TAB_DIAMETER = 44;
const TAB_GAP = 10;

type TabFace =
  | { readonly text: string }
  | {
      readonly draw: (g: Graphics, cx: number, cy: number, isUnlocked: boolean) => void;
    };

/** 一个分项。 */
export interface DataViewTabDef<Id extends string> {
  readonly id: Id;
  /** 节点名。 */
  readonly name: string;
  readonly unlockLevel: number;
  readonly face: TabFace;
}

/** 公共服务的五个分项，按图上的顺序。 */
export const SERVICE_TABS: readonly DataViewTabDef<ServiceViewSubMode>[] = [
  {
    id: 'police',
    name: 'service-tab-police',
    unlockLevel: 2,
    face: {
      draw: (g, cx, cy, isUnlocked) => {
        drawServiceIcon(g, 'police', cx, cy, isUnlocked);
      },
    },
  },
  {
    id: 'fire',
    name: 'service-tab-fire',
    unlockLevel: 3,
    face: {
      draw: (g, cx, cy, isUnlocked) => {
        drawServiceIcon(g, 'fire', cx, cy, isUnlocked);
      },
    },
  },
  {
    id: 'hospital',
    name: 'service-tab-hospital',
    unlockLevel: 4,
    face: {
      draw: (g, cx, cy, isUnlocked) => {
        drawServiceIcon(g, 'hospital', cx, cy, isUnlocked);
      },
    },
  },
  {
    id: 'school',
    name: 'service-tab-school',
    unlockLevel: 2,
    face: {
      draw: (g, cx, cy, isUnlocked) => {
        drawServiceIcon(g, 'elementary', cx, cy, isUnlocked);
      },
    },
  },
  {
    id: 'waste',
    name: 'service-tab-waste',
    unlockLevel: 2,
    face: {
      draw: (g, cx, cy) => {
        drawRecycleIcon(g, cx, cy, 1.15);
      },
    },
  },
];

/** 交通的三个分项：全部、公交客流、货运。 */
export const TRAFFIC_TABS: readonly DataViewTabDef<TrafficSubMode>[] = [
  { id: 'all', name: 'traffic-tab-all', unlockLevel: 1, face: { text: '全部' } },
  {
    id: 'transit',
    name: 'traffic-tab-transit',
    unlockLevel: 4,
    face: {
      draw: (g, cx, cy) => {
        drawBusIcon(g, cx, cy, 1.1);
      },
    },
  },
  {
    id: 'freight',
    name: 'traffic-tab-freight',
    unlockLevel: 1,
    face: {
      draw: (g, cx, cy) => {
        drawTruckIcon(g, cx, cy, 1.1);
      },
    },
  },
];

/** F7 货运视图的五个分项：全部、公路、铁路、水运、航空。 */
export const FREIGHT_TABS: readonly DataViewTabDef<FreightViewSubMode>[] = [
  {
    id: 'all',
    name: 'freight-tab-all',
    unlockLevel: getFreightViewSubModeUnlockLevel('all'),
    face: { text: '全部' },
  },
  {
    id: 'highway',
    name: 'freight-tab-highway',
    unlockLevel: getFreightViewSubModeUnlockLevel('highway'),
    face: {
      draw: (g, cx, cy) => {
        drawTruckIcon(g, cx, cy, 1.08);
      },
    },
  },
  {
    id: 'rail',
    name: 'freight-tab-rail',
    unlockLevel: getFreightViewSubModeUnlockLevel('rail'),
    face: {
      draw: (g, cx, cy) => {
        drawTrainIcon(g, cx, cy);
      },
    },
  },
  {
    id: 'waterway',
    name: 'freight-tab-waterway',
    unlockLevel: getFreightViewSubModeUnlockLevel('waterway'),
    face: {
      draw: (g, cx, cy) => {
        drawCargoShipIcon(g, cx, cy, 1.02);
      },
    },
  },
  {
    id: 'air',
    name: 'freight-tab-air',
    unlockLevel: getFreightViewSubModeUnlockLevel('air'),
    face: {
      draw: (g, cx, cy) => {
        drawAirplaneIcon(g, cx, cy, 1.02, false);
      },
    },
  },
];

function drawTabPlate(g: Graphics, isSelected: boolean, isUnlocked: boolean): void {
  const r = TAB_DIAMETER / 2;
  if (isSelected) {
    g.circle(r, r, r + 4).fill({ color: color.goldBright, alpha: 0.36 });
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.28 });
    g.circle(r, r, r).fill(color.gold).stroke({ color: color.goldBright, width: 2.5 });
    return;
  }
  g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.22 });
  g.circle(r, r, r)
    .fill(isUnlocked ? color.parchment : color.cardLockedBg)
    .stroke({ color: isUnlocked ? color.parchmentBorder : color.cardLockedBorder, width: 2 });
}

function createTabButton<Id extends string>(
  def: DataViewTabDef<Id>,
  isSelected: boolean,
  isUnlocked: boolean,
  onPress: () => void,
): ButtonContainer {
  const r = TAB_DIAMETER / 2;
  const visual = new Container();
  const g = new Graphics();
  drawTabPlate(g, isSelected, isUnlocked);
  visual.addChild(g);
  if ('text' in def.face) {
    const text = createText(
      def.face.text,
      { fill: color.brown, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    text.anchor.set(0.5, 0.5);
    text.position.set(r, r);
    visual.addChild(text);
  } else {
    def.face.draw(g, r, r, isUnlocked);
  }
  if (!isUnlocked) drawLockIcon(g, TAB_DIAMETER - 9, TAB_DIAMETER - 9, 0.72);

  const button = new ButtonContainer(visual);
  button.label = def.name;
  button.hitArea = new Rectangle(0, 0, TAB_DIAMETER, TAB_DIAMETER);
  stopPointerDown(button);
  button.onPress.connect(onPress);
  return button;
}

/** 创建一排居中的分项按钮；没到等级的点了只报解锁等级。 */
export function createDataViewTabRow<Id extends string>(params: {
  readonly tabs: readonly DataViewTabDef<Id>[];
  readonly selected: Id;
  readonly cityLevel: number;
  readonly screenWidth: number;
  readonly onSelect: (id: Id) => void;
  readonly onLocked: (unlockLevel: number) => void;
}): Container {
  const { tabs, cityLevel } = params;
  const row = new Container();
  const width = tabs.length * (TAB_DIAMETER + TAB_GAP) - TAB_GAP;
  const startX = Math.max(space.s, Math.round((params.screenWidth - width) / 2));
  tabs.forEach((def, index) => {
    const isUnlocked = cityLevel >= def.unlockLevel;
    const button = createTabButton(def, def.id === params.selected, isUnlocked, () => {
      if (isUnlocked) params.onSelect(def.id);
      else params.onLocked(def.unlockLevel);
    });
    button.position.set(startX + index * (TAB_DIAMETER + TAB_GAP), 0);
    row.addChild(button);
  });
  return row;
}
