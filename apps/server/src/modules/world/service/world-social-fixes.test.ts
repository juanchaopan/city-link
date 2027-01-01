import {
  cityCreateResultSchema,
  enterResultSchema,
  friendRespondResultSchema,
  inviteCreateResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  sessionResumeResultSchema,
  type GameResponse,
} from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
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
import { createMemoryDatabase, type MemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTerrainStorage } from '../../../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createGameApp, type GameApp } from '../../../app';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { hydrateInitialCountry } from '../../../memory-initial-region';
import { makeFriendRequestMailId, makeOrderedPairId } from '../../shared';
import type { WorldRepository } from '../repository/world-repository';
import { evaluatePlayerOffers, enforceHoldLimit } from './world-preview';

const BASE_TIME = 1_700_000_000_000;

function unwrapOk(res: GameResponse): unknown {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`expected ok, got ${res.code}`);
  return res.data;
}

function findRegionSlotByCoord(db: MemoryDatabase, regionId: string, x: number, y: number) {
  for (const slot of db.slots.values()) {
    if (slot.region_id === regionId && slot.x === x && slot.y === y) return slot;
  }
  throw new Error(`missing slot (${String(x)},${String(y)}) in ${regionId}`);
}

async function createCityAtSlot(
  server: MemoryServer,
  openid: string,
  cityName: string,
  slotId: string,
) {
  const enter = enterResultSchema.parse(
    unwrapOk(await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid)),
  );
  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const slot = server.database.slots.get(slotId);
  if (!slot) throw new Error(`missing slot ${slotId}`);
  slot.free = true;
  slot.held_by = enter.playerId;
  slot.held_until = BASE_TIME + 1_800_000;
  slot.held_for = 'start';
  server.database.slotOffers.set(`offer_${enter.playerId}_${slotId}`, {
    id: `offer_${enter.playerId}_${slotId}`,
    player_id: enter.playerId,
    slot_id: slotId,
    offered_at: BASE_TIME,
    expires_at: BASE_TIME + 1_800_000,
    via_ad_grant_id: null,
    chosen: false,
    invalidated: false,
    replaced_taken: false,
  });
  const created = cityCreateResultSchema.parse(
    unwrapOk(
      await server.call(
        { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: cityName },
        openid,
      ),
    ),
  );
  return {
    openid,
    playerId: enter.playerId,
    cityId: created.city.cityId,
    sessionId: created.sessionId,
    slotId: created.city.slotId,
  };
}

function buildCustomApp(params: {
  db: MemoryDatabase;
  now?: () => number;
  generateInviteCode?: () => string;
  wrapWorldRepo?: (repo: WorldRepository) => WorldRepository;
}): GameApp {
  const rawWorldRepo = createMemoryWorldRepository(params.db);
  return createGameApp({
    now: params.now ?? (() => BASE_TIME),
    generateId: createMemoryIdGenerator('fix'),
    generateInviteCode: params.generateInviteCode,
    hashOpenid: memoryHashOpenid,
    moderator: createMemoryContentModerator(),
    identityRepository: createMemoryIdentityRepository(params.db),
    terrainStorage: createMemoryTerrainStorage(params.db),
    verifiedStorage: createMemoryVerifiedStorage(params.db),
    worldRepository: params.wrapWorldRepo ? params.wrapWorldRepo(rawWorldRepo) : rawWorldRepo,
    cityRepository: createMemoryCityRepository(params.db),
    tradeRepository: createMemoryTradeRepository(params.db),
    jobRepository: createMemoryJobQueueRepository(params.db),
    switchRepository: createMemoryOpsSwitchRepository(params.db),
    mailRepository: createMemoryMailRepository(params.db),
  });
}

describe('安全与并发回归测试（#40 审查修复）', () => {
  it('city.create：事务失败不提前烧毁邀请码；已消费/目标仍空闲邀请码绝不可绕过审批白嫖好友；A2 期间过期/撤销/已消费不死锁', async () => {
    let nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });
    const inviter = await createCityAtSlot(
      server,
      'wx-inviter',
      '星澜港',
      findRegionSlotByCoord(server.database, 'c_1_1', 1, 1).id,
    );
    const targetSlot = findRegionSlotByCoord(server.database, 'c_1_1', 1, 0);
    const invite = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'invite.create',
            protocolVersion: PROTOCOL_VERSION,
            targetSlotId: targetSlot.id,
          },
          inviter.openid,
        ),
      ),
    );

    // 1. 若 createCityTransaction 返回 ACCOUNT_RESTRICTED，绝不提前消费邀请码
    const enterAbuse = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-tx-fail',
        ),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-tx-fail',
    );
    // 模拟在名字审核通过后、建城事务执行前账号被受限
    const origCheckText = server.app.identity.checkText.bind(server.app.identity);
    const checkTextSpy = vi
      .spyOn(server.app.identity, 'checkText')
      .mockImplementationOnce(async (openid, text) => {
        const res = await origCheckText(openid, text);
        const doc = server.database.players.get(enterAbuse.playerId);
        if (doc) doc.status = 'restricted';
        return res;
      });
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: targetSlot.id,
          name: '受限城',
          inviteCode: invite.code,
        },
        'wx-tx-fail',
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
    checkTextSpy.mockRestore();
    expect(server.database.invitations.get(invite.code)?.used_by).toBeNull();
    expect(server.database.slots.get(targetSlot.id)?.held_by).toBe(inviter.playerId);

    // 2. 未消费且目标格仍空闲的邀请码，不能在标准建城路径（其他 slotId）上白嫖好友
    const freeRider = enterResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'wx-freerider'),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-freerider',
    );
    const previewFR = unwrapOk(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'wx-freerider',
      ),
    ) as { current: { slotId: string } };
    expect(previewFR.current.slotId).not.toBe(targetSlot.id);
    unwrapOk(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: previewFR.current.slotId,
          name: '蹭友城',
          inviteCode: invite.code,
        },
        'wx-freerider',
      ),
    );
    expect(
      server.database.friendships.get(makeOrderedPairId(inviter.playerId, freeRider.playerId)),
    ).toBeUndefined();
    expect(server.database.invitations.get(invite.code)?.used_by).toBeNull();

    // 3. 合法受邀新玩家成功建城并消费邀请码
    const legit = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-legit',
        ),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-legit',
    );
    const legitCreated = cityCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'city.create',
            protocolVersion: PROTOCOL_VERSION,
            slotId: targetSlot.id,
            name: '正牌城',
            inviteCode: invite.code,
          },
          'wx-legit',
        ),
      ),
    );
    expect(legitCreated.city.slotId).toBe(targetSlot.id);
    expect(server.database.invitations.get(invite.code)?.used_by).toBe(legit.playerId);
    expect(
      server.database.friendships.get(makeOrderedPairId(inviter.playerId, legit.playerId))?.status,
    ).toBe('accepted');

    // 4. 已消费邀请码绝不能在标准建城路径上再次自动建好友
    const reuseCodePlayer = enterResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'wx-reuse-code'),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-reuse-code',
    );
    const previewRC = unwrapOk(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'wx-reuse-code',
      ),
    ) as { current: { slotId: string } };
    unwrapOk(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: previewRC.current.slotId,
          name: '复码城',
          inviteCode: invite.code,
        },
        'wx-reuse-code',
      ),
    );
    expect(
      server.database.friendships.get(
        makeOrderedPairId(inviter.playerId, reuseCodePlayer.playerId),
      ),
    ).toBeUndefined();

    // 5. 受邀新玩家停留在 A2 期间，卡片过期/被他人消费/邀请人非 active，提交 targetSlotId 不死锁（不抛 NOT_FOUND），走替补并返回 replacedTaken=true 且不加好友
    const deadlocked = enterResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'wx-a2-expired'),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-a2-expired',
    );
    // 玩家没有任何 slot_offer，直接带着已消费邀请码和原 targetSlotId 提交建城
    const fallbackCreated = cityCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'city.create',
            protocolVersion: PROTOCOL_VERSION,
            slotId: targetSlot.id,
            name: '解死锁城',
            inviteCode: invite.code,
          },
          'wx-a2-expired',
        ),
      ),
    );
    expect(fallbackCreated.replacedTaken).toBe(true);
    expect(fallbackCreated.city.slotId).not.toBe(targetSlot.id);
    expect(
      server.database.friendships.get(makeOrderedPairId(inviter.playerId, deadlocked.playerId)),
    ).toBeUndefined();

    // 6. 邀请人账号非 active 时视为无效邀请，不自动加好友
    const targetSlot2 = findRegionSlotByCoord(server.database, 'c_1_1', 2, 1);
    const inv2 = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'invite.create',
            protocolVersion: PROTOCOL_VERSION,
            targetSlotId: targetSlot2.id,
          },
          inviter.openid,
        ),
      ),
    );
    const inviterDoc = server.database.players.get(inviter.playerId);
    if (inviterDoc) inviterDoc.status = 'deleting';
    const inactiveInvitee = enterResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'wx-inv-del'),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-inv-del',
    );
    const delCreated = cityCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'city.create',
            protocolVersion: PROTOCOL_VERSION,
            slotId: targetSlot2.id,
            name: '替补无友城',
            inviteCode: inv2.code,
          },
          'wx-inv-del',
        ),
      ),
    );
    expect(delCreated.replacedTaken).toBe(true);
    expect(
      server.database.friendships.get(
        makeOrderedPairId(inviter.playerId, inactiveInvitee.playerId),
      ),
    ).toBeUndefined();
    nowMs += 1_000;
  });

  it('friend.respond：传入任意非关联 mailId 绝不越权核销奖励信/线头信/他人好友信', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const pA = await createCityAtSlot(
      server,
      'wx-sec-a',
      '甲城',
      findRegionSlotByCoord(server.database, 'c_1_1', 0, 0).id,
    );
    const pB = await createCityAtSlot(
      server,
      'wx-sec-b',
      '乙城',
      findRegionSlotByCoord(server.database, 'c_1_1', 1, 0).id,
    );
    const pC = await createCityAtSlot(
      server,
      'wx-sec-c',
      '丙城',
      findRegionSlotByCoord(server.database, 'c_1_1', 2, 0).id,
    );

    unwrapOk(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: pB.playerId,
        },
        pA.openid,
      ),
    );
    unwrapOk(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: pB.playerId,
        },
        pC.openid,
      ),
    );
    // 给 pB 种一封未领取的升级奖励信
    server.database.mails.set('level_reward_b_2', {
      id: 'level_reward_b_2',
      player_id: pB.playerId,
      city_id: pB.cityId,
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, amount: 10_000 },
      created_at: BASE_TIME,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    // pB 同意 pA 时恶意传入奖励信 mailId（或 pC 的申请信 id）
    const resp = friendRespondResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'friend.respond',
            protocolVersion: PROTOCOL_VERSION,
            requesterPlayerId: pA.playerId,
            accept: true,
            mailId: 'level_reward_b_2',
          },
          pB.openid,
        ),
      ),
    );
    expect(resp.friendStatus).toBe('accepted');
    expect(server.database.mails.get('level_reward_b_2')?.resolved_at).toBeNull();
    expect(
      server.database.mails.get(makeFriendRequestMailId(pC.playerId, pB.playerId))?.resolved_at,
    ).toBeNull();
    expect(
      server.database.mails.get(makeFriendRequestMailId(pA.playerId, pB.playerId))?.resolved_at,
    ).toBe(BASE_TIME);
  });

  it('enter：newPlayerPaused=true 时命中 slot_taken 不预分配替补留位；hotInviteOnly=true 不旋转已有城市 session_id', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const inviter = await createCityAtSlot(
      server,
      'wx-pause-inv',
      '星澜港',
      findRegionSlotByCoord(server.database, 'c_1_1', 1, 1).id,
    );
    const targetSlot = findRegionSlotByCoord(server.database, 'c_1_1', 1, 0);
    const invite = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'invite.create',
            protocolVersion: PROTOCOL_VERSION,
            targetSlotId: targetSlot.id,
          },
          inviter.openid,
        ),
      ),
    );
    targetSlot.free = false;
    targetSlot.city_id = 'occupied_city';

    // 先让新玩家同意隐私，再打开 new_player_paused
    const newEnter = enterResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'wx-paused-new'),
      ),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-paused-new',
    );
    server.database.opsSwitches.set('new_player_paused', {
      key: 'new_player_paused',
      value: true,
      updated_at: BASE_TIME,
    });
    server.app.ops.invalidateSwitchCache();

    const pausedEnter = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-paused-new',
        ),
      ),
    );
    expect(pausedEnter.inviteOutcome?.status).toBe('slot_taken');
    expect(
      Array.from(server.database.slotOffers.values()).filter(
        (o) => o.player_id === newEnter.playerId,
      ),
    ).toHaveLength(0);

    // 已有在用城的老玩家热切前台传 hotInviteOnly=true，session_id 不变，原会话 session.resume 仍成功
    server.database.opsSwitches.set('new_player_paused', {
      key: 'new_player_paused',
      value: false,
      updated_at: BASE_TIME,
    });
    server.app.ops.invalidateSwitchCache();
    const oldPlayer = await createCityAtSlot(
      server,
      'wx-hot-old',
      '热切城',
      findRegionSlotByCoord(server.database, 'c_1_1', 3, 2).id,
    );
    const originalSessionId = server.database.cities.get(oldPlayer.cityId)?.session_id;
    expect(originalSessionId).toBe(oldPlayer.sessionId);

    const hotEnter = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'enter',
            protocolVersion: PROTOCOL_VERSION,
            inviteCode: invite.code,
            hotInviteOnly: true,
          },
          oldPlayer.openid,
        ),
      ),
    );
    expect(hotEnter.state).toBe('active_city');
    expect(hotEnter.sessionId).toBeUndefined();
    expect(hotEnter.inviteOutcome?.status).toBe('friend_requested');
    expect(server.database.cities.get(oldPlayer.cityId)?.session_id).toBe(originalSessionId);

    const resumed = sessionResumeResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'session.resume',
            protocolVersion: PROTOCOL_VERSION,
            cityId: oldPlayer.cityId,
            sessionId: originalSessionId,
            forceTakeover: false,
          },
          oldPlayer.openid,
        ),
      ),
    );
    expect(resumed.sessionId).toBe(originalSessionId);
  });

  it('world-preview：evaluatePlayerOffers 排除 held_for=invite 槽位，enforceHoldLimit 绝不释放邀请留位', async () => {
    const db = createMemoryDatabase();
    hydrateInitialCountry(db, BASE_TIME);
    const repo = createMemoryWorldRepository(db);
    const inviteSlot = findRegionSlotByCoord(db, 'c_1_1', 0, 0);
    const startSlot = findRegionSlotByCoord(db, 'c_1_1', 1, 0);

    inviteSlot.free = true;
    inviteSlot.held_by = 'p1';
    inviteSlot.held_until = BASE_TIME + 100_000;
    inviteSlot.held_for = 'invite';

    startSlot.free = true;
    startSlot.held_by = 'p1';
    startSlot.held_until = BASE_TIME + 100_000;
    startSlot.held_for = 'start';

    db.slotOffers.set('offer_old_invite_slot', {
      id: 'offer_old_invite_slot',
      player_id: 'p1',
      slot_id: inviteSlot.id,
      offered_at: BASE_TIME,
      expires_at: BASE_TIME + 100_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });
    db.slotOffers.set('offer_start_slot', {
      id: 'offer_start_slot',
      player_id: 'p1',
      slot_id: startSlot.id,
      offered_at: BASE_TIME + 100,
      expires_at: BASE_TIME + 100_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });

    const evalRes = await evaluatePlayerOffers(repo, 'p1', BASE_TIME + 1_000);
    expect(evalRes.validOffers.map((e) => e.slot.id)).toEqual([startSlot.id]);
    expect(evalRes.staleOffers.map((o) => o.id)).toEqual(['offer_old_invite_slot']);

    // 即使直接向 enforceHoldLimit 传入含 invite 槽的列表，也不会释放 invite 槽锁
    const invOffer = db.slotOffers.get('offer_old_invite_slot');
    const stOffer = db.slotOffers.get('offer_start_slot');
    if (!invOffer || !stOffer) throw new Error('missing offers');
    await enforceHoldLimit(
      repo,
      'p1',
      [
        { offer: stOffer, slot: { ...startSlot } },
        { offer: invOffer, slot: { ...inviteSlot } },
      ],
      BASE_TIME + 1_000,
      2,
    );
    expect(db.slots.get(inviteSlot.id)?.held_by).toBe('p1');
    expect(db.slots.get(inviteSlot.id)?.held_for).toBe('invite');
  });

  it('friend.request 并发竞态：写信途中对方已同意/合并，写信后复查立即补标站内信已解决且不残留未解决信', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const pA = await createCityAtSlot(
      server,
      'wx-race-a',
      '甲城',
      findRegionSlotByCoord(server.database, 'c_1_1', 0, 0).id,
    );
    const pB = await createCityAtSlot(
      server,
      'wx-race-b',
      '乙城',
      findRegionSlotByCoord(server.database, 'c_1_1', 1, 0).id,
    );

    // 拦截 findCityById：当 A 的 deliverFriendRequestMail 查询自身城市时，模拟 B 抢先调用 friend.request(A) 触发双向合并为 accepted
    const origFindCity = server.app.city.findCityById.bind(server.app.city);
    let triggeredRace = false;
    const findCitySpy = vi
      .spyOn(server.app.city, 'findCityById')
      .mockImplementation(async (cityId) => {
        const res = await origFindCity(cityId);
        if (!triggeredRace && cityId === pA.cityId) {
          triggeredRace = true;
          const pairId = makeOrderedPairId(pA.playerId, pB.playerId);
          const fDoc = server.database.friendships.get(pairId);
          if (fDoc) {
            fDoc.status = 'accepted';
            fDoc.decided_at = BASE_TIME + 50;
          }
        }
        return res;
      });

    unwrapOk(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: pB.playerId,
        },
        pA.openid,
      ),
    );
    findCitySpy.mockRestore();

    const mailId = makeFriendRequestMailId(pA.playerId, pB.playerId);
    const mail = server.database.mails.get(mailId);
    expect(mail?.resolved_at).toBe(BASE_TIME);
    expect(server.database.cityInboxes.get(pB.cityId)?.mail_version).toBe(1);
  });

  it('invite.create 并发：同格双写不覆写并幂等复用；第 3/4 留位并发确定性恰好 1 成功 1 报 HOLD_LIMIT_REACHED', async () => {
    const db = createMemoryDatabase();
    hydrateInitialCountry(db, BASE_TIME);
    const generatedCodes = ['INV000000001', 'INV000000002', 'INV00000000A', 'INV00000000B'];
    let codeIdx = 0;

    let gateFirstTwoCreates = 0;
    let releaseCreateBarrier: (() => void) | null = null;
    const createBarrier = new Promise<void>((resolve) => {
      releaseCreateBarrier = resolve;
    });

    const app = buildCustomApp({
      db,
      generateInviteCode: () => generatedCodes[codeIdx++] ?? `INV0000000${String(codeIdx)}`,
      wrapWorldRepo: (raw) => ({
        ...raw,
        async createInvitation(doc) {
          const ok = await raw.createInvitation(doc);
          if (doc.code === 'INV00000000A' || doc.code === 'INV00000000B') {
            gateFirstTwoCreates += 1;
            if (gateFirstTwoCreates === 2) {
              releaseCreateBarrier?.();
            }
            await createBarrier;
          }
          return ok;
        },
      }),
    });

    const caller = { openid: 'wx-conc', requestId: 'r-conc' };
    const enter = enterResultSchema.parse(
      unwrapOk(await app.handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller)),
    );
    await app.handle(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      caller,
    );
    const center = findRegionSlotByCoord(db, 'c_1_1', 1, 1);
    center.held_by = enter.playerId;
    center.held_until = BASE_TIME + 1_800_000;
    center.held_for = 'start';
    db.slotOffers.set('offer_conc', {
      id: 'offer_conc',
      player_id: enter.playerId,
      slot_id: center.id,
      offered_at: BASE_TIME,
      expires_at: BASE_TIME + 1_800_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });
    unwrapOk(
      await app.handle(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: center.id,
          name: '并发城',
        },
        caller,
      ),
    );

    const adj1 = findRegionSlotByCoord(db, 'c_1_1', 0, 0);
    const adj2 = findRegionSlotByCoord(db, 'c_1_1', 1, 0);
    const adj3 = findRegionSlotByCoord(db, 'c_1_1', 2, 1);
    const adj4 = findRegionSlotByCoord(db, 'c_1_1', 2, 2);

    // 先创建前 2 个邀请留位
    const inv1 = inviteCreateResultSchema.parse(
      unwrapOk(
        await app.handle(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj1.id },
          caller,
        ),
      ),
    );
    // 同一空位双端并发同时绕过预检进入 tryHoldSlot：一方成功锁格建码，另一方锁格失败后幂等复用
    const [race1, race2] = await Promise.all([
      app.handle(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj2.id },
        caller,
      ),
      app.handle(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj2.id },
        caller,
      ),
    ]);
    const raceResults = [race1, race2].map((r) => inviteCreateResultSchema.parse(unwrapOk(r)));
    expect(new Set(raceResults.map((r) => r.code)).size).toBe(1);
    expect(raceResults.filter((r) => r.reused)).toHaveLength(1);
    expect(raceResults.filter((r) => !r.reused)).toHaveLength(1);
    expect(
      Array.from(db.invitations.values()).filter((inv) => inv.target_slot_id === adj2.id),
    ).toHaveLength(1);

    // 同一空位再次调用不覆写、返回 reused=true
    const sameSlotReuse = inviteCreateResultSchema.parse(
      unwrapOk(
        await app.handle(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj1.id },
          caller,
        ),
      ),
    );
    expect(sameSlotReuse).toMatchObject({ reused: true, code: inv1.code });

    // 第 3/4 留位同时写入（利用屏障保证两者都在写后复核阶段同时看到 totalCount=4）
    const [res3, res4] = await Promise.all([
      app.handle(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj3.id },
        caller,
      ),
      app.handle(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj4.id },
        caller,
      ),
    ]);
    const okResponses = [res3, res4].filter((r) => r.ok);
    const errResponses = [res3, res4].filter((r) => !r.ok);
    expect(okResponses).toHaveLength(1);
    expect(errResponses).toHaveLength(1);
    expect(errResponses[0]).toMatchObject({ ok: false, code: 'HOLD_LIMIT_REACHED' });

    const winnerData = inviteCreateResultSchema.parse(okResponses[0]?.ok ? okResponses[0].data : 0);
    expect(winnerData.code).toBe('INV00000000A');
    expect(winnerData.activeHoldCount).toBe(3);
    expect(db.invitations.has('INV00000000A')).toBe(true);
    expect(db.invitations.has('INV00000000B')).toBe(false);
    expect(db.slots.get(adj3.id)?.held_by).toBe(enter.playerId);
    expect(db.slots.get(adj4.id)?.held_by).toBeNull();
  });

  it('world.regionMap 打开本地区时复用已查出的 16 个 slot，listSlotsByRegion 仅调用 1 次', async () => {
    const db = createMemoryDatabase();
    hydrateInitialCountry(db, BASE_TIME);
    const listSlotsSpy = vi.fn();
    const app = buildCustomApp({
      db,
      wrapWorldRepo: (raw) => ({
        ...raw,
        listSlotsByRegion(regionId) {
          listSlotsSpy(regionId);
          return raw.listSlotsByRegion(regionId);
        },
      }),
    });

    const caller = { openid: 'wx-perf', requestId: 'r-perf' };
    const enter = enterResultSchema.parse(
      unwrapOk(await app.handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller)),
    );
    await app.handle(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      caller,
    );
    const s = findRegionSlotByCoord(db, 'c_1_1', 1, 1);
    s.held_by = enter.playerId;
    s.held_until = BASE_TIME + 1_800_000;
    s.held_for = 'start';
    db.slotOffers.set('offer_perf', {
      id: 'offer_perf',
      player_id: enter.playerId,
      slot_id: s.id,
      offered_at: BASE_TIME,
      expires_at: BASE_TIME + 1_800_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });
    unwrapOk(
      await app.handle(
        { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: s.id, name: '单查城' },
        caller,
      ),
    );

    listSlotsSpy.mockClear();
    unwrapOk(
      await app.handle({ action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION }, caller),
    );
    expect(listSlotsSpy).toHaveBeenCalledTimes(1);
    expect(listSlotsSpy).toHaveBeenCalledWith('c_1_1');
  });
});
