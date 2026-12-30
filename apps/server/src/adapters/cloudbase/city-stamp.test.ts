import { describe, vi } from 'vitest';
import { registerCityStampContractTests } from '../../testing/city-stamp-contract-suite';
import { FakeCloudDatabase } from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: { DYNAMIC_CURRENT_ENV: 'current', init: vi.fn(), database: () => fake },
}));

import { createCloudbaseCityRepository } from './city-repository';
import { createCloudbaseTradeRepository } from './trade-repository';

describe('云开发 city 仓储的盖章契约', () => {
  registerCityStampContractTests(() => {
    fake.reset();
    fake.table('player').set('p1', { _id: 'p1', city_id: null, city_count: 0 });
    fake.table('slot').set('c_1_1_1', { _id: 'c_1_1_1', free: true, held_by: null });
    return {
      repo: createCloudbaseCityRepository(),
      tradeRepo: createCloudbaseTradeRepository(),
    };
  });
});
