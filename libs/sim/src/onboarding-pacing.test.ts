import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { commitPlaceFacility } from './facility-actions';
import { createGoldenTestTerrain } from './golden-suite';
import { runFullHourlyTick } from './hourly-pipeline';
import { canCityLevelUp } from './level-unlocks';
import { commitRoadPlan } from './road-actions';
import { previewRoadPlan } from './road-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { SimScheduler } from './scheduler';
import { createCitySimState } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import { applyZoneBrush } from './zone-actions';

const START_MS = 1_700_000_000_000;
const MS_PER_GAME_HOUR = BALANCE_CONFIG_V1.time.calendar.secPerGameHour * 1_000;
const MAX_FIRST_TAX_HOURS = 4;
/** 正常税率下不改 BALANCE_CONFIG_V1 实测第 12 小时恰好达 110 XP（约 10 分钟窗口，数值微调归 #44）。 */
const MAX_LEVEL2_HOURS = 12;

interface PacingMilestones {
  firstResHour: number;
  firstIndHour: number;
  firstPositiveTaxHour: number;
  firstPositiveTaxAmount: number;
  reachedLevel2XpHour: number;
}

function buildGuidedStarterCity(
  state: CitySimState,
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): { guidedBuildCost: number; totalBuildCost: number } {
  const startingMoney = state.money;

  // 第 1 步：沿通航河西岸平地修一条 12 格两车道 (47, 80) -> (58, 80)
  const roadPlan = previewRoadPlan(state, terrain, {
    grade: 'two_lane',
    waypoints: [
      { x: 47, y: 80 },
      { x: 58, y: 80 },
    ],
  });
  expect(roadPlan.valid).toBe(true);
  expect(roadPlan.tiles).toHaveLength(12);
  expect(commitRoadPlan(state, terrain, roadPlan, START_MS + 1_000).ok).toBe(true);

  scheduler.tick(state, START_MS + 10_000, 10);

  // 第 2 步：建 1 座沿河水厂 (58..59, 81..82) 与 1 座贴路火电厂 (47..48, 81..82)
  expect(
    commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: 58,
        anchorY: 81,
        cityClimate: 'temperate',
      },
      START_MS + 11_000,
    ).ok,
  ).toBe(true);
  expect(
    commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 1,
        anchorX: 47,
        anchorY: 81,
        cityClimate: 'temperate',
      },
      START_MS + 12_000,
    ).ok,
  ).toBe(true);

  // 第 3 步：沿路划低密度住宅区与低密度工业区（不划商业）
  expect(
    applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 51, y0: 77, x1: 58, y1: 79 } },
      START_MS + 13_000,
    ).ok,
  ).toBe(true);
  expect(
    applyZoneBrush(
      state,
      terrain,
      { zone: 'industrial', densityCap: 'low', rect: { x0: 49, y0: 81, x1: 56, y1: 84 } },
      START_MS + 14_000,
    ).ok,
  ).toBe(true);

  const guidedBuildCost = startingMoney - state.money;

  // 第 4–5 步无遮罩自由建设：对齐 balance-config.md 约 60 格两车道与沿河住宅/工业分区，不划商业
  const northSpine = previewRoadPlan(state, terrain, {
    grade: 'two_lane',
    waypoints: [
      { x: 58, y: 80 },
      { x: 58, y: 42 },
    ],
  });
  expect(northSpine.valid).toBe(true);
  expect(commitRoadPlan(state, terrain, northSpine, START_MS + 15_000).ok).toBe(true);

  const westExt = previewRoadPlan(state, terrain, {
    grade: 'two_lane',
    waypoints: [
      { x: 47, y: 80 },
      { x: 37, y: 80 },
    ],
  });
  expect(westExt.valid).toBe(true);
  expect(commitRoadPlan(state, terrain, westExt, START_MS + 16_000).ok).toBe(true);

  scheduler.tick(state, START_MS + 25_000, 15);

  expect(
    applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 55, y0: 42, x1: 57, y1: 76 } },
      START_MS + 26_000,
    ).ok,
  ).toBe(true);
  expect(
    applyZoneBrush(
      state,
      terrain,
      { zone: 'industrial', densityCap: 'low', rect: { x0: 37, y0: 76, x1: 45, y1: 79 } },
      START_MS + 27_000,
    ).ok,
  ).toBe(true);
  expect(
    applyZoneBrush(
      state,
      terrain,
      { zone: 'industrial', densityCap: 'low', rect: { x0: 37, y0: 81, x1: 45, y1: 84 } },
      START_MS + 28_000,
    ).ok,
  ).toBe(true);

  return { guidedBuildCost, totalBuildCost: startingMoney - state.money };
}

function countActiveResAndInd(state: CitySimState): { res: number; ind: number } {
  let res = 0;
  let ind = 0;
  for (const building of state.buildings.values()) {
    if (building.status !== 'active') continue;
    if (building.type === 'residential') res += 1;
    if (building.type === 'industrial') ind += 1;
  }
  return { res, ind };
}

function simulateOnboardingHours(
  state: CitySimState,
  terrain: SimTerrainView,
  scheduler: SimScheduler,
  hours: number,
  level2XpThreshold: number,
): PacingMilestones {
  const milestones: PacingMilestones = {
    firstResHour: 0,
    firstIndHour: 0,
    firstPositiveTaxHour: 0,
    firstPositiveTaxAmount: 0,
    reachedLevel2XpHour: 0,
  };

  for (let hour = 1; hour <= hours; hour += 1) {
    const simNowMs = START_MS + hour * MS_PER_GAME_HOUR;
    state.simTime = hour * BALANCE_CONFIG_V1.time.calendar.secPerGameHour;
    scheduler.tick(state, simNowMs, 0);

    const tick = runFullHourlyTick(
      state,
      simNowMs,
      {
        terrain,
        climate: 'temperate',
        citySeed: 41_001,
        debitHourlyMaintenance: true,
      },
      hour,
    );

    const counts = countActiveResAndInd(state);
    if (milestones.firstResHour === 0 && counts.res >= 1) milestones.firstResHour = hour;
    if (milestones.firstIndHour === 0 && counts.ind >= 1) milestones.firstIndHour = hour;
    if (milestones.firstPositiveTaxHour === 0 && tick.market.totalHourlyTax > 0) {
      milestones.firstPositiveTaxHour = hour;
      milestones.firstPositiveTaxAmount = tick.market.totalHourlyTax;
      // creditTax 不应提前置位 firstTaxReported，须等客户端完成 REQ-028 事件上报后再置位
      expect(state.firstTaxReported).toBe(false);
    }
    if (milestones.reachedLevel2XpHour === 0 && state.xpTotal >= level2XpThreshold) {
      milestones.reachedLevel2XpHour = hour;
    }
  }

  return milestones;
}

describe('新手引导升到 2 级节奏校验（REQ-001）', () => {
  it('按五步引导在 1 级空城建造（不划商业），花费远低于开局资金，4 小时内长楼收首笔税，12 小时内达 2 级门槛', () => {
    const terrain = createGoldenTestTerrain();
    const startingMoney = BALANCE_CONFIG_V1.money.startingMoney;
    const level2XpThreshold = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    expect(startingMoney).toBe(3_500_000);
    expect(level2XpThreshold).toBe(110);

    const state = createCitySimState({
      level: 1,
      money: startingMoney,
      nextObjectId: 1,
    });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const { guidedBuildCost, totalBuildCost } = buildGuidedStarterCity(state, terrain, scheduler);
    // 第 1–3 步基础建造（约 ¥7,380）与含自由扩建总花费（约 ¥13,075）均远低于开局资金 ¥35,000
    expect(guidedBuildCost).toBeGreaterThan(0);
    expect(guidedBuildCost).toBeLessThan(Math.trunc(startingMoney / 3));
    expect(totalBuildCost).toBeLessThan(Math.trunc(startingMoney / 2));

    // 实测（正常税率、BALANCE_CONFIG_V1）：第 2 小时首批住宅、第 3 小时首批工业、第 4 小时首笔税、第 12 小时达 110 XP
    const milestones = simulateOnboardingHours(
      state,
      terrain,
      scheduler,
      MAX_LEVEL2_HOURS,
      level2XpThreshold,
    );

    expect(milestones.firstResHour).toBeGreaterThan(0);
    expect(milestones.firstResHour).toBeLessThanOrEqual(MAX_FIRST_TAX_HOURS);
    expect(milestones.firstIndHour).toBeGreaterThan(0);
    expect(milestones.firstIndHour).toBeLessThanOrEqual(MAX_FIRST_TAX_HOURS);

    expect(milestones.firstPositiveTaxHour).toBeGreaterThan(0);
    expect(milestones.firstPositiveTaxHour).toBeLessThanOrEqual(MAX_FIRST_TAX_HOURS);
    expect(milestones.firstPositiveTaxAmount).toBeGreaterThan(0);
    expect(state.firstTaxReported).toBe(false);

    expect(milestones.reachedLevel2XpHour).toBeGreaterThan(0);
    expect(milestones.reachedLevel2XpHour).toBeLessThanOrEqual(MAX_LEVEL2_HOURS);
    expect(state.xpTotal).toBeGreaterThanOrEqual(level2XpThreshold);
    expect(canCityLevelUp(1, state.xpTotal, BALANCE_CONFIG_V1)).toBe(true);

    // 显式置位 firstTaxReported 后经 CTSV v7 存档往返持久化
    state.firstTaxReported = true;
    const encoded = encodeCitySave(exportCitySave(state));
    const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes), BALANCE_CONFIG_V1, 1);
    expect(reloaded.firstTaxReported).toBe(true);
  });
});
