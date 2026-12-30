import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { expect, it } from 'vitest';
import type {
  CityDoc,
  CityRepository,
  LastBatchResult,
} from '../modules/city/repository/city-repository';
import { buildOfflineClaimDoc } from '../modules/trade/service/trade-offline-service';
import type { TradeRepository } from '../modules/trade/repository/trade-repository';
import { makeBatchResult, makeCreateCityInput, makeStampInput } from './city-repository-inputs';

/** 盖章契约测试所需的入口：两套适配器各自准备好玩家 `p1` 和空位置 `c_1_1_1`。 */
export interface CityStampContractHarness {
  readonly repo: CityRepository;
  readonly tradeRepo: TradeRepository;
}

const CITY_ID = 'p1_1';
const LEFT_AT = 1_700_000_000_000;
const BACK_AT = LEFT_AT + 60_000;
const DRAFT: NonNullable<LastBatchResult['offlineClaimDraft']> = {
  id: `${CITY_ID}_${String(LEFT_AT)}`,
  city_id: CITY_ID,
  from_time: LEFT_AT,
  to_time: BACK_AT,
  cap_hours: 480,
  extra_hours: 0,
  tax_rate_by_class: {
    residential: 'normal',
    commercial: 'normal',
    industrial: 'normal',
    agricultural: 'normal',
  },
  tax_by_class: { residential: 100, commercial: 0, industrial: 0, agricultural: 0 },
  maintenance: 30,
  tolls_shown: 0,
  total_tax: 100,
  game_date: 1,
};

async function createCity({ repo }: CityStampContractHarness): Promise<void> {
  expect(await repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
    ok: true,
  });
}

/** 盖章并读回城市。 */
async function stampAndLoad(
  { repo }: CityStampContractHarness,
  result: LastBatchResult,
): Promise<CityDoc | null> {
  expect(await repo.stampCitySync(makeStampInput(CITY_ID, result))).toBe(true);
  return repo.findCityById(CITY_ID);
}

async function runFirstStampTest(h: CityStampContractHarness): Promise<void> {
  await createCity(h);
  expect((await h.repo.findCityById(CITY_ID))?.last_batch_result).toBeNull();

  const result = makeBatchResult(1);
  expect(await stampAndLoad(h, result)).toMatchObject({ sync_seq: 1, last_batch_result: result });
}

async function runNullableObjectsTest(h: CityStampContractHarness): Promise<void> {
  await createCity(h);
  const steps = [
    makeBatchResult(1),
    makeBatchResult(2, {
      intermediateStampedAt: BACK_AT,
      departure: { hourlyMaintenance: 10, population: 8, money: 500 },
    }),
    makeBatchResult(3, {
      offlineClaimDraft: DRAFT,
      plannedTollTransfer: { amount: 40, tollUpto: 1 },
    }),
    makeBatchResult(4),
  ];
  for (const step of steps) {
    expect((await stampAndLoad(h, step))?.last_batch_result).toEqual(step);
  }
}

async function runReplaceWholeResultTest(h: CityStampContractHarness): Promise<void> {
  await createCity(h);
  await stampAndLoad(
    h,
    makeBatchResult(1, {
      regionResultGameDate: 3,
      expiredBorderPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway', side: 'a' },
    }),
  );

  const next = makeBatchResult(2);
  const loaded = await stampAndLoad(h, next);
  expect(loaded?.last_batch_result).toEqual(next);
  expect(loaded?.last_batch_result).not.toHaveProperty('regionResultGameDate');
  expect(loaded?.last_batch_result).not.toHaveProperty('expiredBorderPort');
}

const LEVEL2_XP = BALANCE_CONFIG_V1.experience.levelThresholds[1] + 100;

async function assertOfflineRecoveryAfterUpgrade(
  h: CityStampContractHarness,
  staleSyncSeq: number,
  currentSyncSeq: number,
): Promise<void> {
  const claimDoc = buildOfflineClaimDoc(DRAFT);
  const baseCreate = {
    claim: claimDoc,
    totalTax: DRAFT.total_tax,
    gameDate: DRAFT.game_date,
    nowMs: BACK_AT,
  };
  expect(
    await h.tradeRepo.createOfflineClaimWithCredit({
      ...baseCreate,
      cityGuard: { expectedSyncSeq: staleSyncSeq },
    }),
  ).toEqual({ status: 'stale' });
  expect(
    await h.tradeRepo.createOfflineClaimWithCredit({
      ...baseCreate,
      cityGuard: { expectedSyncSeq: currentSyncSeq },
    }),
  ).toMatchObject({ status: 'created', claim: { id: DRAFT.id } });
  expect(
    await h.tradeRepo.executeFreeGrantPurposeTransaction({
      freeGrantId: 'fg-double-after-upgrade',
      purpose: 'double_offline',
      playerId: 'p1',
      cityId: CITY_ID,
      targetId: DRAFT.id,
      nowMs: BACK_AT + 1_000,
      gameDate: DRAFT.game_date,
    }),
  ).toMatchObject({ status: 'executed', offlineDoubled: true });
  expect(
    await h.tradeRepo.collectOfflineClaim({
      playerId: 'p1',
      cityId: CITY_ID,
      offlineClaimId: DRAFT.id,
      nowMs: BACK_AT + 2_000,
    }),
  ).toEqual({ status: 'collected' });
}

async function runLevelUpSyncSeqGuardAndOfflineRecoveryTest(
  h: CityStampContractHarness,
): Promise<void> {
  await createCity(h);
  expect(
    await h.repo.stampCitySync(
      makeStampInput(CITY_ID, makeBatchResult(1, { offlineClaimDraft: DRAFT }), {
        last_offline_claim_id: DRAFT.id,
        xp_total: LEVEL2_XP,
      }),
    ),
  ).toBe(true);

  const upgradeBase = {
    cityId: CITY_ID,
    playerId: 'p1',
    expectedLevel: 1,
    expectedSessionId: 'sess-1',
    rewardMoney: BALANCE_CONFIG_V1.money.levelUpRewards[1],
    rewardMailId: 'level_reward_p1_2',
    nowMs: BACK_AT,
  };
  expect(await h.repo.upgradeCityLevelTransaction({ ...upgradeBase, expectedSyncSeq: 0 })).toEqual({
    status: 'level_conflict',
  });
  expect((await h.repo.findCityById(CITY_ID))?.sync_seq).toBe(1);

  expect(
    await h.repo.upgradeCityLevelTransaction({ ...upgradeBase, expectedSyncSeq: 1 }),
  ).toMatchObject({ status: 'upgraded', level: 2, syncSeq: 2 });
  expect(await h.repo.findCityById(CITY_ID)).toMatchObject({
    level: 2,
    sync_seq: 2,
    last_offline_claim_id: DRAFT.id,
    last_batch_result: { syncSeq: 1, postCommitDone: false },
  });

  await assertOfflineRecoveryAfterUpgrade(h, 1, 2);
}

/** 盖章写进城市的批次结果要整体替换，两套适配器读回来的必须一样。 */
export function registerCityStampContractTests(createHarness: () => CityStampContractHarness) {
  it('新城的批次结果是 null，第一次同步可以盖章', async () => {
    await runFirstStampTest(createHarness());
  });

  it('离线草案、过路费和离开时的数从 null 变成对象，再变回 null', async () => {
    await runNullableObjectsTest(createHarness());
  });

  it('这一批没有的可选字段不留上一批的旧值', async () => {
    await runReplaceWholeResultTest(createHarness());
  });

  it('升级事务校验 expectedSyncSeq 冲突，且升级推进 sync_seq 后按最新序号补做离线记录可正常翻倍与收下', async () => {
    await runLevelUpSyncSeqGuardAndOfflineRecoveryTest(createHarness());
  });
}
