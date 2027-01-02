import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailDoc } from '../../modules/city/repository/city-repository';
import {
  makeBatchResult,
  makeCreateCityInput,
  makeStampInput,
} from '../../testing/city-repository-inputs';
import { FakeCloudDatabase, type FakeRecord } from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: { DYNAMIC_CURRENT_ENV: 'current', init: vi.fn(), database: () => fake },
}));

import { createCloudbaseCityRepository } from './city-repository';

const PAIR_ID = 'c_1_1_1_c_1_1_2';

/** 造一份文档，主键同时写进 `_id`。 */
function seed(collection: string, id: string, fields: FakeRecord): void {
  fake.table(collection).set(id, { _id: id, ...fields });
}

function read(collection: string, id: string): FakeRecord | undefined {
  return fake.table(collection).get(id);
}

function seedNewPlayer(playerId: string): void {
  seed('player', playerId, { status: 'active', city_id: null, city_count: 0, nickname: '' });
}

/** 玩家 `p1` 为开局留着的空位置。 */
function seedHeldSlot(): void {
  seed('slot', 'c_1_1_1', {
    free: true,
    city_id: null,
    held_by: 'p1',
    held_until: 1_700_001_800_000,
    held_for: 'start',
  });
}

/** 记下之后每次 `field: _.in([...])` 查询的批大小。 */
function recordInBatchSizes(field: string): number[] {
  const sizes: number[] = [];
  fake.onCall = ({ op, where }) => {
    const condition = where?.[field];
    if (op !== 'query' || typeof condition !== 'object' || condition === null) return;
    if ('$in' in condition) sizes.push((condition.$in as unknown[]).length);
  };
  return sizes;
}

function sampleMail(): MailDoc {
  return {
    id: 'move_in_p2_1_p1_1',
    player_id: 'p1',
    city_id: 'p1_1',
    category: 'notice',
    kind: 'neighbor_moved_in',
    payload: { cityId: 'p2_1' },
    created_at: 1_700_000_000_000,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  };
}

function sampleSummary(syncSeq: number, population: number) {
  return {
    id: 'p1_1',
    city_id: 'p1_1',
    region_id: 'c_1_1',
    sync_seq: syncSeq,
    population,
    tax_per_game_day: 500,
    online_until: 1_700_028_800_000,
    ended: false,
  };
}

function sampleSnapshot(syncSeq: number) {
  return {
    id: 'p1_1',
    city_id: 'p1_1',
    region_id: 'c_1_1',
    sync_seq: syncSeq,
    trunk_lines: [],
    name: '青川市',
    level: 1,
    avatar_id: 2,
    protected_until: 1_700_259_200_000,
    created_at: 1_700_000_000_000,
  };
}

describe('云开发 city 仓储', () => {
  beforeEach(() => {
    fake.reset();
  });

  it('在单个 doc() 事务中写入全部 7 份文档，并拒绝重复建城与抢位', async () => {
    const repo = createCloudbaseCityRepository();
    seedNewPlayer('p1');
    seedNewPlayer('p2');
    seedHeldSlot();

    expect(await repo.createCityTransaction(makeCreateCityInput('p2', 'c_1_1_1'))).toEqual({
      ok: false,
      reason: 'SLOT_TAKEN',
    });

    expect(await repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
      ok: true,
    });
    expect(read('slot', 'c_1_1_1')).toMatchObject({ free: false, city_id: 'p1_1' });
    expect(read('player', 'p1')).toMatchObject({ city_id: 'p1_1', city_count: 1 });
    expect(read('city', 'p1_1')).toBeDefined();
    expect(read('city_summary', 'p1_1')).toBeDefined();
    expect(read('city_inbox', 'p1_1')).toBeDefined();
    expect(read('credit_counter', 'p1_1')).toBeDefined();
    expect(read('credit', 'opening:p1_1')).toBeDefined();

    expect(await repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
      ok: false,
      reason: 'PLAYER_ALREADY_HAS_CITY',
    });
  });

  it('createCityTransaction 写冲突重试；耗尽重试且位置仍空闲时抛 SYNC_CONFLICT 而非误报 SLOT_TAKEN', async () => {
    const repo = createCloudbaseCityRepository();
    seedNewPlayer('p1');
    seedHeldSlot();
    const input = makeCreateCityInput('p1', 'c_1_1_1');

    // 连续 3 次写冲突且 slot 仍属于 p1 -> 抛 SYNC_CONFLICT，不误判 SLOT_TAKEN
    fake.failTransactions(3);
    await expect(repo.createCityTransaction(input)).rejects.toMatchObject({
      code: 'SYNC_CONFLICT',
    });

    // 临时冲突 1 次后重试成功
    fake.failTransactions(1);
    expect(await repo.createCityTransaction(input)).toEqual({ ok: true });
  });

  it('deliverMoveInMailIdempotent 区分重复键与 city_inbox 写冲突：冲突未落库时重试并在耗尽后抛错', async () => {
    const repo = createCloudbaseCityRepository();
    seed('city_inbox', 'p1_1', { mail_version: 0 });
    const mail = sampleMail();

    // 连续 3 次事务冲突且 mail 实际未写入 -> 必须抛出而非静默返回 false
    fake.failTransactions(3);
    await expect(repo.deliverMoveInMailIdempotent(mail, 'p1_1')).rejects.toThrow(
      'DATABASE_TRANSACTION_CONFLICT',
    );
    expect(read('mail', mail.id)).toBeUndefined();

    // 瞬时冲突 1 次后重试成功，mail_version + 1
    fake.failTransactions(1);
    expect(await repo.deliverMoveInMailIdempotent(mail, 'p1_1')).toBe(true);
    expect(read('city_inbox', 'p1_1')?.mail_version).toBe(1);

    // 邮件已存在时幂等返回 false
    expect(await repo.deliverMoveInMailIdempotent(mail, 'p1_1')).toBe(false);
    expect(read('city_inbox', 'p1_1')?.mail_version).toBe(1);
  });

  it('findCitiesByIds 使用单次 _.in 批量查询且空数组直接返回', async () => {
    const repo = createCloudbaseCityRepository();
    const batchSizes = recordInBatchSizes('_id');
    expect(await repo.findCitiesByIds([])).toEqual([]);
    expect(batchSizes).toEqual([]);

    seed('city', 'p1_1', { ...makeCreateCityInput('p1', 'c_1_1_1').city });
    const found = await repo.findCitiesByIds(['p1_1', 'missing']);
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe('p1_1');
    expect(batchSizes).toEqual([2]);
  });

  it('stampCitySync、upsertCitySummaryConditional、beginCityEndTransaction 与 recordSyncAudit 严守条件更新', async () => {
    const repo = createCloudbaseCityRepository();
    seedNewPlayer('p1');
    seedHeldSlot();
    expect(await repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
      ok: true,
    });

    // 错误 session_id 盖章失败
    const stamp = makeStampInput('p1_1', makeBatchResult(1), {
      budget_by_service: { police: 'high', fire: 'low', hospital: 'normal', school: 'high' },
    });
    expect(await repo.stampCitySync({ ...stamp, expectedSessionId: 'wrong-sess' })).toBe(false);
    expect(read('city', 'p1_1')).toMatchObject({ sync_seq: 0, last_batch_result: null });

    // 正确条件盖章成功
    expect(await repo.stampCitySync(stamp)).toBe(true);
    expect((await repo.findCityById('p1_1'))?.budget_by_service).toEqual({
      police: 'high',
      fire: 'low',
      hospital: 'normal',
      school: 'high',
    });

    // 摘要条件写入成功，随后启动城市结束（sync_seq+1 且 summary.ended=true）
    expect(await repo.upsertCitySummaryConditional(sampleSummary(1, 120), 1)).toBe('written');
    expect(await repo.beginCityEndTransaction('p1_1', 'bankrupt', 1_700_000_120_000)).toBe(true);
    expect(read('city', 'p1_1')).toMatchObject({ status: 'ending', sync_seq: 2 });
    expect(read('city_summary', 'p1_1')).toMatchObject({ ended: true });

    // 旧 sync_seq 的残余摘要写入被阻断（stale）
    expect(await repo.upsertCitySummaryConditional(sampleSummary(3, 999), 1)).toBe('stale');

    // sync_audit 原子累计：clipped=true 累加截断字段，clipped=false 仅增 checks 不累加截断金额
    await repo.recordSyncAudit({
      cityId: 'p1_1',
      gameDate: 1,
      clipped: true,
      clippedMoney: 500,
      clippedTax: 200,
      clippedXp: 10,
      reasons: ['MONEY_DELTA_CAPPED'],
      nowMs: 1_700_000_200_000,
    });
    await repo.recordSyncAudit({
      cityId: 'p1_1',
      gameDate: 1,
      clipped: false,
      clippedMoney: 999,
      clippedTax: 999,
      clippedXp: 999,
      reasons: ['SHOULD_IGNORE'],
      nowMs: 1_700_000_260_000,
    });
    expect(read('sync_audit', 'p1_1_1')).toMatchObject({
      checks: 2,
      clips: 1,
      clipped_money: 500,
      clipped_tax: 200,
      clipped_xp: 10,
      last_reasons: ['MONEY_DELTA_CAPPED'],
    });

    // 并发首写同一游戏日 sync_audit：两个请求先 update 均未命中，随后同时 add 撞主键，落败方回退 inc 累加而不覆盖
    await Promise.all([
      repo.recordSyncAudit({
        cityId: 'p1_1',
        gameDate: 2,
        clipped: true,
        clippedMoney: 300,
        clippedTax: 100,
        clippedXp: 5,
        reasons: ['MONEY_DELTA_CAPPED'],
        nowMs: 1_700_000_300_000,
      }),
      repo.recordSyncAudit({
        cityId: 'p1_1',
        gameDate: 2,
        clipped: true,
        clippedMoney: 400,
        clippedTax: 150,
        clippedXp: 8,
        reasons: ['TAX_DELTA_CAPPED'],
        nowMs: 1_700_000_300_100,
      }),
    ]);
    expect(read('sync_audit', 'p1_1_2')).toMatchObject({
      checks: 2,
      clips: 2,
      clipped_money: 700,
      clipped_tax: 250,
      clipped_xp: 13,
    });
  });

  it('updateCitySessionIfActive、applyBorderPairMutationTx 拒已结束邻居、upsertCitySummary 冲突重试与 beginCityEnd 保护新主线头信', async () => {
    const repo = createCloudbaseCityRepository();
    seedNewPlayer('p1');
    seedNewPlayer('p2');
    seed('slot', 'c_1_1_1', { free: true, city_id: null, held_by: null });
    seed('slot', 'c_1_1_2', { free: true, city_id: null, held_by: null });
    expect(await repo.createCityTransaction(makeCreateCityInput('p1', 'c_1_1_1'))).toEqual({
      ok: true,
    });
    expect(await repo.createCityTransaction(makeCreateCityInput('p2', 'c_1_1_2'))).toEqual({
      ok: true,
    });

    // 1. updateCitySessionIfActive 仅更新在用城并返回最新文档
    const updatedActive = await repo.updateCitySessionIfActive(
      'p1_1',
      'sess-new',
      1_700_000_050_000,
    );
    expect(updatedActive).toMatchObject({ id: 'p1_1', session_id: 'sess-new' });

    // 2. upsertCitySummaryConditional 事务冲突一次后重试成功，耗尽重试返回 skipped
    fake.failTransactions(1);
    expect(await repo.upsertCitySummaryConditional(sampleSummary(1, 50), 0)).toBe('written');
    fake.failTransactions(10);
    expect(await repo.upsertCitySummaryConditional(sampleSummary(2, 80), 0)).toBe('skipped');
    fake.failTransactions(0);

    // 3. 构造含工程字段的 border_pair，以及两封线头信：高速属于 p2_1，铁路已易主 p3_1
    seed('border_pair', PAIR_ID, {
      slot_a: 'c_1_1_1',
      slot_b: 'c_1_1_2',
      city_a: 'p1_1',
      city_b: 'p2_1',
      version: 1,
      ports: {
        highway: {
          cell: 100,
          side_a: { head: 'highway', state: 'none', matched: true },
          side_b: {
            head: 'ramp',
            state: 'frozen',
            matched: false,
            deadline: 1_700_100_000_000,
            connect_construction: 11,
            connect_finish: 1_700_050_000_000,
            cancelled_construction: 12,
          },
        },
        rail: {
          cell: 140,
          side_a: { head: 'rail', state: 'none', matched: true },
          side_b: { head: 'freight_station', state: 'connected', matched: true },
        },
      },
    });
    seed('mail', `${PAIR_ID}_b_highway`, { player_id: 'p2', city_id: 'p2_1', resolved_at: null });
    seed('mail', `${PAIR_ID}_b_rail`, { player_id: 'p3', city_id: 'p3_1', resolved_at: null });

    // 结束 p2_1：beginCityEndTransaction 仅原子更新 city 与 city_summary（不在事务外半截修改 border_pair），
    // 且支持 borderExpiryGuard 事务内复核（side_b 为 frozen 时拒绝误杀）；随后由系统事务清理边界并保护新主线头信
    expect(
      await repo.beginCityEndTransaction('p2_1', 'border_deadline', 1_700_200_000_000, {
        pairId: PAIR_ID,
        kind: 'highway',
        side: 'b',
      }),
    ).toBe(false);
    expect(read('city', 'p2_1')).toMatchObject({ status: 'active' });

    expect(await repo.beginCityEndTransaction('p2_1', 'bankrupt', 1_700_000_300_000)).toBe(true);
    expect(read('city', 'p2_1')).toMatchObject({ status: 'ending', sync_seq: 1 });
    expect(read('city_summary', 'p2_1')).toMatchObject({ ended: true });

    const beforeClean = await repo.findBorderPairById(PAIR_ID);
    expect(beforeClean?.city_b).toBe('p2_1');
    if (!beforeClean) return;
    const clearedSide = {
      head: 'none' as const,
      state: 'none' as const,
      matched: false,
      deadline: null,
      connect_construction: null,
      connect_finish: null,
      cancelled_construction: null,
    };
    const cleanedRes = await repo.updateBorderPairSystemTx({
      pairId: beforeClean.id,
      expectedVersion: beforeClean.version,
      nextPair: {
        ...beforeClean,
        city_b: null,
        version: beforeClean.version + 1,
        next_due_at: null,
        ports: {
          ...beforeClean.ports,
          highway: {
            cell: 100,
            side_a: { head: 'highway', state: 'none', matched: true },
            side_b: clearedSide,
          },
        },
      },
      notifyCityIds: ['p1_1'],
      resolveLineHeadMails: ['highway', 'rail'].map((kind) => ({
        mailId: `${PAIR_ID}_b_${kind}`,
        cityId: 'p2_1',
        nowMs: 1_700_000_300_000,
        detachOwner: true,
      })),
    });
    expect(cleanedRes.status).toBe('committed');
    expect(read('border_pair', PAIR_ID)).toMatchObject({
      city_b: null,
      version: 2,
      ports: { highway: { side_b: clearedSide } },
    });
    expect(read('city_inbox', 'p1_1')?.ports_version).toBe(1);
    expect(read('mail', `${PAIR_ID}_b_highway`)).toMatchObject({
      city_id: '',
      resolved_at: 1_700_000_300_000,
    });
    expect(read('mail', `${PAIR_ID}_b_rail`)).toMatchObject({
      player_id: 'p3',
      city_id: 'p3_1',
      resolved_at: null,
    });

    // 已结束城调用 updateCitySessionIfActive 返回 null 且不覆盖 session_id
    expect(
      await repo.updateCitySessionIfActive('p2_1', 'sess-revive', 1_700_000_400_000),
    ).toBeNull();
    expect(read('city', 'p2_1')?.session_id).toBe('sess-1');

    // applyBorderPairMutationTx 严禁给已结束邻居复活 running_port
    const reviveRes = await repo.applyBorderPairMutationTx({
      actorCityId: 'p1_1',
      expectedSyncSeq: 0,
      pairId: PAIR_ID,
      expectedVersion: 2,
      nextPair: {
        id: PAIR_ID,
        slot_a: 'c_1_1_1',
        slot_b: 'c_1_1_2',
        city_a: 'p1_1',
        city_b: 'p2_1',
        version: 3,
        ports: {},
      },
      notifyCityId: null,
      lineHeadMail: null,
      runningPortUpdate: {
        targetCityId: 'p2_1',
        expectedRunningPort: null,
        nextRunningPort: { pairId: PAIR_ID, kind: 'highway', side: 'b' },
      },
    });
    expect(reviveRes).toEqual({ status: 'running_port_conflict' });
    expect(read('city', 'p2_1')?.running_port).toBeNull();
  });

  it('upsertCitySnapshotIfNewer 按 sync_seq 单调写入且 findCitySnapshotsByIds 使用单次 _.in 批量查询', async () => {
    const repo = createCloudbaseCityRepository();
    const batchSizes = recordInBatchSizes('_id');
    expect(await repo.findCitySnapshotsByIds([])).toEqual([]);
    expect(batchSizes).toEqual([]);

    const snap0 = sampleSnapshot(0);
    await repo.upsertCitySnapshotIfNewer(snap0);
    expect(read('city_snapshot', 'p1_1')).toMatchObject({ sync_seq: 0, name: '青川市' });

    // 事务冲突 1 次后重试写入更高 sync_seq=2 的干线快照成功
    fake.failTransactions(1);
    const snap2 = {
      ...snap0,
      sync_seq: 2,
      level: 3,
      trunk_lines: [
        {
          kind: 'highway' as const,
          points: [
            { x: 10, y: 10 },
            { x: 100, y: 10 },
          ],
        },
      ],
    };
    await repo.upsertCitySnapshotIfNewer(snap2);
    expect(read('city_snapshot', 'p1_1')).toMatchObject({ sync_seq: 2, level: 3 });

    // 旧 sync_seq=1 与同 sync_seq=2 不得覆盖最新快照
    await repo.upsertCitySnapshotIfNewer({ ...snap0, sync_seq: 1, name: '旧名', level: 1 });
    await repo.upsertCitySnapshotIfNewer({ ...snap0, sync_seq: 2, name: '同序覆盖', level: 1 });
    expect(read('city_snapshot', 'p1_1')).toMatchObject({
      sync_seq: 2,
      name: '青川市',
      level: 3,
      trunk_lines: snap2.trunk_lines,
    });

    // 写入第二个快照并验证单次 _.in 批量查回
    await repo.upsertCitySnapshotIfNewer({
      ...snap0,
      id: 'p2_1',
      city_id: 'p2_1',
      name: '明月湾',
      avatar_id: 5,
    });
    const batch = await repo.findCitySnapshotsByIds(['p1_1', 'p2_1', 'p1_1', 'missing']);
    expect(batchSizes).toEqual([3]);
    expect(batch).toHaveLength(2);
    expect(batch.find((s) => s.city_id === 'p1_1')).toEqual(snap2);
    expect(batch.find((s) => s.city_id === 'p2_1')?.name).toBe('明月湾');
  });

  it('upsertCitySnapshotIfNewer 在传入 expectedSyncSeq 时校验 city 状态与序号，且冲突耗尽必须抛错', async () => {
    const repo = createCloudbaseCityRepository();
    const { city } = makeCreateCityInput('p1', 'c_1_1_1');
    const seedCity = (status: string, syncSeq: number) => {
      seed('city', 'p1_1', { ...city, status, sync_seq: syncSeq });
    };
    seedCity('active', 3);

    const snap3 = {
      ...sampleSnapshot(3),
      level: 2,
      trunk_lines: [
        {
          kind: 'rail' as const,
          points: [
            { x: 1, y: 1 },
            { x: 5, y: 1 },
          ],
        },
      ],
    };

    // 1. expectedSyncSeq 与 city.sync_seq 不一致 -> 返回 stale 且不写入
    expect(await repo.upsertCitySnapshotIfNewer(snap3, 2)).toBe('stale');
    expect(read('city_snapshot', 'p1_1')).toBeUndefined();

    // 2. city 在用且 expectedSyncSeq 一致 -> 写入成功返回 written
    expect(await repo.upsertCitySnapshotIfNewer(snap3, 3)).toBe('written');
    expect(read('city_snapshot', 'p1_1')).toMatchObject({ sync_seq: 3, level: 2 });

    // 3. 同 sync_seq 再次写入 -> 返回 skipped
    expect(await repo.upsertCitySnapshotIfNewer({ ...snap3, name: '不应覆盖' }, 3)).toBe('skipped');
    expect(read('city_snapshot', 'p1_1')?.name).toBe('青川市');

    // 4. city 已结束（status='ending'）-> 即使 sync_seq 匹配也返回 stale 且不写入
    seedCity('ending', 4);
    expect(await repo.upsertCitySnapshotIfNewer({ ...snap3, sync_seq: 4, level: 9 }, 4)).toBe(
      'stale',
    );
    expect(read('city_snapshot', 'p1_1')).toMatchObject({ sync_seq: 3, level: 2 });

    // 5. 连续事务冲突耗尽 MAX_TX_RETRIES（4 次）-> 必须抛错而不能静默返回
    seedCity('active', 5);
    fake.failTransactions(4);
    await expect(
      repo.upsertCitySnapshotIfNewer({ ...snap3, sync_seq: 5, level: 5 }, 5),
    ).rejects.toThrow('DATABASE_TRANSACTION_CONFLICT');
    expect(read('city_snapshot', 'p1_1')).toMatchObject({ sync_seq: 3, level: 2 });
  });

  it('upgradeCityLevelTransaction 单事务原子升级、递增 sync_seq 并按 levels_rewarded 一次性发奖发信', async () => {
    const repo = createCloudbaseCityRepository();
    const { city, cityInbox } = makeCreateCityInput('p1', 'c_1_1_1');
    seed('player', 'p1', { city_id: 'p1_1', city_count: 1 });
    seed('city', 'p1_1', { ...city, xp_total: 1_000_000 });
    seed('city_inbox', 'p1_1', { ...cityInbox });
    const upgrade = {
      cityId: 'p1_1',
      playerId: 'p1',
      expectedLevel: 1,
      expectedSessionId: 'sess-1',
      rewardMoney: 1_500_000,
      rewardMailId: 'level_reward_p1_2',
      nowMs: 1_000,
    };

    const loaded = await repo.findCityById('p1_1');
    expect(loaded?.xp_level_at).toHaveLength(10);
    expect(loaded?.bankrupt_online_left).toBeNull();

    // 错误 session 返回 session_expired
    expect(
      await repo.upgradeCityLevelTransaction({ ...upgrade, expectedSessionId: 'wrong' }),
    ).toEqual({ status: 'session_expired' });

    // 首次升级：单事务更新 city.level + sync_seq + player.levels_rewarded + reward + mail + mail_version
    expect(await repo.upgradeCityLevelTransaction(upgrade)).toMatchObject({
      status: 'upgraded',
      level: 2,
      syncSeq: 1,
      rewardGranted: true,
      rewardMoney: 1_500_000,
      rewardMailId: 'level_reward_p1_2',
      mailVersion: 1,
    });
    expect(await repo.findCityById('p1_1')).toMatchObject({ level: 2, sync_seq: 1 });
    expect(read('player', 'p1')?.levels_rewarded).toEqual([2]);
    expect(read('reward', 'level_reward_p1_2')).toMatchObject({
      player_id: 'p1',
      city_id: 'p1_1',
      level: 2,
      money: 1_500_000,
      claimed_at: null,
    });
    expect(read('mail', 'level_reward_p1_2')).toMatchObject({
      player_id: 'p1',
      category: 'pending',
      kind: 'level_reward',
    });

    // 二次按旧等级 1 升级返回 level_conflict
    expect(await repo.upgradeCityLevelTransaction({ ...upgrade, nowMs: 2_000 })).toEqual({
      status: 'level_conflict',
    });

    // 第二座城升到 2 级：levels_rewarded 已含 2 -> 不写新 reward/mail、不增 mail_version，仍增 sync_seq
    seed('city', 'p1_2', { ...city, id: 'p1_2', xp_total: 1_000_000 });
    seed('city_inbox', 'p1_2', { ...cityInbox, city_id: 'p1_2' });
    expect(
      await repo.upgradeCityLevelTransaction({ ...upgrade, cityId: 'p1_2', nowMs: 3_000 }),
    ).toMatchObject({
      status: 'upgraded',
      level: 2,
      syncSeq: 1,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: 0,
    });
    expect(read('city_inbox', 'p1_2')?.mail_version).toBe(0);

    expect(await repo.incrementCityMailVersion('p1_1')).toBe(2);
    expect(await repo.incrementCityMailVersion('missing')).toBe(0);

    // 盖章破产 postCommitDone=false 窗口（status 仍为 active 但 last_batch_result.cityEndReason='bankrupt'）拦截升级返回 city_ended
    seed('city', 'p1_3', {
      ...city,
      id: 'p1_3',
      status: 'active',
      xp_total: 1_000_000,
      last_batch_result: makeBatchResult(1, { cityEndReason: 'bankrupt' }),
    });
    expect(
      await repo.upgradeCityLevelTransaction({ ...upgrade, cityId: 'p1_3', nowMs: 4_000 }),
    ).toEqual({ status: 'city_ended' });
  });

  it('边界期限调度、系统事务更新、城市结束释放与通知扫描方法全部正常落库', async () => {
    const repo = createCloudbaseCityRepository();
    const { city, cityInbox } = makeCreateCityInput('p1', 'c_1_1_1');
    seed('player', 'p1', { city_id: 'p1_1' });
    seed('slot', 'c_1_1_1', { city_id: 'p1_1', free: false });
    seed('city', 'p1_1', {
      ...city,
      status: 'active',
      protected_until: 5_000,
      bankrupt_deadline: 4_000,
      bankrupt_notified: false,
      running_port: null,
    });
    seed('city_inbox', 'p1_1', { ...cityInbox });
    seed('border_pair', PAIR_ID, {
      slot_a: 'c_1_1_1',
      slot_b: 'c_1_1_2',
      city_a: 'p1_1',
      city_b: 'p2_1',
      version: 1,
      next_due_at: 3_000,
      ports: {
        highway: {
          cell: 80,
          side_a: {
            head: 'none',
            state: 'running',
            since: 1_000,
            deadline: 2_500,
            matched: false,
            notified: 0,
          },
          side_b: { head: 'highway', state: 'connected', matched: true },
        },
      },
    });

    expect((await repo.listDueBorderPairs(3_000, 10)).map((p) => p.id)).toEqual([PAIR_ID]);
    expect((await repo.listRunningBorderPairs(5_000)).map((p) => p.id)).toEqual([PAIR_ID]);

    const pair = await repo.findBorderPairById(PAIR_ID);
    expect(pair).not.toBeNull();
    if (!pair) return;
    const runningPort = { pairId: pair.id, kind: 'highway', side: 'a' } as const;
    const sysRes = await repo.updateBorderPairSystemTx({
      pairId: pair.id,
      expectedVersion: 1,
      nextPair: { ...pair, version: 2, next_due_at: 9_000 },
      notifyCityIds: ['p1_1'],
      runningPortUpdate: {
        targetCityId: 'p1_1',
        expectedRunningPort: null,
        nextRunningPort: runningPort,
      },
    });
    expect(sysRes.status).toBe('committed');
    expect(read('city_inbox', 'p1_1')?.ports_version).toBe(1);
    expect(read('city', 'p1_1')?.running_port).toEqual(runningPort);

    await repo.markBorderPortNotified({ ...runningPort, notifiedDay: 1 });
    const afterMark = await repo.findBorderPairById(pair.id);
    expect(afterMark?.ports.highway?.side_a.notified).toBe(1);

    expect(
      (await repo.listActiveCitiesWithBankruptDeadlineBefore(5_000, 2_000)).map((c) => c.id),
    ).toEqual(['p1_1']);
    expect(await repo.listActiveCitiesWithBankruptDeadlineBefore(5_000, 4_000)).toEqual([]);
    expect(
      (await repo.listActiveCitiesWithProtectionEndingSoon(2_000, 4_000)).map((c) => c.id),
    ).toEqual(['p1_1']);
    expect(await repo.listActiveCitiesWithProtectionEndingSoon(5_000, 4_000)).toEqual([]);
    await repo.markCityBankruptNotified('p1_1');
    expect(read('city', 'p1_1')?.bankrupt_notified).toBe(true);

    await repo.releaseEndedCitySlotAndPlayer({ cityId: 'p1_1', slotId: 'c_1_1_1', playerId: 'p1' });
    expect(read('slot', 'c_1_1_1')).toMatchObject({ city_id: null, free: true });
    expect(read('player', 'p1')?.city_id).toBeNull();

    seed('city', 'p1_1', { ...read('city', 'p1_1'), status: 'ending' });
    await repo.markCityHistory('p1_1');
    expect(read('city', 'p1_1')).toMatchObject({ status: 'history', end_step: 6 });
  });

  it('CloudBase 并发与大批量加固：running 下推分页、findCitiesByIds 分片、markBorderPortNotified 冲突重试增 version、释放位置原子减 region.city_count', async () => {
    const repo = createCloudbaseCityRepository();

    // 1. 1100 条 waiting + 1050 条 running（含相同 next_due_at 同刻并列）：_.or 下推与 (next_due_at, _id) 游标分页不丢任何一条 running
    for (let i = 0; i < 1_100; i += 1) {
      const suffix = String(i);
      seed('border_pair', `wait_${suffix.padStart(4, '0')}`, {
        slot_a: `sa_${suffix}`,
        slot_b: `sb_${suffix}`,
        city_a: `ca_${suffix}`,
        city_b: `cb_${suffix}`,
        version: 1,
        next_due_at: 1_000 + i,
        ports: {
          highway: {
            cell: 60,
            side_a: { head: 'none', state: 'waiting', matched: false },
            side_b: { head: 'highway', state: 'connected', matched: true },
          },
        },
      });
    }
    for (let i = 0; i < 1_050; i += 1) {
      const suffix = String(i);
      const due = i < 50 ? 2_000 : 2_000 + Math.floor(i / 5);
      seed('border_pair', `run_${suffix.padStart(4, '0')}`, {
        slot_a: `rsa_${suffix}`,
        slot_b: `rsb_${suffix}`,
        city_a: `rca_${suffix}`,
        city_b: `rcb_${suffix}`,
        version: 1,
        next_due_at: due,
        ports: {
          rail: {
            cell: 90,
            side_a: { head: 'rail', state: 'connected', matched: true },
            side_b: { head: 'none', state: 'running', deadline: due - 3_600_000, matched: false },
          },
        },
      });
    }
    const runningPairs = await repo.listRunningBorderPairs();
    expect(runningPairs).toHaveLength(1_050);
    expect(runningPairs.every((p) => p.id.startsWith('run_'))).toBe(true);

    // 2. findCitiesByIds 超过 100 个 ID 自动按每批 <=100 分片查询并完整返回
    const cityIds: string[] = [];
    for (let i = 0; i < 235; i += 1) {
      const id = `batch_city_${String(i)}`;
      cityIds.push(id);
      seed('city', id, {
        ...makeCreateCityInput(`bp_${String(i)}`, `bs_${String(i)}`).city,
      });
    }
    const batchSizes = recordInBatchSizes('_id');
    const loadedCities = await repo.findCitiesByIds(cityIds);
    expect(loadedCities).toHaveLength(235);
    expect(batchSizes).toEqual([100, 100, 35]);

    // 3. markBorderPortNotified 事务冲突重试且递增 version
    fake.failTransactions(2);
    await repo.markBorderPortNotified({
      pairId: 'run_0000',
      kind: 'rail',
      side: 'b',
      notifiedDay: 3,
    });
    const marked = await repo.findBorderPairById('run_0000');
    expect(marked?.ports.rail?.side_b.notified).toBe(3);
    expect(marked?.version).toBe(2);

    // 4. releaseEndedCitySlotAndPlayer 原子释放位置 + 满员地区减 city_count 恢复 open + 重入幂等不重复扣减
    seed('region', 'c_1_9', { state: 'full', city_count: 16 });
    seed('slot', 'c_1_9_1', { city_id: 'p9_1', free: false });
    seed('player', 'p9', { city_id: 'p9_1' });
    const release = { cityId: 'p9_1', slotId: 'c_1_9_1', playerId: 'p9', regionId: 'c_1_9' };
    expect(await repo.releaseEndedCitySlotAndPlayer(release)).toEqual({ slotReleased: true });
    expect(read('region', 'c_1_9')).toMatchObject({ state: 'open', city_count: 15 });
    expect(await repo.releaseEndedCitySlotAndPlayer(release)).toEqual({ slotReleased: false });
    expect(read('region', 'c_1_9')).toMatchObject({ state: 'open', city_count: 15 });
  });

  it('listCitySummariesByRegion、listBorderPairsByRegion、incrementCityTollPending 与 countActiveCitiesWithForeignGateway 契约', async () => {
    const repo = createCloudbaseCityRepository();
    const seedSummary = (id: string, regionId: string, fields: FakeRecord) => {
      seed('city_summary', id, {
        city_id: id,
        region_id: regionId,
        sync_seq: 1,
        population: 100,
        tax_per_game_day: 500,
        online_until: 999_999,
        ended: false,
        ...fields,
      });
    };
    seedSummary('c1', 'c_1_1', { facilities: { internationalAirport: 1 } });
    seedSummary('c2', 'c_1_1', { ended: true, facilities: { internationalPort: 1 } });
    seedSummary('c3', 'c_1_2', {
      hub_facilities: [{ facilityId: 10, subtype: 'internationalPort' }],
    });

    // C14: 仅返回 ended: false 的未结束城市
    const reg1Summaries = await repo.listCitySummariesByRegion('c_1_1');
    expect(reg1Summaries.map((s) => s.city_id)).toEqual(['c1']);
    expect(await repo.countActiveCitiesWithForeignGateway(['c_1_1', 'c_1_2'])).toBe(2);
    expect(await repo.countActiveCitiesWithForeignGateway([])).toBe(0);

    // C14: countActiveCitiesWithForeignGateway 按每批 60 个地区分片（60 * 16 = 960 <= 1000）
    const manyRegionIds = Array.from({ length: 130 }, (_, idx) => `c_batch_${String(idx + 1)}`);
    seedSummary('cb_1', 'c_batch_1', { facilities: { internationalAirport: 1 } });
    seedSummary('cb_130', 'c_batch_130', { facilities: { internationalPort: 1 } });
    const regionBatchSizes = recordInBatchSizes('region_id');
    expect(await repo.countActiveCitiesWithForeignGateway(manyRegionIds)).toBe(2);
    expect(regionBatchSizes).toEqual([60, 60, 10]);

    // listBorderPairsByRegion 合并区内与跨地区口岸
    seed('border_pair', 'bp_internal', {
      slot_a: 'c_1_1_1',
      slot_b: 'c_1_1_2',
      region_a: 'c_1_1',
      region_b: 'c_1_1',
      city_a: 'c1',
      city_b: 'c2',
      version: 1,
      ports: {},
    });
    seed('border_pair', 'bp_gw', {
      slot_a: 'c_1_1_4',
      slot_b: 'c_1_2_1',
      region_a: 'c_1_1',
      region_b: 'c_1_2',
      city_a: 'c1',
      city_b: 'c3',
      gateway_id: 'gw_1',
      version: 1,
      ports: {},
    });
    seed('border_pair', 'bp_other', {
      slot_a: 'c_1_3_1',
      slot_b: 'c_1_3_2',
      region_a: 'c_1_3',
      region_b: 'c_1_3',
      city_a: 'c9',
      city_b: 'c10',
      version: 1,
      ports: {},
    });
    const reg1Pairs = await repo.listBorderPairsByRegion('c_1_1');
    expect(reg1Pairs.map((p) => p.id).sort()).toEqual(['bp_gw', 'bp_internal']);

    // incrementCityTollPending 按 gameDate 幂等累加 toll_pending 并推进 toll_upto
    seed('city_inbox', 'c1', {
      city_id: 'c1',
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 500,
      toll_upto: 3,
      toll_credited_at: 0,
    });
    fake.failTransactions(1);
    await repo.incrementCityTollPending('c1', 1_200, 5);
    expect(read('city_inbox', 'c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });

    // 同 gameDate 重试与旧 gameDate 均幂等跳过（不重复累加），delta <= 0 不修改
    await repo.incrementCityTollPending('c1', 1_200, 5);
    expect(read('city_inbox', 'c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });
    await repo.incrementCityTollPending('c1', 300, 2);
    expect(read('city_inbox', 'c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });
    await repo.incrementCityTollPending('c1', 0, 9);
    expect(read('city_inbox', 'c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });

    // 次日 gameDate + 1 正常累加
    await repo.incrementCityTollPending('c1', 450, 6);
    expect(read('city_inbox', 'c1')).toMatchObject({ toll_pending: 2_150, toll_upto: 6 });
  });

  it('renameCityTransaction、updateCitySnapshotAvatar 与 border_pair 分页对账契约', async () => {
    const repo = createCloudbaseCityRepository();
    const { city } = makeCreateCityInput('p1', 'c_1_1_1');
    seed('city', 'p1_1', {
      ...city,
      money: 1_000_000,
      save_money: 1_000_000,
      name: '旧城名',
      name_status: 'approved',
      name_changed_at: null,
    });
    seed('city_snapshot', 'p1_1', { ...sampleSnapshot(0), name: '旧城名', avatar_id: 2 });

    const intervalMs = 30 * 86_400_000;
    const fee = 500_000;

    // 1. 首次改名免费（含事务冲突重试），同步改 city_snapshot.name
    fake.failTransactions(1);
    const first = await repo.renameCityTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      name: '星湖市',
      serverNow: 100_000,
      freeIntervalMs: intervalMs,
      renameFee: fee,
    });
    expect(first).toEqual({
      status: 'renamed',
      name: '星湖市',
      nameStatus: 'approved',
      nameChangedAt: 100_000,
      feeCharged: 0,
      money: 1_000_000,
    });
    expect(read('city_snapshot', 'p1_1')?.name).toBe('星湖市');

    // 2. 30 天内收费直扣 city.money 与 city.save_money
    const paid = await repo.renameCityTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      name: '云栖市',
      serverNow: 200_000,
      freeIntervalMs: intervalMs,
      renameFee: fee,
    });
    expect(paid).toMatchObject({ status: 'renamed', feeCharged: fee, money: 500_000 });
    expect(read('city', 'p1_1')).toMatchObject({ money: 500_000, save_money: 500_000 });

    // 3. 违规态改名免费且保留原 name_changed_at=200_000
    seed('city', 'p1_1', { ...read('city', 'p1_1'), name_status: 'violated', money: 100 });
    const violated = await repo.renameCityTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      name: '清风市',
      serverNow: 300_000,
      freeIntervalMs: intervalMs,
      renameFee: fee,
    });
    expect(violated).toEqual({
      status: 'renamed',
      name: '清风市',
      nameStatus: 'approved',
      nameChangedAt: 200_000,
      feeCharged: 0,
      money: 100,
    });

    // 4. 余额不足拒绝
    expect(
      await repo.renameCityTransaction({
        cityId: 'p1_1',
        playerId: 'p1',
        name: '买不起',
        serverNow: 350_000,
        freeIntervalMs: intervalMs,
        renameFee: fee,
      }),
    ).toEqual({ status: 'insufficient_money' });

    // 5. updateCitySnapshotAvatar 与 border_pair 分页/条件对账
    await repo.updateCitySnapshotAvatar('p1_1', 9);
    expect(read('city_snapshot', 'p1_1')?.avatar_id).toBe(9);

    seed('border_pair', 'bp_a', {
      slot_a: 's1',
      slot_b: 's2',
      city_a: 'old',
      city_b: null,
      version: 1,
      ports: {},
    });
    seed('border_pair', 'bp_b', {
      slot_a: 's2',
      slot_b: 's3',
      city_a: null,
      city_b: null,
      version: 1,
      ports: {},
    });
    const page1 = await repo.listBorderPairsPaginated(1);
    expect(page1.map((p) => p.id)).toEqual(['bp_a']);
    const page2 = await repo.listBorderPairsPaginated(1, 'bp_a');
    expect(page2.map((p) => p.id)).toEqual(['bp_b']);
    expect(await repo.reconcileBorderPairCities('bp_a', 99, 'new_a', null)).toBe(false);
    expect(await repo.reconcileBorderPairCities('bp_a', 1, 'new_a', null)).toBe(true);
    expect(read('border_pair', 'bp_a')).toMatchObject({
      city_a: 'new_a',
      city_b: null,
      version: 2,
    });
  });

  it('Batch A 修复契约：改名递增 sync_seq 与旧文档归一化、end_step 单调推进、purgeHistoryCityData 安全删除顺序与 listHistoryCitiesByPlayers 批量查询', async () => {
    const repo = createCloudbaseCityRepository();
    const { city } = makeCreateCityInput('p1', 'c_1_1_1');
    const intervalMs = 30 * 86_400_000;
    const fee = 500_000;

    // 1. 缺 save_money 与 name_changed_at 的旧 CloudBase 文档：改名递增 sync_seq 且不写 NaN/undefined
    const legacyCity: FakeRecord = {
      ...city,
      sync_seq: 3,
      money: 1_000_000,
      name: '旧城',
      name_status: 'violated',
    };
    delete legacyCity.save_money;
    delete legacyCity.name_changed_at;
    seed('city', 'p1_1', legacyCity);

    const violRes = await repo.renameCityTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      name: '合规城',
      serverNow: 100_000,
      freeIntervalMs: intervalMs,
      renameFee: fee,
    });
    expect(violRes).toEqual({
      status: 'renamed',
      name: '合规城',
      nameStatus: 'approved',
      nameChangedAt: null,
      feeCharged: 0,
      money: 1_000_000,
    });
    expect(read('city', 'p1_1')).toMatchObject({ sync_seq: 4, name_changed_at: null });
    expect(read('city', 'p1_1')?.save_money).toBeUndefined();

    // 首次正常免费改名 -> sync_seq=5，随后 30 天内收费改名 -> sync_seq=6 且不写 NaN save_money
    await repo.renameCityTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      name: '免费城',
      serverNow: 200_000,
      freeIntervalMs: intervalMs,
      renameFee: fee,
    });
    expect(read('city', 'p1_1')).toMatchObject({ sync_seq: 5, name_changed_at: 200_000 });
    const paidRes = await repo.renameCityTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      name: '付费城',
      serverNow: 250_000,
      freeIntervalMs: intervalMs,
      renameFee: fee,
    });
    expect(paidRes).toMatchObject({ status: 'renamed', feeCharged: fee, money: 500_000 });
    expect(read('city', 'p1_1')).toMatchObject({ sync_seq: 6, money: 500_000 });
    expect(read('city', 'p1_1')?.save_money).toBeUndefined();

    // 2. updateCityEndProgress：缺 end_step 文档可推进到 2，且已到 4 时绝不被 2 回退
    seed('city', 'p_end_1', { ...city, status: 'ending' });
    delete read('city', 'p_end_1')?.end_step;
    await repo.updateCityEndProgress('p_end_1', { end_step: 2 });
    expect(read('city', 'p_end_1')?.end_step).toBe(2);
    await repo.updateCityEndProgress('p_end_1', { end_step: 4 });
    await repo.updateCityEndProgress('p_end_1', { end_step: 2 });
    expect(read('city', 'p_end_1')?.end_step).toBe(4);

    // 3. listHistoryCitiesByPlayers 使用单次 _.in + status:'history' 过滤
    seed('city', 'h_p1', { ...city, id: 'h_p1', player_id: 'hp1', status: 'history' });
    seed('city', 'a_p1', { ...city, id: 'a_p1', player_id: 'hp1', status: 'active' });
    seed('city', 'h_p2', { ...city, id: 'h_p2', player_id: 'hp2', status: 'history' });
    const whereCalls: FakeRecord[] = [];
    fake.onCall = ({ op, collection, where }) => {
      if (op === 'query' && collection === 'city' && where) whereCalls.push(where);
    };
    const histList = await repo.listHistoryCitiesByPlayers(['hp1', 'hp2', 'hp1']);
    expect(histList.map((c) => c.id).sort()).toEqual(['h_p1', 'h_p2']);
    expect(whereCalls).toEqual([{ player_id: { $in: ['hp1', 'hp2'] }, status: 'history' }]);

    // 4. purgeHistoryCityData 先删子集合，子集合失败时保留 city 主文档供重试；成功时最后删 city 主文档
    seed('city_summary', 'h_p1', { city_id: 'h_p1' });
    seed('sync_audit', 'h_p1_1', { city_id: 'h_p1' });
    let failOnce = true;
    const removedCollections: string[] = [];
    fake.onCall = ({ op, collection }) => {
      if (op !== 'remove') return;
      if (failOnce && collection === 'sync_audit') {
        failOnce = false;
        throw new Error('transient remove error');
      }
      removedCollections.push(collection);
    };
    await expect(repo.purgeHistoryCityData('h_p1')).rejects.toThrow('transient remove error');
    expect(read('city', 'h_p1')).toBeDefined();

    removedCollections.length = 0;
    expect(await repo.purgeHistoryCityData('h_p1')).toBe(true);
    expect(removedCollections[removedCollections.length - 1]).toBe('city');
    expect(read('city', 'h_p1')).toBeUndefined();
    fake.onCall = null;
  });

  it('复查与安全加固：renameCityTransaction 拦截已盖章待结束窗口；listCitiesByPlayer 与 listHistoryCitiesByPlayers 超过 1000 条自动游标翻页', async () => {
    const repo = createCloudbaseCityRepository();
    const { city } = makeCreateCityInput('p1', 'c_1_1_1');

    // 1. status 仍为 active 但 last_batch_result.cityEndReason='bankrupt' -> 拒绝改名并保持字段不变
    seed('city', 'p_ending_win', {
      ...city,
      id: 'p_ending_win',
      player_id: 'p1',
      status: 'active',
      name: '破产窗口城',
      money: 800_000,
      save_money: 800_000,
      sync_seq: 4,
      last_batch_result: makeBatchResult(4, { cityEndReason: 'bankrupt' }),
    });
    expect(
      await repo.renameCityTransaction({
        cityId: 'p_ending_win',
        playerId: 'p1',
        name: '非法改名',
        serverNow: 100_000,
        freeIntervalMs: 30 * 86_400_000,
        renameFee: 500_000,
      }),
    ).toEqual({ status: 'city_ended' });
    expect(read('city', 'p_ending_win')).toMatchObject({
      name: '破产窗口城',
      money: 800_000,
      save_money: 800_000,
      sync_seq: 4,
    });

    // 2. 超过 1000 条历史城：listCitiesByPlayer 与 listHistoryCitiesByPlayers 均按 _id 游标完整翻页返回 1050 条
    for (let i = 0; i < 1_050; i += 1) {
      const id = `many_city_${String(i).padStart(4, '0')}`;
      seed('city', id, {
        ...city,
        id,
        player_id: 'p_many',
        status: 'history',
        ended_at: 1_700_000_000_000 + i,
      });
    }
    const byPlayer = await repo.listCitiesByPlayer('p_many');
    expect(byPlayer).toHaveLength(1_050);
    expect(new Set(byPlayer.map((c) => c.id)).size).toBe(1_050);

    const byPlayers = await repo.listHistoryCitiesByPlayers(['p_many']);
    expect(byPlayers).toHaveLength(1_050);
    expect(new Set(byPlayers.map((c) => c.id)).size).toBe(1_050);
  });

  it('listCitiesByPlayerIds 与 listCitiesByRegion 批量查询契约', async () => {
    const repo = createCloudbaseCityRepository();
    const { city } = makeCreateCityInput('p1', 'c_1_1_1');
    seed('city', 'p1_1', {
      ...city,
      id: 'p1_1',
      player_id: 'p1',
      region_id: 'c_1_1',
      status: 'active',
    });
    seed('city', 'p1_0', {
      ...city,
      id: 'p1_0',
      player_id: 'p1',
      region_id: 'c_1_1',
      status: 'history',
    });
    seed('city', 'p2_1', {
      ...city,
      id: 'p2_1',
      player_id: 'p2',
      region_id: 'c_1_1',
      status: 'active',
    });
    seed('city', 'p3_1', {
      ...city,
      id: 'p3_1',
      player_id: 'p3',
      region_id: 'c_1_2',
      status: 'active',
    });

    expect(await repo.listCitiesByPlayerIds([])).toEqual([]);
    const byPlayers = await repo.listCitiesByPlayerIds(['p1', 'p2', 'p1']);
    expect(byPlayers.map((c) => c.id).sort()).toEqual(['p1_0', 'p1_1', 'p2_1']);

    const byRegion = await repo.listCitiesByRegion('c_1_1');
    expect(byRegion.map((c) => c.id).sort()).toEqual(['p1_1', 'p2_1']);
  });

  it('listSyncAuditsInTimeRange 与 listOnlineRegionIds 批量契约', async () => {
    const repo = createCloudbaseCityRepository();
    seed('sync_audit', 'c1_1', { city_id: 'c1', checks: 12, updated_at: 1_500 });
    seed('sync_audit', 'c2_1', { city_id: 'c2', checks: 8, updated_at: 1_900 });
    seed('sync_audit', 'c3_1', { city_id: 'c3', checks: 99, updated_at: 2_500 });

    const page1 = await repo.listSyncAuditsInTimeRange({ startMs: 1_000, endMs: 2_000, limit: 1 });
    expect(page1).toEqual([{ id: 'c1_1', city_id: 'c1', checks: 12 }]);
    const page2 = await repo.listSyncAuditsInTimeRange({
      startMs: 1_000,
      endMs: 2_000,
      limit: 1,
      afterId: 'c1_1',
    });
    expect(page2).toEqual([{ id: 'c2_1', city_id: 'c2', checks: 8 }]);

    seed('city_summary', 'cs_1', {
      city_id: 'cs_1',
      region_id: 'c_1_1',
      ended: false,
      online_until: 5_000,
    });
    seed('city_summary', 'cs_2', {
      city_id: 'cs_2',
      region_id: 'c_1_2',
      ended: true,
      online_until: 9_000,
    });
    seed('city_summary', 'cs_3', {
      city_id: 'cs_3',
      region_id: 'c_1_3',
      ended: false,
      online_until: 2_000,
    });

    expect(await repo.listOnlineRegionIds([], 3_000)).toEqual([]);
    expect(await repo.listOnlineRegionIds(['c_1_1', 'c_1_2', 'c_1_3'], 3_000)).toEqual(['c_1_1']);
  });
});
