import { expect, it } from 'vitest';
import { ensureEnvDynamicFresh } from './city-utilities-env';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { commitDemolish } from './road-actions';
import { previewDemolish } from './road-planner';
import { tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, lineOf, openLine, planMetro } from './transit-test-kit';

it('地铁线暂停以后，不再减沿线格子的环境分', () => {
  const city = createTransitTestCity();
  const plan = planMetro(city, [
    [20, 40],
    [60, 40],
  ]);
  const lineId = openLine(city, plan);
  const readNoise = (): number | undefined => {
    ensureEnvDynamicFresh(city.state, city.terrain);
    return city.state.envNoiseGrid[tileIndexOf(40, 40)];
  };
  const { centerScore } = BALANCE_CONFIG_V1.growth.environment.sources.metroUnderground;
  expect(readNoise()).toBe(centerScore);

  const demolish = previewDemolish(city.state, { tiles: [tileIndexOf(60, 40)] });
  expect(commitDemolish(city.state, demolish, city.now).ok).toBe(true);
  advance(city, 11);
  expect(lineOf(city, lineId).suspended).toBe(true);
  expect(readNoise()).toBe(0);
});
