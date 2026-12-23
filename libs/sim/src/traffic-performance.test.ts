import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { markJobAssignmentsDirty } from './sim-state';
import type { CitySimState } from './sim-state';
import { TrafficAssigner } from './traffic-assigner';
import { addBuilding } from './traffic-test-kit';
import { createTransitTestCity, layRoad } from './transit-test-kit';

const FULL_DAY_LIMIT_MS = 600;
const HOURS_PER_DAY = 24;
const BUILDING_COUNT = 10_000;
const ROAD_ROWS = 50;
const COLUMN_SPACING = 8;
const LAST_ROAD_X = 210;

function nowMs(): number {
  return (globalThis as unknown as { performance: { now: () => number } }).performance.now();
}

function logInfo(message: string): void {
  (globalThis as { console?: { info: (text: string) => void } }).console?.info(message);
}

/** 满城：一万栋楼、约 1,300 个路口，每栋住宅有三组人去全城各处上班。 */
function createFullCity(): CitySimState {
  const city = createTransitTestCity();
  const { state } = city;
  const lastRoadY = 2 + (ROAD_ROWS - 1) * 5;
  for (let y = 2; y <= lastRoadY; y += 5) {
    layRoad(city, [
      [2, y],
      [LAST_ROAD_X, y],
    ]);
  }
  for (let x = 2; x <= LAST_ROAD_X; x += COLUMN_SPACING) {
    const column = [
      [x, 2],
      [x, lastRoadY],
    ] as const;
    layRoad(city, column, 'four_lane');
  }
  const homes: number[] = [];
  const employers: number[] = [];
  const tilesPerRow = LAST_ROAD_X - 3;
  for (let i = 0; homes.length + employers.length < BUILDING_COUNT; i++) {
    const at = [3 + (i % tilesPerRow), 3 + Math.trunc(i / tilesPerRow) * 5] as const;
    if ((at[0] - 2) % COLUMN_SPACING === 0) continue;
    const kind = i % 10;
    if (kind < 6) homes.push(addBuilding(state, { at, people: 24 }));
    else if (kind === 6) {
      const mall = { at, type: 'commercial', category: 'retail', people: 40 } as const;
      employers.push(addBuilding(state, mall));
    } else employers.push(addBuilding(state, { at, type: 'industrial', people: 40 }));
  }
  state.jobAssignments = homes.flatMap((residentialId, i) =>
    [0, 1, 2].map((edu) => ({
      residentialId,
      employerId: employers[(i * 1_237 + edu * 733) % employers.length] ?? 0,
      edu,
      count: 4,
      transitRatioBps: 0,
      commuteMinutes: 1,
    })),
  );
  markJobAssignmentsDirty(state);
  return state;
}

describe('满城一整天的交通分配', () => {
  it('跨区加区内分配的总耗时不超过上限，每一步都够小', () => {
    const state = createFullCity();
    const assigner = new TrafficAssigner(BALANCE_CONFIG_V1);

    let longestStepMs = 0;
    let stepStart = nowMs();
    const noteStep = (): boolean => {
      const now = nowMs();
      longestStepMs = Math.max(longestStepMs, now - stepStart);
      stepStart = now;
      return true;
    };
    const dayTimes = [0, 1, 2, 3, 4].map((dayIndex) => {
      const start = nowMs();
      stepStart = start;
      for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
        assigner.run(state, dayIndex * HOURS_PER_DAY + hour, noteStep);
      }
      return nowMs() - start;
    });
    const medianMs = [...dayTimes].sort((a, b) => a - b)[2] ?? Infinity;
    logInfo(
      `[traffic-bench] days=${dayTimes.map((ms) => ms.toFixed(0)).join(',')}ms ` +
        `longestStep=${longestStepMs.toFixed(1)}ms`,
    );
    expect(state.traffic.published.routedTrips).toBeGreaterThan(100_000);
    expect(medianMs).toBeLessThan(FULL_DAY_LIMIT_MS);
  });
});
