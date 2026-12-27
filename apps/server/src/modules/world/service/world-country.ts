import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import {
  computeCountryRegionSlotOrder,
  computeOrderKey,
  computeRegionSettleOffset,
  createCountry,
  DIRS,
  generateCountryName,
  generateRegionName,
  TERRAIN_VERSION,
  type CountryLayout,
  type CountryRegion,
  type CountrySlot,
} from '@city-link/terrain';
import { deriveCountrySeed, makeOrderedPairId } from '../../shared';
import type {
  CountryDoc,
  GatewayDoc,
  NewCountryBundle,
  RegionDoc,
  RiverNetworkDoc,
  SlotDoc,
} from '../repository/world-repository';

/** 按国家时钟原点与地区结算偏移，计算不滞后于 `fromMs` 的下一次确定性结算时间戳。 */
export function computeNextRegionSettleAt(
  clockOrigin: number,
  settleOffsetSec: number,
  fromMs: number,
  cycleSec = BALANCE_CONFIG_V1.time.settlementIntervalSec,
): number {
  const cycleMs = Math.max(60, Math.trunc(cycleSec)) * 1_000;
  const offsetMs = Math.max(0, Math.trunc(settleOffsetSec)) * 1_000;
  const firstAnchor = clockOrigin + cycleMs + offsetMs;
  if (firstAnchor > fromMs) return firstAnchor;
  const steps = Math.floor((fromMs - firstAnchor) / cycleMs) + 1;
  return firstAnchor + steps * cycleMs;
}

function buildRegionDoc(
  country: CountryDoc,
  layoutRegion: CountryRegion,
  regionSeq: number,
): RegionDoc {
  const halfGameDaySec = Math.floor(BALANCE_CONFIG_V1.time.settlementIntervalSec / 2);
  const settleOffset = computeRegionSettleOffset(regionSeq, halfGameDaySec);
  const regionId = `${country.id}_${String(regionSeq)}`;

  return {
    id: regionId,
    country_id: country.id,
    country_seq: country.seq,
    seq: regionSeq,
    layout_region_id: layoutRegion.id,
    name: generateRegionName(country.seq, regionSeq, layoutRegion.climate),
    grid_x: layoutRegion.rx,
    grid_y: layoutRegion.ry,
    climate: layoutRegion.climate,
    settle_offset: settleOffset,
    next_settle_at: computeNextRegionSettleAt(
      country.clock_origin,
      settleOffset,
      country.clock_origin,
    ),
    state: 'generating',
    city_count: 0,
    opened_at: null,
  };
}

function collectSlotEdges(cSlot: CountrySlot): {
  outerEdges: ('N' | 'E' | 'S' | 'W')[];
  riverEdges: ('N' | 'E' | 'S' | 'W')[];
} {
  const outerEdges: ('N' | 'E' | 'S' | 'W')[] = [];
  const riverEdges: ('N' | 'E' | 'S' | 'W')[] = [];
  for (const dir of DIRS) {
    const edge = cSlot.edges[dir];
    if (edge.type === 'coast' || edge.type === 'mountain') {
      outerEdges.push(dir);
    }
    if (edge.riverOffset >= 0 || cSlot.seaMouthSide === dir) {
      riverEdges.push(dir);
    }
  }
  return { outerEdges, riverEdges };
}

function buildRegionSlots(
  country: CountryDoc,
  regionDoc: RegionDoc,
  layout: CountryLayout,
  openedLayoutRegionIds: readonly number[],
): SlotDoc[] {
  const layoutRegion = layout.regions[regionDoc.layout_region_id];
  if (!layoutRegion) return [];

  const order = computeCountryRegionSlotOrder(
    layout,
    regionDoc.layout_region_id,
    openedLayoutRegionIds,
  );
  const byLocalCoord = new Map<string, CountrySlot>();
  for (const s of layoutRegion.slots) {
    byLocalCoord.set(`${String(s.slotX)},${String(s.slotY)}`, s);
  }

  const docs: SlotDoc[] = [];
  for (const item of order) {
    const cSlot = byLocalCoord.get(`${String(item.x)},${String(item.y)}`);
    if (!cSlot) continue;
    const { outerEdges, riverEdges } = collectSlotEdges(cSlot);
    docs.push({
      id: `${regionDoc.id}_${String(item.seq)}`,
      country_id: country.id,
      country_seq: country.seq,
      region_id: regionDoc.id,
      region_seq: regionDoc.seq,
      layout_slot_id: cSlot.id,
      x: cSlot.slotX,
      y: cSlot.slotY,
      gx: cSlot.gx,
      gy: cSlot.gy,
      seq: item.seq,
      order_key: computeOrderKey(country.seq, regionDoc.seq, item.seq),
      free: false,
      coastal: cSlot.coastal,
      gateway: cSlot.gateway,
      confluence: cSlot.confluence,
      inland: cSlot.inland,
      gateway_id: null,
      edge: outerEdges,
      river_edges: riverEdges,
      terrain_ready: false,
      terrain_version: TERRAIN_VERSION,
      terrain_file_id: null,
      terrain_score: 0,
      mineral_area: 0,
      edge_buildable: null,
      has_mountain: false,
      has_forest: false,
      has_navigable_river: false,
      city_id: null,
      held_by: null,
      held_until: null,
      held_for: null,
    });
  }
  return docs;
}

function buildGateways(
  countryId: string,
  layout: CountryLayout,
  slotsByLayoutId: ReadonlyMap<number, SlotDoc>,
): GatewayDoc[] {
  const gateways: GatewayDoc[] = [];
  for (const gw of layout.gateways) {
    const slotA = slotsByLayoutId.get(gw.a);
    const slotB = slotsByLayoutId.get(gw.b);
    if (!slotA || !slotB) continue;
    const orderedA = slotA.id < slotB.id ? slotA.id : slotB.id;
    const orderedB = slotA.id < slotB.id ? slotB.id : slotA.id;
    const id = makeOrderedPairId(orderedA, orderedB);
    slotA.gateway_id = id;
    slotB.gateway_id = id;
    gateways.push({ id, country_id: countryId, slot_a: orderedA, slot_b: orderedB });
  }
  return gateways;
}

/** 按国家序号构建完整的国家、河网、4 地区、64 位置与跨地区口岸文档集。 */
export function buildCountryBundle(countrySeq: number, nowMs: number): NewCountryBundle {
  const seed = deriveCountrySeed(countrySeq);
  const layout = createCountry(seed);
  const countryId = `c_${String(countrySeq)}`;

  const country: CountryDoc = {
    id: countryId,
    seq: countrySeq,
    name: generateCountryName(countrySeq),
    seed,
    terrain_version: TERRAIN_VERSION,
    clock_origin: nowMs,
    shape: layout.regions.map((r) => [r.rx, r.ry] as const),
    created_at: nowMs,
  };

  const regions: RegionDoc[] = [];
  const slots: SlotDoc[] = [];
  const openedIds: number[] = [];

  for (let i = 0; i < layout.regions.length; i += 1) {
    const layoutRegion = layout.regions[i];
    if (!layoutRegion) continue;
    const regionDoc = buildRegionDoc(country, layoutRegion, i + 1);
    regions.push(regionDoc);
    const regionSlots = buildRegionSlots(country, regionDoc, layout, openedIds);
    slots.push(...regionSlots);
    openedIds.push(layoutRegion.id);
  }

  const slotsByLayoutId = new Map<number, SlotDoc>();
  for (const slot of slots) {
    slotsByLayoutId.set(slot.layout_slot_id, slot);
  }
  const gateways = buildGateways(countryId, layout, slotsByLayoutId);
  const riverNetwork: RiverNetworkDoc = {
    id: countryId,
    country_id: countryId,
    paths: layout.riverNetwork.treeEdges,
    slot_entries: layout.riverNetwork.slotEntries,
  };

  return { country, riverNetwork, regions, slots, gateways };
}
