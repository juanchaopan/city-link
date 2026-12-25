import { describe, expect, it } from 'vitest';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { linkRoadEndpoints } from './road-endpoint-links';
import { buildNodeMarkings } from './road-markings';
import { buildNodeOutlines } from './road-outline';
import { RoadPlanTracker } from './road-plan-tracker';
import { chunkIndexOfTile } from './road-projection';
import { ROAD_SECTION } from './road-spec';
import {
  createFlatTerrain,
  type Point,
  type RoadSketch,
  sketch,
  snapshotRoads,
  star,
  tileAt,
} from './road-test-kit';

/** 分块的角上，路口的圆角和环岛都会伸进另外三个分块。 */
const CHUNK_CORNER: Point = [64, 64];
const WIDTH = {
  halfWidthOf: (kind: keyof typeof ROAD_SECTION) => ROAD_SECTION[kind].walkHalf,
  ringHalfWidth: 0.36,
};

function sync(tracker: RoadPlanTracker, snapshot: ReadonlyRoadRenderSnapshot): ReadonlySet<number> {
  return tracker.sync(snapshot, linkRoadEndpoints(snapshot.roads));
}

/** 每个分块实际画出来的全部多边形和工程状态。 */
function drawChunks(tracker: RoadPlanTracker): Map<number, string> {
  return new Map(
    [...tracker.listChunks()].map((idx) => {
      const { nodes, works } = tracker.chunkAt(idx);
      const shapes = nodes.map((node) => [
        buildNodeOutlines(node, WIDTH),
        buildNodeMarkings(node, tracker.plan),
      ]);
      return [idx, JSON.stringify([shapes, works.map(({ node, status }) => [node.key, status])])];
    }),
  );
}

interface Change {
  readonly name: string;
  readonly before: readonly RoadSketch[];
  readonly after: readonly RoadSketch[];
  readonly ringsBefore?: readonly Point[];
  readonly ringsAfter?: readonly Point[];
  readonly center?: Point;
}

const CROSS = star([0, 2, 4, 6]);
const MAIN = sketch('four_lane', [-10, 0], [10, 0]);
const FAR_ROAD = sketch('two_lane', [40, 40], [46, 40]);
const FAR_CHUNK = chunkIndexOfTile(tileAt(CHUNK_CORNER[0] + 40, CHUNK_CORNER[1] + 40));
const CHANGES: readonly Change[] = [
  { name: '红绿灯换环岛', before: CROSS, after: CROSS, ringsAfter: [[0, 0]] },
  { name: '环岛换红绿灯', before: CROSS, after: CROSS, ringsBefore: [[0, 0]] },
  { name: '修一条路，路口多一条进路', before: CROSS, after: star([0, 1, 2, 4, 6]) },
  { name: '拆一条路，路口消失', before: star([0, 2, 4]), after: star([0, 4]) },
  {
    name: '旁边多一个路口，合并成大路口',
    before: [MAIN, sketch('two_lane', [-1, 0], [-1, 6])],
    after: [MAIN, sketch('two_lane', [-1, 0], [-1, 6]), sketch('two_lane', [1, 0], [1, -6])],
  },
  {
    name: '隔壁分块里的弯改了方向，环岛的斑马线跟着挪',
    before: [...star([2, 4, 6]), sketch('two_lane', [0, 0], [2, 0], [2, 6])],
    after: [...star([2, 4, 6]), sketch('two_lane', [0, 0], [2, 0], [2, -6])],
    ringsBefore: [[0, 0]],
    ringsAfter: [[0, 0]],
    center: [62, 70],
  },
  { name: '开工', before: [MAIN], after: [{ ...MAIN, status: 'upgrading' }] },
];

describe('RoadPlanTracker 找出要重画的分块', () => {
  it.each(CHANGES)('$name：画出来不同的分块一个不漏，撤销后也一样', (change) => {
    const { before, after, ringsBefore, ringsAfter, center = CHUNK_CORNER } = change;
    const first = snapshotRoads([...before, FAR_ROAD], center, ringsBefore);
    const second = snapshotRoads([...after, FAR_ROAD], center, ringsAfter);
    const tracker = new RoadPlanTracker(createFlatTerrain());
    expect(sync(tracker, first).has(FAR_CHUNK)).toBe(true);
    for (const next of [second, first]) {
      const drawnBefore = drawChunks(tracker);
      const changed = sync(tracker, next);
      const drawnAfter = drawChunks(tracker);
      const different = [...new Set([...drawnBefore.keys(), ...drawnAfter.keys()])].filter(
        (idx) => drawnBefore.get(idx) !== drawnAfter.get(idx),
      );
      expect(different.length).toBeGreaterThan(0);
      expect([...changed]).toEqual(expect.arrayContaining(different));
      // 远处没变的路不跟着重画
      expect(changed.has(FAR_CHUNK)).toBe(false);
    }
  });

  it('只有工程进度变时不用重画', () => {
    const tracker = new RoadPlanTracker(createFlatTerrain());
    const snapshot = snapshotRoads(CROSS, CHUNK_CORNER);
    expect(sync(tracker, snapshot).size).toBeGreaterThan(0);
    const { plan } = tracker;
    const roads = snapshot.roads.map((road) => ({ ...road }));
    expect(sync(tracker, { ...snapshot, roads }).size).toBe(0);
    expect(tracker.plan).toBe(plan);
  });

  it('和通车的路共用的格子不画工地条纹', () => {
    const tracker = new RoadPlanTracker(createFlatTerrain());
    const site: RoadSketch = { ...sketch('two_lane', [0, 0], [0, 6]), status: 'constructing' };
    sync(tracker, snapshotRoads([...star([0, 4, 6]), site], [70, 70]));
    const works = [...tracker.listChunks()].flatMap((idx) => tracker.chunkAt(idx).works);
    expect(works.map(({ node }) => node.y - 70).sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
