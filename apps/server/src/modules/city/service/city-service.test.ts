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

describe('城市服务：取名校验、并发开新城事务、双设备会话与入住任务', () => {
  it('校验城市名 12/13 字素、组合表情按 1 字计、内容安全拒审与服务不可用降级默认名', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    await enterAndAgree(server, 'openid-name-1');

    // 空名、控制字符、13 字、13 个组合表情均返回 BAD_REQUEST
    for (const badName of ['   ', '青川\n市', '一二三四五六七八九十十一二', '👨‍👩‍👧‍👦'.repeat(13)]) {
      const res = await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: 'c_1_1_1',
          name: badName,
        },
        'openid-name-1',
      );
      expect(res).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }

    // 命中内容安全词表返回 NAME_REJECTED
    const rejected = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_1',
        name: '违规测试名',
      },
      'openid-name-1',
    );
    expect(rejected).toMatchObject({ ok: false, code: 'NAME_REJECTED' });

    // 12 个组合表情（含 ZWJ 家庭表情与国旗）计为 12 字素，允许建城
    const emojiName = `${'👨‍👩‍👧‍👦'.repeat(6)}${'🇨🇳'.repeat(6)}`;
    const okEmoji = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_1',
        name: emojiName,
      },
      'openid-name-1',
    );
    expect(okEmoji.ok).toBe(true);
    if (!okEmoji.ok) return;
    expect(cityCreateResultSchema.parse(okEmoji.data).city.name).toBe(emojiName);

    // 内容安全不可用：新玩家与老玩家（有过审昵称）分别降级为不同确定性默认名
    server.setModerationMode('unavailable');
    const newPlayerIdA = await enterAndAgree(server, 'openid-fallback-a');
    const newPlayerIdB = await enterAndAgree(server, 'openid-fallback-b');
    const veteranId = await enterAndAgree(server, 'openid-veteran');
    const veteranDoc = server.database.players.get(veteranId);
    if (veteranDoc) {
      veteranDoc.nickname = '明月清风规划局超级长名字';
      veteranDoc.name_status = 'approved';
    }

    const fbA = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_2',
        name: '望海城',
      },
      'openid-fallback-a',
    );
    const fbB = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_3',
        name: '望海城',
      },
      'openid-fallback-b',
    );
    const fbVet = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_4',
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
    expect(dA.city.name).toBe(buildFallbackCityName({ playerId: newPlayerIdA }));
    expect(dB.city.name).toBe(buildFallbackCityName({ playerId: newPlayerIdB }));
    expect(dA.city.name).not.toBe(dB.city.name);
    expect(dVet.city.name).toBe('明月清风规划局超级的城市');
    expect(dVet.city.nameStatus).toBe('default');
  });

  it('7 文档开新城事务：city.money=0、开局 credit seq=1 为 3,500,000 分、保护期 3 天', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const playerId = await enterAndAgree(server, 'openid-tx-7');

    const res = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_1',
        name: '青川市',
      },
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

    // 验证 7 份底层文档均一致落库
    expect(server.database.slots.get('c_1_1_1')).toMatchObject({ free: false, city_id: cityId });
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
      mail_version: 0,
    });
    expect(server.database.creditCounters.get(cityId)).toMatchObject({ next_seq: 2 });
    expect(server.database.credits.get(`opening:${cityId}`)?.amount).toBe(3_500_000);
  });

  it('两名玩家并发抢占同一位置：仅 1 人成功，失败方返回 SLOT_TAKEN 并自动获分下一空位且下次预览 previousSlotTaken=true', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    await enterAndAgree(server, 'openid-racer-1');
    await enterAndAgree(server, 'openid-racer-2');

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

    const okList = [res1, res2].filter((r) => r.ok);
    const errList = [res1, res2].filter((r) => !r.ok);
    expect(okList).toHaveLength(1);
    expect(errList).toHaveLength(1);
    expect(errList[0]).toMatchObject({ ok: false, code: 'SLOT_TAKEN' });

    const loserOpenid = res1.ok ? 'openid-racer-2' : 'openid-racer-1';
    const nextPreviewRes = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      loserOpenid,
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

    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'openid-dual',
    );

    const [c1, c2] = await Promise.all([
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: 'c_1_1_1',
          name: '双端城',
        },
        'openid-dual',
      ),
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: 'c_1_1_1',
          name: '双端城',
        },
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

  it('双设备会话冲突：设备 B 登录踢掉设备 A，设备 A 校验返回 SESSION_EXPIRED，强制接管后恢复会话', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await enterAndAgree(server, 'openid-session');

    // 设备 A 建城拿到 sessionA
    const createRes = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_1',
        name: '长乐市',
      },
      'openid-session',
    );
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) return;
    const created = cityCreateResultSchema.parse(createRes.data);
    const sessionA = created.sessionId;
    const cityId = created.city.cityId;

    // 设备 A 正常重校通过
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

    // 设备 B 重新 enter 签发 sessionB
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

    // 设备 A 携带旧 sessionA 核验 -> SESSION_EXPIRED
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

    // 设备 A 点击“在这台继续” forceTakeover=true 接管成功并返回最新启动数据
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
    await enterAndAgree(server, 'openid-n1');
    await enterAndAgree(server, 'openid-n2');

    // 邻居先在 c_1_1_1 建城
    const c1 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_1',
        name: '云溪市',
      },
      'openid-n1',
    );
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const city1Id = cityCreateResultSchema.parse(c1.data).city.cityId;

    // 预先在 c_1_1_1 与 c_1_1_2 之间放置一条已有旧线头的 border_pair（c_1_1_2 侧 city 尚为空）
    server.seedLegacyBorderStub({
      slotId: 'c_1_1_2',
      neighborSlotId: 'c_1_1_1',
      neighborCityId: city1Id,
      kind: 'highway',
      cell: 88,
    });

    // 新城入住紧邻的 c_1_1_2
    const c2 = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_2',
        name: '明月湾',
      },
      'openid-n2',
    );
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const city2Id = cityCreateResultSchema.parse(c2.data).city.cityId;

    // 跑一次 tick 执行 city_move_in
    const tickRes = await server.runTick({ budgetMs: 2_000, openRegionBatchSize: 1 });
    expect(tickRes.executedMoveIns).toBeGreaterThanOrEqual(2);

    // 验证 border_pair 回填了 city2Id
    const pair = server.database.borderPairs.get('c_1_1_1_c_1_1_2');
    expect(pair?.city_a).toBe(city1Id);
    expect(pair?.city_b).toBe(city2Id);

    // 验证邻居收到入住信且 mail_version 仅加 1
    const mailId = `move_in_${city2Id}_${city1Id}`;
    const mail = server.database.mails.get(mailId);
    expect(mail).toBeDefined();
    expect(mail?.kind).toBe('neighbor_moved_in');
    expect(mail?.payload.protectedUntil).toBe(
      nowMs + BALANCE_CONFIG_V1.time.newCityProtectionDays * 86_400_000,
    );
    const inbox1VersionAfterFirst = server.database.cityInboxes.get(city1Id)?.mail_version;
    expect(inbox1VersionAfterFirst).toBe(1);

    // 验证初始 city_snapshot 写入
    expect(server.database.citySnapshots.get(city2Id)).toMatchObject({
      city_id: city2Id,
      name: '明月湾',
      level: 1,
    });

    // 重置 job 状态模拟重跑同一 city_move_in 任务，验证幂等不重复写信也不再递增 mail_version
    const moveInJob = server.database.jobs.get(`city_move_in_${city2Id}`);
    if (moveInJob) moveInJob.state = 'pending';
    await server.runTick({ budgetMs: 2_000, openRegionBatchSize: 1 });
    expect(server.database.cityInboxes.get(city1Id)?.mail_version).toBe(1);
    expect(Array.from(server.database.mails.values()).filter((m) => m.id === mailId)).toHaveLength(
      1,
    );
  });
});
