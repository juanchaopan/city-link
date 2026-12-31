import { expect, it } from 'vitest';
import type { CityRepository } from '../modules/city/repository/city-repository';
import type { TradeRepository } from '../modules/trade/repository/trade-repository';
import { makeBatchResult, makeCreateCityInput, makeStampInput } from './city-repository-inputs';
import { makeOfflineClaim } from './trade-ad-harness';

/** 城市生命周期与历史管理契约测试入口（Memory 与 CloudBase 共用）。 */
export interface CityLifecycleContractHarness {
  readonly repo: CityRepository;
  readonly tradeRepo: TradeRepository;
  seedSecondCity(cityId: string, playerId: string, slotId: string): void;
  setPlayerStatus(playerId: string, status: 'active' | 'restricted' | 'deleting'): void;
  seedReward(mailId: string, playerId: string, cityId: string, claimedAt?: number | null): void;
  countCityRelatedDocs(cityId: string): {
    city: number;
    summary: number;
    snapshot: number;
    inbox: number;
    creditCounter: number;
    credits: number;
    offlineClaims: number;
    rewards: number;
    syncAudits: number;
  };
}

const CITY_ID = 'p1_1';
const NOW = 1_700_000_200_000;

async function createSeededCity(h: CityLifecycleContractHarness): Promise<void> {
  expect(await h.repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
    ok: true,
  });
}

async function seedLegacySyncedSummary(h: CityLifecycleContractHarness): Promise<void> {
  await createSeededCity(h);
  expect(
    await h.repo.stampCitySync(
      makeStampInput(CITY_ID, makeBatchResult(1), {
        save_file: `saves/${CITY_ID}/full.ctsv.gz`,
        save_seq: 1,
      }),
    ),
  ).toBe(true);
  expect(
    await h.repo.upsertCitySummaryConditional(
      {
        id: CITY_ID,
        city_id: CITY_ID,
        region_id: 'c_1_1',
        sync_seq: 1,
        population: 640,
        tax_per_game_day: 200,
        online_until: NOW + 60_000,
        ended: false,
      },
      1,
    ),
  ).toBe('written');
  expect(await h.repo.findCitySummary(CITY_ID)).toMatchObject({ population: 640, ended: false });
  expect((await h.repo.findCitySummariesByIds([CITY_ID, 'missing'])).map((s) => s.city_id)).toEqual(
    [CITY_ID],
  );
}

async function runBeginEndAndStepProgressTest(h: CityLifecycleContractHarness): Promise<void> {
  await seedLegacySyncedSummary(h);

  // 第 1 步原子进入 ending：写 end_step=1、sync_seq+1、冻结 population=640、清 postCommitDone、置 summary.ended
  expect(await h.repo.beginCityEndTransaction(CITY_ID, 'inactive', NOW)).toBe(true);
  expect(await h.repo.findCityById(CITY_ID)).toMatchObject({
    status: 'ending',
    end_reason: 'inactive',
    ended_at: NOW,
    end_step: 1,
    sync_seq: 2,
    population: 640,
    running_port: null,
    last_batch_result: { postCommitDone: true },
  });
  expect(await h.repo.findCitySummary(CITY_ID)).toMatchObject({ ended: true });

  // 推进第 2~5 步并清空 save_file / verified_file，保留 visit_file
  const visitFile = `visit/${CITY_ID}/2.bin.gz`;
  expect(
    await h.repo.registerCityVisitSnapshot({
      cityId: CITY_ID,
      playerId: 'p1',
      visitFile,
      syncSeq: 2,
    }),
  ).toEqual({ status: 'updated', visitFile, supersededVisitFile: null });

  await h.repo.markCitySummaryEnded(CITY_ID);
  await h.repo.updateCityEndProgress(CITY_ID, { end_step: 2 });
  await h.repo.updateCityEndProgress(CITY_ID, { end_step: 3 });
  await h.repo.updateCityEndProgress(CITY_ID, { end_step: 4 });
  // 单调递增：迟到的低步骤更新绝不回退 end_step
  await h.repo.updateCityEndProgress(CITY_ID, { end_step: 2 });
  expect(await h.repo.findCityById(CITY_ID)).toMatchObject({ status: 'ending', end_step: 4 });
  await h.repo.updateCityEndProgress(CITY_ID, {
    end_step: 5,
    save_file: null,
    verified_file: null,
  });
  expect(await h.repo.findCityById(CITY_ID)).toMatchObject({
    status: 'ending',
    end_step: 5,
    save_file: null,
    verified_file: null,
    visit_file: visitFile,
  });

  // 第 6 步归档 history；归档后 updateCityEndProgress 不再覆盖 end_step
  await h.repo.markCityHistory(CITY_ID);
  await h.repo.updateCityEndProgress(CITY_ID, { end_step: 2 });
  expect(await h.repo.findCityById(CITY_ID)).toMatchObject({
    status: 'history',
    end_step: 6,
    visit_file: visitFile,
  });
}

async function runRegisterVisitMonotonicTest(h: CityLifecycleContractHarness): Promise<void> {
  await createSeededCity(h);

  // 非归属玩家返回 not_found
  expect(
    await h.repo.registerCityVisitSnapshot({
      cityId: CITY_ID,
      playerId: 'other-player',
      visitFile: `visit/${CITY_ID}/1.bin.gz`,
      syncSeq: 1,
    }),
  ).toEqual({ status: 'not_found' });

  // 首次登记 syncSeq=3 成功
  expect(
    await h.repo.registerCityVisitSnapshot({
      cityId: CITY_ID,
      playerId: 'p1',
      visitFile: `visit/${CITY_ID}/3.bin.gz`,
      syncSeq: 3,
    }),
  ).toEqual({
    status: 'updated',
    visitFile: `visit/${CITY_ID}/3.bin.gz`,
    supersededVisitFile: null,
  });

  // 更旧序号 syncSeq=2 被跳过，返回最新文件且不覆盖
  expect(
    await h.repo.registerCityVisitSnapshot({
      cityId: CITY_ID,
      playerId: 'p1',
      visitFile: `visit/${CITY_ID}/2.bin.gz`,
      syncSeq: 2,
    }),
  ).toEqual({
    status: 'skipped',
    visitFile: `visit/${CITY_ID}/3.bin.gz`,
  });

  // 进入 history 后仍允许补传更高序号快照，并返回被替换的旧快照路径
  expect(await h.repo.beginCityEndTransaction(CITY_ID, 'player_ended', NOW)).toBe(true);
  await h.repo.markCityHistory(CITY_ID);
  expect(
    await h.repo.registerCityVisitSnapshot({
      cityId: CITY_ID,
      playerId: 'p1',
      visitFile: `visit/${CITY_ID}/4.bin.gz`,
      syncSeq: 4,
    }),
  ).toEqual({
    status: 'updated',
    visitFile: `visit/${CITY_ID}/4.bin.gz`,
    supersededVisitFile: `visit/${CITY_ID}/3.bin.gz`,
  });
  expect(await h.repo.findCityById(CITY_ID)).toMatchObject({
    visit_file: `visit/${CITY_ID}/4.bin.gz`,
    visit_sync_seq: 4,
  });
}

async function runPurgeHistoryCityTest(h: CityLifecycleContractHarness): Promise<void> {
  await createSeededCity(h);
  h.seedSecondCity('p2_1', 'p2', 'c_1_1_2');
  await h.repo.upsertCitySnapshotIfNewer({
    id: CITY_ID,
    city_id: CITY_ID,
    region_id: 'c_1_1',
    sync_seq: 0,
    trunk_lines: [],
    name: '青川市',
    level: 1,
    avatar_id: 1,
    protected_until: NOW,
    created_at: NOW,
  });
  await h.tradeRepo.createOfflineClaimWithCredit({
    claim: makeOfflineClaim({ id: `${CITY_ID}_100`, city_id: CITY_ID }),
    totalTax: 84_000,
    gameDate: 1,
    nowMs: NOW,
  });
  h.seedReward('level_reward_p1_2_claimed', 'p1', CITY_ID, NOW);
  h.seedReward('level_reward_p1_3_unclaimed', 'p1', CITY_ID, null);
  await h.repo.recordSyncAudit({
    cityId: CITY_ID,
    gameDate: 1,
    clipped: false,
    clippedMoney: 0,
    clippedTax: 0,
    clippedXp: 0,
    reasons: [],
    nowMs: NOW,
  });

  // 在用与结束中城市均不可删除
  expect(await h.repo.purgeHistoryCityData(CITY_ID)).toBe(false);
  expect(await h.repo.beginCityEndTransaction(CITY_ID, 'bankrupt', NOW)).toBe(true);
  expect(await h.repo.purgeHistoryCityData(CITY_ID)).toBe(false);

  // 归档 history 后彻底清理 8 个集合及已领奖励，保留未领跨城升级奖励且不误伤另一座城市
  await h.repo.markCityHistory(CITY_ID);
  expect((await h.repo.listHistoryCitiesByPlayers(['p1', 'p2'])).map((c) => c.id)).toEqual([
    CITY_ID,
  ]);
  expect(await h.repo.purgeHistoryCityData(CITY_ID)).toBe(true);
  expect(h.countCityRelatedDocs(CITY_ID)).toEqual({
    city: 0,
    summary: 0,
    snapshot: 0,
    inbox: 0,
    creditCounter: 0,
    credits: 0,
    offlineClaims: 0,
    rewards: 1,
    syncAudits: 0,
  });
  expect(await h.tradeRepo.findRewardByMailId('level_reward_p1_2_claimed')).toBeNull();
  expect(await h.tradeRepo.findRewardByMailId('level_reward_p1_3_unclaimed')).not.toBeNull();
  expect(await h.repo.findCityById('p2_1')).not.toBeNull();
}

async function runCreateCityRejectsNonActivePlayerTest(
  h: CityLifecycleContractHarness,
): Promise<void> {
  h.setPlayerStatus('p1', 'deleting');
  expect(await h.repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
    ok: false,
    reason: 'ACCOUNT_RESTRICTED',
  });
  expect(await h.repo.findCityById(CITY_ID)).toBeNull();

  h.setPlayerStatus('p1', 'restricted');
  expect(await h.repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
    ok: false,
    reason: 'ACCOUNT_RESTRICTED',
  });
}

/** 城市结束进度、参观快照登记与历史城市清除的双适配器共享契约测试集。 */
export function registerCityLifecycleContractTests(
  createHarness: () => CityLifecycleContractHarness,
): void {
  it('beginCityEndTransaction 冻结人口写 end_step=1，且 end_step 2..6 单调可重入推进并保留 visit_file', () =>
    runBeginEndAndStepProgressTest(createHarness()));

  it('registerCityVisitSnapshot 仅允许归属者按 syncSeq 单调更新（含 history 态）并返回被替换旧文件', () =>
    runRegisterVisitMonotonicTest(createHarness()));

  it('purgeHistoryCityData 拒绝在用/结束中城，归档后清子集合与已领奖励、保留未领跨城奖励且不误伤其他城', () =>
    runPurgeHistoryCityTest(createHarness()));

  it('createCityTransaction 事务内复核 player.status，拒绝 deleting / restricted 玩家建城', () =>
    runCreateCityRejectsNonActivePlayerTest(createHarness()));
}
