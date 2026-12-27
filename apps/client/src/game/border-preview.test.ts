import type { BorderCheckEdgeResult } from '@city-link/protocol';
import { addRoadSegment, tileIndexOf } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import {
  collectConnectRailStubHighlights,
  detectNearBorderEdges,
  evaluateBorderDemolishImpact,
  evaluateBorderDragPreview,
  planConnectHighwayStub,
  planConnectRailStub,
} from './border-preview';
import {
  classifyBorderPortDisplayStatus,
  formatBorderCountdownText,
  selectConnectButtonState,
  selectEdgeSummaries,
  selectMainRoadHighlightTiles,
} from './border-selectors';
import {
  makeBorderTestSession,
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
  TEST_BORDER_BASE_TIME,
} from './border-test-helpers';

const BASE_TIME = TEST_BORDER_BASE_TIME;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const makeSide = makeTestBorderSide;
const makePort = makeTestBorderPort;
const makePair = makeTestBorderPair;

function makeLineTiles(x0: number, y0: number, x1: number, y1: number): number[] {
  const tiles: number[] = [];
  const dx = Math.sign(x1 - x0);
  const dy = Math.sign(y1 - y0);
  let x = x0;
  let y = y0;
  for (;;) {
    tiles.push(tileIndexOf(x, y));
    if (x === x1 && y === y1) break;
    x += dx;
    y += dy;
  }
  return tiles;
}

describe('边界展示选择器（border-selectors）', () => {
  it('覆盖全部 9 种 G1 状态分类、倒计时文案（剩 N 天 / 最后一天变橙写小时 / 5 种等待小签）与跨地区汇总', () => {
    // 1. connected
    const connected = makePort({
      everConnected: true,
      ourSide: makeSide({ head: 'ramp', matched: true, state: 'connected' }),
      neighborSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
    });
    expect(classifyBorderPortDisplayStatus(connected, 'p2_1', BASE_TIME)).toBe('connected');

    // 2. incoming_running (> 24h)
    const running = makePort({
      ourSide: makeSide({ state: 'running', deadline: BASE_TIME + 5 * DAY_MS }),
    });
    const runStatus = classifyBorderPortDisplayStatus(running, 'p2_1', BASE_TIME);
    expect(runStatus).toBe('incoming_running');
    expect(formatBorderCountdownText(runStatus, running, BASE_TIME)).toEqual({
      countdownText: '剩 5 天',
      shortBadgeText: '剩 5 天',
      isUrgentOrange: false,
    });

    // 3. incoming_last_day (<= 24h 变橙写小时)
    const lastDay = makePort({
      ourSide: makeSide({ state: 'running', deadline: BASE_TIME + 5 * HOUR_MS + 10_000 }),
    });
    const lastStatus = classifyBorderPortDisplayStatus(lastDay, 'p2_1', BASE_TIME);
    expect(lastStatus).toBe('incoming_last_day');
    expect(formatBorderCountdownText(lastStatus, lastDay, BASE_TIME)).toEqual({
      countdownText: '剩 6 小时',
      shortBadgeText: '剩 6 小时',
      isUrgentOrange: true,
    });

    // 4. incoming_waiting 全部 5 种小签
    const reasons = [
      ['protection', '保护期后'],
      ['level_3', 'Lv3 后'],
      ['level_7', 'Lv7 后'],
      ['queued', '排队中'],
      ['stub_constructing', '施工中'],
    ] as const;
    for (const [reason, expectedText] of reasons) {
      const p = makePort({
        ourSide: makeSide({
          state: reason === 'queued' ? 'queued' : 'waiting',
          waitingReason: reason,
        }),
      });
      const st = classifyBorderPortDisplayStatus(p, 'p2_1', BASE_TIME);
      expect(st).toBe('incoming_waiting');
      expect(formatBorderCountdownText(st, p, BASE_TIME).countdownText).toBe(expectedText);
    }

    // 5. incoming_frozen
    const frozen = makePort({
      ourSide: makeSide({
        state: 'frozen',
        headSince: BASE_TIME - 10_000,
        connectFinish: BASE_TIME + 20_000,
        connectConstruction: 101,
      }),
    });
    expect(classifyBorderPortDisplayStatus(frozen, 'p2_1', BASE_TIME)).toBe('incoming_frozen');
    expect(formatBorderCountdownText('incoming_frozen', frozen, BASE_TIME).countdownText).toBe(
      '期限已冻结',
    );

    // 6. outgoing_waiting
    const outgoingWait = makePort({
      ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
      neighborSide: makeSide({ state: 'running', deadline: BASE_TIME + 3 * DAY_MS }),
    });
    expect(classifyBorderPortDisplayStatus(outgoingWait, 'p2_1', BASE_TIME)).toBe(
      'outgoing_waiting',
    );
    expect(
      formatBorderCountdownText('outgoing_waiting', outgoingWait, BASE_TIME).countdownText,
    ).toBe('对方剩 3 天');

    // 7 & 8. outgoing_empty & outgoing_empty_legacy
    const outEmpty = makePort({
      everConnected: false,
      ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
      neighborSide: makeSide(),
    });
    expect(classifyBorderPortDisplayStatus(outEmpty, null, BASE_TIME)).toBe('outgoing_empty');

    const outLegacy = makePort({
      everConnected: true,
      ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
      neighborSide: makeSide(),
    });
    expect(classifyBorderPortDisplayStatus(outLegacy, null, BASE_TIME)).toBe(
      'outgoing_empty_legacy',
    );

    // 9. both_unmatched
    const bothUnmatched = makePort({
      ourSide: makeSide({ head: 'highway', matched: false, state: 'none' }),
      neighborSide: makeSide({ head: 'highway', matched: false, state: 'none' }),
    });
    expect(classifyBorderPortDisplayStatus(bothUnmatched, 'p2_1', BASE_TIME)).toBe(
      'both_unmatched',
    );

    // 四边汇总：跨地区口岸与保护期天数
    const crossPair = makePair({
      edge: 'E',
      gatewayId: 'gw_east',
      neighborRegionId: 'c_1_2',
      neighborRegionName: '东海地区',
      neighborProtectedUntil: BASE_TIME + 2 * DAY_MS + 1_000,
      ports: { highway: running },
    });
    const summaries = selectEdgeSummaries({
      neighbors: [],
      pairs: [crossPair],
      context: {
        nowMs: BASE_TIME,
        cityLevel: 3,
        isOnline: true,
        hasSeenFirstConnectGuide: false,
      },
    });
    const east = summaries.find((s) => s.edge === 'E');
    expect(east?.isCrossRegion).toBe(true);
    expect(east?.neighborRegionName).toBe('东海地区');
    expect(east?.protectionDaysLeft).toBe(3);
    expect(east?.isProtected).toBe(true);
    expect(east?.ports[0]?.showFirstConnectGuide).toBe(true);
  });

  it('G2 “去接上”按钮按对面线头推荐对应工具，并准确处理排队/等级/断网/冻结态', () => {
    const hwPort = makePort({
      ourSide: makeSide({ state: 'running', deadline: BASE_TIME + 4 * DAY_MS }),
      neighborSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
    });
    expect(
      selectConnectButtonState({
        kind: 'highway',
        port: hwPort,
        displayStatus: 'incoming_running',
        cityLevel: 1,
        isOnline: true,
      }),
    ).toMatchObject({
      visible: true,
      enabled: true,
      recommendedTool: 'two_lane',
      alternativeTool: null,
      requiredLevel: 1,
    });

    // 对面是 ramp -> 需 7 级高速
    const rampPort = makePort({
      ourSide: makeSide({ state: 'waiting', waitingReason: 'level_7' }),
      neighborSide: makeSide({ head: 'ramp', matched: true, state: 'connected' }),
    });
    expect(
      selectConnectButtonState({
        kind: 'highway',
        port: rampPort,
        displayStatus: 'incoming_waiting',
        cityLevel: 5,
        isOnline: true,
      }),
    ).toMatchObject({
      visible: true,
      enabled: false,
      recommendedTool: 'highway',
      requiredLevel: 7,
      disabledReason: 'LEVEL_REQUIRED',
      label: 'Lv7 解锁',
    });

    // 对面是 rail -> 推荐 3 级货运站（也可切铁路）
    const railPort = makePort({
      ourSide: makeSide({ state: 'running', deadline: BASE_TIME + 4 * DAY_MS }),
      neighborSide: makeSide({ head: 'rail', matched: true, state: 'connected' }),
    });
    expect(
      selectConnectButtonState({
        kind: 'rail',
        port: railPort,
        displayStatus: 'incoming_running',
        cityLevel: 3,
        isOnline: true,
      }),
    ).toMatchObject({
      visible: true,
      enabled: true,
      recommendedTool: 'rail_freight_station',
      alternativeTool: 'rail_track',
      requiredLevel: 3,
    });

    // 对面是 freight_station -> 推荐 3 级铁路
    const freightPort = makePort({
      ourSide: makeSide({ state: 'queued', waitingReason: 'queued' }),
      neighborSide: makeSide({ head: 'freight_station', matched: true, state: 'connected' }),
    });
    expect(
      selectConnectButtonState({
        kind: 'rail',
        port: freightPort,
        displayStatus: 'incoming_waiting',
        cityLevel: 4,
        isOnline: true,
      }),
    ).toMatchObject({
      visible: true,
      enabled: false,
      recommendedTool: 'rail_track',
      disabledReason: 'QUEUED_CANNOT_CONNECT',
    });

    // 断网置灰 OFFLINE_REQUIRED；冻结隐藏
    expect(
      selectConnectButtonState({
        kind: 'highway',
        port: hwPort,
        displayStatus: 'incoming_running',
        cityLevel: 7,
        isOnline: false,
      }),
    ).toMatchObject({ visible: true, enabled: false, disabledReason: 'OFFLINE_REQUIRED' });

    expect(
      selectConnectButtonState({
        kind: 'highway',
        port: makePort({ ourSide: makeSide({ state: 'frozen' }) }),
        displayStatus: 'incoming_frozen',
        cityLevel: 7,
        isOnline: true,
      }).visible,
    ).toBe(false);
  });
});

describe('D3b/D3c 拖到边界、D4b/G3/G2d 接线头与 D10 拆除边界段预判', () => {
  it('D3b / D3c：检测 8 格内靠近边、校验正交接入与主路网连通、识别全部整边拒绝图标与断网态', () => {
    expect(detectNearBorderEdges([tileIndexOf(100, 8)])).toEqual(['N']);
    expect(detectNearBorderEdges([tileIndexOf(100, 9)])).toEqual([]);
    expect(detectNearBorderEdges([tileIndexOf(250, 250)])).toEqual(['E', 'S']);

    const state = makeBorderTestSession({ level: 7, money: 5_000_000 }).getState();
    // 主路网普通路与一个匝道在 (100, 5) 附近
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: makeLineTiles(95, 6, 105, 6),
      status: 'active',
    });
    state.facilities.set(50, {
      id: 50,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 100,
      anchorY: 4,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    expect(selectMainRoadHighlightTiles(state).mainComponentTiles.length).toBeGreaterThan(0);

    const allowedEdgeCheck: BorderCheckEdgeResult = {
      serverTime: BASE_TIME,
      edge: 'N',
      kind: 'highway',
      pairId: 'c_1_1_1_c_1_1_2',
      allowed: true,
      allowedCellRanges: [{ start: 20, end: 200 }],
    };

    // 1. 合法正交接入且经匝道连到主片 -> 允许确认
    const okPreview = evaluateBorderDragPreview({
      state,
      pairs: [],
      edge: 'N',
      kind: 'highway',
      plannedTiles: makeLineTiles(100, 4, 100, 0),
      isOnline: true,
      edgeCheck: allowedEdgeCheck,
    });
    expect(okPreview.canConfirmBorderBuild).toBe(true);
    expect(okPreview.orthogonalValid).toBe(true);
    expect(okPreview.connectedToMainNet).toBe(true);
    expect(okPreview.allowedCellRanges).toEqual([{ start: 20, end: 200 }]);

    // 2. 孤立高速不连主片 -> 边界不发亮、标断链、主片淡金光、✓ 变灰
    const disconnected = evaluateBorderDragPreview({
      state,
      pairs: [],
      edge: 'N',
      kind: 'highway',
      plannedTiles: makeLineTiles(150, 6, 150, 0),
      isOnline: true,
      edgeCheck: allowedEdgeCheck,
    });
    expect(disconnected.canConfirmBorderBuild).toBe(false);
    expect(disconnected.confirmBlockReason).toBe('NOT_CONNECTED_MAIN_NET');
    expect(disconnected.showDisconnectedLinkIcon).toBe(true);
    expect(disconnected.allowedCellRanges).toEqual([]);
    expect(disconnected.mainRoadHighlightTiles.length).toBeGreaterThan(0);

    // 3. 整边保护期/已存在/冷却期/空白/断网图标映射
    const protectedCheck = evaluateBorderDragPreview({
      state,
      pairs: [],
      edge: 'N',
      kind: 'highway',
      plannedTiles: makeLineTiles(100, 4, 100, 0),
      isOnline: true,
      edgeCheck: {
        ...allowedEdgeCheck,
        allowed: false,
        blockReason: 'NEIGHBOR_PROTECTED',
        allowedCellRanges: [],
      },
    });
    expect(protectedCheck.edgeBlockIcon).toBe('sprout');
    expect(protectedCheck.canConfirmBorderBuild).toBe(false);

    const offlineCheck = evaluateBorderDragPreview({
      state,
      pairs: [],
      edge: 'N',
      kind: 'highway',
      plannedTiles: makeLineTiles(100, 4, 100, 0),
      isOnline: false,
      edgeCheck: allowedEdgeCheck,
    });
    expect(offlineCheck.edgeBlockIcon).toBe('offline');
    expect(offlineCheck.allowedCellRanges).toEqual([]);
    expect(offlineCheck.canConfirmBorderBuild).toBe(false);
  });

  it('D4b 接高速线头（两车道自动匝道与 7 级高速延伸）及 G2d 断链仍允许确认但不冻结期限', () => {
    const session = makeBorderTestSession({ level: 1, money: 5_000_000 });
    const terrain = session.getTerrainView();
    const state = session.getState();
    // 主片普通路放在远处 (10, 50)
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: makeLineTiles(10, 50, 20, 50),
      status: 'active',
    });
    // 给主片挂一栋有人的住宅，让远处那片成为唯一主片
    state.buildings.set(1, {
      id: 1,
      type: 'residential',
      anchorX: 10,
      anchorY: 51,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'low_res',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [40, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });

    const pair = makePair({
      edge: 'N',
      ports: {
        highway: makePort({
          cell: 100,
          ourSide: makeSide({ state: 'running', deadline: BASE_TIME + 5 * DAY_MS }),
        }),
      },
    });

    // 1. 两车道拉到高速线头 (100, 0) 旁，但未连到远处主片 -> G2d 断链警告但仍允许确认！
    const disconnectedRamp = planConnectHighwayStub({
      state,
      terrain,
      pair,
      roadPlanTiles: makeLineTiles(100, 5, 100, 1),
      grade: 'two_lane',
    });
    expect(disconnectedRamp.ok).toBe(true);
    expect(disconnectedRamp.head).toBe('ramp');
    expect(disconnectedRamp.touchesStub).toBe(true);
    expect(disconnectedRamp.rampRect).not.toBeNull();
    expect(disconnectedRamp.buildCost).toBeGreaterThan(0);
    expect(disconnectedRamp.canConfirm).toBe(true);
    expect(disconnectedRamp.connectedToMainNet).toBe(false);
    expect(disconnectedRamp.willFreezeDeadline).toBe(false);
    expect(disconnectedRamp.showDisconnectedWarning).toBe(true);
    expect(disconnectedRamp.mainRoadHighlightTiles.length).toBeGreaterThan(0);

    // 2. 连到主片后 -> willFreezeDeadline=true，无断链警告
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [...makeLineTiles(20, 50, 100, 50), ...makeLineTiles(100, 49, 100, 5)],
      status: 'active',
    });
    const connectedRamp = planConnectHighwayStub({
      state,
      terrain,
      pair,
      roadPlanTiles: makeLineTiles(100, 5, 100, 1),
      grade: 'two_lane',
    });
    expect(connectedRamp.ok).toBe(true);
    expect(connectedRamp.connectedToMainNet).toBe(true);
    expect(connectedRamp.willFreezeDeadline).toBe(true);
    expect(connectedRamp.showDisconnectedWarning).toBe(false);

    // 3. 1 级不能直接用高速延伸，7 级起支持直接高速正交延伸
    expect(
      planConnectHighwayStub({
        state,
        terrain,
        pair,
        roadPlanTiles: makeLineTiles(100, 5, 100, 0),
        grade: 'highway',
      }).errorCode,
    ).toBe('LEVEL_REQUIRED');

    state.level = 7;
    const lv7Highway = planConnectHighwayStub({
      state,
      terrain,
      pair,
      roadPlanTiles: makeLineTiles(100, 5, 100, 0),
      grade: 'highway',
    });
    expect(lv7Highway.ok).toBe(true);
    expect(lv7Highway.head).toBe('highway');
  });

  it('G3 接铁路线头：无需城内已有铁路即可在线头旁高亮并放 4×2 货运站，并区分贴主片/G2d 断链及 3 级铁路延伸', () => {
    const session = makeBorderTestSession({ level: 3, money: 5_000_000 });
    const terrain = session.getTerrainView();
    const state = session.getState();
    // 全城无任何铁路线，仅远处有主片普通路 + 住宅
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: makeLineTiles(10, 50, 20, 50),
      status: 'active',
    });
    state.buildings.set(2, {
      id: 2,
      type: 'residential',
      anchorX: 10,
      anchorY: 51,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'low_res',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [30, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });

    const highlights = collectConnectRailStubHighlights(state, terrain, 'N', 120);
    expect(highlights.validRects.length).toBeGreaterThan(0);
    expect(highlights.highlightTiles).toContain(tileIndexOf(120, 0));

    const pair = makePair({
      edge: 'N',
      ports: {
        rail: makePort({
          cell: 120,
          ourSide: makeSide({ state: 'running', deadline: BASE_TIME + 5 * DAY_MS }),
          neighborSide: makeSide({ head: 'rail', matched: true, state: 'connected' }),
        }),
      },
    });

    // 未贴主片放置 4×2 货运站 -> G2d 断链警告但仍可确认
    const firstRect = highlights.validRects[0];
    expect(firstRect).toBeDefined();
    if (!firstRect) return;
    const unlinkedStation = planConnectRailStub({
      state,
      terrain,
      pair,
      mode: 'freight_station',
      anchorX: firstRect.anchorX,
      anchorY: firstRect.anchorY,
    });
    expect(unlinkedStation.ok).toBe(true);
    expect(unlinkedStation.head).toBe('freight_station');
    expect(unlinkedStation.canConfirm).toBe(true);
    expect(unlinkedStation.connectedToMainNet).toBe(false);
    expect(unlinkedStation.willFreezeDeadline).toBe(false);
    expect(unlinkedStation.showDisconnectedWarning).toBe(true);

    // 铺普通路从主片贴到货运站下边缘 -> connectedToMainNet=true, willFreezeDeadline=true
    const roadY = firstRect.anchorY + firstRect.depth;
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        ...makeLineTiles(20, 50, firstRect.anchorX, 50),
        ...makeLineTiles(firstRect.anchorX, 49, firstRect.anchorX, roadY),
      ],
      status: 'active',
    });
    const linkedStation = planConnectRailStub({
      state,
      terrain,
      pair,
      mode: 'freight_station',
      anchorX: firstRect.anchorX,
      anchorY: firstRect.anchorY,
    });
    expect(linkedStation.ok).toBe(true);
    expect(linkedStation.connectedToMainNet).toBe(true);
    expect(linkedStation.willFreezeDeadline).toBe(true);

    // 3 级也支持用铁路线正交延伸
    const railExt = planConnectRailStub({
      state,
      terrain,
      pair,
      mode: 'rail',
      railPlanTiles: makeLineTiles(120, 5, 120, 0),
    });
    expect(railExt.ok).toBe(true);
    expect(railExt.head).toBe('rail');
  });

  it('D10 拆除边界段预判：准确输出 3 类后果、1 秒长按与断网置灰约束', () => {
    const state = makeBorderTestSession({ level: 7, money: 5_000_000 }).getState();
    const normalRoadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: makeLineTiles(95, 5, 105, 5),
      status: 'active',
    });
    const borderHwId = addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: makeLineTiles(100, 4, 100, 0),
      status: 'active',
    });
    state.facilities.set(60, {
      id: 60,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 100,
      anchorY: 4,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });

    // 1. 对方有线头 -> neighbor_request_7d
    const pairNeighborHasHead = makePair({
      edge: 'N',
      ports: {
        highway: makePort({
          cell: 100,
          everConnected: true,
          ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeSide({ head: 'ramp', matched: true, state: 'connected' }),
        }),
      },
    });
    const impact1 = evaluateBorderDemolishImpact({
      state,
      pairs: [pairNeighborHasHead],
      excludedRoadIds: [borderHwId],
      isOnline: true,
    });
    expect(impact1.affectsBorderPort).toBe(true);
    expect(impact1.requiresHold1s).toBe(true);
    expect(impact1.requiresOnline).toBe(true);
    expect(impact1.canConfirm).toBe(true);
    expect(impact1.affectedPorts[0]?.outcomeKind).toBe('neighbor_request_7d');

    // 断网时不可确认且标 blockedByOffline
    const offlineImpact = evaluateBorderDemolishImpact({
      state,
      pairs: [pairNeighborHasHead],
      excludedRoadIds: [borderHwId],
      isOnline: false,
    });
    expect(offlineImpact.canConfirm).toBe(false);
    expect(offlineImpact.blockedByOffline).toBe(true);

    // 2. 对方无头 -> port_disappears
    const pairNoNeighborHead = makePair({
      edge: 'N',
      ports: {
        highway: makePort({
          cell: 100,
          everConnected: false,
          ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeSide({ head: 'none', matched: false, state: 'running' }),
        }),
      },
    });
    const impact2 = evaluateBorderDemolishImpact({
      state,
      pairs: [pairNoNeighborHead],
      excludedRoadIds: [borderHwId],
      isOnline: true,
    });
    expect(impact2.affectedPorts[0]?.outcomeKind).toBe('port_disappears');

    // 3. 对方正在接 -> neighbor_connecting
    const pairNeighborConnecting = makePair({
      edge: 'N',
      ports: {
        highway: makePort({
          cell: 100,
          everConnected: false,
          ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          neighborSide: makeSide({
            head: 'none',
            state: 'frozen',
            connectConstruction: 501,
          }),
        }),
      },
    });
    const impact3 = evaluateBorderDemolishImpact({
      state,
      pairs: [pairNeighborConnecting],
      excludedRoadIds: [borderHwId],
      isOnline: true,
    });
    expect(impact3.affectedPorts[0]?.outcomeKind).toBe('neighbor_connecting');

    // 拆除普通路断链也会命中
    const disconnectImpact = evaluateBorderDemolishImpact({
      state,
      pairs: [pairNeighborHasHead],
      excludedRoadIds: [normalRoadId],
      isOnline: true,
    });
    expect(disconnectImpact.affectsBorderPort).toBe(true);
    expect(disconnectImpact.affectedPorts[0]?.disconnectedOnly).toBe(true);
  });
});
