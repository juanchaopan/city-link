import { describe } from 'vitest';
import type { CityDoc } from '../../modules/city/repository/city-repository';
import { registerTradeAdContractTests } from '../../testing/trade-ad-contract-suite';
import type { TradeAdContractHarness } from '../../testing/trade-ad-harness';
import { createMemoryDatabase } from './store';
import { createMemoryTradeRepository } from './trade-repository';

function createMemoryTradeAdHarness(): TradeAdContractHarness {
  const db = createMemoryDatabase();
  const repo = createMemoryTradeRepository(db);
  return {
    repo,
    seedPlayerAndCity({
      playerId,
      cityId,
      status = 'active',
      syncSeq = 0,
      mailVersion = 0,
      population,
      summaryPopulation,
      lastOfflineClaimId,
    }) {
      db.players.set(playerId, {
        id: playerId,
        kind: 'human',
        nickname: '测试玩家',
        avatar_id: 1,
        name_status: 'approved',
        privacy_version: 1,
        privacy_agreed_at: 1_000,
        created_at: 1_000,
        last_online_at: 1_000,
        status: 'active',
        city_id: status === 'active' ? cityId : null,
        city_count: 1,
        levels_rewarded: [],
        guide_connect_done: false,
      });
      db.cities.set(cityId, {
        id: cityId,
        player_id: playerId,
        status,
        sync_seq: syncSeq,
        ...(population !== undefined ? { population } : {}),
        ...(lastOfflineClaimId ? { last_offline_claim_id: lastOfflineClaimId } : {}),
      } as CityDoc);
      if (summaryPopulation !== undefined) {
        db.citySummaries.set(cityId, {
          id: cityId,
          city_id: cityId,
          region_id: 'c_1_1',
          sync_seq: syncSeq,
          population: summaryPopulation,
          tax_per_game_day: 0,
          online_until: 10_000,
          ended: false,
        });
      }
      db.cityInboxes.set(cityId, {
        id: cityId,
        city_id: cityId,
        credit_seq: 0,
        ports_version: 0,
        mail_version: mailVersion,
        adjust_flag: false,
        toll_pending: 0,
        toll_upto: 0,
        toll_credited_at: 0,
      });
    },
    getCityEndSnapshot(cityId) {
      const city = db.cities.get(cityId);
      if (!city) return null;
      const summary = db.citySummaries.get(cityId);
      return {
        status: city.status,
        syncSeq: city.sync_seq,
        endReason: city.end_reason ?? null,
        endedAt: city.ended_at ?? null,
        endStep: city.end_step,
        population: city.population,
        summaryEnded: summary?.ended,
      };
    },
    seedRewardAndMail({
      mailId,
      playerId,
      cityId,
      level,
      money,
      claimedAt = null,
      doubled = false,
    }) {
      db.rewards.set(mailId, {
        id: mailId,
        mail_id: mailId,
        player_id: playerId,
        city_id: cityId,
        level,
        money,
        claimed_at: claimedAt,
        doubled,
        created_at: 1_000,
      });
      db.mails.set(mailId, {
        id: mailId,
        player_id: playerId,
        city_id: cityId,
        category: 'pending',
        kind: 'level_reward',
        payload: { level, money },
        created_at: 1_000,
        read_at: null,
        resolved_at: null,
        expires_at: null,
      });
    },
    seedOfflineClaim(claim) {
      db.offlineClaims.set(claim.id, { ...claim });
    },
    getCreditCount(cityId) {
      return Array.from(db.credits.values()).filter((c) => c.city_id === cityId).length;
    },
    getReward(mailId) {
      return db.rewards.get(mailId) ?? null;
    },
    getOfflineClaim(id) {
      return db.offlineClaims.get(id) ?? null;
    },
    seedDoneCityEndJob(cityId) {
      db.jobs.set(`city_end_${cityId}`, {
        id: `city_end_${cityId}`,
        kind: 'city_end',
        key: cityId,
        step: 1,
        state: 'done',
        payload: { cityId, endReason: 'old' },
        lease_until: 0,
        owner: null,
        retries: 0,
        updated_at: 1_000,
      });
    },
    getJobState(jobId) {
      const job = db.jobs.get(jobId);
      return job ? { state: job.state, payload: { ...job.payload } } : null;
    },
  };
}

describe('内存版 trade 仓储激励视频与入账防重契约', () => {
  registerTradeAdContractTests(createMemoryTradeAdHarness);
});
