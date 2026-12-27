import {
  BUILDING_SERVICE_FLAG,
  type BrushZoneType,
  type EmptyZoneTileDiagnosis,
  type EmptyZoneTileReason,
  type MissingChannelKind,
} from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ReadonlyBuildingRenderItem } from '../../game/city-sim-bridge';
import type { BuildingTradeDestinationInfo } from '../../game/trade-controller';
import { formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { BubbleContentResult } from './build-bubbles';
import {
  createTrafficRouteButton,
  drawBriefcaseIcon,
  drawCrateIcon,
  drawEducationFourColorBar,
  drawEmptyZoneReasonGlyph,
  drawMissingChannelBadge,
  drawPeopleIcon,
  drawPollutionIcon,
  drawSatisfactionFaceGlyph,
  drawServiceIcon,
  drawStarRow,
  drawUtilityIcon,
  drawZoneTypeIcon,
  type ServiceIconKind,
  simSatisfactionTierToUi,
  ZONE_COLOR_MAP,
} from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

const SERVICE_ORDER: readonly { readonly kind: ServiceIconKind; readonly bit: number }[] = [
  { kind: 'police', bit: BUILDING_SERVICE_FLAG.POLICE },
  { kind: 'fire', bit: BUILDING_SERVICE_FLAG.FIRE },
  { kind: 'hospital', bit: BUILDING_SERVICE_FLAG.HOSPITAL },
  { kind: 'elementary', bit: BUILDING_SERVICE_FLAG.ELEMENTARY },
  { kind: 'middle', bit: BUILDING_SERVICE_FLAG.MIDDLE },
];

const EMPTY_ZONE_TITLES: Readonly<Record<BrushZoneType, string>> = {
  residential: '住宅用地',
  commercial: '商业用地',
  industrial: '工业用地',
  agricultural: '农业用地',
};

export interface ResidentialBubbleCallbacks {
  readonly onTrafficInspect?: (buildingId: number) => void;
}

export interface WorkplaceBubbleCallbacks {
  readonly tradeInfo?: BuildingTradeDestinationInfo;
  readonly onTrafficInspect?: (buildingId: number) => void;
  readonly onOpenChannelTool?: (channel: Exclude<MissingChannelKind, null>) => void;
}

function resolveBrushZoneFromZoneType(zone: EmptyZoneTileDiagnosis['zone']): BrushZoneType {
  if (zone === 'commercial' || zone === 'industrial' || zone === 'agricultural') return zone;
  return 'residential';
}

function createMissingChannelButton(
  channel: Exclude<MissingChannelKind, null>,
  onPress?: (channel: Exclude<MissingChannelKind, null>) => void,
): ButtonContainer {
  const dim = size.minTouch;
  const visual = new Container();
  const g = new Graphics();
  drawMissingChannelBadge(g, dim / 2, dim / 2, 15, channel);
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = 'building-missing-channel-button';
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  btn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  if (onPress) {
    btn.onPress.connect(() => {
      onPress(channel);
    });
  }
  return btn;
}

function drawResidentialServiceUtilityRow(
  g: Graphics,
  building: ReadonlyBuildingRenderItem,
  width: number,
): void {
  const row3Y = 76;
  const flags = building.serviceFlags ?? 0;
  const hasGas = building.hasGas ?? (flags & BUILDING_SERVICE_FLAG.GAS) !== 0;
  SERVICE_ORDER.forEach((svc, idx) => {
    const lit = (flags & svc.bit) !== 0;
    drawServiceIcon(g, svc.kind, 22 + idx * 24, row3Y, lit);
  });
  g.moveTo(140, row3Y - 9)
    .lineTo(140, row3Y + 9)
    .stroke({ color: color.parchmentBorder, width: 1.4 });
  drawUtilityIcon(g, { kind: 'water', cx: 158, cy: row3Y, lit: building.hasWater });
  drawUtilityIcon(g, { kind: 'power', cx: 184, cy: row3Y, lit: building.hasPower });
  drawUtilityIcon(g, { kind: 'gas', cx: 210, cy: row3Y, lit: hasGas });
  drawEducationFourColorBar(
    g,
    { x: space.m, y: 96, width: width - space.m * 2, height: 15 },
    building.residentsByEdu,
  );
}

/** 创建 E1 点住宅气泡内容（品种名、收入星、满意度表情、人数、五服务与水电燃气、学历四色条、车+路线按钮）。 */
export function createResidentialBubbleContent(
  building: ReadonlyBuildingRenderItem,
  callbacks?: ResidentialBubbleCallbacks,
): BubbleContentResult {
  const width = 256;
  const height = 172;
  const content = new Container();
  content.label = 'residential-bubble-content';

  const g = new Graphics();
  drawZoneTypeIcon(g, 'residential', 22, 24, 0.95);
  const title = createText(
    building.variantName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'building-bubble-title';
  title.position.set(36, 14);
  const starStartX = Math.min(width - 82, 36 + Math.ceil(title.width) + 6);
  drawStarRow(g, {
    x: starStartX,
    y: 24,
    totalStars: building.visualStars,
    solidStars: building.visualStars,
    outerR: 6,
  });
  drawSatisfactionFaceGlyph(
    g,
    width - 24,
    24,
    10,
    simSatisfactionTierToUi(building.satisfactionTier),
  );

  drawPeopleIcon(g, 22, 52, 0.92);
  const popText = createText(
    formatPopulation(building.totalResidents),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  popText.label = 'residential-bubble-residents';
  popText.position.set(36, 44);

  drawResidentialServiceUtilityRow(g, building, width);
  content.addChild(g, title, popText);

  const trafficBtn = createTrafficRouteButton('building-inspect-traffic-button', () => {
    callbacks?.onTrafficInspect?.(building.id);
  });
  trafficBtn.position.set(width - space.m - size.minTouch, height - space.m - size.minTouch);
  content.addChild(trafficBtn);

  return { content, width, height };
}

function populateWorkplaceDetails(
  g: Graphics,
  content: Container,
  building: ReadonlyBuildingRenderItem,
  destinationText: string,
): void {
  drawBriefcaseIcon(g, 22, 56, true, 0.92);
  const jobsText = createText(
    `${formatPopulation(building.filledJobs)} / ${formatPopulation(building.totalJobs)}`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  jobsText.label = 'workplace-bubble-jobs';
  jobsText.position.set(36, 48);

  if (building.type === 'industrial' && building.pollutionTier !== 'none') {
    const dotX = 36 + Math.ceil(jobsText.width) + 8;
    g.circle(dotX, 56, 1.8).fill(color.brownMuted);
    drawPollutionIcon(g, dotX + 14, 56, building.pollutionTier);
  }

  const sellText = createText(
    destinationText,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  sellText.label = 'workplace-bubble-sell';
  sellText.position.set(space.m + 2, 78);
  content.addChild(jobsText, sellText);
}

function resolveWorkplaceTradeDisplay(
  building: ReadonlyBuildingRenderItem,
  trade: BuildingTradeDestinationInfo | undefined,
): {
  readonly totalStars: number;
  readonly solidStars: number;
  readonly missingChannel: MissingChannelKind;
  readonly destinationText: string;
} {
  const totalStars = trade ? trade.stars : building.stars;
  const solidStars = trade ? trade.solidStars : building.solidStars;
  const rawMissing = trade ? trade.missingChannel : building.missingChannel;
  return {
    totalStars,
    solidStars,
    missingChannel: totalStars > solidStars ? rawMissing : null,
    destinationText: trade?.destinationText ?? (building.sellDestinationText || '只卖本市'),
  };
}

/** 创建 E2 点工业/办公/商场气泡内容（品种名、实心/空心星、缺通道灰色虚线圈、岗位、工业污染、销往说明、车+路线按钮）。 */
export function createWorkplaceBubbleContent(
  building: ReadonlyBuildingRenderItem,
  callbacks?: WorkplaceBubbleCallbacks,
): BubbleContentResult {
  const width = 240;
  const height = 158;
  const content = new Container();
  content.label = 'workplace-bubble-content';

  const g = new Graphics();
  const zoneKind: BrushZoneType = building.type === 'commercial' ? 'commercial' : 'industrial';
  drawZoneTypeIcon(g, zoneKind, 22, 24, 0.92);

  const title = createText(
    building.variantName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'building-bubble-title';
  title.position.set(36, 14);

  const { totalStars, solidStars, missingChannel, destinationText } = resolveWorkplaceTradeDisplay(
    building,
    callbacks?.tradeInfo,
  );
  const maxStarsRight = missingChannel ? width - 52 : width - 14;
  const starStartX = Math.min(maxStarsRight - totalStars * 14, 36 + Math.ceil(title.width) + 6);
  drawStarRow(g, {
    x: Math.max(36 + Math.ceil(title.width) + 4, starStartX),
    y: 24,
    totalStars,
    solidStars,
    outerR: 6,
  });

  content.addChild(g, title);
  populateWorkplaceDetails(g, content, building, destinationText);

  if (missingChannel) {
    const channelBtn = createMissingChannelButton(missingChannel, callbacks?.onOpenChannelTool);
    channelBtn.position.set(width - size.minTouch - 6, 4);
    content.addChild(channelBtn);
  }

  const trafficBtn = createTrafficRouteButton('building-inspect-traffic-button', () => {
    callbacks?.onTrafficInspect?.(building.id);
  });
  trafficBtn.position.set(width - space.m - size.minTouch, height - space.m - size.minTouch);
  content.addChild(trafficBtn);

  return { content, width, height };
}

/** 创建 E6 点农田气泡内容（作物图标、品种名与星级、每日产量；无按钮）。 */
export function createFarmBubbleContent(building: ReadonlyBuildingRenderItem): BubbleContentResult {
  const width = 188;
  const height = 76;
  const content = new Container();
  content.label = 'farm-bubble-content';

  const g = new Graphics();
  drawZoneTypeIcon(g, 'agricultural', 22, 24, 0.92);

  const title = createText(
    building.variantName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'building-bubble-title';
  title.position.set(36, 14);
  drawStarRow(g, {
    x: 36 + Math.ceil(title.width) + 6,
    y: 24,
    totalStars: building.stars,
    solidStars: building.stars,
    outerR: 6,
  });

  drawCrateIcon(g, 22, 52);
  const outputText = createText(
    `每天 ${formatPopulation(building.dailyOutput)}`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  outputText.label = 'farm-bubble-output';
  outputText.position.set(36, 44);

  content.addChild(g, title, outputText);
  return { content, width, height };
}

function drawZoneGridMiniIcon(g: Graphics, cx: number, cy: number, accent: number): void {
  const cell = 4;
  const gap = 1.5;
  const startX = cx - (cell * 3 + gap * 2) / 2;
  const startY = cy - (cell * 3 + gap * 2) / 2;
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      g.rect(startX + col * (cell + gap), startY + row * (cell + gap), cell, cell).fill(accent);
    }
  }
}

/** 创建 E12 空分区格气泡内容（分区标题 + 横向方框缺失原因图标排，不缺时仅画小工地图标）。 */
export function createEmptyZoneBubbleContent(
  diagnosis: EmptyZoneTileDiagnosis,
): BubbleContentResult {
  const zone = resolveBrushZoneFromZoneType(diagnosis.zone);
  const reasons: readonly EmptyZoneTileReason[] = diagnosis.ready
    ? ['ready']
    : diagnosis.reasons.length > 0
      ? diagnosis.reasons
      : ['ready'];

  const boxDim = 36;
  const boxGap = 8;
  const rowW = reasons.length * boxDim + Math.max(0, reasons.length - 1) * boxGap;
  const width = Math.max(188, space.m * 2 + rowW);
  const height = 94;

  const content = new Container();
  content.label = 'empty-zone-bubble-content';

  const g = new Graphics();
  drawZoneGridMiniIcon(g, 22, 24, ZONE_COLOR_MAP[zone]);

  const title = createText(
    EMPTY_ZONE_TITLES[zone],
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'empty-zone-bubble-title';
  title.position.set(36, 14);

  const boxY = 44;
  reasons.forEach((reason, idx) => {
    const bx = space.m + idx * (boxDim + boxGap);
    g.roundRect(bx, boxY, boxDim, boxDim, radius.s)
      .fill(color.inputBg)
      .stroke({ color: color.parchmentBorder, width: 1.5 });
    drawEmptyZoneReasonGlyph(g, bx + boxDim / 2, boxY + boxDim / 2, reason);
  });

  content.addChild(g, title);
  return { content, width, height };
}
