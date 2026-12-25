/**
 * 路口类型是由哪个工程定下的。
 *
 * 建成后换路口，和修路时选环岛，都在工程上留一条记录；撤销或取消工程时据此恢复路口原来的类型。
 * 修路时选的环岛占地里有林要清的，清林工程接在修路工程后面也记一条：清完才建成环岛。
 */

import type { SyncConstruction } from '@city-link/protocol';
import type { IntersectionKind } from './codec-sections';

/** 一个工程对一个路口类型的改动。 */
export interface IntersectionWork {
  readonly constructionId: number;
  /** 路口的中心格。 */
  readonly tileIndex: number;
  readonly fromKind: IntersectionKind;
  readonly toKind: IntersectionKind;
}

/** 按路口中心格索引的记录；同一个路口的按先后排列，后一条的原类型就是前一条要换成的类型。 */
export type IntersectionWorks = Map<number, readonly IntersectionWork[]>;

/** 撤销一个工程以后，类型要恢复的路口。 */
export interface RevertedIntersection {
  readonly tileIndex: number;
  readonly kind: IntersectionKind;
}

/**
 * 工程是不是换路口。
 *
 * 道路和设施的等级从 1 开始，所以只有换路口的改造两头都是 0；服务端不知道路口是哪种，也靠这个认出它。
 */
export function isIntersectionConversion({
  kind,
  fromLevel,
  toLevel,
}: Pick<SyncConstruction, 'kind' | 'fromLevel' | 'toLevel'>): boolean {
  return kind === 'upgrade' && fromLevel === 0 && toLevel === 0;
}

/** 接在同一个路口已有的记录后面。 */
export function addIntersectionWork(works: IntersectionWorks, work: IntersectionWork): void {
  works.set(work.tileIndex, [...(works.get(work.tileIndex) ?? []), work]);
}

/** 按路口格子升序列出全部记录，同一个路口的保持先后。 */
export function listIntersectionWorks(works: IntersectionWorks): IntersectionWork[] {
  return [...works].sort(([a], [b]) => a - b).flatMap(([, chain]) => chain);
}

/** 一个工程改动的路口，升序。 */
export function listTilesOfIntersectionWork(
  works: IntersectionWorks,
  constructionId: number,
): number[] {
  return listIntersectionWorks(works)
    .filter((work) => work.constructionId === constructionId)
    .map(({ tileIndex }) => tileIndex);
}

/**
 * 撤销或取消这个工程以后会变回红绿灯的环岛；后面还有别的工程定过类型的路口不算。
 *
 * 清林工程只是等着环岛建成，没有另外定类型，所以跳过它们的记录。
 */
export function listAbandonedRoundabouts(
  works: IntersectionWorks,
  constructionId: number,
  isClearing: (constructionId: number) => boolean,
): number[] {
  return [...works.values()]
    .flatMap((chain) => chain.filter((work) => !isClearing(work.constructionId)).slice(-1))
    .filter(
      (last) =>
        last.constructionId === constructionId &&
        last.toKind === 'roundabout' &&
        last.fromKind === 'signal',
    )
    .map(({ tileIndex }) => tileIndex);
}

function replaceChain(
  works: IntersectionWorks,
  tileIndex: number,
  chain: readonly IntersectionWork[],
): void {
  if (chain.length > 0) works.set(tileIndex, chain);
  else works.delete(tileIndex);
}

/**
 * 工程了结，它定下的类型不会再退回去，去掉它的记录；路口类型不变。返回有没有去掉记录。
 *
 * 更早的记录一起去掉：就算那些工程还没完工，取消它们也不该改掉后来定下的类型。
 */
export function dropIntersectionWorks(works: IntersectionWorks, constructionId: number): boolean {
  let hasDropped = false;
  for (const [tileIndex, chain] of works) {
    const index = chain.findIndex((work) => work.constructionId === constructionId);
    if (index < 0) continue;
    replaceChain(works, tileIndex, chain.slice(index + 1));
    hasDropped = true;
  }
  return hasDropped;
}

/**
 * 去掉一个路口从 `start` 到 `end`（不含）的记录，后面那条的原类型接成 `fromKind`。
 *
 * 后面没有记录时，返回类型要恢复的路口；有的话路口保持它们定下的类型。
 */
function cutChain(
  works: IntersectionWorks,
  chain: readonly IntersectionWork[],
  { tileIndex, fromKind }: Pick<IntersectionWork, 'tileIndex' | 'fromKind'>,
  { start, end }: { readonly start: number; readonly end: number },
): RevertedIntersection[] {
  const [next, ...later] = chain.slice(end);
  replaceChain(works, tileIndex, [
    ...chain.slice(0, start),
    ...(next ? [{ ...next, fromKind }, ...later] : []),
  ]);
  return next ? [] : [{ tileIndex, kind: fromKind }];
}

/**
 * 工程被撤销或取消，去掉它的记录，返回类型要恢复的路口。
 *
 * 后面还有别的工程换过同一个路口时，路口保持它们定下的类型，只把下一条的原类型接到更早的那个。
 */
export function takeRevertedIntersections(
  works: IntersectionWorks,
  constructionId: number,
): RevertedIntersection[] {
  return [...works.values()].flatMap((chain) => {
    const start = chain.findIndex((work) => work.constructionId === constructionId);
    const removed = chain[start];
    return removed ? cutChain(works, chain, removed, { start, end: start + 1 }) : [];
  });
}

/**
 * 修路时选的环岛不建了：去掉它的清林工程和定下它的修路工程的记录，返回要变回红绿灯的路口。
 *
 * 修路时选的环岛原来都是红绿灯，定下它的记录就是清林前面连着的那几条换成环岛的。
 */
export function takeAbandonedRoundabouts(
  works: IntersectionWorks,
  clearingId: number,
): RevertedIntersection[] {
  return [...works.values()].flatMap((chain) => {
    const index = chain.findIndex((work) => work.constructionId === clearingId);
    const clearing = chain[index];
    if (!clearing) return [];
    const earlierKinds = chain.slice(0, index).map(({ toKind }) => toKind);
    return cutChain(
      works,
      chain,
      { ...clearing, fromKind: 'signal' },
      { start: earlierKinds.lastIndexOf('signal') + 1, end: index + 1 },
    );
  });
}
