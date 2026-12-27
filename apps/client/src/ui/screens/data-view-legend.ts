/** 数据视图左下角的图例胶囊，以及垃圾视图的处理率条。 */

import type { CityWasteStatus } from '@city-link/sim';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ServiceViewSubMode } from '../../game/build-catalog';
import type { SatisfactionTier } from '../../game/start-flow';
import type { TrafficLoadLevel } from '../../game/traffic-load-levels';
import { TRAFFIC_LEVEL_COLOR, type TrafficSubMode } from '../../render/traffic-overlay';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { drawRecycleIcon, drawTreeIcon } from './service-icons';
import type { UiLayoutMetrics } from './types';
import { drawSatisfactionFaceGlyph, drawServiceIcon } from './zone-icons';

const { color, space } = tokens;

const PILL_HEIGHT = 34;
const FACE_PILL_HEIGHT = 42;
const SWATCH_WIDTH = 24;
const SWATCH_HEIGHT = 10;
const SWATCH_STEP = 30;

const TRAFFIC_LEVELS: readonly TrafficLoadLevel[] = ['smooth', 'busy', 'jammed'];

const SATISFACTION_LEGEND_TIERS: readonly {
  readonly tier: SatisfactionTier;
  readonly barColor: number;
}[] = [
  { tier: 'great', barColor: color.satisfactionGreat },
  { tier: 'good', barColor: color.satisfactionGood },
  { tier: 'normal', barColor: color.satisfactionNormal },
  { tier: 'poor', barColor: color.satisfactionPoor },
  { tier: 'terrible', barColor: color.satisfactionTerrible },
];

/** 要画哪个视图的图例。 */
export type DataViewLegendTarget =
  | { readonly mode: 'service'; readonly serviceSubMode: ServiceViewSubMode }
  | { readonly mode: 'traffic'; readonly trafficSubMode: TrafficSubMode }
  | { readonly mode: 'satisfaction' | 'environment' | 'utilities' | 'metro' | 'freight' };

interface SwatchPillSpec {
  readonly name: string;
  readonly width: number;
  readonly swatches: readonly number[];
  /** 第一个色块的左边。 */
  readonly startX: number;
}

function createDarkPill(
  width: number,
  height: number,
  name: string,
): { readonly view: Container; readonly g: Graphics } {
  const view = new Container();
  view.label = name;
  const g = new Graphics()
    .roundRect(0, 2, width, height, height / 2)
    .fill({ color: color.scrim, alpha: 0.28 })
    .roundRect(0, 0, width, height, height / 2)
    .fill({ color: color.navyDark, alpha: 0.94 })
    .stroke({ color: color.gold, width: 1.8 });
  view.addChild(g);
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, width, height);
  stopPointerDown(view);
  return { view, g };
}

function createSwatchPill(
  { name, width, swatches, startX }: SwatchPillSpec,
  drawIcon?: (g: Graphics) => void,
): Container {
  const { view, g } = createDarkPill(width, PILL_HEIGHT, name);
  drawIcon?.(g);
  swatches.forEach((swatch, index) => {
    g.roundRect(
      startX + index * SWATCH_STEP,
      (PILL_HEIGHT - SWATCH_HEIGHT) / 2,
      SWATCH_WIDTH,
      SWATCH_HEIGHT,
      SWATCH_HEIGHT / 2,
    ).fill(swatch);
  });
  return view;
}

function createServiceLegend(subMode: ServiceViewSubMode): Container | null {
  if (subMode === 'waste') return null;
  const name = `service-view-legend-${subMode}`;
  const isSchool = subMode === 'school';
  const spec: SwatchPillSpec = isSchool
    ? {
        name,
        width: 134,
        swatches: [color.mallMissingOrange, color.schoolElemCyan, color.schoolBothGreen],
        startX: 38,
      }
    : {
        name,
        width: 106,
        swatches: [color.mallCoveredTeal, color.mallMissingOrange],
        startX: 38,
      };
  return createSwatchPill(spec, (g) => {
    drawServiceIcon(g, isSchool ? 'elementary' : subMode, 20, 17, true);
  });
}

function createSatisfactionLegend(): Container {
  const { view, g } = createDarkPill(158, FACE_PILL_HEIGHT, 'service-view-legend-satisfaction');
  SATISFACTION_LEGEND_TIERS.forEach(({ tier, barColor }, index) => {
    const cx = 20 + index * 29;
    drawSatisfactionFaceGlyph(g, cx, 16, 9, tier);
    g.roundRect(cx - 9, 29, 18, 5, 2.5).fill(barColor);
  });
  return view;
}

function createEnvironmentLegend(): Container {
  const spec: SwatchPillSpec = {
    name: 'service-view-legend-environment',
    width: 134,
    swatches: [color.envPositive, color.envNeutral, color.envNegative],
    startX: 38,
  };
  return createSwatchPill(spec, (g) => {
    drawTreeIcon(g, 20, 17, 0.9);
  });
}

/** 只有“全部”分项按负荷分三色，另外两个分项没有图例。 */
function createTrafficLegend(subMode: TrafficSubMode): Container | null {
  if (subMode !== 'all') return null;
  return createSwatchPill({
    name: 'service-view-legend-traffic',
    width: 116,
    swatches: TRAFFIC_LEVELS.map((level) => TRAFFIC_LEVEL_COLOR[level]),
    startX: 16,
  });
}

function createLegend(target: DataViewLegendTarget): Container | null {
  switch (target.mode) {
    case 'service':
      return createServiceLegend(target.serviceSubMode);
    case 'traffic':
      return createTrafficLegend(target.trafficSubMode);
    case 'satisfaction':
      return createSatisfactionLegend();
    case 'environment':
      return createEnvironmentLegend();
    case 'utilities':
    case 'metro':
    case 'freight':
      return null;
  }
}

/** 创建图例并放到左下角；没有图例的视图返回 null。 */
export function createDataViewLegend(
  target: DataViewLegendTarget,
  metrics: UiLayoutMetrics,
): Container | null {
  const legend = createLegend(target);
  if (!legend) return null;
  const height = target.mode === 'satisfaction' ? FACE_PILL_HEIGHT : PILL_HEIGHT;
  legend.position.set(space.m, metrics.height - metrics.bottom - height - space.m);
  return legend;
}

/** 创建垃圾视图的处理率条。 */
export function createWasteRateBar(wasteStatus: CityWasteStatus): Container {
  const width = 186;
  const height = 30;
  const { view, g } = createDarkPill(width, height, 'service-view-waste-rate-bar');
  drawRecycleIcon(g, 18, height / 2, 0.9);

  const trackX = 34;
  const trackY = 9;
  const trackW = width - trackX - 12;
  const trackH = 12;
  const ratio = Math.max(0, Math.min(1, wasteStatus.handlingRateBps / 10_000));
  g.roundRect(trackX, trackY, trackW, trackH, trackH / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  if (ratio > 0) {
    const fillW = Math.max(8, Math.round((trackW - 2) * ratio));
    g.roundRect(trackX + 1, trackY + 1, fillW, trackH - 2, (trackH - 2) / 2).fill(
      ratio >= 1 ? color.wasteGreen : color.warningAmber,
    );
  }
  return view;
}
