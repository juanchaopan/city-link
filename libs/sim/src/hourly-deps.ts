/** 整点任务的依赖：地形、等级、外来输入和记账开关，以及从依赖里算出每一步要用的参数。 */

import type { Climate } from '@city-link/protocol';
import type { BuildingGrowthContext, DailyBuildingEvalContext } from './building-growth';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type {
  FrozenSaleRates,
  HourlyLocalMarketTaxSummary,
  LocalMarketExternalInput,
} from './local-market';
import type { CityMaintenanceBreakdown } from './service-coverage';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import type { ExternalTrip } from './traffic-inputs';
import type { BorderPortTileLookup } from './trade-traffic';

/** 整点微步管道依赖注入项。 */
export interface HourlySimPipelineDeps {
  readonly terrain: SimTerrainView;
  readonly getCityLevel?: (state: CitySimState) => number;
  readonly climate?: Climate;
  readonly citySeed?: number;
  readonly getExternalMarketInput?: (state: CitySimState) => LocalMarketExternalInput | undefined;
  /** 当天外来的车：外地客人、出货和过境货运；不提供时没有外来车。 */
  readonly getExternalTrips?: (state: CitySimState) => readonly ExternalTrip[];
  /** 可选：边界接口 `portKey -> 边界格索引` 映射，供货运货车交通注入定位高速边界口。 */
  readonly getBorderPortTiles?: (state: CitySimState) => BorderPortTileLookup | undefined;
  /** 是否在整点市场步后直接将本小时四类税收计入 `state.money` 与 `state.localNetSinceAck`（默认 true）。 */
  readonly creditHourlyTax?: boolean;
  /** 是否在整点维护步直接从 `state.money` 与 `state.localNetSinceAck` 扣减本小时维护费（默认 false，由接入维护费上报的调用方显式开启）。 */
  readonly debitHourlyMaintenance?: boolean;
  /** 是否将本小时收支写入 `state.recentHourlyLedger`（默认 true）。 */
  readonly recordHourlyLedger?: boolean;
  /** 是否在整点步末按本小时人口满意度与符合条件税收推进经验（默认 true）。 */
  readonly creditHourlyXp?: boolean;
  /** 本小时过路费入账查询（#36 接入前默认 0）。 */
  readonly getHourlyToll?: (state: CitySimState) => number;
  /** 离线时八项公共服务的在线等待期不倒计时（默认 false）。 */
  readonly isOffline?: boolean | ((state: CitySimState) => boolean);
  /** 整点市场步结算完成后的只读回调（供客户端追踪本小时四类税收增量与同步上报）。 */
  readonly onHourlyMarketComputed?: (summary: HourlyLocalMarketTaxSummary) => void;
  /** 整点维护费步结算完成后的只读回调（供客户端追踪本小时维护费明细与同步上报）。 */
  readonly onHourlyMaintenanceComputed?: (summary: CityMaintenanceBreakdown) => void;
  readonly config?: BalanceConfig;
}

/** 离线补算时小步的依赖，带着离开时的售出率。 */
export interface CatchUpStepDeps extends HourlySimPipelineDeps {
  readonly frozenSaleRates: FrozenSaleRates;
}

/** 小步的依赖；带着 `frozenSaleRates` 时是离线补算。 */
export type HourlyStepDeps = HourlySimPipelineDeps & Partial<CatchUpStepDeps>;

/** 依赖里可以省略的项都补上默认值以后的城市参数。 */
interface CityParams {
  readonly cityLevel: number;
  readonly climate: Climate;
  readonly citySeed: number;
  readonly config: BalanceConfig;
}

export function resolveCityParams(state: CitySimState, deps: HourlySimPipelineDeps): CityParams {
  return {
    cityLevel: deps.getCityLevel ? deps.getCityLevel(state) : state.level,
    climate: deps.climate ?? 'temperate',
    citySeed: deps.citySeed ?? 1,
    config: deps.config ?? BALANCE_CONFIG_V1,
  };
}

/** 整点市场要的外来输入：别的城市的售出率和外地客人。 */
export function resolveExternalInput(
  state: CitySimState,
  simNowMs: number,
  deps: HourlySimPipelineDeps,
): LocalMarketExternalInput {
  const external = deps.getExternalMarketInput?.(state);
  return {
    regionSaleRates: external?.regionSaleRates,
    visitors: external?.visitors,
    simNowMs: external?.simNowMs ?? simNowMs,
  };
}

/** 一天里的第几个小时。 */
export function hourSlotOf(gameHour: number, config: BalanceConfig): number {
  const { gameHoursPerDay } = config.time.calendar;
  return ((gameHour % gameHoursPerDay) + gameHoursPerDay) % gameHoursPerDay;
}

/** 做到某个时刻的长楼参数。 */
export function growthContextOf(
  state: CitySimState,
  simNowMs: number,
  deps: HourlySimPipelineDeps,
): BuildingGrowthContext {
  return { ...resolveCityParams(state, deps), terrain: deps.terrain, simNowMs };
}

/** 做到某个游戏小时的升降判定参数。 */
export function evaluationContextOf(
  state: CitySimState,
  simNowMs: number,
  gameHour: number,
  deps: HourlySimPipelineDeps,
): DailyBuildingEvalContext {
  const { cityLevel, citySeed, config } = resolveCityParams(state, deps);
  const hourSlot = hourSlotOf(gameHour, config);
  return { terrain: deps.terrain, cityLevel, citySeed, config, hourSlot, simNowMs };
}
