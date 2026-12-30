import { describe } from 'vitest';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import type { SlotDoc } from '../../modules/world/repository/world-repository';
import { registerCityStampContractTests } from '../../testing/city-stamp-contract-suite';
import { createMemoryCityRepository } from './city-repository';
import { createMemoryDatabase } from './store';
import { createMemoryTradeRepository } from './trade-repository';

describe('内存 city 仓储的盖章契约', () => {
  registerCityStampContractTests(() => {
    const db = createMemoryDatabase();
    db.players.set('p1', { id: 'p1', city_id: null, city_count: 0 } as PlayerDoc);
    db.slots.set('c_1_1_1', { id: 'c_1_1_1', free: true, held_by: null } as SlotDoc);
    return {
      repo: createMemoryCityRepository(db),
      tradeRepo: createMemoryTradeRepository(db),
    };
  });
});
