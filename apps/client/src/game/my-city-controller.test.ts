import {
  type ActiveCityBootstrap,
  buildViolatedCityDisplayName,
  type CityListResult,
  type EnterResult,
  type HistoryCitySummary,
  type OfflineClaimSummary,
  type RegionMiniMap,
  type SlotPreviewResult,
} from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  buildVisitSnapshotFromSave,
  createCitySimState,
  encodeVisitSnapshot,
  exportCitySave,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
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
import { describe, expect, it, vi } from 'vitest';
import { type GameClient, GameClientError } from '../net/game-client';
import { buildSyncQueueStorageKey } from '../net/sync-queue';
import {
  CITY_RENAME_FREE_INTERVAL_MS,
  computeCityRenameFeeInfo,
  resolveForcedRenameTarget,
} from './my-city-controller';
import { buildOfflineCollectedStorageKey } from './offline-return-controller';
import type { RewardedVideoAdPlayOutcome, RewardedVideoAdPort } from './rewarded-ad-controller';
import {
  buildLocalSaveMetaKey,
  buildLocalSaveSlotKey,
  type SaveBinaryStorage,
  type SaveCloudStorage,
} from './save-manager';
import {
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

function createMemoryBinaryStorage(): SaveBinaryStorage {
  const data = new Map<string, Uint8Array>();
  return {
    readLocalBytes: (key) => data.get(key)?.slice() ?? null,
    writeLocalBytes: (key, bytes) => {
      data.set(key, bytes.slice());
    },
    removeLocalBytes: (key) => {
      data.delete(key);
    },
  };
}

function createMemoryCloudStorage(): SaveCloudStorage & {
  readonly files: Map<string, Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    uploadCloudFile: vi.fn((cloudPath: string, bytes: Uint8Array) => {
      files.set(cloudPath, bytes.slice());
      return Promise.resolve(cloudPath);
    }),
    downloadCloudFile: vi.fn((fileIdOrPath: string) => {
      const hit = files.get(fileIdOrPath);
      if (!hit) return Promise.reject(new Error(`missing cloud file: ${fileIdOrPath}`));
      return Promise.resolve(hit.slice());
    }),
  };
}

function makeEncodedTerrain(seed = 88): Uint8Array {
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
      mineralArea: 100,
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

const SAMPLE_TERRAIN_BYTES = makeEncodedTerrain(88);

function makeRegionMini(): RegionMiniMap {
  return {
    regionId: 'c_1_1',
    regionName: '青川地区',
    countryName: '华夏联邦',
    climate: 'temperate',
    currentX: 0,
    currentY: 0,
    cells: Array.from({ length: 16 }, (_, idx) => ({
      slotId: `c_1_1_${String(idx + 1)}`,
      x: idx % 4,
      y: Math.floor(idx / 4),
      status: idx === 0 ? 'current' : 'empty',
      coastal: idx % 4 === 0,
      gateway: idx === 3,
      hasRiver: idx < 4,
      riverEdges: idx < 4 ? ['E', 'W'] : [],
    })),
  };
}

function makePreviewResult(): SlotPreviewResult {
  return {
    serverTime: BASE_TIME,
    previousSlotTaken: false,
    previousCityName: '临江城',
    current: {
      offerId: 'offer-1',
      slotId: 'c_1_1_1',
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
      terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
      heldUntil: BASE_TIME + 1_800_000,
      legacyStubs: [],
    },
    recentOffers: [],
    regionMini: makeRegionMini(),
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
    nameChangedAt: null,
    level: 2,
    xp: 20,
    money: 3_500_000,
    creditsApplied: 1,
    pendingCredits: [],
    protectedUntil: BASE_TIME + 3 * DAY_MS,
    createdAt: BASE_TIME,
    clockOrigin: BASE_TIME,
    syncSeq: 2,
    terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c1_v1_c_1_1_1',
    terrainVersion: 1,
    slotX: 0,
    slotY: 0,
    population: 420,
    ...overrides,
  };
}

function makeEnterResult(overrides: Partial<EnterResult> = {}): EnterResult {
  return {
    playerId: 'player-1',
    serverTime: BASE_TIME,
    configVersion: 1,
    requiredPrivacyVersion: 1,
    privacyVersion: 1,
    avatarId: 3,
    nickname: '老规划师',
    playerNameStatus: 'approved',
    newPlayerPaused: false,
    state: 'active_city',
    sessionId: 'sess-1',
    city: makeCity(),
    ...overrides,
  };
}

function makeAdRuntime(freeGrantEnabled = true) {
  return {
    adMode: 'fallback' as const,
    freeGrantEnabled,
    freeGrantRemaining: { video_money: 5, reroll_slot: 3 },
    freeGrantLimits: { video_money: 5, reroll_slot: 3 },
    disabledPurposes: [],
  };
}

function createMockClient(overrides: Partial<GameClient> = {}): GameClient {
  let nextSeq = 3;
  return {
    ping: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME })),
    enter: vi.fn(() => Promise.resolve(makeEnterResult())),
    agreePrivacy: vi.fn(() =>
      Promise.resolve({ privacyVersion: 1, agreedAt: BASE_TIME, serverTime: BASE_TIME }),
    ),
    previewSlot: vi.fn(() => Promise.resolve(makePreviewResult())),
    selectSlot: vi.fn(() => Promise.resolve(makePreviewResult())),
    createCity: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        sessionId: 'sess-new',
        alreadyCreated: false,
        usedDefaultName: false,
        city: makeCity({ cityId: 'p1_2' }),
      }),
    ),
    getCityNeighbors: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME, neighbors: [] })),
    resumeSession: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME, sessionId: 'sess-1' })),
    syncCity: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        syncSeq: nextSeq++,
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
    listCredits: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME, credits: [], latestSeq: 1 })),
    levelUp: vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        level: 3,
        xp: 0,
        xpTotal: 0,
        rewardGranted: false,
        rewardMoney: 0,
        rewardMailId: null,
        mailVersion: 0,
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
    markMailsRead: vi.fn(() =>
      Promise.resolve({ serverTime: BASE_TIME, updatedIds: [], mailVersion: 0 }),
    ),
    claimMailReward: vi.fn(() => Promise.reject(new Error('unused'))),
    listBorderPorts: vi.fn(() =>
      Promise.resolve({ serverTime: BASE_TIME, portsVersion: 0, pairs: [], runningPort: null }),
    ),
    checkBorderEdge: vi.fn<GameClient['checkBorderEdge']>(({ edge, kind }) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        edge,
        kind,
        pairId: null,
        allowed: true,
        allowedCellRanges: [],
      }),
    ),
    subscribeNotify: vi.fn<GameClient['subscribeNotify']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        quotas: { borderDeadline: 0, bankruptDeadline: 0 },
      }),
    ),
    collectOfflineClaim: vi.fn<GameClient['collectOfflineClaim']>(() =>
      Promise.resolve({ serverTime: BASE_TIME, collected: true as const }),
    ),
    adBegin: vi.fn<GameClient['adBegin']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        adGrantId: 'adg-1',
        purpose: input.purpose,
        targetId: input.targetId ?? 'p1_1',
        adMode: 'fallback' as const,
        freeGrantRemaining: { video_money: 5 },
      }),
    ),
    adComplete: vi.fn<GameClient['adComplete']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        status: 'executed' as const,
        adGrantId: 'adg-1',
        purpose: 'end_city' as const,
        targetId: 'p1_1',
        cityEndEnqueued: true,
        adRuntime: makeAdRuntime(),
      }),
    ),
    adFreeClaim: vi.fn<GameClient['adFreeClaim']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        freeGrantId: 'fg-1',
        purpose: input.purpose,
        targetId: input.targetId ?? 'p1_1',
        cityEndEnqueued: input.purpose === 'end_city',
        adRuntime: makeAdRuntime(false),
      }),
    ),
    adStatus: vi.fn<GameClient['adStatus']>(() => Promise.reject(new Error('unused'))),
    listCities: vi.fn<GameClient['listCities']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        activeCity: null,
        historyCities: [],
      }),
    ),
    renameCity: vi.fn<GameClient['renameCity']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId: input.cityId,
        name: input.name,
        nameStatus: 'approved' as const,
        nameChangedAt: BASE_TIME,
        feeCharged: 0,
        money: 3_500_000,
      }),
    ),
    deleteHistoryCity: vi.fn<GameClient['deleteHistoryCity']>((cityId) =>
      Promise.resolve({ serverTime: BASE_TIME, cityId, deleted: true as const }),
    ),
    registerVisitSnapshot: vi.fn<GameClient['registerVisitSnapshot']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId: input.cityId,
        visitFile: input.visitFile,
        updated: true,
      }),
    ),
    updateProfile: vi.fn<GameClient['updateProfile']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        nickname: input.nickname ?? '老规划师',
        nameStatus: 'approved' as const,
        avatarId: input.avatarId ?? 3,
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
    downloadTerrain: vi.fn(() => Promise.resolve(SAMPLE_TERRAIN_BYTES)),
    evictTerrainCache: vi.fn(),
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('我的城市、城市结束、改名、S2 队列与账号控制', () => {
  it('computeCityRenameFeeInfo 严格遵守首次免费、违规免费与 30 天边界', () => {
    // 首次改名免费
    expect(
      computeCityRenameFeeInfo({
        nameStatus: 'approved',
        nameChangedAt: null,
        serverNowMs: BASE_TIME,
      }),
    ).toEqual({ isFree: true, fee: 0, daysUntilFree: 0 });

    // 违规态即使刚改过名也免费
    expect(
      computeCityRenameFeeInfo({
        nameStatus: 'violated',
        nameChangedAt: BASE_TIME - 1_000,
        serverNowMs: BASE_TIME,
      }),
    ).toEqual({ isFree: true, fee: 0, daysUntilFree: 0 });

    // 29 天 23 小时：收费 500,000 分，还剩 1 天免费
    expect(
      computeCityRenameFeeInfo({
        nameStatus: 'approved',
        nameChangedAt: BASE_TIME - (CITY_RENAME_FREE_INTERVAL_MS - 3_600_000),
        serverNowMs: BASE_TIME,
      }),
    ).toEqual({
      isFree: false,
      fee: BALANCE_CONFIG_V1.money.renameCityFee,
      daysUntilFree: 1,
    });

    // 刚改完名（0 毫秒）：收费 500,000 分，还剩 30 天
    expect(
      computeCityRenameFeeInfo({
        nameStatus: 'approved',
        nameChangedAt: BASE_TIME,
        serverNowMs: BASE_TIME,
      }),
    ).toEqual({
      isFree: false,
      fee: BALANCE_CONFIG_V1.money.renameCityFee,
      daysUntilFree: 30,
    });

    // 精确满 30 天：免费
    expect(
      computeCityRenameFeeInfo({
        nameStatus: 'approved',
        nameChangedAt: BASE_TIME - CITY_RENAME_FREE_INTERVAL_MS,
        serverNowMs: BASE_TIME,
      }),
    ).toEqual({ isFree: true, fee: 0, daysUntilFree: 0 });

    expect(
      resolveForcedRenameTarget({
        cityNameStatus: 'violated',
        playerNameStatus: 'violated',
        blockedByHigherPriority: true,
      }),
    ).toBeNull();
  });

  it('30 天内付费改名先冲刷同步、直接扣本地余额且绝不计入 expenseReported', async () => {
    const callOrder: string[] = [];
    const syncPayloads: { expenseReported: number; moneyDelta: number }[] = [];
    const fee = BALANCE_CONFIG_V1.money.renameCityFee;
    const recentChangedAt = BASE_TIME - 5 * DAY_MS;

    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            city: makeCity({ nameChangedAt: recentChangedAt, money: 3_500_000 }),
          }),
        ),
      ),
      syncCity: vi.fn<GameClient['syncCity']>((input) => {
        callOrder.push('sync');
        syncPayloads.push({
          expenseReported: input.expenseReported,
          moneyDelta: input.moneyDelta,
        });
        return Promise.resolve({
          serverTime: BASE_TIME,
          syncSeq: input.syncSeq + 1,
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
        });
      }),
      renameCity: vi.fn<GameClient['renameCity']>((input) => {
        callOrder.push('rename');
        return Promise.resolve({
          serverTime: BASE_TIME,
          cityId: input.cityId,
          name: input.name,
          nameStatus: 'approved' as const,
          nameChangedAt: BASE_TIME,
          feeCharged: fee,
          money: 3_500_000 - fee,
        });
      }),
    });

    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await flow.start();
    const myCity = flow.getMyCityController();
    expect(myCity.getCityRenameFeeInfo()).toEqual({
      isFree: false,
      fee,
      daysUntilFree: 25,
    });

    // 记录一笔本地待发同步，验证改名前会先冲刷
    callOrder.length = 0;
    syncPayloads.length = 0;
    flow.getSyncController()?.recordLocalTaxAccrual({
      moneyDelta: 10_000,
      taxByClass: { residential: 10_000, commercial: 0, industrial: 0, agricultural: 0 },
    });

    await myCity.renameCity('望海新城');
    expect(callOrder).toEqual(['sync', 'rename']);

    const state = flow.store.get();
    expect(state.screen).toBe('city');
    if (state.screen === 'city') {
      expect(state.city.name).toBe('望海新城');
      expect(state.displayCityName).toBe('望海新城');
      expect(state.money).toBe(3_500_000 + 10_000 - fee);
      expect(state.nameChangedAt).toBe(BASE_TIME);
    }
    expect(flow.getCitySimSession()?.getState().money).toBe(3_500_000 + 10_000 - fee);

    // 紧接着再发起一次同步，付费改名绝不能出现在 expenseReported 或 moneyDelta 中
    syncPayloads.length = 0;
    await flow.getSyncController()?.syncNow();
    expect(syncPayloads).toEqual([{ expenseReported: 0, moneyDelta: 0 }]);

    flow.dispose();
  });

  it('S2 强制改名严格排队在 B2 之后，且城市名优先于昵称；违规态展示动物默认名且改名不占冷却', async () => {
    const offlineClaim: OfflineClaimSummary = {
      id: 'claim-1',
      fromTime: BASE_TIME - 7_200_000,
      toTime: BASE_TIME,
      capHours: 2,
      extraHours: 0,
      taxByClass: {
        residential: 60_000,
        commercial: 40_000,
        industrial: 20_000,
        agricultural: 0,
      },
      maintenance: 20_000,
      tollsShown: 0,
      doubled: false,
      extended: false,
    };
    const prevChangedAt = BASE_TIME - 10 * DAY_MS;
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            avatarId: 3, // 柴犬
            nickname: '违规昵称',
            playerNameStatus: 'violated',
            offlineClaim,
            city: makeCity({
              name: '违规城名',
              nameStatus: 'violated',
              nameChangedAt: prevChangedAt,
            }),
          }),
        ),
      ),
      renameCity: vi.fn<GameClient['renameCity']>((input) =>
        Promise.resolve({
          serverTime: BASE_TIME,
          cityId: input.cityId,
          name: input.name,
          nameStatus: 'approved' as const,
          nameChangedAt: prevChangedAt, // 违规强制改名不覆盖 nameChangedAt
          feeCharged: 0,
          money: 3_500_000,
        }),
      ),
      updateProfile: vi.fn<GameClient['updateProfile']>((input) =>
        Promise.resolve({
          serverTime: BASE_TIME,
          nickname: input.nickname ?? '晴川市长',
          nameStatus: 'approved' as const,
          avatarId: input.avatarId ?? 3,
        }),
      ),
    });

    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await flow.start();

    // B2 离线收益卡排队展示期间，S2 必须等待（forcedRenameTarget 为 null），且顶栏展示“柴犬的城市”
    const duringB2 = flow.store.get();
    expect(duringB2.screen).toBe('city');
    if (duringB2.screen === 'city') {
      expect(duringB2.displayCityName).toBe(buildViolatedCityDisplayName(3));
      expect(duringB2.displayCityName).toBe('柴犬的城市');
      expect(duringB2.forcedRenameTarget).toBeNull();
    }

    // 收下 B2 后立即弹出城市名 S2
    await flow.getOfflineReturnController()?.collect();
    const afterB2 = flow.store.get();
    expect(afterB2.screen).toBe('city');
    if (afterB2.screen === 'city') {
      expect(afterB2.forcedRenameTarget).toBe('city');
    }

    // 违规改城市名免费且不改 nameChangedAt；改好后队列自动推进到昵称 S2
    const myCity = flow.getMyCityController();
    expect(myCity.getCityRenameFeeInfo()).toEqual({ isFree: true, fee: 0, daysUntilFree: 0 });
    await myCity.renameCity('青川港');

    const afterCityRename = flow.store.get();
    expect(afterCityRename.screen).toBe('city');
    if (afterCityRename.screen === 'city') {
      expect(afterCityRename.displayCityName).toBe('青川港');
      expect(afterCityRename.nameStatus).toBe('approved');
      expect(afterCityRename.nameChangedAt).toBe(prevChangedAt);
      expect(afterCityRename.forcedRenameTarget).toBe('nickname');
    }

    // 改好昵称后 S2 清空
    await myCity.updateProfile({ nickname: '青川规划师' });
    const afterNickRename = flow.store.get();
    expect(afterNickRename.screen).toBe('city');
    if (afterNickRename.screen === 'city') {
      expect(afterNickRename.playerNickname).toBe('青川规划师');
      expect(afterNickRename.playerNameStatus).toBe('approved');
      expect(afterNickRename.forcedRenameTarget).toBeNull();
    }

    flow.dispose();
  });

  it('游玩中 sync 返回 CITY_ENDED 立即清缓存、补传参观快照、拉取权威原因并切 K1', async () => {
    const storage = createMemoryStorage();
    const binaryStorage = createMemoryBinaryStorage();
    const cloudStorage = createMemoryCloudStorage();
    const endedAt = BASE_TIME + 5_000;

    let syncCount = 0;
    const registerVisitSnapshot = vi.fn<GameClient['registerVisitSnapshot']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId: input.cityId,
        visitFile: input.visitFile,
        updated: true,
      }),
    );
    const client = createMockClient({
      registerVisitSnapshot,
      syncCity: vi.fn<GameClient['syncCity']>((input) => {
        syncCount += 1;
        if (syncCount === 1) {
          return Promise.resolve({
            serverTime: BASE_TIME,
            syncSeq: input.syncSeq + 1,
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
          });
        }
        return Promise.reject(
          new GameClientError({
            kind: 'server',
            code: 'CITY_ENDED',
            requestId: 'ce-sync',
            message: 'CITY_ENDED',
          }),
        );
      }),
      listCities: vi.fn(() =>
        Promise.resolve<CityListResult>({
          serverTime: endedAt,
          activeCity: null,
          historyCities: [
            {
              cityId: 'p1_1',
              name: '临江城',
              nameStatus: 'approved',
              nameChangedAt: null,
              level: 2,
              population: 420,
              regionName: '青川地区',
              climate: 'temperate',
              visitFile: 'visit/p1_1/3.bin.gz',
              terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
              terrainCacheKey: 'c1_v1_c_1_1_1',
              terrainVersion: 1,
              endedAt,
              endReason: 'border_deadline',
            },
          ],
        }),
      ),
    });

    const flow = createStartFlow({
      client,
      storage,
      binaryStorage,
      cloudStorage,
      now: () => BASE_TIME,
    });
    await flow.start();
    // 预先种入本地存档以便验证清理
    storage.set(buildSyncQueueStorageKey('p1_1'), '[{"batchId":"b1"}]');
    storage.set(buildOfflineCollectedStorageKey('p1_1'), '{"pendingReportIds":[]}');
    binaryStorage.writeLocalBytes(buildLocalSaveSlotKey('p1_1', 'a'), new Uint8Array([1, 2]));

    await flow.getSyncController()?.syncNow();
    await flushMicrotasks();

    const state = flow.store.get();
    expect(state.screen).toBe('city_ended');
    if (state.screen === 'city_ended') {
      expect(state.endedCity.endReason).toBe('border_deadline');
      expect(state.endedCity.endedAt).toBe(endedAt);
      expect(state.visitSnapshot).not.toBeNull();
      expect(state.terrain).not.toBeNull();
    }
    expect(registerVisitSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ cityId: 'p1_1', visitFile: 'visit/p1_1/3.bin.gz' }),
    );
    expect(storage.get(LOCAL_CITY_STORAGE_KEY)).toBeNull();
    expect(storage.get(buildSyncQueueStorageKey('p1_1'))).toBeNull();
    expect(storage.get(buildOfflineCollectedStorageKey('p1_1'))).toBeNull();
    expect(binaryStorage.readLocalBytes(buildLocalSaveSlotKey('p1_1', 'a'))).toBeNull();

    flow.dispose();
  });

  it('播放激励视频期间收到 CITY_ENDED 延后切 K1 且作废视频奖励，视频关闭后立刻进 K1', async () => {
    let resolveAd!: (outcome: RewardedVideoAdPlayOutcome) => void;
    const adPort: RewardedVideoAdPort = {
      isRewardedVideoAdConfigured: () => true,
      showRewardedVideoAd: vi.fn(
        () =>
          new Promise<RewardedVideoAdPlayOutcome>((resolve) => {
            resolveAd = resolve;
          }),
      ),
    };
    const adComplete = vi.fn();
    const syncCity = vi
      .fn()
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        syncSeq: 3,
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
      })
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'CITY_ENDED',
          requestId: 'ce-during-ad',
          message: 'CITY_ENDED',
        }),
      );
    const registerVisitSpy = vi.fn<GameClient['registerVisitSnapshot']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId: input.cityId,
        visitFile: input.visitFile,
        updated: true,
      }),
    );
    const client = createMockClient({
      syncCity,
      adComplete,
      registerVisitSnapshot: registerVisitSpy,
      listCities: vi.fn(() =>
        Promise.resolve<CityListResult>({
          serverTime: BASE_TIME + 1_000,
          activeCity: null,
          historyCities: [
            {
              cityId: 'p1_1',
              name: '临江城',
              nameStatus: 'approved',
              nameChangedAt: null,
              level: 2,
              population: 420,
              regionName: '青川地区',
              climate: 'temperate',
              terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
              terrainCacheKey: 'c1_v1_c_1_1_1',
              terrainVersion: 1,
              endedAt: BASE_TIME + 1_000,
              endReason: 'bankrupt',
            },
          ],
        }),
      ),
    });
    const cloudStorage = createMemoryCloudStorage();
    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      cloudStorage,
      adPort,
      now: () => BASE_TIME,
    });
    await flow.start();

    // 启动激励视频并停留在播放中
    const adPromise = flow.getRewardedAdController().trigger({
      purpose: 'video_money',
      cityId: 'p1_1',
      targetId: 'p1_1',
      isOnline: true,
      cityLevel: 2,
    });
    await flushMicrotasks();
    expect(flow.getRewardedAdController().isPlayingVideo()).toBe(true);

    // 播放中后台同步收到 CITY_ENDED：绝不打断视频，画面仍停留在 city
    await flow.getSyncController()?.syncNow();
    await flushMicrotasks();
    expect(flow.store.get().screen).toBe('city');

    // 视频播完关闭：奖励作废（不调用 adComplete），立刻切入 K1 并带入权威 bankrupt 原因
    resolveAd({ status: 'completed' });
    const adOutcome = await adPromise;
    await flushMicrotasks();

    expect(adOutcome).toEqual({ status: 'city_ended', purpose: 'video_money' });
    expect(adComplete).not.toHaveBeenCalled();
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      endedCity: { cityId: 'p1_1', endReason: 'bankrupt' },
    });
    expect(registerVisitSpy).toHaveBeenCalledTimes(1);

    flow.dispose();
  });

  it('K2 endCurrentCity 同时支持激励视频确认与广告不可用直接结束，结束后 K1 可直接开新城', async () => {
    // 场景 1：广告可用，看视频后结束 → K1 → 开新城
    const cloudStorage = createMemoryCloudStorage();
    const adPort: RewardedVideoAdPort = {
      isRewardedVideoAdConfigured: () => true,
      showRewardedVideoAd: vi.fn(() => Promise.resolve({ status: 'completed' as const })),
    };
    const adBeginSpy = vi.fn<GameClient['adBegin']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        adGrantId: 'adg-1',
        purpose: input.purpose,
        targetId: input.targetId ?? 'p1_1',
        adMode: 'fallback' as const,
        freeGrantRemaining: { video_money: 5 },
      }),
    );
    const adCompleteSpy = vi.fn<GameClient['adComplete']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        status: 'executed' as const,
        adGrantId: 'adg-1',
        purpose: 'end_city' as const,
        targetId: 'p1_1',
        cityEndEnqueued: true,
        adRuntime: makeAdRuntime(),
      }),
    );
    const registerVisitSpy = vi.fn<GameClient['registerVisitSnapshot']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId: input.cityId,
        visitFile: input.visitFile,
        updated: true,
      }),
    );
    const client = createMockClient({
      adBegin: adBeginSpy,
      adComplete: adCompleteSpy,
      registerVisitSnapshot: registerVisitSpy,
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      cloudStorage,
      adPort,
      now: () => BASE_TIME,
    });
    await flow.start();

    const endRes = await flow.getMyCityController().endCurrentCity();
    expect(endRes.status).toBe('ended');
    if (endRes.status === 'ended') {
      expect(endRes.endedCity.endReason).toBe('player_ended');
      expect(endRes.endedCity.regionName).toBe('青川地区');
      expect(endRes.endedCity.visitFile).toBe('visit/p1_1/3.bin.gz');
    }
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      endedCity: { cityId: 'p1_1', endReason: 'player_ended' },
    });
    expect(adBeginSpy).toHaveBeenCalledWith({
      purpose: 'end_city',
      cityId: 'p1_1',
      targetId: 'p1_1',
    });
    expect(adCompleteSpy).toHaveBeenCalledWith('adg-1');
    expect(registerVisitSpy).toHaveBeenCalledTimes(1);

    // K1 点“开新城”进入选位预览
    await flow.startNewCity();
    expect(flow.store.get().screen).toBe('preview');
    flow.dispose();

    // 场景 2：广告不可用且 freeGrantEnabled=false，仍允许通过 adFreeClaim 免费结束
    const adFreeClaimSpy = vi.fn<GameClient['adFreeClaim']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        freeGrantId: 'fg-1',
        purpose: input.purpose,
        targetId: input.targetId ?? 'p1_1',
        cityEndEnqueued: input.purpose === 'end_city',
        adRuntime: makeAdRuntime(false),
      }),
    );
    const freeClient = createMockClient({
      adFreeClaim: adFreeClaimSpy,
      enter: vi.fn(() => Promise.resolve(makeEnterResult({ adRuntime: makeAdRuntime(false) }))),
    });
    const freeFlow = createStartFlow({
      client: freeClient,
      storage: createMemoryStorage(),
      cloudStorage: createMemoryCloudStorage(),
      adPort: {
        isRewardedVideoAdConfigured: () => false,
        showRewardedVideoAd: vi.fn(() =>
          Promise.resolve({ status: 'unavailable' as const, reason: 'no_unit_id' as const }),
        ),
      },
      now: () => BASE_TIME,
    });
    await freeFlow.start();
    const freeEnd = await freeFlow.getMyCityController().endCurrentCity();
    expect(freeEnd.status).toBe('ended');
    expect(adFreeClaimSpy).toHaveBeenCalledWith({
      purpose: 'end_city',
      cityId: 'p1_1',
      targetId: 'p1_1',
    });
    expect(freeFlow.store.get().screen).toBe('city_ended');
    freeFlow.dispose();
  });

  it('J1 列表/删除历史城市与 I3b 只读参观快照加载（含缺失快照降级仅地形）', async () => {
    const cloudStorage = createMemoryCloudStorage();
    const state = createCitySimState({ level: 4, money: 500_000 });
    state.saveSeq = 9;
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(5, 5, SIM_MAP_SIZE), tileIndexOf(6, 5, SIM_MAP_SIZE)],
    });
    const snapBytes = encodeVisitSnapshot(
      buildVisitSnapshotFromSave(exportCitySave(state), {
        level: 4,
        climate: 'temperate',
      }),
    );
    cloudStorage.files.set('visit/p1_old/9.bin.gz', snapBytes);

    const historyWithVisit: HistoryCitySummary = {
      cityId: 'p1_old',
      name: '古临江',
      nameStatus: 'approved',
      nameChangedAt: null,
      level: 4,
      population: 3200,
      regionName: '青川地区',
      climate: 'temperate',
      visitFile: 'visit/p1_old/9.bin.gz',
      terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
      endedAt: BASE_TIME - DAY_MS,
      endReason: 'inactive',
    };
    const historyWithoutVisit: HistoryCitySummary = {
      ...historyWithVisit,
      cityId: 'p1_legacy',
      name: '早期城',
      visitFile: undefined,
    };

    const deleteHistorySpy = vi.fn<GameClient['deleteHistoryCity']>((cityId) =>
      Promise.resolve({ serverTime: BASE_TIME, cityId, deleted: true as const }),
    );
    const client = createMockClient({
      deleteHistoryCity: deleteHistorySpy,
      listCities: vi.fn(() =>
        Promise.resolve<CityListResult>({
          serverTime: BASE_TIME,
          activeCity: null,
          historyCities: [historyWithVisit, historyWithoutVisit],
        }),
      ),
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      cloudStorage,
      now: () => BASE_TIME,
    });
    await flow.start();
    const myCity = flow.getMyCityController();

    const list = await myCity.listMyCities();
    expect(list.historyCities).toHaveLength(2);

    const fullVisit = await myCity.loadHistoryVisit(historyWithVisit);
    expect(fullVisit.visitSnapshot?.level).toBe(4);
    expect(fullVisit.visitSnapshot?.roads).toHaveLength(1);
    expect(fullVisit.terrain?.header.seed).toBe(88);

    const fallbackVisit = await myCity.loadHistoryVisit(historyWithoutVisit);
    expect(fallbackVisit.visitSnapshot).toBeNull();
    expect(fallbackVisit.terrain?.header.seed).toBe(88);

    const delRes = await myCity.deleteHistoryCity('p1_old');
    expect(delRes).toEqual({ serverTime: BASE_TIME, cityId: 'p1_old', deleted: true });
    expect(deleteHistorySpy).toHaveBeenCalledWith('p1_old');

    flow.dispose();
  });

  it('J3 修改头像同步刷新违规展示名，注销账号清空全部本地缓存并作为全新玩家重进 L2', async () => {
    const storage = createMemoryStorage({
      [PRIVACY_VERSION_STORAGE_KEY]: '1',
      [buildSyncQueueStorageKey('p1_1')]: '[]',
      [buildOfflineCollectedStorageKey('p1_1')]: '{"pendingReportIds":[]}',
      [buildLocalSaveMetaKey('p1_1')]: '{"activeSlot":"a"}',
    });
    const binaryStorage = createMemoryBinaryStorage();
    binaryStorage.writeLocalBytes(buildLocalSaveSlotKey('p1_1', 'a'), new Uint8Array([9, 9]));

    const enter = vi
      .fn()
      .mockResolvedValueOnce(
        makeEnterResult({
          avatarId: 1, // 考拉
          city: makeCity({ nameStatus: 'violated' }),
        }),
      )
      .mockResolvedValueOnce(
        makeEnterResult({
          playerId: 'brand-new-player',
          privacyVersion: 0,
          requiredPrivacyVersion: 1,
          state: 'new',
          sessionId: undefined,
          city: undefined,
          nickname: null,
          playerNameStatus: 'default',
          avatarId: 2,
        }),
      );

    const deleteAccountSpy = vi.fn<GameClient['deleteAccount']>(() =>
      Promise.resolve({ serverTime: BASE_TIME, deleted: true as const }),
    );
    const client = createMockClient({
      enter,
      deleteAccount: deleteAccountSpy,
      updateProfile: vi.fn(() =>
        Promise.resolve({
          serverTime: BASE_TIME,
          nickname: '熊猫规划师',
          nameStatus: 'approved' as const,
          avatarId: 5, // 熊猫
        }),
      ),
    });

    const flow = createStartFlow({
      client,
      storage,
      binaryStorage,
      now: () => BASE_TIME,
    });
    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      avatarId: 1,
      displayCityName: '考拉的城市',
    });

    await flow.getMyCityController().updateProfile({ nickname: '熊猫规划师', avatarId: 5 });
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      avatarId: 5,
      playerNickname: '熊猫规划师',
      displayCityName: '熊猫的城市',
    });

    await flow.getMyCityController().deleteAccount();
    expect(deleteAccountSpy).toHaveBeenCalledTimes(1);
    expect(enter).toHaveBeenCalledTimes(2);
    expect(storage.get(LOCAL_CITY_STORAGE_KEY)).toBeNull();
    expect(storage.get(PRIVACY_VERSION_STORAGE_KEY)).toBeNull();
    expect(storage.get(buildSyncQueueStorageKey('p1_1'))).toBeNull();
    expect(storage.get(buildOfflineCollectedStorageKey('p1_1'))).toBeNull();
    expect(storage.get(buildLocalSaveMetaKey('p1_1'))).toBeNull();
    expect(binaryStorage.readLocalBytes(buildLocalSaveSlotKey('p1_1', 'a'))).toBeNull();
    expect(flow.store.get()).toMatchObject({ screen: 'privacy', requiredVersion: 1 });

    flow.dispose();
  });

  it('退后台与游戏日推进时静默自动上传参观快照，且同步带回违规标记立即触发 S2', async () => {
    const cloudStorage = createMemoryCloudStorage();
    let syncCall = 0;
    const registerVisitSpy = vi.fn<GameClient['registerVisitSnapshot']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        cityId: input.cityId,
        visitFile: input.visitFile,
        updated: true,
      }),
    );
    const client = createMockClient({
      registerVisitSnapshot: registerVisitSpy,
      syncCity: vi.fn<GameClient['syncCity']>((input) => {
        syncCall += 1;
        return Promise.resolve({
          serverTime: BASE_TIME,
          syncSeq: input.syncSeq + 1,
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
          ...(syncCall === 1 ? { cityNameStatus: 'violated' as const } : {}),
        });
      }),
    });

    const flow = createStartFlow({
      client,
      storage: createMemoryStorage(),
      cloudStorage,
      now: () => BASE_TIME,
      monotonicNow: () => 1_000,
    });
    await flow.start();

    // 游戏日推进 1 天（1440 游戏秒）触发自动上传参观快照
    const session = flow.getCitySimSession();
    expect(session).not.toBeNull();
    if (session) {
      session.getState().simTime += 1_440;
    }
    flow.tick(BASE_TIME + 1_000);
    await flushMicrotasks();
    expect(registerVisitSpy).toHaveBeenCalledTimes(1);

    // 退后台（标记存档脏）再次触发强制上传
    flow.getSyncController()?.saveManager.markDirty();
    flow.handleHide();
    await flushMicrotasks();
    expect(registerVisitSpy).toHaveBeenCalledTimes(2);

    // 同步返回 cityNameStatus: 'violated' 立即触发 S2 城市改名卡
    await flow.getSyncController()?.syncNow();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      nameStatus: 'violated',
      displayCityName: '柴犬的城市',
      forcedRenameTarget: 'city',
    });

    flow.dispose();
  });

  it('离线缓存进入同一城市后重连在线（resumeSameCityOnline）立即刷新档案与违规 S2', async () => {
    const cachedCity = makeCity({
      cityId: 'p1_reconn',
      name: '旧违规城名',
      nameStatus: 'approved',
    });
    const storage = createMemoryStorage({
      [PRIVACY_VERSION_STORAGE_KEY]: '1',
      [LOCAL_CITY_STORAGE_KEY]: JSON.stringify({
        playerId: 'player-1',
        city: cachedCity,
        money: cachedCity.money,
        savedAt: BASE_TIME - 60_000,
      }),
    });

    let enterCalls = 0;
    const client = createMockClient({
      enter: vi.fn(() => {
        enterCalls += 1;
        if (enterCalls === 1) {
          return Promise.reject(new GameClientError({ kind: 'network', message: 'offline' }));
        }
        return Promise.resolve(
          makeEnterResult({
            avatarId: 6, // 河马
            nickname: '重连市长',
            playerNameStatus: 'approved',
            city: makeCity({
              cityId: 'p1_reconn',
              name: '旧违规城名',
              nameStatus: 'violated',
            }),
          }),
        );
      }),
    });

    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });
    await flow.start();
    expect(flow.store.get()).toMatchObject({ screen: 'city', offline: true });

    await flow.handleNetworkOnline();
    expect(flow.store.get()).toMatchObject({
      screen: 'city',
      offline: false,
      avatarId: 6,
      playerNickname: '重连市长',
      playerNameStatus: 'approved',
      nameStatus: 'violated',
      displayCityName: buildViolatedCityDisplayName(6),
      forcedRenameTarget: 'city',
    });

    flow.dispose();
  });

  it('K1 结束态携带实时玩家档案，且在 K1 上修改昵称/头像实时回写 CityEndedScreenState', async () => {
    const client = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            state: 'city_ended',
            avatarId: 7,
            nickname: '旧城主',
            playerNameStatus: 'approved',
            city: undefined,
            sessionId: undefined,
            endedCity: {
              cityId: 'p1_ended',
              name: '旧港城',
              endReason: 'player_ended',
              endedAt: BASE_TIME,
              level: 5,
              population: 9_200,
            },
          }),
        ),
      ),
      updateProfile: vi.fn<GameClient['updateProfile']>((input) =>
        Promise.resolve({
          serverTime: BASE_TIME,
          nickname: input.nickname ?? '旧城主',
          nameStatus: 'approved' as const,
          avatarId: input.avatarId ?? 7,
        }),
      ),
    });

    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });
    await flow.start();
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      isOnline: true,
      playerNickname: '旧城主',
      playerNameStatus: 'approved',
      avatarId: 7,
    });

    await flow.getMyCityController().updateProfile({ nickname: '新城主', avatarId: 9 });
    expect(flow.store.get()).toMatchObject({
      screen: 'city_ended',
      playerNickname: '新城主',
      avatarId: 9,
    });

    flow.dispose();
  });

  it('并发 updateProfile 乱序返回时只应用最后一次调用的结果，避免旧响应覆盖新头像', async () => {
    let resolveFirst!: (v: {
      serverTime: number;
      nickname: string | null;
      nameStatus: 'approved';
      avatarId: number;
    }) => void;
    let resolveSecond!: (v: {
      serverTime: number;
      nickname: string | null;
      nameStatus: 'approved';
      avatarId: number;
    }) => void;
    let callIdx = 0;

    const client = createMockClient({
      updateProfile: vi.fn<GameClient['updateProfile']>(
        () =>
          new Promise((resolve) => {
            callIdx += 1;
            if (callIdx === 1) resolveFirst = resolve;
            else resolveSecond = resolve;
          }),
      ),
    });

    const flow = createStartFlow({ client, storage: createMemoryStorage(), now: () => BASE_TIME });
    await flow.start();

    const p1 = flow.getMyCityController().updateProfile({ avatarId: 2 });
    const p2 = flow.getMyCityController().updateProfile({ avatarId: 5 });

    // 第二次请求先返回
    resolveSecond({
      serverTime: BASE_TIME,
      nickname: '老规划师',
      nameStatus: 'approved',
      avatarId: 5,
    });
    await p2;
    expect(flow.store.get()).toMatchObject({ screen: 'city', avatarId: 5 });

    // 第一次慢请求后返回，绝不能把 avatarId 回退成 2
    resolveFirst({
      serverTime: BASE_TIME,
      nickname: '老规划师',
      nameStatus: 'approved',
      avatarId: 2,
    });
    await p1;
    expect(flow.store.get()).toMatchObject({ screen: 'city', avatarId: 5 });

    flow.dispose();
  });

  it('违规城市在兜底结束摘要与主动结束摘要中都会用动物默认名遮盖原城名', async () => {
    // 1. 游玩中 CITY_ENDED 且 listCities 拉取失败：buildFallbackEndedSummary 必须遮盖违规名
    const clientFallback = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            avatarId: 3, // 柴犬
            city: makeCity({ name: '脏话城名', nameStatus: 'violated' }),
          }),
        ),
      ),
      syncCity: vi.fn(() =>
        Promise.reject(
          new GameClientError({
            kind: 'server',
            code: 'CITY_ENDED',
            requestId: 'ce-violated',
            message: 'CITY_ENDED',
          }),
        ),
      ),
      listCities: vi.fn(() => Promise.reject(new Error('offline'))),
    });

    const flowFallback = createStartFlow({
      client: clientFallback,
      storage: createMemoryStorage(),
      now: () => BASE_TIME,
    });
    await flowFallback.start();
    await flowFallback.getSyncController()?.syncNow();
    await flushMicrotasks();

    const fallbackState = flowFallback.store.get();
    expect(fallbackState.screen).toBe('city_ended');
    if (fallbackState.screen === 'city_ended') {
      expect(fallbackState.endedCity.name).toBe(buildViolatedCityDisplayName(3));
      expect(fallbackState.endedCity.name).not.toBe('脏话城名');
    }
    flowFallback.dispose();

    // 2. 玩家主动结束违规城市：buildEndedCitySummaryFromContext 必须遮盖违规名
    const adPort: RewardedVideoAdPort = {
      isRewardedVideoAdConfigured: () => false,
      showRewardedVideoAd: vi.fn(),
    };
    const clientManualEnd = createMockClient({
      enter: vi.fn(() =>
        Promise.resolve(
          makeEnterResult({
            avatarId: 4, // 小狐狸
            adRuntime: makeAdRuntime(true),
            city: makeCity({ name: '脏话城名', nameStatus: 'violated' }),
          }),
        ),
      ),
    });
    const flowManual = createStartFlow({
      client: clientManualEnd,
      storage: createMemoryStorage(),
      adPort,
      now: () => BASE_TIME,
    });
    await flowManual.start();

    const endRes = await flowManual.getMyCityController().endCurrentCity();
    expect(endRes.status).toBe('ended');
    if (endRes.status === 'ended') {
      expect(endRes.endedCity.name).toBe(buildViolatedCityDisplayName(4));
      expect(endRes.endedCity.name).not.toBe('脏话城名');
    }
    flowManual.dispose();
  });
});
