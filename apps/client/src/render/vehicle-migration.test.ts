import { describe, expect, it } from 'vitest';
import { type Point, sketch, snapshotRoads, star, tileAt } from './road-test-kit';
import { buildStreets, CENTER, parkAtLine } from './street-test-kit';
import type { StreetLane, StreetNetwork } from './street-types';
import { holdChangedCrossings, migrateVehicles } from './vehicle-migration';

const START = tileAt(...CENTER);

const streetTo = (length: number): StreetNetwork =>
  buildStreets(snapshotRoads([sketch('two_lane', [0, 0], [length, 0])], CENTER));

function laneOf(network: StreetNetwork): StreetLane {
  const lane = network.findRunAt(START + 1, START + 2)?.lanes[0];
  if (!lane) throw new Error('没有路');
  return lane;
}

describe('路网换了以后挪车', () => {
  it('路变短以后，脚下还有路的车留在原处，其余的留不下', () => {
    const lane = laneOf(streetTo(12));
    const far = parkAtLine(lane, null);
    const near = parkAtLine(lane, null);
    near.at = 30;
    const network = streetTo(6);
    const lost = migrateVehicles([far, near], network);
    expect(lost.map(({ vehicle }) => vehicle)).toEqual([far]);
    expect(laneOf(network).vehicles).toEqual([near]);
    expect(near.lane).toBe(laneOf(network));
    expect(near.at).toBeCloseTo(30, 1);
  });

  it('两辆车挨得太近时后面的留不下，也不再占着车道', () => {
    const lane = laneOf(streetTo(12));
    const front = parkAtLine(lane, null);
    const rear = parkAtLine(lane, null);
    rear.at -= 2 * rear.halfLength + 0.5;
    const network = streetTo(12);
    const lost = migrateVehicles([rear, front], network);
    expect(lost.map(({ vehicle }) => vehicle)).toEqual([rear]);
    expect(laneOf(network).vehicles).toEqual([front]);
  });

  it('换成环岛的路口等原来的车淡出再放行，没变的路口照常放行', () => {
    const FAR: Point = [12, 0];
    const roads = [
      ...star([0, 2, 4, 6]),
      sketch('two_lane', [6, 0], [18, 0]),
      sketch('two_lane', [12, -6], [12, 6]),
    ];
    const before = buildStreets(snapshotRoads(roads, CENTER));
    const after = buildStreets(snapshotRoads(roads, CENTER, [[0, 0]]));
    const vehicle = parkAtLine(laneOf(before), null);
    const crossingAt = ({ crossings }: StreetNetwork, [x, y]: Point): number | undefined =>
      crossings.get(`junction-${String(tileAt(CENTER[0] + x, CENTER[1] + y))}`)?.opensAtMs;
    const pose = { x: 0, y: 0, angle: 0 };
    holdChangedCrossings(before, after, {
      lost: [{ vehicle, pose, crossingKey: undefined }],
      untilMs: 800,
    });
    expect(crossingAt(after, [0, 0])).toBe(800);
    expect(crossingAt(after, FAR)).toBe(Number.NEGATIVE_INFINITY);
  });
});
