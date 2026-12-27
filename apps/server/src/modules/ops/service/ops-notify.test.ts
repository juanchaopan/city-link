import {
  cityCreateResultSchema,
  notifySubscribeResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import type { BorderPairDoc } from '../../city';
import { makeLineHeadMailId } from '../../city/service/city-border';

const HOUR_MS = 3_600_000;

function mustGet<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${label}`);
  return value;
}

async function createTestCity(server: MemoryServer, openid: string, name: string) {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!enterRes.ok) throw new Error('enter failed');
  const playerId = (enterRes.data as { playerId: string }).playerId;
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
  if (!previewRes.ok) throw new Error('preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;
  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
    openid,
  );
  if (!createRes.ok) throw new Error('city.create failed');
  const boot = cityCreateResultSchema.parse(createRes.data).city;
  server.database.jobs.clear();
  return { playerId, slotId, cityId: boot.cityId };
}

function seedRunningBorderPort(params: {
  server: MemoryServer;
  slotA: string;
  slotB: string;
  cityA: string;
  cityB: string;
  targetSide: 'a' | 'b';
  kind: 'highway' | 'rail';
  since: number;
  deadline: number;
}): string {
  const { server, slotA, slotB, cityA, cityB, targetSide, kind, since, deadline } = params;
  const pairId = makeOrderedPairId(slotA, slotB);
  const orderedA = slotA < slotB ? slotA : slotB;
  const orderedB = slotA < slotB ? slotB : slotA;
  const orderedCityA = slotA < slotB ? cityA : cityB;
  const orderedCityB = slotA < slotB ? cityB : cityA;
  const pair: BorderPairDoc = {
    id: pairId,
    slot_a: orderedA,
    slot_b: orderedB,
    city_a: orderedCityA,
    city_b: orderedCityB,
    version: 1,
    next_due_at: deadline + HOUR_MS,
    ports: {
      [kind]: {
        cell: 80,
        side_a:
          targetSide === 'a'
            ? { head: 'none', state: 'running', since, deadline, matched: false, notified: 0 }
            : { head: kind, head_since: since, state: 'connected', matched: true },
        side_b:
          targetSide === 'b'
            ? { head: 'none', state: 'running', since, deadline, matched: false, notified: 0 }
            : { head: kind, head_since: since, state: 'connected', matched: true },
      },
    },
  };
  server.database.borderPairs.set(pairId, pair);
  const targetCityId = targetSide === 'a' ? orderedCityA : orderedCityB;
  const city = mustGet(server.database.cities.get(targetCityId), 'targetCity');
  city.running_port = { pairId, kind, side: targetSide };
  return pairId;
}

function getNotifiedDay(
  server: MemoryServer,
  pairId: string,
  kind: 'highway' | 'rail',
  side: 'a' | 'b',
): number | undefined {
  const port = server.database.borderPairs.get(pairId)?.ports[kind];
  if (!port) return undefined;
  return (side === 'a' ? port.side_a : port.side_b).notified;
}

describe('订阅额度（notify.subscribe）与每小时通知/保护期提醒调度', () => {
  it('notify.subscribe 累加各模板额度，受限玩家被拒', async () => {
    const nowMs = Date.UTC(2026, 4, 10, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const c = await createTestCity(server, 'openid-sub-1', '订阅城');

    const res1 = await server.call(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: ['border_deadline', 'bankrupt_deadline'],
      },
      'openid-sub-1',
    );
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(notifySubscribeResultSchema.parse(res1.data)).toEqual({
      serverTime: nowMs,
      quotas: { borderDeadline: 1, bankruptDeadline: 1 },
    });

    const res2 = await server.call(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: ['border_deadline', 'border_deadline'],
      },
      'openid-sub-1',
    );
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(notifySubscribeResultSchema.parse(res2.data).quotas).toEqual({
      borderDeadline: 3,
      bankruptDeadline: 1,
    });

    mustGet(server.database.players.get(c.playerId), 'player').status = 'restricted';
    const res3 = await server.call(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: ['border_deadline'],
      },
      'openid-sub-1',
    );
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.code).toBe('ACCOUNT_RESTRICTED');
  });

  it('每小时通知按北京时间小时幂等，线头按第1/3/6天触发，额度剩1次留给第6天，每北京日限发1条选最早到期', async () => {
    // 2026-05-10 02:00 UTC = 2026-05-10 10:00 北京时间
    let nowMs = Date.UTC(2026, 4, 10, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createTestCity(server, 'openid-ntf-a', '通知甲');
    const b = await createTestCity(server, 'openid-ntf-b', '通知乙');
    const targetSide: 'a' | 'b' = a.slotId < b.slotId ? 'b' : 'a';

    // 给 b 订 3 次线头额度（允许触发第 1、3、6 天）
    await server.call(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: ['border_deadline', 'border_deadline', 'border_deadline'],
      },
      'openid-ntf-b',
    );

    const startAt = nowMs;
    const deadline = startAt + 7 * DAY_MS;
    const pairId = seedRunningBorderPort({
      server,
      slotA: a.slotId,
      slotB: b.slotId,
      cityA: a.cityId,
      cityB: b.cityId,
      targetSide,
      kind: 'highway',
      since: startAt,
      deadline,
    });

    // 第 1 次 tick：触发第 1 天提醒
    const t1 = await server.runTick();
    expect(t1.sentNotifications).toBe(1);
    expect(server.subscribeSender.sentMessages).toHaveLength(1);
    expect(server.subscribeSender.sentMessages[0]?.template).toBe('border_deadline');
    expect(getNotifiedDay(server, pairId, 'highway', targetSide)).toBe(1);

    // 同一北京小时内重跑 tick -> 幂等跳过
    nowMs += 10 * 60_000;
    expect((await server.runTick()).sentNotifications).toBe(0);

    // 跨到第 3 天（+48h）：触发第 3 天提醒（此时剩余额度 2 -> 1）
    nowMs = startAt + 48 * HOUR_MS;
    expect((await server.runTick()).sentNotifications).toBe(1);
    expect(server.database.notifyQuotas.get(`${b.playerId}_border_deadline`)?.remaining).toBe(1);

    // 第 4 天（+72h）：已过第 3 天且未到第 6 天 -> 不发
    nowMs = startAt + 72 * HOUR_MS;
    expect((await server.runTick()).sentNotifications).toBe(0);

    // 第 6 天（+120h）：剩余 1 次留给第 6 天，成功发出！
    nowMs = startAt + 120 * HOUR_MS;
    expect((await server.runTick()).sentNotifications).toBe(1);
    expect(server.database.notifyQuotas.get(`${b.playerId}_border_deadline`)?.remaining).toBe(0);
    expect(getNotifiedDay(server, pairId, 'highway', targetSide)).toBe(6);

    // 验证额度仅剩 1 次时跳过第 1 天与第 3 天，直到第 6 天才发（使用新的一对城避免 b 到期结束干扰）
    const c = await createTestCity(server, 'openid-ntf-c', '留额城');
    const d = await createTestCity(server, 'openid-ntf-d', '留额邻');
    await server.call(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: ['border_deadline'],
      },
      'openid-ntf-c',
    );
    const start2 = nowMs + HOUR_MS;
    nowMs = start2;
    const pair2Side: 'a' | 'b' = d.slotId < c.slotId ? 'b' : 'a';
    seedRunningBorderPort({
      server,
      slotA: d.slotId,
      slotB: c.slotId,
      cityA: d.cityId,
      cityB: c.cityId,
      targetSide: pair2Side,
      kind: 'rail',
      since: start2,
      deadline: start2 + 7 * DAY_MS,
    });
    expect((await server.runTick()).sentNotifications).toBe(0);
    nowMs = start2 + 48 * HOUR_MS;
    expect((await server.runTick()).sentNotifications).toBe(0);
    nowMs = start2 + 120 * HOUR_MS;
    expect((await server.runTick()).sentNotifications).toBe(1);
    expect(server.subscribeSender.sentMessages.at(-1)?.playerId).toBe(c.playerId);
  });

  it('同玩家同一北京日内线头与破产同时待发时仅发最早到期的一条，发送失败清零对应模板额度，保护期剩<=24h发幂等站内信', async () => {
    let nowMs = Date.UTC(2026, 5, 1, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createTestCity(server, 'openid-mix-a', '甲城');
    const b = await createTestCity(server, 'openid-mix-b', '乙城');

    await server.call(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: [
          'border_deadline',
          'border_deadline',
          'bankrupt_deadline',
          'bankrupt_deadline',
        ],
      },
      'openid-mix-b',
    );

    // 把 b 保护期推进到剩余 12 小时，检验 protection_ending 幂等信
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    cityB.protected_until = nowMs + 12 * HOUR_MS;
    // b 既有破产倒计时（剩 4h，更早到期）又有刚进入第 1 天的线头（剩 7 天）
    cityB.bankrupt_since = nowMs - 8 * HOUR_MS;
    cityB.bankrupt_deadline = nowMs + 4 * HOUR_MS;
    const targetSide: 'a' | 'b' = a.slotId < b.slotId ? 'b' : 'a';
    seedRunningBorderPort({
      server,
      slotA: a.slotId,
      slotB: b.slotId,
      cityA: a.cityId,
      cityB: b.cityId,
      targetSide,
      kind: 'highway',
      since: nowMs,
      deadline: nowMs + 7 * DAY_MS,
    });

    const t1 = await server.runTick();
    expect(t1.sentNotifications).toBe(1);
    expect(t1.protectionMailsSent).toBeGreaterThanOrEqual(1);
    expect(server.subscribeSender.sentMessages[0]).toMatchObject({
      playerId: b.playerId,
      template: 'bankrupt_deadline',
    });
    expect(cityB.bankrupt_notified).toBe(true);
    expect(server.database.mails.get(`protect_ending_${b.cityId}`)).toMatchObject({
      kind: 'protection_ending',
      category: 'notice',
      player_id: b.playerId,
    });

    // 同一个北京日下一小时再跑 tick：玩家 b 今天已发过 1 条 -> 线头不发；保护期信也不重复建
    nowMs += HOUR_MS;
    const t2 = await server.runTick();
    expect(t2.sentNotifications).toBe(0);
    expect(t2.protectionMailsSent).toBe(0);

    // 跨北京日后把发送器切到失败模式 -> 尝试发线头提醒失败后清零 border_deadline 额度
    nowMs += 24 * HOUR_MS;
    server.subscribeSender.setFailTemplates(new Set(['border_deadline']));
    const t3 = await server.runTick();
    expect(t3.sentNotifications).toBe(0);
    expect(server.database.notifyQuotas.get(`${b.playerId}_border_deadline`)?.remaining).toBe(0);

    // 顺带验证保护期天数常量与线头信 ID 构造保持一致
    expect(BALANCE_CONFIG_V1.time.newCityProtectionDays).toBe(3);
    expect(makeLineHeadMailId('p', 'a', 'highway')).toBe('p_a_highway');
  });
});
