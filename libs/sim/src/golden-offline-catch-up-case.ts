/** 金标准套件的离线补算用例：一座正在长大的小城离开以后补算，正常走完和缩短细算各做一遍。 */

import {
  beginCatchUp,
  cloneCity,
  createCatchUpTestCity,
  placeFacility,
  runOnlineHours,
  saveCity,
} from './catch-up-test-kit';
import type { CatchUpTestCity } from './catch-up-test-kit';
import { sha256Hex } from './crypto';

const WARM_UP_HOURS = 8;
/** 离开的小时数：有零头，日步够多，会问一次耗时。 */
const AWAY_HOURS = 100;
/** 报给补算器的耗时：一次很快，一次慢到要缩短细算。 */
const PACES = { normalMs: 1, slowMs: 1_000_000 } as const;

function catchUpAtPace(city: CatchUpTestCity, elapsedMs: number): Record<string, unknown> {
  const copy = cloneCity(city);
  const catchUp = beginCatchUp(copy, AWAY_HOURS);
  while (!catchUp.run(() => false)) {
    if (catchUp.needsPaceCheck) catchUp.reportElapsed(elapsedMs);
  }
  const { events, buildingChanges } = catchUp;
  return { events, buildingChanges, saveHash: sha256Hex(saveCity(copy)) };
}

export function runGoldenOfflineCatchUpScenario(): Record<string, unknown> {
  const city = createCatchUpTestCity({
    level: 3,
    rows: 4,
    columns: 24,
    zones: ['residential', 'industrial', 'residential', 'commercial'],
    density: 'medium',
  });
  runOnlineHours(city, WARM_UP_HOURS);
  placeFacility(city.state, ['public_service', 'hospital'], [2, 8], 30 * 60);
  return {
    normal: catchUpAtPace(city, PACES.normalMs),
    slow: catchUpAtPace(city, PACES.slowMs),
  };
}
