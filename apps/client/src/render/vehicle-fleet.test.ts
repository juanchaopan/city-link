import { describe, expect, it } from 'vitest';
import type { WorldBounds } from './map-camera';
import { measurePath, samplePath } from './path-geometry';
import type { TrafficLane } from './traffic-paths';
import { MAX_VEHICLES, SIGNAL_CYCLE_MS, VehicleFleet } from './vehicle-fleet';

const EVERYWHERE: WorldBounds = { minX: -9_999, maxX: 9_999, minY: -9_999, maxY: 9_999 };
const NO_SIGNALS: ReadonlySet<number> = new Set();

/** 一条从左到右的横向车道。 */
function createLane(id: number, options: Partial<TrafficLane> & { length?: number } = {}) {
  const { length = 400, ...rest } = options;
  const lane: TrafficLane = {
    key: `lane-${String(id)}`,
    reverseKey: `lane-${String(id)}-reverse`,
    startTile: id * 10,
    endTile: id * 10 + 1,
    endDx: 1,
    endDy: 0,
    path: measurePath([
      { x: 0, y: id * 50 },
      { x: length, y: id * 50 },
    ]),
    load: 1_000,
    capacity: 1_000,
    busTrips: 0,
    ...rest,
  };
  return lane;
}

function createFleet(lanes: readonly TrafficLane[], signals = NO_SIGNALS, bounds = EVERYWHERE) {
  const fleet = new VehicleFleet();
  fleet.setNetwork(lanes, signals);
  fleet.setBounds(bounds);
  return fleet;
}

function advance(fleet: VehicleFleet, durationMs: number): void {
  for (let elapsed = 0; elapsed < durationMs; elapsed += 50) fleet.step(50);
}

describe('路上的车', () => {
  it('路再多再堵，车也不超过 100 辆', () => {
    const lanes = Array.from({ length: 60 }, (_, i) => createLane(i));
    const fleet = createFleet(lanes);
    fleet.refill();
    expect(fleet.vehicles).toHaveLength(MAX_VEHICLES);
    advance(fleet, 5_000);
    expect(fleet.vehicles.length).toBeLessThanOrEqual(MAX_VEHICLES);
    expect(fleet.vehicles.length).toBeGreaterThan(MAX_VEHICLES / 2);
  });

  it('负荷越低车越少，没有负荷的路上没有车', () => {
    const countAt = (load: number): number => {
      const fleet = createFleet([createLane(1, { load, length: 2_000 })]);
      fleet.refill();
      return fleet.vehicles.length;
    };
    expect(countAt(0)).toBe(0);
    expect(countAt(200)).toBeLessThan(countAt(900));
  });

  it('视野移走以后，外面的车全部回收，只在视野里补车', () => {
    const near = createLane(0);
    const far = createLane(100);
    const fleet = createFleet([near, far]);
    fleet.refill();
    expect(new Set(fleet.vehicles.map(({ lane }) => lane))).toEqual(new Set([near, far]));
    fleet.setBounds({ minX: 0, maxX: 400, minY: 4_900, maxY: 5_100 });
    advance(fleet, 1_000);
    expect(fleet.vehicles.length).toBeGreaterThan(0);
    expect(fleet.vehicles.every(({ lane }) => lane === far)).toBe(true);
  });

  it('红灯时停在停车线前，绿灯时开过路口', () => {
    const before = createLane(1, { length: 200, startTile: 1, endTile: 2 });
    const after = createLane(2, { length: 200, startTile: 2, endTile: 3 });
    const fleet = createFleet([before, after], new Set([2]));
    fleet.refill();
    let hasCrossedOnRed = false;
    let hasCrossedOnGreen = false;
    for (let time = 0; time < SIGNAL_CYCLE_MS * 3; time += 50) {
      const waiting = fleet.vehicles.filter(
        ({ lane, distance }) => lane === before && distance <= lane.path.length - 14,
      );
      fleet.step(50);
      const isRed = (time + 50) % SIGNAL_CYCLE_MS >= SIGNAL_CYCLE_MS / 2;
      const hasCrossed = waiting.some(
        ({ lane, distance }) => lane === after || distance > before.path.length - 12.9,
      );
      if (isRed) hasCrossedOnRed ||= hasCrossed;
      hasCrossedOnGreen ||= fleet.vehicles.some(({ lane }) => lane === after);
    }
    expect(hasCrossedOnRed).toBe(false);
    expect(hasCrossedOnGreen).toBe(true);
  });

  it('同一条车道上前后两辆不重叠', () => {
    const fleet = createFleet([createLane(1, { endTile: 5, length: 600 })], new Set([5]));
    fleet.refill();
    advance(fleet, 6_000);
    const distances = fleet.vehicles.map(({ distance }) => distance).sort((a, b) => a - b);
    expect(distances.length).toBeGreaterThan(2);
    for (let i = 1; i < distances.length; i += 1) {
      expect((distances[i] ?? 0) - (distances[i - 1] ?? 0)).toBeGreaterThanOrEqual(14.9);
    }
  });

  it('有公交车次的路上按比例出现公交车，没有车次的路上没有', () => {
    const lanes = Array.from({ length: 12 }, (_, i) =>
      createLane(i, { busTrips: i < 6 ? 1_000 : 0 }),
    );
    const fleet = createFleet(lanes);
    fleet.refill();
    const buses = fleet.vehicles.filter(({ kind }) => kind === 'bus');
    expect(buses.length).toBeGreaterThan(0);
    expect(buses.every(({ lane }) => lane.busTrips > 0)).toBe(true);
    expect(buses.length).toBeLessThan(fleet.vehicles.length / 2);
  });

  it('时钟定在同一刻，画面总是一样', () => {
    const lanes = [createLane(1), createLane(2)];
    const drawAt = (warmUpMs: number) => {
      const fleet = createFleet(lanes);
      fleet.refill();
      advance(fleet, warmUpMs);
      fleet.runTo(3_000);
      return fleet.vehicles.map((vehicle) => ({ ...fleet.poseOf(vehicle), paint: vehicle.paint }));
    };
    expect(drawAt(0).length).toBeGreaterThan(0);
    expect(drawAt(700)).toEqual(drawAt(0));
  });

  it('重新发布交通结果时，还在的路上的车接着开', () => {
    const kept = createLane(1);
    const fleet = createFleet([kept, createLane(2)]);
    fleet.refill();
    const before = fleet.vehicles.filter(({ lane }) => lane === kept);
    const positions = before.map(({ distance }) => distance);
    const republished = createLane(1, { load: 900 });
    fleet.setNetwork([republished], NO_SIGNALS);
    expect(fleet.vehicles.every(({ lane }) => lane === republished)).toBe(true);
    expect(before.slice(0, fleet.vehicles.length).map(({ distance }) => distance)).toEqual(
      positions.slice(0, fleet.vehicles.length),
    );
  });

  it('车画在车道上，方向朝着行驶方向', () => {
    const lane = createLane(3);
    const fleet = createFleet([lane]);
    fleet.refill();
    for (const vehicle of fleet.vehicles) {
      expect(fleet.poseOf(vehicle)).toMatchObject(samplePath(lane.path, vehicle.distance));
      expect(fleet.poseOf(vehicle).angle).toBe(0);
    }
  });
});
