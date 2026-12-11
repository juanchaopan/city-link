import type { SyncBuilding } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBuildController } from '../../game/build-controller';
import { createCitySimSession } from '../../game/city-sim-bridge';
import type { CityScreenState } from '../../game/start-flow';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import {
  CANCEL_HOLD_DURATION_MS,
  createConstructionBubbleContent,
  createDemolishBubbleContent,
  createFacilityInspectBubbleContent,
  createIntersectionBubbleContent,
  createRoadInspectBubbleContent,
  formatSpeedUpLabel,
  resolveDemolishBubbleTitle,
} from './build-bubbles';
import {
  createBuildModeUi,
  createUndoCountdownButton,
  formatPriceBubbleModel,
} from './build-mode-ui';
import { createBuildTray } from './build-tray';
import { createCityScreen } from './city-screen';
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

const BASE_TIME = 1_730_000_000_000;

function makeTestTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 101,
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

function makeBuilding(id: number, x: number, y: number, residents: number): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [residents, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makePointerEvent(x: number, y: number, pointerId = 1): FederatedPointerEvent {
  return {
    pointerId,
    global: { x, y },
    stopPropagation: vi.fn(),
  } as unknown as FederatedPointerEvent;
}

function makeCityState(terrain: TerrainData, level = 4, money = 5_000_000): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'city-build-test',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level,
      xp: 0,
      money,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: BASE_TIME,
      clockOrigin: BASE_TIME,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 0,
      slotY: 0,
    },
    sessionId: 'sess-test',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money,
    displayMoney: money,
    logicalMoney: money,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 120,
    satisfactionTier: 'good',
    xpForNextLevel: 500,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: true,
    neighbors: [],
    neighborsStatus: 'idle',
    updateOverlay: 'none',
  };
}

describe('建造托盘、建造模式 UI、10 秒撤销与地图气泡', () => {
  let cleanupCanvas: () => void;

  beforeAll(() => {
    cleanupCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    cleanupCanvas();
  });

  it('托盘展示“新”标签、点击消退并同步消除分类金点，点锁住卡片冒 Lv7 解锁小签', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const controller = createBuildController({ session, nowMs: () => BASE_TIME });
    controller.openTray('roads');

    const onSelectCard = vi.fn((item: { newTag: string }) => {
      controller.markToolSeen(item.newTag);
    });
    const tray = createBuildTray(METRICS, controller.getSnapshot(BASE_TIME), {
      onSelectCategory: (cat) => {
        controller.selectCategory(cat);
      },
      onSelectCard,
      onPressDemolish: () => undefined,
    });

    // 初始 roads 分类下两车道/四车道/铁路线/货运站带“新”，道路类别有金点
    expect(findByLabel(tray.view, 'build-card-new-two_lane')).not.toBeNull();
    expect(findByLabel(tray.view, 'build-tray-cat-dot-roads')).not.toBeNull();

    // 点击未解锁的高速公路（Lv7），弹出 Lv7 解锁小签且不触发 onSelectCard
    const highwayCard = findByLabel(tray.view, 'build-card-highway');
    expect(highwayCard).not.toBeNull();
    highwayCard?.emit('pointerdown', makePointerEvent(180, 620));
    highwayCard?.emit('pointerup', makePointerEvent(180, 620));
    expect(onSelectCard).not.toHaveBeenCalled();
    expect(findByLabel(tray.view, 'build-tray-locked-tip')).not.toBeNull();
    expect(collectTexts(tray.view)).toContain('Lv7 解锁');

    // 点击已解锁的两车道，消退其“新”标
    const twoLaneCard = findByLabel(tray.view, 'build-card-two_lane');
    twoLaneCard?.emit('pointerdown', makePointerEvent(40, 620));
    twoLaneCard?.emit('pointerup', makePointerEvent(40, 620));
    expect(onSelectCard).toHaveBeenCalledTimes(1);
    tray.update(controller.getSnapshot(BASE_TIME));
    expect(findByLabel(tray.view, 'build-card-new-two_lane')).toBeNull();

    // 看完 roads 分类全部已解锁项后，roads 类别金点消失
    for (const id of [
      'four_lane',
      'rail_track',
      'rail_freight_station',
      'rail_passenger_station',
    ]) {
      controller.markToolSeen(id);
    }
    tray.update(controller.getSnapshot(BASE_TIME));
    expect(findByLabel(tray.view, 'build-tray-cat-dot-roads')).toBeNull();

    tray.destroy();
  });

  it('奖励建筑分类准确展示可建、已建（打勾变灰）、在建（进度环）、未解锁四种状态', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const state = session.getState();

    // 按温带气候取前两座已解锁奖励建筑：第 1 座置为已建，第 2 座置为在建
    const temperateRewards = BALANCE_CONFIG_V1.map.rewardBuildings.filter(
      (r) => r.climate === 'all' || r.climate === 'temperate',
    );
    const unlocked = temperateRewards.filter((r) => r.unlockLevel <= 4);
    const locked = temperateRewards.find((r) => r.unlockLevel > 4);
    expect(unlocked.length).toBeGreaterThanOrEqual(3);
    expect(locked).toBeDefined();

    const builtDef = unlocked[0];
    const buildingDef = unlocked[1];
    const availDef = unlocked[2];
    if (!builtDef || !buildingDef || !availDef || !locked) return;

    upsertFacility(state, {
      id: 700,
      kind: 'reward_building',
      subtype: builtDef.id,
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 701,
      kind: 'reward_building',
      subtype: buildingDef.id,
      level: 1,
      anchorX: 14,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: BASE_TIME - 30_000,
      finishAt: BASE_TIME + 70_000,
    });
    state.constructions.set(801, {
      id: 801,
      objectId: 701,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: BASE_TIME - 30_000,
      finishAt: BASE_TIME + 70_000,
      undoUntil: BASE_TIME - 20_000,
      paid: 100_000,
    });

    const controller = createBuildController({ session, nowMs: () => BASE_TIME });
    controller.openTray('rewards');
    const tray = createBuildTray(METRICS, controller.getSnapshot(BASE_TIME), {
      onSelectCategory: () => undefined,
      onSelectCard: () => undefined,
      onPressDemolish: () => undefined,
    });

    expect(findByLabel(tray.view, `build-card-built-${builtDef.id}`)).not.toBeNull();
    expect(findByLabel(tray.view, `build-card-progress-${buildingDef.id}`)).not.toBeNull();
    expect(findByLabel(tray.view, `build-card-new-${availDef.id}`)).not.toBeNull();
    expect(collectTexts(tray.view)).toContain('城里已有');
    expect(collectTexts(tray.view)).toContain(`Lv${String(locked.unlockLevel)}`);

    tray.destroy();
  });

  it('价格气泡在资金不足时展示「差 ¥X」并将 ✓ 置灰不可点，资金充足且有匝道/换等级时文案准确', () => {
    const terrain = makeTestTerrain();
    const poorSession = createCitySimSession({ terrain, level: 4, money: 5_000 });
    const poorCtrl = createBuildController({ session: poorSession, nowMs: () => BASE_TIME });
    poorCtrl.selectTool('two_lane');
    poorCtrl.beginStroke(10, 50);
    poorCtrl.updateStroke(15, 50);
    poorCtrl.endStroke();

    const poorSnap = poorCtrl.getSnapshot(BASE_TIME);
    const poorModel = formatPriceBubbleModel(poorSnap);
    expect(poorModel).not.toBeNull();
    expect(poorModel?.canConfirm).toBe(false);
    expect(poorModel?.shortfallText).toMatch(/^差 ¥/);

    const onConfirm = vi.fn();
    const modeUi = createBuildModeUi(METRICS, {
      onBack: () => undefined,
      onPressToolPill: () => undefined,
      onSelectHighwayElevated: () => undefined,
      onSelectInterchangeTemplate: () => undefined,
      onCancelPreview: () => undefined,
      onConfirmPreview: onConfirm,
    });
    modeUi.update({
      snapshot: poorSnap,
      moneyFen: 5_000,
      disconnected: true,
      previewAnchor: { x: 180, y: 400 },
    });
    const confirmBtn = findByLabel(modeUi.view, 'build-preview-confirm') as ButtonContainer | null;
    expect(confirmBtn?.enabled).toBe(false);
    expect(findByLabel(modeUi.view, 'build-money-offline-badge')).not.toBeNull();
    pressButton(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    // 换等级往高写「升级差价」、往低写「不退款」
    const richSession = createCitySimSession({ terrain, level: 8, money: 5_000_000 });
    const richCtrl = createBuildController({ session: richSession, nowMs: () => BASE_TIME });
    richCtrl.selectTool('two_lane');
    richCtrl.beginStroke(10, 80);
    richCtrl.updateStroke(14, 80);
    richCtrl.endStroke();
    richCtrl.confirmPreview(BASE_TIME - 20_000);
    richSession.stepFrame(BASE_TIME);

    richCtrl.selectTool('four_lane');
    richCtrl.beginStroke(10, 80);
    richCtrl.updateStroke(14, 80);
    richCtrl.endStroke();
    const upModel = formatPriceBubbleModel(richCtrl.getSnapshot(BASE_TIME));
    expect(upModel?.primaryLine).toContain('升级差价');
    expect(upModel?.canConfirm).toBe(true);

    richCtrl.confirmPreview(BASE_TIME);
    richSession.stepFrame(BASE_TIME + 60_000);
    richCtrl.selectTool('two_lane');
    richCtrl.beginStroke(10, 80);
    richCtrl.updateStroke(14, 80);
    richCtrl.endStroke();
    const downModel = formatPriceBubbleModel(richCtrl.getSnapshot(BASE_TIME + 60_000));
    expect(downModel?.primaryLine).toContain('不退款');

    modeUi.destroy();
  });

  it('D7 10 秒撤销按钮实时倒数、退出建造模式后保持显示，超时归零自动隐藏', () => {
    const terrain = makeTestTerrain();
    let nowMs = BASE_TIME;
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const controller = createBuildController({ session, nowMs: () => nowMs });
    const screen = createCityScreen(METRICS, makeCityState(terrain, 4, 5_000_000), {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: controller,
      now: () => nowMs,
    });

    controller.selectTool('two_lane');
    controller.beginStroke(10, 50);
    controller.updateStroke(14, 50);
    controller.endStroke();
    const moneyBefore = session.getState().money;
    const res = controller.confirmPreview(nowMs);
    expect(res.ok).toBe(true);
    expect(session.getState().money).toBeLessThan(moneyBefore);

    // 退出建造模式回主界面，撤销按钮在 3 秒后仍保持可见且显示剩余 7 秒
    controller.exitBuildMode();
    nowMs = BASE_TIME + 3_000;
    screen.tickFrame(16);
    const undoRoot = findByLabel(screen.view, 'build-undo-countdown-root');
    expect(undoRoot?.visible).toBe(true);
    expect(collectTexts(screen.view)).toContain('7');

    // 点击撤销立即全额退费恢复
    pressButton(findByLabel(screen.view, 'build-undo-button') as ButtonContainer | null);
    expect(session.getState().money).toBe(moneyBefore);
    expect(undoRoot?.visible).toBe(false);

    // 再提交一笔并推进到 10.1 秒后，撤销按钮自动隐藏
    controller.selectTool('two_lane');
    controller.beginStroke(10, 50);
    controller.updateStroke(13, 50);
    controller.endStroke();
    controller.confirmPreview(nowMs);
    nowMs += 10_100;
    screen.tickFrame(16);
    expect(undoRoot?.visible).toBe(false);

    const standaloneUndo = createUndoCountdownButton(METRICS, () => undefined);
    standaloneUndo.update(null);
    expect(standaloneUndo.view.visible).toBe(false);
    standaloneUndo.destroy();
    screen.destroy();
  });

  it('D8 工地气泡格式化剩余时间与加速文案，按住取消未满松手重置、走满 1000 ms 触发取消退费', () => {
    expect(formatSpeedUpLabel(20 * 60 * 1_000)).toBe('▶ 立即完成');
    expect(formatSpeedUpLabel(45 * 60 * 1_000)).toBe('▶ −30 分钟');

    const onSpeedUp = vi.fn();
    const onConfirmCancel = vi.fn();
    const bubble = createConstructionBubbleContent(
      {
        kind: 'construction',
        tileIndex: tileIndexOf(20, 50, SIM_MAP_SIZE),
        x: 20,
        y: 50,
        constructionId: 42,
        objectId: 10,
        constructionKind: 'build',
        title: '四车道',
        progress: 0.4,
        remainingMs: 6 * 60 * 1_000,
        startedAt: BASE_TIME - 4 * 60 * 1_000,
        finishAt: BASE_TIME + 6 * 60 * 1_000,
        undoUntil: BASE_TIME - 3 * 60 * 1_000,
        paid: 500_000,
        estimatedCancelRefund: 300_000,
        canFullUndo: false,
      },
      { onSpeedUpRequest: onSpeedUp, onConfirmCancel },
    );

    expect(collectTexts(bubble.content)).toContain('⏱ 06:00');
    expect(collectTexts(bubble.content)).toContain('▶ 立即完成');

    pressButton(
      findByLabel(bubble.content, 'construction-speedup-button') as ButtonContainer | null,
    );
    expect(onSpeedUp).toHaveBeenCalledWith(42);

    const cancelBtn = findByLabel(bubble.content, 'construction-cancel-hold-button');
    expect(cancelBtn).not.toBeNull();

    // 按住 500 ms 松手：进度归零，不触发取消
    cancelBtn?.emit('pointerdown', makePointerEvent(200, 100));
    bubble.step(500);
    expect(bubble.getHoldProgress()).toBeCloseTo(0.5, 2);
    expect(onConfirmCancel).not.toHaveBeenCalled();
    cancelBtn?.emit('pointerup', makePointerEvent(200, 100));
    expect(bubble.getHoldProgress()).toBe(0);

    // 重新按住满 1000 ms：触发取消回调
    cancelBtn?.emit('pointerdown', makePointerEvent(200, 100));
    bubble.step(CANCEL_HOLD_DURATION_MS);
    expect(onConfirmCancel).toHaveBeenCalledTimes(1);
    expect(onConfirmCancel).toHaveBeenCalledWith(42);

    bubble.destroy();
  });

  it('E3/E8 气泡展示路段车道与路口付费切换', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const controller = createBuildController({ session, nowMs: () => BASE_TIME });

    controller.selectTool('two_lane');
    controller.beginStroke(10, 50);
    controller.updateStroke(20, 50);
    controller.endStroke();
    controller.confirmPreview(BASE_TIME - 60_000);

    controller.beginStroke(15, 45);
    controller.updateStroke(15, 55);
    controller.endStroke();
    controller.confirmPreview(BASE_TIME - 60_000);
    session.stepFrame(BASE_TIME);

    const roadInspect = controller.inspectTile(tileIndexOf(12, 50, SIM_MAP_SIZE), BASE_TIME);
    expect(roadInspect?.kind).toBe('road');
    if (roadInspect?.kind === 'road') {
      const roadBubble = createRoadInspectBubbleContent(roadInspect);
      expect(collectTexts(roadBubble.content)).toContain('两车道 · 2 车道');
      roadBubble.content.destroy({ children: true });
    }

    const interIdx = tileIndexOf(15, 50, SIM_MAP_SIZE);
    const interInspect = controller.inspectTile(interIdx, BASE_TIME);
    expect(interInspect?.kind).toBe('intersection');
    if (interInspect?.kind !== 'intersection') return;

    const onToggle = vi.fn((idx: number) => {
      controller.toggleBuiltIntersectionKind(idx, BASE_TIME);
    });
    const interBubble = createIntersectionBubbleContent(interInspect, onToggle);
    const toggleBtn = findByLabel(
      interBubble.content,
      'intersection-toggle-button',
    ) as ButtonContainer | null;
    expect(toggleBtn?.enabled).toBe(true);
    pressButton(toggleBtn);
    expect(onToggle).toHaveBeenCalledWith(interIdx);
    expect(controller.inspectTile(interIdx, BASE_TIME)).toMatchObject({
      kind: 'intersection',
      intersection: { kind: 'roundabout' },
    });
    interBubble.content.destroy({ children: true });
  });

  it('E8 路口气泡在资金不足时按钮置灰且点击不触发切换', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const controller = createBuildController({ session, nowMs: () => BASE_TIME });
    controller.selectTool('two_lane');
    controller.beginStroke(10, 50);
    controller.updateStroke(20, 50);
    controller.endStroke();
    controller.confirmPreview(BASE_TIME - 60_000);
    controller.beginStroke(15, 45);
    controller.updateStroke(15, 55);
    controller.endStroke();
    controller.confirmPreview(BASE_TIME - 60_000);
    session.stepFrame(BASE_TIME);

    session.syncMeta({ money: 1_000 });
    const poorInter = controller.inspectTile(tileIndexOf(15, 50, SIM_MAP_SIZE), BASE_TIME);
    expect(poorInter?.kind).toBe('intersection');
    if (poorInter?.kind !== 'intersection') return;

    const poorToggle = vi.fn();
    const poorBubble = createIntersectionBubbleContent(poorInter, poorToggle);
    const btn = findByLabel(
      poorBubble.content,
      'intersection-toggle-button',
    ) as ButtonContainer | null;
    expect(btn?.enabled).toBe(false);
    pressButton(btn);
    expect(poorToggle).not.toHaveBeenCalled();
    poorBubble.content.destroy({ children: true });
  });

  it('D9 拆除气泡展示失路楼与人口并按一下确认拆除进入 10 秒可撤销态', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const controller = createBuildController({ session, nowMs: () => BASE_TIME });

    controller.selectTool('two_lane');
    controller.beginStroke(10, 50);
    controller.updateStroke(20, 50);
    controller.endStroke();
    controller.confirmPreview(BASE_TIME - 60_000);
    session.stepFrame(BASE_TIME);

    upsertBuilding(session.getState(), makeBuilding(501, 11, 51, 36));
    rebuildRoadGridAndGraph(session.getState(), BALANCE_CONFIG_V1);

    controller.selectTool('demolish');
    const demoPreview = controller.tapDemolishTile(12, 50);
    expect(demoPreview.valid).toBe(true);
    const demoBubble = createDemolishBubbleContent(
      demoPreview,
      session.getRenderSnapshot(BASE_TIME),
      () => {
        controller.confirmDemolish(BASE_TIME);
      },
    );
    expect(collectTexts(demoBubble.content)).toContain('拆');
    pressButton(
      findByLabel(demoBubble.content, 'demolish-confirm-button') as ButtonContainer | null,
    );
    expect(controller.getActiveUndo(BASE_TIME)?.actionKind).toBe('demolish');
    demoBubble.content.destroy({ children: true });
  });

  it('D8 长按取消忽略他指、移出或平台取消归零，且工地完工时自动关闭并上报定时同步增量', () => {
    const terrain = makeTestTerrain();
    let nowMs = BASE_TIME;
    const syncBatches: unknown[] = [];
    const markDirty = vi.fn();
    const screen = createCityScreen(METRICS, makeCityState(terrain, 4, 5_000_000), {
      onRetryTerrain: () => undefined,
      getBuildSyncSink: () => ({
        enqueueLocalChanges: (batch) => {
          syncBatches.push(batch);
        },
        saveManager: { markDirty },
      }),
      now: () => nowMs,
    });
    const host = screen.buildHost;
    expect(host).not.toBeNull();
    if (!host) return;

    host.buildController.selectTool('four_lane');
    host.buildController.beginStroke(18, 52);
    host.buildController.updateStroke(24, 52);
    host.buildController.endStroke();
    expect(host.buildController.confirmPreview(nowMs).ok).toBe(true);
    host.buildController.exitBuildMode();

    nowMs += 12_000;
    expect(host.openInspectBubbleAtTile(tileIndexOf(20, 52, SIM_MAP_SIZE))).toBe(true);
    const cancelBtn = findByLabel(host.bubbleLayer, 'construction-cancel-hold-button');
    expect(cancelBtn).not.toBeNull();

    // 手指 1 按下后推进 400ms，手指 2 抬起不影响手指 1；pointerleave 立即归零
    cancelBtn?.emit('pointerdown', makePointerEvent(200, 100, 1));
    screen.tickFrame(400);
    cancelBtn?.emit('pointerup', makePointerEvent(210, 100, 2));
    screen.tickFrame(200);
    cancelBtn?.emit('pointerleave', makePointerEvent(200, 100, 1));
    // 平台级 handlePointerCancel 同样可打断正在长按的按钮
    cancelBtn?.emit('pointerdown', makePointerEvent(200, 100, 3));
    screen.tickFrame(500);
    screen.handlePointerCancel(3);
    screen.tickFrame(600);
    expect(findByLabel(host.bubbleLayer, 'construction-bubble-content')).not.toBeNull();

    // 推进到工地完工后：D8 气泡自动关闭，且产出定时完工 roadsUpsert 增量入同步队列
    const batchesBeforeFinish = syncBatches.length;
    nowMs = BASE_TIME + 40_000;
    screen.tickFrame(16);
    expect(findByLabel(host.bubbleLayer, 'construction-bubble-content')).toBeNull();
    expect(syncBatches.length).toBeGreaterThan(batchesBeforeFinish);
    expect(markDirty).toHaveBeenCalled();

    // 推进超过 400ms 完工闪光窗口后，末帧自动清掉闪光高亮
    nowMs += 500;
    screen.tickFrame(16);
    expect(host.simSession.getRenderSnapshot(nowMs).completionFlashes).toHaveLength(0);

    screen.destroy();
  });

  it('空城外部资金同步刷新预览且不打断 1.2s 资金平滑、顶栏结构键稳定、非住宅楼与已建匝道气泡准确', () => {
    const terrain = makeTestTerrain();
    const baseState = makeCityState(terrain, 8, 5_000);
    const screen = createCityScreen(METRICS, baseState, {
      onRetryTerrain: () => undefined,
      now: () => BASE_TIME,
    });
    const host = screen.buildHost;
    expect(host).not.toBeNull();
    if (!host) return;

    // 空城态进入建造模式画出超额路线：初始资金 5,000 不足以建造
    host.buildController.selectTool('two_lane');
    host.buildController.beginStroke(18, 52);
    host.buildController.updateStroke(22, 52);
    host.buildController.endStroke();
    expect(host.buildController.getSnapshot(BASE_TIME).roadPreview?.canConfirm).toBe(false);

    // 拖动改路时顶栏资金胶囊容器原地复用不重建
    const moneyPillBefore = findByLabel(host.trayAndModeLayer, 'build-money-pill');
    host.buildController.dragHandle(1, 21, 52);
    const moneyPillAfter = findByLabel(host.trayAndModeLayer, 'build-money-pill');
    expect(moneyPillAfter).toBe(moneyPillBefore);

    // 外部同步到账（logicalMoney=500,000，displayMoney 正在 1.2s 平滑中=100,000）：
    // 空城立即同步 simSession 资金并刷新预览为可确认，同时 HUD 保留 displayMoney 平滑值不被覆写
    screen.updateHud({
      ...baseState,
      money: 100_000,
      displayMoney: 100_000,
      logicalMoney: 500_000,
      serverTimeOffsetMs: 3_000,
    });
    expect(host.simSession.getState().money).toBe(500_000);
    expect(host.buildController.getSnapshot(BASE_TIME).roadPreview?.canConfirm).toBe(true);
    expect(collectTexts(host.trayAndModeLayer)).toContain('1,000');

    // 非住宅单栋建筑拆除标题按类型区分，已建匝道/立交弹出设施气泡
    const state = host.simSession.getState();
    upsertBuilding(state, { ...makeBuilding(601, 30, 30, 0), type: 'commercial' });
    upsertBuilding(state, { ...makeBuilding(602, 34, 30, 0), type: 'industrial' });
    upsertBuilding(state, { ...makeBuilding(603, 38, 30, 0), type: 'agricultural' });
    upsertFacility(state, {
      id: 610,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 44,
      anchorY: 30,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    host.simSession.notifyStateMutated();
    const simSnap = host.simSession.getRenderSnapshot(BASE_TIME);
    host.buildController.selectTool('demolish');
    expect(
      resolveDemolishBubbleTitle(
        host.buildController.selectDemolishTargets({ buildingIds: [601] }),
        simSnap,
      ),
    ).toBe('商业 + 分区');
    expect(
      resolveDemolishBubbleTitle(
        host.buildController.selectDemolishTargets({ buildingIds: [602] }),
        simSnap,
      ),
    ).toBe('工业 + 分区');
    expect(
      resolveDemolishBubbleTitle(
        host.buildController.selectDemolishTargets({ buildingIds: [603] }),
        simSnap,
      ),
    ).toBe('农业 + 分区');

    host.buildController.exitBuildMode();
    expect(host.openInspectBubbleAtTile(tileIndexOf(44, 30, SIM_MAP_SIZE))).toBe(true);
    expect(findByLabel(host.bubbleLayer, 'facility-inspect-bubble-content')).not.toBeNull();
    expect(collectTexts(host.bubbleLayer)).toContain('高速匝道 · 2 车道');

    const facInspect = host.buildController.inspectTile(
      tileIndexOf(44, 30, SIM_MAP_SIZE),
      BASE_TIME,
    );
    expect(facInspect?.kind).toBe('facility');
    if (facInspect?.kind === 'facility') {
      const facBubble = createFacilityInspectBubbleContent(facInspect);
      expect(collectTexts(facBubble.content)).toContain('负荷 0%');
      facBubble.content.destroy({ children: true });
    }

    // 校验真实错误码映射（如 WATER_LAKE_OR_SEA / TURN_ON_SLOPE）
    const fakeErrSnap = host.buildController.getSnapshot(BASE_TIME);
    const errModel = formatPriceBubbleModel({
      ...fakeErrSnap,
      roadPreview: {
        valid: false,
        canAfford: true,
        canConfirm: false,
        grade: 'two_lane',
        elevated: false,
        requiredLevel: 1,
        pathTiles: [tileIndexOf(10, 10, SIM_MAP_SIZE)],
        tiles: [],
        bridgeSpans: [],
        intersections: [],
        intersectionMergeMap: {},
        ramps: [],
        interchanges: [],
        clearedForestTiles: [],
        expropriatedBuildingIds: [],
        expropriatedBuildingCount: 0,
        expropriatedPopulation: 0,
        isUpgradeOnly: false,
        isDowngradeOnly: false,
        roadCost: 0,
        forestCost: 0,
        rampCost: 0,
        interchangeCost: 0,
        totalCost: 0,
        shortfall: 0,
        dailyMaintenanceDelta: 0,
        roadDurationSec: 0,
        forestDurationSec: 0,
        buildDurationSec: 0,
        effectiveDurationSec: 0,
        errorCodes: ['WATER_LAKE_OR_SEA'],
      },
    });
    expect(errModel?.errorText).toBe('湖泊与海洋不可架桥');

    screen.destroy();
  });
});
