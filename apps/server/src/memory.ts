import type { GameResponse, LegacyStubKind } from '@city-link/protocol';
import { createMemoryCityRepository } from './adapters/memory/city-repository';
import {
  createMemoryContentModerator,
  type MemoryModeratorMode,
} from './adapters/memory/content-moderator';
import { memoryHashOpenid } from './adapters/memory/hash-openid';
import { createMemoryOpenidCipher } from './adapters/memory/openid-crypto';
import {
  createMemoryIdGenerator,
  createMemoryInviteCodeGenerator,
} from './adapters/memory/id-generator';
import { createMemoryIdentityRepository } from './adapters/memory/identity-repository';
import {
  createMemoryJobQueueRepository,
  createMemoryMailRepository,
  createMemoryNotifyQuotaRepository,
  createMemoryOpsSwitchRepository,
  createMemoryWeChatSubscribeSender,
  type MemoryWeChatSubscribeSender,
} from './adapters/memory/ops-repository';
import { createMemoryDatabase, type MemoryDatabase } from './adapters/memory/store';
import { createMemoryTerrainStorage } from './adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from './adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from './adapters/memory/verified-storage';
import { createMemoryWorldRepository } from './adapters/memory/world-repository';
import { createGameApp, type AppDependencies, type GameApp } from './app';
import type { AdCallbackHandler } from './handler/ad-callback';
import type { AdminHttpResponse } from './handler/admin-router';
import {
  hydrateInitialCountry,
  wrapTerrainStorageForLazyHydration,
  wrapWorldRepositoryForLazyHydration,
} from './memory-initial-region';
import type { AlertNotifier, TickOptions, TickResult } from './modules/ops';
import { makeOrderedPairId } from './modules/shared';

const LOCAL_OPENID = 'local-player';

export interface MemoryServerOptions {
  now?: () => number;
  pregenerateInitialRegion?: boolean;
  conflictRetryDelayMs?: number;
  adminHmacSecret?: string;
  alertNotifier?: AlertNotifier;
  createAdCallback?: AppDependencies['createAdCallback'];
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
  callAdmin: (request: unknown, openid?: string) => Promise<GameResponse>;
  handleAdminHttp: (event: unknown, openid?: string) => Promise<AdminHttpResponse>;
  handleAdCallback: AdCallbackHandler;
  readTerrainFile: (fileId: string) => Promise<Uint8Array | null>;
  uploadCloudFile: (cloudPath: string, bytes: Uint8Array) => Promise<string>;
  downloadCloudFile: (fileIdOrPath: string) => Promise<Uint8Array | null>;
  runTick: (options?: TickOptions) => Promise<TickResult>;
  seedLegacyBorderStub: (input: SeedLegacyStubInput) => void;
  setOpsSwitch: (key: string, value: unknown) => void;
  setModerationMode: (mode: MemoryModeratorMode) => void;
  beginCityEnd: (cityId: string, reason: string) => Promise<boolean>;
  readonly subscribeSender: MemoryWeChatSubscribeSender;
  readonly app: GameApp;
  readonly database: MemoryDatabase;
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

function createMemoryAppWithAdapters(
  db: MemoryDatabase,
  options: {
    now: () => number;
    pregenerate: boolean;
    conflictRetryDelayMs?: number;
    adminHmacSecret?: string;
    alertNotifier?: AlertNotifier;
    createAdCallback?: AppDependencies['createAdCallback'];
  },
) {
  const moderator = createMemoryContentModerator();
  const baseStorage = createMemoryTerrainStorage(db);
  const terrainStorage = options.pregenerate
    ? wrapTerrainStorageForLazyHydration(db, baseStorage)
    : baseStorage;
  const baseWorldRepo = createMemoryWorldRepository(db);
  const worldRepository = options.pregenerate
    ? wrapWorldRepositoryForLazyHydration(db, baseWorldRepo)
    : baseWorldRepo;
  const verifiedStorage = createMemoryVerifiedStorage(db);
  const subscribeSender = createMemoryWeChatSubscribeSender();
  const app = createGameApp({
    now: options.now,
    generateId: createMemoryIdGenerator('mem'),
    generateInviteCode: createMemoryInviteCodeGenerator(),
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
    mailRepository: createMemoryMailRepository(db),
    notifyQuotaRepository: createMemoryNotifyQuotaRepository(db),
    subscribeSender,
    alertNotifier: options.alertNotifier,
    getAdminHmacSecret:
      options.adminHmacSecret !== undefined ? () => options.adminHmacSecret ?? '' : undefined,
    openidCipher: createMemoryOpenidCipher(),
    conflictRetryDelayMs: options.conflictRetryDelayMs,
    createAdCallback: options.createAdCallback,
  });
  return { app, moderator, terrainStorage, verifiedStorage, subscribeSender };
}

/** 创建完整内存服务端实例：默认开放第 1 国家第 1 地区 16 个位置，零等待进入预览。 */
export function createMemoryServer(options: MemoryServerOptions = {}): MemoryServer {
  const now = options.now ?? (() => Date.now());
  const db = createMemoryDatabase();
  const pregenerate = options.pregenerateInitialRegion ?? true;
  if (pregenerate) hydrateInitialCountry(db, now());

  const { app, moderator, terrainStorage, verifiedStorage, subscribeSender } =
    createMemoryAppWithAdapters(db, {
      now,
      pregenerate,
      conflictRetryDelayMs: options.conflictRetryDelayMs,
      adminHmacSecret: options.adminHmacSecret,
      alertNotifier: options.alertNotifier,
      createAdCallback: options.createAdCallback,
    });
  let requestCount = 0;

  return {
    call(request, openid = LOCAL_OPENID) {
      requestCount += 1;
      return app.handle(request, { openid, requestId: `local-${String(requestCount)}` });
    },
    callAdmin(request, openid = '') {
      requestCount += 1;
      return app.handleAdmin(request, { openid, requestId: `local-admin-${String(requestCount)}` });
    },
    handleAdminHttp(event, openid = '') {
      requestCount += 1;
      return app.handleAdminHttp(event, {
        openid,
        requestId: `local-admin-http-${String(requestCount)}`,
      });
    },
    handleAdCallback: (event) => app.handleAdCallback(event),
    readTerrainFile: (fileId) => terrainStorage.getTerrainFile(fileId),
    uploadCloudFile: (cloudPath, bytes) => verifiedStorage.write(cloudPath, bytes),
    downloadCloudFile: (fileIdOrPath) => verifiedStorage.read(fileIdOrPath),
    runTick: (tickOptions) => app.runTick(tickOptions),
    seedLegacyBorderStub: (input) => {
      insertLegacyStub(db, input);
    },
    setOpsSwitch(key, value) {
      db.opsSwitches.set(key, { key, value, updated_at: now() });
      app.ops.invalidateSwitchCache();
    },
    setModerationMode: (mode) => {
      moderator.setMode(mode);
    },
    beginCityEnd: (cityId, reason) => app.city.beginCityEnd(cityId, reason),
    subscribeSender,
    app,
    database: db,
  };
}
