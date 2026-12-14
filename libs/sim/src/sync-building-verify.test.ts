import type {
  CitySyncRequest,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  ZonePatch,
} from '@city-link/protocol';
import { PROTOCOL_VERSION } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { clampDetachedDemolishingCapacity } from './sync-building-verify';
import type { BuildingClipSink } from './sync-building-verify';
import { capCityEducation, capCityJobsByEducation } from './sync-city-caps';
import type { CityCapContext } from './sync-city-caps';
import { verifyBaselineRebuild, verifySyncBatch } from './sync-verify';
import type { CityMetaForVerify, VerifySyncBatchResult } from './sync-verify';
import {
  encodeTerrainSurfaceByte,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  tileIndexOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';
import type { VerifiedCityState } from './verified-codec';
import { computeBuildingDailySupply, computeVerifiedSupply } from './verified-supply';

const BASE_TIME = 1_700_000_000_000;
const SERVER_NOW = BASE_TIME + 2 * 60_000;
const FOREST_FEE = BALANCE_CONFIG_V1.money.clearForestPerTile;
const RESIDENTIAL_LOW_COST = BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low;

type BuildingOverrides = Partial<SyncBuilding> & Pick<SyncBuilding, 'id' | 'type' | 'category'>;

function makeBuilding(o: BuildingOverrides): SyncBuilding {
  return {
    anchorX: 0,
    anchorY: 0,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: BASE_TIME,
    ...o,
  };
}

function makeHouse(id: number, residentsByEdu: SyncBuilding['residentsByEdu']): SyncBuilding {
  return makeBuilding({ id, type: 'residential', category: 'residential', residentsByEdu });
}

function makeCompany(
  id: number,
  category: string,
  type: SyncBuilding['type'],
  stars: number,
  jobsByStars: SyncBuilding['jobsByStars'],
): SyncBuilding {
  return makeBuilding({ id, type, category, stars, jobsByStars });
}

function makeReward(subtype: string, status: SyncFacilityObject['status'] = 'active') {
  const object: SyncFacilityObject = {
    id: 900,
    kind: 'reward_building',
    subtype,
    level: 1,
    anchorX: 250,
    anchorY: 250,
    width: 4,
    depth: 4,
    status,
    startedAt: BASE_TIME,
    finishAt: BASE_TIME,
  };
  return object;
}

function rectPatches(
  [x, y, width, depth]: readonly [number, number, number, number],
  zone: ZonePatch['zone'],
  densityCap: ZonePatch['densityCap'] = 'low',
): ZonePatch[] {
  return Array.from({ length: depth }, (_, dy) => ({
    start: (y + dy) * 256 + x,
    count: width,
    zone,
    densityCap,
  }));
}

function makeChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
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

function makeMeta(level: number): CityMetaForVerify {
  const normal = {
    residential: 'normal',
    commercial: 'normal',
    industrial: 'normal',
    agricultural: 'normal',
  } as const;
  return {
    level,
    xp: 0,
    money: 3_500_000,
    creditsApplied: 1,
    lastSyncAt: BASE_TIME,
    taxByClass: normal,
    budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
    verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    verifiedHoursMilli: 0,
    isBot: false,
  };
}

function makeRequest(changes: SyncChanges): CitySyncRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    action: 'city.sync',
    cityId: 'p1_1',
    batchId: 'batch-1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess-1',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: SERVER_NOW,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes,
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
  };
}

function runVerify(
  changes: SyncChanges,
  options: { level?: number; terrain?: SimTerrainView; state?: VerifiedCityState } = {},
): VerifySyncBatchResult {
  return verifySyncBatch({
    verifiedState: options.state ?? createEmptyVerifiedState(),
    cityMeta: makeMeta(options.level ?? 1),
    request: makeRequest(changes),
    serverNow: SERVER_NOW,
    newlyAppliedCredits: [],
    terrain: options.terrain,
  });
}

/** 全图高度 1 的平地、无水无森林无矿的地形。 */
function makeFlatTerrain(): SimTerrainView {
  return {
    size: 256,
    heights: new Uint8Array(257 * 257).fill(1),
    surface: new Uint8Array(256 * 256),
  };
}

function setVertexHeight(terrain: SimTerrainView, vx: number, vy: number, height: number): void {
  terrain.heights[vy * 257 + vx] = height;
}

function setSurface(terrain: SimTerrainView, x: number, y: number, surfaceByte: number): void {
  terrain.surface[tileIndexOf(x, y)] = surfaceByte;
}

function findBuilding(res: VerifySyncBatchResult, id: number): SyncBuilding | undefined {
  return res.nextVerifiedState.buildings.find((b) => b.id === id);
}

function collectReasons(): { reasons: Set<string>; sink: BuildingClipSink } {
  const reasons = new Set<string>();
  return {
    reasons,
    sink: {
      add: (reason) => {
        reasons.add(reason);
      },
    },
  };
}

function capContext(levelIdx: number, objects: SyncFacilityObject[] = []): CityCapContext {
  return { levelIdx, objects, config: BALANCE_CONFIG_V1 };
}

describe('服务端核楼：类别、星级与单栋人数/岗位分布', () => {
  it('类别不属于目录或与建筑大类不符时拒绝该楼并记 BUILDING_CATEGORY_INVALID', () => {
    const res = runVerify(
      makeChanges({
        zonePatches: rectPatches([10, 10, 8, 2], 'residential'),
        buildingsUpsert: [
          makeBuilding({
            id: 1,
            type: 'residential',
            category: 'res_low',
            anchorX: 10,
            anchorY: 10,
          }),
          makeBuilding({
            id: 2,
            type: 'residential',
            category: 'retail',
            anchorX: 12,
            anchorY: 10,
          }),
          makeBuilding({
            id: 3,
            type: 'residential',
            category: 'residential',
            anchorX: 14,
            anchorY: 10,
          }),
        ],
      }),
    );
    expect(res.nextVerifiedState.buildings.map((b) => b.id)).toEqual([3]);
    expect(res.audit.reasons).toContain('BUILDING_CATEGORY_INVALID');
  });

  it('星级同时受类别最高星级与城市等级上限约束', () => {
    const res = runVerify(
      makeChanges({
        zonePatches: [
          ...rectPatches([10, 10, 2, 2], 'residential'),
          ...rectPatches([20, 20, 2, 2], 'commercial'),
        ],
        buildingsUpsert: [
          makeBuilding({
            id: 1,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            stars: 4,
          }),
          makeBuilding({
            id: 2,
            type: 'commercial',
            category: 'retail',
            anchorX: 20,
            anchorY: 20,
            stars: 4,
          }),
        ],
      }),
      { level: 3 },
    );
    expect(findBuilding(res, 1)?.stars).toBe(2); // 住宅 4★，3 级城市上限 2★
    expect(res.audit.reasons).toContain('BUILDING_STAR_CAPPED');

    const level10 = runVerify(
      makeChanges({
        zonePatches: rectPatches([20, 20, 2, 2], 'commercial'),
        buildingsUpsert: [
          makeBuilding({
            id: 2,
            type: 'commercial',
            category: 'retail',
            anchorX: 20,
            anchorY: 20,
            stars: 4,
          }),
        ],
      }),
      { level: 10 },
    );
    expect(findBuilding(level10, 2)?.stars).toBe(2); // 零售类别最高 2★，10 级城市上限 4★
  });

  it('农业科技园生效时农田可到 3★，未生效时按类别 1★ 上限截断', () => {
    const farm = makeBuilding({
      id: 5,
      type: 'agricultural',
      category: 'grain',
      anchorX: 30,
      anchorY: 30,
      stars: 3,
      jobsByStars: [1, 0, 0, 0],
    });
    const changes = makeChanges({
      zonePatches: rectPatches([30, 30, 2, 2], 'agricultural'),
      buildingsUpsert: [farm],
    });
    const withoutPark = runVerify(changes, { level: 5 });
    expect(findBuilding(withoutPark, 5)?.stars).toBe(1);

    const state = createEmptyVerifiedState();
    state.objects = [makeReward('agri_tech_park')];
    const withPark = runVerify(changes, { level: 5, state });
    expect(findBuilding(withPark, 5)?.stars).toBe(3);
    expect(withPark.audit.reasons).not.toContain('BUILDING_STAR_CAPPED');
  });

  it('单栋住宅人数超过 面积 × 4 × 密度倍数 时自高学历向下截断', () => {
    const res = runVerify(
      makeChanges({
        zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'medium'),
        buildingsUpsert: [
          makeBuilding({
            id: 1,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            density: 'medium',
            residentsByEdu: [20, 20, 0, 0],
          }),
        ],
      }),
      { level: 3 },
    );
    // 2×2 中密度上限 4 × 4 × 2 = 32
    expect(findBuilding(res, 1)?.residentsByEdu).toEqual([20, 12, 0, 0]);
    expect(res.audit.reasons).toContain('BUILDING_RESIDENTS_CAPPED');
  });

  it('单栋公司岗位总数与 jobStarDistributionBps 各档上限逐级截断', () => {
    const house = makeHouse(1, [0, 16, 0, 0]);
    const retail = (jobsByStars: SyncBuilding['jobsByStars']) =>
      makeBuilding({
        id: 2,
        type: 'commercial',
        category: 'retail',
        anchorX: 20,
        anchorY: 20,
        stars: 2,
        jobsByStars,
      });
    const zones = [
      ...rectPatches([10, 10, 2, 2], 'residential'),
      ...rectPatches([20, 20, 2, 2], 'commercial'),
    ];
    const run = (jobs: SyncBuilding['jobsByStars']) =>
      runVerify(
        makeChanges({
          zonePatches: zones,
          buildingsUpsert: [{ ...house, anchorX: 10, anchorY: 10 }, retail(jobs)],
        }),
        { level: 3 },
      );

    // 总岗位上限 2×2×3 = 12；2★ 分布 5000/5000 → 每档最多 6
    const overTotal = run([10, 10, 0, 0]);
    expect(findBuilding(overTotal, 2)?.jobsByStars).toEqual([6, 2, 0, 0]);
    expect(overTotal.audit.reasons).toContain('BUILDING_JOBS_CAPPED');
    expect(overTotal.audit.reasons).toContain('BUILDING_JOB_STAR_CAPPED');

    const overSlot = run([2, 10, 0, 0]);
    expect(findBuilding(overSlot, 2)?.jobsByStars).toEqual([2, 6, 0, 0]);
    expect(overSlot.audit.reasons).toContain('BUILDING_JOB_STAR_CAPPED');
    expect(overSlot.audit.reasons).not.toContain('BUILDING_JOBS_CAPPED');

    const overStar = run([4, 4, 4, 0]);
    expect(findBuilding(overStar, 2)?.jobsByStars).toEqual([4, 4, 0, 0]); // 2★ 楼不存在 3★ 岗位
  });
});

describe('服务端核楼：占地地形', () => {
  const industrialZone = rectPatches([30, 30, 4, 4], 'industrial');

  function mineralBuilding(): SyncBuilding {
    return makeBuilding({
      id: 7,
      type: 'industrial',
      category: 'mineral',
      anchorX: 30,
      anchorY: 30,
      jobsByStars: [12, 0, 0, 0],
    });
  }

  it('矿产楼占地内没有矿产格时拒绝并记 BUILDING_TERRAIN_INVALID，含矿产格时通过', () => {
    const terrain = makeFlatTerrain();
    const resHouse = makeBuilding({
      id: 6,
      type: 'residential',
      category: 'residential',
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      residentsByEdu: [12, 0, 0, 0],
    });
    const changes = makeChanges({
      zonePatches: [...rectPatches([10, 10, 2, 2], 'residential'), ...industrialZone],
      buildingsUpsert: [resHouse, mineralBuilding()],
    });
    const rejected = runVerify(changes, { terrain });
    expect(findBuilding(rejected, 7)).toBeUndefined();
    expect(rejected.audit.reasons).toContain('BUILDING_TERRAIN_INVALID');

    setSurface(terrain, 31, 31, encodeTerrainSurfaceByte(0, false, TERRAIN_MINERAL.COAL));
    const accepted = runVerify(changes, { terrain });
    expect(findBuilding(accepted, 7)?.jobsByStars).toEqual([12, 0, 0, 0]);
    expect(accepted.audit.reasons).not.toContain('BUILDING_TERRAIN_INVALID');
  });

  it('普通楼占地含水面或坡地时拒绝，纯平地通过', () => {
    const house = (id: number, x: number): SyncBuilding =>
      makeBuilding({
        id,
        type: 'residential',
        category: 'residential',
        anchorX: x,
        anchorY: 10,
        residentsByEdu: [4, 0, 0, 0],
      });
    const terrain = makeFlatTerrain();
    setSurface(terrain, 11, 10, TERRAIN_SURFACE.RIVER); // 楼 1 (10..11) 踩河
    setVertexHeight(terrain, 15, 10, 2); // 楼 2 (14..15) 含坡地
    setVertexHeight(terrain, 15, 11, 2);
    const state = createEmptyVerifiedState();
    state.zonePatches = rectPatches([10, 10, 12, 2], 'residential');
    const res = runVerify(
      makeChanges({ buildingsUpsert: [house(1, 10), house(2, 14), house(3, 18)] }),
      {
        terrain,
        state,
      },
    );
    expect(res.nextVerifiedState.buildings.map((b) => b.id)).toEqual([3]);
    expect(res.audit.reasons).toContain('BUILDING_TERRAIN_INVALID');
  });

  it('农田允许缓坡，踩水面或陡坡（高差大于 1）时拒绝', () => {
    const farm = (id: number, x: number): SyncBuilding =>
      makeBuilding({
        id,
        type: 'agricultural',
        category: 'vegetable',
        anchorX: x,
        anchorY: 40,
        jobsByStars: [1, 0, 0, 0],
      });
    const terrain = makeFlatTerrain();
    setVertexHeight(terrain, 11, 40, 2); // 农田 1 (10..11)：缓坡
    setVertexHeight(terrain, 11, 41, 2);
    setSurface(terrain, 14, 40, TERRAIN_SURFACE.LAKE); // 农田 2 (14..15)：踩湖
    setVertexHeight(terrain, 18, 40, 3); // 农田 3 (18..19)：陡坡（高差 2）
    const state = createEmptyVerifiedState();
    state.zonePatches = rectPatches([10, 40, 12, 2], 'agricultural');
    const res = runVerify(
      makeChanges({ buildingsUpsert: [farm(1, 10), farm(2, 14), farm(3, 18), farm(4, 20)] }),
      { level: 2, terrain, state },
    );
    expect(res.nextVerifiedState.buildings.map((b) => b.id)).toEqual([1, 4]);
    expect(res.audit.reasons).toContain('BUILDING_TERRAIN_INVALID');
  });

  it('未传入地形时不做地形判定', () => {
    const res = runVerify(
      makeChanges({ zonePatches: industrialZone, buildingsUpsert: [mineralBuilding()] }),
    );
    expect(findBuilding(res, 7)).toBeDefined();
  });

  it('重建基线与增量同步走同一套核楼逻辑', () => {
    const terrain = makeFlatTerrain();
    const rebuild = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'hash',
        creditsApplied: 1,
        fullChanges: makeChanges({
          zonePatches: [...industrialZone, ...rectPatches([10, 10, 4, 2], 'residential')],
          buildingsUpsert: [
            mineralBuilding(),
            makeBuilding({
              id: 8,
              type: 'residential',
              category: 'res_low',
              anchorX: 10,
              anchorY: 10,
            }),
          ],
        }),
      },
      expectedSaveHash: 'hash',
      saveMoney: 0,
      cityMeta: { level: 1, budgetByService: makeMeta(1).budgetByService },
      unappliedCredits: [],
      nextSyncSeq: 1,
      serverNow: SERVER_NOW,
      terrain,
    });
    expect(rebuild.ok).toBe(true);
    if (!rebuild.ok) return;
    expect(rebuild.verifiedState.buildings).toEqual([]);
    expect(rebuild.audit.reasons).toContain('BUILDING_TERRAIN_INVALID');
    expect(rebuild.audit.reasons).toContain('BUILDING_CATEGORY_INVALID');
  });
});

describe('服务端核分区：水面、解锁与清森林费', () => {
  it('分区补丁覆盖的水面格被跳过，不划区也不计费', () => {
    const terrain = makeFlatTerrain();
    setSurface(terrain, 13, 10, TERRAIN_SURFACE.RIVER);
    setSurface(terrain, 14, 10, TERRAIN_SURFACE.SEA);
    const res = runVerify(
      makeChanges({
        zonePatches: [{ start: 10 * 256 + 10, count: 10, zone: 'residential', densityCap: 'low' }],
      }),
      { terrain },
    );
    expect(res.nextVerifiedState.totals.zoneTileCounts.residential).toBe(8);
    expect(res.nextVerifiedState.zonePatches.map((p) => [p.start, p.count])).toEqual([
      [10 * 256 + 10, 3],
      [10 * 256 + 15, 5],
    ]);
    expect(res.minExpense).toBe(8 * RESIDENTIAL_LOW_COST);
  });

  it('越级分区与密度被拒绝并记 ZONE_LEVEL_LOCKED，达到解锁等级后通过', () => {
    const patches = [
      ...rectPatches([10, 10, 2, 1], 'agricultural'),
      ...rectPatches([10, 12, 2, 1], 'residential', 'medium'),
      ...rectPatches([10, 14, 2, 1], 'residential', 'high'),
    ];
    const countsAt = (level: number) => {
      const res = runVerify(makeChanges({ zonePatches: patches }), { level });
      const { residential, agricultural } = res.nextVerifiedState.totals.zoneTileCounts;
      return { residential, agricultural, locked: res.audit.reasons.includes('ZONE_LEVEL_LOCKED') };
    };
    expect(countsAt(1)).toEqual({ residential: 0, agricultural: 0, locked: true });
    expect(countsAt(2)).toEqual({ residential: 0, agricultural: 2, locked: true });
    expect(countsAt(3)).toEqual({ residential: 2, agricultural: 2, locked: true });
    expect(countsAt(6)).toEqual({ residential: 4, agricultural: 2, locked: false });
  });

  it('新划在未清森林上的分区预付清森林费并记入已付清林费，随后长楼清树不二次扣费', () => {
    const terrain = makeFlatTerrain();
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 4; dx++) setSurface(terrain, 20 + dx, 20 + dy, TERRAIN_SURFACE.FOREST);
    }
    const zone = runVerify(
      makeChanges({ zonePatches: rectPatches([20, 20, 4, 2], 'residential') }),
      {
        terrain,
      },
    );
    expect(zone.minExpense).toBe(8 * (RESIDENTIAL_LOW_COST + FOREST_FEE));
    expect(zone.nextVerifiedState.paidForestCredit).toBe(8);

    const house = makeBuilding({
      id: 1,
      type: 'residential',
      category: 'residential',
      anchorX: 20,
      anchorY: 20,
      status: 'constructing',
    });
    const grow = runVerify(makeChanges({ buildingsUpsert: [house] }), {
      terrain,
      state: zone.nextVerifiedState,
    });
    expect(grow.minExpense).toBe(0);
    expect(findBuilding(grow, 1)).toBeDefined();
    expect(grow.nextVerifiedState.paidForestCredit).toBe(4);
    const cleared = grow.nextVerifiedState.clearedForestRuns.reduce((sum, r) => sum + r.count, 0);
    expect(cleared).toBe(4);
  });

  it('没有预付清森林费的长楼踩森林仍按每格清森林费计入费用下限', () => {
    const terrain = makeFlatTerrain();
    for (let dx = 0; dx < 2; dx++) {
      setSurface(terrain, 20 + dx, 20, TERRAIN_SURFACE.FOREST);
      setSurface(terrain, 20 + dx, 21, TERRAIN_SURFACE.FOREST);
    }
    const state = createEmptyVerifiedState();
    state.zonePatches = rectPatches([20, 20, 2, 2], 'residential');
    const res = runVerify(
      makeChanges({
        buildingsUpsert: [
          makeBuilding({
            id: 1,
            type: 'residential',
            category: 'residential',
            anchorX: 20,
            anchorY: 20,
          }),
        ],
      }),
      { terrain, state },
    );
    expect(res.minExpense).toBe(4 * FOREST_FEE);
  });
});

describe('服务端核全城学历比例（CITY_EDUCATION_CAPPED）', () => {
  const sum = (b: readonly SyncBuilding[], edu: number) =>
    b.reduce((total, item) => total + (item.residentsByEdu[edu] ?? 0), 0);

  it('无大学时全城大学生仅允许新居民自带比例，超额按建筑 ID 顺序降一档且不减总人口', () => {
    const { reasons, sink } = collectReasons();
    const input = [makeHouse(1, [0, 0, 0, 5]), makeHouse(2, [0, 15, 0, 0])];
    const out = capCityEducation(input, capContext(0), sink);
    expect(out.map((b) => b.residentsByEdu)).toEqual([
      [0, 0, 5, 0],
      [0, 15, 0, 0],
    ]);
    expect(reasons).toContain('CITY_EDUCATION_CAPPED');
    expect(input[0]?.residentsByEdu).toEqual([0, 0, 0, 5]);
  });

  it('有活跃大学时大学占比上限为升学上限加新居民自带，并按建筑顺序截断', () => {
    const { reasons, sink } = collectReasons();
    const out = capCityEducation(
      [makeHouse(1, [0, 0, 0, 3]), makeHouse(2, [0, 0, 0, 3]), makeHouse(3, [0, 14, 0, 0])],
      capContext(0, [makeReward('university')]),
      sink,
    );
    // 总 20 人，大学上限 20% = 4 人，超额 2 人由 ID 最小的建筑先降一档
    expect(sum(out, 3)).toBe(4);
    expect(out[0]?.residentsByEdu).toEqual([0, 0, 2, 1]);
    expect(out[1]?.residentsByEdu).toEqual([0, 0, 0, 3]);
    expect(reasons).toContain('CITY_EDUCATION_CAPPED');
  });

  it('新居民自带比例随城市等级上升，10 级无大学也允许 22% 大学生', () => {
    const { sink } = collectReasons();
    const out = capCityEducation(
      [makeHouse(1, [0, 0, 0, 30]), makeHouse(2, [70, 0, 0, 0])],
      capContext(9),
      sink,
    );
    expect(out[0]?.residentsByEdu).toEqual([0, 0, 8, 22]);
  });

  it('人才中心上移新居民学历，放宽大学生上限', () => {
    const { sink } = collectReasons();
    const houses = [makeHouse(1, [0, 0, 0, 10]), makeHouse(2, [90, 0, 0, 0])];
    // 1 级自带 [7500, 2500, 0, 0]，人才中心把 500bps 转到中学 300 与大学 200 → 大学上限 2%
    const plain = capCityEducation(houses, capContext(0), sink);
    const talent = capCityEducation(houses, capContext(0, [makeReward('talent_center')]), sink);
    expect(sum(plain, 3)).toBe(0);
    expect(sum(talent, 3)).toBe(2);
  });

  it('中学及以上占比超限时降一档，图书馆提高上限', () => {
    const houses = [makeHouse(1, [0, 2, 18, 0])];
    const plain = collectReasons();
    expect(capCityEducation(houses, capContext(0), plain.sink)[0]?.residentsByEdu).toEqual([
      0, 6, 14, 0,
    ]);
    expect(plain.reasons).toContain('CITY_EDUCATION_CAPPED');

    const library = collectReasons();
    const withLibrary = capCityEducation(
      houses,
      capContext(0, [makeReward('library')]),
      library.sink,
    );
    expect(withLibrary[0]?.residentsByEdu).toEqual([0, 5, 15, 0]);

    const idle = collectReasons();
    capCityEducation(houses, capContext(0, [makeReward('library', 'constructing')]), idle.sink);
    expect(idle.reasons).toContain('CITY_EDUCATION_CAPPED');
  });

  it('未超限时不改动也不记原因，经 verifySyncBatch 截断后同步全城汇总', () => {
    const quiet = collectReasons();
    const balanced = [makeHouse(1, [10, 6, 0, 0])];
    expect(capCityEducation(balanced, capContext(0), quiet.sink)).toEqual(balanced);
    expect(quiet.reasons.size).toBe(0);

    const res = runVerify(
      makeChanges({
        zonePatches: rectPatches([10, 10, 2, 2], 'residential'),
        buildingsUpsert: [
          makeBuilding({
            id: 1,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            residentsByEdu: [0, 4, 0, 12],
          }),
        ],
      }),
    );
    expect(findBuilding(res, 1)?.residentsByEdu).toEqual([0, 4, 12, 0]);
    expect(res.nextVerifiedState.totals.residentsByEdu).toEqual([0, 4, 12, 0]);
    expect(res.audit.reasons).toContain('CITY_EDUCATION_CAPPED');
  });
});

describe('服务端核全城岗位按学历累计（CITY_JOBS_EDU_CAPPED）', () => {
  const office = (id: number, stars: number, jobs: SyncBuilding['jobsByStars']) =>
    makeCompany(id, 'businessService', 'commercial', stars, jobs);
  const jobsOf = (list: readonly SyncBuilding[]) => list.map((b) => b.jobsByStars);

  it('4★ 岗位总数不超过大学人数，按建筑 ID 顺序削减', () => {
    const { reasons, sink } = collectReasons();
    const out = capCityJobsByEducation(
      [makeHouse(1, [0, 0, 0, 3]), office(2, 4, [0, 0, 0, 6]), office(3, 4, [0, 0, 0, 6])],
      capContext(9),
      sink,
    );
    expect(jobsOf(out)).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 3],
    ]);
    expect(reasons).toContain('CITY_JOBS_EDU_CAPPED');
  });

  it('3★+4★ 岗位不超过中学+大学，2★ 及以上不超过小学+中学+大学', () => {
    const mid = collectReasons();
    const out3 = capCityJobsByEducation(
      [makeHouse(1, [0, 0, 2, 1]), office(2, 4, [0, 0, 5, 1])],
      capContext(9),
      mid.sink,
    );
    expect(out3[1]?.jobsByStars).toEqual([0, 0, 2, 1]);

    const low = collectReasons();
    const out2 = capCityJobsByEducation(
      [makeHouse(1, [7, 4, 0, 0]), office(2, 2, [7, 10, 0, 0])],
      capContext(9),
      low.sink,
    );
    expect(out2[1]?.jobsByStars).toEqual([7, 4, 0, 0]);
    expect(low.reasons).toContain('CITY_JOBS_EDU_CAPPED');
  });

  it('有活跃职业技术学院时工业 3★ 岗位不占中学+大学配额，商业 3★ 不放宽', () => {
    const factory = makeCompany(2, 'consumerGood', 'industrial', 3, [0, 0, 5, 0]);
    const shop = makeCompany(3, 'hospitality', 'commercial', 3, [0, 0, 5, 0]);
    const house = makeHouse(1, [0, 5, 0, 0]);
    const plain = collectReasons();
    expect(jobsOf(capCityJobsByEducation([house, factory], capContext(9), plain.sink))).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]);

    const vocational = collectReasons();
    const ctx = capContext(9, [makeReward('vocational_college')]);
    expect(jobsOf(capCityJobsByEducation([house, factory], ctx, vocational.sink))).toEqual([
      [0, 0, 0, 0],
      [0, 0, 5, 0],
    ]);
    expect(vocational.reasons.size).toBe(0);

    const commercial = capCityJobsByEducation([house, shop], ctx, collectReasons().sink);
    expect(commercial[1]?.jobsByStars).toEqual([0, 0, 0, 0]);

    // 没上学居民（edu=0）在有职业技术学院时也可胜任 3★ 工业岗位，与客户端一致
    const uneducatedHouse = makeHouse(1, [5, 0, 0, 0]);
    const vocUnedu = collectReasons();
    expect(jobsOf(capCityJobsByEducation([uneducatedHouse, factory], ctx, vocUnedu.sink))).toEqual([
      [0, 0, 0, 0],
      [0, 0, 5, 0],
    ]);
    expect(vocUnedu.reasons.size).toBe(0);
    const vocUneduCom = collectReasons();
    expect(
      capCityJobsByEducation([uneducatedHouse, shop], ctx, vocUneduCom.sink)[1]?.jobsByStars,
    ).toEqual([0, 0, 0, 0]);
    expect(vocUneduCom.reasons).toContain('CITY_JOBS_EDU_CAPPED');
  });

  it('有活跃会展中心时办公类 3★/4★ 学历需求按 8000bps 折算，非办公不放宽', () => {
    const house = makeHouse(1, [12, 0, 0, 8]);
    const none = collectReasons();
    expect(
      capCityJobsByEducation([house, office(2, 4, [0, 0, 0, 10])], capContext(9), none.sink)[1]
        ?.jobsByStars,
    ).toEqual([0, 0, 0, 8]);

    const ctx = capContext(9, [makeReward('convention_center')]);
    const relaxed = collectReasons();
    expect(
      capCityJobsByEducation([house, office(2, 4, [0, 0, 0, 10])], ctx, relaxed.sink)[1]
        ?.jobsByStars,
    ).toEqual([0, 0, 0, 10]);
    expect(relaxed.reasons.size).toBe(0);

    const partial = capCityJobsByEducation(
      [house, office(2, 4, [0, 0, 0, 20])],
      ctx,
      collectReasons().sink,
    );
    expect(partial[1]?.jobsByStars).toEqual([0, 0, 0, 10]); // bps 精算：10 × 8000 = 80000 ≤ 8 × 10000

    const factory = makeCompany(3, 'consumerGood', 'industrial', 4, [0, 0, 0, 10]);
    const industrial = capCityJobsByEducation([house, factory], ctx, collectReasons().sink);
    expect(industrial[1]?.jobsByStars).toEqual([0, 0, 0, 8]);
  });

  it('经 verifySyncBatch 截断后重算全城岗位汇总', () => {
    const res = runVerify(
      makeChanges({
        zonePatches: [
          ...rectPatches([10, 10, 2, 2], 'residential'),
          ...rectPatches([20, 20, 2, 2], 'commercial'),
        ],
        buildingsUpsert: [
          makeBuilding({
            id: 1,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            residentsByEdu: [6, 0, 0, 0],
          }),
          makeBuilding({
            id: 2,
            type: 'commercial',
            category: 'retail',
            anchorX: 20,
            anchorY: 20,
            stars: 2,
            jobsByStars: [6, 6, 0, 0],
          }),
        ],
      }),
      { level: 3 },
    );
    expect(findBuilding(res, 2)?.jobsByStars).toEqual([6, 0, 0, 0]);
    expect(res.nextVerifiedState.totals.commercialJobsByStars).toEqual([6, 0, 0, 0]);
    expect(res.audit.reasons).toContain('CITY_JOBS_EDU_CAPPED');
  });
});

describe('computeVerifiedSupply', () => {
  it('按已核活跃楼宇与产量系数重算每类每星每日权威供应', () => {
    const buildings: SyncBuilding[] = [
      makeCompany(1, 'consumerGood', 'industrial', 2, [0, 5, 0, 0]),
      makeCompany(2, 'consumerGood', 'industrial', 2, [0, 3, 0, 0]),
      makeCompany(3, 'businessService', 'commercial', 3, [0, 0, 6, 4]),
      makeCompany(4, 'fintech', 'commercial', 4, [0, 0, 0, 4]),
      makeCompany(5, 'mineral', 'industrial', 1, [4, 0, 0, 0]),
      makeBuilding({
        id: 6,
        type: 'agricultural',
        category: 'grain',
        stars: 1,
        jobsByStars: [1, 0, 0, 0],
      }),
      makeBuilding({
        id: 7,
        type: 'agricultural',
        category: 'orchard',
        stars: 2,
        width: 3,
        depth: 2,
        jobsByStars: [1, 0, 0, 0],
      }),
      makeCompany(8, 'retail', 'commercial', 2, [6, 6, 0, 0]),
      makeHouse(9, [10, 0, 0, 0]),
      makeBuilding({
        id: 10,
        type: 'industrial',
        category: 'consumerGood',
        stars: 2,
        jobsByStars: [0, 9, 0, 0],
        status: 'constructing',
      }),
      makeBuilding({
        id: 11,
        type: 'industrial',
        category: 'consumerGood',
        stars: 2,
        jobsByStars: [0, 9, 0, 0],
        status: 'rebuilding',
      }),
      makeBuilding({
        id: 12,
        type: 'industrial',
        category: 'highTech',
        stars: 3,
        jobsByStars: [0, 0, 8, 0],
        status: 'demolishing',
      }),
    ];
    const supply = computeVerifiedSupply({ buildings, objects: [] }, BALANCE_CONFIG_V1);
    expect(supply).toEqual({
      'consumerGood:2': 11, // floor(5 × 1.5) + floor(3 × 1.5)
      'officeService:3': 15, // 10 个岗位 × 1.5
      'officeService:4': 8, // 4 个岗位 × 2.0
      'mineral:1': 4, // 4 × 1.2 向下取整
      'agriculture:1': 48, // 2×2 格 × 12
      'agriculture:2': 72, // 3×2 格 × 12
      'highTech:3': 9, // 8 × 1.2 向下取整
    });
  });

  it('有活跃农业科技园时农田供应乘 1.35，农田星级最高计 3★，非活跃科技园不生效', () => {
    const farm = makeBuilding({
      id: 1,
      type: 'agricultural',
      category: 'grain',
      stars: 3,
      jobsByStars: [1, 0, 0, 0],
    });
    const active = computeVerifiedSupply(
      { buildings: [farm], objects: [makeReward('agri_tech_park')] },
      BALANCE_CONFIG_V1,
    );
    expect(active).toEqual({ 'agriculture:3': 64 }); // floor(48 × 13_500 / 10_000)
    const idle = computeVerifiedSupply(
      { buildings: [farm], objects: [makeReward('agri_tech_park', 'constructing')] },
      BALANCE_CONFIG_V1,
    );
    expect(idle).toEqual({ 'agriculture:3': 48 });
    expect(computeVerifiedSupply({ buildings: [], objects: [] }, BALANCE_CONFIG_V1)).toEqual({});
  });

  it('computeBuildingDailySupply 统一计算农田、商场、工业与办公单栋日产量', () => {
    const house = makeHouse(1, [10, 0, 0, 0]);
    const mall = makeCompany(2, 'retail', 'commercial', 2, [6, 6, 0, 0]);
    const factory = makeCompany(3, 'consumerGood', 'industrial', 2, [0, 8, 0, 0]);
    const farm = makeBuilding({
      id: 4,
      type: 'agricultural',
      category: 'grain',
      width: 2,
      depth: 2,
      stars: 1,
      jobsByStars: [1, 0, 0, 0],
    });
    expect(computeBuildingDailySupply(house, 10, false, BALANCE_CONFIG_V1)).toBe(0);
    expect(computeBuildingDailySupply(mall, 12, false, BALANCE_CONFIG_V1)).toBe(
      4 *
        BALANCE_CONFIG_V1.growth.densityMultipliers.low *
        BALANCE_CONFIG_V1.growth.lowDensityBasePerTile.mallServiceCapacityPerDay,
    );
    expect(computeBuildingDailySupply(factory, 5, false, BALANCE_CONFIG_V1)).toBe(7);
    expect(computeBuildingDailySupply(farm, 1, false, BALANCE_CONFIG_V1)).toBe(48);
    expect(computeBuildingDailySupply(farm, 1, true, BALANCE_CONFIG_V1)).toBe(64);
  });
});

describe('安全与正确性复查加固回归测试（#31 缺陷 1–4）', () => {
  const NORMAL_BUDGET = {
    police: 'normal',
    fire: 'normal',
    hospital: 'normal',
    school: 'normal',
  } as const;

  function makeStepReq(
    changes: SyncChanges,
    o: { moneyDelta?: number; expenseReported?: number; clientSentAt?: number } = {},
  ): CitySyncRequest {
    return {
      ...makeRequest(changes),
      moneyDelta: o.moneyDelta ?? 0,
      expenseReported: o.expenseReported ?? 0,
      clientSentAt: o.clientSentAt ?? SERVER_NOW,
    };
  }

  it('缺陷 1a：划低密后 10 秒内试图取消窗口同时改刷高密商业（0 成本铺城攻击）被精准拦截', () => {
    const lowCost = 4 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low;
    const highComCost = 4 * BALANCE_CONFIG_V1.money.zoning.commercialBuildCost.high;
    const undoC = {
      id: 700,
      objectId: 700,
      kind: 'build' as const,
      fromLevel: 0,
      toLevel: 1,
      paid: lowCost,
      startedAt: SERVER_NOW,
      finishAt: SERVER_NOW + 10_000,
      undoUntil: SERVER_NOW + 10_000,
    };
    const b1 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(6),
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
          constructionsUpsert: [undoC],
        }),
        { moneyDelta: -lowCost, expenseReported: lowCost, clientSentAt: SERVER_NOW },
      ),
      serverNow: SERVER_NOW,
      newlyAppliedCredits: [],
    });
    expect(b1.adjustDelta).toBe(0);
    expect(b1.nextVerifiedState.zoneUndoWindows).toHaveLength(1);

    // 攻击：取消 700 窗口但把格子改刷成高密商业而非回退为 none，并宣称退回 lowCost
    const attack = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b1.nextMoney, lastSyncAt: SERVER_NOW },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'commercial', 'high'),
          constructionsCancel: { cancelledIds: [700], clientCancelledBorderConstructionIds: [] },
        }),
        { moneyDelta: lowCost, expenseReported: 0, clientSentAt: SERVER_NOW + 3_000 },
      ),
      serverNow: SERVER_NOW + 3_000,
      newlyAppliedCredits: [],
    });
    expect(attack.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    // 必须零豁免、零退款，全额扣高密商业费
    expect(attack.expectedMaxMoneyDelta).toBe(-highComCost);
    expect(attack.adjustDelta).toBe(-(highComCost + lowCost));
    // 撤销窗口一次性消费销毁，不可重放
    expect(attack.nextVerifiedState.zoneUndoWindows).toHaveLength(0);
  });

  it('缺陷 1b：verifyBaselineRebuild 严禁接受或创建划区撤销窗口（封死云存档无限印钞）', () => {
    const forgedUndo = {
      id: 701,
      objectId: 701,
      kind: 'build' as const,
      fromLevel: 0,
      toLevel: 1,
      paid: 500_000,
      startedAt: SERVER_NOW,
      finishAt: SERVER_NOW + 10_000,
      undoUntil: SERVER_NOW + 10_000,
    };
    const rebuild = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'hash-undo-attack',
        creditsApplied: 0,
        fullChanges: makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
          constructionsUpsert: [forgedUndo],
        }),
      },
      expectedSaveHash: 'hash-undo-attack',
      saveMoney: 1_000_000,
      cityMeta: { level: 6, budgetByService: NORMAL_BUDGET },
      unappliedCredits: [],
      nextSyncSeq: 2,
      serverNow: SERVER_NOW + 1_000,
    });
    expect(rebuild.ok).toBe(true);
    if (!rebuild.ok) return;
    expect(rebuild.audit.reasons).toContain('CONSTRUCTION_REJECTED');
    expect(rebuild.verifiedState.zoneUndoWindows).toEqual([]);
    expect(rebuild.verifiedState.constructions.find((c) => c.id === 701)).toBeUndefined();
  });

  it('缺陷 1c：先划 park/waste 再改刷住宅区无法绕过清林费', () => {
    const terrain = makeFlatTerrain();
    for (let y = 10; y < 12; y++) {
      for (let x = 10; x < 12; x++) {
        setSurface(terrain, x, y, encodeTerrainSurfaceByte(0, true, 0));
      }
    }
    const parkCost = 4 * BALANCE_CONFIG_V1.money.zoning.park.buildCost;
    const b1 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(6),
      request: makeStepReq(makeChanges({ zonePatches: rectPatches([10, 10, 2, 2], 'park') }), {
        moneyDelta: -parkCost,
        expenseReported: parkCost,
        clientSentAt: SERVER_NOW,
      }),
      serverNow: SERVER_NOW,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(b1.adjustDelta).toBe(0);
    expect(b1.nextVerifiedState.paidForestCredit).toBe(0);

    const resCost = 4 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low;
    const forestCost = 4 * BALANCE_CONFIG_V1.money.clearForestPerTile;
    // 企图只付住宅区费不付清林费 -> 必须被截断
    const bypass = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b1.nextMoney, lastSyncAt: SERVER_NOW },
      request: makeStepReq(
        makeChanges({ zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low') }),
        { moneyDelta: -resCost, expenseReported: resCost, clientSentAt: SERVER_NOW + 1_000 },
      ),
      serverNow: SERVER_NOW + 1_000,
      newlyAppliedCredits: [],
      terrain,
    });
    expect(bypass.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    expect(bypass.adjustDelta).toBe(-forestCost);
    expect(bypass.nextVerifiedState.paidForestCredit).toBe(4);
  });

  it('缺陷 1d：空地高密降密（0 元）10 秒内撤销回高密，精确匹配快照豁免升密费且零罚款', () => {
    const highCost = 4 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.high;
    const b1 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(6),
      request: makeStepReq(
        makeChanges({ zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'high') }),
        { moneyDelta: -highCost, expenseReported: highCost, clientSentAt: SERVER_NOW },
      ),
      serverNow: SERVER_NOW,
      newlyAppliedCredits: [],
    });
    expect(b1.adjustDelta).toBe(0);

    // 0 元降密：创建 paid=0 的划区撤销窗口
    const zeroUndo = {
      id: 702,
      objectId: 702,
      kind: 'build' as const,
      fromLevel: 0,
      toLevel: 1,
      paid: 0,
      startedAt: SERVER_NOW + 2_000,
      finishAt: SERVER_NOW + 12_000,
      undoUntil: SERVER_NOW + 12_000,
    };
    const b2 = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b1.nextMoney, lastSyncAt: SERVER_NOW },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
          constructionsUpsert: [zeroUndo],
        }),
        { moneyDelta: 0, expenseReported: 0, clientSentAt: SERVER_NOW + 2_000 },
      ),
      serverNow: SERVER_NOW + 2_000,
      newlyAppliedCredits: [],
    });
    expect(b2.audit.reasons).toEqual([]);
    expect(b2.adjustDelta).toBe(0);
    expect(b2.nextVerifiedState.zoneUndoWindows).toHaveLength(1);

    // 5 秒后撤销降密：精确回退回 high -> 豁免升密差价，零罚款
    const b3 = verifySyncBatch({
      verifiedState: b2.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b2.nextMoney, lastSyncAt: SERVER_NOW + 2_000 },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'high'),
          constructionsCancel: { cancelledIds: [702], clientCancelledBorderConstructionIds: [] },
        }),
        { moneyDelta: 0, expenseReported: 0, clientSentAt: SERVER_NOW + 7_000 },
      ),
      serverNow: SERVER_NOW + 7_000,
      newlyAppliedCredits: [],
    });
    expect(b3.audit.reasons).toEqual([]);
    expect(b3.adjustDelta).toBe(0);
    expect(b3.nextVerifiedState.zoneUndoWindows).toHaveLength(0);
  });

  it('缺陷 2：拦截 baselineRebuild 1 级越级高密/农田、常规凭空新建 vacating 及搬空 120s 超时与衰减夹紧', () => {
    // 2a. baselineRebuild Lv1 注入高密住宅与农田 -> 均被 ZONE_LEVEL_LOCKED 拒绝
    const rebuildLocked = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'hash-lv1-locked',
        creditsApplied: 0,
        fullChanges: makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
          buildingsUpsert: [
            makeBuilding({
              id: 1,
              type: 'residential',
              category: 'residential',
              density: 'high',
              anchorX: 10,
              anchorY: 10,
              residentsByEdu: [40, 0, 0, 0],
            }),
            makeBuilding({
              id: 2,
              type: 'agricultural',
              category: 'grain',
              density: 'low',
              anchorX: 20,
              anchorY: 20,
              status: 'vacating',
              statusSince: SERVER_NOW - 10_000,
              jobsByStars: [1, 0, 0, 0],
            }),
          ],
        }),
      },
      expectedSaveHash: 'hash-lv1-locked',
      saveMoney: 1_000_000,
      cityMeta: { level: 1, budgetByService: NORMAL_BUDGET },
      unappliedCredits: [],
      nextSyncSeq: 2,
      serverNow: SERVER_NOW,
    });
    expect(rebuildLocked.ok).toBe(true);
    if (!rebuildLocked.ok) return;
    expect(rebuildLocked.verifiedState.buildings).toHaveLength(0);
    expect(rebuildLocked.audit.reasons).toContain('ZONE_LEVEL_LOCKED');

    // 2b. 常规同步禁止凭空新建 vacating 建筑
    const fakeVacating = runVerify(
      makeChanges({
        zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
        buildingsUpsert: [
          makeBuilding({
            id: 10,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            status: 'vacating',
            statusSince: SERVER_NOW,
            residentsByEdu: [16, 0, 0, 0],
          }),
        ],
      }),
      { level: 1 },
    );
    expect(findBuilding(fakeVacating, 10)).toBeUndefined();
    expect(fakeVacating.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');

    // 2c. 既有楼转 vacating 后：60 秒剩余时容量按比例夹紧（16 → 8），企图重置 statusSince 无效，120 秒后自动移除
    const activeBatch = runVerify(
      makeChanges({
        zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
        buildingsUpsert: [
          makeBuilding({
            id: 11,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            residentsByEdu: [16, 0, 0, 0],
          }),
        ],
      }),
      { level: 1 },
    );
    const startVacate = verifySyncBatch({
      verifiedState: activeBatch.nextVerifiedState,
      cityMeta: { ...makeMeta(1), money: activeBatch.nextMoney, lastSyncAt: SERVER_NOW },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'none'),
          buildingsUpsert: [
            makeBuilding({
              id: 11,
              type: 'residential',
              category: 'residential',
              anchorX: 10,
              anchorY: 10,
              status: 'vacating',
              statusSince: SERVER_NOW + 1_000,
              residentsByEdu: [16, 0, 0, 0],
            }),
          ],
        }),
        { clientSentAt: SERVER_NOW + 1_000 },
      ),
      serverNow: SERVER_NOW + 1_000,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(startVacate, 11)?.status).toBe('vacating');

    // 60 秒后：上报满编 16 人并企图重置 statusSince = SERVER_NOW + 61_000 -> statusSince 锁死且人口夹紧为 8
    const midVacate = verifySyncBatch({
      verifiedState: startVacate.nextVerifiedState,
      cityMeta: { ...makeMeta(1), money: startVacate.nextMoney, lastSyncAt: SERVER_NOW + 1_000 },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [
            makeBuilding({
              id: 11,
              type: 'residential',
              category: 'residential',
              anchorX: 10,
              anchorY: 10,
              status: 'vacating',
              statusSince: SERVER_NOW + 61_000,
              residentsByEdu: [16, 0, 0, 0],
            }),
          ],
        }),
        { clientSentAt: SERVER_NOW + 61_000 },
      ),
      serverNow: SERVER_NOW + 61_000,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(midVacate, 11)?.statusSince).toBe(SERVER_NOW + 1_000);
    expect(findBuilding(midVacate, 11)?.residentsByEdu).toEqual([8, 0, 0, 0]);
    expect(midVacate.audit.reasons).toContain('BUILDING_RESIDENTS_CAPPED');

    // 满 120 秒（即使不上报任何变更）自动判定搬空到期并移除
    const expiredVacate = verifySyncBatch({
      verifiedState: midVacate.nextVerifiedState,
      cityMeta: { ...makeMeta(1), money: midVacate.nextMoney, lastSyncAt: SERVER_NOW + 61_000 },
      request: makeStepReq(makeChanges({}), { clientSentAt: SERVER_NOW + 121_000 }),
      serverNow: SERVER_NOW + 121_000,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(expiredVacate, 11)).toBeUndefined();
    expect(expiredVacate.nextVerifiedState.totals.totalPopulation).toBe(0);
  });

  it('缺陷 3：0 人口刷 1★/职技院 3★ 工业岗与会展中心单栋 1 岗取整绕过全部被拦截', () => {
    // 3a. 0 人口铺满 1★ 岗位与有职技院时的 3★ 工业岗位 -> 全部归零
    const zeroPopRes = collectReasons();
    const zeroPopOut = capCityJobsByEducation(
      [
        makeCompany(1, 'retail', 'commercial', 1, [12, 0, 0, 0]),
        makeCompany(2, 'consumerGood', 'industrial', 3, [0, 0, 12, 0]),
      ],
      capContext(9, [makeReward('vocational_college')]),
      zeroPopRes.sink,
    );
    expect(zeroPopOut[0]?.jobsByStars).toEqual([0, 0, 0, 0]);
    expect(zeroPopOut[1]?.jobsByStars).toEqual([0, 0, 0, 0]);
    expect(zeroPopRes.reasons).toContain('CITY_JOBS_EDU_CAPPED');

    // 3b. 0 大学生 + 会展中心 + 10 栋各报 1 个 4★ 岗的办公楼 -> bps 精算全归零（消除 floor(1*0.8)=0 漏洞）
    const convCtx = capContext(9, [makeReward('convention_center')]);
    const zeroUniOffices = Array.from({ length: 10 }, (_, i) =>
      makeCompany(10 + i, 'businessService', 'commercial', 4, [0, 0, 0, 1]),
    );
    const convZeroRes = collectReasons();
    const convZeroOut = capCityJobsByEducation(
      [makeHouse(1, [20, 0, 0, 0]), ...zeroUniOffices],
      convCtx,
      convZeroRes.sink,
    );
    const remaining4Star = convZeroOut.slice(1).reduce((s, b) => s + b.jobsByStars[3], 0);
    expect(remaining4Star).toBe(0);
    expect(convZeroRes.reasons).toContain('CITY_JOBS_EDU_CAPPED');

    // 3c. 4 大学生 + 会展中心 + 6 栋各报 1 个 4★ 岗办公楼 -> 精算保留 5 栋（5×8000=40000 ≤ 4×10000）
    const sixOffices = Array.from({ length: 6 }, (_, i) =>
      makeCompany(30 + i, 'fintech', 'commercial', 4, [0, 0, 0, 1]),
    );
    const convExactRes = collectReasons();
    const convExactOut = capCityJobsByEducation(
      [makeHouse(1, [10, 0, 0, 4]), ...sixOffices],
      convCtx,
      convExactRes.sink,
    );
    const kept4Star = convExactOut.slice(1).reduce((s, b) => s + b.jobsByStars[3], 0);
    expect(kept4Star).toBe(5);
    expect(convExactRes.reasons).toContain('CITY_JOBS_EDU_CAPPED');
  });

  it('缺陷 4：verifyBuildingUpsert 按 lotSizes 严格校验占地尺寸，封堵单格矿伪造 16×16 矿产楼', () => {
    const terrain = makeFlatTerrain();
    setSurface(terrain, 20, 20, encodeTerrainSurfaceByte(0, false, TERRAIN_MINERAL.COAL));

    // Lv10 城单格矿尝试伪造 16×16 矿产楼（工业 Lv6+ 最大 6×4）-> BUILDING_FOOTPRINT_INVALID
    const giantMineral = runVerify(
      makeChanges({
        zonePatches: rectPatches([20, 20, 16, 16], 'industrial', 'high'),
        buildingsUpsert: [
          makeBuilding({
            id: 80,
            type: 'industrial',
            category: 'mineral',
            density: 'high',
            anchorX: 20,
            anchorY: 20,
            width: 16,
            depth: 16,
            jobsByStars: [12, 0, 0, 0],
          }),
        ],
      }),
      { level: 10, terrain },
    );
    expect(findBuilding(giantMineral, 80)).toBeUndefined();
    expect(giantMineral.audit.reasons).toContain('BUILDING_FOOTPRINT_INVALID');

    // Lv1 城伪造 4×3 住宅楼（Lv1–2 上限 2×3）被拒绝；Lv6 城允许 4×3 与斜路对调 3×4
    const lv1Oversized = runVerify(
      makeChanges({
        zonePatches: rectPatches([10, 10, 4, 4], 'residential', 'low'),
        buildingsUpsert: [
          makeBuilding({
            id: 81,
            type: 'residential',
            category: 'residential',
            anchorX: 10,
            anchorY: 10,
            width: 4,
            depth: 3,
          }),
        ],
      }),
      { level: 1 },
    );
    expect(findBuilding(lv1Oversized, 81)).toBeUndefined();
    expect(lv1Oversized.audit.reasons).toContain('BUILDING_FOOTPRINT_INVALID');

    const lv6HighCost = 16 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.high;
    const lv6Swapped = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(6),
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 4, 4], 'residential', 'high'),
          buildingsUpsert: [
            makeBuilding({
              id: 82,
              type: 'residential',
              category: 'residential',
              density: 'high',
              anchorX: 10,
              anchorY: 10,
              width: 3,
              depth: 4,
            }),
          ],
        }),
        { moneyDelta: -lv6HighCost, expenseReported: lv6HighCost, clientSentAt: SERVER_NOW },
      ),
      serverNow: SERVER_NOW,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(lv6Swapped, 82)).toBeDefined();
    expect(lv6Swapped.audit.reasons).toEqual([]);
  });

  it('终审修复 1a：vacating→demolishing(119s) 无法恢复满额人口/岗位/出口供应、禁切回 vacating 续命、过 10s 自动移除', () => {
    const t0 = SERVER_NOW;
    const initZones = [
      ...rectPatches([10, 10, 2, 2], 'residential', 'low'),
      ...rectPatches([20, 20, 2, 2], 'industrial', 'low'),
    ];
    const house = makeBuilding({
      id: 301,
      type: 'residential',
      category: 'residential',
      anchorX: 10,
      anchorY: 10,
      residentsByEdu: [4, 12, 0, 0],
      statusSince: t0,
    });
    const factory = makeBuilding({
      id: 302,
      type: 'industrial',
      category: 'consumerGood',
      anchorX: 20,
      anchorY: 20,
      stars: 2,
      jobsByStars: [6, 6, 0, 0],
      statusSince: t0,
    });
    const b0 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(4),
      request: makeStepReq(
        makeChanges({ zonePatches: initZones, buildingsUpsert: [house, factory] }),
        { clientSentAt: t0 },
      ),
      serverNow: t0,
      newlyAppliedCredits: [],
    });
    expect(computeVerifiedSupply(b0.nextVerifiedState, BALANCE_CONFIG_V1)).toEqual({
      'consumerGood:2': 18,
    });

    // t0+1s：清空两栋楼所在分区，双双进入 vacating
    const tVacate = t0 + 1_000;
    const b1 = verifySyncBatch({
      verifiedState: b0.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b0.nextMoney, lastSyncAt: t0 },
      request: makeStepReq(
        makeChanges({
          zonePatches: [
            ...rectPatches([10, 10, 2, 2], 'none'),
            ...rectPatches([20, 20, 2, 2], 'none'),
          ],
          buildingsUpsert: [
            { ...house, status: 'vacating', statusSince: tVacate },
            { ...factory, status: 'vacating', statusSince: tVacate },
          ],
        }),
        { clientSentAt: tVacate },
      ),
      serverNow: tVacate,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(b1, 301)).toMatchObject({ status: 'vacating' });
    expect(findBuilding(b1, 302)).toMatchObject({ status: 'vacating' });
    expect(computeVerifiedSupply(b1.nextVerifiedState, BALANCE_CONFIG_V1)).toEqual({});

    // tVacate+119s（仅剩 1s）：攻击者切 demolishing 并试图报回满额 16 人与 12 岗
    const tDemolish = tVacate + 119_000;
    const b2 = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b1.nextMoney, lastSyncAt: tVacate },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [
            {
              ...house,
              status: 'demolishing',
              statusSince: tDemolish + 999_000,
              residentsByEdu: [4, 12, 0, 0],
            },
            {
              ...factory,
              status: 'demolishing',
              statusSince: tDemolish + 999_000,
              jobsByStars: [6, 6, 0, 0],
            },
          ],
          constructionsUpsert: [
            {
              id: 910,
              objectId: 301,
              kind: 'demolish',
              fromLevel: 0,
              toLevel: 0,
              paid: 0,
              startedAt: tDemolish,
              finishAt: tDemolish + 10_000,
              undoUntil: tDemolish + 10_000,
            },
          ],
        }),
        { clientSentAt: tDemolish },
      ),
      serverNow: tDemolish,
      newlyAppliedCredits: [],
    });
    // statusSince 夹紧到 serverNow；人口/岗位按剩余 1/120 比例夹紧至 1；工厂出口供应仅 1（而非满额 18）
    expect(findBuilding(b2, 301)).toMatchObject({
      status: 'demolishing',
      statusSince: tDemolish,
      residentsByEdu: [1, 0, 0, 0],
    });
    expect(findBuilding(b2, 302)).toMatchObject({
      status: 'demolishing',
      statusSince: tDemolish,
      jobsByStars: [1, 0, 0, 0],
    });
    expect(computeVerifiedSupply(b2.nextVerifiedState, BALANCE_CONFIG_V1)).toEqual({
      'consumerGood:2': 1,
    });
    expect(b2.audit.reasons).toContain('BUILDING_RESIDENTS_CAPPED');
    expect(b2.audit.reasons).toContain('BUILDING_JOBS_CAPPED');

    // tDemolish+5s：企图把住宅由 demolishing 切回 vacating 重置 120s，并把工厂 statusSince 延后且拉满岗位 -> 均被阻断
    const tMid = tDemolish + 5_000;
    const b3 = verifySyncBatch({
      verifiedState: b2.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b2.nextMoney, lastSyncAt: tDemolish },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [
            { ...house, status: 'vacating', statusSince: tMid, residentsByEdu: [4, 12, 0, 0] },
            { ...factory, status: 'demolishing', statusSince: tMid, jobsByStars: [6, 6, 0, 0] },
          ],
        }),
        { clientSentAt: tMid },
      ),
      serverNow: tMid,
      newlyAppliedCredits: [],
    });
    expect(b3.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(findBuilding(b3, 301)).toMatchObject({
      status: 'demolishing',
      statusSince: tDemolish,
      residentsByEdu: [1, 0, 0, 0],
    });
    expect(findBuilding(b3, 302)).toMatchObject({
      statusSince: tDemolish,
      jobsByStars: [1, 0, 0, 0],
    });

    // tDemolish+10s（即使客户端不报 buildingsRemove）：超过 10s 拆除撤销窗自动从 verifiedState 移除，人口/供应归零
    const tExpired = tDemolish + 10_000;
    const b4 = verifySyncBatch({
      verifiedState: b3.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b3.nextMoney, lastSyncAt: tMid },
      request: makeStepReq(makeChanges({}), { clientSentAt: tExpired }),
      serverNow: tExpired,
      newlyAppliedCredits: [],
    });
    expect(b4.nextVerifiedState.buildings).toEqual([]);
    expect(b4.nextVerifiedState.totals.totalPopulation).toBe(0);
    expect(b4.nextVerifiedState.constructions).toEqual([]);
    expect(computeVerifiedSupply(b4.nextVerifiedState, BALANCE_CONFIG_V1)).toEqual({});
  });

  it('终审修复 1b：vacating 超 120s 后禁转 demolishing；verifyBaselineRebuild 清理超时 demolishing 且拒绝无分区 demolishing', () => {
    const t0 = SERVER_NOW;
    const house = makeBuilding({
      id: 310,
      type: 'residential',
      category: 'residential',
      anchorX: 10,
      anchorY: 10,
      residentsByEdu: [16, 0, 0, 0],
      statusSince: t0,
    });
    const b0 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(4),
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
          buildingsUpsert: [house],
        }),
        { clientSentAt: t0 },
      ),
      serverNow: t0,
      newlyAppliedCredits: [],
    });
    const tVacate = t0 + 1_000;
    const b1 = verifySyncBatch({
      verifiedState: b0.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b0.nextMoney, lastSyncAt: t0 },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'none'),
          buildingsUpsert: [{ ...house, status: 'vacating', statusSince: tVacate }],
        }),
        { clientSentAt: tVacate },
      ),
      serverNow: tVacate,
      newlyAppliedCredits: [],
    });
    // 已满 120s 搬空到期时，企图切 demolishing 续 10s -> 直接移除
    const bLate = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b1.nextMoney, lastSyncAt: tVacate },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [{ ...house, status: 'demolishing', statusSince: tVacate + 120_000 }],
        }),
        { clientSentAt: tVacate + 120_000 },
      ),
      serverNow: tVacate + 120_000,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(bLate, 310)).toBeUndefined();

    // verifyBaselineRebuild：超时 10s 的 demolishing 自动清理；无分区的 demolishing 拒绝；有效区内未超时 demolishing 保留并在到期后清理
    const rebuild = verifyBaselineRebuild({
      rebuild: {
        saveHash: 'hash-demolishing-check',
        creditsApplied: 0,
        fullChanges: makeChanges({
          zonePatches: [
            ...rectPatches([10, 10, 2, 2], 'residential', 'low'),
            ...rectPatches([14, 10, 2, 2], 'residential', 'low'),
          ],
          buildingsUpsert: [
            makeBuilding({
              id: 311,
              type: 'residential',
              category: 'residential',
              anchorX: 10,
              anchorY: 10,
              status: 'demolishing',
              statusSince: t0 - 10_000,
              residentsByEdu: [10, 0, 0, 0],
            }),
            makeBuilding({
              id: 312,
              type: 'residential',
              category: 'residential',
              anchorX: 30,
              anchorY: 30,
              status: 'demolishing',
              statusSince: t0 - 1_000,
              residentsByEdu: [10, 0, 0, 0],
            }),
            makeBuilding({
              id: 313,
              type: 'residential',
              category: 'residential',
              anchorX: 14,
              anchorY: 10,
              status: 'demolishing',
              statusSince: t0 - 3_000,
              residentsByEdu: [10, 0, 0, 0],
            }),
          ],
        }),
      },
      expectedSaveHash: 'hash-demolishing-check',
      saveMoney: 1_000_000,
      cityMeta: { level: 4, budgetByService: NORMAL_BUDGET },
      unappliedCredits: [],
      nextSyncSeq: 2,
      serverNow: t0,
    });
    expect(rebuild.ok).toBe(true);
    if (!rebuild.ok) return;
    expect(rebuild.verifiedState.buildings.map((b) => b.id)).toEqual([313]);
    expect(rebuild.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');

    // 7 秒后（statusSince = t0 - 3_000，已满 10s）自动清理 313
    const after7s = verifySyncBatch({
      verifiedState: rebuild.verifiedState,
      cityMeta: { ...makeMeta(4), lastSyncAt: t0 },
      request: makeStepReq(makeChanges({}), { clientSentAt: t0 + 7_000 }),
      serverNow: t0 + 7_000,
      newlyAppliedCredits: [],
    });
    expect(after7s.nextVerifiedState.buildings).toEqual([]);

    // demolish 工单 undoUntil 早于 statusSince + 10s 时，按较早的 undoUntil 到期移除
    const tDem = t0 + 3_000;
    const withEarlyOrder = verifySyncBatch({
      verifiedState: b0.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: b0.nextMoney, lastSyncAt: t0 },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [{ ...house, status: 'demolishing', statusSince: tDem }],
          constructionsUpsert: [
            {
              id: 911,
              objectId: 310,
              kind: 'demolish',
              fromLevel: 0,
              toLevel: 0,
              paid: 0,
              startedAt: t0,
              finishAt: t0 + 10_000,
              undoUntil: t0 + 10_000,
            },
          ],
        }),
        { clientSentAt: tDem },
      ),
      serverNow: tDem,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(withEarlyOrder, 310)?.status).toBe('demolishing');
    const atOrderExpiry = verifySyncBatch({
      verifiedState: withEarlyOrder.nextVerifiedState,
      cityMeta: { ...makeMeta(4), money: withEarlyOrder.nextMoney, lastSyncAt: tDem },
      request: makeStepReq(makeChanges({}), { clientSentAt: t0 + 10_000 }),
      serverNow: t0 + 10_000,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(atOrderExpiry, 310)).toBeUndefined();
    expect(atOrderExpiry.nextVerifiedState.constructions).toEqual([]);
  });

  it('终审修复 2：Lv6 同类分区低密升密高密长出高密楼 B1 后 10s 内撤销且省略 buildingsRemove，服务端自动清理 B1 并保留原低密楼 B0', () => {
    const t0 = SERVER_NOW;
    const lowCost = 8 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low;
    const highCost = 8 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.high;
    const upgradeCost = highCost - lowCost;

    const b0Low = makeBuilding({
      id: 401,
      type: 'residential',
      category: 'residential',
      density: 'low',
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      residentsByEdu: [12, 0, 0, 0],
      statusSince: t0,
    });

    // 1. 初始低密住宅区 (10..13, 10..11) + 原有低密楼 B0 (10..11, 10..11)
    const step0 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(6),
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 4, 2], 'residential', 'low'),
          buildingsUpsert: [b0Low],
        }),
        { moneyDelta: -lowCost, expenseReported: lowCost, clientSentAt: t0 },
      ),
      serverNow: t0,
      newlyAppliedCredits: [],
    });
    expect(step0.adjustDelta).toBe(0);
    expect(findBuilding(step0, 401)?.density).toBe('low');

    // 2. 升密为高密并登记 10s 划区撤销窗口 800
    const tUpgrade = t0 + 1_000;
    const undoWin = {
      id: 800,
      objectId: 800,
      kind: 'build' as const,
      fromLevel: 0,
      toLevel: 1,
      paid: upgradeCost,
      startedAt: tUpgrade,
      finishAt: tUpgrade + 10_000,
      undoUntil: tUpgrade + 10_000,
    };
    const step1 = verifySyncBatch({
      verifiedState: step0.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: step0.nextMoney, lastSyncAt: t0 },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 4, 2], 'residential', 'high'),
          constructionsUpsert: [undoWin],
        }),
        { moneyDelta: -upgradeCost, expenseReported: upgradeCost, clientSentAt: tUpgrade },
      ),
      serverNow: tUpgrade,
      newlyAppliedCredits: [],
    });
    expect(step1.adjustDelta).toBe(0);

    // 3. 在升密区右侧长出高密楼 B1 (12..13, 10..11)
    const tGrow = tUpgrade + 2_000;
    const b1High = makeBuilding({
      id: 402,
      type: 'residential',
      category: 'residential',
      density: 'high',
      anchorX: 12,
      anchorY: 10,
      width: 2,
      depth: 2,
      residentsByEdu: [40, 0, 0, 0],
      statusSince: tGrow,
    });
    const step2 = verifySyncBatch({
      verifiedState: step1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: step1.nextMoney, lastSyncAt: tUpgrade },
      request: makeStepReq(makeChanges({ buildingsUpsert: [b1High] }), { clientSentAt: tGrow }),
      serverNow: tGrow,
      newlyAppliedCredits: [],
    });
    expect(step2.nextVerifiedState.buildings.map((b) => b.id)).toEqual([401, 402]);

    // 4a. 10 秒内撤销升密回低密，且恶意省略 buildingsRemove -> 服务端自动清理 B1，同时完整保留原低密楼 B0
    const tUndo = tUpgrade + 5_000;
    const undoOmitRemove = verifySyncBatch({
      verifiedState: step2.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: step2.nextMoney, lastSyncAt: tGrow },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 4, 2], 'residential', 'low'),
          constructionsCancel: { cancelledIds: [800], clientCancelledBorderConstructionIds: [] },
        }),
        { moneyDelta: upgradeCost, expenseReported: 0, clientSentAt: tUndo },
      ),
      serverNow: tUndo,
      newlyAppliedCredits: [],
    });
    expect(undoOmitRemove.adjustDelta).toBe(0);
    expect(undoOmitRemove.nextVerifiedState.buildings.map((b) => b.id)).toEqual([401]);
    expect(findBuilding(undoOmitRemove, 401)?.residentsByEdu).toEqual([12, 0, 0, 0]);
    expect(findBuilding(undoOmitRemove, 402)).toBeUndefined();

    // 4b. 即使攻击者在撤销同批试图把 B1 改报为 vacating 续命 -> 同样被拒绝并清理 B1，保留 B0
    const undoTryVacate = verifySyncBatch({
      verifiedState: step2.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: step2.nextMoney, lastSyncAt: tGrow },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 4, 2], 'residential', 'low'),
          buildingsUpsert: [{ ...b1High, status: 'vacating', statusSince: tUndo }],
          constructionsCancel: { cancelledIds: [800], clientCancelledBorderConstructionIds: [] },
        }),
        { moneyDelta: upgradeCost, expenseReported: 0, clientSentAt: tUndo },
      ),
      serverNow: tUndo,
      newlyAppliedCredits: [],
    });
    expect(undoTryVacate.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(undoTryVacate.nextVerifiedState.buildings.map((b) => b.id)).toEqual([401]);
    expect(findBuilding(undoTryVacate, 402)).toBeUndefined();
  });

  it('脱离分区搬空与拆除禁止原地升密，且脱离分区拆除按权威 prev 容量衰减夹紧', () => {
    const t0 = SERVER_NOW;
    const lowHouse = makeBuilding({
      id: 501,
      type: 'residential',
      category: 'residential',
      density: 'low',
      anchorX: 10,
      anchorY: 10,
      residentsByEdu: [16, 0, 0, 0],
      statusSince: t0,
    });
    const b0 = verifySyncBatch({
      verifiedState: createEmptyVerifiedState(),
      cityMeta: makeMeta(6),
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'residential', 'low'),
          buildingsUpsert: [lowHouse],
        }),
        { clientSentAt: t0 },
      ),
      serverNow: t0,
      newlyAppliedCredits: [],
    });

    // 清空分区同时篡改 vacating 为高密 -> 拒绝（BUILDING_OUTSIDE_ZONE），保留原低密态
    const tVacate = t0 + 1_000;
    const clearAndTamperVacating = verifySyncBatch({
      verifiedState: b0.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b0.nextMoney, lastSyncAt: t0 },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'none'),
          buildingsUpsert: [
            {
              ...lowHouse,
              density: 'high',
              status: 'vacating',
              statusSince: tVacate,
              residentsByEdu: [48, 0, 0, 0],
            },
          ],
        }),
        { clientSentAt: tVacate },
      ),
      serverNow: tVacate,
      newlyAppliedCredits: [],
    });
    expect(clearAndTamperVacating.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(findBuilding(clearAndTamperVacating, 501)).toMatchObject({
      density: 'low',
      status: 'active',
    });

    // 正常清空分区并进入低密 vacating
    const b1 = verifySyncBatch({
      verifiedState: b0.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b0.nextMoney, lastSyncAt: t0 },
      request: makeStepReq(
        makeChanges({
          zonePatches: rectPatches([10, 10, 2, 2], 'none'),
          buildingsUpsert: [{ ...lowHouse, status: 'vacating', statusSince: tVacate }],
        }),
        { clientSentAt: tVacate },
      ),
      serverNow: tVacate,
      newlyAppliedCredits: [],
    });
    expect(findBuilding(b1, 501)).toMatchObject({ density: 'low', status: 'vacating' });

    // 搬空过半（60s/120s）：在 vacating 态与 vacating -> demolishing 态篡改高密均被拒绝
    const tHalf = tVacate + 60_000;
    const tamperVacating = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b1.nextMoney, lastSyncAt: tVacate },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [
            {
              ...lowHouse,
              density: 'high',
              status: 'vacating',
              statusSince: tVacate,
              residentsByEdu: [32, 0, 0, 0],
            },
          ],
        }),
        { clientSentAt: tHalf },
      ),
      serverNow: tHalf,
      newlyAppliedCredits: [],
    });
    expect(tamperVacating.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(findBuilding(tamperVacating, 501)).toMatchObject({
      density: 'low',
      status: 'vacating',
      residentsByEdu: [8, 0, 0, 0],
    });

    const tamperDemolishing = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b1.nextMoney, lastSyncAt: tVacate },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [
            {
              ...lowHouse,
              density: 'high',
              status: 'demolishing',
              statusSince: tHalf,
              residentsByEdu: [16, 0, 0, 0],
            },
          ],
        }),
        { clientSentAt: tHalf },
      ),
      serverNow: tHalf,
      newlyAppliedCredits: [],
    });
    expect(tamperDemolishing.audit.reasons).toContain('BUILDING_OUTSIDE_ZONE');
    expect(findBuilding(tamperDemolishing, 501)).toMatchObject({
      density: 'low',
      status: 'vacating',
      residentsByEdu: [8, 0, 0, 0],
    });

    // 正常低密 vacating -> demolishing：严格按权威 prev 容量（16）的一半衰减夹紧至 8
    const normalDemolishing = verifySyncBatch({
      verifiedState: b1.nextVerifiedState,
      cityMeta: { ...makeMeta(6), money: b1.nextMoney, lastSyncAt: tVacate },
      request: makeStepReq(
        makeChanges({
          buildingsUpsert: [
            {
              ...lowHouse,
              density: 'low',
              status: 'demolishing',
              statusSince: tHalf,
              residentsByEdu: [16, 0, 0, 0],
            },
          ],
        }),
        { clientSentAt: tHalf },
      ),
      serverNow: tHalf,
      newlyAppliedCredits: [],
    });
    expect(normalDemolishing.audit.reasons).not.toContain('BUILDING_OUTSIDE_ZONE');
    expect(normalDemolishing.audit.reasons).toContain('BUILDING_RESIDENTS_CAPPED');
    expect(findBuilding(normalDemolishing, 501)).toMatchObject({
      density: 'low',
      status: 'demolishing',
      residentsByEdu: [8, 0, 0, 0],
    });

    // 直接校验 clampDetachedDemolishingCapacity：即便入参 b 密度偏高，仍以权威 prev 基准容量（16）计算衰减上限
    const directClips = collectReasons();
    const prevVacating: SyncBuilding = { ...lowHouse, status: 'vacating', statusSince: tVacate };
    const tamperedCandidate: SyncBuilding = {
      ...lowHouse,
      density: 'high',
      status: 'demolishing',
      statusSince: tHalf,
      residentsByEdu: [16, 0, 0, 0],
    };
    const clamped = clampDetachedDemolishingCapacity(
      tamperedCandidate,
      prevVacating,
      tHalf,
      BALANCE_CONFIG_V1,
      directClips.sink,
    );
    expect(clamped?.residentsByEdu).toEqual([8, 0, 0, 0]);
    expect(directClips.reasons).toContain('BUILDING_RESIDENTS_CAPPED');
  });
});
