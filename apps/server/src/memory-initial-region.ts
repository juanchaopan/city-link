import {
  createCountry,
  generateSlot,
  TERRAIN_VERSION,
  type CountryLayout,
} from '@city-link/terrain';
import { cloneRecord, type MemoryDatabase } from './adapters/memory/store';
import { initialRegionTerrains, type InitialSlotTerrain } from './memory-terrain-cache';
import { buildTerrainFilePath, type TerrainStorage } from './modules/terrain';
import {
  buildCountryBundle,
  computeNextRegionSettleAt,
  type NewCountryBundle,
  type WorldRepository,
} from './modules/world';

const INITIAL_REGION_ID = 'c_1_1';

let cachedCountryOne: { bundle: NewCountryBundle; layout: CountryLayout } | null = null;

function getCountryOneTemplate(): { bundle: NewCountryBundle; layout: CountryLayout } {
  if (!cachedCountryOne) {
    const bundle = buildCountryBundle(1, 0);
    cachedCountryOne = { bundle, layout: createCountry(bundle.country.seed) };
  }
  return cachedCountryOne;
}

function getOrGenerateTerrain(slotId: string): InitialSlotTerrain | null {
  const cached = initialRegionTerrains.get(slotId);
  if (cached) return cached;

  const { bundle, layout } = getCountryOneTemplate();
  const slot = bundle.slots.find((s) => s.id === slotId && s.region_id === INITIAL_REGION_ID);
  if (!slot) return null;
  const cSlot = layout.slots[slot.layout_slot_id];
  if (!cSlot) return null;

  const generated = generateSlot(layout, cSlot);
  if (!generated.report.ok) {
    throw new Error(
      `位置 ${slot.id} 地形验收未通过: ${generated.report.failures.join(', ') || 'unknown'}`,
    );
  }
  const terrainVersion = generated.terrain.header.terrainVersion;
  const path = buildTerrainFilePath(bundle.country.seq, terrainVersion, slot.id);
  const entry: InitialSlotTerrain = {
    slotId: slot.id,
    fileId: `memory://${path}`,
    bytes: generated.encoded,
    terrainVersion,
    terrainScore: generated.terrainScore,
    mineralArea: generated.mineralArea,
    edgeBuildable: generated.edgeBuildable,
    hasMountain: generated.hasMountain,
    hasForest: generated.hasForest,
    hasNavigableRiver: generated.hasNavigableRiver,
  };
  initialRegionTerrains.set(slotId, entry);
  return entry;
}

/** 生成第 1 地区全部 16 个位置的地形。 */
export function generateInitialRegionTerrains(): InitialSlotTerrain[] {
  return getCountryOneTemplate().bundle.slots.flatMap(({ id, region_id }) => {
    const entry = region_id === INITIAL_REGION_ID ? getOrGenerateTerrain(id) : null;
    return entry ? [entry] : [];
  });
}

function hydrateSlotTerrain(db: MemoryDatabase, slotId: string): void {
  const slot = db.slots.get(slotId);
  if (slot?.region_id !== INITIAL_REGION_ID || slot.edge_buildable !== null) return;
  const entry = getOrGenerateTerrain(slotId);
  if (!entry) return;

  db.terrainFiles.set(entry.fileId, entry.bytes.slice());
  slot.terrain_ready = true;
  slot.terrain_file_id = entry.fileId;
  slot.terrain_version = entry.terrainVersion;
  slot.terrain_score = entry.terrainScore;
  slot.mineral_area = entry.mineralArea;
  slot.edge_buildable = cloneRecord(entry.edgeBuildable);
  slot.has_mountain = entry.hasMountain;
  slot.has_forest = entry.hasForest;
  slot.has_navigable_river = entry.hasNavigableRiver;
}

/** 写入第 1 国家，并把第 1 地区标成已开放；地形等到用到那个位置时才生成。 */
export function hydrateInitialCountry(db: MemoryDatabase, nowMs: number): void {
  const { bundle } = getCountryOneTemplate();
  const country = cloneRecord(bundle.country);
  country.clock_origin = nowMs;
  country.created_at = nowMs;
  db.countries.set(country.id, country);
  db.riverNetworks.set(bundle.riverNetwork.id, cloneRecord(bundle.riverNetwork));

  for (const region of bundle.regions) {
    const copy = cloneRecord(region);
    copy.next_settle_at = computeNextRegionSettleAt(nowMs, copy.settle_offset, nowMs);
    if (copy.id === INITIAL_REGION_ID) {
      copy.state = 'open';
      copy.opened_at = nowMs;
    }
    db.regions.set(copy.id, copy);
  }
  for (const slot of bundle.slots) {
    const copy = cloneRecord(slot);
    if (copy.region_id === INITIAL_REGION_ID) {
      const path = buildTerrainFilePath(country.seq, TERRAIN_VERSION, copy.id);
      copy.free = true;
      copy.terrain_ready = true;
      copy.terrain_file_id = `memory://${path}`;
    }
    db.slots.set(copy.id, copy);
  }
  for (const gw of bundle.gateways) {
    db.gateways.set(gw.id, cloneRecord(gw));
  }
}

export function wrapWorldRepositoryForLazyHydration(
  db: MemoryDatabase,
  inner: WorldRepository,
): WorldRepository {
  return {
    ...inner,
    findSlotById(slotId) {
      hydrateSlotTerrain(db, slotId);
      return inner.findSlotById(slotId);
    },
    async findSlotsByIds(slotIds) {
      for (const slotId of slotIds) hydrateSlotTerrain(db, slotId);
      return inner.findSlotsByIds(slotIds);
    },
    async findSlotsByCountryCoords(countryId, coords) {
      const slots = await inner.findSlotsByCountryCoords(countryId, coords);
      return slots.map((slot) => {
        hydrateSlotTerrain(db, slot.id);
        const hydrated = db.slots.get(slot.id);
        return hydrated ? cloneRecord(hydrated) : slot;
      });
    },
    async findFreeSlotsOrdered(limit, afterOrderKey) {
      const slots = await inner.findFreeSlotsOrdered(limit, afterOrderKey);
      return slots.map((slot) => {
        hydrateSlotTerrain(db, slot.id);
        const hydrated = db.slots.get(slot.id);
        return hydrated ? cloneRecord(hydrated) : slot;
      });
    },
    tryHoldSlot(input) {
      hydrateSlotTerrain(db, input.slotId);
      return inner.tryHoldSlot(input);
    },
  };
}

export function wrapTerrainStorageForLazyHydration(
  db: MemoryDatabase,
  inner: TerrainStorage,
): TerrainStorage {
  return {
    putTerrainFile: (path, bytes) => inner.putTerrainFile(path, bytes),
    getTerrainFile(fileId) {
      if (!db.terrainFiles.has(fileId)) {
        const match = /\/(c_1_1_\d+)\.bin\.gz$/.exec(fileId);
        if (match?.[1]) hydrateSlotTerrain(db, match[1]);
      }
      return inner.getTerrainFile(fileId);
    },
  };
}
