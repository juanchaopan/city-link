/**
 * 边界拖拽预览（D3b / D3c）、接线头辅助规划（D4b / G3 / G2d）与拆除边界段预判（D10）。
 *
 * 全部基于 `@city-link/sim` 共用纯整数确定性规则，零 Pixi / 平台依赖。
 */

import type {
  BorderCellRange,
  BorderCheckEdgeBlockReason,
  BorderCheckEdgeResult,
  BorderPairView,
  BorderPortKind,
  BorderPortView,
  EdgeDirection,
  ImmediateOpReasonCode,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  BORDER_DRAG_TRIGGER_DIST,
  type BorderFacilityInput,
  type BorderPortConnectivityQuery,
  type BorderRailSegmentInput,
  type BorderRoadSegmentInput,
  type CitySimState,
  collectClearanceTargets,
  computeRoadBaseDurationSec,
  computeShortfall,
  evaluateBorderPortMatch,
  extractOrthogonalBorderEntriesFromTiles,
  type FacilityFootprintRect,
  getBorderInwardTileIndex,
  getBorderTileCoord,
  getBorderTileIndex,
  hasRoundaboutOnTiles,
  isCellInBorderRanges,
  isConnectHeadAllowedForNeighbor,
  isNeighborRequestingUs,
  isOrthogonalBorderEntry,
  isRoadGradeUnlocked,
  isTileReservedByPendingUpgrade,
  isValidBorderCell,
  listRailSegments,
  listRoadSegments,
  type OrthogonalBorderEntry,
  RAIL_UNLOCK_LEVEL,
  SIM_MAP_SIZE,
  type SimTerrainView,
  sumPopulationByIds,
  tileXOf,
  tileYOf,
  validateFacilityTerrain,
} from '@city-link/sim';
import { collectTilesForRect } from './city-building-changes';

const VIRTUAL_ENTITY_ID = 0x7fff_ff00;

/** D3c 整边不可建时的图标提示类型。 */
export type BorderEdgeBlockIcon =
  | 'none'
  | 'offline'
  | 'sprout'
  | 'flash_existing'
  | 'cooldown_clock'
  | 'empty_slot'
  | 'unbuildable';

/** D3b / D3c 拖到边界时的完整预览判定结果。 */
export interface BorderDragPreviewResult {
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly pairId: string | null;
  readonly isOnline: boolean;
  readonly edgeAllowed: boolean;
  readonly edgeBlockReason: BorderCheckEdgeBlockReason | null;
  readonly edgeBlockIcon: BorderEdgeBlockIcon;
  readonly cooldownDaysLeft?: number;
  readonly existingCell?: number;
  readonly allowedCellRanges: readonly BorderCellRange[];
  readonly touchedBorderEntry: OrthogonalBorderEntry | null;
  readonly orthogonalValid: boolean;
  readonly cellInAllowedRange: boolean;
  readonly connectedToMainNet: boolean;
  readonly showDisconnectedLinkIcon: boolean;
  readonly mainRoadHighlightTiles: readonly number[];
  readonly canConfirmBorderBuild: boolean;
  readonly confirmBlockReason: BorderCheckEdgeBlockReason | null;
}

/** D4b 接高速线头（两车道自动匝道 / 7 级高速延伸）方案预览。 */
export interface ConnectHighwayStubPlan {
  readonly ok: boolean;
  readonly canConfirm: boolean;
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly head: 'ramp' | 'highway';
  readonly touchesStub: boolean;
  readonly rampRect: FacilityFootprintRect | null;
  readonly buildCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly canAfford: boolean;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedPopulation: number;
  readonly connectedToMainNet: boolean;
  readonly willFreezeDeadline: boolean;
  readonly showDisconnectedWarning: boolean;
  readonly mainRoadHighlightTiles: readonly number[];
  readonly errorCode: ImmediateOpReasonCode | 'TERRAIN_INVALID' | 'NOT_TOUCHING_STUB' | null;
}

/** G3 接铁路线头（4×2 货运站 / 3 级铁路延伸）方案预览。 */
export interface ConnectRailStubPlan {
  readonly ok: boolean;
  readonly canConfirm: boolean;
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly head: 'freight_station' | 'rail';
  readonly stationRect: FacilityFootprintRect | null;
  readonly buildCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly canAfford: boolean;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedPopulation: number;
  readonly connectedToMainNet: boolean;
  readonly willFreezeDeadline: boolean;
  readonly showDisconnectedWarning: boolean;
  readonly mainRoadHighlightTiles: readonly number[];
  readonly errorCode: ImmediateOpReasonCode | 'TERRAIN_INVALID' | 'NOT_TOUCHING_STUB' | null;
}

/** G3 铁路线头旁允许放置 4×2 货运站的可选矩形与高亮格集合。 */
export interface ConnectRailStubHighlights {
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly validRects: readonly FacilityFootprintRect[];
  readonly highlightTiles: readonly number[];
}

/** D10 拆除边界段后的三类后果分类。 */
export type BorderDemolishOutcomeKind =
  'neighbor_request_7d' | 'port_disappears' | 'neighbor_connecting';

/** D10 单个受影响边界接口的预判详情。 */
export interface AffectedBorderDemolishPort {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly cell: number;
  readonly tileIndex: number;
  readonly neighborName: string | null;
  readonly outcomeKind: BorderDemolishOutcomeKind;
  readonly borderSegmentRemoved: boolean;
  readonly disconnectedOnly: boolean;
  readonly summaryText: string;
}

/** D10 拆除边界段整体预判结果。 */
export interface BorderDemolishImpact {
  readonly affectsBorderPort: boolean;
  readonly requiresHold1s: boolean;
  readonly requiresOnline: boolean;
  readonly canConfirm: boolean;
  readonly blockedByOffline: boolean;
  readonly affectedPorts: readonly AffectedBorderDemolishPort[];
}

const BLOCK_REASON_ICON_MAP: Readonly<
  Partial<Record<BorderCheckEdgeBlockReason, BorderEdgeBlockIcon>>
> = {
  OFFLINE_REQUIRED: 'offline',
  NEIGHBOR_PROTECTED: 'sprout',
  ALREADY_EXISTS: 'flash_existing',
  TAKEN_BY_NEIGHBOR: 'flash_existing',
  COOLDOWN: 'cooldown_clock',
  EMPTY_SLOT: 'empty_slot',
  NO_NEIGHBOR: 'empty_slot',
  CELL_UNBUILDABLE: 'unbuildable',
  TOO_CLOSE: 'unbuildable',
  NOT_CONNECTED_MAIN_NET: 'unbuildable',
};

/** 将服务端或离线拒绝码映射为 D3c 边界图标类型。 */
export function mapBlockReasonToIcon(
  reason: BorderCheckEdgeBlockReason | null | undefined,
): BorderEdgeBlockIcon {
  if (!reason) return 'none';
  return BLOCK_REASON_ICON_MAP[reason] ?? 'none';
}

/** 检测给定格序列中距离四条边界 `<= triggerDist`（默认 8 格）的所有边界方向。 */
export function detectNearBorderEdges(
  tiles: readonly number[],
  triggerDist = BORDER_DRAG_TRIGGER_DIST,
): EdgeDirection[] {
  const edges = new Set<EdgeDirection>();
  const maxCoord = SIM_MAP_SIZE - 1;
  for (const tile of tiles) {
    const x = tileXOf(tile);
    const y = tileYOf(tile);
    if (y <= triggerDist) edges.add('N');
    if (maxCoord - y <= triggerDist) edges.add('S');
    if (x <= triggerDist) edges.add('W');
    if (maxCoord - x <= triggerDist) edges.add('E');
  }
  return (['N', 'E', 'S', 'W'] as const).filter((edge) => edges.has(edge));
}

function distanceToEdge(tile: number, edge: EdgeDirection): number {
  const x = tileXOf(tile);
  const y = tileYOf(tile);
  const maxCoord = SIM_MAP_SIZE - 1;
  if (edge === 'N') return y;
  if (edge === 'S') return maxCoord - y;
  if (edge === 'W') return x;
  return maxCoord - x;
}

function findLatestTouchedEdge(
  nearEdges: readonly EdgeDirection[],
  tiles: readonly number[],
): EdgeDirection | null {
  const nearSet = new Set(nearEdges);
  const orthoEntries = extractOrthogonalBorderEntriesFromTiles(tiles).filter((entry) =>
    nearSet.has(entry.edge),
  );
  const firstOrtho = orthoEntries[0];
  if (firstOrtho) {
    let bestEdge = firstOrtho.edge;
    let bestIdx = -1;
    for (const entry of orthoEntries) {
      const idx = tiles.lastIndexOf(entry.tileIndex);
      if (idx > bestIdx) {
        bestIdx = idx;
        bestEdge = entry.edge;
      }
    }
    return bestEdge;
  }
  for (let i = tiles.length - 1; i >= 0; i -= 1) {
    const tile = tiles[i];
    if (tile === undefined) continue;
    for (const edge of nearEdges) {
      if (matchTileOnEdge(edge, tile)) return edge;
    }
  }
  return null;
}

/**
 * 拖拽靠近边界（含角落同时靠近多条边）时选择本次预览的目标边界：
 * 优先选择路径实际触及的边（正交触边最优先），均未触边时选距轨迹终点最近的一条边。
 */
export function pickDragBorderEdge(
  tiles: readonly number[],
  triggerDist = BORDER_DRAG_TRIGGER_DIST,
): EdgeDirection | null {
  const nearEdges = detectNearBorderEdges(tiles, triggerDist);
  const firstEdge = nearEdges[0];
  if (!firstEdge) return null;
  if (nearEdges.length === 1) return firstEdge;
  const touched = findLatestTouchedEdge(nearEdges, tiles);
  if (touched) return touched;
  const tipTile = tiles[tiles.length - 1];
  if (tipTile === undefined) return firstEdge;
  let bestEdge = firstEdge;
  let bestDist = distanceToEdge(tipTile, bestEdge);
  for (let i = 1; i < nearEdges.length; i += 1) {
    const candidate = nearEdges[i];
    if (!candidate) continue;
    const dist = distanceToEdge(tipTile, candidate);
    if (dist < bestDist) {
      bestDist = dist;
      bestEdge = candidate;
    }
  }
  return bestEdge;
}

function collectTileClearanceTargets(
  state: CitySimState,
  terrain: SimTerrainView,
  tiles: readonly number[],
): {
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedPopulation: number;
} {
  const { clearedForestTiles, expropriatedBuildingIds } = collectClearanceTargets(
    state,
    terrain,
    tiles,
    [],
  );
  return {
    clearedForestTiles,
    expropriatedBuildingIds,
    expropriatedPopulation: sumPopulationByIds(state, expropriatedBuildingIds),
  };
}

function isRectInsideMap(rect: FacilityFootprintRect): boolean {
  return (
    rect.anchorX >= 0 &&
    rect.anchorY >= 0 &&
    rect.anchorX + rect.width <= SIM_MAP_SIZE &&
    rect.anchorY + rect.depth <= SIM_MAP_SIZE
  );
}

function isTileFreeOfInfra(state: CitySimState, tile: number): boolean {
  const occupied =
    (state.groundRoadGrid[tile] ?? 0) !== 0 ||
    (state.elevatedRoadGrid[tile] ?? 0) !== 0 ||
    (state.railGrid[tile] ?? 0) !== 0 ||
    (state.facilityGrid[tile] ?? 0) !== 0;
  return !occupied && !isTileReservedByPendingUpgrade(state, tileXOf(tile), tileYOf(tile));
}

function isRectFreeOfInfra(state: CitySimState, tiles: readonly number[]): boolean {
  if (hasRoundaboutOnTiles(state, tiles)) return false;
  return tiles.every((tile) => isTileFreeOfInfra(state, tile));
}

function collectBorderPortQueries(
  pairs: readonly BorderPairView[],
  predicate: (pair: BorderPairView, kind: BorderPortKind, port: BorderPortView) => boolean,
  extra?: BorderPortConnectivityQuery,
): BorderPortConnectivityQuery[] {
  const queries: BorderPortConnectivityQuery[] = [];
  for (const pair of pairs) {
    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      if (!port || !predicate(pair, kind, port)) continue;
      queries.push({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: port.cell,
        kind,
        neighborHasHead: pair.neighborCityId !== null && port.neighborSide.head !== 'none',
        neighborMatched: pair.neighborCityId !== null && port.neighborSide.matched,
      });
    }
  }
  if (extra) queries.push(extra);
  return queries;
}

function evaluateVirtualPortMatch(params: {
  readonly state: CitySimState;
  readonly pairs: readonly BorderPairView[];
  readonly target: BorderPortConnectivityQuery;
  readonly extraRoads?: readonly BorderRoadSegmentInput[];
  readonly extraRails?: readonly BorderRailSegmentInput[];
  readonly extraObjects?: readonly BorderFacilityInput[];
}) {
  const roads: BorderRoadSegmentInput[] = [
    ...listRoadSegments(params.state),
    ...(params.extraRoads ?? []),
  ];
  const rails: BorderRailSegmentInput[] = [
    ...listRailSegments(params.state),
    ...(params.extraRails ?? []),
  ];
  const objects: BorderFacilityInput[] = [
    ...Array.from(params.state.facilities.values()),
    ...(params.extraObjects ?? []),
  ];
  const queries = collectBorderPortQueries(
    params.pairs,
    (pair, kind) => !(params.target.pairId === pair.pairId && params.target.kind === kind),
    params.target,
  );
  const res = evaluateBorderPortMatch({
    roads,
    rails,
    objects,
    buildings: Array.from(params.state.buildings.values()),
    ports: queries,
    includeConstructing: true,
  });
  const match = res.ports.find(
    (p) => p.pairId === params.target.pairId && p.kind === params.target.kind,
  );
  return {
    connectedToMainNet: match?.matched ?? false,
    mainRoadHighlightTiles: res.mainRoadComponents.mainComponentTiles,
  };
}

function matchTileOnEdge(edge: EdgeDirection, tile: number): OrthogonalBorderEntry | null {
  const x = tileXOf(tile);
  const y = tileYOf(tile);
  const maxCoord = SIM_MAP_SIZE - 1;
  if (edge === 'N') return y === 0 ? { edge, cell: x, tileIndex: tile } : null;
  if (edge === 'S') return y === maxCoord ? { edge, cell: x, tileIndex: tile } : null;
  if (edge === 'W') return x === 0 ? { edge, cell: y, tileIndex: tile } : null;
  return x === maxCoord ? { edge, cell: y, tileIndex: tile } : null;
}

function findTouchedEdgeTile(
  edge: EdgeDirection,
  tiles: readonly number[],
): OrthogonalBorderEntry | null {
  const orthogonal = extractOrthogonalBorderEntriesFromTiles(tiles).find((e) => e.edge === edge);
  if (orthogonal) return orthogonal;
  for (const tile of tiles) {
    const hit = matchTileOnEdge(edge, tile);
    if (hit) return hit;
  }
  return null;
}

function resolveDragConfirmBlockReason(params: {
  readonly isOnline: boolean;
  readonly edgeAllowed: boolean;
  readonly edgeBlockReason: BorderCheckEdgeBlockReason | null;
  readonly touched: OrthogonalBorderEntry | null;
  readonly orthogonalValid: boolean;
  readonly cellInAllowedRange: boolean;
  readonly connectedToMainNet: boolean;
}): BorderCheckEdgeBlockReason | null {
  if (!params.isOnline) return 'OFFLINE_REQUIRED';
  if (!params.edgeAllowed) return params.edgeBlockReason ?? 'CELL_UNBUILDABLE';
  if (!params.touched) return null;
  if (!params.orthogonalValid || !params.cellInAllowedRange) return 'CELL_UNBUILDABLE';
  if (!params.connectedToMainNet) return 'NOT_CONNECTED_MAIN_NET';
  return null;
}

function resolveEdgeCheckBlockReason(
  isOnline: boolean,
  edgeCheck: BorderCheckEdgeResult | null,
): BorderCheckEdgeBlockReason | null {
  if (!isOnline) return 'OFFLINE_REQUIRED';
  if (!edgeCheck || edgeCheck.allowed) return null;
  return edgeCheck.blockReason ?? 'CELL_UNBUILDABLE';
}

function pickEdgeCheckMeta(edgeCheck: BorderCheckEdgeResult | null) {
  return {
    ...(edgeCheck?.cooldownDaysLeft !== undefined
      ? { cooldownDaysLeft: edgeCheck.cooldownDaysLeft }
      : {}),
    ...(edgeCheck?.existingCell !== undefined ? { existingCell: edgeCheck.existingCell } : {}),
  };
}

function evaluateDragGeometry(
  edge: EdgeDirection,
  plannedTiles: readonly number[],
  allowedCellRanges: readonly BorderCellRange[],
) {
  const touched = findTouchedEdgeTile(edge, plannedTiles);
  const orthogonalValid =
    touched !== null &&
    isValidBorderCell(touched.cell) &&
    isOrthogonalBorderEntry(edge, touched.cell, plannedTiles);
  const cellInAllowedRange =
    touched !== null && isCellInBorderRanges(touched.cell, allowedCellRanges);
  return { touched, orthogonalValid, cellInAllowedRange };
}

function resolveEdgeCheckSummary(
  isOnline: boolean,
  edgeCheck: BorderCheckEdgeResult | null,
  edge: EdgeDirection,
) {
  const edgeBlockReason = resolveEdgeCheckBlockReason(isOnline, edgeCheck);
  const edgeAllowed = isOnline && Boolean(edgeCheck?.allowed);
  return {
    edgeBlockReason,
    edgeAllowed,
    pairId: edgeCheck?.pairId ?? null,
    draftPairId: edgeCheck?.pairId ?? `draft_${edge}`,
    allowedCellRanges: edgeAllowed ? (edgeCheck?.allowedCellRanges ?? []) : [],
  };
}

/** 结合 `border.checkEdge` 缓存与本地 `@city-link/sim` 规则，产出 D3b / D3c 完整拖拽预览判定。 */
export function evaluateBorderDragPreview(params: {
  readonly state: CitySimState;
  readonly pairs: readonly BorderPairView[];
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly plannedTiles: readonly number[];
  readonly elevated?: boolean;
  readonly isOnline: boolean;
  readonly edgeCheck: BorderCheckEdgeResult | null;
}): BorderDragPreviewResult {
  const { edge, kind, isOnline, edgeCheck } = params;
  const check = resolveEdgeCheckSummary(isOnline, edgeCheck, edge);
  const geom = evaluateDragGeometry(edge, params.plannedTiles, check.allowedCellRanges);
  const mainCheck = evaluateDragMainNetConnection({
    state: params.state,
    pairs: params.pairs,
    edge,
    kind,
    plannedTiles: params.plannedTiles,
    elevated: Boolean(params.elevated),
    touched: geom.touched,
    pairId: check.draftPairId,
  });
  const confirmBlockReason = resolveDragConfirmBlockReason({
    isOnline,
    edgeAllowed: check.edgeAllowed,
    edgeBlockReason: check.edgeBlockReason,
    ...geom,
    connectedToMainNet: mainCheck.connectedToMainNet,
  });
  const showDisconnectedLinkIcon = geom.touched !== null && !mainCheck.connectedToMainNet;

  return {
    edge,
    kind,
    pairId: check.pairId,
    isOnline,
    edgeAllowed: check.edgeAllowed,
    edgeBlockReason: check.edgeBlockReason,
    edgeBlockIcon: mapBlockReasonToIcon(check.edgeBlockReason),
    ...pickEdgeCheckMeta(edgeCheck),
    allowedCellRanges: mainCheck.connectedToMainNet ? check.allowedCellRanges : [],
    touchedBorderEntry: geom.touched,
    orthogonalValid: geom.orthogonalValid,
    cellInAllowedRange: geom.cellInAllowedRange,
    connectedToMainNet: mainCheck.connectedToMainNet,
    showDisconnectedLinkIcon,
    mainRoadHighlightTiles: showDisconnectedLinkIcon ? mainCheck.mainRoadHighlightTiles : [],
    canConfirmBorderBuild: geom.touched !== null && confirmBlockReason === null,
    confirmBlockReason,
  };
}

function evaluateDragMainNetConnection(params: {
  readonly state: CitySimState;
  readonly pairs: readonly BorderPairView[];
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly plannedTiles: readonly number[];
  readonly elevated: boolean;
  readonly touched: OrthogonalBorderEntry | null;
  readonly pairId: string;
}): { readonly connectedToMainNet: boolean; readonly mainRoadHighlightTiles: readonly number[] } {
  if (!params.touched || params.plannedTiles.length === 0) {
    return { connectedToMainNet: true, mainRoadHighlightTiles: [] };
  }
  const extraRoads: BorderRoadSegmentInput[] =
    params.kind === 'highway'
      ? [
          {
            id: VIRTUAL_ENTITY_ID,
            grade: 'highway',
            elevated: params.elevated,
            tiles: params.plannedTiles,
            status: 'constructing',
          },
        ]
      : [];
  const extraRails: BorderRailSegmentInput[] =
    params.kind === 'rail'
      ? [{ id: VIRTUAL_ENTITY_ID, tiles: params.plannedTiles, status: 'constructing' }]
      : [];
  return evaluateVirtualPortMatch({
    state: params.state,
    pairs: params.pairs,
    target: {
      pairId: params.pairId,
      edge: params.edge,
      cell: params.touched.cell,
      kind: params.kind,
      neighborHasHead: false,
      neighborMatched: false,
    },
    extraRoads,
    extraRails,
  });
}

function isTileNearStub(tile: number, edge: EdgeDirection, cell: number): boolean {
  const borderPt = getBorderTileCoord(edge, cell);
  const inwardIdx = getBorderInwardTileIndex(edge, cell, 1);
  const ix = tileXOf(inwardIdx);
  const iy = tileYOf(inwardIdx);
  const tx = tileXOf(tile);
  const ty = tileYOf(tile);
  const distBorder = Math.max(Math.abs(tx - borderPt.x), Math.abs(ty - borderPt.y));
  const distInward = Math.max(Math.abs(tx - ix), Math.abs(ty - iy));
  return distBorder <= 1 || distInward <= 1;
}

function listCandidateStubRampRects(
  edge: EdgeDirection,
  cell: number,
): readonly FacilityFootprintRect[] {
  const pt = getBorderTileCoord(edge, cell);
  const candidates: FacilityFootprintRect[] = [];
  if (edge === 'N') {
    candidates.push(
      { anchorX: pt.x, anchorY: 0, width: 2, depth: 2 },
      { anchorX: pt.x - 1, anchorY: 0, width: 2, depth: 2 },
    );
  } else if (edge === 'S') {
    candidates.push(
      { anchorX: pt.x, anchorY: SIM_MAP_SIZE - 2, width: 2, depth: 2 },
      { anchorX: pt.x - 1, anchorY: SIM_MAP_SIZE - 2, width: 2, depth: 2 },
    );
  } else if (edge === 'W') {
    candidates.push(
      { anchorX: 0, anchorY: pt.y, width: 2, depth: 2 },
      { anchorX: 0, anchorY: pt.y - 1, width: 2, depth: 2 },
    );
  } else {
    candidates.push(
      { anchorX: SIM_MAP_SIZE - 2, anchorY: pt.y, width: 2, depth: 2 },
      { anchorX: SIM_MAP_SIZE - 2, anchorY: pt.y - 1, width: 2, depth: 2 },
    );
  }
  return candidates.filter(isRectInsideMap);
}

function pickValidStubRampRect(
  state: CitySimState,
  terrain: SimTerrainView,
  edge: EdgeDirection,
  cell: number,
  config: BalanceConfig,
): FacilityFootprintRect | null {
  for (const rect of listCandidateStubRampRects(edge, cell)) {
    const tiles = collectTilesForRect(rect);
    if (!isRectFreeOfInfra(state, tiles)) continue;
    if (!validateFacilityTerrain(terrain, rect, 'flat_land', config).ok) continue;
    return rect;
  }
  return null;
}

function makeVirtualFacility(
  subtype: 'ramp' | 'rail_freight_station',
  rect: FacilityFootprintRect,
): BorderFacilityInput {
  return {
    id: VIRTUAL_ENTITY_ID + 1,
    kind: 'transport_facility',
    subtype,
    anchorX: rect.anchorX,
    anchorY: rect.anchorY,
    width: rect.width,
    depth: rect.depth,
    status: 'constructing',
  };
}

const EMPTY_CLEARANCE_TARGETS = {
  clearedForestTiles: [] as readonly number[],
  expropriatedBuildingIds: [] as readonly number[],
  expropriatedPopulation: 0,
};

function buildFailedStubPlanBase<THead extends string>(params: {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly head: THead;
  readonly errorCode: ConnectHighwayStubPlan['errorCode'];
}) {
  return {
    ok: false,
    canConfirm: false,
    pairId: params.pairId,
    edge: params.edge,
    cell: params.cell,
    head: params.head,
    buildCost: 0,
    forestCost: 0,
    totalCost: 0,
    shortfall: 0,
    canAfford: true,
    dailyMaintenance: 0,
    durationSec: 0,
    ...EMPTY_CLEARANCE_TARGETS,
    connectedToMainNet: false,
    willFreezeDeadline: false,
    showDisconnectedWarning: false,
    mainRoadHighlightTiles: [] as readonly number[],
    errorCode: params.errorCode,
  };
}

function buildSuccessStubPlanBase<THead extends string>(params: {
  readonly pair: BorderPairView;
  readonly cell: number;
  readonly head: THead;
  readonly buildCost: number;
  readonly forestCost: number;
  readonly money: number;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly targets: ReturnType<typeof collectTileClearanceTargets>;
  readonly conn: {
    readonly connectedToMainNet: boolean;
    readonly mainRoadHighlightTiles: readonly number[];
  };
}) {
  const totalCost = params.buildCost + params.forestCost;
  const shortfall = computeShortfall(params.money, totalCost);
  return {
    ok: true,
    canConfirm: shortfall === 0,
    pairId: params.pair.pairId,
    edge: params.pair.edge,
    cell: params.cell,
    head: params.head,
    buildCost: params.buildCost,
    forestCost: params.forestCost,
    totalCost,
    shortfall,
    canAfford: shortfall === 0,
    dailyMaintenance: params.dailyMaintenance,
    durationSec: params.durationSec,
    ...params.targets,
    connectedToMainNet: params.conn.connectedToMainNet,
    willFreezeDeadline: params.conn.connectedToMainNet,
    showDisconnectedWarning: !params.conn.connectedToMainNet,
    mainRoadHighlightTiles: params.conn.connectedToMainNet
      ? ([] as readonly number[])
      : params.conn.mainRoadHighlightTiles,
    errorCode: null,
  };
}

function makeFailedHighwayStubPlan(params: {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly head: 'ramp' | 'highway';
  readonly touchesStub: boolean;
  readonly errorCode: ConnectHighwayStubPlan['errorCode'];
}): ConnectHighwayStubPlan {
  return {
    ...buildFailedStubPlanBase(params),
    touchesStub: params.touchesStub,
    rampRect: null,
  };
}

function buildSuccessHighwayPlan(params: {
  readonly pair: BorderPairView;
  readonly cell: number;
  readonly head: 'ramp' | 'highway';
  readonly rampRect: FacilityFootprintRect | null;
  readonly buildCost: number;
  readonly forestCost: number;
  readonly money: number;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly targets: ReturnType<typeof collectTileClearanceTargets>;
  readonly conn: {
    readonly connectedToMainNet: boolean;
    readonly mainRoadHighlightTiles: readonly number[];
  };
}): ConnectHighwayStubPlan {
  return {
    ...buildSuccessStubPlanBase(params),
    touchesStub: true,
    rampRect: params.rampRect,
  };
}

function buildHighwayTargetQuery(
  pair: BorderPairView,
  cell: number,
  neighborMatched: boolean,
): BorderPortConnectivityQuery {
  return {
    pairId: pair.pairId,
    edge: pair.edge,
    cell,
    kind: 'highway',
    neighborHasHead: pair.neighborCityId !== null,
    neighborMatched,
  };
}

function planConnectHighwayViaRamp(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly pair: BorderPairView;
  readonly pairs: readonly BorderPairView[];
  readonly cell: number;
  readonly roadPlanTiles: readonly number[];
  readonly roadBuildCost: number;
  readonly config: BalanceConfig;
}): ConnectHighwayStubPlan {
  const { state, terrain, pair, pairs, cell, roadPlanTiles, config } = params;
  const fail = (touchesStub: boolean, errorCode: ConnectHighwayStubPlan['errorCode']) =>
    makeFailedHighwayStubPlan({
      pairId: pair.pairId,
      edge: pair.edge,
      cell,
      head: 'ramp',
      touchesStub,
      errorCode,
    });
  if (!roadPlanTiles.some((tile) => isTileNearStub(tile, pair.edge, cell))) {
    return fail(false, 'NOT_TOUCHING_STUB');
  }
  const rect = pickValidStubRampRect(state, terrain, pair.edge, cell, config);
  if (!rect) return fail(true, 'TERRAIN_INVALID');
  const targets = collectTileClearanceTargets(state, terrain, collectTilesForRect(rect));
  const rampSpec = config.money.transportInfra.ramp;
  const extraRoads: BorderRoadSegmentInput[] =
    roadPlanTiles.length > 0
      ? [
          {
            id: VIRTUAL_ENTITY_ID,
            grade: 'two_lane',
            elevated: false,
            tiles: roadPlanTiles,
            status: 'constructing',
          },
        ]
      : [];
  const conn = evaluateVirtualPortMatch({
    state,
    pairs,
    target: buildHighwayTargetQuery(pair, cell, pair.ports.highway?.neighborSide.matched ?? false),
    extraRoads,
    extraObjects: [makeVirtualFacility('ramp', rect)],
  });
  return buildSuccessHighwayPlan({
    pair,
    cell,
    head: 'ramp',
    rampRect: rect,
    buildCost: rampSpec.buildCost + params.roadBuildCost,
    forestCost: targets.clearedForestTiles.length * config.money.clearForestPerTile,
    money: state.money,
    dailyMaintenance: rampSpec.dailyMaintenance,
    durationSec: config.time.constructionSec.ramp,
    targets,
    conn,
  });
}

function planConnectHighwayViaExtension(params: {
  readonly state: CitySimState;
  readonly pair: BorderPairView;
  readonly pairs: readonly BorderPairView[];
  readonly cell: number;
  readonly neighborMatched: boolean;
  readonly roadPlanTiles: readonly number[];
  readonly elevated: boolean;
  readonly roadBuildCost: number;
  readonly roadDurationSec?: number;
  readonly config: BalanceConfig;
}): ConnectHighwayStubPlan {
  const { state, pair, pairs, cell, roadPlanTiles, config } = params;
  const fail = (errorCode: ConnectHighwayStubPlan['errorCode']) =>
    makeFailedHighwayStubPlan({
      pairId: pair.pairId,
      edge: pair.edge,
      cell,
      head: 'highway',
      touchesStub: false,
      errorCode,
    });
  if (!isRoadGradeUnlocked(state.level, 'highway')) return fail('LEVEL_REQUIRED');
  if (!isOrthogonalBorderEntry(pair.edge, cell, roadPlanTiles)) return fail('NOT_TOUCHING_STUB');
  const conn = evaluateVirtualPortMatch({
    state,
    pairs,
    target: buildHighwayTargetQuery(pair, cell, params.neighborMatched),
    extraRoads: [
      {
        id: VIRTUAL_ENTITY_ID,
        grade: 'highway',
        elevated: params.elevated,
        tiles: roadPlanTiles,
        status: 'constructing',
      },
    ],
  });
  return buildSuccessHighwayPlan({
    pair,
    cell,
    head: 'highway',
    rampRect: null,
    buildCost: params.roadBuildCost,
    forestCost: 0,
    money: state.money,
    dailyMaintenance: 0,
    durationSec:
      params.roadDurationSec ??
      computeRoadBaseDurationSec('highway', params.elevated, roadPlanTiles.length, config),
    targets: EMPTY_CLEARANCE_TARGETS,
    conn,
  });
}

function validateHighwayStubPreconditions(
  pair: BorderPairView,
  head: 'ramp' | 'highway',
):
  | { readonly ok: true; readonly cell: number; readonly neighborMatched: boolean }
  | { readonly ok: false; readonly plan: ConnectHighwayStubPlan } {
  const port = pair.ports.highway;
  if (
    !port ||
    !isValidBorderCell(port.cell) ||
    !isConnectHeadAllowedForNeighbor('highway', head, port.neighborSide.head)
  ) {
    return {
      ok: false,
      plan: makeFailedHighwayStubPlan({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: port?.cell ?? -1,
        head,
        touchesStub: false,
        errorCode: 'CELL_UNBUILDABLE',
      }),
    };
  }
  return { ok: true, cell: port.cell, neighborMatched: port.neighborSide.matched };
}

/**
 * D4b 接邻居高速线头规划（含 G2d 断链判定）：
 * - `grade === 'two_lane'`：两车道拉到线头附近自动生成匝道方案（1 级起）；
 * - `grade === 'highway'`：7 级起直接用高速正交延伸连接。
 * - 未连主片时标 `showDisconnectedWarning: true`、`willFreezeDeadline: false`，但仍允许确认。
 */
export function planConnectHighwayStub(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly pair: BorderPairView;
  readonly pairs?: readonly BorderPairView[];
  readonly roadPlanTiles: readonly number[];
  readonly grade: 'two_lane' | 'highway';
  readonly elevated?: boolean;
  readonly roadBuildCost?: number;
  readonly roadDurationSec?: number;
  readonly config?: BalanceConfig;
}): ConnectHighwayStubPlan {
  const head = params.grade === 'highway' ? 'highway' : 'ramp';
  const check = validateHighwayStubPreconditions(params.pair, head);
  if (!check.ok) return check.plan;
  const config = params.config ?? BALANCE_CONFIG_V1;
  const pairs = params.pairs ?? [params.pair];
  const roadBuildCost = params.roadBuildCost ?? 0;
  if (params.grade === 'two_lane') {
    return planConnectHighwayViaRamp({
      state: params.state,
      terrain: params.terrain,
      pair: params.pair,
      pairs,
      cell: check.cell,
      roadPlanTiles: params.roadPlanTiles,
      roadBuildCost,
      config,
    });
  }
  return planConnectHighwayViaExtension({
    state: params.state,
    pair: params.pair,
    pairs,
    cell: check.cell,
    neighborMatched: check.neighborMatched,
    roadPlanTiles: params.roadPlanTiles,
    elevated: Boolean(params.elevated),
    roadBuildCost,
    roadDurationSec: params.roadDurationSec,
    config,
  });
}

function pushSlidingRects(
  out: FacilityFootprintRect[],
  count: number,
  build: (offset: number) => FacilityFootprintRect,
): void {
  for (let offset = -(count - 1); offset <= 0; offset += 1) {
    const rect = build(offset);
    if (isRectInsideMap(rect)) out.push(rect);
  }
}

function listCandidateStubFreightRects(
  edge: EdgeDirection,
  cell: number,
  config: BalanceConfig,
): FacilityFootprintRect[] {
  const { width: longSide, depth: shortSide } = config.map.transportFootprints.railFreightStation;
  const rects: FacilityFootprintRect[] = [];
  if (edge === 'N' || edge === 'S') {
    const yAlong = edge === 'N' ? 0 : SIM_MAP_SIZE - shortSide;
    const yPerp = edge === 'N' ? 0 : SIM_MAP_SIZE - longSide;
    pushSlidingRects(rects, longSide, (d) => ({
      anchorX: cell + d,
      anchorY: yAlong,
      width: longSide,
      depth: shortSide,
    }));
    pushSlidingRects(rects, shortSide, (d) => ({
      anchorX: cell + d,
      anchorY: yPerp,
      width: shortSide,
      depth: longSide,
    }));
    return rects;
  }
  const xAlong = edge === 'W' ? 0 : SIM_MAP_SIZE - shortSide;
  const xPerp = edge === 'W' ? 0 : SIM_MAP_SIZE - longSide;
  pushSlidingRects(rects, longSide, (d) => ({
    anchorX: xAlong,
    anchorY: cell + d,
    width: shortSide,
    depth: longSide,
  }));
  pushSlidingRects(rects, shortSide, (d) => ({
    anchorX: xPerp,
    anchorY: cell + d,
    width: longSide,
    depth: shortSide,
  }));
  return rects;
}

/**
 * G3 铁路线头放货运站高亮格计算：仅紧贴该线头边界格、平地、无路/轨/设施的 4×2 位置发亮（可征收楼宇，无需城内已有铁路线）。
 */
export function collectConnectRailStubHighlights(
  state: CitySimState,
  terrain: SimTerrainView,
  edge: EdgeDirection,
  cell: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ConnectRailStubHighlights {
  if (!isValidBorderCell(cell)) return { edge, cell, validRects: [], highlightTiles: [] };
  const validRects: FacilityFootprintRect[] = [];
  const tileSet = new Set<number>();
  for (const rect of listCandidateStubFreightRects(edge, cell, config)) {
    const tiles = collectTilesForRect(rect);
    if (!isRectFreeOfInfra(state, tiles)) continue;
    if (!validateFacilityTerrain(terrain, rect, 'flat_land', config).ok) continue;
    validRects.push(rect);
    for (const tile of tiles) tileSet.add(tile);
  }
  return {
    edge,
    cell,
    validRects,
    highlightTiles: Array.from(tileSet).sort((a, b) => a - b),
  };
}

function makeFailedRailStubPlan(params: {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly head: 'freight_station' | 'rail';
  readonly errorCode: ConnectRailStubPlan['errorCode'];
}): ConnectRailStubPlan {
  return {
    ...buildFailedStubPlanBase(params),
    stationRect: null,
  };
}

function findMatchingFreightRect(
  validRects: readonly FacilityFootprintRect[],
  anchorX: number,
  anchorY: number,
): FacilityFootprintRect | null {
  const exact = validRects.find((r) => r.anchorX === anchorX && r.anchorY === anchorY);
  if (exact) return exact;
  return (
    validRects.find(
      (r) =>
        anchorX >= r.anchorX &&
        anchorX < r.anchorX + r.width &&
        anchorY >= r.anchorY &&
        anchorY < r.anchorY + r.depth,
    ) ?? null
  );
}

function planConnectRailViaFreightStation(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly pair: BorderPairView;
  readonly pairs: readonly BorderPairView[];
  readonly cell: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly config: BalanceConfig;
}): ConnectRailStubPlan {
  const { state, terrain, pair, pairs, cell, anchorX, anchorY, config } = params;
  const highlights = collectConnectRailStubHighlights(state, terrain, pair.edge, cell, config);
  const rect = findMatchingFreightRect(highlights.validRects, anchorX, anchorY);
  if (!rect) {
    return makeFailedRailStubPlan({
      pairId: pair.pairId,
      edge: pair.edge,
      cell,
      head: 'freight_station',
      errorCode: 'TERRAIN_INVALID',
    });
  }
  const targets = collectTileClearanceTargets(state, terrain, collectTilesForRect(rect));
  const spec = config.money.transportInfra.railFreightStation;
  const forestCost = targets.clearedForestTiles.length * config.money.clearForestPerTile;
  const conn = evaluateVirtualPortMatch({
    state,
    pairs,
    target: {
      pairId: pair.pairId,
      edge: pair.edge,
      cell,
      kind: 'rail',
      neighborHasHead: pair.neighborCityId !== null,
      neighborMatched: pair.ports.rail?.neighborSide.matched ?? false,
    },
    extraObjects: [makeVirtualFacility('rail_freight_station', rect)],
  });
  return {
    ...buildSuccessStubPlanBase({
      pair,
      cell,
      head: 'freight_station',
      buildCost: spec.buildCost,
      forestCost,
      money: state.money,
      dailyMaintenance: spec.dailyMaintenance,
      durationSec: config.time.constructionSec.railFreightStation,
      targets,
      conn,
    }),
    stationRect: rect,
  };
}

function planConnectRailViaExtension(params: {
  readonly state: CitySimState;
  readonly pair: BorderPairView;
  readonly pairs: readonly BorderPairView[];
  readonly cell: number;
  readonly neighborMatched: boolean;
  readonly railPlanTiles: readonly number[];
  readonly railBuildCost: number;
  readonly railDurationSec?: number;
  readonly config: BalanceConfig;
}): ConnectRailStubPlan {
  const { state, pair, pairs, cell, railPlanTiles, config } = params;
  if (!isOrthogonalBorderEntry(pair.edge, cell, railPlanTiles)) {
    return makeFailedRailStubPlan({
      pairId: pair.pairId,
      edge: pair.edge,
      cell,
      head: 'rail',
      errorCode: 'NOT_TOUCHING_STUB',
    });
  }
  const conn = evaluateVirtualPortMatch({
    state,
    pairs,
    target: {
      pairId: pair.pairId,
      edge: pair.edge,
      cell,
      kind: 'rail',
      neighborHasHead: pair.neighborCityId !== null,
      neighborMatched: params.neighborMatched,
    },
    extraRails: [{ id: VIRTUAL_ENTITY_ID, tiles: railPlanTiles, status: 'constructing' }],
  });
  return {
    ...buildSuccessStubPlanBase({
      pair,
      cell,
      head: 'rail',
      buildCost: params.railBuildCost,
      forestCost: 0,
      money: state.money,
      dailyMaintenance: 0,
      durationSec:
        params.railDurationSec ??
        computeRoadBaseDurationSec('highway', false, railPlanTiles.length, config),
      targets: EMPTY_CLEARANCE_TARGETS,
      conn,
    }),
    stationRect: null,
  };
}

function validateRailStubPreconditions(
  state: CitySimState,
  pair: BorderPairView,
  mode: 'freight_station' | 'rail',
):
  | { readonly ok: true; readonly cell: number; readonly neighborMatched: boolean }
  | { readonly ok: false; readonly plan: ConnectRailStubPlan } {
  const port = pair.ports.rail;
  if (!port || !isValidBorderCell(port.cell)) {
    return {
      ok: false,
      plan: makeFailedRailStubPlan({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: port?.cell ?? -1,
        head: mode,
        errorCode: 'CELL_UNBUILDABLE',
      }),
    };
  }
  if (!isConnectHeadAllowedForNeighbor('rail', mode, port.neighborSide.head)) {
    return {
      ok: false,
      plan: makeFailedRailStubPlan({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: port.cell,
        head: mode,
        errorCode: 'CELL_UNBUILDABLE',
      }),
    };
  }
  if (state.level < RAIL_UNLOCK_LEVEL) {
    return {
      ok: false,
      plan: makeFailedRailStubPlan({
        pairId: pair.pairId,
        edge: pair.edge,
        cell: port.cell,
        head: mode,
        errorCode: 'LEVEL_REQUIRED',
      }),
    };
  }
  return { ok: true, cell: port.cell, neighborMatched: port.neighborSide.matched };
}

/**
 * G3 接邻居铁路线头规划（含 G2d 断链判定）：
 * - `mode === 'freight_station'`：线头旁单独放置 4×2 货运站（无需城内已有铁路线，3 级起）；
 * - `mode === 'rail'`：3 级起用铁路正交延伸连接。
 */
export function planConnectRailStub(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly pair: BorderPairView;
  readonly pairs?: readonly BorderPairView[];
  readonly mode: 'freight_station' | 'rail';
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly railPlanTiles?: readonly number[];
  readonly railBuildCost?: number;
  readonly railDurationSec?: number;
  readonly config?: BalanceConfig;
}): ConnectRailStubPlan {
  const check = validateRailStubPreconditions(params.state, params.pair, params.mode);
  if (!check.ok) return check.plan;
  const config = params.config ?? BALANCE_CONFIG_V1;
  const pairs = params.pairs ?? [params.pair];
  if (params.mode === 'freight_station') {
    return planConnectRailViaFreightStation({
      state: params.state,
      terrain: params.terrain,
      pair: params.pair,
      pairs,
      cell: check.cell,
      anchorX: params.anchorX ?? -1,
      anchorY: params.anchorY ?? -1,
      config,
    });
  }
  return planConnectRailViaExtension({
    state: params.state,
    pair: params.pair,
    pairs,
    cell: check.cell,
    neighborMatched: check.neighborMatched,
    railPlanTiles: params.railPlanTiles ?? [],
    railBuildCost: params.railBuildCost ?? 0,
    railDurationSec: params.railDurationSec,
    config,
  });
}

function classifyDemolishOutcome(
  pair: BorderPairView,
  kind: BorderPortKind,
): { readonly outcomeKind: BorderDemolishOutcomeKind; readonly summaryText: string } {
  const port = pair.ports[kind];
  if (port?.neighborSide.connectConstruction != null) {
    return {
      outcomeKind: 'neighbor_connecting',
      summaryText: '对方正在接通，对方完工后需接回',
    };
  }
  const neighborRequests =
    port !== undefined &&
    isNeighborRequestingUs({
      hasNeighborCity: pair.neighborCityId !== null,
      neighborHead: port.neighborSide.head,
      everConnected: port.everConnected,
    });
  if (neighborRequests) {
    return {
      outcomeKind: 'neighbor_request_7d',
      summaryText: '拆后你这边将亮起 7 天接线期限',
    };
  }
  return {
    outcomeKind: 'port_disappears',
    summaryText: '拆后该边界接口将消失',
  };
}

function collectOwnedBorderQueries(
  pairs: readonly BorderPairView[],
): BorderPortConnectivityQuery[] {
  return collectBorderPortQueries(
    pairs,
    (_pair, _kind, port) => port.ourSide.head !== 'none' || port.ourSide.matched,
  );
}

function computeDemolishImpactFlags(
  pre: ReturnType<typeof evaluateBorderPortMatch>['ports'][number],
  post: ReturnType<typeof evaluateBorderPortMatch>['ports'][number],
  ourSideMatched: boolean,
): { readonly borderSegmentRemoved: boolean; readonly disconnectedOnly: boolean } | null {
  const borderSegmentRemoved = pre.detectedHead !== 'none' && post.detectedHead === 'none';
  const disconnectedOnly =
    !borderSegmentRemoved && (pre.matched || ourSideMatched) && !post.matched;
  return borderSegmentRemoved || disconnectedOnly
    ? { borderSegmentRemoved, disconnectedOnly }
    : null;
}

function inspectAffectedDemolishPort(
  pre: ReturnType<typeof evaluateBorderPortMatch>['ports'][number] | undefined,
  post: ReturnType<typeof evaluateBorderPortMatch>['ports'][number] | undefined,
  pairById: ReadonlyMap<string, BorderPairView>,
): AffectedBorderDemolishPort | null {
  if (!pre || !post) return null;
  const pair = pairById.get(pre.pairId);
  const port = pair?.ports[pre.kind];
  if (!pair || !port) return null;
  const flags = computeDemolishImpactFlags(pre, post, port.ourSide.matched);
  if (!flags) return null;
  const classified = classifyDemolishOutcome(pair, pre.kind);
  return {
    pairId: pair.pairId,
    edge: pair.edge,
    kind: pre.kind,
    cell: port.cell,
    tileIndex: getBorderTileIndex(pair.edge, port.cell),
    neighborName: pair.neighborName,
    outcomeKind: classified.outcomeKind,
    ...flags,
    summaryText: classified.summaryText,
  };
}

function excludesNormalGroundRoad(
  roads: readonly BorderRoadSegmentInput[],
  excludedRoadIds: ReadonlySet<number>,
): boolean {
  return (
    excludedRoadIds.size > 0 &&
    roads.some((road) => excludedRoadIds.has(road.id) && road.grade !== 'highway')
  );
}

/**
 * D10 拆除边界段预判：
 * 对比移除拟拆路段/铁路/设施前后的边界连通结果，输出三类结果及 1 秒长按/联网约束。
 */
export function evaluateBorderDemolishImpact(params: {
  readonly state: CitySimState;
  readonly pairs: readonly BorderPairView[];
  readonly excludedRoadIds?: readonly number[];
  readonly excludedRailIds?: readonly number[];
  readonly excludedObjectIds?: readonly number[];
  readonly isOnline: boolean;
}): BorderDemolishImpact {
  const queries = collectOwnedBorderQueries(params.pairs);
  if (queries.length === 0) {
    return {
      affectsBorderPort: false,
      requiresHold1s: false,
      requiresOnline: false,
      canConfirm: true,
      blockedByOffline: false,
      affectedPorts: [],
    };
  }
  const baseInput = {
    roads: listRoadSegments(params.state),
    rails: listRailSegments(params.state),
    objects: Array.from(params.state.facilities.values()),
    buildings: Array.from(params.state.buildings.values()),
    ports: queries,
  };
  const before = evaluateBorderPortMatch(baseInput);
  const excludedRoadIds = new Set(params.excludedRoadIds ?? []);
  const after = evaluateBorderPortMatch({
    ...baseInput,
    excludedRoadIds,
    excludedRailIds: new Set(params.excludedRailIds ?? []),
    excludedObjectIds: new Set(params.excludedObjectIds ?? []),
    ...(excludesNormalGroundRoad(baseInput.roads, excludedRoadIds)
      ? {}
      : { mainRoadComponents: before.mainRoadComponents }),
  });
  const pairById = new Map(params.pairs.map((p) => [p.pairId, p]));
  const affectedPorts: AffectedBorderDemolishPort[] = [];
  for (let i = 0; i < queries.length; i += 1) {
    const item = inspectAffectedDemolishPort(before.ports[i], after.ports[i], pairById);
    if (item) affectedPorts.push(item);
  }
  const affectsBorderPort = affectedPorts.length > 0;
  return {
    affectsBorderPort,
    requiresHold1s: affectsBorderPort,
    requiresOnline: affectsBorderPort,
    canConfirm: !affectsBorderPort || params.isOnline,
    blockedByOffline: affectsBorderPort && !params.isOnline,
    affectedPorts,
  };
}
