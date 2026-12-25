import { describe, expect, it } from 'vitest';
import { offsetPoint, sampleSurfacePath } from './plane-geometry';
import type { RoadApproach } from './road-approach';
import type { RoadLeg } from './road-network';
import { ROAD_SECTION } from './road-spec';
import { surfaceToWorld } from './road-surface-draw';
import { planShape, ROAD_SHAPES } from './road-test-kit';
import { createPostFinder } from './signal-lamps';
import { POLE_HEIGHT, type SignalPost } from './signal-post';
import { CENTER, shapeOf } from './street-test-kit';

const SIGNAL_SHAPES = ROAD_SHAPES.filter(({ isRoundabout }) => !isRoundabout);
const RINGS = ROAD_SHAPES.filter(({ isRoundabout }) => isRoundabout);
const SEARCH_STEP = 0.002;

interface PlacedPost {
  readonly leg: RoadLeg;
  readonly approach: RoadApproach;
  readonly post: SignalPost;
}

function listPosts(name: string): PlacedPost[] {
  const plan = planShape(shapeOf(name), CENTER);
  const findPost = createPostFinder(plan);
  return [...plan.approaches].flatMap(([leg, approach]) => {
    const post = findPost(approach);
    return post ? [{ leg, approach, post }] : [];
  });
}

/** 灯杆立在离路口多远的地方：路中线上离杆脚最近的一点。 */
function findPoleAlong({ post, approach }: PlacedPost): number {
  let best = { along: 0, distance: Number.POSITIVE_INFINITY };
  for (let along = 0; along < approach.path.length; along += SEARCH_STEP) {
    const { point } = sampleSurfacePath(approach.path, along);
    const distance = Math.hypot(point.x - post.base.x, point.y - post.base.y);
    if (distance < best.distance) best = { along, distance };
  }
  return best.along;
}

describe('红绿灯的灯杆和灯头', () => {
  it.each(SIGNAL_SHAPES)('$name：每条进路一根灯杆，灯头正在各自的车道上方', (shape) => {
    const posts = listPosts(shape.name);
    expect(posts).toHaveLength(shape.approachCount);
    for (const placed of posts) {
      const { laneCenters } = ROAD_SECTION[placed.leg.kind];
      const along = findPoleAlong(placed);
      const { point, direction } = sampleSurfacePath(placed.approach.path, along);
      expect(along).toBeGreaterThan(placed.approach.stop);
      expect(placed.post.heads).toHaveLength(laneCenters.length);
      placed.post.heads.forEach(({ at }, i) => {
        const lane = surfaceToWorld(offsetPoint(point, direction, 0, -(laneCenters[i] ?? 0)));
        expect(at.x).toBeCloseTo(lane.x, 1);
        expect(at.y).toBeCloseTo(lane.y - POLE_HEIGHT, 1);
      });
    }
  });

  it.each(RINGS)('$name：没有灯杆', ({ name }) => {
    expect(listPosts(name)).toEqual([]);
  });

  it('往画面里面开的车对着的灯看得见正面，迎着画面开来的只看得见背面', () => {
    const facing = listPosts('十字').map(({ leg, post }) => [leg.direction, post.isFacingViewer]);
    expect(Object.fromEntries(facing)).toEqual({ 0: true, 2: true, 4: false, 6: false });
  });

  it('四车道外侧的灯头管直行和右转，内侧的管左转', () => {
    for (const { post } of listPosts('四车道十字')) {
      const [outer, inner] = post.heads;
      expect((inner?.light.startMs ?? 0) - (outer?.light.startMs ?? 0)).toBe(7_000);
    }
  });
});
