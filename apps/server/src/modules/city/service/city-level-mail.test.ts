import {
  cityCreateResultSchema,
  enterResultSchema,
  levelUpResultSchema,
  mailClaimRewardResultSchema,
  mailListResultSchema,
  mailMarkReadResultSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  sessionResumeResultSchema,
  slotPreviewResultSchema,
  type GameResponse,
  type SyncFacilityObject,
  type TaxByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  capDisplayXp,
  getBankruptcyRedline,
  TERRAIN_SURFACE,
} from '@city-link/sim';
import {
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
} from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  callOk,
  callSync,
  callSyncOk,
  createAppOnServer,
  createTestCity,
  makeSyncChanges,
  makeSyncRequest,
  mustGet,
  readOkData,
  type TestCity,
} from '../../../testing/sync-test-helpers';
import type { CityDoc, LastBatchResult } from '../repository/city-repository';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BASE_TIME = 1_700_000_000_000;
const PROTECTION_MS = BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000;
const BUFFER_SEC = BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec;
const LEVEL_THRESHOLDS = BALANCE_CONFIG_V1.experience.levelThresholds;
const NO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 造一台时间可以推进的内存服务器。 */
function startServer(startAt = BASE_TIME) {
  const clock = { now: startAt };
  const server = createMemoryServer({ now: () => clock.now, conflictRetryDelayMs: 1 });
  return { clock, server };
}

function cityDocOf(server: MemoryServer, cityId: string): CityDoc {
  return mustGet(server.database.cities.get(cityId), `city:${cityId}`);
}

function callLevelUp(
  server: MemoryServer,
  city: Pick<TestCity, 'cityId' | 'sessionId'>,
  openid: string,
): Promise<GameResponse> {
  return server.call(
    {
      action: 'level.up',
      protocolVersion: PROTOCOL_VERSION,
      cityId: city.cityId,
      sessionId: city.sessionId,
    },
    openid,
  );
}

async function callLevelUpOk(server: MemoryServer, city: TestCity) {
  return levelUpResultSchema.parse(readOkData(await callLevelUp(server, city, city.openid)));
}

function claimReward(server: MemoryServer, openid: string, mailId: string): Promise<GameResponse> {
  return server.call(
    { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId },
    openid,
  );
}

async function claimRewardOk(server: MemoryServer, openid: string, mailId: string) {
  return mailClaimRewardResultSchema.parse(readOkData(await claimReward(server, openid, mailId)));
}

function listMails(server: MemoryServer, openid: string, query: Record<string, unknown> = {}) {
  return callOk(
    server,
    openid,
    { action: 'mail.list', protocolVersion: PROTOCOL_VERSION, ...query },
    mailListResultSchema,
  );
}

async function triggerLevel2Reward(server: MemoryServer, city: TestCity): Promise<string> {
  cityDocOf(server, city.cityId).xp_total = LEVEL_THRESHOLDS[1] + 10;
  const { rewardMailId } = await callLevelUpOk(server, city);
  return mustGet(rewardMailId, 'rewardMailId');
}

/** 让城市按结束处理完的样子腾出位置，玩家可以再开一座。 */
function retireCity(server: MemoryServer, city: TestCity, nowMs: number): void {
  const doc = cityDocOf(server, city.cityId);
  doc.status = 'history';
  doc.ended_at = nowMs;
  doc.end_seen_at = nowMs;
  mustGet(server.database.players.get(city.playerId), 'player').city_id = null;
  const slot = mustGet(server.database.slots.get(city.slotId), 'slot');
  slot.free = true;
  slot.city_id = null;
}

/** 已经看过隐私协议的玩家再开一座城。 */
async function openNextCity(server: MemoryServer, openid: string, name: string) {
  const preview = await callOk(
    server,
    openid,
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    slotPreviewResultSchema,
  );
  return callOk(
    server,
    openid,
    {
      action: 'city.create',
      protocolVersion: PROTOCOL_VERSION,
      slotId: preview.current.slotId,
      name,
    },
    cityCreateResultSchema,
  );
}

/** 盖章已经判定破产、后续写入还没做完的同步结果。 */
function makePendingBankruptResult(): LastBatchResult {
  return {
    syncSeq: 1,
    adjustDelta: 0,
    gameDate: 1,
    offlineClaimDraft: null,
    cityEndReason: 'bankrupt',
    immediateOps: [],
    postCommitDone: false,
  };
}

function expectCityEnded(server: MemoryServer, city: TestCity, response: GameResponse): void {
  expect(response).toMatchObject({ ok: false, code: 'CITY_ENDED' });
  const doc = cityDocOf(server, city.cityId);
  expect(doc.status).toBe('ending');
  expect(doc.end_reason).toBe('bankrupt');
  expect(server.database.jobs.has(`city_end_${city.cityId}`)).toBe(true);
}

function buildFlatTerrainBytes(): Uint8Array {
  const stride = MAP_SIZE + 1;
  const surface = new Uint8Array(MAP_SIZE * MAP_SIZE);
  surface.fill(TERRAIN_SURFACE.LAND);
  return encodeTerrain({
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 101,
      salt: 1,
      terrainScore: 8500,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(stride * stride),
    surface,
    navigableBits: new Uint8Array((MAP_SIZE * MAP_SIZE) / 8),
    edgeBuildableBits: new Uint8Array((MAP_SIZE * 4) / 8),
  });
}

describe('level.up 联网升级、一次性奖励与并发控制', () => {
  it('正常升级发奖发信并推进 mailVersion，经验不足、满级 10、旧会话与非本人均正确拒绝', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-lvl-a', '升级城');
    await createTestCity(server, 'openid-lvl-b', '他人城');

    // 1. 经验不够 -> BAD_REQUEST
    expect(await callLevelUp(server, a, a.openid)).toMatchObject({
      ok: false,
      code: 'BAD_REQUEST',
    });
    // 2. 非本人 -> NOT_FOUND
    expect(await callLevelUp(server, a, 'openid-lvl-b')).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
    // 3. 旧会话 -> SESSION_EXPIRED
    expect(
      await callLevelUp(server, { ...a, sessionId: 'stale-session-id' }, a.openid),
    ).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });

    // 4. 补足 2 级经验（带溢出超出 3 级门槛验证展示 xp 封顶）-> 升级成功、发奖发信、mailVersion + 1
    const xpTotal = LEVEL_THRESHOLDS[3] + 500;
    const cityDoc = cityDocOf(server, a.cityId);
    cityDoc.xp_total = xpTotal;
    cityDoc.xp = LEVEL_THRESHOLDS[2];

    const expectedMailId = `level_reward_${a.playerId}_2`;
    expect(await callLevelUpOk(server, a)).toEqual({
      serverTime: clock.now,
      level: 2,
      xp: capDisplayXp(xpTotal, 2),
      xpTotal,
      rewardGranted: true,
      rewardMoney: BALANCE_CONFIG_V1.money.levelUpRewards[1],
      rewardMailId: expectedMailId,
      mailVersion: 1,
    });
    expect(LEVEL_THRESHOLDS[1]).toBeGreaterThan(0);
    expect(server.database.rewards.get(expectedMailId)).toMatchObject({
      id: expectedMailId,
      mail_id: expectedMailId,
      player_id: a.playerId,
      city_id: a.cityId,
      level: 2,
      money: BALANCE_CONFIG_V1.money.levelUpRewards[1],
      claimed_at: null,
      doubled: false,
    });
    expect(server.database.mails.get(expectedMailId)).toMatchObject({
      id: expectedMailId,
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'pending',
      kind: 'level_reward',
      expires_at: null,
      resolved_at: null,
    });
    expect(server.database.players.get(a.playerId)?.levels_rewarded).toEqual([2]);

    // 5. 满级 10 级再调 level.up -> BAD_REQUEST
    cityDoc.level = 10;
    cityDoc.xp_total = LEVEL_THRESHOLDS[9] + 999_999;
    expect(await callLevelUp(server, a, a.openid)).toMatchObject({
      ok: false,
      code: 'BAD_REQUEST',
    });
  });

  it('两次并发 level.up 请求经条件更新仅升一次、不重复发奖，开第二座城升同一级不发奖不写信不加 mailVersion', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-lvl-race', '首城');
    const city1 = cityDocOf(server, a.cityId);
    city1.xp_total = LEVEL_THRESHOLDS[2] + 100;

    // 包装 repository 模拟两次并发都先读到 level=1，再竞争 upgradeCityLevelConditional
    const baseCityRepo = createMemoryCityRepository(server.database);
    let readBarrierCount = 0;
    let releaseReads: (() => void) | null = null;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const app = createAppOnServer(server, () => clock.now, {
      cityRepository: {
        ...baseCityRepo,
        async findCityById(cityId: string) {
          const doc = await baseCityRepo.findCityById(cityId);
          if (doc?.level === 1 && readBarrierCount < 2) {
            readBarrierCount += 1;
            if (readBarrierCount === 2) releaseReads?.();
            await bothRead;
          }
          return doc;
        },
      },
    });
    const levelUpRequest = {
      action: 'level.up',
      protocolVersion: PROTOCOL_VERSION,
      cityId: a.cityId,
      sessionId: a.sessionId,
    };
    const responses = await Promise.all(
      ['req-1', 'req-2'].map((requestId) =>
        app.handle(levelUpRequest, { openid: a.openid, requestId }),
      ),
    );

    const failList = responses.filter((r) => !r.ok);
    expect(responses.filter((r) => r.ok)).toHaveLength(1);
    expect(failList).toHaveLength(1);
    expect(failList[0]).toMatchObject({ ok: false, code: 'SYNC_CONFLICT' });
    expect(city1.level).toBe(2);
    expect(server.database.rewards.size).toBe(1);
    expect(server.database.mails.size).toBe(1);
    expect(server.database.cityInboxes.get(a.cityId)?.mail_version).toBe(1);

    // 结束首城并开第二座城，升到 2 级 -> rewardGranted=false，不写新 reward/mail，不加 mailVersion
    clock.now += 60_000;
    retireCity(server, a, clock.now);
    const created2 = await openNextCity(server, a.openid, '次城');
    const city2 = { ...a, cityId: created2.city.cityId, sessionId: created2.sessionId };
    cityDocOf(server, city2.cityId).xp_total = LEVEL_THRESHOLDS[1] + 50;

    expect(await callLevelUpOk(server, city2)).toMatchObject({
      level: 2,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: 0,
    });
    expect(server.database.cities.get(city2.cityId)).toMatchObject({ level: 2, sync_seq: 1 });
    expect(server.database.rewards.size).toBe(1);
    expect(server.database.mails.size).toBe(1);
    expect(server.database.cityInboxes.get(city2.cityId)?.mail_version).toBe(0);
  });

  it('level.up 递增 sync_seq 与在途 city.sync 互斥：并发 sync 盖章冲突后按新等级重算 xp 与红线', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-lvl-sync-race', '并发城');
    const cityDoc = cityDocOf(server, a.cityId);
    const xpTotal = LEVEL_THRESHOLDS[2] + 500;
    const lvl1Redline = getBankruptcyRedline(1);
    // 资金介于 2 级红线与 1 级红线之间：按 1 级看跌破红线，按 2 级看未跌破红线
    expect(getBankruptcyRedline(2)).toBeLessThan(lvl1Redline);
    cityDoc.credits_applied = 1;
    cityDoc.money = lvl1Redline - 10_000;
    cityDoc.xp_total = xpTotal;
    cityDoc.xp = LEVEL_THRESHOLDS[2];

    const baseCityRepo = createMemoryCityRepository(server.database);
    let levelUpFired = false;
    const app = createAppOnServer(server, () => clock.now, {
      cityRepository: {
        ...baseCityRepo,
        async stampCitySync(input: Parameters<typeof baseCityRepo.stampCitySync>[0]) {
          if (!levelUpFired) {
            levelUpFired = true;
            // 在 city.sync 第一次盖章前，level.up 先原子提交（level 1->2, sync_seq 0->1）
            const upRes = await baseCityRepo.upgradeCityLevelTransaction({
              cityId: a.cityId,
              playerId: a.playerId,
              expectedLevel: 1,
              expectedSessionId: a.sessionId,
              rewardMoney: BALANCE_CONFIG_V1.money.levelUpRewards[1],
              rewardMailId: `level_reward_${a.playerId}_2`,
              nowMs: clock.now,
            });
            expect(upRes.status).toBe('upgraded');
          }
          return baseCityRepo.stampCitySync(input);
        },
      },
    });

    clock.now += 60_000;
    const syncRes = await app.city.syncCity({
      player: mustGet(server.database.players.get(a.playerId), 'playerDoc'),
      request: makeSyncRequest(a, {
        batchId: 'batch-race-level-up',
        syncSeq: 0,
        clientSentAt: clock.now,
      }),
    });

    // 重试后按最新 level=2 盖章（sync_seq=2），xp 按 2 级封顶，且按 2 级红线判定不误入破产保护
    expect(syncRes).toMatchObject({
      level: 2,
      syncSeq: 2,
      xp: capDisplayXp(xpTotal, 2),
      bankruptSince: null,
    });
    expect(server.database.cities.get(a.cityId)).toMatchObject({
      level: 2,
      sync_seq: 2,
      bankrupt_since: null,
    });
  });
});

describe('站内信 mail.list / mail.markRead / mail.claimReward', () => {
  it('覆盖计数、30 天过期规则、待处理/未领奖永不过期与无城玩家读信', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-mail-a', '信箱城');
    await createTestCity(server, 'openid-mail-b', '邻家城');
    const rewardMailId = await triggerLevel2Reward(server, a);

    await server.app.ops.createMail({
      id: 'notice-fresh',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'notice',
      kind: 'announcement',
      payload: { title: '系统公告', body: '欢迎体验' },
      created_at: clock.now + 10,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    await server.app.ops.createMail({
      id: 'notice-expired',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'notice',
      kind: 'neighbor_ended',
      payload: { cityName: '旧邻城' },
      created_at: clock.now - 40 * DAY_MS,
      read_at: clock.now - 35 * DAY_MS,
      resolved_at: null,
      expires_at: clock.now - 5 * DAY_MS,
    });
    server.database.mails.set('legacy-border-mail', {
      id: 'legacy-border-mail',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'action_required',
      kind: 'border_port_deadline',
      payload: {
        pairId: 'c_1_1_1_c_1_1_2',
        kind: 'highway',
        side: 'a',
        cell: 50,
        deadline: clock.now,
      },
      created_at: clock.now + 5,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    const list1 = await listMails(server, a.openid);
    expect(list1.items.map((m) => m.id)).toEqual([
      'notice-fresh',
      'legacy-border-mail',
      rewardMailId,
    ]);
    expect(list1.pendingCount).toBe(2);
    expect(list1.unreadNoticeCount).toBe(1);
    expect(list1.items.find((m) => m.id === rewardMailId)?.rewardClaimed).toBe(false);
    expect(list1.items.find((m) => m.id === 'legacy-border-mail')).toMatchObject({
      category: 'pending',
      kind: 'border_stub',
    });

    // 越权标记他人信与混入不存在 ID 均直接返回 NOT_FOUND，且不产生部分写入
    const markRead = (openid: string, mailIds: string[]) =>
      server.call({ action: 'mail.markRead', protocolVersion: PROTOCOL_VERSION, mailIds }, openid);
    expect(await markRead('openid-mail-b', ['notice-fresh', rewardMailId])).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(await markRead(a.openid, ['notice-fresh', 'non-existent-mail'])).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(server.database.mails.get('notice-fresh')?.read_at).toBeNull();

    // 本人标记已读：notice 加 30 天过期，pending 不设过期
    const marked = mailMarkReadResultSchema.parse(
      readOkData(await markRead(a.openid, ['notice-fresh', rewardMailId])),
    );
    expect(marked.updatedIds.sort()).toEqual(['notice-fresh', rewardMailId].sort());
    expect(server.database.mails.get('notice-fresh')?.expires_at).toBe(clock.now + 30 * DAY_MS);
    expect(server.database.mails.get(rewardMailId)?.expires_at).toBeNull();

    // 推进 45 天：已读 notice 过期消失，未领取 level_reward 与未解决 pending 永不过期
    clock.now += 45 * DAY_MS;
    const after45 = await listMails(server, a.openid);
    expect(after45.items.map((m) => m.id)).toEqual(['legacy-border-mail', rewardMailId]);
    expect(after45.unreadNoticeCount).toBe(0);
    expect(after45.pendingCount).toBe(2);

    // 无在用城市的玩家也可正常调用 mail.list（mailVersion=0）
    const noCityPlayer = await callOk(
      server,
      'openid-no-city',
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      enterResultSchema,
    );
    await server.app.ops.createMail({
      id: 'notice-no-city',
      player_id: noCityPlayer.playerId,
      city_id: null,
      category: 'notice',
      kind: 'announcement',
      payload: { title: '全服维护通知' },
      created_at: clock.now,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    const noCityList = await listMails(server, 'openid-no-city', { category: 'notice', limit: 10 });
    expect(noCityList.mailVersion).toBe(0);
    expect(noCityList.items).toHaveLength(1);
    expect(noCityList.unreadNoticeCount).toBe(1);
  });

  it('mail.claimReward 防重幂等入账、更新 credit_seq/mailVersion 并拒绝越权领他人奖励', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-claim-a', '领奖城');
    await createTestCity(server, 'openid-claim-b', '旁观城');
    const rewardMailId = await triggerLevel2Reward(server, a);

    // 越权领他人奖励 -> NOT_FOUND
    expect(await claimReward(server, 'openid-claim-b', rewardMailId)).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });

    // 首次领奖
    const inbox = mustGet(server.database.cityInboxes.get(a.cityId), 'inbox');
    const prevMailVer = inbox.mail_version;
    const claim1 = await claimRewardOk(server, a.openid, rewardMailId);
    expect(claim1.alreadyClaimed).toBe(false);
    expect(claim1.credit).toMatchObject({
      id: `level_reward:${rewardMailId}`,
      seq: 2,
      source: 'level_reward',
      sourceId: rewardMailId,
      amount: BALANCE_CONFIG_V1.money.levelUpRewards[1],
    });
    expect(claim1.mail.rewardClaimed).toBe(true);
    expect(claim1.mail.resolvedAt).toBe(clock.now);
    expect(claim1.mail.expiresAt).toBe(clock.now + 30 * DAY_MS);
    expect(claim1.mailVersion).toBe(prevMailVer + 1);
    expect(inbox.credit_seq).toBe(2);

    // 重复领奖幂等：不重复推进 credit_seq / next_seq / mailVersion
    const claim2 = await claimRewardOk(server, a.openid, rewardMailId);
    expect(claim2.alreadyClaimed).toBe(true);
    expect(claim2.credit).toEqual(claim1.credit);
    expect(claim2.mailVersion).toBe(claim1.mailVersion);
    expect(server.database.creditCounters.get(a.cityId)?.next_seq).toBe(3);
  });

  it('跨城领取旧城未领升级奖励：无活跃城返回 CITY_ENDED，新开二城后入账到当前活跃二城', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-claim-cross', '旧城');
    const rewardMailId = await triggerLevel2Reward(server, a);

    // 结束旧城，玩家当前无活跃城 -> 领取必须报 CITY_ENDED 且不写 credit / 不改 reward 与 mail
    clock.now += 60_000;
    retireCity(server, a, clock.now);
    expect(await claimReward(server, a.openid, rewardMailId)).toMatchObject({
      ok: false,
      code: 'CITY_ENDED',
    });
    expect(server.database.rewards.get(rewardMailId)?.claimed_at).toBeNull();
    expect(server.database.mails.get(rewardMailId)?.resolved_at).toBeNull();
    expect(server.database.credits.has(`level_reward:${rewardMailId}`)).toBe(false);

    // 新开第二座活跃城 -> 领取旧城遗留奖励应入账到二城，并递增二城 credit_seq 与 mail_version
    const city2Id = (await openNextCity(server, a.openid, '新城')).city.cityId;
    const claimed = await claimRewardOk(server, a.openid, rewardMailId);
    expect(claimed.alreadyClaimed).toBe(false);
    expect(claimed.credit.seq).toBe(2);
    expect(claimed.mail.rewardClaimed).toBe(true);
    expect(claimed.mailVersion).toBe(1);
    expect(server.database.credits.get(`level_reward:${rewardMailId}`)?.city_id).toBe(city2Id);
    expect(server.database.rewards.get(rewardMailId)?.credited_city_id).toBe(city2Id);
    expect(server.database.cityInboxes.get(city2Id)).toMatchObject({
      credit_seq: 2,
      mail_version: 1,
    });
  });

  it('超过 100 封较新 notice 信时不截断早期未领 pending 信，且 pendingCount 与 unreadNoticeCount 准确', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-mail-flood', '大信箱城');
    const rewardMailId = await triggerLevel2Reward(server, a);
    await server.app.ops.createMail({
      id: 'pending-early-friend',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'pending',
      kind: 'friend_request',
      payload: { fromPlayerId: 'p-friend' },
      created_at: clock.now - 10_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    for (let i = 0; i < 120; i += 1) {
      await server.app.ops.createMail({
        id: `notice-flood-${String(i).padStart(3, '0')}`,
        player_id: a.playerId,
        city_id: a.cityId,
        category: 'notice',
        kind: 'announcement',
        payload: { title: `通知 ${String(i)}` },
        created_at: clock.now + 1_000 + i,
        read_at: null,
        resolved_at: null,
        expires_at: null,
      });
    }

    const list = await listMails(server, a.openid);
    expect(list.items).toHaveLength(100);
    expect(list.pendingCount).toBe(2);
    expect(list.unreadNoticeCount).toBe(120);
    expect(list.items.some((m) => m.id === rewardMailId)).toBe(true);
    expect(list.items.some((m) => m.id === 'pending-early-friend')).toBe(true);
  });
});

describe('city.sync 税率市政厅核验、经验上下限与最低协议版本兼容', () => {
  it('未建市政厅分税记 TAX_SPLIT_LOCKED 并按住宅档统一，建成市政厅后允许分税；兼容最低协议版本不传 taxByClass', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-tax-sync', '税政城');

    // 1. 最低协议版本的请求（不传 taxByClass）正常通过，保留默认 normal 税率
    clock.now += 60_000;
    const oldClientData = await callSyncOk(
      server,
      a,
      { batchId: 'batch-min-version', syncSeq: 0, clientSentAt: clock.now },
      { protocolVersion: MIN_PROTOCOL_VERSION },
    );
    expect(oldClientData.taxByClass).toEqual({
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    });

    // 2. 未建市政厅上报不一致税率 -> 按 residential 档（high）统一，并记录 TAX_SPLIT_LOCKED 审计
    clock.now += 60_000;
    const lockedData = await callSyncOk(
      server,
      a,
      { batchId: 'batch-split-locked', syncSeq: 1, clientSentAt: clock.now },
      {
        taxByClass: {
          residential: 'high',
          commercial: 'low',
          industrial: 'normal',
          agricultural: 'low',
        },
      },
    );
    expect(lockedData.taxByClass).toEqual({
      residential: 'high',
      commercial: 'high',
      industrial: 'high',
      agricultural: 'high',
    });
    const cityDoc = cityDocOf(server, a.cityId);
    expect(cityDoc.tax_by_class).toEqual(lockedData.taxByClass);
    expect(server.database.syncAudits.get(`${a.cityId}_0`)?.last_reasons).toContain(
      'TAX_SPLIT_LOCKED',
    );

    // 3. 建成 2 级在用市政厅（先开工再完工）后上报分税 -> 直接放行生效，不触发 TAX_SPLIT_LOCKED
    const slotDoc = mustGet(server.database.slots.get(a.slotId), 'slotDoc');
    if (slotDoc.terrain_file_id) {
      server.database.terrainFiles.set(slotDoc.terrain_file_id, buildFlatTerrainBytes());
    }
    cityDoc.level = 2;
    const startAt = clock.now + 1_000;
    const finishAt = startAt + BALANCE_CONFIG_V1.time.constructionSec.rewardLevel2To4 * 1_000;
    const cityHall: SyncFacilityObject = {
      id: 500,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 2,
      anchorX: 120,
      anchorY: 120,
      width: 3,
      depth: 3,
      status: 'constructing',
      startedAt: startAt,
      finishAt,
    };
    clock.now = startAt + 1_000;
    await callSyncOk(
      server,
      a,
      { batchId: 'batch-city-hall-start', syncSeq: 2, clientSentAt: clock.now },
      {
        moneyDelta: -BALANCE_CONFIG_V1.money.rewardPriceTiers.small,
        expenseReported: BALANCE_CONFIG_V1.money.rewardPriceTiers.small,
        changes: makeSyncChanges({ objectsUpsert: [cityHall] }),
      },
    );

    clock.now = finishAt + 1_000;
    const splitTax = {
      residential: 'low',
      commercial: 'normal',
      industrial: 'high',
      agricultural: 'low',
    } as const;
    const hallData = await callSyncOk(
      server,
      a,
      { batchId: 'batch-city-hall-finish', syncSeq: 3, clientSentAt: clock.now },
      {
        changes: makeSyncChanges({ objectsUpsert: [{ ...cityHall, status: 'active' }] }),
        taxByClass: splitTax,
      },
    );
    expect(hallData.taxByClass).toEqual(splitTax);
    expect(server.database.cities.get(a.cityId)?.tax_by_class).toEqual(splitTax);

    // 验证 enter 与 session.resume 引导数据带回税率、破产和信箱字段
    const enterData = await callOk(
      server,
      a.openid,
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      enterResultSchema,
    );
    expect(enterData.city).toMatchObject({
      xpTotal: 0,
      taxByClass: splitTax,
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
      mailVersion: 0,
    });
    const resumed = await callOk(
      server,
      a.openid,
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        forceTakeover: true,
      },
      sessionResumeResultSchema,
    );
    expect(resumed.city).toMatchObject({ taxByClass: splitTax, mailVersion: 0 });
  });

  it('经验核验：负资人口项归零，按来源过滤入账经验（level_reward 不算经验、toll 算经验）', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-xp-sync', '经验城');
    const cityDoc = cityDocOf(server, a.cityId);

    // 第 1 步：放一栋 100 人住宅但资金全程为负，核销 level_reward（不应算经验） -> 经验上限必须为 0
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'level_reward',
      sourceId: 'lr-xp-test',
      amount: 10_000_000,
      gameDate: 0,
      nowMs: clock.now,
    });
    cityDoc.money = -20_000_000;
    cityDoc.credits_applied = 1;
    clock.now += 60_000;
    const negData = await callSyncOk(
      server,
      a,
      { batchId: 'batch-xp-neg', syncSeq: 0, clientSentAt: clock.now },
      {
        creditsApplied: 2,
        xpDelta: 500,
        changes: makeSyncChanges({
          buildingsUpsert: [
            {
              id: 10,
              type: 'residential',
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
              doorRoadId: 0,
              category: 'apartment',
              variant: 0,
              styleSeed: 1,
              growthCount: 1,
              density: 'low',
              stars: 1,
              residentsByEdu: [100, 0, 0, 0],
              jobsByStars: [0, 0, 0, 0],
              status: 'active',
              statusSince: clock.now - 60_000,
            },
          ],
        }),
      },
    );
    expect(negData.xpTotal).toBe(0);
    expect(server.database.syncAudits.get(`${a.cityId}_0`)?.last_reasons).toContain(
      'XP_DELTA_CAPPED',
    );

    // 第 2 步：核销一笔 10_000_000 分 toll 入账（允许折算 300 点经验），资金仍为负 -> 仅资金项 300 经验放行
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'toll',
      sourceId: 'toll-xp-test',
      amount: 10_000_000,
      gameDate: 0,
      nowMs: clock.now,
    });
    cityDocOf(server, a.cityId).money = -20_000_000;
    clock.now += 60_000;
    const tollXpData = await callSyncOk(
      server,
      a,
      { batchId: 'batch-xp-toll', syncSeq: 1, clientSentAt: clock.now },
      { creditsApplied: 3, xpDelta: 300 },
    );
    expect(tollXpData).toMatchObject({ xpTotal: 300, xp: 300 });
  });
});

describe('破产保护全状态机', () => {
  const redline = getBankruptcyRedline(1);

  it('破产保护完整流转：进红线 → 停红线不解除 → 严高于红线解除 → 离线到期转 24 分钟缓冲 → 倒计时归零触发 ending + city_end + CITY_ENDED', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-bankrupt', '破产测试城');
    cityDocOf(server, a.cityId).credits_applied = 1;
    let syncSeq = 0;
    const syncAfter = (elapsedMs: number, money?: number) => {
      if (money !== undefined) cityDocOf(server, a.cityId).money = money;
      clock.now += elapsedMs;
      const step = { batchId: `batch-bp-${String(syncSeq)}`, syncSeq, clientSentAt: clock.now };
      syncSeq += 1;
      return step;
    };

    // 1. 资金跌破红线（redline - 1）-> 进入 12 小时破产保护
    const entered = await callSyncOk(server, a, syncAfter(60_000, redline), {
      moneyDelta: -1,
      expenseReported: 1,
    });
    expect(entered).toMatchObject({
      bankruptSince: clock.now,
      bankruptDeadline: clock.now + PROTECTION_MS,
      bankruptOnlineLeftSec: null,
    });

    // 2. 停在红线上（money === redline）-> 不解除破产保护
    const atRedline = await callSyncOk(server, a, syncAfter(60_000, redline));
    expect(atRedline.bankruptSince).toBe(entered.bankruptSince);
    expect(atRedline.bankruptDeadline).toBe(entered.bankruptDeadline);

    // 3. 严格高于红线（redline + 1）-> 解除破产保护
    expect(await callSyncOk(server, a, syncAfter(60_000, redline + 1))).toMatchObject({
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
    });

    // 4. 再次进入破产保护，然后离线 15 小时跨过 12 小时到期时刻 -> 转入 24 分钟在线缓冲，不直接结束
    await callSyncOk(server, a, syncAfter(60_000, redline - 10_000));
    const graceEnter = await callSyncOk(server, a, syncAfter(15 * HOUR_MS));
    expect(graceEnter.bankruptOnlineLeftSec).toBe(BUFFER_SEC);
    expect(cityDocOf(server, a.cityId).status).toBe('active');

    // 5. 每在线 8 分钟扣 480 秒缓冲，扣光时触发 ending + city_end 入队 + CITY_ENDED
    for (const expectedLeft of [960, 480]) {
      const step = await callSyncOk(server, a, syncAfter(480_000));
      expect(step.bankruptOnlineLeftSec).toBe(expectedLeft);
    }
    expectCityEnded(server, a, await callSync(server, a, syncAfter(480_000)));
    expect(server.database.jobs.get(`city_end_${a.cityId}`)?.payload).toMatchObject({
      cityId: a.cityId,
      endReason: 'bankrupt',
    });
  });

  it('在线状态下破产保护 12 小时直接到期且资金仍在红线及以下时触发 ending + city_end + CITY_ENDED', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-bp-online-exp', '在线破产城');
    Object.assign(cityDocOf(server, a.cityId), {
      credits_applied: 1,
      money: redline - 1_000,
      bankrupt_since: clock.now - PROTECTION_MS,
      bankrupt_deadline: clock.now,
      bankrupt_online_left: null,
      last_sync_at: clock.now - 60_000,
    });

    clock.now += 1_000;
    const step = { batchId: 'batch-bp-direct-expire', syncSeq: 0, clientSentAt: clock.now };
    expectCityEnded(server, a, await callSync(server, a, step));
  });

  it('破产盖章后若进程中断，下次 enter 恢复路径会补做 city_end 入队与 beginCityEndTransaction 并返回 city_ended', async () => {
    const { server } = startServer();
    const a = await createTestCity(server, 'openid-bankrupt-rec', '破产恢复城');
    Object.assign(cityDocOf(server, a.cityId), {
      sync_seq: 1,
      last_batch_id: 'batch-bankrupt-crashed',
      last_batch_result: makePendingBankruptResult(),
    });

    const entered = await callOk(
      server,
      a.openid,
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      enterResultSchema,
    );
    expect(entered.state).toBe('city_ended');
    expect(entered.endedCity?.endReason).toBe('bankrupt');
    const doc = cityDocOf(server, a.cityId);
    expect(doc.status).toBe('ending');
    expect(doc.last_batch_result?.postCommitDone).toBe(true);
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(true);
  });

  it('baselineRebuild 在破产保护离线超 12 小时后重进，识别离线间隔、建离线记录并进入 24 分钟在线缓冲', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-bp-rebuild', '基线破产城');
    const saveHash = 'd'.repeat(64);
    Object.assign(cityDocOf(server, a.cityId), {
      credits_applied: 1,
      money: redline - 10_000,
      save_hash: saveHash,
      save_money: redline - 10_000,
      save_credits_applied: 1,
      bankrupt_since: clock.now,
      bankrupt_deadline: clock.now + PROTECTION_MS,
      bankrupt_online_left: null,
      last_sync_at: clock.now,
      sync_seq: 2,
    });

    const leftAt = clock.now;
    clock.now += 15 * HOUR_MS;
    const data = await callSyncOk(
      server,
      a,
      { batchId: 'batch-bp-rebuild-offline', syncSeq: 0, clientSentAt: clock.now },
      {
        baselineRebuild: { saveHash, creditsApplied: 1, fullChanges: makeSyncChanges() },
      },
    );
    expect(data.bankruptOnlineLeftSec).toBe(BUFFER_SEC);
    expect(data.offlineClaim).toMatchObject({
      id: `${a.cityId}_${String(leftAt)}`,
      fromTime: leftAt,
      toTime: clock.now,
    });
    expect(cityDocOf(server, a.cityId).status).toBe('active');
  });

  it('session.resume(forceTakeover: false) 触发破产恢复后立即返回 CITY_ENDED', async () => {
    const { server } = startServer();
    const a = await createTestCity(server, 'openid-resume-bp', '恢复破产城');
    Object.assign(cityDocOf(server, a.cityId), {
      sync_seq: 1,
      last_batch_id: 'batch-bp-pending',
      last_batch_result: makePendingBankruptResult(),
    });

    const resumeRes = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: a.sessionId,
        forceTakeover: false,
      },
      a.openid,
    );
    expectCityEnded(server, a, resumeRes);
  });

  it('安全回归：baselineRebuild 在线区间照常扣减 24 分钟缓冲直至破产，且旧高余额存档不能洗白破产或回退 credits_applied', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-bp-sec-rebuild', '防洗白破产城');
    const staleHash = 'e'.repeat(64);

    // 模拟旧云存档（save_seq=1, save_money=3_500_000, save_credits_applied=1）远落后于已核状态（sync_seq=5, credits_applied=2, 已破产）
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'ad_money',
      sourceId: 'already-spent-credit',
      amount: 1_000_000,
      gameDate: 1,
      nowMs: clock.now,
    });
    Object.assign(cityDocOf(server, a.cityId), {
      sync_seq: 5,
      save_seq: 1,
      save_hash: staleHash,
      save_money: 3_500_000,
      save_credits_applied: 1,
      credits_applied: 2,
      money: redline - 10_000,
      bankrupt_since: clock.now - 15 * HOUR_MS,
      bankrupt_deadline: clock.now - 3 * HOUR_MS,
      bankrupt_online_left: BUFFER_SEC,
      last_sync_at: clock.now,
    });
    const rebuildAfter8Minutes = (syncSeq: number, creditsApplied: number) => {
      clock.now += 480_000;
      return callSync(
        server,
        a,
        { batchId: `batch-sec-rebuild-${String(syncSeq)}`, syncSeq, clientSentAt: clock.now },
        {
          creditsApplied,
          baselineRebuild: {
            saveHash: staleHash,
            creditsApplied: 1,
            fullChanges: makeSyncChanges(),
          },
        },
      );
    };

    // 1. 在线经过 8 分钟（480s，非离线间隔）发送旧高余额 baselineRebuild：
    //    - 资金不得洗白回 3_500_000，仍保持 redline - 10_000 且不解除破产保护；
    //    - credits_applied 保持 2，防止下批重复核销 seq=2；
    //    - bankruptOnlineLeftSec 照常扣减 480s 至 960s（绝不冻结缓冲）
    const data1 = readOkData(await rebuildAfter8Minutes(1, 1));
    expect(data1).toMatchObject({
      bankruptSince: expect.any(Number) as number,
      bankruptOnlineLeftSec: 960,
      adjustDelta: redline - 10_000 - 3_500_000,
    });
    expect(server.database.cities.get(a.cityId)).toMatchObject({
      money: redline - 10_000,
      credits_applied: 2,
    });

    // 2. 继续在线 8 分钟 + 8 分钟通过 baselineRebuild 扣光剩余缓冲 -> 立即破产结束
    expect(readOkData(await rebuildAfter8Minutes(6, 2))).toMatchObject({
      bankruptOnlineLeftSec: 480,
    });
    expectCityEnded(server, a, await rebuildAfter8Minutes(7, 2));
  });

  it('安全回归：破产保护下低余额 baselineRebuild 不得回退 credits_applied 以便两步重复核销旧入账洗白破产', async () => {
    const { clock, server } = startServer();
    const a = await createTestCity(server, 'openid-bp-credits-rollback', '防回退破产城');
    const staleHash = 'f'.repeat(64);

    // seq=2 是一笔已核销并花光的 1_000_000 入账；旧存档 save_money 等于当前负余额但 save_credits_applied=1 < 2
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'ad_money',
      sourceId: 'spent-credit-seq-2',
      amount: 1_000_000,
      gameDate: 1,
      nowMs: clock.now,
    });
    Object.assign(cityDocOf(server, a.cityId), {
      sync_seq: 5,
      save_seq: 1,
      save_hash: staleHash,
      save_money: redline - 10_000,
      save_credits_applied: 1,
      credits_applied: 2,
      money: redline - 10_000,
      bankrupt_since: clock.now - HOUR_MS,
      bankrupt_deadline: clock.now + 11 * HOUR_MS,
      bankrupt_online_left: null,
      last_sync_at: clock.now,
    });
    const expectStillBankrupt = () => {
      const doc = cityDocOf(server, a.cityId);
      expect(doc.credits_applied).toBe(2);
      expect(doc.money).toBe(redline - 10_000);
      expect(doc.bankrupt_since).not.toBeNull();
    };

    // 第 1 步：用 save_money === city.money 的旧存档发起 baselineRebuild（nextMoney === rawMoney），绝不得把 credits_applied 回退到 1
    clock.now += 60_000;
    await callSyncOk(
      server,
      a,
      { batchId: 'batch-rollback-step1', syncSeq: 1, clientSentAt: clock.now },
      {
        creditsApplied: 1,
        baselineRebuild: {
          saveHash: staleHash,
          creditsApplied: 1,
          fullChanges: makeSyncChanges(),
        },
      },
    );
    expectStillBankrupt();

    // 第 2 步：普通 sync 上报 creditsApplied=2，不得重复核销 seq=2 洗白破产
    clock.now += 60_000;
    const data2 = await callSyncOk(
      server,
      a,
      { batchId: 'batch-rollback-step2', syncSeq: 6, clientSentAt: clock.now },
      { creditsApplied: 2 },
    );
    expect(data2.bankruptSince).not.toBeNull();
    expectStillBankrupt();
  });

  it('安全回归：中间分批（partIndex < partCount）不能绕过在线破产到期或 24 分钟缓冲耗尽', async () => {
    const sendFirstPart = (server: MemoryServer, city: TestCity, clientSentAt: number) =>
      callSync(
        server,
        city,
        { batchId: 'batch-part-1', syncSeq: 0, clientSentAt },
        { partIndex: 1, partCount: 2 },
      );

    // 场景 A：在线跨过 12 小时破产到期时刻发送 part 1/2 -> 立即结束城市，不能拖过 10 分钟洗白
    const a = startServer();
    const cityA = await createTestCity(a.server, 'openid-bp-part-deadline', '分批到期城');
    Object.assign(cityDocOf(a.server, cityA.cityId), {
      credits_applied: 1,
      money: redline - 5_000,
      bankrupt_since: a.clock.now - PROTECTION_MS,
      bankrupt_deadline: a.clock.now,
      bankrupt_online_left: null,
      last_sync_at: a.clock.now - 60_000,
    });
    a.clock.now += 1_000;
    expectCityEnded(a.server, cityA, await sendFirstPart(a.server, cityA, a.clock.now));

    // 场景 B：在线 24 分钟缓冲剩余 300s，经过 300s（非离线间隔）发送 part 1/2 -> 立即结束城市
    const b = startServer();
    const cityB = await createTestCity(b.server, 'openid-bp-part-grace', '分批缓冲城');
    Object.assign(cityDocOf(b.server, cityB.cityId), {
      credits_applied: 1,
      money: redline - 5_000,
      bankrupt_since: b.clock.now - 15 * HOUR_MS,
      bankrupt_deadline: b.clock.now - 3 * HOUR_MS,
      bankrupt_online_left: 300,
      last_sync_at: b.clock.now,
    });
    b.clock.now += 300_000;
    expectCityEnded(b.server, cityB, await sendFirstPart(b.server, cityB, b.clock.now));
  });

  it.each([
    {
      // 首包之间都不到 10 分钟，累计超过 600s 后也不得落入离线间隔冻结缓冲
      name: '路径 A——24 分钟缓冲内连续发不同 batchId 的 part 1/2 照常扣减直至破产结束',
      openid: 'openid-bp-part-path-a',
      seed: (now: number) => ({
        bankrupt_since: now - 15 * HOUR_MS,
        bankrupt_deadline: now - 3 * HOUR_MS,
        bankrupt_online_left: BUFFER_SEC,
        last_sync_at: now,
      }),
      steps: [
        { deltaSec: 300, expectedLeft: 1140 },
        { deltaSec: 301, expectedLeft: 839 },
        { deltaSec: 99, expectedLeft: 740 },
        { deltaSec: 500, expectedLeft: 240 },
      ],
      lastDeltaSec: 240,
    },
    {
      // 12h06m 时距 last_sync_at 为 11 分钟，首包 part 1/2 立即转入 24 分钟缓冲
      name: '路径 B——12h 到期后跨离线间隔持续发 part 1/2 立即转入缓冲并扣光破产结束',
      openid: 'openid-bp-part-path-b',
      seed: (now: number) => ({
        bankrupt_since: now,
        bankrupt_deadline: now + PROTECTION_MS,
        bankrupt_online_left: null,
        last_sync_at: now + 11 * HOUR_MS + 55 * 60_000,
      }),
      steps: [
        { deltaSec: 12 * 3_600 + 6 * 60, expectedLeft: BUFFER_SEC },
        { deltaSec: 400, expectedLeft: 1040 },
        { deltaSec: 500, expectedLeft: 540 },
        { deltaSec: 500, expectedLeft: 40 },
      ],
      lastDeltaSec: 40,
    },
  ])('安全回归：破产保护$name', async ({ openid, seed, steps, lastDeltaSec }) => {
    const { clock, server } = startServer();
    const city = await createTestCity(server, openid, '分批路径城');
    Object.assign(cityDocOf(server, city.cityId), {
      credits_applied: 1,
      money: redline - 5_000,
      ...seed(clock.now),
    });
    const sendFirstPart = (syncSeq: number, deltaSec: number) => {
      clock.now += deltaSec * 1_000;
      return callSync(
        server,
        city,
        { batchId: `batch-path-${String(syncSeq)}`, syncSeq, clientSentAt: clock.now },
        { partIndex: 1, partCount: 2 },
      );
    };

    for (const [syncSeq, { deltaSec, expectedLeft }] of steps.entries()) {
      expect(readOkData(await sendFirstPart(syncSeq, deltaSec))).toMatchObject({
        bankruptOnlineLeftSec: expectedLeft,
      });
    }
    expectCityEnded(server, city, await sendFirstPart(steps.length, lastDeltaSec));
  });

  it('正确性回归：破产保护离线 15 小时后合法 2-part 分批恢复仍正常发放离线收益卡片且仅扣 1 秒缓冲', async () => {
    const { clock, server } = startServer();
    const city = await createTestCity(server, 'openid-bp-part-legit', '合法分批城');
    // 离线税封顶 480 小时共 48_000 分，到账以后仍在红线以下，破产保护要接着走
    Object.assign(cityDocOf(server, city.cityId), {
      credits_applied: 1,
      money: redline - 100_000,
      bankrupt_since: clock.now,
      bankrupt_deadline: clock.now + PROTECTION_MS,
      bankrupt_online_left: null,
      last_sync_at: clock.now,
      verified_hours_milli: 20_000,
      verified_tax_by_class: { ...NO_TAX, residential: 2_000 },
    });

    clock.now += 15 * HOUR_MS;
    const part1 = await callSyncOk(
      server,
      city,
      { batchId: 'batch-legit-p1', syncSeq: 0, clientSentAt: clock.now },
      { partIndex: 1, partCount: 2 },
    );
    expect(part1.bankruptOnlineLeftSec).toBe(BUFFER_SEC);
    expect(part1.offlineClaim).toBeUndefined();

    clock.now += 1_000;
    const part2 = await callSyncOk(
      server,
      city,
      { batchId: 'batch-legit-p2', syncSeq: 1, clientSentAt: clock.now },
      { partIndex: 2, partCount: 2 },
    );
    expect(part2.bankruptOnlineLeftSec).toBe(BUFFER_SEC - 1);
    expect(part2.offlineClaim?.taxByClass).toEqual({ ...NO_TAX, residential: 48_000 });
    expect(cityDocOf(server, city.cityId).last_batch_result?.intermediateStampedAt).toBeNull();
  });

  it('正确性回归：未破产城市合法 2-part 同步（part 1/2 扣造价暂低于红线、part 2/2 补税回到红线）不触发破产保护', async () => {
    const { clock, server } = startServer();
    const city = await createTestCity(server, 'openid-bp-healthy-2part', '健康分批城');

    // 先同步一栋在用住宅进入已核状态，使后续 part 2/2 报税有合法税额上限
    clock.now += 60_000;
    await callSyncOk(
      server,
      city,
      { batchId: 'batch-healthy-seed', syncSeq: 0, clientSentAt: clock.now },
      {
        changes: makeSyncChanges({
          zonePatches: [
            { start: 12 * 256 + 12, count: 2, zone: 'residential', densityCap: 'low' },
            { start: 13 * 256 + 12, count: 2, zone: 'residential', densityCap: 'low' },
          ],
          buildingsUpsert: [
            {
              id: 301,
              type: 'residential',
              anchorX: 12,
              anchorY: 12,
              width: 2,
              depth: 2,
              doorRoadId: 0,
              category: 'residential',
              variant: 0,
              styleSeed: 1,
              growthCount: 1,
              density: 'low',
              stars: 1,
              residentsByEdu: [10, 6, 0, 0],
              jobsByStars: [0, 0, 0, 0],
              status: 'active',
              statusSince: clock.now - 60_000,
            },
          ],
        }),
      },
    );
    Object.assign(cityDocOf(server, city.cityId), {
      money: redline,
      bankrupt_since: null,
      bankrupt_deadline: null,
      bankrupt_online_left: null,
    });
    const notBankrupt = {
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
    };
    const docNotBankrupt = {
      bankrupt_since: null,
      bankrupt_deadline: null,
      bankrupt_online_left: null,
    };

    // part 1/2：先扣 1,000 分造价，余额暂低于红线（redline - 1_000），不得误打入破产保护
    clock.now += 120_000;
    const part1 = await callSyncOk(
      server,
      city,
      { batchId: 'batch-healthy-p1', syncSeq: 1, clientSentAt: clock.now },
      { partIndex: 1, partCount: 2, moneyDelta: -1_000, expenseReported: 1_000 },
    );
    expect(part1).toMatchObject(notBankrupt);
    expect(server.database.cities.get(city.cityId)).toMatchObject({
      money: redline - 1_000,
      ...docNotBankrupt,
      last_batch_result: { intermediateStampedAt: clock.now },
    });

    // part 2/2：补报 1,000 分住宅税，余额回到红线（redline），仍不触发破产保护且显式清空 intermediateStampedAt
    clock.now += 1_000;
    const part2 = await callSyncOk(
      server,
      city,
      { batchId: 'batch-healthy-p2', syncSeq: 2, clientSentAt: clock.now },
      {
        partIndex: 2,
        partCount: 2,
        moneyDelta: 1_000,
        taxReportedByClass: { ...NO_TAX, residential: 1_000 },
      },
    );
    expect(part2).toMatchObject({ adjustDelta: 0, ...notBankrupt });
    expect(server.database.cities.get(city.cityId)).toMatchObject({
      money: redline,
      ...docNotBankrupt,
      last_batch_result: { intermediateStampedAt: null },
    });
  });

  it('正确性回归：跨城重复领旧城已领奖励返回旧城 credit.cityId，且已盖章待结束城市拦截 level.up 与 mail.claimReward', async () => {
    const { clock, server } = startServer();
    const c1 = await createTestCity(server, 'openid-cross-city-claim', '旧城甲');
    const c1Doc = cityDocOf(server, c1.cityId);
    c1Doc.xp_total = 1_000_000;

    // 1. 旧城升 2 级并领取奖励 -> credit 归属旧城 c1.cityId
    await callLevelUpOk(server, c1);
    const mailId = `level_reward_${c1.playerId}_2`;
    expect(readOkData(await claimReward(server, c1.openid, mailId))).toMatchObject({
      credit: { cityId: c1.cityId },
    });

    // 2. 结束旧城、新建二城，并模拟 reward.claimed_at 未落盘（部分写中断）后在二城重领：
    //    credit 仍归属旧城 c1.cityId 且 reward.credited_city_id 回填旧城 c1.cityId，绝不指向二城
    c1Doc.status = 'history';
    mustGet(server.database.players.get(c1.playerId), 'playerDoc').city_id = null;
    const c2 = await createTestCity(server, 'openid-cross-city-claim', '新城乙');
    const rewardDoc = mustGet(server.database.rewards.get(mailId), 'rewardDoc');
    rewardDoc.claimed_at = null;
    rewardDoc.credited_city_id = null;
    expect(readOkData(await claimReward(server, c2.openid, mailId))).toMatchObject({
      alreadyClaimed: true,
      credit: { cityId: c1.cityId },
    });
    expect(server.database.rewards.get(mailId)?.credited_city_id).toBe(c1.cityId);

    // 3. 二城升 2 级条件满足且有一封未领 3 级奖励，但在盖章破产 postCommitDone=false 窗口内（status 仍为 active）：
    //    level.up 与 mail.claimReward 均须返回 CITY_ENDED 且零副作用
    const unclaimedMailId = `level_reward_${c2.playerId}_3`;
    server.database.rewards.set(unclaimedMailId, {
      id: unclaimedMailId,
      mail_id: unclaimedMailId,
      player_id: c2.playerId,
      city_id: c2.cityId,
      credited_city_id: null,
      level: 3,
      money: 2_500_000,
      claimed_at: null,
      doubled: false,
      created_at: clock.now,
    });
    server.database.mails.set(unclaimedMailId, {
      id: unclaimedMailId,
      player_id: c2.playerId,
      city_id: c2.cityId,
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 3, money: 2_500_000 },
      created_at: clock.now,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    Object.assign(cityDocOf(server, c2.cityId), {
      xp_total: 1_000_000,
      last_batch_result: makePendingBankruptResult(),
    });

    expect(await callLevelUp(server, c2, c2.openid)).toMatchObject({
      ok: false,
      code: 'CITY_ENDED',
    });
    expect(server.database.cities.get(c2.cityId)?.level).toBe(1);
    expect(await claimReward(server, c2.openid, unclaimedMailId)).toMatchObject({
      ok: false,
      code: 'CITY_ENDED',
    });
    expect(server.database.rewards.get(unclaimedMailId)?.claimed_at).toBeNull();
    expect(server.database.credits.has(`level_reward:${unclaimedMailId}`)).toBe(false);
  });
});
