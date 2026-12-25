import { describe, expect, it } from 'vitest';
import {
  addIntersectionWork,
  dropIntersectionWorks,
  listAbandonedRoundabouts,
  listIntersectionWorks,
  takeAbandonedRoundabouts,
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

function createWorks(records: readonly IntersectionWork[]): IntersectionWorks {
  const works: IntersectionWorks = new Map();
  for (const work of records) addIntersectionWork(works, work);
  return works;
}

describe('同一个路口先后换过几次，最后是环岛', () => {
  const RECORDS = [FIRST, SECOND, THIRD];

  it('撤掉最后一次，恢复成它之前的类型', () => {
    const works = createWorks(RECORDS);
    expect(takeRevertedIntersections(works, 3)).toEqual([{ tileIndex: TILE, kind: 'signal' }]);
    expect(listIntersectionWorks(works)).toEqual([FIRST, SECOND]);
  });

  it('撤掉最早一次，路口的类型不动，再依次撤掉后面的回到最初', () => {
    const works = createWorks(RECORDS);
    expect(takeRevertedIntersections(works, 1)).toEqual([]);
    expect(listIntersectionWorks(works)).toEqual([{ ...SECOND, fromKind: 'signal' }, THIRD]);
    expect(takeRevertedIntersections(works, 3)).toEqual([{ tileIndex: TILE, kind: 'signal' }]);
    expect(takeRevertedIntersections(works, 2)).toEqual([{ tileIndex: TILE, kind: 'signal' }]);
    expect(works.size).toBe(0);
  });

  it('中间一次了结以后，更早的也不能再撤', () => {
    const works = createWorks(RECORDS);
    expect(dropIntersectionWorks(works, 2)).toBe(true);
    expect(listIntersectionWorks(works)).toEqual([THIRD]);
    expect(takeRevertedIntersections(works, 1)).toEqual([]);
  });

  it('没有定过路口类型的工程了结时，记录不动', () => {
    const works = createWorks(RECORDS);
    expect(dropIntersectionWorks(works, 9)).toBe(false);
    expect(listIntersectionWorks(works)).toEqual(RECORDS);
  });
});

describe('修路时选的环岛，两条路各记一条，清林接在后面', () => {
  const CLEARING_ID = 6;
  const PLANNED: readonly IntersectionWork[] = [
    { ...FIRST, constructionId: 4 },
    { ...FIRST, constructionId: 5, fromKind: 'roundabout' },
    { ...FIRST, constructionId: CLEARING_ID, fromKind: 'roundabout' },
  ];
  const isClearing = (id: number): boolean => id === CLEARING_ID;

  it('只剩一条路时，取消它环岛才消失；清林的记录不算', () => {
    const works = createWorks(PLANNED);
    expect(listAbandonedRoundabouts(works, 5, isClearing)).toEqual([]);
    expect(takeRevertedIntersections(works, 4)).toEqual([]);
    expect(listAbandonedRoundabouts(works, 5, isClearing)).toEqual([TILE]);
  });

  it('取消清林，几条记录一起去掉，路口变回红绿灯', () => {
    const works = createWorks(PLANNED);
    expect(takeAbandonedRoundabouts(works, CLEARING_ID)).toEqual([
      { tileIndex: TILE, kind: 'signal' },
    ]);
    expect(works.size).toBe(0);
  });

  it('前后又换过别的类型时，那些记录留着，路口类型不动', () => {
    const later = { ...SECOND, constructionId: 7 };
    const works = createWorks([FIRST, SECOND, ...PLANNED, later]);
    expect(takeAbandonedRoundabouts(works, CLEARING_ID)).toEqual([]);
    expect(listIntersectionWorks(works)).toEqual([FIRST, SECOND, { ...later, fromKind: 'signal' }]);
  });
});
