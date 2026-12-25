/** 公交和地铁测试共用的平地、道路、建线和推进时间的帮手。 */

import type { SyncTransitLine } from '@city-link/protocol';
import { previewBusLine } from './bus-line-planner';
import type { BusLinePreview } from './bus-line-planner';
import { previewMetroLine } from './metro-line-planner';
import type { MetroLinePreview } from './metro-line-planner';
import { SimScheduler } from './scheduler';
import type { SimSchedulerEvent } from './scheduler';
import { addRoadSegment, createCitySimState, SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { commitTransitLine } from './transit-actions';
import type { CommitTransitLineSuccess } from './transit-actions';
import type { TransitLinePlan } from './transit-plan';

/** 格坐标。 */
export type Point = readonly [number, number];

/** 一座能随时推进时间的测试城市。 */
export interface TransitTestCity {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  /** 当前时刻（毫秒）。 */
  now: number;
}

/** 一块平地上的空城，钱和等级都够用。 */
export function createTransitTestCity(level = 8): TransitTestCity {
  const vertexCount = (SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1);
  return {
    state: createCitySimState({ level, money: 1_000_000_000 }),
    terrain: {
      size: SIM_MAP_SIZE,
      heights: new Uint8Array(vertexCount).fill(1),
      surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE).fill(TERRAIN_SURFACE.LAND),
    },
    now: 1_000_000,
  };
}

/** 把几个拐点连成首尾相接的格子。 */
export function traceTiles(...points: readonly Point[]): number[] {
  const tiles: number[] = [];
  points.forEach(([x, y], i) => {
    const [fromX, fromY] = points[i - 1] ?? [x, y];
    const steps = Math.max(Math.abs(x - fromX), Math.abs(y - fromY));
    for (let step = i === 0 ? 0 : 1; step <= steps; step++) {
      const nextX = fromX + Math.sign(x - fromX) * step;
      tiles.push(tileIndexOf(nextX, fromY + Math.sign(y - fromY) * step));
    }
  });
  return tiles;
}

/** 修一条已经能用的路，返回路段编号。 */
export function layRoad(
  city: TransitTestCity,
  points: readonly Point[],
  grade: 'two_lane' | 'four_lane' | 'highway' = 'two_lane',
): number {
  const tiles = traceTiles(...points);
  return addRoadSegment(city.state, { grade, elevated: false, tiles, status: 'active' });
}

/** 预览一条公交线。 */
export function planBus(
  city: TransitTestCity,
  stops: readonly Point[],
  options: { readonly loop?: boolean; readonly lineId?: number } = {},
): BusLinePreview {
  const stopTiles = stops.map(([x, y]) => tileIndexOf(x, y));
  return previewBusLine(city.state, city.terrain, { loop: false, ...options, stopTiles });
}

/** 预览一条现在就动工的地铁线。 */
export function planMetro(
  city: TransitTestCity,
  points: readonly Point[],
  stops: readonly Point[] = [],
  lineId?: number,
): MetroLinePreview {
  return previewMetroLine(city.state, city.terrain, {
    waypoints: points.map(([x, y]) => ({ x, y })),
    stopTiles: stops.map(([x, y]) => tileIndexOf(x, y)),
    nowMs: city.now,
    ...(lineId === undefined ? {} : { lineId }),
  });
}

/** 按预览动工；不成功就抛错。 */
export function startLine(city: TransitTestCity, plan: TransitLinePlan): CommitTransitLineSuccess {
  const result = commitTransitLine(city.state, city.terrain, plan, city.now);
  if (!result.ok) {
    throw new Error(`${result.errorCode}: ${(result.planErrorCodes ?? []).join(',')}`);
  }
  return result;
}

/** 往后推进若干秒并跑一帧，返回这一帧的事件。 */
export function advance(city: TransitTestCity, seconds: number): SimSchedulerEvent[] {
  city.now += seconds * 1_000;
  const scheduler = new SimScheduler({ nowMs: () => 0, terrain: city.terrain });
  return scheduler.tick(city.state, city.now).events;
}

/** 动工并等到完工、过了撤销窗口，返回线路编号。 */
export function openLine(city: TransitTestCity, plan: TransitLinePlan): number {
  const { lineId } = startLine(city, plan);
  advance(city, plan.durationSec + 11);
  return lineId;
}

/** 读取线路；不存在就抛错。 */
export function lineOf(city: TransitTestCity, lineId: number): SyncTransitLine {
  const line = city.state.transitLines.get(lineId);
  if (!line) throw new Error(`没有线路 ${String(lineId)}`);
  return line;
}
