import type { CitySyncRequest, SyncBuilding, SyncChanges, ZonePatch } from '@city-link/protocol';
import { PROTOCOL_VERSION } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { stepDailyBuildingEvaluation } from './building-growth';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { rebuildRoadGridAndGraph } from './road-graph';
import { SimScheduler } from './scheduler';
import { ensureBuildingRuntime } from './sim-helpers';
import {
  addRoadSegment,
  buildDeltaZonePatches,
  createCitySimState,
  isZoneForestPaid,
  SIM_MAP_SIZE,
  upsertBuilding,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { estimateChangesBuildCostFloor } from './sync-costs';
import { verifyBaselineRebuild, verifySyncBatch } from './sync-verify';
import type { CityMetaForVerify, VerifySyncBatchResult } from './sync-verify';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';
import type { VerifiedCityState } from './verified-codec';
import { applyZoneBrush, applyZoneOrBuildingDemolish, undoZoneAction } from './zone-actions';
import type { ZoneSyncDelta } from './zone-actions';

const BASE_TIME = 1_700_000_000_000;
const t = (x: number, y: number) => tileIndexOf(x, y, SIM_MAP_SIZE);

function makeFlatTerrain(): SimTerrainView {
  return {
    size: SIM_MAP_SIZE,
    heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)).fill(1),
    surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE).fill(TERRAIN_SURFACE.LAND),
  };
}

function makeCityMeta(level: number, money: number, lastSyncAt: number): CityMetaForVerify {
  const normal = {
    residential: 'normal',
    commercial: 'normal',
    industrial: 'normal',
    agricultural: 'normal',
  } as const;
  return {
    level,
    xp: 0,
    money,
    creditsApplied: 0,
    lastSyncAt,
    taxByClass: normal,
    budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
    verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    verifiedHoursMilli: 0,
    isBot: false,
  };
}

function makeEmptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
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
    opLogCount: 1,
    opLogDigest: 'test',
    ...overrides,
  };
}

function zoneDeltaToChanges(delta: ZoneSyncDelta): SyncChanges {
  return makeEmptyChanges({
    zonePatches: delta.zonePatches,
    buildingsUpsert: delta.buildingsUpsert,
    constructionsUpsert: delta.constructionsUpsert,
    constructionsCancel: {
      cancelledIds: delta.cancelledConstructionIds,
      clientCancelledBorderConstructionIds: [],
    },
  });
}

function syncDeltaToServer(params: {
  verifiedState: VerifiedCityState;
  level: number;
  serverMoney: number;
  lastSyncAt: number;
  serverNow: number;
  moneyDelta: number;
  expenseReported: number;
  changes: SyncChanges;
  terrain: SimTerrainView;
}): VerifySyncBatchResult {
  const request: CitySyncRequest = {
    protocolVersion: PROTOCOL_VERSION,
    action: 'city.sync',
    cityId: 'c_1',
    batchId: `b_${String(params.serverNow)}`,
    partIndex: 1,
    partCount: 1,
    sessionId: 's_1',
    syncSeq: params.verifiedState.syncSeq,
    configVersion: 1,
    clientSentAt: params.serverNow,
    moneyDelta: params.moneyDelta,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: params.expenseReported,
    xpDelta: 0,
    creditsApplied: 0,
    changes: params.changes,
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
  };
  return verifySyncBatch({
    verifiedState: params.verifiedState,
    cityMeta: makeCityMeta(params.level, params.serverMoney, params.lastSyncAt),
    request,
    serverNow: params.serverNow,
    newlyAppliedCredits: [],
    terrain: params.terrain,
  });
}

function setupCityWithRoad(
  level = 4,
  money = 1_000_000,
): {
  state: CitySimState;
  terrain: SimTerrainView;
} {
  const terrain = makeFlatTerrain();
  const state = createCitySimState({ level, money });
  addRoadSegment(state, {
    id: 1,
    grade: 'two_lane',
    elevated: false,
    tiles: [t(10, 10), t(11, 10), t(12, 10), t(13, 10), t(14, 10), t(15, 10)],
  });
  rebuildRoadGridAndGraph(state);
  return { state, terrain };
}

function makeResBuilding(
  id: number,
  x: number,
  y: number,
  density: 'low' | 'medium' | 'high' = 'low',
): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density,
    stars: 1,
    residentsByEdu: [12, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: BASE_TIME,
  };
}

function assertOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error('expected ok result');
  return res as Extract<T, { ok: true }>;
}

describe('分区增量补丁、10 秒撤销退款与服务端闭环校验（Items 1 & 2）', () => {
  it('划区与撤销仅输出最小增量 RLE 补丁，森林划区 10 秒内撤销服务端全额退款并回退 paidForestCredit', () => {
    const { state, terrain } = setupCityWithRoad(4, 1_000_000);
    // 先在 (10..11, 9) 划已有住宅区
    const existingRes = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 9, x1: 11, y1: 9 } },
        BASE_TIME + 1_000,
      ),
    );

    const batch0 = syncDeltaToServer({
      verifiedState: createEmptyVerifiedState(),
      level: 4,
      serverMoney: 1_000_000,
      lastSyncAt: BASE_TIME,
      serverNow: BASE_TIME + 1_000,
      moneyDelta: existingRes.syncDelta.moneyDelta,
      expenseReported: existingRes.syncDelta.expenseReported,
      changes: zoneDeltaToChanges(existingRes.syncDelta),
      terrain,
    });
    expect(batch0.adjustDelta).toBe(0);

    // 在 (10..11, 11..12) 放 4 格森林并划新住宅区
    for (let y = 11; y <= 12; y++) {
      for (let x = 10; x <= 11; x++) terrain.surface[t(x, y)] = TERRAIN_SURFACE.FOREST;
    }
    const forestBrush = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 11, x1: 11, y1: 12 } },
        BASE_TIME + 2_000,
      ),
    );

    // 增量补丁仅含本次 4 格（不包含前面第 9 行已有的 2 格）
    const totalDeltaTiles = forestBrush.syncDelta.zonePatches.reduce((s, p) => s + p.count, 0);
    expect(totalDeltaTiles).toBe(4);
    expect(forestBrush.syncDelta.constructionsUpsert).toHaveLength(1);
    const undoC = forestBrush.syncDelta.constructionsUpsert[0];
    expect(undoC?.id).toBe(undoC?.objectId);
    expect(undoC?.finishAt).toBe(undoC?.undoUntil);

    // estimateChangesBuildCostFloor 与已有分区对比一致，不重计已有分区
    const estCost = estimateChangesBuildCostFloor(
      zoneDeltaToChanges(forestBrush.syncDelta),
      BALANCE_CONFIG_V1,
      batch0.nextVerifiedState.zonePatches,
    );
    expect(estCost).toBe(4 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low);

    const batch1 = syncDeltaToServer({
      verifiedState: batch0.nextVerifiedState,
      level: 4,
      serverMoney: batch0.nextMoney,
      lastSyncAt: BASE_TIME + 1_000,
      serverNow: BASE_TIME + 2_000,
      moneyDelta: forestBrush.syncDelta.moneyDelta,
      expenseReported: forestBrush.syncDelta.expenseReported,
      changes: zoneDeltaToChanges(forestBrush.syncDelta),
      terrain,
    });
    expect(batch1.adjustDelta).toBe(0);
    expect(batch1.audit.reasons).not.toContain('MONEY_DELTA_CAPPED');
    expect(batch1.nextVerifiedState.paidForestCredit).toBe(4);

    // 10 秒内撤销 -> 增量补丁含 zone: 'none'，服务端承认全额退款且 paidForestCredit 回退为 0
    const undoRes = assertOk(undoZoneAction(state, forestBrush.undoHandle, BASE_TIME + 7_000));
    expect(undoRes.syncDelta.zonePatches.every((p) => p.zone === 'none')).toBe(true);
    expect(undoRes.syncDelta.zonePatches.reduce((s, p) => s + p.count, 0)).toBe(4);
    expect(undoRes.syncDelta.cancelledConstructionIds).toEqual([undoC?.id]);

    const batch2 = syncDeltaToServer({
      verifiedState: batch1.nextVerifiedState,
      level: 4,
      serverMoney: batch1.nextMoney,
      lastSyncAt: BASE_TIME + 2_000,
      serverNow: BASE_TIME + 7_000,
      moneyDelta: undoRes.syncDelta.moneyDelta,
      expenseReported: undoRes.syncDelta.expenseReported,
      changes: zoneDeltaToChanges(undoRes.syncDelta),
      terrain,
    });
    expect(batch2.adjustDelta).toBe(0);
    expect(batch2.audit.reasons).not.toContain('MONEY_DELTA_CAPPED');
    expect(batch2.nextMoney).toBe(batch0.nextMoney);
    expect(batch2.nextVerifiedState.paidForestCredit).toBe(0);
    expect(batch2.nextVerifiedState.totals.zoneTileCounts.residential).toBe(2);
  });

  it('超过 10 秒或未回退分区时取消划区撤销窗口记录，服务端拒绝退款并触发 MONEY_DELTA_CAPPED', () => {
    const { state, terrain } = setupCityWithRoad(4, 1_000_000);
    const brush = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 11, x1: 11, y1: 12 } },
      BASE_TIME + 1_000,
    );
    expect(brush.ok).toBe(true);
    if (!brush.ok) return;
    const undoId = brush.undoHandle.undoConstructionId;
    expect(undoId).toBeDefined();
    if (undoId === undefined) return;

    const batch1 = syncDeltaToServer({
      verifiedState: createEmptyVerifiedState(),
      level: 4,
      serverMoney: 1_000_000,
      lastSyncAt: BASE_TIME,
      serverNow: BASE_TIME + 1_000,
      moneyDelta: brush.syncDelta.moneyDelta,
      expenseReported: brush.syncDelta.expenseReported,
      changes: zoneDeltaToChanges(brush.syncDelta),
      terrain,
    });
    expect(batch1.adjustDelta).toBe(0);

    // 作弊 1：10 秒内取消但不回退 zonePatches -> 0 退款
    const cheatKeepZones = syncDeltaToServer({
      verifiedState: batch1.nextVerifiedState,
      level: 4,
      serverMoney: batch1.nextMoney,
      lastSyncAt: BASE_TIME + 1_000,
      serverNow: BASE_TIME + 5_000,
      moneyDelta: brush.preview.totalCost,
      expenseReported: 0,
      changes: makeEmptyChanges({
        constructionsCancel: { cancelledIds: [undoId], clientCancelledBorderConstructionIds: [] },
      }),
      terrain,
    });
    expect(cheatKeepZones.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    expect(cheatKeepZones.adjustDelta).toBe(-brush.preview.totalCost);

    // 作弊 2：超过 10 秒（BASE_TIME + 12_000 > undoUntil）即便清空分区也不退钱
    const clearPatches: ZonePatch[] = [
      { start: t(10, 11), count: 2, zone: 'none', densityCap: 'low' },
      { start: t(10, 12), count: 2, zone: 'none', densityCap: 'low' },
    ];
    const cheatExpired = syncDeltaToServer({
      verifiedState: batch1.nextVerifiedState,
      level: 4,
      serverMoney: batch1.nextMoney,
      lastSyncAt: BASE_TIME + 1_000,
      serverNow: BASE_TIME + 12_000,
      moneyDelta: brush.preview.totalCost,
      expenseReported: 0,
      changes: makeEmptyChanges({
        zonePatches: clearPatches,
        constructionsCancel: { cancelledIds: [undoId], clientCancelledBorderConstructionIds: [] },
      }),
      terrain,
    });
    expect(cheatExpired.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    expect(cheatExpired.adjustDelta).toBe(-brush.preview.totalCost);

    // 调度器在 10 秒后静默清理撤销窗口记录，不发出 construction_completed 事件
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const tickRes = scheduler.tick(state, BASE_TIME + 12_000);
    expect(state.constructions.has(undoId)).toBe(false);
    expect(tickRes.events.some((e) => e.type === 'construction_completed')).toBe(false);
  });

  it('改规划征收 vacating 旧楼与 10 秒撤销全闭环、同类降密老楼豁免，但禁新建/升密超限', () => {
    const { state, terrain } = setupCityWithRoad(4, 1_000_000);
    const zMed = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'medium', rect: { x0: 10, y0: 11, x1: 11, y1: 12 } },
      BASE_TIME + 1_000,
    );
    expect(zMed.ok).toBe(true);
    if (!zMed.ok) return;

    const house = makeResBuilding(50, 10, 11, 'medium');
    upsertBuilding(state, house);

    // 先同步初始中密度住宅区与中密度住宅楼
    const b0 = syncDeltaToServer({
      verifiedState: createEmptyVerifiedState(),
      level: 4,
      serverMoney: 1_000_000,
      lastSyncAt: BASE_TIME,
      serverNow: BASE_TIME + 1_000,
      moneyDelta: zMed.syncDelta.moneyDelta,
      expenseReported: zMed.syncDelta.expenseReported,
      changes: {
        ...zoneDeltaToChanges(zMed.syncDelta),
        buildingsUpsert: [house],
      },
      terrain,
    });
    expect(b0.nextVerifiedState.buildings).toHaveLength(1);
    expect(b0.audit.reasons).not.toContain('BUILDING_OUTSIDE_ZONE');

    // 1. 同类分区降密为 low，老中密度住宅继续上报更新（例如人口变化）须被服务端豁免
    const downgrade = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 11, x1: 11, y1: 12 } },
      BASE_TIME + 2_000,
    );
    expect(downgrade.ok).toBe(true);
    if (!downgrade.ok) return;

    const bDown = syncDeltaToServer({
      verifiedState: b0.nextVerifiedState,
      level: 4,
      serverMoney: b0.nextMoney,
      lastSyncAt: BASE_TIME + 1_000,
      serverNow: BASE_TIME + 2_000,
      moneyDelta: downgrade.syncDelta.moneyDelta,
      expenseReported: downgrade.syncDelta.expenseReported,
      changes: {
        ...zoneDeltaToChanges(downgrade.syncDelta),
        buildingsUpsert: [{ ...house, residentsByEdu: [10, 0, 0, 0] }],
      },
      terrain,
    });
    expect(bDown.audit.reasons).not.toContain('BUILDING_OUTSIDE_ZONE');
    expect(bDown.nextVerifiedState.buildings.find((b) => b.id === 50)?.density).toBe('medium');

    // 2. 禁止在 low 分区上将老楼升密为 high 或新建 medium 楼
    const bCheatUp = syncDeltaToServer({
      verifiedState: bDown.nextVerifiedState,
      level: 4,
      serverMoney: bDown.nextMoney,
      lastSyncAt: BASE_TIME + 2_000,
      serverNow: BASE_TIME + 3_000,
      moneyDelta: 0,
      expenseReported: 0,
      changes: makeEmptyChanges({
        buildingsUpsert: [{ ...house, density: 'high' }, makeResBuilding(51, 12, 11, 'medium')],
      }),
      terrain,
    });
    expect(bCheatUp.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(bCheatUp.nextVerifiedState.buildings.find((b) => b.id === 50)?.density).toBe('medium');
    expect(bCheatUp.nextVerifiedState.buildings.find((b) => b.id === 51)).toBeUndefined();

    // 3. 改规划为商业区 -> 老住宅进入 vacating -> 服务端豁免不报 BUILDING_OUTSIDE_ZONE
    const rezone = applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 10, y0: 11, x1: 11, y1: 12 } },
      BASE_TIME + 4_000,
    );
    expect(rezone.ok).toBe(true);
    if (!rezone.ok) return;

    const bRezone = syncDeltaToServer({
      verifiedState: bDown.nextVerifiedState,
      level: 4,
      serverMoney: bDown.nextMoney,
      lastSyncAt: BASE_TIME + 2_000,
      serverNow: BASE_TIME + 4_000,
      moneyDelta: rezone.syncDelta.moneyDelta,
      expenseReported: rezone.syncDelta.expenseReported,
      changes: zoneDeltaToChanges(rezone.syncDelta),
      terrain,
    });
    expect(bRezone.adjustDelta).toBe(0);
    expect(bRezone.audit.reasons).not.toContain('BUILDING_OUTSIDE_ZONE');
    expect(bRezone.nextVerifiedState.buildings.find((b) => b.id === 50)?.status).toBe('vacating');

    // 4. 10 秒内撤销改规划 -> 服务端承认全额退款、不重复收住宅区费且不触发 MONEY_DELTA_CAPPED
    const undoRezone = undoZoneAction(state, rezone.undoHandle, BASE_TIME + 8_000);
    expect(undoRezone.ok).toBe(true);
    if (!undoRezone.ok) return;

    const bUndo = syncDeltaToServer({
      verifiedState: bRezone.nextVerifiedState,
      level: 4,
      serverMoney: bRezone.nextMoney,
      lastSyncAt: BASE_TIME + 4_000,
      serverNow: BASE_TIME + 8_000,
      moneyDelta: undoRezone.syncDelta.moneyDelta,
      expenseReported: undoRezone.syncDelta.expenseReported,
      changes: zoneDeltaToChanges(undoRezone.syncDelta),
      terrain,
    });
    expect(bUndo.adjustDelta).toBe(0);
    expect(bUndo.audit.reasons).not.toContain('MONEY_DELTA_CAPPED');
    expect(bUndo.nextMoney).toBe(bDown.nextMoney);
    expect(bUndo.nextVerifiedState.buildings.find((b) => b.id === 50)?.status).toBe('active');

    // 5. verifyBaselineRebuild 同样豁免 vacating 楼与同分区降密过渡楼
    const rebuild = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'h1',
        creditsApplied: 0,
        fullChanges: makeEmptyChanges({
          zonePatches: [
            { start: t(10, 11), count: 2, zone: 'commercial', densityCap: 'low' },
            { start: t(10, 12), count: 2, zone: 'commercial', densityCap: 'low' },
            { start: t(12, 11), count: 2, zone: 'residential', densityCap: 'low' },
            { start: t(12, 12), count: 2, zone: 'residential', densityCap: 'low' },
          ],
          buildingsUpsert: [
            { ...house, status: 'vacating' },
            makeResBuilding(60, 12, 11, 'medium'),
          ],
        }),
      },
      expectedSaveHash: 'h1',
      saveMoney: 500_000,
      cityMeta: { level: 4, budgetByService: makeCityMeta(4, 500_000, 0).budgetByService },
      unappliedCredits: [],
      nextSyncSeq: 1,
      serverNow: BASE_TIME + 9_000,
      terrain,
    });
    expect(rebuild.ok).toBe(true);
    if (!rebuild.ok) return;
    expect(rebuild.verifiedState.buildings.map((b) => b.id)).toEqual([50, 60]);
    expect(rebuild.audit.reasons).not.toContain('BUILDING_OUTSIDE_ZONE');
  });

  it('推土机拆分区：10 秒内被重刷覆盖的格不被误清、剩余格清预付林位、建筑不重复报移除且可增量同步', () => {
    const { state, terrain } = setupCityWithRoad(4, 1_000_000);
    for (let x = 10; x <= 13; x++) terrain.surface[t(x, 11)] = TERRAIN_SURFACE.FOREST;
    const z1 = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 10, y0: 11, x1: 13, y1: 12 } },
      BASE_TIME + 1_000,
    );
    expect(z1.ok).toBe(true);
    if (!z1.ok) return;
    const bld = makeResBuilding(80, 10, 11, 'low');
    upsertBuilding(state, bld);

    const b0 = syncDeltaToServer({
      verifiedState: createEmptyVerifiedState(),
      level: 4,
      serverMoney: 1_000_000,
      lastSyncAt: BASE_TIME,
      serverNow: BASE_TIME + 1_000,
      moneyDelta: z1.syncDelta.moneyDelta,
      expenseReported: z1.syncDelta.expenseReported,
      changes: { ...zoneDeltaToChanges(z1.syncDelta), buildingsUpsert: [bld] },
      terrain,
    });

    // 推土机框选 8 格 + 建筑 80
    const dem = applyZoneOrBuildingDemolish(
      state,
      { rect: { x0: 10, y0: 11, x1: 13, y1: 12 } },
      BASE_TIME + 2_000,
    );
    expect(dem.ok).toBe(true);
    if (!dem.ok) return;

    // 10 秒内把右侧 (12..13, 11..12) 重刷为商业区，这 4 格不应在拆除到期时被清空
    const rebrush = applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 12, y0: 11, x1: 13, y1: 12 } },
      BASE_TIME + 5_000,
    );
    expect(rebrush.ok).toBe(true);
    if (!rebrush.ok) return;

    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const tickRes = scheduler.tick(state, BASE_TIME + 13_000);
    const demEv = tickRes.events.find((e) => e.type === 'demolition_finalized');
    const zoneEv = tickRes.events.find((e) => e.type === 'zone_demolition_finalized');
    expect(demEv?.objectId).toBe(80);
    expect(zoneEv).toBeDefined();
    if (zoneEv?.type !== 'zone_demolition_finalized') return;
    // 建筑 80 已由 constructions 拆除移除，不再在 zone_demolition_finalized 中重复报告
    expect(zoneEv.removedBuildingIds).toEqual([]);
    // 仅清除未被重刷的左侧 4 格，并释放左侧森林预付位；右侧商业区保留
    expect(zoneEv.clearedZoneTiles).toEqual([t(10, 11), t(11, 11), t(10, 12), t(11, 12)]);
    expect(isZoneForestPaid(state, t(10, 11))).toBe(false);
    expect(isZoneForestPaid(state, t(12, 11))).toBe(true);

    // 将清空后的精确增量补丁同步到服务端
    const clearDelta = buildDeltaZonePatches(state, zoneEv.clearedZoneTiles);
    expect(clearDelta.every((p) => p.zone === 'none')).toBe(true);
    const bFinal = syncDeltaToServer({
      verifiedState: b0.nextVerifiedState,
      level: 4,
      serverMoney: b0.nextMoney,
      lastSyncAt: BASE_TIME + 1_000,
      serverNow: BASE_TIME + 13_000,
      moneyDelta: rebrush.syncDelta.moneyDelta,
      expenseReported: rebrush.syncDelta.expenseReported,
      changes: makeEmptyChanges({
        zonePatches: [...rebrush.syncDelta.zonePatches, ...clearDelta],
        buildingsRemove: [80],
      }),
      terrain,
    });
    expect(bFinal.adjustDelta).toBe(0);
    expect(bFinal.nextVerifiedState.totals.zoneTileCounts.residential).toBe(0);
    expect(bFinal.nextVerifiedState.totals.zoneTileCounts.commercial).toBe(4);
    expect(bFinal.nextVerifiedState.buildings).toHaveLength(0);
  });

  it('每日密度判定遍历完整占地取最小 densityGrid：跨高/低密格不升密，高密楼局部非锚点降密按设计降密且零 BUILDING_OUTSIDE_ZONE', () => {
    const { state, terrain } = setupCityWithRoad(6, 5_000_000);
    state.simTime = 0;

    const brushAndSync = (
      prev: VerifySyncBatchResult | null,
      input: Parameters<typeof applyZoneBrush>[2],
      nowMs: number,
      extraBuildings: SyncBuilding[] = [],
    ): VerifySyncBatchResult => {
      const res = assertOk(applyZoneBrush(state, terrain, input, nowMs));
      const synced = syncDeltaToServer({
        verifiedState: prev ? prev.nextVerifiedState : createEmptyVerifiedState(),
        level: 6,
        serverMoney: prev ? prev.nextMoney : 5_000_000,
        lastSyncAt: prev ? nowMs - 100 : BASE_TIME,
        serverNow: nowMs,
        moneyDelta: res.syncDelta.moneyDelta,
        expenseReported: res.syncDelta.expenseReported,
        changes: { ...zoneDeltaToChanges(res.syncDelta), buildingsUpsert: extraBuildings },
        terrain,
      });
      expect(synced.audit.reasons).toEqual([]);
      return synced;
    };

    const syncDowngradedBuilding = (
      prev: VerifySyncBatchResult,
      bId: number,
      expectedDensity: 'medium' | 'low',
      nowMs: number,
    ): VerifySyncBatchResult => {
      const updated = state.buildings.get(bId);
      expect(updated?.density).toBe(expectedDensity);
      const synced = syncDeltaToServer({
        verifiedState: prev.nextVerifiedState,
        level: 6,
        serverMoney: prev.nextMoney,
        lastSyncAt: nowMs - 1_000,
        serverNow: nowMs,
        moneyDelta: 0,
        expenseReported: 0,
        changes: makeEmptyChanges({ buildingsUpsert: updated ? [updated] : [] }),
        terrain,
      });
      expect(synced.audit.reasons).not.toContain('BUILDING_OUTSIDE_ZONE');
      expect(synced.audit.clipped).toBe(false);
      expect(synced.nextVerifiedState.buildings.find((b) => b.id === bId)?.density).toBe(
        expectedDensity,
      );
      return synced;
    };

    const mixedRes = makeResBuilding(24, 10, 11, 'low'); // 24 % 24 = 0，锚点 (10,11)=high，非锚点 (11,12)=low
    const mixedCom: SyncBuilding = {
      id: 48, // 48 % 24 = 0，锚点 (12,11)=high，非锚点 (13,12)=low
      type: 'commercial',
      anchorX: 12,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'retail',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [12, 0, 0, 0],
      status: 'active',
      statusSince: BASE_TIME,
    };
    const highRes = makeResBuilding(72, 14, 11, 'high'); // 72 % 24 = 0，整片 2×2 全为 high
    highRes.residentsByEdu = [40, 0, 0, 0];

    let cur = brushAndSync(
      null,
      { zone: 'residential', densityCap: 'high', rect: { x0: 10, y0: 11, x1: 11, y1: 12 } },
      BASE_TIME + 1_000,
    );
    cur = brushAndSync(
      cur,
      { zone: 'commercial', densityCap: 'high', rect: { x0: 12, y0: 11, x1: 13, y1: 12 } },
      BASE_TIME + 1_100,
    );
    cur = brushAndSync(
      cur,
      { zone: 'residential', densityCap: 'high', rect: { x0: 14, y0: 11, x1: 15, y1: 12 } },
      BASE_TIME + 1_200,
    );
    cur = brushAndSync(
      cur,
      { zone: 'residential', densityCap: 'low', rect: { x0: 11, y0: 12, x1: 11, y1: 12 } },
      BASE_TIME + 1_300,
    );
    cur = brushAndSync(
      cur,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 13, y0: 12, x1: 13, y1: 12 } },
      BASE_TIME + 1_400,
      [mixedRes, { ...mixedCom, jobsByStars: [0, 0, 0, 0] }, highRes],
    );

    for (const b of [mixedRes, mixedCom, highRes]) {
      upsertBuilding(state, b);
      ensureBuildingRuntime(state, b, 0).satisfaction = 900;
      const idx = t(b.anchorX, b.anchorY);
      state.waterMask[idx] = 1;
      state.powerMask[idx] = 1;
    }
    state.demandBars = [9_000, 9_000, 9_000, 0];
    state.localMarketSnapshot.buildingEffectiveStarBps.set(48, 10_000);

    // 仅把高密住宅 72 的非锚点格 (15, 12) 降密为 low，并同步给服务端
    const bCorner = brushAndSync(
      cur,
      { zone: 'residential', densityCap: 'low', rect: { x0: 15, y0: 12, x1: 15, y1: 12 } },
      BASE_TIME + 3_000,
    );

    // 第 1 次每日轮转：跨高/低密格的 24 与 48 不得升密；高密楼 72 因非锚点格降密至 medium
    state.simTime = 3_000;
    const day1 = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 6,
      hourSlot: 0,
      simNowMs: BASE_TIME + 4_000,
    });
    expect(day1.upgradedDensityIds).toEqual([]);
    expect(day1.downgradedDensityIds).toEqual([72]);
    expect(state.buildings.get(24)?.density).toBe('low');
    expect(state.buildings.get(48)?.density).toBe('low');
    const bDay1 = syncDowngradedBuilding(bCorner, 72, 'medium', BASE_TIME + 4_000);

    // 重建完工后（rebuilding -> active）第 2 次每日轮转：72 继续降密至 low，同步零 BUILDING_OUTSIDE_ZONE
    const highAfterDay1 = state.buildings.get(72);
    if (highAfterDay1) highAfterDay1.status = 'active';
    state.buildingStatusVersion += 1;
    state.simTime = 6_000;
    const day2 = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 6,
      hourSlot: 0,
      simNowMs: BASE_TIME + 5_000,
    });
    expect(day2.upgradedDensityIds).toEqual([]);
    expect(day2.downgradedDensityIds).toEqual([72]);
    syncDowngradedBuilding(bDay1, 72, 'low', BASE_TIME + 5_000);
  });
});
