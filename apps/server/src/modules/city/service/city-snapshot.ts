import {
  MAX_NEIGHBOR_TRUNK_LINES,
  MAX_NEIGHBOR_TRUNK_POINTS,
  type CitySyncRequest,
  type NeighborTrunkLine,
  type NeighborTrunkPoint,
} from '@city-link/protocol';
import type { VerifiedCityState } from '@city-link/sim';
import type { CityDoc, CitySnapshotDoc } from '../repository/city-repository';

const MAP_GRID_SIZE = 256;

function tileIndexToPoint(tileIndex: number): NeighborTrunkPoint {
  return {
    x: tileIndex % MAP_GRID_SIZE,
    y: Math.floor(tileIndex / MAP_GRID_SIZE),
  };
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

function capPolylinePoints(points: readonly NeighborTrunkPoint[]): NeighborTrunkPoint[] {
  if (points.length <= MAX_NEIGHBOR_TRUNK_POINTS) {
    return [...points];
  }
  const result: NeighborTrunkPoint[] = [];
  const lastIdx = points.length - 1;
  for (let i = 0; i < MAX_NEIGHBOR_TRUNK_POINTS; i += 1) {
    const srcIdx = Math.round((i * lastIdx) / (MAX_NEIGHBOR_TRUNK_POINTS - 1));
    const pt = points[srcIdx];
    if (pt) result.push(pt);
  }
  return result;
}

function tilesToTrunkLine(
  kind: NeighborTrunkLine['kind'],
  tiles: readonly number[],
): NeighborTrunkLine | null {
  if (tiles.length < 2) return null;
  const simplified = simplifyPolyline(tiles.map(tileIndexToPoint));
  if (simplified.length < 2) return null;
  return { kind, points: capPolylinePoints(simplified) };
}

/** 从已核城市状态提取高速公路（grade='highway'）与铁路（rails）干线折线，最多 128 条。 */
export function extractTrunkLinesFromVerified(verified: VerifiedCityState): NeighborTrunkLine[] {
  const lines: NeighborTrunkLine[] = [];
  const highways = verified.roads
    .filter((road) => road.grade === 'highway')
    .sort((a, b) => a.id - b.id);
  for (const road of highways) {
    if (lines.length >= MAX_NEIGHBOR_TRUNK_LINES) return lines;
    const line = tilesToTrunkLine('highway', road.tiles);
    if (line) lines.push(line);
  }
  const rails = [...verified.rails].sort((a, b) => a.id - b.id);
  for (const rail of rails) {
    if (lines.length >= MAX_NEIGHBOR_TRUNK_LINES) return lines;
    const line = tilesToTrunkLine('rail', rail.tiles);
    if (line) lines.push(line);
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

/** 仅在干线发生变化、重建基线或补做未完盖章写入时构造待写入的 city_snapshot。 */
export function buildPlannedCitySnapshot(params: {
  city: CityDoc;
  avatarId: number;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  nextVerified: VerifiedCityState;
  hadPendingPostCommit: boolean;
}): CitySnapshotDoc | null {
  const { city, avatarId, request, prevVerified, nextVerified, hadPendingPostCommit } = params;
  const hasNetworkInput =
    request.changes.roadsUpsert.length > 0 ||
    request.changes.roadsRemove.length > 0 ||
    request.changes.railsUpsert.length > 0 ||
    request.changes.railsRemove.length > 0;
  if (!hadPendingPostCommit && !request.baselineRebuild && !hasNetworkInput) {
    return null;
  }
  const nextTrunkLines = extractTrunkLinesFromVerified(nextVerified);
  if (!hadPendingPostCommit && !request.baselineRebuild) {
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
