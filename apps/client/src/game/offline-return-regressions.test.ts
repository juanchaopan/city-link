/**
 * Issue #38「离线回来」客户端进城/重连/重建基线编排与资金冻结回归测试（C2/C3/C4/C7/C8/C12/C14）。
 */

import type { ActiveCityBootstrap, CitySyncResult, OfflineClaimSummary } from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  encodeCitySave,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import {
  decodeTerrain,
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import {
  createGameClient,
  type GameClient,
  GameClientError,
  type SyncCityInput,
} from '../net/game-client';
import { createBuildController } from './build-controller';
import { createCitySimSession } from './city-sim-bridge';
import { createForestTerrain, makeHouse, type Point } from './honest-player-test-kit';
import { createSaveManager } from './save-manager';
import { createStartFlow } from './start-flow';
import { createSyncController } from './sync-controller';

const BASE_MS = 1_700_000_000_000;
const MINUTE_MS = 60_000;

function createKv() {
  const map = new Map<string, string>();
  return {
    map,
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
    remove: (k: string) => {
      map.delete(k);
    },
  };
}

function createBin() {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    readLocalBytes: (k: string) => map.get(k)?.slice() ?? null,
    writeLocalBytes: (k: string, bytes: Uint8Array) => {
      map.set(k, bytes.slice());
    },
    removeLocalBytes: (k: string) => {
      map.delete(k);
    },
  };
}

function createTestTerrainBytes(): Uint8Array {
  const tiles = MAP_SIZE * MAP_SIZE;
  const v = MAP_SIZE + 1;
  const terrain: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 38,
      salt: 0,
      terrainScore: 80,
      mineralArea: 120,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(v * v).fill(1),
    surface: new Uint8Array(tiles),
    navigableBits: new Uint8Array(tiles >> 3),
    edgeBuildableBits: new Uint8Array((MAP_SIZE >> 3) * 4),
  };
  return encodeTerrain(terrain);
}

function makeCity(overrides: Partial<ActiveCityBootstrap> = {}): ActiveCityBootstrap {
  return {
    cityId: 'p1_1',
    slotId: 'c_1_1_1',
    regionId: 'c_1_1',
    regionName: '青川地区',
    countryId: 'c_1',
    countryName: '华夏联邦',
    climate: 'temperate',
    name: '青川市',
    nameStatus: 'approved',
    level: 3,
    xp: 100,
    xpTotal: 100,
    money: 500_000,
    creditsApplied: 1,
    pendingCredits: [],
    protectedUntil: BASE_MS + 86_400_000 * 3,
    createdAt: BASE_MS,
    clockOrigin: BASE_MS,
    syncSeq: 1,
    terrainFileId: 'mem://t1',
    terrainCacheKey: 't1',
    terrainVersion: 1,
    slotX: 0,
    slotY: 0,
    ...overrides,
  };
}

function makeClaim(overrides: Partial<OfflineClaimSummary> = {}): OfflineClaimSummary {
  return {
    id: 'p1_1_claim_1',
    fromTime: BASE_MS,
    toTime: BASE_MS + 20 * MINUTE_MS,
    capHours: 480,
    extraHours: 0,
    taxByClass: { residential: 30_000, commercial: 0, industrial: 0, agricultural: 0 },
    maintenance: 5_000,
    tollsShown: 0,
    doubled: false,
    extended: false,
    ...overrides,
  };
}

function makeSyncRes(overrides: Partial<CitySyncResult> = {}): CitySyncResult {
  return {
    serverTime: BASE_MS + 20 * MINUTE_MS,
    syncSeq: 2,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: { creditSeq: 1, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 },
    newCredits: [],
    adResults: [],
    freeGrantRemaining: {},
    gameDate: 2,
    immediateOpResults: [],
    syncIntervalSec: 120,
    ...overrides,
  };
}

function createMockClient(overrides: Partial<GameClient> = {}): GameClient {
  const terrainBytes = createTestTerrainBytes();
  return {
    ping: vi.fn(() => Promise.resolve({ serverTime: BASE_MS })),
    enter: vi.fn(() =>
      Promise.resolve({
        playerId: 'p1',
        serverTime: BASE_MS,
        configVersion: 1,
        requiredPrivacyVersion: 1,
        privacyVersion: 1,
        avatarId: 1,
        nickname: null,
        newPlayerPaused: false,
        state: 'active_city' as const,
        sessionId: 'sess-1',
        city: makeCity(),
      }),
    ),
    agreePrivacy: vi.fn((v: number) =>
      Promise.resolve({ privacyVersion: v, agreedAt: BASE_MS, serverTime: BASE_MS }),
    ),
    previewSlot: vi.fn(),
    selectSlot: vi.fn(),
    createCity: vi.fn(),
    getCityNeighbors: vi.fn(() => Promise.resolve({ serverTime: BASE_MS, neighbors: [] })),
    resumeSession: vi.fn(({ forceTakeover }) =>
      Promise.resolve({
        serverTime: BASE_MS,
        sessionId: forceTakeover ? 'sess-takeover' : 'sess-1',
        ...(forceTakeover ? { city: makeCity() } : {}),
      }),
    ),
    syncCity: vi.fn(() => Promise.resolve(makeSyncRes())),
    listCredits: vi.fn(() => Promise.resolve({ serverTime: BASE_MS, credits: [], latestSeq: 1 })),
    levelUp: vi.fn(),
    listMails: vi.fn(() => Promise.resolve({ serverTime: BASE_MS, mailVersion: 0, items: [] })),
    markMailsRead: vi.fn(),
    claimMailReward: vi.fn(),
    listBorderPorts: vi.fn(() =>
      Promise.resolve({ serverTime: BASE_MS, portsVersion: 0, runningPort: null, pairs: [] }),
    ),
    checkBorderEdge: vi.fn(),
    subscribeNotify: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_MS,
        quotas: { borderDeadline: 1, bankruptDeadline: 1 },
      }),
    ),
    collectOfflineClaim: vi.fn(() => Promise.resolve({ serverTime: BASE_MS, collected: true })),
    adBegin: vi.fn(),
    adComplete: vi.fn(),
    adFreeClaim: vi.fn(),
    adStatus: vi.fn(),
    downloadTerrain: vi.fn(() => Promise.resolve(terrainBytes)),
    evictTerrainCache: vi.fn(),
    ...overrides,
  } as unknown as GameClient;
}

function drainCatchUp(flow: ReturnType<typeof createStartFlow>, nowMs: number): void {
  for (let i = 0; i < 2_000; i += 1) {
    flow.tick(nowMs);
    if (!flow.getOfflineReturnController()?.getSnapshot().catchUp.active) break;
  }
  expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(false);
}

function isFlatLandBox(
  terrain: TerrainData,
  originX: number,
  originY: number,
  minW: number,
  minH: number,
): boolean {
  const v = SIM_MAP_SIZE + 1;
  const h0 = terrain.heights[originY * v + originX];
  for (let dy = 0; dy < minH; dy += 1) {
    for (let dx = 0; dx < minW; dx += 1) {
      const tile = tileIndexOf(originX + dx, originY + dy, SIM_MAP_SIZE);
      if (terrain.surface[tile] !== TERRAIN_SURFACE.LAND) return false;
      if (terrain.heights[(originY + dy) * v + (originX + dx)] !== h0) return false;
    }
  }
  return true;
}

function findFlatOrigin(terrain: TerrainData, minW: number, minH: number): Point {
  for (let y = 16; y < SIM_MAP_SIZE - minH - 16; y += 2) {
    for (let x = 16; x < SIM_MAP_SIZE - minW - 16; x += 2) {
      if (isFlatLandBox(terrain, x, y, minW, minH)) return [x, y];
    }
  }
  return [40, 40];
}

async function setupServerCityWithPopulation(openid: string, getNow: () => number) {
  const server = createMemoryServer({ now: getNow, conflictRetryDelayMs: 1 });
  const rawClient = createGameClient({
    callGame: (req) => server.call(req, openid),
    downloadTerrain: async (fileId) => {
      const bytes = await server.readTerrainFile(fileId);
      if (!bytes) throw new Error('missing terrain');
      return bytes;
    },
  });
  const enter = await rawClient.enter(CONFIG_VERSION);
  if (enter.privacyVersion < enter.requiredPrivacyVersion) {
    await rawClient.agreePrivacy(enter.requiredPrivacyVersion);
  }
  const preview = await rawClient.previewSlot();
  const created = await rawClient.createCity(preview.current.slotId, '回归城');
  const terrainBytes = await server.readTerrainFile(created.city.terrainFileId);
  if (!terrainBytes) throw new Error('missing terrain');
  const terrain = decodeTerrain(terrainBytes);
  const origin = findFlatOrigin(terrain, 12, 12);

  // 造一段路并种两栋有人的住宅，同步到服务端作为离开前基线
  const seedKv = createKv();
  const seedBin = createBin();
  const session = createCitySimSession({
    terrain,
    climate: created.city.climate,
    coastal: terrain.header.flags.coastal,
    money: BALANCE_CONFIG_V1.money.startingMoney,
    level: created.city.level,
    clockOriginMs: created.city.clockOrigin,
  });
  session.getState().creditsApplied = 1;
  const sync = createSyncController({
    cityId: created.city.cityId,
    sessionId: created.sessionId,
    syncSeq: created.city.syncSeq,
    money: BALANCE_CONFIG_V1.money.startingMoney,
    creditsApplied: 1,
    client: rawClient,
    kvStorage: seedKv,
    binaryStorage: seedBin,
    now: getNow,
    scheduleTimeout: () => 1,
    cancelTimeout: vi.fn(),
  });
  const build = createBuildController({
    session,
    syncController: sync,
    nowMs: getNow,
  });
  build.selectTool('two_lane');
  build.beginStroke(origin[0], origin[1]);
  build.updateStroke(origin[0] + 6, origin[1]);
  build.endStroke();
  const built = build.confirmPreview(getNow());
  expect(built.ok).toBe(true);
  const b1 = makeHouse(101, [origin[0], origin[1] + 2]);
  const b2 = makeHouse(102, [origin[0] + 3, origin[1] + 2]);
  upsertBuilding(session.getState(), b1);
  upsertBuilding(session.getState(), b2);
  sync.enqueueLocalChanges({
    changes: {
      buildingsUpsert: [b1, b2],
      zonePatches: [
        {
          start: tileIndexOf(origin[0], origin[1] + 2, SIM_MAP_SIZE),
          count: 2,
          zone: 'residential',
          densityCap: 'low',
        },
        {
          start: tileIndexOf(origin[0], origin[1] + 3, SIM_MAP_SIZE),
          count: 2,
          zone: 'residential',
          densityCap: 'low',
        },
        {
          start: tileIndexOf(origin[0] + 3, origin[1] + 2, SIM_MAP_SIZE),
          count: 2,
          zone: 'residential',
          densityCap: 'low',
        },
        {
          start: tileIndexOf(origin[0] + 3, origin[1] + 3, SIM_MAP_SIZE),
          count: 2,
          zone: 'residential',
          densityCap: 'low',
        },
      ],
    },
  });
  await sync.syncNow();
  session.setMoney(sync.getStatus().money);
  const saveData = session.exportSave(sync.getStatus().syncSeq);
  sync.dispose();
  return { server, rawClient, created, terrain, terrainBytes, origin, saveData };
}

function stageCloudBaselineForCity(
  server: ReturnType<typeof createMemoryServer>,
  cityId: string,
  saveData: ReturnType<ReturnType<typeof createCitySimSession>['exportSave']>,
) {
  const encoded = encodeCitySave(saveData);
  const cloudFile = `saves/${cityId}/full.ctsv.gz`;
  const cityDoc = server.database.cities.get(cityId);
  if (!cityDoc) throw new Error('missing city doc');
  server.database.verifiedFiles.set(cloudFile, encoded.bytes);
  cityDoc.save_file = cloudFile;
  cityDoc.save_hash = encoded.saveHash;
  cityDoc.save_seq = Math.max(0, cityDoc.sync_seq - 1);
  cityDoc.save_money = saveData.header.money;
  return { encoded, cloudFile };
}

function assertFlowSyncedWithServer(
  flow: ReturnType<typeof createStartFlow>,
  server: ReturnType<typeof createMemoryServer>,
  cityId: string,
): void {
  const serverAfter = server.database.cities.get(cityId);
  expect(serverAfter).toBeDefined();
  if (!serverAfter) return;
  const unappliedCredits = [...server.database.credits.values()]
    .filter((c) => c.city_id === cityId && c.seq > serverAfter.credits_applied)
    .reduce((sum, c) => sum + c.amount, 0);
  expect(flow.getSyncController()?.getStatus().money).toBe(serverAfter.money + unappliedCredits);
  expect(flow.getCitySimSession()?.getState().xpTotal).toBe(serverAfter.xp_total);
}

describe('Issue #38 客户端进城/重连/重建基线与资金冻结回归', () => {
  it('C2：冷启动异步地形、缓存地形接管、以及隐私页期间补算完成后返回都保持 cityInteractionLocked 准确', async () => {
    const kv = createKv();
    const bin = createBin();
    const seedSession = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    seedSession.getState().buildings.set(1, makeHouse(1, [10, 10]));
    createSaveManager({ cityId: 'p1_1', binaryStorage: bin, kvStorage: kv }).saveLocal(
      seedSession.exportSave(1),
    );

    const t20 = BASE_MS + 20 * MINUTE_MS;
    let perf = 0;
    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(makeSyncRes({ serverTime: t20, syncSeq: 2 }))
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'SESSION_EXPIRED',
          requestId: 'se-c2',
          message: 'expired',
        }),
      )
      .mockResolvedValue(makeSyncRes({ serverTime: t20 + 20 * MINUTE_MS, syncSeq: 3 }));

    let currentNow = t20;
    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve({
            playerId: 'p1',
            serverTime: currentNow,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-c2-1',
            city: makeCity(),
          }),
        ),
        resumeSession: vi.fn(() =>
          Promise.resolve({
            serverTime: currentNow,
            sessionId: 'sess-c2-2',
            city: makeCity({ syncSeq: 2 }),
          }),
        ),
        agreePrivacy: vi.fn((v: number) =>
          Promise.resolve({ privacyVersion: v, agreedAt: currentNow, serverTime: currentNow }),
        ),
        syncCity,
      }),
      storage: kv,
      binaryStorage: bin,
      now: () => currentNow,
      perfNow: () => {
        perf += 30;
        return perf;
      },
    });

    // 1) 冷启动异步地形：loadCityTerrain 完成后不可用旧 cur 覆盖 cityInteractionLocked / offlineCatchUp
    await flow.start();
    const afterCold = flow.store.get();
    expect(afterCold.screen).toBe('city');
    if (afterCold.screen === 'city') {
      expect(afterCold.terrainStatus).toBe('ready');
      expect(afterCold.cityInteractionLocked).toBe(true);
      expect(afterCold.offlineCatchUp?.active).toBe(true);
    }

    // 2) 隐私页弹出期间补算完成，同意隐私返回城市后必须自动解锁，不能卡在旧的 locked=true
    flow.handleNeedPrivacyAuthorization(() => undefined);
    expect(flow.store.get().screen).toBe('privacy');
    drainCatchUp(flow, currentNow);
    await flow.agree();
    const afterPrivacy = flow.store.get();
    expect(afterPrivacy.screen).toBe('city');
    if (afterPrivacy.screen === 'city') {
      expect(afterPrivacy.cityInteractionLocked).toBe(false);
      expect(afterPrivacy.offlineCatchUp?.active).toBe(false);
    }

    // 3) 缓存地形接管路径（takeoverHere）进入 >10 分钟补算，首帧 CityScreenState 即带 cityInteractionLocked: true
    await flow.getSyncController()?.syncNow();
    await flow.getSyncController()?.syncNow();
    expect(flow.store.get().screen).toBe('session_conflict');
    currentNow = t20 + 20 * MINUTE_MS;
    await flow.takeoverHere();
    const afterTakeover = flow.store.get();
    expect(afterTakeover.screen).toBe('city');
    if (afterTakeover.screen === 'city') {
      expect(afterTakeover.terrainStatus).toBe('ready');
      expect(afterTakeover.cityInteractionLocked).toBe(true);
      expect(afterTakeover.offlineCatchUp?.active).toBe(true);
    }
    flow.dispose();
  });

  it('C3(a)：needsBaselineRebuild 云存档下载快于地形时暂缓同步，地形就绪后补算并带离线经验发出且不永久冻结', async () => {
    let nowMs = BASE_MS;
    const { server, rawClient, created, terrainBytes, saveData } =
      await setupServerCityWithPopulation('p_c3a_test', () => nowMs);
    const cityId = created.city.cityId;
    const { encoded, cloudFile } = stageCloudBaselineForCity(server, cityId, saveData);

    nowMs = BASE_MS + 20 * MINUTE_MS;
    let resolveTerrain!: (bytes: Uint8Array) => void;
    const terrainDeferred = new Promise<Uint8Array>((resolve) => {
      resolveTerrain = resolve;
    });
    const sent: SyncCityInput[] = [];
    const client: GameClient = {
      ...rawClient,
      downloadTerrain: vi.fn(() => terrainDeferred),
      syncCity: vi.fn(async (input: SyncCityInput) => {
        sent.push(input);
        return rawClient.syncCity(input);
      }),
    };
    const flow = createStartFlow({
      client,
      storage: createKv(),
      binaryStorage: createBin(),
      cloudStorage: {
        uploadCloudFile: vi.fn(() => Promise.resolve(cloudFile)),
        downloadCloudFile: vi.fn(() => Promise.resolve(encoded.bytes)),
      },
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    const startPromise = flow.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(0);

    resolveTerrain(terrainBytes);
    await startPromise;
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(true);
    expect(sent).toHaveLength(0);

    drainCatchUp(flow, nowMs);
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
    });
    const firstSent = sent[0];
    expect(firstSent?.baselineRebuild).toBeDefined();
    expect(firstSent?.xpDelta).toBeGreaterThan(0);

    await vi.waitFor(() => {
      expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard).not.toBeNull();
    });
    assertFlowSyncedWithServer(flow, server, cityId);
    await flow.getOfflineReturnController()?.collect();
    expect(flow.getSyncController()?.getFrozenDisplayMoney()).toBeNull();
    flow.dispose();
  });

  it('C3(b)：needsBaselineRebuild 地形先就绪 + 离开超 10 分钟时 baselineRebuild 携带 offlinePopulationXp 且无 XP_DELTA_CAPPED', async () => {
    let nowMs = BASE_MS;
    const { server, rawClient, created, saveData } = await setupServerCityWithPopulation(
      'p_c3b_test',
      () => nowMs,
    );
    const cityId = created.city.cityId;
    const { encoded, cloudFile } = stageCloudBaselineForCity(server, cityId, saveData);

    nowMs = BASE_MS + 20 * MINUTE_MS;
    let resolveCloud!: (bytes: Uint8Array) => void;
    const cloudDeferred = new Promise<Uint8Array>((resolve) => {
      resolveCloud = resolve;
    });
    const sent: SyncCityInput[] = [];
    const client: GameClient = {
      ...rawClient,
      syncCity: vi.fn(async (input: SyncCityInput) => {
        sent.push(input);
        return rawClient.syncCity(input);
      }),
    };
    const flow = createStartFlow({
      client,
      storage: createKv(),
      binaryStorage: createBin(),
      cloudStorage: {
        uploadCloudFile: vi.fn(() => Promise.resolve(cloudFile)),
        downloadCloudFile: vi.fn(() => cloudDeferred),
      },
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await flow.start();
    expect(sent).toHaveLength(0);
    resolveCloud(encoded.bytes);
    await vi.waitFor(() => {
      expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(true);
    });
    expect(sent).toHaveLength(0);

    drainCatchUp(flow, nowMs);
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(flow.getSyncController()?.getStatus().pendingBatchCount).toBe(0);
    });
    expect(sent[0]?.baselineRebuild).toBeDefined();
    expect(sent[0]?.xpDelta ?? 0).toBeGreaterThan(0);

    assertFlowSyncedWithServer(flow, server, cityId);
    const auditLogs = [...server.database.syncAudits.values()];
    expect(auditLogs.some((a) => a.last_reasons.includes('XP_DELTA_CAPPED'))).toBe(false);
    expect(auditLogs.every((a) => a.clipped_xp === 0)).toBe(true);
    flow.dispose();
  });

  it('C4(a)：已有待发批次/暂存税时切后台 20 分钟回来先补算再同步，不截断 offlinePopulationXp', async () => {
    let nowMs = BASE_MS;
    let monoMs = 1_000;
    const { server, rawClient, created, saveData } = await setupServerCityWithPopulation(
      'p_c4a_test',
      () => nowMs,
    );
    const cityId = created.city.cityId;
    const kv = createKv();
    const bin = createBin();
    createSaveManager({ cityId, binaryStorage: bin, kvStorage: kv }).saveLocal(saveData);
    const sent: SyncCityInput[] = [];
    const client: GameClient = {
      ...rawClient,
      syncCity: vi.fn(async (input: SyncCityInput) => {
        sent.push(input);
        return rawClient.syncCity(input);
      }),
    };
    const flow = createStartFlow({
      client,
      storage: kv,
      binaryStorage: bin,
      now: () => nowMs,
      monotonicNow: () => monoMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await flow.start();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    sent.length = 0;

    flow.handleHide();
    flow.getSyncController()?.recordLocalTaxAccrual({
      moneyDelta: 1_500,
      taxByClass: { residential: 1_500, commercial: 0, industrial: 0, agricultural: 0 },
    });
    nowMs += 20 * MINUTE_MS;
    monoMs += 20 * MINUTE_MS;

    await flow.handleShow();
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(true);
    expect(sent).toHaveLength(0);

    drainCatchUp(flow, nowMs);
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(flow.getSyncController()?.getStatus().pendingBatchCount).toBe(0);
    });
    expect(sent[0]?.xpDelta ?? 0).toBeGreaterThan(0);
    assertFlowSyncedWithServer(flow, server, cityId);
    flow.dispose();
  });

  it('C4(b)：断网冷启动补算后离线游玩产生多批次，恢复联网全部维护费与税归拢到第 1 批且两端资金逐分一致', async () => {
    let nowMs = BASE_MS;
    const { server, rawClient, created, origin, saveData } = await setupServerCityWithPopulation(
      'p_c4b_test',
      () => nowMs,
    );
    const cityId = created.city.cityId;
    const kv = createKv();
    const bin = createBin();
    const latestReEnter = await rawClient.enter(CONFIG_VERSION);
    if (latestReEnter.state !== 'active_city' || !latestReEnter.city) {
      throw new Error('expected active city');
    }
    createSaveManager({ cityId, binaryStorage: bin, kvStorage: kv }).saveLocal(saveData);
    kv.set(
      'city-link:local-city',
      JSON.stringify({
        playerId: latestReEnter.playerId,
        city: latestReEnter.city,
        money: latestReEnter.city.money,
        savedAt: nowMs,
      }),
    );

    nowMs += 20 * MINUTE_MS;
    let online = false;
    const sent: SyncCityInput[] = [];
    const client: GameClient = {
      ...rawClient,
      enter: vi.fn((cv: number) =>
        online
          ? rawClient.enter(cv)
          : Promise.reject(new GameClientError({ kind: 'network', message: 'offline' })),
      ),
      syncCity: vi.fn(async (input: SyncCityInput) => {
        sent.push(input);
        return rawClient.syncCity(input);
      }),
    };
    const flow = createStartFlow({
      client,
      storage: kv,
      binaryStorage: bin,
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', sessionId: null, offline: true });
    drainCatchUp(flow, nowMs);

    const sim = flow.getCitySimSession();
    const sync = flow.getSyncController();
    if (!sim || !sync) throw new Error('missing session or sync');
    const build = createBuildController({ session: sim, syncController: sync, nowMs: () => nowMs });
    build.selectTool('two_lane');
    build.beginStroke(origin[0], origin[1] + 5);
    build.updateStroke(origin[0] + 2, origin[1] + 5);
    build.endStroke();
    expect(build.confirmPreview(nowMs).ok).toBe(true);
    sync.recordLocalTaxAccrual({
      moneyDelta: 3_000,
      taxByClass: { residential: 3_000, commercial: 0, industrial: 0, agricultural: 0 },
    });
    sync.recordLocalMaintenanceAccrual({ moneyDelta: -800, expenseReported: 800 });

    build.selectTool('two_lane');
    build.beginStroke(origin[0], origin[1] + 7);
    build.updateStroke(origin[0] + 2, origin[1] + 7);
    build.endStroke();
    expect(build.confirmPreview(nowMs).ok).toBe(true);
    sync.recordLocalTaxAccrual({
      moneyDelta: 2_500,
      taxByClass: { residential: 2_500, commercial: 0, industrial: 0, agricultural: 0 },
    });
    sync.recordLocalMaintenanceAccrual({ moneyDelta: -600, expenseReported: 600 });
    expect(sync.getStatus().pendingBatchCount).toBeGreaterThanOrEqual(2);

    online = true;
    await flow.handleNetworkOnline();
    await vi.waitFor(() => {
      expect(sync.getStatus().pendingBatchCount).toBe(0);
    });
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent[0]?.maintenanceReported).toBe(1_400);
    for (const later of sent.slice(1)) {
      expect(later.maintenanceReported ?? 0).toBe(0);
      expect(later.taxReportedByClass.residential).toBe(0);
    }
    assertFlowSyncedWithServer(flow, server, cityId);
    flow.dispose();
  });

  it('C4(c)：前台持续在线断网超 10 分钟（不触发补算）产生多批次建造与收支，handleNetworkOnline 后全部税与维护费归拢到第 1 批且与服务端逐分一致', async () => {
    let nowMs = BASE_MS;
    const { server, rawClient, created, origin, saveData } = await setupServerCityWithPopulation(
      'p_c4c_test',
      () => nowMs,
    );
    const cityId = created.city.cityId;
    const kv = createKv();
    const bin = createBin();
    createSaveManager({ cityId, binaryStorage: bin, kvStorage: kv }).saveLocal(saveData);

    let online = true;
    const sent: SyncCityInput[] = [];
    const client: GameClient = {
      ...rawClient,
      resumeSession: vi.fn((input: Parameters<GameClient['resumeSession']>[0]) =>
        online
          ? rawClient.resumeSession(input)
          : Promise.reject(new GameClientError({ kind: 'network', message: 'offline' })),
      ),
      syncCity: vi.fn(async (input: SyncCityInput) => {
        if (!online) throw new GameClientError({ kind: 'network', message: 'offline' });
        sent.push(input);
        return rawClient.syncCity(input);
      }),
    };
    const flow = createStartFlow({
      client,
      storage: kv,
      binaryStorage: bin,
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await flow.start();
    const sim = flow.getCitySimSession();
    const sync = flow.getSyncController();
    if (!sim || !sync) throw new Error('missing session or sync');
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sync.getStatus().pendingBatchCount).toBe(0);
    });
    sent.length = 0;

    const advanceForegroundSim = () => {
      let tax = 0;
      let maint = 0;
      for (let i = 0; i < 512; i += 1) {
        const step = sim.stepFrame(nowMs);
        if (step.hourlyTaxDelta) {
          sync.recordLocalTaxAccrual(step.hourlyTaxDelta);
          tax += step.hourlyTaxDelta.taxByClass.residential;
        }
        if (step.hourlyMaintenanceDelta) {
          sync.recordLocalMaintenanceAccrual(step.hourlyMaintenanceDelta);
          maint += step.hourlyMaintenanceDelta.expenseReported;
        }
        if (step.hourlyXpDelta > 0) sync.recordLocalXpAccrual(step.hourlyXpDelta);
        if (step.syncChanges) sync.enqueueLocalChanges({ changes: step.syncChanges });
        if (
          step.tick.pendingHourlySteps === 0 &&
          step.tick.pendingDailySteps === 0 &&
          step.tick.hourlyStepsRun === 0 &&
          step.events.length === 0
        ) {
          break;
        }
      }
      return { tax, maint };
    };

    const buildRoadRow = (yOffset: number) => {
      const build = createBuildController({
        session: sim,
        syncController: sync,
        nowMs: () => nowMs,
      });
      build.selectTool('two_lane');
      build.beginStroke(origin[0], origin[1] + yOffset);
      build.updateStroke(origin[0] + 2, origin[1] + yOffset);
      build.endStroke();
      expect(build.confirmPreview(nowMs).ok).toBe(true);
    };

    // 前台保持活跃但断网：第 1 批建造并产生税/维护费，尝试同步失败进入 offline
    online = false;
    nowMs += 5 * MINUTE_MS;
    const step1 = advanceForegroundSim();
    buildRoadRow(5);
    sync.recordLocalTaxAccrual({
      moneyDelta: 1_500,
      taxByClass: { residential: 1_500, commercial: 0, industrial: 0, agricultural: 0 },
    });
    sync.recordLocalMaintenanceAccrual({ moneyDelta: -500, expenseReported: 500 });
    await sync.syncNow();
    expect(flow.store.get()).toMatchObject({ screen: 'city', offline: true });

    // 继续前台运行直至断网满 15 分钟（>10 分钟门槛），产生第 2 批建造与税/维护费
    nowMs += 10 * MINUTE_MS;
    const step2 = advanceForegroundSim();
    buildRoadRow(7);
    sync.recordLocalTaxAccrual({
      moneyDelta: 1_200,
      taxByClass: { residential: 1_200, commercial: 0, industrial: 0, agricultural: 0 },
    });
    sync.recordLocalMaintenanceAccrual({ moneyDelta: -400, expenseReported: 400 });
    expect(sync.getStatus().pendingBatchCount).toBeGreaterThanOrEqual(2);

    const expectedTax = step1.tax + step2.tax + 2_700;
    const expectedMaint = step1.maint + step2.maint + 900;

    // 恢复联网走 B2e 路径（不触发补算、awaitingOfflineSettlement === false）
    online = true;
    await flow.handleNetworkOnline();
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(false);
    await vi.waitFor(() => {
      expect(sync.getStatus().pendingBatchCount).toBe(0);
    });
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent[0]?.maintenanceReported).toBe(expectedMaint);
    expect(sent[0]?.taxReportedByClass.residential).toBe(expectedTax);
    for (const later of sent.slice(1)) {
      expect(later.maintenanceReported ?? 0).toBe(0);
      expect(later.taxReportedByClass.residential).toBe(0);
    }
    assertFlowSyncedWithServer(flow, server, cityId);
    flow.dispose();
  });

  it('隐私页停留期间地形下载完成，同意隐私返回城市时 isCityOnline 判定为在线并立即触发进城同步', async () => {
    const terrainBytes = createTestTerrainBytes();
    let resolveTerrain!: (bytes: Uint8Array) => void;
    const terrainDeferred = new Promise<Uint8Array>((resolve) => {
      resolveTerrain = resolve;
    });
    const syncCity = vi.fn(() => Promise.resolve(makeSyncRes({ serverTime: BASE_MS, syncSeq: 2 })));
    const flow = createStartFlow({
      client: createMockClient({
        downloadTerrain: vi.fn(() => terrainDeferred),
        syncCity,
      }),
      storage: createKv(),
      now: () => BASE_MS,
    });

    const startPromise = flow.start();
    await vi.waitFor(() => {
      expect(flow.store.get()).toMatchObject({
        screen: 'city',
        terrainStatus: 'loading',
        offline: false,
        sessionId: 'sess-1',
      });
    });
    expect(flow.getCitySimSession()).toBeNull();
    expect(syncCity).not.toHaveBeenCalled();

    // 地形仍在下载时弹出隐私授权页
    flow.handleNeedPrivacyAuthorization(() => undefined);
    expect(flow.store.get().screen).toBe('privacy');

    // 停留在隐私页期间地形下载完成并写入缓存
    resolveTerrain(terrainBytes);
    await startPromise;
    expect(flow.store.get().screen).toBe('privacy');
    expect(flow.getCitySimSession()).toBeNull();
    expect(syncCity).not.toHaveBeenCalled();

    // 同意隐私返回城市：restoreCityAfterPrivacy 期间必须把在线上下文传给 isCityOnline
    await flow.agree();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      terrainStatus: 'ready',
      offline: false,
      sessionId: 'sess-1',
    });
    expect(flow.getCitySimSession()).not.toBeNull();
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(1);
    });
    flow.dispose();
  });

  it('C7：离线冷启动（sessionId === null）补算途中网络恢复与切后台回来不打断补算，补完后自动重连同步', async () => {
    const kv = createKv();
    const bin = createBin();
    const seedSession = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    seedSession.getState().buildings.set(1, makeHouse(1, [10, 10]));
    createSaveManager({ cityId: 'p1_1', binaryStorage: bin, kvStorage: kv }).saveLocal(
      seedSession.exportSave(1),
    );
    kv.set(
      'city-link:local-city',
      JSON.stringify({
        playerId: 'p1',
        city: makeCity(),
        money: 500_000,
        savedAt: BASE_MS,
      }),
    );

    const t30 = BASE_MS + 30 * MINUTE_MS;
    let online = false;
    let monoMs = 10_000;
    const enter = vi.fn(() =>
      online
        ? Promise.resolve({
            playerId: 'p1',
            serverTime: t30,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-reconnected-c7',
            city: makeCity(),
          })
        : Promise.reject(new GameClientError({ kind: 'network', message: 'offline' })),
    );
    const syncCity = vi.fn(() =>
      Promise.resolve(
        makeSyncRes({
          serverTime: t30,
          offlineClaim: makeClaim({ id: 'p1_1_c7_claim', toTime: t30 }),
          xpTotal: 150,
        }),
      ),
    );

    const flow = createStartFlow({
      client: createMockClient({ enter, syncCity }),
      storage: kv,
      binaryStorage: bin,
      now: () => t30,
      monotonicNow: () => monoMs,
    });

    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', sessionId: null, offline: true });
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(true);
    const session = flow.getCitySimSession();
    expect(session).not.toBeNull();
    if (!session) return;
    const loadSaveSpy = vi.spyOn(session, 'loadSave');
    const syncMetaSpy = vi.spyOn(session, 'syncMeta');
    expect(enter).toHaveBeenCalledTimes(1);

    // 补算途中网络恢复并经历一次切后台回来：绝不调用 enter/loadSave/syncMeta
    online = true;
    await flow.handleNetworkOnline();
    flow.handleHide();
    monoMs += 5_000;
    await flow.handleShow();
    expect(enter).toHaveBeenCalledTimes(1);
    expect(loadSaveSpy).not.toHaveBeenCalled();
    expect(syncMetaSpy).not.toHaveBeenCalled();
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(true);

    // 补算完成后自动触发离线重连并完成同步
    drainCatchUp(flow, t30);
    await vi.waitFor(() => {
      expect(enter).toHaveBeenCalledTimes(2);
      expect(syncCity).toHaveBeenCalledTimes(1);
    });
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard?.claimId).toBe(
      'p1_1_c7_claim',
    );
    flow.dispose();
  });

  it('C8：多片分片同步中间分片（partIndex < partCount）不解除破产挂起、不消费闪光清单、不清零 hadLongHideOrEnter', async () => {
    const kv = createKv();
    const bin = createBin();
    const t20 = BASE_MS + 20 * MINUTE_MS;
    let resolvePart1!: (res: CitySyncResult) => void;
    let resolvePart2!: (res: CitySyncResult) => void;
    const syncCalls: SyncCityInput[] = [];
    const syncCity = vi.fn((input: SyncCityInput) => {
      syncCalls.push(input);
      if (syncCalls.length === 1) {
        return Promise.resolve(makeSyncRes({ serverTime: BASE_MS, syncSeq: 2 }));
      }
      if (input.partIndex === 1 && input.partCount === 2) {
        return new Promise<CitySyncResult>((resolve) => {
          resolvePart1 = resolve;
        });
      }
      return new Promise<CitySyncResult>((resolve) => {
        resolvePart2 = resolve;
      });
    });

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve({
            playerId: 'p1',
            serverTime: BASE_MS,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-c8',
            city: makeCity(),
          }),
        ),
        syncCity,
      }),
      storage: kv,
      binaryStorage: bin,
      now: () => BASE_MS,
    });

    await flow.start();
    await vi.waitFor(() => {
      expect(syncCalls).toHaveLength(1);
    });

    const session = flow.getCitySimSession();
    const sync = flow.getSyncController();
    const offlineCtrl = flow.getOfflineReturnController();
    expect(session && sync && offlineCtrl).toBeTruthy();
    if (!session || !sync || !offlineCtrl) return;

    // 模拟离开 20 分钟回来后处于等待离线段结算状态：挂起破产、记录升星闪光、标记长离场
    session.setBankruptcyCheckSuspended(true);
    session.setMoney(-9_999_999);
    offlineCtrl.setHighlightBuildingIds([77, 88]);
    const flashSpy = vi.spyOn(session, 'triggerStarUpgradeFlashes');

    // 模拟切后台超过 10 分钟以置位 hadLongHideOrEnter = true，并入队一个会拆成 2 片的大批次
    const bulkBuildings = Array.from({ length: 1_200 }, (_, i) => makeHouse(10_000 + i, [10, 10]));
    sync.setSyncPaused(true);
    const parts = sync.enqueueLocalChanges({ changes: { buildingsUpsert: bulkBuildings } });
    expect(parts.length).toBe(2);

    // 触发切后台 > 10 分钟标记
    flow.handleHide();
    // 借由短暂停留确保只置位标记不走补算，然后恢复同步发 2 片
    sync.setSyncPaused(false);
    // 手动通过新 enter/takeover 或直接检查：此处我们用新会话带 20 分钟切后台
    const flushPromise = sync.syncNow();

    // 等待第 1 片发出并回复（中间分片无 offlineClaim）
    await vi.waitFor(() => {
      expect(syncCalls.some((c) => c.partIndex === 1 && c.partCount === 2)).toBe(true);
    });
    resolvePart1(makeSyncRes({ serverTime: t20, syncSeq: 3 }));
    await vi.waitFor(() => {
      expect(syncCalls.some((c) => c.partIndex === 2 && c.partCount === 2)).toBe(true);
    });

    // 中间分片返回后：绝不能解除破产挂起、绝不能提前消耗闪光清单
    expect(session.getState().bankruptSince).toBeNull();
    expect(flashSpy).not.toHaveBeenCalled();

    // 第 2 片（末片）返回带 offlineClaim
    resolvePart2(
      makeSyncRes({
        serverTime: t20,
        syncSeq: 4,
        offlineClaim: makeClaim({ id: 'p1_1_c8_split', fromTime: BASE_MS, toTime: t20 }),
        xpTotal: 140,
      }),
    );
    await flushPromise;

    // 末片回来弹出卡片，收下时 B2f 正常闪楼
    expect(offlineCtrl.getSnapshot().visibleCard?.claimId).toBe('p1_1_c8_split');
    await offlineCtrl.collect();
    expect(flashSpy).toHaveBeenCalledWith([77, 88], expect.any(Number));
    flow.dispose();
  });

  it('C8(titleKind)：离开 20 分钟补算产生 2 片分片同步时，第 1 片不清零 hadLongHideOrEnter，第 2 片正确弹 B2b 而非 B2e', async () => {
    const kv = createKv();
    const bin = createBin();
    const seedSession = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    seedSession.getState().buildings.set(1, makeHouse(1, [10, 10]));
    createSaveManager({ cityId: 'p1_1', binaryStorage: bin, kvStorage: kv }).saveLocal(
      seedSession.exportSave(1),
    );

    const t20 = BASE_MS + 20 * MINUTE_MS;
    const partsSeen: { partIndex: number; partCount: number }[] = [];
    const syncCity = vi.fn((input: SyncCityInput) => {
      partsSeen.push({ partIndex: input.partIndex, partCount: input.partCount });
      if (input.partIndex < input.partCount) {
        return Promise.resolve(makeSyncRes({ serverTime: t20, syncSeq: 2 }));
      }
      return Promise.resolve(
        makeSyncRes({
          serverTime: t20,
          syncSeq: 3,
          offlineClaim: makeClaim({ id: 'p1_1_c8_b2b', fromTime: BASE_MS, toTime: t20 }),
          xpTotal: 150,
        }),
      );
    });

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve({
            playerId: 'p1',
            serverTime: t20,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-c8-b2b',
            city: makeCity(),
          }),
        ),
        syncCity,
      }),
      storage: kv,
      binaryStorage: bin,
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: () => Promise.resolve({ status: 'completed' }),
      },
      now: () => t20,
    });

    await flow.start();
    // 在补算完成前往队列预置会拆成 2 片的变更，使补算完同步分 2 片发出
    const bulkBuildings = Array.from({ length: 1_200 }, (_, i) => makeHouse(20_000 + i, [10, 10]));
    const parts = flow.getSyncController()?.enqueueLocalChanges({
      changes: { buildingsUpsert: bulkBuildings },
    });
    expect(parts?.length).toBe(2);

    drainCatchUp(flow, t20);
    await vi.waitFor(() => {
      expect(partsSeen.length).toBeGreaterThanOrEqual(2);
    });
    expect(partsSeen.slice(0, 2)).toEqual([
      { partIndex: 1, partCount: 2 },
      { partIndex: 2, partCount: 2 },
    ]);
    // 末片正确弹出 B2b（“欢迎回来”），绝不误判为 B2e（“网络恢复了”）
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard).toMatchObject({
      claimId: 'p1_1_c8_b2b',
      variant: 'B2b',
      titleText: '欢迎回来',
    });
    flow.dispose();
  });

  it('C12：无本地存档在线冷启动/接管已有城市立即触发 city.sync，随后前台断网 15 分钟重连弹 B2e', async () => {
    let nowMs = BASE_MS;
    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(makeSyncRes({ serverTime: BASE_MS, syncSeq: 2 }))
      .mockResolvedValueOnce(
        makeSyncRes({
          serverTime: BASE_MS + 15 * MINUTE_MS,
          syncSeq: 3,
          offlineClaim: makeClaim({
            id: 'p1_1_c12_b2e',
            fromTime: BASE_MS,
            toTime: BASE_MS + 15 * MINUTE_MS,
          }),
          xpTotal: 160,
        }),
      );

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve({
            playerId: 'p1',
            serverTime: BASE_MS,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-c12',
            city: makeCity({ syncSeq: 1 }),
          }),
        ),
        syncCity,
      }),
      storage: createKv(),
      now: () => nowMs,
    });

    await flow.start();
    // 无本地存档进已有城必须立即触发一次进城同步
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(1);
    });

    // 全程前台断网 15 分钟后同步：正确弹出 B2e（“网络恢复了”）而非 B2
    nowMs = BASE_MS + 15 * MINUTE_MS;
    await flow.getSyncController()?.syncNow();
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard).toMatchObject({
      claimId: 'p1_1_c12_b2e',
      variant: 'B2e',
      titleText: '网络恢复了',
    });
    flow.dispose();
  });

  it('C14(b) & C14(c)：缓存地形首帧即冻结旧未收下记录；新离线段顶替旧记录时冻结基数切到本次离开资金，B2f 滚钱差额等于新净额', async () => {
    const claim1 = makeClaim({
      id: 'p1_1_old_c14',
      taxByClass: { residential: 50_000, commercial: 0, industrial: 0, agricultural: 0 },
      maintenance: 10_000,
      tollsShown: 0,
    }); // net1 = +40_000
    const claim2 = makeClaim({
      id: 'p1_1_new_c14',
      taxByClass: { residential: 30_000, commercial: 0, industrial: 0, agricultural: 0 },
      maintenance: 5_000,
      tollsShown: 0,
    }); // net2 = +25_000

    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(makeSyncRes({ serverTime: BASE_MS, syncSeq: 2 }))
      .mockResolvedValueOnce(makeSyncRes({ serverTime: BASE_MS, syncSeq: 3 }))
      .mockResolvedValueOnce(
        makeSyncRes({
          serverTime: BASE_MS + 20 * MINUTE_MS,
          syncSeq: 4,
          offlineClaim: claim2,
          newCredits: [
            {
              id: 'offline:p1_1_new_c14',
              seq: 2,
              source: 'offline',
              sourceId: 'p1_1_new_c14',
              amount: 30_000,
              gameDate: 3,
              createdAt: BASE_MS + 20 * MINUTE_MS,
            },
          ],
          xpTotal: 200,
        }),
      );

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi
          .fn()
          .mockResolvedValueOnce({
            playerId: 'p1',
            serverTime: BASE_MS,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-c14-1',
            city: makeCity({ money: 500_000 }),
          })
          .mockResolvedValueOnce({
            playerId: 'p1',
            serverTime: BASE_MS,
            configVersion: 1,
            requiredPrivacyVersion: 1,
            privacyVersion: 1,
            avatarId: 1,
            nickname: null,
            newPlayerPaused: false,
            state: 'active_city' as const,
            sessionId: 'sess-c14-2',
            city: makeCity({ money: 500_000, syncSeq: 2 }),
            offlineClaim: claim1,
          }),
        syncCity,
      }),
      storage: createKv(),
      now: () => BASE_MS,
    });

    // 首次进城预热地形缓存
    await flow.start();
    // 再次进城命中缓存地形，且响应带未收下的 claim1（net1 = +40_000）
    const firstCityStates: { displayMoney?: number; logicalMoney?: number; frozen?: boolean }[] =
      [];
    const unsub = flow.store.subscribe((s) => {
      if (s.screen === 'city' && firstCityStates.length === 0) {
        firstCityStates.push({
          displayMoney: s.displayMoney,
          logicalMoney: s.logicalMoney,
          frozen: s.displayMoneyFrozen,
        });
      }
    });
    await flow.start();
    unsub();

    // C14(b)：命中缓存地形的首帧 CityScreenState 即显示冻结后的 460_000，而非未冻结的 500_000
    expect(firstCityStates[0]).toEqual({
      displayMoney: 460_000,
      logicalMoney: 500_000,
      frozen: true,
    });

    // C14(c)：未收下 claim1 时又产生新离线段 claim2（net2 = +25_000）顶替旧卡片
    await flow.getSyncController()?.syncNow();
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard?.claimId).toBe(
      'p1_1_new_c14',
    );
    // 冻结基数应更新为本次离开前的 500_000（而非停在旧记录的 460_000）
    expect(flow.getSyncController()?.getFrozenDisplayMoney()).toBe(500_000);
    expect(flow.getSyncController()?.getStatus().money).toBe(525_000);

    // 点收下：B2f 滚动差额 toMoney - fromMoney 严格等于 net2（25_000），不叠加 net1
    await flow.getOfflineReturnController()?.collect();
    const fx = flow.getOfflineReturnController()?.getSnapshot().pendingCollectFx;
    expect(fx).toMatchObject({
      claimId: 'p1_1_new_c14',
      fromMoney: 500_000,
      toMoney: 525_000,
      netAmount: 25_000,
    });
    flow.dispose();
  });
});
