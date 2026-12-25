import { describe, expect, it } from 'vitest';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { MAP_SIZE, TOTAL_CHUNKS } from './map-camera';
import { describeChunk, describePlan, describeStreets } from './road-describe-test-kit';
import { linkRoadEndpoints } from './road-endpoint-links';
import { RoadPlanTracker } from './road-plan-tracker';
import {
  createFlatTerrain,
  type Point,
  type RoadSketch,
  sketch,
  snapshotRoads,
} from './road-test-kit';
import { StreetNetworkBuilder } from './street-network';
import { listLoadedLinks } from './street-test-kit';
import type { StreetNetwork } from './street-types';
import type { TrafficLinkPath } from './traffic-paths';

/** 跨在几个分块的交界上，改动会伸进邻块。 */
const CENTER: Point = [48, 48];
const HALF_SPAN = 16;
const GRID_GAP = 8;
const EDITS = 16;
const TERRAIN = createFlatTerrain();
const DIRECTIONS: readonly Point[] = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];

type Random = (limit: number) => number;

/** 固定种子，失败时每次都能重现。 */
function createRandom(seed: number): Random {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * limit);
  };
}

interface City {
  readonly roads: readonly RoadSketch[];
  readonly roundabouts: readonly Point[];
  /** 接着匝道的格。 */
  readonly ramps: readonly Point[];
}

const GRID_LINES = [-2, -1, 0, 1, 2].map((i) => i * GRID_GAP);

function createGrid(): City {
  const roads = GRID_LINES.flatMap((at, i) => {
    const grade = i === 1 ? 'four_lane' : 'two_lane';
    return [
      sketch(grade, [-HALF_SPAN, at], [HALF_SPAN, at]),
      sketch(grade, [at, -HALF_SPAN], [at, HALF_SPAN]),
    ];
  });
  return { roads, roundabouts: [], ramps: [] };
}

const isInSpan = (at: number): boolean => Math.abs(at) <= HALF_SPAN;

/** 随便修一条带一个弯的路；长短、方向和宽窄都随机，不修出边界。 */
function sketchRandomRoad(random: Random): RoadSketch {
  let point: Point = [random(2 * HALF_SPAN + 1) - HALF_SPAN, random(2 * HALF_SPAN + 1) - HALF_SPAN];
  const path = [point];
  while (path.length < 3) {
    const [dx, dy] = DIRECTIONS[random(DIRECTIONS.length)] ?? [1, 0];
    const length = 1 + random(9);
    const next: Point = [point[0] + dx * length, point[1] + dy * length];
    if (!next.every(isInSpan)) continue;
    path.push(next);
    point = next;
  }
  const status = random(5) === 0 ? 'constructing' : 'active';
  return { grade: random(3) === 0 ? 'four_lane' : 'two_lane', path, status };
}

function toggle(points: readonly Point[], point: Point): Point[] {
  const others = points.filter(([x, y]) => x !== point[0] || y !== point[1]);
  return others.length < points.length ? others : [...points, point];
}

/** 修一条、拆一条、换一个路口的走法，或者接上、拿掉一条匝道。 */
function editCity(city: City, random: Random): City {
  const action = random(8);
  if (action < 4) return { ...city, roads: [...city.roads, sketchRandomRoad(random)] };
  if (action < 6) {
    const removed = random(city.roads.length);
    return { ...city, roads: city.roads.filter((_, i) => i !== removed) };
  }
  const x = GRID_LINES[random(GRID_LINES.length)] ?? 0;
  const y = GRID_LINES[random(GRID_LINES.length)] ?? 0;
  if (action === 6) return { ...city, roundabouts: toggle(city.roundabouts, [x, y]) };
  return { ...city, ramps: toggle(city.ramps, [x + random(4), y]) };
}

const snapshotCity = ({ roads, roundabouts }: City): ReadonlyRoadRenderSnapshot =>
  snapshotRoads(roads, CENTER, roundabouts, TERRAIN);

/** 从普通路上的一格往外伸出去的匝道。 */
function linkRamp([x, y]: Point): TrafficLinkPath {
  const tile = (CENTER[1] + y) * MAP_SIZE + CENTER[0] + x;
  const start = { x: (x - y) * 32, y: (x + y) * 16 };
  return {
    tiles: Uint16Array.from([tile, tile + 2 * MAP_SIZE + 3, tile + 4 * MAP_SIZE + 6]),
    points: [start, { x: start.x + 30, y: start.y + 80 }, { x: start.x + 60, y: start.y + 160 }],
    level: 'smooth',
    forward: 400,
    backward: 400,
    capacity: 1_000,
  };
}

/** 一直跟着城市走的一份几何和路网。 */
class Follower {
  readonly tracker = new RoadPlanTracker(TERRAIN);
  private readonly streets = new StreetNetworkBuilder();

  /** 换上新的道路，返回要重画的分块。 */
  syncRoads(snapshot: ReadonlyRoadRenderSnapshot): number[] {
    const changed = this.tracker.sync(snapshot, linkRoadEndpoints(snapshot.roads));
    return [...changed].sort((a, b) => a - b);
  }

  follow(snapshot: ReadonlyRoadRenderSnapshot, ramps: readonly Point[]): StreetNetwork {
    this.syncRoads(snapshot);
    const links = [...listLoadedLinks(snapshot, 500), ...ramps.map(linkRamp)];
    return this.streets.update({ plan: this.tracker.plan, links, services: [] });
  }

  listChunks(): string[] {
    return Array.from({ length: TOTAL_CHUNKS }, (_, chunk) =>
      describeChunk(this.tracker.chunkAt(chunk)),
    );
  }
}

describe('一处处改路', () => {
  it.each([1, 2, 3, 4, 5, 6])(
    '第 %i 组随机修改：每一步都和从头算的完全一样',
    (seed) => {
      const random = createRandom(seed);
      const follower = new Follower();
      let city = createGrid();
      follower.follow(snapshotCity(city), city.ramps);
      for (let edit = 0; edit < EDITS; edit += 1) {
        city = editCity(city, random);
        const snapshot = snapshotCity(city);
        const streets = follower.follow(snapshot, city.ramps);
        const fresh = new Follower();
        const freshStreets = fresh.follow(snapshot, city.ramps);
        expect(describePlan(follower.tracker.plan)).toEqual(describePlan(fresh.tracker.plan));
        expect(follower.listChunks()).toEqual(fresh.listChunks());
        expect(describeStreets(streets)).toEqual(describeStreets(freshStreets));
      }
    },
    60_000,
  );

  it('改过很多次以后，要重画的分块和刚建好就改的是同一批', () => {
    const random = createRandom(7);
    const follower = new Follower();
    let city = createGrid();
    let snapshot = snapshotCity(city);
    follower.syncRoads(snapshot);
    for (let edit = 0; edit < EDITS; edit += 1) {
      const fresh = new Follower();
      fresh.syncRoads(snapshot);
      city = editCity(city, random);
      snapshot = snapshotCity(city);
      expect(follower.syncRoads(snapshot)).toEqual(fresh.syncRoads(snapshot));
    }
  });

  it('改动以外的路、路口和进路还是原来的对象', () => {
    const follower = new Follower();
    const city = createGrid();
    const before = follower.follow(snapshotCity(city), []);
    const approaches = new Set(follower.tracker.plan.approaches.values());
    const spur = sketch('two_lane', [-HALF_SPAN, -HALF_SPAN], [-HALF_SPAN, -HALF_SPAN - 3]);
    const after = follower.follow(snapshotCity({ ...city, roads: [...city.roads, spur] }), []);
    const kept = [...follower.tracker.plan.approaches.values()].filter((a) => approaches.has(a));
    expect(kept.length).toBeGreaterThan(approaches.size / 4);
    const keptRuns = after.runs.filter((run) => before.runsByKey.get(run.key) === run);
    expect(keptRuns.length).toBeGreaterThan(before.runs.length / 4);
    expect(keptRuns.length).toBeLessThan(after.runs.length);
  });
});
