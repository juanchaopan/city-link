/**
 * 路口类型是由哪个工程定下的。
 *
 * 建成后换路口，和修路时选环岛，都在工程上留一条记录；撤销或取消工程时据此恢复路口原来的类型。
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

/** 撤销或取消这个工程以后会变回红绿灯的环岛；后面还有别的工程定过类型的路口不算。 */
export function listAbandonedRoundabouts(
  works: IntersectionWorks,
  constructionId: number,
): number[] {
  return [...works.values()]
    .flatMap((chain) => chain.slice(-1))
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
 * 工程了结，它定下的类型不会再退回去，去掉它的记录；路口类型不变。
 *
 * 更早的记录一起去掉：就算那些工程还没完工，取消它们也不该改掉后来定下的类型。
 */
export function dropIntersectionWorks(works: IntersectionWorks, constructionId: number): void {
  for (const [tileIndex, chain] of works) {
    const index = chain.findIndex((work) => work.constructionId === constructionId);
    if (index >= 0) replaceChain(works, tileIndex, chain.slice(index + 1));
  }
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
  const reverted: RevertedIntersection[] = [];
  for (const [tileIndex, chain] of works) {
    const index = chain.findIndex((work) => work.constructionId === constructionId);
    const removed = chain[index];
    if (!removed) continue;
    const [next, ...later] = chain.slice(index + 1);
    const { fromKind } = removed;
    if (!next) reverted.push({ tileIndex, kind: fromKind });
    replaceChain(works, tileIndex, [
      ...chain.slice(0, index),
      ...(next ? [{ ...next, fromKind }, ...later] : []),
    ]);
  }
  return reverted;
}
