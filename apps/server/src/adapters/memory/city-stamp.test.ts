import { describe } from 'vitest';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import type { SlotDoc } from '../../modules/world/repository/world-repository';
import { registerCityLifecycleContractTests } from '../../testing/city-lifecycle-contract-suite';
import { makeCreateCityInput } from '../../testing/city-repository-inputs';
import { registerCityStampContractTests } from '../../testing/city-stamp-contract-suite';
import { createMemoryCityRepository } from './city-repository';
import { createMemoryDatabase } from './store';
import { createMemoryTradeRepository } from './trade-repository';

function createMemoryHarness() {
  const db = createMemoryDatabase();
  db.players.set('p1', { id: 'p1', status: 'active', city_id: null, city_count: 0 } as PlayerDoc);
  db.slots.set('c_1_1_1', { id: 'c_1_1_1', free: true, held_by: null } as SlotDoc);
  return {
    db,
    repo: createMemoryCityRepository(db),
    tradeRepo: createMemoryTradeRepository(db),
  };
}

describe('内存 city 仓储的盖章与生命周期契约', () => {
  registerCityStampContractTests(() => createMemoryHarness());

  registerCityLifecycleContractTests(() => {
    const h = createMemoryHarness();
    return {
      repo: h.repo,
      tradeRepo: h.tradeRepo,
      seedSecondCity(cityId, playerId, slotId) {
        const input = makeCreateCityInput(playerId, slotId);
        h.db.cities.set(cityId, { ...input.city, id: cityId });
      },
      setPlayerStatus(playerId, status) {
        const player = h.db.players.get(playerId);
        if (player) player.status = status;
      },
      seedReward(mailId, playerId, cityId, claimedAt = null) {
        h.db.rewards.set(mailId, {
          id: mailId,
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
          city: h.db.cities.has(cityId) ? 1 : 0,
          summary: h.db.citySummaries.has(cityId) ? 1 : 0,
          snapshot: h.db.citySnapshots.has(cityId) ? 1 : 0,
          inbox: h.db.cityInboxes.has(cityId) ? 1 : 0,
          creditCounter: h.db.creditCounters.has(cityId) ? 1 : 0,
          credits: Array.from(h.db.credits.values()).filter((d) => d.city_id === cityId).length,
          offlineClaims: Array.from(h.db.offlineClaims.values()).filter((d) => d.city_id === cityId)
            .length,
          rewards: Array.from(h.db.rewards.values()).filter((d) => d.city_id === cityId).length,
          syncAudits: Array.from(h.db.syncAudits.values()).filter((d) => d.city_id === cityId)
            .length,
        };
      },
    };
  });
});
