import { describe, expect, it } from 'vitest';
import { TILE_H, TILE_W, type WorldPoint } from './map-camera';
import { tilesToWorldPath } from './path-geometry';
import { RING_SPEC, ROAD_SECTION } from './road-spec';
import {
  createFlatTerrain,
  planSnapshot,
  ROAD_SHAPES,
  type RoadSketch,
  sketch,
  snapshotRoads,
  star,
  tileAt,
} from './road-test-kit';
import { StreetNetworkBuilder } from './street-network';
import {
  BUSY_BUSES,
  buildStreets,
  CENTER,
  listLoadedLinks,
  shapeOf,
  snapshotShape,
} from './street-test-kit';
import type { StreetMovement, StreetNetwork } from './street-types';
import { sampleTrack, type TrackPose, wrapAngle } from './track-path';
import type { TrafficLinkPath } from './traffic-paths';

const CORE = tileAt(...CENTER);

function streetsOf(roads: readonly RoadSketch[]): StreetNetwork {
  return buildStreets(snapshotRoads(roads, CENTER));
}

function listMovements({ runs }: StreetNetwork): StreetMovement[] {
  return runs.flatMap((run) =>
    (run.end?.exitsOf(run) ?? []).flatMap((exit) =>
      run.lanes.flatMap((from) =>
        exit.run.lanes.flatMap((to) => run.end?.movementBetween(from, to) ?? []),
      ),
    ),
  );
}

/** 沿走法每隔 `step` 取一点，返回相邻两点最大转多少弧度。 */
function measureSharpestTurn({ path }: StreetMovement, step: number): number {
  let previous = sampleTrack(path, 0);
  let sharpest = 0;
  for (let at = step; at <= path.length; at += step) {
    const pose = sampleTrack(path, at);
    sharpest = Math.max(sharpest, Math.abs(wrapAngle(pose.angle - previous.angle)));
    previous = pose;
  }
  return sharpest;
}

function expectSamePose(actual: TrackPose, expected: TrackPose): void {
  expect(Math.hypot(actual.x - expected.x, actual.y - expected.y)).toBeLessThan(0.01);
  expect(Math.abs(wrapAngle(actual.angle - expected.angle))).toBeLessThan(0.05);
}

/** 平地上画面的一点离环岛中心多少格。 */
function tilesFromCenter({ x, y }: WorldPoint): number {
  const across = x / (TILE_W / 2);
  const down = (y - TILE_H / 2) / (TILE_H / 2);
  return Math.hypot((down + across) / 2 - CENTER[0], (down - across) / 2 - CENTER[1]);
}

/** 沿走法开的时候，从环岛中心看过去一共转了多少弧度；画面的 y 朝下，逆时针是负数。 */
function measureLap({ path }: StreetMovement): number {
  const centerY = TILE_H / 2 + CENTER[1] * TILE_H;
  const bearingAt = (at: number): number => {
    const { x, y } = sampleTrack(path, at);
    return Math.atan2(y - centerY, x);
  };
  let turned = 0;
  for (let at = 0.5; at <= path.length; at += 0.5) {
    turned += wrapAngle(bearingAt(at) - bearingAt(at - 0.5));
  }
  return turned;
}

describe('穿过路口的走法', () => {
  it.each(ROAD_SHAPES)('$name：每条走法和两头的车道接得上，中间没有折角', (shape) => {
    const movements = listMovements(buildStreets(snapshotShape(shape)));
    expect(movements.length).toBeGreaterThanOrEqual(shape.approachCount);
    for (const movement of movements) {
      const { from, to, path } = movement;
      expectSamePose(sampleTrack(path, 0), sampleTrack(from.path, from.path.length));
      expectSamePose(sampleTrack(path, path.length), sampleTrack(to.path, 0));
      expect(measureSharpestTurn(movement, 0.1)).toBeLessThan(0.2);
    }
  });

  it.each(ROAD_SHAPES)('$name：从每条进路都能开去其余的每条路，不掉头', (shape) => {
    const { runs } = buildStreets(snapshotShape(shape));
    const inbound = runs.filter(({ end }) => end?.control === 'signal' || end?.control === 'ring');
    expect(inbound).toHaveLength(shape.approachCount);
    for (const run of inbound) {
      const exits = run.end?.exitsOf(run).map((exit) => exit.run.key) ?? [];
      expect(new Set(exits).size).toBe(shape.approachCount - 1);
      expect(exits).not.toContain(run.reverseKey);
    }
  });

  it('四车道的左转看单独的左转灯，直行和右转看另一盏', () => {
    const movements = listMovements(buildStreets(snapshotShape(shapeOf('四车道十字'))));
    const startsOf = (fromKey: string, isLeft: boolean): Set<number | undefined> =>
      new Set(
        movements
          .filter(({ from, turn }) => from.run.key === fromKey && (turn === 'left') === isLeft)
          .map(({ light }) => light?.startMs),
      );
    const keys = new Set(movements.map(({ from }) => from.run.key));
    expect(keys.size).toBe(4);
    for (const key of keys) {
      const [through] = startsOf(key, false);
      expect(startsOf(key, false).size).toBe(1);
      expect(startsOf(key, true)).toEqual(new Set([(through ?? 0) + 7_000]));
    }
  });

  it('环岛里逆时针绕着绿岛开，不压绿岛，也不开出路面', () => {
    const outside = RING_SPEC.laneRadius + ROAD_SECTION.two_lane.deckHalf;
    for (const movement of listMovements(buildStreets(snapshotShape(shapeOf('八岔环岛'))))) {
      const { path, ring } = movement;
      const { mergeAt = 0, divergeAt = 0 } = ring ?? {};
      expect(divergeAt).toBeGreaterThan(mergeAt);
      expect(measureLap(movement)).toBeLessThan(0);
      for (let at = 0; at <= path.length; at += 0.5) {
        const distance = tilesFromCenter(sampleTrack(path, at));
        expect(distance).toBeGreaterThan(RING_SPEC.islandRadius + 0.05);
        if (at >= mergeAt && at <= divergeAt) expect(distance).toBeLessThan(outside);
      }
    }
  });
});

describe('一段路的尽头', () => {
  it('断头的地方没有路可走，也不掉头', () => {
    const { runs } = streetsOf([sketch('two_lane', [0, 0], [6, 0], [6, 6])]);
    expect(runs).toHaveLength(2);
    expect(runs.map(({ end }) => end)).toEqual([null, null]);
  });

  it('两车道接上四车道时直接开过去', () => {
    const network = streetsOf([
      sketch('two_lane', [-6, 0], [0, 0]),
      sketch('four_lane', [0, 0], [6, 0]),
    ]);
    const run = network.findRunAt(CORE - 4, CORE - 3);
    expect(run?.end?.control).toBe('open');
    expect(run?.end?.exitsOf(run).map((exit) => [exit.turn, exit.run.lanes.length])).toEqual([
      ['straight', 2],
    ]);
  });

  it('匝道接在普通路上时，车能从匝道开上普通路，也能从普通路开进匝道', () => {
    const tiles = Uint16Array.from([6, 7, 8, 9].map((dx) => CORE + dx));
    const ramp: TrafficLinkPath = {
      tiles,
      points: tilesToWorldPath(createFlatTerrain(), tiles, () => 0),
      level: 'smooth',
      forward: 500,
      backward: 500,
      capacity: 1_000,
    };
    const network = buildStreets(snapshotRoads(star([0, 2, 4]), CENTER), { extraLinks: [ramp] });
    const joint = [...network.crossings.values()].find(({ control }) => control === 'open');
    /** 每条开到接头的路是不是普通路，能开去的是不是普通路。 */
    const leads = joint?.inboundRuns.map((run) => [
      run.nodeKeys.length > 0,
      joint.exitsOf(run).map((exit) => exit.run.nodeKeys.length > 0),
    ]);
    expect(leads).toHaveLength(2);
    expect(leads).toContainEqual([true, [false]]);
    expect(leads).toContainEqual([false, [true]]);
  });
});

describe('路上的负荷', () => {
  it('道路没变时只换负荷和车次，路网还是同一个', () => {
    const builder = new StreetNetworkBuilder();
    const snapshot = snapshotShape(shapeOf('十字'));
    const plan = planSnapshot(snapshot);
    const network = builder.update({ plan, links: listLoadedLinks(snapshot, 300), services: [] });
    const run = network.findRunAt(CORE, CORE + 1);
    expect(run?.traffic).toEqual({ load: 300, capacity: 1_000, busTrips: 0 });
    const links = listLoadedLinks(snapshot, 700);
    expect(builder.update({ plan, links, services: BUSY_BUSES })).toBe(network);
    expect(run?.traffic).toEqual({ load: 700, capacity: 1_000, busTrips: 600 });
  });
});
