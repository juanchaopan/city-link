import {
  cityCreateResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  levelUpResultSchema,
  mailClaimRewardResultSchema,
  mailListResultSchema,
  mailMarkReadResultSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  sessionResumeResultSchema,
  slotPreviewResultSchema,
  type CitySyncRequest,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  capDisplayXp,
  CONFIG_VERSION,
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
import { createMemoryContentModerator } from '../../../adapters/memory/content-moderator';
import { memoryHashOpenid } from '../../../adapters/memory/hash-openid';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import { createMemoryIdentityRepository } from '../../../adapters/memory/identity-repository';
import {
  createMemoryJobQueueRepository,
  createMemoryMailRepository,
  createMemoryOpsSwitchRepository,
} from '../../../adapters/memory/ops-repository';
import { createMemoryTerrainStorage } from '../../../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createGameApp } from '../../../app';
import { createMemoryServer, type MemoryServer } from '../../../memory';

const DAY_MS = 86_400_000;

function emptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncReq(
  base: {
    cityId: string;
    sessionId: string;
    batchId: string;
    syncSeq: number;
    clientSentAt: number;
    protocolVersion?: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: base.protocolVersion ?? PROTOCOL_VERSION,
    cityId: base.cityId,
    batchId: base.batchId,
    partIndex: 1,
    partCount: 1,
    sessionId: base.sessionId,
    syncSeq: base.syncSeq,
    configVersion: CONFIG_VERSION,
    clientSentAt: base.clientSentAt,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: emptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

async function createPlayerCity(
  server: MemoryServer,
  openid: string,
  cityName: string,
): Promise<{ playerId: string; cityId: string; slotId: string; sessionId: string }> {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(enterRes.ok).toBe(true);
  if (!enterRes.ok) throw new Error('enter failed');
  const playerId = enterResultSchema.parse(enterRes.data).playerId;

  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const previewRes = await server.call(
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(previewRes.ok).toBe(true);
  if (!previewRes.ok) throw new Error('preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;

  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: cityName },
    openid,
  );
  expect(createRes.ok).toBe(true);
  if (!createRes.ok) throw new Error('city.create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  return { playerId, cityId: created.city.cityId, slotId, sessionId: created.sessionId };
}

function buildFlatTerrainBytes(): Uint8Array {
  const stride = MAP_SIZE + 1;
  const heights = new Uint8Array(stride * stride);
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
    heights,
    surface,
    navigableBits: new Uint8Array((MAP_SIZE * MAP_SIZE) / 8),
    edgeBuildableBits: new Uint8Array((MAP_SIZE * 4) / 8),
  });
}

function mustGet<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

describe('level.up 联网升级、一次性奖励与并发控制', () => {
  it('正常升级发奖发信并推进 mailVersion，经验不足、满级 10、旧会话与非本人均正确拒绝', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-lvl-a', '升级城');
    await createPlayerCity(server, 'openid-lvl-b', '他人城');

    // 1. 经验不够 -> BAD_REQUEST
    const lowXpRes = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: a.sessionId,
      },
      'openid-lvl-a',
    );
    expect(lowXpRes).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 2. 非本人 -> NOT_FOUND
    const wrongOwner = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: a.sessionId,
      },
      'openid-lvl-b',
    );
    expect(wrongOwner).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 3. 旧会话 -> SESSION_EXPIRED
    const staleSess = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: 'stale-session-id',
      },
      'openid-lvl-a',
    );
    expect(staleSess).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });

    // 4. 补足 2 级经验（带溢出超出 3 级门槛验证展示 xp 封顶）-> 升级成功、发奖发信、mailVersion + 1
    const lvl2Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    const lvl3Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[2];
    const lvl4Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[3];
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityA');
    cityDoc.xp_total = lvl4Threshold + 500;
    cityDoc.xp = lvl3Threshold;

    const upRes = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: a.sessionId,
      },
      'openid-lvl-a',
    );
    expect(upRes.ok).toBe(true);
    if (!upRes.ok) return;
    const up = levelUpResultSchema.parse(upRes.data);
    const expectedMailId = `level_reward_${a.playerId}_2`;
    expect(up).toEqual({
      serverTime: nowMs,
      level: 2,
      xp: capDisplayXp(lvl4Threshold + 500, 2),
      xpTotal: lvl4Threshold + 500,
      rewardGranted: true,
      rewardMoney: BALANCE_CONFIG_V1.money.levelUpRewards[1],
      rewardMailId: expectedMailId,
      mailVersion: 1,
    });
    expect(lvl2Threshold).toBeGreaterThan(0);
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
    cityDoc.xp_total = BALANCE_CONFIG_V1.experience.levelThresholds[9] + 999_999;
    const maxLvlRes = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: a.sessionId,
      },
      'openid-lvl-a',
    );
    expect(maxLvlRes).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('两次并发 level.up 请求经条件更新仅升一次、不重复发奖，开第二座城升同一级不发奖不写信不加 mailVersion', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-lvl-race', '首城');

    const city1 = mustGet(server.database.cities.get(a.cityId), 'city1');
    city1.xp_total = BALANCE_CONFIG_V1.experience.levelThresholds[2] + 100;

    // 包装 repository 模拟两次并发都先读到 level=1，再竞争 upgradeCityLevelConditional
    const baseCityRepo = createMemoryCityRepository(server.database);
    let readBarrierCount = 0;
    let releaseReads: (() => void) | null = null;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const racedCityRepo = {
      ...baseCityRepo,
      async findCityById(cityId: string) {
        const doc = await baseCityRepo.findCityById(cityId);
        if (doc?.level === 1 && readBarrierCount < 2) {
          readBarrierCount += 1;
          if (readBarrierCount === 2) {
            releaseReads?.();
          }
          await bothRead;
        }
        return doc;
      },
    };
    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('race'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(server.database),
      terrainStorage: createMemoryTerrainStorage(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      worldRepository: createMemoryWorldRepository(server.database),
      cityRepository: racedCityRepo,
      tradeRepository: createMemoryTradeRepository(server.database),
      jobRepository: createMemoryJobQueueRepository(server.database),
      switchRepository: createMemoryOpsSwitchRepository(server.database),
      mailRepository: createMemoryMailRepository(server.database),
    });

    const [r1, r2] = await Promise.all([
      app.handle(
        {
          action: 'level.up',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          sessionId: a.sessionId,
        },
        { openid: 'openid-lvl-race', requestId: 'req-1' },
      ),
      app.handle(
        {
          action: 'level.up',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          sessionId: a.sessionId,
        },
        { openid: 'openid-lvl-race', requestId: 'req-2' },
      ),
    ]);

    const okList = [r1, r2].filter((r) => r.ok);
    const failList = [r1, r2].filter((r) => !r.ok);
    expect(okList).toHaveLength(1);
    expect(failList).toHaveLength(1);
    expect(failList[0]).toMatchObject({ ok: false, code: 'SYNC_CONFLICT' });
    expect(server.database.cities.get(a.cityId)?.level).toBe(2);
    expect(server.database.rewards.size).toBe(1);
    expect(server.database.mails.size).toBe(1);
    expect(server.database.cityInboxes.get(a.cityId)?.mail_version).toBe(1);

    // 结束首城并开第二座城，升到 2 级 -> rewardGranted=false，不写新 reward/mail，不加 mailVersion
    nowMs += 60_000;
    const pDoc = mustGet(server.database.players.get(a.playerId), 'player');
    const sDoc = mustGet(server.database.slots.get(a.slotId), 'slot');
    pDoc.city_id = null;
    sDoc.free = true;
    sDoc.city_id = null;
    city1.status = 'history';
    city1.ended_at = nowMs;
    city1.end_seen_at = nowMs;

    const preview2 = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-lvl-race',
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;
    const slot2 = slotPreviewResultSchema.parse(preview2.data).current.slotId;
    const create2 = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: slot2, name: '次城' },
      'openid-lvl-race',
    );
    expect(create2.ok).toBe(true);
    if (!create2.ok) return;
    const city2Created = cityCreateResultSchema.parse(create2.data);
    const city2Doc = mustGet(server.database.cities.get(city2Created.city.cityId), 'city2');
    city2Doc.xp_total = BALANCE_CONFIG_V1.experience.levelThresholds[1] + 50;

    const up2Res = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: city2Doc.id,
        sessionId: city2Created.sessionId,
      },
      'openid-lvl-race',
    );
    expect(up2Res.ok).toBe(true);
    if (!up2Res.ok) return;
    const up2 = levelUpResultSchema.parse(up2Res.data);
    expect(up2).toMatchObject({
      level: 2,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: 0,
    });
    expect(server.database.cities.get(city2Doc.id)?.level).toBe(2);
    expect(server.database.cities.get(city2Doc.id)?.sync_seq).toBe(1);
    expect(server.database.rewards.size).toBe(1);
    expect(server.database.mails.size).toBe(1);
    expect(server.database.cityInboxes.get(city2Doc.id)?.mail_version).toBe(0);
  });

  it('level.up 递增 sync_seq 与在途 city.sync 互斥：并发 sync 盖章冲突后按新等级重算 xp 与红线', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-lvl-sync-race', '并发城');
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    const playerDoc = mustGet(server.database.players.get(a.playerId), 'playerDoc');
    const lvl3Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[2];
    const lvl2Redline = getBankruptcyRedline(2);
    const lvl1Redline = getBankruptcyRedline(1);
    // 资金介于 2 级红线与 1 级红线之间：按 1 级看跌破红线，按 2 级看未跌破红线
    expect(lvl2Redline).toBeLessThan(lvl1Redline);
    cityDoc.credits_applied = 1;
    cityDoc.money = lvl1Redline - 10_000;
    cityDoc.xp_total = lvl3Threshold + 500;
    cityDoc.xp = BALANCE_CONFIG_V1.experience.levelThresholds[2];

    const baseCityRepo = createMemoryCityRepository(server.database);
    let levelUpFired = false;
    const racingCityRepo = {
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
            nowMs,
          });
          expect(upRes.status).toBe('upgraded');
        }
        return baseCityRepo.stampCitySync(input);
      },
    };
    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('lvlrace'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(server.database),
      terrainStorage: createMemoryTerrainStorage(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      worldRepository: createMemoryWorldRepository(server.database),
      cityRepository: racingCityRepo,
      tradeRepository: createMemoryTradeRepository(server.database),
      jobRepository: createMemoryJobQueueRepository(server.database),
      switchRepository: createMemoryOpsSwitchRepository(server.database),
      mailRepository: createMemoryMailRepository(server.database),
      conflictRetryDelayMs: 1,
    });

    nowMs += 60_000;
    const syncRes = await app.city.syncCity({
      player: playerDoc,
      request: makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-race-level-up',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
    });

    // 重试后按最新 level=2 盖章（sync_seq=2），xp 按 2 级封顶，且按 2 级红线判定不误入破产保护
    expect(syncRes.level).toBe(2);
    expect(syncRes.syncSeq).toBe(2);
    expect(syncRes.xp).toBe(capDisplayXp(lvl3Threshold + 500, 2));
    expect(syncRes.bankruptSince).toBeNull();
    expect(server.database.cities.get(a.cityId)).toMatchObject({
      level: 2,
      sync_seq: 2,
      bankrupt_since: null,
    });
  });
});

async function triggerLevel2Reward(
  server: MemoryServer,
  openid: string,
  cityId: string,
  sessionId: string,
): Promise<string> {
  const cityDoc = mustGet(server.database.cities.get(cityId), 'city');
  cityDoc.xp_total = BALANCE_CONFIG_V1.experience.levelThresholds[1] + 10;
  const upRes = await server.call(
    { action: 'level.up', protocolVersion: PROTOCOL_VERSION, cityId, sessionId },
    openid,
  );
  expect(upRes.ok).toBe(true);
  if (!upRes.ok) throw new Error('level.up failed');
  const rewardMailId = levelUpResultSchema.parse(upRes.data).rewardMailId;
  expect(rewardMailId).not.toBeNull();
  return mustGet(rewardMailId ?? undefined, 'rewardMailId');
}

describe('站内信 mail.list / mail.markRead / mail.claimReward', () => {
  it('覆盖计数、30 天过期规则、待处理/未领奖永不过期与无城玩家读信', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-mail-a', '信箱城');
    await createPlayerCity(server, 'openid-mail-b', '邻家城');
    const rewardMailId = await triggerLevel2Reward(server, 'openid-mail-a', a.cityId, a.sessionId);

    await server.app.ops.createMail({
      id: 'notice-fresh',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'notice',
      kind: 'announcement',
      payload: { title: '系统公告', body: '欢迎体验' },
      created_at: nowMs + 10,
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
      created_at: nowMs - 40 * DAY_MS,
      read_at: nowMs - 35 * DAY_MS,
      resolved_at: null,
      expires_at: nowMs - 5 * DAY_MS,
    });
    server.database.mails.set('legacy-border-mail', {
      id: 'legacy-border-mail',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'action_required',
      kind: 'border_port_deadline',
      payload: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway', side: 'a', cell: 50, deadline: nowMs },
      created_at: nowMs + 5,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    const list1Res = await server.call(
      { action: 'mail.list', protocolVersion: PROTOCOL_VERSION },
      'openid-mail-a',
    );
    expect(list1Res.ok).toBe(true);
    const list1 = mailListResultSchema.parse(list1Res.ok ? list1Res.data : null);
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
    const markOtherRes = await server.call(
      {
        action: 'mail.markRead',
        protocolVersion: PROTOCOL_VERSION,
        mailIds: ['notice-fresh', rewardMailId],
      },
      'openid-mail-b',
    );
    expect(markOtherRes).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const markMissingRes = await server.call(
      {
        action: 'mail.markRead',
        protocolVersion: PROTOCOL_VERSION,
        mailIds: ['notice-fresh', 'non-existent-mail'],
      },
      'openid-mail-a',
    );
    expect(markMissingRes).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(server.database.mails.get('notice-fresh')?.read_at).toBeNull();

    // 本人标记已读：notice 加 30 天过期，pending 不设过期
    const markRes = await server.call(
      {
        action: 'mail.markRead',
        protocolVersion: PROTOCOL_VERSION,
        mailIds: ['notice-fresh', rewardMailId],
      },
      'openid-mail-a',
    );
    expect(markRes.ok).toBe(true);
    const marked = mailMarkReadResultSchema.parse(markRes.ok ? markRes.data : null);
    expect(marked.updatedIds.sort()).toEqual(['notice-fresh', rewardMailId].sort());
    expect(server.database.mails.get('notice-fresh')?.expires_at).toBe(nowMs + 30 * DAY_MS);
    expect(server.database.mails.get(rewardMailId)?.expires_at).toBeNull();

    // 推进 45 天：已读 notice 过期消失，未领取 level_reward 与未解决 pending 永不过期
    nowMs += 45 * DAY_MS;
    const after45Res = await server.call(
      { action: 'mail.list', protocolVersion: PROTOCOL_VERSION },
      'openid-mail-a',
    );
    expect(after45Res.ok).toBe(true);
    const after45 = mailListResultSchema.parse(after45Res.ok ? after45Res.data : null);
    expect(after45.items.map((m) => m.id)).toEqual(['legacy-border-mail', rewardMailId]);
    expect(after45.unreadNoticeCount).toBe(0);
    expect(after45.pendingCount).toBe(2);

    // 无在用城市的玩家也可正常调用 mail.list（mailVersion=0）
    const noCityEnter = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-no-city',
    );
    expect(noCityEnter.ok).toBe(true);
    const noCityPlayerId = enterResultSchema.parse(
      noCityEnter.ok ? noCityEnter.data : null,
    ).playerId;
    await server.app.ops.createMail({
      id: 'notice-no-city',
      player_id: noCityPlayerId,
      city_id: null,
      category: 'notice',
      kind: 'announcement',
      payload: { title: '全服维护通知' },
      created_at: nowMs,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    const noCityList = await server.call(
      { action: 'mail.list', protocolVersion: PROTOCOL_VERSION, category: 'notice', limit: 10 },
      'openid-no-city',
    );
    expect(noCityList.ok).toBe(true);
    const parsedNoCity = mailListResultSchema.parse(noCityList.ok ? noCityList.data : null);
    expect(parsedNoCity.mailVersion).toBe(0);
    expect(parsedNoCity.items).toHaveLength(1);
    expect(parsedNoCity.unreadNoticeCount).toBe(1);
  });

  it('mail.claimReward 防重幂等入账、更新 credit_seq/mailVersion 并拒绝越权领他人奖励', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-claim-a', '领奖城');
    await createPlayerCity(server, 'openid-claim-b', '旁观城');
    const rewardMailId = await triggerLevel2Reward(server, 'openid-claim-a', a.cityId, a.sessionId);

    // 越权领他人奖励 -> NOT_FOUND
    const stealRes = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: rewardMailId },
      'openid-claim-b',
    );
    expect(stealRes).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 首次领奖
    const inboxBefore = mustGet(server.database.cityInboxes.get(a.cityId), 'inbox');
    const prevMailVer = inboxBefore.mail_version;
    const claim1Res = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: rewardMailId },
      'openid-claim-a',
    );
    expect(claim1Res.ok).toBe(true);
    const claim1 = mailClaimRewardResultSchema.parse(claim1Res.ok ? claim1Res.data : null);
    expect(claim1.alreadyClaimed).toBe(false);
    expect(claim1.credit).toMatchObject({
      id: `level_reward:${rewardMailId}`,
      seq: 2,
      source: 'level_reward',
      sourceId: rewardMailId,
      amount: BALANCE_CONFIG_V1.money.levelUpRewards[1],
    });
    expect(claim1.mail.rewardClaimed).toBe(true);
    expect(claim1.mail.resolvedAt).toBe(nowMs);
    expect(claim1.mail.expiresAt).toBe(nowMs + 30 * DAY_MS);
    expect(claim1.mailVersion).toBe(prevMailVer + 1);
    expect(inboxBefore.credit_seq).toBe(2);

    // 重复领奖幂等：不重复推进 credit_seq / next_seq / mailVersion
    const claim2Res = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: rewardMailId },
      'openid-claim-a',
    );
    expect(claim2Res.ok).toBe(true);
    const claim2 = mailClaimRewardResultSchema.parse(claim2Res.ok ? claim2Res.data : null);
    expect(claim2.alreadyClaimed).toBe(true);
    expect(claim2.credit).toEqual(claim1.credit);
    expect(claim2.mailVersion).toBe(claim1.mailVersion);
    expect(server.database.creditCounters.get(a.cityId)?.next_seq).toBe(3);
  });

  it('跨城领取旧城未领升级奖励：无活跃城返回 CITY_ENDED，新开二城后入账到当前活跃二城', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-claim-cross', '旧城');
    const rewardMailId = await triggerLevel2Reward(
      server,
      'openid-claim-cross',
      a.cityId,
      a.sessionId,
    );

    // 结束旧城，玩家当前无活跃城 -> 领取必须报 CITY_ENDED 且不写 credit / 不改 reward 与 mail
    nowMs += 60_000;
    const city1 = mustGet(server.database.cities.get(a.cityId), 'city1');
    const player = mustGet(server.database.players.get(a.playerId), 'player');
    const slot1 = mustGet(server.database.slots.get(a.slotId), 'slot1');
    city1.status = 'history';
    city1.ended_at = nowMs;
    city1.end_seen_at = nowMs;
    player.city_id = null;
    slot1.free = true;
    slot1.city_id = null;

    const noCityClaim = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: rewardMailId },
      'openid-claim-cross',
    );
    expect(noCityClaim).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.rewards.get(rewardMailId)?.claimed_at).toBeNull();
    expect(server.database.mails.get(rewardMailId)?.resolved_at).toBeNull();
    expect(server.database.credits.has(`level_reward:${rewardMailId}`)).toBe(false);

    // 新开第二座活跃城 -> 领取旧城遗留奖励应入账到二城，并递增二城 credit_seq 与 mail_version
    const preview2 = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-claim-cross',
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;
    const slot2 = slotPreviewResultSchema.parse(preview2.data).current.slotId;
    const create2 = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: slot2, name: '新城' },
      'openid-claim-cross',
    );
    expect(create2.ok).toBe(true);
    if (!create2.ok) return;
    const city2Id = cityCreateResultSchema.parse(create2.data).city.cityId;

    const claimRes = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: rewardMailId },
      'openid-claim-cross',
    );
    expect(claimRes.ok).toBe(true);
    if (!claimRes.ok) return;
    const claimed = mailClaimRewardResultSchema.parse(claimRes.data);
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
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-mail-flood', '大信箱城');
    const rewardMailId = await triggerLevel2Reward(
      server,
      'openid-mail-flood',
      a.cityId,
      a.sessionId,
    );
    await server.app.ops.createMail({
      id: 'pending-early-friend',
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'pending',
      kind: 'friend_request',
      payload: { fromPlayerId: 'p-friend' },
      created_at: nowMs - 10_000,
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
        created_at: nowMs + 1_000 + i,
        read_at: null,
        resolved_at: null,
        expires_at: null,
      });
    }

    const res = await server.call(
      { action: 'mail.list', protocolVersion: PROTOCOL_VERSION },
      'openid-mail-flood',
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const list = mailListResultSchema.parse(res.data);
    expect(list.items).toHaveLength(100);
    expect(list.pendingCount).toBe(2);
    expect(list.unreadNoticeCount).toBe(120);
    expect(list.items.some((m) => m.id === rewardMailId)).toBe(true);
    expect(list.items.some((m) => m.id === 'pending-early-friend')).toBe(true);
  });
});

describe('city.sync 税率市政厅核验、经验上下限、破产保护全状态机与 v8 兼容', () => {
  it('未建市政厅分税记 TAX_SPLIT_LOCKED 并按住宅档统一，建成市政厅后允许分税；兼容 v8 不传 taxByClass', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-tax-sync', '税政城');

    // 1. 协议 v8 请求（不传 taxByClass）正常通过，保留默认 normal 税率
    nowMs += 60_000;
    const v8Res = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-v8',
        syncSeq: 0,
        clientSentAt: nowMs,
        protocolVersion: MIN_PROTOCOL_VERSION,
      }),
      'openid-tax-sync',
    );
    expect(v8Res.ok).toBe(true);
    if (!v8Res.ok) return;
    const v8Data = citySyncResultSchema.parse(v8Res.data);
    expect(v8Data.taxByClass).toEqual({
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    });

    // 2. 未建市政厅上报不一致税率 -> 按 residential 档（high）统一，并记录 TAX_SPLIT_LOCKED 审计
    nowMs += 60_000;
    const lockedRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-split-locked',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          taxByClass: {
            residential: 'high',
            commercial: 'low',
            industrial: 'normal',
            agricultural: 'low',
          },
        },
      ),
      'openid-tax-sync',
    );
    expect(lockedRes.ok).toBe(true);
    if (!lockedRes.ok) return;
    const lockedData = citySyncResultSchema.parse(lockedRes.data);
    expect(lockedData.taxByClass).toEqual({
      residential: 'high',
      commercial: 'high',
      industrial: 'high',
      agricultural: 'high',
    });
    expect(server.database.cities.get(a.cityId)?.tax_by_class).toEqual(lockedData.taxByClass);
    const audit0 = server.database.syncAudits.get(`${a.cityId}_0`);
    expect(audit0?.last_reasons).toContain('TAX_SPLIT_LOCKED');

    // 3. 建成 2 级在用市政厅（先开工再完工）后上报分税 -> 直接放行生效，不触发 TAX_SPLIT_LOCKED
    const slotDoc = mustGet(server.database.slots.get(a.slotId), 'slotDoc');
    if (slotDoc.terrain_file_id) {
      server.database.terrainFiles.set(slotDoc.terrain_file_id, buildFlatTerrainBytes());
    }
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    cityDoc.level = 2;
    const hallBuildMs = BALANCE_CONFIG_V1.time.constructionSec.rewardLevel2To4 * 1_000;
    const startAt = nowMs + 1_000;
    const finishAt = startAt + hallBuildMs;
    nowMs = startAt + 1_000;
    const startHallRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-city-hall-start',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -BALANCE_CONFIG_V1.money.rewardPriceTiers.small,
          expenseReported: BALANCE_CONFIG_V1.money.rewardPriceTiers.small,
          changes: emptyChanges({
            objectsUpsert: [
              {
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
              },
            ],
          }),
        },
      ),
      'openid-tax-sync',
    );
    expect(startHallRes.ok).toBe(true);

    nowMs = finishAt + 1_000;
    const buildHallRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-city-hall-finish',
          syncSeq: 3,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            objectsUpsert: [
              {
                id: 500,
                kind: 'reward_building',
                subtype: 'city_hall',
                level: 2,
                anchorX: 120,
                anchorY: 120,
                width: 3,
                depth: 3,
                status: 'active',
                startedAt: startAt,
                finishAt,
              },
            ],
          }),
          taxByClass: {
            residential: 'low',
            commercial: 'normal',
            industrial: 'high',
            agricultural: 'low',
          },
        },
      ),
      'openid-tax-sync',
    );
    expect(buildHallRes.ok).toBe(true);
    if (!buildHallRes.ok) return;
    const hallData = citySyncResultSchema.parse(buildHallRes.data);
    expect(hallData.taxByClass).toEqual({
      residential: 'low',
      commercial: 'normal',
      industrial: 'high',
      agricultural: 'low',
    });
    expect(server.database.cities.get(a.cityId)?.tax_by_class).toEqual(hallData.taxByClass);

    // 验证 enter 与 session.resume 引导数据带回全部 v9 字段
    const enterCheck = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-tax-sync',
    );
    expect(enterCheck.ok).toBe(true);
    if (!enterCheck.ok) return;
    const enterData = enterResultSchema.parse(enterCheck.data);
    expect(enterData.city).toMatchObject({
      xpTotal: 0,
      taxByClass: hallData.taxByClass,
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
      mailVersion: 0,
    });

    const resumeCheck = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        forceTakeover: true,
      },
      'openid-tax-sync',
    );
    expect(resumeCheck.ok).toBe(true);
    if (!resumeCheck.ok) return;
    expect(sessionResumeResultSchema.parse(resumeCheck.data).city).toMatchObject({
      taxByClass: hallData.taxByClass,
      mailVersion: 0,
    });
  });

  it('经验核验：负资人口项归零，按来源过滤入账经验（level_reward 不算经验、toll 算经验）', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-xp-sync', '经验城');
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');

    // 第 1 步：放一栋 100 人住宅但资金全程为负，核销 level_reward（不应算经验） -> 经验上限必须为 0
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'level_reward',
      sourceId: 'lr-xp-test',
      amount: 10_000_000,
      gameDate: 0,
      nowMs,
    });
    cityDoc.money = -20_000_000;
    cityDoc.credits_applied = 1;
    nowMs += 60_000;

    const negRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-xp-neg',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 2,
          xpDelta: 500,
          changes: emptyChanges({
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
                statusSince: nowMs - 60_000,
              },
            ],
          }),
        },
      ),
      'openid-xp-sync',
    );
    expect(negRes.ok).toBe(true);
    if (!negRes.ok) return;
    const negData = citySyncResultSchema.parse(negRes.data);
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
      nowMs,
    });
    cityDoc.money = -20_000_000;
    nowMs += 60_000;

    const tollXpRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-xp-toll',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 3,
          xpDelta: 300,
        },
      ),
      'openid-xp-sync',
    );
    expect(tollXpRes.ok).toBe(true);
    if (!tollXpRes.ok) return;
    const tollXpData = citySyncResultSchema.parse(tollXpRes.data);
    expect(tollXpData.xpTotal).toBe(300);
    expect(tollXpData.xp).toBe(300);
  });

  it('破产保护完整流转：进红线 → 停红线不解除 → 严高于红线解除 → 离线到期转 24 分钟缓冲 → 倒计时归零触发 ending + city_end + CITY_ENDED', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-bankrupt', '破产测试城');
    const redline = getBankruptcyRedline(1);
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');

    // 先核销开局资金 3_500_000 后手动压低到刚好在红线上（-432_000），再扣 1 分跌破红线
    cityDoc.credits_applied = 1;
    cityDoc.money = redline;
    nowMs += 60_000;

    // 1. 资金跌破红线（redline - 1）-> 进入 12 小时破产保护
    const enterProtRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-bp-enter',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        { moneyDelta: -1, expenseReported: 1 },
      ),
      'openid-bankrupt',
    );
    expect(enterProtRes.ok).toBe(true);
    if (!enterProtRes.ok) return;
    const enterProt = citySyncResultSchema.parse(enterProtRes.data);
    expect(enterProt.bankruptSince).toBe(nowMs);
    expect(enterProt.bankruptDeadline).toBe(
      nowMs + BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000,
    );
    expect(enterProt.bankruptOnlineLeftSec).toBeNull();

    // 2. 停在红线上（money === redline）-> 不解除破产保护！
    cityDoc.money = redline;
    nowMs += 60_000;
    const atRedlineRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-at-line',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(atRedlineRes.ok).toBe(true);
    if (!atRedlineRes.ok) return;
    const atRedline = citySyncResultSchema.parse(atRedlineRes.data);
    expect(atRedline.bankruptSince).toBe(enterProt.bankruptSince);
    expect(atRedline.bankruptDeadline).toBe(enterProt.bankruptDeadline);

    // 3. 严格高于红线（redline + 1）-> 解除破产保护
    cityDoc.money = redline + 1;
    nowMs += 60_000;
    const recoveredRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-recover',
        syncSeq: 2,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(recoveredRes.ok).toBe(true);
    if (!recoveredRes.ok) return;
    const recovered = citySyncResultSchema.parse(recoveredRes.data);
    expect(recovered.bankruptSince).toBeNull();
    expect(recovered.bankruptDeadline).toBeNull();
    expect(recovered.bankruptOnlineLeftSec).toBeNull();

    // 4. 再次进入破产保护，然后离线 15 小时跨过 12 小时到期时刻 -> 转入 1,440 秒（24 分钟）在线缓冲，不直接结束
    cityDoc.money = redline - 10_000;
    nowMs += 60_000;
    const reEnterRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-reenter',
        syncSeq: 3,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(reEnterRes.ok).toBe(true);

    nowMs += 15 * 3_600_000;
    const graceEnterRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-offline-grace',
        syncSeq: 4,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(graceEnterRes.ok).toBe(true);
    if (!graceEnterRes.ok) return;
    const graceEnter = citySyncResultSchema.parse(graceEnterRes.data);
    expect(graceEnter.bankruptOnlineLeftSec).toBe(
      BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec,
    );
    expect(server.database.cities.get(a.cityId)?.status).toBe('active');

    // 5. 在线经过 8 分钟（480 秒）同步 -> 缓冲扣减至 960 秒
    nowMs += 480_000;
    const graceStep1 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-grace-1',
        syncSeq: 5,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(graceStep1.ok).toBe(true);
    if (!graceStep1.ok) return;
    expect(citySyncResultSchema.parse(graceStep1.data).bankruptOnlineLeftSec).toBe(960);

    // 6. 再在线经过 8 分钟 + 8 分钟（共 960 秒）-> 缓冲归零触发 ending + city_end 入队 + CITY_ENDED
    nowMs += 480_000;
    const graceStep2 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-grace-2',
        syncSeq: 6,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(graceStep2.ok).toBe(true);
    if (!graceStep2.ok) return;
    expect(citySyncResultSchema.parse(graceStep2.data).bankruptOnlineLeftSec).toBe(480);

    nowMs += 480_000;
    const expireRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-expire',
        syncSeq: 7,
        clientSentAt: nowMs,
      }),
      'openid-bankrupt',
    );
    expect(expireRes).toMatchObject({ ok: false, code: 'CITY_ENDED' });

    const endedCity = mustGet(server.database.cities.get(a.cityId), 'endedCity');
    expect(endedCity.status).toBe('ending');
    expect(endedCity.end_reason).toBe('bankrupt');
    const endJob = server.database.jobs.get(`city_end_${a.cityId}`);
    expect(endJob).toBeDefined();
    expect(endJob?.payload).toMatchObject({ cityId: a.cityId, endReason: 'bankrupt' });
  });

  it('在线状态下破产保护 12 小时直接到期且资金仍在红线及以下时触发 ending + city_end + CITY_ENDED', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-bp-online-exp', '在线破产城');
    const redline = getBankruptcyRedline(1);
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    cityDoc.credits_applied = 1;
    cityDoc.money = redline - 1_000;
    cityDoc.bankrupt_since = nowMs - BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000;
    cityDoc.bankrupt_deadline = nowMs;
    cityDoc.bankrupt_online_left = null;
    cityDoc.last_sync_at = nowMs - 60_000;

    nowMs += 1_000;
    const expireRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bp-direct-expire',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
      'openid-bp-online-exp',
    );
    expect(expireRes).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.cities.get(a.cityId)?.status).toBe('ending');
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(true);
  });

  it('破产盖章后若进程中断，下次 enter 恢复路径会补做 city_end 入队与 beginCityEndTransaction 并返回 city_ended', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-bankrupt-rec', '破产恢复城');

    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    cityDoc.sync_seq = 1;
    cityDoc.last_batch_id = 'batch-bankrupt-crashed';
    cityDoc.last_batch_result = {
      syncSeq: 1,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: 'bankrupt',
      immediateOps: [],
      postCommitDone: false,
    };

    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-bankrupt-rec',
    );
    expect(enterRes.ok).toBe(true);
    if (!enterRes.ok) throw new Error('enter failed');
    const data = enterRes.data as { state: string; endedCity?: { endReason: string } };
    expect(data.state).toBe('city_ended');
    expect(data.endedCity?.endReason).toBe('bankrupt');
    expect(server.database.cities.get(a.cityId)?.status).toBe('ending');
    expect(server.database.cities.get(a.cityId)?.last_batch_result?.postCommitDone).toBe(true);
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(true);
  });

  it('baselineRebuild 在破产保护离线超 12 小时后重进，正确识别离线间隔并进入 24 分钟在线缓冲', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-bp-rebuild', '基线破产城');
    const redline = getBankruptcyRedline(1);
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    const saveHash = 'd'.repeat(64);
    cityDoc.credits_applied = 1;
    cityDoc.money = redline - 10_000;
    cityDoc.save_hash = saveHash;
    cityDoc.save_money = redline - 10_000;
    cityDoc.save_credits_applied = 1;
    cityDoc.bankrupt_since = nowMs;
    cityDoc.bankrupt_deadline = nowMs + BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000;
    cityDoc.bankrupt_online_left = null;
    cityDoc.last_sync_at = nowMs;
    cityDoc.sync_seq = 2;

    // 离线 15 小时（跨过 12h 破产到期时刻）后经 baselineRebuild 重进 -> 进入 24 分钟在线缓冲且不发重复离线卡片
    nowMs += 15 * 3_600_000;
    const rebuildRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-bp-rebuild-offline',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          baselineRebuild: {
            saveHash,
            creditsApplied: 1,
            fullChanges: emptyChanges(),
          },
        },
      ),
      'openid-bp-rebuild',
    );
    expect(rebuildRes.ok).toBe(true);
    if (!rebuildRes.ok) return;
    const data = citySyncResultSchema.parse(rebuildRes.data);
    expect(data.bankruptOnlineLeftSec).toBe(
      BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec,
    );
    expect(data.offlineClaim).toBeUndefined();
    expect(server.database.cities.get(a.cityId)?.status).toBe('active');
  });

  it('session.resume(forceTakeover: false) 触发破产恢复后立即返回 CITY_ENDED', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-resume-bp', '恢复破产城');
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    cityDoc.sync_seq = 1;
    cityDoc.last_batch_id = 'batch-bp-pending';
    cityDoc.last_batch_result = {
      syncSeq: 1,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: 'bankrupt',
      immediateOps: [],
      postCommitDone: false,
    };

    const resumeRes = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        sessionId: a.sessionId,
        forceTakeover: false,
      },
      'openid-resume-bp',
    );
    expect(resumeRes).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.cities.get(a.cityId)?.status).toBe('ending');
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(true);
  });

  it('安全回归：baselineRebuild 在线区间照常扣减 24 分钟缓冲直至破产，且旧高余额存档不能洗白破产或回退 credits_applied', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-bp-sec-rebuild', '防洗白破产城');
    const redline = getBankruptcyRedline(1);
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    const staleHash = 'e'.repeat(64);

    // 模拟旧云存档（save_seq=1, save_money=3_500_000, save_credits_applied=1）远落后于已核状态（sync_seq=5, credits_applied=2, 已破产）
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'ad_money',
      sourceId: 'already-spent-credit',
      amount: 1_000_000,
      gameDate: 1,
      nowMs,
    });
    cityDoc.sync_seq = 5;
    cityDoc.save_seq = 1;
    cityDoc.save_hash = staleHash;
    cityDoc.save_money = 3_500_000;
    cityDoc.save_credits_applied = 1;
    cityDoc.credits_applied = 2;
    cityDoc.money = redline - 10_000;
    cityDoc.bankrupt_since = nowMs - 15 * 3_600_000;
    cityDoc.bankrupt_deadline = nowMs - 3 * 3_600_000;
    cityDoc.bankrupt_online_left = BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec;
    cityDoc.last_sync_at = nowMs;

    // 1. 在线经过 8 分钟（480s，非离线间隔）发送旧高余额 baselineRebuild：
    //    - 资金不得洗白回 3_500_000，仍保持 redline - 10_000 且不解除破产保护；
    //    - credits_applied 保持 2，防止下批重复核销 seq=2；
    //    - bankruptOnlineLeftSec 照常扣减 480s 至 960s（绝不冻结缓冲）
    nowMs += 480_000;
    const rebuild1 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-sec-rebuild-1',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 1,
          baselineRebuild: {
            saveHash: staleHash,
            creditsApplied: 1,
            fullChanges: emptyChanges(),
          },
        },
      ),
      'openid-bp-sec-rebuild',
    );
    expect(rebuild1.ok).toBe(true);
    if (!rebuild1.ok) return;
    const data1 = citySyncResultSchema.parse(rebuild1.data);
    expect(data1.bankruptSince).not.toBeNull();
    expect(data1.bankruptOnlineLeftSec).toBe(960);
    expect(data1.adjustDelta).toBe(redline - 10_000 - 3_500_000);
    const cityAfter1 = mustGet(server.database.cities.get(a.cityId), 'cityAfter1');
    expect(cityAfter1.money).toBe(redline - 10_000);
    expect(cityAfter1.credits_applied).toBe(2);

    // 2. 继续在线 8 分钟 + 8 分钟通过 baselineRebuild 扣光剩余缓冲 -> 立即破产结束
    nowMs += 480_000;
    const rebuild2 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-sec-rebuild-2',
          syncSeq: 6,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 2,
          baselineRebuild: {
            saveHash: staleHash,
            creditsApplied: 1,
            fullChanges: emptyChanges(),
          },
        },
      ),
      'openid-bp-sec-rebuild',
    );
    expect(rebuild2.ok).toBe(true);
    if (!rebuild2.ok) return;
    expect(citySyncResultSchema.parse(rebuild2.data).bankruptOnlineLeftSec).toBe(480);

    nowMs += 480_000;
    const rebuild3 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-sec-rebuild-3',
          syncSeq: 7,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 2,
          baselineRebuild: {
            saveHash: staleHash,
            creditsApplied: 1,
            fullChanges: emptyChanges(),
          },
        },
      ),
      'openid-bp-sec-rebuild',
    );
    expect(rebuild3).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.cities.get(a.cityId)?.status).toBe('ending');
    expect(server.database.cities.get(a.cityId)?.end_reason).toBe('bankrupt');
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(true);
  });

  it('安全回归：中间分批（partIndex < partCount）不能绕过在线破产到期或 24 分钟缓冲耗尽', async () => {
    // 场景 A：在线跨过 12 小时破产到期时刻发送 part 1/2 -> 立即结束城市，不能拖过 10 分钟洗白
    let nowMs = 1_700_000_000_000;
    const serverA = createMemoryServer({ now: () => nowMs });
    const cityA = await createPlayerCity(serverA, 'openid-bp-part-deadline', '分批到期城');
    const redline = getBankruptcyRedline(1);
    const docA = mustGet(serverA.database.cities.get(cityA.cityId), 'docA');
    docA.credits_applied = 1;
    docA.money = redline - 5_000;
    docA.bankrupt_since = nowMs - BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000;
    docA.bankrupt_deadline = nowMs;
    docA.bankrupt_online_left = null;
    docA.last_sync_at = nowMs - 60_000;

    nowMs += 1_000;
    const resA = await serverA.call(
      makeSyncReq(
        {
          cityId: cityA.cityId,
          sessionId: cityA.sessionId,
          batchId: 'batch-part-deadline-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        { partIndex: 1, partCount: 2 },
      ),
      'openid-bp-part-deadline',
    );
    expect(resA).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(serverA.database.cities.get(cityA.cityId)?.status).toBe('ending');
    expect(serverA.database.cities.get(cityA.cityId)?.end_reason).toBe('bankrupt');
    expect(serverA.database.jobs.has(`city_end_${cityA.cityId}`)).toBe(true);

    // 场景 B：在线 24 分钟缓冲剩余 300s，经过 300s（非离线间隔）发送 part 1/2 -> 立即结束城市
    let nowB = 1_700_100_000_000;
    const serverB = createMemoryServer({ now: () => nowB });
    const cityB = await createPlayerCity(serverB, 'openid-bp-part-grace', '分批缓冲城');
    const docB = mustGet(serverB.database.cities.get(cityB.cityId), 'docB');
    docB.credits_applied = 1;
    docB.money = redline - 5_000;
    docB.bankrupt_since = nowB - 15 * 3_600_000;
    docB.bankrupt_deadline = nowB - 3 * 3_600_000;
    docB.bankrupt_online_left = 300;
    docB.last_sync_at = nowB;

    nowB += 300_000;
    const resB = await serverB.call(
      makeSyncReq(
        {
          cityId: cityB.cityId,
          sessionId: cityB.sessionId,
          batchId: 'batch-part-grace-1',
          syncSeq: 0,
          clientSentAt: nowB,
        },
        { partIndex: 1, partCount: 2 },
      ),
      'openid-bp-part-grace',
    );
    expect(resB).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(serverB.database.cities.get(cityB.cityId)?.status).toBe('ending');
    expect(serverB.database.cities.get(cityB.cityId)?.end_reason).toBe('bankrupt');
  });

  it('安全回归：破产保护下低余额 baselineRebuild 不得回退 credits_applied 以便两步重复核销旧入账洗白破产', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createPlayerCity(server, 'openid-bp-credits-rollback', '防回退破产城');
    const redline = getBankruptcyRedline(1);
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'cityDoc');
    const staleHash = 'f'.repeat(64);

    // seq=2 是一笔已核销并花光的 1_000_000 入账；旧存档 save_money 等于当前负余额但 save_credits_applied=1 < 2
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'ad_money',
      sourceId: 'spent-credit-seq-2',
      amount: 1_000_000,
      gameDate: 1,
      nowMs,
    });
    cityDoc.sync_seq = 5;
    cityDoc.save_seq = 1;
    cityDoc.save_hash = staleHash;
    cityDoc.save_money = redline - 10_000;
    cityDoc.save_credits_applied = 1;
    cityDoc.credits_applied = 2;
    cityDoc.money = redline - 10_000;
    cityDoc.bankrupt_since = nowMs - 3_600_000;
    cityDoc.bankrupt_deadline = nowMs + 11 * 3_600_000;
    cityDoc.bankrupt_online_left = null;
    cityDoc.last_sync_at = nowMs;

    // 第 1 步：用 save_money === city.money 的旧存档发起 baselineRebuild（nextMoney === rawMoney），绝不得把 credits_applied 回退到 1
    nowMs += 60_000;
    const step1 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rollback-step1',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 1,
          baselineRebuild: {
            saveHash: staleHash,
            creditsApplied: 1,
            fullChanges: emptyChanges(),
          },
        },
      ),
      'openid-bp-credits-rollback',
    );
    expect(step1.ok).toBe(true);
    const afterStep1 = mustGet(server.database.cities.get(a.cityId), 'afterStep1');
    expect(afterStep1.credits_applied).toBe(2);
    expect(afterStep1.money).toBe(redline - 10_000);
    expect(afterStep1.bankrupt_since).not.toBeNull();

    // 第 2 步：普通 sync 上报 creditsApplied=2，不得重复核销 seq=2 洗白破产
    nowMs += 60_000;
    const step2 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rollback-step2',
          syncSeq: 6,
          clientSentAt: nowMs,
        },
        { creditsApplied: 2 },
      ),
      'openid-bp-credits-rollback',
    );
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;
    const data2 = citySyncResultSchema.parse(step2.data);
    expect(data2.bankruptSince).not.toBeNull();
    const afterStep2 = mustGet(server.database.cities.get(a.cityId), 'afterStep2');
    expect(afterStep2.money).toBe(redline - 10_000);
    expect(afterStep2.credits_applied).toBe(2);
  });

  it('安全回归：破产保护路径 A——24 分钟缓冲内连续发不同 batchId 的 part 1/2 照常扣减直至破产结束', async () => {
    const redline = getBankruptcyRedline(1);
    const bufferSec = BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec;

    let nowA = 1_700_200_000_000;
    const serverA = createMemoryServer({ now: () => nowA });
    const cityA = await createPlayerCity(serverA, 'openid-bp-part-path-a', '路径A城');
    const docA = mustGet(serverA.database.cities.get(cityA.cityId), 'docA');
    docA.credits_applied = 1;
    docA.money = redline - 5_000;
    docA.bankrupt_since = nowA - 15 * 3_600_000;
    docA.bankrupt_deadline = nowA - 3 * 3_600_000;
    docA.bankrupt_online_left = bufferSec;
    docA.last_sync_at = nowA;

    // 连续在 T0+300s、T0+601s、T0+700s、T0+1200s 发送 part 1/2：不得在 600s 后落入离线间隔冻结缓冲
    const pathASteps = [
      { deltaSec: 300, expectedLeft: 1140 },
      { deltaSec: 301, expectedLeft: 839 },
      { deltaSec: 99, expectedLeft: 740 },
      { deltaSec: 500, expectedLeft: 240 },
    ];
    for (let i = 0; i < pathASteps.length; i += 1) {
      const step = mustGet(pathASteps[i], `pathAStep-${String(i)}`);
      nowA += step.deltaSec * 1_000;
      const res = await serverA.call(
        makeSyncReq(
          {
            cityId: cityA.cityId,
            sessionId: cityA.sessionId,
            batchId: `batch-path-a-${String(i + 1)}`,
            syncSeq: i,
            clientSentAt: nowA,
          },
          { partIndex: 1, partCount: 2 },
        ),
        'openid-bp-part-path-a',
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(citySyncResultSchema.parse(res.data).bankruptOnlineLeftSec).toBe(step.expectedLeft);
    }

    nowA += 240_000;
    const pathAEnd = await serverA.call(
      makeSyncReq(
        {
          cityId: cityA.cityId,
          sessionId: cityA.sessionId,
          batchId: 'batch-path-a-end',
          syncSeq: pathASteps.length,
          clientSentAt: nowA,
        },
        { partIndex: 1, partCount: 2 },
      ),
      'openid-bp-part-path-a',
    );
    expect(pathAEnd).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(serverA.database.cities.get(cityA.cityId)?.status).toBe('ending');
    expect(serverA.database.cities.get(cityA.cityId)?.end_reason).toBe('bankrupt');
    expect(serverA.database.jobs.has(`city_end_${cityA.cityId}`)).toBe(true);
  });

  it('安全回归：破产保护路径 B——12h 到期后跨离线间隔持续发 part 1/2 立即转入缓冲并扣光破产结束', async () => {
    const redline = getBankruptcyRedline(1);
    const bufferSec = BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec;

    let nowB = 1_700_300_000_000;
    const serverB = createMemoryServer({ now: () => nowB });
    const cityB = await createPlayerCity(serverB, 'openid-bp-part-path-b', '路径B城');
    const docB = mustGet(serverB.database.cities.get(cityB.cityId), 'docB');
    docB.credits_applied = 1;
    docB.money = redline - 5_000;
    docB.bankrupt_since = nowB;
    docB.bankrupt_deadline = nowB + BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000;
    docB.bankrupt_online_left = null;
    docB.last_sync_at = nowB + 11 * 3_600_000 + 55 * 60_000;

    // 12h06m 时距 last_sync_at 为 11 分钟（isOfflineGap=true），首包 part 1/2 立即转入 24 分钟缓冲
    nowB += 12 * 3_600_000 + 6 * 60_000;
    const pathBEnter = await serverB.call(
      makeSyncReq(
        {
          cityId: cityB.cityId,
          sessionId: cityB.sessionId,
          batchId: 'batch-path-b-enter',
          syncSeq: 0,
          clientSentAt: nowB,
        },
        { partIndex: 1, partCount: 2 },
      ),
      'openid-bp-part-path-b',
    );
    expect(pathBEnter.ok).toBe(true);
    if (!pathBEnter.ok) return;
    expect(citySyncResultSchema.parse(pathBEnter.data).bankruptOnlineLeftSec).toBe(bufferSec);

    const pathBSteps = [
      { deltaSec: 400, expectedLeft: 1040 },
      { deltaSec: 500, expectedLeft: 540 },
      { deltaSec: 500, expectedLeft: 40 },
    ];
    for (let i = 0; i < pathBSteps.length; i += 1) {
      const step = mustGet(pathBSteps[i], `pathBStep-${String(i)}`);
      nowB += step.deltaSec * 1_000;
      const res = await serverB.call(
        makeSyncReq(
          {
            cityId: cityB.cityId,
            sessionId: cityB.sessionId,
            batchId: `batch-path-b-${String(i + 1)}`,
            syncSeq: i + 1,
            clientSentAt: nowB,
          },
          { partIndex: 1, partCount: 2 },
        ),
        'openid-bp-part-path-b',
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(citySyncResultSchema.parse(res.data).bankruptOnlineLeftSec).toBe(step.expectedLeft);
    }

    nowB += 40_000;
    const pathBEnd = await serverB.call(
      makeSyncReq(
        {
          cityId: cityB.cityId,
          sessionId: cityB.sessionId,
          batchId: 'batch-path-b-end',
          syncSeq: pathBSteps.length + 1,
          clientSentAt: nowB,
        },
        { partIndex: 1, partCount: 2 },
      ),
      'openid-bp-part-path-b',
    );
    expect(pathBEnd).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(serverB.database.cities.get(cityB.cityId)?.status).toBe('ending');
    expect(serverB.database.cities.get(cityB.cityId)?.end_reason).toBe('bankrupt');
    expect(serverB.database.jobs.has(`city_end_${cityB.cityId}`)).toBe(true);
  });

  it('正确性回归：破产保护离线 15 小时后合法 2-part 分批恢复仍正常发放离线收益卡片且仅扣 1 秒缓冲', async () => {
    const redline = getBankruptcyRedline(1);
    const bufferSec = BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec;

    let nowC = 1_700_400_000_000;
    const serverC = createMemoryServer({ now: () => nowC });
    const cityC = await createPlayerCity(serverC, 'openid-bp-part-legit', '合法分批城');
    const docC = mustGet(serverC.database.cities.get(cityC.cityId), 'docC');
    docC.credits_applied = 1;
    docC.money = redline - 5_000;
    docC.bankrupt_since = nowC;
    docC.bankrupt_deadline = nowC + BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000;
    docC.bankrupt_online_left = null;
    docC.last_sync_at = nowC;
    docC.verified_hours_milli = 20_000;
    docC.verified_tax_by_class = {
      residential: 2_000,
      commercial: 0,
      industrial: 0,
      agricultural: 0,
    };

    nowC += 15 * 3_600_000;
    const legitP1 = await serverC.call(
      makeSyncReq(
        {
          cityId: cityC.cityId,
          sessionId: cityC.sessionId,
          batchId: 'batch-legit-p1',
          syncSeq: 0,
          clientSentAt: nowC,
        },
        { partIndex: 1, partCount: 2 },
      ),
      'openid-bp-part-legit',
    );
    expect(legitP1.ok).toBe(true);
    if (!legitP1.ok) return;
    const parsedP1 = citySyncResultSchema.parse(legitP1.data);
    expect(parsedP1.bankruptOnlineLeftSec).toBe(bufferSec);
    expect(parsedP1.offlineClaim).toBeUndefined();

    nowC += 1_000;
    const legitP2 = await serverC.call(
      makeSyncReq(
        {
          cityId: cityC.cityId,
          sessionId: cityC.sessionId,
          batchId: 'batch-legit-p2',
          syncSeq: 1,
          clientSentAt: nowC,
        },
        { partIndex: 2, partCount: 2 },
      ),
      'openid-bp-part-legit',
    );
    expect(legitP2.ok).toBe(true);
    if (!legitP2.ok) return;
    const parsedP2 = citySyncResultSchema.parse(legitP2.data);
    expect(parsedP2.bankruptOnlineLeftSec).toBe(bufferSec - 1);
    expect(parsedP2.offlineClaim).toBeDefined();
    expect(
      serverC.database.cities.get(cityC.cityId)?.last_batch_result?.intermediateStampedAt,
    ).toBeNull();
  });

  it('正确性回归：未破产城市合法 2-part 同步（part 1/2 扣造价暂低于红线、part 2/2 补税回到红线）不触发破产保护', async () => {
    const redline = getBankruptcyRedline(1);
    let nowMs = 1_700_450_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const city = await createPlayerCity(server, 'openid-bp-healthy-2part', '健康分批城');

    // 先同步一栋在用住宅进入已核状态，使后续 part 2/2 报税有合法税额上限
    nowMs += 60_000;
    const seedRes = await server.call(
      makeSyncReq(
        {
          cityId: city.cityId,
          sessionId: city.sessionId,
          batchId: 'batch-healthy-seed',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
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
                statusSince: nowMs - 60_000,
              },
            ],
          }),
        },
      ),
      'openid-bp-healthy-2part',
    );
    expect(seedRes.ok).toBe(true);

    const cityDoc = mustGet(server.database.cities.get(city.cityId), 'healthyCityDoc');
    cityDoc.money = redline;
    cityDoc.bankrupt_since = null;
    cityDoc.bankrupt_deadline = null;
    cityDoc.bankrupt_online_left = null;

    // part 1/2：先扣 1,000 分造价，余额暂低于红线（redline - 1_000），不得误打入破产保护
    nowMs += 120_000;
    const part1Res = await server.call(
      makeSyncReq(
        {
          cityId: city.cityId,
          sessionId: city.sessionId,
          batchId: 'batch-healthy-p1',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          partIndex: 1,
          partCount: 2,
          moneyDelta: -1_000,
          expenseReported: 1_000,
        },
      ),
      'openid-bp-healthy-2part',
    );
    expect(part1Res.ok).toBe(true);
    if (!part1Res.ok) return;
    const parsedP1 = citySyncResultSchema.parse(part1Res.data);
    expect(parsedP1.bankruptSince).toBeNull();
    expect(parsedP1.bankruptDeadline).toBeNull();
    expect(parsedP1.bankruptOnlineLeftSec).toBeNull();
    expect(server.database.cities.get(city.cityId)).toMatchObject({
      money: redline - 1_000,
      bankrupt_since: null,
      bankrupt_deadline: null,
      bankrupt_online_left: null,
    });
    expect(server.database.cities.get(city.cityId)?.last_batch_result?.intermediateStampedAt).toBe(
      nowMs,
    );

    // part 2/2：补报 1,000 分住宅税，余额回到红线（redline），仍不触发破产保护且显式清空 intermediateStampedAt
    nowMs += 1_000;
    const part2Res = await server.call(
      makeSyncReq(
        {
          cityId: city.cityId,
          sessionId: city.sessionId,
          batchId: 'batch-healthy-p2',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          partIndex: 2,
          partCount: 2,
          moneyDelta: 1_000,
          taxReportedByClass: {
            residential: 1_000,
            commercial: 0,
            industrial: 0,
            agricultural: 0,
          },
        },
      ),
      'openid-bp-healthy-2part',
    );
    expect(part2Res.ok).toBe(true);
    if (!part2Res.ok) return;
    const parsedP2 = citySyncResultSchema.parse(part2Res.data);
    expect(parsedP2.adjustDelta).toBe(0);
    expect(parsedP2.bankruptSince).toBeNull();
    expect(parsedP2.bankruptDeadline).toBeNull();
    expect(parsedP2.bankruptOnlineLeftSec).toBeNull();
    expect(server.database.cities.get(city.cityId)).toMatchObject({
      money: redline,
      bankrupt_since: null,
      bankrupt_deadline: null,
      bankrupt_online_left: null,
    });
    expect(
      server.database.cities.get(city.cityId)?.last_batch_result?.intermediateStampedAt,
    ).toBeNull();
  });

  it('正确性回归：跨城重复领旧城已领奖励返回旧城 credit.cityId，且已盖章待结束城市拦截 level.up 与 mail.claimReward', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const c1 = await createPlayerCity(server, 'openid-cross-city-claim', '旧城甲');
    const c1Doc = mustGet(server.database.cities.get(c1.cityId), 'c1Doc');
    c1Doc.xp_total = 1_000_000;

    // 1. 旧城升 2 级并领取奖励 -> credit 归属旧城 c1.cityId
    const up1 = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: c1.cityId,
        sessionId: c1.sessionId,
      },
      'openid-cross-city-claim',
    );
    expect(up1.ok).toBe(true);
    const mailId = `level_reward_${c1.playerId}_2`;
    const claim1 = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId },
      'openid-cross-city-claim',
    );
    expect(claim1.ok).toBe(true);
    if (!claim1.ok) return;
    expect((claim1.data as { credit: { cityId?: string } }).credit.cityId).toBe(c1.cityId);

    // 2. 结束旧城、新建二城，并模拟 reward.claimed_at 未落盘（部分写中断）后在二城重领：
    //    credit 仍归属旧城 c1.cityId 且 reward.credited_city_id 回填旧城 c1.cityId，绝不指向二城
    c1Doc.status = 'history';
    const playerDoc = mustGet(server.database.players.get(c1.playerId), 'playerDoc');
    playerDoc.city_id = null;
    const c2 = await createPlayerCity(server, 'openid-cross-city-claim', '新城乙');
    const rewardDoc = mustGet(server.database.rewards.get(mailId), 'rewardDoc');
    rewardDoc.claimed_at = null;
    rewardDoc.credited_city_id = null;

    const replayOnC2 = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId },
      'openid-cross-city-claim',
    );
    expect(replayOnC2.ok).toBe(true);
    if (!replayOnC2.ok) return;
    const replayData = replayOnC2.data as {
      alreadyClaimed: boolean;
      credit: { cityId?: string; seq: number };
    };
    expect(replayData.alreadyClaimed).toBe(true);
    expect(replayData.credit.cityId).toBe(c1.cityId);
    expect(server.database.rewards.get(mailId)?.credited_city_id).toBe(c1.cityId);

    // 3. 二城升 2 级条件满足且有一封未领 3 级奖励，但在盖章破产 postCommitDone=false 窗口内（status 仍为 active）：
    //    level.up 与 mail.claimReward 均须返回 CITY_ENDED 且零副作用
    const c2Doc = mustGet(server.database.cities.get(c2.cityId), 'c2Doc');
    c2Doc.xp_total = 1_000_000;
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
      created_at: nowMs,
    });
    server.database.mails.set(unclaimedMailId, {
      id: unclaimedMailId,
      player_id: c2.playerId,
      city_id: c2.cityId,
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 3, money: 2_500_000 },
      created_at: nowMs,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    c2Doc.last_batch_result = {
      syncSeq: 1,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: 'bankrupt',
      immediateOps: [],
      postCommitDone: false,
    };

    const blockedLevelUp = await server.call(
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: c2.cityId,
        sessionId: c2.sessionId,
      },
      'openid-cross-city-claim',
    );
    expect(blockedLevelUp).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.cities.get(c2.cityId)?.level).toBe(1);

    const blockedClaim = await server.call(
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: unclaimedMailId },
      'openid-cross-city-claim',
    );
    expect(blockedClaim).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.rewards.get(unclaimedMailId)?.claimed_at).toBeNull();
    expect(server.database.credits.has(`level_reward:${unclaimedMailId}`)).toBe(false);
  });
});
