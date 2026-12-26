import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createBuildController } from '../../game/build-controller';
import type { BuildSyncBatchInput } from '../../game/build-sync-input';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createForestTerrain, makeHouse, rectTiles } from '../../game/honest-player-test-kit';
import type { BuildHostRuntime } from './build-host-runtime';
import { absorbHudDelta, stepSimForFrame } from './build-host-sim';

const NOW = 100_000;

/** 一座十字路口上有住宅、正在换环岛的城，和收集上报内容的假队列。 */
function createConvertingHost() {
  const simSession = createCitySimSession({
    terrain: createForestTerrain(),
    money: 10_000_000,
    level: 8,
    enableHourlyPipeline: false,
  });
  const state = simSession.getState();
  for (const tiles of [rectTiles([30, 40], [50, 40]), rectTiles([40, 30], [40, 50])]) {
    addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles });
  }
  upsertBuilding(state, makeHouse(9_000, [41, 41]));
  rebuildRoadGridAndGraph(state);
  const controller = createBuildController({ session: simSession, nowMs: () => NOW });
  const centerTile = tileIndexOf(40, 40, SIM_MAP_SIZE);
  const conversion = controller.toggleBuiltIntersectionKind(centerTile, NOW);
  if (!conversion.ok) throw new Error(conversion.errorCode);

  const batches: BuildSyncBatchInput[] = [];
  const rt = {
    simSession,
    syncSink: {
      enqueueLocalChanges: (input: BuildSyncBatchInput) => {
        batches.push(input);
      },
    },
    frozenSim: false,
    syncedNonEmptySim: true,
    mapView: null,
  } as unknown as BuildHostRuntime;
  return { rt, controller, batches, constructionId: conversion.createdConstructionIds[0] };
}

describe('每帧把模拟的结果交给同步队列', () => {
  it('路拆掉、换路口跟着取消时，先马上上报取消和退款，再报拆掉的路', () => {
    const { rt, controller, batches, constructionId } = createConvertingHost();
    controller.selectTool('demolish');
    controller.selectDemolishRect({ x0: 40, y0: 30, x1: 40, y1: 50 });
    expect(controller.confirmDemolish(NOW).ok).toBe(true);
    stepSimForFrame(rt, NOW + 10_000, () => undefined);
    expect(batches).toEqual([]);

    // 剩 109 秒，退 545 元
    stepSimForFrame(rt, NOW + 11_000, () => undefined);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatchObject({
      moneyDelta: 54_500,
      flushImmediately: true,
      changes: { constructionsCancel: { cancelledIds: [constructionId] } },
    });
    expect(batches[1]?.changes?.roadsRemove?.length).toBeGreaterThan(0);
  });

  it('纯人口增长产生整点经验时优先走 recordLocalXpAccrual（否则退回 enqueueLocalChanges）并标脏本地存档', () => {
    const runWithSink = (withDedicatedHook: boolean) => {
      const simSession = createCitySimSession({
        terrain: createForestTerrain(),
        money: 2_000_000,
        level: 1,
        enableHourlyPipeline: true,
        creditHourlyTax: false,
        debitHourlyMaintenance: false,
        frameBudgetMs: 1_000,
      });
      const state = simSession.getState();
      addRoadSegment(state, {
        grade: 'two_lane',
        elevated: false,
        tiles: rectTiles([30, 40], [45, 40]),
      });
      // 纯住宅有人口但无雇主，同时禁用了税收与维护扣费，确保本小时只有纯人口经验增量
      const house = makeHouse(9_100, [32, 41]);
      house.residentsByEdu = [40, 0, 0, 0];
      upsertBuilding(state, house);
      upsertFacility(state, {
        id: 9_201,
        kind: 'utility_plant',
        subtype: 'power',
        level: 1,
        anchorX: 36,
        anchorY: 41,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: 0,
        finishAt: 0,
      });
      upsertFacility(state, {
        id: 9_202,
        kind: 'utility_plant',
        subtype: 'water',
        level: 1,
        anchorX: 39,
        anchorY: 41,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: 0,
        finishAt: 0,
      });
      rebuildRoadGridAndGraph(state);

      const batches: BuildSyncBatchInput[] = [];
      const xpCalls: number[] = [];
      const markDirty = vi.fn();
      const rt = {
        simSession,
        syncSink: {
          enqueueLocalChanges: (input: BuildSyncBatchInput) => {
            batches.push(input);
          },
          ...(withDedicatedHook
            ? {
                recordLocalXpAccrual: (xpDelta: number) => {
                  xpCalls.push(xpDelta);
                },
              }
            : {}),
          saveManager: { markDirty },
        },
        frozenSim: false,
        syncedNonEmptySim: true,
        mapView: null,
      } as unknown as BuildHostRuntime;

      stepSimForFrame(rt, NOW, () => undefined);
      stepSimForFrame(rt, NOW + 60_000, () => undefined);
      return { batches, xpCalls, markDirty };
    };

    const dedicated = runWithSink(true);
    expect(dedicated.xpCalls.length).toBe(1);
    expect(dedicated.xpCalls[0]).toBeGreaterThan(0);
    expect(dedicated.markDirty).toHaveBeenCalled();

    const fallback = runWithSink(false);
    const xpBatch = fallback.batches.find((b) => (b.xpDelta ?? 0) > 0);
    expect(xpBatch?.xpDelta).toBeGreaterThan(0);
    expect(fallback.markDirty).toHaveBeenCalled();
  });

  it('absorbHudDelta 回传模拟最新 xp、xpTotal、canLevelUp 与负净收入状态', () => {
    const simSession = createCitySimSession({
      terrain: createForestTerrain(),
      money: 2_000_000,
      level: 1,
      enableHourlyPipeline: false,
    });
    const lv2Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    const rt = {
      simSession,
      frozenSim: false,
      lastKnownSimMoney: 2_000_000,
      lastKnownSimPopulation: 0,
      lastKnownSimSatisfaction: 'normal',
      lastKnownSimXp: 0,
      lastKnownSimXpTotal: 0,
      lastKnownSimCanLevelUp: false,
      lastKnownSimNetIncomeNegative: false,
      initialLivePopSynced: false,
      initialLiveEconomySynced: true,
      cityState: {
        city: { level: 1, xp: 0, xpTotal: 0 },
        money: 2_000_000,
        displayMoney: 2_000_000,
        logicalMoney: 2_000_000,
        population: 0,
        satisfactionTier: 'normal',
        canLevelUp: false,
        netIncomeNegative: false,
      },
    } as unknown as BuildHostRuntime;

    const state = simSession.getState();
    state.xpTotal = lv2Threshold;
    state.xp = lv2Threshold;
    state.recentHourlyLedger.push({
      gameHour: 1,
      residentialTax: 100,
      commercialTax: 0,
      industrialTax: 0,
      agriculturalTax: 0,
      toll: 0,
      roads: 500,
      rail: 0,
      transit: 0,
      utilities: 0,
      publicServices: 0,
      wasteAndPark: 0,
      rewardBuildings: 0,
      endMoney: 1_999_600,
    });

    const delta = absorbHudDelta(rt, simSession.getRenderSnapshot(NOW));
    expect(delta).toMatchObject({
      xp: lv2Threshold,
      xpTotal: lv2Threshold,
      canLevelUp: true,
      netIncomeNegative: true,
    });
    expect(rt.cityState.city.xp).toBe(lv2Threshold);
    expect(rt.cityState.city.xpTotal).toBe(lv2Threshold);
    expect(rt.cityState.canLevelUp).toBe(true);
    expect(rt.cityState.netIncomeNegative).toBe(true);
  });
});
