import { expect, it } from 'vitest';
import { makePendingGrant, type TradeAdContractHarness } from './trade-ad-harness';
import { registerTradeOfflineContractTests } from './trade-offline-contract-suite';

async function runCreateAdGrantTest(h: TradeAdContractHarness): Promise<void> {
  const { repo } = h;
  await repo.createAdGrant(makePendingGrant({ id: 'g1', player_id: 'p1', shown_at: 1_000 }));
  await repo.createAdGrant(makePendingGrant({ id: 'g_other', player_id: 'p2', shown_at: 1_100 }));
  await repo.verifyAdGrantByCallback({
    adGrantId: 'g1',
    playerId: 'p1',
    transactionId: 'tx-g1',
    nowMs: 1_200,
  });
  await repo.createAdGrant(makePendingGrant({ id: 'g2', player_id: 'p1', shown_at: 1_500 }));
  await repo.createAdGrant(makePendingGrant({ id: 'g3', player_id: 'p1', shown_at: 2_000 }));

  expect((await repo.findAdGrantById('g1'))?.state).toBe('verified');
  expect((await repo.findAdGrantById('g2'))?.state).toBe('cancelled');
  expect((await repo.findAdGrantById('g3'))?.state).toBe('pending');
  expect((await repo.findAdGrantById('g_other'))?.state).toBe('pending');
}

async function runVerifyCallbackTest(h: TradeAdContractHarness): Promise<void> {
  const { repo } = h;
  await repo.createAdGrant(makePendingGrant({ id: 'g1', player_id: 'p1', shown_at: 1_000 }));
  await repo.createAdGrant(makePendingGrant({ id: 'g2', player_id: 'p1', shown_at: 2_000 }));

  expect(
    await repo.verifyAdGrantByCallback({
      adGrantId: 'g1',
      playerId: 'p1',
      transactionId: 'tx-c1',
      nowMs: 2_100,
    }),
  ).toEqual({ status: 'rejected', reason: 'invalid_state' });
  expect(
    await repo.verifyAdGrantByCallback({
      adGrantId: 'missing',
      playerId: 'p1',
      transactionId: 'tx-m',
      nowMs: 2_100,
    }),
  ).toEqual({ status: 'rejected', reason: 'not_found' });
  expect(
    await repo.verifyAdGrantByCallback({
      adGrantId: 'g2',
      playerId: 'p_wrong',
      transactionId: 'tx-w',
      nowMs: 2_100,
    }),
  ).toEqual({ status: 'rejected', reason: 'player_mismatch' });

  const ok = await repo.verifyAdGrantByCallback({
    adGrantId: 'g2',
    playerId: 'p1',
    transactionId: 'tx-ok',
    nowMs: 2_200,
  });
  expect(ok).toMatchObject({ status: 'verified', adGrant: { id: 'g2', state: 'verified' } });
  expect((await repo.findAdGrantByTransactionId('tx-ok'))?.id).toBe('g2');

  const retry = await repo.verifyAdGrantByCallback({
    adGrantId: 'g2',
    playerId: 'p1',
    transactionId: 'tx-ok',
    nowMs: 2_300,
  });
  expect(retry).toMatchObject({ status: 'already_verified', adGrant: { id: 'g2' } });

  await repo.createAdGrant(makePendingGrant({ id: 'g3', player_id: 'p1', shown_at: 3_000 }));
  expect(
    await repo.verifyAdGrantByCallback({
      adGrantId: 'g3',
      playerId: 'p1',
      transactionId: 'tx-ok',
      nowMs: 3_100,
    }),
  ).toEqual({ status: 'rejected', reason: 'transaction_conflict' });
}

async function runClaimFreeGrantConcurrencyTest(h: TradeAdContractHarness): Promise<void> {
  const { repo } = h;
  const outcomes = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      repo.claimFreeGrantSlot({
        playerId: 'p1',
        cityId: 'p1_1',
        purpose: 'video_money',
        targetId: `t-${String(idx)}`,
        date: '2026-12-28',
        limit: 2,
      }),
    ),
  );
  const claimed = outcomes.filter((o) => o.status === 'claimed');
  const rejected = outcomes.filter((o) => o.status === 'limit_reached');
  expect(claimed).toHaveLength(2);
  expect(rejected).toHaveLength(3);
  expect(claimed.map((c) => c.doc.id).sort()).toEqual([
    'p1_video_money_2026-12-28_1',
    'p1_video_money_2026-12-28_2',
  ]);

  await repo.releaseFreeGrantSlot('p1_video_money_2026-12-28_1');
  const reclaimed = await repo.claimFreeGrantSlot({
    playerId: 'p1',
    cityId: 'p1_1',
    purpose: 'video_money',
    targetId: 't-reclaim',
    date: '2026-12-28',
    limit: 2,
  });
  expect(reclaimed).toMatchObject({
    status: 'claimed',
    doc: { id: 'p1_video_money_2026-12-28_1', seq: 1 },
  });
}

async function runSpeedupMergeTest(h: TradeAdContractHarness): Promise<void> {
  h.seedPlayerAndCity({ playerId: 'p1', cityId: 'p1_1' });
  await h.repo.createAdGrant(
    makePendingGrant({
      id: 'sp-1',
      purpose: 'speed_up_construction',
      target_id: '77',
      shown_at: 1_000,
    }),
  );
  await h.repo.verifyAdGrantByCallback({
    adGrantId: 'sp-1',
    playerId: 'p1',
    transactionId: 'tx-sp-1',
    nowMs: 1_100,
  });
  await h.repo.executeAdGrantTransaction({
    adGrantId: 'sp-1',
    cityId: 'p1_1',
    nowMs: 1_200,
    gameDate: 1,
    speedupSec: 1_800,
  });
  await h.repo.claimFreeGrantSlot({
    playerId: 'p1',
    cityId: 'p1_1',
    purpose: 'speed_up_construction',
    targetId: '77',
    date: '2026-12-28',
    limit: 5,
    speedupSec: 1_800,
  });
  await h.repo.claimFreeGrantSlot({
    playerId: 'p1',
    cityId: 'p1_1',
    purpose: 'speed_up_construction',
    targetId: '77',
    date: '2026-12-28',
    limit: 5,
  });

  const speedups = await h.repo.listExecutedSpeedupGrants('p1_1');
  expect(speedups).toHaveLength(2);
  expect(speedups.reduce((sum, item) => sum + item.speedup_sec, 0)).toBe(3_600);
  expect(speedups.map((item) => item.source).sort()).toEqual(['ad_grant', 'free_grant']);
}

async function runStaleVerifiedListTest(h: TradeAdContractHarness): Promise<void> {
  const entries = [
    { id: 'st-2', playerId: 'p2', tx: 'tx-st-2', verifiedAt: 5_000 },
    { id: 'st-1', playerId: 'p3', tx: 'tx-st-1', verifiedAt: 3_000 },
    { id: 'st-fresh', playerId: 'p4', tx: 'tx-st-fresh', verifiedAt: 9_000 },
  ];
  for (const item of entries) {
    await h.repo.createAdGrant(makePendingGrant({ id: item.id, player_id: item.playerId }));
    await h.repo.verifyAdGrantByCallback({
      adGrantId: item.id,
      playerId: item.playerId,
      transactionId: item.tx,
      nowMs: item.verifiedAt,
    });
  }
  const stale = await h.repo.listStaleVerifiedAdGrants(6_000, 2);
  expect(stale.map((g) => g.id)).toEqual(['st-1', 'st-2']);
}

async function runDoubleLevelRewardTest(h: TradeAdContractHarness): Promise<void> {
  h.seedPlayerAndCity({ playerId: 'p1', cityId: 'p1_2', mailVersion: 3 });
  h.seedRewardAndMail({
    mailId: 'level_reward_p1_2',
    playerId: 'p1',
    cityId: 'p1_1',
    level: 2,
    money: 1_500_000,
  });

  await h.repo.createAdGrant(
    makePendingGrant({
      id: 'ad-lvl-1',
      player_id: 'p1',
      city_id: 'p1_2',
      purpose: 'double_level_reward',
      target_id: 'level_reward_p1_2',
    }),
  );
  const exec = await h.repo.executeAdGrantTransaction({
    adGrantId: 'ad-lvl-1',
    cityId: 'p1_2',
    playerId: 'p1',
    requireState: 'pending',
    nowMs: 10_000,
    gameDate: 2,
    mailExpiresAt: 40_000,
  });
  expect(exec).toMatchObject({
    status: 'executed',
    extraCredit: { id: 'level_reward:level_reward_p1_2', city_id: 'p1_2', amount: 1_500_000 },
    credit: { id: 'level_reward_double:level_reward_p1_2', city_id: 'p1_2', amount: 1_500_000 },
    mailVersion: 4,
    mail: { resolved_at: 10_000 },
  });
  expect(h.getReward('level_reward_p1_2')).toMatchObject({
    claimed_at: 10_000,
    doubled: true,
    credited_city_id: 'p1_2',
  });

  const dupFree = await h.repo.executeFreeGrantPurposeTransaction({
    freeGrantId: 'fg-dup',
    purpose: 'double_level_reward',
    playerId: 'p1',
    cityId: 'p1_2',
    targetId: 'level_reward_p1_2',
    nowMs: 11_000,
    gameDate: 2,
  });
  expect(dupFree).toEqual({ status: 'already_consumed' });
  expect(h.getCreditCount('p1_2')).toBe(2);
}

async function runCancelVerifiedAndReplayQueryTest(h: TradeAdContractHarness): Promise<void> {
  h.seedPlayerAndCity({ playerId: 'p1', cityId: 'p1_1', mailVersion: 1 });
  h.seedRewardAndMail({
    mailId: 'level_reward_p1_2',
    playerId: 'p1',
    cityId: 'p1_1',
    level: 2,
    money: 1_500_000,
  });

  // 1. cancelVerifiedAdGrant 仅终结 verified，不碰 pending / executed
  await h.repo.createAdGrant(makePendingGrant({ id: 'g-ver' }));
  await h.repo.verifyAdGrantByCallback({
    adGrantId: 'g-ver',
    playerId: 'p1',
    transactionId: 'tx-ver',
    nowMs: 1_100,
  });
  await h.repo.createAdGrant(makePendingGrant({ id: 'g-pend' }));
  expect(await h.repo.cancelVerifiedAdGrant('g-pend', 2_000, 'test')).toBe(false);
  expect((await h.repo.findAdGrantById('g-pend'))?.state).toBe('pending');
  expect(await h.repo.cancelVerifiedAdGrant('g-ver', 2_000, 'city_ended')).toBe(true);
  expect((await h.repo.findAdGrantById('g-ver'))?.state).toBe('cancelled');

  // 2. findCreditsByCityAndSeqs 与 findMailById 精确回查
  const c1 = await h.repo.grantCreditIdempotent({
    cityId: 'p1_1',
    source: 'ad_money',
    sourceId: 'q1',
    amount: 100,
    gameDate: 1,
    nowMs: 2_000,
  });
  const c2 = await h.repo.grantCreditIdempotent({
    cityId: 'p1_1',
    source: 'ad_money',
    sourceId: 'q2',
    amount: 200,
    gameDate: 1,
    nowMs: 2_100,
  });
  expect(c1.status).toBe('created');
  expect(c2.status).toBe('created');
  if (c1.status === 'stale' || c2.status === 'stale') throw new Error('unexpected stale credit');
  const found = await h.repo.findCreditsByCityAndSeqs('p1_1', [c2.credit.seq, c1.credit.seq]);
  expect(found.map((c) => c.id)).toEqual(['ad_money:q1', 'ad_money:q2']);
  expect((await h.repo.findMailById('level_reward_p1_2'))?.id).toBe('level_reward_p1_2');
  expect(await h.repo.findMailById('missing-mail')).toBeNull();
}

async function verifyFreeGrantEndCityContract(h: TradeAdContractHarness): Promise<void> {
  h.seedPlayerAndCity({
    playerId: 'p2',
    cityId: 'p2_1',
    syncSeq: 5,
    population: 1_200,
    summaryPopulation: 900,
  });
  const baseFree = {
    purpose: 'end_city' as const,
    cityId: 'p2_1',
    targetId: 'p2_1',
    gameDate: 1,
  };
  expect(
    await h.repo.executeFreeGrantPurposeTransaction({
      ...baseFree,
      freeGrantId: 'free-end-bad',
      playerId: 'p1',
      nowMs: 7_000,
    }),
  ).toEqual({ status: 'invalid_target' });

  const freeEnd = await h.repo.executeFreeGrantPurposeTransaction({
    ...baseFree,
    freeGrantId: 'free-end-1',
    playerId: 'p2',
    nowMs: 7_500,
  });
  expect(freeEnd).toEqual({ status: 'executed', cityEndEnqueued: true });
  expect(h.getCityEndSnapshot?.('p2_1')).toMatchObject({
    status: 'ending',
    syncSeq: 6,
    endReason: 'player_ended',
    endedAt: 7_500,
    endStep: 1,
    population: 1_200,
    summaryEnded: true,
  });
  expect(h.getJobState('city_end_p2_1')).toEqual({
    state: 'pending',
    payload: { cityId: 'p2_1', endReason: 'player_ended' },
  });
  expect(
    await h.repo.executeFreeGrantPurposeTransaction({
      ...baseFree,
      freeGrantId: 'free-end-2',
      playerId: 'p2',
      nowMs: 8_000,
    }),
  ).toEqual({ status: 'city_ended' });
}

async function runAtomicEndCityAdGrantTest(h: TradeAdContractHarness): Promise<void> {
  h.seedPlayerAndCity({
    playerId: 'p1',
    cityId: 'p1_1',
    syncSeq: 3,
    summaryPopulation: 850,
  });
  await h.repo.createAdGrant(makePendingGrant({ id: 'end-1', purpose: 'end_city' }));
  await h.repo.createAdGrant(makePendingGrant({ id: 'end-2', purpose: 'end_city' }));
  // end-1 已被作废为 cancelled -> 不得写 job_queue 或改写 city 状态
  const skipped = await h.repo.executeAdGrantTransaction({
    adGrantId: 'end-1',
    cityId: 'p1_1',
    playerId: 'p1',
    requireState: 'pending',
    nowMs: 5_000,
    gameDate: 1,
    cityEndEnqueued: true,
  });
  expect(skipped.status).toBe('skipped');
  expect(h.getJobState('city_end_p1_1')).toBeNull();
  expect(h.getCityEndSnapshot?.('p1_1')).toMatchObject({ status: 'active', syncSeq: 3 });

  // end-2 在已有 done 任务时原子将 city 置 ending（sync_seq+1、end_step=1、冻结人口、summary.ended=true）并重开 job_queue
  h.seedDoneCityEndJob('p1_1');
  const executed = await h.repo.executeAdGrantTransaction({
    adGrantId: 'end-2',
    cityId: 'p1_1',
    playerId: 'p1',
    requireState: 'pending',
    nowMs: 6_000,
    gameDate: 1,
    cityEndEnqueued: true,
  });
  expect(executed.status).toBe('executed');
  expect((await h.repo.findAdGrantById('end-2'))?.state).toBe('executed');
  expect(h.getCityEndSnapshot?.('p1_1')).toMatchObject({
    status: 'ending',
    syncSeq: 4,
    endReason: 'player_ended',
    endedAt: 6_000,
    endStep: 1,
    population: 850,
    summaryEnded: true,
  });
  expect(h.getJobState('city_end_p1_1')).toEqual({
    state: 'pending',
    payload: { cityId: 'p1_1', endReason: 'player_ended' },
  });

  await verifyFreeGrantEndCityContract(h);
}

/** Memory 与 CloudBase 双 trade 仓储共享契约测试集（覆盖激励视频、离线记录、配额并发与 7 类入账防重）。 */
export function registerTradeAdContractTests(createHarness: () => TradeAdContractHarness): void {
  it('createAdGrant 自动作废同玩家旧 pending，不影响已确认记录与其他玩家', () =>
    runCreateAdGrantTest(createHarness()));
  it('verifyAdGrantByCallback 支持幂等重试并拒绝重放冲突、玩家错配与非 pending 状态', () =>
    runVerifyCallbackTest(createHarness()));
  it('claimFreeGrantSlot 并发抢占严格不超过上限，且 releaseFreeGrantSlot 支持回滚释放', () =>
    runClaimFreeGrantConcurrencyTest(createHarness()));
  it('listExecutedSpeedupGrants 同时汇总 ad_grant 与 free_grant 加速秒数', () =>
    runSpeedupMergeTest(createHarness()));
  it('listStaleVerifiedAdGrants 按 verified_at 升序限条返回', () =>
    runStaleVerifiedListTest(createHarness()));
  it('double_level_reward 单事务写入基础奖与翻倍奖并防重（覆盖 ad_grant 与 free_grant）', () =>
    runDoubleLevelRewardTest(createHarness()));
  registerTradeOfflineContractTests(createHarness);
  it('cancelVerifiedAdGrant 仅终结 verified 记录，且 findCreditsByCityAndSeqs / findMailById 精确回查', () =>
    runCancelVerifiedAndReplayQueryTest(createHarness()));
  it('end_city 单事务原子同写 job_queue 与 ad_grant（含重开 done 任务与拒绝 cancelled 凭据）', () =>
    runAtomicEndCityAdGrantTest(createHarness()));
}
