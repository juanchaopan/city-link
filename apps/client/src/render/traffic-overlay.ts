/** 交通视图：三色负荷、车流箭头、拥堵闪烁（F1），以及选中对象的金色车流线（E5）。 */

import type { FlowTier, TrafficFlowLine } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { classifyTrafficLoad, type TrafficLoadLevel } from '../game/traffic-load-levels';
import type { WorldBounds, WorldPoint } from './map-camera';
import type { ParticleAtlas } from './particle-atlas';
import { ParticlePool } from './particle-pool';
import { createRoadLiftLookup, samplePath, tileWorldOf, tracePath } from './path-geometry';
import {
  collectRingCenters,
  NO_RINGS,
  type RingCenters,
  tilesToRoadPath,
  traceRingLap,
} from './ring-routing';
import {
  buildTrafficLanes,
  buildTrafficLinkPaths,
  isInBounds,
  measureBounds,
  touchesBounds,
  type TrafficLane,
} from './traffic-paths';

/** 交通视图的分项：全部、公交客流、货运。 */
export type TrafficSubMode = 'all' | 'transit' | 'freight';

/** 三色负荷；图例和气泡共用。 */
export const TRAFFIC_LEVEL_COLOR: Readonly<Record<TrafficLoadLevel, number>> = {
  smooth: 0x43b868,
  busy: 0xf2c230,
  jammed: 0xe0402f,
};

/** 箭头走完一个间距的时间。 */
export const ARROW_LOOP_MS = 1_200;
/** 拥堵闪一下的时间和最暗时的透明度。 */
export const JAM_BLINK_MS = 1_000;
const JAM_BLINK_MIN_ALPHA = 0.45;

const LOAD_WIDTH = 9;
const JUNCTION_RADIUS = 6;
const ARROW_SPACING = 26;
const ARROW_SCALE = 0.5;
const ARROW_ALPHA = 0.95;
const ARROW_COLOR = 0xffffff;
/** 视野里最多画多少个箭头。 */
const MAX_ARROWS = 700;
const FLOW_COLOR = { core: 0xffd147, outline: 0x3c2c08 } as const;
const FLOW_WIDTH: Readonly<Record<FlowTier, number>> = { 0: 2.5, 1: 5, 2: 8 };
const FLOW_OUTLINE = 2.4;

/** 箭头在一个循环里从哪里走到哪里。 */
interface ArrowSlot {
  readonly from: WorldPoint;
  readonly to: WorldPoint;
  readonly angle: number;
}

/** 按负荷着色的一条线：一段路，或者一整圈环道。 */
interface LoadStroke {
  readonly level: TrafficLoadLevel;
  readonly points: readonly WorldPoint[];
}

/** 拥堵路段此刻的透明度：从 100% 到 45% 再回来。 */
export function computeJamAlpha(timeMs: number): number {
  const phase = (timeMs % JAM_BLINK_MS) / JAM_BLINK_MS;
  const dip = (1 - Math.cos(phase * Math.PI * 2)) / 2;
  return 1 - dip * (1 - JAM_BLINK_MIN_ALPHA);
}

function listArrowSlots(lanes: readonly TrafficLane[], bounds: WorldBounds): ArrowSlot[] {
  const slots: ArrowSlot[] = [];
  for (const { path } of lanes) {
    if (!touchesBounds(bounds, measureBounds(path.points))) continue;
    for (let at = 0; at + ARROW_SPACING <= path.length; at += ARROW_SPACING) {
      const from = samplePath(path, at);
      if (!isInBounds(bounds, from)) continue;
      const to = samplePath(path, at + ARROW_SPACING);
      slots.push({ from, to, angle: Math.atan2(to.y - from.y, to.x - from.x) });
      if (slots.length >= MAX_ARROWS) return slots;
    }
  }
  return slots;
}

/** 交通视图的地图层；颜色只在交通结果重新发布时重画，动画只挪箭头、改透明度。 */
export class TrafficOverlay {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly calmLoads = new Graphics();
  private readonly jammedLoads = new Graphics();
  private readonly arrows: ParticlePool;
  private readonly flowGraphics = new Graphics();
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private rings: RingCenters = NO_RINGS;
  private flowLines: readonly TrafficFlowLine[] = [];
  private drawnSources: readonly unknown[] = [];
  private lanes: readonly TrafficLane[] = [];
  private slots: readonly ArrowSlot[] = [];
  private bounds: WorldBounds | null = null;
  private showsLoads = false;
  private showsArrows = true;
  private timeMs = 0;
  private frozenTimeMs: number | null = null;

  constructor(terrain: TerrainData, atlas: ParticleAtlas) {
    this.terrain = terrain;
    this.arrows = new ParticlePool(atlas);
    this.view.label = 'city-traffic-overlay';
    this.calmLoads.label = 'traffic-calm-loads';
    this.jammedLoads.label = 'traffic-jammed-loads';
    this.flowGraphics.label = 'traffic-flow-lines';
    this.view.addChild(this.calmLoads, this.jammedLoads, this.arrows.view, this.flowGraphics);
    this.applyVisibility();
  }

  /** 正在显示的箭头数。 */
  get arrowCount(): number {
    return this.showsLoads && this.showsArrows ? this.slots.length : 0;
  }

  /** 打开或关闭三色负荷。 */
  setLoadsVisible(isVisible: boolean): void {
    if (this.showsLoads === isVisible) return;
    this.showsLoads = isVisible;
    this.applyVisibility();
    this.refreshLoads();
  }

  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    const hasNewJunctions = snapshot?.intersections !== this.snapshot?.intersections;
    this.snapshot = snapshot;
    if (hasNewJunctions) {
      this.rings = collectRingCenters(snapshot?.intersections ?? []);
      this.redrawFlowLines();
    }
    this.refreshLoads();
  }

  /** 视野变化后重新排箭头；看全城时箭头太密，不画。 */
  setView(bounds: WorldBounds, showsArrows: boolean): void {
    this.bounds = bounds;
    this.showsArrows = showsArrows;
    this.applyVisibility();
    this.refreshSlots();
  }

  /** 画选中对象的车流线（E5）；传 null 清掉。 */
  setFlowLines(lines: readonly TrafficFlowLine[] | null): void {
    this.flowLines = lines ?? [];
    this.redrawFlowLines();
  }

  /** 时钟定在某一时刻，截图时用；传 null 恢复走动。 */
  setFrozenTime(timeMs: number | null): void {
    this.frozenTimeMs = timeMs;
    this.animate();
  }

  tick(deltaMs: number): void {
    if (!this.showsLoads || this.frozenTimeMs !== null) return;
    this.timeMs = (this.timeMs + deltaMs) % (ARROW_LOOP_MS * JAM_BLINK_MS);
    this.animate();
  }

  destroy(): void {
    this.arrows.destroy();
    this.view.destroy({ children: true });
  }

  private applyVisibility(): void {
    this.calmLoads.visible = this.showsLoads;
    this.jammedLoads.visible = this.showsLoads;
    this.arrows.view.visible = this.showsLoads && this.showsArrows;
  }

  private redrawFlowLines(): void {
    this.flowGraphics.clear();
    if (this.flowLines.length === 0) return;
    const liftOf = createRoadLiftLookup(this.snapshot?.transport.lists.roads ?? []);
    const paths = this.flowLines.map(({ tiles, tier }) => ({
      points: tilesToRoadPath(this.terrain, tiles, liftOf, this.rings),
      width: FLOW_WIDTH[tier],
    }));
    for (const { extra, color } of [
      { extra: FLOW_OUTLINE, color: FLOW_COLOR.outline },
      { extra: 0, color: FLOW_COLOR.core },
    ]) {
      for (const { points, width } of paths) {
        tracePath(this.flowGraphics, points);
        this.flowGraphics.stroke({ color, width: width + extra, cap: 'round', join: 'round' });
      }
    }
  }

  private refreshLoads(): void {
    const { snapshot } = this;
    if (!this.showsLoads || !snapshot) return;
    const { roads } = snapshot.transport.lists;
    const loads = snapshot.transport.getTrafficLoads();
    const sources = [loads, roads, snapshot.intersections];
    if (sources.every((source, i) => source === this.drawnSources[i])) return;
    this.drawnSources = sources;
    this.calmLoads.clear();
    this.jammedLoads.clear();
    const links = buildTrafficLinkPaths(this.terrain, roads, loads.links, this.rings);
    const junctions = loads.intersections.map(({ tile, load, capacity }) => ({
      tile,
      level: classifyTrafficLoad(load, capacity),
    }));
    const laps = junctions
      .filter(({ tile }) => this.rings.has(tile))
      .map(({ tile, level }) => ({ level, points: traceRingLap(this.terrain, tile) }));
    this.strokeLoads([...links, ...laps]);
    for (const { tile, level } of junctions) {
      if (!this.rings.has(tile)) this.drawJunctionDot(tile, level);
    }
    this.lanes = buildTrafficLanes(links);
    this.refreshSlots();
  }

  private loadGraphicsOf(level: TrafficLoadLevel): Graphics {
    return level === 'jammed' ? this.jammedLoads : this.calmLoads;
  }

  /** 同一档的线一次描完；越挤的画得越靠上。 */
  private strokeLoads(strokes: readonly LoadStroke[]): void {
    for (const level of ['smooth', 'busy', 'jammed'] as const) {
      const g = this.loadGraphicsOf(level);
      const matching = strokes.filter((stroke) => stroke.level === level);
      if (matching.length === 0) continue;
      for (const { points } of matching) tracePath(g, points);
      g.stroke({
        color: TRAFFIC_LEVEL_COLOR[level],
        width: LOAD_WIDTH,
        cap: 'round',
        join: 'round',
      });
    }
  }

  private drawJunctionDot(tile: number, level: TrafficLoadLevel): void {
    const { x, y } = tileWorldOf(this.terrain, tile);
    this.loadGraphicsOf(level)
      .ellipse(x, y, JUNCTION_RADIUS * 1.5, JUNCTION_RADIUS)
      .fill({ color: TRAFFIC_LEVEL_COLOR[level] });
  }

  private refreshSlots(): void {
    this.slots =
      this.showsLoads && this.showsArrows && this.bounds
        ? listArrowSlots(this.lanes, this.bounds)
        : [];
    this.animate();
  }

  private animate(): void {
    const now = this.frozenTimeMs ?? this.timeMs;
    this.jammedLoads.alpha = computeJamAlpha(now);
    const progress = (now % ARROW_LOOP_MS) / ARROW_LOOP_MS;
    this.arrows.show(this.slots, (look, { from, to, angle }) => {
      look.shape = 'arrow';
      look.x = from.x + (to.x - from.x) * progress;
      look.y = from.y + (to.y - from.y) * progress;
      look.angle = angle;
      look.alpha = ARROW_ALPHA;
      look.tint = ARROW_COLOR;
      look.scaleX = ARROW_SCALE;
      look.scaleY = ARROW_SCALE;
    });
  }
}
