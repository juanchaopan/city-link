import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { stepDailyBuildingEvaluation } from './building-growth';
import { mergeAndSortJobAssignments } from './job-rows';
import {
  beginJobMatchingSession,
  computeCityPopulationSummary,
  isJobMatchingSessionValid,
  stepDailyJobSwitch,
  stepEducationAdvance,
  stepJobMatching,
  stepJobMatchingAssignSlice,
  stepJobMatchingTierPath,
  stepPopulationMoveInOut,
} from './population-sim';
import { rebuildRoadGridAndGraph } from './road-graph';
import { ensureBuildingRuntime, runMultiSourceRoadDijkstra } from './sim-helpers';
import {
  addRoadSegment,
  createCitySimState,
  markJobAssignmentsDirty,
  removeBuilding,
  removeRoadSegment,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';

function makeRoadTiles(x0: number, y0: number, len: number): number[] {
  const tiles: number[] = [];
  for (let i = 0; i < len; i++) tiles.push(tileIndexOf(x0 + i, y0));
  return tiles;
}

function makeHouse(
  id: number,
  x: number,
  y: number,
  residentsByEdu: [number, number, number, number],
): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: x,
    anchorY: y,
    width: 4,
    depth: 3,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'high', // cap = 12 * 4 * 4 = 192
    stars: 1,
    residentsByEdu,
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeFactory(spec: {
  id: number;
  x: number;
  y: number;
  stars: number;
  jobsByStars: [number, number, number, number];
  type?: 'industrial' | 'commercial';
}): SyncBuilding {
  const type = spec.type ?? 'industrial';
  return {
    id: spec.id,
    type,
    anchorX: spec.x,
    anchorY: spec.y,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: type === 'industrial' ? 'consumerGood' : 'businessService',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: spec.stars,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: spec.jobsByStars,
    status: 'active',
    statusSince: 0,
  };
}

function makeFacility(
  id: number,
  kind: SyncFacilityObject['kind'],
  subtype: string,
  x: number,
  y: number,
): SyncFacilityObject {
  return {
    id,
    kind,
    subtype,
    level: 1,
    anchorX: x,
    anchorY: y,
    width: 3,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

describe('population-sim', () => {
  it('搬进搬出按满意度分流，人才中心提高新居民学历，很差满意度优先扣未分配再扣在岗', () => {
    const state = createCitySimState({ level: 7 });
    addRoadSegment(state, {
      id: 1000,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(48, 49, 10),
    });
    rebuildRoadGridAndGraph(state);
    upsertBuilding(state, makeHouse(1, 10, 10, [0, 0, 0, 0]));
    upsertBuilding(state, makeHouse(2, 16, 10, [50, 0, 0, 0]));
    upsertBuilding(state, { ...makeHouse(3, 22, 10, [0, 0, 0, 0]), status: 'constructing' });
    upsertBuilding(state, { ...makeHouse(4, 28, 10, [40, 0, 0, 0]), status: 'vacating' });

    const h1 = state.buildings.get(1);
    const h2 = state.buildings.get(2);
    const h3 = state.buildings.get(3);
    const h4 = state.buildings.get(4);
    if (!h1 || !h2 || !h3 || !h4) throw new Error('missing houses');
    ensureBuildingRuntime(state, h1).satisfaction = 800; // 很好 -> 28%
    ensureBuildingRuntime(state, h2).satisfaction = 100; // 很差 -> 搬走 8% = 4 人
    upsertFacility(state, makeFacility(90, 'reward_building', 'talent_center', 50, 50));

    // 2 号宅 48 人在岗，2 人未分配 -> 搬走 4 人应先扣 2 未分配、再扣 2 在岗
    state.jobAssignments = [
      {
        residentialId: 2,
        employerId: 500,
        edu: 0,
        count: 48,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];

    const res = stepPopulationMoveInOut(state, 7);
    expect(res.movedIn).toBeGreaterThan(40);
    expect(res.movedOut).toBe(4);
    // 人才中心转移后高学历比例应含中学与大学
    expect(h1.residentsByEdu[2] + h1.residentsByEdu[3]).toBeGreaterThan(25);
    // 2 号宅剩余 46 人且就业表剩余 46 人
    expect(h2.residentsByEdu[0]).toBe(46);
    expect(state.jobAssignments[0]?.count).toBe(46);
    // constructing 与 vacating 不搬进新居民
    expect(h3.residentsByEdu).toEqual([0, 0, 0, 0]);
    expect(h4.residentsByEdu[0]).toBe(40);
  });

  it('三段升学严格顺序推进并受全城上限（含图书馆 +5% 与加速）约束，升学拆分合并就业分配行', () => {
    const state = createCitySimState({ level: 6 });
    addRoadSegment(state, {
      id: 1000,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 14, 24),
    });
    addRoadSegment(state, {
      id: 1001,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(24, 24, 10),
    });
    rebuildRoadGridAndGraph(state);
    upsertBuilding(state, makeHouse(1, 10, 10, [100, 100, 100, 0]));
    upsertBuilding(state, makeHouse(2, 16, 10, [100, 100, 100, 0]));
    // 全员在岗于同一雇主，验证升学后拆组并合并
    state.jobAssignments = [
      {
        residentialId: 1,
        employerId: 50,
        edu: 0,
        count: 100,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
      {
        residentialId: 1,
        employerId: 50,
        edu: 1,
        count: 100,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
      {
        residentialId: 1,
        employerId: 50,
        edu: 2,
        count: 100,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];
    upsertFacility(state, makeFacility(10, 'public_service', 'elementarySchool', 12, 12));
    upsertFacility(state, makeFacility(11, 'public_service', 'middleSchool', 12, 15));
    upsertFacility(state, makeFacility(12, 'reward_building', 'university', 25, 25));

    // 无图书馆先跑 1 小时
    const adv1 = stepEducationAdvance(state);
    expect(adv1.toElementary).toBeGreaterThan(0);
    expect(adv1.toMiddle).toBeGreaterThan(0);
    expect(adv1.toUniversity).toBeGreaterThan(0);

    // 验证 1 号宅就业行总人数不变（仍为 300）且已出现 edu=3 行
    const h1Rows = state.jobAssignments.filter((r) => r.residentialId === 1);
    const h1Employed = h1Rows.reduce((s, r) => s + r.count, 0);
    expect(h1Employed).toBe(300);
    expect(h1Rows.some((r) => r.edu === 3 && r.count > 0)).toBe(true);

    // 测中学全城上限：无图书馆 70% 上限 vs 有图书馆 75% 上限
    const capState = createCitySimState({ level: 6 });
    addRoadSegment(capState, {
      id: 1000,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 14, 16),
    });
    addRoadSegment(capState, {
      id: 1001,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(18, 19, 8),
    });
    rebuildRoadGridAndGraph(capState);
    upsertBuilding(capState, makeHouse(1, 10, 10, [0, 300, 700, 0])); // 已达 70% 中学上限
    upsertFacility(capState, makeFacility(10, 'public_service', 'elementarySchool', 12, 12));
    upsertFacility(capState, makeFacility(11, 'public_service', 'middleSchool', 12, 15));
    expect(stepEducationAdvance(capState).toMiddle).toBe(0);

    upsertFacility(capState, makeFacility(12, 'reward_building', 'library', 20, 20));
    expect(stepEducationAdvance(capState).toMiddle).toBeGreaterThan(0);

    // 未连路的学校与大学不得触发升学
    const disconnectedState = createCitySimState({ level: 6 });
    upsertBuilding(disconnectedState, makeHouse(1, 10, 10, [100, 100, 100, 0]));
    upsertFacility(
      disconnectedState,
      makeFacility(10, 'public_service', 'elementarySchool', 12, 12),
    );
    upsertFacility(disconnectedState, makeFacility(11, 'public_service', 'middleSchool', 12, 15));
    upsertFacility(disconnectedState, makeFacility(12, 'reward_building', 'university', 25, 25));
    expect(stepEducationAdvance(disconnectedState)).toEqual({
      toElementary: 0,
      toMiddle: 0,
      toUniversity: 0,
    });
  });

  it('找工作支持 1.5 倍已有雇主优先、每宅 8 雇主上限、降档匹配与职业技术学院放宽 3★ 工业岗', () => {
    const state = createCitySimState({ level: 5 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 60),
    });
    rebuildRoadGridAndGraph(state);

    // 住宅在 x=20
    upsertBuilding(state, makeHouse(1, 20, 17, [10, 0, 0, 0]));
    // 已有雇主在 x=26（距离 6），新更近雇主在 x=24（距离 4）：6 <= 4 * 1.5 = 6 -> 优先进已有雇主！
    upsertBuilding(
      state,
      makeFactory({ id: 10, x: 26, y: 21, stars: 1, jobsByStars: [20, 0, 0, 0] }),
    );
    upsertBuilding(
      state,
      makeFactory({ id: 11, x: 24, y: 21, stars: 1, jobsByStars: [20, 0, 0, 0] }),
    );
    state.jobAssignments = [
      { residentialId: 1, employerId: 10, edu: 0, count: 5, transitRatioBps: 0, commuteMinutes: 5 },
    ];

    stepJobMatching(state);
    // 剩余 5 人应优先并入已有雇主 10
    expect(state.jobAssignments).toHaveLength(1);
    expect(state.jobAssignments[0]?.employerId).toBe(10);
    expect(state.jobAssignments[0]?.count).toBe(10);

    // 每宅 8 雇主上限测试
    const capState = createCitySimState({ level: 5 });
    addRoadSegment(capState, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 60),
    });
    rebuildRoadGridAndGraph(capState);
    upsertBuilding(capState, makeHouse(1, 10, 17, [10, 0, 0, 0]));
    for (let i = 0; i < 10; i++) {
      upsertBuilding(
        capState,
        makeFactory({ id: 100 + i, x: 10 + i * 3, y: 21, stars: 1, jobsByStars: [1, 0, 0, 0] }),
      );
    }
    const capMatch = stepJobMatching(capState);
    expect(capMatch.newlyMatched).toBe(8);
    expect(capMatch.remainingUnemployed).toBe(2);

    // 职业技术学院放宽：小学学历填 3★ 工业岗
    const vocState = createCitySimState({ level: 5 });
    addRoadSegment(vocState, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 20),
    });
    rebuildRoadGridAndGraph(vocState);
    upsertBuilding(vocState, makeHouse(1, 10, 17, [0, 5, 0, 0]));
    upsertBuilding(
      vocState,
      makeFactory({
        id: 20,
        x: 14,
        y: 21,
        stars: 3,
        jobsByStars: [0, 0, 5, 0],
        type: 'industrial',
      }),
    );
    expect(stepJobMatching(vocState).newlyMatched).toBe(0);

    upsertFacility(vocState, makeFacility(30, 'reward_building', 'vocational_college', 20, 21));
    expect(stepJobMatching(vocState).newlyMatched).toBe(5);
  });

  it('每日 id%24 轮转执行屈才换岗（15%）与长通勤换岗（>45 分钟，20%）并汇总 C3 人口数据', () => {
    const state = createCitySimState({ level: 5 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 80),
    });
    rebuildRoadGridAndGraph(state);

    // 住宅 id=24 (slot=0)：20 名中学学历在 1★ 工厂屈才，20 名 1★ 居民长通勤（60 分钟）
    upsertBuilding(state, makeHouse(24, 10, 17, [20, 0, 20, 0]));
    upsertBuilding(
      state,
      makeFactory({ id: 100, x: 80, y: 21, stars: 1, jobsByStars: [50, 0, 0, 0] }),
    ); // 远处 1★ 厂
    upsertBuilding(
      state,
      makeFactory({ id: 101, x: 12, y: 21, stars: 1, jobsByStars: [20, 0, 0, 0] }),
    ); // 近处 1★ 厂（通勤 1 分钟）
    upsertBuilding(
      state,
      makeFactory({ id: 102, x: 16, y: 21, stars: 3, jobsByStars: [0, 0, 20, 0] }),
    ); // 3★ 厂

    state.jobAssignments = [
      {
        residentialId: 24,
        employerId: 100,
        edu: 2,
        count: 20,
        transitRatioBps: 0,
        commuteMinutes: 20,
      },
      {
        residentialId: 24,
        employerId: 100,
        edu: 0,
        count: 20,
        transitRatioBps: 0,
        commuteMinutes: 60,
      },
    ];

    // 非本槽位不触发
    expect(stepDailyJobSwitch(state, 1)).toEqual({
      switchedUnderemployed: 0,
      switchedLongCommute: 0,
    });

    // 本槽位 slot=0 触发：屈才换 15% = 3 人进 102，长通勤换 20% = 4 人进 101
    const sw = stepDailyJobSwitch(state, 0);
    expect(sw.switchedUnderemployed).toBe(3);
    expect(sw.switchedLongCommute).toBe(4);
    expect(state.jobAssignments.find((r) => r.employerId === 102)?.count).toBe(3);
    expect(state.jobAssignments.find((r) => r.employerId === 101)?.count).toBe(4);

    const summary = computeCityPopulationSummary(state, 5, undefined, 35);
    expect(summary.totalPopulation).toBe(40);
    expect(summary.populationDelta1h).toBe(5);
    expect(summary.starCap).toBe(3);
    expect(summary.byStar).toHaveLength(3);
    expect(summary.filledJobs).toBe(40);
    expect(summary.unemployedCount).toBe(0);
  });

  it('OPEN_JOBS_MASK_CACHE 按版本判失效（>256 栋楼释放岗位立即可招），原地升星失效建筑索引与就业缓存', () => {
    const state = createCitySimState({ level: 5 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 240),
    });
    rebuildRoadGridAndGraph(state);

    // 放置 260 栋楼（>256 触发缓存路径）：240 栋小宅 + 20 栋满员 1★ 工厂（全部连通同一路网）
    addRoadSegment(state, {
      id: 2,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 25, 240),
    });
    addRoadSegment(state, {
      id: 3,
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 20),
        tileIndexOf(10, 21),
        tileIndexOf(10, 22),
        tileIndexOf(10, 23),
        tileIndexOf(10, 24),
        tileIndexOf(10, 25),
      ],
    });
    rebuildRoadGridAndGraph(state);
    for (let i = 0; i < 240; i++) {
      upsertBuilding(state, {
        ...makeHouse(10 + i, 12 + (i % 120) * 2, i < 120 ? 18 : 26, [1, 0, 0, 0]),
        width: 2,
        depth: 2,
        density: 'low',
      });
    }
    for (let j = 0; j < 20; j++) {
      upsertBuilding(
        state,
        makeFactory({ id: 500 + j, x: 12 + j * 4, y: 21, stars: 1, jobsByStars: [12, 0, 0, 0] }),
      );
    }
    // 全部 240 人先填满 240 个岗位，缓存 openTierMask === 0
    for (let i = 0; i < 240; i++) {
      state.jobAssignments.push({
        residentialId: 10 + i,
        employerId: 500 + Math.trunc(i / 12),
        edu: 0,
        count: 1,
        transitRatioBps: 0,
        commuteMinutes: 5,
      });
    }
    markJobAssignmentsDirty(state);
    expect(stepJobMatching(state).newlyMatched).toBe(0);

    // 移除第 0 条就业行并递增版本（不替换数组引用也不改楼宇集合）-> 必须立即招到人
    state.jobAssignments.splice(0, 1);
    markJobAssignmentsDirty(state);
    expect(stepJobMatching(state).newlyMatched).toBe(1);

    // Item 4：>256 栋楼场景下原地升星（stars 1->2）须失效 BuildingDenseIndex.nonZeroJobStarMask 与 JOB_CACHE
    const terrain = {
      size: 256,
      heights: new Uint8Array(257 * 257).fill(1),
      surface: new Uint8Array(256 * 256).fill(TERRAIN_SURFACE.LAND),
    };
    const empId = 504; // 504 % 24 = 0
    const emp = state.buildings.get(empId);
    const res24 = state.buildings.get(24); // 24 % 24 = 0
    if (!emp || !res24) throw new Error('missing buildings');
    res24.residentsByEdu = [0, 10, 0, 0];
    state.jobAssignments.push({
      residentialId: 24,
      employerId: 500,
      edu: 1,
      count: 9,
      transitRatioBps: 0,
      commuteMinutes: 10,
    });
    markJobAssignmentsDirty(state);
    const empTile = tileIndexOf(emp.anchorX, emp.anchorY);
    state.waterMask[empTile] = 1;
    state.powerMask[empTile] = 1;
    state.localMarketSnapshot.buildingEffectiveStarBps.set(empId, 10_000);
    state.simTime = 2_000;
    const evalRes = stepDailyBuildingEvaluation(state, {
      terrain,
      cityLevel: 5,
      hourSlot: 0,
      simNowMs: 2_000_000,
    });
    expect(evalRes.upgradedStarIds).toContain(empId);
    emp.status = 'active';
    state.buildingStatusVersion += 1;
    const sw = stepDailyJobSwitch(state, 0);
    expect(sw.switchedUnderemployed).toBeGreaterThan(0);
  });

  it('跨帧找工作会话在帧间删楼或路网变化时安全中止且不写脏行；demolishing 可招工；u32 就业键无碰撞', () => {
    const state = createCitySimState({ level: 5 });
    const r1 = addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 30),
    });
    const r2 = addRoadSegment(state, {
      id: 2,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(25, 15, 10),
    });
    rebuildRoadGridAndGraph(state);

    upsertBuilding(state, makeHouse(10, 12, 17, [8, 0, 0, 0]));
    upsertBuilding(
      state,
      makeFactory({ id: 20, x: 16, y: 21, stars: 1, jobsByStars: [8, 0, 0, 0] }),
    );
    const { session } = beginJobMatchingSession(state);
    expect(session).not.toBeNull();
    if (!session) return;
    expect(isJobMatchingSessionValid(session)).toBe(true);

    // 帧间删除路段重建更小的路网并删除雇主楼 -> 续跑绝不越界崩溃也不写入已删雇主
    removeRoadSegment(state, r2);
    rebuildRoadGridAndGraph(state);
    removeBuilding(state, 20);
    expect(isJobMatchingSessionValid(session)).toBe(false);
    stepJobMatchingTierPath(session, 0);
    stepJobMatchingAssignSlice(session, 0, 1);
    expect(session.aborted).toBe(true);
    expect(state.jobAssignments.some((r) => r.employerId === 20)).toBe(false);
    expect(r1).toBe(1);

    // relaxNode 越界保护：传入超范围 nodeA/nodeB 不崩溃
    const dij = runMultiSourceRoadDijkstra(state.roadGraph, [
      { sourceId: 1, segmentId: 1, pos: 0, nodeA: 99_999, distA: 0, nodeB: -5, distB: 0 },
    ]);
    expect(dij.dist.length).toBe(state.roadGraph.nodeCount);

    // demolishing 雇主仍可招工，vacating 雇主不招工
    upsertBuilding(state, {
      ...makeFactory({ id: 30, x: 16, y: 21, stars: 1, jobsByStars: [4, 0, 0, 0] }),
      status: 'demolishing',
    });
    upsertBuilding(state, {
      ...makeFactory({ id: 31, x: 20, y: 21, stars: 1, jobsByStars: [4, 0, 0, 0] }),
      status: 'vacating',
    });
    const m = stepJobMatching(state);
    expect(m.newlyMatched).toBe(4);
    expect(state.jobAssignments.every((r) => r.employerId === 30)).toBe(true);

    // mergeAndSortJobAssignments 全范围 u32 ID 无键碰撞
    const merged = mergeAndSortJobAssignments([
      {
        residentialId: 1,
        employerId: 1_048_577,
        edu: 0,
        count: 3,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
      { residentialId: 2, employerId: 1, edu: 0, count: 4, transitRatioBps: 0, commuteMinutes: 6 },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.count).toBe(3);
    expect(merged[1]?.count).toBe(4);
  });
});
