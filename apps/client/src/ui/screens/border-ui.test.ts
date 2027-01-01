import type {
  BorderCheckEdgeResult,
  BorderPairView,
  BorderPortView,
  CitySyncResult,
  EdgeDirection,
  ImmediateOpResult,
  MailItem,
  NotifyTemplate,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  type DemolishPreview,
  SIM_MAP_SIZE,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBorderController, type BorderSyncExecutor } from '../../game/border-controller';
import type { BorderDemolishImpact } from '../../game/border-preview';
import { selectBorderPortDisplayItem } from '../../game/border-selectors';
import {
  makeMemoryTestStorage,
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
} from '../../game/border-test-helpers';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createMailController } from '../../game/mail-controller';
import { createNotifySubscribeController } from '../../game/notify-subscribe';
import type { CityScreenState } from '../../game/start-flow';
import type { LocalSyncInput } from '../../game/sync-controller';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createBorderPortBubbleContent } from './border-bubbles';
import { createConstructionBubbleContent } from './build-bubbles';
import { createCityHud, resolveProtectionDaysLeft } from './city-hud';
import { createCityScreen } from './city-screen';
import { createDemolishBubbleContent } from './demolish-bubble';
import { createMailScreenContent } from './mail-screen';
import { createSubscribePromptOverlay } from './subscribe-prompt';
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
const HOUR_MS = 3_600_000;

const makeMemoryStorage = makeMemoryTestStorage;
const makeSide = makeTestBorderSide;

function makeTerrain(): TerrainData {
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
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makePort(cell: number, overrides: Partial<BorderPortView> = {}): BorderPortView {
  return makeTestBorderPort({
    cell,
    ourSide: makeSide(),
    neighborSide: makeSide(),
    ...overrides,
  });
}

function makePair(edge: EdgeDirection, overrides: Partial<BorderPairView> = {}): BorderPairView {
  return makeTestBorderPair({
    pairId: `pair_${edge}`,
    edge,
    neighborSlotId: `slot_${edge}`,
    neighborCityId: `city_${edge}`,
    neighborName: '云港市',
    neighborAvatarId: 2,
    neighborProtectedUntil: 0,
    ports: {},
    ...overrides,
  });
}

function makeSyncResult(immediateOpResults: readonly ImmediateOpResult[]): CitySyncResult {
  return {
    serverTime: NOW_MS,
    syncSeq: 2,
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

function mustFind<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected node not found: ${label}`);
  }
  return value;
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
      level: 4,
      xp: 0,
      xpTotal: 0,
      money: 5_000_000,
      pendingCredits: [],
      creditsApplied: 0,
      syncSeq: 1,
      protectedUntil: NOW_MS + 3 * DAY_MS,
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
    money: 5_000_000,
    displayMoney: 5_000_000,
    logicalMoney: 5_000_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 3,
    population: 100,
    satisfactionTier: 'good',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[4],
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'ready',
    clockNowMs: NOW_MS,
    ...overrides,
  };
}

function makeBaseDemolishPreview(canConfirm = true): DemolishPreview {
  return {
    valid: true,
    canAfford: true,
    canConfirm,
    totalCost: 0,
    shortfall: 0,
    undoWindowSec: 10,
    roadSegmentIds: [1],
    roadSections: [{ roadId: 1, startIndex: 0, endIndex: 0, tiles: [10] }],
    facilityIds: [],
    buildingIds: [],
    disconnectedBuildingIds: [],
    disconnectedBuildingCount: 0,
    disconnectedPopulation: 0,
    demolishedBuildingPopulation: 0,
    totalAffectedPopulation: 0,
    suspendedTransitLineIds: [],
    railSections: [],
    transitLineIds: [],
    blockingStationIds: [],
  };
}

function emitPointer(node: Container, eventName: string, pointerId = 1): void {
  const evt = {
    pointerId,
    global: { x: 100, y: 100 },
    stopPropagation: () => undefined,
  } as unknown as FederatedPointerEvent;
  node.emit(eventName, evt);
}

describe('单元 5 UI 完整测试：B1 保护期 / G2-G6 气泡 / D3b-D10 交互 / H1-H2 / B5', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('B1 顶栏保护期：protectedUntil > now 显示绿色嫩芽与剩 N 天，保护期结束自动隐藏', () => {
    const terrain = makeTerrain();
    const activeState = makeCityState(terrain, { clockNowMs: NOW_MS });
    expect(resolveProtectionDaysLeft(activeState)).toBe(3);

    const hudActive = createCityHud(METRICS, activeState, {
      year: 1,
      month: 1,
      day: 1,
      hour: 14,
      minute: 0,
      isNight: false,
    });
    const sprout = mustFind(findByLabel(hudActive.view, 'city-sprout-tag'), 'city-sprout-tag');
    expect(collectTexts(sprout)).toContain('剩 3 天');

    // 保护期结束后自动归零并隐藏
    const expiredState = makeCityState(terrain, { clockNowMs: NOW_MS + 4 * DAY_MS });
    expect(resolveProtectionDaysLeft(expiredState)).toBe(0);
    const hudExpired = createCityHud(METRICS, expiredState, {
      year: 1,
      month: 1,
      day: 5,
      hour: 14,
      minute: 0,
      isNight: false,
    });
    expect(findByLabel(hudExpired.view, 'city-sprout-tag')).toBeNull();
  });

  it('G2 / G2a / G2b / G2c / G5 / G6 边界接口气泡与首次“去接上”一步引导', () => {
    const pair = makePair('N');
    const baseCtx = {
      nowMs: NOW_MS,
      cityLevel: 4,
      isOnline: true,
      hasSeenFirstConnectGuide: false,
    };

    // 1. G2 正常倒计时 + 首次一步引导
    const g2Item = selectBorderPortDisplayItem(
      pair,
      'rail',
      makePort(120, {
        ourSide: makeSide({ state: 'running', deadline: NOW_MS + 5 * DAY_MS }),
        neighborSide: makeSide({ head: 'rail' }),
      }),
      baseCtx,
    );
    const onConnect = vi.fn();
    const onDismissGuide = vi.fn();
    const g2 = createBorderPortBubbleContent(g2Item, {
      onPressConnect: onConnect,
      onDismissFirstConnectGuide: onDismissGuide,
    });
    expect(g2.content.label).toBe('border-bubble-g2');
    expect(findByLabel(g2.content, 'border-first-connect-guide')).not.toBeNull();
    expect(collectTexts(g2.content)).toContain('剩 5 天');
    pressButton(findByLabel(g2.content, 'border-connect-button') as ButtonContainer);
    expect(onDismissGuide).toHaveBeenCalledTimes(1);
    expect(onConnect).toHaveBeenCalledWith(g2Item);

    // 2. G2a 排队中置灰不可点；保护期后已达等级可点
    const g2aQueued = createBorderPortBubbleContent(
      selectBorderPortDisplayItem(
        pair,
        'rail',
        makePort(120, {
          ourSide: makeSide({ state: 'queued', waitingReason: 'queued' }),
          neighborSide: makeSide({ head: 'rail' }),
        }),
        { ...baseCtx, hasSeenFirstConnectGuide: true },
      ),
    );
    expect(g2aQueued.content.label).toBe('border-bubble-g2a');
    expect(
      (findByLabel(g2aQueued.content, 'border-connect-button') as ButtonContainer).enabled,
    ).toBe(false);

    const g2aProt = createBorderPortBubbleContent(
      selectBorderPortDisplayItem(
        pair,
        'highway',
        makePort(120, {
          ourSide: makeSide({ state: 'waiting', waitingReason: 'protection' }),
          neighborSide: makeSide({ head: 'highway' }),
        }),
        { ...baseCtx, hasSeenFirstConnectGuide: true },
      ),
    );
    expect(collectTexts(g2aProt.content)).toContain('保护期后');
    expect((findByLabel(g2aProt.content, 'border-connect-button') as ButtonContainer).enabled).toBe(
      true,
    );

    // 3. G2b 已开工冻结（无“去接上”按钮）
    const g2b = createBorderPortBubbleContent(
      selectBorderPortDisplayItem(
        pair,
        'rail',
        makePort(120, {
          ourSide: makeSide({
            state: 'frozen',
            since: NOW_MS - 300_000,
            connectFinish: NOW_MS + 300_000,
            connectConstruction: 88,
          }),
          neighborSide: makeSide({ head: 'rail' }),
        }),
        baseCtx,
      ),
      {},
      { nowMs: NOW_MS },
    );
    expect(g2b.content.label).toBe('border-bubble-g2b');
    expect(findByLabel(g2b.content, 'border-connect-button')).toBeNull();
    expect(collectTexts(g2b.content)).toContain('期限已冻结');

    // 4. G2c 没网置灰带断网图标
    const g2c = createBorderPortBubbleContent(
      selectBorderPortDisplayItem(
        pair,
        'rail',
        makePort(120, {
          ourSide: makeSide({ state: 'running', deadline: NOW_MS + 9 * HOUR_MS }),
          neighborSide: makeSide({ head: 'rail' }),
        }),
        { ...baseCtx, isOnline: false },
      ),
    );
    expect(g2c.content.label).toBe('border-bubble-g2c');
    expect(findByLabel(g2c.content, 'border-connect-offline-badge')).not.toBeNull();
    expect((findByLabel(g2c.content, 'border-connect-button') as ButtonContainer).enabled).toBe(
      false,
    );

    // 5. G5 已接好（货量 + “过路”过路费，无断开按钮）
    const g5 = createBorderPortBubbleContent(
      selectBorderPortDisplayItem(
        pair,
        'highway',
        makePort(120, {
          ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          dailyFreight: 340,
          dailyToll: 0,
        }),
        baseCtx,
      ),
    );
    expect(g5.content.label).toBe('border-bubble-g5');
    expect(collectTexts(g5.content).join(' ')).toContain('340');
    expect(collectTexts(g5.content).join(' ')).toContain('过路');
    expect(findByLabel(g5.content, 'border-connect-button')).toBeNull();

    // 6. G6 你修出去对空白 + 旧线头
    const emptyPair = makePair('S', {
      neighborCityId: null,
      neighborName: null,
      neighborAvatarId: null,
    });
    const g6Empty = createBorderPortBubbleContent(
      selectBorderPortDisplayItem(
        emptyPair,
        'rail',
        makePort(100, {
          everConnected: true,
          ourSide: makeSide({ head: 'rail' }),
        }),
        baseCtx,
      ),
    );
    expect(g6Empty.content.label).toBe('border-bubble-g6');
    expect(collectTexts(g6Empty.content)).toContain('空白位置，有人入住、过了保护期后算请求');
  });

  it('D10 拆除边界段：三类拆后结果图、1 秒长按确认与断网置灰，及 D8 边界线头断网置灰', () => {
    const preview = makeBaseDemolishPreview(true);
    const makeImpact = (
      outcomeKind: BorderDemolishImpact['affectedPorts'][number]['outcomeKind'],
      blockedByOffline = false,
    ): BorderDemolishImpact => ({
      affectsBorderPort: true,
      requiresHold1s: true,
      requiresOnline: true,
      canConfirm: !blockedByOffline,
      blockedByOffline,
      affectedPorts: [
        {
          pairId: 'pair_N',
          edge: 'N',
          kind: 'highway',
          cell: 120,
          tileIndex: 120,
          neighborName: '北岭',
          outcomeKind,
          borderSegmentRemoved: true,
          disconnectedOnly: false,
          summaryText:
            outcomeKind === 'neighbor_request_7d'
              ? '拆后你这边将亮起 7 天接线期限'
              : outcomeKind === 'port_disappears'
                ? '拆后该边界接口将消失'
                : '对方正在接通，对方完工后需接回',
        },
      ],
    });

    // 三类结果图
    const onConfirm7d = vi.fn();
    const b7d = createDemolishBubbleContent(preview, null, onConfirm7d, {
      borderImpact: makeImpact('neighbor_request_7d'),
    });
    expect(findByLabel(b7d.content, 'demolish-border-outcome-neighbor_request_7d')).not.toBeNull();
    const hold7d = mustFind(b7d.hold, 'b7d.hold');
    const holdNode = mustFind(
      findByLabel(b7d.content, 'demolish-hold-confirm-button'),
      'demolish-hold-confirm-button',
    );
    emitPointer(holdNode, 'pointerdown', 7);
    hold7d.step(500);
    expect(onConfirm7d).not.toHaveBeenCalled();
    hold7d.step(550);
    expect(onConfirm7d).toHaveBeenCalledTimes(1);

    const bDisappear = createDemolishBubbleContent(preview, null, vi.fn(), {
      borderImpact: makeImpact('port_disappears'),
    });
    expect(
      findByLabel(bDisappear.content, 'demolish-border-outcome-port_disappears'),
    ).not.toBeNull();

    const bConnecting = createDemolishBubbleContent(preview, null, vi.fn(), {
      borderImpact: makeImpact('neighbor_connecting'),
    });
    expect(
      findByLabel(bConnecting.content, 'demolish-border-outcome-neighbor_connecting'),
    ).not.toBeNull();

    // 断网置灰带断网图标，按满 1 秒也不触发
    const onConfirmOffline = vi.fn();
    const bOffline = createDemolishBubbleContent(preview, null, onConfirmOffline, {
      borderImpact: makeImpact('neighbor_request_7d', true),
    });
    expect(findByLabel(bOffline.content, 'demolish-offline-badge')).not.toBeNull();
    emitPointer(
      mustFind(
        findByLabel(bOffline.content, 'demolish-hold-confirm-button'),
        'demolish-hold-confirm-button',
      ),
      'pointerdown',
      8,
    );
    mustFind(bOffline.hold, 'bOffline.hold').step(1_200);
    expect(onConfirmOffline).not.toHaveBeenCalled();

    // D8 取消边界线头断网置灰
    const onCancelStub = vi.fn();
    const d8 = createConstructionBubbleContent(
      {
        kind: 'construction',
        constructionId: 501,
        objectId: 601,
        constructionKind: 'build',
        title: '高速线头',
        progress: 0.4,
        remainingMs: 300_000,
        startedAt: NOW_MS - 200_000,
        finishAt: NOW_MS + 300_000,
        undoUntil: NOW_MS - 190_000,
        paid: 50_000,
        estimatedCancelRefund: 50_000,
        canFullUndo: false,
        tileIndex: 120,
        x: 120,
        y: 0,
      },
      { onConfirmCancel: onCancelStub },
      { cancelDisabledOffline: true },
    );
    expect(findByLabel(d8.content, 'construction-cancel-offline-badge')).not.toBeNull();
    emitPointer(
      mustFind(
        findByLabel(d8.content, 'construction-cancel-hold-button'),
        'construction-cancel-hold-button',
      ),
      'pointerdown',
      9,
    );
    d8.step(1_200);
    expect(onCancelStub).not.toHaveBeenCalled();
  });

  it('完整主界面联动：G2 “去接上”进入 G3 / D4b（含 G2d 断链可点、缺钱看视频占位）、D3b/D3c 与 TAKEN_BY_NEIGHBOR 飘字飞镜头', async () => {
    const terrain = makeTerrain();
    const storage = makeMemoryStorage();
    const session = createCitySimSession({
      terrain,
      climate: 'temperate',
      money: 5_000_000,
      level: 8,
      xp: 0,
      clockOriginMs: NOW_MS,
    });

    const pairs: BorderPairView[] = [
      makePair('N', {
        neighborName: '云港市',
        ports: {
          rail: makePort(40, {
            ourSide: makeSide({ state: 'running', deadline: NOW_MS + 4 * DAY_MS }),
            neighborSide: makeSide({ head: 'rail' }),
          }),
          highway: makePort(80, {
            ourSide: makeSide({ state: 'running', deadline: NOW_MS + 3 * DAY_MS }),
            neighborSide: makeSide({ head: 'highway' }),
          }),
        },
      }),
    ];

    const checkBorderEdge = vi.fn((): Promise<BorderCheckEdgeResult> =>
      Promise.resolve({
        serverTime: NOW_MS,
        edge: 'S',
        kind: 'highway',
        pairId: 'pair_S',
        allowed: true,
        allowedCellRanges: [{ start: 20, end: 100 }],
      }),
    );
    const executeImmediateSync = vi.fn((input: LocalSyncInput): Promise<CitySyncResult> => {
      const op = input.immediateOps?.[0];
      if (op?.type === 'build_border') {
        return Promise.resolve(
          makeSyncResult([
            {
              opId: op.opId,
              type: op.type,
              pairId: op.pairId,
              kind: op.kind,
              status: 'cancelled',
              reasonCode: 'TAKEN_BY_NEIGHBOR',
              cancelledRefund: 84_000,
            },
          ]),
        );
      }
      return Promise.resolve(
        makeSyncResult(
          op
            ? [
                {
                  opId: op.opId,
                  type: op.type,
                  pairId: op.pairId,
                  kind: op.kind,
                  status: 'accepted',
                  freezesDeadline: false,
                },
              ]
            : [],
        ),
      );
    });

    const syncExecutor: BorderSyncExecutor = {
      executeImmediateSync,
      enqueueLocalChanges: vi.fn(),
      queueCancelledBorderConstructionAck: vi.fn(),
    };
    const borderController = createBorderController({
      cityId: 'city_self',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            portsVersion: 1,
            runningPort: { pairId: 'pair_N', kind: 'rail' as const, side: 'a' as const },
            pairs,
          }),
        ),
        checkBorderEdge,
      },
      syncExecutor,
      storage,
      getPlayerId: () => 'player_1',
      getIsOnline: () => true,
      now: () => NOW_MS,
    });
    await borderController.refreshBorderPorts();

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController,
      frozenSim: true,
      now: () => NOW_MS,
    });
    const host = mustFind(screen.buildHost, 'screen.buildHost');

    // 1. 打开铁路线头 G2，展示首次“去接上”第 1 段轻提示，点击“去接上”进入 G3 并切到第 2 段轻提示
    expect(screen.openBorderPortById('pair_N', 'rail')).toBe(true);
    expect(findByLabel(screen.view, 'onboarding-first-connect-g2_button')).not.toBeNull();
    pressButton(findByLabel(screen.view, 'border-connect-button') as ButtonContainer);
    expect(borderController.getFirstConnectGuideState().stage).toBe('g3_d4b_place');
    expect(findByLabel(screen.view, 'onboarding-first-connect-g3_d4b_place')).not.toBeNull();
    expect(host.buildController.getSnapshot(NOW_MS).activeTool).toBe('rail_freight_station');
    expect((screen.getBorderOverlayStats()?.railStubHighlightTileCount ?? 0) > 0).toBe(true);

    // 2. 在线头旁点放货运站（城内无路网 → G2d 断链但 ✓ 仍可点），确认提交后首次引导永久完成
    host.buildController.setRailStationAnchor(40, 0);
    const confirmBtn = findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer;
    expect(confirmBtn.enabled).toBe(true);
    pressButton(confirmBtn);
    await Promise.resolve();
    await Promise.resolve();
    expect(executeImmediateSync).toHaveBeenCalled();
    expect(borderController.shouldShowFirstConnectStubGuide()).toBe(false);

    // 3. 缺钱时打开高速线头“去接上”进入 D4b，拉两车道到线头旁，✓ 变灰且显示看视频补钱占位入口
    session.setMoney(100);
    expect(screen.openBorderPortById('pair_N', 'highway')).toBe(true);
    pressButton(findByLabel(screen.view, 'border-connect-button') as ButtonContainer);
    expect(host.buildController.getSnapshot(NOW_MS).activeTool).toBe('two_lane');
    host.buildController.beginStroke(80, 4);
    host.buildController.updateStroke(80, 1);
    host.buildController.endStroke();
    expect(findByLabel(screen.view, 'build-price-video-topup')).not.toBeNull();
    expect((findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer).enabled).toBe(
      false,
    );

    // 左上角返回回到 G2 气泡
    pressButton(findByLabel(screen.view, 'build-mode-back') as ButtonContainer);
    expect(findByLabel(screen.view, 'border-bubble-g2')).not.toBeNull();

    // 4. D3b 拖高速到南边 <= 8 格自动触发 checkBorderEdge 并在被抢先时飘 +¥N 且飞镜头打开 G2
    session.setMoney(5_000_000);
    host.buildController.selectTool('highway');
    host.buildController.beginStroke(50, 249);
    host.buildController.updateStroke(50, 255);
    host.buildController.endStroke();
    await Promise.resolve();
    expect(checkBorderEdge).toHaveBeenCalledWith({
      cityId: 'city_self',
      edge: 'S',
      kind: 'highway',
    });

    // 模拟被对方抢先（TAKEN_BY_NEIGHBOR）返回取消 + 退款，校验资金飘字与 G2 打开
    const outcome = await borderController.submitBuildBorder({
      pairId: 'pair_N',
      kind: 'rail',
      cell: 40,
      constructionId: 777,
      schemeCost: 84_000,
    });
    expect(outcome.status).toBe('cancelled');
    expect(findByLabel(screen.view, 'city-money-float-text')).not.toBeNull();
    expect(
      collectTexts(
        mustFind(findByLabel(screen.view, 'city-money-float-layer'), 'city-money-float-layer'),
      ),
    ).toContain('+¥840');
    expect(findByLabel(screen.view, 'border-bubble-g2')).not.toBeNull();

    screen.destroy();
    borderController.dispose();
  });

  it('H1 线头信“去看看”关屏飞向接口打开 G2、H2 六类邻居通知渲染与跳转、H1 领奖触发订阅授权', async () => {
    const terrain = makeTerrain();
    const storage = makeMemoryStorage();
    const session = createCitySimSession({
      terrain,
      climate: 'temperate',
      money: 5_000_000,
      level: 4,
      xp: 0,
      clockOriginMs: NOW_MS,
    });

    const pairs: BorderPairView[] = [
      makePair('N', {
        ports: {
          rail: makePort(60, {
            ourSide: makeSide({ state: 'running', deadline: NOW_MS + 5 * DAY_MS }),
            neighborSide: makeSide({ head: 'rail' }),
          }),
        },
      }),
    ];
    const borderController = createBorderController({
      cityId: 'city_self',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            portsVersion: 1,
            runningPort: { pairId: 'pair_N', kind: 'rail' as const, side: 'a' as const },
            pairs,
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

    const serverItems: MailItem[] = [
      {
        id: 'm_stub',
        category: 'pending',
        kind: 'border_stub',
        payload: {
          pairId: 'pair_N',
          kind: 'rail',
          edge: 'N',
          cell: 60,
          neighborName: '云港市',
          deadline: NOW_MS + 5 * DAY_MS,
        },
        createdAt: NOW_MS - 1_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'm_reward',
        category: 'pending',
        kind: 'level_reward',
        payload: { level: 4, money: 500_000 },
        createdAt: NOW_MS - 2_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
        rewardClaimed: false,
      },
      {
        id: 'm_moved_in',
        category: 'notice',
        kind: 'neighbor_moved_in',
        payload: {
          title: '新邻居北岭迁入',
          protectedUntil: NOW_MS + 2 * DAY_MS,
          edge: 'N',
          cell: 60,
        },
        createdAt: NOW_MS - 3_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'm_conn',
        category: 'notice',
        kind: 'neighbor_connected',
        payload: { title: '云港市接好了你的铁路', targetX: 60, targetY: 0 },
        createdAt: NOW_MS - 4_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'm_removed',
        category: 'notice',
        kind: 'neighbor_removed',
        payload: { title: '邻居拆掉了边界段' },
        createdAt: NOW_MS - 5_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'm_ended',
        category: 'notice',
        kind: 'neighbor_ended',
        payload: { title: '相邻城市已结束' },
        createdAt: NOW_MS - 6_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'm_legacy',
        category: 'notice',
        kind: 'legacy_stub_started',
        payload: { title: '旧线头开始算请求' },
        createdAt: NOW_MS - 7_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'm_prot_end',
        category: 'notice',
        kind: 'protection_ending',
        payload: { title: '保护期明天结束' },
        createdAt: NOW_MS - 8_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
    ];

    const rewardItem = mustFind(serverItems[1], 'serverItems[1]');
    const mailController = createMailController({
      session,
      client: {
        listMails: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            mailVersion: 1,
            pendingCount: 2,
            unreadNoticeCount: 6,
            items: serverItems,
          }),
        ),
        markMailsRead: vi.fn(({ mailIds }: { readonly mailIds: readonly string[] }) =>
          Promise.resolve({
            serverTime: NOW_MS,
            mailVersion: 2,
            updatedIds: [...mailIds],
          }),
        ),
        claimMailReward: vi.fn(() =>
          Promise.resolve({
            serverTime: NOW_MS,
            mailVersion: 3,
            alreadyClaimed: false,
            credit: {
              id: 'cr_1',
              seq: 1,
              source: 'level_reward' as const,
              sourceId: 'm_reward',
              amount: 500_000,
              gameDate: 1,
              createdAt: NOW_MS,
            },
            mail: { ...rewardItem, resolvedAt: NOW_MS, rewardClaimed: true },
          }),
        ),
      },
      getIsOnline: () => true,
      now: () => NOW_MS,
    });
    await mailController.refreshMails(NOW_MS);

    const requestSub = vi.fn((tpls: readonly NotifyTemplate[]) => Promise.resolve(tpls));
    const subscribeNotify = vi.fn(() =>
      Promise.resolve({
        serverTime: NOW_MS,
        quotas: { borderDeadline: 1, bankruptDeadline: 1 },
      }),
    );
    const notifySubscribeController = createNotifySubscribeController({
      requestSubscribeMessage: requestSub,
      client: { subscribeNotify },
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
    });

    // 验证 H2 六类通知全部渲染（含 neighbor_moved_in 保护期说明）
    const mailView = createMailScreenContent(
      METRICS,
      mailController.getMailViewModel(NOW_MS),
      {
        onClaimReward: () => undefined,
        onPressDoubleReward: () => undefined,
        onPressBorderStub: () => undefined,
        onRespondFriendRequest: () => undefined,
        onPressNotice: () => undefined,
        onRetry: () => undefined,
      },
      NOW_MS,
    );
    mailView.setActiveTab('notice');
    const noticeTexts = collectTexts(mailView.view).join(' ');
    expect(noticeTexts).toContain('保护期剩 2 天');
    expect(noticeTexts).toContain('云港市接好了你的铁路');
    expect(noticeTexts).toContain('邻居拆掉了边界段');
    expect(noticeTexts).toContain('相邻城市已结束');
    expect(noticeTexts).toContain('旧线头开始算请求');
    expect(noticeTexts).toContain('保护期明天结束');
    mailView.destroy();

    // 在主界面打开站内信：先领升级奖励触发订阅，再点线头信“去看看”关闭整屏并打开 G2
    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController,
      mailController,
      notifySubscribeController,
      frozenSim: true,
      now: () => NOW_MS,
    });
    screen.openMailScreen('pending');
    pressButton(findByLabel(screen.view, 'mail-reward-claim-m_reward') as ButtonContainer);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(requestSub).toHaveBeenCalledTimes(1);
    expect(subscribeNotify).toHaveBeenCalledTimes(1);

    pressButton(findByLabel(screen.view, 'mail-stub-goto-m_stub') as ButtonContainer);
    expect(findByLabel(screen.view, 'mail-fullscreen-content')).toBeNull();
    expect(findByLabel(screen.view, 'border-bubble-g2')).not.toBeNull();

    // H2 带坐标通知点选关屏并飞向接口
    screen.openMailScreen('notice');
    pressButton(findByLabel(screen.view, 'mail-notice-btn-m_moved_in') as ButtonContainer);
    expect(findByLabel(screen.view, 'mail-fullscreen-content')).toBeNull();

    screen.destroy();
    mailController.dispose();
    borderController.dispose();
  });

  it('B5 微信订阅授权卡片：默认双选、切换勾选与“不再询问”、允许与取消回调', () => {
    const onAllow = vi.fn();
    const onCancel = vi.fn();
    const prompt = createSubscribePromptOverlay({
      metrics: METRICS,
      onAllow,
      onCancel,
    });

    const texts = collectTexts(prompt.view);
    expect(texts).toContain('城市首席规划师 申请');
    expect(texts).toContain('向你发送下列消息');
    expect(texts).toContain('邻居的线头等你接上');
    expect(texts).toContain('破产保护快到期');
    expect(prompt.getSelectedTemplates()).toEqual(['border_deadline', 'bankrupt_deadline']);
    expect(prompt.isAlwaysKeepChecked()).toBe(false);

    // 取消勾选破产保护，勾选“总是保持以上选择”，点击允许
    pressButton(
      findByLabel(prompt.view, 'subscribe-template-bankrupt_deadline') as ButtonContainer,
    );
    pressButton(findByLabel(prompt.view, 'subscribe-always-keep') as ButtonContainer);
    expect(prompt.getSelectedTemplates()).toEqual(['border_deadline']);
    expect(prompt.isAlwaysKeepChecked()).toBe(true);

    pressButton(findByLabel(prompt.view, 'subscribe-allow-button') as ButtonContainer);
    expect(onAllow).toHaveBeenCalledWith(['border_deadline'], true);

    pressButton(findByLabel(prompt.view, 'subscribe-cancel-button') as ButtonContainer);
    expect(onCancel).toHaveBeenCalledTimes(1);
    prompt.destroy();
  });
});
