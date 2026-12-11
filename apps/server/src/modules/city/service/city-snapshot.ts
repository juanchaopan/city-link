import {
  MAX_NEIGHBOR_TRUNK_LINES,
  MAX_NEIGHBOR_TRUNK_POINTS,
  MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
  type CitySyncRequest,
  type NeighborTrunkLine,
  type NeighborTrunkPoint,
} from '@city-link/protocol';
import type { VerifiedCityState } from '@city-link/sim';
import type { CityDoc, CitySnapshotDoc } from '../repository/city-repository';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;

function tileIndexToPoint(tileIndex: number): NeighborTrunkPoint | null {
  if (!Number.isInteger(tileIndex) || tileIndex < 0 || tileIndex >= MAP_TILE_COUNT) {
    return null;
  }
  return {
    x: tileIndex % MAP_GRID_SIZE,
    y: Math.floor(tileIndex / MAP_GRID_SIZE),
  };
}

function isAdjacentTile(a: NeighborTrunkPoint, b: NeighborTrunkPoint): boolean {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= 1;
}

/** 按切比雪夫距离 <= 1 切分连续段，过滤跨图跳变孤点。 */
function splitContiguousTileRuns(tiles: readonly number[]): NeighborTrunkPoint[][] {
  const runs: NeighborTrunkPoint[][] = [];
  let current: NeighborTrunkPoint[] = [];

  const flush = (): void => {
    if (current.length >= 2) {
      runs.push(current);
    }
    current = [];
  };

  for (const tileIndex of tiles) {
    const pt = tileIndexToPoint(tileIndex);
    if (!pt) {
      flush();
      continue;
    }
    const prev = current[current.length - 1];
    if (prev && !isAdjacentTile(prev, pt)) {
      flush();
    }
    current.push(pt);
  }
  flush();
  return runs;
}

function isCollinearSameDirection(
  prev: NeighborTrunkPoint,
  mid: NeighborTrunkPoint,
  next: NeighborTrunkPoint,
): boolean {
  const dx1 = mid.x - prev.x;
  const dy1 = mid.y - prev.y;
  const dx2 = next.x - mid.x;
  const dy2 = next.y - mid.y;
  return dx1 * dy2 === dy1 * dx2 && dx1 * dx2 + dy1 * dy2 > 0;
}

function simplifyPolyline(rawPoints: readonly NeighborTrunkPoint[]): NeighborTrunkPoint[] {
  const out: NeighborTrunkPoint[] = [];
  for (const pt of rawPoints) {
    const last = out[out.length - 1];
    if (last?.x === pt.x && last.y === pt.y) continue;
    const prev = out[out.length - 2];
    if (prev && last && isCollinearSameDirection(prev, last, pt)) {
      out[out.length - 1] = pt;
      continue;
    }
    out.push(pt);
  }
  return out;
}

/** 将折线点数均匀降采样到不超过 maxPoints（保留起止点）。 */
export function capPolylinePoints(
  points: readonly NeighborTrunkPoint[],
  maxPoints: number,
): NeighborTrunkPoint[] {
  if (points.length <= maxPoints) {
    return [...points];
  }
  const result: NeighborTrunkPoint[] = [];
  const lastIdx = points.length - 1;
  for (let i = 0; i < maxPoints; i += 1) {
    const srcIdx = Math.round((i * lastIdx) / (maxPoints - 1));
    const pt = points[srcIdx];
    if (pt) result.push(pt);
  }
  return result;
}

function appendTrunkLinesForTiles(
  kind: NeighborTrunkLine['kind'],
  tiles: readonly number[],
  lines: NeighborTrunkLine[],
  remainingPoints: number,
): number {
  let budget = remainingPoints;
  for (const run of splitContiguousTileRuns(tiles)) {
    if (lines.length >= MAX_NEIGHBOR_TRUNK_LINES || budget < 2) {
      return budget;
    }
    const simplified = simplifyPolyline(run);
    if (simplified.length < 2) continue;
    const capped = capPolylinePoints(simplified, Math.min(MAX_NEIGHBOR_TRUNK_POINTS, budget));
    lines.push({ kind, points: capped });
    budget -= capped.length;
  }
  return budget;
}

/** 按条数（128）、单条点数（256）与单城总点数（1024）上限裁剪已存快照干线列表。 */
export function capSnapshotTrunkLines(
  trunkLines: readonly NeighborTrunkLine[],
): NeighborTrunkLine[] {
  const result: NeighborTrunkLine[] = [];
  let remainingPoints = MAX_NEIGHBOR_TRUNK_TOTAL_POINTS;
  for (const line of trunkLines) {
    if (result.length >= MAX_NEIGHBOR_TRUNK_LINES || remainingPoints < 2) break;
    if (line.points.length < 2) continue;
    const capped = capPolylinePoints(
      line.points,
      Math.min(MAX_NEIGHBOR_TRUNK_POINTS, remainingPoints),
    );
    result.push({ kind: line.kind, points: capped });
    remainingPoints -= capped.length;
  }
  return result;
}

/** 从已核城市状态提取高速与铁路干线折线：拆除非相邻跳变并严守 128 条 / 1024 总点数预算。 */
export function extractTrunkLinesFromVerified(verified: VerifiedCityState): NeighborTrunkLine[] {
  const lines: NeighborTrunkLine[] = [];
  let remainingPoints = MAX_NEIGHBOR_TRUNK_TOTAL_POINTS;

  const highways = verified.roads
    .filter((road) => road.grade === 'highway')
    .sort((a, b) => a.id - b.id);
  for (const road of highways) {
    if (lines.length >= MAX_NEIGHBOR_TRUNK_LINES || remainingPoints < 2) return lines;
    remainingPoints = appendTrunkLinesForTiles('highway', road.tiles, lines, remainingPoints);
  }

  const rails = [...verified.rails].sort((a, b) => a.id - b.id);
  for (const rail of rails) {
    if (lines.length >= MAX_NEIGHBOR_TRUNK_LINES || remainingPoints < 2) return lines;
    remainingPoints = appendTrunkLinesForTiles('rail', rail.tiles, lines, remainingPoints);
  }
  return lines;
}

function arePointsEqual(
  a: readonly NeighborTrunkPoint[],
  b: readonly NeighborTrunkPoint[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.x !== b[i]?.x || a[i]?.y !== b[i]?.y) return false;
  }
  return true;
}

/** 比较两份干线折线列表是否完全一致，用于避免无干线变更时重复写 city_snapshot。 */
export function areTrunkLinesEqual(
  a: readonly NeighborTrunkLine[],
  b: readonly NeighborTrunkLine[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (left.kind !== right.kind || !arePointsEqual(left.points, right.points)) return false;
  }
  return true;
}

/** 构造新建城/入住时的初始 city_snapshot 文档（sync_seq = 0，空干线）。 */
export function buildInitialCitySnapshot(city: CityDoc, avatarId: number): CitySnapshotDoc {
  return {
    id: city.id,
    city_id: city.id,
    region_id: city.region_id,
    sync_seq: 0,
    trunk_lines: [],
    name: city.name,
    level: city.level,
    avatar_id: avatarId,
    protected_until: city.protected_until,
    created_at: city.created_at,
  };
}

function hasCityMetaDiff(
  current: Pick<CityDoc, 'name' | 'level' | 'protected_until'>,
  previous: Pick<CityDoc, 'name' | 'level' | 'protected_until'>,
): boolean {
  return (
    current.name !== previous.name ||
    current.level !== previous.level ||
    current.protected_until !== previous.protected_until
  );
}

function isSnapshotMetaChanged(
  city: CityDoc,
  avatarId: number,
  existingSnapshot: CitySnapshotDoc | null | undefined,
  prevCity?: Pick<CityDoc, 'name' | 'level' | 'protected_until'>,
): boolean {
  if (prevCity && hasCityMetaDiff(city, prevCity)) {
    return true;
  }
  if (existingSnapshot === null) return true;
  if (existingSnapshot === undefined) return false;
  return hasCityMetaDiff(city, existingSnapshot) || existingSnapshot.avatar_id !== avatarId;
}

/** 在名称/等级/保护期/头像变化、干线变化、重建基线或补做未完盖章写入时构造待写入的 city_snapshot。 */
export function buildPlannedCitySnapshot(params: {
  city: CityDoc;
  avatarId: number;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  nextVerified: VerifiedCityState;
  hadPendingPostCommit: boolean;
  existingSnapshot?: CitySnapshotDoc | null;
  prevCity?: Pick<CityDoc, 'name' | 'level' | 'protected_until'>;
}): CitySnapshotDoc | null {
  const {
    city,
    avatarId,
    request,
    prevVerified,
    nextVerified,
    hadPendingPostCommit,
    existingSnapshot,
    prevCity,
  } = params;
  const metaChanged = isSnapshotMetaChanged(city, avatarId, existingSnapshot, prevCity);
  const forceUpdate = hadPendingPostCommit || request.baselineRebuild !== undefined || metaChanged;
  const hasNetworkInput =
    request.changes.roadsUpsert.length > 0 ||
    request.changes.roadsRemove.length > 0 ||
    request.changes.railsUpsert.length > 0 ||
    request.changes.railsRemove.length > 0;
  if (!forceUpdate && !hasNetworkInput) {
    return null;
  }
  const nextTrunkLines = extractTrunkLinesFromVerified(nextVerified);
  if (!forceUpdate) {
    const prevTrunkLines = extractTrunkLinesFromVerified(prevVerified);
    if (areTrunkLinesEqual(prevTrunkLines, nextTrunkLines)) {
      return null;
    }
  }
  return {
    id: city.id,
    city_id: city.id,
    region_id: city.region_id,
    sync_seq: city.sync_seq + 1,
    trunk_lines: nextTrunkLines,
    name: city.name,
    level: city.level,
    avatar_id: avatarId,
    protected_until: city.protected_until,
    created_at: city.created_at,
  };
}
