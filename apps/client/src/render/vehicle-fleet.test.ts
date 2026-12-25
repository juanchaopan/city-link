import { describe, expect, it } from 'vitest';
import { type Point, ROAD_SHAPES, sketch, snapshotRoads, star } from './road-test-kit';
import { lightColorAt } from './signal-cycle';
import {
  buildStreets,
  BUSY_BUSES,
  CENTER,
  createFleet,
  describeOverlaps,
  drive,
  shapeOf,
  snapshotGrid,
  snapshotShape,
  STEP_MS,
} from './street-test-kit';
import type { StreetNetwork, StreetVehicle } from './street-types';
import { type TrackPose, wrapAngle } from './track-path';
import type { VehicleFleet } from './vehicle-fleet';
import { poseOfVehicle } from './vehicle-motion';
import { CRUISE_SPEED } from './vehicle-spec';

const LONG_TEST_MS = 120_000;
const MINUTE = 60_000;
/** 一步里最多开多远、转多少弧度，超过就是跳动。 */
const MAX_STEP_LENGTH = (CRUISE_SPEED.car * STEP_MS * 1.1) / 1_000;
const MAX_STEP_ANGLE = 0.45;

const busyStreets = (snapshot: Parameters<typeof buildStreets>[0]): StreetNetwork =>
  buildStreets(snapshot, { services: BUSY_BUSES });

interface Footprint extends TrackPose {
  /** 车头过停车线多远，没过时是负数；已经在路口里的是无穷远。 */
  readonly pastLine: number;
}

function markPlace(vehicle: StreetVehicle): Footprint {
  const { phase, at, halfLength, lane } = vehicle;
  const isBeforeLine = phase === 'road' || phase === 'entering';
  return {
    ...poseOfVehicle(vehicle),
    pastLine: isBeforeLine ? at + halfLength - lane.path.length : Number.POSITIVE_INFINITY,
  };
}

/** 逐步核对：有没有碰上、跳动，有没有在不是绿灯时过线。 */
class FleetInspector {
  readonly problems: string[] = [];
  /** 每条路最近一次有车从路口开上来是什么时候。 */
  readonly passes = new Map<string, number>();
  private before = new Map<StreetVehicle, Footprint>();

  inspect(vehicles: readonly StreetVehicle[], timeMs: number): void {
    this.report(timeMs, describeOverlaps(vehicles));
    const now = new Map(vehicles.map((vehicle) => [vehicle, markPlace(vehicle)]));
    for (const [vehicle, place] of now) {
      const from = this.before.get(vehicle);
      if (from) this.compare(vehicle, [from, place], timeMs);
      if (vehicle.phase === 'clearing') this.passes.set(vehicle.lane.run.key, timeMs);
    }
    this.before = now;
  }

  private compare(
    { movement }: StreetVehicle,
    [from, to]: readonly [Footprint, Footprint],
    timeMs: number,
  ): void {
    const moved = Math.hypot(to.x - from.x, to.y - from.y);
    const turned = Math.abs(wrapAngle(to.angle - from.angle));
    if (moved > MAX_STEP_LENGTH) this.report(timeMs, [`跳了 ${moved.toFixed(1)}`]);
    if (turned > MAX_STEP_ANGLE) this.report(timeMs, [`转了 ${turned.toFixed(2)}`]);
    const isCrossingLine = from.pastLine < 0 && to.pastLine >= 0;
    if (!isCrossingLine || !movement?.light) return;
    if (lightColorAt(movement.light, timeMs) !== 'green') this.report(timeMs, ['闯红灯']);
  }

  private report(timeMs: number, problems: readonly string[]): void {
    this.problems.push(...problems.map((problem) => `${String(timeMs)} ${problem}`));
  }
}

function inspectDrive(fleet: VehicleFleet, durationMs: number): FleetInspector {
  const inspector = new FleetInspector();
  drive(fleet, durationMs, (timeMs) => {
    inspector.inspect(fleet.vehicles, timeMs);
  });
  return inspector;
}

describe('车开过各种路口', () => {
  it.each(ROAD_SHAPES)(
    '$name：车不碰上、不跳动、不闯红灯，每条出去的路都有车开过',
    (shape) => {
      const network = busyStreets(snapshotShape(shape));
      const { problems, passes } = inspectDrive(createFleet(network), 2 * MINUTE);
      expect(problems).toEqual([]);
      const exits = network.runs.filter(({ end }) => end === null);
      expect(exits).toHaveLength(shape.approachCount);
      expect(exits.filter(({ key }) => !passes.has(key))).toEqual([]);
    },
    LONG_TEST_MS,
  );
});

describe('密集的路网', () => {
  const RINGS: readonly Point[] = [
    [6, 6],
    [12, 6],
    [6, 12],
    [12, 12],
  ];

  it.each([
    { name: '每隔 3 格一个路口', snapshot: () => snapshotGrid(6, 3) },
    { name: '每隔 4 格一个路口', snapshot: () => snapshotGrid(6, 4) },
    { name: '红绿灯和环岛混在一起', snapshot: () => snapshotGrid(5, 6, RINGS) },
  ])(
    '$name：开十分钟以后每条路仍然有车开过，车从不碰上',
    ({ snapshot }) => {
      const network = busyStreets(snapshot());
      const fleet = createFleet(network);
      expect(fleet.vehicles).toHaveLength(100);
      const { problems, passes } = inspectDrive(fleet, 11 * MINUTE);
      expect(problems).toEqual([]);
      const recently = fleet.timeMs - 2 * MINUTE;
      const quiet = network.runs.filter(({ key }) => (passes.get(key) ?? 0) < recently);
      expect(quiet.map(({ key }) => key)).toEqual([]);
    },
    LONG_TEST_MS,
  );
});

describe('路上有多少车', () => {
  it('路再多再堵，车也不超过 100 辆', () => {
    const fleet = createFleet(busyStreets(snapshotGrid(9, 6)));
    expect(fleet.vehicles).toHaveLength(100);
    drive(fleet, 10_000, () => {
      expect(fleet.listSprites().length).toBeLessThanOrEqual(100);
    });
    expect(fleet.vehicles.length).toBeGreaterThan(90);
  });

  it('负荷越低车越少，没有负荷的路上没有车', () => {
    const road = snapshotRoads([sketch('two_lane', [0, 0], [30, 0])], CENTER);
    const countAt = (load: number): number =>
      createFleet(buildStreets(road, { load })).vehicles.length;
    expect(countAt(0)).toBe(0);
    expect(countAt(200)).toBeGreaterThan(0);
    expect(countAt(1_000)).toBeGreaterThan(countAt(200));
  });

  it('有公交车次的路上按比例出现公交车，没有车次的路上没有', () => {
    const countBuses = (network: StreetNetwork): number =>
      createFleet(network).vehicles.filter(({ kind }) => kind === 'bus').length;
    expect(countBuses(buildStreets(snapshotGrid(6, 4)))).toBe(0);
    const buses = countBuses(busyStreets(snapshotGrid(6, 4)));
    expect(buses).toBeGreaterThan(15);
    expect(buses).toBeLessThan(60);
  });

  it('视野移走以后，外面的车全部回收，只在视野里补车', () => {
    const fleet = createFleet(busyStreets(snapshotGrid(6, 4)));
    const corner = { minX: -200, maxX: 0, minY: 640, maxY: 900 };
    fleet.setBounds(corner);
    fleet.step(2_000);
    expect(fleet.vehicles.length).toBeGreaterThan(0);
    for (const { x, y } of fleet.listSprites()) {
      expect(x).toBeGreaterThanOrEqual(corner.minX - 32);
      expect(x).toBeLessThanOrEqual(corner.maxX + 32);
      expect(y).toBeGreaterThanOrEqual(corner.minY - 32);
      expect(y).toBeLessThanOrEqual(corner.maxY + 32);
    }
  });
});

describe('车队的时钟', () => {
  it('时钟定在同一刻，画面总是一样', () => {
    const spritesAt = (...times: readonly number[]): unknown => {
      const fleet = createFleet(busyStreets(snapshotGrid(4, 4)));
      for (const timeMs of times) fleet.runTo(timeMs);
      return fleet.listSprites();
    };
    expect(spritesAt(9_000)).toEqual(spritesAt(9_000));
    expect(spritesAt(3_000, 9_000)).toEqual(spritesAt(9_000));
    expect(spritesAt(9_000)).not.toEqual(spritesAt(10_000));
  });

  it('时钟不走时，车和灯都不动', () => {
    const fleet = createFleet(busyStreets(snapshotGrid(4, 4)));
    fleet.step(5_000);
    const sprites = fleet.listSprites();
    fleet.step(0);
    expect(fleet.listSprites()).toEqual(sprites);
    expect(fleet.timeMs).toBe(5_000);
  });
});

describe('道路变了以后路上的车', () => {
  const cross = (): StreetNetwork => busyStreets(snapshotShape(shapeOf('十字')));
  const tee = (): StreetNetwork => busyStreets(snapshotRoads(star([0, 2, 4]), CENTER));
  const ring = (): StreetNetwork =>
    busyStreets(snapshotRoads(star([0, 2, 4, 6]), CENTER, [[0, 0]]));
  /** 一轮 14 秒里的几个时刻：正有车过路口、有车在等左转、四面都红。 */
  const MOMENTS = [1_000, 2_500, 4_500, 6_000, 8_000, 11_500];

  /** 车道和路口上记着、车队里却没有的车。 */
  function listGhosts(network: StreetNetwork, fleet: VehicleFleet): StreetVehicle[] {
    const known = new Set(fleet.vehicles);
    const lanes = network.runs.flatMap((run) => run.lanes);
    const placed = lanes.flatMap(({ vehicles, inbound }) => [...vehicles, ...inbound]);
    const inside = [...network.crossings.values()].flatMap((crossing) => crossing.inside);
    return [...placed, ...inside].filter((vehicle) => !known.has(vehicle));
  }

  it('形状没变时，车都在原来的位置接着开', () => {
    const fleet = createFleet(cross());
    fleet.step(9_000);
    const before = fleet.vehicles.map(poseOfVehicle);
    const network = cross();
    fleet.setNetwork(network);
    expect(fleet.vehicles.map(poseOfVehicle)).toEqual(before);
    expect(fleet.vehicles.every(({ lane }) => network.runs.includes(lane.run))).toBe(true);
    expect(inspectDrive(fleet, 20_000).problems).toEqual([]);
  });

  it.each([
    { name: '拆掉一条路', from: cross, to: tee },
    { name: '修上一条路', from: tee, to: cross },
    { name: '红绿灯换成环岛', from: cross, to: ring },
    { name: '环岛换回红绿灯', from: ring, to: cross },
  ])('$name：留下的车都在新的路上，不碰上，不卡住', ({ from, to }) => {
    for (const moment of MOMENTS) {
      const fleet = createFleet(from());
      fleet.step(14_000 + moment);
      const network = to();
      fleet.setNetwork(network);
      expect(fleet.vehicles.every(({ lane }) => network.runs.includes(lane.run))).toBe(true);
      const { problems, passes } = inspectDrive(fleet, 40_000);
      expect(problems).toEqual([]);
      expect(passes.size).toBeGreaterThanOrEqual(3);
      expect(listGhosts(network, fleet)).toEqual([]);
    }
  });

  it('路全拆掉以后，车很快淡出，一辆不留', () => {
    const fleet = createFleet(cross());
    fleet.step(5_000);
    const count = fleet.vehicles.length;
    fleet.setNetwork(busyStreets(snapshotRoads([], CENTER)));
    expect(fleet.vehicles).toEqual([]);
    expect(fleet.listSprites()).toHaveLength(count);
    fleet.step(400);
    expect(fleet.listSprites()).toEqual([]);
  });
});
