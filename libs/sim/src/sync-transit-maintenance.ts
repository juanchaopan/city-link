/** 服务端按已核线路算每天的线路维护费下限；瞒报暂停的公交线照样收。 */

import type {
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import { labelConnectedRoadTiles } from './bus-route';
import type { BalanceConfig } from './config/types';
import { forEachPathEdge } from './rail-network';
import { tileIndexOf } from './terrain-view';
import { computeTransitMaintenance, isMetroStationFacility } from './transit-lines';

/** 算线路维护费所需的已核数据。 */
export interface LineMaintenanceInput {
  readonly lines: readonly SyncTransitLine[];
  /** 已经修好的路。 */
  readonly roads: readonly SyncRoadSegment[];
  readonly objects: readonly SyncFacilityObject[];
  readonly constructions: readonly SyncConstruction[];
  readonly serverNow: number;
  readonly config: BalanceConfig;
}

/** 线路维护费，以及要按设施收维护费的对象。 */
export interface LineMaintenance {
  /** 公交线、公交站和地铁线每天的维护费；地铁站按设施收，不在内。 */
  readonly daily: number;
  /** 停靠的线全都停运的地铁站不收维护费，已经去掉。 */
  readonly billedObjects: readonly SyncFacilityObject[];
}

/** 公交车能走的路：两车道和四车道；正在拆的路在撤销窗口内还留在数据里，不算。 */
function listUsableRoadPaths({
  roads,
  constructions,
  serverNow,
}: LineMaintenanceInput): number[][] {
  const demolishing = constructions.filter(
    ({ kind, undoUntil }) => kind === 'demolish' && undoUntil >= serverNow,
  );
  const demolishingIds = new Set(demolishing.map(({ objectId }) => objectId));
  return roads
    .filter(({ id, grade }) => grade !== 'highway' && !demolishingIds.has(id))
    .map(({ tiles }) => tiles);
}

/** 报了暂停、但各站其实都在同一片相通的路上的公交线。 */
function listFalselySuspendedBusLines(
  operating: readonly SyncTransitLine[],
  input: LineMaintenanceInput,
): SyncTransitLine[] {
  const suspended = operating.filter((line) => line.mode === 'bus' && line.suspended);
  if (suspended.length === 0) return [];
  const component = labelConnectedRoadTiles(listUsableRoadPaths(input));
  return suspended.filter(({ stops }) => {
    const labels = new Set(stops.map((stop) => component[stop] ?? 0));
    return labels.size === 1 && !labels.has(0);
  });
}

/** 相邻两站之间直着走最少要经过的格数，环线含回到第一站的一段。 */
function sumStopDistances({ stops, loop }: SyncTransitLine): number {
  let total = 0;
  forEachPathEdge(loop ? [...stops, ...stops.slice(0, 1)] : stops, (from, to) => {
    total += Math.max(Math.abs((from & 255) - (to & 255)), Math.abs((from >> 8) - (to >> 8)));
  });
  return total;
}

function listBilledObjects(
  operating: readonly SyncTransitLine[],
  objects: readonly SyncFacilityObject[],
): readonly SyncFacilityObject[] {
  const metro = operating.filter(({ mode }) => mode === 'metro');
  const running = new Set(metro.filter((l) => !l.suspended).flatMap(({ stops }) => stops));
  const idle = new Set(metro.filter((l) => l.suspended).flatMap(({ stops }) => stops));
  return objects.filter((object) => {
    if (!isMetroStationFacility(object)) return true;
    const stop = tileIndexOf(object.anchorX, object.anchorY);
    return running.has(stop) || !idle.has(stop);
  });
}

/** 算出线路维护费；几条线共用的站只收一次，改线中的按原来的走向收。 */
export function computeLineMaintenance(input: LineMaintenanceInput): LineMaintenance {
  const { lines, objects, config } = input;
  const operating = lines.filter(({ status }) => status !== 'constructing');
  if (operating.length === 0) return { daily: 0, billedObjects: objects };
  const falselySuspended = listFalselySuspendedBusLines(operating, input);
  // 瞒报的线走向不可信，只算它的站，长度另按站距计
  const { dailyBusLines, dailyBusStops, dailyMetroLines } = computeTransitMaintenance(
    [...operating, ...falselySuspended.map((line) => ({ ...line, suspended: false, path: [] }))],
    config,
  );
  const hiddenLength = falselySuspended.reduce((sum, line) => sum + sumStopDistances(line), 0);
  return {
    daily:
      dailyBusLines +
      dailyBusStops +
      dailyMetroLines +
      hiddenLength * config.money.transportInfra.busLine.dailyMaintenance,
    billedObjects: listBilledObjects(operating, objects),
  };
}
