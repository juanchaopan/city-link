import type {
  BorderPortKind,
  EdgeDirection,
  SyncChanges,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  classifyRoadPath,
  getBorderInwardTileCoord,
  getBorderInwardTileIndex,
  getBorderTileCoord,
  getBorderTileIndex,
  isValidBorderCell,
  isWaterAt,
  oppositeEdge,
  validateFacilityTerrain,
  type SimTerrainView,
} from '@city-link/sim';
import type { MemoryServer } from '../memory';
import { decodeTerrainView } from '../modules/city/service/terrain-cache';

const EDGE_BY_DELTA: Readonly<Record<string, EdgeDirection>> = {
  '1,0': 'E',
  '-1,0': 'W',
  '0,1': 'S',
  '0,-1': 'N',
};

const MAX_STATION_SEARCH_DEPTH = 120;

export interface BuildableBorderCell {
  ourEdge: EdgeDirection;
  neighborEdge: EdgeDirection;
  cell: number;
  stationDepth: number;
  roadSideOffset: 2 | -1;
}

function resolveEdgeBetween(
  server: MemoryServer,
  fromSlotId: string,
  toSlotId: string,
): EdgeDirection {
  const fromSlot = server.database.slots.get(fromSlotId);
  const toSlot = server.database.slots.get(toSlotId);
  if (!fromSlot || !toSlot) throw new Error(`missing slot: ${fromSlotId} -> ${toSlotId}`);
  const edge =
    EDGE_BY_DELTA[`${String(toSlot.gx - fromSlot.gx)},${String(toSlot.gy - fromSlot.gy)}`];
  if (!edge) throw new Error(`slots are not adjacent: ${fromSlotId} -> ${toSlotId}`);
  return edge;
}

function resolveStationRect(
  edge: EdgeDirection,
  cell: number,
  innerDepth: number,
): { anchorX: number; anchorY: number; width: number; depth: number } {
  const pA =
    innerDepth === 0
      ? getBorderTileCoord(edge, cell)
      : getBorderInwardTileCoord(edge, cell, innerDepth);
  const pB = getBorderInwardTileCoord(edge, cell, innerDepth + 3);
  const anchorX = Math.min(pA.x, pB.x);
  const anchorY = Math.min(pA.y, pB.y);
  const isHorizontal = edge === 'E' || edge === 'W';
  return {
    anchorX,
    anchorY,
    width: isHorizontal ? 4 : 2,
    depth: isHorizontal ? 2 : 4,
  };
}

function buildStraightInwardTiles(edge: EdgeDirection, cell: number, maxDepth: number): number[] {
  const tiles: number[] = [];
  for (let d = maxDepth; d >= 1; d -= 1) {
    tiles.push(getBorderInwardTileIndex(edge, cell, d));
  }
  tiles.push(getBorderTileIndex(edge, cell));
  return tiles;
}

const EMPTY_ROAD_INFO = {
  hasGroundNormal: false,
  groundNormalDirMask: 0,
  hasGroundHighway: false,
  hasElevatedHighway: false,
};

function isPathPassableOnTerrain(view: SimTerrainView, tiles: readonly number[]): boolean {
  return classifyRoadPath({
    tiles,
    grade: 'highway',
    elevated: false,
    terrain: view,
    existingRoads: () => EMPTY_ROAD_INFO,
  }).valid;
}

function isBorderStripDryForHighway(
  view: SimTerrainView,
  edge: EdgeDirection,
  cell: number,
): boolean {
  for (let d = 0; d <= 4; d += 1) {
    const idx = d === 0 ? getBorderTileIndex(edge, cell) : getBorderInwardTileIndex(edge, cell, d);
    if (isWaterAt(view, idx)) return false;
  }
  return true;
}

function isRoadSidePassable(
  view: SimTerrainView,
  edge: EdgeDirection,
  cell: number,
  depth: number,
  offset: 2 | -1,
): boolean {
  const lat = cell + offset;
  if (lat < 1 || lat > 254) return false;
  const t1 = getBorderInwardTileIndex(edge, lat, depth);
  const t2 = getBorderInwardTileIndex(edge, lat, depth + 1);
  if (isWaterAt(view, t1) || isWaterAt(view, t2)) return false;
  return isPathPassableOnTerrain(view, [t1, t2]);
}

function findFlatStationPlacement(
  view: SimTerrainView,
  edge: EdgeDirection,
  cell: number,
): { stationDepth: number; roadSideOffset: 2 | -1 } | null {
  if (!isBorderStripDryForHighway(view, edge, cell)) return null;
  for (let depth = 2; depth <= MAX_STATION_SEARCH_DEPTH; depth += 1) {
    if (!validateFacilityTerrain(view, resolveStationRect(edge, cell, depth), 'flat_land').ok) {
      continue;
    }
    const sideOffset = isRoadSidePassable(view, edge, cell, depth, 2)
      ? 2
      : isRoadSidePassable(view, edge, cell, depth, -1)
        ? -1
        : null;
    if (sideOffset === null) continue;
    const railTiles = buildStraightInwardTiles(edge, cell, depth + 3);
    if (isPathPassableOnTerrain(view, railTiles)) {
      return { stationDepth: depth, roadSideOffset: sideOffset };
    }
  }
  return null;
}

function isFarEnough(cell: number, minDistanceFrom: number | undefined): boolean {
  return minDistanceFrom === undefined || Math.abs(cell - minDistanceFrom) >= 12;
}

function tryMatchBorderCell(
  cell: number,
  view: SimTerrainView | null,
  ourEdge: EdgeDirection,
  kind: BorderPortKind | undefined,
): { cell: number; stationDepth: number; roadSideOffset: 2 | -1 } | null {
  if (!view) return { cell, stationDepth: 2, roadSideOffset: 2 };
  if (kind === 'highway') {
    const hwTiles = buildStraightInwardTiles(ourEdge, cell, 4);
    const ok =
      isBorderStripDryForHighway(view, ourEdge, cell) && isPathPassableOnTerrain(view, hwTiles);
    return ok ? { cell, stationDepth: 2, roadSideOffset: 2 } : null;
  }
  const placement = findFlatStationPlacement(view, ourEdge, cell);
  return placement ? { cell, ...placement } : null;
}

function findMatchingPlacementInSpans(
  spans: readonly { start: number; end: number }[],
  view: SimTerrainView | null,
  ourEdge: EdgeDirection,
  minDistanceFrom: number | undefined,
  kind: BorderPortKind | undefined,
): { cell: number; stationDepth: number; roadSideOffset: 2 | -1 } | null {
  for (const span of spans) {
    const from = Math.max(4, span.start);
    const to = Math.min(251, span.end);
    for (let cell = from; cell <= to; cell += 1) {
      if (!isValidBorderCell(cell) || !isFarEnough(cell, minDistanceFrom)) continue;
      const hit = tryMatchBorderCell(cell, view, ourEdge, kind);
      if (hit) return hit;
    }
  }
  return null;
}

function findFallbackCellInSpans(
  spans: readonly { start: number; end: number }[],
  minDistanceFrom: number | undefined,
): number | null {
  for (const span of spans) {
    const from = Math.max(4, span.start);
    const to = Math.min(251, span.end);
    for (let cell = from; cell <= to; cell += 1) {
      if (isFarEnough(cell, minDistanceFrom)) return cell;
    }
  }
  return null;
}

/** 在两相邻位置共享边上找一个落在 [4, 251] 且对侧 edge_buildable 可建、本侧可铺直达干线并放货运站的格号。 */
export function findDryBuildableBorderCell(
  server: MemoryServer,
  fromSlotId: string,
  toSlotId: string,
  minDistanceFrom?: number,
  kind?: BorderPortKind,
): BuildableBorderCell {
  const ourEdge = resolveEdgeBetween(server, fromSlotId, toSlotId);
  const neighborEdge = oppositeEdge(ourEdge);
  const fromSlot = server.database.slots.get(fromSlotId);
  const toSlot = server.database.slots.get(toSlotId);
  if (!fromSlot?.terrain_file_id || !toSlot) {
    throw new Error(`missing terrain for ${fromSlotId} or ${toSlotId}`);
  }
  const terrainBytes = server.database.terrainFiles.get(fromSlot.terrain_file_id);
  const view = terrainBytes ? decodeTerrainView(terrainBytes) : null;
  const spans = toSlot.edge_buildable?.[neighborEdge] ?? [{ start: 4, end: 251 }];

  const matched = findMatchingPlacementInSpans(spans, view, ourEdge, minDistanceFrom, kind);
  if (matched) return { ourEdge, neighborEdge, ...matched };

  const fallbackCell = findFallbackCellInSpans(spans, minDistanceFrom);
  if (fallbackCell !== null) {
    return { ourEdge, neighborEdge, cell: fallbackCell, stationDepth: 2, roadSideOffset: 2 };
  }
  throw new Error(`no buildable border cell found for ${fromSlotId} -> ${toSlotId}`);
}

function buildHighwayBorderChanges(
  edge: EdgeDirection,
  cell: number,
  nowMs: number,
  idBase: number,
): Pick<SyncChanges, 'roadsUpsert' | 'railsUpsert' | 'objectsUpsert'> {
  const borderTile = getBorderTileIndex(edge, cell);
  const in1 = getBorderInwardTileIndex(edge, cell, 1);
  const in2 = getBorderInwardTileIndex(edge, cell, 2);
  const in3 = getBorderInwardTileIndex(edge, cell, 3);
  const in4 = getBorderInwardTileIndex(edge, cell, 4);
  const rampPt = getBorderInwardTileCoord(edge, cell, 2);
  const normalRoad: SyncRoadSegment = {
    id: idBase + 1,
    grade: 'two_lane',
    elevated: false,
    tiles: [in3, in4],
    length: 2,
  };
  const highway: SyncRoadSegment = {
    id: idBase + 2,
    grade: 'highway',
    elevated: false,
    tiles: [in2, in1, borderTile],
    length: 3,
  };
  const ramp: SyncFacilityObject = {
    id: idBase + 3,
    kind: 'transport_facility',
    subtype: 'ramp',
    level: 1,
    anchorX: rampPt.x,
    anchorY: rampPt.y,
    width: 1,
    depth: 1,
    status: 'active',
    startedAt: nowMs - 40_000,
    finishAt: nowMs - 5_000,
  };
  return { roadsUpsert: [normalRoad, highway], railsUpsert: [], objectsUpsert: [ramp] };
}

function buildRailBorderChanges(params: {
  edge: EdgeDirection;
  cell: number;
  nowMs: number;
  idBase: number;
  stationDepth: number;
  roadSideOffset: 2 | -1;
}): Pick<SyncChanges, 'roadsUpsert' | 'railsUpsert' | 'objectsUpsert'> {
  const { edge, cell, nowMs, idBase, stationDepth, roadSideOffset } = params;
  const tiles = buildStraightInwardTiles(edge, cell, stationDepth + 3);
  const rect = resolveStationRect(edge, cell, stationDepth);
  const roadTile1 = getBorderInwardTileIndex(edge, cell + roadSideOffset, stationDepth);
  const roadTile2 = getBorderInwardTileIndex(edge, cell + roadSideOffset, stationDepth + 1);
  const normalRoad: SyncRoadSegment = {
    id: idBase + 1,
    grade: 'two_lane',
    elevated: false,
    tiles: [roadTile1, roadTile2],
    length: 2,
  };
  const rail: SyncRailSegment = { id: idBase + 2, tiles, length: tiles.length };
  const station: SyncFacilityObject = {
    id: idBase + 3,
    kind: 'transport_facility',
    subtype: 'rail_freight_station',
    level: 1,
    ...rect,
    status: 'active',
    startedAt: nowMs - 10_000,
    finishAt: nowMs - 5_000,
  };
  return { roadsUpsert: [normalRoad], railsUpsert: [rail], objectsUpsert: [station] };
}

/** 构造一条正交接入边界且经匝道/货运站直连主路网的合法边界修建变更（roads/rails/objects）。 */
export function buildConnectedBorderChanges(params: {
  edge: EdgeDirection;
  cell: number;
  kind: BorderPortKind;
  nowMs: number;
  idBase?: number;
  stationDepth?: number;
  roadSideOffset?: 2 | -1;
}): Pick<SyncChanges, 'roadsUpsert' | 'railsUpsert' | 'objectsUpsert'> {
  const { edge, cell, kind, nowMs, idBase = 5000, stationDepth = 2, roadSideOffset = 2 } = params;
  return kind === 'highway'
    ? buildHighwayBorderChanges(edge, cell, nowMs, idBase)
    : buildRailBorderChanges({ edge, cell, nowMs, idBase, stationDepth, roadSideOffset });
}

function buildHighwayConnectChanges(params: {
  edge: EdgeDirection;
  cell: number;
  idBase: number;
  connectedToMain: boolean;
  status: 'constructing' | 'active';
  startedAt: number;
  finishAt: number;
}): Pick<SyncChanges, 'roadsUpsert' | 'railsUpsert' | 'objectsUpsert'> {
  const { edge, cell, idBase, connectedToMain, status, startedAt, finishAt } = params;
  const borderPt = getBorderTileCoord(edge, cell);
  const in1 = getBorderInwardTileIndex(edge, cell, 1);
  const in2 = getBorderInwardTileIndex(edge, cell, 2);
  const ramp: SyncFacilityObject = {
    id: idBase + 1,
    kind: 'transport_facility',
    subtype: 'ramp',
    level: 1,
    anchorX: borderPt.x,
    anchorY: borderPt.y,
    width: 1,
    depth: 1,
    status,
    startedAt,
    finishAt,
  };
  const roadsUpsert: SyncRoadSegment[] = connectedToMain
    ? [{ id: idBase + 2, grade: 'two_lane', elevated: false, tiles: [in1, in2], length: 2 }]
    : [];
  return { roadsUpsert, railsUpsert: [], objectsUpsert: [ramp] };
}

function buildRailConnectChanges(params: {
  edge: EdgeDirection;
  cell: number;
  idBase: number;
  connectedToMain: boolean;
  status: 'constructing' | 'active';
  startedAt: number;
  finishAt: number;
  stationDepth: number;
  roadSideOffset: 2 | -1;
}): Pick<SyncChanges, 'roadsUpsert' | 'railsUpsert' | 'objectsUpsert'> {
  const {
    edge,
    cell,
    idBase,
    connectedToMain,
    status,
    startedAt,
    finishAt,
    stationDepth,
    roadSideOffset,
  } = params;
  const rect = resolveStationRect(edge, cell, stationDepth);
  const railTiles = buildStraightInwardTiles(edge, cell, stationDepth + 3);
  const station: SyncFacilityObject = {
    id: idBase + 1,
    kind: 'transport_facility',
    subtype: 'rail_freight_station',
    level: 1,
    ...rect,
    status,
    startedAt,
    finishAt,
  };
  const roadTile1 = getBorderInwardTileIndex(edge, cell + roadSideOffset, stationDepth);
  const roadTile2 = getBorderInwardTileIndex(edge, cell + roadSideOffset, stationDepth + 1);
  const roadsUpsert: SyncRoadSegment[] = connectedToMain
    ? [
        {
          id: idBase + 2,
          grade: 'two_lane',
          elevated: false,
          tiles: [roadTile1, roadTile2],
          length: 2,
        },
      ]
    : [];
  return {
    roadsUpsert,
    railsUpsert: [{ id: idBase + 3, tiles: railTiles, length: railTiles.length }],
    objectsUpsert: [station],
  };
}

/** 构造一条接上邻居线头且能连到主路网的接线头变更（匝道/货运站贴边 + 普通路）。 */
export function buildConnectBorderChanges(params: {
  edge: EdgeDirection;
  cell: number;
  kind: BorderPortKind;
  nowMs: number;
  idBase?: number;
  connectedToMain?: boolean;
  status?: 'constructing' | 'active';
  stationDepth?: number;
  roadSideOffset?: 2 | -1;
}): Pick<SyncChanges, 'roadsUpsert' | 'railsUpsert' | 'objectsUpsert'> {
  const {
    edge,
    cell,
    kind,
    nowMs,
    idBase = 6000,
    connectedToMain = true,
    status = 'constructing',
    stationDepth = 2,
    roadSideOffset = 2,
  } = params;
  const durationMs =
    (kind === 'highway'
      ? BALANCE_CONFIG_V1.time.constructionSec.ramp
      : BALANCE_CONFIG_V1.time.constructionSec.railFreightStation) * 1_000;
  const args = {
    edge,
    cell,
    idBase,
    connectedToMain,
    status,
    startedAt: status === 'active' ? nowMs - 40_000 : nowMs,
    finishAt: status === 'active' ? nowMs - 5_000 : nowMs + durationMs,
  };
  return kind === 'highway'
    ? buildHighwayConnectChanges(args)
    : buildRailConnectChanges({ ...args, stationDepth, roadSideOffset });
}
