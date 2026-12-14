import {
  type CitySyncRequest,
  type CitySyncResult,
  PROTOCOL_VERSION,
  type SyncBuilding,
  type TaxByClass,
} from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CityMetaForVerify,
  computeBuildingJobsByStars,
  createEmptyVerifiedState,
  getZoneTileBuildCost,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeUtilities,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertFacility,
  type VerifiedCityState,
  verifySyncBatch,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
} from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import type { GameClient } from '../net/game-client';
import type { KeyValueStorage } from '../platform/types';
import { createBuildController } from './build-controller';
import { createCitySimSession, toSimTerrainView } from './city-sim-bridge';
import { projectEmployedJobsByStars } from './city-sim-helpers';
import { createSyncController } from './sync-controller';

/** 基于 BALANCE_CONFIG_V1 仅关闭 #33 维护费扣款项，保留全部造价、清林、税收与模拟数值用于 #31 同步契约校验。 */
function makeContractBalanceConfig(): BalanceConfig {
  const base = BALANCE_CONFIG_V1;
  const zeroCostMaint = (
    item: BalanceConfig['money']['utilities']['waterPlant'][0],
  ): BalanceConfig['money']['utilities']['waterPlant'][0] => ({
    buildCost: item.buildCost,
    dailyMaintenance: 0,
  });
  return {
    ...base,
    money: {
      ...base.money,
      transportInfra: {
        ...base.money.transportInfra,
        twoLaneRoad: zeroCostMaint(base.money.transportInfra.twoLaneRoad),
        fourLaneRoad: zeroCostMaint(base.money.transportInfra.fourLaneRoad),
      },
      utilities: {
        ...base.money.utilities,
        waterPlant: [
          zeroCostMaint(base.money.utilities.waterPlant[0]),
          zeroCostMaint(base.money.utilities.waterPlant[1]),
          zeroCostMaint(base.money.utilities.waterPlant[2]),
        ],
        thermalPowerPlant: [
          zeroCostMaint(base.money.utilities.thermalPowerPlant[0]),
          zeroCostMaint(base.money.utilities.thermalPowerPlant[1]),
          zeroCostMaint(base.money.utilities.thermalPowerPlant[2]),
        ],
      },
      publicServices: {
        ...base.money.publicServices,
        elementarySchool: {
          ...base.money.publicServices.elementarySchool,
          fixedDailyMaintenance: 0,
          perCoveredPopDailyMaintenance: 0,
        },
      },
    },
    map: {
      ...base.map,
      rewardBuildings: base.map.rewardBuildings.map((r) => ({ ...r, dailyMaintenance: 0 })),
    },
  };
}

const CONTRACT_CONFIG = makeContractBalanceConfig();

function makeContractTerrain(forestTiles: readonly number[] = []): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  for (const t of forestTiles) {
    surface[t] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
  }
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 108,
      salt: 0,
      terrainScore: 900,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(new Uint8Array(size * size)),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

function createMemoryKv(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

interface MockServerHarness {
  readonly client: Pick<GameClient, 'syncCity' | 'listCredits'>;
  readonly requests: CitySyncRequest[];
  readonly results: ReturnType<typeof verifySyncBatch>[];
  readonly errors: unknown[];
  getVerifiedState(): VerifiedCityState;
  getCityMeta(): CityMetaForVerify;
  setServerNow(ms: number): void;
}

function createMockVerifyServer(params: {
  terrain: TerrainData;
  initialMoney: number;
  level: number;
  initialServerNow: number;
}): MockServerHarness {
  const terrainView = toSimTerrainView(params.terrain);
  let verifiedState = createEmptyVerifiedState();
  let serverNow = params.initialServerNow;
  let syncSeq = 0;
  const requests: CitySyncRequest[] = [];
  const results: ReturnType<typeof verifySyncBatch>[] = [];
  const errors: unknown[] = [];
  const cityMeta: CityMetaForVerify = {
    level: params.level,
    xp: 0,
    money: params.initialMoney,
    creditsApplied: 0,
    lastSyncAt: params.initialServerNow,
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    budgetByService: {
      police: 'normal',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    },
    verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    verifiedHoursMilli: 0,
    isBot: false,
  };

  const client: Pick<GameClient, 'syncCity' | 'listCredits'> = {
    syncCity(input) {
      const req: CitySyncRequest = {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.sync',
        cityId: input.cityId,
        batchId: input.batchId,
        partIndex: input.partIndex,
        partCount: input.partCount,
        sessionId: input.sessionId,
        syncSeq: input.syncSeq,
        configVersion: input.configVersion,
        clientSentAt: input.clientSentAt,
        moneyDelta: input.moneyDelta,
        taxReportedByClass: input.taxReportedByClass,
        expenseReported: input.expenseReported,
        xpDelta: input.xpDelta,
        creditsApplied: input.creditsApplied,
        changes: input.changes,
        summaryReport: input.summaryReport,
        ...(input.saveHeader ? { saveHeader: input.saveHeader } : {}),
        ...(input.baselineRebuild ? { baselineRebuild: input.baselineRebuild } : {}),
        ...(input.immediateOps ? { immediateOps: input.immediateOps } : {}),
      };
      requests.push(req);
      let verified: ReturnType<typeof verifySyncBatch>;
      try {
        verified = verifySyncBatch({
          verifiedState,
          cityMeta,
          request: req,
          serverNow,
          newlyAppliedCredits: [],
          terrain: terrainView,
          config: CONTRACT_CONFIG,
        });
      } catch (err) {
        errors.push(err);
        throw err;
      }
      results.push(verified);
      verifiedState = verified.nextVerifiedState;
      cityMeta.money = verified.nextMoney;
      cityMeta.xp += verified.verifiedXpDelta;
      cityMeta.lastSyncAt = serverNow;
      cityMeta.verifiedTaxByClass = verified.nextVerifiedTaxByClass;
      cityMeta.verifiedHoursMilli = verified.nextVerifiedHoursMilli;
      syncSeq += 1;

      const syncRes: CitySyncResult = {
        syncSeq,
        serverTime: serverNow,
        syncIntervalSec: 120,
        newCredits: [],
        adjustDelta: verified.adjustDelta,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 0,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        adResults: [],
        freeGrantRemaining: {
          money: 3,
          speedup: 5,
          offlineDouble: 1,
          offlineExtend: 1,
        },
        gameDate: 1,
        immediateOpResults: [],
      };
      return Promise.resolve(syncRes);
    },
    listCredits: () => Promise.resolve({ serverTime: serverNow, credits: [], latestSeq: 0 }),
  };

  return {
    client,
    requests,
    results,
    errors,
    getVerifiedState: () => verifiedState,
    getCityMeta: () => cityMeta,
    setServerNow: (ms) => {
      serverNow = ms;
    },
  };
}

function seedStarterRoadAndUtilities(
  session: ReturnType<typeof createCitySimSession>,
  server: MockServerHarness,
  startNowMs: number,
): void {
  const state = session.getState();
  const roadTiles: number[] = [];
  for (let x = 20; x <= 35; x += 1) {
    roadTiles.push(tileIndexOf(x, 20, SIM_MAP_SIZE));
  }
  const roadId = addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: roadTiles,
    status: 'active',
  });
  const waterFac = {
    id: 100,
    kind: 'utility_plant' as const,
    subtype: 'water_plant',
    level: 1,
    anchorX: 20,
    anchorY: 18,
    width: 2,
    depth: 2,
    status: 'active' as const,
    startedAt: 0,
    finishAt: 0,
  };
  const powerFac = {
    id: 101,
    kind: 'utility_plant' as const,
    subtype: 'thermal_power_plant',
    level: 1,
    anchorX: 23,
    anchorY: 18,
    width: 2,
    depth: 2,
    status: 'active' as const,
    startedAt: 0,
    finishAt: 0,
  };
  const schoolFac = {
    id: 102,
    kind: 'public_service' as const,
    subtype: 'elementary_school',
    level: 1,
    anchorX: 26,
    anchorY: 18,
    width: 2,
    depth: 2,
    status: 'active' as const,
    startedAt: 0,
    finishAt: 0,
  };
  upsertFacility(state, waterFac);
  upsertFacility(state, powerFac);
  upsertFacility(state, schoolFac);
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeEnvironmentField(state, session.getTerrainView(), BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(state, BALANCE_CONFIG_V1);
  session.notifyStateMutated(roadTiles, startNowMs);

  // 将初始道路与水电/小学同步至服务端基线（视作建城已有设施）
  const vs = server.getVerifiedState();
  vs.roads.push({
    id: roadId,
    grade: 'two_lane',
    elevated: false,
    tiles: roadTiles,
    length: roadTiles.length,
  });
  vs.objects.push(waterFac, powerFac, schoolFac);
}

function sumTax(tax: TaxByClass): number {
  return tax.residential + tax.commercial + tax.industrial + tax.agricultural;
}

function createContractRig(params: {
  cityId: string;
  startNowMs: number;
  level?: number;
  forestTiles?: readonly number[];
  frameBudgetMs?: number;
}) {
  const terrain = makeContractTerrain(params.forestTiles ?? []);
  const startMoney = 3_500_000;
  const level = params.level ?? 3;
  let nowMs = params.startNowMs;
  const server = createMockVerifyServer({
    terrain,
    initialMoney: startMoney,
    level,
    initialServerNow: nowMs,
  });
  const session = createCitySimSession({
    terrain,
    money: startMoney,
    level,
    clockOriginMs: 0,
    ...(params.frameBudgetMs !== undefined ? { frameBudgetMs: params.frameBudgetMs } : {}),
    config: CONTRACT_CONFIG,
  });
  seedStarterRoadAndUtilities(session, server, nowMs);
  const syncController = createSyncController({
    cityId: params.cityId,
    sessionId: `sess-${params.cityId}`,
    syncSeq: 0,
    money: startMoney,
    creditsApplied: 0,
    client: server.client,
    kvStorage: createMemoryKv(),
    getSummaryReport: () => session.buildSyncSummaryReport(),
    now: () => nowMs,
  });
  const buildController = createBuildController({
    session,
    syncController,
    nowMs: () => nowMs,
  });
  return {
    startMoney,
    server,
    session,
    syncController,
    buildController,
    getNow: () => nowMs,
    advanceTo(nextMs: number) {
      nowMs = nextMs;
      server.setServerNow(nextMs);
    },
  };
}

function applyZoneRect(
  rig: ReturnType<typeof createContractRig>,
  tool: 'zone_residential' | 'zone_commercial' | 'zone_industrial',
  rect: { x0: number; y0: number; x1: number; y1: number },
): void {
  rig.buildController.selectTool(tool);
  rig.buildController.beginStroke(rect.x0, rect.y0);
  rig.buildController.updateStroke(rect.x1, rect.y1);
  rig.buildController.endStroke();
  expect(rig.buildController.confirmPreview(rig.getNow()).ok).toBe(true);
}

function installActiveResidentialBuilding(
  rig: ReturnType<typeof createContractRig>,
  id: number,
  anchorX: number,
  anchorY: number,
): SyncBuilding {
  const bld: SyncBuilding = {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: 7,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [12, 4, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: rig.getNow(),
  };
  const st = rig.session.getState();
  st.buildings.set(bld.id, {
    ...bld,
    residentsByEdu: [...bld.residentsByEdu],
    jobsByStars: [...bld.jobsByStars],
  });
  for (let dy = 0; dy < 2; dy += 1) {
    for (let dx = 0; dx < 2; dx += 1) {
      st.buildingGrid[tileIndexOf(anchorX + dx, anchorY + dy, SIM_MAP_SIZE)] = bld.id;
    }
  }
  rig.session.notifyStateMutated(undefined, rig.getNow());
  rig.syncController.enqueueLocalChanges({ changes: { buildingsUpsert: [bld] } });
  return bld;
}

async function stepAndSyncOneHour(
  rig: ReturnType<typeof createContractRig>,
  hour: number,
): Promise<number> {
  rig.advanceTo(hour * 60_000 - 30_000);
  const midStep = rig.session.stepFrame(rig.getNow());
  if (midStep.syncChanges) {
    rig.syncController.enqueueLocalChanges({ changes: midStep.syncChanges });
  }

  rig.advanceTo(hour * 60_000);
  const hourStep = rig.session.stepFrame(rig.getNow());
  if (hourStep.hourlyTaxDelta) {
    rig.syncController.recordLocalTaxAccrual(hourStep.hourlyTaxDelta);
  }
  if (hourStep.syncChanges) {
    rig.syncController.enqueueLocalChanges({ changes: hourStep.syncChanges });
  }

  expect(rig.syncController.getStatus().money).toBe(rig.session.getState().money);
  await rig.syncController.syncNow();
  rig.session.setMoney(rig.syncController.getStatus().money);
  expect(rig.session.getState().money).toBe(rig.server.getCityMeta().money);
  return hourStep.hourlyTaxDelta ? sumTax(hourStep.hourlyTaxDelta.taxByClass) : 0;
}

function placeBuildingsWithAssignments(
  rig: ReturnType<typeof createContractRig>,
  buildings: readonly SyncBuilding[],
  assignments: readonly { residentialId: number; employerId: number; edu: number; count: number }[],
): void {
  const st = rig.session.getState();
  for (const b of buildings) {
    st.buildings.set(b.id, {
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    });
    for (let dy = 0; dy < b.depth; dy += 1) {
      for (let dx = 0; dx < b.width; dx += 1) {
        st.buildingGrid[tileIndexOf(b.anchorX + dx, b.anchorY + dy, SIM_MAP_SIZE)] = b.id;
      }
    }
  }
  for (const row of assignments) {
    st.jobAssignments.push({ ...row, transitRatioBps: 0, commuteMinutes: 4 });
  }
  st.jobAssignmentsVersion += 1;
  rig.session.notifyStateMutated(undefined, rig.getNow());
  rig.syncController.enqueueLocalChanges({
    changes: { buildingsUpsert: rig.session.projectBuildingsForSync(buildings) },
  });
}

function assertLatestBuildingSyncClean(
  rig: ReturnType<typeof createContractRig>,
  buildingId: number,
  expected: {
    status: SyncBuilding['status'];
    jobsByStars: readonly [number, number, number, number];
    allowDemolishFinishClamp?: boolean;
  },
): void {
  const latestReq = rig.server.requests[rig.server.requests.length - 1];
  const latestRes = rig.server.results[rig.server.results.length - 1];
  const sent = latestReq?.changes.buildingsUpsert.find((b) => b.id === buildingId);
  expect(sent?.status).toBe(expected.status);
  expect(sent?.jobsByStars).toEqual(expected.jobsByStars);
  expect(latestRes?.audit.reasons).not.toContain('CITY_JOBS_EDU_CAPPED');
  expect(latestRes?.audit.reasons).not.toContain('BUILDING_JOBS_CAPPED');
  if (!expected.allowDemolishFinishClamp) {
    expect(latestRes?.audit.reasons).toEqual([]);
    expect(latestRes?.audit.clipped).toBe(false);
  }
  expect(latestRes?.adjustDelta).toBe(0);
}

describe('客户端 → 服务端端到端同步契约（CitySimSession + BuildController + SyncController + verifySyncBatch）', () => {
  it('场景 1：森林地划区扣分区费+清林费，10 秒内撤销分别验证「队列内合并抵消」与「已同步后服务端全额退款」', async () => {
    const forestTiles: number[] = [];
    for (let y = 21; y <= 22; y += 1) {
      for (let x = 22; x <= 25; x += 1) {
        forestTiles.push(tileIndexOf(x, y, SIM_MAP_SIZE));
      }
    }
    const rig = createContractRig({ cityId: 'city-contract-1', startNowMs: 10_000, forestTiles });

    // 路径 1a：划区尚未发出（待在队列中），5 秒后点撤销 → 队列直接合并抵消，不发往服务端
    applyZoneRect(rig, 'zone_residential', { x0: 22, y0: 21, x1: 25, y1: 22 });
    expect(rig.syncController.getStatus().pendingBatchCount).toBe(1);
    expect(rig.session.getState().money).toBeLessThan(rig.startMoney);
    expect(rig.syncController.getStatus().money).toBe(rig.session.getState().money);

    rig.advanceTo(15_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    expect(rig.syncController.getStatus().pendingBatchCount).toBe(0);
    expect(rig.server.requests).toHaveLength(0);
    expect(rig.session.getState().money).toBe(rig.startMoney);
    expect(rig.syncController.getStatus().money).toBe(rig.startMoney);

    // 路径 1b：重新划森林地 → 先同步到服务端 → 5 秒后点撤销 → 携带 cancelledIds 与 { zone: 'none' } 上发全额退款
    applyZoneRect(rig, 'zone_residential', { x0: 22, y0: 21, x1: 25, y1: 22 });
    const paid = rig.startMoney - rig.session.getState().money;
    expect(paid).toBe(
      8 * getZoneTileBuildCost('residential', 'low', BALANCE_CONFIG_V1) +
        8 * BALANCE_CONFIG_V1.money.clearForestPerTile,
    );

    await rig.syncController.syncNow();
    expect(rig.server.results).toHaveLength(1);
    expect(rig.server.results[0]?.adjustDelta).toBe(0);
    expect(rig.server.results[0]?.audit.clipped).toBe(false);
    expect(rig.server.getCityMeta().money).toBe(rig.startMoney - paid);

    rig.advanceTo(20_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();

    const undoReq = rig.server.requests[1];
    const undoRes = rig.server.results[1];
    expect(undoReq?.changes.constructionsCancel.cancelledIds.length).toBe(1);
    expect(undoReq?.changes.zonePatches.every((p) => p.zone === 'none')).toBe(true);
    expect(undoReq?.moneyDelta).toBe(paid);
    expect(undoRes?.audit.reasons).toEqual([]);
    expect(undoRes?.adjustDelta).toBe(0);
    expect(rig.server.getCityMeta().money).toBe(rig.startMoney);
    expect(rig.syncController.getStatus().money).toBe(rig.startMoney);
    expect(rig.session.getState().money).toBe(rig.startMoney);
    expect(rig.server.getVerifiedState().zonePatches).toHaveLength(0);

    rig.syncController.dispose();
  });

  it('场景 2：改规划征收（住宅楼上刷商业）同步成功，服务端接收 vacating 旧楼且不报 BUILDING_OUTSIDE_ZONE', async () => {
    const rig = createContractRig({ cityId: 'city-contract-2', startNowMs: 20_000 });

    applyZoneRect(rig, 'zone_residential', { x0: 22, y0: 21, x1: 25, y1: 22 });
    await rig.syncController.syncNow();
    expect(rig.server.errors).toEqual([]);
    expect(rig.server.results[0]?.adjustDelta).toBe(0);

    installActiveResidentialBuilding(rig, 500, 22, 21);
    await rig.syncController.syncNow();
    expect(rig.server.results[1]?.adjustDelta).toBe(0);
    expect(rig.server.getVerifiedState().buildings).toHaveLength(1);

    // 改刷商业区触发征收：住宅楼进入 vacating
    rig.advanceTo(35_000);
    applyZoneRect(rig, 'zone_commercial', { x0: 22, y0: 21, x1: 25, y1: 22 });
    await rig.syncController.syncNow();

    const rezoneRes = rig.server.results[2];
    expect(rezoneRes?.audit.reasons).toEqual([]);
    expect(rezoneRes?.adjustDelta).toBe(0);
    expect(rig.server.getVerifiedState().buildings[0]?.status).toBe('vacating');

    rig.syncController.dispose();
  });

  it('场景 3：推土机拆“分区 + 楼”过 10 秒上报最小 { zone: none } 增量补丁，服务端精准清空分区与建筑', async () => {
    const rig = createContractRig({ cityId: 'city-contract-3', startNowMs: 30_000 });

    // 划两片互不相连的住宅区：一片待拆 (22..23, 21..22)，一片保留 (28..29, 21..22)
    applyZoneRect(rig, 'zone_residential', { x0: 22, y0: 21, x1: 23, y1: 22 });
    applyZoneRect(rig, 'zone_residential', { x0: 28, y0: 21, x1: 29, y1: 22 });
    await rig.syncController.syncNow();

    installActiveResidentialBuilding(rig, 600, 22, 21);
    await rig.syncController.syncNow();

    // 推土机拆除 (22..23, 21..22) 的“分区 + 楼”
    rig.advanceTo(35_000);
    rig.buildController.selectTool('demolish');
    rig.buildController.selectDemolishRect({ x0: 22, y0: 21, x1: 23, y1: 22 });
    expect(rig.buildController.confirmDemolish(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();

    // 推进超过 10 秒，调度器落地清空分区与移除楼
    rig.advanceTo(46_000);
    const step = rig.session.stepFrame(rig.getNow());
    expect(step.syncChanges?.zonePatches?.length).toBeGreaterThan(0);
    expect(step.syncChanges?.zonePatches?.every((p) => p.zone === 'none')).toBe(true);
    expect(step.syncChanges?.buildingsRemove).toEqual([600]);

    if (step.syncChanges) {
      rig.syncController.enqueueLocalChanges({ changes: step.syncChanges });
    }
    await rig.syncController.syncNow();

    const finalRes = rig.server.results[rig.server.results.length - 1];
    expect(finalRes?.audit.reasons).toEqual([]);
    expect(finalRes?.adjustDelta).toBe(0);
    expect(rig.server.getVerifiedState().buildings).toHaveLength(0);
    expect(rig.server.getVerifiedState().totals.zoneTileCounts.residential).toBe(4);

    rig.syncController.dispose();
  });

  it('场景 4：整点推进长楼+搬入居民+升学+本城市场计税，真实上报且含税资金不被清零', async () => {
    const rig = createContractRig({
      cityId: 'city-contract-4',
      startNowMs: 0,
      frameBudgetMs: 1_000,
    });

    applyZoneRect(rig, 'zone_residential', { x0: 20, y0: 21, x1: 25, y1: 23 });
    applyZoneRect(rig, 'zone_commercial', { x0: 26, y0: 21, x1: 29, y1: 23 });
    applyZoneRect(rig, 'zone_industrial', { x0: 30, y0: 21, x1: 34, y1: 23 });
    await rig.syncController.syncNow();
    const moneyAfterZones = rig.session.getState().money;
    expect(rig.syncController.getStatus().money).toBe(moneyAfterZones);
    expect(rig.server.getCityMeta().money).toBe(moneyAfterZones);

    let totalReportedTax = 0;
    for (let hour = 1; hour <= 6; hour += 1) {
      totalReportedTax += await stepAndSyncOneHour(rig, hour);
    }

    expect(totalReportedTax).toBeGreaterThan(0);
    for (const res of rig.server.results) {
      expect(res.audit.reasons).toEqual([]);
      expect(res.adjustDelta).toBe(0);
    }
    const clientSummary = rig.session.getRenderSnapshot(rig.getNow()).populationSummary;
    expect(rig.server.getVerifiedState().totals.totalPopulation).toBe(
      clientSummary.totalPopulation,
    );
    expect(rig.server.getVerifiedState().totals.residentsByEdu).toEqual(
      clientSummary.residentsByEdu,
    );
    expect(rig.server.getVerifiedState().totals.residentsByEdu[1]).toBeGreaterThan(0);
    expect(rig.session.getState().money).toBe(moneyAfterZones + totalReportedTax);
    expect(
      rig.server.requests[rig.server.requests.length - 1]?.summaryReport.exportSupply,
    ).toBeDefined();

    rig.syncController.dispose();
  });

  it('场景 5（缺陷 6）：120 秒同步周期内先修路再跨 2 个整点计税，首批合并双小时税享完整 120s 窗口且 adjustDelta === 0', async () => {
    const rig = createContractRig({
      cityId: 'city-contract-5',
      startNowMs: 0,
      frameBudgetMs: 1_000,
    });

    // 先建立住宅区、商业区与在岗居民并完成一次基线同步（lastSyncAt = 0）
    applyZoneRect(rig, 'zone_residential', { x0: 20, y0: 21, x1: 23, y1: 22 });
    applyZoneRect(rig, 'zone_commercial', { x0: 24, y0: 21, x1: 25, y1: 22 });
    installActiveResidentialBuilding(rig, 510, 20, 21);
    const shop = {
      id: 511,
      type: 'commercial' as const,
      anchorX: 24,
      anchorY: 21,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'retail',
      variant: 0,
      styleSeed: 9,
      growthCount: 1,
      density: 'low' as const,
      stars: 1,
      residentsByEdu: [0, 0, 0, 0] as [number, number, number, number],
      jobsByStars: [12, 0, 0, 0] as [number, number, number, number],
      status: 'active' as const,
      statusSince: 0,
    };
    const st = rig.session.getState();
    st.buildings.set(shop.id, { ...shop, jobsByStars: [...shop.jobsByStars] });
    for (let dy = 0; dy < 2; dy += 1) {
      for (let dx = 0; dx < 2; dx += 1) {
        st.buildingGrid[tileIndexOf(24 + dx, 21 + dy, SIM_MAP_SIZE)] = shop.id;
      }
    }
    st.jobAssignments.push({
      residentialId: 510,
      employerId: 511,
      edu: 0,
      count: 12,
      transitRatioBps: 0,
      commuteMinutes: 5,
    });
    st.jobAssignmentsVersion += 1;
    rig.session.notifyStateMutated(undefined, rig.getNow());
    rig.syncController.enqueueLocalChanges({ changes: { buildingsUpsert: [shop] } });
    await rig.syncController.syncNow();
    expect(rig.server.results.every((r) => r.adjustDelta === 0)).toBe(true);
    const baselineSyncCount = rig.server.requests.length;

    // T=30s：玩家修一条新道路（入队第 1 批，尚未到 120 秒周期不发出）
    rig.advanceTo(30_000);
    rig.buildController.selectTool('two_lane');
    rig.buildController.beginStroke(30, 20);
    rig.buildController.updateStroke(30, 16);
    rig.buildController.endStroke();
    expect(rig.buildController.confirmPreview(rig.getNow()).ok).toBe(true);
    expect(rig.syncController.getStatus().pendingBatchCount).toBe(1);

    const stepAndAccrueHour = (targetMs: number): number => {
      rig.advanceTo(targetMs);
      const step = rig.session.stepFrame(rig.getNow());
      expect(step.hourlyTaxDelta).not.toBeNull();
      if (step.hourlyTaxDelta) rig.syncController.recordLocalTaxAccrual(step.hourlyTaxDelta);
      if (step.syncChanges) rig.syncController.enqueueLocalChanges({ changes: step.syncChanges });
      const tax = step.hourlyTaxDelta ? sumTax(step.hourlyTaxDelta.taxByClass) : 0;
      expect(tax).toBeGreaterThan(0);
      expect(rig.syncController.getStatus().money).toBe(rig.session.getState().money);
      return tax;
    };

    // T=60s 与 T=120s 两次整点税触发 -> recordLocalTaxAccrual 立即计入逻辑资金，不拆独立队列批次
    const h1Tax = stepAndAccrueHour(60_000);
    const h2Tax = stepAndAccrueHour(120_000);

    // T=120s：120 秒周期同步触发 -> 首批（修路批次）合并携带 h1Tax + h2Tax，享完整 2000 毫小时窗口！
    await rig.syncController.syncNow();
    const sentAfterBaseline = rig.server.requests.slice(baselineSyncCount);
    const resultsAfterBaseline = rig.server.results.slice(baselineSyncCount);
    const firstReq = sentAfterBaseline[0];
    expect(firstReq).toBeDefined();
    if (!firstReq) return;
    expect(sumTax(firstReq.taxReportedByClass)).toBe(h1Tax + h2Tax);
    for (const res of resultsAfterBaseline) {
      expect(res.audit.reasons).toEqual([]);
      expect(res.adjustDelta).toBe(0);
    }
    expect(rig.server.getCityMeta().money).toBe(rig.session.getState().money);
    expect(rig.syncController.getStatus().money).toBe(rig.session.getState().money);

    rig.syncController.dispose();
  });

  it('场景 6（缺陷 1d + 8）：0 元降密 10 秒撤销零罚款；划区撤销期内长出新楼在两端同步清除无孤儿楼', async () => {
    const rig = createContractRig({
      cityId: 'city-contract-6',
      startNowMs: 10_000,
      level: 6,
      frameBudgetMs: 1_000,
    });
    const brushDensity = (density: 'high' | 'low') => {
      rig.buildController.selectTool('zone_residential');
      expect(rig.buildController.setZoneDensityCap(density).ok).toBe(true);
      rig.buildController.beginStroke(22, 21);
      rig.buildController.updateStroke(23, 22);
      rig.buildController.endStroke();
      expect(rig.buildController.confirmPreview(rig.getNow()).ok).toBe(true);
    };

    // 1. 先划高密住宅并同步
    brushDensity('high');
    await rig.syncController.syncNow();
    expect(rig.server.results[0]?.adjustDelta).toBe(0);

    // 2. 0 元降密到 low 并同步 -> 5 秒后撤销回 high -> 服务端零罚款、零审计原因
    rig.advanceTo(25_000);
    brushDensity('low');
    await rig.syncController.syncNow();
    expect(rig.server.results[1]?.audit.reasons).toEqual([]);
    expect(rig.server.results[1]?.adjustDelta).toBe(0);

    rig.advanceTo(30_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    expect(rig.server.results[2]?.audit.reasons).toEqual([]);
    expect(rig.server.results[2]?.adjustDelta).toBe(0);

    // 3. 在空地 (26..27, 21..22) 划商业区并同步 -> 撤销期内跨整点长出新楼 -> 10 秒内撤销 -> 两端均无孤儿楼
    rig.advanceTo(55_000);
    applyZoneRect(rig, 'zone_commercial', { x0: 26, y0: 21, x1: 27, y1: 22 });
    const moneyBeforeCom = rig.session.getState().money;
    await rig.syncController.syncNow();
    expect(rig.server.results[3]?.adjustDelta).toBe(0);

    // T=60_000 跨整点：在 (26..27, 21..22) 模拟长出新 constructing 商业楼并同步
    rig.advanceTo(60_000);
    const grownCom = {
      id: 950,
      type: 'commercial' as const,
      anchorX: 26,
      anchorY: 21,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'retail',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low' as const,
      stars: 1,
      residentsByEdu: [0, 0, 0, 0] as [number, number, number, number],
      jobsByStars: [0, 0, 0, 0] as [number, number, number, number],
      status: 'constructing' as const,
      statusSince: 60_000,
    };
    const st = rig.session.getState();
    st.buildings.set(grownCom.id, { ...grownCom });
    for (const tile of [
      tileIndexOf(26, 21, SIM_MAP_SIZE),
      tileIndexOf(27, 21, SIM_MAP_SIZE),
      tileIndexOf(26, 22, SIM_MAP_SIZE),
      tileIndexOf(27, 22, SIM_MAP_SIZE),
    ]) {
      st.buildingGrid[tile] = grownCom.id;
    }
    rig.syncController.enqueueLocalChanges({ changes: { buildingsUpsert: [grownCom] } });
    await rig.syncController.syncNow();
    expect(rig.server.getVerifiedState().buildings.some((b) => b.id === 950)).toBe(true);

    // T=62_000（仍在 55_000+10_000 撤销窗口内）：撤销商业区 -> 客户端与服务端同时移除 950，零孤儿楼
    rig.advanceTo(62_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    const lastRes = rig.server.results[rig.server.results.length - 1];
    expect(lastRes?.audit.reasons).toEqual([]);
    expect(lastRes?.adjustDelta).toBe(0);
    expect(st.buildings.has(950)).toBe(false);
    expect(rig.server.getVerifiedState().buildings.some((b) => b.id === 950)).toBe(false);
    expect(rig.session.getState().money).toBeGreaterThan(moneyBeforeCom);

    rig.syncController.dispose();
  });

  it('场景 7：8 名居民 + 未满岗 1★ 工业楼（容量 20、在岗 8）经改规划征收、推土机拆除、修路征收与 10 秒撤销后同步零审计截断', async () => {
    const rig = createContractRig({
      cityId: 'city-contract-7',
      startNowMs: 10_000,
      level: 4,
    });

    applyZoneRect(rig, 'zone_residential', { x0: 20, y0: 21, x1: 21, y1: 22 });
    applyZoneRect(rig, 'zone_industrial', { x0: 22, y0: 21, x1: 24, y1: 23 });
    await rig.syncController.syncNow();

    const house: SyncBuilding = {
      id: 700,
      type: 'residential',
      anchorX: 20,
      anchorY: 21,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [8, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 10_000,
    };
    const factory: SyncBuilding = {
      id: 701,
      type: 'industrial',
      anchorX: 22,
      anchorY: 21,
      width: 3,
      depth: 3,
      doorRoadId: 1,
      category: 'consumerGood',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [20, 0, 0, 0],
      status: 'active',
      statusSince: 10_000,
    };
    placeBuildingsWithAssignments(
      rig,
      [house, factory],
      [{ residentialId: 700, employerId: 701, edu: 0, count: 8 }],
    );
    await rig.syncController.syncNow();
    expect(rig.server.results[rig.server.results.length - 1]?.audit.clipped).toBe(false);

    // 改规划征收 + 10 秒内撤销恢复
    rig.advanceTo(25_000);
    applyZoneRect(rig, 'zone_commercial', { x0: 22, y0: 21, x1: 24, y1: 23 });
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 701, { status: 'vacating', jobsByStars: [8, 0, 0, 0] });

    rig.advanceTo(30_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 701, { status: 'active', jobsByStars: [8, 0, 0, 0] });

    // 推土机拆除 + 10 秒内撤销恢复
    rig.advanceTo(45_000);
    rig.buildController.selectTool('demolish');
    rig.buildController.selectDemolishRect({ x0: 22, y0: 21, x1: 24, y1: 23 });
    expect(rig.buildController.confirmDemolish(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 701, {
      status: 'demolishing',
      jobsByStars: [8, 0, 0, 0],
      allowDemolishFinishClamp: true,
    });

    rig.advanceTo(50_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 701, { status: 'active', jobsByStars: [8, 0, 0, 0] });

    // 修路征收 + 10 秒内撤销恢复
    rig.advanceTo(65_000);
    rig.buildController.selectTool('two_lane');
    rig.buildController.beginStroke(23, 20);
    rig.buildController.updateStroke(23, 25);
    rig.buildController.endStroke();
    expect(rig.buildController.confirmPreview(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 701, { status: 'vacating', jobsByStars: [8, 0, 0, 0] });

    rig.advanceTo(70_000);
    expect(rig.buildController.undoLast(rig.getNow()).ok).toBe(true);
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 701, { status: 'active', jobsByStars: [8, 0, 0, 0] });

    rig.syncController.dispose();
  });

  it('场景 8：活跃 vocational_college 下 4★ 工业楼仅将 edu=0/1 溢出填入 3★，4★ 槽位严格为 0 且同步零 CITY_JOBS_EDU_CAPPED', async () => {
    const rig = createContractRig({
      cityId: 'city-contract-8',
      startNowMs: 10_000,
      level: 9,
    });
    const st = rig.session.getState();

    const vocCollege = {
      id: 200,
      kind: 'reward_building' as const,
      subtype: 'vocational_college',
      level: 1,
      anchorX: 30,
      anchorY: 18,
      width: 2,
      depth: 2,
      status: 'active' as const,
      startedAt: 0,
      finishAt: 0,
    };
    upsertFacility(st, vocCollege);
    rig.server.getVerifiedState().objects.push(vocCollege);

    rig.buildController.selectTool('zone_residential');
    expect(rig.buildController.setZoneDensityCap('high').ok).toBe(true);
    applyZoneRect(rig, 'zone_residential', { x0: 20, y0: 21, x1: 21, y1: 22 });

    rig.buildController.selectTool('zone_industrial');
    expect(rig.buildController.setZoneDensityCap('medium').ok).toBe(true);
    applyZoneRect(rig, 'zone_industrial', { x0: 22, y0: 21, x1: 24, y1: 23 });
    await rig.syncController.syncNow();

    const capacity4Star = computeBuildingJobsByStars('industrial', 9, 'medium', 4, CONTRACT_CONFIG);
    const factory4: SyncBuilding = {
      id: 801,
      type: 'industrial',
      anchorX: 22,
      anchorY: 21,
      width: 3,
      depth: 3,
      doorRoadId: 1,
      category: 'highTech',
      variant: 0,
      styleSeed: 5,
      growthCount: 1,
      density: 'medium',
      stars: 4,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [...capacity4Star],
      status: 'active',
      statusSince: 10_000,
    };

    // 纯函数断言：仅有 edu=0/1 工人且超量时，溢出只填 3★（star=2），4★（star=3）严格为 0
    const excessEdu0 = capacity4Star[0] + capacity4Star[2] + 5;
    const edu1Workers = capacity4Star[1];
    const workersMap = new Map<number, [number, number, number, number]>([
      [801, [excessEdu0, edu1Workers, 0, 0]],
    ]);
    expect(projectEmployedJobsByStars(factory4, workersMap, true)).toEqual([
      capacity4Star[0],
      capacity4Star[1],
      capacity4Star[2],
      0,
    ]);
    expect(projectEmployedJobsByStars(factory4, workersMap, false)).toEqual([
      capacity4Star[0],
      capacity4Star[1],
      0,
      0,
    ]);

    const edu0Count = capacity4Star[0] + capacity4Star[2];
    const houseHigh: SyncBuilding = {
      id: 800,
      type: 'residential',
      anchorX: 20,
      anchorY: 21,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'high',
      stars: 1,
      residentsByEdu: [edu0Count, edu1Workers, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 10_000,
    };
    placeBuildingsWithAssignments(
      rig,
      [houseHigh, factory4],
      [
        { residentialId: 800, employerId: 801, edu: 0, count: edu0Count },
        { residentialId: 800, employerId: 801, edu: 1, count: edu1Workers },
      ],
    );
    await rig.syncController.syncNow();
    const baseRes = rig.server.results[rig.server.results.length - 1];
    expect(baseRes?.audit.reasons).toEqual([]);
    expect(baseRes?.audit.clipped).toBe(false);

    // 经 BuildController 改规划征收 4★ 工业楼 -> 3★ 满额、4★ 严格为 0，服务端零 CITY_JOBS_EDU_CAPPED
    rig.advanceTo(25_000);
    applyZoneRect(rig, 'zone_commercial', { x0: 22, y0: 21, x1: 24, y1: 23 });
    await rig.syncController.syncNow();
    assertLatestBuildingSyncClean(rig, 801, {
      status: 'vacating',
      jobsByStars: [capacity4Star[0], capacity4Star[1], capacity4Star[2], 0],
    });

    rig.syncController.dispose();
  });
});
