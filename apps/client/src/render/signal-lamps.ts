/** 全城的红绿灯：每条进路一根灯杆，按分块取出来和楼一起画，前后遮挡才对。 */

import type { StreetProp, StreetPropSource } from './building-chunks';
import { LampTextures } from './lamp-textures';
import { CHUNKS_PER_AXIS, MAP_SIZE } from './map-camera';
import type { RoadApproach, RoadPlan } from './road-approach';
import type { RoadJunction, RoadLeg } from './road-network';
import { chunkIndexOfTile } from './road-projection';
import { type ApproachSignal, listSignalLegs, planSignalCycle } from './signal-cycle';
import { createPoleLocator } from './signal-pole';
import { createSignalPost, drawSignalPost, type SignalPost } from './signal-post';

/** 一个分块连同四周一圈分块；灯杆可能立在路口隔壁的分块里。 */
export function listChunksAround(chunkIdx: number): number[] {
  const cx = chunkIdx % CHUNKS_PER_AXIS;
  const cy = Math.floor(chunkIdx / CHUNKS_PER_AXIS);
  const chunks: number[] = [];
  for (let y = Math.max(0, cy - 1); y <= Math.min(CHUNKS_PER_AXIS - 1, cy + 1); y += 1) {
    for (let x = Math.max(0, cx - 1); x <= Math.min(CHUNKS_PER_AXIS - 1, cx + 1); x += 1) {
      chunks.push(y * CHUNKS_PER_AXIS + x);
    }
  }
  return chunks;
}

const chunkOfPost = ({ base }: SignalPost): number =>
  chunkIndexOfTile(Math.round(base.y) * MAP_SIZE + Math.round(base.x));

/** 算一份路网里每条进路的灯杆，算过的留着。 */
export function createPostFinder(plan: RoadPlan): (approach: RoadApproach) => SignalPost | null {
  const locatePole = createPoleLocator(plan);
  const cycles = new Map<RoadJunction, ReadonlyMap<RoadLeg, ApproachSignal>>();
  const posts = new Map<RoadApproach, SignalPost | null>();
  const signalOf = ({ junction, leg }: RoadApproach): ApproachSignal | undefined => {
    const cycle = cycles.get(junction) ?? planSignalCycle(listSignalLegs(plan, junction));
    cycles.set(junction, cycle);
    return cycle.get(leg);
  };
  return (approach) => {
    const known = posts.get(approach);
    if (known !== undefined) return known;
    const pole = locatePole(approach);
    const signal = pole && signalOf(approach);
    const post = pole && signal ? createSignalPost(pole, approach.leg.kind, signal) : null;
    posts.set(approach, post);
    return post;
  };
}

function groupApproachesByChunk({ approaches }: RoadPlan): Map<number, RoadApproach[]> {
  const byChunk = new Map<number, RoadApproach[]>();
  for (const [leg, approach] of approaches) {
    const chunkIdx = chunkIndexOfTile(leg.from.tile);
    const list = byChunk.get(chunkIdx) ?? [];
    byChunk.set(chunkIdx, list);
    list.push(approach);
  }
  return byChunk;
}

/** 红绿灯图层的内容；画在楼的图层里，这里只管灯在哪里、亮什么颜色。 */
export class SignalLamps implements StreetPropSource {
  private readonly textures = new LampTextures();
  private plan: RoadPlan | null = null;
  private approachesByChunk = new Map<number, RoadApproach[]>();
  private findPost: ReturnType<typeof createPostFinder> = () => null;

  setPlan(plan: RoadPlan): void {
    if (plan === this.plan) return;
    this.plan = plan;
    this.approachesByChunk = groupApproachesByChunk(plan);
    this.findPost = createPostFinder(plan);
  }

  setTime(timeMs: number): void {
    this.textures.setTime(timeMs);
  }

  listProps(chunkIdx: number): StreetProp[] {
    return listChunksAround(chunkIdx)
      .flatMap((around) => this.approachesByChunk.get(around) ?? [])
      .flatMap((approach) => this.findPost(approach) ?? [])
      .filter((post) => chunkOfPost(post) === chunkIdx)
      .map((post) => ({
        x: post.base.x,
        y: post.base.y,
        draw: (g) => {
          drawSignalPost(g, post, (light) => this.textures.textureOf(light));
        },
      }));
  }

  destroy(): void {
    this.textures.destroy();
  }
}
