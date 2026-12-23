/** 找出外观或人数变了的楼，登记要重画的格子、升星闪光和要上报的增量。 */

import type { DensityTier, ObjectStatus, SyncBuilding } from '@city-link/protocol';
import {
  type BalanceConfig,
  type CitySimState,
  getNonActiveBuildingsCache,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
import type { ActiveFlashEntry } from './city-render-snapshot';
import {
  buildEmployerWorkersByEduMap,
  hasActiveVocationalCollege,
  projectEmployedJobsByStars,
} from './city-sim-helpers';
import { type CompletionFlashItem, STAR_UPGRADE_FLASH_DURATION_MS } from './city-sim-types';
import {
  type FourTierCounts,
  projectBufferedEmployedJobs,
  pushUniqueBuildingUpsert,
  type TickSyncBuffers,
} from './tick-sync-buffers';

/** 上次上报时一栋楼的外观和人数。 */
export interface TrackedBuildingMeta {
  readonly stars: number;
  readonly visualStars: number;
  readonly density: DensityTier;
  readonly status: ObjectStatus;
  readonly residents: Readonly<FourTierCounts>;
  readonly jobs: Readonly<FourTierCounts>;
}

/** 比较楼的变化要读写的会话数据。 */
export interface BuildingChangeTarget {
  readonly config: BalanceConfig;
  readonly starFlashes: ActiveFlashEntry[];
  readonly knownBuildings: Map<number, TrackedBuildingMeta>;
  state: CitySimState;
}

/** 楼的变化记到这里。 */
export interface BuildingChanges {
  readonly dirtyTiles: number[];
  readonly newStarFlashes: CompletionFlashItem[];
  readonly buf: TickSyncBuffers;
}

/** 收集矩形占地涉及的所有格索引。 */
export function collectTilesForRect(rect: {
  anchorX: number;
  anchorY: number;
  width: number;
  depth: number;
}): number[] {
  const tiles: number[] = [];
  for (let dy = 0; dy < rect.depth; dy += 1) {
    const y = rect.anchorY + dy;
    if (y < 0 || y >= SIM_MAP_SIZE) continue;
    for (let dx = 0; dx < rect.width; dx += 1) {
      const x = rect.anchorX + dx;
      if (x < 0 || x >= SIM_MAP_SIZE) continue;
      tiles.push(tileIndexOf(x, y, SIM_MAP_SIZE));
    }
  }
  return tiles;
}

/** 在一组格子上开始一次金色闪光；没有格子时不闪。 */
export function startFlash(
  list: ActiveFlashEntry[],
  objectId: number,
  tiles: readonly number[],
  period: { readonly startedAtMs: number; readonly durationMs: number },
): CompletionFlashItem[] {
  if (tiles.length === 0) return [];
  const { startedAtMs, durationMs } = period;
  const entry = { objectId, tiles, startedAtMs, expiresAtMs: startedAtMs + durationMs };
  list.push(entry);
  return [{ ...entry, intensity: 1 }];
}

/** 让一栋楼闪一下升星的金光。 */
export function startStarUpgradeFlash(
  target: BuildingChangeTarget,
  b: SyncBuilding,
  simNowMs: number,
): CompletionFlashItem[] {
  return startFlash(target.starFlashes, b.id, collectTilesForRect(b), {
    startedAtMs: simNowMs,
    durationMs: STAR_UPGRADE_FLASH_DURATION_MS,
  });
}

/** 记下一栋楼现在的样子，下次和它比。 */
export function trackBuilding(
  target: BuildingChangeTarget,
  b: SyncBuilding,
  jobs: Readonly<FourTierCounts>,
): void {
  target.knownBuildings.set(b.id, {
    stars: b.stars,
    visualStars: target.state.buildingRuntime.get(b.id)?.visualStars ?? b.stars,
    density: b.density,
    status: b.status,
    residents: [...b.residentsByEdu],
    jobs: [...jobs],
  });
}

/** 重新记下全城每栋楼的样子。 */
export function syncKnownBuildings(target: BuildingChangeTarget): void {
  const { state } = target;
  target.knownBuildings.clear();
  const workersByEdu = buildEmployerWorkersByEduMap(state);
  const hasVocational = hasActiveVocationalCollege(state, target.config);
  for (const b of state.buildings.values()) {
    trackBuilding(target, b, projectEmployedJobsByStars(b, workersByEdu, hasVocational));
  }
}

/** 登记一栋要上报的楼，并记下它现在的样子。 */
export function reportBuilding(
  target: BuildingChangeTarget,
  b: SyncBuilding,
  buf: TickSyncBuffers,
  employedJobs?: Readonly<FourTierCounts>,
): void {
  const jobs = pushUniqueBuildingUpsert(target.state, buf, b, target.config, employedJobs);
  trackBuilding(target, b, jobs);
}

function areCountsEqual(a: Readonly<FourTierCounts>, b: Readonly<FourTierCounts>): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function hasLookChanged(b: SyncBuilding, visualStars: number, prev: TrackedBuildingMeta): boolean {
  return (
    b.stars !== prev.stars ||
    visualStars !== prev.visualStars ||
    b.density !== prev.density ||
    b.status !== prev.status
  );
}

function hasCountsChanged(
  b: SyncBuilding,
  jobs: Readonly<FourTierCounts>,
  prev: TrackedBuildingMeta,
): boolean {
  return !areCountsEqual(b.residentsByEdu, prev.residents) || !areCountsEqual(jobs, prev.jobs);
}

function diffHourlyBuilding(
  target: BuildingChangeTarget,
  b: SyncBuilding,
  simNowMs: number,
  { dirtyTiles, newStarFlashes, buf }: BuildingChanges,
): void {
  const jobs = projectBufferedEmployedJobs(target.state, buf, b, target.config);
  const prev = target.knownBuildings.get(b.id);
  const visualStars = target.state.buildingRuntime.get(b.id)?.visualStars ?? b.stars;
  if (prev && (b.stars > prev.stars || visualStars > prev.visualStars)) {
    newStarFlashes.push(...startStarUpgradeFlash(target, b, simNowMs));
  }
  const looksChanged = !prev || hasLookChanged(b, visualStars, prev);
  if (looksChanged) dirtyTiles.push(...collectTilesForRect(b));
  if (looksChanged || hasCountsChanged(b, jobs, prev)) reportBuilding(target, b, buf, jobs);
}

/** 整点推进后，找出外观或人数变了的楼。 */
export function applyHourlyBuildingChanges(
  target: BuildingChangeTarget,
  simNowMs: number,
  changes: BuildingChanges,
): void {
  const { state, knownBuildings } = target;
  for (const b of state.buildings.values()) diffHourlyBuilding(target, b, simNowMs, changes);
  if (knownBuildings.size === state.buildings.size) return;
  for (const id of [...knownBuildings.keys()]) {
    if (!state.buildings.has(id)) knownBuildings.delete(id);
  }
}

/** 登记这一帧刚开始清退的楼；有新清退的楼时返回 true。 */
export function reportVacatingTransitions(
  target: BuildingChangeTarget,
  buf: TickSyncBuffers,
): boolean {
  const started = getNonActiveBuildingsCache(target.state).vacating.filter(
    ({ id }) => target.knownBuildings.get(id)?.status !== 'vacating',
  );
  for (const b of started) reportBuilding(target, b, buf);
  return started.length > 0;
}
