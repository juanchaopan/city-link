/** 已核工程的了结：判断工程是否已经体现在对象上，撤销窗口过了就清掉；以及把广告加速换算到对象上。 */

import type {
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import { normalizeTransportHubSubtype } from './facility-catalog';
import { encodeRoadLevelCode } from './road-geometry';
import { isZoneUndoWindowConstruction } from './sync-construction-cancel';
import type { HeldUpgrades } from './sync-held-upgrades';
import { listStationsFundedBy } from './sync-transit-construction';
import { addCostById } from './sync-verify-types';
import type { VerifiedFacilityUpgradeRollback } from './verified-codec';

/** 判断道路改建工程是否已经体现在道路等级上。 */
export function isSettledRoadUpgrade(
  c: SyncConstruction,
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
): boolean {
  if (c.kind !== 'upgrade') return false;
  const road = roadsMap.get(c.objectId);
  if (!road) return false;
  return encodeRoadLevelCode(road.grade, road.elevated) === c.toLevel;
}

function isSettledFacilityUpgrade(
  c: SyncConstruction,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): boolean {
  if (c.kind !== 'upgrade') return false;
  const obj = objectsMap.get(c.objectId);
  if (obj?.status !== 'active') return false;
  if (obj.level === c.toLevel) return true;
  return (
    obj.kind === 'transport_facility' &&
    normalizeTransportHubSubtype(obj.subtype, obj.level) === 'internationalAirport'
  );
}

function isSettledLineWork(
  c: SyncConstruction,
  linesMap: ReadonlyMap<number, SyncTransitLine>,
): boolean {
  const line = linesMap.get(c.objectId);
  return (
    line !== undefined &&
    c.kind !== 'demolish' &&
    line.status !== 'constructing' &&
    line.status !== 'upgrading'
  );
}

/** 删掉已经完工、撤销窗口也过了的工程；`held` 里还没到完工时刻的改建留着。 */
export function pruneExpiredSettledConstructions(
  constructionsMap: Map<number, SyncConstruction>,
  entityMaps: {
    objectsMap: ReadonlyMap<number, SyncFacilityObject>;
    roadsMap: ReadonlyMap<number, SyncRoadSegment>;
    railsMap: ReadonlyMap<number, SyncRailSegment>;
    linesMap: ReadonlyMap<number, SyncTransitLine>;
  },
  held: HeldUpgrades,
  serverNow: number,
): void {
  for (const [id, c] of constructionsMap.entries()) {
    if (
      serverNow > c.undoUntil &&
      !held.has(id) &&
      (isSettledRoadUpgrade(c, entityMaps.roadsMap) ||
        isSettledFacilityUpgrade(c, entityMaps.objectsMap) ||
        isSettledLineWork(c, entityMaps.linesMap) ||
        isZoneUndoWindowConstruction(c, entityMaps))
    ) {
      constructionsMap.delete(id);
    }
  }
}

/** 一段路上已经体现在等级里的改建工程。 */
export function listSettledRoadUpgrades(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  road: SyncRoadSegment,
): SyncConstruction[] {
  const level = encodeRoadLevelCode(road.grade, road.elevated);
  return [...constructionsMap.values()].filter(
    ({ objectId, kind, toLevel }) =>
      objectId === road.id && kind === 'upgrade' && toLevel === level,
  );
}

/** 删掉找不到对应工程或设施的升级回滚记录；升级已经完工、过了撤销窗口的，连同工程一起删掉。 */
export function pruneOrphanedFacilityUpgradeRollbacks(
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>,
  constructionsMap: Map<number, SyncConstruction>,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  serverNow: number,
): void {
  for (const [cId, rb] of upgradeRollbacksMap.entries()) {
    const c = constructionsMap.get(cId);
    const expiredSettled =
      c !== undefined && serverNow > c.undoUntil && isSettledFacilityUpgrade(c, objectsMap);
    if (
      c?.kind !== 'upgrade' ||
      c.objectId !== rb.facilityId ||
      !objectsMap.has(rb.facilityId) ||
      expiredSettled
    ) {
      upgradeRollbacksMap.delete(cId);
      if (expiredSettled) {
        constructionsMap.delete(cId);
      }
    }
  }
}

function mapConstructionTargets(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  upserts: readonly SyncConstruction[],
  cancelledIdSet: ReadonlySet<number>,
): Map<number, number> {
  const targetByConstructionId = new Map<number, number>();
  for (const c of constructionsMap.values()) {
    targetByConstructionId.set(c.id, c.objectId);
  }
  for (const raw of upserts) {
    if (!cancelledIdSet.has(raw.id) && !targetByConstructionId.has(raw.id)) {
      targetByConstructionId.set(raw.id, raw.objectId);
    }
  }
  return targetByConstructionId;
}

/**
 * 广告加速按工程记，这里换算成每个对象一共加速了多少秒。
 * 线路工程的加速也算到它出钱建的站上；`objects` 要包含本批新报的设施。
 */
export function collectDedupedObjectSpeedupSec(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  upserts: readonly SyncConstruction[],
  cancelledIdSet: ReadonlySet<number>,
  adSpeedups: Readonly<Record<number, number>>,
  objects: ReadonlyMap<number, SyncFacilityObject>,
): Map<number, number> {
  const byObjectId = new Map<number, number>();
  const targets = mapConstructionTargets(constructionsMap, upserts, cancelledIdSet);
  for (const [constructionId, objectId] of targets) {
    const sec = Object.hasOwn(adSpeedups, constructionId) ? (adSpeedups[constructionId] ?? 0) : 0;
    if (sec <= 0) continue;
    addCostById(byObjectId, objectId, sec);
    if (objects.has(objectId)) continue;
    for (const { id } of listStationsFundedBy(constructionId, objects)) {
      addCostById(byObjectId, id, sec);
    }
  }
  return byObjectId;
}
