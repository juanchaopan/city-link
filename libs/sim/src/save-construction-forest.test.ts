/** 存档后重新打开再取消工程，退的钱、恢复的森林都和不重开一样。 */

import type { SyncConstruction } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  cancelFacilityConstruction,
  commitFacilityBrush,
  commitPlaceFacility,
} from './facility-actions';
import { cancelConstruction, commitClearForest, toggleIntersectionKind } from './road-actions';
import { previewClearForest } from './road-planner';
import { addHouse, CENTER_TILE, createCrossCity, planRoad, startRoad } from './roundabout-test-kit';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { CitySaveData } from './save-codec';
import { exportClearedForestRuns, listRoadSegments } from './sim-state';
import type { CitySimState } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { createTransitTestCity, layRoad, planMetro, startLine } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const CITY_LEVEL = 8;

function reload(state: CitySimState, replaced: Partial<CitySaveData> = {}): CitySimState {
  const { bytes } = encodeCitySave({ ...exportCitySave(state), ...replaced });
  return loadCitySaveIntoState(decodeCitySave(bytes), undefined, CITY_LEVEL);
}

/** 路以外的地方全是森林。 */
function plantForest({ state, terrain }: TransitTestCity): void {
  terrain.surface.fill(TERRAIN_SURFACE.FOREST);
  for (const tile of listRoadSegments(state).flatMap(({ tiles }) => tiles)) {
    terrain.surface[tile] = TERRAIN_SURFACE.LAND;
  }
}

/** 林子里只有一条东西向的路。 */
function createWoodedCity(): TransitTestCity {
  const city = createTransitTestCity(CITY_LEVEL);
  layRoad(city, [
    [30, 40],
    [50, 40],
  ]);
  plantForest(city);
  return city;
}

const CROSS_ROAD: readonly Point[] = [
  [40, 30],
  [40, 50],
];

interface Scenario {
  readonly what: string;
  /** 开工；取消的是编号最小的工程。 */
  readonly start: () => TransitTestCity;
  readonly cancel?: typeof cancelFacilityConstruction;
}

const SCENARIOS: readonly Scenario[] = [
  {
    what: '压到森林的路',
    start: () => {
      const city = createWoodedCity();
      startRoad(city, planRoad(city, CROSS_ROAD));
      return city;
    },
  },
  {
    what: '修路时选了环岛的路',
    start: () => {
      const city = createWoodedCity();
      startRoad(city, planRoad(city, CROSS_ROAD, { [CENTER_TILE]: 'roundabout' }));
      return city;
    },
  },
  {
    what: '清森林刷子',
    start: () => {
      const city = createWoodedCity();
      const rect = { x0: 60, y0: 60, x1: 69, y1: 61 };
      const brush = previewClearForest(city.state, city.terrain, rect);
      expect(commitClearForest(city.state, city.terrain, brush, city.now).ok).toBe(true);
      return city;
    },
  },
  {
    what: '带车站的地铁线',
    start: () => {
      const city = createWoodedCity();
      const ends: readonly Point[] = [
        [60, 60],
        [80, 60],
      ];
      startLine(city, planMetro(city, ends, ends));
      return city;
    },
  },
  {
    what: '警察局',
    start: () => {
      const city = createWoodedCity();
      const input = {
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 35,
        anchorY: 41,
        cityClimate: 'temperate',
      } as const;
      const result = commitPlaceFacility(city.state, city.terrain, input, city.now);
      expect(result).toMatchObject({ ok: true });
      return city;
    },
    cancel: cancelFacilityConstruction,
  },
  {
    what: '公园',
    start: () => {
      const city = createWoodedCity();
      const input = { kind: 'park', rect: { x0: 60, y0: 60, x1: 62, y1: 62 } } as const;
      const result = commitFacilityBrush(city.state, city.terrain, input, city.now);
      expect(result).toMatchObject({ ok: true });
      return city;
    },
    cancel: cancelFacilityConstruction,
  },
  {
    what: '等楼搬空的换环岛',
    start: () => {
      const city = createCrossCity();
      plantForest(city);
      addHouse(city, [41, 41]);
      const { ok } = toggleIntersectionKind(city.state, city.terrain, CENTER_TILE, city.now);
      expect(ok).toBe(true);
      return city;
    },
  },
];

function firstWork({ constructions }: CitySimState): SyncConstruction {
  const [work] = [...constructions.values()].sort((a, b) => a.id - b.id);
  if (!work) throw new Error('没有开工');
  return work;
}

/** 取消以后的钱、清过的森林和还在的工程。 */
function summarize(state: CitySimState) {
  return {
    money: state.money,
    cleared: exportClearedForestRuns(state.clearedForestBits),
    works: [...state.constructions.keys()].sort((a, b) => a - b),
  };
}

describe.each(SCENARIOS)('$what', ({ start, cancel = cancelConstruction }) => {
  it.each([
    { when: '10 秒内', elapsed: () => 3_000 },
    {
      when: '工期过了六成时',
      elapsed: ({ startedAt, finishAt }: SyncConstruction) =>
        Math.max(10_001, Math.floor(((finishAt - startedAt) * 3) / 5)),
    },
  ])('$when 重开后取消，和不重开一样', ({ elapsed }) => {
    const { state, now } = start();
    const work = firstWork(state);
    const cancelAt = now + elapsed(work);
    const reloaded = reload(state);
    const result = cancel(state, work.id, cancelAt);
    expect(result.ok).toBe(true);
    expect(cancel(reloaded, work.id, cancelAt)).toEqual(result);
    expect(summarize(reloaded)).toEqual(summarize(state));
  });
});

describe('在建工程清掉的森林存进存档', () => {
  it('修路选环岛的清林读档后跟着修路取消，钱和森林全部恢复', () => {
    const city = createWoodedCity();
    const { money } = city.state;
    startRoad(city, planRoad(city, CROSS_ROAD, { [CENTER_TILE]: 'roundabout' }));
    const reloaded = reload(city.state);
    expect(cancelConstruction(reloaded, firstWork(reloaded).id, city.now + 3_000).ok).toBe(true);
    expect(summarize(reloaded)).toEqual({ money, cleared: [], works: [] });
  });

  it('没有工程清过森林时不写这一段，没有这一段的存档照常能读', () => {
    const city = createTransitTestCity(CITY_LEVEL);
    startRoad(city, planRoad(city, CROSS_ROAD));
    const { bytes } = encodeCitySave(exportCitySave(city.state));
    expect(decodeCitySave(bytes)).not.toHaveProperty('constructionForests');
    expect(loadCitySaveIntoState(decodeCitySave(bytes)).constructions.size).toBe(1);
  });

  it('工程已经不在的记录略去', () => {
    const { state } = createTransitTestCity(CITY_LEVEL);
    const orphan = {
      constructionId: 9,
      kind: 0,
      costFloor: 0,
      tiles: [tileIndexOf(5, 5)],
    } as const;
    const reloaded = reload(state, { constructionForests: [orphan] });
    expect(reloaded.clearForestConstructionTiles.size).toBe(0);
  });
});
