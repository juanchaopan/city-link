import type { RoadGrade, SyncChanges } from '@city-link/protocol';
import {
  addRoadSegment,
  getRoadSegment,
  listRoadSegments,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertRailSegment,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createBuildController } from './build-controller';
import {
  type CitySimSession,
  createCitySimSession,
  type SimFrameStepResult,
} from './city-sim-bridge';

const START_MS = 10_000;
/** 比造一小段路的工期长得多。 */
const LONG_AFTER_MS = 10_000_000;

function createSession(): CitySimSession {
  return createCitySimSession({
    terrain: {
      size: SIM_MAP_SIZE,
      heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)),
      surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE),
    },
    enableHourlyPipeline: false,
    level: 8,
    money: 100_000_000,
  });
}

/** 从 (x0, 10) 到 (x1, 10) 的一排格子。 */
function row(x0: number, x1: number): number[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => tileIndexOf(x0 + i, 10, SIM_MAP_SIZE));
}

function addRow(session: CitySimSession, grade: RoadGrade, x0: number, x1: number): number {
  return addRoadSegment(session.getState(), { grade, elevated: false, tiles: row(x0, x1) });
}

function roadIds(session: CitySimSession): number[] {
  return listRoadSegments(session.getState()).map(({ id }) => id);
}

function syncChangesOf(step: SimFrameStepResult): Partial<SyncChanges> {
  if (!step.syncChanges) throw new Error('这一帧没有要上报的改动');
  return step.syncChanges;
}

function dirtyChunksOf(step: SimFrameStepResult): number[][] {
  return step.dirtyChunks.map(({ cx, cy }) => [cx, cy]);
}

function sorted(tiles: readonly number[]): number[] {
  return [...tiles].sort((a, b) => a - b);
}

describe('整理路和铁轨之后的上报与重画', () => {
  it('先后画的两条路完工后合成一条，同一批里报消失的段和合成的段', () => {
    const session = createSession();
    let nowMs = START_MS;
    const controller = createBuildController({
      session,
      syncController: { enqueueLocalChanges: vi.fn() },
      nowMs: () => nowMs,
    });
    controller.selectTool('two_lane');
    for (const [from, to] of [
      [10, 15],
      [15, 20],
    ] as const) {
      controller.beginStroke(from, 10);
      controller.updateStroke(to, 10);
      controller.endStroke();
      expect(controller.confirmPreview(nowMs).ok).toBe(true);
      nowMs += LONG_AFTER_MS;
      session.stepFrame(nowMs);
    }
    const moneyBefore = session.getState().money;
    const idsBefore = roadIds(session);
    expect(idsBefore).toHaveLength(2);

    const changes = syncChangesOf(session.stepFrame(nowMs + 1_000));
    const idsAfter = roadIds(session);
    expect(idsAfter).toHaveLength(1);
    expect(changes.roadsUpsert?.map(({ id }) => id)).toEqual(idsAfter);
    expect(changes.roadsUpsert?.map(({ tiles }) => sorted(tiles))).toEqual([row(10, 20)]);
    expect(changes.roadsRemove).toEqual(idsBefore.filter((id) => !idsAfter.includes(id)));
    expect(session.getState().money).toBe(moneyBefore);
    expect(session.getRenderSnapshot().roads.map(({ id }) => id)).toEqual(idsAfter);
    expect(session.stepFrame(nowMs + 2_000).syncChanges).toBeNull();
  });

  it('合成的一条跨两个分块时，两个分块都重画', () => {
    const session = createSession();
    addRow(session, 'two_lane', 10, 15);
    addRow(session, 'two_lane', 16, 20);
    rebuildRoadGridAndGraph(session.getState());
    expect(dirtyChunksOf(session.stepFrame(START_MS))).toEqual([
      [0, 0],
      [1, 0],
    ]);
  });

  it('只有一格又压在高一级路上的段消失时，报删除并重画那一格', () => {
    const session = createSession();
    const wide = addRow(session, 'four_lane', 10, 20);
    const single = addRow(session, 'two_lane', 20, 20);
    rebuildRoadGridAndGraph(session.getState());
    session.getRenderSnapshot();

    const step = session.stepFrame(START_MS);
    expect(getRoadSegment(session.getState(), single)).toBeUndefined();
    expect(roadIds(session)).toEqual([wide]);
    expect(step.syncChanges).toEqual({ roadsRemove: [single] });
    expect(dirtyChunksOf(step)).toEqual([[1, 0]]);
  });

  it('铁轨合成一条时也报消失的段和合成的段', () => {
    const session = createSession();
    upsertRailSegment(session.getState(), { id: 1, tiles: row(10, 15), length: 6 });
    upsertRailSegment(session.getState(), { id: 2, tiles: row(15, 20), length: 6 });

    const changes = syncChangesOf(session.stepFrame(START_MS));
    expect(changes.railsRemove).toEqual([2]);
    expect(changes.railsUpsert?.map(({ id }) => id)).toEqual([1]);
    expect(changes.railsUpsert?.map(({ tiles }) => sorted(tiles))).toEqual([row(10, 20)]);
  });
});
