import { describe, expect, it } from 'vitest';
import type { RoadLeg } from './road-network';
import { planShape, ROAD_SHAPES } from './road-test-kit';
import {
  type ApproachSignal,
  greenRemainingAt,
  lightColorAt,
  type LightWindow,
  listSignalLegs,
  planSignalCycle,
} from './signal-cycle';
import { CENTER, shapeOf } from './street-test-kit';

const SECOND = 1_000;
const STAGE = 7 * SECOND;
const SIGNAL_SHAPES = ROAD_SHAPES.filter(({ isRoundabout }) => !isRoundabout);

type Cycle = ReadonlyMap<RoadLeg, ApproachSignal>;

function cyclesOf(name: string): Cycle[] {
  const plan = planShape(shapeOf(name), CENTER);
  return plan.network.junctions.map((junction) => planSignalCycle(listSignalLegs(plan, junction)));
}

function cycleOf(name: string): Cycle {
  const [cycle, ...others] = cyclesOf(name);
  if (!cycle || others.length > 0) throw new Error(`${name}应该正好有一个路口`);
  return cycle;
}

const windowsOf = ({ through, left }: ApproachSignal): LightWindow[] =>
  left ? [through, left] : [through];

/** 每个方向的灯在某一秒的颜色，方向从东开始顺时针编号。 */
function colorsAt(name: string, seconds: number): Record<number, string> {
  return Object.fromEntries(
    [...cycleOf(name)].map(([{ direction }, signal]) => [
      direction,
      windowsOf(signal)
        .map((light) => lightColorAt(light, seconds * SECOND))
        .join('+'),
    ]),
  );
}

/** 同一段放行的进路朝哪些方向。 */
function listStageDirections(cycle: Cycle): number[][] {
  const starts = new Set([...cycle.values()].map(({ through }) => through.startMs));
  return [...starts].map((start) =>
    [...cycle].flatMap(([{ direction }, { through }]) =>
      through.startMs === start ? [direction] : [],
    ),
  );
}

/** 某一刻亮绿或亮黄的灯，分别属于哪几段放行。 */
function listOpenStages(windows: readonly LightWindow[], timeMs: number): number[] {
  const open = windows.filter((light) => lightColorAt(light, timeMs) !== 'red');
  return [...new Set(open.map(({ startMs }) => startMs))];
}

describe('红绿灯的周期', () => {
  it('两车道十字 14 秒一轮：相对的两条一起绿 4 秒、黄 1 秒，再四面都红 2 秒', () => {
    const eastWest = { 0: 'green', 4: 'green', 2: 'red', 6: 'red' };
    const northSouth = { 0: 'red', 4: 'red', 2: 'green', 6: 'green' };
    const allRed = { 0: 'red', 4: 'red', 2: 'red', 6: 'red' };
    expect(colorsAt('十字', 0)).toEqual(eastWest);
    expect(colorsAt('十字', 3.9)).toEqual(eastWest);
    expect(colorsAt('十字', 4)).toEqual({ ...allRed, 0: 'yellow', 4: 'yellow' });
    expect(colorsAt('十字', 5)).toEqual(allRed);
    expect(colorsAt('十字', 6.9)).toEqual(allRed);
    expect(colorsAt('十字', 7)).toEqual(northSouth);
    expect(colorsAt('十字', 11)).toEqual({ ...allRed, 2: 'yellow', 6: 'yellow' });
    expect(colorsAt('十字', 14)).toEqual(eastWest);
  });

  it('四车道十字 28 秒一轮：每组先直行和右转，再左转', () => {
    const allRed = { 0: 'red+red', 4: 'red+red', 2: 'red+red', 6: 'red+red' };
    expect(colorsAt('四车道十字', 0)).toEqual({ ...allRed, 0: 'green+red', 4: 'green+red' });
    expect(colorsAt('四车道十字', 7)).toEqual({ ...allRed, 0: 'red+green', 4: 'red+green' });
    expect(colorsAt('四车道十字', 14)).toEqual({ ...allRed, 2: 'green+red', 6: 'green+red' });
    expect(colorsAt('四车道十字', 21)).toEqual({ ...allRed, 2: 'red+green', 6: 'red+green' });
    expect(colorsAt('四车道十字', 28)).toEqual(colorsAt('四车道十字', 0));
  });

  it('只有四车道的那一组多一段左转', () => {
    for (const [{ kind }, { through, left }] of cycleOf('四车道接两车道')) {
      expect(through.cycleMs).toBe(3 * STAGE);
      expect(left !== null).toBe(kind === 'four_lane');
    }
  });

  it('不成对的进路单独放行', () => {
    const stages = listStageDirections(cycleOf('丁字'));
    expect(stages.map((directions) => directions.length).sort()).toEqual([1, 2]);
  });

  it.each(['隔 1 格合并', '相邻合并'])('%s：整个大路口共用一个周期', (name) => {
    const cycle = cycleOf(name);
    expect(cycle.size).toBe(shapeOf(name).approachCount);
    expect(new Set([...cycle.values()].map(({ through }) => through.cycleMs)).size).toBe(1);
  });

  it.each(SIGNAL_SHAPES)('$name：不同段放行的灯从不同时亮绿或黄，每段都轮得到', ({ name }) => {
    for (const cycle of cyclesOf(name)) {
      const windows = [...cycle.values()].flatMap(windowsOf);
      const cycleMs = windows[0]?.cycleMs ?? 0;
      const seen = new Set<number>();
      for (let timeMs = 0; timeMs < cycleMs; timeMs += 100) {
        const stages = listOpenStages(windows, timeMs);
        expect(stages.length).toBeLessThanOrEqual(1);
        stages.forEach((stage) => seen.add(stage));
      }
      expect(seen).toEqual(new Set(windows.map(({ startMs }) => startMs)));
      expect(cycleMs).toBe(seen.size * STAGE);
    }
  });

  it.each(SIGNAL_SHAPES)('$name：一起放行的只有正对面的两条进路', ({ name }) => {
    const stages = cyclesOf(name).flatMap(listStageDirections);
    for (const [first = 0, second = first + 4, ...others] of stages) {
      expect(others).toEqual([]);
      expect(Math.abs(first - second)).toBe(4);
    }
  });

  it('绿灯剩下的时间倒数到 0', () => {
    const light = { cycleMs: 14_000, startMs: 7_000 };
    expect(greenRemainingAt(light, 7_000)).toBe(4_000);
    expect(greenRemainingAt(light, 10_500)).toBe(500);
    expect(greenRemainingAt(light, 11_000)).toBe(0);
    expect(greenRemainingAt(light, 0)).toBe(0);
  });
});
