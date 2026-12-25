import { describe, expect, it } from 'vitest';
import { commitWaiting, findLaneHead, requestGrant, revokeOnRed } from './crossing-control';
import { type RoadShape, star, tileAt } from './road-test-kit';
import {
  buildStreets,
  CENTER,
  describeOverlaps,
  parkAtLine,
  shapeOf,
  snapshotShape,
  STEP_MS,
} from './street-test-kit';
import type { StreetLane, StreetNetwork, StreetRun, StreetVehicle } from './street-types';
import { measureRoom, moveVehicle, positionOnMovement } from './vehicle-motion';
import { MIN_GAP, STOP_LINE_GAP, VEHICLE_LENGTH } from './vehicle-spec';

type Side = 'east' | 'south' | 'west' | 'north';
const SIDE_STEP: Readonly<Record<Side, readonly [dx: number, dy: number]>> = {
  east: [1, 0],
  south: [0, 1],
  west: [-1, 0],
  north: [0, -1],
};

const RING_SHAPE: RoadShape = {
  name: '四岔环岛',
  roads: star([0, 2, 4, 6]),
  approachCount: 4,
  isRoundabout: true,
};

/** 一边的路：朝路口开的，或者从路口开出来的。 */
function armRun(network: StreetNetwork, side: Side, heading: 'in' | 'out'): StreetRun {
  const [dx, dy] = SIDE_STEP[side];
  const far = tileAt(CENTER[0] + dx * 5, CENTER[1] + dy * 5);
  const near = tileAt(CENTER[0] + dx * 4, CENTER[1] + dy * 4);
  const run = heading === 'in' ? network.findRunAt(far, near) : network.findRunAt(near, far);
  if (!run) throw new Error('这一边没有路');
  return run;
}

/** 在车道最后面再排一辆车。 */
function queueOnLane(lane: StreetLane, next: StreetRun | null): StreetVehicle {
  const queued = lane.vehicles.length;
  const vehicle = parkAtLine(lane, next);
  vehicle.at -= queued * (2 * vehicle.halfLength + MIN_GAP);
  return vehicle;
}

/** 在一边的停车线后面排队的车，都要开去另一边。 */
function queueCars(
  network: StreetNetwork,
  [from, to]: readonly [Side, Side],
  count: number,
): StreetVehicle[] {
  const run = armRun(network, from, 'in');
  const next = armRun(network, to, 'out');
  const isLeft = run.end?.exitsOf(run).find((exit) => exit.run === next)?.turn === 'left';
  const lane = run.lanes[isLeft ? run.lanes.length - 1 : 0];
  if (!lane) throw new Error('路上没有车道');
  return Array.from({ length: count }, () => queueOnLane(lane, next));
}

function queueCar(network: StreetNetwork, ...way: readonly [Side, Side]): StreetVehicle {
  const [car] = queueCars(network, way, 1);
  if (!car) throw new Error('没有车');
  return car;
}

/** 从 `fromMs` 开到 `toMs`，每一步都没有车碰上。 */
function runCars(
  vehicles: readonly StreetVehicle[],
  [fromMs, toMs]: readonly [number, number],
  onStep: () => void = () => undefined,
): void {
  for (let timeMs = fromMs + STEP_MS; timeMs <= toMs; timeMs += STEP_MS) {
    for (const vehicle of vehicles) {
      revokeOnRed(vehicle, timeMs);
      commitWaiting(vehicle, timeMs);
      if (vehicle.phase !== 'road' || findLaneHead(vehicle.lane) !== vehicle) continue;
      requestGrant(vehicle, timeMs, STEP_MS);
    }
    for (const vehicle of vehicles) moveVehicle(vehicle, STEP_MS);
    expect(describeOverlaps(vehicles)).toEqual([]);
    onStep();
  }
}

const cross = (): StreetNetwork => buildStreets(snapshotShape(shapeOf('十字')));

/** 在这条路上开，不占着路口。 */
const isOnRoad = ({ phase, lane }: StreetVehicle, run: StreetRun): boolean =>
  lane.run === run && phase === 'road';

describe('红绿灯路口', () => {
  it('红灯时停在停车线后面，绿灯时开过去', () => {
    const network = cross();
    const cars = queueCars(network, ['south', 'north'], 2);
    runCars(cars, [0, 6_900], () => {
      for (const { lane, at, halfLength } of cars) {
        expect(at + halfLength).toBeLessThanOrEqual(lane.path.length - STOP_LINE_GAP.outer + 0.01);
      }
    });
    runCars(cars, [6_900, 11_000]);
    const exit = armRun(network, 'north', 'out');
    expect(cars.every((car) => isOnRoad(car, exit))).toBe(true);
  });

  it('变灯以后已经过线的车走完，没过线的停在停车线后面', () => {
    const network = cross();
    const cars = queueCars(network, ['west', 'east'], 10);
    runCars(cars, [2_000, 7_000]);
    const [entry, exit] = [armRun(network, 'west', 'in'), armRun(network, 'east', 'out')];
    const passed = cars.filter((car) => isOnRoad(car, exit));
    const waiting = cars.filter((car) => isOnRoad(car, entry));
    expect(passed.length).toBeGreaterThan(1);
    expect(waiting.length).toBeGreaterThan(1);
    expect(passed.length + waiting.length).toBe(cars.length);
  });

  it('两车道左转开到路口中间等对面过完，变灯时走完，后面的车在停车线后面等', () => {
    const network = cross();
    const [left, behind] = queueCars(network, ['west', 'north'], 2);
    const facing = queueCars(network, ['east', 'west'], 9);
    if (!left || !behind) throw new Error('没有左转的车');
    const cars = [left, behind, ...facing];
    runCars(cars, [0, 3_500]);
    expect(left).toMatchObject({ phase: 'crossing', isCommitted: false });
    expect(left.speed).toBeLessThan(0.5);
    expect(left.at + left.halfLength).toBeCloseTo(left.movement?.pocketFront ?? 0, 0);
    expect(behind.phase).toBe('road');
    runCars(cars, [3_500, 7_000]);
    expect(isOnRoad(left, armRun(network, 'north', 'out'))).toBe(true);
    expect(isOnRoad(behind, armRun(network, 'west', 'in'))).toBe(true);
  });

  it('去同一条路的左转车和右转车，右转先走', () => {
    const network = cross();
    const left = queueCar(network, 'east', 'south');
    const right = queueCar(network, 'west', 'south');
    const exit = armRun(network, 'south', 'out');
    const order: StreetVehicle[] = [];
    runCars([left, right], [0, 7_000], () => {
      order.push(...[left, right].filter((car) => isOnRoad(car, exit) && !order.includes(car)));
    });
    expect(order).toEqual([right, left]);
  });

  it('四车道左转走内侧车道，等到左转绿灯才走', () => {
    const network = buildStreets(snapshotShape(shapeOf('四车道十字')));
    const left = queueCar(network, 'west', 'north');
    runCars([left], [0, 6_900]);
    expect(left).toMatchObject({ phase: 'road', lane: { slot: 'inner' } });
    runCars([left], [6_900, 12_000]);
    expect(isOnRoad(left, armRun(network, 'north', 'out'))).toBe(true);
  });

  it('出口排满时不进路口，腾出来以后再走', () => {
    const network = cross();
    const car = queueCar(network, 'west', 'east');
    const [exitLane] = armRun(network, 'east', 'out').lanes;
    if (!exitLane) throw new Error('没有出口');
    const blockers: StreetVehicle[] = [];
    while (measureRoom(exitLane) >= VEHICLE_LENGTH.car) blockers.push(queueOnLane(exitLane, null));
    runCars([car, ...blockers], [0, 3_900]);
    expect(car.phase).toBe('road');
    expect(car.blockedMs).toBeGreaterThan(3_000);
    exitLane.vehicles.length = 0;
    runCars([car], [14_000, 18_000]);
    expect(car.lane).toBe(exitLane);
  });
});

describe('环岛', () => {
  it('环内的车先走，不减速；要进环岛的车等有空当再进', () => {
    const network = buildStreets(snapshotShape(RING_SHAPE));
    // 逆时针绕，从西往东的车经过南边的入口
    const inside = queueCar(network, 'west', 'east');
    runCars([inside], [0, 700]);
    expect(inside.phase).toBe('crossing');
    const entering = queueCar(network, 'south', 'north');
    let slowest = Number.POSITIVE_INFINITY;
    let insideAt: number | null = null;
    runCars([inside, entering], [700, 6_000], () => {
      if (inside.phase === 'crossing') slowest = Math.min(slowest, inside.speed);
      if (entering.phase === 'road' || insideAt !== null) return;
      insideAt = inside.movement ? positionOnMovement(inside, inside.movement) : Infinity;
    });
    expect(slowest).toBeGreaterThan(8);
    expect(insideAt).toBeGreaterThan(10);
    expect(entering.lane.run).toBe(armRun(network, 'north', 'out'));
  });
});
