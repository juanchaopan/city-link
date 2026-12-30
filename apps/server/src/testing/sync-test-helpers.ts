import {
  cityCreateResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type CitySyncRequest,
  type CitySyncResult,
  type GameResponse,
  type SyncChanges,
} from '@city-link/protocol';
import { CONFIG_VERSION } from '@city-link/sim';
import { createMemoryCityRepository } from '../adapters/memory/city-repository';
import { createMemoryContentModerator } from '../adapters/memory/content-moderator';
import { memoryHashOpenid } from '../adapters/memory/hash-openid';
import { createMemoryIdGenerator } from '../adapters/memory/id-generator';
import { createMemoryIdentityRepository } from '../adapters/memory/identity-repository';
import {
  createMemoryJobQueueRepository,
  createMemoryMailRepository,
  createMemoryOpsSwitchRepository,
} from '../adapters/memory/ops-repository';
import { createMemoryTerrainStorage } from '../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../adapters/memory/world-repository';
import { createGameApp, type AppDependencies, type GameApp } from '../app';
import type { MemoryServer } from '../memory';

/** 通过接口建好的一座测试城市，连同操作它要用的身份和会话。 */
export interface TestCity {
  readonly openid: string;
  readonly playerId: string;
  readonly slotId: string;
  readonly cityId: string;
  readonly sessionId: string;
}

/** 一批同步里每次都不一样的字段。 */
export interface SyncStep {
  readonly batchId: string;
  readonly syncSeq: number;
  readonly clientSentAt: number;
}

export function mustGet<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

/** 取出成功响应的数据；失败的响应让测试带着错误码停下。 */
export function readOkData(response: GameResponse): unknown {
  if (!response.ok) throw new Error(`unexpected error response: ${JSON.stringify(response)}`);
  return response.data;
}

/** 发一个请求，并按结果的 schema 解析成功响应。 */
export async function callOk<T>(
  server: MemoryServer,
  openid: string,
  request: unknown,
  schema: { parse(data: unknown): T },
): Promise<T> {
  return schema.parse(readOkData(await server.call(request, openid)));
}

export function makeSyncChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

/** 一批没有改动、只有一片的同步请求。 */
export function makeSyncRequest(
  city: Pick<TestCity, 'cityId' | 'sessionId'>,
  step: SyncStep,
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId: city.cityId,
    sessionId: city.sessionId,
    ...step,
    partIndex: 1,
    partCount: 1,
    configVersion: CONFIG_VERSION,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: makeSyncChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

export function callSync(
  server: MemoryServer,
  city: TestCity,
  step: SyncStep,
  overrides: Partial<CitySyncRequest> = {},
): Promise<GameResponse> {
  return server.call(makeSyncRequest(city, step, overrides), city.openid);
}

export async function callSyncOk(
  server: MemoryServer,
  city: TestCity,
  step: SyncStep,
  overrides: Partial<CitySyncRequest> = {},
): Promise<CitySyncResult> {
  return citySyncResultSchema.parse(readOkData(await callSync(server, city, step, overrides)));
}

/** 走一遍进入、同意隐私、看位置、建城的接口，建好一座城市。 */
export async function createTestCity(
  server: MemoryServer,
  openid: string,
  name: string,
): Promise<TestCity> {
  const envelope = { protocolVersion: PROTOCOL_VERSION };
  const { playerId } = await callOk(
    server,
    openid,
    { ...envelope, action: 'enter' },
    enterResultSchema,
  );
  readOkData(
    await server.call(
      { ...envelope, action: 'privacy.agree', version: REQUIRED_PRIVACY_VERSION },
      openid,
    ),
  );
  const { slotId } = (
    await callOk(server, openid, { ...envelope, action: 'slot.preview' }, slotPreviewResultSchema)
  ).current;
  const created = await callOk(
    server,
    openid,
    { ...envelope, action: 'city.create', slotId, name },
    cityCreateResultSchema,
  );
  return { openid, playerId, slotId, cityId: created.city.cityId, sessionId: created.sessionId };
}

/** 在同一份内存数据上另开一个应用，用来换掉其中几个依赖，制造并发和中断。 */
export function createAppOnServer(
  server: MemoryServer,
  now: () => number,
  overrides: Partial<AppDependencies> = {},
): GameApp {
  const { database } = server;
  return createGameApp({
    now,
    generateId: createMemoryIdGenerator('side'),
    hashOpenid: memoryHashOpenid,
    moderator: createMemoryContentModerator(),
    identityRepository: createMemoryIdentityRepository(database),
    terrainStorage: createMemoryTerrainStorage(database),
    verifiedStorage: createMemoryVerifiedStorage(database),
    worldRepository: createMemoryWorldRepository(database),
    cityRepository: createMemoryCityRepository(database),
    tradeRepository: createMemoryTradeRepository(database),
    jobRepository: createMemoryJobQueueRepository(database),
    switchRepository: createMemoryOpsSwitchRepository(database),
    mailRepository: createMemoryMailRepository(database),
    conflictRetryDelayMs: 1,
    ...overrides,
  });
}
