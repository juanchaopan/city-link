/**
 * 4 类交通枢纽（内河码头、国内机场、国际机场、国际港）目录、建造、国内→国际原地覆盖升级、
 * 机场噪音与植物园减免、以及服务端同步权威核验单元测试。
 */

import type { CitySyncRequest, SyncChanges, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { recomputeEnvironmentField } from './city-utilities-env';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  cancelFacilityConstruction,
  commitFacilityDemolish,
  commitPlaceFacility,
  previewPlaceFacility,
  undoFacilityAction,
} from './facility-actions';
import {
  getFacilitySpec,
  normalizeFacilitySubtype,
  normalizeTransportHubSubtype,
} from './facility-catalog';
import { rebuildRoadGridAndGraph } from './road-graph';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { verifyBaselineRebuild, verifySyncBatch } from './sync-verify';
import { isCoastalTerrain, isNavigableRiverAt, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
} from './verified-codec';

function paintSeaEdge(surface: Uint8Array, size: number): void {
  for (let y = 0; y < size; y++) {
    for (let x = 240; x < size; x++) {
      surface[tileIndexOf(x, y, size)] = TERRAIN_SURFACE.SEA;
    }
  }
}

function paintOffsetAirportForest(terrain: SimTerrainView, targetCount: number): number[] {
  const forestTiles: number[] = [];
  for (let y = 65; y < 73 && forestTiles.length < targetCount; y++) {
    for (let x = 67; x < 77 && forestTiles.length < targetCount; x++) {
      if (x === 67 && y === 65) continue;
      const idx = tileIndexOf(x, y);
      terrain.surface[idx] = TERRAIN_SURFACE.FOREST;
      forestTiles.push(idx);
    }
  }
  return forestTiles;
}

function createHubTerrain(
  opts: { coastal?: boolean; navigableRiver?: boolean; seaEdge?: boolean } = {},
): SimTerrainView {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1)).fill(1);
  const surface = new Uint8Array(size * size).fill(TERRAIN_SURFACE.LAND);
  const navigableBits = new Uint8Array((size * size) >> 3);
  const markNav = opts.navigableRiver !== false;

  for (let y = 20; y <= 24; y++) {
    for (let x = 10; x <= 40; x++) {
      const idx = tileIndexOf(x, y, size);
      surface[idx] = TERRAIN_SURFACE.RIVER;
      if (markNav && x <= 25) {
        navigableBits[idx >> 3] = (navigableBits[idx >> 3] ?? 0) | (1 << (idx & 7));
      }
    }
  }
  if (opts.seaEdge) paintSeaEdge(surface, size);
  return {
    size,
    heights,
    surface,
    navigableBits,
    ...(opts.coastal !== undefined ? { coastal: opts.coastal } : {}),
  };
}

function addRoadLine(
  state: ReturnType<typeof createCitySimState>,
  spec: { id: number; x0: number; y0: number; len: number; vertical?: boolean },
): number[] {
  const tiles = Array.from({ length: spec.len }, (_, i) =>
    spec.vertical ? tileIndexOf(spec.x0, spec.y0 + i) : tileIndexOf(spec.x0 + i, spec.y0),
  );
  addRoadSegment(state, {
    id: spec.id,
    grade: 'two_lane',
    elevated: false,
    tiles,
    status: 'active',
  });
  rebuildRoadGridAndGraph(state);
  return tiles;
}

describe('交通枢纽设施目录、建造、覆盖升级与同步核验', () => {
  it('4 类交通枢纽规格、别名归一化与地形判定严格源自 BALANCE_CONFIG_V1', () => {
    const cfg = BALANCE_CONFIG_V1;
    expect(normalizeTransportHubSubtype('river_port')).toBe('riverPort');
    expect(normalizeTransportHubSubtype('domestic_airport')).toBe('domesticAirport');
    expect(normalizeTransportHubSubtype('international_airport')).toBe('internationalAirport');
    expect(normalizeTransportHubSubtype('international_port')).toBe('internationalPort');
    expect(normalizeFacilitySubtype('transport_facility', 'river_port')).toBe('riverPort');

    expect(getFacilitySpec('transport_facility', 'river_port')).toMatchObject({
      canonicalSubtype: 'riverPort',
      unlockLevel: 2,
      footprint: { width: 3, depth: 2 },
      buildCost: cfg.money.hubs.riverPort.buildCost,
      dailyMaintenance: cfg.money.hubs.riverPort.dailyMaintenance,
      constructionSec: cfg.time.constructionSec.riverPort,
      maxCountPerCity: 1,
      requiresRoadAdjacency: true,
    });
    expect(getFacilitySpec('transport_facility', 'domestic_airport')).toMatchObject({
      canonicalSubtype: 'domesticAirport',
      unlockLevel: 8,
      footprint: { width: 8, depth: 6 },
      buildCost: cfg.money.hubs.domesticAirport.buildCost,
      dailyMaintenance: cfg.money.hubs.domesticAirport.dailyMaintenance,
      constructionSec: cfg.time.constructionSec.domesticAirport,
    });
    expect(getFacilitySpec('transport_facility', 'international_airport')).toMatchObject({
      canonicalSubtype: 'internationalAirport',
      unlockLevel: 9,
      footprint: { width: 10, depth: 8 },
      buildCost: cfg.money.hubs.internationalAirport.buildCost,
      dailyMaintenance: cfg.money.hubs.internationalAirport.dailyMaintenance,
      constructionSec: cfg.time.constructionSec.internationalAirport,
    });
    expect(getFacilitySpec('transport_facility', 'international_port')).toMatchObject({
      canonicalSubtype: 'internationalPort',
      unlockLevel: 10,
      footprint: { width: 4, depth: 4 },
      buildCost: cfg.money.hubs.internationalPort.buildCost,
      dailyMaintenance: cfg.money.hubs.internationalPort.dailyMaintenance,
      constructionSec: cfg.time.constructionSec.internationalPort,
    });

    const terrain = createHubTerrain({ coastal: true, seaEdge: true });
    expect(isNavigableRiverAt(terrain, tileIndexOf(15, 20))).toBe(true);
    expect(isNavigableRiverAt(terrain, tileIndexOf(30, 20))).toBe(false);
    expect(isCoastalTerrain(terrain)).toBe(true);
  });

  it('内河码头严格校验 2 级、通航河邻接、贴路与单城上限（拆除中允许重造）', () => {
    const terrain = createHubTerrain();
    const state = createCitySimState({ level: 1, money: 10_000_000 });
    addRoadLine(state, { id: 1, x0: 10, y0: 17, len: 30 });

    // 1 级未解锁
    const locked = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'riverPort',
      anchorX: 12,
      anchorY: 18,
      cityClimate: 'temperate',
    });
    expect(locked.valid).toBe(false);
    expect(locked.errorCode).toBe('LEVEL_LOCKED');

    state.level = 2;
    // 紧挨非通航河段 (x=30..32, y=18..19) 拒绝
    const nonNav = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'riverPort',
      anchorX: 30,
      anchorY: 18,
      cityClimate: 'temperate',
    });
    expect(nonNav.valid).toBe(false);
    expect(nonNav.terrainErrorCode).toBe('NEEDS_NAVIGABLE_RIVER');

    // 通航河边但没贴路 (y=25..26，路在 y=17) 拒绝
    const noRoad = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'riverPort',
      anchorX: 12,
      anchorY: 25,
      cityClimate: 'temperate',
    });
    expect(noRoad.valid).toBe(false);
    expect(noRoad.errorCode).toBe('NEEDS_ROAD_ADJACENCY');

    // 合法建造 (x=12..14, y=18..19：北贴 y=17 路，南贴 y=20 通航河)
    const built = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'riverPort',
        anchorX: 12,
        anchorY: 18,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.preview.totalCost).toBe(1_200_000);
    expect(built.preview.totalDurationSec).toBe(300);

    // 施工中计入上限，造第二座拒绝
    const dup = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'riverPort',
      anchorX: 16,
      anchorY: 18,
      cityClimate: 'temperate',
    });
    expect(dup.valid).toBe(false);
    expect(dup.errorCode).toBe('HUB_LIMIT_REACHED');

    // 完工后拆除中允许重造
    const fac = state.facilities.get(built.facilityId);
    if (fac) fac.status = 'active';
    const demo = commitFacilityDemolish(state, built.facilityId, 400_000);
    expect(demo.ok).toBe(true);
    const rebuild = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'riverPort',
      anchorX: 16,
      anchorY: 18,
      cityClimate: 'temperate',
    });
    expect(rebuild.valid).toBe(true);
  });

  it('国内机场→国际机场原地覆盖升级：补差价 30,000,000、新占清林、旧楼征收、取消/撤销回滚与完工切换', () => {
    const terrain = createHubTerrain();
    // 在新扩出的 (69, 60) 放森林
    terrain.surface[tileIndexOf(69, 60)] = TERRAIN_SURFACE.FOREST;

    const state = createCitySimState({ level: 9, money: 100_000_000 });
    addRoadLine(state, { id: 1, x0: 55, y0: 59, len: 25 });

    // 先建 8×6 国内机场 (60..67, 60..65)
    const domRes = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'domesticAirport',
        anchorX: 60,
        anchorY: 60,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(domRes.ok).toBe(true);
    if (!domRes.ok) return;
    const sched = new SimScheduler({ nowMs: () => 0 });
    sched.tick(state, 1_000 + 7_200_000 + 20_000);
    expect(state.facilities.get(domRes.facilityId)?.status).toBe('active');

    // 不相交位置放国际机场被上限拦截
    const separate = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'internationalAirport',
      anchorX: 70,
      anchorY: 60,
      cityClimate: 'temperate',
    });
    expect(separate.valid).toBe(false);
    expect(separate.errorCode).toBe('HUB_LIMIT_REACHED');

    // 在新扩出格 (68, 60) 放旧住宅测试征收
    upsertBuilding(state, {
      id: 900,
      type: 'residential',
      anchorX: 68,
      anchorY: 60,
      width: 1,
      depth: 2,
      doorRoadId: 1,
      category: 'res_low',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [8, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });

    // 覆盖升级 10×8 国际机场 (60..69, 60..67)
    const upPreview = previewPlaceFacility(state, terrain, {
      kind: 'transport_facility',
      subtype: 'internationalAirport',
      anchorX: 60,
      anchorY: 60,
      cityClimate: 'temperate',
    });
    expect(upPreview.valid).toBe(true);
    expect(upPreview.mode).toBe('upgrade_level');
    expect(upPreview.facilityCost).toBe(30_000_000);
    expect(upPreview.forestCost).toBe(BALANCE_CONFIG_V1.money.clearForestPerTile);
    expect(upPreview.expropriatedBuildingIds).toEqual([900]);
    expect(upPreview.totalDurationSec).toBe(
      14_400 + BALANCE_CONFIG_V1.time.constructionSec.clearForestPerTile,
    );

    const moneyBefore = state.money;
    const upCommit = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'internationalAirport',
        anchorX: 60,
        anchorY: 60,
        cityClimate: 'temperate',
      },
      10_000_000,
    );
    expect(upCommit.ok).toBe(true);
    if (!upCommit.ok) return;
    expect(upCommit.facilityId).toBe(domRes.facilityId);
    // 升级期间保持原国内机场规格与 upgrading 状态照常生效
    expect(state.facilities.get(domRes.facilityId)).toMatchObject({
      subtype: 'domesticAirport',
      width: 8,
      depth: 6,
      status: 'upgrading',
    });
    expect(state.buildings.get(900)?.status).toBe('vacating');

    // 10 秒内撤销恢复原国内机场与全额退款
    const undone = undoFacilityAction(state, upCommit.undoRecord, 10_005_000);
    expect(undone.ok).toBe(true);
    expect(state.money).toBe(moneyBefore);
    expect(state.facilities.get(domRes.facilityId)).toMatchObject({
      subtype: 'domesticAirport',
      status: 'active',
    });
    expect(state.buildings.get(900)?.status).toBe('active');

    // 再次发起覆盖升级并在施工中取消：按剩余工期比例退款并恢复国内机场
    const up2 = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'internationalAirport',
        anchorX: 60,
        anchorY: 60,
        cityClimate: 'temperate',
      },
      20_000_000,
    );
    expect(up2.ok).toBe(true);
    if (!up2.ok) return;
    const midCancel = cancelFacilityConstruction(state, up2.constructionId, 27_200_000);
    expect(midCancel.ok).toBe(true);
    if (midCancel.ok) {
      expect(midCancel.fullRefund).toBe(false);
      expect(midCancel.refunded).toBeGreaterThan(0);
      expect(midCancel.refunded).toBeLessThan(up2.preview.totalCost);
    }
    expect(state.facilities.get(domRes.facilityId)).toMatchObject({
      subtype: 'domesticAirport',
      status: 'active',
    });

    // 第三次发起覆盖升级并完工切换为 10×8 国际机场
    const up3 = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'internationalAirport',
        anchorX: 60,
        anchorY: 60,
        cityClimate: 'temperate',
      },
      40_000_000,
    );
    expect(up3.ok).toBe(true);
    if (!up3.ok) return;
    sched.tick(state, 40_000_000 + 15_000_000);
    expect(state.facilities.get(domRes.facilityId)).toMatchObject({
      subtype: 'internationalAirport',
      level: 2,
      width: 10,
      depth: 8,
      status: 'active',
    });
  });

  it('国际港仅限沿海城市贴海贴路建造，机场环境噪音受植物园 -30% 减免', () => {
    const inlandTerrain = createHubTerrain({ coastal: false, seaEdge: false });
    const coastalTerrain = createHubTerrain({ coastal: true, seaEdge: true });
    const state = createCitySimState({ level: 10, money: 200_000_000 });
    addRoadLine(state, { id: 1, x0: 235, y0: 50, len: 20, vertical: true });

    const inlandPreview = previewPlaceFacility(state, inlandTerrain, {
      kind: 'transport_facility',
      subtype: 'internationalPort',
      anchorX: 236,
      anchorY: 52,
      cityClimate: 'temperate',
    });
    expect(inlandPreview.valid).toBe(false);
    expect(inlandPreview.terrainErrorCode).toBe('NEEDS_COASTAL_CITY');

    // 沿海城但不贴海 (x=230..233, 海在 x=240)
    addRoadLine(state, { id: 2, x0: 229, y0: 50, len: 10, vertical: true });
    const notAdjacentSea = previewPlaceFacility(state, coastalTerrain, {
      kind: 'transport_facility',
      subtype: 'internationalPort',
      anchorX: 230,
      anchorY: 52,
      cityClimate: 'temperate',
    });
    expect(notAdjacentSea.valid).toBe(false);
    expect(notAdjacentSea.terrainErrorCode).toBe('NEEDS_SEA');

    // 沿海且东边贴海 (x=236..239，东侧 x=240 为海) 且西边贴路 (x=235)
    const okPort = commitPlaceFacility(
      state,
      coastalTerrain,
      {
        kind: 'transport_facility',
        subtype: 'internationalPort',
        anchorX: 236,
        anchorY: 52,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(okPort.ok).toBe(true);

    // 国际机场环境噪音与植物园 -30% 减免
    const envState = createCitySimState({ level: 10, money: 100_000_000 });
    addRoadLine(envState, { id: 1, x0: 80, y0: 99, len: 40 });
    upsertFacility(envState, {
      id: 10,
      kind: 'transport_facility',
      subtype: 'internationalAirport',
      level: 2,
      anchorX: 90,
      anchorY: 100,
      width: 10,
      depth: 8,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    recomputeEnvironmentField(envState, inlandTerrain);
    const noiseBefore = envState.envNoiseGrid[tileIndexOf(95, 104)] ?? 0;
    expect(noiseBefore).toBe(-55);

    upsertFacility(envState, {
      id: 11,
      kind: 'reward_building',
      subtype: 'botanical_garden',
      level: 1,
      anchorX: 80,
      anchorY: 100,
      width: 4,
      depth: 4,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    recomputeEnvironmentField(envState, inlandTerrain);
    const noiseAfter = envState.envNoiseGrid[tileIndexOf(95, 104)] ?? 0;
    expect(noiseAfter).toBe(-38); // -floor(55 * 7000 / 10000) = -38
  });

  it('服务端 sync-verify 严格校验 4 类枢纽地形/沿海/上限与国内→国际机场覆盖升级差价和工期', () => {
    const terrain = createHubTerrain({ coastal: false, seaEdge: false });
    const verified = createEmptyVerifiedState();
    const roadTiles = Array.from({ length: 20 }, (_, i) => tileIndexOf(60 + i, 59));
    verified.roads = [{ id: 1, grade: 'two_lane', elevated: false, tiles: roadTiles, length: 20 }];

    const makeReq = (
      objectsUpsert: SyncFacilityObject[],
      constructionsUpsert: CitySyncRequest['changes']['constructionsUpsert'],
      expenseReported: number,
      moneyDelta: number,
    ): CitySyncRequest => ({
      protocolVersion: 11,
      action: 'city.sync',
      cityId: 'c1',
      batchId: 'b1',
      partIndex: 1,
      partCount: 1,
      sessionId: 's1',
      syncSeq: 1,
      configVersion: 1,
      clientSentAt: 100_000,
      moneyDelta,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported,
      xpDelta: 0,
      creditsApplied: 0,
      changes: {
        zonePatches: [],
        buildingsUpsert: [],
        buildingsRemove: [],
        roadsUpsert: [],
        roadsRemove: [],
        railsUpsert: [],
        railsRemove: [],
        objectsUpsert,
        objectsRemove: [],
        constructionsUpsert,
        constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
        clearedForestTiles: 0,
        opLogCount: 1,
        opLogDigest: 'd',
      },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    });

    const baseMeta = {
      level: 10,
      xp: 0,
      money: 200_000_000,
      creditsApplied: 0,
      lastSyncAt: 90_000,
      taxByClass: {
        residential: 'normal' as const,
        commercial: 'normal' as const,
        industrial: 'normal' as const,
        agricultural: 'normal' as const,
      },
      budgetByService: {
        police: 'normal' as const,
        fire: 'normal' as const,
        hospital: 'normal' as const,
        school: 'normal' as const,
      },
      verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 0,
      isBot: false,
    };

    // 内陆城上报国际港应被服务端拒绝
    const badPort = verifySyncBatch({
      verifiedState: verified,
      cityMeta: baseMeta,
      request: makeReq(
        [
          {
            id: 50,
            kind: 'transport_facility',
            subtype: 'internationalPort',
            level: 1,
            anchorX: 60,
            anchorY: 60,
            width: 4,
            depth: 4,
            status: 'constructing',
            startedAt: 100_000,
            finishAt: 100_000 + 14_400_000,
          },
        ],
        [],
        55_000_000,
        -55_000_000,
      ),
      serverNow: 100_000,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(badPort.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');
    expect(badPort.nextVerifiedState.objects).toHaveLength(0);

    // 合法建造国内机场并在下一批覆盖升级国际机场（差价 30_000_000，工期 14_400s）
    const domFac: SyncFacilityObject = {
      id: 60,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 60,
      anchorY: 60,
      width: 8,
      depth: 6,
      status: 'active',
      startedAt: 0,
      finishAt: 7_200_000,
    };
    const withDom = { ...verified, objects: [domFac] };
    const upRes = verifySyncBatch({
      verifiedState: withDom,
      cityMeta: { ...baseMeta, lastSyncAt: 10_000_000 },
      request: makeReq(
        [
          {
            id: 60,
            kind: 'transport_facility',
            subtype: 'internationalAirport',
            level: 2,
            anchorX: 60,
            anchorY: 60,
            width: 10,
            depth: 8,
            status: 'upgrading',
            startedAt: 10_000_000,
            finishAt: 10_000_000 + 14_400_000,
          },
        ],
        [
          {
            id: 61,
            objectId: 60,
            kind: 'upgrade',
            fromLevel: 1,
            toLevel: 2,
            paid: 30_000_000,
            startedAt: 10_000_000,
            finishAt: 10_000_000 + 14_400_000,
            undoUntil: 10_010_000,
          },
        ],
        30_000_000,
        -30_000_000,
      ),
      serverNow: 10_000_000,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(upRes.adjustDelta).toBe(0);
    expect(upRes.minExpense).toBe(30_000_000);
    expect(upRes.nextVerifiedState.objects[0]).toMatchObject({
      id: 60,
      subtype: 'domesticAirport',
      status: 'upgrading',
    });
    expect(upRes.nextVerifiedState.facilityUpgradeRollbacks).toHaveLength(1);
    expect(upRes.nextVerifiedState.facilityUpgradeRollbacks[0]?.fromSubtype).toBe(
      'domesticAirport',
    );
  });

  it('C6: 拆掉枢纽旁普通路后，基线重建、升级完工与拆除上报均放行，新建无路枢纽仍被拒绝', () => {
    const terrain = createHubTerrain({ coastal: false, seaEdge: false });
    const baseMeta = {
      level: 10,
      xp: 0,
      money: 200_000_000,
      creditsApplied: 0,
      lastSyncAt: 90_000,
      taxByClass: {
        residential: 'normal' as const,
        commercial: 'normal' as const,
        industrial: 'normal' as const,
        agricultural: 'normal' as const,
      },
      budgetByService: {
        police: 'normal' as const,
        fire: 'normal' as const,
        hospital: 'normal' as const,
        school: 'normal' as const,
      },
      verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 0,
      isBot: false,
    };

    const emptyChanges = {
      zonePatches: [],
      buildingsUpsert: [],
      buildingsRemove: [],
      roadsUpsert: [],
      roadsRemove: [],
      railsUpsert: [],
      railsRemove: [],
      objectsUpsert: [] as SyncFacilityObject[],
      objectsRemove: [],
      constructionsUpsert: [] as CitySyncRequest['changes']['constructionsUpsert'],
      constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
      clearedForestTiles: 0,
      opLogCount: 1,
      opLogDigest: 'd',
    };

    const domAirport: SyncFacilityObject = {
      id: 60,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 60,
      anchorY: 60,
      width: 8,
      depth: 6,
      status: 'active',
      startedAt: 0,
      finishAt: 7_200_000,
    };

    // (a) 拆路后基线重建保留枢纽
    const rebuildRes = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'h1',
        creditsApplied: 0,
        fullChanges: { ...emptyChanges, objectsUpsert: [domAirport] },
      },
      expectedSaveHash: 'h1',
      saveMoney: 10_000_000,
      cityMeta: { level: 10, budgetByService: baseMeta.budgetByService },
      unappliedCredits: [],
      nextSyncSeq: 2,
      serverNow: 20_000_000,
      terrain,
      cityClimate: 'temperate',
    });
    expect(rebuildRes.ok).toBe(true);
    if (!rebuildRes.ok) return;
    expect(rebuildRes.verifiedState.objects).toHaveLength(1);
    expect(rebuildRes.verifiedState.objects[0]?.subtype).toBe('domesticAirport');

    // (b) 拆路后，已处于 upgrading 的机场升级完工上报 active 通过
    const upgradingVerified = createEmptyVerifiedState();
    upgradingVerified.objects = [{ ...domAirport, status: 'upgrading', startedAt: 10_000_000 }];
    upgradingVerified.constructions = [
      {
        id: 61,
        objectId: 60,
        kind: 'upgrade',
        fromLevel: 1,
        toLevel: 2,
        paid: 30_000_000,
        startedAt: 10_000_000,
        finishAt: 10_000_000 + 14_400_000,
        undoUntil: 10_010_000,
      },
    ];
    const finishNow = 10_000_000 + 14_400_000 + 1_000;
    const finishRes = verifySyncBatch({
      verifiedState: upgradingVerified,
      cityMeta: { ...baseMeta, lastSyncAt: finishNow - 10_000 },
      request: {
        protocolVersion: 11,
        action: 'city.sync',
        cityId: 'c1',
        batchId: 'b_fin',
        partIndex: 1,
        partCount: 1,
        sessionId: 's1',
        syncSeq: 1,
        configVersion: 1,
        clientSentAt: finishNow,
        moneyDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 0,
        xpDelta: 0,
        creditsApplied: 0,
        changes: {
          ...emptyChanges,
          objectsUpsert: [
            {
              id: 60,
              kind: 'transport_facility',
              subtype: 'internationalAirport',
              level: 2,
              anchorX: 60,
              anchorY: 60,
              width: 10,
              depth: 8,
              status: 'active',
              startedAt: 10_000_000,
              finishAt: 10_000_000 + 14_400_000,
            },
          ],
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      serverNow: finishNow,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(finishRes.audit.reasons).not.toContain('FACILITY_TERRAIN_INVALID');
    expect(finishRes.nextVerifiedState.objects[0]).toMatchObject({
      id: 60,
      subtype: 'internationalAirport',
      status: 'active',
    });

    // (c) 拆路后拆除枢纽（附合法 demolish 工单）上报 demolishing 通过
    const activeIntl = finishRes.nextVerifiedState.objects[0];
    expect(activeIntl).toBeDefined();
    if (!activeIntl) return;
    const demoAt = finishNow + 5_000;
    const demoRes = verifySyncBatch({
      verifiedState: finishRes.nextVerifiedState,
      cityMeta: { ...baseMeta, lastSyncAt: finishNow },
      request: {
        protocolVersion: 11,
        action: 'city.sync',
        cityId: 'c1',
        batchId: 'b_demo',
        partIndex: 1,
        partCount: 1,
        sessionId: 's1',
        syncSeq: 2,
        configVersion: 1,
        clientSentAt: demoAt,
        moneyDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 0,
        xpDelta: 0,
        creditsApplied: 0,
        changes: {
          ...emptyChanges,
          objectsUpsert: [{ ...activeIntl, status: 'demolishing' }],
          constructionsUpsert: [
            {
              id: 6001,
              objectId: activeIntl.id,
              kind: 'demolish',
              fromLevel: 1,
              toLevel: 0,
              paid: 0,
              startedAt: demoAt,
              finishAt: demoAt,
              undoUntil: demoAt + 10_000,
            },
          ],
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      serverNow: demoAt,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(demoRes.audit.reasons).not.toContain('FACILITY_TERRAIN_INVALID');
    expect(demoRes.nextVerifiedState.objects[0]?.status).toBe('demolishing');

    // (d) 新建无路枢纽仍被拒绝
    const newNoRoadRes = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: baseMeta,
      request: {
        protocolVersion: 11,
        action: 'city.sync',
        cityId: 'c1',
        batchId: 'b_new_bad',
        partIndex: 1,
        partCount: 1,
        sessionId: 's1',
        syncSeq: 1,
        configVersion: 1,
        clientSentAt: 100_000,
        moneyDelta: -18_000_000,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 18_000_000,
        xpDelta: 0,
        creditsApplied: 0,
        changes: {
          ...emptyChanges,
          objectsUpsert: [
            {
              ...domAirport,
              id: 70,
              status: 'constructing',
              startedAt: 100_000,
              finishAt: 100_000 + 7_200_000,
            },
          ],
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      serverNow: 100_000,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(newNoRoadRes.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');
    expect(newNoRoadRes.nextVerifiedState.objects).toHaveLength(0);
  });

  it('C16: 错位覆盖 1 格且新清 75 格森林的国际机场升级在 CTVF 段 13、取消回滚与基线重建中均完整无截断', () => {
    const terrain = createHubTerrain({ coastal: false, seaEdge: false });
    // 国内机场占 (60..67, 60..65)，错位国际机场占 (67..76, 65..72)，仅在 (67, 65) 重叠 1 格，新占 79 格中涂 75 格森林
    const forestTiles = paintOffsetAirportForest(terrain, 75);
    expect(forestTiles).toHaveLength(75);

    const roadTiles = Array.from({ length: 20 }, (_, i) => tileIndexOf(60 + i, 59));
    const roadTilesSouth = Array.from({ length: 15 }, (_, i) => tileIndexOf(67 + i, 73));
    const domFac: SyncFacilityObject = {
      id: 60,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 60,
      anchorY: 60,
      width: 8,
      depth: 6,
      status: 'active',
      startedAt: 0,
      finishAt: 7_200_000,
    };
    const verified = createEmptyVerifiedState();
    verified.roads = [
      { id: 1, grade: 'two_lane', elevated: false, tiles: roadTiles, length: roadTiles.length },
      {
        id: 2,
        grade: 'two_lane',
        elevated: false,
        tiles: roadTilesSouth,
        length: roadTilesSouth.length,
      },
    ];
    verified.objects = [domFac];

    const forestCost = 75 * BALANCE_CONFIG_V1.money.clearForestPerTile;
    const totalPaid = 30_000_000 + forestCost;
    const startAt = 10_000_000;
    const finishAt =
      startAt + (14_400 + 75 * BALANCE_CONFIG_V1.time.constructionSec.clearForestPerTile) * 1_000;
    const baseMeta = {
      level: 10,
      xp: 0,
      money: 200_000_000,
      creditsApplied: 0,
      lastSyncAt: startAt,
      taxByClass: {
        residential: 'normal' as const,
        commercial: 'normal' as const,
        industrial: 'normal' as const,
        agricultural: 'normal' as const,
      },
      budgetByService: {
        police: 'normal' as const,
        fire: 'normal' as const,
        hospital: 'normal' as const,
        school: 'normal' as const,
      },
      verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 0,
      isBot: false,
    };

    const upRes = verifySyncBatch({
      verifiedState: verified,
      cityMeta: baseMeta,
      request: {
        protocolVersion: 11,
        action: 'city.sync',
        cityId: 'c1',
        batchId: 'b_up75',
        partIndex: 1,
        partCount: 1,
        sessionId: 's1',
        syncSeq: 1,
        configVersion: 1,
        clientSentAt: startAt,
        moneyDelta: -totalPaid,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: totalPaid,
        xpDelta: 0,
        creditsApplied: 0,
        changes: {
          zonePatches: [],
          buildingsUpsert: [],
          buildingsRemove: [],
          roadsUpsert: [],
          roadsRemove: [],
          railsUpsert: [],
          railsRemove: [],
          objectsUpsert: [
            {
              id: 60,
              kind: 'transport_facility',
              subtype: 'internationalAirport',
              level: 2,
              anchorX: 67,
              anchorY: 65,
              width: 10,
              depth: 8,
              status: 'upgrading',
              startedAt: startAt,
              finishAt,
            },
          ],
          objectsRemove: [],
          constructionsUpsert: [
            {
              id: 61,
              objectId: 60,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: totalPaid,
              startedAt: startAt,
              finishAt,
              undoUntil: startAt + 10_000,
            },
          ],
          constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
          clearedForestTiles: 75,
          opLogCount: 1,
          opLogDigest: 'd',
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      serverNow: startAt,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(upRes.adjustDelta).toBe(0);
    expect(upRes.nextVerifiedState.facilityUpgradeRollbacks[0]?.clearedForestTiles).toHaveLength(
      75,
    );

    // CTVF 段 13 往返完整保留 75 格
    const reloaded = decodeVerifiedState(encodeVerifiedState(upRes.nextVerifiedState));
    expect(reloaded.facilityUpgradeRollbacks[0]?.clearedForestTiles).toHaveLength(75);

    // 10 秒内取消升级全额退款并全量恢复 75 格森林
    const cancelAt = startAt + 5_000;
    const cancelRes = verifySyncBatch({
      verifiedState: reloaded,
      cityMeta: { ...baseMeta, money: 200_000_000 - totalPaid, lastSyncAt: cancelAt },
      request: {
        protocolVersion: 11,
        action: 'city.sync',
        cityId: 'c1',
        batchId: 'b_cancel75',
        partIndex: 1,
        partCount: 1,
        sessionId: 's1',
        syncSeq: 2,
        configVersion: 1,
        clientSentAt: cancelAt,
        moneyDelta: totalPaid,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 0,
        xpDelta: 0,
        creditsApplied: 0,
        changes: {
          zonePatches: [],
          buildingsUpsert: [],
          buildingsRemove: [],
          roadsUpsert: [],
          roadsRemove: [],
          railsUpsert: [],
          railsRemove: [],
          objectsUpsert: [domFac],
          objectsRemove: [],
          constructionsUpsert: [],
          constructionsCancel: { cancelledIds: [61], clientCancelledBorderConstructionIds: [] },
          clearedForestTiles: 0,
          opLogCount: 1,
          opLogDigest: 'd',
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      serverNow: cancelAt,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(cancelRes.adjustDelta).toBe(0);
    expect(cancelRes.nextVerifiedState.clearedForestRuns).toHaveLength(0);

    // 基线重建在建升级工单时不误截断 75 格森林的 paid
    const baselineRes = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'h_c16',
        creditsApplied: 0,
        fullChanges: {
          zonePatches: [],
          buildingsUpsert: [],
          buildingsRemove: [],
          roadsUpsert: verified.roads,
          roadsRemove: [],
          railsUpsert: [],
          railsRemove: [],
          objectsUpsert: [{ ...domFac, status: 'upgrading', startedAt: startAt, finishAt }],
          objectsRemove: [],
          constructionsUpsert: [
            {
              id: 61,
              objectId: 60,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: totalPaid,
              startedAt: startAt,
              finishAt,
              undoUntil: startAt + 10_000,
            },
          ],
          constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
          clearedForestTiles: 75,
          opLogCount: 0,
          opLogDigest: '',
        },
      },
      expectedSaveHash: 'h_c16',
      saveMoney: 200_000_000 - totalPaid,
      cityMeta: { level: 10, budgetByService: baseMeta.budgetByService },
      unappliedCredits: [],
      nextSyncSeq: 3,
      serverNow: startAt + 1_000,
      terrain,
      cityClimate: 'temperate',
    });
    expect(baselineRes.ok).toBe(true);
    if (!baselineRes.ok) return;
    expect(baselineRes.verifiedState.constructions[0]?.paid).toBe(totalPaid);
  });

  it('C17: 拆除内河码头窗内新造第二座后，undoFacilityAction 拒绝撤销旧码头拆除避免双枢纽', () => {
    const terrain = createHubTerrain();
    const state = createCitySimState({ level: 3, money: 10_000_000 });
    addRoadLine(state, { id: 1, x0: 10, y0: 17, len: 30 });

    const first = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'riverPort',
        anchorX: 12,
        anchorY: 18,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const fac1 = state.facilities.get(first.facilityId);
    if (fac1) fac1.status = 'active';

    const demo = commitFacilityDemolish(state, first.facilityId, 400_000);
    expect(demo.ok).toBe(true);
    if (!demo.ok) return;

    // 拆除 10 秒窗内允许新建第二座内河码头
    const second = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'transport_facility',
        subtype: 'riverPort',
        anchorX: 16,
        anchorY: 18,
        cityClimate: 'temperate',
      },
      402_000,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const moneyBeforeUndo = state.money;
    // 尝试撤销第一座内河码头的拆除应被拒绝
    const undoRes = undoFacilityAction(state, demo.undoRecord, 405_000);
    expect(undoRes.ok).toBe(false);
    if (undoRes.ok) return;
    expect(undoRes.errorCode).toBe('HUB_LIMIT_REACHED');
    expect(state.money).toBe(moneyBeforeUndo);
    expect(state.facilities.get(first.facilityId)?.status).toBe('demolishing');
    expect(state.constructions.has(demo.constructionId)).toBe(true);
  });

  it('安全防作弊 3：无合法 demolish 工程禁标 demolishing、超 10 秒撤销窗自动清理过期枢纽且禁无限叠加多座同组枢纽', () => {
    const terrain = createHubTerrain();
    const baseTime = 1_000_000;
    const roadTiles = Array.from({ length: 30 }, (_, i) => tileIndexOf(10 + i, 17));
    const initial = createEmptyVerifiedState();
    initial.roads = [
      { id: 1, grade: 'two_lane', elevated: false, tiles: roadTiles, length: roadTiles.length },
    ];
    const port1 = {
      id: 101,
      kind: 'transport_facility' as const,
      subtype: 'riverPort',
      level: 1,
      anchorX: 12,
      anchorY: 18,
      width: 3,
      depth: 2,
      status: 'active' as const,
      startedAt: baseTime - 400_000,
      finishAt: baseTime - 100_000,
    };
    initial.objects = [port1];
    const emptyChanges: SyncChanges = {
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
      opLogCount: 0,
      opLogDigest: '',
    };
    const makeReq = (syncSeq: number, nowMs: number, changes: Partial<SyncChanges>) => ({
      protocolVersion: 11,
      action: 'city.sync' as const,
      cityId: 'c1',
      batchId: `b_${String(syncSeq)}_${String(nowMs)}`,
      partIndex: 1,
      partCount: 1,
      sessionId: 's1',
      syncSeq,
      configVersion: 1,
      clientSentAt: nowMs,
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: 0,
      changes: { ...emptyChanges, ...changes },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    });
    const makeMeta = (lastSyncAt: number) => ({
      level: 8,
      xp: 0,
      money: 100_000_000,
      creditsApplied: 0,
      lastSyncAt,
      taxByClass: {
        residential: 'normal' as const,
        commercial: 'normal' as const,
        industrial: 'normal' as const,
        agricultural: 'normal' as const,
      },
      budgetByService: {
        police: 'normal' as const,
        fire: 'normal' as const,
        hospital: 'normal' as const,
        school: 'normal' as const,
      },
      verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 0,
      isBot: false,
    });

    const port2 = {
      ...port1,
      id: 102,
      anchorX: 16,
      status: 'constructing' as const,
      startedAt: baseTime + 2_000,
      finishAt: baseTime + 302_000,
    };
    const port3 = {
      ...port1,
      id: 103,
      anchorX: 20,
      status: 'constructing' as const,
      startedAt: baseTime + 4_000,
      finishAt: baseTime + 304_000,
    };

    // 1. 攻击：无 demolish 工程强行把 #101 标 demolishing 并企图新建 #102 -> 均被拦截，#101 保持 active
    const fakeDemoRes = verifySyncBatch({
      verifiedState: initial,
      cityMeta: makeMeta(baseTime),
      request: makeReq(0, baseTime + 2_000, {
        objectsUpsert: [{ ...port1, status: 'demolishing' }, port2],
      }),
      serverNow: baseTime + 2_000,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(fakeDemoRes.audit.reasons).toContain('FACILITY_REJECTED');
    expect(fakeDemoRes.nextVerifiedState.objects.map((o) => [o.id, o.status])).toEqual([
      [101, 'active'],
    ]);

    // 2. 合法拆除 #101（附合法 demolish 工程，撤销窗到 baseTime+12_000）并同窗内建 #102（加速秒完工）
    const legalReplace = verifySyncBatch({
      verifiedState: initial,
      cityMeta: makeMeta(baseTime),
      request: makeReq(0, baseTime + 2_000, {
        objectsUpsert: [
          { ...port1, status: 'demolishing' },
          { ...port2, status: 'active' },
        ],
        constructionsUpsert: [
          {
            id: 9001,
            objectId: 101,
            kind: 'demolish',
            fromLevel: 1,
            toLevel: 0,
            paid: 0,
            startedAt: baseTime + 2_000,
            finishAt: baseTime + 2_000,
            undoUntil: baseTime + 12_000,
          },
          {
            id: 9002,
            objectId: 102,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: 1_200_000,
            startedAt: baseTime + 2_000,
            finishAt: baseTime + 2_000,
            undoUntil: baseTime + 12_000,
          },
        ],
      }),
      serverNow: baseTime + 2_000,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 9002: 1_800 },
      terrain,
      cityClimate: 'temperate',
    });
    expect(legalReplace.nextVerifiedState.objects.map((o) => [o.id, o.status])).toEqual([
      [101, 'demolishing'],
      [102, 'active'],
    ]);

    // 3. 攻击：10 秒窗内企图给 #101 插入第 2 条 demolish 工单续命，同时把 #102 也标 demolishing 并新建 #103 -> 全拦截
    const stackRes = verifySyncBatch({
      verifiedState: legalReplace.nextVerifiedState,
      cityMeta: makeMeta(baseTime + 2_000),
      request: makeReq(1, baseTime + 4_000, {
        objectsUpsert: [{ ...port2, status: 'demolishing' }, port3],
        constructionsUpsert: [
          {
            id: 9003,
            objectId: 101,
            kind: 'demolish',
            fromLevel: 1,
            toLevel: 0,
            paid: 0,
            startedAt: baseTime + 4_000,
            finishAt: baseTime + 4_000,
            undoUntil: baseTime + 14_000,
          },
          {
            id: 9004,
            objectId: 102,
            kind: 'demolish',
            fromLevel: 1,
            toLevel: 0,
            paid: 0,
            startedAt: baseTime + 4_000,
            finishAt: baseTime + 4_000,
            undoUntil: baseTime + 14_000,
          },
        ],
      }),
      serverNow: baseTime + 4_000,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(stackRes.audit.reasons).toContain('FACILITY_REJECTED');
    expect(stackRes.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(stackRes.nextVerifiedState.objects.map((o) => [o.id, o.status])).toEqual([
      [101, 'demolishing'],
      [102, 'active'],
    ]);
    // 既有 demolish 工单 #9001 未被新工单 #9003 续命
    expect(stackRes.nextVerifiedState.constructions.find((c) => c.id === 9003)).toBeUndefined();

    // 4. 超过 10 秒撤销窗（baseTime+15_000 > 12_000）后攻击者永不上报 objectsRemove -> 服务端自动清理 #101 与过期拆除工单
    const expiredSweepRes = verifySyncBatch({
      verifiedState: stackRes.nextVerifiedState,
      cityMeta: makeMeta(baseTime + 4_000),
      request: makeReq(2, baseTime + 15_000, {}),
      serverNow: baseTime + 15_000,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(expiredSweepRes.nextVerifiedState.objects.map((o) => [o.id, o.status])).toEqual([
      [102, 'active'],
    ]);
    expect(
      expiredSweepRes.nextVerifiedState.constructions.find((c) => c.id === 9001),
    ).toBeUndefined();
  });
});
