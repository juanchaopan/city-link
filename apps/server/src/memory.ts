import type { GameResponse, LegacyStubKind } from '@city-link/protocol';
import {
  createCountry,
  generateSlot,
  TERRAIN_VERSION,
  type CountryLayout,
  type EdgeBuildableSummary,
} from '@city-link/terrain';
import { createMemoryCityRepository } from './adapters/memory/city-repository';
import {
  createMemoryContentModerator,
  type MemoryModeratorMode,
} from './adapters/memory/content-moderator';
import { memoryHashOpenid } from './adapters/memory/hash-openid';
import { createMemoryIdGenerator } from './adapters/memory/id-generator';
import { createMemoryIdentityRepository } from './adapters/memory/identity-repository';
import {
  createMemoryJobQueueRepository,
  createMemoryOpsSwitchRepository,
} from './adapters/memory/ops-repository';
import { cloneRecord, createMemoryDatabase, type MemoryDatabase } from './adapters/memory/store';
import { createMemoryTerrainStorage } from './adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from './adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from './adapters/memory/verified-storage';
import { createMemoryWorldRepository } from './adapters/memory/world-repository';
import { createGameApp, type GameApp } from './app';
import type { TickOptions, TickResult } from './modules/ops';
import { makeOrderedPairId } from './modules/shared';
import { buildTerrainFilePath, type TerrainStorage } from './modules/terrain';
import { buildCountryBundle, type NewCountryBundle, type WorldRepository } from './modules/world';

const LOCAL_OPENID = 'local-player';
const INITIAL_REGION_ID = 'c_1_1';

export interface MemoryServerOptions {
  now?: () => number;
  pregenerateInitialRegion?: boolean;
  conflictRetryDelayMs?: number;
}

export interface SeedLegacyStubInput {
  slotId: string;
  neighborSlotId: string;
  neighborCityId: string | null;
  kind: LegacyStubKind;
  cell: number;
}

export interface MemoryServer {
  call: (request: unknown, openid?: string) => Promise<GameResponse>;
  readTerrainFile: (fileId: string) => Promise<Uint8Array | null>;
  uploadCloudFile: (cloudPath: string, bytes: Uint8Array) => Promise<string>;
  downloadCloudFile: (fileIdOrPath: string) => Promise<Uint8Array | null>;
  runTick: (options?: TickOptions) => Promise<TickResult>;
  seedLegacyBorderStub: (input: SeedLegacyStubInput) => void;
  setOpsSwitch: (key: string, value: unknown) => void;
  setModerationMode: (mode: MemoryModeratorMode) => void;
  beginCityEnd: (cityId: string, reason: string) => Promise<boolean>;
  readonly app: GameApp;
  readonly database: MemoryDatabase;
}

interface CachedSlotTerrain {
  slotId: string;
  fileId: string;
  bytes: Uint8Array;
  terrainVersion: number;
  terrainScore: number;
  mineralArea: number;
  edgeBuildable: EdgeBuildableSummary;
  hasMountain: boolean;
  hasForest: boolean;
  hasNavigableRiver: boolean;
}

let cachedCountryOne: { bundle: NewCountryBundle; layout: CountryLayout } | null = null;
const cachedRegionOneTerrains = new Map<string, CachedSlotTerrain>();

function getCountryOneTemplate(): { bundle: NewCountryBundle; layout: CountryLayout } {
  if (!cachedCountryOne) {
    const bundle = buildCountryBundle(1, 0);
    cachedCountryOne = { bundle, layout: createCountry(bundle.country.seed) };
  }
  return cachedCountryOne;
}

function getOrGenerateRegionOneTerrain(slotId: string): CachedSlotTerrain | null {
  const cached = cachedRegionOneTerrains.get(slotId);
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
  const entry: CachedSlotTerrain = {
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
  cachedRegionOneTerrains.set(slotId, entry);
  return entry;
}

function hydrateSlotTerrainIntoDb(db: MemoryDatabase, slotId: string): void {
  const slot = db.slots.get(slotId);
  if (slot?.region_id !== INITIAL_REGION_ID || slot.edge_buildable !== null) return;
  const entry = getOrGenerateRegionOneTerrain(slotId);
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

function hydrateInitialCountrySync(db: MemoryDatabase, nowMs: number): void {
  const { bundle } = getCountryOneTemplate();
  const country = cloneRecord(bundle.country);
  country.clock_origin = nowMs;
  country.created_at = nowMs;
  db.countries.set(country.id, country);
  db.riverNetworks.set(bundle.riverNetwork.id, cloneRecord(bundle.riverNetwork));

  for (const region of bundle.regions) {
    const copy = cloneRecord(region);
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

function wrapWorldRepositoryForLazyHydration(
  db: MemoryDatabase,
  inner: WorldRepository,
): WorldRepository {
  return {
    ...inner,
    findSlotById(slotId) {
      hydrateSlotTerrainIntoDb(db, slotId);
      return inner.findSlotById(slotId);
    },
    async findFreeSlotsOrdered(limit, afterOrderKey) {
      const slots = await inner.findFreeSlotsOrdered(limit, afterOrderKey);
      return slots.map((slot) => {
        hydrateSlotTerrainIntoDb(db, slot.id);
        const hydrated = db.slots.get(slot.id);
        return hydrated ? cloneRecord(hydrated) : slot;
      });
    },
    tryHoldSlot(input) {
      hydrateSlotTerrainIntoDb(db, input.slotId);
      return inner.tryHoldSlot(input);
    },
  };
}

function wrapTerrainStorageForLazyHydration(
  db: MemoryDatabase,
  inner: TerrainStorage,
): TerrainStorage {
  return {
    putTerrainFile: (path, bytes) => inner.putTerrainFile(path, bytes),
    getTerrainFile(fileId) {
      if (!db.terrainFiles.has(fileId)) {
        const match = /\/(c_1_1_\d+)\.bin\.gz$/.exec(fileId);
        if (match?.[1]) hydrateSlotTerrainIntoDb(db, match[1]);
      }
      return inner.getTerrainFile(fileId);
    },
  };
}

function insertLegacyStub(db: MemoryDatabase, input: SeedLegacyStubInput): void {
  const orderedA = input.slotId < input.neighborSlotId ? input.slotId : input.neighborSlotId;
  const orderedB = input.slotId < input.neighborSlotId ? input.neighborSlotId : input.slotId;
  const id = makeOrderedPairId(orderedA, orderedB);
  const neighborIsA = orderedA === input.neighborSlotId;
  const existing = db.borderPairs.get(id) ?? {
    id,
    slot_a: orderedA,
    slot_b: orderedB,
    city_a: null,
    city_b: null,
    version: 1,
    ports: {},
  };
  if (neighborIsA) {
    existing.city_a = input.neighborCityId;
  } else {
    existing.city_b = input.neighborCityId;
  }
  existing.ports[input.kind] = {
    cell: input.cell,
    side_a: { head: neighborIsA ? input.kind : 'none' },
    side_b: { head: neighborIsA ? 'none' : input.kind },
  };
  db.borderPairs.set(id, existing);
}

/** 创建完整内存服务端实例：默认开放第 1 国家第 1 地区 16 个位置，零等待进入预览。 */
export function createMemoryServer(options: MemoryServerOptions = {}): MemoryServer {
  const now = options.now ?? (() => Date.now());
  const db = createMemoryDatabase();
  const moderator = createMemoryContentModerator();
  const pregenerate = options.pregenerateInitialRegion ?? true;

  if (pregenerate) {
    hydrateInitialCountrySync(db, now());
  }

  const baseStorage = createMemoryTerrainStorage(db);
  const terrainStorage = pregenerate
    ? wrapTerrainStorageForLazyHydration(db, baseStorage)
    : baseStorage;
  const baseWorldRepo = createMemoryWorldRepository(db);
  const worldRepository = pregenerate
    ? wrapWorldRepositoryForLazyHydration(db, baseWorldRepo)
    : baseWorldRepo;

  const verifiedStorage = createMemoryVerifiedStorage(db);

  const app = createGameApp({
    now,
    generateId: createMemoryIdGenerator('mem'),
    hashOpenid: memoryHashOpenid,
    moderator,
    identityRepository: createMemoryIdentityRepository(db),
    terrainStorage,
    verifiedStorage,
    worldRepository,
    cityRepository: createMemoryCityRepository(db),
    tradeRepository: createMemoryTradeRepository(db),
    jobRepository: createMemoryJobQueueRepository(db),
    switchRepository: createMemoryOpsSwitchRepository(db),
    conflictRetryDelayMs: options.conflictRetryDelayMs,
  });

  let requestCount = 0;

  return {
    call(request, openid = LOCAL_OPENID) {
      requestCount += 1;
      return app.handle(request, { openid, requestId: `local-${String(requestCount)}` });
    },
    readTerrainFile: (fileId) => terrainStorage.getTerrainFile(fileId),
    uploadCloudFile: (cloudPath, bytes) => verifiedStorage.write(cloudPath, bytes),
    downloadCloudFile: (fileIdOrPath) => verifiedStorage.read(fileIdOrPath),
    runTick: (tickOptions) => app.runTick(tickOptions),
    seedLegacyBorderStub(input) {
      insertLegacyStub(db, input);
    },
    setOpsSwitch(key, value) {
      db.opsSwitches.set(key, { key, value, updated_at: now() });
      app.ops.invalidateSwitchCache();
    },
    setModerationMode(mode) {
      moderator.setMode(mode);
    },
    beginCityEnd: (cityId, reason) => app.city.beginCityEnd(cityId, reason),
    app,
    database: db,
  };
}
