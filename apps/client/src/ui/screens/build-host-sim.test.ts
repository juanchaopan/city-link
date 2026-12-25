import {
  addRoadSegment,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createBuildController } from '../../game/build-controller';
import type { BuildSyncBatchInput } from '../../game/build-sync-input';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createForestTerrain, makeHouse, rectTiles } from '../../game/honest-player-test-kit';
import type { BuildHostRuntime } from './build-host-runtime';
import { stepSimForFrame } from './build-host-sim';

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
});
