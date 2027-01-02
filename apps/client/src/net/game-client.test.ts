import {
  type ActiveCityBootstrap,
  type EnterResult,
  PROTOCOL_VERSION,
  type RegionMiniMap,
  type SlotPreviewResult,
} from '@city-link/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGameClient,
  formatUserFacingError,
  GameClientError,
  REQUEST_TIMEOUT_MS,
} from './game-client';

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

describe('游戏接口客户端', () => {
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

  it('支持 city.sync、credit.list 及提取 MAINTENANCE 的 maintenanceUntil', async () => {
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

  it('levelUp 校验请求与响应（有奖/无奖、服务端拒绝、非法 schema 拒绝）', async () => {
    const grantedRes = {
      serverTime: 1_700_000_500_000,
      level: 2,
      xp: 120,
      xpTotal: 120,
      rewardGranted: true,
      rewardMoney: 500_000,
      rewardMailId: 'level_reward_p1_2',
      mailVersion: 1,
    };
    const noRewardRes = {
      serverTime: 1_700_000_600_000,
      level: 3,
      xp: 350,
      xpTotal: 350,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: 1,
    };
    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: grantedRes, requestId: 'lv-1' })
      .mockResolvedValueOnce({ ok: true, data: noRewardRes, requestId: 'lv-2' })
      .mockResolvedValueOnce({ ok: false, code: 'BAD_REQUEST', requestId: 'lv-err' })
      // rewardGranted=false 却带非零 rewardMoney，违反 schema refine
      .mockResolvedValueOnce({
        ok: true,
        data: { ...noRewardRes, rewardMoney: 100 },
        requestId: 'lv-bad',
      });

    const client = createGameClient({ callGame });
    await expect(client.levelUp({ cityId: 'p1_1', sessionId: 'sess-1' })).resolves.toEqual(
      grantedRes,
    );
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'level.up',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      sessionId: 'sess-1',
    });
    await expect(client.levelUp({ cityId: 'p1_2', sessionId: 'sess-2' })).resolves.toEqual(
      noRewardRes,
    );
    await expect(client.levelUp({ cityId: 'p1_1', sessionId: 'sess-1' })).rejects.toMatchObject({
      kind: 'server',
      code: 'BAD_REQUEST',
      requestId: 'lv-err',
      retryable: false,
    });
    await expect(client.levelUp({ cityId: 'p1_1', sessionId: 'sess-1' })).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'lv-bad',
      retryable: false,
    });
  });

  it('listMails / markMailsRead / claimMailReward 校验协议与错误处理', async () => {
    const rewardMail = {
      id: 'level_reward_p1_2',
      category: 'pending' as const,
      kind: 'level_reward' as const,
      payload: { level: 2, money: 500_000 },
      createdAt: 1_700_000_500_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const listRes = {
      serverTime: 1_700_000_510_000,
      items: [rewardMail],
      pendingCount: 1,
      unreadNoticeCount: 0,
      mailVersion: 2,
    };
    const markReadRes = {
      serverTime: 1_700_000_520_000,
      updatedIds: ['notice-1'],
      mailVersion: 3,
    };
    const claimRes = {
      serverTime: 1_700_000_530_000,
      alreadyClaimed: false,
      credit: {
        id: 'level_reward:level_reward_p1_2',
        seq: 2,
        source: 'level_reward' as const,
        sourceId: 'level_reward_p1_2',
        amount: 500_000,
        gameDate: 1,
        createdAt: 1_700_000_530_000,
      },
      mail: {
        ...rewardMail,
        readAt: 1_700_000_530_000,
        resolvedAt: 1_700_000_530_000,
        expiresAt: 1_700_000_530_000 + 30 * 86_400_000,
        rewardClaimed: true,
      },
      mailVersion: 4,
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: listRes, requestId: 'ml-1' })
      .mockResolvedValueOnce({ ok: true, data: markReadRes, requestId: 'mr-1' })
      .mockResolvedValueOnce({ ok: true, data: claimRes, requestId: 'mc-1' })
      .mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND', requestId: 'mc-404' })
      // category='pending' 却返回 kind='announcement'，违反 mailItemSchema refine
      .mockResolvedValueOnce({
        ok: true,
        data: {
          ...listRes,
          items: [{ ...rewardMail, kind: 'announcement' }],
        },
        requestId: 'ml-bad',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { serverTime: 1_700_000_540_000, mailVersion: 4 },
        requestId: 'mr-bad',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { ...claimRes, credit: { ...claimRes.credit, seq: 0 } },
        requestId: 'mc-bad',
      });

    const client = createGameClient({ callGame });
    await expect(client.listMails({ category: 'pending', limit: 20 })).resolves.toEqual(listRes);
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'mail.list',
      protocolVersion: PROTOCOL_VERSION,
      category: 'pending',
      limit: 20,
    });

    await expect(client.markMailsRead({ mailIds: ['notice-1'] })).resolves.toEqual(markReadRes);
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'mail.markRead',
      protocolVersion: PROTOCOL_VERSION,
      mailIds: ['notice-1'],
    });

    await expect(client.claimMailReward({ mailId: 'level_reward_p1_2' })).resolves.toEqual(
      claimRes,
    );
    expect(callGame).toHaveBeenNthCalledWith(3, {
      action: 'mail.claimReward',
      protocolVersion: PROTOCOL_VERSION,
      mailId: 'level_reward_p1_2',
    });

    await expect(client.claimMailReward({ mailId: 'missing' })).rejects.toMatchObject({
      kind: 'server',
      code: 'NOT_FOUND',
      requestId: 'mc-404',
    });
    await expect(client.listMails()).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'ml-bad',
    });
    await expect(client.markMailsRead({ mailIds: ['notice-1'] })).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'mr-bad',
    });
    await expect(client.claimMailReward({ mailId: 'level_reward_p1_2' })).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'mc-bad',
    });
  });

  it('enter / city.create / session.resume / city.sync 完整透传协议 v9 经济、破产与站内信字段', async () => {
    const v9Bootstrap = {
      ...makeCityBootstrap(),
      level: 3,
      xp: 310,
      xpTotal: 320,
      taxByClass: {
        residential: 'low' as const,
        commercial: 'normal' as const,
        industrial: 'high' as const,
        agricultural: 'normal' as const,
      },
      bankruptSince: 1_700_000_000_000,
      bankruptDeadline: 1_700_043_200_000,
      bankruptOnlineLeftSec: 1_440,
      mailVersion: 5,
    };
    const syncRes = {
      serverTime: 1_700_000_120_000,
      syncSeq: 2,
      adjustDelta: 0,
      adjustPending: 0,
      cityInbox: {
        creditSeq: 1,
        portsVersion: 0,
        mailVersion: 6,
        adjustFlag: false,
        tollPending: 0,
      },
      newCredits: [],
      adResults: [],
      freeGrantRemaining: {},
      gameDate: 2,
      immediateOpResults: [],
      syncIntervalSec: 120,
      level: 3,
      xp: 315,
      xpTotal: 325,
      taxByClass: v9Bootstrap.taxByClass,
      bankruptSince: 1_700_000_000_000,
      bankruptDeadline: 1_700_043_200_000,
      bankruptOnlineLeftSec: 1_320,
    };
    const callGame = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: { ...makeEnterResult(), state: 'active_city', sessionId: 's-1', city: v9Bootstrap },
        requestId: 'ent-v9',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          serverTime: 1_700_000_050_000,
          sessionId: 's-2',
          alreadyCreated: false,
          usedDefaultName: false,
          city: v9Bootstrap,
        },
        requestId: 'cre-v9',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          serverTime: 1_700_000_080_000,
          sessionId: 's-3',
          city: v9Bootstrap,
        },
        requestId: 'res-v9',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: syncRes,
        requestId: 'syn-v9',
      });

    const client = createGameClient({ callGame });
    const entered = await client.enter();
    expect(entered.city).toMatchObject({
      xpTotal: 320,
      taxByClass: v9Bootstrap.taxByClass,
      bankruptSince: 1_700_000_000_000,
      bankruptDeadline: 1_700_043_200_000,
      bankruptOnlineLeftSec: 1_440,
      mailVersion: 5,
    });

    const created = await client.createCity('c_1_1_1', '青川市');
    expect(created.city.mailVersion).toBe(5);
    expect(created.city.taxByClass).toEqual(v9Bootstrap.taxByClass);

    const resumed = await client.resumeSession({ cityId: 'p1_1', forceTakeover: true });
    expect(resumed.city?.bankruptOnlineLeftSec).toBe(1_440);

    const synced = await client.syncCity({
      cityId: 'p1_1',
      batchId: 'b-v9',
      partIndex: 1,
      partCount: 1,
      sessionId: 's-3',
      syncSeq: 1,
      configVersion: 1,
      clientSentAt: 1_700_000_100_000,
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 0,
      xpDelta: 5,
      creditsApplied: 1,
      taxByClass: v9Bootstrap.taxByClass,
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
        opLogDigest: '0'.repeat(64),
      },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    });
    expect(callGame).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        action: 'city.sync',
        taxByClass: v9Bootstrap.taxByClass,
      }),
    );
    expect(synced).toMatchObject({
      level: 3,
      xp: 315,
      xpTotal: 325,
      taxByClass: v9Bootstrap.taxByClass,
      bankruptOnlineLeftSec: 1_320,
    });
    expect(synced.cityInbox.mailVersion).toBe(6);
  });

  it('formatUserFacingError 将服务端与网络错误映射为简体中文且不裸露错误码或 requestId', () => {
    const maint = new GameClientError({
      kind: 'server',
      code: 'MAINTENANCE',
      requestId: 'req-m1',
      message: 'MAINTENANCE (req-m1)',
    });
    expect(formatUserFacingError(maint)).toBe('服务器维护中，请稍后再试');
    expect(formatUserFacingError(maint)).not.toContain('req-m1');

    const maintUntil = new GameClientError({
      kind: 'server',
      code: 'MAINTENANCE',
      maintenanceUntil: '18:30',
      requestId: 'req-m2',
      message: 'MAINTENANCE (req-m2)',
    });
    expect(formatUserFacingError(maintUntil)).toContain('18:30');
    expect(formatUserFacingError(maintUntil)).not.toContain('MAINTENANCE');

    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'SESSION_EXPIRED',
          requestId: 'req-s1',
          message: 'SESSION_EXPIRED (req-s1)',
        }),
      ),
    ).toBe('已在另一台设备上打开');
    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'CITY_ENDED',
          requestId: 'req-c1',
          message: 'CITY_ENDED (req-c1)',
        }),
      ),
    ).toBe('城市已结束');
    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'RATE_LIMITED',
          requestId: 'req-r1',
          message: 'RATE_LIMITED (req-r1)',
        }),
      ),
    ).toBe('操作太频繁，请稍后再试');
    expect(
      formatUserFacingError(new GameClientError({ kind: 'timeout', message: 'timeout' })),
    ).toBe('网络连接不稳定，请稍后重试');
    expect(
      formatUserFacingError(new GameClientError({ kind: 'network', message: 'net err' })),
    ).toBe('网络连接不稳定，请稍后重试');
    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'BAD_REQUEST',
          requestId: 'req-b1',
          message: 'BAD_REQUEST (req-b1)',
        }),
        '自定义兜底提示',
      ),
    ).toBe('自定义兜底提示');
  });

  it('listBorderPorts / checkBorderEdge / subscribeNotify 与协议 v10 扩展字段校验完整透传', async () => {
    const borderListRes = {
      serverTime: 1_700_000_800_000,
      portsVersion: 4,
      runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway' as const, side: 'a' as const },
      pairs: [
        {
          pairId: 'c_1_1_1_c_1_1_2',
          edge: 'E' as const,
          ourSide: 'a' as const,
          neighborSlotId: 'c_1_1_2',
          neighborCityId: 'p2_1',
          neighborName: '东海港',
          neighborAvatarId: 5,
          neighborProtectedUntil: 1_700_259_200_000,
          gatewayId: 'gw_1',
          neighborRegionId: 'c_1_2',
          neighborRegionName: '东海地区',
          version: 2,
          ports: {
            highway: {
              cell: 120,
              everConnected: false,
              ourSide: {
                head: 'none' as const,
                headSince: null,
                matched: false,
                since: 1_700_000_000_000,
                lastMatchedAt: null,
                state: 'running' as const,
                waitingReason: null,
                deadline: 1_700_604_800_000,
                freezeUntil: null,
                remaining: null,
                connectConstruction: null,
                connectFinish: null,
                cancelledConstruction: null,
                cooldownUntil: null,
              },
              neighborSide: {
                head: 'highway' as const,
                headSince: 1_700_000_000_000,
                matched: true,
                since: null,
                lastMatchedAt: 1_700_000_000_000,
                state: 'connected' as const,
                waitingReason: null,
                deadline: null,
                freezeUntil: null,
                remaining: null,
                connectConstruction: null,
                connectFinish: null,
                cancelledConstruction: null,
                cooldownUntil: null,
              },
              dailyFreight: 0,
              dailyToll: 0,
            },
          },
        },
      ],
    };
    const checkEdgeRes = {
      serverTime: 1_700_000_810_000,
      edge: 'E' as const,
      kind: 'rail' as const,
      pairId: 'c_1_1_1_c_1_1_2',
      allowed: true,
      allowedCellRanges: [{ start: 10, end: 240 }],
    };
    const subRes = {
      serverTime: 1_700_000_820_000,
      quotas: { borderDeadline: 2, bankruptDeadline: 1 },
    };
    const v10Bootstrap = {
      ...makeCityBootstrap(),
      portsVersion: 4,
      runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway' as const, side: 'a' as const },
    };
    const crossNeighborRes = {
      serverTime: 1_700_000_830_000,
      neighbors: [
        {
          edge: 'E' as const,
          slotId: 'c_1_2_1',
          slotX: 0,
          slotY: 0,
          terrainFileId: 'cloud://t',
          terrainCacheKey: 'k_cross',
          terrainVersion: 1,
          status: 'empty' as const,
          gatewayId: 'gw_1',
          regionId: 'c_1_2',
          regionName: '东海地区',
        },
      ],
    };
    const syncV10Res = {
      serverTime: 1_700_000_840_000,
      syncSeq: 5,
      adjustDelta: 0,
      adjustPending: 0,
      cityInbox: {
        creditSeq: 1,
        portsVersion: 5,
        mailVersion: 1,
        adjustFlag: false,
        tollPending: 0,
      },
      newCredits: [],
      adResults: [],
      freeGrantRemaining: {},
      gameDate: 2,
      immediateOpResults: [
        {
          opId: 'op-1',
          type: 'connect_border' as const,
          pairId: 'c_1_1_1_c_1_1_2',
          kind: 'highway' as const,
          status: 'accepted' as const,
          freezesDeadline: true,
        },
        {
          opId: 'op-2',
          type: 'build_border' as const,
          pairId: 'c_1_1_1_c_1_1_2',
          kind: 'rail' as const,
          status: 'cancelled' as const,
          reasonCode: 'TAKEN_BY_NEIGHBOR' as const,
          cancelledRefund: 500_000,
        },
      ],
      syncIntervalSec: 120,
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: borderListRes, requestId: 'bl-1' })
      .mockResolvedValueOnce({ ok: true, data: checkEdgeRes, requestId: 'ce-1' })
      .mockResolvedValueOnce({ ok: true, data: subRes, requestId: 'ns-1' })
      .mockResolvedValueOnce({
        ok: true,
        data: { ...makeEnterResult(), state: 'active_city', sessionId: 's-1', city: v10Bootstrap },
        requestId: 'ent-v10',
      })
      .mockResolvedValueOnce({ ok: true, data: crossNeighborRes, requestId: 'nb-v10' })
      .mockResolvedValueOnce({ ok: true, data: syncV10Res, requestId: 'sy-v10' })
      // 非法区间 start > end 必须被 borderCheckEdgeResultSchema 拒绝
      .mockResolvedValueOnce({
        ok: true,
        data: { ...checkEdgeRes, allowedCellRanges: [{ start: 100, end: 50 }] },
        requestId: 'ce-bad',
      });

    const client = createGameClient({ callGame });
    await expect(client.listBorderPorts('p1_1')).resolves.toEqual(borderListRes);
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'border.list',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
    });

    await expect(
      client.checkBorderEdge({ cityId: 'p1_1', edge: 'E', kind: 'rail' }),
    ).resolves.toEqual(checkEdgeRes);
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'border.checkEdge',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      edge: 'E',
      kind: 'rail',
    });

    await expect(
      client.subscribeNotify({ acceptedTemplates: ['border_deadline', 'bankrupt_deadline'] }),
    ).resolves.toEqual(subRes);
    expect(callGame).toHaveBeenNthCalledWith(3, {
      action: 'notify.subscribe',
      protocolVersion: PROTOCOL_VERSION,
      acceptedTemplates: ['border_deadline', 'bankrupt_deadline'],
    });

    const entered = await client.enter(1);
    expect(entered.city?.portsVersion).toBe(4);
    expect(entered.city?.runningPort).toEqual(v10Bootstrap.runningPort);

    const neighbors = await client.getCityNeighbors('p1_1');
    expect(neighbors.neighbors[0]).toMatchObject({
      gatewayId: 'gw_1',
      regionId: 'c_1_2',
      regionName: '东海地区',
    });

    const synced = await client.syncCity({
      cityId: 'p1_1',
      batchId: 'b-v10',
      partIndex: 1,
      partCount: 1,
      sessionId: 's-1',
      syncSeq: 4,
      configVersion: 1,
      clientSentAt: 1_700_000_840_000,
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: 1,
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
        constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [99] },
        clearedForestTiles: 0,
        opLogCount: 0,
        opLogDigest: '',
      },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      immediateOps: [
        {
          opId: 'op-1',
          type: 'connect_border',
          pairId: 'c_1_1_1_c_1_1_2',
          kind: 'highway',
          head: 'ramp',
          constructionId: 88,
          schemeCost: 60_000,
          schemeFinishAt: 1_700_000_870_000,
        },
      ],
    });
    expect(synced.immediateOpResults[0]?.freezesDeadline).toBe(true);
    expect(synced.immediateOpResults[1]?.cancelledRefund).toBe(500_000);

    await expect(
      client.checkBorderEdge({ cityId: 'p1_1', edge: 'E', kind: 'rail' }),
    ).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'ce-bad',
    });
  });

  it('adBegin / adComplete / adFreeClaim / adStatus 校验协议 v12 载荷并映射 5 个广告错误码中文提示', async () => {
    const adRuntime = {
      adMode: 'fallback' as const,
      freeGrantEnabled: true,
      freeGrantRemaining: { video_money: 4, reroll_slot: 3 },
      freeGrantLimits: { video_money: 5, reroll_slot: 3 },
      videoMoneyAmount: 2_400_000,
      disabledPurposes: [],
    };
    const beginRes = {
      serverTime: 1_700_001_000_000,
      adGrantId: 'adg-001',
      purpose: 'video_money' as const,
      targetId: 'p1_1',
      adMode: 'fallback' as const,
      videoMoneyAmount: 2_400_000,
      freeGrantRemaining: { video_money: 5, reroll_slot: 3 },
    };
    const completeRes = {
      serverTime: 1_700_001_030_000,
      status: 'executed' as const,
      adGrantId: 'adg-001',
      purpose: 'video_money' as const,
      targetId: 'p1_1',
      credit: {
        id: 'ad_money:adg-001',
        seq: 3,
        source: 'ad_money' as const,
        sourceId: 'adg-001',
        amount: 2_400_000,
        gameDate: 2,
        createdAt: 1_700_001_030_000,
      },
      adRuntime,
    };
    const freeClaimRes = {
      serverTime: 1_700_001_040_000,
      freeGrantId: 'p1_speed_up_construction_2026-12-28_1',
      purpose: 'speed_up_construction' as const,
      targetId: '42',
      speedupSec: 1800,
      adRuntime,
    };
    const statusRes = {
      serverTime: 1_700_001_050_000,
      status: 'pending' as const,
      adGrantId: 'adg-002',
      purpose: 'video_money' as const,
      targetId: 'p1_1',
      adRuntime: { ...adRuntime, adMode: 'ssv' as const },
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: beginRes, requestId: 'ad-1' })
      .mockResolvedValueOnce({ ok: true, data: completeRes, requestId: 'ad-2' })
      .mockResolvedValueOnce({ ok: true, data: freeClaimRes, requestId: 'ad-3' })
      .mockResolvedValueOnce({ ok: true, data: statusRes, requestId: 'ad-4' })
      // 非法 status 枚举必须触发 protocol 错误
      .mockResolvedValueOnce({
        ok: true,
        data: { ...statusRes, status: 'unknown_status' },
        requestId: 'ad-bad',
      });

    const client = createGameClient({ callGame });
    await expect(
      client.adBegin({ purpose: 'video_money', cityId: 'p1_1', targetId: 'p1_1' }),
    ).resolves.toEqual(beginRes);
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'ad.begin',
      protocolVersion: PROTOCOL_VERSION,
      purpose: 'video_money',
      cityId: 'p1_1',
      targetId: 'p1_1',
    });

    await expect(client.adComplete('adg-001')).resolves.toEqual(completeRes);
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'ad.complete',
      protocolVersion: PROTOCOL_VERSION,
      adGrantId: 'adg-001',
    });

    await expect(
      client.adFreeClaim({ purpose: 'speed_up_construction', cityId: 'p1_1', targetId: '42' }),
    ).resolves.toEqual(freeClaimRes);
    expect(callGame).toHaveBeenNthCalledWith(3, {
      action: 'ad.freeClaim',
      protocolVersion: PROTOCOL_VERSION,
      purpose: 'speed_up_construction',
      cityId: 'p1_1',
      targetId: '42',
    });

    await expect(client.adStatus('adg-002')).resolves.toEqual(statusRes);
    expect(callGame).toHaveBeenNthCalledWith(4, {
      action: 'ad.status',
      protocolVersion: PROTOCOL_VERSION,
      adGrantId: 'adg-002',
    });

    await expect(client.adStatus('adg-002')).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'ad-bad',
    });

    // 验证 5 个新错误码的用户可读中文文案
    const errorMessageCases = [
      ['AD_DISABLED', '该功能暂未开放'],
      ['AD_LIMIT_REACHED', '今日次数已用完'],
      ['AD_GRANT_NOT_FOUND', '广告记录已失效，请重试'],
      ['AD_ALREADY_CONSUMED', '该奖励已经领取过了'],
      ['NO_ALTERNATIVE_SLOT', '当前暂无其他空位可换'],
    ] as const;
    for (const [code, expected] of errorMessageCases) {
      expect(
        formatUserFacingError(
          new GameClientError({
            kind: 'server',
            code,
            requestId: `req-${code}`,
            message: `${code} (req-${code})`,
          }),
        ),
      ).toBe(expected);
    }
  });

  it('支持 offline.collect 收下离线记录并校验响应结构', async () => {
    const callGame = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: { serverTime: 1_700_005_000_000, collected: true },
        requestId: 'off-1',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { serverTime: 1_700_005_000_000, collected: false },
        requestId: 'off-bad',
      });
    const client = createGameClient({ callGame });

    await expect(
      client.collectOfflineClaim({ cityId: 'p1_1', offlineClaimId: 'p1_1_1700000000000' }),
    ).resolves.toEqual({ serverTime: 1_700_005_000_000, collected: true });
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'offline.collect',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      offlineClaimId: 'p1_1_1700000000000',
    });
    await expect(
      client.collectOfflineClaim({ cityId: 'p1_1', offlineClaimId: 'p1_1_1700000000000' }),
    ).rejects.toMatchObject({ kind: 'protocol', requestId: 'off-bad' });
  });

  it('支持协议 v14 全部 6 个我的城市、参观快照与账号动作并校验响应 Schema', async () => {
    const activeCity = {
      cityId: 'p1_2',
      name: '新城港',
      nameStatus: 'approved' as const,
      nameChangedAt: null,
      level: 3,
      population: 1200,
      regionName: '青川地区',
      climate: 'temperate' as const,
      visitFile: 'visit/p1_2/4.bin.gz',
      terrainFileId: 'cloud://terrain/c1/v1/c_1_1_2.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_2',
      terrainVersion: 1,
    };
    const historyCity = {
      cityId: 'p1_1',
      name: '旧临江',
      nameStatus: 'approved' as const,
      nameChangedAt: 1_700_000_000_000,
      level: 5,
      population: 8500,
      regionName: '青川地区',
      climate: 'temperate' as const,
      visitFile: 'visit/p1_1/20.bin.gz',
      terrainFileId: 'cloud://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
      endedAt: 1_700_500_000_000,
      endReason: 'player_ended' as const,
    };
    const listRes = {
      serverTime: 1_700_600_000_000,
      activeCity,
      historyCities: [historyCity],
    };
    const renameRes = {
      serverTime: 1_700_600_100_000,
      cityId: 'p1_2',
      name: '望海城',
      nameStatus: 'approved' as const,
      nameChangedAt: 1_700_600_100_000,
      feeCharged: 500_000,
      money: 2_000_000,
    };
    const deleteHistoryRes = {
      serverTime: 1_700_600_200_000,
      cityId: 'p1_1',
      deleted: true as const,
    };
    const registerVisitRes = {
      serverTime: 1_700_600_300_000,
      cityId: 'p1_2',
      visitFile: 'visit/p1_2/5.bin.gz',
      updated: true,
    };
    const profileRes = {
      serverTime: 1_700_600_400_000,
      nickname: '青川市长',
      nameStatus: 'approved' as const,
      avatarId: 7,
    };
    const deleteAccountRes = {
      serverTime: 1_700_600_500_000,
      deleted: true as const,
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: listRes, requestId: 'v14-1' })
      .mockResolvedValueOnce({ ok: true, data: renameRes, requestId: 'v14-2' })
      .mockResolvedValueOnce({ ok: true, data: deleteHistoryRes, requestId: 'v14-3' })
      .mockResolvedValueOnce({ ok: true, data: registerVisitRes, requestId: 'v14-4' })
      .mockResolvedValueOnce({ ok: true, data: profileRes, requestId: 'v14-5' })
      .mockResolvedValueOnce({ ok: true, data: deleteAccountRes, requestId: 'v14-6' })
      .mockResolvedValueOnce({ ok: false, code: 'NAME_REJECTED', requestId: 'v14-nr' })
      .mockResolvedValueOnce({
        ok: true,
        data: { ...profileRes, avatarId: 99 },
        requestId: 'v14-bad-avatar',
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { serverTime: 1_700_600_600_000, deleted: false },
        requestId: 'v14-bad-del',
      });

    const client = createGameClient({ callGame });

    await expect(client.listCities()).resolves.toEqual(listRes);
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'city.list',
      protocolVersion: PROTOCOL_VERSION,
    });

    await expect(client.renameCity({ cityId: 'p1_2', name: '望海城' })).resolves.toEqual(renameRes);
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'city.rename',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_2',
      name: '望海城',
    });

    await expect(client.deleteHistoryCity('p1_1')).resolves.toEqual(deleteHistoryRes);
    expect(callGame).toHaveBeenNthCalledWith(3, {
      action: 'city.deleteHistory',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
    });

    await expect(
      client.registerVisitSnapshot({
        cityId: 'p1_2',
        visitFile: 'visit/p1_2/5.bin.gz',
        syncSeq: 5,
      }),
    ).resolves.toEqual(registerVisitRes);
    expect(callGame).toHaveBeenNthCalledWith(4, {
      action: 'city.registerVisit',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_2',
      visitFile: 'visit/p1_2/5.bin.gz',
      syncSeq: 5,
    });

    await expect(client.updateProfile({ nickname: '青川市长', avatarId: 7 })).resolves.toEqual(
      profileRes,
    );
    expect(callGame).toHaveBeenNthCalledWith(5, {
      action: 'account.updateProfile',
      protocolVersion: PROTOCOL_VERSION,
      nickname: '青川市长',
      avatarId: 7,
    });

    await expect(client.deleteAccount()).resolves.toEqual(deleteAccountRes);
    expect(callGame).toHaveBeenNthCalledWith(6, {
      action: 'account.delete',
      protocolVersion: PROTOCOL_VERSION,
      confirm: true,
    });

    await expect(client.renameCity({ cityId: 'p1_2', name: '违规词' })).rejects.toMatchObject({
      kind: 'server',
      code: 'NAME_REJECTED',
      requestId: 'v14-nr',
      retryable: false,
    });
    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'NAME_REJECTED',
          requestId: 'v14-nr',
          message: 'NAME_REJECTED',
        }),
      ),
    ).toBe('换一个名字');

    await expect(client.updateProfile({ avatarId: 7 })).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'v14-bad-avatar',
    });
    await expect(client.deleteAccount()).rejects.toMatchObject({
      kind: 'protocol',
      requestId: 'v14-bad-del',
    });
  });

  it('支持协议 v15 的 inviteCode 透传、7 个社交地图动作、downloadTempFile 与新增错误码文案', async () => {
    const regionMapRes = {
      serverTime: 1_700_700_000_000,
      region: {
        id: 'c_1_1',
        name: '青川地区',
        climate: 'temperate' as const,
        countryId: 'c_1',
        countryName: '华夏联邦',
      },
      slots: Array.from({ length: 16 }, (_, idx) => ({
        slotId: `c_1_1_${String(idx + 1)}`,
        x: idx % 4,
        y: Math.floor(idx / 4),
        seq: idx + 1,
        coastal: false,
        gateway: false,
        edge: [],
        riverEdges: [],
        terrainScore: 80,
        canInvite: idx === 1,
        isSelf: idx === 0,
      })),
      crossRegionInviteSlots: [],
      links: [],
      activeHoldCount: 0,
      maxHoldCount: 3,
      friends: [],
    };
    const countryMapRes = {
      serverTime: 1_700_700_001_000,
      country: { id: 'c_1', seq: 1, name: '华夏联邦' },
      regions: [],
      gateways: [],
      riverPaths: [],
      hasCoast: false,
    };
    const inviteRes = {
      serverTime: 1_700_700_002_000,
      code: 'Inv_V15_001',
      targetSlotId: 'c_1_1_2',
      expiresAt: 1_700_959_202_000,
      shareTitle: '青川城邀请你来做邻居',
      activeHoldCount: 1,
      maxHoldCount: 3,
      reused: false,
    };
    const friendReqRes = {
      serverTime: 1_700_700_003_000,
      friendStatus: 'pending_sent' as const,
    };
    const friendRespRes = {
      serverTime: 1_700_700_004_000,
      friendStatus: 'accepted' as const,
      mailVersion: 3,
    };
    const friendListRes = {
      serverTime: 1_700_700_005_000,
      friends: [],
    };
    const visitRes = {
      serverTime: 1_700_700_006_000,
      mode: 'grey' as const,
      cityId: 'c-other',
      playerId: 'p-other',
      cityName: '北岭城',
      cityNameStatus: 'approved' as const,
      ownerNickname: null,
      ownerAvatarId: 2,
      level: 3,
      regionId: 'c_1_1',
      regionName: '青川地区',
      climate: 'temperate' as const,
      syncSeq: 2,
      terrainFileId: 'cloud://terrain/2.bin.gz',
      terrainCacheKey: 't_2',
      terrainVersion: 1,
      friendStatus: 'none' as const,
      trunkLines: [],
    };

    const callGame = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: regionMapRes, requestId: 'v15-1' })
      .mockResolvedValueOnce({ ok: true, data: countryMapRes, requestId: 'v15-2' })
      .mockResolvedValueOnce({ ok: true, data: inviteRes, requestId: 'v15-3' })
      .mockResolvedValueOnce({ ok: true, data: friendReqRes, requestId: 'v15-4' })
      .mockResolvedValueOnce({ ok: true, data: friendRespRes, requestId: 'v15-5' })
      .mockResolvedValueOnce({ ok: true, data: friendListRes, requestId: 'v15-6' })
      .mockResolvedValueOnce({ ok: true, data: visitRes, requestId: 'v15-7' });

    const downloadTempFile = vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3])));
    const client = createGameClient({ callGame, downloadTempFile });

    await expect(client.getRegionMap('c_1_1')).resolves.toEqual(regionMapRes);
    expect(callGame).toHaveBeenNthCalledWith(1, {
      action: 'world.regionMap',
      protocolVersion: PROTOCOL_VERSION,
      regionId: 'c_1_1',
    });

    await expect(client.getCountryMap()).resolves.toEqual(countryMapRes);
    expect(callGame).toHaveBeenNthCalledWith(2, {
      action: 'world.countryMap',
      protocolVersion: PROTOCOL_VERSION,
    });

    await expect(client.createInvite('c_1_1_2')).resolves.toEqual(inviteRes);
    expect(callGame).toHaveBeenNthCalledWith(3, {
      action: 'invite.create',
      protocolVersion: PROTOCOL_VERSION,
      targetSlotId: 'c_1_1_2',
    });

    await expect(client.requestFriend('p-other')).resolves.toEqual(friendReqRes);
    expect(callGame).toHaveBeenNthCalledWith(4, {
      action: 'friend.request',
      protocolVersion: PROTOCOL_VERSION,
      targetPlayerId: 'p-other',
    });

    await expect(
      client.respondFriend({ requesterPlayerId: 'p-other', accept: true, mailId: 'm1' }),
    ).resolves.toEqual(friendRespRes);
    expect(callGame).toHaveBeenNthCalledWith(5, {
      action: 'friend.respond',
      protocolVersion: PROTOCOL_VERSION,
      requesterPlayerId: 'p-other',
      accept: true,
      mailId: 'm1',
    });

    await expect(client.listFriends()).resolves.toEqual(friendListRes);
    await expect(client.visitCity({ cityId: 'c-other', mode: 'grey' })).resolves.toEqual(visitRes);
    await expect(client.downloadTempFile?.('https://cdn.example.com/v.gz')).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );

    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'HOLD_LIMIT_REACHED',
          requestId: 'e1',
          message: 'HOLD_LIMIT_REACHED',
        }),
      ),
    ).toBe('当前留位已满（3/3）');
    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'FRIEND_REQUEST_COOLDOWN',
          requestId: 'e2',
          message: 'FRIEND_REQUEST_COOLDOWN',
        }),
      ),
    ).toBe('对方刚拒绝了你的申请，请稍后再试');
    expect(
      formatUserFacingError(
        new GameClientError({
          kind: 'server',
          code: 'INVITE_DISABLED',
          requestId: 'e3',
          message: 'INVITE_DISABLED',
        }),
      ),
    ).toBe('邀请功能暂时关闭');
  });

  it('completeConnectGuide 发送当前协议版本的 account.completeConnectGuide 并校验响应', async () => {
    const callGame = vi.fn(() =>
      Promise.resolve({
        ok: true,
        requestId: 'req-guide-1',
        data: { serverTime: 1_700_000_000_000, guideConnectDone: true },
      }),
    );
    const client = createGameClient({ callGame });
    await expect(client.completeConnectGuide()).resolves.toEqual({
      serverTime: 1_700_000_000_000,
      guideConnectDone: true,
    });
    expect(callGame).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      action: 'account.completeConnectGuide',
    });
  });
});
