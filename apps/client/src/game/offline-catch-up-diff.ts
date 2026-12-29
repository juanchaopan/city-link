/** 对比离线补算前后的城市状态，生成要随同步上报的增量变化。 */

import type {
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import {
  type BalanceConfig,
  buildDeltaZonePatches,
  type CitySaveData,
  type CitySimState,
  type SimSchedulerEvent,
  snapshotCitySimState,
} from '@city-link/sim';
import {
  buildEmployerWorkersByEduMap,
  hasActiveVocationalCollege,
  projectEmployedJobsByStars,
} from './city-sim-helpers';
import { createTickSyncBuffers, finalizeTickSyncChanges } from './tick-sync-buffers';

function areNumbersEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSameRoad(a: SyncRoadSegment, b: SyncRoadSegment): boolean {
  return (
    a.grade === b.grade &&
    a.elevated === b.elevated &&
    a.length === b.length &&
    areNumbersEqual(a.tiles, b.tiles)
  );
}

function isSameRail(a: SyncRailSegment, b: SyncRailSegment): boolean {
  return a.length === b.length && areNumbersEqual(a.tiles, b.tiles);
}

function isSameFacility(a: SyncFacilityObject, b: SyncFacilityObject): boolean {
  return (
    a.kind === b.kind &&
    a.subtype === b.subtype &&
    a.level === b.level &&
    a.anchorX === b.anchorX &&
    a.anchorY === b.anchorY &&
    a.width === b.width &&
    a.depth === b.depth &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.finishAt === b.finishAt
  );
}

function isSameTransitLine(a: SyncTransitLine, b: SyncTransitLine): boolean {
  return (
    a.mode === b.mode &&
    a.number === b.number &&
    a.loop === b.loop &&
    a.suspended === b.suspended &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.finishAt === b.finishAt &&
    areNumbersEqual(a.stops, b.stops) &&
    areNumbersEqual(a.path, b.path)
  );
}

function isSameBuildingPlacement(a: SyncBuilding, b: SyncBuilding): boolean {
  return (
    a.type === b.type &&
    a.anchorX === b.anchorX &&
    a.anchorY === b.anchorY &&
    a.width === b.width &&
    a.depth === b.depth &&
    a.doorRoadId === b.doorRoadId &&
    a.category === b.category &&
    a.variant === b.variant
  );
}

function isSameBuilding(
  a: SyncBuilding,
  b: SyncBuilding,
  projectedJobs: readonly [number, number, number, number],
): boolean {
  return (
    isSameBuildingPlacement(a, b) &&
    a.density === b.density &&
    a.stars === b.stars &&
    a.status === b.status &&
    a.statusSince === b.statusSince &&
    areNumbersEqual(a.residentsByEdu, b.residentsByEdu) &&
    areNumbersEqual(a.jobsByStars, projectedJobs)
  );
}

function diffById<T extends { readonly id: number }>(
  before: readonly T[],
  after: readonly T[],
  isSame: (prev: T, next: T) => boolean,
  clone: (item: T) => T,
): { readonly upsert: T[]; readonly remove: number[] } {
  const beforeMap = new Map(before.map((item) => [item.id, item]));
  const afterIds = new Set<number>();
  const upsert: T[] = [];
  for (const next of after) {
    afterIds.add(next.id);
    const prev = beforeMap.get(next.id);
    if (!prev || !isSame(prev, next)) {
      upsert.push(clone(next));
    }
  }
  const remove: number[] = [];
  for (const prev of before) {
    if (!afterIds.has(prev.id)) remove.push(prev.id);
  }
  return { upsert, remove };
}

function diffBuildings(
  before: readonly SyncBuilding[],
  state: CitySimState,
  config: BalanceConfig,
): { readonly upsert: SyncBuilding[]; readonly remove: number[] } {
  const beforeMap = new Map(before.map((b) => [b.id, b]));
  const workersByEdu = buildEmployerWorkersByEduMap(state);
  const hasVocational = hasActiveVocationalCollege(state, config);
  const upsert: SyncBuilding[] = [];
  for (const next of state.buildings.values()) {
    const projectedJobs = projectEmployedJobsByStars(next, workersByEdu, hasVocational);
    const prev = beforeMap.get(next.id);
    if (!prev || !isSameBuilding(prev, next, projectedJobs)) {
      upsert.push({
        ...next,
        residentsByEdu: [...next.residentsByEdu],
        jobsByStars: [...projectedJobs],
      });
    }
  }
  const remove: number[] = [];
  for (const prev of before) {
    if (!state.buildings.has(prev.id)) remove.push(prev.id);
  }
  return { upsert, remove };
}

function collectClearedZoneTiles(events: readonly SimSchedulerEvent[]): number[] {
  const tiles: number[] = [];
  for (const ev of events) {
    if (ev.type === 'zone_demolition_finalized') {
      tiles.push(...ev.clearedZoneTiles);
    }
  }
  return tiles;
}

/** 对比补算前存档与补算后城市状态，生成要随同步上报的增量变化；无变化时返回 null。 */
export function diffCatchUpSyncChanges(
  departureSave: CitySaveData,
  state: CitySimState,
  events: readonly SimSchedulerEvent[],
  config: BalanceConfig,
): Partial<SyncChanges> | null {
  const buf = createTickSyncBuffers();
  const afterSave = snapshotCitySimState(state);
  const roads = diffById(departureSave.roads, afterSave.roads, isSameRoad, (r) => ({
    ...r,
    tiles: [...r.tiles],
  }));
  buf.roadsUpsert.push(...roads.upsert);
  buf.roadsRemove.push(...roads.remove);

  const rails = diffById(departureSave.rails, [...state.rails.values()], isSameRail, (r) => ({
    ...r,
    tiles: [...r.tiles],
  }));
  buf.railsUpsert.push(...rails.upsert);
  buf.railsRemove.push(...rails.remove);

  const facilities = diffById(
    departureSave.objects,
    [...state.facilities.values()],
    isSameFacility,
    (f) => ({ ...f }),
  );
  buf.objectsUpsert.push(...facilities.upsert);
  buf.objectsRemove.push(...facilities.remove);

  const lines = diffById(
    departureSave.transitLines ?? [],
    [...state.transitLines.values()],
    isSameTransitLine,
    (l) => ({ ...l, stops: [...l.stops], path: [...l.path] }),
  );
  buf.transitLinesUpsert.push(...lines.upsert);
  buf.transitLinesRemove.push(...lines.remove);

  const buildings = diffBuildings(departureSave.buildings, state, config);
  buf.buildingsUpsert.push(...buildings.upsert);
  buf.buildingsRemove.push(...buildings.remove);

  const clearedZoneTiles = collectClearedZoneTiles(events);
  if (clearedZoneTiles.length > 0) {
    buf.zonePatches.push(...buildDeltaZonePatches(state, clearedZoneTiles));
  }

  return finalizeTickSyncChanges(buf);
}
