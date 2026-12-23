import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { TrafficAssigner } from './traffic-assigner';
import type { ExternalTrip } from './traffic-inputs';
import { addBuilding, addCommute } from './traffic-test-kit';
import { createTransitTestCity, layRoad, openLine, planBus, planMetro } from './transit-test-kit';

const CITY_LEVEL = 8;
const LAST_HOUR = 48;
const EXTERNAL_TRIPS: readonly ExternalTrip[] = [
  { fromTile: tileIndexOf(4, 20), toTile: tileIndexOf(60, 20), trips: 50 },
  { fromTile: tileIndexOf(4, 20), toTile: tileIndexOf(12, 20), trips: 7 },
];

/** 一座小城，跨区、区内、购物、坐车和外来的车都有，主要的路会堵。 */
function createMixedCity(): CitySimState {
  const city = createTransitTestCity(CITY_LEVEL);
  const { state } = city;
  for (const y of [8, 20, 28]) {
    layRoad(city, [
      [4, y],
      [60, y],
    ]);
  }
  for (const x of [6, 22, 44, 58]) {
    layRoad(city, [
      [x, 6],
      [x, 30],
    ]);
  }
  const busStops = [
    [8, 20],
    [54, 20],
  ] as const;
  openLine(city, planBus(city, busStops));
  const metroRoute = [
    [10, 24],
    [52, 24],
  ] as const;
  openLine(city, planMetro(city, metroRoute));
  const homes = [8, 12, 26, 30, 48].map((x) => addBuilding(state, { at: [x, 21], people: 400 }));
  const works = [10, 28, 36, 52].map((x) =>
    addBuilding(state, { at: [x, 9], type: 'industrial', people: 300 }),
  );
  addBuilding(state, { at: [54, 9], type: 'commercial', category: 'retail', people: 30 });
  addBuilding(state, { at: [14, 9], type: 'commercial', category: 'retail', people: 20 });
  homes.forEach((home, i) => {
    works.forEach((work, j) => {
      addCommute(state, home, work, 40 + i * 7 + j * 3, i === 1 ? 5_000 : 0);
    });
  });
  return state;
}

const createAssigner = (): TrafficAssigner =>
  new TrafficAssigner(BALANCE_CONFIG_V1, () => EXTERNAL_TRIPS);

function reload(state: CitySimState): CitySimState {
  const { bytes } = encodeCitySave(exportCitySave(state));
  return loadCitySaveIntoState(decodeCitySave(bytes), BALANCE_CONFIG_V1, CITY_LEVEL);
}

/** 做到哪里了；写进存档的进度每变一次，这个值就变一次。 */
function progressOf({ traffic: { day } }: CitySimState): string {
  if (!day) return 'none';
  const { dayIndex, completedRounds, completedZones, localHour, localResidentialId } = day;
  return [dayIndex, completedRounds, completedZones, localHour, localResidentialId].join('/');
}

/** 逐小时做完两天；`hasTime` 让它停下时，进度每有变化就交给 `onProgress`，可以换一份状态接着做。 */
function runHourByHour(
  hasTime: () => boolean,
  onProgress: (state: CitySimState) => CitySimState = (state) => state,
): CitySimState {
  let state = createMixedCity();
  let assigner = createAssigner();
  for (let hour = 0; hour <= LAST_HOUR; hour++) {
    let progress = progressOf(state);
    while (!assigner.run(state, hour, hasTime)) {
      if (progressOf(state) === progress) continue;
      progress = progressOf(state);
      const next = onProgress(state);
      if (next !== state) assigner = createAssigner();
      state = next;
    }
  }
  return state;
}

const resultOf = ({ traffic, jobAssignments }: CitySimState): unknown => [traffic, jobAssignments];

describe('交通分配的分片和存档', () => {
  const whole = runHourByHour(() => true);

  it('每一步都停下，和一次做完的结果相同', () => {
    let steps = 0;
    const sliced = runHourByHour(() => {
      steps += 1;
      return false;
    });
    expect(steps).toBeGreaterThan(50);
    expect(whole.traffic.published.routedTrips).toBeGreaterThan(0);
    expect(resultOf(sliced)).toEqual(resultOf(whole));
  });

  it('每做完一个大区或一栋住宅就存档再读档，和不中断的结果相同', () => {
    let reloads = 0;
    const resumed = runHourByHour(
      () => false,
      (state) => {
        reloads += 1;
        return reload(state);
      },
    );
    expect(reloads).toBeGreaterThan(50);
    // 没有负荷的路段不写进存档，两边都过一遍存档再比
    expect(resultOf(reload(resumed))).toEqual(resultOf(reload(whole)));
  });
});
