import {
  accountDeleteResultSchema,
  accountUpdateProfileResultSchema,
  cityCreateResultSchema,
  cityRenameResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryCityRepository } from './adapters/memory/city-repository';
import { runAccountDeleteJob } from './app-account-delete';
import { runDailyMaintenanceJob } from './app-maintenance';
import { createMemoryServer } from './memory';
import { DAY_MS, makeFriendRequestMailId, makeOrderedPairId } from './modules/shared';
import {
  createCityForPlayer,
  emptySyncChanges as emptyChanges,
  mustOk,
  mustPresent,
} from './testing/account-city-test-helpers';
import { makeBatchResult } from './testing/city-repository-inputs';

const HOUR_MS = 3_600_000;

describe('改名直扣、同步违规上报、资料修改、立即注销与每日维护全阶段（#39 单元 3）', () => {
  it('city.rename：首次免费、29天23时直扣（同步扣 save_money 与余额不足拒改）、满30天免费、违规免费不占冷却、审核拒审/不可用与并发竞态', async () => {
    let nowMs = Date.UTC(2026, 10, 1, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'rename-a', '初生城');
    const b = await createCityForPlayer(server, 'rename-b', '他城');

    // 1. 越权改他人城 -> NOT_FOUND；非法空白/超长/控制字符 -> BAD_REQUEST
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: b.cityId,
          name: '抢名',
        },
        'rename-a',
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '   ',
        },
        'rename-a',
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 2. 内容安全拒审 -> NAME_REJECTED；审核不可用 -> INTERNAL 且严禁覆盖原城名
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '违禁词',
        },
        'rename-a',
      ),
    ).toMatchObject({ ok: false, code: 'NAME_REJECTED' });
    server.setModerationMode('unavailable');
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '新海市',
        },
        'rename-a',
      ),
    ).toMatchObject({ ok: false, code: 'INTERNAL' });
    expect(server.database.cities.get(a.cityId)?.name).toBe('初生城');
    server.setModerationMode('normal');

    // 3. 首次改名（name_changed_at === null）免费，且同步更新 city_snapshot.name
    const cityDoc = mustPresent(server.database.cities.get(a.cityId), 'cityDoc');
    cityDoc.money = 1_200_000;
    cityDoc.save_money = 1_200_000;
    const firstChangedAt = nowMs;
    const firstRename = mustOk(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '翠湖市',
        },
        'rename-a',
      ),
      (d) => cityRenameResultSchema.parse(d),
    );
    expect(firstRename).toMatchObject({
      cityId: a.cityId,
      name: '翠湖市',
      nameStatus: 'approved',
      nameChangedAt: firstChangedAt,
      feeCharged: 0,
      money: 1_200_000,
    });
    expect(server.database.citySnapshots.get(a.cityId)?.name).toBe('翠湖市');

    // 4. 29 天 23 小时内改名：收费 renameCityFee（500,000 分），同时扣减 city.money 和 city.save_money
    nowMs += 29 * DAY_MS + 23 * HOUR_MS;
    const paidAt = nowMs;
    const fee = BALANCE_CONFIG_V1.money.renameCityFee;
    const paidRename = mustOk(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '白鹭市',
        },
        'rename-a',
      ),
      (d) => cityRenameResultSchema.parse(d),
    );
    expect(paidRename).toMatchObject({
      name: '白鹭市',
      nameChangedAt: paidAt,
      feeCharged: fee,
      money: 1_200_000 - fee,
    });
    expect(server.database.cities.get(a.cityId)?.save_money).toBe(1_200_000 - fee);

    // 5. 30 天内余额不足 -> BAD_REQUEST 且不改名不扣费
    cityDoc.money = fee - 1;
    cityDoc.save_money = fee - 1;
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '穷城',
        },
        'rename-a',
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(server.database.cities.get(a.cityId)?.name).toBe('白鹭市');
    expect(server.database.cities.get(a.cityId)?.money).toBe(fee - 1);

    // 6. 违规态改名：免费、恢复 approved，且保持 name_changed_at 不变（不占 30 天冷却）
    cityDoc.name_status = 'violated';
    nowMs += 10 * DAY_MS;
    const violatedRename = mustOk(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '清河市',
        },
        'rename-a',
      ),
      (d) => cityRenameResultSchema.parse(d),
    );
    expect(violatedRename).toMatchObject({
      name: '清河市',
      nameStatus: 'approved',
      nameChangedAt: paidAt,
      feeCharged: 0,
      money: fee - 1,
    });

    // 7. 距上次正常改名（paidAt）恰好满 30 天 0 秒 -> 免费并刷新 name_changed_at
    nowMs = paidAt + 30 * DAY_MS;
    const freeAgain = mustOk(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '松涛市',
        },
        'rename-a',
      ),
      (d) => cityRenameResultSchema.parse(d),
    );
    expect(freeAgain).toMatchObject({
      name: '松涛市',
      nameChangedAt: nowMs,
      feeCharged: 0,
      money: fee - 1,
    });

    // 8. 并发双设备同时首次免费改名：仅一次免费，另一台落入收费判定并因余额不足被拒（绝不双免单）
    const bDoc = mustPresent(server.database.cities.get(b.cityId), 'bDoc');
    bDoc.money = 100;
    const [r1, r2] = await Promise.all([
      server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: b.cityId,
          name: '甲城',
        },
        'rename-b',
      ),
      server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: b.cityId,
          name: '乙城',
        },
        'rename-b',
      ),
    ]);
    const okCount = [r1, r2].filter((r) => r.ok).length;
    const failCount = [r1, r2].filter((r) => !r.ok && r.code === 'BAD_REQUEST').length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(1);

    // 9. 城市结束后改名 -> CITY_ENDED
    await server.beginCityEnd(a.cityId, 'player_ended');
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '已结城',
        },
        'rename-a',
      ),
    ).toMatchObject({ ok: false, code: 'CITY_ENDED' });

    // 10. 已盖章待结束窗口（status 仍为 active 但 last_batch_result.cityEndReason='bankrupt'）拦截改名，绝不改名/扣费/增 sync_seq
    const c = await createCityForPlayer(server, 'rename-c', '待结城');
    const cDoc = mustPresent(server.database.cities.get(c.cityId), 'cDoc');
    cDoc.money = 900_000;
    cDoc.save_money = 900_000;
    cDoc.sync_seq = 5;
    cDoc.last_batch_result = makeBatchResult(5, { cityEndReason: 'bankrupt' });
    expect(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: c.cityId,
          name: '趁乱改名',
        },
        'rename-c',
      ),
    ).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(
      await createMemoryCityRepository(server.database).renameCityTransaction({
        cityId: c.cityId,
        playerId: c.playerId,
        name: '绕过预检改名',
        serverNow: nowMs,
        freeIntervalMs: 30 * DAY_MS,
        renameFee: fee,
      }),
    ).toEqual({ status: 'city_ended' });
    expect(server.database.cities.get(c.cityId)).toMatchObject({
      name: '待结城',
      money: 900_000,
      save_money: 900_000,
      sync_seq: 5,
    });
  });

  it('city.sync 与同 batchId 回放实时携带 cityNameStatus/playerNameStatus 违规状态', async () => {
    let nowMs = Date.UTC(2026, 10, 2, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'sync-viol', '正常城');

    mustPresent(server.database.cities.get(a.cityId), 'city').name_status = 'violated';
    const player = mustPresent(server.database.players.get(a.playerId), 'player');
    player.nickname = '违规市长';
    player.name_status = 'violated';

    nowMs += 60_000;
    const syncReq = {
      action: 'city.sync' as const,
      protocolVersion: PROTOCOL_VERSION,
      cityId: a.cityId,
      batchId: 'b-viol-1',
      partIndex: 1,
      partCount: 1,
      sessionId: a.sessionId,
      syncSeq: 0,
      configVersion: CONFIG_VERSION,
      clientSentAt: nowMs,
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: 1,
      changes: emptyChanges(),
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    };
    const first = mustOk(await server.call(syncReq, 'sync-viol'), (d) =>
      citySyncResultSchema.parse(d),
    );
    expect(first).toMatchObject({
      cityName: '正常城',
      cityNameStatus: 'violated',
      playerNickname: '违规市长',
      playerNameStatus: 'violated',
    });

    const replay = mustOk(await server.call(syncReq, 'sync-viol'), (d) =>
      citySyncResultSchema.parse(d),
    );
    expect(replay).toMatchObject({
      cityName: '正常城',
      cityNameStatus: 'violated',
      playerNickname: '违规市长',
      playerNameStatus: 'violated',
    });
  });

  it('account.updateProfile：改昵称清违规态、内容安全拦截、选 1..12 头像并同步更新在用城快照', async () => {
    const nowMs = Date.UTC(2026, 10, 3, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'prof-a', '星城');

    const player = mustPresent(server.database.players.get(a.playerId), 'player');
    player.name_status = 'violated';

    // 审核拒绝 -> NAME_REJECTED，保持违规态不变
    expect(
      await server.call(
        {
          action: 'account.updateProfile',
          protocolVersion: PROTOCOL_VERSION,
          nickname: '违禁词',
        },
        'prof-a',
      ),
    ).toMatchObject({ ok: false, code: 'NAME_REJECTED' });
    expect(server.database.players.get(a.playerId)?.name_status).toBe('violated');

    // 修改昵称与头像 11 -> 恢复 approved 并更新 city_snapshot.avatar_id
    const updated = mustOk(
      await server.call(
        {
          action: 'account.updateProfile',
          protocolVersion: PROTOCOL_VERSION,
          nickname: '海獭市长',
          avatarId: 11,
        },
        'prof-a',
      ),
      (d) => accountUpdateProfileResultSchema.parse(d),
    );
    expect(updated).toMatchObject({
      nickname: '海獭市长',
      nameStatus: 'approved',
      avatarId: 11,
    });
    expect(server.database.citySnapshots.get(a.cityId)?.avatar_id).toBe(11);

    // 仅改头像不传昵称
    const avatarOnly = mustOk(
      await server.call(
        {
          action: 'account.updateProfile',
          protocolVersion: PROTOCOL_VERSION,
          avatarId: 7,
        },
        'prof-a',
      ),
      (d) => accountUpdateProfileResultSchema.parse(d),
    );
    expect(avatarOnly).toMatchObject({
      nickname: '海獭市长',
      nameStatus: 'approved',
      avatarId: 7,
    });
    expect(server.database.citySnapshots.get(a.cityId)?.avatar_id).toBe(7);

    // 非法头像编号 13 -> BAD_REQUEST
    expect(
      await server.call(
        {
          action: 'account.updateProfile',
          protocolVersion: PROTOCOL_VERSION,
          avatarId: 13,
        },
        'prof-a',
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('account.delete：立即删 player_openid 重进即新玩家，并完整清理在用城、历史城、社交/信件/留位/配额、匿名化广告记录并删 player', async () => {
    let nowMs = Date.UTC(2026, 10, 4, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const openid = 'del-player';
    const neighbor = await createCityForPlayer(server, 'del-neighbor', '好邻居');

    // 先建一座历史城并留存 visit_file
    const first = await createCityForPlayer(server, openid, '旧都');
    const oldVisitFile = `visit/${first.cityId}/1.bin.gz`;
    server.database.verifiedFiles.set(oldVisitFile, new Uint8Array([1, 2, 3]));
    mustPresent(server.database.cities.get(first.cityId), 'firstCity').visit_file = oldVisitFile;
    await server.app.city.beginCityEnd(first.cityId, 'player_ended');
    await server.app.city.runCityEnd(first.cityId, 'player_ended');

    // 再建当前在用城
    const preview2 = mustOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => slotPreviewResultSchema.parse(d),
    );
    const second = mustOk(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview2.current.slotId,
          name: '新都',
        },
        openid,
      ),
      (d) => cityCreateResultSchema.parse(d),
    );
    const oldPlayerId = first.playerId;

    // 写入邮寄、好友、邀请、留位、订阅额度、sync_audit、ad_grant 与 free_grant
    server.database.mails.set('m_del_1', {
      id: 'm_del_1',
      player_id: oldPlayerId,
      city_id: second.city.cityId,
      category: 'notice',
      kind: 'announcement',
      payload: { title: 't' },
      created_at: nowMs,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    const [frA, frB] =
      oldPlayerId < neighbor.playerId
        ? [oldPlayerId, neighbor.playerId]
        : [neighbor.playerId, oldPlayerId];
    server.database.friendships.set(makeOrderedPairId(frA, frB), {
      id: makeOrderedPairId(frA, frB),
      player_a: frA,
      player_b: frB,
      status: 'accepted',
      requested_by: oldPlayerId,
      source: 'request',
      requested_at: nowMs - HOUR_MS,
      decided_at: nowMs - 1_000,
      cooldown_until: null,
    });
    server.database.invitations.set('INVITE000001', {
      id: 'INVITE000001',
      code: 'INVITE000001',
      inviter_player_id: oldPlayerId,
      inviter_city_id: second.city.cityId,
      target_slot_id: 'c_1_1_11',
      created_at: nowMs,
      expires_at: nowMs + 3 * DAY_MS,
      used_by: null,
      used_at: null,
      revoked: false,
    });
    const inviteHeldSlot = mustPresent(server.database.slots.get('c_1_1_11'), 'inviteHeldSlot');
    inviteHeldSlot.held_by = oldPlayerId;
    inviteHeldSlot.held_until = nowMs + 3 * DAY_MS;
    inviteHeldSlot.held_for = 'invite';
    // 发给邻居且尚未解决的好友申请信应在注销时删除，已解决的保留
    const pendingReqMailId = makeFriendRequestMailId(oldPlayerId, neighbor.playerId);
    server.database.mails.set(pendingReqMailId, {
      id: pendingReqMailId,
      player_id: neighbor.playerId,
      city_id: neighbor.cityId,
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: oldPlayerId, requesterNickname: '注销人' },
      created_at: nowMs,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    server.database.mails.set('friend_req_resolved_keep', {
      id: 'friend_req_resolved_keep',
      player_id: neighbor.playerId,
      city_id: neighbor.cityId,
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: oldPlayerId, requesterNickname: '注销人' },
      created_at: nowMs - HOUR_MS,
      read_at: nowMs - 500,
      resolved_at: nowMs - 500,
      expires_at: nowMs + 30 * DAY_MS,
    });
    const heldSlot = mustPresent(server.database.slots.get('c_1_1_10'), 'heldSlot');
    heldSlot.held_by = oldPlayerId;
    heldSlot.held_until = nowMs + HOUR_MS;
    heldSlot.held_for = 'reroll';
    server.database.notifyQuotas.set(`${oldPlayerId}_border_deadline`, {
      id: `${oldPlayerId}_border_deadline`,
      player_id: oldPlayerId,
      template: 'border_deadline',
      remaining: 2,
      last_sent_beijing_date: null,
      updated_at: nowMs,
      openid_enc: 'enc',
    });
    server.database.syncAudits.set(`${second.city.cityId}_1`, {
      id: `${second.city.cityId}_1`,
      city_id: second.city.cityId,
      game_date: 1,
      checks: 1,
      clips: 0,
      clipped_money: 0,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: [],
      updated_at: nowMs,
    });
    server.database.adGrants.set('ag_del_1', {
      id: 'ag_del_1',
      player_id: oldPlayerId,
      city_id: second.city.cityId,
      purpose: 'video_money',
      target_id: '',
      state: 'executed',
      transaction_id: 'tx_1',
      shown_at: nowMs,
      verified_at: nowMs,
      executed_at: nowMs,
      result: { creditSeq: 2 },
    });
    server.database.freeGrants.set(`${oldPlayerId}_video_money_20261104_1`, {
      id: `${oldPlayerId}_video_money_20261104_1`,
      player_id: oldPlayerId,
      city_id: second.city.cityId,
      purpose: 'video_money',
      target_id: '',
      date: '20261104',
      seq: 1,
    });

    // 执行注销
    const deleted = mustOk(
      await server.call(
        { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
        openid,
      ),
      (d) => accountDeleteResultSchema.parse(d),
    );
    expect(deleted.deleted).toBe(true);

    // 2 秒后用同一 openid 重进：立刻获得全新 playerId
    nowMs += 2_000;
    const reentered = mustOk(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => enterResultSchema.parse(d),
    );
    expect(reentered.playerId).not.toBe(oldPlayerId);
    expect(reentered.state).toBe('new');

    // 验证旧账号全部数据已被彻底删除、广告记录已匿名化、邻居已收到 neighbor_ended 信且位置已释放
    expect(server.database.players.has(oldPlayerId)).toBe(false);
    expect(server.database.cities.has(first.cityId)).toBe(false);
    expect(server.database.cities.has(second.city.cityId)).toBe(false);
    expect(server.database.verifiedFiles.has(oldVisitFile)).toBe(false);
    expect(server.database.slots.get(second.city.slotId)).toMatchObject({
      city_id: null,
      free: true,
    });
    expect(heldSlot.held_by).toBeNull();
    expect(inviteHeldSlot.held_by).toBeNull();
    expect(inviteHeldSlot.held_for).toBeNull();
    expect(server.database.mails.has('m_del_1')).toBe(false);
    expect(server.database.mails.has(pendingReqMailId)).toBe(false);
    expect(server.database.mails.has('friend_req_resolved_keep')).toBe(true);
    expect(server.database.friendships.size).toBe(0);
    expect(server.database.invitations.size).toBe(0);
    expect(
      Array.from(server.database.slotOffers.values()).filter((o) => o.player_id === oldPlayerId),
    ).toHaveLength(0);
    expect(server.database.notifyQuotas.has(`${oldPlayerId}_border_deadline`)).toBe(false);
    expect(server.database.syncAudits.has(`${second.city.cityId}_1`)).toBe(false);
    expect(server.database.adGrants.get('ag_del_1')?.player_id).toBe('');
    expect(server.database.freeGrants.get(`${oldPlayerId}_video_money_20261104_1`)?.player_id).toBe(
      '',
    );
    expect(server.database.jobs.get(`account_delete_${oldPlayerId}`)?.state).toBe('done');
    expect(
      server.database.mails.get(`neighbor_ended_${second.city.cityId}_${neighbor.cityId}`),
    ).toBeDefined();

    // 幂等：不存在玩家调用 account.delete 直接返回 deleted: true
    const idempotent = mustOk(
      await server.call(
        { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
        'never-existed-openid',
      ),
      (d) => accountDeleteResultSchema.parse(d),
    );
    expect(idempotent.deleted).toBe(true);
  });

  it('account_delete 分段任务在预算耗尽时持久化游标并由 tick 接力完成', async () => {
    const nowMs = Date.UTC(2026, 10, 5, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'seg-del', '分段注销城');

    // 先直接测试 runAccountDeleteJob 遇到已耗尽预算时停在 city_end
    const deps = {
      identity: server.app.identity,
      city: server.app.city,
      world: server.app.world,
      trade: server.app.trade,
      ops: server.app.ops,
      now: () => nowMs,
    };
    const paused1 = await runAccountDeleteJob(deps, {
      playerId: a.playerId,
      nowMs,
      budgetDeadlineMs: nowMs,
      cursor: { phase: 'city_end' },
    });
    expect(paused1).toEqual({ completed: false, nextCursor: { phase: 'city_end' } });

    // 手动入队 account_delete 任务交由 tick 接力跑完
    await server.app.ops.enqueueJob('account_delete', a.playerId, {
      playerId: a.playerId,
      cursor: { phase: 'city_end' },
    });
    const tickRes = await server.runTick({ budgetMs: 2_000 });
    expect(tickRes.executedAccountDeletes).toBe(1);
    expect(server.database.players.has(a.playerId)).toBe(false);
    expect(server.database.cities.has(a.cityId)).toBe(false);
    expect(server.database.jobs.get(`account_delete_${a.playerId}`)?.state).toBe('done');
  });

  it('restricted 账号调用 account.delete 返回 ACCOUNT_RESTRICTED，保留 openid 映射、sync_audit 且不入队清理任务', async () => {
    const nowMs = Date.UTC(2026, 10, 6, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const openid = 'restricted-del-player';
    const created = await createCityForPlayer(server, openid, '受限城');
    const openidHash = server.app.identity.hashOpenid(openid);
    const player = mustPresent(server.database.players.get(created.playerId), 'player');
    player.status = 'restricted';

    const auditId = `${created.cityId}_1`;
    server.database.syncAudits.set(auditId, {
      id: auditId,
      city_id: created.cityId,
      game_date: 1,
      checks: 3,
      clips: 2,
      clipped_money: 500_000,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: ['MONEY_DELTA_CAPPED'],
      updated_at: nowMs,
    });

    // 1. 直接处于 restricted 态 -> ACCOUNT_RESTRICTED，且全部审计证据与映射原样保留
    expect(
      await server.call(
        { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
        openid,
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
    expect(server.database.playerOpenids.get(openidHash)).toBe(created.playerId);
    expect(server.database.players.get(created.playerId)?.status).toBe('restricted');
    expect(server.database.syncAudits.has(auditId)).toBe(true);
    expect(server.database.jobs.has(`account_delete_${created.playerId}`)).toBe(false);

    // 2. 并发竞态：预检时尚为 active，事务前瞬间被封为 restricted -> 事务原子拒绝并抛 ACCOUNT_RESTRICTED
    player.status = 'active';
    const origGet = server.database.players.get.bind(server.database.players);
    let flipped = false;
    const raceSpy = vi.spyOn(server.database.players, 'get').mockImplementation((id) => {
      const doc = origGet(id);
      if (doc && id === created.playerId && !flipped) {
        flipped = true;
        const snapshot = { ...doc };
        doc.status = 'restricted';
        return snapshot;
      }
      return doc;
    });
    const raceRes = await server.call(
      { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
      openid,
    );
    raceSpy.mockRestore();
    expect(raceRes).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
    expect(server.database.playerOpenids.get(openidHash)).toBe(created.playerId);
    expect(server.database.players.get(created.playerId)?.status).toBe('restricted');
    expect(server.database.syncAudits.has(auditId)).toBe(true);
    expect(server.database.jobs.has(`account_delete_${created.playerId}`)).toBe(false);
  });

  it('account_delete 的 cities 阶段在预算耗尽或仍有剩余历史城时停留在 cities 阶段，直到确认 0 城才进入下一阶段', async () => {
    let nowMs = Date.UTC(2026, 10, 7, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'purge-loop-player', '待清城1');
    await server.app.city.beginCityEnd(a.cityId, 'player_ended');
    await server.app.city.runCityEnd(a.cityId, 'player_ended');
    const c1 = mustPresent(server.database.cities.get(a.cityId), 'c1');
    server.database.cities.set('c2_hist', { ...c1, id: 'c2_hist', name: '待清城2' });

    const origPurge = server.app.city.purgeHistoryCityWithFiles.bind(server.app.city);
    const purgeSpy = vi
      .spyOn(server.app.city, 'purgeHistoryCityWithFiles')
      .mockImplementation(async (city) => {
        const ok = await origPurge(city);
        nowMs += 100;
        return ok;
      });
    const deps = {
      identity: server.app.identity,
      city: server.app.city,
      world: server.app.world,
      trade: server.app.trade,
      ops: server.app.ops,
      now: () => nowMs,
    };

    // 预算 100ms 刚好清完第 1 座城即触顶 -> 停留在 cities 阶段，绝不提前进入 social_and_logs/delete_player
    const paused = await runAccountDeleteJob(deps, {
      playerId: a.playerId,
      nowMs,
      budgetDeadlineMs: nowMs + 100,
      cursor: { phase: 'cities' },
    });
    expect(paused).toEqual({ completed: false, nextCursor: { phase: 'cities' } });
    expect(server.database.players.has(a.playerId)).toBe(true);
    expect(
      Array.from(server.database.cities.values()).filter((c) => c.player_id === a.playerId),
    ).toHaveLength(1);

    // 下一轮继续从 cities 阶段清完剩余城市并确认 0 城后顺利删号
    const finished = await runAccountDeleteJob(deps, {
      playerId: a.playerId,
      nowMs,
      budgetDeadlineMs: nowMs + 5_000,
      cursor: { phase: 'cities' },
    });
    purgeSpy.mockRestore();
    expect(finished).toEqual({ completed: true });
    expect(server.database.players.has(a.playerId)).toBe(false);
    expect(
      Array.from(server.database.cities.values()).filter((c) => c.player_id === a.playerId),
    ).toHaveLength(0);
  });

  it('daily_maintenance 全 6 阶段：30天停城、180天清历史、过期信件/留位/入账清理、外国市场与结算清理、对账修正与游标续跑', async () => {
    // 北京时间 2026-11-10 04:05 = UTC 2026-11-09 20:05
    const nowMs = Date.UTC(2026, 10, 9, 20, 5, 0);
    const server = createMemoryServer({ now: () => nowMs });

    // 1. 30 天未上线玩家 -> 应被 inactive 结束；29 天活跃玩家 -> 保留
    const inactive30 = await createCityForPlayer(server, 'maint-in30', '沉睡城');
    const active29 = await createCityForPlayer(server, 'maint-ac29', '活跃城');
    mustPresent(server.database.players.get(inactive30.playerId), 'in30').last_online_at =
      nowMs - 30 * DAY_MS;
    mustPresent(server.database.players.get(active29.playerId), 'ac29').last_online_at =
      nowMs - 29 * DAY_MS;

    // 2. 180 天未上线玩家的历史城 -> 应彻底清除（含 visit_file）；100 天历史城 -> 保留
    const hist180 = await createCityForPlayer(server, 'maint-h180', '远古史城');
    const visit180 = `visit/${hist180.cityId}/1.bin.gz`;
    server.database.verifiedFiles.set(visit180, new Uint8Array([7, 7]));
    mustPresent(server.database.cities.get(hist180.cityId), 'h180City').visit_file = visit180;
    await server.app.city.beginCityEnd(hist180.cityId, 'player_ended');
    await server.app.city.runCityEnd(hist180.cityId, 'player_ended');
    mustPresent(server.database.players.get(hist180.playerId), 'h180P').last_online_at =
      nowMs - 180 * DAY_MS;

    const hist100 = await createCityForPlayer(server, 'maint-h100', '近期史城');
    await server.app.city.beginCityEnd(hist100.cityId, 'player_ended');
    await server.app.city.runCityEnd(hist100.cityId, 'player_ended');
    mustPresent(server.database.players.get(hist100.playerId), 'h100P').last_online_at =
      nowMs - 100 * DAY_MS;

    // 3. 过期记录：已读过期通知信（删）、未解决待处理信（不删）、过期 slot_offer（删）、过期 slot 留位（清）、
    //    7 天前已计入 credit（删）、7 天前未计入 credit（保留）、3 天前 region_result（删）
    server.database.mails.set('m_exp_notice', {
      id: 'm_exp_notice',
      player_id: active29.playerId,
      city_id: active29.cityId,
      category: 'notice',
      kind: 'announcement',
      payload: {},
      created_at: nowMs - 40 * DAY_MS,
      read_at: nowMs - 35 * DAY_MS,
      resolved_at: null,
      expires_at: nowMs - 1_000,
    });
    server.database.mails.set('m_unresolved_pending', {
      id: 'm_unresolved_pending',
      player_id: active29.playerId,
      city_id: active29.cityId,
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2 },
      created_at: nowMs - 40 * DAY_MS,
      read_at: null,
      resolved_at: null,
      expires_at: nowMs - 1_000,
    });
    server.database.slotOffers.set('offer_exp', {
      id: 'offer_exp',
      player_id: active29.playerId,
      slot_id: 'c_1_1_12',
      offered_at: nowMs - 2 * HOUR_MS,
      expires_at: nowMs - 1_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });
    const expHoldSlot = mustPresent(server.database.slots.get('c_1_1_12'), 'expHoldSlot');
    expHoldSlot.held_by = active29.playerId;
    expHoldSlot.held_until = nowMs - 1_000;
    expHoldSlot.held_for = 'reroll';

    server.database.invitations.set('INVEXPIRED01', {
      id: 'INVEXPIRED01',
      code: 'INVEXPIRED01',
      inviter_player_id: active29.playerId,
      inviter_city_id: active29.cityId,
      target_slot_id: 'c_1_1_13',
      created_at: nowMs - 4 * DAY_MS,
      expires_at: nowMs - 1_000,
      used_by: null,
      used_at: null,
      revoked: false,
    });
    server.database.invitations.set('INVACTIVE001', {
      id: 'INVACTIVE001',
      code: 'INVACTIVE001',
      inviter_player_id: active29.playerId,
      inviter_city_id: active29.cityId,
      target_slot_id: 'c_1_1_14',
      created_at: nowMs - DAY_MS,
      expires_at: nowMs + 2 * DAY_MS,
      used_by: null,
      used_at: null,
      revoked: false,
    });
    const expInviteSlot = mustPresent(server.database.slots.get('c_1_1_13'), 'expInviteSlot');
    expInviteSlot.held_by = active29.playerId;
    expInviteSlot.held_until = nowMs - 1_000;
    expInviteSlot.held_for = 'invite';
    const liveInviteSlot = mustPresent(server.database.slots.get('c_1_1_14'), 'liveInviteSlot');
    liveInviteSlot.held_by = active29.playerId;
    liveInviteSlot.held_until = nowMs + 2 * DAY_MS;
    liveInviteSlot.held_for = 'invite';

    const active29City = mustPresent(server.database.cities.get(active29.cityId), 'ac29City');
    active29City.credits_applied = 1;
    const oldAppliedCredit = mustPresent(
      server.database.credits.get(`opening:${active29.cityId}`),
      'openingCredit',
    );
    oldAppliedCredit.created_at = nowMs - 8 * DAY_MS;
    server.database.credits.set('ad_money:unapplied_old', {
      id: 'ad_money:unapplied_old',
      city_id: active29.cityId,
      seq: 2,
      source: 'ad_money',
      source_id: 'unapplied_old',
      amount: 50_000,
      game_date: 1,
      created_at: nowMs - 8 * DAY_MS,
    });
    server.database.regionResults.set('c_1_1_1', {
      id: 'c_1_1_1',
      region_id: 'c_1_1',
      country_id: 'c_1',
      game_date: 1,
      per_city: {},
      created_at: nowMs - 4 * DAY_MS,
    });

    // 4. 对账不一致：
    //    (a) slot 指向不存在城市 -> 应释放 slot；
    //    (b) player.city_id 指向已结束历史城 -> 应清 player.city_id = null；
    //    (c) border_pair.city_a 与 slot_a.city_id 不一致 -> 应修正为 slot_a.city_id
    const ghostSlot = mustPresent(server.database.slots.get('c_1_1_15'), 'ghostSlot');
    ghostSlot.city_id = 'ghost_city_999';
    ghostSlot.free = false;
    mustPresent(server.database.players.get(hist100.playerId), 'h100Player').city_id =
      hist100.cityId;
    const pairId = makeOrderedPairId(active29.slotId, ghostSlot.id);
    const orderedA = active29.slotId < ghostSlot.id ? active29.slotId : ghostSlot.id;
    const orderedB = active29.slotId < ghostSlot.id ? ghostSlot.id : active29.slotId;
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: orderedA,
      slot_b: orderedB,
      city_a: 'stale_city_a',
      city_b: 'stale_city_b',
      version: 1,
      ports: {},
    });

    // 运行 tick 触发每日 04:00 维护（预算充足时同次或下次 tick 都会把入队的 city_end 归档）
    const tick1 = await server.runTick({ budgetMs: 5_000 });
    expect(tick1.executedDailyMaintenance).toBe(1);
    const tick2 = await server.runTick({ budgetMs: 5_000 });
    expect(tick1.executedCityEnds + tick2.executedCityEnds).toBeGreaterThanOrEqual(1);

    // 验证全部 6 阶段结果
    expect(server.database.cities.get(inactive30.cityId)).toMatchObject({
      status: 'history',
      end_reason: 'inactive',
    });
    expect(server.database.cities.get(active29.cityId)?.status).toBe('active');

    expect(server.database.cities.has(hist180.cityId)).toBe(false);
    expect(server.database.verifiedFiles.has(visit180)).toBe(false);
    expect(server.database.cities.has(hist100.cityId)).toBe(true);

    expect(server.database.mails.has('m_exp_notice')).toBe(false);
    expect(server.database.mails.has('m_unresolved_pending')).toBe(true);
    expect(server.database.slotOffers.has('offer_exp')).toBe(false);
    expect(server.database.invitations.has('INVEXPIRED01')).toBe(false);
    expect(server.database.invitations.has('INVACTIVE001')).toBe(true);
    expect(expHoldSlot.held_by).toBeNull();
    expect(expInviteSlot.held_by).toBeNull();
    expect(expInviteSlot.held_for).toBeNull();
    expect(liveInviteSlot.held_by).toBe(active29.playerId);
    expect(liveInviteSlot.held_for).toBe('invite');
    expect(server.database.credits.has(`opening:${active29.cityId}`)).toBe(false);
    expect(server.database.credits.has('ad_money:unapplied_old')).toBe(true);
    expect(server.database.regionResults.has('c_1_1_1')).toBe(false);
    expect(server.database.foreignMarkets.size).toBeGreaterThan(0);

    expect(ghostSlot).toMatchObject({ city_id: null, free: true });
    expect(server.database.players.get(hist100.playerId)?.city_id).toBeNull();
    const fixedPair = mustPresent(server.database.borderPairs.get(pairId), 'fixedPair');
    expect(fixedPair.version).toBe(2);
    expect(fixedPair.city_a).toBe(orderedA === active29.slotId ? active29.cityId : null);
    expect(fixedPair.city_b).toBe(orderedB === active29.slotId ? active29.cityId : null);

    // 验证游标分段暂停：预算耗尽时准确返回 nextCursor
    const paused = await runDailyMaintenanceJob(
      {
        identity: server.app.identity,
        city: server.app.city,
        world: server.app.world,
        trade: server.app.trade,
        ops: server.app.ops,
        now: () => nowMs,
      },
      { nowMs, budgetDeadlineMs: nowMs, cursor: { phase: 'reconcile', subStage: 'slots' } },
    );
    expect(paused).toEqual({
      completed: false,
      nextCursor: { phase: 'reconcile', subStage: 'slots' },
    });
  });
});
