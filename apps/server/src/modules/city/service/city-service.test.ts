import {
  buildFallbackCityName,
  cityCreateResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  sessionResumeResultSchema,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';

async function enterAndAgree(server: MemoryServer, openid: string): Promise<string> {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(enterRes.ok).toBe(true);
  if (!enterRes.ok) throw new Error('enter failed');
  const enterData = enterResultSchema.parse(enterRes.data);

  const agreeRes = await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  expect(agreeRes.ok).toBe(true);
  return enterData.playerId;
}

async function enterAgreeAndPreview(
  server: MemoryServer,
  openid: string,
): Promise<{ playerId: string; slotId: string }> {
  const playerId = await enterAndAgree(server, openid);
  const previewRes = await server.call(
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(previewRes.ok).toBe(true);
  if (!previewRes.ok) throw new Error('slot.preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;
  return { playerId, slotId };
}

function simulateCityEndedToHistory(
  server: MemoryServer,
  ids: { playerId: string; cityId: string; slotId: string },
  endedAt: number,
): void {
  const pDoc = server.database.players.get(ids.playerId);
  const cDoc = server.database.cities.get(ids.cityId);
  const sDoc = server.database.slots.get(ids.slotId);
  if (pDoc) pDoc.city_id = null;
  if (sDoc) {
    sDoc.free = true;
    sDoc.city_id = null;
  }
  if (cDoc) {
    cDoc.status = 'history';
    cDoc.end_reason = 'inactive_30d';
    cDoc.ended_at = endedAt;
    cDoc.end_seen_at = null;
  }
}

describe('城市服务：取名校验、并发开新城事务、双设备会话、K1 结束流转与入住任务', () => {
  it('校验城市名 12/13 字素、组合表情按 1 字计、内容安全拒审与服务不可用降级默认名', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    const { slotId: slot1 } = await enterAgreeAndPreview(server, 'openid-name-1');

    for (const badName of ['   ', '青川\n市', '一二三四五六七八九十十一二', '👨‍👩‍👧‍👦'.repeat(13)]) {
      const res = await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: slot1,
          name: badName,
        },
        'openid-name-1',
      );
      expect(res).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }

    const rejected = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: slot1,
        name: '违规测试名',
      },
      'openid-name-1',
    );
    expect(rejected).toMatchObject({ ok: false, code: 'NAME_REJECTED' });

    const emojiName = `${'👨‍👩‍👧‍👦'.repeat(6)}${'🇨🇳'.repeat(6)}`;
    const okEmoji = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: slot1,
        name: emojiName,
      },
      'openid-name-1',
    );
    expect(okEmoji.ok).toBe(true);
    if (!okEmoji.ok) return;
    expect(cityCreateResultSchema.parse(okEmoji.data).city.name).toBe(emojiName);

    server.setModerationMode('unavailable');
    const a = await enterAgreeAndPreview(server, 'openid-fallback-a');
    const b = await enterAgreeAndPreview(server, 'openid-fallback-b');
    const vet = await enterAgreeAndPreview(server, 'openid-veteran');
    const veteranDoc = server.database.players.get(vet.playerId);
    if (veteranDoc) {
      veteranDoc.nickname = '明月清风规划局超级长名字';
      veteranDoc.name_status = 'approved';
    }

    const fbA = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: a.slotId,
        name: '望海城',
      },
      'openid-fallback-a',
    );
    const fbB = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: b.slotId,
        name: '望海城',
      },
      'openid-fallback-b',
    );
    const fbVet = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: vet.slotId,
        name: '望海城',
      },
      'openid-veteran',
    );

    expect(fbA.ok && fbB.ok && fbVet.ok).toBe(true);
    if (!fbA.ok || !fbB.ok || !fbVet.ok) return;
    const dA = cityCreateResultSchema.parse(fbA.data);
    const dB = cityCreateResultSchema.parse(fbB.data);
    const dVet = cityCreateResultSchema.parse(fbVet.data);

    expect(dA.usedDefaultName).toBe(true);
    expect(dA.city.nameStatus).toBe('default');
    expect(dA.city.name).toBe(buildFallbackCityName({ playerId: a.playerId }));
    expect(dB.city.name).toBe(buildFallbackCityName({ playerId: b.playerId }));
    expect(dA.city.name).not.toBe(dB.city.name);
    expect(dVet.city.name).toBe('明月清风规划局超级的城市');
    expect(dVet.city.nameStatus).toBe('default');
  });

  it('7 文档开新城事务：city.money=0、开局 credit seq=1 为 3,500,000 分、保护期 3 天', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const { playerId, slotId } = await enterAgreeAndPreview(server, 'openid-tx-7');

    const res = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: '青川市' },
      'openid-tx-7',
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const created = cityCreateResultSchema.parse(res.data);
    const cityId = created.city.cityId;

    expect(created.alreadyCreated).toBe(false);
    expect(created.city.money).toBe(0);
    expect(created.city.level).toBe(1);
    expect(created.city.xp).toBe(0);
    expect(created.city.creditsApplied).toBe(0);
    expect(created.city.protectedUntil).toBe(
      nowMs + BALANCE_CONFIG_V1.time.newCityProtectionDays * 86_400_000,
    );
    expect(created.city.pendingCredits).toHaveLength(1);
    expect(created.city.pendingCredits[0]).toMatchObject({
      id: `opening:${cityId}`,
      seq: 1,
      source: 'opening',
      sourceId: cityId,
      amount: BALANCE_CONFIG_V1.money.startingMoney,
    });

    expect(server.database.slots.get(slotId)).toMatchObject({ free: false, city_id: cityId });
    expect(server.database.players.get(playerId)).toMatchObject({
      city_id: cityId,
      city_count: 1,
      nickname: '青川市',
      name_status: 'approved',
    });
    expect(server.database.cities.get(cityId)?.money).toBe(0);
    expect(server.database.citySummaries.has(cityId)).toBe(true);
    expect(server.database.cityInboxes.get(cityId)).toMatchObject({
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
    });
    expect(server.database.creditCounters.get(cityId)).toMatchObject({ next_seq: 2 });
    expect(server.database.credits.get(`opening:${cityId}`)?.amount).toBe(3_500_000);
  });

  it('越权挑地被拒绝：city.create 传入未分配或已作废的 slotId 返回 NOT_FOUND 且不调内容安全、不换位', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    const playerId = await enterAndAgree(server, 'openid-picker');

    // 从未调用 slot.preview，直接传入任意 slotId + 违规名：必须先报 NOT_FOUND（证明未调内容安全）
    const res = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_16',
        name: '违规测试名',
      },
      'openid-picker',
    );
    expect(res).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    // 不得触发 allocateReplacementSlot 为攻击者建立任何留位
    const offers = Array.from(server.database.slotOffers.values()).filter(
      (o) => o.player_id === playerId,
    );
    expect(offers).toHaveLength(0);
  });

  it('两名玩家合法持有同一留位（先到期后被他人接管）：失败方作废旧留位、返回 SLOT_TAKEN 并自动换位', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const racer1 = await enterAgreeAndPreview(server, 'openid-racer-1');
    expect(racer1.slotId).toBe('c_1_1_1');

    // 玩家 1 的 30 分钟留位过期（但 slot_offer 尚未作废），玩家 2 预览拿到同一 c_1_1_1
    nowMs += BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000 + 1_000;
    const racer2 = await enterAgreeAndPreview(server, 'openid-racer-2');
    expect(racer2.slotId).toBe('c_1_1_1');

    const [res1, res2] = await Promise.all([
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: 'c_1_1_1',
          name: '甲城',
        },
        'openid-racer-1',
      ),
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: 'c_1_1_1',
          name: '乙城',
        },
        'openid-racer-2',
      ),
    ]);

    expect(res1).toMatchObject({ ok: false, code: 'SLOT_TAKEN' });
    expect(res2.ok).toBe(true);

    // 玩家 1 的旧 c_1_1_1 offer 已被作废，且已获分下一个空位 c_1_1_2
    const oldOffer = Array.from(server.database.slotOffers.values()).find(
      (o) => o.player_id === racer1.playerId && o.slot_id === 'c_1_1_1',
    );
    expect(oldOffer?.invalidated).toBe(true);

    const nextPreviewRes = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-racer-1',
    );
    expect(nextPreviewRes.ok).toBe(true);
    if (!nextPreviewRes.ok) return;
    const nextPreview = slotPreviewResultSchema.parse(nextPreviewRes.data);
    expect(nextPreview.previousSlotTaken).toBe(true);
    expect(nextPreview.current.slotId).toBe('c_1_1_2');
  });

  it('同一账号双设备并发 enter 与并发 city.create：仅建 1 个玩家与 1 座城，另一台以 alreadyCreated=true 进入', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });

    const [e1, e2] = await Promise.all([
      server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'openid-dual'),
      server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'openid-dual'),
    ]);
    expect(e1.ok && e2.ok).toBe(true);
    if (!e1.ok || !e2.ok) return;
    expect(enterResultSchema.parse(e1.data).playerId).toBe(
      enterResultSchema.parse(e2.data).playerId,
    );
    expect(server.database.players.size).toBe(1);

    const { slotId } = await enterAgreeAndPreview(server, 'openid-dual');

    const [c1, c2] = await Promise.all([
      server.call(
        { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: '双端城' },
        'openid-dual',
      ),
      server.call(
        { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: '双端城' },
        'openid-dual',
      ),
    ]);
    expect(c1.ok && c2.ok).toBe(true);
    if (!c1.ok || !c2.ok) return;

    const d1 = cityCreateResultSchema.parse(c1.data);
    const d2 = cityCreateResultSchema.parse(c2.data);
    expect(d1.city.cityId).toBe(d2.city.cityId);
    expect(server.database.cities.size).toBe(1);
    expect([d1.alreadyCreated, d2.alreadyCreated].sort()).toEqual([false, true]);
  });

  it('账号受限、隐私版本未同意、新玩家暂缓、跨玩家会话与已结束城市校验全覆盖', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    const a = await enterAgreeAndPreview(server, 'openid-sec-a');
    await enterAndAgree(server, 'openid-sec-b');

    // new_player_paused 打开时拒绝 city.create
    server.setOpsSwitch('new_player_paused', true);
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: a.slotId,
          name: '暂缓城',
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'NEW_PLAYER_PAUSED' });
    server.setOpsSwitch('new_player_paused', false);

    // 正常建城
    const createdRes = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: a.slotId,
        name: '安全城',
      },
      'openid-sec-a',
    );
    expect(createdRes.ok).toBe(true);
    if (!createdRes.ok) return;
    const created = cityCreateResultSchema.parse(createdRes.data);

    // 玩家 B 访问玩家 A 的城市 session.resume -> NOT_FOUND
    expect(
      await server.call(
        {
          action: 'session.resume',
          protocolVersion: PROTOCOL_VERSION,
          cityId: created.city.cityId,
          sessionId: created.sessionId,
          forceTakeover: true,
        },
        'openid-sec-b',
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 已有城的玩家被限制后，city.create（即使 city_id 非空）与 session.resume 均返回 ACCOUNT_RESTRICTED
    const playerA = server.database.players.get(a.playerId);
    if (playerA) playerA.status = 'restricted';
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: a.slotId,
          name: '安全城',
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
    expect(
      await server.call(
        {
          action: 'session.resume',
          protocolVersion: PROTOCOL_VERSION,
          cityId: created.city.cityId,
          sessionId: created.sessionId,
          forceTakeover: false,
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });

    // 隐私版本过期/未同意时，city.create（即使 city_id 非空）与 session.resume 均返回 BAD_REQUEST
    if (playerA) {
      playerA.status = 'active';
      playerA.privacy_version = 0;
    }
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: a.slotId,
          name: '安全城',
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(
      await server.call(
        {
          action: 'session.resume',
          protocolVersion: PROTOCOL_VERSION,
          cityId: created.city.cityId,
          sessionId: created.sessionId,
          forceTakeover: false,
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 恢复隐私版本，将城市置为 ending：session.resume 与 city.create 均返回 CITY_ENDED
    if (playerA) playerA.privacy_version = REQUIRED_PRIVACY_VERSION;
    const cityDoc = server.database.cities.get(created.city.cityId);
    if (cityDoc) cityDoc.status = 'ending';
    expect(
      await server.call(
        {
          action: 'session.resume',
          protocolVersion: PROTOCOL_VERSION,
          cityId: created.city.cityId,
          sessionId: created.sessionId,
          forceTakeover: true,
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: a.slotId,
          name: '安全城',
        },
        'openid-sec-a',
      ),
    ).toMatchObject({ ok: false, code: 'CITY_ENDED' });
  });

  it('K1 历史城市结束全链路：enter 返回 city_ended → slot.preview 成功且过滤默认名 → 成功开第 2 座城', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const first = await enterAgreeAndPreview(server, 'openid-k1');

    // 先建第 1 座正常名城市
    const c1 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: first.slotId,
        name: '松风城',
      },
      'openid-k1',
    );
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const city1Id = cityCreateResultSchema.parse(c1.data).city.cityId;

    // 模拟“城市结束”任务完成：player.city_id=null、slot 释放、city.status='history' 且 end_seen_at=null
    nowMs += 100_000;
    simulateCityEndedToHistory(
      server,
      { playerId: first.playerId, cityId: city1Id, slotId: first.slotId },
      nowMs,
    );
    const cDoc = server.database.cities.get(city1Id);

    // 1. enter 必须返回 state: 'city_ended' 进入 K1
    const enterEnded = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-k1',
    );
    expect(enterEnded.ok).toBe(true);
    if (!enterEnded.ok) return;
    const endedData = enterResultSchema.parse(enterEnded.data);
    expect(endedData.state).toBe('city_ended');
    expect(endedData.endedCity).toMatchObject({
      cityId: city1Id,
      name: '松风城',
      endReason: 'inactive_30d',
    });

    // 2. 在 K1 点击“开新城”调用 slot.preview 顺利通过，带回 previousCityName 并标记 end_seen_at
    const preview2 = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-k1',
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;
    const p2Data = slotPreviewResultSchema.parse(preview2.data);
    expect(p2Data.previousCityName).toBe('松风城');
    expect(server.database.cities.get(city1Id)?.end_seen_at).toBe(nowMs);

    // 再次 enter 已看过 K1，应进入 state: 'new'
    const enterAfterSeen = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-k1',
    );
    expect(enterAfterSeen.ok).toBe(true);
    if (!enterAfterSeen.ok) return;
    expect(enterResultSchema.parse(enterAfterSeen.data).state).toBe('new');

    // 3. 降级默认名历史城市在 slot.preview 中应被过滤为 previousCityName = null
    if (cDoc) cDoc.name_status = 'default';
    const previewFiltered = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-k1',
    );
    expect(previewFiltered.ok).toBe(true);
    if (!previewFiltered.ok) return;
    expect(slotPreviewResultSchema.parse(previewFiltered.data).previousCityName).toBeNull();

    // 4. 成功开第 2 座城
    const c2 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: p2Data.current.slotId,
        name: '松风新城',
      },
      'openid-k1',
    );
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const city2 = cityCreateResultSchema.parse(c2.data).city;
    expect(city2.cityId).toBe(`${first.playerId}_2`);
    expect(city2.name).toBe('松风新城');
  });

  it('双设备会话冲突：设备 B 登录踢掉设备 A，设备 A 校验返回 SESSION_EXPIRED，强制接管后恢复会话', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const { slotId } = await enterAgreeAndPreview(server, 'openid-session');

    const createRes = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: '长乐市' },
      'openid-session',
    );
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) return;
    const created = cityCreateResultSchema.parse(createRes.data);
    const sessionA = created.sessionId;
    const cityId = created.city.cityId;

    nowMs += 301_000;
    const okResume = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId,
        sessionId: sessionA,
        forceTakeover: false,
      },
      'openid-session',
    );
    expect(okResume.ok).toBe(true);

    // 若新城的 city_move_in 尚未入队（模拟中断），enter 自动幂等补偿入队
    server.database.jobs.delete(`city_move_in_${cityId}`);

    nowMs += 10_000;
    const enterB = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-session',
    );
    expect(enterB.ok).toBe(true);
    if (!enterB.ok) return;
    const enterBData = enterResultSchema.parse(enterB.data);
    expect(enterBData.state).toBe('active_city');
    expect(enterBData.sessionId).not.toBe(sessionA);
    expect(server.database.jobs.has(`city_move_in_${cityId}`)).toBe(true);

    const expired = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId,
        sessionId: sessionA,
        forceTakeover: false,
      },
      'openid-session',
    );
    expect(expired).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });

    const takeover = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId,
        sessionId: sessionA,
        forceTakeover: true,
      },
      'openid-session',
    );
    expect(takeover.ok).toBe(true);
    if (!takeover.ok) return;
    const takeoverData = sessionResumeResultSchema.parse(takeover.data);
    expect(takeoverData.sessionId).not.toBe(enterBData.sessionId);
    expect(takeoverData.city?.cityId).toBe(cityId);
  });

  it('city_move_in 幂等任务：回填 border_pair、给邻居写入住信且 mailVersion+1、写初始快照，重跑不重复写信', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const n1 = await enterAgreeAndPreview(server, 'openid-n1');

    const c1 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: n1.slotId,
        name: '云溪市',
      },
      'openid-n1',
    );
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const city1Id = cityCreateResultSchema.parse(c1.data).city.cityId;

    const n2 = await enterAgreeAndPreview(server, 'openid-n2');
    expect(n2.slotId).toBe('c_1_1_2');

    server.seedLegacyBorderStub({
      slotId: 'c_1_1_2',
      neighborSlotId: 'c_1_1_1',
      neighborCityId: city1Id,
      kind: 'highway',
      cell: 88,
    });

    const c2 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: n2.slotId,
        name: '明月湾',
      },
      'openid-n2',
    );
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const city2Id = cityCreateResultSchema.parse(c2.data).city.cityId;

    const tickRes = await server.runTick({ budgetMs: 2_000, openRegionBatchSize: 1 });
    expect(tickRes.executedMoveIns).toBeGreaterThanOrEqual(2);

    const pair = server.database.borderPairs.get('c_1_1_1_c_1_1_2');
    expect(pair?.city_a).toBe(city1Id);
    expect(pair?.city_b).toBe(city2Id);

    const mailId = `move_in_${city2Id}_${city1Id}`;
    const mail = server.database.mails.get(mailId);
    expect(mail).toBeDefined();
    expect(mail?.kind).toBe('neighbor_moved_in');
    expect(mail?.payload.protectedUntil).toBe(
      nowMs + BALANCE_CONFIG_V1.time.newCityProtectionDays * 86_400_000,
    );
    expect(server.database.cityInboxes.get(city1Id)?.mail_version).toBe(1);

    expect(server.database.citySnapshots.get(city2Id)).toMatchObject({
      city_id: city2Id,
      name: '明月湾',
      level: 1,
    });

    const moveInJob = server.database.jobs.get(`city_move_in_${city2Id}`);
    if (moveInJob) moveInJob.state = 'pending';
    await server.runTick({ budgetMs: 2_000, openRegionBatchSize: 1 });
    expect(server.database.cityInboxes.get(city1Id)?.mail_version).toBe(1);
    expect(Array.from(server.database.mails.values()).filter((m) => m.id === mailId)).toHaveLength(
      1,
    );
  });

  it('第 2 座城 city.create 及幂等重试（alreadyCreated=true）均返回准确 playerCityCount=2', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const first = await enterAgreeAndPreview(server, 'openid-second-city');

    const c1 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: first.slotId,
        name: '第一城',
      },
      'openid-second-city',
    );
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const d1 = cityCreateResultSchema.parse(c1.data);
    expect(d1.alreadyCreated).toBe(false);
    expect(d1.playerCityCount).toBe(1);

    // 结束第 1 座城后开第 2 座城
    simulateCityEndedToHistory(
      server,
      { playerId: first.playerId, cityId: d1.city.cityId, slotId: first.slotId },
      nowMs + 100_000,
    );
    const secondPreviewRes = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-second-city',
    );
    expect(secondPreviewRes.ok).toBe(true);
    if (!secondPreviewRes.ok) return;
    const secondSlotId = slotPreviewResultSchema.parse(secondPreviewRes.data).current.slotId;

    const c2 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: secondSlotId,
        name: '第二城',
      },
      'openid-second-city',
    );
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const d2 = cityCreateResultSchema.parse(c2.data);
    expect(d2.alreadyCreated).toBe(false);
    expect(d2.playerCityCount).toBe(2);

    // 幂等重试第 2 座城 city.create → alreadyCreated=true 且 playerCityCount 仍为 2
    const c2Retry = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: secondSlotId,
        name: '第二城',
      },
      'openid-second-city',
    );
    expect(c2Retry.ok).toBe(true);
    if (!c2Retry.ok) return;
    const d2Retry = cityCreateResultSchema.parse(c2Retry.data);
    expect(d2Retry.alreadyCreated).toBe(true);
    expect(d2Retry.city.cityId).toBe(d2.city.cityId);
    expect(d2Retry.playerCityCount).toBe(2);
  });

  it('new_player_paused=true 仅拦截首城新玩家（city_count=0），不拦截结束旧城后重开新城的已有玩家', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });

    // 老玩家先在未停新时建成第 1 座城，并先让新玩家预领到一个空位
    const vet = await enterAgreeAndPreview(server, 'openid-vet-pause');
    const vetFirstRes = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: vet.slotId,
        name: '老城一号',
      },
      'openid-vet-pause',
    );
    expect(vetFirstRes.ok).toBe(true);
    if (!vetFirstRes.ok) return;
    const vetFirstCity = cityCreateResultSchema.parse(vetFirstRes.data);

    const rookie = await enterAgreeAndPreview(server, 'openid-rookie-pause');

    // 开启 new_player_paused=true
    await server.app.ops.setOpsSwitch('new_player_paused', true);

    // 1. 首城新玩家（city_count=0）调用 city.create 被拒 NEW_PLAYER_PAUSED
    const rookieCreateRes = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: rookie.slotId,
        name: '新人首城',
      },
      'openid-rookie-pause',
    );
    expect(rookieCreateRes).toMatchObject({ ok: false, code: 'NEW_PLAYER_PAUSED' });

    // 2. 老玩家（city_count=1）结束旧城后在停新期间重开新城，选址与建城均不受影响
    simulateCityEndedToHistory(
      server,
      { playerId: vet.playerId, cityId: vetFirstCity.city.cityId, slotId: vet.slotId },
      nowMs + 100_000,
    );
    const vetSecondPreview = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-vet-pause',
    );
    expect(vetSecondPreview.ok).toBe(true);
    if (!vetSecondPreview.ok) return;
    const vetSecondSlotId = slotPreviewResultSchema.parse(vetSecondPreview.data).current.slotId;

    const vetSecondCreate = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: vetSecondSlotId,
        name: '老城二号',
      },
      'openid-vet-pause',
    );
    expect(vetSecondCreate.ok).toBe(true);
    if (!vetSecondCreate.ok) return;
    expect(cityCreateResultSchema.parse(vetSecondCreate.data).playerCityCount).toBe(2);
  });

  it('invite_enabled=false 时 city.create(inviteCode) 忽略邀请码且不消耗邀请留位', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });

    // 邀请人建城并创建邀请
    const inviter = await enterAgreeAndPreview(server, 'openid-inviter-off');
    const inviterCityRes = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: inviter.slotId,
        name: '邀请主城',
      },
      'openid-inviter-off',
    );
    expect(inviterCityRes.ok).toBe(true);

    const inviteRes = await server.call(
      { action: 'invite.create', protocolVersion: PROTOCOL_VERSION },
      'openid-inviter-off',
    );
    expect(inviteRes.ok).toBe(true);
    if (!inviteRes.ok) return;
    const inviteCode = (inviteRes.data as { code: string }).code;
    const targetSlotId = (inviteRes.data as { targetSlotId: string }).targetSlotId;

    // 关闭邀请开关
    await server.app.ops.setOpsSwitch('invite_enabled', false);

    // 受邀人走普通选址，带着 inviteCode 建城：邀请码应被忽略，不消耗邀请也不占用邀请留位
    const invitee = await enterAgreeAndPreview(server, 'openid-invitee-off');
    const createOnInvitedSlot = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: targetSlotId,
        name: '受邀城',
        inviteCode,
      },
      'openid-invitee-off',
    );
    expect(createOnInvitedSlot.ok).toBe(false);

    const createOnOwnSlot = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: invitee.slotId,
        name: '普通新城',
        inviteCode,
      },
      'openid-invitee-off',
    );
    expect(createOnOwnSlot.ok).toBe(true);
    const invitationDoc = server.database.invitations.get(inviteCode);
    expect(invitationDoc?.used_by).toBeNull();
  });
});
