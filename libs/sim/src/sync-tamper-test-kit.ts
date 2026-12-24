/** 防作弊测试共用的帮手：直接拼出要上报的对象和工程，客户端每次都声称赚了很多钱。 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import { connectServer, makeChanges, rebuildFromChanges, verifyChanges } from './sync-test-kit';
import type { ServerCity, VerifyOptions } from './sync-test-kit';
import type { VerifySyncBatchResult } from './sync-verify';
import { tileIndexOf } from './terrain-view';
import { createTransitTestCity, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const CLAIMED_MONEY = 1_000_000_000_000;

/** 上报的数字全由测试决定的客户端，和服务端认下的结果。 */
export interface TamperedCity {
  readonly city: TransitTestCity;
  readonly server: ServerCity;
  /** 到现在为止服务端认下的净收入，花钱为负。 */
  net: number;
}

/** 从一座空城开始。 */
export function createTamperedCity(level = 8): TamperedCity {
  const city = createTransitTestCity(level);
  return { city, server: connectServer(city), net: 0 };
}

/** 上报一批改动，服务端收下结果。 */
export function report(
  target: TamperedCity,
  changes: Partial<SyncChanges>,
  options: Omit<VerifyOptions, 'moneyDelta'> = {},
): VerifySyncBatchResult {
  const { city, server } = target;
  const result = verifyChanges(city, server, changes, { ...options, moneyDelta: CLAIMED_MONEY });
  target.net += result.nextMoney - server.money;
  server.verified = result.nextVerifiedState;
  server.money = result.nextMoney;
  if (!options.partsLeft) server.lastSyncAt = city.now;
  return result;
}

/** 用和已核数据内容一样的完整存档重建服务端数据；每个工程仍声称付了很多钱。 */
export function rebuildFromSave({ city, server }: TamperedCity): void {
  const { roads, rails, objects, transitLines, constructions } = server.verified;
  const changes = makeChanges({
    ...{ roadsUpsert: roads, railsUpsert: rails, objectsUpsert: objects },
    ...(transitLines && { transitLinesUpsert: transitLines }),
    constructionsUpsert: constructions,
  });
  server.verified = rebuildFromChanges(city, changes, server.money).verifiedState;
}

/** 过一段时间。 */
export function wait({ city }: TamperedCity, seconds: number): void {
  city.now += seconds * 1_000;
}

export function cancelIds(...cancelledIds: number[]): Pick<SyncChanges, 'constructionsCancel'> {
  return { constructionsCancel: { cancelledIds, clientCancelledBorderConstructionIds: [] } };
}

/** 声称付了很多钱的工程；服务端只认实际收到的。 */
export function makeWork(
  { city }: Pick<TamperedCity, 'city'>,
  id: number,
  objectId: number,
  extra: Partial<SyncConstruction> = {},
): SyncConstruction {
  return {
    id,
    objectId,
    kind: 'build',
    fromLevel: 0,
    toLevel: 1,
    paid: CLAIMED_MONEY,
    startedAt: city.now,
    finishAt: city.now,
    undoUntil: city.now + 10_000,
    ...extra,
  };
}

export function makeRail(id: number, ...points: readonly Point[]): SyncRailSegment {
  const tiles = traceTiles(...points);
  return { id, tiles, length: tiles.length };
}

export function makeRoad(
  id: number,
  grade: SyncRoadSegment['grade'],
  ...points: readonly Point[]
): SyncRoadSegment {
  return { ...makeRail(id, ...points), grade, elevated: false };
}

export function makeStation(
  { city }: Pick<TamperedCity, 'city'>,
  id: number,
  [anchorX, anchorY]: Point,
): SyncFacilityObject {
  return {
    id,
    kind: 'metro_station',
    subtype: 'metro_station',
    level: 1,
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    status: 'constructing',
    startedAt: city.now,
    finishAt: city.now + 600_000,
  };
}

/** 一条免费的公交线：报成暂停，不用真的有路。 */
export function makeFreeBus(
  { city }: Pick<TamperedCity, 'city'>,
  id: number,
  number: number,
): SyncTransitLine {
  return {
    id,
    mode: 'bus',
    number,
    loop: false,
    stops: [tileIndexOf(1, 1), tileIndexOf(5, 1)],
    path: [],
    suspended: true,
    status: 'constructing',
    startedAt: city.now,
    finishAt: city.now + 5_000,
  };
}

export function makeMetro(
  { city }: Pick<TamperedCity, 'city'>,
  id: number,
  points: readonly Point[],
  stops: readonly Point[],
): SyncTransitLine {
  return {
    id,
    mode: 'metro',
    number: 1,
    loop: false,
    stops: stops.map(([x, y]) => tileIndexOf(x, y)),
    path: traceTiles(...points),
    suspended: false,
    status: 'constructing',
    startedAt: city.now,
    finishAt: city.now + 3_600_000,
  };
}
