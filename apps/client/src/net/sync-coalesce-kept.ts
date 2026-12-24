/**
 * 抵消取消的工程时，把没有退的钱挪到用着它的那一批。
 *
 * 几条线共用一格时，先修的付钱。先修的取消以后，那一格的钱留给还在用的线；服务端没见过取消掉的工程，
 * 会认为这一格是剩下的线新修的，所以钱要算在上报那条线的批次里。
 */

import type { SyncChanges, SyncFacilityObject, SyncRoadSegment } from '@city-link/protocol';
import {
  type CoalesceableQueuedBatch,
  isSingleUnsentBatch,
  type KeptCharge,
  type SendProgress,
} from './sync-coalesce-batch';

const MAP_GRID_SIZE = 256;

function getRoadLayer({ grade, elevated }: SyncRoadSegment): KeptCharge['layer'] {
  if (grade !== 'highway') return 'normal_road';
  return elevated ? 'elevated_highway' : 'ground_highway';
}

function coversTile(object: SyncFacilityObject, tile: number): boolean {
  const dx = (tile % MAP_GRID_SIZE) - object.anchorX;
  const dy = Math.floor(tile / MAP_GRID_SIZE) - object.anchorY;
  return dx >= 0 && dx < object.width && dy >= 0 && dy < object.depth;
}

/** 批次里有没有东西用着这一格的钱；清林费由占着这一格的任何东西用着。 */
function isChargeHeld(
  { roadsUpsert, railsUpsert, objectsUpsert }: SyncChanges,
  { tile, layer }: KeptCharge,
): boolean {
  const isForest = layer === 'forest';
  return (
    roadsUpsert.some(
      (road) => (isForest || getRoadLayer(road) === layer) && road.tiles.includes(tile),
    ) ||
    ((isForest || layer === 'rail') && railsUpsert.some(({ tiles }) => tiles.includes(tile))) ||
    (isForest && objectsUpsert.some((object) => coversTile(object, tile)))
  );
}

/** 批次多付或少付一格的钱；`sign` 为 1 时多付。 */
function shiftCharge<TBatch extends CoalesceableQueuedBatch>(
  batch: TBatch,
  { amount, layer }: KeptCharge,
  sign: 1 | -1,
): TBatch {
  const forestTiles = layer === 'forest' ? sign : 0;
  return {
    ...batch,
    moneyDelta: batch.moneyDelta - sign * amount,
    expenseReported: batch.expenseReported + sign * amount,
    changes: {
      ...batch.changes,
      clearedForestTiles: batch.changes.clearedForestTiles + forestTiles,
    },
  };
}

/**
 * 从 `queue[fromIdx]` 起，给每一格的钱找到第一个用着它的批次并挪过去，记在批次的
 * `carriedCharges` 里，那一批的线再取消时接着往后挪。没有批次用着的钱留在原处。
 *
 * 用着钱的批次已经发出或者拆成了几份时不能再改，返回 null。
 */
export function moveKeptCharges<TBatch extends CoalesceableQueuedBatch>(
  queue: readonly TBatch[],
  fromIdx: number,
  charges: readonly KeptCharge[],
  progress: SendProgress,
): readonly TBatch[] | null {
  if (charges.length === 0) return queue;
  const next = queue.map((batch, idx) =>
    idx === fromIdx ? { ...batch, carriedCharges: [] } : batch,
  );
  for (const charge of charges) {
    const holderIdx = next.findIndex(
      ({ changes }, idx) => idx >= fromIdx && isChargeHeld(changes, charge),
    );
    const source = next[fromIdx];
    const holder = next[holderIdx];
    if (!source || !holder) continue;
    if (!isSingleUnsentBatch(holder, progress)) return null;
    if (holderIdx !== fromIdx) next[fromIdx] = shiftCharge(source, charge, -1);
    next[holderIdx] = {
      ...(holderIdx === fromIdx ? holder : shiftCharge(holder, charge, 1)),
      carriedCharges: [...(holder.carriedCharges ?? []), charge],
    };
  }
  return next;
}
