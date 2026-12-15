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
import { floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import { addRoadSegment, createCitySimState, upsertBuilding, upsertFacility } from './sim-state';
import { computeVerifiedTotals } from './sync-costs';
import { verifyBaselineRebuild, verifySyncBatch } from './sync-verify';
import type { CityMetaForVerify } from './sync-verify';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';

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
});
