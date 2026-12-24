/** 地图和界面读取的铁路、公交、地铁和交通结果，以及路、线路和设施的显示名。 */

import type {
  ObjectStatus,
  RoadGrade,
  SyncFacilityObject,
  SyncTransitLine,
} from '@city-link/protocol';
import {
  type BalanceConfig,
  type CitySimState,
  findBuildingDoorTile,
  getOperatingTransitLine,
  getTrafficLoadView,
  getTransitLineColorIndex,
  getTransitUsageView,
  isMetroStationFacility,
  isRailStationFacility,
  listRailSegments,
  listTransitLines,
  type TrafficLoadView,
  type TransitMode,
  type TransitUsageView,
} from '@city-link/sim';
import { resolveFacilityDisplayName } from './city-sim-helpers';
import { findRailCrossingSites, type RailCrossingSite } from './rail-crossing-sites';

/** 车和线路沿着走的路，只有位置和高低，不带施工进度。 */
export interface TransportRoad {
  readonly elevated: boolean;
  readonly tiles: readonly number[];
}

/** 一段铁轨；在建和正在拆的由工程记录认出。 */
export interface ReadonlyRailRenderItem {
  readonly id: number;
  readonly tiles: readonly number[];
}

/** 线路的走向和站。 */
export interface TransitRouteShape {
  readonly loop: boolean;
  /** 公交站是路面格，地铁站是 2×2 占地的锚点格。 */
  readonly stops: readonly number[];
  readonly path: readonly number[];
}

/** 一条公交线或地铁线。 */
export interface ReadonlyTransitLineItem extends TransitRouteShape {
  readonly id: number;
  readonly mode: TransitMode;
  readonly number: number;
  /** 十二种线路颜色里的第几种。 */
  readonly colorIndex: number;
  readonly suspended: boolean;
  readonly status: ObjectStatus;
  /** 改线施工期间还在运营的原走向。 */
  readonly operating?: TransitRouteShape;
}

/** 道路、铁轨、线路和道口的只读列表；内容没变时一直是同一个对象。 */
export interface TransportLists {
  /** 快照顶层的道路带施工进度，施工时每份都是新数组；按引用判断要不要重画的图层读这一份。 */
  readonly roads: readonly TransportRoad[];
  readonly rails: readonly ReadonlyRailRenderItem[];
  readonly railCrossings: readonly RailCrossingSite[];
  readonly transitLines: readonly ReadonlyTransitLineItem[];
}

/** 快照里的交通部分；负荷和客流用到时才算，结果没有重新发布时返回同一个对象。 */
export interface TransportRenderView {
  readonly lists: TransportLists;
  getTrafficLoads(): TrafficLoadView;
  getTransitUsage(): TransitUsageView;
  /** 一栋楼的车从哪个路面格进出，和车流分配用的是同一格；没有接上路时返回 undefined。 */
  findBuildingDoorTile(buildingId: number): number | undefined;
}

/** 道路等级的显示名。 */
export function resolveRoadGradeLabel(grade: RoadGrade, elevated: boolean): string {
  if (grade === 'two_lane') return '两车道';
  if (grade === 'four_lane') return '四车道';
  return elevated ? '高架高速' : '高速公路';
}

/** 线路的显示名，例如“公交 3 号线”。 */
export function formatTransitLineName(line: {
  readonly mode: TransitMode;
  readonly number: number;
}): string {
  return `${line.mode === 'bus' ? '公交' : '地铁'} ${String(line.number)} 号线`;
}

/** 设施的显示名，包括火车站和地铁站。 */
export function resolveCityFacilityName(
  facility: Pick<SyncFacilityObject, 'kind' | 'subtype' | 'level'>,
  config: BalanceConfig,
): string {
  if (isMetroStationFacility(facility)) return '地铁站';
  if (isRailStationFacility(facility)) {
    return facility.subtype === 'rail_freight_station' ? '货运站' : '客运站';
  }
  return resolveFacilityDisplayName(facility, config);
}

function toShape({ loop, stops, path }: SyncTransitLine): TransitRouteShape {
  return { loop, stops: [...stops], path: [...path] };
}

function buildTransitLineItem(state: CitySimState, line: SyncTransitLine): ReadonlyTransitLineItem {
  const operating =
    line.status === 'upgrading' ? getOperatingTransitLine(state, line.id) : undefined;
  return {
    id: line.id,
    mode: line.mode,
    number: line.number,
    colorIndex: getTransitLineColorIndex(line.number),
    suspended: line.suspended,
    status: line.status,
    ...toShape(line),
    ...(operating ? { operating: toShape(operating) } : {}),
  };
}

/** 从模拟状态抄出铁轨和线路，并算出道口；道路直接用传入的列表。 */
export function buildTransportLists(
  state: CitySimState,
  roads: Parameters<typeof findRailCrossingSites>[1],
): TransportLists {
  const rails = listRailSegments(state).map(({ id, tiles }) => ({ id, tiles: [...tiles] }));
  return {
    roads,
    rails,
    railCrossings: findRailCrossingSites(rails, roads),
    transitLines: listTransitLines(state).map((line) => buildTransitLineItem(state, line)),
  };
}

/** 在列表之外带上按需计算的交通结果。 */
export function createTransportRenderView(
  state: CitySimState,
  config: BalanceConfig,
  lists: TransportLists,
): TransportRenderView {
  return {
    lists,
    getTrafficLoads: () => getTrafficLoadView(state, config),
    getTransitUsage: () => getTransitUsageView(state, config),
    findBuildingDoorTile: (buildingId) => findBuildingDoorTile(state, buildingId, config),
  };
}
