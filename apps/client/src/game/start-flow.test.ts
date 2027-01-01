import {
  type ActiveCityBootstrap,
  type CityCreateResult,
  type EnterResult,
  RANDOM_CITY_NAMES,
  type RegionMiniMap,
  REQUIRED_PRIVACY_VERSION,
  type SlotPreviewResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import {
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
} from '@city-link/terrain/codec';
import {
  addRoadSegment,
  createCitySimState,
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  SAVE_SCHEMA_VERSION,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { type GameClient, GameClientError, type ResumeSessionParams } from '../net/game-client';
import { buildSyncQueueStorageKey } from '../net/sync-queue';
import {
  buildLocalSaveMetaKey,
  buildLocalSaveSlotKey,
  createSaveManager,
  type SaveBinaryStorage,
} from './save-manager';
import {
  computeCityMoney,
  computeHoldRemainingSec,
  computeProtectionDaysLeft,
  computeXpForNextLevel,
  createStartFlow,
  DAY_MS,
  LOCAL_CITY_STORAGE_KEY,
  PRIVACY_VERSION_STORAGE_KEY,
  type StartFlowStorage,
} from './start-flow';

const BASE_TIME = 1_700_000_000_000;

function createMemoryStorage(initial: Record<string, string> = {}): StartFlowStorage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    get: (key) => data.get(key) ?? null,
    set: (key, value) => {
      data.set(key, value);
    },
    remove: (key) => {
      data.delete(key);
    },
  };
}

function makeEncodedTerrain(seed = 42): Uint8Array {
  const v = MAP_SIZE + 1;
  const tiles = MAP_SIZE * MAP_SIZE;
  const terrain: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed,
      salt: 0,
      terrainScore: 80,
      mineralArea: 120,
      flags: { coastal: true, gateway: false, confluence: false, inland: false },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(v * v),
    surface: new Uint8Array(tiles),
    navigableBits: new Uint8Array(tiles >> 3),
    edgeBuildableBits: new Uint8Array((MAP_SIZE >> 3) * 4),
  };
  return encodeTerrain(terrain);
}

const SAMPLE_TERRAIN_BYTES = makeEncodedTerrain(101);
const SECOND_TERRAIN_BYTES = makeEncodedTerrain(202);

function makeRegionMini(currentSlotId = 'c_1_1_1'): RegionMiniMap {
  return {
    regionId: 'c_1_1',
    regionName: '青川地区',
    countryName: '华夏联邦',
    climate: 'temperate',
    currentX: currentSlotId === 'c_1_1_1' ? 0 : 1,
    currentY: 0,
    cells: Array.from({ length: 16 }, (_, idx) => {
      const slotId = `c_1_1_${String(idx + 1)}`;
      return {
        slotId,
        x: idx % 4,
        y: Math.floor(idx / 4),
        status: slotId === currentSlotId ? 'current' : 'empty',
        coastal: idx % 4 === 0,
        gateway: idx === 3,
        hasRiver: idx < 4,
        riverEdges: idx < 4 ? ['E', 'W'] : [],
      };
    }),
  };
}

function makePreviewResult(overrides: Partial<SlotPreviewResult> = {}): SlotPreviewResult {
  const slotId = overrides.current?.slotId ?? 'c_1_1_1';
  return {
    serverTime: BASE_TIME,
    previousSlotTaken: false,
    previousCityName: null,
    current: {
      offerId: 'offer-1',
      slotId,
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '华夏联邦',
      slotX: 0,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: true, gateway: false, confluence: false, inland: false },
      hasMountain: true,
      hasForest: true,
      hasNavigableRiver: true,
      terrainScore: 84,
      terrainFileId: `memory://terrain/c1/v1/${slotId}.bin.gz`,
      terrainCacheKey: `c1_v1_${slotId}`,
      terrainVersion: 1,
      heldUntil: BASE_TIME + 1_800_000,
      legacyStubs: [],
    },
    recentOffers: [
      {
        offerId: 'offer-1',
        slotId: 'c_1_1_1',
        regionName: '青川地区',
        slotX: 0,
        slotY: 0,
        climate: 'temperate',
        flags: { coastal: true, gateway: false, confluence: false, inland: false },
        heldUntil: BASE_TIME + 1_800_000,
      },
      {
        offerId: 'offer-2',
        slotId: 'c_1_1_2',
        regionName: '青川地区',
        slotX: 1,
        slotY: 0,
        climate: 'temperate',
        flags: { coastal: false, gateway: true, confluence: false, inland: false },
        heldUntil: BASE_TIME + 1_700_000,
      },
    ],
    regionMini: makeRegionMini(slotId),
    ...overrides,
  };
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
    name: '临江城',
    nameStatus: 'approved',
    level: 1,
    xp: 0,
    money: 0,
    creditsApplied: 0,
    pendingCredits: [
      {
        id: 'opening:p1_1',
        seq: 1,
        source: 'opening',
        sourceId: 'p1_1',
        amount: BALANCE_CONFIG_V1.money.startingMoney,
        gameDate: 0,
        createdAt: BASE_TIME,
      },
    ],
    protectedUntil: BASE_TIME + BALANCE_CONFIG_V1.time.newCityProtectionDays * DAY_MS,
    createdAt: BASE_TIME,
    clockOrigin: BASE_TIME,
    syncSeq: 0,
    terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c1_v1_c_1_1_1',
    terrainVersion: 1,
    slotX: 0,
    slotY: 0,
    ...overrides,
  };
}

function makeEnterResult(overrides: Partial<EnterResult> = {}): EnterResult {
  return {
    playerId: 'p1',
    serverTime: BASE_TIME,
    configVersion: 1,
    requiredPrivacyVersion: 1,
    privacyVersion: 1,
    avatarId: 2,
    nickname: null,
    newPlayerPaused: false,
    state: 'new',
    ...overrides,
  };
}

function makeSelectedPreview(slotId: string): SlotPreviewResult {
  return makePreviewResult({
    current: {
      ...makePreviewResult().current,
      offerId: 'offer-2',
      slotId,
      slotX: 1,
      terrainFileId: `memory://terrain/c1/v1/${slotId}.bin.gz`,
      terrainCacheKey: `c1_v1_${slotId}`,
    },
    regionMini: makeRegionMini(slotId),
  });
}

function createMockClient(overrides: Partial<GameClient> = {}): GameClient {
  return {
    ping: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME })),
    enter: vi.fn(() => Promise.resolve(makeEnterResult())),
    agreePrivacy: vi.fn((version: number) =>
      Promise.resolve({ privacyVersion: version, agreedAt: BASE_TIME, serverTime: BASE_TIME }),
    ),
    previewSlot: vi.fn(() => Promise.resolve(makePreviewResult())),
    selectSlot: vi.fn((slotId: string) => Promise.resolve(makeSelectedPreview(slotId))),
    createCity: vi.fn((slotId: string, name: string): Promise<CityCreateResult> =>
      Promise.resolve({
        serverTime: BASE_TIME,
        sessionId: 'sess-1',
        alreadyCreated: false,
        usedDefaultName: false,
        city: makeCity({ slotId, name }),
      }),
    ),
    getCityNeighbors: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME, neighbors: [] })),
    resumeSession: vi.fn(({ forceTakeover }: ResumeSessionParams) =>
      Promise.resolve({
        serverTime: BASE_TIME + 400_000,
        sessionId: forceTakeover ? 'sess-takeover' : 'sess-1',
        ...(forceTakeover ? { city: makeCity({ name: '服务端最新城名' }) } : {}),
      }),
    ),
    syncCity: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 120_000,
        syncSeq: 1,
        adjustDelta: 0,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 1,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        newCredits: [],
        adResults: [],
        freeGrantRemaining: {},
        gameDate: 1,
        immediateOpResults: [],
        syncIntervalSec: 120,
      }),
    ),
    listCredits: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        credits: [],
        latestSeq: 0,
      }),
    ),
    collectOfflineClaim: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        collected: true as const,
      }),
    ),
    levelUp: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        level: 2,
        xp: 100,
        xpTotal: 100,
        rewardGranted: true,
        rewardMoney: 500_000,
        rewardMailId: 'level_reward_p1_2',
        mailVersion: 1,
      }),
    ),
    listMails: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        items: [],
        pendingCount: 0,
        unreadNoticeCount: 0,
        mailVersion: 0,
      }),
    ),
    markMailsRead: vi.fn(({ mailIds }: { mailIds: string[] }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        updatedIds: mailIds,
        mailVersion: 0,
      }),
    ),
    claimMailReward: vi.fn(({ mailId }: { mailId: string }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        alreadyClaimed: false,
        credit: {
          id: `level_reward:${mailId}`,
          seq: 2,
          source: 'level_reward' as const,
          sourceId: mailId,
          amount: 500_000,
          gameDate: 0,
          createdAt: BASE_TIME,
        },
        mail: {
          id: mailId,
          category: 'pending' as const,
          kind: 'level_reward' as const,
          payload: { level: 2, money: 500_000 },
          createdAt: BASE_TIME,
          readAt: BASE_TIME,
          resolvedAt: BASE_TIME,
          expiresAt: BASE_TIME + 30 * 86_400_000,
          rewardClaimed: true,
        },
        mailVersion: 2,
      }),
    ),
    listBorderPorts: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        portsVersion: 0,
        runningPort: null,
        pairs: [],
      }),
    ),
    checkBorderEdge: vi.fn(
      ({ edge, kind }: { edge: 'N' | 'E' | 'S' | 'W'; kind: 'highway' | 'rail' }) =>
        Promise.resolve({
          serverTime: BASE_TIME,
          edge,
          kind,
          pairId: null,
          allowed: false,
          blockReason: 'NO_NEIGHBOR' as const,
          allowedCellRanges: [],
        }),
    ),
    subscribeNotify: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        quotas: { borderDeadline: 0, bankruptDeadline: 0 },
      }),
    ),
    adBegin: vi.fn<GameClient['adBegin']>(({ purpose, targetId }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        adGrantId: 'adg-default',
        purpose,
        targetId: targetId ?? '',
        adMode: 'fallback' as const,
        freeGrantRemaining: {},
      }),
    ),
    adComplete: vi.fn<GameClient['adComplete']>((adGrantId) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        status: 'executed' as const,
        adGrantId,
        purpose: 'video_money' as const,
        targetId: 'p1_1',
        adRuntime: {
          adMode: 'fallback' as const,
          freeGrantEnabled: true,
          freeGrantRemaining: {},
          freeGrantLimits: {},
          disabledPurposes: [],
        },
      }),
    ),
    adFreeClaim: vi.fn<GameClient['adFreeClaim']>(({ purpose, targetId }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        freeGrantId: 'fg-default',
        purpose,
        targetId: targetId ?? '',
        adRuntime: {
          adMode: 'fallback' as const,
          freeGrantEnabled: true,
          freeGrantRemaining: {},
          freeGrantLimits: {},
          disabledPurposes: [],
        },
      }),
    ),
    listCities: vi.fn<GameClient['listCities']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        activeCity: null,
        historyCities: [],
      }),
    ),
    renameCity: vi.fn<GameClient['renameCity']>(({ cityId, name }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId,
        name,
        nameStatus: 'approved' as const,
        nameChangedAt: BASE_TIME,
        feeCharged: 0,
        money: BALANCE_CONFIG_V1.money.startingMoney,
      }),
    ),
    deleteHistoryCity: vi.fn<GameClient['deleteHistoryCity']>((cityId: string) =>
      Promise.resolve({ serverTime: BASE_TIME, cityId, deleted: true as const }),
    ),
    registerVisitSnapshot: vi.fn<GameClient['registerVisitSnapshot']>(({ cityId, visitFile }) =>
      Promise.resolve({ serverTime: BASE_TIME, cityId, visitFile, updated: true }),
    ),
    updateProfile: vi.fn<GameClient['updateProfile']>(({ nickname, avatarId }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        nickname: nickname ?? null,
        nameStatus: 'approved' as const,
        avatarId: avatarId ?? 3,
      }),
    ),
    deleteAccount: vi.fn<GameClient['deleteAccount']>(() =>
      Promise.resolve({ serverTime: BASE_TIME, deleted: true as const }),
    ),
    completeConnectGuide: vi.fn<GameClient['completeConnectGuide']>(() =>
      Promise.resolve({ serverTime: BASE_TIME, guideConnectDone: true as const }),
    ),
    getRegionMap: vi.fn<GameClient['getRegionMap']>(() => Promise.reject(new Error('unused'))),
    getCountryMap: vi.fn<GameClient['getCountryMap']>(() => Promise.reject(new Error('unused'))),
    createInvite: vi.fn<GameClient['createInvite']>(() => Promise.reject(new Error('unused'))),
    requestFriend: vi.fn<GameClient['requestFriend']>(() => Promise.reject(new Error('unused'))),
    respondFriend: vi.fn<GameClient['respondFriend']>(() => Promise.reject(new Error('unused'))),
    listFriends: vi.fn<GameClient['listFriends']>(() =>
      Promise.resolve({ serverTime: BASE_TIME, friends: [] }),
    ),
    visitCity: vi.fn<GameClient['visitCity']>(() => Promise.reject(new Error('unused'))),
    adStatus: vi.fn<GameClient['adStatus']>((adGrantId) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        status: 'pending' as const,
        adGrantId,
        purpose: 'video_money' as const,
        targetId: 'p1_1',
        adRuntime: {
          adMode: 'ssv' as const,
          freeGrantEnabled: true,
          freeGrantRemaining: {},
          freeGrantLimits: {},
          disabledPurposes: [],
        },
      }),
    ),
    downloadTerrain: vi.fn((_fileId: string, cacheKey: string) =>
      Promise.resolve(cacheKey.includes('c_1_1_2') ? SECOND_TERRAIN_BYTES : SAMPLE_TERRAIN_BYTES),
    ),
    evictTerrainCache: vi.fn(),
    ...overrides,
  };
}

describe('启动与开局纯计算函数', () => {
  it('computeProtectionDaysLeft 按服务端时间向上取整且不低于 0', () => {
    const protectedUntil = BASE_TIME + 3 * DAY_MS;
    expect(computeProtectionDaysLeft(protectedUntil, BASE_TIME)).toBe(3);
    expect(computeProtectionDaysLeft(protectedUntil, BASE_TIME + 1_000)).toBe(3);
    expect(computeProtectionDaysLeft(protectedUntil, BASE_TIME + DAY_MS + 1)).toBe(2);
    expect(computeProtectionDaysLeft(protectedUntil, BASE_TIME + 3 * DAY_MS - 1)).toBe(1);
    expect(computeProtectionDaysLeft(protectedUntil, BASE_TIME + 3 * DAY_MS)).toBe(0);
    expect(computeProtectionDaysLeft(protectedUntil, BASE_TIME + 4 * DAY_MS)).toBe(0);
  });

  it('computeCityMoney 汇总底账与未核销入账，新建城等于 3,500,000 分', () => {
    expect(computeCityMoney(makeCity())).toBe(3_500_000);
    expect(
      computeCityMoney({
        money: 100_000,
        pendingCredits: [
          {
            id: 'c1',
            seq: 1,
            source: 'opening',
            sourceId: 'p1_1',
            amount: 3_500_000,
            gameDate: 0,
            createdAt: BASE_TIME,
          },
          {
            id: 'c2',
            seq: 2,
            source: 'toll',
            sourceId: 't1',
            amount: 25_000,
            gameDate: 1,
            createdAt: BASE_TIME,
          },
        ],
      }),
    ).toBe(3_625_000);
  });

  it('computeHoldRemainingSec 按秒向上取整且不低于 0', () => {
    expect(computeHoldRemainingSec(BASE_TIME + 1_800_000, BASE_TIME)).toBe(1_800);
    expect(computeHoldRemainingSec(BASE_TIME + 500, BASE_TIME)).toBe(1);
    expect(computeHoldRemainingSec(BASE_TIME - 1_000, BASE_TIME)).toBe(0);
  });
});

describe('L1 加载页、错误态与断网降级', () => {
  it('首次启动断网且无本地存档时停在 L1 并支持重试恢复', async () => {
    const enter = vi
      .fn()
      .mockRejectedValueOnce(new GameClientError({ kind: 'network', message: '无网络' }))
      .mockResolvedValueOnce(makeEnterResult());
    const client = createMockClient({ enter });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'offline_no_save',
      message: '连不上服务器，需要联网才能生成城市',
      actionLabel: '重试',
      canRetry: true,
    });

    await flow.retry();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', terrainStatus: 'ready' });
  });

  it('已有本地存档摘要但断网时直接进入离线城市（B1o）', async () => {
    const cachedCity = makeCity({ name: '本地缓存城' });
    const storage = createMemoryStorage({
      [LOCAL_CITY_STORAGE_KEY]: JSON.stringify({
        playerId: 'p1',
        city: cachedCity,
        money: 3_500_000,
        savedAt: BASE_TIME,
      }),
    });
    const client = createMockClient({
      enter: vi.fn(() => Promise.reject(new GameClientError({ kind: 'timeout', message: '超时' }))),
    });
    const transitions: string[] = [];
    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });
    flow.store.subscribe((s) => {
      if (s.screen === 'loading') transitions.push(s.message);
    });

    await flow.start();
    expect(transitions).toContain('正在恢复你的城市');
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      offline: true,
      sessionId: null,
      money: 3_500_000,
      terrainStatus: 'ready',
    });
  });

  it('处理 WORLD_PREPARING、版本过旧、暂停新玩家与账号受限状态', async () => {
    const storage = createMemoryStorage();
    const preparingFlow = createStartFlow({
      client: createMockClient({
        previewSlot: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'WORLD_PREPARING',
              requestId: 'r1',
              message: 'WORLD_PREPARING (r1)',
            }),
          ),
        ),
      }),
      storage,
      now: () => BASE_TIME,
    });
    await preparingFlow.start();
    expect(preparingFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'world_preparing',
      message: '新地区正在规划中，请稍后重试',
      canRetry: true,
    });

    const outdatedFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'CLIENT_OUTDATED',
              requestId: 'r2',
              message: 'CLIENT_OUTDATED (r2)',
            }),
          ),
        ),
      }),
      storage,
      now: () => BASE_TIME,
    });
    await outdatedFlow.start();
    expect(outdatedFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'client_outdated',
      canRetry: false,
    });

    const configOutdatedFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'CONFIG_OUTDATED',
              requestId: 'r3',
              message: 'CONFIG_OUTDATED (r3)',
            }),
          ),
        ),
      }),
      storage,
      now: () => BASE_TIME,
    });
    await configOutdatedFlow.start();
    expect(configOutdatedFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'config_outdated',
      canRetry: false,
    });

    const pausedFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() => Promise.resolve(makeEnterResult({ newPlayerPaused: true }))),
      }),
      storage,
      now: () => BASE_TIME,
    });
    await pausedFlow.start();
    expect(pausedFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'new_player_paused',
      canRetry: true,
    });

    const restrictedFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() => Promise.resolve(makeEnterResult({ state: 'account_restricted' }))),
      }),
      storage,
      now: () => BASE_TIME,
    });
    await restrictedFlow.start();
    expect(restrictedFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'account_restricted',
      canRetry: false,
    });
  });
});

describe('L2 隐私指引和用户协议', () => {
  it('未同意隐私时弹出 L2，支持查看条款、拒绝、再看一次与同意回调衔接', async () => {
    const storage = createMemoryStorage();
    const agreePrivacy = vi.fn((version: number) =>
      Promise.resolve({ privacyVersion: version, agreedAt: BASE_TIME, serverTime: BASE_TIME }),
    );
    const client = createMockClient({
      enter: vi.fn(() => Promise.resolve(makeEnterResult({ privacyVersion: 0 }))),
      agreePrivacy,
    });
    const wxResolveDecline = vi.fn();
    const wxResolveAgree = vi.fn();
    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });

    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'privacy',
      requiredVersion: 1,
      activeDocument: null,
    });

    flow.openDocument('privacy');
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', activeDocument: 'privacy' });
    flow.openDocument('terms');
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', activeDocument: 'terms' });
    flow.closeDocument();
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', activeDocument: null });

    flow.handleNeedPrivacyAuthorization(wxResolveDecline);
    flow.decline();
    expect(wxResolveDecline).toHaveBeenCalledWith(false);
    expect(flow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'privacy_declined',
      message: '要同意才能进游戏',
      actionLabel: '再看一次',
      canReopenPrivacy: true,
    });

    flow.reopen();
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', requiredVersion: 1 });

    flow.handleNeedPrivacyAuthorization(wxResolveAgree);
    await flow.agree();
    expect(agreePrivacy).toHaveBeenCalledWith(1);
    expect(storage.get(PRIVACY_VERSION_STORAGE_KEY)).toBe('1');
    expect(wxResolveAgree).toHaveBeenCalledWith(true);
    expect(flow.store.get()).toMatchObject({ screen: 'preview', terrainStatus: 'ready' });
  });

  it('换设备登录时服务端已同意则跳过 L2 并同步写回本地版本', async () => {
    const storage = createMemoryStorage();
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(makeEnterResult({ privacyVersion: 1, requiredPrivacyVersion: 1 })),
      ),
    });
    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });

    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'preview' });
    expect(storage.get(PRIVACY_VERSION_STORAGE_KEY)).toBe('1');
  });

  it('隐私条款版本升级时重新弹出 L2', async () => {
    const storage = createMemoryStorage({ [PRIVACY_VERSION_STORAGE_KEY]: '1' });
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(makeEnterResult({ privacyVersion: 1, requiredPrivacyVersion: 2 })),
      ),
    });
    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });

    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', requiredVersion: 2 });
  });
});

describe('A1 / A1b 位置预览与地形加载', () => {
  it('下载并解码 256×256 地形，支持留位倒计时与地形重试', async () => {
    let nowMs = BASE_TIME - 5_000;
    const downloadTerrain = vi
      .fn()
      .mockRejectedValueOnce(new GameClientError({ kind: 'network', message: '下载失败' }))
      .mockResolvedValueOnce(SAMPLE_TERRAIN_BYTES);
    const client = createMockClient({ downloadTerrain });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => nowMs });

    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      terrainStatus: 'error',
      terrain: null,
      holdRemainingSec: 1_800,
    });

    nowMs += 60_000;
    flow.refreshCountdown();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', holdRemainingSec: 1_740 });

    await flow.retryTerrain();
    const state = flow.store.get();
    expect(state.screen).toBe('preview');
    if (state.screen === 'preview') {
      expect(state.terrainStatus).toBe('ready');
      expect(state.terrain?.header.mapSize).toBe(256);
      expect(state.terrain?.header.seed).toBe(101);
    }
  });

  it('A1b 支持免费切回最近看过留位卡片并丢弃过期的旧地形下载结果', async () => {
    let resolveFirst: (bytes: Uint8Array) => void = () => undefined;
    const downloadTerrain = vi.fn((_fileId: string, cacheKey: string) => {
      if (cacheKey.includes('c_1_1_1')) {
        return new Promise<Uint8Array>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(SECOND_TERRAIN_BYTES);
    });
    const selectSlot = vi.fn((slotId: string) => Promise.resolve(makeSelectedPreview(slotId)));
    const client = createMockClient({
      previewSlot: vi.fn(() => Promise.resolve(makePreviewResult({ previousSlotTaken: true }))),
      selectSlot,
      downloadTerrain,
    });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    const startPromise = flow.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      previousSlotTaken: true,
      terrainStatus: 'loading',
    });

    await flow.selectOffer('c_1_1_2');
    resolveFirst(SAMPLE_TERRAIN_BYTES);
    await startPromise;

    const state = flow.store.get();
    expect(selectSlot).toHaveBeenCalledWith('c_1_1_2');
    expect(state.screen).toBe('preview');
    if (state.screen === 'preview') {
      expect(state.current.slotId).toBe('c_1_1_2');
      expect(state.terrainStatus).toBe('ready');
      expect(state.terrain?.header.seed).toBe(202);
    }
  });
});

describe('A2 取名、建城与错误处理', () => {
  it('实时校验字素长度（含表情按 1 字计）、空名禁用提交、骰子随机不重复与返回预览', async () => {
    const client = createMockClient();
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });
    await flow.start();
    flow.confirmSlot();

    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      inputText: '',
      graphemeCount: 0,
      canSubmit: false,
    });

    flow.setInputText('   ');
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      graphemeCount: 0,
      canSubmit: false,
    });

    flow.setInputText('海港👨‍👩‍👧‍👦🇨🇳城');
    expect(flow.store.get()).toMatchObject({ screen: 'naming', graphemeCount: 5, canSubmit: true });

    flow.setInputText('一二三四五六七八九十十一二');
    expect(flow.store.get()).toMatchObject({ screen: 'naming', canSubmit: false });

    flow.rollRandomName();
    const firstRoll = flow.store.get();
    expect(firstRoll.screen).toBe('naming');
    if (firstRoll.screen === 'naming') {
      expect(RANDOM_CITY_NAMES).toContain(firstRoll.inputText);
      flow.rollRandomName();
      const secondRoll = flow.store.get();
      if (secondRoll.screen === 'naming') {
        expect(secondRoll.inputText).not.toBe(firstRoll.inputText);
      }
    }

    flow.backToPreview();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', terrainStatus: 'ready' });
  });

  it('NAME_REJECTED 提示换一个名字，SLOT_TAKEN 自动拉取新预览进入 A1b', async () => {
    const createCity = vi
      .fn()
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'NAME_REJECTED',
          requestId: 'n1',
          message: 'NAME_REJECTED (n1)',
        }),
      )
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'SLOT_TAKEN',
          requestId: 's1',
          message: 'SLOT_TAKEN (s1)',
        }),
      );
    const previewSlot = vi
      .fn()
      .mockResolvedValueOnce(makePreviewResult())
      .mockResolvedValueOnce(
        makePreviewResult({
          previousSlotTaken: false,
          current: { ...makePreviewResult().current, slotId: 'c_1_1_2' },
        }),
      );

    const client = createMockClient({ createCity, previewSlot });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    flow.confirmSlot();
    flow.setInputText('违规测试名');
    await flow.submitName();

    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      submitting: false,
      errorText: '换一个名字',
    });

    flow.setInputText('晴川镇');
    await flow.submitName();
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      previousSlotTaken: true,
      current: { slotId: 'c_1_1_2' },
    });
  });

  it('建城成功防连点、计入 3,500,000 分开局资金、保存本地摘要并复用已解码地形', async () => {
    let resolveCreate: (res: CityCreateResult) => void = () => undefined;
    const createCity = vi.fn(
      () =>
        new Promise<CityCreateResult>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const downloadTerrain = vi.fn(() => Promise.resolve(SAMPLE_TERRAIN_BYTES));
    const storage = createMemoryStorage();
    const client = createMockClient({ createCity, downloadTerrain });
    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });

    await flow.start();
    expect(downloadTerrain).toHaveBeenCalledTimes(1);

    flow.confirmSlot();
    flow.setInputText('临江城');

    const firstSubmit = flow.submitName();
    const secondSubmit = flow.submitName();
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      submitting: true,
      canSubmit: false,
    });
    expect(createCity).toHaveBeenCalledTimes(1);

    resolveCreate({
      serverTime: BASE_TIME,
      sessionId: 'sess-new',
      alreadyCreated: false,
      usedDefaultName: false,
      city: makeCity({ name: '临江城' }),
    });
    await Promise.all([firstSubmit, secondSubmit]);

    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-new',
      money: 3_500_000,
      protectionDaysLeft: 3,
      usedDefaultName: false,
      offline: false,
      terrainStatus: 'ready',
    });
    expect(downloadTerrain).toHaveBeenCalledTimes(1);
    expect(storage.get(LOCAL_CITY_STORAGE_KEY)).not.toBeNull();
  });

  it('内容安全服务降级时保留 usedDefaultName 标记并正常进入 1 级空城', async () => {
    const client = createMockClient({
      createCity: vi.fn(() =>
        Promise.resolve({
          serverTime: BASE_TIME,
          sessionId: 'sess-fallback',
          alreadyCreated: false,
          usedDefaultName: true,
          city: makeCity({ name: '规划师1234的城市', nameStatus: 'default' }),
        }),
      ),
    });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    flow.confirmSlot();
    flow.setInputText('任意城市');
    await flow.submitName();

    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      usedDefaultName: true,
      money: 3_500_000,
      city: { name: '规划师1234的城市', nameStatus: 'default' },
    });
  });
});

describe('在用城市、切后台重校、N1 会话冲突与 K1 历史城开新城', () => {
  it('切后台不足 5 分钟不校验，超过 5 分钟重校会话并响应 SESSION_EXPIRED 进入 N1 与接管', async () => {
    let monoMs = 10_000;
    const resumeSession = vi
      .fn()
      .mockResolvedValueOnce({ serverTime: BASE_TIME + 310_000, sessionId: 'sess-active' })
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'SESSION_EXPIRED',
          requestId: 'se1',
          message: 'SESSION_EXPIRED (se1)',
        }),
      )
      .mockResolvedValueOnce({
        serverTime: BASE_TIME + 700_000,
        sessionId: 'sess-takeover',
        city: makeCity({ name: '接管后最新名', money: 200_000 }),
      });

    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            state: 'active_city',
            sessionId: 'sess-active',
            city: makeCity(),
          }),
        ),
      ),
      resumeSession,
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
      monotonicNow: () => monoMs,
    });

    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', sessionId: 'sess-active' });

    flow.handleHide();
    monoMs += 299_000;
    await flow.handleShow();
    expect(resumeSession).not.toHaveBeenCalled();

    flow.handleHide();
    monoMs += BALANCE_CONFIG_V1.time.sessionResumeThresholdSec * 1_000;
    await flow.handleShow();
    expect(resumeSession).toHaveBeenNthCalledWith(1, {
      cityId: 'p1_1',
      sessionId: 'sess-active',
      forceTakeover: false,
    });
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      serverTimeOffsetMs: 310_000,
    });

    await flow.verifySession();
    expect(flow.store.get()).toMatchObject({
      screen: 'session_conflict',
      cityId: 'p1_1',
      cityName: '临江城',
    });

    await flow.takeoverHere();
    expect(resumeSession).toHaveBeenNthCalledWith(3, {
      cityId: 'p1_1',
      forceTakeover: true,
    });
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-takeover',
      money: 3_700_000,
      city: { name: '接管后最新名' },
    });
  });

  it('会话校验遇到 CITY_ENDED 切至 K1 结束态；从 K1 开新城时 A2 预填上一城名且可返回', async () => {
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            state: 'city_ended',
            endedCity: {
              cityId: 'p1_1',
              name: '旧港城',
              endReason: 'bankrupt',
              endedAt: BASE_TIME - 10_000,
            },
          }),
        ),
      ),
      previewSlot: vi.fn(() => Promise.resolve(makePreviewResult({ previousCityName: '旧港城' }))),
    });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      endedCity: { cityId: 'p1_1', name: '旧港城' },
    });

    await flow.startNewCity();
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      canReturnToEnded: true,
      previousCityName: '旧港城',
    });

    flow.confirmSlot();
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      inputText: '旧港城',
      canSubmit: true,
    });

    flow.backToPreview();
    flow.returnToEndedCity();
    expect(flow.store.get()).toMatchObject({ screen: 'city_ended' });
  });

  it('在用城市校验会话时若城市已结束，直接转入 K1', async () => {
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            state: 'active_city',
            sessionId: 'sess-1',
            city: makeCity({ name: '将结束的城' }),
          }),
        ),
      ),
      resumeSession: vi.fn(() =>
        Promise.reject(
          new GameClientError({
            kind: 'server',
            code: 'CITY_ENDED',
            requestId: 'ce1',
            message: 'CITY_ENDED (ce1)',
          }),
        ),
      ),
    });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    await flow.verifySession();
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      endedCity: { cityId: 'p1_1', name: '将结束的城' },
    });
  });
});

describe('异常恢复、隐私授权与并发边界', () => {
  it('地形解码失败时自动清理坏缓存，重试后重新拉取成功', async () => {
    const corrupted = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]);
    const downloadTerrain = vi
      .fn()
      .mockResolvedValueOnce(corrupted)
      .mockResolvedValueOnce(SAMPLE_TERRAIN_BYTES);
    const evictTerrainCache = vi.fn();
    const client = createMockClient({ downloadTerrain, evictTerrainCache });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    expect(evictTerrainCache).toHaveBeenCalledWith('c1_v1_c_1_1_1');
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      terrainStatus: 'error',
      terrain: null,
    });

    await flow.retryTerrain();
    expect(downloadTerrain).toHaveBeenCalledTimes(2);
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      terrainStatus: 'ready',
    });
  });

  it('在 city 页触发隐私授权时主动切入 L2、仅在展示后曝光，同意后回调并回到城市', async () => {
    const agreePrivacy = vi.fn((version: number) =>
      Promise.resolve({ privacyVersion: version, agreedAt: BASE_TIME, serverTime: BASE_TIME }),
    );
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            state: 'active_city',
            sessionId: 'sess-city',
            city: makeCity({ name: '安澜港' }),
          }),
        ),
      ),
      agreePrivacy,
    });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });
    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', city: { name: '安澜港' } });

    const observedScreenOnExpose: string[] = [];
    const notifyExposed = vi.fn(() => {
      observedScreenOnExpose.push(flow.store.get().screen);
    });
    const resolve = vi.fn();

    flow.handleNeedPrivacyAuthorization({ notifyExposed, resolve });
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', requiredVersion: 1 });
    expect(notifyExposed).toHaveBeenCalledTimes(1);
    expect(observedScreenOnExpose).toEqual(['privacy']);
    expect(resolve).not.toHaveBeenCalled();

    await flow.agree();
    expect(agreePrivacy).toHaveBeenCalledWith(1);
    expect(resolve).toHaveBeenCalledWith(true);
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-city',
      terrainStatus: 'ready',
      city: { name: '安澜港' },
    });
  });

  it('开新城时服务端返回 previousCityName=null（降级默认名）时 A2 不预填旧默认名', async () => {
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            state: 'city_ended',
            endedCity: {
              cityId: 'p1_1',
              name: '规划师1234的城市',
              endReason: 'player_ended',
              endedAt: BASE_TIME - 5_000,
            },
          }),
        ),
      ),
      previewSlot: vi.fn(() => Promise.resolve(makePreviewResult({ previousCityName: null }))),
    });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    await flow.startNewCity();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', previousCityName: null });

    flow.confirmSlot();
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      inputText: '',
      canSubmit: false,
    });
  });

  it('A1 地形加载中进入 A2 再返回 A1 时复用已完成缓存或重拉地形，不卡死在加载态', async () => {
    let resolveFirst: (bytes: Uint8Array) => void = () => undefined;
    let rejectSecond: (err: Error) => void = () => undefined;
    const downloadTerrain = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Uint8Array>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Uint8Array>((_resolve, reject) => {
            rejectSecond = reject;
          }),
      )
      .mockResolvedValueOnce(SECOND_TERRAIN_BYTES);

    const flow = createStartFlow({
      client: createMockClient({ downloadTerrain }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });

    const startTask = flow.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', terrainStatus: 'loading' });

    flow.confirmSlot();
    expect(flow.store.get()).toMatchObject({ screen: 'naming' });

    resolveFirst(SAMPLE_TERRAIN_BYTES);
    await startTask;

    flow.backToPreview();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', terrainStatus: 'ready' });

    const selectTask = flow.selectOffer('c_1_1_2');
    await Promise.resolve();
    await Promise.resolve();
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      current: { slotId: 'c_1_1_2' },
      terrainStatus: 'loading',
    });

    flow.confirmSlot();
    rejectSecond(new GameClientError({ kind: 'network', message: '中断' }));
    await selectTask;

    flow.backToPreview();
    await vi.waitFor(() => {
      expect(flow.store.get()).toMatchObject({
        screen: 'preview',
        current: { slotId: 'c_1_1_2' },
        terrainStatus: 'ready',
      });
    });
    expect(downloadTerrain).toHaveBeenCalledTimes(3);
  });

  it('selectOffer 失败仅写入 selectError 不污染 terrainError，且过期回包被丢弃', async () => {
    let resolveLateSelect: (res: SlotPreviewResult) => void = () => undefined;
    const selectSlot = vi
      .fn()
      .mockRejectedValueOnce(new GameClientError({ kind: 'network', message: '网络波动' }))
      .mockImplementationOnce(
        () =>
          new Promise<SlotPreviewResult>((resolve) => {
            resolveLateSelect = resolve;
          }),
      );
    const client = createMockClient({ selectSlot });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });
    await flow.start();

    await flow.selectOffer('c_1_1_2');
    const afterError = flow.store.get();
    expect(afterError).toMatchObject({
      screen: 'preview',
      selectingSlotId: null,
      terrainStatus: 'ready',
      terrainError: null,
      selectError: '切换位置失败，请重试',
    });
    if (afterError.screen === 'preview') {
      expect(afterError.terrain).not.toBeNull();
    }

    const inflightSelect = flow.selectOffer('c_1_1_2');
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      selectingSlotId: 'c_1_1_2',
      selectError: null,
    });

    // 切换中不允许进入 A2，避免提交错误 slotId。
    flow.confirmSlot();
    expect(flow.store.get()).toMatchObject({ screen: 'preview', selectingSlotId: 'c_1_1_2' });

    // 在途切换尚未返回时切入隐私授权，旧 selectSlot 迟到回包必须被丢弃。
    flow.handleNeedPrivacyAuthorization(() => undefined);
    expect(flow.store.get()).toMatchObject({ screen: 'privacy' });

    resolveLateSelect(makeSelectedPreview('c_1_1_2'));
    await inflightSelect;
    expect(flow.store.get()).toMatchObject({ screen: 'privacy' });
  });

  it('verifySession 单飞保护且旧会话迟到回包/SESSION_EXPIRED 绝不踢掉新会话', async () => {
    let rejectOldVerify: (err: Error) => void = () => undefined;
    const resumeSession = vi.fn(
      () =>
        new Promise<{ serverTime: number; sessionId: string }>((_resolve, reject) => {
          rejectOldVerify = reject;
        }),
    );
    const enter = vi
      .fn()
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-old',
          city: makeCity({ cityId: 'p1_1' }),
        }),
      )
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-new',
          city: makeCity({ cityId: 'p1_1' }),
        }),
      );
    const client = createMockClient({ enter, resumeSession });
    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });

    await flow.start();
    const firstVerify = flow.verifySession();
    const duplicateVerify = flow.verifySession();
    expect(resumeSession).toHaveBeenCalledTimes(1);

    // 重新进入拿到新会话 sess-new。
    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', sessionId: 'sess-new' });

    // 旧会话校验迟到返回 SESSION_EXPIRED，绝不能把新会话踢回 N1。
    rejectOldVerify(
      new GameClientError({
        kind: 'server',
        code: 'SESSION_EXPIRED',
        requestId: 'stale-1',
        message: 'SESSION_EXPIRED (stale-1)',
      }),
    );
    await Promise.all([firstVerify, duplicateVerify]);
    expect(flow.store.get()).toMatchObject({ screen: 'city', sessionId: 'sess-new' });
  });
});

describe('N2 版本更新、N3 维护态与同步状态接入', () => {
  it('enter 与 session.resume 返回 CLIENT_OUTDATED / CONFIG_OUTDATED 触发 N2 不可关闭整屏', async () => {
    const enterClientOutdated = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'CLIENT_OUTDATED',
              requestId: 'co-1',
              message: 'CLIENT_OUTDATED',
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await enterClientOutdated.start();
    expect(enterClientOutdated.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'client_outdated',
      updateOverlay: 'required',
      updateReason: 'client_outdated',
    });
    // 强制整屏不可通过 dismissUpdateOverlay 关闭。
    enterClientOutdated.dismissUpdateOverlay();
    expect(enterClientOutdated.store.get().updateOverlay).toBe('required');

    const resumeConfigOutdated = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
          ),
        ),
        resumeSession: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'CONFIG_OUTDATED',
              requestId: 'cfg-1',
              message: 'CONFIG_OUTDATED',
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await resumeConfigOutdated.start();
    await resumeConfigOutdated.verifySession();
    expect(resumeConfigOutdated.store.get()).toMatchObject({
      screen: 'city',
      updateOverlay: 'required',
      updateReason: 'config_outdated',
    });
  });

  it('onAppUpdateReady 触发 N2 兼容小卡，支持稍后关闭与重启回调', async () => {
    const applyAppUpdate = vi.fn();
    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      applyAppUpdate,
      now: () => BASE_TIME,
    });

    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      updateOverlay: 'none',
      connectionStatus: 'online',
      pendingBatchCount: 0,
      isSyncing: false,
      displayMoney: 3_500_000,
      logicalMoney: 3_500_000,
    });

    flow.handleAppUpdateReady();
    expect(flow.store.get()).toMatchObject({
      updateOverlay: 'optional',
      updateReason: 'app_update',
    });

    flow.dismissUpdateOverlay();
    expect(flow.store.get().updateOverlay).toBe('none');

    flow.handleAppUpdateReady();
    flow.applyAppUpdate();
    expect(applyAppUpdate).toHaveBeenCalledTimes(1);
    flow.dispose();
  });

  it('enter / session.resume 返回 MAINTENANCE 进入 N3 维护态并保留 maintenanceUntil', async () => {
    const storageWithCity = createMemoryStorage({
      [LOCAL_CITY_STORAGE_KEY]: JSON.stringify({
        playerId: 'p1',
        city: makeCity({ name: '维护缓存城' }),
        money: 3_500_000,
        savedAt: BASE_TIME,
      }),
    });
    const enterMaintWithCache = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'MAINTENANCE',
              maintenanceUntil: '14:30',
              requestId: 'm-1',
              message: 'MAINTENANCE',
            }),
          ),
        ),
      }),
      storage: storageWithCity,
      now: () => BASE_TIME,
    });
    await enterMaintWithCache.start();
    expect(enterMaintWithCache.store.get()).toMatchObject({
      screen: 'city',
      offline: true,
      connectionStatus: 'maintenance',
      maintenanceUntil: '14:30',
    });

    const resumeMaint = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
          ),
        ),
        resumeSession: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'MAINTENANCE',
              maintenanceUntil: '20:00',
              requestId: 'm-2',
              message: 'MAINTENANCE',
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await resumeMaint.start();
    await resumeMaint.verifySession();
    expect(resumeMaint.store.get()).toMatchObject({
      screen: 'city',
      offline: true,
      connectionStatus: 'maintenance',
      maintenanceUntil: '20:00',
    });
    resumeMaint.dispose();
  });

  it('同步收到 adjustDelta 平滑更新 displayMoney，遇到 CITY_ENDED 切 K1 且清空离线队列不重试', async () => {
    const nowMs = BASE_TIME;
    const syncCity = vi
      .fn()
      .mockResolvedValueOnce({
        serverTime: BASE_TIME + 120_000,
        syncSeq: 1,
        adjustDelta: -120_000,
        adjustPending: -120_000,
        cityInbox: {
          creditSeq: 1,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: true,
          tollPending: 0,
        },
        newCredits: [],
        adResults: [],
        freeGrantRemaining: {},
        gameDate: 1,
        immediateOpResults: [],
        syncIntervalSec: 120,
      })
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'CITY_ENDED',
          requestId: 'ce-sync',
          message: 'CITY_ENDED',
        }),
      );

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
          ),
        ),
        syncCity,
      }),
      storage: createMemoryStorage(),
      now: () => nowMs,
    });

    await flow.start();
    const sync = flow.getSyncController();
    expect(sync).not.toBeNull();
    await sync?.syncNow();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      logicalMoney: 3_380_000,
      displayMoney: 3_500_000,
      money: 3_500_000,
    });

    flow.tick(nowMs + 600);
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      displayMoney: 3_440_000,
      money: 3_440_000,
    });

    flow.tick(nowMs + 1_200);
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      displayMoney: 3_380_000,
      money: 3_380_000,
    });

    // 同步遇到 CITY_ENDED 直接转入 K1 并销毁同步器、不重试。
    await sync?.syncNow();
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      endedCity: { cityId: 'p1_1', name: '临江城' },
    });
    expect(flow.getSyncController()).toBeNull();
  });

  it('新建城首同步推进 creditsApplied 跳过已计入的开局资金，资金保持 3_500_000 而非 7_000_000', async () => {
    const openingCredit = {
      id: 'opening:p1_new',
      seq: 1,
      source: 'opening' as const,
      sourceId: 'p1_new',
      amount: 3_500_000,
      gameDate: 0,
      createdAt: BASE_TIME,
    };
    const syncCity = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 120_000,
        syncSeq: 1,
        adjustDelta: 0,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 1,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        newCredits: [openingCredit],
        adResults: [],
        freeGrantRemaining: {},
        gameDate: 1,
        immediateOpResults: [],
        syncIntervalSec: 120,
      }),
    );

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'active_city',
              sessionId: 'sess-new',
              city: makeCity({
                cityId: 'p1_new',
                money: 0,
                creditsApplied: 0,
                pendingCredits: [openingCredit],
              }),
            }),
          ),
        ),
        syncCity,
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });

    await flow.start();
    const sync = flow.getSyncController();
    expect(sync?.getStatus().creditsApplied).toBe(1);
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      money: 3_500_000,
      logicalMoney: 3_500_000,
    });

    await sync?.syncNow();
    expect(syncCity).toHaveBeenCalledWith(expect.objectContaining({ creditsApplied: 1 }));
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      money: 3_500_000,
      logicalMoney: 3_500_000,
    });
    flow.dispose();
  });

  it('在线进城自动调用 sync.start() 激活周期同步；离线缓存进城网络恢复自动重连并补发离线队列', async () => {
    const scheduled: number[] = [];
    const syncCity = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 5_000,
        syncSeq: 2,
        adjustDelta: 0,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 1,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        newCredits: [],
        adResults: [],
        freeGrantRemaining: {},
        gameDate: 1,
        immediateOpResults: [],
        syncIntervalSec: 120,
      }),
    );

    // 1. 在线进城后自动启动周期同步定时器。
    const onlineFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 'sess-1', city: makeCity() }),
          ),
        ),
        syncCity,
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
      scheduleTimeout: (_fn, ms) => {
        scheduled.push(ms);
        return scheduled.length;
      },
      cancelTimeout: vi.fn(),
    });
    await onlineFlow.start();
    expect(scheduled).toContain(120_000);
    onlineFlow.dispose();

    // 2. 断网从离线缓存进城后，联网恢复调用 enter 重连同城并无弹窗补发离线队列。
    const cachedCity = makeCity({ cityId: 'p1_offline', name: '离线缓存城', syncSeq: 1 });
    const offlineStorage = createMemoryStorage({
      [LOCAL_CITY_STORAGE_KEY]: JSON.stringify({
        playerId: 'p1',
        city: cachedCity,
        money: 3_500_000,
        savedAt: BASE_TIME,
      }),
    });
    const enter = vi
      .fn()
      .mockRejectedValueOnce(new GameClientError({ kind: 'network', message: 'offline' }))
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-reconnected',
          city: cachedCity,
        }),
      );
    const offlineFlow = createStartFlow({
      client: createMockClient({ enter, syncCity }),
      storage: offlineStorage,
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await offlineFlow.start();
    expect(offlineFlow.store.get()).toMatchObject({
      screen: 'city',
      offline: true,
      sessionId: null,
    });

    offlineFlow.getSyncController()?.enqueueLocalChanges({
      moneyDelta: -10_000,
      expenseReported: 10_000,
    });
    expect(offlineFlow.store.get()).toMatchObject({ pendingBatchCount: 1 });

    await offlineFlow.handleNetworkOnline();
    expect(enter).toHaveBeenCalledTimes(2);
    expect(syncCity).toHaveBeenCalledTimes(1);
    expect(syncCity).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-reconnected', cityId: 'p1_offline' }),
    );
    expect(offlineFlow.store.get()).toMatchObject({
      screen: 'city',
      offline: false,
      sessionId: 'sess-reconnected',
      connectionStatus: 'online',
      pendingBatchCount: 0,
    });
    offlineFlow.dispose();
  });

  it('loadPreview/全流程错误码正确触发 N2 强制更新与维护/受限/结束态，L2 隐私页期间暂缓 optional 小卡', async () => {
    // 1. loadPreview 返回 CLIENT_OUTDATED 时 updateOverlay 保持 required 不被抹除。
    const outdatedPreviewFlow = createStartFlow({
      client: createMockClient({
        previewSlot: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'CLIENT_OUTDATED',
              requestId: 'pv-co',
              message: 'CLIENT_OUTDATED',
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await outdatedPreviewFlow.start();
    expect(outdatedPreviewFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'client_outdated',
      updateOverlay: 'required',
      updateReason: 'client_outdated',
    });

    // 2. 隐私页期间触发 optional 更新暂缓显示，同意离开隐私页后自动出现；MAINTENANCE 给出预计时间。
    const agreePrivacy = vi
      .fn()
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'MAINTENANCE',
          maintenanceUntil: '05:30',
          requestId: 'ag-m',
          message: 'MAINTENANCE',
        }),
      )
      .mockResolvedValueOnce({ privacyVersion: 1, agreedAt: BASE_TIME, serverTime: BASE_TIME });
    const privacyFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() => Promise.resolve(makeEnterResult({ privacyVersion: 0 }))),
        agreePrivacy,
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await privacyFlow.start();
    expect(privacyFlow.store.get()).toMatchObject({ screen: 'privacy' });

    privacyFlow.handleAppUpdateReady();
    expect(privacyFlow.store.get().updateOverlay).toBe('none');

    await privacyFlow.agree();
    expect(privacyFlow.store.get()).toMatchObject({
      screen: 'privacy',
      errorText: '维护中，预计 05:30 结束',
      updateOverlay: 'none',
    });

    await privacyFlow.agree();
    expect(privacyFlow.store.get()).toMatchObject({
      screen: 'preview',
      updateOverlay: 'optional',
      updateReason: 'app_update',
    });

    // 3. selectOffer 遇 MAINTENANCE 显示维护提示；createCity 遇 CITY_ENDED 切 K1，遇 CONFIG_OUTDATED 触发 N2。
    const selectSlot = vi.fn(() =>
      Promise.reject(
        new GameClientError({
          kind: 'server',
          code: 'MAINTENANCE',
          maintenanceUntil: '06:00',
          requestId: 'sel-m',
          message: 'MAINTENANCE',
        }),
      ),
    );
    const createCity = vi
      .fn()
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'CONFIG_OUTDATED',
          requestId: 'cc-cfg',
          message: 'CONFIG_OUTDATED',
        }),
      )
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'CITY_ENDED',
          requestId: 'cc-end',
          message: 'CITY_ENDED',
        }),
      );
    const createErrFlow = createStartFlow({
      client: createMockClient({ selectSlot, createCity }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await createErrFlow.start();
    await createErrFlow.selectOffer('c_1_1_2');
    expect(createErrFlow.store.get()).toMatchObject({
      screen: 'preview',
      selectError: '维护中，预计 06:00 结束',
    });

    createErrFlow.confirmSlot();
    createErrFlow.setInputText('测试城');
    await createErrFlow.submitName();
    expect(createErrFlow.store.get()).toMatchObject({
      screen: 'naming',
      updateOverlay: 'required',
      updateReason: 'config_outdated',
    });

    await createErrFlow.submitName();
    expect(createErrFlow.store.get()).toMatchObject({ screen: 'city_ended' });
  });

  it('CITY_ENDED 同步清理离线队列与双槽位存档，ACCOUNT_RESTRICTED 在同步与会话恢复均正确路由', async () => {
    const cityId = 'p1_cleanup';
    const queueKey = buildSyncQueueStorageKey(cityId);
    const metaKey = buildLocalSaveMetaKey(cityId);
    const slotAKey = buildLocalSaveSlotKey(cityId, 'a');
    const slotBKey = buildLocalSaveSlotKey(cityId, 'b');

    const storage = createMemoryStorage({
      [LOCAL_CITY_STORAGE_KEY]: '{"stale":true}',
      [queueKey]: '[{"batchId":"b1"}]',
      [metaKey]: '{"activeSlot":"a"}',
    });
    const binMap = new Map<string, Uint8Array>([
      [slotAKey, new Uint8Array([1, 2])],
      [slotBKey, new Uint8Array([3, 4])],
    ]);
    const binaryStorage: SaveBinaryStorage = {
      readLocalBytes: (k) => binMap.get(k) ?? null,
      writeLocalBytes: (k, bytes) => {
        binMap.set(k, bytes);
      },
      removeLocalBytes: (k) => {
        binMap.delete(k);
      },
    };

    const endedFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'city_ended',
              endedCity: { cityId, name: '归档城', endReason: 'bankrupt', endedAt: BASE_TIME },
            }),
          ),
        ),
      }),
      storage,
      binaryStorage,
      now: () => BASE_TIME,
    });
    await endedFlow.start();
    expect(storage.get(LOCAL_CITY_STORAGE_KEY)).toBeNull();
    expect(storage.get(queueKey)).toBeNull();
    expect(storage.get(metaKey)).toBeNull();
    expect(binMap.has(slotAKey)).toBe(false);
    expect(binMap.has(slotBKey)).toBe(false);

    // 城内 sync 收到 ACCOUNT_RESTRICTED 切至受限加载态并释放同步器。
    const restrictedFlow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
          ),
        ),
        syncCity: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'ACCOUNT_RESTRICTED',
              requestId: 'ar-1',
              message: 'ACCOUNT_RESTRICTED',
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await restrictedFlow.start();
    await restrictedFlow.getSyncController()?.syncNow();
    expect(restrictedFlow.store.get()).toMatchObject({
      screen: 'loading',
      reason: 'account_restricted',
    });
    expect(restrictedFlow.getSyncController()).toBeNull();
  });

  it('主界面只读默认值与 computeXpForNextLevel 按 BALANCE_CONFIG_V1 正确初始化', async () => {
    expect(computeXpForNextLevel(1)).toBe(BALANCE_CONFIG_V1.experience.levelThresholds[1]);
    expect(computeXpForNextLevel(9)).toBe(BALANCE_CONFIG_V1.experience.levelThresholds[9]);
    expect(computeXpForNextLevel(10)).toBe(0);
    expect(computeXpForNextLevel(0)).toBe(0);

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'active_city',
              sessionId: 's1',
              city: makeCity({ level: 1 }),
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await flow.start();
    const state = flow.store.get();
    expect(state.screen).toBe('city');
    if (state.screen !== 'city') return;
    expect(state).toMatchObject({
      population: 0,
      satisfactionTier: 'normal',
      xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[1],
      netIncomeNegative: false,
      pendingMailCount: 0,
      hasNewBuildCards: true,
      neighbors: [],
      neighborsStatus: 'idle',
    });
  });

  it('requestNeighbors 支持防重入、就绪幂等、断网降级与联网恢复后重试，并在换城时清理旧邻居状态', async () => {
    let resolveNeighbors!: (val: {
      serverTime: number;
      neighbors: {
        edge: 'N';
        slotId: string;
        slotX: number;
        slotY: number;
        terrainFileId: string;
        terrainCacheKey: string;
        terrainVersion: number;
        status: 'empty';
      }[];
    }) => void;

    const getCityNeighbors = vi.fn(
      () =>
        new Promise<{
          serverTime: number;
          neighbors: {
            edge: 'N';
            slotId: string;
            slotX: number;
            slotY: number;
            terrainFileId: string;
            terrainCacheKey: string;
            terrainVersion: number;
            status: 'empty';
          }[];
        }>((resolve) => {
          resolveNeighbors = resolve;
        }),
    );

    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
        ),
      ),
      getCityNeighbors,
      downloadTerrain: vi.fn(() => Promise.resolve(SAMPLE_TERRAIN_BYTES)),
    });

    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await flow.start();

    // 并发调用两次只发一次请求
    const p1 = flow.requestNeighbors();
    const p2 = flow.requestNeighbors();
    expect(getCityNeighbors).toHaveBeenCalledTimes(1);
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'loading' });

    resolveNeighbors({
      serverTime: BASE_TIME + 1_000,
      neighbors: [
        {
          edge: 'N',
          slotId: 'c_1_1_2',
          slotX: 1,
          slotY: 0,
          terrainFileId: 'memory://terrain/c1/v1/c_1_1_2.bin.gz',
          terrainCacheKey: 'c1_v1_c_1_1_2',
          terrainVersion: 1,
          status: 'empty',
        },
      ],
    });
    await Promise.all([p1, p2]);

    const readyState = flow.store.get();
    expect(readyState.screen).toBe('city');
    if (readyState.screen !== 'city') return;
    expect(readyState.neighborsStatus).toBe('ready');
    expect(readyState.neighbors).toHaveLength(1);
    expect(readyState.neighbors[0]?.terrainStatus).toBe('ready');
    expect(readyState.neighbors[0]?.terrain?.size).toBe(64);

    // 已就绪后再次调用直接返回，不重复发请求
    await flow.requestNeighbors();
    expect(getCityNeighbors).toHaveBeenCalledTimes(1);

    // 重新进入另一座城市时自动清空旧邻居状态
    (client.enter as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      makeEnterResult({
        state: 'active_city',
        sessionId: 's2',
        city: makeCity({ cityId: 'p1_2', slotId: 'c_1_1_5' }),
      }),
    );
    await flow.start();
    const newCityState = flow.store.get();
    expect(newCityState.screen).toBe('city');
    if (newCityState.screen !== 'city') return;
    expect(newCityState.neighbors).toEqual([]);
    expect(newCityState.neighborsStatus).toBe('idle');
  });

  it('断网态调用 requestNeighbors 直接降级不发请求，联网恢复后允许重试并成功加载', async () => {
    const city = makeCity();
    const storage = createMemoryStorage({
      [LOCAL_CITY_STORAGE_KEY]: JSON.stringify({
        playerId: 'player-1',
        city,
        money: 3_500_000,
        savedAt: BASE_TIME,
      }),
    });

    const getCityNeighbors = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 5_000,
        neighbors: [
          {
            edge: 'E' as const,
            slotId: 'c_1_1_2',
            slotX: 1,
            slotY: 0,
            terrainFileId: 'memory://terrain/c1/v1/c_1_1_2.bin.gz',
            terrainCacheKey: 'c1_v1_c_1_1_2',
            terrainVersion: 1,
            status: 'empty' as const,
          },
        ],
      }),
    );

    const enter = vi
      .fn()
      .mockRejectedValueOnce(new GameClientError({ kind: 'network', message: '离线' }))
      .mockResolvedValueOnce(
        makeEnterResult({ state: 'active_city', sessionId: 's-online', city }),
      );

    const flow = createStartFlow({
      client: createMockClient({
        enter,
        getCityNeighbors,
        downloadTerrain: vi.fn(() => Promise.resolve(SAMPLE_TERRAIN_BYTES)),
      }),
      storage,
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    // 离线进城
    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', offline: true });

    // 离线期间请求邻居：静默降级为 error，不发请求
    await flow.requestNeighbors();
    expect(getCityNeighbors).not.toHaveBeenCalled();
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'error' });

    // 联网恢复后再次调用 requestNeighbors：允许重试并成功进入 ready
    await flow.handleNetworkOnline();
    expect(flow.store.get()).toMatchObject({ screen: 'city', offline: false });

    await flow.requestNeighbors();
    expect(getCityNeighbors).toHaveBeenCalledTimes(1);
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'ready' });
  });

  it('neighborsStatus=loading 期间被隐私授权中断并同意恢复后，重置为 idle 且允许重新拉取邻居不卡死', async () => {
    let resolveFirst!: (val: { serverTime: number; neighbors: [] }) => void;
    const getCityNeighbors = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ serverTime: number; neighbors: [] }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        serverTime: BASE_TIME + 1_000,
        neighbors: [],
      });

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({ state: 'active_city', sessionId: 's1', city: makeCity() }),
          ),
        ),
        agreePrivacy: vi.fn(() =>
          Promise.resolve({ privacyVersion: 1, agreedAt: BASE_TIME, serverTime: BASE_TIME }),
        ),
        getCityNeighbors,
        downloadTerrain: vi.fn(() => Promise.resolve(SAMPLE_TERRAIN_BYTES)),
      }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await flow.start();
    const firstReq = flow.requestNeighbors();
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'loading' });

    // 邻居加载期间突发微信隐私授权中断
    const resolvePrivacy = vi.fn();
    flow.handleNeedPrivacyAuthorization({ notifyExposed: vi.fn(), resolve: resolvePrivacy });
    expect(flow.store.get().screen).toBe('privacy');

    // 同意隐私并恢复主城：neighborsStatus 必须回到 idle，而不是永久卡在 loading
    await flow.agree();
    expect(resolvePrivacy).toHaveBeenCalledWith(true);
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'idle' });

    // 即使旧请求此时迟到返回，也被旧 token 丢弃不污染状态
    resolveFirst({ serverTime: BASE_TIME, neighbors: [] });
    await firstReq;
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'idle' });

    // 回城后再次触发 requestNeighbors 能正常发起并进入 ready
    await flow.requestNeighbors();
    expect(getCityNeighbors).toHaveBeenCalledTimes(2);
    expect(flow.store.get()).toMatchObject({ screen: 'city', neighborsStatus: 'ready' });
  });

  it('进城自动从本地 CTSV v2 存档加载 CitySimSession，退后台上传真实模拟存档而非空白初始城', async () => {
    const city = makeCity({ cityId: 'city-ctsv-v2', saveSeq: 2, syncSeq: 2 });
    const seedState = createCitySimState({ money: 3_200_000, level: 2, saveSeq: 2 });
    addRoadSegment(seedState, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 10, SIM_MAP_SIZE),
        tileIndexOf(11, 10, SIM_MAP_SIZE),
        tileIndexOf(12, 10, SIM_MAP_SIZE),
      ],
    });
    const encodedSeed = encodeCitySave(exportCitySave(seedState));

    const binaryMap = new Map<string, Uint8Array>([
      [buildLocalSaveSlotKey(city.cityId, 'a'), encodedSeed.bytes],
    ]);
    const storage = createMemoryStorage({
      [buildLocalSaveMetaKey(city.cityId)]: JSON.stringify({
        activeSlot: 'a',
        saveSeq: 2,
        saveHash: encodedSeed.saveHash,
        savedAt: BASE_TIME,
      }),
    });
    const binaryStorage: SaveBinaryStorage = {
      readLocalBytes: (k) => binaryMap.get(k)?.slice() ?? null,
      writeLocalBytes: (k, bytes) => {
        binaryMap.set(k, bytes.slice());
      },
      removeLocalBytes: (k) => {
        binaryMap.delete(k);
      },
    };
    const uploadedBytes: Uint8Array[] = [];
    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(makeEnterResult({ state: 'active_city', sessionId: 's1', city })),
        ),
        downloadTerrain: vi.fn(() => Promise.resolve(SAMPLE_TERRAIN_BYTES)),
      }),
      storage,
      binaryStorage,
      cloudStorage: {
        uploadCloudFile: vi.fn((path: string, bytes: Uint8Array) => {
          if (path.startsWith('saves/')) {
            uploadedBytes.push(bytes.slice());
            return Promise.resolve('cloud://saves/city-ctsv-v2/full.ctsv.gz');
          }
          return Promise.resolve(path);
        }),
        downloadCloudFile: vi.fn(() => Promise.resolve(encodedSeed.bytes)),
      },
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await flow.start();
    const session = flow.getCitySimSession();
    expect(session).not.toBeNull();
    expect(session?.getRenderSnapshot(BASE_TIME).roads).toHaveLength(1);

    // 新增第二段道路并标记脏后退后台，云端应上传包含 2 段道路的真实 CTSV v2 存档
    if (session) {
      addRoadSegment(session.getState(), {
        grade: 'four_lane',
        elevated: false,
        tiles: [
          tileIndexOf(20, 20, SIM_MAP_SIZE),
          tileIndexOf(21, 20, SIM_MAP_SIZE),
          tileIndexOf(22, 20, SIM_MAP_SIZE),
        ],
      });
      session.notifyStateMutated();
    }
    flow.getSyncController()?.saveManager.markDirty();
    flow.handleHide();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(uploadedBytes).toHaveLength(1);
    const decodedUploaded = decodeCitySave(uploadedBytes[0] ?? new Uint8Array());
    expect(decodedUploaded.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    expect(decodedUploaded.roads).toHaveLength(2);
    flow.dispose();
  });

  it('C9: 冷启动地形未就绪前收到的 regionResult 先暂存，地形就绪创建会话后按 gameDate 升序重放并持久化', async () => {
    const city = makeCity({ cityId: 'city-c9-buffer', syncSeq: 0, saveSeq: 0 });
    const binaryMap = new Map<string, Uint8Array>();
    const storage = createMemoryStorage();
    const binaryStorage: SaveBinaryStorage = {
      readLocalBytes: (k) => binaryMap.get(k)?.slice() ?? null,
      writeLocalBytes: (k, bytes) => {
        binaryMap.set(k, bytes.slice());
      },
      removeLocalBytes: (k) => {
        binaryMap.delete(k);
      },
    };

    let resolveTerrain!: (bytes: Uint8Array) => void;
    const terrainPromise = new Promise<Uint8Array>((resolve) => {
      resolveTerrain = resolve;
    });

    let syncCall = 0;
    const syncCity = vi.fn(() => {
      syncCall += 1;
      const gameDate = syncCall === 1 ? 5 : 3;
      const rate = gameDate === 5 ? 800 : 400;
      const dest = gameDate === 5 ? '南海地区' : '东岭地区';
      return Promise.resolve({
        serverTime: BASE_TIME + syncCall * 60_000,
        syncSeq: syncCall,
        adjustDelta: 0,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 0,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        newCredits: [],
        regionResult: {
          regionId: city.regionId,
          gameDate,
          saleRates: { 'consumerGood:2': rate },
          visitorsShort: 50,
          visitorsLong: 10,
          shoppers: 30,
          tierSaleRates: {
            'consumerGood:2': { regionalMilli: rate, nationalMilli: 0, foreignMilli: 0 },
          },
          mainDestinations: { consumerGood: dest },
        },
        adResults: [],
        freeGrantRemaining: {},
        gameDate,
        immediateOpResults: [],
        syncIntervalSec: 120,
      });
    });

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(makeEnterResult({ state: 'active_city', sessionId: 's-c9', city })),
        ),
        downloadTerrain: vi.fn(() => terrainPromise),
        syncCity,
      }),
      storage,
      binaryStorage,
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    const startPromise = flow.start();
    // 等待 enter 完成并挂载 syncController，但地形尚未返回
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(flow.getCitySimSession()).toBeNull();
    expect(flow.getSyncController()).not.toBeNull();

    // 地形未就绪前先收到两笔带 regionResult 的同步回包（故意乱序：先 day 5 后 day 3）
    await flow.getSyncController()?.syncNow();
    await flow.getSyncController()?.syncNow();
    expect(syncCity).toHaveBeenCalledTimes(2);
    expect(flow.getCitySimSession()).toBeNull();

    // 地形下载完成创建会话：必须按 gameDate 升序重放 day 3 -> day 5 并持久化到本地 CTSV v7 存档
    resolveTerrain(SAMPLE_TERRAIN_BYTES);
    await startPromise;

    const session = flow.getCitySimSession();
    expect(session).not.toBeNull();
    const delivered = session?.getState().tradeDelivered;
    expect(delivered?.latestDeliveredGameDate).toBe(5);
    expect(delivered?.deliveredHistory.map((h) => h.gameDate)).toEqual([3, 5]);
    expect(delivered?.mainDestinations.consumerGood).toBe('南海地区');
    expect(binaryMap.size).toBeGreaterThan(0);

    flow.dispose();
  });

  it('enter 返回 v14 结束城市摘要时异步加载参观快照与地形供 K1 灰色全景展示', async () => {
    const cloudFiles = new Map<string, Uint8Array>();
    const endedCity = {
      cityId: 'p1_ended_v14',
      name: '望海故城',
      endReason: 'inactive',
      endedAt: BASE_TIME - DAY_MS,
      level: 6,
      population: 12_500,
      regionName: '青川地区',
      climate: 'temperate' as const,
      visitFile: 'visit/p1_ended_v14/12.bin.gz',
      terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
    };

    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'city_ended',
              endedCity,
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      cloudStorage: {
        uploadCloudFile: vi.fn((path: string, bytes: Uint8Array) => {
          cloudFiles.set(path, bytes);
          return Promise.resolve(path);
        }),
        downloadCloudFile: vi.fn((path: string) => {
          const hit = cloudFiles.get(path);
          if (!hit) return Promise.reject(new Error('not found'));
          return Promise.resolve(hit);
        }),
      },
      now: () => BASE_TIME,
    });

    await flow.start();
    // 等待异步媒体加载完成（缺失快照时安全降级为 visitSnapshot: null，但地形正常就绪）
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = flow.store.get();
    expect(state.screen).toBe('city_ended');
    if (state.screen === 'city_ended') {
      expect(state.endedCity).toEqual(endedCity);
      expect(state.visitSnapshot).toBeNull();
      expect(state.terrain).not.toBeNull();
    }
    flow.dispose();
  });
});

describe('邀请冷启动与热切前台处理（协议 v15）', () => {
  it('新玩家携带有效邀请码（reserved + invitedSlot）跳过 A1 直达 A2，建城透传 inviteCode 并处理 replacedTaken 提示', async () => {
    const invitedSlot = {
      ...makePreviewResult().current,
      slotId: 'c_1_1_5',
      regionName: '青川地区',
      countryName: '华夏联邦',
    };
    const enter = vi.fn(() =>
      Promise.resolve(
        makeEnterResult({
          state: 'new',
          inviteOutcome: {
            status: 'reserved',
            inviterPlayerId: 'p-inviter',
            inviterDisplayName: '松江城',
            inviterAvatarId: 4,
            targetSlotId: 'c_1_1_5',
            inviteCode: 'Inv_AbCd12',
          },
          invitedSlot,
        }),
      ),
    );
    const previewSlot = vi.fn(() => Promise.resolve(makePreviewResult()));
    const createCity = vi.fn((slotId: string, name: string) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        sessionId: 'sess-inv-1',
        alreadyCreated: false,
        usedDefaultName: false,
        replacedTaken: true,
        city: makeCity({ slotId, name }),
      }),
    );

    const flow = createStartFlow({
      client: createMockClient({ enter, previewSlot, createCity }),
      storage: createMemoryStorage(),
      getLaunchInviteCode: () => 'Inv_AbCd12',
      now: () => BASE_TIME,
    });

    await flow.start();
    expect(enter).toHaveBeenCalledWith(expect.any(Number), 'Inv_AbCd12');
    expect(previewSlot).not.toHaveBeenCalled();

    const naming = flow.store.get();
    expect(naming).toMatchObject({
      screen: 'naming',
      slotId: 'c_1_1_5',
      canBackToPreview: false,
      invitedBy: {
        displayName: '松江城',
        avatarId: 4,
        inviteCode: 'Inv_AbCd12',
      },
    });

    // 受邀直达态禁止退回 A1
    flow.backToPreview();
    expect(flow.store.get().screen).toBe('naming');

    flow.setInputText('新邻城');
    await flow.submitName();
    expect(createCity).toHaveBeenCalledWith('c_1_1_5', '新邻城', 'Inv_AbCd12');

    const cityState = flow.store.get();
    expect(cityState).toMatchObject({
      screen: 'city',
      replacedTakenNotice: '原来的位置被占了，已为你分配新位置',
    });

    flow.dismissReplacedTakenNotice();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      replacedTakenNotice: null,
    });
    flow.dispose();
  });

  it('新玩家受邀留位被占（slot_taken）降级走 A1 显示被占提示，并在 A2 建城时继续透传 inviteCode', async () => {
    const enter = vi.fn(() =>
      Promise.resolve(
        makeEnterResult({
          state: 'new',
          inviteOutcome: {
            status: 'slot_taken',
            inviterPlayerId: 'p-inviter',
            inviterDisplayName: '松江城',
            inviterAvatarId: 4,
            inviteCode: 'Inv_Taken99',
          },
        }),
      ),
    );
    const previewSlot = vi.fn(() =>
      Promise.resolve(makePreviewResult({ previousSlotTaken: true })),
    );
    const createCity = vi.fn((slotId: string, name: string) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        sessionId: 'sess-taken-1',
        alreadyCreated: false,
        usedDefaultName: false,
        city: makeCity({ slotId, name }),
      }),
    );

    const flow = createStartFlow({
      client: createMockClient({ enter, previewSlot, createCity }),
      storage: createMemoryStorage(),
      getLaunchInviteCode: () => 'Inv_Taken99',
      now: () => BASE_TIME,
    });

    await flow.start();
    expect(previewSlot).toHaveBeenCalledTimes(1);
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      previousSlotTaken: true,
    });

    flow.confirmSlot();
    expect(flow.store.get()).toMatchObject({ screen: 'naming', canBackToPreview: true });
    flow.setInputText('替补城');
    await flow.submitName();

    expect(createCity).toHaveBeenCalledWith('c_1_1_1', '替补城', 'Inv_Taken99');
    expect(flow.store.get().screen).toBe('city');
    flow.dispose();
  });

  it('老玩家冷启动携带邀请码不中断进城并展示一次性 inviteNotice；热切前台走 hotInviteOnly 不旋转 sessionId 且后续同步不错乱', async () => {
    const enter = vi
      .fn()
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-cold-1',
          city: makeCity({ cityId: 'p1_1', name: '青川城' }),
          inviteOutcome: {
            status: 'already_friends',
            inviterPlayerId: 'p-friend',
            inviterDisplayName: '松江城',
          },
        }),
      )
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'active_city',
          inviteOutcome: {
            status: 'friend_requested',
            inviterPlayerId: 'p-other',
            inviterDisplayName: '望海城',
          },
        }),
      )
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'active_city',
          inviteOutcome: {
            status: 'cooldown',
            inviterPlayerId: 'p-cool',
            inviterDisplayName: '云岭城',
            cooldownDaysLeft: 5,
          },
        }),
      );

    const syncCity = vi.fn((input: { sessionId: string }) =>
      Promise.resolve({
        serverTime: BASE_TIME + 120_000,
        syncSeq: 1,
        adjustDelta: 0,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 1,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        newCredits: [],
        adResults: [],
        freeGrantRemaining: {},
        gameDate: 1,
        immediateOpResults: [],
        syncIntervalSec: 120,
        _echoSession: input.sessionId,
      }),
    );

    let emitHotCode: ((code: string) => void) | null = null;
    const flow = createStartFlow({
      client: createMockClient({ enter, syncCity }),
      storage: createMemoryStorage(),
      getLaunchInviteCode: () => 'ColdInv_01',
      onReceiveInviteCode: (listener) => {
        emitHotCode = listener;
        return () => {
          emitHotCode = null;
        };
      },
      now: () => BASE_TIME,
    });

    await flow.start();
    const initialSession = flow.getCitySimSession();
    expect(initialSession).not.toBeNull();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-cold-1',
      inviteNotice: {
        kind: 'already_friends',
        message: '你和松江城已经是好友了',
      },
    });

    flow.dismissInviteNotice();
    expect(flow.store.get().inviteNotice).toBeNull();

    // 与冷启动同码去重，不重复请求 enter
    await flow.handleReceiveInviteCode('ColdInv_01');
    expect(enter).toHaveBeenCalledTimes(1);

    // 热切前台收到新邀请码：必须透传 { hotInviteOnly: true }，不旋转/覆写本地 sessionId
    await flow.handleReceiveInviteCode('HotInv_02');
    expect(enter).toHaveBeenNthCalledWith(2, expect.any(Number), 'HotInv_02', {
      hotInviteOnly: true,
    });
    expect(flow.getCitySimSession()).toBe(initialSession);
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-cold-1',
      inviteNotice: {
        kind: 'friend_requested',
        message: '已向望海城发送好友申请',
      },
    });

    // 触发同步：确认沿用原始 sessionId，绝不与 handleShow/city.sync 发生 SESSION_EXPIRED 竞态
    const syncCtrl = flow.getSyncController();
    expect(syncCtrl).not.toBeNull();
    await syncCtrl?.syncNow({ moneyDelta: -100 });
    expect(syncCity).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-cold-1' }));

    // 通过平台监听回调触发冷却提示
    (emitHotCode as ((code: string) => void) | null)?.('HotInv_03');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-cold-1',
      inviteNotice: {
        kind: 'cooldown',
        message: '还需等待 5 天后才能再次申请',
        cooldownDaysLeft: 5,
      },
    });

    flow.dispose();
    expect(emitHotCode).toBeNull();
  });

  it('热切邀请在途期间已建城进入 city 后，晚到的 reserved 响应绝不把画面覆写回 A2', async () => {
    const invitedSlot = {
      ...makePreviewResult().current,
      slotId: 'c_1_1_9',
      regionName: '青川地区',
      countryName: '华夏联邦',
    };
    const hotEnterDeferred: {
      resolve?: (res: ReturnType<typeof makeEnterResult>) => void;
    } = {};
    const enter = vi
      .fn()
      .mockResolvedValueOnce(makeEnterResult({ state: 'new' }))
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof makeEnterResult>>((resolve) => {
            hotEnterDeferred.resolve = resolve;
          }),
      );
    const previewSlot = vi.fn(() => Promise.resolve(makePreviewResult()));
    const createCity = vi.fn((slotId: string, name: string) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        sessionId: 'sess-new-1',
        alreadyCreated: false,
        usedDefaultName: false,
        city: makeCity({ slotId, name }),
      }),
    );

    const flow = createStartFlow({
      client: createMockClient({ enter, previewSlot, createCity }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });

    await flow.start();
    expect(flow.store.get().screen).toBe('preview');

    // 在 A1 选位页发起热切收码（在途未返回）
    const hotPromise = flow.handleReceiveInviteCode('RaceInv_01');
    // 玩家在途期间直接点确定并建城进入 city
    flow.confirmSlot();
    flow.setInputText('先建好的城');
    await flow.submitName();
    expect(flow.store.get().screen).toBe('city');

    // 此前在 A1 发出的热切 enter 返回 state: 'new' + reserved -> 必须重读 latest.screen，绝不切回 A2
    hotEnterDeferred.resolve?.(
      makeEnterResult({
        state: 'new',
        inviteOutcome: {
          status: 'reserved',
          inviterPlayerId: 'p-inviter',
          inviterDisplayName: '松江城',
          inviterAvatarId: 2,
          targetSlotId: 'c_1_1_9',
          inviteCode: 'RaceInv_01',
        },
        invitedSlot,
      }),
    );
    await hotPromise;
    expect(flow.store.get().screen).toBe('city');
    flow.dispose();
  });

  it('preview/naming 热切均传 hotInviteOnly=true；naming 提交中拦截新热切并作废在途热切', async () => {
    const invitedSlotA = {
      ...makePreviewResult().current,
      slotId: 'c_1_1_6',
      regionName: '青川地区',
      countryName: '华夏联邦',
    };
    const invitedSlotB = {
      ...makePreviewResult().current,
      slotId: 'c_1_1_7',
      regionName: '青川地区',
      countryName: '华夏联邦',
    };
    const namingHotDeferred: {
      resolve?: (res: ReturnType<typeof makeEnterResult>) => void;
    } = {};
    const createCityDeferred: {
      resolve?: (res: CityCreateResult) => void;
    } = {};

    const enter = vi
      .fn()
      .mockResolvedValueOnce(makeEnterResult({ state: 'new' }))
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'new',
          inviteOutcome: {
            status: 'reserved',
            inviterPlayerId: 'p-inviter-a',
            inviterDisplayName: '甲城',
            inviterAvatarId: 2,
            targetSlotId: 'c_1_1_6',
            inviteCode: 'PrevHot_01',
          },
          invitedSlot: invitedSlotA,
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof makeEnterResult>>((resolve) => {
            namingHotDeferred.resolve = resolve;
          }),
      );
    const createCity = vi.fn(
      () =>
        new Promise<CityCreateResult>((resolve) => {
          createCityDeferred.resolve = resolve;
        }),
    );

    const flow = createStartFlow({
      client: createMockClient({ enter, createCity }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });

    await flow.start();
    expect(flow.store.get().screen).toBe('preview');

    // 1. preview 页面热切邀请必须携带 { hotInviteOnly: true }
    await flow.handleReceiveInviteCode('PrevHot_01');
    expect(enter).toHaveBeenNthCalledWith(2, expect.any(Number), 'PrevHot_01', {
      hotInviteOnly: true,
    });
    expect(flow.store.get()).toMatchObject({ screen: 'naming', slotId: 'c_1_1_6' });

    // 2. naming 页面热切邀请同样携带 { hotInviteOnly: true }（在途挂起）
    const inFlightNamingHot = flow.handleReceiveInviteCode('NameHot_02');
    expect(enter).toHaveBeenNthCalledWith(3, expect.any(Number), 'NameHot_02', {
      hotInviteOnly: true,
    });

    // 3. 开始提交建城：立刻进入 submitting=true 并递增 hotInviteGen 作废在途热切
    flow.setInputText('自建新城');
    const submitPromise = flow.submitName();
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      slotId: 'c_1_1_6',
      submitting: true,
    });

    // 4. naming.submitting 期间收到新热切邀请必须被直接拦截，不发请求、不覆写画面
    await flow.handleReceiveInviteCode('BlockSub_03');
    expect(enter).toHaveBeenCalledTimes(3);
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      slotId: 'c_1_1_6',
      submitting: true,
    });

    // 5. 之前在途的 NameHot_02 晚到返回 reserved，因已被作废绝不覆写 naming.submitting 画面
    namingHotDeferred.resolve?.(
      makeEnterResult({
        state: 'new',
        inviteOutcome: {
          status: 'reserved',
          inviterPlayerId: 'p-inviter-b',
          inviterDisplayName: '乙城',
          inviterAvatarId: 3,
          targetSlotId: 'c_1_1_7',
          inviteCode: 'NameHot_02',
        },
        invitedSlot: invitedSlotB,
      }),
    );
    await inFlightNamingHot;
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      slotId: 'c_1_1_6',
      submitting: true,
    });

    // 6. 建城完成后顺利进入 city，且不被旧热切污染
    createCityDeferred.resolve?.({
      serverTime: BASE_TIME,
      sessionId: 'sess-sub-1',
      alreadyCreated: false,
      usedDefaultName: false,
      city: makeCity({ slotId: 'c_1_1_6', name: '自建新城' }),
    });
    await submitPromise;
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      sessionId: 'sess-sub-1',
      inviteNotice: null,
    });
    flow.dispose();
  });

  it('离线或隐私页跳过的邀请码不被吞掉；A1 热切收到 slot_taken 刷新选位并保留 inviteCode；受邀 A2 遇 NOT_FOUND 退回 A1', async () => {
    const enter = vi
      .fn()
      // 1. 首次启动在隐私页拦截
      .mockResolvedValueOnce(makeEnterResult({ state: 'new', privacyVersion: 0 }))
      // 2. 同意隐私进入 A1 后，重发同一邀请码返回 slot_taken
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'new',
          inviteOutcome: {
            status: 'slot_taken',
            inviterPlayerId: 'p-inviter',
            inviterDisplayName: '松江城',
            inviterAvatarId: 4,
            inviteCode: 'RetryCode_01',
          },
        }),
      )
      // 3. 再次热切收到 reserved 直达无返回键 A2
      .mockResolvedValueOnce(
        makeEnterResult({
          state: 'new',
          inviteOutcome: {
            status: 'reserved',
            inviterPlayerId: 'p-inviter',
            inviterDisplayName: '松江城',
            inviterAvatarId: 4,
            targetSlotId: 'c_1_1_8',
            inviteCode: 'DeadlockInv_02',
          },
          invitedSlot: { ...makePreviewResult().current, slotId: 'c_1_1_8' },
        }),
      );
    const agreePrivacy = vi.fn(() =>
      Promise.resolve({ privacyVersion: 1, agreedAt: BASE_TIME, serverTime: BASE_TIME }),
    );
    const previewSlot = vi.fn(() => Promise.resolve(makePreviewResult()));
    const createCity = vi
      .fn()
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'NOT_FOUND',
          requestId: 'r-nf',
          message: 'NOT_FOUND',
        }),
      )
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        sessionId: 'sess-ok-1',
        alreadyCreated: false,
        usedDefaultName: false,
        city: makeCity({ slotId: 'c_1_1_1', name: '兜底新城' }),
      });

    const flow = createStartFlow({
      client: createMockClient({ enter, agreePrivacy, previewSlot, createCity }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });

    await flow.start();
    expect(flow.store.get().screen).toBe('privacy');

    // 在隐私页收到邀请码被跳过，绝不吞码
    await flow.handleReceiveInviteCode('RetryCode_01');
    expect(enter).toHaveBeenCalledTimes(1);

    // 同意隐私进入 A1 后，再次收到同一邀请码能正常处理 slot_taken 并刷新 A1 提示“原来的位置被占了”
    await flow.agree();
    expect(flow.store.get().screen).toBe('preview');
    await flow.handleReceiveInviteCode('RetryCode_01');
    expect(enter).toHaveBeenCalledTimes(2);
    expect(previewSlot).toHaveBeenCalledTimes(2);
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      previousSlotTaken: true,
    });

    // 热切收到 reserved 进入无返回键 A2，提交时遇 NOT_FOUND 必须自动退回 A1 防死锁
    await flow.handleReceiveInviteCode('DeadlockInv_02');
    expect(flow.store.get()).toMatchObject({
      screen: 'naming',
      slotId: 'c_1_1_8',
      canBackToPreview: false,
    });
    flow.setInputText('兜底新城');
    await flow.submitName();
    expect(flow.store.get()).toMatchObject({
      screen: 'preview',
      previousSlotTaken: true,
    });

    // 从退回的 A1 正常确认建城并透传邀请码
    flow.confirmSlot();
    flow.setInputText('兜底新城');
    await flow.submitName();
    expect(createCity).toHaveBeenLastCalledWith('c_1_1_1', '兜底新城', 'DeadlockInv_02');
    expect(flow.store.get().screen).toBe('city');
    flow.dispose();
  });

  it('四邻异步地形下载晚于本地好友乐观更新时，patchCityNeighbors 保留最新 friendStatus 与冷却天数', async () => {
    const neighborTerrainDeferred: { resolve?: (bytes: Uint8Array) => void } = {};
    const terrainBytes = makeEncodedTerrain();
    const enter = vi.fn(() =>
      Promise.resolve(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-nb-1',
          city: makeCity({ cityId: 'p1_1', name: '青川城', terrainCacheKey: 'k-self' }),
        }),
      ),
    );
    const getCityNeighbors = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        neighbors: [
          {
            edge: 'N' as const,
            slotId: 'c_1_1_2',
            slotX: 1,
            slotY: 0,
            status: 'occupied' as const,
            terrainFileId: 't-nb-n',
            terrainCacheKey: 'k-nb-n',
            terrainVersion: 1,
            city: {
              cityId: 'c-nb-n',
              playerId: 'p-nb-n',
              name: '北邻城',
              level: 3,
              avatarId: 2,
              protectedUntil: 0,
              trunkLines: [],
              friendStatus: 'none' as const,
            },
          },
        ],
      }),
    );
    const downloadTerrain = vi.fn((_fileId: string, cacheKey: string) => {
      if (cacheKey === 'k-self') return Promise.resolve(terrainBytes);
      return new Promise<Uint8Array>((resolve) => {
        neighborTerrainDeferred.resolve = resolve;
      });
    });

    const flow = createStartFlow({
      client: createMockClient({ enter, getCityNeighbors, downloadTerrain }),
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await flow.start();
    expect(flow.store.get().screen).toBe('city');

    const reqPromise = flow.requestNeighbors();
    await Promise.resolve();
    await Promise.resolve();

    // 邻居地形仍在下载途中，玩家本地发好友申请乐观更新为 cooldown(5)
    flow.updateNeighborFriendStatus('p-nb-n', 'cooldown', 5);
    const beforeTerrainDone = flow.store.get();
    expect(
      beforeTerrainDone.screen === 'city' ? beforeTerrainDone.neighbors[0]?.city : null,
    ).toMatchObject({
      friendStatus: 'cooldown',
      friendCooldownDaysLeft: 5,
    });

    // 异步地形下载完成后，不得覆盖已乐观更新的 friendStatus / friendCooldownDaysLeft
    neighborTerrainDeferred.resolve?.(terrainBytes);
    await reqPromise;
    const afterTerrainDone = flow.store.get();
    expect(afterTerrainDone.screen === 'city' ? afterTerrainDone.neighbors[0] : null).toMatchObject(
      {
        terrainStatus: 'ready',
        city: {
          cityId: 'c-nb-n',
          friendStatus: 'cooldown',
          friendCooldownDaysLeft: 5,
        },
      },
    );
    flow.dispose();
  });

  it('guideConnectDone 跨设备同步、待回写静默补发、tutorialEnabled 开关与第一座城首笔税上报集成', async () => {
    const storage = createMemoryStorage();
    const analyticsEvents: {
      eventName: string;
      data: Record<string, string | number | boolean>;
    }[] = [];

    // 预置玩家本地待回写标记（上次断网完成了首次“去接上”引导）
    storage.set('citylink:hint:first_connect_stub:p1', '1');
    storage.set('citylink:hint:pending_connect_guide_sync:p1', '1');

    const completeConnectGuide = vi.fn(() =>
      Promise.resolve({ serverTime: BASE_TIME, guideConnectDone: true as const }),
    );
    const enter = vi.fn(() =>
      Promise.resolve(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-1',
          city: makeCity(),
          playerCityCount: 1,
          guideConnectDone: false,
          tutorialEnabled: true,
        }),
      ),
    );
    const resumeSession = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 10_000,
        sessionId: 'sess-1',
        tutorialEnabled: false,
        guideConnectDone: true,
      }),
    );

    const flow = createStartFlow({
      client: createMockClient({ enter, resumeSession, completeConnectGuide }),
      storage,
      getAppEnvVersion: () => 'trial',
      reportAnalyticsEvent: (eventName, data) => {
        analyticsEvents.push({ eventName, data });
      },
      now: () => BASE_TIME + 120_000,
    });
    await flow.start();
    await Promise.resolve();
    await Promise.resolve();

    // 1) enter 下发 guideConnectDone=false 且本地有待回写标记 → 自动静默补发一次并清除待回写标记
    expect(completeConnectGuide).toHaveBeenCalledTimes(1);
    expect(storage.get('citylink:hint:pending_connect_guide_sync:p1')).toBeNull();

    // 2) 新手引导控制器已挂载且初始激活
    const onboarding = flow.getOnboardingController();
    expect(onboarding).not.toBeNull();
    expect(onboarding?.getViewModel().active).toBe(true);

    // 3) 在线整点收到首笔正税 → 上报 first_tax_received 且仅报一次
    const sync = flow.getSyncController();
    expect(sync).not.toBeNull();
    sync?.recordLocalTaxAccrual({
      moneyDelta: 450,
      taxByClass: { residential: 300, commercial: 0, industrial: 150, agricultural: 0 },
    });
    expect(analyticsEvents).toEqual([
      {
        eventName: 'first_tax_received',
        data: { duration_sec: 0, env_version: 'trial' },
      },
    ]);
    expect(flow.getCitySimSession()?.getState().firstTaxReported).toBe(true);

    // 再次收税不重报
    sync?.recordLocalTaxAccrual({
      moneyDelta: 600,
      taxByClass: { residential: 400, commercial: 0, industrial: 200, agricultural: 0 },
    });
    expect(analyticsEvents).toHaveLength(1);

    // 4) session.resume 下发 tutorialEnabled=false → 立即隐藏引导且不篡改 tutorialStep
    await flow.verifySession();
    expect(onboarding?.getViewModel().active).toBe(false);
    expect(flow.getCitySimSession()?.getState().tutorialStep).toBe(0);
    flow.dispose();
  });

  it('换设备登录收到服务端 guideConnectDone=true 时同步落本地标记且不重复触发首次接线头引导', async () => {
    const storage = createMemoryStorage();
    const enter = vi.fn(() =>
      Promise.resolve(
        makeEnterResult({
          state: 'active_city',
          sessionId: 'sess-1',
          city: makeCity(),
          playerCityCount: 1,
          guideConnectDone: true,
        }),
      ),
    );
    const completeConnectGuide = vi.fn(() =>
      Promise.resolve({ serverTime: BASE_TIME, guideConnectDone: true as const }),
    );
    const flow = createStartFlow({
      client: createMockClient({ enter, completeConnectGuide }),
      storage,
      now: () => BASE_TIME,
    });
    await flow.start();

    expect(storage.get('citylink:hint:first_connect_stub:p1')).toBe('1');
    expect(flow.getBorderController()?.shouldShowFirstConnectStubGuide()).toBe(false);
    expect(completeConnectGuide).not.toHaveBeenCalled();
    flow.dispose();
  });

  it('首城离线收益收下含正税触发 first_tax_received，第二座城（playerCityCount=2）不上报', async () => {
    const analyticsEvents: {
      eventName: string;
      data: Record<string, string | number | boolean>;
    }[] = [];
    const offlineClaim = {
      id: 'oc-first-tax',
      fromTime: BASE_TIME,
      toTime: BASE_TIME + 120_000,
      capHours: 12,
      taxByClass: { residential: 250, commercial: 0, industrial: 150, agricultural: 0 },
      maintenance: 50,
      tollsShown: 0,
      doubled: false,
      extended: false,
      extraHours: 0,
    };

    // 第一座城：离线收益收下含正税 → 上报 first_tax_received
    const flow1 = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'active_city',
              sessionId: 'sess-1',
              city: makeCity(),
              playerCityCount: 1,
              serverTime: BASE_TIME + 120_000,
              offlineClaim,
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      getAppEnvVersion: () => 'release',
      reportAnalyticsEvent: (eventName, data) => {
        analyticsEvents.push({ eventName, data });
      },
      now: () => BASE_TIME + 120_000,
    });
    await flow1.start();
    const offlineCtrl1 = flow1.getOfflineReturnController();
    expect(offlineCtrl1?.getSnapshot().visibleCard?.claimId).toBe('oc-first-tax');
    await offlineCtrl1?.collect();
    expect(analyticsEvents).toEqual([
      {
        eventName: 'first_tax_received',
        data: { duration_sec: 120, env_version: 'release' },
      },
    ]);
    flow1.dispose();

    // 第二座城（playerCityCount=2）：收下正税离线收益绝不上报
    const flow2 = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'active_city',
              sessionId: 'sess-1',
              city: makeCity(),
              playerCityCount: 2,
              serverTime: BASE_TIME + 120_000,
              offlineClaim: { ...offlineClaim, id: 'oc-second-city' },
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      getAppEnvVersion: () => 'release',
      reportAnalyticsEvent: (eventName, data) => {
        analyticsEvents.push({ eventName, data });
      },
      now: () => BASE_TIME + 120_000,
    });
    await flow2.start();
    await flow2.getOfflineReturnController()?.collect();
    expect(analyticsEvents).toHaveLength(1);
    flow2.dispose();
  });

  it('云端基线加载后补 reconcile（老城 Lv2+ 自动归 COMPLETED），且首城升 2 级异步站内信回来后准确恢复至领奖步骤', async () => {
    // 场景 A：#41 前 2 级以上老城云端基线存档（tutorialStep=0）晚于进城下载完成 → 自动收敛为 COMPLETED (8)
    const legacySim = createCitySimState({ level: 3, money: 5_000_000, simTime: 7_200 });
    legacySim.tutorialStep = 0;
    const legacyBytes = encodeCitySave(exportCitySave(legacySim)).bytes;

    let resolveCloudDownload: ((bytes: Uint8Array) => void) | undefined;
    const cloudStorage = {
      downloadCloudFile: vi.fn(
        () =>
          new Promise<Uint8Array>((resolve) => {
            resolveCloudDownload = resolve;
          }),
      ),
      uploadCloudFile: vi.fn(() => Promise.resolve('cloud-save-1')),
    };

    const flowA = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'active_city',
              sessionId: 'sess-legacy',
              city: makeCity({
                level: 3,
                saveFile: 'cloud-legacy-save',
                needsBaselineRebuild: true,
                mailVersion: 0,
              }),
              playerCityCount: 1,
            }),
          ),
        ),
      }),
      storage: createMemoryStorage(),
      cloudStorage,
      now: () => BASE_TIME,
    });
    await flowA.start();
    resolveCloudDownload?.(legacyBytes);
    await vi.waitFor(() => {
      expect(flowA.getCitySimSession()?.getState().tutorialStep).toBe(8);
    });
    expect(flowA.getOnboardingController()?.getViewModel().active).toBe(false);
    flowA.dispose();

    // 场景 B：首城升 2 级未领奖强退重进（tutorialStep=6, mailVersion=1），站内信异步返回前不误跳过
    const saveLv2Sim = createCitySimState({ level: 2, money: 3_500_000, simTime: 3_600 });
    saveLv2Sim.tutorialStep = 6;
    const saveLv2 = exportCitySave(saveLv2Sim);
    const binaryMapB = new Map<string, Uint8Array>();
    const binaryStorage: SaveBinaryStorage = {
      readLocalBytes: (k) => binaryMapB.get(k)?.slice() ?? null,
      writeLocalBytes: (k, bytes) => {
        binaryMapB.set(k, bytes.slice());
      },
      removeLocalBytes: (k) => {
        binaryMapB.delete(k);
      },
    };
    const storageB = createMemoryStorage();
    const saveMgrB = createSaveManager({
      cityId: 'p1_1',
      kvStorage: storageB,
      binaryStorage,
      now: () => BASE_TIME,
    });
    saveMgrB.saveLocal(saveLv2);

    let resolveMailList: ((res: Awaited<ReturnType<GameClient['listMails']>>) => void) | undefined;
    const listMails = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<GameClient['listMails']>>>((resolve) => {
          resolveMailList = resolve;
        }),
    );

    const flowB = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'active_city',
              sessionId: 'sess-lv2',
              city: makeCity({ level: 2, mailVersion: 1 }),
              playerCityCount: 1,
            }),
          ),
        ),
        listMails,
      }),
      storage: storageB,
      binaryStorage,
      now: () => BASE_TIME,
    });
    await flowB.start();

    // 站内信尚未返回：保持挂起（tutorialStep 仍为 6 而非误置 8，且不弹遮罩）
    expect(flowB.getCitySimSession()?.getState().tutorialStep).toBe(6);
    expect(flowB.getOnboardingController()?.getViewModel().active).toBe(false);

    // 站内信返回含未领 2 级升级奖励 → 自动推进至 CLAIM_LEVEL2_REWARD (7)
    resolveMailList?.({
      serverTime: BASE_TIME,
      mailVersion: 1,
      pendingCount: 1,
      unreadNoticeCount: 0,
      items: [
        {
          id: 'mail-lv2-reward',
          category: 'pending',
          kind: 'level_reward',
          payload: { level: 2, money: 500_000 },
          createdAt: BASE_TIME - 5_000,
          readAt: null,
          resolvedAt: null,
          expiresAt: null,
          rewardClaimed: false,
        },
      ],
    });
    await vi.waitFor(() => {
      expect(flowB.getCitySimSession()?.getState().tutorialStep).toBe(7);
    });
    expect(flowB.getOnboardingController()?.getViewModel().active).toBe(true);
    expect(flowB.getOnboardingController()?.getViewModel().spotlightTarget).toBe('mail_button');
    flowB.dispose();
  });

  it('第 2 座城 city.create 幂等重试（alreadyCreated=true, playerCityCount=2）收正税绝不上报 first_tax_received', async () => {
    const analyticsEvents: {
      eventName: string;
      data: Record<string, string | number | boolean>;
    }[] = [];
    const flow = createStartFlow({
      client: createMockClient({
        enter: vi.fn(() =>
          Promise.resolve(
            makeEnterResult({
              state: 'new',
              privacyVersion: REQUIRED_PRIVACY_VERSION,
              playerCityCount: 1,
            }),
          ),
        ),
        createCity: vi.fn(() =>
          Promise.resolve({
            serverTime: BASE_TIME,
            sessionId: 'sess-city-2',
            alreadyCreated: true,
            usedDefaultName: false,
            playerCityCount: 2,
            city: makeCity({ cityId: 'p1_2', createdAt: BASE_TIME - 60_000 }),
          }),
        ),
      }),
      storage: createMemoryStorage(),
      getAppEnvVersion: () => 'release',
      reportAnalyticsEvent: (eventName, data) => {
        analyticsEvents.push({ eventName, data });
      },
      now: () => BASE_TIME,
    });

    await flow.start();
    flow.confirmSlot();
    flow.setInputText('第二座城');
    await flow.submitName();

    const sync = flow.getSyncController();
    expect(sync).not.toBeNull();
    sync?.recordLocalTaxAccrual({
      moneyDelta: 600,
      taxByClass: { residential: 400, commercial: 0, industrial: 200, agricultural: 0 },
    });
    expect(analyticsEvents).toEqual([]);
    expect(flow.getCitySimSession()?.getState().firstTaxReported).toBe(false);
    flow.dispose();
  });
});
