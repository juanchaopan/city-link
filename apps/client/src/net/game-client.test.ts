import {
  type ActiveCityBootstrap,
  type EnterResult,
  PROTOCOL_VERSION,
  type RegionMiniMap,
  type SlotPreviewResult,
} from '@city-link/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGameClient, GameClientError, REQUEST_TIMEOUT_MS } from './game-client';

function makeCityBootstrap(): ActiveCityBootstrap {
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
        amount: 3_500_000,
        gameDate: 0,
        createdAt: 1_700_000_000_000,
      },
    ],
    protectedUntil: 1_700_259_200_000,
    createdAt: 1_700_000_000_000,
    clockOrigin: 1_700_000_000_000,
    syncSeq: 0,
    terrainFileId: 'cloud://terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c1_v1_c_1_1_1',
    terrainVersion: 1,
    slotX: 0,
    slotY: 0,
  };
}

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

function makeSlotPreviewResult(): SlotPreviewResult {
  return {
    serverTime: 1_700_000_000_000,
    previousSlotTaken: false,
    previousCityName: null,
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
      terrainScore: 82,
      terrainFileId: 'cloud://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
      heldUntil: 1_700_001_800_000,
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
        heldUntil: 1_700_001_800_000,
      },
    ],
    regionMini: makeRegionMini(),
  };
}

function makeEnterResult(): EnterResult {
  return {
    playerId: 'player-1',
    serverTime: 1_700_000_000_000,
    configVersion: 1,
    requiredPrivacyVersion: 1,
    privacyVersion: 0,
    avatarId: 3,
    nickname: null,
    newPlayerPaused: false,
    state: 'new',
  };
}

describe('游戏接口客户端（协议 v4）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('默认超时为 10 秒', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(10_000);
  });

  it('覆盖全部 7 个协议动作并自动携带协议版本与配置版本', async () => {
    const enterData = makeEnterResult();
    const previewData = makeSlotPreviewResult();
    const cityData = makeCityBootstrap();

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { serverTime: 7 }, requestId: 'r1' })
      .mockResolvedValueOnce({ ok: true, data: enterData, requestId: 'r2' })
      .mockResolvedValueOnce({
        ok: true,
        data: { privacyVersion: 1, agreedAt: 100, serverTime: 100 },
        requestId: 'r3',
      })
      .mockResolvedValueOnce({ ok: true, data: previewData, requestId: 'r4' })
      .mockResolvedValueOnce({ ok: true, data: previewData, requestId: 'r5' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          serverTime: 200,
          sessionId: 'sess-1',
          alreadyCreated: false,
          usedDefaultName: false,
          city: cityData,
        },
        requestId: 'r6',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { serverTime: 300, sessionId: 'sess-2', city: cityData },
        requestId: 'r7',
      });

    const client = createGameClient({ callGame });

    await expect(client.ping()).resolves.toEqual({ serverTime: 7 });
    await expect(client.enter(1)).resolves.toEqual(enterData);
    await expect(client.agreePrivacy(1)).resolves.toEqual({
      privacyVersion: 1,
      agreedAt: 100,
      serverTime: 100,
    });
    await expect(client.previewSlot()).resolves.toEqual(previewData);
    await expect(client.selectSlot('c_1_1_1')).resolves.toEqual(previewData);
    await expect(client.createCity('c_1_1_1', '临江城')).resolves.toMatchObject({
      sessionId: 'sess-1',
      alreadyCreated: false,
      usedDefaultName: false,
    });
    await expect(
      client.resumeSession({ cityId: 'p1_1', sessionId: 'sess-1', forceTakeover: true }),
    ).resolves.toMatchObject({
      serverTime: 300,
      sessionId: 'sess-2',
    });

    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'ping',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'enter',
      protocolVersion: PROTOCOL_VERSION,
      configVersion: 1,
    });
    expect(callGame).toHaveBeenNthCalledWith(3, {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: 1,
    });
    expect(callGame).toHaveBeenNthCalledWith(4, {
      action: 'slot.preview',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(callGame).toHaveBeenNthCalledWith(5, {
      action: 'slot.select',
      protocolVersion: PROTOCOL_VERSION,
      slotId: 'c_1_1_1',
    });
    expect(callGame).toHaveBeenNthCalledWith(6, {
      action: 'city.create',
      protocolVersion: PROTOCOL_VERSION,
      slotId: 'c_1_1_1',
      name: '临江城',
    });
    expect(callGame).toHaveBeenNthCalledWith(7, {
      action: 'session.resume',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      sessionId: 'sess-1',
      forceTakeover: true,
    });
  });

  it('超过超时时间返回可重试的 timeout 错误', async () => {
    vi.useFakeTimers();
    const neverResolving = vi.fn(() => new Promise<unknown>(() => undefined));
    const client = createGameClient({ callGame: neverResolving, timeoutMs: REQUEST_TIMEOUT_MS });

    const pending = client.ping();
    const assertion = expect(pending).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'timeout',
      retryable: true,
    });

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await assertion;
  });

  it('把底层网络异常包装为可重试的 network 错误', async () => {
    const client = createGameClient({
      callGame: () => Promise.reject(new Error('ERR_NETWORK_CHANGED')),
    });

    await expect(client.enter()).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'network',
      retryable: true,
    });
  });

  it('正确解析业务错误码并区分可重试与不可重试', async () => {
    const cases = [
      { code: 'SESSION_EXPIRED', retryable: false },
      { code: 'SLOT_TAKEN', retryable: false },
      { code: 'NAME_REJECTED', retryable: false },
      { code: 'WORLD_PREPARING', retryable: true },
      { code: 'CLIENT_OUTDATED', retryable: false },
      { code: 'INTERNAL', retryable: true },
    ] as const;

    for (const item of cases) {
      const client = createGameClient({
        callGame: () => Promise.resolve({ ok: false, code: item.code, requestId: 'req-x' }),
      });

      await expect(client.enter()).rejects.toMatchObject({
        constructor: GameClientError,
        kind: 'server',
        code: item.code,
        requestId: 'req-x',
        retryable: item.retryable,
      });
    }
  });

  it('拒绝非法响应包与缺少必填字段的响应体', async () => {
    const badEnvelope = createGameClient({ callGame: () => Promise.resolve({ broken: true }) });
    await expect(badEnvelope.ping()).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'protocol',
      retryable: false,
    });

    const badPayload = createGameClient({
      callGame: () =>
        Promise.resolve({ ok: true, data: { playerId: '', serverTime: 1 }, requestId: 'bad' }),
    });
    await expect(badPayload.enter()).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'protocol',
      requestId: 'bad',
      retryable: false,
    });
  });

  it('支持地形下载并在超时或失败时抛出结构化错误', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const downloader = vi.fn(() => Promise.resolve(bytes));
    const client = createGameClient({
      callGame: () => Promise.resolve({ ok: true, data: { serverTime: 1 }, requestId: 'p' }),
      downloadTerrain: downloader,
    });

    await expect(client.downloadTerrain('memory://t.bin.gz', 'k1')).resolves.toBe(bytes);
    expect(downloader).toHaveBeenCalledWith('memory://t.bin.gz', 'k1');

    const noDownloader = createGameClient({
      callGame: () => Promise.resolve({ ok: true, data: { serverTime: 1 }, requestId: 'p' }),
    });
    await expect(noDownloader.downloadTerrain('f', 'k')).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'network',
      retryable: true,
    });
  });

  it('evictTerrainCache 透传到平台层缓存清理并在未配置时安全忽略', () => {
    const evictTerrainCache = vi.fn();
    const client = createGameClient({
      callGame: () => Promise.resolve({ ok: true, data: { serverTime: 1 }, requestId: 'p' }),
      evictTerrainCache,
    });
    client.evictTerrainCache('c1_v1_c_1_1_1');
    expect(evictTerrainCache).toHaveBeenCalledWith('c1_v1_c_1_1_1');

    const plainClient = createGameClient({
      callGame: () => Promise.resolve({ ok: true, data: { serverTime: 1 }, requestId: 'p' }),
    });
    expect(() => {
      plainClient.evictTerrainCache('k');
    }).not.toThrow();
  });

  it('支持 city.sync、credit.list（协议 v5）及提取 MAINTENANCE 的 maintenanceUntil', async () => {
    expect(PROTOCOL_VERSION).toBe(5);
    const syncResult = {
      serverTime: 1_700_000_120_000,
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
    };
    const creditResult = {
      serverTime: 1_700_000_120_000,
      credits: [
        {
          id: 'opening:p1_1',
          seq: 1,
          source: 'opening' as const,
          sourceId: 'p1_1',
          amount: 3_500_000,
          gameDate: 0,
          createdAt: 1_700_000_000_000,
        },
      ],
      latestSeq: 1,
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: syncResult, requestId: 'sync-1' })
      .mockResolvedValueOnce({ ok: true, data: creditResult, requestId: 'cred-1' })
      .mockResolvedValueOnce({
        ok: false,
        code: 'MAINTENANCE',
        requestId: 'maint-1',
        maintenanceUntil: '15:30',
      });

    const client = createGameClient({ callGame });
    const syncRes = await client.syncCity({
      cityId: 'p1_1',
      batchId: 'b-1',
      partIndex: 1,
      partCount: 1,
      sessionId: 'sess-1',
      syncSeq: 0,
      configVersion: 1,
      clientSentAt: 1_700_000_120_000,
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: 0,
      changes: {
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
      },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    });
    expect(syncRes).toEqual(syncResult);
    expect(callGame).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: 'city.sync',
        protocolVersion: PROTOCOL_VERSION,
        batchId: 'b-1',
      }),
    );

    const creditsRes = await client.listCredits({ cityId: 'p1_1', afterSeq: 0 });
    expect(creditsRes).toEqual(creditResult);
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'credit.list',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      afterSeq: 0,
    });

    await expect(client.enter()).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'server',
      code: 'MAINTENANCE',
      requestId: 'maint-1',
      maintenanceUntil: '15:30',
      retryable: true,
    });
  });

  it('支持 city.neighbors 正常查询并拒绝非法邻居响应结构', async () => {
    const validResult = {
      serverTime: 1_700_000_200_000,
      neighbors: [
        {
          edge: 'N' as const,
          slotId: 'c_1_1_2',
          slotX: 1,
          slotY: 0,
          terrainFileId: 'cloud://terrain/c1/v1/c_1_1_2.bin.gz',
          terrainCacheKey: 'c1_v1_c_1_1_2',
          terrainVersion: 1,
          status: 'occupied' as const,
          city: {
            cityId: 'p2_1',
            name: '北岭城',
            level: 2,
            avatarId: 4,
            protectedUntil: 1_700_259_200_000,
            trunkLines: [
              {
                kind: 'highway' as const,
                points: [
                  { x: 120, y: 255 },
                  { x: 120, y: 200 },
                ],
              },
            ],
          },
        },
        {
          edge: 'E' as const,
          slotId: 'c_1_1_7',
          slotX: 2,
          slotY: 1,
          terrainFileId: 'cloud://terrain/c1/v1/c_1_1_7.bin.gz',
          terrainCacheKey: 'c1_v1_c_1_1_7',
          terrainVersion: 1,
          status: 'empty' as const,
        },
      ],
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: validResult, requestId: 'nb-1' })
      // occupied 却缺少 city 摘要
      .mockResolvedValueOnce({
        ok: true,
        data: {
          serverTime: 1_700_000_200_000,
          neighbors: [
            {
              edge: 'N',
              slotId: 'c_1_1_2',
              slotX: 1,
              slotY: 0,
              terrainFileId: 'cloud://terrain/c1/v1/c_1_1_2.bin.gz',
              terrainCacheKey: 'c1_v1_c_1_1_2',
              terrainVersion: 1,
              status: 'occupied',
            },
          ],
        },
        requestId: 'nb-bad-1',
      })
      // 非法方向 edge
      .mockResolvedValueOnce({
        ok: true,
        data: {
          serverTime: 1_700_000_200_000,
          neighbors: [
            {
              edge: 'NE',
              slotId: 'c_1_1_2',
              slotX: 1,
              slotY: 0,
              terrainFileId: 'cloud://terrain/c1/v1/c_1_1_2.bin.gz',
              terrainCacheKey: 'c1_v1_c_1_1_2',
              terrainVersion: 1,
              status: 'empty',
            },
          ],
        },
        requestId: 'nb-bad-2',
      });

    const client = createGameClient({ callGame });
    await expect(client.getCityNeighbors('p1_1')).resolves.toEqual(validResult);
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'city.neighbors',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
    });

    await expect(client.getCityNeighbors('p1_1')).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'protocol',
      requestId: 'nb-bad-1',
      retryable: false,
    });
    await expect(client.getCityNeighbors('p1_1')).rejects.toMatchObject({
      constructor: GameClientError,
      kind: 'protocol',
      requestId: 'nb-bad-2',
      retryable: false,
    });
  });
});
