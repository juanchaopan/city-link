/** 公交线和地铁线规划预览共用的结构，以及不分种类的检查：等级、数量、站数、改线对象和资金。 */

import { MAX_TRANSIT_PATH_TILES, MAX_TRANSIT_STOPS_PER_LINE } from '@city-link/protocol';
import type { SyncTransitLine } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import type { FacilityFootprintRect } from './facility-catalog';
import { computeShortfall } from './plan-helpers';
import type { CitySimState } from './sim-state';
import {
  computeTransitMaintenance,
  getNextTransitLineNumber,
  listOperatingTransitLines,
  TRANSIT_MODE_RULES,
} from './transit-lines';
import type { TransitMode } from './transit-lines';

/** 线路不能建或不能改的原因。 */
export type TransitPlanErrorCode =
  | 'LEVEL_LOCKED'
  | 'LINE_LIMIT_REACHED'
  | 'LINE_BUSY'
  | 'TOO_FEW_STOPS'
  | 'TOO_MANY_STOPS'
  | 'STOP_INVALID'
  | 'NO_ROUTE'
  | 'SELF_CROSSING'
  | 'PATH_TOO_LONG'
  | 'NO_CHANGES';

/** 一格上不能放站的原因。 */
export type TransitStopErrorCode =
  | 'DUPLICATE_STOP'
  | 'NOT_ON_ROAD'
  | 'NOT_STRAIGHT_ROAD'
  | 'NOT_ON_LINE'
  | 'NOT_FLAT'
  | 'BLOCKED_BY_ROAD'
  | 'BLOCKED_BY_RAIL'
  | 'BLOCKED_BY_FACILITY';

/** 不能放站的格子和原因。 */
export interface InvalidTransitStop {
  readonly tile: number;
  readonly errorCode: TransitStopErrorCode;
}

/** 两种线路各自算好、交给 `finishTransitPlan` 收尾的部分。 */
export interface TransitPlanDraft {
  readonly loop: boolean;
  /** 公交是站所在的路面格，地铁是站的锚点格，按走向排列。 */
  readonly stops: readonly number[];
  readonly pathTiles: readonly number[];
  readonly newStationRects: readonly FacilityFootprintRect[];
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly buildCost: number;
  readonly durationSec: number;
  readonly invalidStops: readonly InvalidTransitStop[];
  /** 完整预览里是全部错误；草稿里只有这一种线路才有的错误。 */
  readonly errorCodes: readonly TransitPlanErrorCode[];
}

/** 两种线路的预览都有的内容，也是提交时用到的全部内容。 */
export interface TransitLinePlan extends TransitPlanDraft {
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly mode: TransitMode;
  readonly requiredLevel: number;
  /** 改线时是原线路的对象编号；新建时没有。 */
  readonly lineId?: number;
  /** 线路编号，画在线路牌上。 */
  readonly number: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly dailyMaintenanceDelta: number;
}

/** 这次规划要新建或修改的线路。 */
export interface TransitLineTarget {
  readonly mode: TransitMode;
  readonly number: number;
  /** 改线时的原线路。 */
  readonly existing?: SyncTransitLine;
  readonly errorCodes: readonly TransitPlanErrorCode[];
}

/** 确定线路编号，并检查等级、数量上限和要改的线是否空闲。 */
export function resolveTransitLineTarget(
  state: CitySimState,
  mode: TransitMode,
  lineId: number | undefined,
): TransitLineTarget {
  const { unlockLevel, maxLines } = TRANSIT_MODE_RULES[mode];
  const levelErrors: TransitPlanErrorCode[] = state.level < unlockLevel ? ['LEVEL_LOCKED'] : [];
  if (lineId !== undefined) {
    const existing = state.transitLines.get(lineId);
    if (existing?.mode === mode && existing.status === 'active') {
      return { mode, number: existing.number, existing, errorCodes: levelErrors };
    }
    return { mode, number: existing?.number ?? 0, errorCodes: [...levelErrors, 'LINE_BUSY'] };
  }
  const lineCount = [...state.transitLines.values()].filter((line) => line.mode === mode).length;
  return {
    mode,
    number: getNextTransitLineNumber(state, mode),
    errorCodes: lineCount >= maxLines ? [...levelErrors, 'LINE_LIMIT_REACHED'] : levelErrors,
  };
}

function isSameTileList(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((tile, i) => tile === b[i]);
}

function isUnchanged(existing: SyncTransitLine | undefined, draft: TransitPlanDraft): boolean {
  return (
    existing !== undefined &&
    !existing.suspended &&
    existing.loop === draft.loop &&
    isSameTileList(existing.stops, draft.stops) &&
    isSameTileList(existing.path, draft.pathTiles)
  );
}

function collectPlanErrors(
  target: TransitLineTarget,
  draft: TransitPlanDraft,
): TransitPlanErrorCode[] {
  const { loop, stops, pathTiles, invalidStops } = draft;
  const checks: readonly (readonly [TransitPlanErrorCode, boolean])[] = [
    ['TOO_FEW_STOPS', stops.length < (loop ? 3 : 2)],
    ['TOO_MANY_STOPS', stops.length > MAX_TRANSIT_STOPS_PER_LINE],
    ['STOP_INVALID', invalidStops.length > 0],
    ['PATH_TOO_LONG', pathTiles.length > MAX_TRANSIT_PATH_TILES],
    ['NO_CHANGES', isUnchanged(target.existing, draft)],
  ];
  return [
    ...target.errorCodes,
    ...draft.errorCodes,
    ...checks.filter(([, failed]) => failed).map(([code]) => code),
  ];
}

function sumDailyMaintenance(
  lines: Parameters<typeof computeTransitMaintenance>[0],
  config: BalanceConfig,
): number {
  const m = computeTransitMaintenance(lines, config);
  return m.dailyBusLines + m.dailyBusStops + m.dailyMetroLines + m.dailyMetroStations;
}

/** 汇总造价、维护费变化和全部错误，得到完整的线路预览。 */
export function finishTransitPlan(
  state: CitySimState,
  target: TransitLineTarget,
  draft: TransitPlanDraft,
  config: BalanceConfig,
): TransitLinePlan {
  const { mode, existing } = target;
  const errorCodes = collectPlanErrors(target, draft);
  const forestCost = draft.clearedForestTiles.length * config.money.clearForestPerTile;
  const totalCost = draft.buildCost + forestCost;
  const shortfall = computeShortfall(state.money, totalCost);
  const valid = errorCodes.length === 0;
  const operating = listOperatingTransitLines(state);
  const planned = { mode, stops: draft.stops, path: draft.pathTiles, suspended: false };
  const others = operating.filter((line) => line.id !== existing?.id);
  return {
    ...draft,
    valid,
    canAfford: shortfall === 0,
    canConfirm: valid && shortfall === 0,
    mode,
    requiredLevel: TRANSIT_MODE_RULES[mode].unlockLevel,
    ...(existing ? { lineId: existing.id } : {}),
    number: target.number,
    forestCost,
    totalCost,
    shortfall,
    dailyMaintenanceDelta:
      sumDailyMaintenance([...others, planned], config) - sumDailyMaintenance(operating, config),
    errorCodes,
  };
}
