/** 路、铁轨、设施和线路共用一套编号：一个编号只能属于一种对象，工程才不会认错对象。 */

import type { SyncChanges } from '@city-link/protocol';
import type { ClipCollector, SyncClipReason } from './sync-verify-types';
import type { VerifiedCityState } from './verified-codec';

interface Identified {
  readonly id: number;
}

/** 去掉本批里编号已经属于别种对象的上报；编号移除以后也不能马上换给别种对象。 */
export function dropReusedIds(
  changes: SyncChanges,
  base: Pick<VerifiedCityState, 'roads' | 'rails' | 'objects' | 'transitLines'>,
  clips: ClipCollector,
): SyncChanges {
  const existing = [base.roads, base.rails, base.objects, base.transitLines ?? []].map(
    (items: readonly Identified[]) => new Set(items.map(({ id }) => id)),
  );
  const claimed = new Map<number, number>();
  const keepOwn = <T extends Identified>(
    kind: number,
    items: readonly T[],
    reason: SyncClipReason,
  ): T[] =>
    items.filter(({ id }) => {
      const owner = claimed.get(id) ?? existing.findIndex((ids) => ids.has(id));
      if (owner !== kind && owner >= 0 && !existing[kind]?.has(id)) {
        clips.add(reason);
        return false;
      }
      claimed.set(id, kind);
      return true;
    });
  const { transitLinesUpsert } = changes;
  return {
    ...changes,
    roadsUpsert: keepOwn(0, changes.roadsUpsert, 'ROAD_REJECTED'),
    railsUpsert: keepOwn(1, changes.railsUpsert, 'RAIL_REJECTED'),
    objectsUpsert: keepOwn(2, changes.objectsUpsert, 'FACILITY_REJECTED'),
    ...(transitLinesUpsert && {
      transitLinesUpsert: keepOwn(3, transitLinesUpsert, 'TRANSIT_LINE_REJECTED'),
    }),
  };
}
