import {
  type BorderListResult,
  type BorderPairView,
  type CitySyncResult,
  REQUIRED_PRIVACY_VERSION,
} from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import {
  BALANCE_CONFIG_V1,
  commitRailPlan,
  commitRailStation,
  commitRoadPlan,
  completeRailSegment,
  CONFIG_VERSION,
  getBorderTileIndex,
  previewRailPlan,
  previewRailStation,
  previewRoadPlan,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
import { encodeTerrain } from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import { createGameClient, type GameClient, type SyncCityInput } from '../net/game-client';
import { buildSyncQueueStorageKey } from '../net/sync-queue';
import { type BorderUiEvent, createBorderController } from './border-controller';
import { pickDragBorderEdge, planConnectHighwayStub, planConnectRailStub } from './border-preview';
import { selectBorderPortDisplayItem } from './border-selectors';
import {
  makeBorderTestSession,
  makeFlatTestTerrain,
  makeMemoryTestStorage,
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
  TEST_BORDER_BASE_TIME,
} from './border-test-helpers';
import { createBuildController } from './build-controller';
import { mergeCapturedBuildSyncBatches } from './build-sync-input';
import { createStartFlow } from './start-flow';
import { writeLocalCityCache } from './start-flow-types';
import { createSyncController } from './sync-controller';

const BASE_TIME = TEST_BORDER_BASE_TIME;
const DAY_MS = 86_400_000;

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

function makeAllEdgeBuildableFlatTerrain() {
  const flat = makeFlatTestTerrain();
  flat.edgeBuildableBits.fill(0xff);
  return flat;
}

function resolveAdjacentEdge(
  slotA: { readonly x: number; readonly y: number },
  slotB: { readonly x: number; readonly y: number },
): 'N' | 'E' | 'S' | 'W' | null {
  const dx = slotB.x - slotA.x;
  const dy = slotB.y - slotA.y;
  if (dx === 1 && dy === 0) return 'E';
  if (dx === -1 && dy === 0) return 'W';
  if (dx === 0 && dy === 1) return 'S';
  if (dx === 0 && dy === -1) return 'N';
  return null;
}

/** 创建一对相邻活跃城市（均已过保护期、指定等级与足够资金），返回双方客户端与相邻方向。 */
async function setupTwoAdjacentCities(params: {
  readonly serverNow: () => number;
  readonly advanceNow: (ms: number) => void;
  readonly levelA: number;
  readonly levelB: number;
}) {
  const server = createMemoryServer({ now: params.serverNow, conflictRetryDelayMs: 1 });
  const clientA = createGameClient({ callGame: (req) => server.call(req, 'openid-fix-a') });
  const clientB = createGameClient({ callGame: (req) => server.call(req, 'openid-fix-b') });

  await clientA.enter(CONFIG_VERSION);
  await clientA.agreePrivacy(REQUIRED_PRIVACY_VERSION);
  const previewA = await clientA.previewSlot();
  const createdA = await clientA.createCity(previewA.current.slotId, '甲城');

  await clientB.enter(CONFIG_VERSION);
  await clientB.agreePrivacy(REQUIRED_PRIVACY_VERSION);
  let previewB = await clientB.previewSlot();
  const slotA = server.database.slots.get(createdA.city.slotId);
  if (!slotA) throw new Error('slotA not found');
  let slotB = server.database.slots.get(previewB.current.slotId);
  if (!slotB || resolveAdjacentEdge(slotA, slotB) === null) {
    const adj = Array.from(server.database.slots.values()).find(
      (s) =>
        s.region_id === slotA.region_id &&
        s.city_id === null &&
        resolveAdjacentEdge(slotA, s) !== null,
    );
    if (!adj) throw new Error('No adjacent slot found');
    previewB = await clientB.selectSlot(adj.id);
    slotB = adj;
  }
  const createdB = await clientB.createCity(previewB.current.slotId, '乙城');

  // 写入统一平坦地形与全边可建区间到内存后端，确保两端地形完全一致
  const flatBytes = encodeTerrain(makeAllEdgeBuildableFlatTerrain());
  server.database.terrainFiles.set(createdA.city.terrainFileId, flatBytes);
  server.database.terrainFiles.set(createdB.city.terrainFileId, flatBytes);
  const fullEdge = [{ start: 4, end: 251 }];
  slotA.edge_buildable = { N: fullEdge, E: fullEdge, S: fullEdge, W: fullEdge };
  slotB.edge_buildable = { N: fullEdge, E: fullEdge, S: fullEdge, W: fullEdge };

  // 推进超过新手保护期，并设置目标等级与资金
  params.advanceNow(4 * DAY_MS);
  const cityDocA = server.database.cities.get(createdA.city.cityId);
  const cityDocB = server.database.cities.get(createdB.city.cityId);
  if (!cityDocA || !cityDocB) throw new Error('Expected both city docs');
  const xpFor = (lvl: number) => BALANCE_CONFIG_V1.experience.levelThresholds[lvl - 1] ?? 0;
  cityDocA.level = params.levelA;
  cityDocA.xp = xpFor(params.levelA);
  cityDocA.xp_total = xpFor(params.levelA);
  cityDocA.xp_level_at = Array.from({ length: params.levelA + 1 }, () => BASE_TIME);
  cityDocA.money = 10_000_000;
  cityDocA.protected_until = BASE_TIME - 1_000;
  cityDocB.level = params.levelB;
  cityDocB.xp = xpFor(params.levelB);
  cityDocB.xp_total = xpFor(params.levelB);
  cityDocB.xp_level_at = Array.from({ length: params.levelB + 1 }, () => BASE_TIME);
  cityDocB.money = 10_000_000;
  cityDocB.protected_until = BASE_TIME - 1_000;

  const edgeFromA = resolveAdjacentEdge(slotA, slotB);
  if (!edgeFromA) throw new Error('Expected B to be adjacent to A');
  const oppMap = { N: 'S', S: 'N', E: 'W', W: 'E' } as const;
  return {
    server,
    clientA,
    clientB,
    cityA: createdA.city,
    cityB: createdB.city,
    sessionA: createdA.sessionId,
    sessionB: createdB.sessionId,
    edgeFromA,
    edgeFromB: oppMap[edgeFromA],
  };
}

/** 构造在指定边与坐标上的垂直贴边线段（起点在内侧，终点在边界）。 */
function makeOrthogonalEdgeWaypoints(
  edge: 'N' | 'E' | 'S' | 'W',
  cell: number,
  inwardDist: number,
): readonly [
  { readonly x: number; readonly y: number },
  { readonly x: number; readonly y: number },
] {
  const max = SIM_MAP_SIZE - 1;
  if (edge === 'N')
    return [
      { x: cell, y: inwardDist },
      { x: cell, y: 0 },
    ];
  if (edge === 'S')
    return [
      { x: cell, y: max - inwardDist },
      { x: cell, y: max },
    ];
  if (edge === 'W')
    return [
      { x: inwardDist, y: cell },
      { x: 0, y: cell },
    ];
  return [
    { x: max - inwardDist, y: cell },
    { x: max, y: cell },
  ];
}

function createPairedCityControllers(
  env: Awaited<ReturnType<typeof setupTwoAdjacentCities>>,
  nowFn: () => number,
  levels: { readonly levelA: number; readonly levelB: number },
) {
  const storageA = makeMemoryTestStorage();
  const storageB = makeMemoryTestStorage();
  const sessionA = makeBorderTestSession({ level: levels.levelA, money: 10_000_000 });
  const sessionB = makeBorderTestSession({ level: levels.levelB, money: 10_000_000 });
  const syncA = createSyncController({
    cityId: env.cityA.cityId,
    sessionId: env.sessionA,
    syncSeq: 0,
    money: 10_000_000,
    creditsApplied: 0,
    client: env.clientA,
    kvStorage: storageA,
    now: nowFn,
  });
  const syncB = createSyncController({
    cityId: env.cityB.cityId,
    sessionId: env.sessionB,
    syncSeq: 0,
    money: 10_000_000,
    creditsApplied: 0,
    client: env.clientB,
    kvStorage: storageB,
    now: nowFn,
  });
  const borderA = createBorderController({
    cityId: env.cityA.cityId,
    session: sessionA,
    client: env.clientA,
    syncExecutor: syncA,
    storage: storageA,
    getPlayerId: () => 'pA',
    getIsOnline: () => true,
    now: nowFn,
  });
  const borderB = createBorderController({
    cityId: env.cityB.cityId,
    session: sessionB,
    client: env.clientB,
    syncExecutor: syncB,
    storage: storageB,
    getPlayerId: () => 'pB',
    getIsOnline: () => true,
    now: nowFn,
  });
  return {
    sessionA,
    sessionB,
    syncA,
    syncB,
    borderA,
    borderB,
    dispose() {
      borderA.dispose();
      borderB.dispose();
      syncA.dispose();
      syncB.dispose();
    },
  };
}

function makeParallelEdgeSegment(
  edge: 'N' | 'E' | 'S' | 'W',
  cell: number,
  depth: number,
  deltaStart: number,
  deltaEnd: number,
): readonly [
  { readonly x: number; readonly y: number },
  { readonly x: number; readonly y: number },
] {
  const [anchor] = makeOrthogonalEdgeWaypoints(edge, cell, depth);
  if (edge === 'N' || edge === 'S') {
    return [
      { x: cell + deltaStart, y: anchor.y },
      { x: cell + deltaEnd, y: anchor.y },
    ];
  }
  return [
    { x: anchor.x, y: cell + deltaStart },
    { x: anchor.x, y: cell + deltaEnd },
  ];
}

function resolveStationSeedAnchor(
  edge: 'N' | 'E' | 'S' | 'W',
  cell: number,
  p9: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } {
  const inwardStep = edge === 'N' || edge === 'W' ? 1 : -1;
  if (edge === 'N' || edge === 'S') {
    return { x: cell + 2, y: Math.min(p9.y, p9.y + inwardStep) };
  }
  return { x: Math.min(p9.x, p9.x + inwardStep), y: cell + 2 };
}

async function seedCityARailMainNet(params: {
  readonly sessionA: ReturnType<typeof makeBorderTestSession>;
  readonly syncA: ReturnType<typeof createSyncController>;
  readonly edge: 'N' | 'E' | 'S' | 'W';
  readonly cell: number;
  readonly nowMs: number;
}) {
  const { sessionA, syncA, edge, cell, nowMs } = params;
  const [p9, p0] = makeOrthogonalEdgeWaypoints(edge, cell, 9);
  const roadCommit = commitRoadPlan(
    sessionA.getState(),
    sessionA.getTerrainView(),
    previewRoadPlan(sessionA.getState(), sessionA.getTerrainView(), {
      grade: 'two_lane',
      waypoints: [...makeParallelEdgeSegment(edge, cell, 11, -4, 8)],
    }),
    nowMs,
  );
  const railCommit = commitRailPlan(
    sessionA.getState(),
    sessionA.getTerrainView(),
    previewRailPlan(sessionA.getState(), sessionA.getTerrainView(), {
      waypoints: [...makeParallelEdgeSegment(edge, cell, 9, -6, 8)],
    }),
    nowMs,
  );
  if (!roadCommit.ok || !railCommit.ok) throw new Error('City A rail seed failed');
  for (const rId of railCommit.createdRailIds) completeRailSegment(sessionA.getState(), rId);
  for (const cId of railCommit.createdConstructionIds)
    sessionA.getState().constructions.delete(cId);

  const stAnchor = resolveStationSeedAnchor(edge, cell, p9);
  const stCommit = commitRailStation(
    sessionA.getState(),
    sessionA.getTerrainView(),
    previewRailStation(sessionA.getState(), sessionA.getTerrainView(), {
      kind: 'rail_freight_station',
      anchorX: stAnchor.x,
      anchorY: stAnchor.y,
    }),
    nowMs,
  );
  if (!stCommit.ok) throw new Error('City A station seed failed');
  syncA.enqueueLocalChanges({
    moneyDelta:
      roadCommit.syncDelta.moneyDelta +
      railCommit.syncDelta.moneyDelta +
      stCommit.syncDelta.moneyDelta,
    expenseReported:
      roadCommit.syncDelta.expenseReported +
      railCommit.syncDelta.expenseReported +
      stCommit.syncDelta.expenseReported,
    changes: {
      roadsUpsert: roadCommit.syncDelta.roadsUpsert,
      railsUpsert: railCommit.syncDelta.railsUpsert,
      objectsUpsert: stCommit.syncDelta.objectsUpsert,
      constructionsUpsert: [
        ...roadCommit.syncDelta.constructionsUpsert,
        ...railCommit.syncDelta.constructionsUpsert,
        ...stCommit.syncDelta.constructionsUpsert,
      ],
    },
  });
  await syncA.syncNow();
  return { p9, p0 };
}

function resolveAdjacentRoadAnchor(
  edge: 'N' | 'E' | 'S' | 'W',
  rect: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  },
) {
  if (edge === 'N') return { x: rect.anchorX, y: rect.anchorY + rect.depth };
  if (edge === 'S') return { x: rect.anchorX, y: rect.anchorY - 1 };
  if (edge === 'W') return { x: rect.anchorX + rect.width, y: rect.anchorY };
  return { x: rect.anchorX - 1, y: rect.anchorY };
}

async function seedCityBMainRoadNearRect(params: {
  readonly sessionB: ReturnType<typeof makeBorderTestSession>;
  readonly syncB: ReturnType<typeof createSyncController>;
  readonly edge: 'N' | 'E' | 'S' | 'W';
  readonly rect: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  };
  readonly nowMs: number;
}) {
  const start = resolveAdjacentRoadAnchor(params.edge, params.rect);
  const commit = commitRoadPlan(
    params.sessionB.getState(),
    params.sessionB.getTerrainView(),
    previewRoadPlan(params.sessionB.getState(), params.sessionB.getTerrainView(), {
      grade: 'two_lane',
      waypoints: [start, { x: Math.min(250, Math.max(5, start.x + 2)), y: start.y }],
    }),
    params.nowMs,
  );
  if (!commit.ok) throw new Error('City B road seed failed');
  params.syncB.enqueueLocalChanges({
    moneyDelta: commit.syncDelta.moneyDelta,
    expenseReported: commit.syncDelta.expenseReported,
    changes: {
      roadsUpsert: commit.syncDelta.roadsUpsert,
      constructionsUpsert: commit.syncDelta.constructionsUpsert,
    },
  });
  await params.syncB.syncNow();
}

async function buildCityAHighwayStub(params: {
  readonly sessionA: ReturnType<typeof makeBorderTestSession>;
  readonly borderA: ReturnType<typeof createBorderController>;
  readonly edge: 'N' | 'E' | 'S' | 'W';
  readonly cell: number;
  readonly nowMs: number;
}): Promise<string> {
  const { sessionA, borderA, edge, cell, nowMs } = params;
  const [hwStart, hwEnd] = makeOrthogonalEdgeWaypoints(edge, cell, 8);
  const [roadMid] = makeOrthogonalEdgeWaypoints(edge, cell, 11);
  const [spurEnd] = makeOrthogonalEdgeWaypoints(edge, cell, 9);
  const isHoriz = edge === 'N' || edge === 'S';
  const roadCommit = commitRoadPlan(
    sessionA.getState(),
    sessionA.getTerrainView(),
    previewRoadPlan(sessionA.getState(), sessionA.getTerrainView(), {
      grade: 'two_lane',
      waypoints: [
        isHoriz ? { x: cell - 4, y: roadMid.y } : { x: roadMid.x, y: cell - 4 },
        isHoriz ? { x: cell + 4, y: roadMid.y } : { x: roadMid.x, y: cell + 4 },
      ],
    }),
    nowMs,
  );
  const hwCommit = commitRoadPlan(
    sessionA.getState(),
    sessionA.getTerrainView(),
    previewRoadPlan(sessionA.getState(), sessionA.getTerrainView(), {
      grade: 'highway',
      elevated: false,
      waypoints: [hwStart, hwEnd],
    }),
    nowMs,
  );
  const spurCommit = commitRoadPlan(
    sessionA.getState(),
    sessionA.getTerrainView(),
    previewRoadPlan(sessionA.getState(), sessionA.getTerrainView(), {
      grade: 'two_lane',
      waypoints: [roadMid, spurEnd],
    }),
    nowMs,
  );
  if (!roadCommit.ok || !hwCommit.ok || !spurCommit.ok)
    throw new Error('City A highway seed failed');
  const edgeCheckA = await borderA.checkEdgeForStroke(edge, 'highway');
  const pairId = edgeCheckA.result?.pairId ?? '';
  const out = await borderA.submitBuildBorder({
    moneyDelta:
      roadCommit.syncDelta.moneyDelta +
      hwCommit.syncDelta.moneyDelta +
      spurCommit.syncDelta.moneyDelta,
    expenseReported:
      roadCommit.syncDelta.expenseReported +
      hwCommit.syncDelta.expenseReported +
      spurCommit.syncDelta.expenseReported,
    changes: {
      roadsUpsert: [
        ...roadCommit.syncDelta.roadsUpsert,
        ...hwCommit.syncDelta.roadsUpsert,
        ...spurCommit.syncDelta.roadsUpsert,
      ],
      objectsUpsert: [...hwCommit.syncDelta.objectsUpsert, ...spurCommit.syncDelta.objectsUpsert],
      constructionsUpsert: [
        ...roadCommit.syncDelta.constructionsUpsert,
        ...hwCommit.syncDelta.constructionsUpsert,
        ...spurCommit.syncDelta.constructionsUpsert,
      ],
    },
    pairId,
    kind: 'highway',
    cell,
    head: 'highway',
    constructionId: hwCommit.createdConstructionIds[0],
    schemeCost: hwCommit.syncDelta.expenseReported,
    schemeFinishAt: nowMs,
  });
  expect(out.ok).toBe(true);
  return pairId;
}

function resolveTwoLaneTipNearStub(edge: 'N' | 'E' | 'S' | 'W', cell: number) {
  if (edge === 'N') return { x: cell, y: 2 };
  if (edge === 'S') return { x: cell, y: SIM_MAP_SIZE - 3 };
  if (edge === 'W') return { x: 2, y: cell };
  return { x: SIM_MAP_SIZE - 3, y: cell };
}

async function runCityARailBorderStubBuild(params: {
  readonly ctrls: ReturnType<typeof createPairedCityControllers>;
  readonly edge: 'N' | 'E' | 'S' | 'W';
  readonly cell: number;
  readonly nowMs: number;
}): Promise<string> {
  const { ctrls, edge, cell, nowMs } = params;
  const { p9, p0 } = await seedCityARailMainNet({
    sessionA: ctrls.sessionA,
    syncA: ctrls.syncA,
    edge,
    cell,
    nowMs,
  });
  const edgeCheckA = await ctrls.borderA.checkEdgeForStroke(edge, 'rail');
  expect(edgeCheckA.result?.allowed).toBe(true);
  const pairId = edgeCheckA.result?.pairId ?? '';

  const buildCtrlA = createBuildController({
    session: ctrls.sessionA,
    syncController: ctrls.syncA,
    nowMs: () => nowMs,
  });
  buildCtrlA.selectTool('rail_track');
  buildCtrlA.setBorderConstraints({
    allowedBorderRailTiles: new Set([getBorderTileIndex(edge, cell)]),
  });
  buildCtrlA.beginStroke(p9.x, p9.y);
  buildCtrlA.updateStroke(p0.x, p0.y);
  buildCtrlA.endStroke();
  expect(buildCtrlA.getSnapshot(nowMs).railPreview?.valid).toBe(true);

  const { result: railBuildRes, batches: railBatches } = buildCtrlA.captureLocalSync(() =>
    buildCtrlA.confirmPreview(nowMs),
  );
  if (!railBuildRes.ok) throw new Error(`D3b rail confirm failed: ${railBuildRes.errorCode}`);
  const railPayload = mergeCapturedBuildSyncBatches(railBatches);
  expect(railPayload.changes?.railsUpsert?.length).toBeGreaterThan(0);
  expect(ctrls.syncA.getStatus().pendingBatchCount).toBe(0);

  const buildOutcome = await ctrls.borderA.submitBuildBorder({
    ...railPayload,
    pairId,
    kind: 'rail',
    cell,
    head: 'rail',
    constructionId: railBuildRes.createdConstructionIds[0],
    schemeCost: railPayload.expenseReported,
    schemeFinishAt: nowMs,
  });
  expect(buildOutcome.ok).toBe(true);
  expect(buildOutcome.syncResult?.adjustDelta).toBe(0);
  return pairId;
}

describe('核实 #1 / #2 客户端端到端与内存后端联调（D3b 铁路、G3 货运站、D4b 匝道、D8 取消接线、串行锁）', () => {
  it('D3b 铁路线头 + G3 独立货运站（本城无铁轨）+ D8 取消在建接线工程不误走 cancel_stub（内存后端端到端）', async () => {
    let nowMs = BASE_TIME;
    const env = await setupTwoAdjacentCities({
      serverNow: () => nowMs,
      advanceNow: (ms) => {
        nowMs += ms;
      },
      levelA: 3,
      levelB: 3,
    });
    const cell = 120;
    const ctrls = createPairedCityControllers(env, () => nowMs, { levelA: 3, levelB: 3 });

    // 1. D3b 铁路贴边同批原子上送
    const pairId = await runCityARailBorderStubBuild({ ctrls, edge: env.edgeFromA, cell, nowMs });
    nowMs += 3_600_000;
    await env.server.runTick();

    // 2. G3 乙城（0 铁轨）放置独立 4×2 货运站并冻结期限
    await ctrls.borderB.refreshBorderPorts();
    const [stationRect] = ctrls.borderB.getConnectRailHighlights(env.edgeFromB, cell).validRects;
    if (!stationRect) throw new Error('Expected valid station rect');
    await seedCityBMainRoadNearRect({
      sessionB: ctrls.sessionB,
      syncB: ctrls.syncB,
      edge: env.edgeFromB,
      rect: stationRect,
      nowMs,
    });
    expect(ctrls.sessionB.getState().rails.size).toBe(0);

    const buildCtrlB = createBuildController({
      session: ctrls.sessionB,
      syncController: ctrls.syncB,
      nowMs: () => nowMs,
    });
    buildCtrlB.selectTool('rail_freight_station');
    buildCtrlB.setBorderConstraints({
      allowedBorderStationTiles: new Set([getBorderTileIndex(env.edgeFromB, cell)]),
      stationPlacementOverride: {
        anchorX: stationRect.anchorX,
        anchorY: stationRect.anchorY,
        orientation: stationRect.width >= stationRect.depth ? 'horizontal' : 'vertical',
      },
    });
    buildCtrlB.setRailStationAnchor(stationRect.anchorX, stationRect.anchorY);
    const { result: stationRes, batches: stationBatches } = buildCtrlB.captureLocalSync(() =>
      buildCtrlB.confirmPreview(nowMs),
    );
    if (!stationRes.ok) throw new Error(`G3 station confirm failed: ${stationRes.errorCode}`);
    const stationPayload = mergeCapturedBuildSyncBatches(stationBatches);
    expect(stationPayload.changes?.objectsUpsert?.[0]?.subtype).toBe('rail_freight_station');
    expect(ctrls.syncB.getStatus().pendingBatchCount).toBe(0);

    const stationConstructionId = stationRes.createdConstructionIds[0] ?? 0;
    const connectOut = await ctrls.borderB.submitConnectBorder({
      ...stationPayload,
      pairId,
      kind: 'rail',
      head: 'freight_station',
      cell,
      constructionId: stationConstructionId,
      schemeCost: stationPayload.expenseReported,
      schemeFinishAt: nowMs + BALANCE_CONFIG_V1.time.constructionSec.railFreightStation * 1_000,
    });
    expect(connectOut.ok).toBe(true);
    expect(connectOut.freezesDeadline).toBe(true);
    expect(connectOut.syncResult?.adjustDelta).toBe(0);

    // 3. 核实 #2：D8 取消在建 connect_border 工程走 cancel_connect 解冻，不向甲城发 neighbor_removed
    expect(ctrls.borderB.findBorderPortForConstruction(stationConstructionId)).toEqual({
      pairId,
      kind: 'rail',
      action: 'cancel_connect',
    });
    nowMs += 5_000;
    const { result: cancelLocal, batches: cancelBatches } = buildCtrlB.captureLocalSync(() =>
      buildCtrlB.cancelConstructionSite(stationConstructionId, nowMs),
    );
    expect(cancelLocal.ok).toBe(true);
    const cancelOut = await ctrls.borderB.submitCancelConnect({
      ...mergeCapturedBuildSyncBatches(cancelBatches),
      constructionId: stationConstructionId,
    });
    expect(cancelOut.ok).toBe(true);
    expect(ctrls.borderB.getPortDisplay(pairId, 'rail', nowMs)?.ourSide.state).toBe('running');
    const mailsA = await env.clientA.listMails();
    expect(mailsA.items.some((m) => m.kind === 'neighbor_removed')).toBe(false);

    ctrls.dispose();
  });

  function commitCityBD4bTwoLaneWithRamp(params: {
    readonly sessionB: ReturnType<typeof makeBorderTestSession>;
    readonly syncB: ReturnType<typeof createSyncController>;
    readonly borderB: ReturnType<typeof createBorderController>;
    readonly edgeFromB: 'N' | 'E' | 'S' | 'W';
    readonly pairId: string;
    readonly cell: number;
    readonly nowMs: number;
  }) {
    const { sessionB, syncB, borderB, edgeFromB, pairId, cell, nowMs } = params;
    const buildCtrlB = createBuildController({
      session: sessionB,
      syncController: syncB,
      nowMs: () => nowMs,
    });
    const [startB] = makeOrthogonalEdgeWaypoints(edgeFromB, cell, 6);
    const tipB = resolveTwoLaneTipNearStub(edgeFromB, cell);
    buildCtrlB.selectTool('two_lane');
    buildCtrlB.beginStroke(startB.x, startB.y);
    buildCtrlB.updateStroke(tipB.x, tipB.y);
    buildCtrlB.endStroke();

    const roadSnap = buildCtrlB.getSnapshot(nowMs).roadPreview;
    if (!roadSnap) throw new Error('Expected two_lane road preview');
    const plan = borderB.planConnectHighway({
      pairId,
      roadPlanTiles: roadSnap.pathTiles,
      grade: 'two_lane',
      roadBuildCost: roadSnap.totalCost,
    });
    if (!plan?.ok || !plan.rampRect) throw new Error('Expected valid D4b ramp plan');

    const moneyBefore = sessionB.getState().money;
    buildCtrlB.setBorderConstraints({
      stubRampOverride: {
        borderTile: getBorderTileIndex(edgeFromB, cell),
        rect: plan.rampRect,
      },
    });
    const { result: commitRes, batches } = buildCtrlB.captureLocalSync(() =>
      buildCtrlB.confirmPreview(nowMs),
    );
    if (!commitRes.ok) throw new Error(`D4b commit failed: ${commitRes.errorCode}`);
    return {
      roadCost: roadSnap.totalCost,
      moneyBefore,
      payload: mergeCapturedBuildSyncBatches(batches),
    };
  }

  it('D4b 两车道自动匝道同批原子上送：本地落盘 ramp + roadsUpsert + objectsUpsert，服务端识别匝道并 freezesDeadline=true', async () => {
    let nowMs = BASE_TIME;
    const env = await setupTwoAdjacentCities({
      serverNow: () => nowMs,
      advanceNow: (ms) => {
        nowMs += ms;
      },
      levelA: 7,
      levelB: 1,
    });
    const cell = 110;
    const ctrls = createPairedCityControllers(env, () => nowMs, { levelA: 7, levelB: 1 });
    const pairId = await buildCityAHighwayStub({
      sessionA: ctrls.sessionA,
      borderA: ctrls.borderA,
      edge: env.edgeFromA,
      cell,
      nowMs,
    });
    nowMs += 3_600_000;
    await env.server.runTick();

    await ctrls.borderB.refreshBorderPorts();
    const { roadCost, moneyBefore, payload } = commitCityBD4bTwoLaneWithRamp({
      sessionB: ctrls.sessionB,
      syncB: ctrls.syncB,
      borderB: ctrls.borderB,
      edgeFromB: env.edgeFromB,
      pairId,
      cell,
      nowMs,
    });

    const rampFac = Array.from(ctrls.sessionB.getState().facilities.values()).find(
      (f) => f.subtype === 'ramp',
    );
    if (!rampFac) throw new Error('Expected ramp facility');
    expect(ctrls.sessionB.getState().money).toBe(
      moneyBefore - (roadCost + BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost),
    );
    const changes = payload.changes;
    if (!changes) throw new Error('Expected captured changes');
    expect(changes.roadsUpsert?.length).toBeGreaterThan(0);
    expect(changes.objectsUpsert?.some((o) => o.subtype === 'ramp')).toBe(true);
    expect(ctrls.syncB.getStatus().pendingBatchCount).toBe(0);

    const rampConstructionId = changes.constructionsUpsert?.find(
      (c) => c.objectId === rampFac.id,
    )?.id;
    const connectOut = await ctrls.borderB.submitConnectBorder({
      ...payload,
      pairId,
      kind: 'highway',
      head: 'ramp',
      cell,
      constructionId: rampConstructionId,
      schemeCost: payload.expenseReported,
      schemeFinishAt: nowMs + BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000,
    });
    expect(connectOut.ok).toBe(true);
    expect(connectOut.freezesDeadline).toBe(true);
    expect(connectOut.syncResult?.adjustDelta).toBe(0);

    ctrls.dispose();
  });

  it('SyncController 串行互斥锁与前置积压先刷：并发 syncNow 与 executeImmediateSync 绝不同时在途且序号严格递增', async () => {
    const storage = makeMemoryTestStorage();
    let inFlightCount = 0;
    let maxConcurrent = 0;
    const receivedSeqs: number[] = [];
    const resolvers: (() => void)[] = [];

    const syncCity = vi.fn(
      (input: SyncCityInput) =>
        new Promise<CitySyncResult>((resolve) => {
          inFlightCount += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlightCount);
          receivedSeqs.push(input.syncSeq);
          const nextSeq = input.syncSeq + 1;
          resolvers.push(() => {
            inFlightCount -= 1;
            resolve(
              makeSyncResult({
                syncSeq: nextSeq,
                immediateOpResults: (input.immediateOps ?? []).map((op) => ({
                  opId: op.opId,
                  type: op.type,
                  pairId: op.pairId,
                  kind: op.kind,
                  status: 'accepted',
                })),
              }),
            );
          });
        }),
    );

    const syncCtrl = createSyncController({
      cityId: 'c1',
      sessionId: 's1',
      syncSeq: 5,
      money: 1_000_000,
      creditsApplied: 0,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: storage,
      now: () => BASE_TIME,
    });

    // 入队 1 笔前置积压，启动普通 syncNow，同时并发触发 executeImmediateSync
    syncCtrl.enqueueLocalChanges({ batchId: 'backlog-1', moneyDelta: -1_000 });
    const pFlush = syncCtrl.syncNow();
    const pImm = syncCtrl.executeImmediateSync({
      moneyDelta: -5_000,
      immediateOps: [
        { opId: 'imm_1', type: 'demolish_border', pairId: 'p1', kind: 'highway' },
        { opId: 'imm_2', type: 'demolish_border', pairId: 'p2', kind: 'rail' },
      ],
    });

    // 同一时刻仅 1 个请求在途（先发前置积压）
    expect(syncCity).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);
    resolvers.shift()?.();
    await pFlush;

    // 前置积压完成后才发第二笔原子立即同步，且 syncSeq 推进为 6，两条 demolish_border 合包发送
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(2);
    });
    expect(maxConcurrent).toBe(1);
    expect(syncCity.mock.calls[1]?.[0]?.immediateOps).toHaveLength(2);
    resolvers.shift()?.();
    await pImm;

    expect(receivedSeqs).toEqual([5, 6]);
    expect(syncCtrl.getStatus().syncSeq).toBe(7);
    syncCtrl.dispose();
  });
});

describe('核实 #11 / #13 / #14 / #20 客户端状态同步、配对校验、选边与进度计算回归', () => {
  it('核实 #11a：runRefreshBorderPorts 在途期间再次触发刷新会等待二次拉取完成，TAKEN_BY_NEIGHBOR 稳定飞 G2', async () => {
    const storage = makeMemoryTestStorage();
    const session = makeBorderTestSession({ level: 7, money: 3_000_000 });
    const events: BorderUiEvent[] = [];

    let resolveP1: ((v: BorderListResult) => void) | null = null;
    let resolveP2: ((v: BorderListResult) => void) | null = null;
    const listBorderPorts = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<BorderListResult>((resolve) => {
            resolveP1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<BorderListResult>((resolve) => {
            resolveP2 = resolve;
          }),
      );

    const neighborPair = makeTestBorderPair({
      pairId: 'p_race',
      edge: 'E',
      ports: {
        highway: makeTestBorderPort({
          cell: 88,
          ourSide: makeTestBorderSide({ state: 'running', deadline: BASE_TIME + 5 * DAY_MS }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
      },
    });

    const syncCtrl = createSyncController({
      cityId: 'c1',
      sessionId: 's1',
      syncSeq: 0,
      money: 3_000_000,
      creditsApplied: 0,
      client: {
        syncCity: vi.fn((req: SyncCityInput) =>
          Promise.resolve(
            makeSyncResult({
              syncSeq: req.syncSeq + 1,
              immediateOpResults: (req.immediateOps ?? []).map((op) => ({
                opId: op.opId,
                type: op.type,
                pairId: op.pairId,
                kind: op.kind,
                status: 'rejected',
                reasonCode: 'TAKEN_BY_NEIGHBOR',
              })),
            }),
          ),
        ),
        listCredits: vi.fn(),
      },
      kvStorage: storage,
      now: () => BASE_TIME,
    });

    const ctrl = createBorderController({
      cityId: 'c1',
      session,
      client: { listBorderPorts, checkBorderEdge: vi.fn() },
      syncExecutor: syncCtrl,
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    ctrl.subscribeUiEvents((e) => events.push(e));

    // P1 在途（返回空列表）
    const p1 = ctrl.refreshBorderPorts();
    // P1 尚未完成时触发 submitBuildBorder 被 TAKEN_BY_NEIGHBOR 拒绝 -> 必须等待 P2 完成！
    const submitPromise = ctrl.submitBuildBorder({
      pairId: 'p_race',
      kind: 'highway',
      cell: 88,
      head: 'highway',
    });

    // 先放行 P1（旧数据，无接口），此时 submitPromise 尚未结束，且 P2 应已发出
    (resolveP1 as ((v: BorderListResult) => void) | null)?.({
      serverTime: BASE_TIME,
      portsVersion: 1,
      runningPort: null,
      pairs: [],
    });
    await p1;
    await vi.waitFor(() => {
      expect(listBorderPorts).toHaveBeenCalledTimes(2);
    });
    // 放行 P2（包含对手抢先建好的接口）
    (resolveP2 as ((v: BorderListResult) => void) | null)?.({
      serverTime: BASE_TIME + 500,
      portsVersion: 2,
      runningPort: null,
      pairs: [neighborPair],
    });
    const outcome = await submitPromise;
    expect(outcome.ok).toBe(false);
    expect(outcome.reasonCode).toBe('TAKEN_BY_NEIGHBOR');
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'fly_to_port_and_open_g2',
        pairId: 'p_race',
        portKind: 'highway',
        edge: 'E',
        cell: 88,
      }),
    );

    ctrl.dispose();
    syncCtrl.dispose();
  });

  it('核实 #11b：本地工地已完工消失后收到 cancelled，先按 cancelledRefund/schemeCost 退款并发绿色飘字，绝不被 border.list 吞掉', async () => {
    const storage = makeMemoryTestStorage();
    const session = makeBorderTestSession({ level: 7, money: 2_000_000 });
    const events: BorderUiEvent[] = [];

    // 本地已无 constructionId=999（模拟已完工消失），但 border.list 里带有 cancelledConstruction: 999
    const pairWithCancelled: BorderPairView = makeTestBorderPair({
      pairId: 'p_cancel',
      edge: 'E',
      ports: {
        highway: makeTestBorderPort({
          cell: 100,
          ourSide: makeTestBorderSide({ cancelledConstruction: 999 }),
          neighborSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
        }),
      },
    });
    const syncCtrl = createSyncController({
      cityId: 'c1',
      sessionId: 's1',
      syncSeq: 0,
      money: 2_000_000,
      creditsApplied: 0,
      client: {
        syncCity: vi.fn((req: SyncCityInput) =>
          Promise.resolve(
            makeSyncResult({
              syncSeq: req.syncSeq + 1,
              immediateOpResults: (req.immediateOps ?? []).map((op) => ({
                opId: op.opId,
                type: op.type,
                pairId: op.pairId,
                kind: op.kind,
                status: 'cancelled',
                reasonCode: 'TAKEN_BY_NEIGHBOR',
                cancelledRefund: 350_000,
              })),
            }),
          ),
        ),
        listCredits: vi.fn(),
      },
      kvStorage: storage,
      now: () => BASE_TIME,
    });
    const ctrl = createBorderController({
      cityId: 'c1',
      session,
      client: {
        listBorderPorts: vi.fn(() =>
          Promise.resolve({
            serverTime: BASE_TIME,
            portsVersion: 2,
            runningPort: null,
            pairs: [pairWithCancelled],
          }),
        ),
        checkBorderEdge: vi.fn(),
      },
      syncExecutor: syncCtrl,
      storage,
      getPlayerId: () => 'p1',
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    ctrl.subscribeUiEvents((e) => events.push(e));

    const out = await ctrl.submitBuildBorder({
      pairId: 'p_cancel',
      kind: 'highway',
      cell: 100,
      constructionId: 999,
      schemeCost: 350_000,
    });
    expect(out.status).toBe('cancelled');
    expect(session.getState().money).toBe(2_350_000);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'money_float',
        amount: 350_000,
        text: '+¥3,500',
        constructionId: 999,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'fly_to_port_and_open_g2',
        pairId: 'p_cancel',
        cell: 100,
      }),
    );
    ctrl.dispose();
    syncCtrl.dispose();
  });

  it('核实 #11c：离线冷启恢复在线时即使 portsVersion 等于本地缓存版本，也必拉取一次 border.list', async () => {
    const storage = makeMemoryTestStorage();
    const terrain = makeFlatTestTerrain();
    const cachedCity = {
      cityId: 'c_cold',
      name: '冷启城',
      nameStatus: 'approved' as const,
      regionId: 'r1',
      regionName: '北区',
      countryId: 'cn1',
      countryName: '华夏国',
      slotId: 's_1',
      slotX: 1,
      slotY: 1,
      climate: 'temperate' as const,
      level: 4,
      xp: 0,
      xpTotal: 0,
      money: 2_000_000,
      pendingCredits: [],
      creditsApplied: 0,
      syncSeq: 3,
      protectedUntil: 0,
      createdAt: BASE_TIME,
      clockOrigin: BASE_TIME,
      terrainFileId: 't_1',
      terrainCacheKey: 't_1',
      terrainVersion: 1,
      portsVersion: 5,
      runningPort: null,
    };
    writeLocalCityCache(storage, {
      playerId: 'p_cold',
      city: cachedCity,
      money: 2_000_000,
      savedAt: BASE_TIME,
    });

    let online = false;
    const listBorderPorts = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        portsVersion: 5,
        runningPort: null,
        pairs: [makeTestBorderPair({ pairId: 'p_reconnected', edge: 'E' })],
      }),
    );
    const client = {
      enter: vi.fn(() => {
        if (!online) return Promise.reject(new Error('network down'));
        return Promise.resolve({
          serverTime: BASE_TIME + 1_000,
          playerId: 'p_cold',
          privacyVersion: REQUIRED_PRIVACY_VERSION,
          requiredPrivacyVersion: REQUIRED_PRIVACY_VERSION,
          state: 'active_city' as const,
          syncIntervalSec: 120,
          sessionId: 'sess_online',
          city: { ...cachedCity, portsVersion: 5 },
        });
      }),
      downloadTerrain: vi.fn(() => Promise.resolve(new Uint8Array())),
      evictTerrainCache: vi.fn(),
      listBorderPorts,
      checkBorderEdge: vi.fn(),
      listMails: vi.fn(() =>
        Promise.resolve({
          serverTime: BASE_TIME,
          mailVersion: 0,
          pendingCount: 0,
          unreadNoticeCount: 0,
          items: [],
        }),
      ),
      syncCity: vi.fn(() => Promise.resolve(makeSyncResult({ syncSeq: 4 }))),
      listCredits: vi.fn(() =>
        Promise.resolve({ serverTime: BASE_TIME, credits: [], hasMore: false }),
      ),
    } as unknown as GameClient;

    // 预注入模拟地形（通过直接先走 online 或拦截 decodeTerrain：这里使用 start-flow 自身，改用 encodeTerrain）
    const { encodeTerrain } = await import('@city-link/terrain/codec');
    const encodedTerrain = encodeTerrain(terrain);
    (client.downloadTerrain as ReturnType<typeof vi.fn>).mockResolvedValue(encodedTerrain);

    const flow = createStartFlow({ client, storage, now: () => BASE_TIME });
    await flow.start();
    expect(flow.store.get().screen).toBe('city');
    expect(listBorderPorts).toHaveBeenCalledTimes(0);

    // 联网恢复（portsVersion 同为 5）-> 必拉一次 border.list
    online = true;
    await flow.handleNetworkOnline();
    await vi.waitFor(() => {
      expect(listBorderPorts).toHaveBeenCalledTimes(1);
    });
    expect(flow.getBorderController()?.getViewModel().pairs).toHaveLength(1);
    flow.dispose();
  });

  it('核实 #13：禁止 ramp 接 ramp 与 freight_station 接 freight_station，仅允许对应的 highway / rail 接入', () => {
    const session = makeBorderTestSession({ level: 7, money: 5_000_000 });
    const state = session.getState();
    const terrain = session.getTerrainView();

    // 1. 对面是 ramp -> 禁 two_lane(ramp)，允 highway
    const rampNeighborPair = makeTestBorderPair({
      edge: 'N',
      ports: {
        highway: makeTestBorderPort({
          cell: 100,
          ourSide: makeTestBorderSide({ state: 'running', deadline: BASE_TIME + 5 * DAY_MS }),
          neighborSide: makeTestBorderSide({ head: 'ramp', matched: true, state: 'connected' }),
        }),
      },
    });
    const blockedRamp = planConnectHighwayStub({
      state,
      terrain,
      pair: rampNeighborPair,
      roadPlanTiles: makeLineTiles(100, 5, 100, 1),
      grade: 'two_lane',
    });
    expect(blockedRamp.ok).toBe(false);
    expect(blockedRamp.canConfirm).toBe(false);
    expect(blockedRamp.errorCode).toBe('CELL_UNBUILDABLE');

    const allowedHw = planConnectHighwayStub({
      state,
      terrain,
      pair: rampNeighborPair,
      roadPlanTiles: makeLineTiles(100, 5, 100, 0),
      grade: 'highway',
    });
    expect(allowedHw.ok).toBe(true);
    expect(allowedHw.head).toBe('highway');

    // 2. 对面是 freight_station -> 禁 freight_station，允 rail
    const stationNeighborPair = makeTestBorderPair({
      edge: 'N',
      ports: {
        rail: makeTestBorderPort({
          cell: 120,
          ourSide: makeTestBorderSide({ state: 'running', deadline: BASE_TIME + 5 * DAY_MS }),
          neighborSide: makeTestBorderSide({
            head: 'freight_station',
            matched: true,
            state: 'connected',
          }),
        }),
      },
    });
    const blockedStation = planConnectRailStub({
      state,
      terrain,
      pair: stationNeighborPair,
      mode: 'freight_station',
      anchorX: 118,
      anchorY: 0,
    });
    expect(blockedStation.ok).toBe(false);
    expect(blockedStation.canConfirm).toBe(false);
    expect(blockedStation.errorCode).toBe('CELL_UNBUILDABLE');

    const allowedRail = planConnectRailStub({
      state,
      terrain,
      pair: stationNeighborPair,
      mode: 'rail',
      railPlanTiles: makeLineTiles(120, 5, 120, 0),
    });
    expect(allowedRail.ok).toBe(true);
    expect(allowedRail.head).toBe('rail');
  });

  it('核实 #14：pickDragBorderEdge 在角落同时靠近多边时优先真实触边，未触边时选距轨迹终点最近的边', () => {
    // NE 角落：y=5（距 N 为 5 <= 8）且拖到东边 (255, 5) -> 必须选 E 而非 N
    const touchEastNearNorth = makeLineTiles(250, 5, 255, 5);
    expect(pickDragBorderEdge(touchEastNearNorth)).toBe('E');

    // SW 角落：x=6（距 W 为 6 <= 8）且拖到南边 (6, 255) -> 必须选 S
    const touchSouthNearWest = makeLineTiles(6, 250, 6, 255);
    expect(pickDragBorderEdge(touchSouthNearWest)).toBe('S');

    // NE 角落均未触边：终点在 (253, 6)（距 E 为 2，距 N 为 6）-> 选 E
    const nearBothTipCloserToEast = makeLineTiles(248, 6, 253, 6);
    expect(pickDragBorderEdge(nearBothTipCloserToEast)).toBe('E');
  });

  it('核实 #20：estimateFreezeProgress 正常使用 headSince 开工时刻，headSince 缺失或 >= connectFinish 时按配置工期兜底平滑推进', () => {
    const rampDurationMs = BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000;
    const stationDurationMs = BALANCE_CONFIG_V1.time.constructionSec.railFreightStation * 1_000;
    const pair = makeTestBorderPair({ edge: 'E' });
    const ctx = { nowMs: BASE_TIME, cityLevel: 3, isOnline: true, hasSeenFirstConnectGuide: true };

    // 1. 服务端写入 headSince = 开工时刻 -> 50% 进度
    const normalPort = makeTestBorderPort({
      ourSide: makeTestBorderSide({
        state: 'frozen',
        headSince: BASE_TIME - rampDurationMs / 2,
        connectFinish: BASE_TIME + rampDurationMs / 2,
        connectConstruction: 10,
      }),
    });
    expect(
      selectBorderPortDisplayItem(pair, 'highway', normalPort, ctx).freezeProgress,
    ).toBeCloseTo(0.5, 4);

    // 2. headSince === null -> 按 ramp 工期从 connectFinish - rampDurationMs 推算 25% 进度
    const nullHeadSincePort = makeTestBorderPort({
      ourSide: makeTestBorderSide({
        state: 'frozen',
        headSince: null,
        since: BASE_TIME - 3 * DAY_MS,
        connectFinish: BASE_TIME + Math.round(rampDurationMs * 0.75),
        connectConstruction: 11,
      }),
    });
    expect(
      selectBorderPortDisplayItem(pair, 'highway', nullHeadSincePort, ctx).freezeProgress,
    ).toBeCloseTo(0.25, 4);

    // 3. headSince >= connectFinish（历史旧数据）-> 铁路按 railFreightStation 工期推算 60% 进度
    const staleHeadSincePort = makeTestBorderPort({
      ourSide: makeTestBorderSide({
        state: 'frozen',
        headSince: BASE_TIME + Math.round(stationDurationMs * 0.4),
        connectFinish: BASE_TIME + Math.round(stationDurationMs * 0.4),
        connectConstruction: 12,
      }),
    });
    expect(
      selectBorderPortDisplayItem(pair, 'rail', staleHeadSincePort, ctx).freezeProgress,
    ).toBeCloseTo(0.6, 4);

    // 无污染存储验证辅助断言
    expect(buildSyncQueueStorageKey('c1')).toBe('city-link:sync-queue:c1');
  });
});
