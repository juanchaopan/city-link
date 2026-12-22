/**
 * 把首尾相接的线合成一条：分几次修成的一条路或铁轨，数据里也只有一条。
 *
 * 结果只由格子的连法决定，和先后次序无关：一格上只有两条腿时直着、转弯都接上；还有别的线时只接
 * 笔直相对的两条，拐弯的线在那里断开。每条线固定从编号小的一头起头。
 */

import { addToGroup } from './grouping';
import { isSingleTile, readLineTopology, splitAtBends } from './line-joints';
import type { LineEnd, LineRecord, LineTopology } from './line-joints';
import { orientPath, orientRing, stepDir } from './line-path';
import { tileEdgeKey } from './rail-network';

/** 协议允许的单条路或铁轨的格数上限；接起来会超过时就不接。 */
export const MAX_LINE_TILES = 4_096;

/** 整理后的一条线。 */
export interface TidiedLine {
  /** 沿用的编号，取参与合并的里面最小的；没有编号可用时要新分配。 */
  readonly id: number | undefined;
  readonly kind: number;
  readonly tiles: readonly number[];
}

/** 一层线整理前后的差别；没有变化的线不列出。 */
export interface LineRewrite {
  /** 编号不再使用，或有格子归了别的编号的线，升序。 */
  readonly released: readonly number[];
  readonly lines: readonly TidiedLine[];
  /** 格子不变、只换了起头一端的线。 */
  readonly reoriented: readonly TidiedLine[];
}

interface Fragment {
  readonly line: LineRecord;
  readonly tiles: readonly number[];
  readonly isRing: boolean;
}

/** 截的一头，编号是截的序号乘 2，末尾那头再加 1。 */
type FragmentEnd = number;

/** 接起来的两头；每一头最多出现在一处接头里。 */
interface Joint {
  readonly a: FragmentEnd;
  readonly b: FragmentEnd;
  /** 两头在同一格；否则是挨着的两格。 */
  readonly shared: boolean;
  readonly key: number;
}

interface LayerContext {
  readonly topology: LineTopology;
  readonly isCore: (tile: number) => boolean;
  readonly fragments: readonly Fragment[];
  /** 线原来的一头现在是哪一截的哪一头；不能动的线没有。 */
  readonly endOf: (end: LineEnd) => FragmentEnd | undefined;
}

function buildFragments(
  lines: readonly LineRecord[],
  topology: LineTopology,
  isCore: (tile: number) => boolean,
): LayerContext {
  const fragments: Fragment[] = [];
  const outerEnds = new Map<LineRecord, readonly [FragmentEnd, FragmentEnd]>();
  for (const line of lines) {
    if (!line.settled) continue;
    const { paths, isRing, keepsEnds } = splitAtBends(line, topology, isCore);
    // 正对着接头的线还不能动时，换接头的位置会让两边不通，所以这一圈先原样留着
    if (isRing && (topology.linkArms[line.tiles[0] ?? 0] ?? 0) > 0) continue;
    const first = fragments.length;
    for (const tiles of paths) fragments.push({ line, tiles, isRing });
    if (keepsEnds) outerEnds.set(line, [first * 2, fragments.length * 2 - 1]);
  }
  const endOf = (end: LineEnd): FragmentEnd | undefined =>
    outerEnds.get(end.line)?.[end.atStart ? 0 : 1];
  return { topology, isCore, fragments, endOf };
}

interface SharedEnd {
  readonly end: FragmentEnd;
  readonly kind: number;
  readonly inward: number;
}

function groupEndsByTile({ fragments, isCore }: LayerContext): Map<number, SharedEnd[]> {
  const groups = new Map<number, SharedEnd[]>();
  const add = (end: FragmentEnd, kind: number, tile: number, inner: number): void => {
    if (isCore(tile)) addToGroup(groups, tile, { end, kind, inward: stepDir(tile, inner) });
  };
  fragments.forEach(({ line, tiles, isRing }, index) => {
    const last = tiles.length - 1;
    if (isRing || last < 1) return;
    add(index * 2, line.kind, tiles[0] ?? 0, tiles[1] ?? 0);
    add(index * 2 + 1, line.kind, tiles[last] ?? 0, tiles[last - 1] ?? 0);
  });
  return groups;
}

/** 一格上要接起来的两头：只有这两条腿时都接，还有别的腿时只接笔直相对的一对。 */
function pairSharedEnds(group: readonly SharedEnd[], armCount: number): [SharedEnd, SharedEnd][] {
  if (armCount === 2) {
    const [first, second] = group;
    if (!first || !second) return [];
    const joins = first.kind === second.kind && first.inward !== second.inward;
    return joins ? [[first, second]] : [];
  }
  const facing = (kind: number, inward: number): SharedEnd[] =>
    group.filter((item) => item.kind === kind && item.inward === inward);
  return group.flatMap((item): [SharedEnd, SharedEnd][] => {
    const opposite = facing(item.kind, 7 - item.inward);
    const [partner] = opposite;
    const isOnlyPair = opposite.length === 1 && facing(item.kind, item.inward).length === 1;
    return partner && isOnlyPair && item.end < partner.end ? [[item, partner]] : [];
  });
}

function findSharedJoints(ctx: LayerContext): Joint[] {
  const { ownArms, linkArms } = ctx.topology;
  return [...groupEndsByTile(ctx)].flatMap(([tile, group]) =>
    pairSharedEnds(group, (ownArms[tile] ?? 0) + (linkArms[tile] ?? 0)).map(([a, b]) => ({
      a: a.end,
      b: b.end,
      shared: true,
      key: tileEdgeKey(tile, tile),
    })),
  );
}

/** 同一格上没有另一条同样的线朝同一个方向结束，不会分不清该接哪一条。 */
function isLoneEnd({ topology, isCore }: LayerContext, end: LineEnd): boolean {
  const rivals = (topology.endsByTile.get(end.tile) ?? []).filter(
    (other) => other.inward === end.inward && other.line.kind === end.line.kind,
  );
  return rivals.length === 1 && isCore(end.tile);
}

/** 把挨着的两头接起来；等级不同、有一边不能动或者分不清该接谁时不接。 */
function linkEnds(ctx: LayerContext, from: LineEnd, to: LineEnd): Joint[] {
  const a = ctx.endOf(from);
  const b = ctx.endOf(to);
  if (a === undefined || b === undefined || from.line.kind !== to.line.kind) return [];
  if (!isLoneEnd(ctx, from) || !isLoneEnd(ctx, to)) return [];
  return [{ a, b, shared: false, key: tileEdgeKey(from.tile, to.tile) }];
}

function findLinkJoints(ctx: LayerContext): Joint[] {
  return ctx.topology.links.flatMap(({ from, to }) =>
    isSingleTile(to.line) ? [] : linkEnds(ctx, from, to),
  );
}

function listSettledSingles({ topology, isCore }: LayerContext): LineEnd[] {
  return [...topology.endsByTile.values()]
    .flat()
    .filter(({ line, tile }) => isSingleTile(line) && line.settled && isCore(tile));
}

function listEndsPointingAt({ topology }: LayerContext, single: LineEnd): LineEnd[] {
  return topology.links.filter(({ to }) => to === single).map(({ from }) => from);
}

/**
 * 只有一格的线：正对着它的一条或两条线都能动时接上，这一格变成那条线的一头或中间。
 *
 * 还有不能动的线正对着它时先不接，否则那条线完工后就对不上端点了。
 */
function joinThroughSingle(ctx: LayerContext, single: LineEnd): Joint[] {
  const side = ctx.endOf(single);
  const pointing = listEndsPointingAt(ctx, single);
  const joinable = pointing.every((from) => {
    const isFree = from.line.kind === single.line.kind && ctx.endOf(from) !== undefined;
    return isFree && isLoneEnd(ctx, from);
  });
  if (side === undefined || !joinable || pointing.length > 2) return [];
  return pointing.map((from, i) => ({
    a: side + i,
    b: ctx.endOf(from) ?? 0,
    shared: false,
    key: tileEdgeKey(single.tile, from.tile),
  }));
}

/** 靠一格垫着才相通的拐角：正对着这一格的线，和从这一格起头的另一条线直接接起来。 */
function joinAroundSingle(ctx: LayerContext, single: LineEnd): Joint[] {
  const ends = ctx.topology.endsByTile.get(single.tile) ?? [];
  const corner = ends.find(({ line }) => !isSingleTile(line));
  const [from, ...others] = listEndsPointingAt(ctx, single);
  // 几条单格的线叠在一起时，只由第一条来接
  const isFirst = ends.find(({ line }) => isSingleTile(line)) === single;
  if (!corner || !from || others.length > 0 || !isFirst) return [];
  // 笔直相对的一对已经直接对得上
  return from.inward + corner.inward === 7 ? [] : linkEnds(ctx, from, corner);
}

function findSingleTileJoints(ctx: LayerContext, single: LineEnd): Joint[] {
  const { ownArms, linkArms, endsByTile } = ctx.topology;
  const { tile } = single;
  const armCount = ownArms[tile] ?? 0;
  if (armCount === 1 && linkArms[tile] === 1) return joinAroundSingle(ctx, single);
  const isAlone = armCount === 0 && endsByTile.get(tile)?.length === 1;
  return isAlone ? joinThroughSingle(ctx, single) : [];
}

/** 每一头接着谁；接完超过格数上限的不接。 */
function connectFragments(
  fragments: readonly Fragment[],
  joints: readonly Joint[],
): Map<FragmentEnd, Joint> {
  const roots = fragments.map((_, i) => i);
  const lengths = fragments.map(({ tiles }) => tiles.length);
  const rootOf = (index: number): number => {
    let root = index;
    while (roots[root] !== root) root = roots[root] ?? root;
    roots[index] = root;
    return root;
  };
  const jointAt = new Map<FragmentEnd, Joint>();
  for (const joint of [...joints].sort((x, y) => x.key - y.key || x.a - y.a)) {
    const rootA = rootOf(joint.a >> 1);
    const rootB = rootOf(joint.b >> 1);
    const added = rootA === rootB ? 1 : (lengths[rootB] ?? 0);
    const length = (lengths[rootA] ?? 0) + added - (joint.shared ? 1 : 0);
    if (length > MAX_LINE_TILES) continue;
    roots[rootB] = rootA;
    lengths[rootA] = length;
    jointAt.set(joint.a, joint);
    jointAt.set(joint.b, joint);
  }
  return jointAt;
}

/** 只有一格、又压在别的线上的多余的线。 */
interface CoveredSingles {
  /** 压在等级相同的线上，并进那条线。 */
  readonly hostOf: ReadonlyMap<LineRecord, LineRecord>;
  /** 压在等级更高的线上，直接去掉。 */
  readonly dropped: ReadonlySet<LineRecord>;
}

/** 还有线靠这一格才接得上，或者这一格比下面的线等级高时，不算多余。 */
function findCoveredSingles(
  ctx: LayerContext,
  singles: readonly LineEnd[],
  jointAt: ReadonlyMap<FragmentEnd, Joint>,
): CoveredSingles {
  const hostOf = new Map<LineRecord, LineRecord>();
  const dropped = new Set<LineRecord>();
  for (const single of singles) {
    const { line, tile } = single;
    const isNeeded = listEndsPointingAt(ctx, single).some((from) => {
      const end = ctx.endOf(from);
      return end === undefined || !jointAt.has(end);
    });
    if (isNeeded) continue;
    const covering = ctx.fragments.filter(({ tiles }) => tiles.includes(tile));
    const sameKind = covering.filter((other) => other.line.kind === line.kind);
    const host =
      sameKind.find(({ tiles }) => tiles.length > 1) ??
      sameKind.find((other) => other.line.id < line.id);
    if (host) hostOf.set(line, host.line);
    else if (covering.some((other) => other.tiles.length > 1 && other.line.kind > line.kind)) {
      dropped.add(line);
    }
  }
  return { hostOf, dropped };
}

interface Chain {
  readonly tiles: readonly number[];
  readonly lines: ReadonlySet<LineRecord>;
}

interface ChainWalk {
  readonly tiles: number[];
  readonly lines: Set<LineRecord>;
  readonly ends: FragmentEnd[];
}

/** 把一截从 `end` 这一头接到已经走过的格子后面。 */
function appendFragment(
  walk: ChainWalk,
  { line, tiles }: Fragment,
  end: FragmentEnd,
  sharesFirstTile: boolean,
): void {
  const path = end % 2 === 0 ? tiles : [...tiles].reverse();
  for (const tile of sharesFirstTile ? path.slice(1) : path) walk.tiles.push(tile);
  walk.lines.add(line);
  walk.ends.push(end, end ^ 1);
}

/** 从 `start` 这一头往里走，把接着的各截依次连起来；绕回出发的一头就是一圈。 */
function walkChain(
  fragments: readonly Fragment[],
  jointAt: ReadonlyMap<FragmentEnd, Joint>,
  start: FragmentEnd,
): ChainWalk & { readonly isRing: boolean } {
  const walk: ChainWalk = { tiles: [], lines: new Set(), ends: [] };
  let joint: Joint | undefined;
  let end = start;
  do {
    const fragment = fragments[end >> 1];
    if (!fragment) break;
    const exit = end ^ 1;
    appendFragment(walk, fragment, end, joint?.shared === true);
    joint = jointAt.get(exit);
    if (!joint) return { ...walk, isRing: fragment.isRing };
    end = joint.a === exit ? joint.b : joint.a;
  } while (end !== start);
  if (joint?.shared === false) walk.tiles.push(walk.tiles[0] ?? 0);
  return { ...walk, isRing: true };
}

function buildChains(
  fragments: readonly Fragment[],
  jointAt: ReadonlyMap<FragmentEnd, Joint>,
): Chain[] {
  const allEnds = fragments.flatMap((_, i) => [i * 2, i * 2 + 1]);
  const freeEnds = allEnds.filter((end) => !jointAt.has(end));
  const visited = new Set<FragmentEnd>();
  return [...freeEnds, ...allEnds].flatMap((start) => {
    if (visited.has(start)) return [];
    const { tiles, lines, ends, isRing } = walkChain(fragments, jointAt, start);
    for (const end of ends) visited.add(end);
    return [{ tiles: isRing ? orientRing(tiles) : orientPath(tiles), lines }];
  });
}

function removeCoveredSingles(
  chains: readonly Chain[],
  { hostOf, dropped }: CoveredSingles,
): readonly Chain[] {
  if (hostOf.size + dropped.size === 0) return chains;
  return chains
    .filter(({ lines }) => ![...lines].some((line) => hostOf.has(line) || dropped.has(line)))
    .map(({ tiles, lines }) => {
      const covered = [...hostOf]
        .filter(([single, host]) => lines.has(host) && tiles.includes(single.tiles[0] ?? -1))
        .map(([single]) => single);
      return { tiles, lines: new Set([...lines, ...covered]) };
    });
}

function isSamePath(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((tile, i) => tile === b[i]);
}

interface NumberedChain {
  readonly tiles: readonly number[];
  /** 合成这条线的各条线，按编号升序。 */
  readonly sources: readonly LineRecord[];
  readonly sortKey: readonly [id: number, firstTile: number, secondTile: number];
}

function listChainsInIdOrder(chains: readonly Chain[]): NumberedChain[] {
  return chains
    .map(({ tiles, lines }): NumberedChain => {
      const sources = [...lines].sort((a, b) => a.id - b.id);
      return { tiles, sources, sortKey: [sources[0]?.id ?? 0, tiles[0] ?? 0, tiles[1] ?? 0] };
    })
    .sort(({ sortKey: a }, { sortKey: b }) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

/** 依次给每条线分编号，并挑出真正变了的。 */
function compareWithOriginals(
  chains: readonly Chain[],
  dropped: ReadonlySet<LineRecord>,
): LineRewrite {
  const usedIds = new Set<number>();
  const released = new Set([...dropped].map(({ id }) => id));
  const lines: TidiedLine[] = [];
  const reoriented: TidiedLine[] = [];
  for (const { tiles, sources } of listChainsInIdOrder(chains)) {
    const [first] = sources;
    if (!first) continue;
    const { kind } = first;
    if (sources.length === 1 && tiles.length === first.tiles.length) {
      if (!isSamePath(tiles, first.tiles)) reoriented.push({ id: first.id, kind, tiles });
      continue;
    }
    const id = sources.find((source) => !usedIds.has(source.id))?.id;
    if (id !== undefined) usedIds.add(id);
    lines.push({ id, kind, tiles });
    for (const source of sources) if (source.id !== id) released.add(source.id);
  }
  return { released: [...released].sort((a, b) => a - b), lines, reoriented };
}

/** 整理一层线：`isCore` 圈出这次要看的格子，`lines` 要包含碰到这些格子和它们邻格的全部线，按编号升序。 */
export function tidyLineLayer(
  lines: readonly LineRecord[],
  isCore: (tile: number) => boolean,
): LineRewrite {
  const topology = readLineTopology(lines);
  const ctx = buildFragments(lines, topology, isCore);
  const singles = listSettledSingles(ctx);
  const joints = [
    ...findSharedJoints(ctx),
    ...findLinkJoints(ctx),
    ...singles.flatMap((single) => findSingleTileJoints(ctx, single)),
  ];
  const jointAt = connectFragments(ctx.fragments, joints);
  const covered = findCoveredSingles(ctx, singles, jointAt);
  const chains = removeCoveredSingles(buildChains(ctx.fragments, jointAt), covered);
  return compareWithOriginals(chains, covered.dropped);
}
