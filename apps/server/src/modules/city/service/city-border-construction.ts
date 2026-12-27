import type {
  BorderPortActiveHead,
  EdgeDirection,
  SyncConstruction,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  getBorderTileIndex,
  getRoadUnlockLevel,
  isValidBorderCell,
  RAIL_UNLOCK_LEVEL,
  tileXOf,
  tileYOf,
  type VerifiedCityState,
} from '@city-link/sim';
import { resolveAdjacentSlotEdge, type SlotDoc } from '../../world';
import type { BorderPairDoc, LastBatchImmediateOpRecord } from '../repository/city-repository';

/** 按实际边界线头形态计算所需的城市解锁等级（匝道 1 级、铁路/货运站 3 级、高速 7 级）。 */
export function getRequiredLevelForBorderHead(head: BorderPortActiveHead): number {
  if (head === 'highway') return getRoadUnlockLevel('highway');
  if (head === 'rail' || head === 'freight_station') return RAIL_UNLOCK_LEVEL;
  return 1;
}

/** 判定设施矩形（含四向正交邻接边）是否接触指定地图格，与 `libs/sim` 连通判定一致。 */
export function doesFacilityContactTile(
  fac: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
  tileIndex: number,
): boolean {
  const x = tileXOf(tileIndex);
  const y = tileYOf(tileIndex);
  const inX = x >= fac.anchorX && x < fac.anchorX + fac.width;
  const inY = y >= fac.anchorY && y < fac.anchorY + fac.depth;
  const nearX = x >= fac.anchorX - 1 && x <= fac.anchorX + fac.width;
  const nearY = y >= fac.anchorY - 1 && y <= fac.anchorY + fac.depth;
  return (inX && nearY) || (inY && nearX);
}

function isBorderFreightStation(fac: SyncFacilityObject): boolean {
  return (
    fac.kind === 'transport_facility' &&
    (fac.subtype === 'rail_freight_station' || fac.subtype === 'railFreightStation')
  );
}

function isBorderRamp(fac: SyncFacilityObject): boolean {
  return fac.kind === 'transport_facility' && fac.subtype === 'ramp';
}

interface MatchedBorderPhysical {
  readonly objectIds: ReadonlySet<number>;
  readonly constructingFacilities: readonly SyncFacilityObject[];
}

function findMatchingBorderPhysicalObjects(
  verifiedState: VerifiedCityState,
  head: BorderPortActiveHead,
  borderTile: number,
  nowMs: number,
): MatchedBorderPhysical {
  if (head === 'highway') {
    const ids = verifiedState.roads
      .filter((road) => road.grade === 'highway' && road.tiles.includes(borderTile))
      .map((road) => road.id);
    return { objectIds: new Set(ids), constructingFacilities: [] };
  }
  if (head === 'rail') {
    const ids = verifiedState.rails
      .filter((rail) => rail.tiles.includes(borderTile))
      .map((rail) => rail.id);
    return { objectIds: new Set(ids), constructingFacilities: [] };
  }
  const matcher = head === 'ramp' ? isBorderRamp : isBorderFreightStation;
  const facilities = verifiedState.objects.filter(
    (obj) =>
      obj.status !== 'demolishing' && matcher(obj) && doesFacilityContactTile(obj, borderTile),
  );
  const constructingFacilities = facilities.filter(
    (obj) => obj.status === 'constructing' || obj.finishAt > nowMs,
  );
  return {
    objectIds: new Set(facilities.map((obj) => obj.id)),
    constructingFacilities,
  };
}

function pickAuthoritativeActiveConstruction(
  activeConstructions: readonly SyncConstruction[],
  clientConstructionId: number | undefined,
): SyncConstruction | null {
  if (activeConstructions.length === 0) return null;
  let maxFinishAt = 0;
  for (const item of activeConstructions) {
    if (item.finishAt > maxFinishAt) maxFinishAt = item.finishAt;
  }
  if (clientConstructionId !== undefined) {
    const matchedClient = activeConstructions.find(
      (item) => item.id === clientConstructionId && item.finishAt === maxFinishAt,
    );
    if (matchedClient) return matchedClient;
  }
  let chosen: SyncConstruction | null = null;
  for (const item of activeConstructions) {
    if (item.finishAt !== maxFinishAt) continue;
    if (!chosen || item.id < chosen.id) chosen = item;
  }
  return chosen;
}

function getFallbackFacilityDurationMs(head: BorderPortActiveHead): number {
  const sec =
    head === 'ramp'
      ? BALANCE_CONFIG_V1.time.constructionSec.ramp
      : BALANCE_CONFIG_V1.time.constructionSec.railFreightStation;
  return sec * 1_000;
}

function isClientConstructionAcceptable(params: {
  clientConstructionId: number | undefined;
  activeConstructions: readonly SyncConstruction[];
  authoritativeActive: SyncConstruction | null;
}): boolean {
  const { clientConstructionId, activeConstructions, authoritativeActive } = params;
  if (clientConstructionId === undefined) return true;
  const matched = activeConstructions.find((item) => item.id === clientConstructionId);
  if (!matched) return false;
  if (authoritativeActive !== null && matched.id !== authoritativeActive.id) return false;
  return true;
}

export type AuthoritativeBorderConstructionResult =
  | { readonly valid: false }
  | {
      readonly valid: true;
      readonly constructionId: number | undefined;
      readonly isConstructing: boolean;
      readonly finishAt: number;
    };

/**
 * 服务端权威推导并校验边界接口操作对应的物理设施/干线及在建工程：
 * - 强制要求边界格存在对应类型的真实物理设施/路段/轨段；
 * - 仅接受归属于该边界物理对象的非 demolish 工程；
 * - 若物理对象仍在建，强制绑定权威工程与完工时刻，禁止客户端用无关或零工期工程替代。
 */
export function resolveAuthoritativeBorderConstruction(params: {
  verifiedState: VerifiedCityState;
  head: BorderPortActiveHead;
  ourEdge: EdgeDirection;
  cell: number;
  clientConstructionId: number | undefined;
  nowMs: number;
}): AuthoritativeBorderConstructionResult {
  const { verifiedState, head, ourEdge, cell, clientConstructionId, nowMs } = params;
  if (!isValidBorderCell(cell)) return { valid: false };
  const borderTile = getBorderTileIndex(ourEdge, cell);
  const physical = findMatchingBorderPhysicalObjects(verifiedState, head, borderTile, nowMs);
  if (physical.objectIds.size === 0) return { valid: false };

  const activeConstructions = verifiedState.constructions.filter(
    (item) =>
      item.kind !== 'demolish' && item.finishAt > nowMs && physical.objectIds.has(item.objectId),
  );
  const authoritativeActive = pickAuthoritativeActiveConstruction(
    activeConstructions,
    clientConstructionId,
  );
  if (
    !isClientConstructionAcceptable({
      clientConstructionId,
      activeConstructions,
      authoritativeActive,
    })
  ) {
    return { valid: false };
  }

  const maxFacilityFinishAt = physical.constructingFacilities.reduce(
    (max, obj) => Math.max(max, obj.finishAt),
    0,
  );
  if (authoritativeActive) {
    return {
      valid: true,
      constructionId: authoritativeActive.id,
      isConstructing: true,
      finishAt: Math.max(nowMs, authoritativeActive.finishAt, maxFacilityFinishAt),
    };
  }
  if (physical.constructingFacilities.length > 0) {
    return {
      valid: true,
      constructionId: undefined,
      isConstructing: true,
      finishAt: Math.max(maxFacilityFinishAt, nowMs + getFallbackFacilityDurationMs(head)),
    };
  }
  return {
    valid: true,
    constructionId: undefined,
    isConstructing: false,
    finishAt: nowMs,
  };
}

function resolveOpHeadForOwnershipCheck(
  op: Pick<LastBatchImmediateOpRecord, 'type' | 'kind' | 'head'>,
): BorderPortActiveHead {
  if (op.type === 'build_border') return op.kind;
  return op.head ?? (op.kind === 'highway' ? 'ramp' : 'freight_station');
}

function resolveOpBorderCellForOwnership(
  op: Pick<LastBatchImmediateOpRecord, 'type' | 'kind' | 'cell'>,
  existingPair: BorderPairDoc | null,
): number | null {
  const cell = op.type === 'build_border' ? op.cell : existingPair?.ports[op.kind]?.cell;
  return cell != null && isValidBorderCell(cell) ? cell : null;
}

function resolveBorderOwnershipTarget(params: {
  op: Pick<LastBatchImmediateOpRecord, 'type' | 'kind' | 'head' | 'cell' | 'constructionId'>;
  ourSlot: SlotDoc | null;
  neighborSlot: SlotDoc | null;
  existingPair: BorderPairDoc | null;
}): {
  readonly constructionId: number;
  readonly head: BorderPortActiveHead;
  readonly borderTile: number;
} | null {
  const { op, ourSlot, neighborSlot, existingPair } = params;
  if (op.type !== 'build_border' && op.type !== 'connect_border') return null;
  if (op.constructionId == null || !ourSlot || !neighborSlot) return null;
  const ourEdge = resolveAdjacentSlotEdge(ourSlot, neighborSlot);
  const cell = resolveOpBorderCellForOwnership(op, existingPair);
  if (!ourEdge || cell === null) return null;
  return {
    constructionId: op.constructionId,
    head: resolveOpHeadForOwnershipCheck(op),
    borderTile: getBorderTileIndex(ourEdge, cell),
  };
}

/**
 * 写入 `cancelled_construction` 前的终道防线归属与资格校验：
 * 确认 `op.constructionId` 确实是 `verifiedState.constructions` 中归属于本口边界物理设施/干线的未完工非拆除工程，
 * 且属于本批新建工程或仍在撤销窗内，防止将历史旧工程洗成 100% 服务端取消退款。
 */
export function isBorderConstructionOwnedByOp(params: {
  op: Pick<
    LastBatchImmediateOpRecord,
    'type' | 'kind' | 'head' | 'cell' | 'constructionId' | 'constructionCreatedInBatch'
  >;
  verifiedState: VerifiedCityState;
  ourSlot: SlotDoc | null;
  neighborSlot: SlotDoc | null;
  existingPair: BorderPairDoc | null;
  nowMs: number;
}): boolean {
  const target = resolveBorderOwnershipTarget(params);
  if (!target) return false;
  const physical = findMatchingBorderPhysicalObjects(
    params.verifiedState,
    target.head,
    target.borderTile,
    params.nowMs,
  );
  if (physical.objectIds.size === 0) return false;
  const createdInBatch = Boolean(params.op.constructionCreatedInBatch);
  return params.verifiedState.constructions.some(
    (item) =>
      item.id === target.constructionId &&
      item.kind !== 'demolish' &&
      item.finishAt > params.nowMs &&
      (createdInBatch || item.undoUntil > params.nowMs) &&
      physical.objectIds.has(item.objectId),
  );
}
