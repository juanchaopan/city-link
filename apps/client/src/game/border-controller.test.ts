import {
  type BorderCheckEdgeResult,
  type BorderListResult,
  type BorderPairView,
  type CitySyncResult,
  REQUIRED_PRIVACY_VERSION,
} from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import { addRoadSegment, tileIndexOf } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createGameClient, type SyncCityInput } from '../net/game-client';
import { buildSyncQueueStorageKey } from '../net/sync-queue';
import { type BorderUiEvent, createBorderController } from './border-controller';
import {
  makeBorderTestSession,
  makeMemoryTestStorage,
  makeTestBorderPair,
  makeTestBorderSide,
  TEST_BORDER_BASE_TIME,
} from './border-test-helpers';
import { createSyncController } from './sync-controller';

const BASE_TIME = TEST_BORDER_BASE_TIME;
const makeMemoryStorage = makeMemoryTestStorage;
const makeSide = makeTestBorderSide;

function makeSamplePair(overrides: Partial<BorderPairView> = {}): BorderPairView {
  return makeTestBorderPair({
    edge: 'E',
    neighborName: '东海城',
    neighborAvatarId: 2,
    ports: {
      highway: {
        cell: 100,
        everConnected: false,
        ourSide: makeSide({
          state: 'running',
          deadline: BASE_TIME + 5 * 86_400_000,
        }),
        neighborSide: makeSide({
          head: 'highway',
          matched: true,
          state: 'connected',
        }),
        dailyFreight: 0,
        dailyToll: 0,
      },
    },
    ...overrides,
  });
}

function makeSyncResult(overrides: Partial<CitySyncResult> = {}): CitySyncResult {
  return {
    serverTime: BASE_TIME,
    syncSeq: 1,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: {
      creditSeq: 0,
      portsVersion: 1,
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
    ...overrides,
  };
}

describe('边界业务状态机与当场确认控制器（border-controller）', () => {
  it('ports_version 自动拉取 border.list 并并发去重；支持首次“去接上”引导持久化', async () => {
    const storage = makeMemoryStorage();
    const session = makeBorderTestSession({ level: 3, money: 3_500_000 });

    let resolveFirst: ((val: BorderListResult) => void) | null = null;
    const listBorderPorts = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<BorderListResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue({
        serverTime: BASE_TIME + 1_000,
        portsVersion: 3,
        runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway', side: 'a' },
        pairs: [makeSamplePair()],
      });

    const ctrl = createBorderController({
      cityId: 'p1_1',
      session,
      client: { listBorderPorts, checkBorderEdge: vi.fn() },
      storage,
      getPlayerId: () => 'player_1',
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });

    // 并发触发 observePortsVersion(2) 与 refreshBorderPorts()，第一次请求在途时只发 1 次
    const p1 = ctrl.observePortsVersion(2);
    const p2 = ctrl.observePortsVersion(2);
    expect(listBorderPorts).toHaveBeenCalledTimes(1);

    (resolveFirst as ((val: BorderListResult) => void) | null)?.({
      serverTime: BASE_TIME,
      portsVersion: 2,
      runningPort: null,
      pairs: [makeSamplePair()],
    });
    await Promise.all([p1, p2]);
    // 排队中的合并刷新跑完后总共最多 2 次，且缓存更新到最新
    await Promise.resolve();
    expect(ctrl.getViewModel().pairs).toHaveLength(1);
    expect(ctrl.getViewModel().portsVersion).toBeGreaterThanOrEqual(2);

    // 相同或更低版本不再重复拉取
    const callsBefore = listBorderPorts.mock.calls.length;
    await ctrl.observePortsVersion(2);
    expect(listBorderPorts).toHaveBeenCalledTimes(callsBefore);

    // 首次“去接上”引导标记按玩家持久化
    expect(ctrl.shouldShowFirstConnectStubGuide()).toBe(true);
    expect(ctrl.getPortDisplay('c_1_1_1_c_1_1_2', 'highway')?.showFirstConnectGuide).toBe(true);
    ctrl.markFirstConnectStubGuideSeen();
    expect(ctrl.shouldShowFirstConnectStubGuide()).toBe(false);
    expect(ctrl.getPortDisplay('c_1_1_1_c_1_1_2', 'highway')?.showFirstConnectGuide).toBe(false);
  });

  it('单笔绘制内 border.checkEdge 缓存复用、清笔后重置，断网不发请求返回 OFFLINE_REQUIRED', async () => {
    const storage = makeMemoryStorage();
    const session = makeBorderTestSession({ level: 7, money: 3_500_000 });
    let online = true;
    const checkBorderEdge = vi.fn(
      ({
        edge,
        kind,
      }: {
        edge: 'N' | 'E' | 'S' | 'W';
        kind: 'highway' | 'rail';
      }): Promise<BorderCheckEdgeResult> =>
        Promise.resolve({
          serverTime: BASE_TIME,
          edge,
          kind,
          pairId: 'c_1_1_1_c_1_1_2',
          allowed: true,
          allowedCellRanges: [{ start: 10, end: 240 }],
        }),
    );

    const ctrl = createBorderController({
      cityId: 'p1_1',
      session,
      client: { listBorderPorts: vi.fn(), checkBorderEdge },
      storage,
      getPlayerId: () => 'player_1',
      getIsOnline: () => online,
      now: () => BASE_TIME,
    });

    const r1 = await ctrl.checkEdgeForStroke('E', 'highway');
    const r2 = await ctrl.checkEdgeForStroke('E', 'highway');
    expect(r1.status).toBe('ready');
    expect(r2).toBe(r1);
    expect(checkBorderEdge).toHaveBeenCalledTimes(1);

    // 取消或确认本笔清空缓存后再次拉取
    ctrl.clearStrokeEdgeCheckCache();
    expect(ctrl.getCachedEdgeCheck('E', 'highway')).toBeNull();
    await ctrl.checkEdgeForStroke('E', 'highway');
    expect(checkBorderEdge).toHaveBeenCalledTimes(2);

    // 断网直接返回 OFFLINE_REQUIRED，绝不调用 checkBorderEdge
    online = false;
    ctrl.clearStrokeEdgeCheckCache();
    const offlineState = await ctrl.checkEdgeForStroke('N', 'rail');
    expect(offlineState.status).toBe('offline');
    expect(offlineState.blockReason).toBe('OFFLINE_REQUIRED');
    expect(checkBorderEdge).toHaveBeenCalledTimes(2);
  });

  it('4 类当场操作在断网时立即返回 OFFLINE_REQUIRED 且严禁写入离线同步队列', async () => {
    const storage = makeMemoryStorage();
    const session = makeBorderTestSession({ level: 7, money: 3_500_000 });
    const syncCity = vi.fn();
    const syncCtrl = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 0,
      initialOffline: true,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: storage,
      now: () => BASE_TIME,
    });

    const ctrl = createBorderController({
      cityId: 'p1_1',
      session,
      client: { listBorderPorts: vi.fn(), checkBorderEdge: vi.fn() },
      syncExecutor: syncCtrl,
      storage,
      getPlayerId: () => 'player_1',
      getIsOnline: () => false,
      now: () => BASE_TIME,
    });

    const outcomes = await Promise.all([
      ctrl.submitBuildBorder({ pairId: 'p', kind: 'highway', cell: 100 }),
      ctrl.submitConnectBorder({ pairId: 'p', kind: 'highway', head: 'ramp' }),
      ctrl.submitDemolishBorder({ pairId: 'p', kind: 'highway' }),
      ctrl.submitCancelStub({ pairId: 'p', kind: 'highway' }),
    ]);

    for (const out of outcomes) {
      expect(out.ok).toBe(false);
      expect(out.reasonCode).toBe('OFFLINE_REQUIRED');
    }
    expect(syncCity).not.toHaveBeenCalled();
    expect(syncCtrl.getStatus().pendingBatchCount).toBe(0);
    expect(storage.get(buildSyncQueueStorageKey('p1_1'))).toBeNull();
  });

  it('4 类当场操作正常发 immediateOps，TAKEN_BY_NEIGHBOR 自动全额冲减退款、发 clientCancelledBorderConstructionIds 并飞镜头打开 G2', async () => {
    const storage = makeMemoryStorage();
    const session = makeBorderTestSession({ level: 7, money: 3_000_000 });

    // 在本地造一段施工中的边界高速工程（constructionId=777, paid=500_000）
    const state = session.getState();
    const segId = addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: [tileIndexOf(254, 100), tileIndexOf(255, 100)],
      status: 'constructing',
    });
    state.constructions.set(777, {
      id: 777,
      objectId: segId,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 500_000,
      startedAt: BASE_TIME - 60_000, // 已过 10 秒撤销窗，依然必须全额 100% 退回 500_000！
      finishAt: BASE_TIME + 120_000,
      undoUntil: BASE_TIME - 50_000,
    });

    const sentRequests: SyncCityInput[] = [];
    const syncCity = vi.fn((req: SyncCityInput): Promise<CitySyncResult> => {
      sentRequests.push(req);
      const op = req.immediateOps?.[0];
      if (op?.type === 'build_border') {
        return Promise.resolve(
          makeSyncResult({
            syncSeq: req.syncSeq + 1,
            cityInbox: {
              creditSeq: 0,
              portsVersion: 2,
              mailVersion: 0,
              adjustFlag: false,
              tollPending: 0,
            },
            immediateOpResults: [
              {
                opId: op.opId,
                type: 'build_border',
                pairId: op.pairId,
                kind: op.kind,
                status: 'cancelled',
                reasonCode: 'TAKEN_BY_NEIGHBOR',
                cancelledRefund: 500_000,
              },
            ],
          }),
        );
      }
      if (op) {
        return Promise.resolve(
          makeSyncResult({
            syncSeq: req.syncSeq + 1,
            immediateOpResults: [
              {
                opId: op.opId,
                type: op.type,
                pairId: op.pairId,
                kind: op.kind,
                status: 'accepted',
                ...(op.type === 'connect_border' ? { freezesDeadline: true } : {}),
              },
            ],
          }),
        );
      }
      return Promise.resolve(makeSyncResult({ syncSeq: req.syncSeq + 1 }));
    });

    const syncCtrl = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 3_000_000,
      creditsApplied: 0,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: storage,
      now: () => BASE_TIME,
    });

    const listBorderPorts = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        portsVersion: 2,
        runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway' as const, side: 'a' as const },
        pairs: [
          makeSamplePair({
            edge: 'E',
            ports: {
              highway: {
                cell: 100,
                everConnected: false,
                ourSide: makeSide({
                  state: 'running',
                  deadline: BASE_TIME + 7 * 86_400_000,
                  cancelledConstruction: 777,
                }),
                neighborSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
                dailyFreight: 0,
                dailyToll: 0,
              },
            },
          }),
        ],
      }),
    );

    const events: BorderUiEvent[] = [];
    const ctrl = createBorderController({
      cityId: 'p1_1',
      session,
      client: { listBorderPorts, checkBorderEdge: vi.fn() },
      syncExecutor: syncCtrl,
      storage,
      getPlayerId: () => 'player_1',
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    ctrl.subscribeUiEvents((ev) => {
      events.push(ev);
    });

    // 1. submitBuildBorder 被对手抢先 TAKEN_BY_NEIGHBOR
    const buildRes = await ctrl.submitBuildBorder({
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'highway',
      cell: 100,
      head: 'highway',
      constructionId: 777,
      schemeCost: 500_000,
      schemeFinishAt: BASE_TIME + 120_000,
    });
    expect(buildRes.ok).toBe(false);
    expect(buildRes.status).toBe('cancelled');
    expect(buildRes.reasonCode).toBe('TAKEN_BY_NEIGHBOR');

    // 本地工程已被取消且全额退回 500_000 分（3_000_000 -> 3_500_000），不重复退款
    expect(state.constructions.has(777)).toBe(false);
    expect(state.money).toBe(3_500_000);
    expect(syncCtrl.getPendingCancelledBorderConstructionIds()).toEqual([777]);

    // 发出 money_float "+¥5,000" 与 fly_to_port_and_open_g2 事件
    expect(events.filter((e) => e.kind === 'money_float')).toEqual([
      expect.objectContaining({
        kind: 'money_float',
        amount: 500_000,
        text: '+¥5,000',
        constructionId: 777,
      }),
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'fly_to_port_and_open_g2',
        pairId: 'c_1_1_1_c_1_1_2',
        portKind: 'highway',
        edge: 'E',
        cell: 100,
        reasonCode: 'TAKEN_BY_NEIGHBOR',
      }),
    );

    // 2. 下次同步（如 submitConnectBorder）自动带上 clientCancelledBorderConstructionIds: [777] 并在成功后清空
    const connectRes = await ctrl.submitConnectBorder({
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'highway',
      head: 'ramp',
      constructionId: 888,
      schemeCost: 60_000,
      schemeFinishAt: BASE_TIME + 30_000,
    });
    expect(connectRes.ok).toBe(true);
    expect(connectRes.freezesDeadline).toBe(true);
    expect(
      sentRequests.some((r) =>
        r.changes.constructionsCancel.clientCancelledBorderConstructionIds.includes(777),
      ),
    ).toBe(true);
    expect(syncCtrl.getPendingCancelledBorderConstructionIds()).toEqual([]);

    // 3. submitDemolishBorder 与 submitCancelStub 正常提交
    const demolishRes = await ctrl.submitDemolishBorder({
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'highway',
    });
    expect(demolishRes.ok).toBe(true);
    const cancelRes = await ctrl.submitCancelStub({
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'rail',
      constructionId: 901,
    });
    expect(cancelRes.ok).toBe(true);
    expect(sentRequests.at(-1)?.immediateOps?.[0]).toMatchObject({
      type: 'cancel_stub',
      constructionId: 901,
    });
  });

  it('与内存后端端到端联通：border.list、border.checkEdge 与 notify.subscribe 完整通过', async () => {
    let nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const client = createGameClient({
      callGame: (req) => server.call(req, 'openid-unit4-e2e'),
    });

    await client.enter(1);
    await client.agreePrivacy(REQUIRED_PRIVACY_VERSION);
    const preview = await client.previewSlot();
    const created = await client.createCity(preview.current.slotId, '接口测试城');
    nowMs += 1_000;

    const listRes = await client.listBorderPorts(created.city.cityId);
    expect(listRes.portsVersion).toBe(0);
    expect(listRes.pairs).toEqual([]);

    const checkRes = await client.checkBorderEdge({
      cityId: created.city.cityId,
      edge: 'E',
      kind: 'highway',
    });
    expect(checkRes.edge).toBe('E');
    expect(checkRes.kind).toBe('highway');

    const subRes = await client.subscribeNotify({
      acceptedTemplates: ['border_deadline', 'bankrupt_deadline'],
    });
    expect(subRes.quotas).toEqual({ borderDeadline: 1, bankruptDeadline: 1 });
  });

  it('首次“去接上”两段轻引导：打开可接 G2 进入 g2_button，进 G3/D4b 切换 g3_d4b_place，确认或关闭 × 完成并回写/离线登记待回写', async () => {
    const storage = makeMemoryStorage();
    const session = makeBorderTestSession({ level: 3, money: 3_500_000 });
    let isOnline = true;
    const onCompleteConnectGuide = vi.fn(() => Promise.resolve(true));
    const listBorderPorts = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        portsVersion: 1,
        runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway' as const, side: 'a' as const },
        pairs: [makeSamplePair()],
      }),
    );

    const ctrl = createBorderController({
      cityId: 'p1_1',
      session,
      client: { listBorderPorts, checkBorderEdge: vi.fn() },
      storage,
      getPlayerId: () => 'player_guide_1',
      getIsOnline: () => isOnline,
      onCompleteConnectGuide,
      now: () => BASE_TIME,
    });
    await ctrl.refreshBorderPorts();
    expect(ctrl.getFirstConnectGuideState()).toEqual({ stage: 'idle', pairId: null, kind: null });

    // 离线时打开气泡不可接，不进入 g2_button
    isOnline = false;
    expect(ctrl.openPortBubbleForGuide('c_1_1_1_c_1_1_2', 'highway', BASE_TIME).stage).toBe('idle');

    // 在线打开可接 G2 气泡 → g2_button
    isOnline = true;
    expect(ctrl.openPortBubbleForGuide('c_1_1_1_c_1_1_2', 'highway', BASE_TIME)).toEqual({
      stage: 'g2_button',
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'highway',
    });

    // 点击“去接上”进入 G3/D4b 放置模式 → g3_d4b_place
    expect(ctrl.enterConnectPlacementForGuide('c_1_1_1_c_1_1_2', 'highway')).toEqual({
      stage: 'g3_d4b_place',
      pairId: 'c_1_1_1_c_1_1_2',
      kind: 'highway',
    });

    // 主动点击关闭 × → 置 done、落本地 seen 并回调上层持久化（待回写队列由 start-flow-onboarding 统一维护）
    ctrl.dismissFirstConnectGuide();
    await Promise.resolve();
    expect(ctrl.getFirstConnectGuideState()).toEqual({ stage: 'done', pairId: null, kind: null });
    expect(ctrl.shouldShowFirstConnectStubGuide()).toBe(false);
    expect(onCompleteConnectGuide).toHaveBeenCalledTimes(1);

    // 另一玩家退出接线模式或切换至禁用线头时退回 idle 且不误标已完成
    const storage2 = makeMemoryStorage();
    const onComplete2 = vi.fn(() => Promise.resolve(false));
    const ctrl2 = createBorderController({
      cityId: 'p2_1',
      session,
      client: { listBorderPorts, checkBorderEdge: vi.fn() },
      storage: storage2,
      getPlayerId: () => 'player_guide_2',
      getIsOnline: () => isOnline,
      onCompleteConnectGuide: onComplete2,
      now: () => BASE_TIME,
    });
    isOnline = true;
    await ctrl2.refreshBorderPorts();
    expect(ctrl2.openPortBubbleForGuide('c_1_1_1_c_1_1_2', 'highway', BASE_TIME).stage).toBe(
      'g2_button',
    );
    expect(ctrl2.enterConnectPlacementForGuide('c_1_1_1_c_1_1_2', 'highway').stage).toBe(
      'g3_d4b_place',
    );

    // 退出接线模式退回 idle，不标 done、不写本地 seen
    ctrl2.resetFirstConnectGuideToIdle();
    expect(ctrl2.getFirstConnectGuideState()).toEqual({ stage: 'idle', pairId: null, kind: null });
    expect(ctrl2.shouldShowFirstConnectStubGuide()).toBe(true);
    expect(onComplete2).not.toHaveBeenCalled();

    // 再次进入 g2_button 后切到不可接/离线线头 → 自动退回 idle
    expect(ctrl2.openPortBubbleForGuide('c_1_1_1_c_1_1_2', 'highway', BASE_TIME).stage).toBe(
      'g2_button',
    );
    isOnline = false;
    expect(ctrl2.openPortBubbleForGuide('c_1_1_1_c_1_1_2', 'highway', BASE_TIME).stage).toBe(
      'idle',
    );
    expect(ctrl2.shouldShowFirstConnectStubGuide()).toBe(true);

    // 离线点击关闭 ×：落本地 seen 并统一交由 onCompleteConnectGuide 决定待回写
    ctrl2.dismissFirstConnectGuide();
    expect(ctrl2.shouldShowFirstConnectStubGuide()).toBe(false);
    expect(onComplete2).toHaveBeenCalledTimes(1);
  });
});
