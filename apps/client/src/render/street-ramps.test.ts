import { describe, expect, it } from 'vitest';
import { tilesToWorldPath } from './path-geometry';
import { createFlatTerrain, snapshotRoads, star, tileAt } from './road-test-kit';
import { buildStreets, CENTER, createFleet, describeOverlaps, drive } from './street-test-kit';
import type { StreetNetwork, StreetRun } from './street-types';
import type { TrafficLinkPath } from './traffic-paths';

const DRIVE_MS = 90_000;

/** 从路口那一格往北伸出去的匝道，两个方向都有车。 */
function linkRampAtJunction(): TrafficLinkPath {
  const [x, y] = CENTER;
  const tiles = Uint16Array.from([0, 1, 2, 3, 4, 5].map((i) => tileAt(x, y - i)));
  return {
    tiles,
    points: tilesToWorldPath(createFlatTerrain(), tiles, () => 0),
    level: 'smooth',
    forward: 900,
    backward: 900,
    capacity: 2_000,
  };
}

/** 丁字路口空着的一面接匝道。 */
const buildJunctionWithRamp = (): StreetNetwork =>
  buildStreets(snapshotRoads(star([0, 2, 4]), CENTER), { extraLinks: [linkRampAtJunction()] });

const isRamp = ({ nodeKeys }: StreetRun): boolean => nodeKeys.length === 0;

describe('匝道直接接在路口那一格上', () => {
  it('从匝道来的车能开去路口的每条路，每条路上的车也能开进匝道', () => {
    const { runs } = buildJunctionWithRamp();
    const inbound = runs.filter(({ end }) => end?.control === 'signal');
    expect(inbound).toHaveLength(4);
    for (const run of inbound) {
      const exits = run.end?.exitsOf(run).map((exit) => exit.run) ?? [];
      expect(exits).toHaveLength(3);
      expect(exits.some(isRamp)).toBe(!isRamp(run));
    }
  });

  it('匝道来的车没有灯，也不停在路口里等', () => {
    const { runs } = buildJunctionWithRamp();
    const ramp = runs.find((run) => isRamp(run) && run.end?.control === 'signal');
    const [from] = ramp?.lanes ?? [];
    if (!ramp?.end || !from) throw new Error('匝道没有接上路口');
    for (const { run } of ramp.end.exitsOf(ramp)) {
      const [to] = run.lanes;
      if (!to) throw new Error('路上没有车道');
      const { light, pocketFront } = ramp.end.movementBetween(from, to);
      expect(light).toBeNull();
      expect(pocketFront).toBeNull();
    }
  });

  it('车从匝道开进路口再开出去，也从路口开进匝道，没有车碰上', () => {
    const fleet = createFleet(buildJunctionWithRamp());
    const ways = new Set<string>();
    const problems: string[] = [];
    drive(fleet, DRIVE_MS, () => {
      for (const { phase, movement } of fleet.vehicles) {
        if (phase !== 'crossing' || !movement) continue;
        ways.add([movement.from.run, movement.to.run].map(isRamp).join('>'));
      }
      problems.push(...describeOverlaps(fleet.vehicles));
    });
    expect([...ways].sort()).toEqual(['false>false', 'false>true', 'true>false']);
    expect(problems).toEqual([]);
  });
});
