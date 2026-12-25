import { describe, expect, it } from 'vitest';
import {
  addIntersectionWork,
  dropIntersectionWorks,
  listIntersectionWorks,
  takeRevertedIntersections,
} from './intersection-works';
import type { IntersectionWork, IntersectionWorks } from './intersection-works';

const TILE = 100;
const FIRST: IntersectionWork = {
  constructionId: 1,
  tileIndex: TILE,
  fromKind: 'signal',
  toKind: 'roundabout',
};
const SECOND: IntersectionWork = {
  constructionId: 2,
  tileIndex: TILE,
  fromKind: 'roundabout',
  toKind: 'signal',
};
const THIRD: IntersectionWork = { ...FIRST, constructionId: 3 };

/** 同一个路口先后换了三次，最后是环岛。 */
function createWorks(): IntersectionWorks {
  const works: IntersectionWorks = new Map();
  for (const work of [FIRST, SECOND, THIRD]) addIntersectionWork(works, work);
  return works;
}

describe('同一个路口先后换过几次', () => {
  it('撤掉最后一次，恢复成它之前的类型', () => {
    const works = createWorks();
    expect(takeRevertedIntersections(works, 3)).toEqual([{ tileIndex: TILE, kind: 'signal' }]);
    expect(listIntersectionWorks(works)).toEqual([FIRST, SECOND]);
  });

  it('撤掉最早一次，路口的类型不动，再依次撤掉后面的回到最初', () => {
    const works = createWorks();
    expect(takeRevertedIntersections(works, 1)).toEqual([]);
    expect(listIntersectionWorks(works)).toEqual([{ ...SECOND, fromKind: 'signal' }, THIRD]);
    expect(takeRevertedIntersections(works, 3)).toEqual([{ tileIndex: TILE, kind: 'signal' }]);
    expect(takeRevertedIntersections(works, 2)).toEqual([{ tileIndex: TILE, kind: 'signal' }]);
    expect(works.size).toBe(0);
  });

  it('中间一次了结以后，更早的也不能再撤', () => {
    const works = createWorks();
    dropIntersectionWorks(works, 2);
    expect(listIntersectionWorks(works)).toEqual([THIRD]);
    expect(takeRevertedIntersections(works, 1)).toEqual([]);
  });
});
