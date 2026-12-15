import type { PolicyTier } from '@city-link/protocol';
import type { PublicServiceBudgetGroup, PublicServiceKey, RewardModifier } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type {
  ParkInspectDetail,
  PublicServiceInspectDetail,
  RewardBuildingInspectDetail,
  UtilityPlantInspectDetail,
  WasteSiteInspectDetail,
} from '../../game/city-sim-bridge';
import { formatCardMoney, formatPopulation, MINUS_SIGN } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { BubbleContentResult } from './build-bubbles';
import {
  drawMiniPlantIcon,
  drawMoneyBagIcon,
  drawRecycleIcon,
  drawRewardTrophyIcon,
  drawTreeIcon,
} from './service-icons';
import {
  drawPeopleIcon,
  drawServiceIcon,
  drawUtilityIcon,
  type ServiceIconKind,
} from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

const ROMAN_LEVELS = ['I', 'II', 'III'] as const;

const PUBLIC_SERVICE_ICON_MAP: Readonly<Record<PublicServiceKey, ServiceIconKind>> = {
  policeStation: 'police',
  fireStation: 'fire',
  hospital: 'hospital',
  elementarySchool: 'elementary',
  middleSchool: 'middle',
};

const BUDGET_TIERS: readonly {
  readonly id: PolicyTier;
  readonly label: string;
  readonly bgColor: number;
  readonly activeTextColor: number;
}[] = [
  { id: 'low', label: '低', bgColor: color.budgetLowBg, activeTextColor: color.navyDark },
  {
    id: 'normal',
    label: '正常',
    bgColor: color.budgetNormalBg,
    activeTextColor: color.textPrimary,
  },
  { id: 'high', label: '高', bgColor: color.budgetHighBg, activeTextColor: color.brown },
];

const REWARD_MODIFIER_LABELS: Readonly<Record<string, string>> = {
  split_tax: '解锁四类分税',
  industrial_pollution: '工业污染大幅降低',
  middle_edu_cap_bps: '提升中学学历上限与升学率',
  intersection_capacity: '路口通行容量 +15%',
  citywide_satisfaction: '全城住户满意度提升',
  citywide_env: '全城环境显著提升',
  citywide_noise: '全城噪音 −30%',
  satisfaction_star_1_2: '1★–2★ 住户满意度提升',
  freight_route_cost: '跨城货运运费 −25%',
  ind_star3_no_middle_edu: '3★ 工业放宽中学学历门槛',
  agri_star3: '解锁 3★ 农业与产量 +35%',
  university_edu: '解锁大学学历升学',
  short_tourist_attraction: '吸引周边游客来访',
  long_tourist_attraction: '吸引远程游客来访',
  new_resident_high_edu_bps: '提高新迁入居民高学历比例',
  satisfaction_edu_middle_uni: '中学与大学住户满意度提升',
  hospitality_demand: '住宿与文娱需求翻倍',
  hightech_growth_weight: '高科技工业落户权重翻倍',
  office_edu_requirement: '办公高学历门槛放宽 20%',
  env_income_threshold_relax: '住宅环境收入门槛放宽',
  shopper_inflow: '吸引周边购物客流',
  short_tourist_per_neighbor: '按邻居数吸引短途游客',
  com_office_demand: '商业与办公需求 +20%',
  city_regular_maintenance: '全城常规维护费 −20%',
};

const TOURIST_MODIFIER_TARGETS = new Set([
  'short_tourist_attraction',
  'long_tourist_attraction',
  'short_tourist_per_neighbor',
]);

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function attachDisconnectedTag(content: Container, rightX: number, y: number): void {
  const tag = new Container();
  tag.label = 'facility-disconnected-badge';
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

function createBudgetTierStrip(params: {
  readonly budgetGroup: PublicServiceBudgetGroup;
  readonly selected: PolicyTier;
  readonly width: number;
  readonly onChangeBudget: (group: PublicServiceBudgetGroup, tier: PolicyTier) => void;
}): Container {
  const strip = new Container();
  strip.label = 'service-budget-strip';
  const h = 34;
  const segW = Math.floor(params.width / BUDGET_TIERS.length);
  const totalW = segW * BUDGET_TIERS.length;

  strip.addChild(
    new Graphics()
      .roundRect(0, 0, totalW, h, radius.s)
      .fill(color.inputBg)
      .stroke({ color: color.brown, width: 1.8 }),
  );

  BUDGET_TIERS.forEach((opt, idx) => {
    const active = opt.id === params.selected;
    const visual = new Container();
    const g = new Graphics();
    const pad = active ? 2 : 3;
    g.roundRect(pad, pad, segW - pad * 2, h - pad * 2, radius.s - 2)
      .fill({ color: opt.bgColor, alpha: active ? 1 : 0.42 })
      .stroke({
        color: active ? color.goldDark : color.parchmentBorder,
        width: active ? 1.8 : 0.8,
      });
    visual.addChild(g);

    const txt = createText(
      opt.label,
      {
        fill: active ? opt.activeTextColor : color.brownMuted,
        fontSize: fontSize.body,
        fontWeight: 'bold',
      },
      false,
    );
    txt.anchor.set(0.5, 0.5);
    txt.position.set(segW / 2, h / 2);
    visual.addChild(txt);

    const btn = new ButtonContainer(visual);
    btn.label = `service-budget-tier-${opt.id}`;
    btn.position.set(idx * segW, 0);
    btn.hitArea = new Rectangle(0, -5, segW, size.minTouch);
    stopDown(btn);
    btn.onPress.connect(() => {
      params.onChangeBudget(params.budgetGroup, opt.id);
    });
    strip.addChild(btn);
  });

  return strip;
}

/** 创建 E4 公共服务建筑气泡：名称、覆盖人数、每天维护费与全城同类三档预算拨钮。 */
export function createPublicServiceBubbleContent(
  detail: PublicServiceInspectDetail,
  onChangeBudget: (group: PublicServiceBudgetGroup, tier: PolicyTier) => void,
): BubbleContentResult {
  const width = 248;
  const height = 114;
  const content = new Container();
  content.label = 'public-service-bubble-content';

  const g = new Graphics();
  drawServiceIcon(g, PUBLIC_SERVICE_ICON_MAP[detail.serviceKey], 22, 22, true);
  const title = createText(
    detail.name,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'facility-bubble-title';
  title.position.set(38, 12);

  drawPeopleIcon(g, 22, 49, 0.9);
  const statsText = createText(
    `${formatPopulation(detail.coveredPopulation)} · 每天 ${MINUS_SIGN}${formatCardMoney(detail.dailyMaintenance)}`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  statsText.label = 'public-service-bubble-stats';
  statsText.position.set(36, 41);

  drawMoneyBagIcon(g, 22, 85, 1.0);
  content.addChild(g, title, statsText);
  if (!detail.connected) attachDisconnectedTag(content, width - space.m, 12);

  const strip = createBudgetTierStrip({
    budgetGroup: detail.budgetGroup,
    selected: detail.budgetTier,
    width: width - 42 - space.m,
    onChangeBudget,
  });
  strip.position.set(42, 68);
  content.addChild(strip);

  return { content, width, height };
}

function stripTrailingRoman(name: string): string {
  return name.replace(/\s+(?:I|II|III)$/, '');
}

/** 创建 E7 水厂/电厂/燃气厂气泡：种类、罗马数字级数、容量进度条与数字、每天维护费。 */
export function createUtilityPlantBubbleContent(
  detail: UtilityPlantInspectDetail,
): BubbleContentResult {
  const width = 236;
  const height = 100;
  const content = new Container();
  content.label = 'utility-plant-bubble-content';

  const g = new Graphics();
  drawUtilityIcon(g, { kind: detail.category, cx: 22, cy: 22, lit: true, scale: 1.08 });
  const baseName = stripTrailingRoman(detail.name);
  const title = createText(
    baseName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'facility-bubble-title';
  title.position.set(36, 12);

  const roman = ROMAN_LEVELS[Math.max(0, Math.min(2, detail.level - 1))] ?? 'I';
  const badgeX = 36 + Math.ceil(title.width) + 16;
  drawMiniPlantIcon(g, badgeX, 22, 0.82);
  const romanText = createText(
    roman,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  romanText.label = 'utility-plant-level-roman';
  romanText.position.set(badgeX + 10, 14);

  const barX = space.m;
  const barY = 44;
  const barW = width - space.m * 2;
  const barH = 14;
  const ratio = detail.capacity > 0 ? Math.min(1, detail.usedCapacity / detail.capacity) : 0;
  const isFull = detail.capacity > 0 && detail.usedCapacity >= detail.capacity;
  g.roundRect(barX, barY, barW, barH, barH / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.4 });
  if (ratio > 0) {
    const fillW = Math.max(8, Math.round((barW - 4) * ratio));
    g.roundRect(barX + 2, barY + 2, fillW, barH - 4, (barH - 4) / 2).fill(
      isFull ? color.danger : color.utilityWater,
    );
  }

  const detailLine = createText(
    `${formatPopulation(detail.usedCapacity)} / ${formatPopulation(detail.capacity)} · 每天 ${MINUS_SIGN}${formatCardMoney(detail.dailyMaintenance)}`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  detailLine.label = 'utility-plant-bubble-usage';
  detailLine.position.set(space.m, 68);

  content.addChild(g, title, romanText, detailLine);
  if (!detail.connected) attachDisconnectedTag(content, width - space.m, 12);

  return { content, width, height };
}

/** 将奖励建筑主效果列表格式化为简洁的中文说明（供 E11 气泡与单测共用）。 */
export function formatRewardEffectSummary(
  modifiers: readonly RewardModifier[],
  rewardId: string,
): string {
  if (rewardId === 'wetland_park') return '半径 16 格工业污染清零';
  const primary = modifiers[0];
  if (!primary) return '城市特殊加成';
  return REWARD_MODIFIER_LABELS[primary.target] ?? '城市特殊加成';
}

function hasTouristRewardModifier(modifiers: readonly RewardModifier[]): boolean {
  return modifiers.some((m) => TOURIST_MODIFIER_TARGETS.has(m.target));
}

/** 创建 E11 奖励建筑气泡：奖杯+名称、作用图标与简述、每天维护费、带游客时展示每日游客数。 */
export function createRewardBuildingBubbleContent(
  detail: RewardBuildingInspectDetail,
): BubbleContentResult {
  const showVisitors = detail.dailyVisitors > 0 || hasTouristRewardModifier(detail.modifiers);
  const width = 240;
  const height = showVisitors ? 124 : 98;
  const content = new Container();
  content.label = 'reward-building-bubble-content';

  const g = new Graphics();
  drawRewardTrophyIcon(g, 22, 22, 1.0);
  const title = createText(
    detail.name,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'facility-bubble-title';
  title.position.set(38, 12);

  g.circle(22, 50, 6).fill(color.gold).stroke({ color: color.goldStroke, width: 1.2 });
  const effectText = createText(
    formatRewardEffectSummary(detail.modifiers, detail.rewardId),
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  effectText.label = 'reward-bubble-effect';
  effectText.position.set(36, 42);

  const maintText = createText(
    `每天 ${MINUS_SIGN}${formatCardMoney(detail.dailyMaintenance)}`,
    { fill: color.brownMuted, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  maintText.label = 'reward-bubble-maint';
  maintText.position.set(space.m, 68);
  content.addChild(g, title, effectText, maintText);

  if (showVisitors) {
    drawPeopleIcon(g, 22, 102, 0.88);
    const visitorText = createText(
      `每天游客 ${formatPopulation(detail.dailyVisitors)} 人`,
      { fill: color.ink, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    visitorText.label = 'reward-bubble-visitors';
    visitorText.position.set(36, 94);
    content.addChild(visitorText);
  }
  if (!detail.connected) attachDisconnectedTag(content, width - space.m, 12);

  return { content, width, height };
}

/** 创建 E12 公园气泡：公园名称、环境加分短条与数值、每天维护费。 */
export function createParkBubbleContent(detail: ParkInspectDetail): BubbleContentResult {
  const width = 224;
  const height = 84;
  const content = new Container();
  content.label = 'park-bubble-content';

  const g = new Graphics();
  drawTreeIcon(g, 22, 22, 0.95);
  const title = createText(
    detail.name,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'facility-bubble-title';
  title.position.set(38, 12);

  const barX = 16;
  const barY = 48;
  const barW = 54;
  const barH = 12;
  const bonusScore = Math.min(
    100,
    detail.envBonusPerTile * Math.min(4, Math.max(1, detail.tileCount)),
  );
  g.roundRect(barX, barY, barW, barH, barH / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  g.roundRect(
    barX + 2,
    barY + 2,
    Math.max(10, Math.round(((barW - 4) * bonusScore) / 100)),
    barH - 4,
    4,
  ).fill(color.envPositive);

  const infoText = createText(
    `+${String(detail.envBonusPerTile)} · 每天 ${MINUS_SIGN}${formatCardMoney(detail.dailyMaintenance)}`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  infoText.label = 'park-bubble-info';
  infoText.position.set(barX + barW + 8, 45);

  content.addChild(g, title, infoText);
  if (!detail.connected) attachDisconnectedTag(content, width - space.m, 12);
  return { content, width, height };
}

function drawWasteCapacityRing(
  g: Graphics,
  params: {
    readonly cx: number;
    readonly cy: number;
    readonly ringR: number;
    readonly ratio01: number;
    readonly overloaded: boolean;
  },
): void {
  const { cx, cy, ringR, ratio01, overloaded } = params;
  const clamped = Math.max(0, Math.min(1, ratio01));
  g.circle(cx, cy, ringR).fill(color.inputBg);
  g.circle(cx, cy, ringR).stroke({ color: color.parchmentBorder, width: 4.5 });
  if (clamped > 0) {
    const start = -Math.PI / 2;
    const end = start + Math.PI * 2 * clamped;
    g.moveTo(cx + ringR * Math.cos(start), cy + ringR * Math.sin(start))
      .arc(cx, cy, ringR, start, end)
      .stroke({
        color: overloaded ? color.warningAmber : color.wasteGreen,
        width: 4.5,
        cap: 'round',
      });
  }
  drawRecycleIcon(g, cx, cy, 0.95);
}

/** 判断 E12 垃圾处理用地气泡是否处于告警过载态（全城有垃圾缺口或该块已满载）。 */
export function isWasteSiteOverloaded(detail: WasteSiteInspectDetail): boolean {
  return (
    detail.cityShortfallBps > 0 ||
    detail.cityHandlingRateBps < 10_000 ||
    (detail.capacity > 0 && detail.handledPopulation >= detail.capacity)
  );
}

/** 创建 E12 垃圾处理用地气泡：容量环（已处理人数 / 总容量）与每天维护费。 */
export function createWasteSiteBubbleContent(detail: WasteSiteInspectDetail): BubbleContentResult {
  const width = 236;
  const height = 104;
  const content = new Container();
  content.label = 'waste-site-bubble-content';

  const g = new Graphics();
  drawRecycleIcon(g, 22, 22, 0.95);
  const title = createText(
    detail.name,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'facility-bubble-title';
  title.position.set(38, 12);

  const ratio = detail.capacity > 0 ? Math.min(1, detail.handledPopulation / detail.capacity) : 0;
  const overloaded = isWasteSiteOverloaded(detail);
  drawWasteCapacityRing(g, { cx: 34, cy: 68, ringR: 20, ratio01: ratio, overloaded });

  const capText = createText(
    `${formatPopulation(detail.handledPopulation)} / ${formatPopulation(detail.capacity)} 人`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  capText.label = 'waste-bubble-capacity';
  capText.position.set(66, 50);

  const maintText = createText(
    `每天 ${MINUS_SIGN}${formatCardMoney(detail.dailyMaintenance)}`,
    { fill: color.brownMuted, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  maintText.label = 'waste-bubble-maint';
  maintText.position.set(66, 74);

  content.addChild(g, title, capText, maintText);
  if (!detail.connected) attachDisconnectedTag(content, width - space.m, 12);

  return { content, width, height };
}
