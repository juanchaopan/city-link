import type {
  ActiveCityBootstrap,
  AdGrantPurpose,
  AdRuntime,
  CitySyncResult,
  OfflineClaimSummary,
  PendingCredit,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, encodeCitySave } from '@city-link/sim';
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
import { createCitySimSession } from './city-sim-bridge';
import { createForestTerrain, makeHouse } from './honest-player-test-kit';
import { createNotifySubscribeController } from './notify-subscribe';
import { buildOfflineCardViewModel, formatOfflineDuration } from './offline-card-model';
import {
  buildOfflineCollectedStorageKey,
  createOfflineReturnController,
} from './offline-return-controller';
import {
  createRewardedAdController,
  type RewardedVideoAdPlayOutcome,
} from './rewarded-ad-controller';
import { buildLocalSaveMetaKey, buildLocalSaveSlotKey, createSaveManager } from './save-manager';
import { createStartFlow } from './start-flow';
import { createCityOfflineCoordinator } from './start-flow-offline';
import { createSyncController } from './sync-controller';

const BASE_MS = 1_700_000_000_000;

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
      seed: 1,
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

function makeClaim(overrides: Partial<OfflineClaimSummary> = {}): OfflineClaimSummary {
  return {
    id: 'p1_1_claim_1',
    fromTime: BASE_MS,
    toTime: BASE_MS + 570 * 60_000, // 9 时 30 分（570 游戏小时，超 480 上限 90 小时）
    capHours: 480,
    extraHours: 0,
    taxByClass: { residential: 48_000, commercial: 0, industrial: 0, agricultural: 0 },
    maintenance: 8_000,
    tollsShown: 2_000,
    doubled: false,
    extended: false,
    ...overrides,
  };
}

function makeAdRuntime(overrides: Partial<AdRuntime> = {}): AdRuntime {
  return {
    adMode: 'fallback',
    freeGrantEnabled: true,
    freeGrantRemaining: { double_offline: 2, extend_offline: 2 },
    freeGrantLimits: { double_offline: 2, extend_offline: 2 },
    disabledPurposes: [],
    ...overrides,
  };
}

function makeBootstrapCity(overrides: Partial<ActiveCityBootstrap> = {}): ActiveCityBootstrap {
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

function makeSyncResponse(overrides: Partial<CitySyncResult> = {}): CitySyncResult {
  return {
    serverTime: BASE_MS + 570 * 60_000,
    syncSeq: 2,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: { creditSeq: 1, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 },
    newCredits: [],
    adResults: [],
    freeGrantRemaining: {},
    gameDate: 24,
    immediateOpResults: [],
    syncIntervalSec: 120,
    ...overrides,
  };
}

function createFlowMockClient(overrides: Partial<GameClient> = {}): GameClient {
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
        city: makeBootstrapCity(),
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
        ...(forceTakeover ? { city: makeBootstrapCity() } : {}),
      }),
    ),
    syncCity: vi.fn(() => Promise.resolve(makeSyncResponse())),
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

function createReturnAdMocks() {
  const adBegin = vi.fn(({ purpose, targetId }: { purpose: AdGrantPurpose; targetId?: string }) =>
    Promise.resolve({
      serverTime: BASE_MS,
      adGrantId: `grant_${purpose}`,
      purpose,
      targetId: targetId ?? '',
      adMode: 'fallback' as const,
      freeGrantRemaining: { double_offline: 1, extend_offline: 1 },
    }),
  );
  const adComplete = vi.fn((adGrantId: string) => {
    const isDouble = adGrantId.includes('double');
    const credit: PendingCredit = {
      id: `cr_${adGrantId}`,
      seq: isDouble ? 10 : 11,
      source: isDouble ? 'offline_double' : 'offline_extend',
      sourceId: 'p1_1_claim_1',
      amount: isDouble ? 48_000 : 9_000,
      gameDate: 24,
      createdAt: BASE_MS,
    };
    return Promise.resolve({
      serverTime: BASE_MS,
      status: 'executed' as const,
      adGrantId,
      purpose: isDouble ? ('double_offline' as const) : ('extend_offline' as const),
      targetId: 'p1_1_claim_1',
      credit,
      ...(isDouble ? { offlineDoubled: true } : { offlineExtended: true }),
      adRuntime: makeAdRuntime({ freeGrantRemaining: { double_offline: 1, extend_offline: 1 } }),
    });
  });
  const adFreeClaim = vi.fn(
    ({ purpose, targetId }: { purpose: AdGrantPurpose; targetId?: string }) => {
      const isDouble = purpose === 'double_offline';
      const credit: PendingCredit = {
        id: `fc_${purpose}`,
        seq: isDouble ? 12 : 13,
        source: isDouble ? 'offline_double' : 'offline_extend',
        sourceId: targetId ?? '',
        amount: isDouble ? 48_000 : 9_000,
        gameDate: 24,
        createdAt: BASE_MS,
      };
      return Promise.resolve({
        serverTime: BASE_MS,
        freeGrantId: `fg_${purpose}`,
        purpose,
        targetId: targetId ?? '',
        credit,
        ...(isDouble ? { offlineDoubled: true } : { offlineExtended: true }),
        adRuntime: makeAdRuntime({ freeGrantRemaining: { double_offline: 0, extend_offline: 1 } }),
      });
    },
  );
  return { adBegin, adComplete, adFreeClaim };
}

function createReturnRig(
  opts: {
    adConfigured?: boolean;
    playOutcome?: () => Promise<RewardedVideoAdPlayOutcome>;
    adRuntime?: AdRuntime;
    online?: boolean;
    collectImpl?: () => Promise<{ serverTime: number; collected: true }>;
    onRefreshClaimState?: () => void;
    onServerError?: (error: GameClientError) => void;
  } = {},
) {
  const storage = createKv();
  const {
    adConfigured = true,
    playOutcome = () => Promise.resolve({ status: 'completed' as const }),
    adRuntime = makeAdRuntime(),
    online = true,
    collectImpl = () => Promise.resolve({ serverTime: BASE_MS, collected: true as const }),
    onRefreshClaimState,
    onServerError,
  } = opts;
  let isOnline = online;
  let logicalMoney = 500_000;
  let frozenMoney: number | null = null;
  const flashed: number[][] = [];
  const collectOfflineClaim = vi.fn(collectImpl);
  const subscribeNotify = vi.fn(() =>
    Promise.resolve({ serverTime: BASE_MS, quotas: { borderDeadline: 1, bankruptDeadline: 1 } }),
  );
  const requestSubscribe = vi.fn(() => Promise.resolve(['border_deadline'] as const));
  const { adBegin, adComplete, adFreeClaim } = createReturnAdMocks();

  const adController = createRewardedAdController({
    client: { adBegin, adComplete, adFreeClaim, adStatus: vi.fn() },
    adPort: {
      isRewardedVideoAdConfigured: () => adConfigured,
      showRewardedVideoAd: playOutcome,
    },
    getPlayerId: () => 'p1',
    initialAdRuntime: adRuntime,
    onApplyCredits: (credits) => {
      for (const c of credits) logicalMoney += c.amount;
    },
  });
  const notifySubscribe = createNotifySubscribeController({
    requestSubscribeMessage: requestSubscribe,
    client: { subscribeNotify },
    storage,
    getPlayerId: () => 'p1',
    getIsOnline: () => isOnline,
  });
  const controller = createOfflineReturnController({
    cityId: 'p1_1',
    client: { collectOfflineClaim },
    storage,
    adController,
    notifySubscribe,
    getIsOnline: () => isOnline,
    getCityLevel: () => 3,
    getLogicalMoney: () => logicalMoney,
    getFrozenDisplayMoney: () => frozenMoney,
    freezeDisplayMoney: (money) => {
      frozenMoney = money;
    },
    unfreezeDisplayMoney: () => {
      frozenMoney = null;
    },
    onFlashBuildings: (ids) => {
      flashed.push([...ids]);
    },
    onRefreshClaimState,
    onServerError,
  });

  return {
    storage,
    controller,
    adController,
    collectOfflineClaim,
    requestSubscribe,
    subscribeNotify,
    adComplete,
    adFreeClaim,
    flashed,
    setOnline: (v: boolean) => {
      isOnline = v;
    },
    getLogicalMoney: () => logicalMoney,
    getFrozenMoney: () => frozenMoney,
  };
}

describe('离线收益卡片视图模型与主控', () => {
  it('时长、冻结小签、延长文案、零税与运营开关全部符合设计 1.2 节', () => {
    expect(formatOfflineDuration(20 * 60_000)).toBe('20 分');
    expect(formatOfflineDuration(9 * 60 * 60_000)).toBe('9 小时');
    expect(formatOfflineDuration(570 * 60_000)).toBe('9 时 30 分');

    const tp = { purpose: 'double_offline' as const, mode: 'video' as const, busy: false };
    const extTp = { purpose: 'extend_offline' as const, mode: 'video' as const, busy: false };

    // B2：离开 9 时 30 分，显示冻结小签与“延长 1 时 30 分”
    const b2 = buildOfflineCardViewModel({
      claim: makeClaim(),
      titleKind: 'away',
      doubleTouchpoint: tp,
      extendTouchpoint: extTp,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    expect(b2.variant).toBe('B2');
    expect(b2.subtitleText).toBe('离开了 9 时 30 分');
    expect(b2.showFreezeTag).toBe(true);
    expect(b2.freezeTagText).toBe('只补算 8 小时');
    expect(b2.extendButton.visible).toBe(true);
    expect(b2.extendButton.label).toBe('延长 1 时 30 分');

    // 延长后补满离开时长（480 + 90 = 570）：不再画冻结小签，税增加 9_000
    const extendedFull = buildOfflineCardViewModel({
      claim: makeClaim({ extended: true, extraHours: 90 }),
      titleKind: 'away',
      doubleTouchpoint: tp,
      extendTouchpoint: extTp,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    expect(extendedFull.showFreezeTag).toBe(false);
    expect(extendedFull.taxAmount).toBe(57_000);
    expect(extendedFull.extendButton.visible).toBe(false);

    // 离开 15 小时延长 4 小时后仍未补满：冻结小签写“只补算 12 小时”
    const extendedPartial = buildOfflineCardViewModel({
      claim: makeClaim({ toTime: BASE_MS + 900 * 60_000, extended: true, extraHours: 240 }),
      titleKind: 'away',
      doubleTouchpoint: tp,
      extendTouchpoint: extTp,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    expect(extendedPartial.showFreezeTag).toBe(true);
    expect(extendedPartial.freezeTagText).toBe('只补算 12 小时');

    // B2b：离开 2 小时，无冻结小签与延长按钮；税为零时不画翻倍和延长
    const zeroTax = buildOfflineCardViewModel({
      claim: makeClaim({
        toTime: BASE_MS + 120 * 60_000,
        taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        maintenance: 5_000,
        tollsShown: 0,
      }),
      titleKind: 'away',
      doubleTouchpoint: tp,
      extendTouchpoint: extTp,
      doublePurposeEnabled: true,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    expect(zeroTax.variant).toBe('B2b');
    expect(zeroTax.doubleButton.visible).toBe(false);
    expect(zeroTax.extendButton.visible).toBe(false);
    expect(zeroTax.showTolls).toBe(false);
    expect(zeroTax.showMaintenance).toBe(true);

    // 运营开关关掉某用途不画对应按钮
    const disabledDouble = buildOfflineCardViewModel({
      claim: makeClaim(),
      titleKind: 'away',
      doubleTouchpoint: tp,
      extendTouchpoint: extTp,
      doublePurposeEnabled: false,
      extendPurposeEnabled: true,
      confirmingAction: null,
      shakeFeedback: null,
    });
    expect(disabledDouble.doubleButton.visible).toBe(false);
    expect(disabledDouble.extendButton.visible).toBe(true);
  });

  it('全零记录自动收下不出卡片、不冻结资金、立刻闪光并报 offline.collect', () => {
    const rig = createReturnRig();
    rig.controller.setHighlightBuildingIds([3, 7]);
    const res = rig.controller.receiveSyncClaim(
      makeClaim({
        taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        maintenance: 0,
        tollsShown: 0,
      }),
      'away',
    );
    expect(res).toBe('auto_collected');
    expect(rig.controller.getSnapshot().visibleCard).toBeNull();
    expect(rig.getFrozenMoney()).toBeNull();
    expect(rig.flashed).toEqual([[3, 7]]);
    expect(rig.collectOfflineClaim).toHaveBeenCalledWith({
      cityId: 'p1_1',
      offlineClaimId: 'p1_1_claim_1',
    });
  });

  it('排队门控严格遵守 ui-map 第 2 节顺序，且浮层或绘制中暂不出卡', () => {
    const rig = createReturnRig();
    rig.controller.receiveSyncClaim(makeClaim(), 'away');

    rig.controller.setGateState({ privacyActive: true });
    expect(rig.controller.getSnapshot().visibleCard).toBeNull();
    expect(rig.controller.getSnapshot().mapInputBlocked).toBe(true);

    rig.controller.setGateState({ privacyActive: false, updateOverlayActive: true });
    expect(rig.controller.getSnapshot().visibleCard).toBeNull();

    rig.controller.setGateState({ updateOverlayActive: false, hasBlockingUiOverlay: true });
    expect(rig.controller.getSnapshot().visibleCard).toBeNull();

    rig.controller.setGateState({ hasBlockingUiOverlay: false, isDrawingOnMap: true });
    expect(rig.controller.getSnapshot().visibleCard).toBeNull();

    rig.controller.setGateState({ isDrawingOnMap: false });
    expect(rig.controller.getSnapshot().visibleCard?.claimId).toBe('p1_1_claim_1');
    expect(rig.controller.getSnapshot().mapInputBlocked).toBe(true);
  });

  it('看视频翻倍（B2c）、等确认收下变灰与失败抖动', async () => {
    const adResolvers: ((v: RewardedVideoAdPlayOutcome) => void)[] = [];
    const rig = createReturnRig({
      adConfigured: true,
      playOutcome: () =>
        new Promise((resolve) => {
          adResolvers.push(resolve);
        }),
    });
    rig.controller.receiveBootstrapClaim(makeClaim());
    const initialFrozen = rig.getFrozenMoney();
    expect(initialFrozen).toBe(500_000 - (48_000 + 2_000 - 8_000));

    const pendingDouble = rig.controller.triggerDouble();
    expect(rig.controller.getSnapshot().visibleCard?.collectDisabled).toBe(true);
    await expect(rig.controller.collect()).resolves.toBe(false);

    await vi.waitFor(() => {
      expect(adResolvers.length).toBeGreaterThan(0);
    });
    adResolvers.shift()?.({ status: 'completed' });
    await pendingDouble;
    const afterDouble = rig.controller.getSnapshot().visibleCard;
    expect(afterDouble).toMatchObject({
      variant: 'B2c',
      doubled: true,
      taxAmount: 96_000,
      collectDisabled: false,
    });
    expect(afterDouble?.doubleButton.visible).toBe(false);
    expect(rig.getLogicalMoney()).toBe(548_000);
    expect(rig.getFrozenMoney()).toBe(initialFrozen);

    const pendingExtendDismiss = rig.controller.triggerExtend();
    await vi.waitFor(() => {
      expect(adResolvers.length).toBeGreaterThan(0);
    });
    adResolvers.shift()?.({ status: 'dismissed' });
    await pendingExtendDismiss;
    expect(rig.controller.getSnapshot().visibleCard?.shakeFeedback?.button).toBe('extend');
  });

  it('直接领取模式（B2d）与并发 AD_ALREADY_CONSUMED 不伪造 ×2 章、置灰按钮并触发刷新', async () => {
    const onRefresh = vi.fn();
    const freeRig = createReturnRig({ adConfigured: false, onRefreshClaimState: onRefresh });
    freeRig.controller.receiveBootstrapClaim(makeClaim());
    const b2d = freeRig.controller.getSnapshot().visibleCard;
    expect(b2d).toMatchObject({
      variant: 'B2d',
      doubleButton: { label: '直接翻倍', remainingText: '今天还剩 2 次' },
    });

    // 另一设备已收下后本设备点翻倍收到 AD_ALREADY_CONSUMED：绝不盖虚假 ×2 章，税额不翻倍，按钮置灰并触发刷新
    freeRig.adFreeClaim.mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'AD_ALREADY_CONSUMED',
        requestId: 'r-dup-double',
        message: 'already',
      }),
    );
    await freeRig.controller.triggerDouble();
    expect(freeRig.controller.getSnapshot().visibleCard).toMatchObject({
      doubled: false,
      variant: 'B2d',
      taxAmount: 48_000,
      doubleButton: { disabled: true },
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 若后续权威刷新拿到服务端真实的 doubled: true 记录，才更新为 B2c 并翻倍税额
    freeRig.controller.receiveBootstrapClaim(makeClaim({ doubled: true }));
    expect(freeRig.controller.getSnapshot().visibleCard).toMatchObject({
      doubled: true,
      variant: 'B2c',
      taxAmount: 96_000,
    });
  });

  it('回归 #38 C16(b)：offline.collect 永久错误移出补报队列，致命/会话错误转发给 onServerError，网络错误保留重试', async () => {
    const serverErrors: GameClientError[] = [];
    let nextError: GameClientError | null = null;
    const rig = createReturnRig({
      online: true,
      collectImpl: () =>
        nextError
          ? Promise.reject(nextError)
          : Promise.resolve({ serverTime: BASE_MS, collected: true as const }),
      onServerError: (err) => {
        serverErrors.push(err);
      },
    });

    // 1) NOT_FOUND / BAD_REQUEST：移出 pendingReportIds，后续不再死循环重试
    nextError = new GameClientError({
      kind: 'server',
      code: 'NOT_FOUND',
      requestId: 'nf-1',
      message: 'not found',
    });
    rig.controller.receiveBootstrapClaim(makeClaim({ id: 'claim-not-found' }));
    await rig.controller.collect();
    expect(rig.collectOfflineClaim).toHaveBeenCalledTimes(1);
    const afterNf = JSON.parse(
      rig.storage.get(buildOfflineCollectedStorageKey('p1_1')) ?? '{}',
    ) as { pendingReportIds?: string[] };
    expect(afterNf.pendingReportIds).toEqual([]);
    await rig.controller.flushPendingCollectReports();
    expect(rig.collectOfflineClaim).toHaveBeenCalledTimes(1);

    // 2) SESSION_EXPIRED / CITY_ENDED：转发给 onServerError
    nextError = new GameClientError({
      kind: 'server',
      code: 'SESSION_EXPIRED',
      requestId: 'se-collect',
      message: 'expired',
    });
    rig.controller.receiveBootstrapClaim(makeClaim({ id: 'claim-se' }));
    await rig.controller.collect();
    expect(serverErrors.map((e) => e.code)).toEqual(['SESSION_EXPIRED']);

    // 3) 网络错误保留在 pendingReportIds，恢复后补报成功
    nextError = new GameClientError({ kind: 'network', message: 'offline' });
    rig.controller.receiveBootstrapClaim(makeClaim({ id: 'claim-net' }));
    await rig.controller.collect();
    const afterNet = JSON.parse(
      rig.storage.get(buildOfflineCollectedStorageKey('p1_1')) ?? '{}',
    ) as { pendingReportIds?: string[] };
    expect(afterNet.pendingReportIds).toContain('claim-net');

    nextError = null;
    await rig.controller.flushPendingCollectReports();
    const afterRecover = JSON.parse(
      rig.storage.get(buildOfflineCollectedStorageKey('p1_1')) ?? '{}',
    ) as { pendingReportIds?: string[] };
    expect(afterRecover.pendingReportIds).toEqual([]);
  });

  it('收下时断网照常关卡片、发 B2f 并触发 claim_offline 订阅，联网后补报且同编号不再出', async () => {
    const rig = createReturnRig({ online: false });
    rig.controller.setHighlightBuildingIds([2, 5]);
    rig.controller.receiveBootstrapClaim(makeClaim());
    const fromMoney = rig.getFrozenMoney();

    const collected = await rig.controller.collect();
    expect(collected).toBe(true);
    expect(rig.controller.getSnapshot().visibleCard).toBeNull();
    expect(rig.getFrozenMoney()).toBeNull();
    expect(rig.flashed).toEqual([[2, 5]]);
    expect(rig.collectOfflineClaim).not.toHaveBeenCalled();

    const fx = rig.controller.getSnapshot().pendingCollectFx;
    expect(fx).toMatchObject({
      claimId: 'p1_1_claim_1',
      netAmount: 42_000,
      shouldFlyCoins: true,
      fromMoney,
      toMoney: 500_000,
      flashBuildingIds: [2, 5],
    });

    // 同编号再次收到不再出卡
    expect(rig.controller.receiveBootstrapClaim(makeClaim())).toBe('ignored_duplicate');
    expect(rig.controller.receiveSyncClaim(makeClaim(), 'away')).toBe('ignored_duplicate');

    // 联网后补报 offline.collect，且飞完金币触发 claim_offline 订阅授权
    rig.setOnline(true);
    await rig.controller.flushPendingCollectReports();
    expect(rig.collectOfflineClaim).toHaveBeenCalledTimes(1);
    await rig.controller.notifyCollectFxFinished();
    expect(rig.requestSubscribe).toHaveBeenCalledTimes(1);
    expect(rig.subscribeNotify).toHaveBeenCalledTimes(1);
  });
});

function drainFlowCatchUp(flow: ReturnType<typeof createStartFlow>, nowMs: number): void {
  for (let i = 0; i < 400; i += 1) {
    flow.tick(nowMs);
    if (!flow.getOfflineReturnController()?.getSnapshot().catchUp.active) break;
  }
}

function makeEnterActive(serverTime: number, sessionId: string) {
  return {
    playerId: 'p1',
    serverTime,
    configVersion: 1,
    requiredPrivacyVersion: 1,
    privacyVersion: 1,
    avatarId: 1,
    nickname: null,
    newPlayerPaused: false,
    state: 'active_city' as const,
    sessionId,
    city: makeBootstrapCity(),
  };
}

describe('四条进城路径与离线流程全链路（StartFlow）', () => {
  it('冷启动离开 9 分钟直接在线补上并立即同步', async () => {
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

    const t9 = BASE_MS + 9 * 60_000;
    const sync9 = vi.fn(() => Promise.resolve(makeSyncResponse({ serverTime: t9 })));
    const flow = createStartFlow({
      client: createFlowMockClient({
        enter: vi.fn(() => Promise.resolve(makeEnterActive(t9, 'sess-9'))),
        syncCity: sync9,
      }),
      storage: kv,
      binaryStorage: bin,
      now: () => t9,
    });
    await flow.start();
    expect(flow.store.get().screen).toBe('city');
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(false);
    expect(sync9.mock.calls.length).toBeGreaterThanOrEqual(1);
    flow.dispose();
  });

  it('回归 #38 C6：applyInlineStepAccruals 遇到跨帧 hourly_traffic（hourlyStepsRun=0, pendingHourlySteps>0）不提前退出', async () => {
    const kv = createKv();
    const t5 = BASE_MS + 5 * 60_000;
    const sent: unknown[] = [];
    const syncCity = vi.fn((input: unknown) => {
      sent.push(input);
      return Promise.resolve(makeSyncResponse({ serverTime: t5, syncSeq: sent.length + 1 }));
    });
    const syncController = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-c6',
      syncSeq: 1,
      money: 500_000,
      creditsApplied: 1,
      kvStorage: kv,
      client: { syncCity, listCredits: vi.fn() },
      now: () => t5,
    });
    const baseSession = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });

    // 模拟前 2 帧为跨帧分片 hourly_traffic（hourlyStepsRun=0, events=[], pendingHourlySteps>0），
    // 第 3 帧才跑完剩余整点步骤并产生税和经验
    let frameCall = 0;
    const stubSession = {
      ...baseSession,
      stepFrame: vi.fn(() => {
        frameCall += 1;
        if (frameCall <= 2) {
          return {
            tick: {
              events: [],
              realtimeCompleted: true,
              hourlyStepsRun: 0,
              dailyStepsRun: 0,
              pendingHourlySteps: 3 - frameCall,
              pendingDailySteps: 0,
              budgetExhausted: true,
              elapsedMs: 4,
            },
            events: [],
            dirtyChunks: [],
            completedFlashes: [],
            starUpgradeFlashes: [],
            hasActiveFlashes: false,
            syncChanges: null,
            hourlyTaxDelta: null,
            hourlyMaintenanceDelta: null,
            hourlyXpDelta: 0,
            bankruptcyEvent: 'none' as const,
            demolitionNotices: [],
          };
        }
        if (frameCall === 3) {
          return {
            tick: {
              events: [],
              realtimeCompleted: true,
              hourlyStepsRun: 22,
              dailyStepsRun: 0,
              pendingHourlySteps: 0,
              pendingDailySteps: 0,
              budgetExhausted: false,
              elapsedMs: 2,
            },
            events: [],
            dirtyChunks: [],
            completedFlashes: [],
            starUpgradeFlashes: [],
            hasActiveFlashes: false,
            syncChanges: null,
            hourlyTaxDelta: {
              moneyDelta: 3_600,
              taxByClass: { residential: 3_600, commercial: 0, industrial: 0, agricultural: 0 },
            },
            hourlyMaintenanceDelta: null,
            hourlyXpDelta: 14,
            bankruptcyEvent: 'none' as const,
            demolitionNotices: [],
          };
        }
        return {
          tick: {
            events: [],
            realtimeCompleted: true,
            hourlyStepsRun: 0,
            dailyStepsRun: 0,
            pendingHourlySteps: 0,
            pendingDailySteps: 0,
            budgetExhausted: false,
            elapsedMs: 0,
          },
          events: [],
          dirtyChunks: [],
          completedFlashes: [],
          starUpgradeFlashes: [],
          hasActiveFlashes: false,
          syncChanges: null,
          hourlyTaxDelta: null,
          hourlyMaintenanceDelta: null,
          hourlyXpDelta: 0,
          bankruptcyEvent: 'none' as const,
          demolitionNotices: [],
        };
      }),
    };

    const rig = createReturnRig();
    const coordinator = createCityOfflineCoordinator({
      city: makeBootstrapCity(),
      session: stubSession,
      syncController,
      client: { collectOfflineClaim: vi.fn() },
      storage: kv,
      adController: rig.adController,
      notifySubscribe: createNotifySubscribeController({
        requestSubscribeMessage: vi.fn(() => Promise.resolve([] as const)),
        client: { subscribeNotify: vi.fn() },
        storage: kv,
        getPlayerId: () => 'p1',
        getIsOnline: () => true,
      }),
      appliedCreditXpSeqs: new Set<number>(),
      getServerNowMs: () => t5,
      getIsOnline: () => true,
    });

    await coordinator.handleCityEntry({ reason: 'cold_start' });
    expect(frameCall).toBeGreaterThanOrEqual(4);
    expect(syncCity).toHaveBeenCalledTimes(1);
    expect(syncCity).toHaveBeenCalledWith(
      expect.objectContaining({
        taxReportedByClass: { residential: 3_600, commercial: 0, industrial: 0, agricultural: 0 },
        xpDelta: 14,
      }),
    );
    coordinator.dispose();
    syncController.dispose();
  });

  it('冷启动离开 11 分钟先画城出 B2a 补算、补算中禁存档同步、补完写档同步出 B2b 卡', async () => {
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
    const saveBeforeBytes = bin.readLocalBytes(buildLocalSaveSlotKey('p1_1', 'a'));
    const t11 = BASE_MS + 11 * 60_000;
    const claim11 = makeClaim({ id: 'p1_1_11m', toTime: t11 });
    const sync11 = vi.fn(() =>
      Promise.resolve(
        makeSyncResponse({
          serverTime: t11,
          offlineClaim: claim11,
          xpTotal: 250,
          newCredits: [
            {
              id: 'off:11m',
              seq: 2,
              source: 'offline',
              sourceId: 'p1_1_11m',
              amount: 48_000,
              gameDate: 2,
              createdAt: t11,
            },
          ],
        }),
      ),
    );
    let perf = 0;
    const flow = createStartFlow({
      client: createFlowMockClient({
        enter: vi.fn(() => Promise.resolve(makeEnterActive(t11, 'sess-11'))),
        syncCity: sync11,
      }),
      storage: kv,
      binaryStorage: bin,
      adPort: {
        isRewardedVideoAdConfigured: () => true,
        showRewardedVideoAd: () => Promise.resolve({ status: 'completed' }),
      },
      now: () => t11,
      perfNow: () => {
        perf += 30;
        return perf;
      },
    });
    await flow.start();
    expect(flow.getOfflineReturnController()?.getSnapshot().cityInteractionLocked).toBe(true);
    expect(sync11).not.toHaveBeenCalled();

    flow.handleHide();
    expect(sync11).not.toHaveBeenCalled();
    expect(bin.readLocalBytes(buildLocalSaveSlotKey('p1_1', 'a'))).toEqual(saveBeforeBytes);
    await flow.handleShow();

    drainFlowCatchUp(flow, t11);
    await vi.waitFor(() => {
      expect(sync11).toHaveBeenCalledTimes(1);
    });
    expect(kv.get(buildLocalSaveMetaKey('p1_1'))).not.toBeNull();
    const snap = flow.getOfflineReturnController()?.getSnapshot();
    expect(snap?.visibleCard).toMatchObject({ claimId: 'p1_1_11m', variant: 'B2b' });
    expect(flow.getSyncController()?.getFrozenDisplayMoney()).toBe(500_000);
    flow.dispose();
  });

  it('一直开着断网超 10 分钟重连出 B2e；手机改时间联网不受影响；换设备接管拿回未收下卡片', async () => {
    const kv = createKv();
    const bin = createBin();
    let nowMs = BASE_MS;
    const claimB2e = makeClaim({
      id: 'p1_1_net_rec',
      fromTime: BASE_MS,
      toTime: BASE_MS + 20 * 60_000,
    });
    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(makeSyncResponse({ serverTime: BASE_MS + 60_000, syncSeq: 2 }))
      .mockResolvedValueOnce(
        makeSyncResponse({
          serverTime: BASE_MS + 20 * 60_000,
          syncSeq: 3,
          offlineClaim: claimB2e,
          xpTotal: 300,
        }),
      )
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'SESSION_EXPIRED',
          requestId: 'se-1',
          message: 'expired',
        }),
      );

    const flow = createStartFlow({
      client: createFlowMockClient({
        enter: vi.fn(() => Promise.resolve(makeEnterActive(BASE_MS, 'sess-1'))),
        syncCity,
        resumeSession: vi.fn(() =>
          Promise.resolve({
            serverTime: BASE_MS + 25 * 60_000,
            sessionId: 'sess-2',
            city: makeBootstrapCity({ syncSeq: 3 }),
            offlineClaim: makeClaim({ id: 'p1_1_uncollected' }),
          }),
        ),
      }),
      storage: kv,
      binaryStorage: bin,
      now: () => nowMs + 2 * 3_600_000,
    });

    await flow.start();
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(false);
    // 已有城市无本地存档冷启动后立即触发一次进城同步并清零 hadLongHideOrEnter
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(1);
    });

    nowMs = BASE_MS + 20 * 60_000;
    await flow.getSyncController()?.syncNow();
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard).toMatchObject({
      variant: 'B2e',
      titleText: '网络恢复了',
      subtitleText: '断网了 20 分',
    });

    await flow.getSyncController()?.syncNow();
    expect(flow.store.get().screen).toBe('session_conflict');
    await flow.takeoverHere();
    drainFlowCatchUp(flow, BASE_MS + 25 * 60_000);
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard?.claimId).toBe(
      'p1_1_uncollected',
    );
    flow.dispose();
  });

  it('没网冷启动先按手机时间补算并照常玩（不判破产），联网后第一次同步拿到离线记录出卡片', async () => {
    const kv = createKv();
    const bin = createBin();
    const seedSession = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    const save = seedSession.exportSave(1);
    expect(encodeCitySave(save).bytes.length).toBeGreaterThan(0);
    createSaveManager({ cityId: 'p1_1', binaryStorage: bin, kvStorage: kv }).saveLocal(save);
    kv.set(
      'city-link:local-city',
      JSON.stringify({
        playerId: 'p1',
        city: makeBootstrapCity(),
        money: 500_000,
        savedAt: BASE_MS,
      }),
    );

    let isOnline = false;
    const offlineTime = BASE_MS + 30 * 60_000;
    const netClaim = makeClaim({
      id: 'p1_1_after_offline_play',
      fromTime: BASE_MS,
      toTime: offlineTime,
    });
    const syncCity = vi.fn(() =>
      Promise.resolve(
        makeSyncResponse({
          serverTime: offlineTime,
          syncSeq: 2,
          offlineClaim: netClaim,
          xpTotal: 180,
        }),
      ),
    );
    const flow = createStartFlow({
      client: createFlowMockClient({
        enter: vi.fn(() =>
          isOnline
            ? Promise.resolve(makeEnterActive(offlineTime, 'sess-online'))
            : Promise.reject(new GameClientError({ kind: 'network', message: '没网' })),
        ),
        syncCity,
      }),
      storage: kv,
      binaryStorage: bin,
      now: () => offlineTime,
    });

    await flow.start();
    expect(flow.getOfflineReturnController()?.getSnapshot().catchUp.active).toBe(true);
    drainFlowCatchUp(flow, offlineTime);
    expect(syncCity).not.toHaveBeenCalled();

    flow.getCitySimSession()?.setMoney(-9_999_999);
    flow.getCitySimSession()?.stepFrame(offlineTime + 60_000);
    expect(flow.getCitySimSession()?.getState().bankruptSince).toBeNull();

    isOnline = true;
    await flow.handleNetworkOnline();
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(1);
    });
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard?.claimId).toBe(
      'p1_1_after_offline_play',
    );
    expect(BALANCE_CONFIG_V1.time.offlineCapGameHours).toBe(480);
    flow.dispose();
  });

  it('有新离线记录时作废旧的未收下记录；同步返回 CITY_ENDED 时不出 B2 并进入结束页', async () => {
    const kv = createKv();
    const bin = createBin();
    const oldClaim = makeClaim({ id: 'p1_1_old_claim' });
    const newClaim = makeClaim({ id: 'p1_1_new_claim' });
    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(makeSyncResponse({ serverTime: BASE_MS, syncSeq: 2 }))
      .mockResolvedValueOnce(
        makeSyncResponse({ serverTime: BASE_MS + 60_000, syncSeq: 3, offlineClaim: newClaim }),
      )
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'CITY_ENDED',
          requestId: 'ce-1',
          message: 'ended',
        }),
      );

    const flow = createStartFlow({
      client: createFlowMockClient({
        enter: vi.fn(() =>
          Promise.resolve({
            ...makeEnterActive(BASE_MS, 'sess-sup'),
            offlineClaim: oldClaim,
          }),
        ),
        syncCity,
      }),
      storage: kv,
      binaryStorage: bin,
      now: () => BASE_MS,
    });

    await flow.start();
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard?.claimId).toBe(
      'p1_1_old_claim',
    );

    await flow.getSyncController()?.syncNow();
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard?.claimId).toBe(
      'p1_1_new_claim',
    );
    kv.set(
      buildOfflineCollectedStorageKey('p1_1'),
      JSON.stringify({ pendingReportIds: ['p1_1_old_claim'], recentCollectedIds: [] }),
    );

    await flow.getSyncController()?.syncNow();
    expect(flow.store.get().screen).toBe('city_ended');
    expect(flow.getOfflineReturnController()?.getSnapshot().visibleCard ?? null).toBeNull();
    expect(kv.get(buildOfflineCollectedStorageKey('p1_1'))).toBeNull();
    flow.dispose();
  });
});
