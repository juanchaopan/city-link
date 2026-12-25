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

/** 每条进路的灯杆；路没变时进路还是同一个对象，灯杆也就不用重算。 */
type KnownPosts = WeakMap<RoadApproach, SignalPost | null>;

/** 一个分块里的灯杆。 */
interface ChunkLamps {
  /** 按第几次改动后的路算的。 */
  readonly revision: number;
  /** 灯杆的全部内容；两次相同，画出来就一样。 */
  readonly look: string;
  readonly props: readonly StreetProp[];
}

const NO_LAMPS: ChunkLamps = { revision: 0, look: '[]', props: [] };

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

/** 算一份路网里每条进路的灯杆，算过的留在 `posts` 里。 */
export function createPostFinder(
  plan: RoadPlan,
  posts: KnownPosts = new WeakMap(),
): (approach: RoadApproach) => SignalPost | null {
  const locatePole = createPoleLocator(plan);
  const cycles = new Map<RoadJunction, ReadonlyMap<RoadLeg, ApproachSignal>>();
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

/** 从一个分块里的路口出去的进路。 */
function listApproachesIn({ network, approaches }: RoadPlan, chunkIdx: number): RoadApproach[] {
  return (network.nodesByChunk[chunkIdx] ?? [])
    .filter(({ junction }) => junction)
    .flatMap(({ legs }) => legs.flatMap((leg) => approaches.get(leg) ?? []));
}

/** 红绿灯图层的内容；画在楼的图层里，这里只管灯在哪里、亮什么颜色。 */
export class SignalLamps implements StreetPropSource {
  private readonly textures = new LampTextures();
  private readonly posts: KnownPosts = new WeakMap();
  private readonly lampsByChunk = new Map<number, ChunkLamps>();
  private plan: RoadPlan | null = null;
  private findPost: ReturnType<typeof createPostFinder> = () => null;

  setPlan(plan: RoadPlan): void {
    if (plan === this.plan) return;
    this.plan = plan;
    this.findPost = createPostFinder(plan, this.posts);
  }

  setTime(timeMs: number): void {
    this.textures.setTime(timeMs);
  }

  /** 路变了但这一块的灯杆没变样时，返回的还是原来那个数组。 */
  listProps(chunkIdx: number): readonly StreetProp[] {
    const { plan } = this;
    const known = this.lampsByChunk.get(chunkIdx) ?? NO_LAMPS;
    if (!plan) return known.props;
    const chunks = listChunksAround(chunkIdx);
    const changedAt = Math.max(...chunks.map((chunk) => plan.chunkRevisions[chunk] ?? 0));
    if (changedAt <= known.revision) return known.props;
    const posts = this.listPosts(plan, chunks, chunkIdx);
    const look = JSON.stringify(posts);
    const props = look === known.look ? known.props : posts.map((post) => this.createProp(post));
    this.lampsByChunk.set(chunkIdx, { revision: plan.revision, look, props });
    return props;
  }

  destroy(): void {
    this.textures.destroy();
  }

  /** 立在 `chunkIdx` 里的灯杆，它们的路口在 `chunks` 里。 */
  private listPosts(plan: RoadPlan, chunks: readonly number[], chunkIdx: number): SignalPost[] {
    return chunks
      .flatMap((chunk) => listApproachesIn(plan, chunk))
      .flatMap((approach) => this.findPost(approach) ?? [])
      .filter((post) => chunkOfPost(post) === chunkIdx)
      .sort((a, b) => a.base.y - b.base.y || a.base.x - b.base.x);
  }

  private createProp(post: SignalPost): StreetProp {
    return {
      x: post.base.x,
      y: post.base.y,
      draw: (g) => {
        drawSignalPost(g, post, (light) => this.textures.textureOf(light));
      },
    };
  }
}
