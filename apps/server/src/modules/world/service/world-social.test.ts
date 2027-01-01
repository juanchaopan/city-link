import {
  buildViolatedCityDisplayName,
  cityCreateResultSchema,
  enterResultSchema,
  friendListResultSchema,
  friendRequestResultSchema,
  friendRespondResultSchema,
  inviteCreateResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  worldCountryMapResultSchema,
  worldRegionMapResultSchema,
  type GameResponse,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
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
import { createMemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTerrainStorage } from '../../../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createGameApp } from '../../../app';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { hydrateInitialCountry } from '../../../memory-initial-region';
import { DAY_MS, makeFriendRequestMailId, makeOrderedPairId } from '../../shared';

const BASE_TIME = 1_700_000_000_000;

function unwrapOk(res: GameResponse): unknown {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`expected ok, got ${res.code}`);
  return res.data;
}

async function setupPlayerWithCity(
  server: MemoryServer,
  openid: string,
  cityName: string,
  preferredSlotId: string,
) {
  const enterData = enterResultSchema.parse(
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
  const slot = server.database.slots.get(preferredSlotId);
  if (!slot) throw new Error(`missing slot ${preferredSlotId}`);
  slot.free = true;
  slot.held_by = enterData.playerId;
  slot.held_until = BASE_TIME + 1_800_000;
  slot.held_for = 'start';
  server.database.slotOffers.set(`offer_${enterData.playerId}_${preferredSlotId}`, {
    id: `offer_${enterData.playerId}_${preferredSlotId}`,
    player_id: enterData.playerId,
    slot_id: preferredSlotId,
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
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preferredSlotId,
          name: cityName,
        },
        openid,
      ),
    ),
  );
  return {
    openid,
    playerId: enterData.playerId,
    cityId: created.city.cityId,
    slotId: created.city.slotId,
    regionId: created.city.regionId,
  };
}

function findRegionSlotByCoord(server: MemoryServer, regionId: string, x: number, y: number) {
  for (const slot of server.database.slots.values()) {
    if (slot.region_id === regionId && slot.x === x && slot.y === y) return slot;
  }
  throw new Error(`missing slot (${String(x)},${String(y)}) in ${regionId}`);
}

function openRegionInMemory(server: MemoryServer, regionId: string, nowMs: number) {
  const region = server.database.regions.get(regionId);
  if (!region) throw new Error(`missing region ${regionId}`);
  region.state = 'open';
  region.opened_at = nowMs;
  for (const slot of server.database.slots.values()) {
    if (slot.region_id === regionId) {
      slot.terrain_ready = true;
      slot.terrain_file_id = `terrain/c1/v1/${slot.id}.bin.gz`;
      slot.free = slot.city_id === null;
    }
  }
}

function findRegionOneGatewayPair(server: MemoryServer) {
  for (const gw of server.database.gateways.values()) {
    const sa = server.database.slots.get(gw.slot_a);
    const sb = server.database.slots.get(gw.slot_b);
    if (!sa || !sb || sa.region_id === sb.region_id) continue;
    if (sa.region_id === 'c_1_1') return { mySlot: sa, otherSlot: sb };
    if (sb.region_id === 'c_1_1') return { mySlot: sb, otherSlot: sa };
  }
  throw new Error('missing gateway from c_1_1');
}

describe('邀请、留位共用上限与新老玩家分流（#40）', () => {
  it('本地区八邻可邀请、非相邻拒绝、满 3 报 HOLD_LIMIT_REACHED、本人已留格幂等复用且违规城名降级', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const centerSlot = findRegionSlotByCoord(server, 'c_1_1', 1, 1);
    const playerA = await setupPlayerWithCity(server, 'wx-a', '青川市', centerSlot.id);

    const farSlot = findRegionSlotByCoord(server, 'c_1_1', 3, 3);
    expect(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: farSlot.id },
        playerA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'SLOT_UNAVAILABLE' });

    const adj1 = findRegionSlotByCoord(server, 'c_1_1', 0, 0);
    const adj2 = findRegionSlotByCoord(server, 'c_1_1', 1, 0);
    const adj3 = findRegionSlotByCoord(server, 'c_1_1', 2, 1);
    const adj4 = findRegionSlotByCoord(server, 'c_1_1', 2, 2);

    const inv1 = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj1.id },
          playerA.openid,
        ),
      ),
    );
    expect(inv1.reused).toBe(false);
    expect(inv1.code).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(inv1.shareTitle).toBe('青川市邀请你来做邻居');
    expect(inv1.activeHoldCount).toBe(1);

    unwrapOk(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj2.id },
        playerA.openid,
      ),
    );
    unwrapOk(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj3.id },
        playerA.openid,
      ),
    );

    expect(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj4.id },
        playerA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'HOLD_LIMIT_REACHED' });

    const reused = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj1.id },
          playerA.openid,
        ),
      ),
    );
    expect(reused).toMatchObject({ reused: true, code: inv1.code, activeHoldCount: 3 });

    const cityDoc = server.database.cities.get(playerA.cityId);
    const playerDoc = server.database.players.get(playerA.playerId);
    if (!cityDoc || !playerDoc) throw new Error('missing docs');
    cityDoc.name_status = 'violated';
    const violatedReuse = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: adj1.id },
          playerA.openid,
        ),
      ),
    );
    expect(violatedReuse.shareTitle).toBe(
      `${buildViolatedCityDisplayName(playerDoc.avatar_id)}邀请你来做邻居`,
    );
  });

  it('邀请码碰撞重试最多 3 次；全部碰撞报 INTERNAL 并回滚释放目标格留位', async () => {
    const db = createMemoryDatabase();
    hydrateInitialCountry(db, BASE_TIME);
    const codes = ['DupCode00001', 'DupCode00001', 'DupCode00001', 'DupCode00001'];
    let idx = 0;
    const app = createGameApp({
      now: () => BASE_TIME,
      generateId: createMemoryIdGenerator('col'),
      generateInviteCode: () => codes[idx++] ?? 'DupCode00001',
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(db),
      terrainStorage: createMemoryTerrainStorage(db),
      verifiedStorage: createMemoryVerifiedStorage(db),
      worldRepository: createMemoryWorldRepository(db),
      cityRepository: createMemoryCityRepository(db),
      tradeRepository: createMemoryTradeRepository(db),
      jobRepository: createMemoryJobQueueRepository(db),
      switchRepository: createMemoryOpsSwitchRepository(db),
      mailRepository: createMemoryMailRepository(db),
    });

    const caller = { openid: 'wx-col', requestId: 'r-1' };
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
    const preview = unwrapOk(
      await app.handle({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, caller),
    ) as { current: { slotId: string } };
    unwrapOk(
      await app.handle(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview.current.slotId,
          name: '碰撞城',
        },
        caller,
      ),
    );
    const mySlot = db.slots.get(preview.current.slotId);
    const target = Array.from(db.slots.values()).find(
      (s) =>
        s.region_id === 'c_1_1' &&
        s.free &&
        mySlot &&
        Math.max(Math.abs(s.x - mySlot.x), Math.abs(s.y - mySlot.y)) === 1,
    );
    if (!target) throw new Error('missing adjacent target');

    // 预先占住碰撞短码
    db.invitations.set('DupCode00001', {
      id: 'DupCode00001',
      code: 'DupCode00001',
      inviter_player_id: 'other',
      inviter_city_id: 'other_1',
      target_slot_id: 'other_slot',
      created_at: BASE_TIME,
      expires_at: BASE_TIME + 100_000,
      used_by: null,
      used_at: null,
      revoked: false,
    });

    const res = await app.handle(
      { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: target.id },
      caller,
    );
    expect(res).toMatchObject({ ok: false, code: 'INTERNAL' });
    // 确认回滚释放了 target 的留位，未泄漏占格
    expect(db.slots.get(target.id)?.held_by).toBeNull();
    expect(enter.playerId).toBeTruthy();
  });

  it('跨地区口岸：对面未开放拒绝，开放后允许邀请且 regionMap 返回 crossRegionInviteSlots', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const { mySlot, otherSlot } = findRegionOneGatewayPair(server);
    const player = await setupPlayerWithCity(server, 'wx-gw', '口岸城', mySlot.id);

    expect(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: otherSlot.id },
        player.openid,
      ),
    ).toMatchObject({ ok: false, code: 'SLOT_UNAVAILABLE' });

    const mapBefore = worldRegionMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION },
          player.openid,
        ),
      ),
    );
    expect(mapBefore.crossRegionInviteSlots).toEqual([]);

    openRegionInMemory(server, otherSlot.region_id, BASE_TIME);
    const mapOpen = worldRegionMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION },
          player.openid,
        ),
      ),
    );
    expect(mapOpen.crossRegionInviteSlots[0]).toMatchObject({
      slotId: otherSlot.id,
      regionId: otherSlot.region_id,
      canInvite: true,
    });

    const parsedCross = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'invite.create',
            protocolVersion: PROTOCOL_VERSION,
            targetSlotId: otherSlot.id,
          },
          player.openid,
        ),
      ),
    );
    const mapAfter = worldRegionMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION },
          player.openid,
        ),
      ),
    );
    expect(mapAfter.crossRegionInviteSlots[0]).toMatchObject({
      slotId: otherSlot.id,
      canInvite: false,
      inviteHold: { isSelf: true, code: parsedCross.code },
    });
  });

  it('未指定 targetSlotId 按 order_key 选最小空位、全已留位时复用剩期最长卡片、全被占报 NO_ADJACENT_FREE_SLOT', async () => {
    let nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });

    const corner = findRegionSlotByCoord(server, 'c_1_1', 0, 0);
    const p = await setupPlayerWithCity(server, 'wx-corner', '角城', corner.id);
    const neighbors = [
      findRegionSlotByCoord(server, 'c_1_1', 1, 0),
      findRegionSlotByCoord(server, 'c_1_1', 0, 1),
      findRegionSlotByCoord(server, 'c_1_1', 1, 1),
    ].sort((a, b) => a.order_key - b.order_key);

    const r1 = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'invite.create', protocolVersion: PROTOCOL_VERSION }, p.openid),
      ),
    );
    expect(r1.targetSlotId).toBe(neighbors[0]?.id);

    for (const s of neighbors.slice(1)) {
      s.free = false;
      s.city_id = 'other_city';
    }
    nowMs += 10_000;
    const rReuse = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'invite.create', protocolVersion: PROTOCOL_VERSION }, p.openid),
      ),
    );
    expect(rReuse).toMatchObject({ reused: true, targetSlotId: neighbors[0]?.id });

    const n0 = neighbors[0];
    if (!n0) throw new Error('missing neighbor');
    n0.free = false;
    n0.city_id = 'taken_city';
    expect(
      await server.call({ action: 'invite.create', protocolVersion: PROTOCOL_VERSION }, p.openid),
    ).toMatchObject({ ok: false, code: 'NO_ADJACENT_FREE_SLOT' });
  });

  it('留位上限合并计数：老玩家带 2 个有效邀请留位开新城预览/换位置，仅淘汰最早 slot_offer，绝不撤销邀请留位', async () => {
    let nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });

    const center = findRegionSlotByCoord(server, 'c_1_1', 1, 1);
    const p = await setupPlayerWithCity(server, 'wx-hold-mix', '旧城', center.id);
    const invSlot1 = findRegionSlotByCoord(server, 'c_1_1', 0, 0);
    const invSlot2 = findRegionSlotByCoord(server, 'c_1_1', 1, 0);

    unwrapOk(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: invSlot1.id },
        p.openid,
      ),
    );
    unwrapOk(
      await server.call(
        { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: invSlot2.id },
        p.openid,
      ),
    );

    const pDoc = server.database.players.get(p.playerId);
    const cDoc = server.database.cities.get(p.cityId);
    if (!pDoc || !cDoc) throw new Error('missing docs');
    cDoc.status = 'history';
    cDoc.ended_at = nowMs;
    cDoc.end_seen_at = nowMs;
    pDoc.city_id = null;
    center.free = true;
    center.city_id = null;

    nowMs += 5_000;
    const prev1 = unwrapOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, p.openid),
    ) as { current: { slotId: string } };
    const offerSlot1 = prev1.current.slotId;
    expect(offerSlot1).not.toBe(invSlot1.id);
    expect(offerSlot1).not.toBe(invSlot2.id);

    nowMs += 5_000;
    const reroll = await server.app.world.rerollSlot({
      player: pDoc,
      currentSlotId: offerSlot1,
      newPlayerPaused: false,
      previousCityName: '旧城',
      isNewCity: true,
    });
    expect(reroll.current.slotId).not.toBe(offerSlot1);
    expect(reroll.recentOffers).toHaveLength(1);
    expect(server.database.slots.get(offerSlot1)?.held_by).toBeNull();
    expect(server.database.slots.get(invSlot1.id)?.held_by).toBe(p.playerId);
    expect(server.database.slots.get(invSlot1.id)?.held_for).toBe('invite');
    expect(server.database.slots.get(invSlot2.id)?.held_by).toBe(p.playerId);
    expect(server.database.slots.get(invSlot2.id)?.held_for).toBe('invite');
  });

  it('新玩家带有效邀请码直达 A2 并入住自动成为好友；名字被拒不消耗邀请；防伪造 slotId；并发抢卡降级顺序分配', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const center = findRegionSlotByCoord(server, 'c_1_1', 1, 1);
    const inviter = await setupPlayerWithCity(server, 'wx-inviter', '星澜港', center.id);
    const targetSlot = findRegionSlotByCoord(server, 'c_1_1', 1, 0);
    const otherFreeSlot = findRegionSlotByCoord(server, 'c_1_1', 3, 3);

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

    const enterB = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-new-b',
        ),
      ),
    );
    const enterC = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-new-c',
        ),
      ),
    );
    expect(enterB.inviteOutcome).toMatchObject({
      status: 'reserved',
      inviterPlayerId: inviter.playerId,
      inviterDisplayName: '星澜港',
      targetSlotId: targetSlot.id,
      inviteCode: invite.code,
    });
    expect(enterB.invitedSlot?.slotId).toBe(targetSlot.id);
    expect(enterC.inviteOutcome?.status).toBe('reserved');

    for (const openid of ['wx-new-b', 'wx-new-c']) {
      await server.call(
        {
          action: 'privacy.agree',
          protocolVersion: PROTOCOL_VERSION,
          version: REQUIRED_PRIVACY_VERSION,
        },
        openid,
      );
    }

    // 防伪造 slotId
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: otherFreeSlot.id,
          name: '伪造城',
          inviteCode: invite.code,
        },
        'wx-new-b',
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 内容安全拒绝名字绝不提前消耗邀请码
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: targetSlot.id,
          name: '违规测试名',
          inviteCode: invite.code,
        },
        'wx-new-b',
      ),
    ).toMatchObject({ ok: false, code: 'NAME_REJECTED' });
    expect(server.database.invitations.get(invite.code)?.used_by).toBeNull();

    // B、C 并发抢同一张邀请卡
    const [resB, resC] = await Promise.all([
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: targetSlot.id,
          name: '临江城',
          inviteCode: invite.code,
        },
        'wx-new-b',
      ),
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: targetSlot.id,
          name: '云溪市',
          inviteCode: invite.code,
        },
        'wx-new-c',
      ),
    ]);
    const createdB = cityCreateResultSchema.parse(unwrapOk(resB));
    const createdC = cityCreateResultSchema.parse(unwrapOk(resC));
    const winner = createdB.city.slotId === targetSlot.id ? createdB : createdC;
    const runnerUp = createdB.city.slotId === targetSlot.id ? createdC : createdB;
    expect(winner.city.slotId).toBe(targetSlot.id);
    expect(winner.replacedTaken).toBeUndefined();
    expect(runnerUp.city.slotId).not.toBe(targetSlot.id);
    expect(runnerUp.replacedTaken).toBe(true);

    const winnerPlayerId = winner === createdB ? enterB.playerId : enterC.playerId;
    const friends = friendListResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'friend.list', protocolVersion: PROTOCOL_VERSION },
          inviter.openid,
        ),
      ),
    ).friends;
    expect(friends.map((f) => f.playerId)).toEqual([winnerPlayerId]);

    // 已被消费的邀请码对新玩家 D 返回 expired_or_invalid，且不可绕过 slot_offer
    const enterD = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-new-d',
        ),
      ),
    );
    expect(enterD.inviteOutcome?.status).toBe('expired_or_invalid');
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-new-d',
    );
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: otherFreeSlot.id,
          name: '绕过城',
          inviteCode: invite.code,
        },
        'wx-new-d',
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('目标格已被他人占走时 enter 返回 slot_taken 并分配替补留位；已注册玩家点卡自动发好友申请且不迁城', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const center = findRegionSlotByCoord(server, 'c_1_1', 1, 1);
    const inviter = await setupPlayerWithCity(server, 'wx-i2', '青川市', center.id);
    const targetSlot = findRegionSlotByCoord(server, 'c_1_1', 0, 1);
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
    targetSlot.city_id = 'third_party_city';

    const parsedE = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-new-e',
        ),
      ),
    );
    expect(parsedE.inviteOutcome?.status).toBe('slot_taken');
    expect(parsedE.invitedSlot).toBeUndefined();
    // 未同意隐私前不预分配替补留位
    expect(
      Array.from(server.database.slotOffers.values()).filter(
        (o) => o.player_id === parsedE.playerId,
      ),
    ).toHaveLength(0);

    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'wx-new-e',
    );
    // 同意隐私后再带邀请码 enter 才预分配 replaced_taken 替补留位
    const parsedEAfterAgree = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          'wx-new-e',
        ),
      ),
    );
    expect(parsedEAfterAgree.inviteOutcome?.status).toBe('slot_taken');
    const previewE = unwrapOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, 'wx-new-e'),
    ) as { previousSlotTaken: boolean; current: { slotId: string } };
    expect(previewE.previousSlotTaken).toBe(true);
    unwrapOk(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: previewE.current.slotId,
          name: '候补城',
          inviteCode: invite.code,
        },
        'wx-new-e',
      ),
    );
    expect(
      server.database.friendships.get(makeOrderedPairId(inviter.playerId, parsedE.playerId))
        ?.status,
    ).toBe('accepted');

    // 本人点自己卡片 -> self_invite
    const selfEnter = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          inviter.openid,
        ),
      ),
    );
    expect(selfEnter.inviteOutcome?.status).toBe('self_invite');

    // 老玩家点开卡片 -> 不迁城，发好友申请；被拒后再点 -> cooldown
    const oldSlot = findRegionSlotByCoord(server, 'c_1_1', 3, 2);
    const oldPlayer = await setupPlayerWithCity(server, 'wx-old-f', '老城', oldSlot.id);
    const parsedOld = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          oldPlayer.openid,
        ),
      ),
    );
    expect(parsedOld.state).toBe('active_city');
    expect(parsedOld.city?.slotId).toBe(oldSlot.id);
    expect(parsedOld.inviteOutcome).toMatchObject({
      status: 'friend_requested',
      inviterPlayerId: inviter.playerId,
    });

    unwrapOk(
      await server.call(
        {
          action: 'friend.respond',
          protocolVersion: PROTOCOL_VERSION,
          requesterPlayerId: oldPlayer.playerId,
          accept: false,
        },
        inviter.openid,
      ),
    );
    const parsedCool = enterResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: invite.code },
          oldPlayer.openid,
        ),
      ),
    );
    expect(parsedCool.inviteOutcome).toMatchObject({ status: 'cooldown', cooldownDaysLeft: 7 });
  });
});

describe('好友申请、审批、7 天冷却、双向合并与好友列表（#40）', () => {
  it('拒绝 7 天冷却、7 天后原地更新站内信、申请人不可自批（FORBIDDEN）', async () => {
    let nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });
    const pA = await setupPlayerWithCity(
      server,
      'wx-fa',
      '甲城',
      findRegionSlotByCoord(server, 'c_1_1', 0, 0).id,
    );
    const pB = await setupPlayerWithCity(
      server,
      'wx-fb',
      '乙城',
      findRegionSlotByCoord(server, 'c_1_1', 1, 0).id,
    );

    expect(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: pA.playerId,
        },
        pA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(
      await server.call(
        { action: 'friend.request', protocolVersion: PROTOCOL_VERSION, targetPlayerId: 'nobody' },
        pA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const req1 = friendRequestResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'friend.request',
            protocolVersion: PROTOCOL_VERSION,
            targetPlayerId: pB.playerId,
          },
          pA.openid,
        ),
      ),
    );
    expect(req1.friendStatus).toBe('pending_sent');

    const mailId = makeFriendRequestMailId(pA.playerId, pB.playerId);
    expect(server.database.mails.get(mailId)?.payload).toMatchObject({
      requesterPlayerId: pA.playerId,
      fromPlayerId: pA.playerId,
      cityName: '甲城',
    });
    expect(server.database.cityInboxes.get(pB.cityId)?.mail_version).toBe(1);

    // 申请人不可自己同意自己的申请
    expect(
      await server.call(
        {
          action: 'friend.respond',
          protocolVersion: PROTOCOL_VERSION,
          requesterPlayerId: pB.playerId,
          accept: true,
        },
        pA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const rejectRes = friendRespondResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'friend.respond',
            protocolVersion: PROTOCOL_VERSION,
            requesterPlayerId: pA.playerId,
            accept: false,
          },
          pB.openid,
        ),
      ),
    );
    expect(rejectRes).toMatchObject({ friendStatus: 'none', mailVersion: 2 });
    expect(server.database.mails.get(mailId)?.resolved_at).toBe(nowMs);

    // 冷却期内拒绝重申，满 7 天后原地覆盖同一封站内信并可同意
    nowMs += 3 * DAY_MS;
    expect(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: pB.playerId,
        },
        pA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FRIEND_REQUEST_COOLDOWN' });

    nowMs += 5 * DAY_MS;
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
    expect(server.database.mails.get(mailId)?.resolved_at).toBeNull();
    const bFriendMails = Array.from(server.database.mails.values()).filter(
      (m) => m.player_id === pB.playerId && m.kind === 'friend_request',
    );
    expect(bFriendMails).toHaveLength(1);

    const acceptRes = friendRespondResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'friend.respond',
            protocolVersion: PROTOCOL_VERSION,
            requesterPlayerId: pA.playerId,
            accept: true,
            mailId,
          },
          pB.openid,
        ),
      ),
    );
    expect(acceptRes.friendStatus).toBe('accepted');
  });

  it('双向互发申请自动合并为好友并解决待处理信；friend.list 过滤注销账号且不含资金', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const pA = await setupPlayerWithCity(
      server,
      'wx-ma',
      '甲城',
      findRegionSlotByCoord(server, 'c_1_1', 0, 0).id,
    );
    const pB = await setupPlayerWithCity(
      server,
      'wx-mb',
      '乙城',
      findRegionSlotByCoord(server, 'c_1_1', 1, 0).id,
    );
    const pC = await setupPlayerWithCity(
      server,
      'wx-mc',
      '丙城',
      findRegionSlotByCoord(server, 'c_1_1', 2, 0).id,
    );

    // A、B 双向互申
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
    const mailAB = makeFriendRequestMailId(pA.playerId, pB.playerId);
    const merged = friendRequestResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'friend.request',
            protocolVersion: PROTOCOL_VERSION,
            targetPlayerId: pA.playerId,
          },
          pB.openid,
        ),
      ),
    );
    expect(merged.friendStatus).toBe('accepted');
    expect(server.database.mails.get(mailAB)?.resolved_at).toBe(BASE_TIME);

    // A、C 成为好友后将 C 标为 deleting
    unwrapOk(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: pC.playerId,
        },
        pA.openid,
      ),
    );
    unwrapOk(
      await server.call(
        {
          action: 'friend.respond',
          protocolVersion: PROTOCOL_VERSION,
          requesterPlayerId: pA.playerId,
          accept: true,
        },
        pC.openid,
      ),
    );
    const pCDoc = server.database.players.get(pC.playerId);
    if (pCDoc) pCDoc.status = 'deleting';

    const list = friendListResultSchema.parse(
      unwrapOk(
        await server.call({ action: 'friend.list', protocolVersion: PROTOCOL_VERSION }, pA.openid),
      ),
    );
    expect(list.friends).toHaveLength(1);
    expect(list.friends[0]?.playerId).toBe(pB.playerId);
    expect(list.friends[0]?.currentCity?.cityId).toBe(pB.cityId);
    expect(JSON.stringify(list)).not.toContain('money');
  });
});

describe('地区地图与全国地图（#40）', () => {
  it('world.regionMap：仅双向接通的高速/铁路画线、不向他人泄露邀请码、含河网与留位计数；world.countryMap 返回已开放地区与口岸', async () => {
    const server = createMemoryServer({ now: () => BASE_TIME });
    const s00 = findRegionSlotByCoord(server, 'c_1_1', 0, 0);
    const s10 = findRegionSlotByCoord(server, 'c_1_1', 1, 0);
    const s01 = findRegionSlotByCoord(server, 'c_1_1', 0, 1);
    const pA = await setupPlayerWithCity(server, 'wx-map-a', '甲市', s00.id);
    const pB = await setupPlayerWithCity(server, 'wx-map-b', '乙市', s10.id);

    const invite = inviteCreateResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: s01.id },
          pA.openid,
        ),
      ),
    );

    const pairId = makeOrderedPairId(s00.id, s10.id);
    const aFirst = s00.id < s10.id;
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: aFirst ? s00.id : s10.id,
      slot_b: aFirst ? s10.id : s00.id,
      region_a: 'c_1_1',
      region_b: 'c_1_1',
      city_a: aFirst ? pA.cityId : pB.cityId,
      city_b: aFirst ? pB.cityId : pA.cityId,
      version: 1,
      ports: {
        highway: {
          cell: 120,
          ever_connected: true,
          side_a: { head: 'highway', matched: true, state: 'connected' },
          side_b: { head: 'highway', matched: true, state: 'connected' },
        },
        rail: {
          cell: 150,
          side_a: { head: 'rail', matched: true, state: 'connected' },
          side_b: { head: 'none', matched: false, state: 'waiting' },
        },
      },
    });

    const mapA = worldRegionMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION },
          pA.openid,
        ),
      ),
    );
    expect(mapA.slots).toHaveLength(16);
    expect(mapA.activeHoldCount).toBe(1);
    expect(mapA.maxHoldCount).toBe(BALANCE_CONFIG_V1.map.worldRules.maxSlotHoldsPerPlayer);
    expect(mapA.slots.find((s) => s.slotId === s01.id)?.inviteHold).toEqual({
      isSelf: true,
      expiresAt: invite.expiresAt,
      code: invite.code,
    });
    expect(mapA.links.some((l) => l.kind === 'highway')).toBe(true);
    expect(mapA.links.some((l) => l.kind === 'rail')).toBe(false);
    expect(mapA.links.some((l) => l.kind === 'river')).toBe(true);

    // 他人看不到邀请码 code
    const mapB = worldRegionMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION },
          pB.openid,
        ),
      ),
    );
    expect(mapB.slots.find((s) => s.slotId === s01.id)?.inviteHold).toEqual({
      isSelf: false,
      expiresAt: invite.expiresAt,
    });

    expect(
      await server.call(
        { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION, regionId: 'c_1_2' },
        pA.openid,
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const country1 = worldCountryMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.countryMap', protocolVersion: PROTOCOL_VERSION },
          pA.openid,
        ),
      ),
    );
    expect(country1.regions).toHaveLength(1);
    expect(country1.regions[0]?.isSelfRegion).toBe(true);
    expect(country1.gateways).toHaveLength(0);

    for (const rId of ['c_1_2', 'c_1_3', 'c_1_4']) openRegionInMemory(server, rId, BASE_TIME);
    const countryAll = worldCountryMapResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'world.countryMap', protocolVersion: PROTOCOL_VERSION },
          pA.openid,
        ),
      ),
    );
    expect(countryAll.regions).toHaveLength(4);
    expect(countryAll.gateways.length).toBeGreaterThan(0);
    expect(countryAll.riverPaths.length).toBeGreaterThan(0);
  });
});
