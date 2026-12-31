import { describe, vi } from 'vitest';
import { registerCityLifecycleContractTests } from '../../testing/city-lifecycle-contract-suite';
import { makeCreateCityInput } from '../../testing/city-repository-inputs';
import { registerCityStampContractTests } from '../../testing/city-stamp-contract-suite';
import { FakeCloudDatabase } from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: { DYNAMIC_CURRENT_ENV: 'current', init: vi.fn(), database: () => fake },
}));

import { createCloudbaseCityRepository } from './city-repository';
import { createCloudbaseTradeRepository } from './trade-repository';

function createCloudbaseHarness() {
  fake.reset();
  fake.table('player').set('p1', { _id: 'p1', status: 'active', city_id: null, city_count: 0 });
  fake.table('slot').set('c_1_1_1', { _id: 'c_1_1_1', free: true, held_by: null });
  return {
    repo: createCloudbaseCityRepository(),
    tradeRepo: createCloudbaseTradeRepository(),
  };
}

describe('云开发 city 仓储的盖章与生命周期契约', () => {
  registerCityStampContractTests(() => createCloudbaseHarness());

  registerCityLifecycleContractTests(() => {
    const h = createCloudbaseHarness();
    return {
      repo: h.repo,
      tradeRepo: h.tradeRepo,
      seedSecondCity(cityId, playerId, slotId) {
        const { city } = makeCreateCityInput(playerId, slotId);
        fake.table('city').set(cityId, { ...city, _id: cityId });
      },
      setPlayerStatus(playerId, status) {
        const player = fake.table('player').get(playerId);
        if (player) player.status = status;
      },
      seedReward(mailId, playerId, cityId, claimedAt = null) {
        fake.table('reward').set(mailId, {
          _id: mailId,
          mail_id: mailId,
          player_id: playerId,
          city_id: cityId,
          level: 2,
          money: 1_500_000,
          claimed_at: claimedAt,
          doubled: false,
          created_at: 1_000,
        });
      },
      countCityRelatedDocs(cityId) {
        return {
          city: fake.table('city').has(cityId) ? 1 : 0,
          summary: fake.table('city_summary').has(cityId) ? 1 : 0,
          snapshot: fake.table('city_snapshot').has(cityId) ? 1 : 0,
          inbox: fake.table('city_inbox').has(cityId) ? 1 : 0,
          creditCounter: fake.table('credit_counter').has(cityId) ? 1 : 0,
          credits: Array.from(fake.table('credit').values()).filter((d) => d.city_id === cityId)
            .length,
          offlineClaims: Array.from(fake.table('offline_claim').values()).filter(
            (d) => d.city_id === cityId,
          ).length,
          rewards: Array.from(fake.table('reward').values()).filter((d) => d.city_id === cityId)
            .length,
          syncAudits: Array.from(fake.table('sync_audit').values()).filter(
            (d) => d.city_id === cityId,
          ).length,
        };
      },
    };
  });
});
