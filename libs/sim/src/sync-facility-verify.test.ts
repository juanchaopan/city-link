import type {
  BudgetByService,
  CitySyncRequest,
  Climate,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncRoadSegment,
} from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import {
  cancelFacilityConstruction,
  commitFacilityDemolish,
  commitPlaceFacility,
  undoFacilityAction,
} from './facility-actions';
import { isRectCenterCoveredByCircle } from './facility-catalog';
import { floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import { decodeCitySave, encodeCitySave, exportCitySave } from './save-codec';
import { SimScheduler } from './scheduler';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import {
  addRoadSegment,
  createCitySimState,
  exportClearedForestRuns,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { computeVerifiedTotals } from './sync-costs';
import { MAX_INCOMING_FACILITY_BRUSH_TILES } from './sync-facility-verify';
import {
  buildBaselineChangesFromSave,
  verifyBaselineRebuild,
  verifySyncBatch,
} from './sync-verify';
import type { CityMetaForVerify } from './sync-verify';
import { encodeTerrainSurfaceByte, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';
import { applyZoneBrush, applyZoneOrBuildingDemolish } from './zone-actions';

const BASE_TIME = 1_700_000_000_000;
const MINUTE_MS = 60_000;

function emptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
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
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeCityMeta(overrides: Partial<CityMetaForVerify> = {}): CityMetaForVerify {
  return {
    level: 10,
    xp: 0,
    money: 500_000_000,
    creditsApplied: 1,
    lastSyncAt: BASE_TIME,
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
    ...overrides,
  };
}

function makeSyncRequest(overrides: Partial<CitySyncRequest> = {}): CitySyncRequest {
  return {
    protocolVersion: 7,
    action: 'city.sync',
    cityId: 'p1_1',
    batchId: 'batch-1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess-1',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: BASE_TIME + 30_000,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: emptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function fillHeightRect(
  heights: Uint8Array,
  stride: number,
  bounds: { x0: number; y0: number; x1: number; y1: number },
  value: number,
): void {
  for (let vy = bounds.y0; vy <= bounds.y1; vy++) {
    for (let vx = bounds.x0; vx <= bounds.x1; vx++) {
      heights[vy * stride + vx] = value;
    }
  }
}

function fillSurfaceRect(
  surface: Uint8Array,
  size: number,
  bounds: { x0: number; y0: number; x1: number; y1: number },
  value: number,
): void {
  for (let y = bounds.y0; y <= bounds.y1; y++) {
    for (let x = bounds.x0; x <= bounds.x1; x++) {
      surface[tileIndexOf(x, y, size)] = value;
    }
  }
}

function createRichTestTerrain(): SimTerrainView {
  const size = 256;
  const stride = size + 1;
  const heights = new Uint8Array(stride * stride);
  const surface = new Uint8Array(size * size);
  surface.fill(TERRAIN_SURFACE.LAND);

  // 1. 丘陵平台 h=1：x=40..55, y=10..25（所有顶点抬高为 1）
  fillHeightRect(heights, stride, { x0: 40, y0: 10, x1: 56, y1: 26 }, 1);
  // 2. 山体平台 h=3：x=70..85, y=10..25（满足 isMountainTile >= 3）
  fillHeightRect(heights, stride, { x0: 70, y0: 10, x1: 86, y1: 26 }, 3);
  // 3. 河流：x=100..103, y=10..40
  fillSurfaceRect(surface, size, { x0: 100, y0: 10, x1: 103, y1: 40 }, TERRAIN_SURFACE.RIVER);
  // 4. 小湖（10x10 = 100 格 < 1200）：x=120..129, y=10..19
  fillSurfaceRect(surface, size, { x0: 120, y0: 10, x1: 129, y1: 19 }, TERRAIN_SURFACE.LAKE);
  // 5. 海域：x=150..165, y=10..30
  fillSurfaceRect(surface, size, { x0: 150, y0: 10, x1: 165, y1: 30 }, TERRAIN_SURFACE.SEA);
  // 6. 大湖（40x32 = 1280 格 >= 1200）：x=180..219, y=10..41
  fillSurfaceRect(surface, size, { x0: 180, y0: 10, x1: 219, y1: 41 }, TERRAIN_SURFACE.LAKE);

  return { size, heights, surface };
}

function makeFac(overrides: Partial<SyncFacilityObject> = {}): SyncFacilityObject {
  return {
    id: 100,
    kind: 'public_service',
    subtype: 'policeStation',
    level: 1,
    anchorX: 10,
    anchorY: 10,
    width: 2,
    depth: 2,
    status: 'constructing',
    startedAt: BASE_TIME,
    finishAt: BASE_TIME + 300_000,
    ...overrides,
  };
}

function makeHouse(id: number, anchorX: number, anchorY: number, pop: number): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [pop, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: BASE_TIME,
  };
}

function cloneClientForBranch(
  src: ReturnType<typeof createCitySimState>,
  facilityId: number,
  includePending: boolean,
): ReturnType<typeof createCitySimState> {
  const dst = createCitySimState({ level: 6, money: src.money });
  const fac = src.facilities.get(facilityId);
  if (fac) upsertFacility(dst, { ...fac });
  for (const c of src.constructions.values()) dst.constructions.set(c.id, { ...c });
  if (includePending) {
    for (const [k, v] of src.pendingFacilityUpgrades) {
      dst.pendingFacilityUpgrades.set(k, { ...v });
    }
  }
  return dst;
}

function paintForestExpansion(terrain: SimTerrainView): void {
  for (let y = 20; y <= 22; y++) {
    for (let x = 20; x <= 22; x++) {
      if (x < 22 && y < 22) continue;
      terrain.surface[tileIndexOf(x, y, 256)] = encodeTerrainSurfaceByte(
        TERRAIN_SURFACE.LAND,
        true,
        0,
      );
    }
  }
}

function computeReferenceServiceCoveredPop(
  houses: readonly SyncBuilding[],
  services: readonly SyncFacilityObject[],
): Record<
  'policeStation' | 'fireStation' | 'hospital' | 'elementarySchool' | 'middleSchool',
  number
> {
  const covPop = {
    policeStation: 0,
    fireStation: 0,
    hospital: 0,
    elementarySchool: 0,
    middleSchool: 0,
  };
  const radii = BALANCE_CONFIG_V1.map.publicServices;
  const isCovered = (h: SyncBuilding, subtype: keyof typeof covPop, radius: number): boolean =>
    services.some((s) => s.subtype === subtype && isRectCenterCoveredByCircle(s, h, radius));

  for (const h of houses) {
    const pop = h.residentsByEdu[0];
    const hasElem = isCovered(h, 'elementarySchool', radii.elementarySchool.radius);
    if (hasElem) covPop.elementarySchool += pop;
    if (isCovered(h, 'policeStation', radii.policeStation.radius)) covPop.policeStation += pop;
    if (isCovered(h, 'fireStation', radii.fireStation.radius)) covPop.fireStation += pop;
    if (isCovered(h, 'hospital', radii.hospital.radius)) covPop.hospital += pop;
    if (hasElem && isCovered(h, 'middleSchool', radii.middleSchool.radius)) {
      covPop.middleSchool += pop;
    }
  }
  return covPop;
}

describe('服务端设施权威核验（sync-facility-verify）', () => {
  it('按等级严格拦截未解锁的公共服务、水电燃气、公园、垃圾用地与奖励建筑并记 FACILITY_LEVEL_LOCKED', () => {
    const serverNow = BASE_TIME + 10_000;
    const lockedCases: {
      cityLevel: number;
      unlockLevel: number;
      fac: SyncFacilityObject;
    }[] = [
      {
        cityLevel: 1,
        unlockLevel: 2,
        fac: makeFac({
          id: 1,
          kind: 'public_service',
          subtype: 'policeStation',
          width: 2,
          depth: 2,
        }),
      },
      {
        cityLevel: 1,
        unlockLevel: 2,
        fac: makeFac({
          id: 2,
          kind: 'public_service',
          subtype: 'elementarySchool',
          width: 3,
          depth: 2,
        }),
      },
      {
        cityLevel: 2,
        unlockLevel: 3,
        fac: makeFac({ id: 3, kind: 'public_service', subtype: 'fireStation', width: 2, depth: 2 }),
      },
      {
        cityLevel: 2,
        unlockLevel: 3,
        fac: makeFac({
          id: 4,
          kind: 'public_service',
          subtype: 'middleSchool',
          width: 3,
          depth: 3,
        }),
      },
      {
        cityLevel: 3,
        unlockLevel: 4,
        fac: makeFac({ id: 5, kind: 'public_service', subtype: 'hospital', width: 3, depth: 3 }),
      },
      {
        cityLevel: 3,
        unlockLevel: 4,
        fac: makeFac({
          id: 6,
          kind: 'utility_plant',
          subtype: 'gasPlant',
          level: 1,
          width: 2,
          depth: 2,
        }),
      },
      {
        cityLevel: 4,
        unlockLevel: 5,
        fac: makeFac({
          id: 7,
          kind: 'utility_plant',
          subtype: 'windPowerPlant',
          level: 1,
          width: 2,
          depth: 2,
        }),
      },
      {
        cityLevel: 4,
        unlockLevel: 5,
        fac: makeFac({
          id: 8,
          kind: 'utility_plant',
          subtype: 'solarPowerPlant',
          level: 1,
          width: 3,
          depth: 3,
        }),
      },
      {
        cityLevel: 4,
        unlockLevel: 5,
        fac: makeFac({
          id: 9,
          kind: 'utility_plant',
          subtype: 'thermalPowerPlant',
          level: 2,
          width: 3,
          depth: 3,
        }),
      },
      {
        cityLevel: 5,
        unlockLevel: 6,
        fac: makeFac({
          id: 10,
          kind: 'utility_plant',
          subtype: 'thermalPowerPlant',
          level: 3,
          width: 4,
          depth: 4,
        }),
      },
      {
        cityLevel: 1,
        unlockLevel: 2,
        fac: makeFac({ id: 11, kind: 'waste_site', subtype: 'waste_site', width: 2, depth: 2 }),
      },
      {
        cityLevel: 3,
        unlockLevel: 4,
        fac: makeFac({ id: 12, kind: 'park', subtype: 'park', width: 3, depth: 3 }),
      },
      {
        cityLevel: 1,
        unlockLevel: 2,
        fac: makeFac({ id: 13, kind: 'reward_building', subtype: 'city_hall', width: 3, depth: 3 }),
      },
    ];

    for (const tc of lockedCases) {
      const blocked = verifySyncBatch({
        verifiedState: createEmptyVerifiedState(),
        cityMeta: makeCityMeta({ level: tc.cityLevel }),
        request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [tc.fac] }) }),
        serverNow,
        newlyAppliedCredits: [],
      });
      expect(blocked.nextVerifiedState.objects).toHaveLength(0);
      expect(blocked.audit.reasons).toContain('FACILITY_LEVEL_LOCKED');

      const allowed = verifySyncBatch({
        verifiedState: createEmptyVerifiedState(),
        cityMeta: makeCityMeta({ level: tc.unlockLevel }),
        request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [tc.fac] }) }),
        serverNow,
        newlyAppliedCredits: [],
      });
      expect(allowed.nextVerifiedState.objects).toHaveLength(1);
      expect(allowed.audit.reasons).not.toContain('FACILITY_LEVEL_LOCKED');
    }

    // 1 级允许水厂/地下水厂/火电厂 1 级
    const lv1Allowed = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 1 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 21,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 1,
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
            }),
            makeFac({
              id: 22,
              kind: 'utility_plant',
              subtype: 'thermalPowerPlant',
              level: 1,
              anchorX: 15,
              anchorY: 10,
              width: 2,
              depth: 2,
            }),
          ],
        }),
      }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(lv1Allowed.nextVerifiedState.objects).toHaveLength(2);
  });

  it('严格校验固定设施的配置占地尺寸，拒绝篡改宽高', () => {
    const serverNow = BASE_TIME + 10_000;
    const tampered: SyncFacilityObject[] = [
      // policeStation 配置 2x2 -> 伪造 3x3
      makeFac({ id: 1, kind: 'public_service', subtype: 'policeStation', width: 3, depth: 3 }),
      // elementarySchool 配置 3x2 -> 伪造 2x3
      makeFac({ id: 2, kind: 'public_service', subtype: 'elementarySchool', width: 2, depth: 3 }),
      // waterPlant L2 配置 3x3 -> 伪造 2x2
      makeFac({
        id: 3,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 2,
        width: 2,
        depth: 2,
      }),
      // city_hall 配置 3x3 -> 伪造 2x2
      makeFac({ id: 4, kind: 'reward_building', subtype: 'city_hall', width: 2, depth: 2 }),
      // park 超 64 上限
      makeFac({ id: 5, kind: 'park', subtype: 'park', width: 65, depth: 1 }),
    ];

    const res = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: tampered }) }),
      serverNow,
      newlyAppliedCredits: [],
    });
    expect(res.nextVerifiedState.objects).toHaveLength(0);
    expect(res.audit.reasons).toContain('FACILITY_REJECTED');
  });

  it('强制奖励建筑唯一性（拆后可再造）与跨气候互斥（FACILITY_CLIMATE_INVALID）', () => {
    const serverNow = BASE_TIME + 10_000;

    // 1. 气候互斥矩阵：cold 允许 ice_world，拒绝 flower_sea_park 与 tropical_garden
    const climateCases: { climate: Climate; allowed: string; blocked: string }[] = [
      { climate: 'cold', allowed: 'ice_world', blocked: 'flower_sea_park' },
      { climate: 'temperate', allowed: 'flower_sea_park', blocked: 'tropical_garden' },
      { climate: 'hot', allowed: 'tropical_garden', blocked: 'ice_world' },
    ];
    for (const tc of climateCases) {
      const res = verifySyncBatch({
        verifiedState: createEmptyVerifiedState(),
        cityMeta: makeCityMeta({ level: 6 }),
        request: makeSyncRequest({
          changes: emptyChanges({
            objectsUpsert: [
              makeFac({
                id: 10,
                kind: 'reward_building',
                subtype: tc.allowed,
                anchorX: 10,
                anchorY: 10,
                width: 4,
                depth: 4,
              }),
              makeFac({
                id: 11,
                kind: 'reward_building',
                subtype: tc.blocked,
                anchorX: 20,
                anchorY: 10,
                width: 4,
                depth: 4,
              }),
            ],
          }),
        }),
        serverNow,
        newlyAppliedCredits: [],
        cityClimate: tc.climate,
      });
      expect(res.nextVerifiedState.objects.map((o) => o.subtype)).toEqual([tc.allowed]);
      expect(res.audit.reasons).toContain('FACILITY_CLIMATE_INVALID');
    }

    // 2. 重复建造被拒，拆除后允许同种奖励建筑重新建造
    const first = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 6 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 20,
              kind: 'reward_building',
              subtype: 'city_hall',
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
            }),
            makeFac({
              id: 21,
              kind: 'reward_building',
              subtype: 'city_hall',
              anchorX: 20,
              anchorY: 10,
              width: 3,
              depth: 3,
            }),
          ],
        }),
      }),
      serverNow,
      newlyAppliedCredits: [],
      cityClimate: 'temperate',
    });
    expect(first.nextVerifiedState.objects.map((o) => o.id)).toEqual([20]);
    expect(first.audit.reasons).toContain('FACILITY_REJECTED');

    const rebuilt = verifySyncBatch({
      verifiedState: first.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: serverNow }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: emptyChanges({
          objectsRemove: [20],
          objectsUpsert: [
            makeFac({
              id: 22,
              kind: 'reward_building',
              subtype: 'city_hall',
              anchorX: 25,
              anchorY: 10,
              width: 3,
              depth: 3,
              startedAt: serverNow + 10_000,
              finishAt: serverNow + 310_000,
            }),
          ],
        }),
      }),
      serverNow: serverNow + 10_000,
      newlyAppliedCredits: [],
      cityClimate: 'temperate',
    });
    expect(rebuilt.nextVerifiedState.objects.map((o) => o.id)).toEqual([22]);
    expect(rebuilt.audit.reasons).not.toContain('FACILITY_REJECTED');
  });

  it('校验水厂、风电、湿地、温泉、雪山、湖畔古镇、海滨度假村与常规设施地形条件（FACILITY_TERRAIN_INVALID）', () => {
    const terrain = createRichTestTerrain();
    const serverNow = BASE_TIME + 10_000;

    // 1. 全部非法落点均被拒并记 FACILITY_TERRAIN_INVALID
    const invalidFacilities: { fac: SyncFacilityObject; climate: Climate }[] = [
      // 水厂在内陆平地（不临水）
      {
        climate: 'temperate',
        fac: makeFac({
          id: 1,
          kind: 'utility_plant',
          subtype: 'waterPlant',
          level: 1,
          anchorX: 10,
          anchorY: 10,
          width: 2,
          depth: 2,
        }),
      },
      // 风电在低平内陆（h=0 且不临海）
      {
        climate: 'temperate',
        fac: makeFac({
          id: 2,
          kind: 'utility_plant',
          subtype: 'windPowerPlant',
          level: 1,
          anchorX: 10,
          anchorY: 10,
          width: 2,
          depth: 2,
        }),
      },
      // 湿地公园仅临海（非河非湖）
      {
        climate: 'temperate',
        fac: makeFac({
          id: 3,
          kind: 'reward_building',
          subtype: 'wetland_park',
          anchorX: 144,
          anchorY: 12,
          width: 6,
          depth: 6,
        }),
      },
      // 温泉度假村在内陆平地（无河/湖/山）
      {
        climate: 'temperate',
        fac: makeFac({
          id: 4,
          kind: 'reward_building',
          subtype: 'hot_spring_resort',
          anchorX: 10,
          anchorY: 10,
          width: 4,
          depth: 4,
        }),
      },
      // 雪山滑雪度假区在平地（不足 6 格山体）
      {
        climate: 'cold',
        fac: makeFac({
          id: 5,
          kind: 'reward_building',
          subtype: 'alpine_ski_resort',
          anchorX: 10,
          anchorY: 10,
          width: 6,
          depth: 6,
        }),
      },
      // 湖畔古镇仅临河（非湖）
      {
        climate: 'temperate',
        fac: makeFac({
          id: 6,
          kind: 'reward_building',
          subtype: 'lakeside_old_town',
          anchorX: 94,
          anchorY: 12,
          width: 6,
          depth: 6,
        }),
      },
      // 海滨度假村仅临小湖（100 格 < 1200）
      {
        climate: 'hot',
        fac: makeFac({
          id: 7,
          kind: 'reward_building',
          subtype: 'seaside_resort',
          anchorX: 114,
          anchorY: 12,
          width: 6,
          depth: 6,
        }),
      },
      // 常规派出所踩河流
      {
        climate: 'temperate',
        fac: makeFac({
          id: 8,
          kind: 'public_service',
          subtype: 'policeStation',
          anchorX: 100,
          anchorY: 15,
          width: 2,
          depth: 2,
        }),
      },
    ];

    for (const tc of invalidFacilities) {
      const res = verifySyncBatch({
        verifiedState: createEmptyVerifiedState(),
        cityMeta: makeCityMeta({ level: 10 }),
        request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [tc.fac] }) }),
        serverNow,
        newlyAppliedCredits: [],
        terrain,
        cityClimate: tc.climate,
      });
      expect(res.nextVerifiedState.objects).toHaveLength(0);
      expect(res.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');
    }

    // 2. 全部合法地形落点均放行
    const validFacilities: { fac: SyncFacilityObject; climate: Climate }[] = [
      // 水厂 4-邻接河流 (x=98..99 紧邻 x=100 河流)
      {
        climate: 'temperate',
        fac: makeFac({
          id: 101,
          kind: 'utility_plant',
          subtype: 'waterPlant',
          level: 1,
          anchorX: 98,
          anchorY: 15,
          width: 2,
          depth: 2,
        }),
      },
      // 风电在丘陵 h=1 (42..43, 12..13)
      {
        climate: 'temperate',
        fac: makeFac({
          id: 102,
          kind: 'utility_plant',
          subtype: 'windPowerPlant',
          level: 1,
          anchorX: 42,
          anchorY: 12,
          width: 2,
          depth: 2,
        }),
      },
      // 风电在 h=0 海边 (x=148..149 紧邻 x=150 海域)
      {
        climate: 'temperate',
        fac: makeFac({
          id: 103,
          kind: 'utility_plant',
          subtype: 'windPowerPlant',
          level: 1,
          anchorX: 148,
          anchorY: 15,
          width: 2,
          depth: 2,
        }),
      },
      // 湿地公园紧邻河流 (x=94..99 紧邻 x=100 河流)
      {
        climate: 'temperate',
        fac: makeFac({
          id: 104,
          kind: 'reward_building',
          subtype: 'wetland_park',
          anchorX: 94,
          anchorY: 12,
          width: 6,
          depth: 6,
        }),
      },
      // 温泉度假村紧邻山体 (x=66..69 紧邻 x=70 山体，且为平地 h=0)
      {
        climate: 'temperate',
        fac: makeFac({
          id: 105,
          kind: 'reward_building',
          subtype: 'hot_spring_resort',
          anchorX: 65,
          anchorY: 14,
          width: 4,
          depth: 4,
        }),
      },
      // 雪山滑雪度假区在山体平台（36 格山体 >= 6）
      {
        climate: 'cold',
        fac: makeFac({
          id: 106,
          kind: 'reward_building',
          subtype: 'alpine_ski_resort',
          anchorX: 72,
          anchorY: 12,
          width: 6,
          depth: 6,
        }),
      },
      // 湖畔古镇紧邻小湖 (x=114..119 紧邻 x=120 湖泊)
      {
        climate: 'temperate',
        fac: makeFac({
          id: 107,
          kind: 'reward_building',
          subtype: 'lakeside_old_town',
          anchorX: 114,
          anchorY: 12,
          width: 6,
          depth: 6,
        }),
      },
      // 海滨度假村紧邻大湖（1280 格 >= 1200，x=174..179 紧邻 x=180 大湖）
      {
        climate: 'hot',
        fac: makeFac({
          id: 108,
          kind: 'reward_building',
          subtype: 'seaside_resort',
          anchorX: 174,
          anchorY: 15,
          width: 6,
          depth: 6,
        }),
      },
    ];

    for (const tc of validFacilities) {
      const res = verifySyncBatch({
        verifiedState: createEmptyVerifiedState(),
        cityMeta: makeCityMeta({ level: 10 }),
        request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [tc.fac] }) }),
        serverNow,
        newlyAppliedCredits: [],
        terrain,
        cityClimate: tc.climate,
      });
      expect(res.nextVerifiedState.objects).toHaveLength(1);
      expect(res.audit.reasons).not.toContain('FACILITY_TERRAIN_INVALID');
    }
  });

  it('中央公园（8×8）严禁压分区、楼宇、道路或其它设施，仅纯空平地允许建造', () => {
    const terrain = createRichTestTerrain();
    const serverNow = BASE_TIME + 10_000;
    const centralPark = makeFac({
      id: 200,
      kind: 'reward_building',
      subtype: 'central_park',
      anchorX: 10,
      anchorY: 50,
      width: 8,
      depth: 8,
    });

    // 1. 压已有分区格 -> 拒绝
    const stateWithZone = createEmptyVerifiedState();
    stateWithZone.zonePatches = [
      { start: tileIndexOf(12, 52), count: 2, zone: 'residential', densityCap: 'low' },
    ];
    const rZone = verifySyncBatch({
      verifiedState: stateWithZone,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [centralPark] }) }),
      serverNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(rZone.nextVerifiedState.objects).toHaveLength(0);
    expect(rZone.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');

    // 2. 压已有楼宇（企图征收）-> 拒绝
    const stateWithBuilding = createEmptyVerifiedState();
    stateWithBuilding.buildings = [makeHouse(1, 14, 54, 10)];
    const rBuilding = verifySyncBatch({
      verifiedState: stateWithBuilding,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [centralPark] }) }),
      serverNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(rBuilding.nextVerifiedState.objects).toHaveLength(0);
    expect(rBuilding.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');

    // 3. 压已有道路 -> 拒绝
    const stateWithRoad = createEmptyVerifiedState();
    stateWithRoad.roads = [
      {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: [tileIndexOf(10, 50), tileIndexOf(11, 50)],
        length: 2,
      },
    ];
    const rRoad = verifySyncBatch({
      verifiedState: stateWithRoad,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [centralPark] }) }),
      serverNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(rRoad.nextVerifiedState.objects).toHaveLength(0);
    expect(rRoad.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');

    // 4. 压其它设施 -> 拒绝
    const stateWithFac = createEmptyVerifiedState();
    stateWithFac.objects = [
      makeFac({
        id: 99,
        kind: 'park',
        subtype: 'park',
        anchorX: 17,
        anchorY: 57,
        width: 2,
        depth: 2,
        status: 'active',
      }),
    ];
    const rFac = verifySyncBatch({
      verifiedState: stateWithFac,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [centralPark] }) }),
      serverNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(rFac.nextVerifiedState.objects.find((o) => o.id === 200)).toBeUndefined();
    expect(rFac.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');

    // 5. 纯空平地 -> 放行
    const rClean = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: [centralPark] }) }),
      serverNow,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(rClean.nextVerifiedState.objects.map((o) => o.id)).toEqual([200]);
    expect(rClean.audit.reasons).not.toContain('FACILITY_TERRAIN_INVALID');
  });

  it('核验水电燃气厂换等级升差价与比例工期、降级 0 元全工期、换种类全价全工期，并防未完工偷报 active', () => {
    const terrain = createRichTestTerrain();
    const gw1Cost = BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[0].buildCost;
    const gw2Cost = BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[1].buildCost;
    const diffCost = gw2Cost - gw1Cost;
    const tier2DurSec = BALANCE_CONFIG_V1.time.constructionSec.utilityTier2;
    const tier1DurSec = BALANCE_CONFIG_V1.time.constructionSec.utilityTier1;
    const propDurSec = mulDivCeil(tier2DurSec, diffCost, gw2Cost);
    const t0 = BASE_TIME + 10_000;

    // 1. 同种升级 L1 (2x2) -> L2 (3x3)：差价与比例工期，未到期偷报 active 回退 L1 2x2 upgrading
    const baseUpgrade = createEmptyVerifiedState();
    baseUpgrade.objects = [
      makeFac({
        id: 300,
        kind: 'utility_plant',
        subtype: 'groundwaterPlant',
        level: 1,
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      }),
    ];
    const resUpPremature = verifySyncBatch({
      verifiedState: baseUpgrade,
      cityMeta: makeCityMeta({ level: 5 }),
      request: makeSyncRequest({
        moneyDelta: -diffCost,
        expenseReported: diffCost,
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 300,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: t0,
              finishAt: t0 + propDurSec * 1_000,
            }),
          ],
          constructionsUpsert: [
            {
              id: 3001,
              objectId: 300,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: diffCost,
              startedAt: t0,
              finishAt: t0 + propDurSec * 1_000,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUpPremature.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(resUpPremature.nextVerifiedState.objects[0]).toMatchObject({
      level: 1,
      width: 2,
      depth: 2,
      status: 'upgrading',
      finishAt: t0 + propDurSec * 1_000,
    });
    expect(resUpPremature.nextVerifiedState.constructions[0]?.finishAt).toBe(
      t0 + propDurSec * 1_000,
    );
    expect(resUpPremature.minExpense).toBeGreaterThanOrEqual(diffCost);

    // 比例工期满后正式生效 L2 (3x3)，且不重复收差价
    const tDone = t0 + propDurSec * 1_000;
    const resUpDone = verifySyncBatch({
      verifiedState: resUpPremature.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 5, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 300,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'active',
              startedAt: t0,
              finishAt: tDone,
            }),
          ],
        }),
      }),
      serverNow: tDone,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resUpDone.nextVerifiedState.objects[0]).toMatchObject({
      level: 2,
      width: 3,
      depth: 3,
      status: 'active',
    });
    expect(resUpDone.nextVerifiedState.constructions).toHaveLength(0);
    expect(resUpDone.minExpense).toBeLessThan(diffCost);

    // 2. 同种降级 L2 (3x3) -> L1 (2x2)：0 元不退差价，工期按 L1 全工期
    const tDown = tDone + 10_000;
    const resDownEarly = verifySyncBatch({
      verifiedState: resUpDone.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 5, lastSyncAt: tDone }),
      request: makeSyncRequest({
        syncSeq: 2,
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 300,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 1,
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
              status: 'active',
              startedAt: tDown,
              finishAt: tDown + tier1DurSec * 1_000,
            }),
          ],
        }),
      }),
      serverNow: tDown,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resDownEarly.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(resDownEarly.nextVerifiedState.objects[0]).toMatchObject({
      level: 2,
      width: 3,
      depth: 3,
      status: 'upgrading',
      finishAt: tDown + tier1DurSec * 1_000,
    });
    // 0 元建造成本（仅有极少窗口维护费）
    expect(resDownEarly.minExpense).toBeLessThan(10_000);

    // 3. 换种类（火电 L1 -> 丘陵风电 L1）：全价与全工期
    const wind1Cost = BALANCE_CONFIG_V1.money.utilities.windPowerPlant[0].buildCost;
    const baseReplace = createEmptyVerifiedState();
    baseReplace.objects = [
      makeFac({
        id: 310,
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 1,
        anchorX: 42,
        anchorY: 12,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      }),
    ];
    const resReplace = verifySyncBatch({
      verifiedState: baseReplace,
      cityMeta: makeCityMeta({ level: 5 }),
      request: makeSyncRequest({
        moneyDelta: 0,
        expenseReported: 0,
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 310,
              kind: 'utility_plant',
              subtype: 'windPowerPlant',
              level: 1,
              anchorX: 42,
              anchorY: 12,
              width: 2,
              depth: 2,
              status: 'active',
              startedAt: t0,
              finishAt: t0 + tier1DurSec * 1_000,
            }),
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resReplace.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(resReplace.nextVerifiedState.objects[0]).toMatchObject({
      subtype: 'thermalPowerPlant',
      status: 'upgrading',
    });
    expect(resReplace.minExpense).toBeGreaterThanOrEqual(wind1Cost);
    expect(resReplace.adjustDelta).toBeLessThanOrEqual(-wind1Cost);
  });

  it('双项公共服务维护费下限：连路圆覆盖、去重、中学前置、预算倍率与连路市政服务中心 -20% 与客户端逐分一致', () => {
    const roadTiles = [
      tileIndexOf(10, 12),
      tileIndexOf(11, 12),
      tileIndexOf(12, 12),
      tileIndexOf(13, 12),
      tileIndexOf(14, 12),
      tileIndexOf(15, 12),
      tileIndexOf(16, 12),
      tileIndexOf(17, 12),
      tileIndexOf(18, 12),
      tileIndexOf(19, 12),
      tileIndexOf(20, 12),
      tileIndexOf(21, 12),
      tileIndexOf(22, 12),
      tileIndexOf(23, 12),
      tileIndexOf(24, 12),
    ];
    const road: SyncRoadSegment = {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: roadTiles,
      length: roadTiles.length,
    };

    // 两座贴路派出所（均覆盖住宅 101，去重仅计 1 次人口）+ 一座未连路消防站（覆盖人口 0，仅计固定费）
    // + 贴路小学（覆盖住宅 101，不覆盖远处的 102）+ 贴路中学（覆盖 101 与 102，但 102 无小学覆盖 -> 不计 102）
    const police1 = makeFac({
      id: 10,
      kind: 'public_service',
      subtype: 'policeStation',
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'active',
    });
    const police2 = makeFac({
      id: 11,
      kind: 'public_service',
      subtype: 'policeStation',
      anchorX: 13,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'active',
    });
    const disconnectedFire = makeFac({
      id: 12,
      kind: 'public_service',
      subtype: 'fireStation',
      anchorX: 10,
      anchorY: 5, // 不贴 y=12 的道路
      width: 2,
      depth: 2,
      status: 'active',
    });
    const elementary = makeFac({
      id: 13,
      kind: 'public_service',
      subtype: 'elementarySchool',
      anchorX: 16,
      anchorY: 10,
      width: 3,
      depth: 2,
      status: 'active',
    });
    const middle = makeFac({
      id: 14,
      kind: 'public_service',
      subtype: 'middleSchool',
      anchorX: 20,
      anchorY: 9,
      width: 3,
      depth: 3,
      status: 'active',
    });

    // 住宅 101（100 人）在 (15, 13)：被 police1/police2/elementary/middle 全覆盖
    // 住宅 102（80 人）在 (48, 13)：dx 距 elementary(中心 17.5) = 31.5 > 26 不被小学覆盖；距 middle(中心 21.5) = 27.5 <= 34，但无小学不计中学人口
    const h1 = makeHouse(101, 15, 13, 100);
    const h2 = makeHouse(102, 48, 13, 80);

    const budget: BudgetByService = {
      police: 'high', // 130%
      fire: 'low', // 70%
      hospital: 'normal',
      school: 'high', // 130%
    };
    const zeroZones = {
      residential: 0,
      commercial: 0,
      industrial: 0,
      agricultural: 0,
      waste: 0,
      park: 0,
    };

    const objects = [police1, police2, disconnectedFire, elementary, middle];
    const totals = computeVerifiedTotals(
      {
        buildings: [h1, h2],
        roads: [road],
        rails: [],
        objects,
        zoneTileCounts: zeroZones,
        budgetByService: budget,
      },
      BALANCE_CONFIG_V1,
    );

    // 解析手算校验
    const pubCfg = BALANCE_CONFIG_V1.money.publicServices;
    const mult = BALANCE_CONFIG_V1.money.budgetMaintMultipliersBps;
    const roadDaily =
      road.length * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance;
    const policeDaily = mulDivFloor(
      2 * pubCfg.policeStation.fixedDailyMaintenance +
        100 * pubCfg.policeStation.perCoveredPopDailyMaintenance,
      mult.high,
      BPS_SCALE,
    );
    const fireDaily = mulDivFloor(pubCfg.fireStation.fixedDailyMaintenance, mult.low, BPS_SCALE);
    const elemDaily = mulDivFloor(
      pubCfg.elementarySchool.fixedDailyMaintenance +
        100 * pubCfg.elementarySchool.perCoveredPopDailyMaintenance,
      mult.high,
      BPS_SCALE,
    );
    const midDaily = mulDivFloor(
      pubCfg.middleSchool.fixedDailyMaintenance +
        100 * pubCfg.middleSchool.perCoveredPopDailyMaintenance,
      mult.high,
      BPS_SCALE,
    );
    const expectedHourly = floorDiv(
      roadDaily + policeDaily + fireDaily + elemDaily + midDaily,
      BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay,
    );
    expect(totals.hourlyMaintenanceFloor).toBe(expectedHourly);

    // 与客户端 SimState 侧 computeCityMaintenanceBreakdown 逐分一致
    const simState = createCitySimState({ level: 10 });
    Object.assign(simState.budgetByService, budget);
    addRoadSegment(simState, { ...road, status: 'active' });
    upsertBuilding(simState, h1);
    upsertBuilding(simState, h2);
    for (const obj of objects) upsertFacility(simState, obj);
    expect(totals.hourlyMaintenanceFloor).toBe(
      computeCityMaintenanceBreakdown(simState, BALANCE_CONFIG_V1).totalHourlyMaintenance,
    );

    // 未连路市政服务中心不打折；连路后常规维护费打 8 折，市政服务中心自身维护费不打折
    const disconnectedCivic = makeFac({
      id: 20,
      kind: 'reward_building',
      subtype: 'civic_service_center',
      anchorX: 50,
      anchorY: 50,
      width: 4,
      depth: 4,
      status: 'active',
    });
    const civicMaint =
      BALANCE_CONFIG_V1.map.rewardBuildings.find((r) => r.id === 'civic_service_center')
        ?.dailyMaintenance ?? 0;
    const totalsDisconnectedCivic = computeVerifiedTotals(
      {
        buildings: [h1, h2],
        roads: [road],
        rails: [],
        objects: [...objects, disconnectedCivic],
        zoneTileCounts: zeroZones,
        budgetByService: budget,
      },
      BALANCE_CONFIG_V1,
    );
    const regularDaily = roadDaily + policeDaily + fireDaily + elemDaily + midDaily;
    expect(totalsDisconnectedCivic.hourlyMaintenanceFloor).toBe(
      floorDiv(regularDaily + civicMaint, BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay),
    );

    const connectedCivic: SyncFacilityObject = { ...disconnectedCivic, anchorX: 10, anchorY: 13 };
    const totalsConnectedCivic = computeVerifiedTotals(
      {
        buildings: [h1, h2],
        roads: [road],
        rails: [],
        objects: [...objects, connectedCivic],
        zoneTileCounts: zeroZones,
        budgetByService: budget,
      },
      BALANCE_CONFIG_V1,
    );
    const expectedDiscountedHourly = floorDiv(
      mulDivFloor(regularDaily, 8_000, BPS_SCALE) + civicMaint,
      BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay,
    );
    expect(totalsConnectedCivic.hourlyMaintenanceFloor).toBe(expectedDiscountedHourly);

    upsertFacility(simState, connectedCivic);
    expect(totalsConnectedCivic.hourlyMaintenanceFloor).toBe(
      computeCityMaintenanceBreakdown(simState, BALANCE_CONFIG_V1).totalHourlyMaintenance,
    );
  });

  it('verifyBaselineRebuild 同样执行气候与地形核验并拒绝非法设施', () => {
    const terrain = createRichTestTerrain();
    const expectedHash = 'a'.repeat(64);
    const res = verifyBaselineRebuild({
      rebuild: {
        saveHash: expectedHash,
        creditsApplied: 1,
        fullChanges: emptyChanges({
          objectsUpsert: [
            // 非法内陆水厂 -> 拒绝
            makeFac({
              id: 1,
              kind: 'utility_plant',
              subtype: 'waterPlant',
              level: 1,
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
              status: 'active',
              startedAt: BASE_TIME - 10 * MINUTE_MS,
              finishAt: BASE_TIME - 5 * MINUTE_MS,
            }),
            // 错气候冰雪大世界（温和气候）-> 拒绝
            makeFac({
              id: 2,
              kind: 'reward_building',
              subtype: 'ice_world',
              anchorX: 20,
              anchorY: 10,
              width: 4,
              depth: 4,
              status: 'active',
              startedAt: BASE_TIME - 10 * MINUTE_MS,
              finishAt: BASE_TIME - 5 * MINUTE_MS,
            }),
            // 合法花海公园（温和气候 + 平地）-> 保留
            makeFac({
              id: 3,
              kind: 'reward_building',
              subtype: 'flower_sea_park',
              anchorX: 20,
              anchorY: 20,
              width: 4,
              depth: 4,
              status: 'active',
              startedAt: BASE_TIME - 10 * MINUTE_MS,
              finishAt: BASE_TIME - 5 * MINUTE_MS,
            }),
          ],
        }),
      },
      expectedSaveHash: expectedHash,
      saveMoney: 50_000_000,
      cityMeta: {
        level: 6,
        budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      },
      unappliedCredits: [],
      nextSyncSeq: 2,
      serverNow: BASE_TIME,
      terrain,
      cityClimate: 'temperate',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.verifiedState.objects.map((o) => o.id)).toEqual([3]);
      expect(res.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');
      expect(res.audit.reasons).toContain('FACILITY_CLIMATE_INVALID');
    }
  });

  it('客户端 commitPlaceFacility 换厂（含扩容清森林）→ 服务端两批同步闭环：开工零截断、完工零重复扣费、10s 撤销与 D8 取消全额/比例退款不被没收', () => {
    const terrain = createRichTestTerrain();
    paintForestExpansion(terrain);
    const clientState = createCitySimState({ level: 6, money: 50_000_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const tBuild = BASE_TIME - 600_000;
    const initPlant = makeFac({
      id: 400,
      kind: 'utility_plant',
      subtype: 'groundwaterPlant',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: tBuild,
      finishAt: tBuild + 30_000,
    });
    upsertFacility(clientState, initPlant);

    const serverState0 = createEmptyVerifiedState();
    serverState0.objects = [{ ...initPlant }];

    // Batch 1：客户端真实调用 commitPlaceFacility 升级 L1 (2x2) -> L2 (3x3)，扩容清 5 格森林
    const tStart = BASE_TIME + 10_000;
    const upCommit = commitPlaceFacility(
      clientState,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'groundwaterPlant',
        level: 2,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      tStart,
    );
    expect(upCommit.ok).toBe(true);
    if (!upCommit.ok) return;
    expect(upCommit.preview.clearedForestTiles).toHaveLength(5);
    // 客户端本地保持旧厂规格，发往服务端的 syncDelta.objectsUpsert 携带目标 L2 3x3 规格
    expect(clientState.facilities.get(400)).toMatchObject({
      level: 1,
      width: 2,
      depth: 2,
      status: 'upgrading',
    });
    expect(upCommit.syncDelta.objectsUpsert[0]).toMatchObject({
      id: 400,
      level: 2,
      width: 3,
      depth: 3,
      status: 'upgrading',
    });

    const batch1 = verifySyncBatch({
      verifiedState: serverState0,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: BASE_TIME }),
      request: makeSyncRequest({
        syncSeq: 0,
        moneyDelta: upCommit.syncDelta.moneyDelta,
        expenseReported: upCommit.syncDelta.expenseReported,
        changes: emptyChanges({
          objectsUpsert: upCommit.syncDelta.objectsUpsert,
          constructionsUpsert: upCommit.syncDelta.constructionsUpsert,
          clearedForestTiles: upCommit.syncDelta.clearedForestTiles,
        }),
      }),
      serverNow: tStart,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(batch1.audit.clipped).toBe(false);
    expect(batch1.adjustDelta).toBe(0);
    expect(batch1.nextVerifiedState.objects[0]).toMatchObject({
      id: 400,
      level: 1,
      width: 2,
      depth: 2,
      status: 'upgrading',
    });
    expect(batch1.nextVerifiedState.constructions[0]).toMatchObject({
      id: upCommit.constructionId,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      paid: upCommit.preview.totalCost,
    });

    // 分支 A（Batch 2 正常完工）：调度器完工后发目标 L2 active -> 零重复扣费、零截断
    const finishAt = tStart + upCommit.preview.totalDurationSec * 1_000;
    const finishClient = cloneClientForBranch(clientState, 400, true);
    scheduler.tick(finishClient, finishAt);
    const doneFac = finishClient.facilities.get(400);
    expect(doneFac).toMatchObject({ level: 2, width: 3, depth: 3, status: 'active' });
    if (!doneFac) return;

    const windowMaint = floorDiv(
      batch1.nextVerifiedState.totals.hourlyMaintenanceFloor *
        floorDiv(finishAt - tStart, BALANCE_CONFIG_V1.time.calendar.secPerGameHour),
      1_000,
    );
    const batch2Finish = verifySyncBatch({
      verifiedState: batch1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: tStart }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: -windowMaint,
        expenseReported: windowMaint,
        changes: emptyChanges({ objectsUpsert: [doneFac] }),
      }),
      serverNow: finishAt,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(batch2Finish.audit.clipped).toBe(false);
    expect(batch2Finish.adjustDelta).toBe(0);
    expect(batch2Finish.minExpense).toBe(windowMaint);
    expect(batch2Finish.nextVerifiedState.objects[0]).toMatchObject({
      level: 2,
      width: 3,
      depth: 3,
      status: 'active',
    });
    expect(batch2Finish.nextVerifiedState.constructions).toHaveLength(0);

    // 分支 B（Batch 2 10s 内全额撤销）：退全款（含扩容清森林费）不被没收
    const undoAt = tStart + 5_000;
    const undoClient = cloneClientForBranch(clientState, 400, false);
    const undoRes = undoFacilityAction(undoClient, upCommit.undoRecord, undoAt);
    expect(undoRes.ok).toBe(true);
    if (!undoRes.ok) return;
    const undoMaint = floorDiv(
      batch1.nextVerifiedState.totals.hourlyMaintenanceFloor *
        floorDiv(undoAt - tStart, BALANCE_CONFIG_V1.time.calendar.secPerGameHour),
      1_000,
    );
    const batch2Undo = verifySyncBatch({
      verifiedState: batch1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: tStart }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: undoRes.syncDelta.moneyDelta - undoMaint,
        expenseReported: 0,
        changes: emptyChanges({
          objectsUpsert: undoRes.syncDelta.objectsUpsert,
          constructionsCancel: {
            cancelledIds: undoRes.syncDelta.cancelledConstructionIds,
            clientCancelledBorderConstructionIds: [],
          },
        }),
      }),
      serverNow: undoAt,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(batch2Undo.adjustDelta).toBe(0);
    expect(batch2Undo.nextVerifiedState.objects[0]).toMatchObject({
      level: 1,
      width: 2,
      depth: 2,
      status: 'active',
    });

    // 分支 C（Batch 2 过 10s 中途取消 D8）：按剩余工期比例退款不被没收
    const cancelAt = tStart + 60_000;
    const cancelRes = cancelFacilityConstruction(clientState, upCommit.constructionId, cancelAt);
    expect(cancelRes.ok).toBe(true);
    if (!cancelRes.ok) return;
    expect(cancelRes.fullRefund).toBe(false);
    expect(cancelRes.refunded).toBeGreaterThan(0);
    const cancelMaint = floorDiv(
      batch1.nextVerifiedState.totals.hourlyMaintenanceFloor *
        floorDiv(cancelAt - tStart, BALANCE_CONFIG_V1.time.calendar.secPerGameHour),
      1_000,
    );
    const batch2Cancel = verifySyncBatch({
      verifiedState: batch1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: tStart }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: cancelRes.syncDelta.moneyDelta - cancelMaint,
        expenseReported: 0,
        changes: emptyChanges({
          objectsUpsert: cancelRes.syncDelta.objectsUpsert,
          constructionsCancel: {
            cancelledIds: cancelRes.syncDelta.cancelledConstructionIds,
            clientCancelledBorderConstructionIds: [],
          },
        }),
      }),
      serverNow: cancelAt,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'temperate',
    });
    expect(batch2Cancel.adjustDelta).toBe(0);
    expect(batch2Cancel.nextVerifiedState.objects[0]).toMatchObject({
      level: 1,
      width: 2,
      depth: 2,
      status: 'active',
    });

    // 分支 D：在建升级存档经 verifyBaselineRebuild 重建后，工单 paid 与 upgrading 状态均完整保留不被夹 0
    const rebuildClient = createCitySimState({ level: 6, money: 50_000_000 });
    upsertFacility(rebuildClient, initPlant);
    const upForSave = commitPlaceFacility(
      rebuildClient,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'groundwaterPlant',
        level: 2,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      tStart,
    );
    expect(upForSave.ok).toBe(true);
    if (!upForSave.ok) return;
    const encoded = encodeCitySave(exportCitySave(rebuildClient));
    const decoded = decodeCitySave(encoded.bytes);
    const rebuilt = verifyBaselineRebuild({
      rebuild: {
        saveHash: encoded.saveHash,
        creditsApplied: 0,
        fullChanges: buildBaselineChangesFromSave(decoded),
      },
      expectedSaveHash: encoded.saveHash,
      saveMoney: decoded.header.money,
      cityMeta: {
        level: 6,
        budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      },
      unappliedCredits: [],
      nextSyncSeq: 1,
      serverNow: tStart + 5_000,
      terrain,
      cityClimate: 'temperate',
    });
    expect(rebuilt.ok).toBe(true);
    if (!rebuilt.ok) return;
    expect(rebuilt.verifiedState.objects[0]).toMatchObject({
      id: 400,
      level: 1,
      status: 'upgrading',
    });
    expect(rebuilt.verifiedState.constructions[0]?.paid).toBe(upForSave.preview.totalCost);
    expect(rebuilt.audit.reasons).not.toContain('CONSTRUCTION_PAID_CLAMPED');
  });

  it('防作弊：拦截 0 元翻 upgrading + 伪造 fromLevel:3 取消越级、拦截虚报 toLevel:3 拉长工期、拦截设施 0 元瞬移与异地降级', () => {
    const terrain = createRichTestTerrain();
    const t0 = BASE_TIME + 10_000;
    const baseState = createEmptyVerifiedState();
    baseState.objects = [
      makeFac({
        id: 500,
        kind: 'utility_plant',
        subtype: 'groundwaterPlant',
        level: 1,
        anchorX: 10,
        anchorY: 10,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      }),
      makeFac({
        id: 501,
        kind: 'public_service',
        subtype: 'policeStation',
        level: 1,
        anchorX: 30,
        anchorY: 10,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: BASE_TIME - 600_000,
        finishAt: BASE_TIME - 500_000,
      }),
    ];

    const plantObj = baseState.objects[0];
    const policeObj = baseState.objects[1];
    if (!plantObj || !policeObj) throw new Error('missing base facility');

    // 1. 企图 0 元将 active 水厂翻成 upgrading + 塞入伪造 fromLevel: 3 工单；同时企图把派出所瞬移到 (100, 100) 逃避人口维护费
    const resExploit1 = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [
            { ...plantObj, status: 'upgrading', startedAt: t0, finishAt: t0 + 300_000 },
            { ...policeObj, anchorX: 100, anchorY: 100 },
          ],
          constructionsUpsert: [
            {
              id: 5001,
              objectId: 500,
              kind: 'upgrade',
              fromLevel: 3,
              toLevel: 3,
              paid: 0,
              startedAt: t0,
              finishAt: t0 + 1_200_000,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resExploit1.nextVerifiedState.objects.find((o) => o.id === 500)).toMatchObject({
      level: 1,
      status: 'active',
    });
    expect(resExploit1.nextVerifiedState.objects.find((o) => o.id === 501)).toMatchObject({
      anchorX: 30,
      anchorY: 10,
    });
    expect(resExploit1.nextVerifiedState.constructions).toHaveLength(0);
    expect(resExploit1.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(resExploit1.audit.reasons).toContain('FACILITY_REJECTED');

    // 2. 合法 L1->L2 升级但工单伪造 fromLevel: 3, toLevel: 3, finishAt: +1200s -> 服务端强制绑定 fromLevel=1, toLevel=2 并按 L2 夹紧工期
    const gw1Cost = BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[0].buildCost;
    const gw2Cost = BALANCE_CONFIG_V1.money.utilities.groundwaterPlant[1].buildCost;
    const diffCost = gw2Cost - gw1Cost;
    const tier2Ms = BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * 1_000;
    const resSpoofUpgrade = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        moneyDelta: -diffCost,
        expenseReported: diffCost,
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 500,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 2,
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: t0,
              finishAt: t0 + tier2Ms,
            }),
          ],
          constructionsUpsert: [
            {
              id: 5002,
              objectId: 500,
              kind: 'upgrade',
              fromLevel: 3,
              toLevel: 3,
              paid: diffCost,
              startedAt: t0,
              finishAt: t0 + 1_200_000,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resSpoofUpgrade.audit.reasons).toContain('FINISH_AT_CLAMPED');
    expect(resSpoofUpgrade.nextVerifiedState.constructions[0]).toMatchObject({
      fromLevel: 1,
      toLevel: 2,
      finishAt: t0 + tier2Ms,
    });

    // 3. 公用事业厂异地升级/降级（新旧占地无重叠）直接拒绝
    const resTeleportPlant = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 500,
              kind: 'utility_plant',
              subtype: 'groundwaterPlant',
              level: 2,
              anchorX: 60,
              anchorY: 60,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: t0,
              finishAt: t0 + tier2Ms,
            }),
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resTeleportPlant.audit.reasons).toContain('FACILITY_REJECTED');
    expect(resTeleportPlant.nextVerifiedState.objects.find((o) => o.id === 500)).toMatchObject({
      anchorX: 10,
      anchorY: 10,
      level: 1,
      status: 'active',
    });
  });

  it('工期上限两面修复：森林上建医院不误报 FINISH_AT_CLAMPED、无征收警局不得拉长到 120s、正常拆除不触发 FINISH_AT_CLAMPED', () => {
    const terrain = createRichTestTerrain();
    // 在 (15..17, 15..17) 铺 9 格森林
    for (let y = 15; y <= 17; y++) {
      for (let x = 15; x <= 17; x++) {
        terrain.surface[tileIndexOf(x, y, 256)] = encodeTerrainSurfaceByte(
          TERRAIN_SURFACE.LAND,
          true,
          0,
        );
      }
    }
    const t0 = BASE_TIME + 10_000;
    const hospitalCost = BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost;
    const forestCost = 9 * BALANCE_CONFIG_V1.money.clearForestPerTile;
    const hospDurMs =
      (BALANCE_CONFIG_V1.time.constructionSec.hospital +
        9 * BALANCE_CONFIG_V1.time.constructionSec.clearForestPerTile) *
      1_000;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const policeDurMs = BALANCE_CONFIG_V1.time.constructionSec.policeStation * 1_000;

    // 1. 森林上建医院（180s + 27s = 207s）：零 FINISH_AT_CLAMPED
    const resForestHosp = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({
        moneyDelta: -(hospitalCost + forestCost),
        expenseReported: hospitalCost + forestCost,
        changes: emptyChanges({
          clearedForestTiles: 9,
          objectsUpsert: [
            makeFac({
              id: 600,
              kind: 'public_service',
              subtype: 'hospital',
              anchorX: 15,
              anchorY: 15,
              width: 3,
              depth: 3,
              status: 'constructing',
              startedAt: t0,
              finishAt: t0 + hospDurMs,
            }),
          ],
          constructionsUpsert: [
            {
              id: 6001,
              objectId: 600,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: hospitalCost + forestCost,
              startedAt: t0,
              finishAt: t0 + hospDurMs,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resForestHosp.audit.reasons).not.toContain('FINISH_AT_CLAMPED');
    expect(resForestHosp.nextVerifiedState.constructions[0]?.finishAt).toBe(t0 + hospDurMs);

    // 2. 无征收警局企图把 finishAt 拉长到 120s -> 夹紧回 30s
    const resNoVacatePolice = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 2 }),
      request: makeSyncRequest({
        moneyDelta: -policeCost,
        expenseReported: policeCost,
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 601,
              kind: 'public_service',
              subtype: 'policeStation',
              anchorX: 20,
              anchorY: 20,
              width: 2,
              depth: 2,
              status: 'constructing',
              startedAt: t0,
              finishAt: t0 + 120_000,
            }),
          ],
          constructionsUpsert: [
            {
              id: 6002,
              objectId: 601,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: policeCost,
              startedAt: t0,
              finishAt: t0 + 120_000,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resNoVacatePolice.audit.reasons).toContain('FINISH_AT_CLAMPED');
    expect(resNoVacatePolice.nextVerifiedState.constructions[0]?.finishAt).toBe(t0 + policeDurMs);

    // 3. 客户端真实 commitFacilityDemolish 与 applyZoneOrBuildingDemolish 同步到服务端：零 FINISH_AT_CLAMPED
    const sim = createCitySimState({ level: 4, money: 50_000_000 });
    addRoadSegment(sim, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(10, 12, 256), tileIndexOf(11, 12, 256), tileIndexOf(12, 12, 256)],
    });
    const activePolice = makeFac({
      id: 610,
      kind: 'public_service',
      subtype: 'policeStation',
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: BASE_TIME - 600_000,
      finishAt: BASE_TIME - 500_000,
    });
    upsertFacility(sim, activePolice);
    applyZoneBrush(
      sim,
      terrain,
      { zone: 'residential', rect: { x0: 10, y0: 13, x1: 11, y1: 14 } },
      t0,
    );
    const activeHouse = makeHouse(611, 10, 13, 20);
    upsertBuilding(sim, activeHouse);

    const demoFac = commitFacilityDemolish(sim, 610, t0);
    const demoBld = applyZoneOrBuildingDemolish(sim, { buildingId: 611 }, t0);
    expect(demoFac.ok && demoBld.ok).toBe(true);
    if (!demoFac.ok || !demoBld.ok) return;

    const demoBase = createEmptyVerifiedState();
    demoBase.zonePatches = sim.zonePatches.map((p) => ({ ...p }));
    demoBase.objects = [activePolice];
    demoBase.buildings = [activeHouse];
    const resDemo = verifySyncBatch({
      verifiedState: demoBase,
      cityMeta: makeCityMeta({ level: 4 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: demoFac.syncDelta.objectsUpsert,
          buildingsUpsert: demoBld.syncDelta.buildingsUpsert,
          constructionsUpsert: [
            ...demoFac.syncDelta.constructionsUpsert,
            ...demoBld.syncDelta.constructionsUpsert,
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(resDemo.audit.reasons).not.toContain('FINISH_AT_CLAMPED');
  });

  it('防 CPU DoS：大湖 BFS 批次缓存、公园/垃圾单批格数上限与重叠拒收、2500 住宅 × 100 公共服务二维扫线精确一致', () => {
    const terrain = createRichTestTerrain();
    const t0 = BASE_TIME + 10_000;

    // 1. 200 次重复上报紧邻小湖（6x6=36 < 48 格）的海滨度假村（6×6）-> 湖分量缓存确保毫秒级拒绝
    const resorts: SyncFacilityObject[] = [];
    for (let i = 0; i < 200; i++) {
      resorts.push(
        makeFac({
          id: 7000 + i,
          kind: 'reward_building',
          subtype: 'seaside_resort',
          anchorX: 114,
          anchorY: 12,
          width: 6,
          depth: 6,
          status: 'constructing',
          startedAt: t0,
          finishAt: t0 + 180_000,
        }),
      );
    }
    const resLakeDos = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: resorts }) }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
      cityClimate: 'hot',
    });
    expect(resLakeDos.nextVerifiedState.objects).toHaveLength(0);
    expect(resLakeDos.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');

    // 2. 6 个不重叠 64×64 公园（共 24,576 格 > 16,384 上限）+ 1 个重叠公园 -> 最多接纳 4 个（16,384 格）
    const flatTerrain: SimTerrainView = {
      size: 256,
      heights: new Uint8Array(257 * 257).fill(1),
      surface: new Uint8Array(256 * 256).fill(TERRAIN_SURFACE.LAND),
    };
    const bigParks: SyncFacilityObject[] = [];
    for (let i = 0; i < 6; i++) {
      const gx = (i % 4) * 64;
      const gy = Math.floor(i / 4) * 64;
      bigParks.push(
        makeFac({
          id: 8000 + i,
          kind: 'park',
          subtype: 'park',
          anchorX: gx,
          anchorY: gy,
          width: 64,
          depth: 64,
          status: 'constructing',
          startedAt: t0,
          finishAt: t0 + 10_000,
        }),
      );
    }
    const resBrushCap = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeCityMeta({ level: 10 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: bigParks }) }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain: flatTerrain,
    });
    expect(resBrushCap.nextVerifiedState.objects).toHaveLength(
      MAX_INCOMING_FACILITY_BRUSH_TILES / (64 * 64),
    );
    expect(resBrushCap.audit.reasons).toContain('FACILITY_REJECTED');

    // 3. 2,500 栋混合尺寸住宅 × 100 座连路公共服务（触发二维扫线路径）：与暴力精确圆逐分一致
    const roadTiles: number[] = [];
    for (let x = 0; x < 256; x++) roadTiles.push(tileIndexOf(x, 128, 256));
    const road: SyncRoadSegment = {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: roadTiles,
      length: roadTiles.length,
    };
    const services: SyncFacilityObject[] = [];
    const subtypes = [
      { subtype: 'policeStation', w: 2, d: 2 },
      { subtype: 'fireStation', w: 2, d: 2 },
      { subtype: 'hospital', w: 3, d: 3 },
      { subtype: 'elementarySchool', w: 3, d: 2 },
      { subtype: 'middleSchool', w: 3, d: 3 },
    ] as const;
    for (let i = 0; i < 100; i++) {
      const spec = subtypes[i % subtypes.length];
      if (!spec) continue;
      const x = (i * 5) % 248;
      const y = i % 2 === 0 ? 128 - spec.d : 129;
      services.push(
        makeFac({
          id: 9000 + i,
          kind: 'public_service',
          subtype: spec.subtype,
          anchorX: x,
          anchorY: y,
          width: spec.w,
          depth: spec.d,
          status: 'active',
        }),
      );
    }
    const houses: SyncBuilding[] = [];
    for (let i = 0; i < 2_500; i++) {
      const col = i % 50;
      const row = Math.floor(i / 50);
      const w = (i % 3) + 1;
      const d = ((i >> 1) % 3) + 1;
      houses.push({
        ...makeHouse(10_000 + i, col * 5, row * 5, 10 + (i % 7)),
        width: w,
        depth: d,
      });
    }
    const budget: BudgetByService = {
      police: 'high',
      fire: 'low',
      hospital: 'normal',
      school: 'high',
    };
    const zeroZones = {
      residential: 0,
      commercial: 0,
      industrial: 0,
      agricultural: 0,
      waste: 0,
      park: 0,
    };
    const sweepTotals = computeVerifiedTotals(
      {
        buildings: houses,
        roads: [road],
        rails: [],
        objects: services,
        zoneTileCounts: zeroZones,
        budgetByService: budget,
      },
      BALANCE_CONFIG_V1,
    );

    // 暴力逐楼精确圆参考校验
    const covPop = computeReferenceServiceCoveredPop(houses, services);
    const pubCfg = BALANCE_CONFIG_V1.money.publicServices;
    const mult = BALANCE_CONFIG_V1.money.budgetMaintMultipliersBps;
    const expectedDaily =
      road.length * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance +
      mulDivFloor(
        20 * pubCfg.policeStation.fixedDailyMaintenance +
          covPop.policeStation * pubCfg.policeStation.perCoveredPopDailyMaintenance,
        mult.high,
        BPS_SCALE,
      ) +
      mulDivFloor(
        20 * pubCfg.fireStation.fixedDailyMaintenance +
          covPop.fireStation * pubCfg.fireStation.perCoveredPopDailyMaintenance,
        mult.low,
        BPS_SCALE,
      ) +
      mulDivFloor(
        20 * pubCfg.hospital.fixedDailyMaintenance +
          covPop.hospital * pubCfg.hospital.perCoveredPopDailyMaintenance,
        mult.normal,
        BPS_SCALE,
      ) +
      mulDivFloor(
        20 * pubCfg.elementarySchool.fixedDailyMaintenance +
          covPop.elementarySchool * pubCfg.elementarySchool.perCoveredPopDailyMaintenance,
        mult.high,
        BPS_SCALE,
      ) +
      mulDivFloor(
        20 * pubCfg.middleSchool.fixedDailyMaintenance +
          covPop.middleSchool * pubCfg.middleSchool.perCoveredPopDailyMaintenance,
        mult.high,
        BPS_SCALE,
      );
    expect(sweepTotals.hourlyMaintenanceFloor).toBe(
      floorDiv(expectedDaily, BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay),
    );
  });

  it('换种类/降级/偏移锚点升级 10 秒窗内提前完工完整回滚 + 升级取消清林回滚 + 无回滚记录拒放行', () => {
    const terrain = createRichTestTerrain();
    const forestTile1 = tileIndexOf(22, 20, 256);
    const forestTile2 = tileIndexOf(22, 21, 256);
    terrain.surface[forestTile1] = TERRAIN_SURFACE.FOREST;
    terrain.surface[forestTile2] = TERRAIN_SURFACE.FOREST;

    const t0 = 1_700_000_000_000;
    const baseState = createEmptyVerifiedState();
    const origPlant = makeFac({
      id: 700,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 19,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    baseState.objects = [origPlant];

    // 1. Batch 1：换种类为太阳能电站 Lv2（4×4，锚点偏移至 (20, 20)，新踩 2 格森林）
    const solarLv2Cost = BALANCE_CONFIG_V1.money.utilities.solarPowerPlant[1].buildCost;
    const forestCost = 2 * BALANCE_CONFIG_V1.money.clearForestPerTile;
    const totalPaid = solarLv2Cost + forestCost;
    const tier2Ms = BALANCE_CONFIG_V1.time.constructionSec.utilityTier2 * 1_000;
    const forestMs = 2 * BALANCE_CONFIG_V1.time.constructionSec.clearForestPerTile * 1_000;
    const targetSolar = makeFac({
      id: 700,
      kind: 'utility_plant',
      subtype: 'solarPowerPlant',
      level: 2,
      anchorX: 20,
      anchorY: 20,
      width: 4,
      depth: 4,
      status: 'upgrading',
      startedAt: t0,
      finishAt: t0 + tier2Ms + forestMs,
    });

    const b1 = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: -totalPaid,
        expenseReported: totalPaid,
        changes: emptyChanges({
          objectsUpsert: [targetSolar],
          constructionsUpsert: [
            {
              id: 7001,
              objectId: 700,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: totalPaid,
              startedAt: t0,
              finishAt: t0 + tier2Ms + forestMs,
              undoUntil: t0 + 10_000,
            },
          ],
          clearedForestTiles: 2,
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(b1.audit.clipped).toBe(false);
    expect(b1.nextVerifiedState.facilityUpgradeRollbacks).toEqual([
      {
        constructionId: 7001,
        facilityId: 700,
        fromSubtype: 'thermalPowerPlant',
        fromLevel: 1,
        fromAnchorX: 19,
        fromAnchorY: 20,
        fromWidth: 2,
        fromDepth: 2,
        clearedForestTiles: [forestTile1, forestTile2],
      },
    ]);
    expect(b1.nextVerifiedState.clearedForestRuns.length).toBeGreaterThan(0);

    // 1b. 若在 upgrading 态直接取消：恢复 active 且回滚 2 格新清森林（堵死升级取消免费清林旁路）
    const b1CancelUpgrading = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        moneyDelta: totalPaid,
        changes: emptyChanges({
          constructionsCancel: {
            cancelledIds: [7001],
            clientCancelledBorderConstructionIds: [],
          },
          objectsUpsert: [origPlant],
        }),
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(b1CancelUpgrading.adjustDelta).toBe(0);
    expect(b1CancelUpgrading.audit.clipped).toBe(false);
    expect(b1CancelUpgrading.nextVerifiedState.clearedForestRuns).toEqual([]);
    expect(b1CancelUpgrading.nextVerifiedState.facilityUpgradeRollbacks).toEqual([]);
    expect(b1CancelUpgrading.nextVerifiedState.objects[0]).toMatchObject({
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 19,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'active',
    });

    // 2. Batch 2（10 秒内通过广告加速提前完工为 active）：保留工单与回滚记录直至 undoUntil
    const b2 = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [{ ...targetSolar, status: 'active', finishAt: t0 + 3_000 }],
        }),
      }),
      serverNow: t0 + 3_000,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 7001: Math.ceil((tier2Ms + forestMs) / 1_000) },
      terrain,
    });
    expect(b2.audit.clipped).toBe(false);
    expect(b2.nextVerifiedState.objects[0]).toMatchObject({
      subtype: 'solarPowerPlant',
      level: 2,
      anchorX: 20,
      anchorY: 20,
      width: 4,
      depth: 4,
      status: 'active',
    });
    expect(b2.nextVerifiedState.constructions.some((c) => c.id === 7001)).toBe(true);
    expect(b2.nextVerifiedState.facilityUpgradeRollbacks).toHaveLength(1);

    // 3. Batch 3（10 秒内撤销已提前完工的换种类）：完整回退原厂 subtype/level/anchor/size 与清林，同批原厂对象命中 unchanged 零误报
    const b3Undo = verifySyncBatch({
      verifiedState: b2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 + 5_000 }),
      request: makeSyncRequest({
        moneyDelta: totalPaid,
        changes: emptyChanges({
          constructionsCancel: {
            cancelledIds: [7001],
            clientCancelledBorderConstructionIds: [],
          },
          objectsUpsert: [origPlant],
        }),
      }),
      serverNow: t0 + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(b3Undo.adjustDelta).toBe(0);
    expect(b3Undo.audit.reasons).not.toContain('PREMATURE_COMPLETION');
    expect(b3Undo.audit.reasons).not.toContain('FACILITY_REJECTED');
    expect(b3Undo.audit.reasons).not.toContain('FINISH_AT_CLAMPED');
    expect(b3Undo.nextVerifiedState.objects[0]).toMatchObject({
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 19,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'active',
    });
    expect(b3Undo.nextVerifiedState.clearedForestRuns).toEqual([]);
    expect(b3Undo.nextVerifiedState.facilityUpgradeRollbacks).toEqual([]);

    // 4. 安全：缺失 facilityUpgradeRollbacks 时绝不放行已完工升级的降级回滚（堵死换种类加速白嫖高价厂）
    const withoutRollback = { ...b2.nextVerifiedState, facilityUpgradeRollbacks: [] };
    const b3NoRollback = verifySyncBatch({
      verifiedState: withoutRollback,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 + 5_000 }),
      request: makeSyncRequest({
        moneyDelta: totalPaid,
        changes: emptyChanges({
          constructionsCancel: {
            cancelledIds: [7001],
            clientCancelledBorderConstructionIds: [],
          },
        }),
      }),
      serverNow: t0 + 5_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(b3NoRollback.adjustDelta).toBe(-totalPaid);
    expect(b3NoRollback.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    expect(b3NoRollback.nextVerifiedState.objects[0]).toMatchObject({
      subtype: 'solarPowerPlant',
      level: 2,
    });

    // 5. 超过 undoUntil 后同步自动清理过期已完工工单与回滚记录
    const b3Expired = verifySyncBatch({
      verifiedState: b2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 + 3_000 }),
      request: makeSyncRequest(),
      serverNow: t0 + 15_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(b3Expired.nextVerifiedState.constructions).toHaveLength(0);
    expect(b3Expired.nextVerifiedState.facilityUpgradeRollbacks).toHaveLength(0);

    // 6. 降级（Lv2 -> Lv1 偏移锚点）10 秒内提前完工后撤销：完整回退 Lv2 与原锚点
    const lv2State = createEmptyVerifiedState();
    const lv2Plant = makeFac({
      id: 710,
      kind: 'utility_plant',
      subtype: 'groundwaterPlant',
      level: 2,
      anchorX: 30,
      anchorY: 30,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    lv2State.objects = [lv2Plant];
    const tier1Ms = BALANCE_CONFIG_V1.time.constructionSec.utilityTier1 * 1_000;
    const downTarget = makeFac({
      id: 710,
      kind: 'utility_plant',
      subtype: 'groundwaterPlant',
      level: 1,
      anchorX: 31,
      anchorY: 31,
      width: 2,
      depth: 2,
      status: 'upgrading',
      startedAt: t0,
      finishAt: t0 + tier1Ms,
    });
    const d1 = verifySyncBatch({
      verifiedState: lv2State,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [downTarget],
          constructionsUpsert: [
            {
              id: 7101,
              objectId: 710,
              kind: 'upgrade',
              fromLevel: 2,
              toLevel: 1,
              paid: 0,
              startedAt: t0,
              finishAt: t0 + tier1Ms,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain,
    });
    const d2 = verifySyncBatch({
      verifiedState: d1.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [{ ...downTarget, status: 'active', finishAt: t0 + 2_000 }],
        }),
      }),
      serverNow: t0 + 2_000,
      newlyAppliedCredits: [],
      adSpeedupsByConstructionId: { 7101: Math.ceil(tier1Ms / 1_000) },
      terrain,
    });
    expect(d2.nextVerifiedState.objects[0]).toMatchObject({ level: 1, anchorX: 31, anchorY: 31 });
    const d3 = verifySyncBatch({
      verifiedState: d2.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 + 4_000 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          constructionsCancel: { cancelledIds: [7101], clientCancelledBorderConstructionIds: [] },
          objectsUpsert: [lv2Plant],
        }),
      }),
      serverNow: t0 + 4_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(d3.audit.clipped).toBe(false);
    expect(d3.nextVerifiedState.objects[0]).toMatchObject({
      subtype: 'groundwaterPlant',
      level: 2,
      anchorX: 30,
      anchorY: 30,
      width: 3,
      depth: 3,
      status: 'active',
    });
  });

  it('禁止对未生效（constructing）水电燃气厂执行 upgrade / downgrade / replace_kind', () => {
    const terrain = createRichTestTerrain();
    const t0 = 1_700_000_000_000;
    const baseState = createEmptyVerifiedState();
    const constructingPlant = makeFac({
      id: 750,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: t0,
      finishAt: t0 + 60_000,
    });
    baseState.objects = [constructingPlant];

    // 1. 对 constructing 中的 Lv1 厂发起升级至 Lv2 -> 拒绝
    const upRes = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 750,
              kind: 'utility_plant',
              subtype: 'thermalPowerPlant',
              level: 2,
              anchorX: 20,
              anchorY: 20,
              width: 3,
              depth: 3,
              status: 'upgrading',
              startedAt: t0 + 1_000,
              finishAt: t0 + 200_000,
            }),
          ],
        }),
      }),
      serverNow: t0 + 1_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(upRes.audit.reasons).toContain('FACILITY_REJECTED');
    expect(upRes.nextVerifiedState.objects[0]).toEqual(constructingPlant);

    // 2. 对 constructing 中的火电厂发起换种类至太阳能 -> 拒绝
    const repRes = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        changes: emptyChanges({
          objectsUpsert: [
            makeFac({
              id: 750,
              kind: 'utility_plant',
              subtype: 'solarPowerPlant',
              level: 1,
              anchorX: 20,
              anchorY: 20,
              width: 2,
              depth: 2,
              status: 'upgrading',
              startedAt: t0 + 1_000,
              finishAt: t0 + 200_000,
            }),
          ],
        }),
      }),
      serverNow: t0 + 1_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(repRes.audit.reasons).toContain('FACILITY_REJECTED');
    expect(repRes.nextVerifiedState.objects[0]).toEqual(constructingPlant);
  });

  it('封堵两处服务端 CPU DoS 旁路：既有公园非法变尺寸/变形受预算与预分类拦截，1000 条 central_park 复用障碍位图', () => {
    const t0 = 1_700_000_000_000;
    const flatTerrain: SimTerrainView = {
      size: 256,
      heights: new Uint8Array(257 * 257).fill(1),
      surface: new Uint8Array(256 * 256).fill(TERRAIN_SURFACE.LAND),
    };

    // 1. 既有 1×1 公园被 1,000 条 64×64 非法扩容攻击，以及既有普通设施变形为 64×64 公园均受阻拦
    const baseState = createEmptyVerifiedState();
    baseState.objects = [
      makeFac({
        id: 8100,
        kind: 'park',
        subtype: 'park',
        anchorX: 0,
        anchorY: 0,
        width: 1,
        depth: 1,
        status: 'active',
        startedAt: 0,
        finishAt: 0,
      }),
    ];
    for (let i = 0; i < 6; i++) {
      baseState.objects.push(
        makeFac({
          id: 8200 + i,
          kind: 'public_service',
          subtype: 'policeStation',
          anchorX: (i % 4) * 64,
          anchorY: Math.floor(i / 4) * 64 + 2,
          width: 2,
          depth: 2,
          status: 'active',
          startedAt: 0,
          finishAt: 0,
        }),
      );
    }
    const resizeSpam: SyncFacilityObject[] = Array.from({ length: 1_000 }, () =>
      makeFac({
        id: 8100,
        kind: 'park',
        subtype: 'park',
        anchorX: 0,
        anchorY: 0,
        width: 64,
        depth: 64,
        status: 'active',
        startedAt: t0,
        finishAt: t0 + 10_000,
      }),
    );
    const morphSpam: SyncFacilityObject[] = Array.from({ length: 6 }, (_, i) =>
      makeFac({
        id: 8200 + i,
        kind: 'park',
        subtype: 'park',
        anchorX: (i % 4) * 64,
        anchorY: Math.floor(i / 4) * 64 + 2,
        width: 64,
        depth: 64,
        status: 'constructing',
        startedAt: t0,
        finishAt: t0 + 10_000,
      }),
    );
    const resBrushDos = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: t0 }),
      request: makeSyncRequest({
        changes: emptyChanges({ objectsUpsert: [...resizeSpam, ...morphSpam] }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain: flatTerrain,
    });
    expect(resBrushDos.audit.reasons).toContain('FACILITY_REJECTED');
    // 8100 保持 1×1 原状；8200..8205 变形为 64×64 公园受 16,384 格预算限制，最多接纳 4 座
    expect(resBrushDos.nextVerifiedState.objects.find((o) => o.id === 8100)).toMatchObject({
      width: 1,
      depth: 1,
    });
    const morphedParks = resBrushDos.nextVerifiedState.objects.filter(
      (o) => o.id >= 8200 && o.kind === 'park',
    );
    expect(morphedParks.length).toBeLessThanOrEqual(MAX_INCOMING_FACILITY_BRUSH_TILES / (64 * 64));

    // 2. 1,000 条 central_park 针对含 2,000 栋楼与道路的城市并发探测：单批懒构建一次障碍位图并快速全部拦截
    const cpBase = createEmptyVerifiedState();
    cpBase.roads = [
      {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: Array.from({ length: 200 }, (_, x) => tileIndexOf(x, 5, 256)),
        length: 200,
      },
    ];
    cpBase.buildings = Array.from({ length: 2_000 }, (_, i) =>
      makeHouse(90_000 + i, (i % 60) * 4, Math.floor(i / 60) * 4 + 20, 8),
    );
    const cpSpam: SyncFacilityObject[] = Array.from({ length: 1_000 }, (_, i) =>
      makeFac({
        id: 95_000 + i,
        kind: 'reward_building',
        subtype: 'central_park',
        anchorX: (i % 20) * 8,
        anchorY: 2,
        width: 8,
        depth: 8,
        status: 'constructing',
        startedAt: t0,
        finishAt: t0 + 180_000,
      }),
    );
    const resCpDos = verifySyncBatch({
      verifiedState: cpBase,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: t0 }),
      request: makeSyncRequest({ changes: emptyChanges({ objectsUpsert: cpSpam }) }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain: flatTerrain,
    });
    expect(resCpDos.nextVerifiedState.objects).toHaveLength(0);
    expect(resCpDos.audit.reasons).toContain('FACILITY_TERRAIN_INVALID');
  });

  it('同 ID 重复 64×64 公园受 16,384 刷子预算拦截（无同占地豁免）', () => {
    const t0 = 1_700_000_000_000;
    const flatTerrain: SimTerrainView = {
      size: 256,
      heights: new Uint8Array(257 * 257).fill(1),
      surface: new Uint8Array(256 * 256).fill(TERRAIN_SURFACE.LAND),
    };
    const existingPark = makeFac({
      id: 8300,
      kind: 'park',
      subtype: 'park',
      anchorX: 0,
      anchorY: 0,
      width: 64,
      depth: 64,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    const baseState = createEmptyVerifiedState();
    baseState.objects = [existingPark];

    // 1,000 条与既有 64×64 公园完全同 ID、同占地的重复上报，以及末尾 1 条合法 1×1 新公园：
    // 前 4 条重复上报即耗尽 4 × 4,096 = 16,384 格预算，第 5..1,000 条与末尾新公园均被 FACILITY_REJECTED 拦下
    const dupSpam: SyncFacilityObject[] = Array.from({ length: 1_000 }, () => ({
      ...existingPark,
    }));
    const trailingPark = makeFac({
      id: 8301,
      kind: 'park',
      subtype: 'park',
      anchorX: 70,
      anchorY: 0,
      width: 1,
      depth: 1,
      status: 'constructing',
      startedAt: t0,
      finishAt: t0 + 10_000,
    });

    const res = verifySyncBatch({
      verifiedState: baseState,
      cityMeta: makeCityMeta({ level: 10, lastSyncAt: t0 }),
      request: makeSyncRequest({
        changes: emptyChanges({ objectsUpsert: [...dupSpam, trailingPark] }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain: flatTerrain,
    });

    expect(res.audit.reasons).toContain('FACILITY_REJECTED');
    expect(res.nextVerifiedState.objects.map((o) => o.id)).toEqual([8300]);
  });

  it('超时按比例取消换厂按退款差额决定清林回滚，与客户端 cancelFacilityConstruction 一致', () => {
    const t0 = 1_700_000_000_000;
    const perTile = BALANCE_CONFIG_V1.money.clearForestPerTile;

    // 场景 A（升级 Lv1→Lv2 扩容 5 格森林）：超时取消退款 <= 设施本体差价，客户端与服务端均回滚 0 格清林
    const terrainA = createRichTestTerrain();
    paintForestExpansion(terrainA);
    const clientA = createCitySimState({ level: 6, money: 50_000_000 });
    const lv1Plant = makeFac({
      id: 8400,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: t0 - 600_000,
      finishAt: t0 - 570_000,
    });
    upsertFacility(clientA, lv1Plant);
    const baseStateA = createEmptyVerifiedState();
    baseStateA.objects = [lv1Plant];

    const upCommit = commitPlaceFacility(
      clientA,
      terrainA,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 2,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      t0,
    );
    expect(upCommit.ok).toBe(true);
    if (!upCommit.ok) return;
    expect(upCommit.syncDelta.clearedForestTiles).toBe(5);

    const b1A = verifySyncBatch({
      verifiedState: baseStateA,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: upCommit.syncDelta.moneyDelta,
        expenseReported: upCommit.syncDelta.expenseReported,
        changes: emptyChanges({
          objectsUpsert: upCommit.syncDelta.objectsUpsert,
          constructionsUpsert: upCommit.syncDelta.constructionsUpsert,
          clearedForestTiles: upCommit.syncDelta.clearedForestTiles,
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain: terrainA,
      cityClimate: 'temperate',
    });
    expect(b1A.audit.clipped).toBe(false);
    expect(b1A.nextVerifiedState.clearedForestRuns).toEqual(
      exportClearedForestRuns(clientA.clearedForestBits),
    );

    const cancelAtA = t0 + 20_000;
    const cancelA = cancelFacilityConstruction(clientA, upCommit.constructionId, cancelAtA);
    expect(cancelA.ok).toBe(true);
    if (!cancelA.ok) return;
    expect(cancelA.fullRefund).toBe(false);
    expect(cancelA.syncDelta.rolledBackForestTiles).toBe(0);
    expect(clientA.clearedForestTiles).toBe(5);

    const maintA = floorDiv(
      b1A.nextVerifiedState.totals.hourlyMaintenanceFloor *
        floorDiv(cancelAtA - t0, BALANCE_CONFIG_V1.time.calendar.secPerGameHour),
      1_000,
    );
    const b2A = verifySyncBatch({
      verifiedState: b1A.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: cancelA.syncDelta.moneyDelta - maintA,
        changes: emptyChanges({
          objectsUpsert: cancelA.syncDelta.objectsUpsert,
          constructionsCancel: {
            cancelledIds: cancelA.syncDelta.cancelledConstructionIds,
            clientCancelledBorderConstructionIds: [],
          },
        }),
      }),
      serverNow: cancelAtA,
      newlyAppliedCredits: [],
      terrain: terrainA,
      cityClimate: 'temperate',
    });
    expect(b2A.adjustDelta).toBe(0);
    expect(b2A.nextVerifiedState.clearedForestRuns).toEqual(
      exportClearedForestRuns(clientA.clearedForestBits),
    );
    expect(b2A.nextVerifiedState.clearedForestRuns.reduce((s, r) => s + r.count, 0)).toBe(5);

    // 场景 B（降级 Lv2→Lv1 偏移落在新 2 格森林，设施差价为 0）：超时部分退款按 ceilDiv 精确回滚 1 格，两端完全一致
    const terrainB = createRichTestTerrain();
    terrainB.surface[tileIndexOf(23, 20, 256)] = encodeTerrainSurfaceByte(
      TERRAIN_SURFACE.LAND,
      true,
      0,
    );
    terrainB.surface[tileIndexOf(23, 21, 256)] = encodeTerrainSurfaceByte(
      TERRAIN_SURFACE.LAND,
      true,
      0,
    );
    const clientB = createCitySimState({ level: 6, money: 50_000_000 });
    const lv2Plant = makeFac({
      id: 8401,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 2,
      anchorX: 20,
      anchorY: 20,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: t0 - 600_000,
      finishAt: t0 - 300_000,
    });
    upsertFacility(clientB, lv2Plant);
    const baseStateB = createEmptyVerifiedState();
    baseStateB.objects = [lv2Plant];

    const downCommit = commitPlaceFacility(
      clientB,
      terrainB,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 1,
        anchorX: 22,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      t0,
    );
    expect(downCommit.ok).toBe(true);
    if (!downCommit.ok) return;
    expect(downCommit.syncDelta.clearedForestTiles).toBe(2);
    expect(downCommit.syncDelta.moneyDelta).toBe(-2 * perTile);

    const b1B = verifySyncBatch({
      verifiedState: baseStateB,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        moneyDelta: downCommit.syncDelta.moneyDelta,
        expenseReported: downCommit.syncDelta.expenseReported,
        changes: emptyChanges({
          objectsUpsert: downCommit.syncDelta.objectsUpsert,
          constructionsUpsert: downCommit.syncDelta.constructionsUpsert,
          clearedForestTiles: downCommit.syncDelta.clearedForestTiles,
        }),
      }),
      serverNow: t0,
      newlyAppliedCredits: [],
      terrain: terrainB,
      cityClimate: 'temperate',
    });
    expect(b1B.audit.clipped).toBe(false);
    expect(b1B.nextVerifiedState.clearedForestRuns).toEqual(
      exportClearedForestRuns(clientB.clearedForestBits),
    );

    const cancelAtB = t0 + 20_000;
    const cancelB = cancelFacilityConstruction(clientB, downCommit.constructionId, cancelAtB);
    expect(cancelB.ok).toBe(true);
    if (!cancelB.ok) return;
    expect(cancelB.fullRefund).toBe(false);
    expect(cancelB.refunded).toBeGreaterThan(0);
    expect(cancelB.refunded).toBeLessThan(perTile);
    expect(cancelB.syncDelta.rolledBackForestTiles).toBe(1);
    expect(clientB.clearedForestTiles).toBe(1);

    const maintB = floorDiv(
      b1B.nextVerifiedState.totals.hourlyMaintenanceFloor *
        floorDiv(cancelAtB - t0, BALANCE_CONFIG_V1.time.calendar.secPerGameHour),
      1_000,
    );
    const b2B = verifySyncBatch({
      verifiedState: b1B.nextVerifiedState,
      cityMeta: makeCityMeta({ level: 6, lastSyncAt: t0 }),
      request: makeSyncRequest({
        syncSeq: 1,
        moneyDelta: cancelB.syncDelta.moneyDelta - maintB,
        changes: emptyChanges({
          objectsUpsert: cancelB.syncDelta.objectsUpsert,
          constructionsCancel: {
            cancelledIds: cancelB.syncDelta.cancelledConstructionIds,
            clientCancelledBorderConstructionIds: [],
          },
        }),
      }),
      serverNow: cancelAtB,
      newlyAppliedCredits: [],
      terrain: terrainB,
      cityClimate: 'temperate',
    });
    expect(b2B.adjustDelta).toBe(0);
    expect(b2B.nextVerifiedState.clearedForestRuns).toEqual(
      exportClearedForestRuns(clientB.clearedForestBits),
    );
    expect(b2B.nextVerifiedState.clearedForestRuns.reduce((s, r) => s + r.count, 0)).toBe(1);
  });
});
