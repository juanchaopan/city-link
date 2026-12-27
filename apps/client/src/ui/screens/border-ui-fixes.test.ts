import type {
  BorderCheckEdgeResult,
  BorderPairView,
  CitySyncResult,
  EdgeDirection,
  ImmediateOpResult,
  MailItem,
} from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  listRoadSegments,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertFacility,
  upsertRailSegment,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBorderController } from '../../game/border-controller';
import {
  makeMemoryTestStorage,
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
} from '../../game/border-test-helpers';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createMailController } from '../../game/mail-controller';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { createSyncController } from '../../game/sync-controller';
import type { SyncCityInput } from '../../net/game-client';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createCityEndedScreen, createCityScreen } from './city-screen';
import type { UiLayoutMetrics } from './types';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const NOW_MS = 1_730_000_000_000;
const DAY_MS = 86_400_000;

function makeFlatTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 404,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: new Uint8Array(golden.heights.length),
    surface: new Uint8Array(golden.surface.length),
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'city_self',
      name: '青川市',
      nameStatus: 'approved',
      regionId: 'r1',
      regionName: '青川地区',
      countryId: 'c1',
      countryName: '华夏国',
      slotId: 'slot_self',
      slotX: 1,
      slotY: 1,
      climate: 'temperate',
      level: 7,
      xp: 0,
      xpTotal: 0,
      money: 8_000_000,
      pendingCredits: [],
      creditsApplied: 0,
      syncSeq: 1,
      protectedUntil: 0,
      createdAt: NOW_MS,
      clockOrigin: NOW_MS,
      terrainFileId: 't_self',
      terrainCacheKey: 't_self',
      terrainVersion: 1,
    },
    sessionId: 'sess_1',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money: 8_000_000,
    displayMoney: 8_000_000,
    logicalMoney: 8_000_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 100,
    satisfactionTier: 'good',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[7],
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'ready',
    clockNowMs: NOW_MS,
    ...overrides,
  };
}

function makeSyncResult(
  syncSeq: number,
  immediateOpResults: readonly ImmediateOpResult[] = [],
): CitySyncResult {
  return {
    serverTime: NOW_MS,
    syncSeq,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: {
      creditSeq: 0,
      portsVersion: 2,
      mailVersion: 0,
      adjustFlag: false,
      tollPending: 0,
    },
    newCredits: [],
    adResults: [],
    freeGrantRemaining: {},
    gameDate: 1,
    immediateOpResults: [...immediateOpResults],
    syncIntervalSec: 120,
  };
}

describe('核实 #1 / #2 / #14 / #15 / #18 客户端 UI 与建造宿主边界回归测试', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('核实 #1：原子同批上送 + 拒绝/断网立即完整回滚 CitySimState 与资金且不污染离线队列', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      level: 7,
      money: 8_000_000,
      enableHourlyPipeline: false,
    });
    // 主路网 + 匝道让高速从 (249, 100) 拖到 (255, 100) 满足主片连通
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(245, 100),
        tileIndexOf(246, 100),
        tileIndexOf(247, 100),
        tileIndexOf(248, 100),
      ],
      status: 'active',
    });
    upsertFacility(state, {
      id: 50,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 248,
      anchorY: 99,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    const roadsCountBefore = listRoadSegments(state).length;
    const moneyBefore = state.money;

    const storage = makeMemoryTestStorage();
    let rejectNextMode: 'rejected' | 'network' = 'rejected';
    const syncCalls: SyncCityInput[] = [];
    const syncCtrl = createSyncController({
      cityId: 'city_self',
      sessionId: 'sess_1',
      syncSeq: 1,
      money: moneyBefore,
      creditsApplied: 0,
      client: {
        syncCity: vi.fn((req: SyncCityInput) => {
          syncCalls.push(req);
          if (rejectNextMode === 'network') {
            return Promise.reject(new Error('timeout'));
          }
          return Promise.resolve(
            makeSyncResult(
              req.syncSeq + 1,
              (req.immediateOps ?? []).map((op) => ({
                opId: op.opId,
                type: op.type,
                pairId: op.pairId,
                kind: op.kind,
                status: 'rejected',
                reasonCode: 'NEIGHBOR_PROTECTED',
              })),
            ),
          );
        }),
        listCredits: vi.fn(),
      },
      kvStorage: storage,
      now: () => NOW_MS,
    });

    const checkBorderEdge = vi.fn(
      ({ edge, kind }: { readonly edge: EdgeDirection; readonly kind: 'highway' | 'rail' }) =>
        Promise.resolve<BorderCheckEdgeResult>({
          serverTime: NOW_MS,
          edge,
          kind,
          pairId: `pair_${edge}`,
          allowed: true,
          allowedCellRanges: [{ start: 10, end: 240 }],
        }),
    );

    const borderController = createBorderController({
      cityId: 'city_self',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({ serverTime: NOW_MS, portsVersion: 1, runningPort: null, pairs: [] }),
        ),
        checkBorderEdge,
      },
      syncExecutor: syncCtrl,
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
      now: () => NOW_MS,
    });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController,
      getBuildSyncSink: () => syncCtrl,
      frozenSim: true,
      now: () => NOW_MS,
    });

    const host = screen.buildHost;
    expect(host).toBeDefined();
    if (!host) return;

    // 1. 拖高速到东边 (255, 100)，确认后被服务端 rejected(NEIGHBOR_PROTECTED) -> 必须完整回滚！
    host.buildController.selectTool('highway');
    host.buildController.beginStroke(250, 100);
    host.buildController.updateStroke(255, 100);
    host.buildController.endStroke();
    await vi.waitFor(() => {
      const btn = findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer | null;
      expect(btn?.enabled).toBe(true);
    });

    pressButton(findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer);
    await vi.waitFor(() => {
      expect(syncCalls).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 10));

    // 单批同时含 roadsUpsert 与 build_border immediateOp，被拒后本地状态与资金完整回滚且离线队列为 0
    expect(syncCalls[0]?.changes.roadsUpsert.length).toBeGreaterThan(0);
    expect(syncCalls[0]?.immediateOps).toHaveLength(1);
    expect(listRoadSegments(session.getState())).toHaveLength(roadsCountBefore);
    expect(session.getState().money).toBe(moneyBefore);
    expect(syncCtrl.getStatus().money).toBe(moneyBefore);
    expect(syncCtrl.getStatus().pendingBatchCount).toBe(0);

    // 2. 再次拖拽并模拟断网/超时抛错 -> 同样完整回滚且不污染离线队列
    rejectNextMode = 'network';
    host.buildController.beginStroke(250, 100);
    host.buildController.updateStroke(255, 100);
    host.buildController.endStroke();
    await vi.waitFor(() => {
      const btn = findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer | null;
      expect(btn?.enabled).toBe(true);
    });
    pressButton(findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer);
    await vi.waitFor(() => {
      expect(syncCalls).toHaveLength(2);
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(listRoadSegments(session.getState())).toHaveLength(roadsCountBefore);
    expect(session.getState().money).toBe(moneyBefore);
    expect(syncCtrl.getStatus().pendingBatchCount).toBe(0);

    screen.destroy();
    borderController.dispose();
    syncCtrl.dispose();
  });

  it('核实 #14：角落拖拽优先真实触边（不误取 detectNearBorderEdges[0]）且退/切工具清理 checkEdge 缓存', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      level: 7,
      money: 8_000_000,
      enableHourlyPipeline: false,
    });
    const storage = makeMemoryTestStorage();
    const checkedEdges: EdgeDirection[] = [];
    const checkBorderEdge = vi.fn(
      ({ edge, kind }: { readonly edge: EdgeDirection; readonly kind: 'highway' | 'rail' }) => {
        checkedEdges.push(edge);
        return Promise.resolve<BorderCheckEdgeResult>({
          serverTime: NOW_MS,
          edge,
          kind,
          pairId: `pair_${edge}`,
          allowed: true,
          allowedCellRanges: [{ start: 4, end: 251 }],
        });
      },
    );

    const borderController = createBorderController({
      cityId: 'city_self',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({ serverTime: NOW_MS, portsVersion: 1, runningPort: null, pairs: [] }),
        ),
        checkBorderEdge,
      },
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
      now: () => NOW_MS,
    });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController,
      frozenSim: true,
      now: () => NOW_MS,
    });
    const host = screen.buildHost;
    expect(host).toBeDefined();
    if (!host) return;

    // 在 NE 角落（y=5 同时距离 N 边 <= 8 格）拖到东边 (255, 5)：必须查询 E 边而不是 N 边
    host.buildController.selectTool('highway');
    host.buildController.beginStroke(250, 5);
    host.buildController.updateStroke(255, 5);
    host.buildController.endStroke();
    await vi.waitFor(() => {
      expect(checkedEdges).toContain('E');
    });
    expect(checkedEdges.at(-1)).toBe('E');
    expect(borderController.getCachedEdgeCheck('E', 'highway')).not.toBeNull();

    // 切工具/打开托盘后，checkEdge 缓存必须清空
    host.openTray();
    expect(borderController.getCachedEdgeCheck('E', 'highway')).toBeNull();

    // 重新选工具并按返回键离开建造模式，缓存同样清空
    host.buildController.selectTool('highway');
    await borderController.checkEdgeForStroke('E', 'highway');
    expect(borderController.getCachedEdgeCheck('E', 'highway')).not.toBeNull();
    pressButton(findByLabel(screen.view, 'build-mode-back') as ButtonContainer);
    expect(borderController.getCachedEdgeCheck('E', 'highway')).toBeNull();

    screen.destroy();
    borderController.dispose();
  });

  it('核实 #15：K1 城市结束画面对 border_deadline 展示中文原因“邻居的线头 7 天没接上”', () => {
    const state: CityEndedScreenState = {
      screen: 'city_ended',
      endedCity: {
        cityId: 'c_ended',
        name: '旧港市',
        endReason: 'border_deadline',
        endedAt: NOW_MS,
      },
      loadingNewCity: false,
      errorText: null,
    };
    const endedView = createCityEndedScreen(METRICS, state, {
      onStartNewCity: () => undefined,
    });
    const texts = collectTexts(endedView.view).join(' ');
    expect(texts).toContain('邻居的线头 7 天没接上');
    endedView.destroy();
  });

  it('核实 #18：H2 点击仅有 payload.pairId + kind 的 neighbor_connected 通知信按 borderController 反查坐标关箱飞镜头', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      level: 4,
      money: 5_000_000,
      enableHourlyPipeline: false,
    });
    const storage = makeMemoryTestStorage();
    const pairE: BorderPairView = makeTestBorderPair({
      pairId: 'pair_e_connected',
      edge: 'E',
      ports: {
        rail: makeTestBorderPort({
          cell: 120,
          ourSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
      },
    });
    const borderController = createBorderController({
      cityId: 'city_self',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            portsVersion: 1,
            runningPort: null,
            pairs: [pairE],
          }),
        ),
        checkBorderEdge: vi.fn(),
      },
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
      now: () => NOW_MS,
    });
    await borderController.refreshBorderPorts();

    // 仅带 pairId + kind（不带 edge/cell/targetX/targetY）的 neighbor_connected 通知信
    const noticeItem: MailItem = {
      id: 'm_connected_pair_only',
      category: 'notice',
      kind: 'neighbor_connected',
      payload: { pairId: 'pair_e_connected', kind: 'rail', neighborName: '云港市' },
      createdAt: NOW_MS - 10_000,
      expiresAt: NOW_MS + 7 * DAY_MS,
      readAt: null,
      resolvedAt: null,
      rewardClaimed: false,
    };
    const mailController = createMailController({
      session,
      client: {
        listMails: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            mailVersion: 1,
            pendingCount: 0,
            unreadNoticeCount: 1,
            items: [noticeItem],
          }),
        ),
        markMailsRead: vi.fn(({ mailIds }: { readonly mailIds: readonly string[] }) =>
          Promise.resolve({
            serverTime: NOW_MS,
            mailVersion: 2,
            updatedIds: [...mailIds],
          }),
        ),
        claimMailReward: vi.fn(),
      },
      getIsOnline: () => true,
      now: () => NOW_MS,
    });
    await mailController.refreshMails(NOW_MS);

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController,
      mailController,
      frozenSim: true,
      now: () => NOW_MS,
    });

    screen.openMailScreen('notice');
    expect(findByLabel(screen.view, 'mail-fullscreen-content')).not.toBeNull();
    pressButton(
      findByLabel(screen.view, 'mail-notice-btn-m_connected_pair_only') as ButtonContainer,
    );
    // 反查到坐标后自动关闭站内信整屏并飞镜头
    expect(findByLabel(screen.view, 'mail-fullscreen-content')).toBeNull();

    screen.destroy();
    mailController.dispose();
    borderController.dispose();
  });

  it('核实 #1 / #2（UI 桥接）：多口拆除合包进单次 city.sync 不撞冲突，D8 取消冻结接线工程不误发 cancel_stub', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      level: 7,
      money: 8_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();

    // 同一框选区域内放一条贴东边高速 (255, 100) 和一条贴东边铁路 (255, 102)
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(249, 100), tileIndexOf(250, 100), tileIndexOf(251, 100)],
      status: 'active',
    });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: [tileIndexOf(253, 100), tileIndexOf(254, 100), tileIndexOf(255, 100)],
      status: 'active',
    });
    upsertRailSegment(state, {
      id: 40,
      tiles: [tileIndexOf(253, 102), tileIndexOf(254, 102), tileIndexOf(255, 102)],
      length: 3,
    });
    // 另外造一个正在进行的接线工程（constructionId = 701, 挂在西边 frozen 接口）
    upsertFacility(state, {
      id: 700,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 0,
      anchorY: 120,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: NOW_MS - 5_000,
      finishAt: NOW_MS + 60_000,
    });
    state.constructions.set(701, {
      id: 701,
      objectId: 700,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: NOW_MS - 5_000,
      finishAt: NOW_MS + 60_000,
      undoUntil: NOW_MS + 5_000,
      paid: 200_000,
    });

    const pairE: BorderPairView = makeTestBorderPair({
      pairId: 'pair_e_multi',
      edge: 'E',
      ports: {
        highway: makeTestBorderPort({
          cell: 100,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
        rail: makeTestBorderPort({
          cell: 102,
          everConnected: true,
          ourSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
          neighborSide: makeTestBorderSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
      },
    });
    const pairW: BorderPairView = makeTestBorderPair({
      pairId: 'pair_w_frozen',
      edge: 'W',
      ports: {
        highway: makeTestBorderPort({
          cell: 120,
          ourSide: makeTestBorderSide({
            head: 'ramp',
            state: 'frozen',
            connectConstruction: 701,
            connectFinish: NOW_MS + 60_000,
          }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
      },
    });

    const storage = makeMemoryTestStorage();
    const syncCalls: SyncCityInput[] = [];
    const syncCtrl = createSyncController({
      cityId: 'city_self',
      sessionId: 'sess_1',
      syncSeq: 10,
      money: 8_000_000,
      creditsApplied: 0,
      client: {
        syncCity: vi.fn((req: SyncCityInput) => {
          syncCalls.push(req);
          return Promise.resolve(
            makeSyncResult(
              req.syncSeq + 1,
              (req.immediateOps ?? []).map((op) => ({
                opId: op.opId,
                type: op.type,
                pairId: op.pairId,
                kind: op.kind,
                status: 'accepted',
              })),
            ),
          );
        }),
        listCredits: vi.fn(),
      },
      kvStorage: storage,
      now: () => NOW_MS,
    });

    const borderController = createBorderController({
      cityId: 'city_self',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            portsVersion: 2,
            runningPort: null,
            pairs: [pairE, pairW],
          }),
        ),
        checkBorderEdge: vi.fn(),
      },
      syncExecutor: syncCtrl,
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
      now: () => NOW_MS,
    });
    await borderController.refreshBorderPorts();

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController,
      getBuildSyncSink: () => syncCtrl,
      frozenSim: true,
      now: () => NOW_MS,
    });
    const host = screen.buildHost;
    expect(host).toBeDefined();
    if (!host) return;

    const triggerHold = (node: Container) => {
      const evt = {
        pointerId: 1,
        global: { x: 100, y: 100 },
        stopPropagation: () => undefined,
      } as unknown as FederatedPointerEvent;
      node.emit('pointerdown', evt);
      host.tickFrame(1_200);
      node.emit('pointerup', evt);
    };

    // 1. 框选同时影响东边高速+铁路两个接口，长按拆除 -> 仅发 1 次 city.sync 且 immediateOps 含 2 条 demolish_border
    host.buildController.selectTool('demolish');
    host.buildController.selectDemolishRect({ x0: 254, y0: 100, x1: 255, y1: 102 });
    const demolishHoldBtn = findByLabel(screen.view, 'demolish-hold-confirm-button');
    expect(demolishHoldBtn).not.toBeNull();
    if (!demolishHoldBtn) return;
    triggerHold(demolishHoldBtn);
    await vi.waitFor(() => {
      expect(syncCalls).toHaveLength(1);
    });
    expect(syncCalls[0]?.immediateOps).toHaveLength(2);
    expect(syncCalls[0]?.immediateOps?.map((op) => op.type)).toEqual([
      'demolish_border',
      'demolish_border',
    ]);
    expect(syncCtrl.getStatus().pendingBatchCount).toBe(0);

    // 2. 退出拆除模式，点西边冻结中的接线匝道工地 (0, 120) -> 长按 D8 取消 -> 走 constructionsCancel.cancelledIds 且无 cancel_stub
    host.buildController.exitBuildMode();
    expect(host.openInspectBubbleAtTile(tileIndexOf(0, 120))).toBe(true);
    const cancelHoldBtn = findByLabel(screen.view, 'construction-cancel-hold-button');
    expect(cancelHoldBtn).not.toBeNull();
    if (!cancelHoldBtn) return;
    triggerHold(cancelHoldBtn);
    await vi.waitFor(() => {
      expect(syncCalls).toHaveLength(2);
    });
    expect(syncCalls[1]?.immediateOps).toBeUndefined();
    expect(syncCalls[1]?.changes.constructionsCancel.cancelledIds).toContain(701);

    screen.destroy();
    borderController.dispose();
    syncCtrl.dispose();
  });
});
