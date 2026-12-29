import { expect, it } from 'vitest';
import type {
  CollectOfflineClaimTxResult,
  ExecuteFreeGrantTxResult,
} from '../modules/trade/repository/trade-repository';
import {
  makeOfflineClaim,
  makePendingGrant,
  type TradeAdContractHarness,
} from './trade-ad-harness';

type OfflinePurpose = 'double_offline' | 'extend_offline';

const LATEST = 'claim_latest';
const OLDER = 'claim_older';

/** 造一座城和它的两张离线记录，城市登记的最近一张是 `claim_latest`。 */
function seedCityWithClaims(h: TradeAdContractHarness, status: 'active' | 'ending' = 'active') {
  h.seedPlayerAndCity({ playerId: 'p1', cityId: 'p1_1', status, lastOfflineClaimId: LATEST });
  h.seedOfflineClaim(makeOfflineClaim({ id: LATEST }));
  h.seedOfflineClaim(makeOfflineClaim({ id: OLDER }));
}

function runFreeBonus(
  h: TradeAdContractHarness,
  purpose: OfflinePurpose,
  claimId: string,
  nowMs = 10_000,
): Promise<ExecuteFreeGrantTxResult> {
  return h.repo.executeFreeGrantPurposeTransaction({
    freeGrantId: `fg-${claimId}-${purpose}-${String(nowMs)}`,
    purpose,
    playerId: 'p1',
    cityId: 'p1_1',
    targetId: claimId,
    nowMs,
    gameDate: 5,
  });
}

function collect(
  h: TradeAdContractHarness,
  offlineClaimId: string,
  overrides: { playerId?: string; cityId?: string; nowMs?: number } = {},
): Promise<CollectOfflineClaimTxResult> {
  return h.repo.collectOfflineClaim({
    playerId: 'p1',
    cityId: 'p1_1',
    offlineClaimId,
    nowMs: 20_000,
    ...overrides,
  });
}

function executedAmount(res: ExecuteFreeGrantTxResult): number {
  return res.status === 'executed' ? (res.credit?.amount ?? 0) : 0;
}

async function runOrderPair(h: TradeAdContractHarness, first: OfflinePurpose) {
  seedCityWithClaims(h);
  const second = first === 'double_offline' ? 'extend_offline' : 'double_offline';
  const firstRes = await runFreeBonus(h, first, LATEST);
  const secondRes = await runFreeBonus(h, second, LATEST);
  return { firstRes, secondRes };
}

async function runDoubleExtendTest(createHarness: () => TradeAdContractHarness): Promise<void> {
  const hA = createHarness();
  const orderA = await runOrderPair(hA, 'double_offline');
  expect(orderA.firstRes).toMatchObject({
    status: 'executed',
    offlineDoubled: true,
    credit: { id: `offline_double:${LATEST}`, amount: 84_000 },
  });
  expect(orderA.secondRes).toMatchObject({
    status: 'executed',
    offlineExtended: true,
    credit: { id: `offline_extend:${LATEST}`, amount: 84_000 },
  });
  expect(hA.getOfflineClaim(LATEST)).toMatchObject({
    doubled: true,
    extended: true,
    extra_hours: 240,
  });
  expect(await runFreeBonus(hA, 'double_offline', LATEST, 12_000)).toEqual({
    status: 'already_consumed',
  });

  const hB = createHarness();
  const orderB = await runOrderPair(hB, 'extend_offline');
  expect(orderB.firstRes).toMatchObject({
    status: 'executed',
    offlineExtended: true,
    credit: { id: `offline_extend:${LATEST}`, amount: 42_000 },
  });
  expect(orderB.secondRes).toMatchObject({
    status: 'executed',
    offlineDoubled: true,
    credit: { id: `offline_double:${LATEST}`, amount: 126_000 },
  });
  expect(executedAmount(orderA.firstRes) + executedAmount(orderA.secondRes)).toBe(168_000);
  expect(executedAmount(orderB.firstRes) + executedAmount(orderB.secondRes)).toBe(168_000);
}

async function runShortExtendRejectTest(h: TradeAdContractHarness): Promise<void> {
  seedCityWithClaims(h);
  const short = makeOfflineClaim({ id: LATEST });
  h.seedOfflineClaim({ ...short, to_time: short.from_time + 200 * 60_000 });
  expect(await runFreeBonus(h, 'extend_offline', LATEST)).toEqual({ status: 'invalid_target' });
}

async function runCollectTableTest(h: TradeAdContractHarness): Promise<void> {
  seedCityWithClaims(h);
  h.seedPlayerAndCity({ playerId: 'p2', cityId: 'p2_1', lastOfflineClaimId: 'claim_p2' });
  h.seedOfflineClaim(makeOfflineClaim({ id: 'claim_p2', city_id: 'p2_1' }));

  const notFound = { status: 'not_found' };
  expect(await collect(h, 'claim_p2', { cityId: 'p2_1' })).toEqual(notFound);
  expect(await collect(h, LATEST, { cityId: 'missing_city' })).toEqual(notFound);
  expect(await collect(h, 'claim_p2')).toEqual(notFound);
  expect(await collect(h, 'missing_claim')).toEqual(notFound);
  expect(h.getOfflineClaim('claim_p2')?.claimed_at).toBeNull();

  expect(await collect(h, OLDER)).toEqual({ status: 'collected' });
  expect(h.getOfflineClaim(OLDER)?.claimed_at).toBeNull();

  expect(await collect(h, LATEST, { nowMs: 20_000 })).toEqual({ status: 'collected' });
  expect(await collect(h, LATEST, { nowMs: 30_000 })).toEqual({ status: 'collected' });
  expect(h.getOfflineClaim(LATEST)?.claimed_at).toBe(20_000);
}

async function runCollectEndedCityTest(h: TradeAdContractHarness): Promise<void> {
  seedCityWithClaims(h, 'ending');
  expect(await collect(h, LATEST)).toEqual({ status: 'city_ended' });
  expect(h.getOfflineClaim(LATEST)?.claimed_at).toBeNull();
}

async function runOnlyOpenClaimTest(h: TradeAdContractHarness): Promise<void> {
  seedCityWithClaims(h);
  const consumed = { status: 'already_consumed' };
  expect(await runFreeBonus(h, 'double_offline', OLDER)).toEqual(consumed);
  await collect(h, LATEST);
  expect(await runFreeBonus(h, 'double_offline', LATEST)).toEqual(consumed);
  expect(await runFreeBonus(h, 'extend_offline', LATEST)).toEqual(consumed);
  expect(h.getCreditCount('p1_1')).toBe(0);
  expect(h.getOfflineClaim(LATEST)).toMatchObject({ doubled: false, extended: false });
}

async function runMissingFieldsTest(createHarness: () => TradeAdContractHarness): Promise<void> {
  const withoutClaimedAt = makeOfflineClaim({ id: LATEST });
  delete withoutClaimedAt.claimed_at;

  const h = createHarness();
  h.seedPlayerAndCity({ playerId: 'p1', cityId: 'p1_1', lastOfflineClaimId: LATEST });
  h.seedOfflineClaim(structuredClone(withoutClaimedAt));
  expect(await runFreeBonus(h, 'double_offline', LATEST)).toMatchObject({ status: 'executed' });
  expect(await collect(h, LATEST)).toEqual({ status: 'collected' });
  expect(h.getOfflineClaim(LATEST)?.claimed_at).toBe(20_000);

  const legacy = createHarness();
  legacy.seedPlayerAndCity({ playerId: 'p1', cityId: 'p1_1' });
  legacy.seedOfflineClaim(structuredClone(withoutClaimedAt));
  expect(await runFreeBonus(legacy, 'double_offline', LATEST)).toEqual({
    status: 'already_consumed',
  });
  expect(await collect(legacy, LATEST)).toEqual({ status: 'collected' });
  expect(legacy.getOfflineClaim(LATEST)?.claimed_at ?? null).toBeNull();
}

async function runCollectRaceTest(h: TradeAdContractHarness): Promise<void> {
  seedCityWithClaims(h);
  const [bonus, collected] = await Promise.all([
    runFreeBonus(h, 'double_offline', LATEST),
    collect(h, LATEST),
  ]);
  expect(collected).toEqual({ status: 'collected' });
  const executed = bonus.status === 'executed';
  if (!executed) expect(bonus).toEqual({ status: 'already_consumed' });
  expect(h.getCreditCount('p1_1')).toBe(executed ? 1 : 0);
  expect(h.getOfflineClaim(LATEST)).toMatchObject({ doubled: executed, claimed_at: 20_000 });
}

async function runStartedVideoTest(h: TradeAdContractHarness): Promise<void> {
  seedCityWithClaims(h);
  await h.repo.createAdGrant(
    makePendingGrant({ id: 'ad-started', purpose: 'double_offline', target_id: LATEST }),
  );
  await collect(h, LATEST);
  const res = await h.repo.executeAdGrantTransaction({
    adGrantId: 'ad-started',
    cityId: 'p1_1',
    playerId: 'p1',
    requireState: 'pending',
    nowMs: 30_000,
    gameDate: 5,
  });
  expect(res).toMatchObject({
    status: 'executed',
    credit: { id: `offline_double:${LATEST}`, amount: 84_000 },
  });
  expect(h.getOfflineClaim(LATEST)).toMatchObject({ doubled: true, claimed_at: 20_000 });
}

/** 离线记录的收下、翻倍和延长，两套 trade 仓储共用。 */
export function registerTradeOfflineContractTests(
  createHarness: () => TradeAdContractHarness,
): void {
  it('double_offline 与 extend_offline 先翻后延与先延后翻金额严格等价且防重', () =>
    runDoubleExtendTest(createHarness));
  it('extend_offline 离开不足 cap_hours 时拒绝延长', () =>
    runShortExtendRejectTest(createHarness()));
  it('collectOfflineClaim 判定归属、最近一张和重复收下，只写一次 claimed_at', () =>
    runCollectTableTest(createHarness()));
  it('collectOfflineClaim 在城市结束后返回 city_ended 且不写数据', () =>
    runCollectEndedCityTest(createHarness()));
  it('直接领取翻倍和延长只认最近一张还没收下的离线记录', () =>
    runOnlyOpenClaimTest(createHarness()));
  it('文档缺 claimed_at 算没收下，缺 last_offline_claim_id 算没有最近一张', () =>
    runMissingFieldsTest(createHarness));
  it('直接领取和收下同时发生时，入账和离线记录上的标记始终一致', () =>
    runCollectRaceTest(createHarness()));
  it('已经开始的视频在收下以后仍然照常执行', () => runStartedVideoTest(createHarness()));
}
