import { describe, expect, it } from 'vitest';
import { buildBusRoadNetwork } from './bus-route';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { MAX_LINE_TILES } from './line-merge';
import { tidyLines } from './line-tidy';
import { commitRailPlan, commitRailStation } from './rail-actions';
import { getRailNetwork, tileEdgeKey } from './rail-network';
import { previewRailPlan } from './rail-planner';
import { previewRailStation } from './rail-station-planner';
import { cancelConstruction, commitDemolish, commitRoadPlan, undoLastAction } from './road-actions';
import { previewDemolish, previewRoadPlan } from './road-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import { listRailSegments, listRoadSegments, upsertRailSegment } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

type Grade = 'two_lane' | 'four_lane' | 'highway';
type Stroke = readonly [grade: Grade, ...points: Point[]];

const NOW = 1_000_000;

const H = (y: number, from: number, to: number): [Point, Point] => [
  [from, y],
  [to, y],
];
const V = (x: number, from: number, to: number): [Point, Point] => [
  [x, from],
  [x, to],
];

function layRail(state: CitySimState, id: number, points: readonly Point[]): void {
  const tiles = traceTiles(...points);
  upsertRailSegment(state, { id, tiles, length: tiles.length });
}

function railTiles(state: CitySimState): number[][] {
  return listRailSegments(state).map(({ tiles }) => [...tiles]);
}

function roadTiles(state: CitySimState): number[][] {
  return listRoadSegments(state).map(({ tiles }) => tiles);
}

/** 和编号无关的路网内容：每条路的等级和格子。 */
function roadContents(state: CitySimState): string[] {
  return listRoadSegments(state)
    .map(({ grade, tiles }) => `${grade}:${tiles.join(',')}`)
    .sort();
}

function contentOf(...strokes: readonly Stroke[]): string[] {
  return strokes.map(([grade, ...points]) => `${grade}:${traceTiles(...points).join(',')}`).sort();
}

function mustOk<T extends { readonly ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

/** 按正常流程修一笔路，返回落盘结果。 */
function buildRoad(city: TransitTestCity, ...[grade, ...points]: Stroke) {
  const plan = previewRoadPlan(city.state, city.terrain, {
    grade,
    segments: points.slice(1).map((to, i) => traceTiles(points[i] ?? to, to)),
  });
  expect(plan.errorCodes).toEqual([]);
  return mustOk(commitRoadPlan(city.state, city.terrain, plan, city.now));
}

/** 等工程完工，再等下一帧整理；返回整理换掉的线。 */
function settle(city: TransitTestCity) {
  return [900, 1].flatMap((seconds) =>
    advance(city, seconds).flatMap((event) => (event.type === 'lines_tidied' ? [event] : [])),
  );
}

function demolishAt(city: TransitTestCity, x: number, y: number) {
  const preview = previewDemolish(city.state, { tiles: [tileIndexOf(x, y)] });
  return { preview, ...mustOk(commitDemolish(city.state, preview, city.now)) };
}

function layStrokes(strokes: readonly Stroke[]): TransitTestCity {
  const city = createTransitTestCity();
  for (const [grade, ...points] of strokes) layRoad(city, points, grade);
  return city;
}

function layTwoLane(...strokes: readonly (readonly Point[])[]): TransitTestCity {
  return layStrokes(strokes.map((points): Stroke => ['two_lane', ...points]));
}

function tidyTwoLane(...strokes: readonly (readonly Point[])[]): number[][] {
  const { state } = layTwoLane(...strokes);
  tidyLines(state, NOW);
  return roadTiles(state);
}

/** 每一格的通向，以及每一格和哪些格相通。 */
function readConnectivity(state: CitySimState) {
  const { dirMask, component } = buildBusRoadNetwork(state, BALANCE_CONFIG_V1);
  const firstTileOf = new Map<number, number>();
  const pieces = Array.from(component, (label, tile) => {
    if (label !== 0 && !firstTileOf.has(label)) firstTileOf.set(label, tile);
    return firstTileOf.get(label) ?? 0;
  });
  return { dirMask: dirMask.join(), pieces: pieces.join(), pieceCount: firstTileOf.size };
}

describe('哪些线合成一条', () => {
  it('同格相接和正对着挨在一起的都合并，直着、转弯都行，沿用最小的编号', () => {
    const { state } = layTwoLane(H(10, 10, 20), H(10, 30, 21), V(30, 10, 20));
    const [first, second, third] = listRoadSegments(state).map(({ id }) => id);
    const tiles = traceTiles([10, 10], [30, 10], [30, 20]);
    expect(tidyLines(state, NOW)).toMatchObject({
      roadsRemove: [second, third],
      roadsUpsert: [{ id: first, length: 31, tiles }],
      railsRemove: [],
      railsUpsert: [],
    });
    expect(roadTiles(state)).toEqual([tiles]);
  });

  it('路口上只合并笔直相对的两段，拐弯的一条在路口断开', () => {
    const expected = contentOf(['two_lane', ...H(10, 10, 30)], ['two_lane', ...V(20, 10, 20)]);
    const bent: Point[] = [
      [10, 10],
      [20, 10],
      [20, 20],
    ];
    for (const strokes of [
      [H(10, 10, 20), H(10, 20, 30), V(20, 10, 20)],
      [bent, H(10, 20, 30)],
    ]) {
      const { state } = layTwoLane(...strokes);
      tidyLines(state, NOW);
      expect(roadContents(state)).toEqual(expected);
    }
  });

  it('等级不同的不合并，挨着但没有正对的不合并', () => {
    const { state } = layStrokes([
      ['two_lane', ...H(10, 10, 20)],
      ['four_lane', ...H(10, 20, 30)],
      ['highway', ...H(10, 31, 40)],
      ['two_lane', ...V(21, 11, 20)],
    ]);
    expect(tidyLines(state, NOW)).toBeUndefined();
    expect(state.roads.count).toBe(4);
  });

  it('首尾相接成一圈时存成一条闭合的线，从编号最小的格子起头', () => {
    const ring = traceTiles([10, 10], [20, 10], [20, 20], [10, 20], [10, 10]);
    const lower: readonly Point[] = [
      [20, 15],
      [20, 20],
      [10, 20],
      [10, 15],
    ];
    const upper: readonly Point[] = [
      [10, 15],
      [10, 10],
      [20, 10],
      [20, 15],
    ];
    expect(tidyTwoLane(lower, upper)).toEqual([ring]);
    expect(tidyTwoLane(upper, lower)).toEqual([ring]);
  });

  it('只有一格的线并进正对着它的线里；压在等级不同的线上又没有用处时去掉', () => {
    expect(tidyTwoLane(H(10, 10, 14), H(10, 15, 15), H(10, 16, 20))).toEqual([
      traceTiles(...H(10, 10, 20)),
    ]);
    const { state } = layStrokes([
      ['two_lane', ...H(10, 15, 15)],
      ['four_lane', ...H(10, 10, 20)],
    ]);
    expect(tidyLines(state, NOW)).toMatchObject({ roadsRemove: [1], roadsUpsert: [] });
    expect(roadContents(state)).toEqual(contentOf(['four_lane', ...H(10, 10, 20)]));
  });

  it('接起来超过单条格数上限时不接', () => {
    const snake = Array.from({ length: 15 }, (_, row): [Point, Point] =>
      row % 2 === 0 ? H(row * 2, 0, 255) : H(row * 2, 255, 0),
    ).flat();
    const lengths = tidyTwoLane(snake, V(255, 28, 240), H(240, 255, 10)).map(
      ({ length }) => length,
    );
    expect(traceTiles(...snake).length).toBeLessThan(MAX_LINE_TILES);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(MAX_LINE_TILES);
    expect(lengths.length).toBe(2);
  });

  it('铁轨用同一套规则，合并后连通不变', () => {
    const { state } = createTransitTestCity();
    layRail(state, 1, H(10, 20, 30));
    layRail(state, 2, H(10, 10, 20));
    layRail(state, 3, V(20, 10, 20));
    layRail(state, 4, V(30, 10, 20));
    expect(tidyLines(state, NOW)).toMatchObject({ railsRemove: [2, 4], roadsUpsert: [] });
    expect(railTiles(state)).toEqual([
      traceTiles([10, 10], [30, 10], [30, 20]),
      traceTiles(...V(20, 10, 20)),
    ]);
    expect(getRailNetwork(state).components).toHaveLength(1);
  });
});

/** 用固定种子在一小块地上随意画线，长度可以只有一格，不重复画同一条边。 */
function drawRandomStrokes(seed: number, grades: readonly Grade[]): Stroke[] {
  let value = seed;
  const next = (limit: number): number => {
    value = (Math.imul(value, 1_103_515_245) + 12_345) >>> 0;
    return (value >>> 16) % limit;
  };
  const usedEdges = new Set<number>();
  return Array.from({ length: 24 }, (): Stroke[] => {
    const from: Point = [40 + next(9), 40 + next(9)];
    const length = next(6);
    const [dx, dy] = (
      [
        [1, 0],
        [0, 1],
        [1, 1],
        [-1, 1],
      ] as const
    )[next(4)] ?? [1, 0];
    const to: Point = [from[0] + dx * length, from[1] + dy * length];
    const tiles = traceTiles(from, to);
    const edges = tiles.slice(1).map((tile, i) => tileEdgeKey(tiles[i] ?? 0, tile));
    const grade = grades[next(grades.length)] ?? 'two_lane';
    if (edges.some((edge) => usedEdges.has(edge))) return [];
    edges.forEach((edge) => usedEdges.add(edge));
    return [next(2) === 0 ? [grade, from, to] : [grade, to, from]];
  }).flat();
}

const seeds = Array.from({ length: 80 }, (_, i) => i + 1);

describe.each<{ name: string; grades: readonly Grade[] }>([
  { name: '同一等级', grades: ['two_lane'] },
  { name: '两种等级混画', grades: ['two_lane', 'four_lane'] },
])('任意画法：$name', ({ grades }) => {
  it('先后次序和画的方向不影响结果', () => {
    const tidyContents = (strokes: readonly Stroke[]): string[] => {
      const { state } = layStrokes(strokes);
      tidyLines(state, NOW);
      return roadContents(state);
    };
    for (const seed of seeds) {
      const strokes = drawRandomStrokes(seed, grades);
      const expected = tidyContents(strokes);
      const reversed = strokes.map(([grade, a, b]) => [grade, b, a] as Stroke).reverse();
      const rotated = [...strokes.slice(5), ...strokes.slice(0, 5)];
      expect(tidyContents(reversed), `seed ${String(seed)}`).toEqual(expected);
      expect(tidyContents(rotated), `seed ${String(seed)}`).toEqual(expected);
    }
  });

  it('合并前后每一格的通向、连通片和维护费都一样；存读档后再整理没有变化', () => {
    for (const seed of seeds) {
      const { state } = layStrokes(drawRandomStrokes(seed, grades));
      const read = () => ({
        ...readConnectivity(state),
        dailyRoads: computeCityMaintenanceBreakdown(state).dailyRoads,
      });
      const before = read();
      tidyLines(state, NOW);
      expect(read(), `seed ${String(seed)}`).toEqual(before);

      const { bytes } = encodeCitySave(exportCitySave(state));
      const reloaded = loadCitySaveIntoState(decodeCitySave(bytes));
      expect(tidyLines(reloaded, NOW), `seed ${String(seed)}`).toBeUndefined();
      expect(roadTiles(reloaded)).toEqual(roadTiles(state));
    }
  });
});

describe('整理的时机', () => {
  it('施工中不动，完工后才合并，并报告换掉的线；造价和维护费与一笔画完相同', () => {
    const split = createTransitTestCity();
    const first = buildRoad(split, 'four_lane', ...H(10, 10, 20));
    const second = buildRoad(split, 'four_lane', ...H(10, 20, 30));
    expect(advance(split, 11).filter(({ type }) => type === 'lines_tidied')).toEqual([]);
    expect(split.state.roads.count).toBe(2);
    expect(settle(split)).toMatchObject([
      { roadsRemove: second.createdRoadIds, roadsUpsert: [{ id: first.createdRoadIds[0] }] },
    ]);

    const whole = createTransitTestCity();
    buildRoad(whole, 'four_lane', ...H(10, 10, 30));
    advance(whole, 11);
    settle(whole);
    expect(roadTiles(split.state)).toEqual(roadTiles(whole.state));
    expect(computeCityMaintenanceBreakdown(split.state)).toEqual(
      computeCityMaintenanceBreakdown(whole.state),
    );
    expect(split.state.money).toBe(whole.state.money);
  });

  it('接长的一截施工到一半取消，期间合并过的路不变', () => {
    const city = createTransitTestCity();
    buildRoad(city, 'four_lane', ...H(10, 10, 20));
    settle(city);
    const extension = buildRoad(city, 'four_lane', ...H(10, 20, 60));
    buildRoad(city, 'four_lane', ...V(10, 10, 20));
    advance(city, 20);
    mustOk(cancelConstruction(city.state, extension.createdConstructionIds[0] ?? 0, city.now));
    settle(city);
    expect(roadTiles(city.state)).toEqual([traceTiles([20, 10], [10, 10], [10, 20])]);
  });

  it('撤销期里旁边的工程完工也不动切口，撤销恢复成原来的一条', () => {
    const city = layTwoLane(H(10, 10, 40), V(20, 5, 15), V(30, 5, 15));
    advance(city, 1);
    const before = listRoadSegments(city.state);
    const neighbor = buildRoad(city, 'two_lane', ...H(10, 40, 50));
    advance(city, 3);
    const { undoRecord } = demolishAt(city, 25, 10);
    advance(city, 8);
    mustOk(undoLastAction(city.state, undoRecord, city.now));
    expect(listRoadSegments(city.state).filter(({ id }) => id < neighbor.batchId)).toEqual(before);
    settle(city);
    expect(roadTiles(city.state)[0]).toEqual(traceTiles(...H(10, 10, 50)));
  });

  it('只给一段换等级，完工后各等级各成一条；撤销后仍是一条，全部换完又合成一条', () => {
    const city = layTwoLane(H(10, 10, 40));
    advance(city, 1);
    const { undoRecord } = buildRoad(city, 'four_lane', ...H(10, 20, 30));
    mustOk(undoLastAction(city.state, undoRecord, city.now));
    settle(city);
    expect(roadContents(city.state)).toEqual(contentOf(['two_lane', ...H(10, 10, 40)]));

    buildRoad(city, 'four_lane', ...H(10, 20, 30));
    settle(city);
    expect(listRoadSegments(city.state).map(({ grade }) => grade)).toHaveLength(3);
    buildRoad(city, 'four_lane', ...H(10, 10, 40));
    settle(city);
    expect(roadContents(city.state)).toEqual(contentOf(['four_lane', ...H(10, 10, 40)]));
  });
});

describe('新画的路接到已经合并的路上', () => {
  const corner: Point = [14, 10];
  const legEnds: readonly [Point, Point] = [
    [10, 10],
    [14, 14],
  ];

  it.each<{ name: string; existing: Stroke[]; drawn: Stroke; expected: Stroke[] }>([
    {
      name: '拐角的一边换等级，另一边在拐角处仍然相通',
      existing: [['two_lane', legEnds[0], corner, legEnds[1]]],
      drawn: ['four_lane', legEnds[0], corner],
      expected: [
        ['four_lane', legEnds[0], corner],
        ['two_lane', corner, legEnds[1]],
      ],
    },
    {
      name: '新修的一段拐弯接上要换等级的一段',
      existing: [['two_lane', ...H(10, 13, 19)]],
      drawn: ['four_lane', [13, 6], [13, 10], [19, 10]],
      expected: [['four_lane', [13, 6], [13, 10], [19, 10]]],
    },
    {
      name: '新修的一段拐弯接上同级的路，再从另一头接出去',
      existing: [['two_lane', ...H(10, 13, 16)]],
      drawn: ['two_lane', [13, 6], [13, 10], [19, 10]],
      expected: [['two_lane', [13, 6], [13, 10], [19, 10]]],
    },
    {
      name: '直着接到一条路的拐角上',
      existing: [['two_lane', [16, 10], [13, 10], [13, 14]]],
      drawn: ['two_lane', ...H(10, 10, 16)],
      expected: [
        ['two_lane', ...H(10, 10, 16)],
        ['two_lane', ...V(13, 10, 14)],
      ],
    },
    {
      name: '两头换等级，中间已经是目标等级',
      existing: [
        ['two_lane', ...H(10, 10, 13)],
        ['four_lane', ...H(10, 13, 16)],
        ['two_lane', ...H(10, 16, 19)],
      ],
      drawn: ['four_lane', ...H(10, 10, 19)],
      expected: [['four_lane', ...H(10, 10, 19)]],
    },
  ])('$name', ({ existing, drawn, expected }) => {
    const city = layStrokes(existing);
    advance(city, 1);
    buildRoad(city, ...drawn);
    settle(city);
    expect(roadContents(city.state)).toEqual(contentOf(...expected));
    expect(readConnectivity(city.state).pieceCount).toBe(1);
  });
});

describe('合并后的点选和拆除', () => {
  it('点一格只拆两个路口之间的一段，剩下的两头各成一条', () => {
    const city = layTwoLane(H(10, 10, 20), H(10, 20, 40), V(20, 5, 15), V(30, 5, 15));
    advance(city, 1);
    const { preview } = demolishAt(city, 25, 10);
    expect(preview.roadSections?.map(({ tiles }) => tiles)).toEqual([traceTiles(...H(10, 20, 30))]);
    settle(city);
    expect(roadContents(city.state)).toEqual(
      contentOf(
        ['two_lane', ...H(10, 10, 20)],
        ['two_lane', ...H(10, 30, 40)],
        ['two_lane', ...V(20, 5, 15)],
        ['two_lane', ...V(30, 5, 15)],
      ),
    );
  });

  it('预览之后线合并了，仍然只拆预览的那一段', () => {
    const city = layTwoLane(H(10, 10, 20), H(10, 20, 30), V(20, 5, 10), V(30, 5, 15));
    const preview = previewDemolish(city.state, { tiles: [tileIndexOf(25, 10)] });
    advance(city, 1);
    mustOk(commitDemolish(city.state, preview, city.now));
    settle(city);
    expect(city.state.groundRoadGrid[tileIndexOf(25, 10)]).toBe(0);
    expect(city.state.groundRoadGrid[tileIndexOf(15, 10)]).not.toBe(0);
  });

  it('车站可以放在原来的接头处', () => {
    const city = createTransitTestCity();
    const { state, terrain } = city;
    for (const points of [H(10, 10, 20), H(10, 20, 30)]) {
      const plan = previewRailPlan(state, terrain, { segments: [traceTiles(...points)] });
      mustOk(commitRailPlan(state, terrain, plan, city.now));
      settle(city);
    }
    expect(railTiles(state)).toEqual([traceTiles(...H(10, 10, 30))]);
    const station = previewRailStation(state, terrain, {
      kind: 'rail_freight_station',
      anchorX: 18,
      anchorY: 10,
    });
    expect(station.valid).toBe(true);
    mustOk(commitRailStation(state, terrain, station, city.now));
  });
});

describe('满城耗时', () => {
  it('整张图整理一遍在 200 ms 内，之后只看变动附近在 20 ms 内', () => {
    const city = createTransitTestCity();
    for (let row = 4; row < 248; row += 4) {
      for (let x = 4; x < 248; x += 8) {
        layRoad(city, H(row, x, x + 8));
        layRoad(city, V(x, row, row + 4));
      }
    }
    const measureMs = (run: () => void): number => {
      const startedAt = Date.now();
      run();
      return Date.now() - startedAt;
    };
    expect(measureMs(() => tidyLines(city.state, city.now))).toBeLessThan(200);
    expect(city.state.roads.count).toBeLessThan(200);

    const { undoRecord } = buildRoad(city, 'two_lane', ...H(252, 100, 110));
    tidyLines(city.state, city.now);
    mustOk(undoLastAction(city.state, undoRecord, city.now));
    expect(measureMs(() => tidyLines(city.state, city.now))).toBeLessThan(20);
  });
});
