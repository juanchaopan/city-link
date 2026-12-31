import {
  accountDeleteResultSchema,
  buildViolatedCityDisplayName,
  cityNeighborsResultSchema,
  cityRenameResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { CONFIG_VERSION } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryCityRepository } from './adapters/memory/city-repository';
import { createMemoryIdentityRepository } from './adapters/memory/identity-repository';
import { createMemoryDatabase } from './adapters/memory/store';
import { createMemoryTradeRepository } from './adapters/memory/trade-repository';
import { createMemoryWorldRepository } from './adapters/memory/world-repository';
import { runDailyMaintenanceJob } from './app-maintenance';
import { createMemoryServer } from './memory';
import { DAY_MS, makeOrderedPairId } from './modules/shared';
import type { SlotDoc } from './modules/world';
import {
  buildMaintenanceDeps,
  createCityForPlayer as createCity,
  emptySyncChanges as emptyChanges,
  mustOk,
  mustPresent,
} from './testing/account-city-test-helpers';

describe('服务端正确性审查 Batch A 回归测试（#39）', () => {
  it('#1: 内存 beginAccountDeleteTransaction 不误删重注册新玩家映射，且快速通道 beginCityEnd 瞬时失败不返回 INTERNAL', async () => {
    const nowMs = Date.UTC(2026, 11, 10, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCity(server, 'ba-del-1', '首城');

    // 1. 快速通道里 beginCityEnd 抛出瞬时异常 -> account.delete 仍返回 deleted: true，由 tick 接力完成清理
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const beginSpy = vi
      .spyOn(server.app.city, 'beginCityEnd')
      .mockRejectedValueOnce(new Error('transient db blip'));
    const delRes = mustOk(
      await server.call(
        { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
        'ba-del-1',
      ),
      (d) => accountDeleteResultSchema.parse(d),
    );
    expect(delRes.deleted).toBe(true);
    beginSpy.mockRestore();
    warnSpy.mockRestore();

    // 同一 openid 立刻重注册新玩家
    const reEntered = mustOk(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'ba-del-1'),
      (d) => enterResultSchema.parse(d),
    );
    expect(reEntered.playerId).not.toBe(a.playerId);

    // 模拟迟到并发调用对旧 playerId 再跑 beginAccountDeleteTransaction -> 绝不误删新玩家 player_openid 映射
    const idRepo = createMemoryIdentityRepository(server.database);
    const openidHash = server.app.identity.hashOpenid('ba-del-1');
    expect(
      await idRepo.beginAccountDeleteTransaction({
        openidHash,
        playerId: a.playerId,
        nowMs: nowMs + 1_000,
      }),
    ).toEqual({ began: false, cityId: null });
    expect(server.database.playerOpenids.get(openidHash)).toBe(reEntered.playerId);

    // tick 接力把旧账号与旧城彻底清理完毕，且新玩家不受影响
    await server.runTick({ budgetMs: 3_000 });
    expect(server.database.players.has(a.playerId)).toBe(false);
    expect(server.database.cities.has(a.cityId)).toBe(false);
    expect(server.database.players.has(reEntered.playerId)).toBe(true);
    expect(server.database.playerOpenids.get(openidHash)).toBe(reEntered.playerId);
  });

  it('#2: daily_maintenance reconcile 跳过合法 ending 城市（不提前释位/清 player/改 border_pair）并补入队 city_end', async () => {
    const nowMs = Date.UTC(2026, 11, 11, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCity(server, 'ba-rec-a', '结束中甲');
    const b = await createCity(server, 'ba-rec-b', '结束中乙');

    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const aIsFirst = a.slotId < b.slotId;
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: aIsFirst ? a.slotId : b.slotId,
      slot_b: aIsFirst ? b.slotId : a.slotId,
      city_a: aIsFirst ? a.cityId : null,
      city_b: aIsFirst ? null : a.cityId,
      version: 2,
      ports: {},
    });

    // a 处于 ending(step 1) 且 border_pair 指向 a；b 处于 ending(step 3) 且 border_pair 已清为 null 但 slot 尚未释放
    expect(await server.app.city.beginCityEnd(a.cityId, 'inactive')).toBe(true);
    expect(await server.app.city.beginCityEnd(b.cityId, 'bankrupt')).toBe(true);
    mustPresent(server.database.cities.get(b.cityId), 'bCity').end_step = 3;
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(false);
    expect(server.database.jobs.has(`city_end_${b.cityId}`)).toBe(false);

    const outcome = await runDailyMaintenanceJob(
      buildMaintenanceDeps(server, () => nowMs),
      {
        nowMs,
        budgetDeadlineMs: nowMs + 5_000,
        cursor: { phase: 'reconcile', subStage: 'slots' },
      },
    );
    expect(outcome.completed).toBe(true);

    // 均不得提前释放 slot、清 player.city_id 或改写 border_pair
    expect(server.database.slots.get(a.slotId)).toMatchObject({ city_id: a.cityId, free: false });
    expect(server.database.slots.get(b.slotId)).toMatchObject({ city_id: b.cityId, free: false });
    expect(server.database.players.get(a.playerId)?.city_id).toBe(a.cityId);
    expect(server.database.players.get(b.playerId)?.city_id).toBe(b.cityId);
    expect(server.database.borderPairs.get(pairId)).toMatchObject({
      city_a: aIsFirst ? a.cityId : null,
      city_b: aIsFirst ? null : a.cityId,
      version: 2,
    });
    // 兜底补入队 city_end
    expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(true);
    expect(server.database.jobs.has(`city_end_${b.cityId}`)).toBe(true);
  });

  it('#3: cleanupSinglePairAttempt 检测到位置已分配给新城时直接跳过，绝不破坏新城的边界接口', async () => {
    const nowMs = Date.UTC(2026, 11, 12, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const oldCity = await createCity(server, 'ba-own-old', '旧主城');
    const neighbor = await createCity(server, 'ba-own-nb', '常驻邻城');

    expect(await server.app.city.beginCityEnd(oldCity.cityId, 'player_ended')).toBe(true);
    // 模拟并发或恢复场景：该位置在 border_pair 上已归属新城市 new_city_99 且已有已连通高速
    const pairId = makeOrderedPairId(oldCity.slotId, neighbor.slotId);
    const oldIsA = oldCity.slotId < neighbor.slotId;
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: oldIsA ? oldCity.slotId : neighbor.slotId,
      slot_b: oldIsA ? neighbor.slotId : oldCity.slotId,
      city_a: oldIsA ? 'new_city_99' : neighbor.cityId,
      city_b: oldIsA ? neighbor.cityId : 'new_city_99',
      version: 5,
      ports: {
        highway: {
          cell: 66,
          ever_connected: true,
          side_a: { head: 'highway', state: 'connected', matched: true },
          side_b: { head: 'highway', state: 'connected', matched: true },
        },
      },
    });

    await server.app.city.runCityEnd(oldCity.cityId, 'player_ended');
    const untouched = mustPresent(server.database.borderPairs.get(pairId), 'pair');
    expect(untouched.version).toBe(5);
    expect(oldIsA ? untouched.city_a : untouched.city_b).toBe('new_city_99');
    expect(untouched.ports.highway?.side_a.head).toBe('highway');
    expect(untouched.ports.highway?.side_b.head).toBe('highway');
  });

  it('#4: city.rename 原子递增 sync_seq，阻断并发在途 city.sync 盖章覆盖改名扣费与快照名', async () => {
    let nowMs = Date.UTC(2026, 11, 13, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createCity(server, 'ba-ren-sync', '初名城');
    const cityDoc = mustPresent(server.database.cities.get(a.cityId), 'city');
    cityDoc.credits_applied = 1;
    cityDoc.money = 1_000_000;
    cityDoc.save_money = 1_000_000;
    cityDoc.name_changed_at = nowMs - DAY_MS; // 30 天内，改名将扣费 500,000 分
    expect(cityDoc.sync_seq).toBe(0);

    // 模拟真实并发竞态：city.sync 已按旧 city（money=1_000_000, name='初名城', sync_seq=0）算好补丁并写完临时已核文件，
    // 在调用 stampCitySync 前瞬间，city.rename 提交（扣费至 500_000、改名为 '新名城'、sync_seq 0->1）。
    let injectedRename = false;
    let renameResultMoney = -1;
    const origSetFile = server.database.verifiedFiles.set.bind(server.database.verifiedFiles);
    const writeSpy = vi
      .spyOn(server.database.verifiedFiles, 'set')
      .mockImplementation((key, bytes) => {
        const out = origSetFile(key, bytes);
        if (!injectedRename && key.startsWith(`verified/${a.cityId}/`)) {
          injectedRename = true;
          const repo = createMemoryCityRepository(server.database);
          void repo
            .renameCityTransaction({
              cityId: a.cityId,
              playerId: a.playerId,
              name: '新名城',
              serverNow: nowMs,
              freeIntervalMs: 30 * DAY_MS,
              renameFee: 500_000,
            })
            .then((r) => {
              if (r.status === 'renamed') renameResultMoney = r.money;
            });
        }
        return out;
      });

    nowMs += 60_000;
    const syncRes = await server.call(
      {
        action: 'city.sync',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        batchId: 'b-race-rename',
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
      },
      'ba-ren-sync',
    );
    writeSpy.mockRestore();

    // 旧 sync_seq=0 盖章被拒后基于新状态重试成功：绝不把扣费后的 money/save_money 或 city_snapshot.name 覆盖回旧值
    expect(injectedRename).toBe(true);
    expect(renameResultMoney).toBe(500_000);
    expect(syncRes.ok).toBe(true);
    expect(server.database.cities.get(a.cityId)).toMatchObject({
      name: '新名城',
      name_status: 'approved',
      money: 500_000,
      save_money: 500_000,
      sync_seq: 2,
    });
    expect(server.database.citySnapshots.get(a.cityId)?.name).toBe('新名城');

    // 再验证直接调用 city.rename 接口也会原子推进 sync_seq
    const secondRename = mustOk(
      await server.call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          name: '再改名城',
        },
        'ba-ren-sync',
      ),
      (d) => cityRenameResultSchema.parse(d),
    );
    expect(secondRename).toMatchObject({ name: '再改名城', money: 0 });
    expect(server.database.cities.get(a.cityId)?.sync_seq).toBe(3);
  });

  it('#6: purgeHistoryCityWithFiles 先验 history 并先删云存储文件，非历史城绝不误删文件', async () => {
    const nowMs = Date.UTC(2026, 11, 14, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCity(server, 'ba-purge-order', '顺序城');
    const visitFile = `visit/${a.cityId}/1.bin.gz`;
    server.database.verifiedFiles.set(visitFile, new Uint8Array([1, 2]));
    const cityDoc = mustPresent(server.database.cities.get(a.cityId), 'city');
    cityDoc.visit_file = visitFile;

    // 1. 活跃城调用 purgeHistoryCityWithFiles 返回 false 且保留 visit_file
    expect(await server.app.city.purgeHistoryCityWithFiles(cityDoc)).toBe(false);
    expect(server.database.verifiedFiles.has(visitFile)).toBe(true);

    // 2. 归档 history 后：删除文件一定发生在删 city 文档之前
    await server.app.city.beginCityEnd(a.cityId, 'player_ended');
    await server.app.city.runCityEnd(a.cityId, 'player_ended');
    const order: string[] = [];
    const origDeleteFile = server.database.verifiedFiles.delete.bind(server.database.verifiedFiles);
    const origDeleteCity = server.database.cities.delete.bind(server.database.cities);
    const fileSpy = vi.spyOn(server.database.verifiedFiles, 'delete').mockImplementation((k) => {
      order.push(`file:${k}`);
      return origDeleteFile(k);
    });
    const citySpy = vi.spyOn(server.database.cities, 'delete').mockImplementation((k) => {
      order.push(`city:${k}`);
      return origDeleteCity(k);
    });

    const histDoc = mustPresent(server.database.cities.get(a.cityId), 'histDoc');
    expect(await server.app.city.purgeHistoryCityWithFiles(histDoc)).toBe(true);
    expect(order).toEqual([`file:${visitFile}`, `city:${a.cityId}`]);
    fileSpy.mockRestore();
    citySpy.mockRestore();
  });

  it('#7: daily_maintenance 清理过期 credit 时严格遵守 min(credits_applied, save_credits_applied)', async () => {
    const nowMs = Date.UTC(2026, 11, 15, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCity(server, 'ba-credit-save', '存档入账城');
    const cityDoc = mustPresent(server.database.cities.get(a.cityId), 'city');
    cityDoc.save_file = `saves/${a.cityId}/1.ctsv.gz`;
    cityDoc.credits_applied = 3;
    cityDoc.save_credits_applied = 1;

    const oldAt = nowMs - 10 * DAY_MS;
    mustPresent(server.database.credits.get(`opening:${a.cityId}`), 'c1').created_at = oldAt;
    server.database.credits.set('ad_money:s2', {
      id: 'ad_money:s2',
      city_id: a.cityId,
      seq: 2,
      source: 'ad_money',
      source_id: 's2',
      amount: 10_000,
      game_date: 1,
      created_at: oldAt,
    });
    server.database.credits.set('ad_money:s3', {
      id: 'ad_money:s3',
      city_id: a.cityId,
      seq: 3,
      source: 'ad_money',
      source_id: 's3',
      amount: 20_000,
      game_date: 1,
      created_at: oldAt,
    });

    await runDailyMaintenanceJob(
      buildMaintenanceDeps(server, () => nowMs),
      {
        nowMs,
        budgetDeadlineMs: nowMs + 5_000,
        cursor: { phase: 'expired_records', subStage: 'credit' },
      },
    );

    // seq=1 <= save_credits_applied(1) 应被删；seq=2、3 > save_credits_applied(1) 必须保留供存档重放
    expect(server.database.credits.has(`opening:${a.cityId}`)).toBe(false);
    expect(server.database.credits.has('ad_money:s2')).toBe(true);
    expect(server.database.credits.has('ad_money:s3')).toBe(true);
  });

  it('#8: 并发注销导致 player 在建城事务前变为 deleting 时，city.create 返回 ACCOUNT_RESTRICTED 且不占空位', async () => {
    const nowMs = Date.UTC(2026, 11, 16, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const entered = mustOk(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'ba-race-create'),
      (d) => enterResultSchema.parse(d),
    );
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'ba-race-create',
    );
    const preview = mustOk(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'ba-race-create',
      ),
      (d) => slotPreviewResultSchema.parse(d),
    );

    // 模拟审核名称期间另一并发请求启动注销将 player.status 置为 deleting
    const checkSpy = vi.spyOn(server.app.identity, 'checkText').mockImplementationOnce(async () => {
      const p = mustPresent(server.database.players.get(entered.playerId), 'player');
      p.status = 'deleting';
      return Promise.resolve('pass' as const);
    });

    const res = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: preview.current.slotId,
        name: '并发新城',
      },
      'ba-race-create',
    );
    checkSpy.mockRestore();

    expect(res).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
    expect(server.database.slots.get(preview.current.slotId)).toMatchObject({
      free: true,
      city_id: null,
    });
  });

  it('#9: 违规城市名在 city.neighbors、slot.preview 邻城摘要、neighbor_moved_in 与 neighbor_ended 站内信中均由服务端掩码', async () => {
    const nowMs = Date.UTC(2026, 11, 17, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCity(server, 'ba-mask-a', '观察城');
    const b = await createCity(server, 'ba-mask-b', '原违规城名');
    const playerB = mustPresent(server.database.players.get(b.playerId), 'playerB');
    playerB.avatar_id = 6; // 狐狸 -> 狐狸的城市
    const expectedMaskedB = buildViolatedCityDisplayName(6);
    const cityB = mustPresent(server.database.cities.get(b.cityId), 'cityB');
    cityB.name_status = 'violated';
    const snapB = server.database.citySnapshots.get(b.cityId);
    if (snapB) snapB.avatar_id = 6;

    // 1. city.neighbors（有快照）返回掩码后的名称
    const neighbors1 = mustOk(
      await server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: a.cityId },
        'ba-mask-a',
      ),
      (d) => cityNeighborsResultSchema.parse(d),
    );
    const foundB1 = neighbors1.neighbors.find((n) => n.city?.cityId === b.cityId);
    expect(foundB1?.city?.name).toBe(expectedMaskedB);

    // 2. city.neighbors（删快照回退查 player）同样返回掩码后的名称
    server.database.citySnapshots.delete(b.cityId);
    const neighbors2 = mustOk(
      await server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: a.cityId },
        'ba-mask-a',
      ),
      (d) => cityNeighborsResultSchema.parse(d),
    );
    expect(neighbors2.neighbors.find((n) => n.city?.cityId === b.cityId)?.city?.name).toBe(
      expectedMaskedB,
    );

    // 3. loadNeighborCitySummaries（供 slot.preview 邻城展示）返回掩码后的名称
    const summaryMap = await server.app.city.getNeighborCitySummaries([b.cityId]);
    expect(summaryMap.get(b.cityId)).toEqual({ name: expectedMaskedB, avatarId: 6 });

    // 4. neighbor_moved_in 通知信载荷使用掩码名称
    await server.app.city.runCityMoveIn(b.cityId);
    const moveInMail = server.database.mails.get(`move_in_${b.cityId}_${a.cityId}`);
    expect(moveInMail?.payload.cityName).toBe(expectedMaskedB);

    // 5. neighbor_ended 通知信载荷使用掩码名称
    await server.app.city.beginCityEnd(b.cityId, 'player_ended');
    await server.app.city.runCityEnd(b.cityId, 'player_ended');
    const endedMail = server.database.mails.get(`neighbor_ended_${b.cityId}_${a.cityId}`);
    expect(endedMail?.payload.endedCityName).toBe(expectedMaskedB);
  });

  it('#16: daily_maintenance expired_history 使用单次批量 listHistoryCitiesByPlayers 并在预算耗尽时于查库前中止', async () => {
    let nowMs = Date.UTC(2026, 11, 18, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const createdIds: { playerId: string; cityId: string }[] = [];
    for (let i = 0; i < 4; i += 1) {
      const c = await createCity(server, `ba-eh-${String(i)}`, `远古城${String(i)}`);
      await server.app.city.beginCityEnd(c.cityId, 'player_ended');
      await server.app.city.runCityEnd(c.cityId, 'player_ended');
      mustPresent(server.database.players.get(c.playerId), 'p').last_online_at =
        nowMs - 200 * DAY_MS;
      createdIds.push({ playerId: c.playerId, cityId: c.cityId });
    }

    const batchSpy = vi.spyOn(server.app.city, 'listHistoryCitiesByPlayers');
    const singleSpy = vi.spyOn(server.app.city, 'listCitiesByPlayer');

    // 1. 正常批量执行：4 个玩家仅触发 1 次批量 listHistoryCitiesByPlayers，0 次 N+1 listCitiesByPlayer
    const maintDeps = buildMaintenanceDeps(server, () => nowMs);
    const res = await runDailyMaintenanceJob(maintDeps, {
      nowMs,
      budgetDeadlineMs: nowMs + 5_000,
      cursor: { phase: 'expired_history' },
    });
    expect(res.completed).toBe(true);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(singleSpy).not.toHaveBeenCalled();
    for (const item of createdIds) {
      expect(server.database.cities.has(item.cityId)).toBe(false);
    }

    // 2. 预算在 listInactivePlayers 返回后耗尽 -> 绝不发起 listHistoryCitiesByPlayers 并立即返回 expired_history 游标
    batchSpy.mockClear();
    const extra = await createCity(server, 'ba-eh-budget', '预算城');
    await server.app.city.beginCityEnd(extra.cityId, 'player_ended');
    await server.app.city.runCityEnd(extra.cityId, 'player_ended');
    mustPresent(server.database.players.get(extra.playerId), 'extraP').last_online_at =
      nowMs - 200 * DAY_MS;

    const origListInactive = server.app.identity.listInactivePlayers.bind(server.app.identity);
    const inactiveSpy = vi
      .spyOn(server.app.identity, 'listInactivePlayers')
      .mockImplementationOnce(async (inp) => {
        const list = await origListInactive(inp);
        nowMs += 10_000;
        return list;
      });
    const paused = await runDailyMaintenanceJob(maintDeps, {
      nowMs,
      budgetDeadlineMs: nowMs + 5_000,
      cursor: { phase: 'expired_history' },
    });
    inactiveSpy.mockRestore();
    expect(paused).toEqual({ completed: false, nextCursor: { phase: 'expired_history' } });
    expect(batchSpy).not.toHaveBeenCalled();
    expect(server.database.cities.has(extra.cityId)).toBe(true);
  });

  it('#19: 5 个内存分页查询均按确定性码点升序排序（":" < "_"），游标翻页绝不跳漏', async () => {
    const db = createMemoryDatabase();
    const ids = ['offline_double:1', 'offline:1', 'offline_extend:1', 'offline:2'];
    // 按严格码点序应为: 'offline:1' < 'offline:2' < 'offline_double:1' < 'offline_extend:1'
    const expectedOrder = ['offline:1', 'offline:2', 'offline_double:1', 'offline_extend:1'];

    for (const id of ids) {
      db.credits.set(id, {
        id,
        city_id: 'c1',
        seq: 1,
        source: 'offline',
        source_id: id,
        amount: 100,
        game_date: 1,
        created_at: 100,
      });
      db.players.set(id, {
        id,
        kind: 'human',
        nickname: '',
        avatar_id: 1,
        name_status: 'default',
        privacy_version: 1,
        privacy_agreed_at: 1,
        created_at: 1,
        last_online_at: 100,
        status: 'active',
        city_id: `city_${id}`,
        city_count: 1,
        levels_rewarded: [],
        guide_connect_done: false,
      });
      db.borderPairs.set(id, {
        id,
        slot_a: 's1',
        slot_b: 's2',
        city_a: null,
        city_b: null,
        version: 1,
        ports: {},
      });
      db.slots.set(id, {
        id,
        city_id: `city_${id}`,
        free: false,
      } as SlotDoc);
    }

    const tradeRepo = createMemoryTradeRepository(db);
    const idRepo = createMemoryIdentityRepository(db);
    const cityRepo = createMemoryCityRepository(db);
    const worldRepo = createMemoryWorldRepository(db);

    async function drainAll(fetchPage: (afterId?: string) => Promise<{ id: string }[]>) {
      const seen: string[] = [];
      let afterId: string | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await fetchPage(afterId);
        if (page.length === 0) break;
        for (const item of page) seen.push(item.id);
        afterId = page[page.length - 1]?.id;
      }
      return seen;
    }

    expect(await drainAll((after) => tradeRepo.listOldCreditsBatch(1_000, 1, after))).toEqual(
      expectedOrder,
    );
    expect(
      await drainAll((after) =>
        idRepo.listInactivePlayers({
          lastOnlineAtLte: 1_000,
          requireActiveCity: false,
          limit: 1,
          afterId: after,
        }),
      ),
    ).toEqual(expectedOrder);
    expect(await drainAll((after) => idRepo.listPlayersWithCityId(1, after))).toEqual(
      expectedOrder,
    );
    expect(await drainAll((after) => cityRepo.listBorderPairsPaginated(1, after))).toEqual(
      expectedOrder,
    );
    expect(await drainAll((after) => worldRepo.listOccupiedSlotsPaginated(1, after))).toEqual(
      expectedOrder,
    );
  });
});
