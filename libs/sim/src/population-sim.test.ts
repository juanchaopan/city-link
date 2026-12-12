import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  computeCityPopulationSummary,
  stepDailyJobSwitch,
  stepEducationAdvance,
  stepJobMatching,
  stepPopulationMoveInOut,
} from './population-sim';
import { rebuildRoadGridAndGraph } from './road-graph';
import { ensureBuildingRuntime } from './sim-helpers';
import { addRoadSegment, createCitySimState, upsertBuilding, upsertFacility } from './sim-state';
import { tileIndexOf } from './terrain-view';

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
    upsertBuilding(capState, makeHouse(1, 10, 10, [0, 300, 700, 0])); // 已达 70% 中学上限
    upsertFacility(capState, makeFacility(10, 'public_service', 'elementarySchool', 12, 12));
    upsertFacility(capState, makeFacility(11, 'public_service', 'middleSchool', 12, 15));
    expect(stepEducationAdvance(capState).toMiddle).toBe(0);

    upsertFacility(capState, makeFacility(12, 'reward_building', 'library', 20, 20));
    expect(stepEducationAdvance(capState).toMiddle).toBeGreaterThan(0);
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
});
