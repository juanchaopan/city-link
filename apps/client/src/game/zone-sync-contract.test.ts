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
  forestTiles?: readonly number[];
  frameBudgetMs?: number;
}) {
  const terrain = makeContractTerrain(params.forestTiles ?? []);
  const startMoney = 3_500_000;
  let nowMs = params.startNowMs;
  const server = createMockVerifyServer({
    terrain,
    initialMoney: startMoney,
    level: 3,
    initialServerNow: nowMs,
  });
  const session = createCitySimSession({
    terrain,
    money: startMoney,
    level: 3,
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
  const hourlyTax = rig.session.consumePendingHourlyTax() ?? hourStep.hourlyTaxDelta;
  if (hourStep.syncChanges || hourlyTax) {
    rig.syncController.enqueueLocalChanges({
      ...(hourlyTax
        ? { moneyDelta: hourlyTax.moneyDelta, taxReportedByClass: hourlyTax.taxByClass }
        : {}),
      ...(hourStep.syncChanges ? { changes: hourStep.syncChanges } : {}),
    });
  }

  expect(rig.syncController.getStatus().money).toBe(rig.session.getState().money);
  await rig.syncController.syncNow();
  rig.session.setMoney(rig.syncController.getStatus().money);
  expect(rig.session.getState().money).toBe(rig.server.getCityMeta().money);
  return hourlyTax ? sumTax(hourlyTax.taxByClass) : 0;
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
});
