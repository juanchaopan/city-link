import {
  adBeginResultSchema,
  adCompleteResultSchema,
  adFreeClaimResultSchema,
  buildViolatedCityDisplayName,
  cityCreateResultSchema,
  cityDeleteHistoryResultSchema,
  cityListResultSchema,
  cityRegisterVisitResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  createCityForPlayer,
  emptySyncChanges as emptyChanges,
  mustOk,
  mustPresent,
} from '../../../testing/account-city-test-helpers';
import { makeOfflineClaim } from '../../../testing/trade-ad-harness';
import { makeOrderedPairId } from '../../shared';
import type { BorderPortDoc, BorderPortSideDoc } from '../repository/city-repository';
import { executeCityEndJob } from './city-tick';
import { MAX_LISTED_HISTORY_CITIES } from './city-my-city';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function sideOfSlot(
  ourSlotId: string,
  otherSlotId: string,
): { ours: 'a' | 'b'; theirs: 'a' | 'b' } {
  return ourSlotId < otherSlotId ? { ours: 'a', theirs: 'b' } : { ours: 'b', theirs: 'a' };
}

function makeOrderedPairBase(
  slotA: string,
  slotB: string,
  cityA: string | null,
  cityB: string | null,
) {
  const swapped = slotA > slotB;
  return {
    id: makeOrderedPairId(slotA, slotB),
    slot_a: swapped ? slotB : slotA,
    slot_b: swapped ? slotA : slotB,
    city_a: swapped ? cityB : cityA,
    city_b: swapped ? cityA : cityB,
  };
}

function buildPort(
  cell: number,
  sides: { ours: 'a' | 'b' },
  oursDoc: BorderPortSideDoc,
  theirsDoc: BorderPortSideDoc,
  everConnected = false,
): BorderPortDoc {
  return {
    cell,
    ...(everConnected ? { ever_connected: true } : {}),
    side_a: sides.ours === 'a' ? oursDoc : theirsDoc,
    side_b: sides.ours === 'a' ? theirsDoc : oursDoc,
  };
}

function readSide(port: BorderPortDoc | undefined, side: 'a' | 'b'): BorderPortSideDoc | undefined {
  if (!port) return undefined;
  return side === 'a' ? port.side_a : port.side_b;
}

function seedCityFiles(server: MemoryServer, cityId: string, visitFile: string) {
  const saveFile = `saves/${cityId}/full.ctsv.gz`;
  const verifiedFile = `verified/${cityId}/1.ctvf.gz`;
  const city = mustPresent(server.database.cities.get(cityId), 'city');
  city.save_file = saveFile;
  city.verified_file = verifiedFile;
  city.visit_file = visitFile;
  city.visit_sync_seq = 1;
  server.database.verifiedFiles.set(saveFile, new Uint8Array([1, 2]));
  server.database.verifiedFiles.set(verifiedFile, new Uint8Array([3, 4]));
  server.database.verifiedFiles.set(visitFile, new Uint8Array([5, 6]));
  return { saveFile, verifiedFile, visitFile };
}

function seedThreeCityBorderFixture(
  server: MemoryServer,
  a: { playerId: string; cityId: string; slotId: string },
  b: { playerId: string; cityId: string; slotId: string },
  c: { playerId: string; cityId: string; slotId: string },
  nowMs: number,
) {
  const abSides = sideOfSlot(a.slotId, b.slotId);
  const abBase = makeOrderedPairBase(a.slotId, b.slotId, a.cityId, b.cityId);
  server.database.borderPairs.set(abBase.id, {
    ...abBase,
    version: 3,
    next_due_at: nowMs + DAY_MS,
    ports: {
      highway: buildPort(
        40,
        abSides,
        { head: 'highway', state: 'connected', matched: true },
        {
          head: 'ramp',
          state: 'frozen',
          matched: false,
          deadline: nowMs + 2 * DAY_MS,
          connect_construction: 701,
          connect_finish: nowMs + HOUR_MS,
        },
        true,
      ),
      rail: buildPort(
        90,
        abSides,
        { head: 'rail', state: 'connected', matched: true },
        { head: 'rail', state: 'none', matched: true },
        true,
      ),
    },
  });
  const bCity = mustPresent(server.database.cities.get(b.cityId), 'bCity');
  bCity.protected_until = nowMs - DAY_MS;
  bCity.running_port = { pairId: abBase.id, kind: 'highway', side: abSides.theirs };

  const bcSides = sideOfSlot(b.slotId, c.slotId);
  const bcBase = makeOrderedPairBase(b.slotId, c.slotId, b.cityId, c.cityId);
  server.database.borderPairs.set(bcBase.id, {
    ...bcBase,
    version: 1,
    ports: {
      highway: buildPort(
        120,
        bcSides,
        { head: 'none', state: 'queued', since: nowMs - HOUR_MS, matched: false },
        { head: 'highway', state: 'none', matched: true },
      ),
    },
  });

  const endedMailId = `${abBase.id}_${abSides.ours}_highway`;
  server.database.mails.set(endedMailId, {
    id: endedMailId,
    player_id: a.playerId,
    city_id: a.cityId,
    category: 'pending',
    kind: 'border_stub',
    payload: { pairId: abBase.id },
    created_at: nowMs - HOUR_MS,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  });

  return { abPairId: abBase.id, abSides, bcPairId: bcBase.id, bcSides, endedMailId };
}

describe('我的城市、城市结束 6 步接力与参观快照（#39 单元 2）', () => {
  it('6 步 city_end 接力支持中断续跑并完整清理边界、邻居工程退款、排队接口晋升、存档删除与参观快照保留', async () => {
    const nowMs = Date.UTC(2026, 11, 1, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'end6-a', '星海市');
    const b = await createCityForPlayer(server, 'end6-b', '云谷市');
    const c = await createCityForPlayer(server, 'end6-c', '青峰市');
    const fixture = seedThreeCityBorderFixture(server, a, b, c, nowMs);

    const region = mustPresent(server.database.regions.get('c_1_1'), 'region');
    region.city_count = 16;
    region.state = 'full';
    mustPresent(server.database.citySummaries.get(a.cityId), 'aSummary').population = 1_280;
    const files = seedCityFiles(server, a.cityId, `visit/${a.cityId}/1.bin.gz`);

    // 1. inactive 途径原子进入 ending（step 1）
    expect(await server.app.city.beginCityEnd(a.cityId, 'inactive')).toBe(true);
    expect(server.database.cities.get(a.cityId)).toMatchObject({
      status: 'ending',
      end_reason: 'inactive',
      end_step: 1,
      population: 1_280,
    });

    // 2. 用已耗尽预算模拟中断，验证保留在 end_step=1，随后放宽预算完整跑完 2..6
    const tickDeps = {
      repository: createMemoryCityRepository(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      world: server.app.world,
      ops: server.app.ops,
      now: () => nowMs,
    };
    expect(await executeCityEndJob(tickDeps, a.cityId, nowMs)).toBe(false);
    expect(server.database.cities.get(a.cityId)?.end_step).toBe(1);
    expect(await executeCityEndJob(tickDeps, a.cityId)).toBe(true);

    // 3. 校验全部 6 步产物
    expect(server.database.cities.get(a.cityId)).toMatchObject({
      status: 'history',
      end_step: 6,
      population: 1_280,
      save_file: null,
      verified_file: null,
      visit_file: files.visitFile,
    });
    expect(server.database.citySummaries.get(a.cityId)?.ended).toBe(true);
    expect(server.database.slots.get(a.slotId)).toMatchObject({ city_id: null, free: true });
    expect(server.database.players.get(a.playerId)?.city_id).toBeNull();
    expect(region).toMatchObject({ city_count: 15, state: 'open' });
    expect(server.database.verifiedFiles.has(files.saveFile)).toBe(false);
    expect(server.database.verifiedFiles.has(files.verifiedFile)).toBe(false);
    expect(server.database.verifiedFiles.has(files.visitFile)).toBe(true);

    const cleanedAb = mustPresent(server.database.borderPairs.get(fixture.abPairId), 'cleanedAb');
    expect(fixture.abSides.ours === 'a' ? cleanedAb.city_a : cleanedAb.city_b).toBeNull();
    expect(readSide(cleanedAb.ports.highway, fixture.abSides.theirs)).toMatchObject({
      head: 'none',
      state: 'none',
      connect_construction: null,
      cancelled_construction: 701,
    });
    expect(readSide(cleanedAb.ports.rail, fixture.abSides.theirs)).toMatchObject({
      head: 'rail',
      state: 'none',
    });
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId: fixture.bcPairId,
      kind: 'highway',
      side: fixture.bcSides.ours,
    });
    expect(server.database.mails.get(fixture.endedMailId)).toMatchObject({
      city_id: '',
      player_id: '',
    });
    expect(server.database.mails.get(`neighbor_ended_${a.cityId}_${b.cityId}`)).toBeDefined();
  });

  it('无 border_pair 的相邻活跃邻居在城市结束时仍收到幂等 neighbor_ended 站内信', async () => {
    const nowMs = Date.UTC(2026, 11, 2, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'nopair-a', '西岭市');
    const b = await createCityForPlayer(server, 'nopair-b', '东湖市');
    const adjSlots = await server.app.world.getAdjacentSlots(a.slotId);
    expect(adjSlots.some((s) => s.id === b.slotId)).toBe(true);
    expect(server.database.borderPairs.size).toBe(0);

    expect(await server.app.city.beginCityEnd(a.cityId, 'player_ended')).toBe(true);
    await server.app.city.runCityEnd(a.cityId, 'player_ended');
    expect(server.database.mails.get(`neighbor_ended_${a.cityId}_${b.cityId}`)).toMatchObject({
      player_id: b.playerId,
      city_id: b.cityId,
      kind: 'neighbor_ended',
    });
  });

  it('覆盖其余三种结束触发（border_deadline、bankrupt、player_ended via ad.complete），均完整归档', async () => {
    let nowMs = Date.UTC(2026, 11, 3, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });

    // 1. bankrupt：同步判定破产保护到期 -> 进入 ending -> tick 归档 history
    const pBankrupt = await createCityForPlayer(server, 'trig-bankrupt', '破产城');
    const bkCity = mustPresent(server.database.cities.get(pBankrupt.cityId), 'bkCity');
    bkCity.credits_applied = 1;
    bkCity.money = BALANCE_CONFIG_V1.money.bankruptcyRedlines[0] - 10_000;
    bkCity.bankrupt_since = nowMs - 13 * HOUR_MS;
    bkCity.bankrupt_deadline = nowMs - 1_000;
    bkCity.bankrupt_online_left = 0;

    nowMs += 60_000;
    const syncRes = await server.call(
      {
        action: 'city.sync',
        protocolVersion: PROTOCOL_VERSION,
        cityId: pBankrupt.cityId,
        batchId: 'b-bk-end',
        partIndex: 1,
        partCount: 1,
        sessionId: pBankrupt.sessionId,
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
      'trig-bankrupt',
    );
    expect(syncRes).toMatchObject({ ok: false, code: 'CITY_ENDED' });
    expect(server.database.cities.get(pBankrupt.cityId)?.end_reason).toBe('bankrupt');
    await server.runTick({ budgetMs: 1_500 });
    expect(server.database.cities.get(pBankrupt.cityId)?.status).toBe('history');

    // 2. border_deadline：tick 检测到宽限到期 -> 置 ending 并由 city_end 归档 history
    const pBorderA = await createCityForPlayer(server, 'trig-border-a', '发线城');
    const pBorderB = await createCityForPlayer(server, 'trig-border-b', '超时城');
    const sides = sideOfSlot(pBorderA.slotId, pBorderB.slotId);
    const pairBase = makeOrderedPairBase(
      pBorderA.slotId,
      pBorderB.slotId,
      pBorderA.cityId,
      pBorderB.cityId,
    );
    server.database.borderPairs.set(pairBase.id, {
      ...pairBase,
      version: 1,
      next_due_at: nowMs - 1_000,
      ports: {
        highway: buildPort(
          60,
          sides,
          { head: 'highway', state: 'none', matched: true },
          { head: 'none', state: 'running', matched: false, deadline: nowMs - 2 * HOUR_MS },
        ),
      },
    });
    await server.runTick({ budgetMs: 1_500 });
    expect(server.database.cities.get(pBorderB.cityId)).toMatchObject({
      status: 'history',
      end_reason: 'border_deadline',
      end_step: 6,
    });

    // 3. player_ended via ad.complete（快速通道免等 tick 直接归档）
    const pAd = await createCityForPlayer(server, 'trig-ad-end', '视频结城');
    const begun = mustOk(
      await server.call(
        {
          action: 'ad.begin',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'end_city',
          cityId: pAd.cityId,
        },
        'trig-ad-end',
      ),
      (d) => adBeginResultSchema.parse(d),
    );
    const done = mustOk(
      await server.call(
        { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId: begun.adGrantId },
        'trig-ad-end',
      ),
      (d) => adCompleteResultSchema.parse(d),
    );
    expect(done.cityEndEnqueued).toBe(true);
    expect(server.database.cities.get(pAd.cityId)).toMatchObject({
      status: 'history',
      end_reason: 'player_ended',
      end_step: 6,
    });
    expect(server.database.jobs.get(`city_end_${pAd.cityId}`)?.state).toBe('done');
  });

  it('end_city 快速通道后立即 slot.preview + 并发双设备 city.create 只建一座城；滞留 ending 时 slot.preview 顺带推进或报 WORLD_PREPARING', async () => {
    const nowMs = Date.UTC(2026, 11, 4, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const openid = 'fastpath-player';
    const first = await createCityForPlayer(server, openid, '旧都');

    // 1. ad.freeClaim(end_city) 零 tick 立即归档，紧接 slot.preview + 双设备并发 city.create
    mustOk(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'end_city',
          cityId: first.cityId,
        },
        openid,
      ),
      (d) => adFreeClaimResultSchema.parse(d),
    );
    const preview = mustOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => slotPreviewResultSchema.parse(d),
    );
    expect(preview.previousCityName).toBe('旧都');

    const [c1Res, c2Res] = await Promise.all([
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview.current.slotId,
          name: '新都',
        },
        openid,
      ),
      server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview.current.slotId,
          name: '新都',
        },
        openid,
      ),
    ]);
    const c1 = mustOk(c1Res, (d) => cityCreateResultSchema.parse(d));
    const c2 = mustOk(c2Res, (d) => cityCreateResultSchema.parse(d));
    expect(c1.city.cityId).toBe(c2.city.cityId);
    expect([c1.alreadyCreated, c2.alreadyCreated].sort()).toEqual([false, true]);

    // 2. 模拟城市处于 ending 且 player.city_id 尚未释放：若推进失败则返回 WORLD_PREPARING，恢复后 slot.preview 自动推完并成功
    expect(await server.app.city.beginCityEnd(c1.city.cityId, 'player_ended')).toBe(true);
    const failSpy = vi
      .spyOn(server.app.city, 'prepareSlotActionForEndingCity')
      .mockResolvedValueOnce('still_ending');
    const preparingRes = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      openid,
    );
    expect(preparingRes).toMatchObject({ ok: false, code: 'WORLD_PREPARING' });
    failSpy.mockRestore();

    const okPreview = mustOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => slotPreviewResultSchema.parse(d),
    );
    expect(okPreview.current.slotId).toBeTruthy();
    expect(server.database.cities.get(c1.city.cityId)?.status).toBe('history');
  });

  it('enter/city.list v14 字段完整、违规历史城名不预填、city.deleteHistory 清全量数据并拒活跃/结束中/他人城', async () => {
    let nowMs = Date.UTC(2026, 11, 5, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const openid = 'list-del-player';
    const strangerOpenid = 'stranger-player';
    await createCityForPlayer(server, strangerOpenid, '他人城');

    const first = await createCityForPlayer(server, openid, '违规旧城');
    const visit1 = `visit/${first.cityId}/1.bin.gz`;
    server.database.verifiedFiles.set(visit1, new Uint8Array([9, 8, 7]));
    mustOk(
      await server.call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: first.cityId,
          visitFile: visit1,
          syncSeq: 1,
        },
        openid,
      ),
      (d) => cityRegisterVisitResultSchema.parse(d),
    );
    const firstDoc = mustPresent(server.database.cities.get(first.cityId), 'firstDoc');
    firstDoc.population = 450;
    firstDoc.level = 3;
    firstDoc.name_status = 'violated';
    server.database.offlineClaims.set(
      `${first.cityId}_1000`,
      makeOfflineClaim({ id: `${first.cityId}_1000`, city_id: first.cityId }),
    );
    server.database.rewards.set(`level_reward_${first.playerId}_2`, {
      id: `level_reward_${first.playerId}_2`,
      mail_id: `level_reward_${first.playerId}_2`,
      player_id: first.playerId,
      city_id: first.cityId,
      level: 2,
      money: 1_500_000,
      claimed_at: null,
      doubled: false,
      created_at: nowMs,
    });
    server.database.rewards.set(`level_reward_${first.playerId}_3`, {
      id: `level_reward_${first.playerId}_3`,
      mail_id: `level_reward_${first.playerId}_3`,
      player_id: first.playerId,
      city_id: first.cityId,
      level: 3,
      money: 2_000_000,
      claimed_at: nowMs,
      doubled: false,
      created_at: nowMs,
    });

    // 活跃态禁止删除
    expect(
      await server.call(
        { action: 'city.deleteHistory', protocolVersion: PROTOCOL_VERSION, cityId: first.cityId },
        openid,
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 结束第一座城后 enter 返回完整 v14 endedCity 与 playerNameStatus/playerCityCount
    nowMs += 60_000;
    mustOk(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'end_city',
          cityId: first.cityId,
        },
        openid,
      ),
      (d) => adFreeClaimResultSchema.parse(d),
    );

    const ownerAvatarId = mustPresent(
      server.database.players.get(first.playerId),
      'firstPlayer',
    ).avatar_id;
    const maskedViolatedName = buildViolatedCityDisplayName(ownerAvatarId);
    const enterEnded = mustOk(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => enterResultSchema.parse(d),
    );
    expect(enterEnded.state).toBe('city_ended');
    expect(enterEnded.playerCityCount).toBe(1);
    expect(enterEnded.playerNameStatus).toBe('approved');
    expect(enterEnded.endedCity).toMatchObject({
      cityId: first.cityId,
      name: maskedViolatedName,
      endReason: 'player_ended',
      level: 3,
      population: 450,
      visitFile: visit1,
    });
    expect(enterEnded.endedCity?.regionName).toBeTruthy();
    expect(enterEnded.endedCity?.terrainFileId).toBeTruthy();
    expect(enterEnded.endedCity?.terrainCacheKey).toBeTruthy();

    // 违规历史城名不得预填进 A2（slot.preview.previousCityName 为 null）
    const preview2 = mustOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => slotPreviewResultSchema.parse(d),
    );
    expect(preview2.previousCityName).toBeNull();

    // 开第二座城并同步一次校验 city.list 与 enter activeCity 的 v14 字段
    nowMs += 60_000;
    const second = mustOk(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview2.current.slotId,
          name: '清风市',
        },
        openid,
      ),
      (d) => cityCreateResultSchema.parse(d),
    );
    expect(second.city.nameChangedAt).toBeNull();
    expect(second.city.population).toBe(0);

    nowMs += 60_000;
    mustOk(
      await server.call(
        {
          action: 'city.sync',
          protocolVersion: PROTOCOL_VERSION,
          cityId: second.city.cityId,
          batchId: 'b-sync-pop',
          partIndex: 1,
          partCount: 1,
          sessionId: second.sessionId,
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
        openid,
      ),
      (d) => citySyncResultSchema.parse(d),
    );

    const listed = mustOk(
      await server.call({ action: 'city.list', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => cityListResultSchema.parse(d),
    );
    expect(listed.activeCity).toMatchObject({
      cityId: second.city.cityId,
      name: '清风市',
      level: 1,
      population: 0,
    });
    expect(listed.historyCities).toHaveLength(1);
    expect(listed.historyCities[0]).toMatchObject({
      cityId: first.cityId,
      name: maskedViolatedName,
      nameStatus: 'violated',
      level: 3,
      population: 450,
      endReason: 'player_ended',
      visitFile: visit1,
    });

    // 他人尝试删除 -> NOT_FOUND
    expect(
      await server.call(
        { action: 'city.deleteHistory', protocolVersion: PROTOCOL_VERSION, cityId: first.cityId },
        strangerOpenid,
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 本人删除历史城 -> 清除全部集合与云存储文件
    const deleted = mustOk(
      await server.call(
        { action: 'city.deleteHistory', protocolVersion: PROTOCOL_VERSION, cityId: first.cityId },
        openid,
      ),
      (d) => cityDeleteHistoryResultSchema.parse(d),
    );
    expect(deleted).toMatchObject({ cityId: first.cityId, deleted: true });
    expect(server.database.cities.has(first.cityId)).toBe(false);
    expect(server.database.citySummaries.has(first.cityId)).toBe(false);
    expect(server.database.citySnapshots.has(first.cityId)).toBe(false);
    expect(server.database.cityInboxes.has(first.cityId)).toBe(false);
    expect(server.database.creditCounters.has(first.cityId)).toBe(false);
    expect(
      Array.from(server.database.credits.values()).filter((c) => c.city_id === first.cityId),
    ).toHaveLength(0);
    expect(
      Array.from(server.database.offlineClaims.values()).filter((c) => c.city_id === first.cityId),
    ).toHaveLength(0);
    // 已领奖励被清理，未领跨城升级奖励必须保留供玩家在邮箱继续领取
    expect(server.database.rewards.has(`level_reward_${first.playerId}_3`)).toBe(false);
    expect(server.database.rewards.has(`level_reward_${first.playerId}_2`)).toBe(true);
    expect(server.database.verifiedFiles.has(visit1)).toBe(false);

    const listedAfterDel = mustOk(
      await server.call({ action: 'city.list', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => cityListResultSchema.parse(d),
    );
    expect(listedAfterDel.historyCities).toEqual([]);
  });

  it('city.registerVisit 严格拦截路径穿越与越权，支持 active/ending/history、单调 syncSeq 与旧快照清理', async () => {
    const nowMs = Date.UTC(2026, 11, 6, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'visit-a', '观光城');
    await createCityForPlayer(server, 'visit-b', '旁观城');

    const invalidPaths = [
      `visit/${a.cityId}/../other/1.bin.gz`,
      `visit/${a.cityId}/%2e%2e%2fother/1.bin.gz`,
      `visit/${a.cityId}/1.bin.gz?foo=1`,
      `visit/${a.cityId}/1.bin.gz#frag`,
      `visit/${a.cityId}/1.bin.gz\n`,
      `visit/${a.cityId}/1.bin.gz\0`,
      `visit/${a.cityId}/ 1.bin.gz`,
      `visit/${a.cityId}\\1.bin.gz`,
      `visit/other_city/1.bin.gz`,
      `visit/${a.cityId}/1.json`,
      `visit/${a.cityId}/.bin.gz`,
      `visit/${a.cityId}/01.bin.gz`,
      `visit/${a.cityId}/snap.bin.gz`,
      `visit/${a.cityId}/9.bin.gz`,
      `visit/${a.cityId}/sub/1.bin.gz`,
      `cloud://visit/${a.cityId}/1.bin.gz`,
      `cloud://visit/visit/${a.cityId}/1.bin.gz`,
      `cloud://env-bucket/visit/${a.cityId}/1.bin.gz`,
      `cloud://env..bucket/visit/${a.cityId}/1.bin.gz`,
      `saves/${a.cityId}/full.ctsv.gz`,
    ];
    for (const badPath of invalidPaths) {
      expect(
        await server.call(
          {
            action: 'city.registerVisit',
            protocolVersion: PROTOCOL_VERSION,
            cityId: a.cityId,
            visitFile: badPath,
            syncSeq: 1,
          },
          'visit-a',
        ),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }

    expect(
      await server.call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          visitFile: `visit/${a.cityId}/1.bin.gz`,
          syncSeq: 1,
        },
        'visit-b',
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const f3 = `visit/${a.cityId}/3.bin.gz`;
    server.database.verifiedFiles.set(f3, new Uint8Array([3]));
    const r3 = mustOk(
      await server.call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          visitFile: f3,
          syncSeq: 3,
        },
        'visit-a',
      ),
      (d) => cityRegisterVisitResultSchema.parse(d),
    );
    expect(r3).toMatchObject({ cityId: a.cityId, visitFile: f3, updated: true });

    const f2 = `visit/${a.cityId}/2.bin.gz`;
    const r2 = mustOk(
      await server.call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          visitFile: f2,
          syncSeq: 2,
        },
        'visit-a',
      ),
      (d) => cityRegisterVisitResultSchema.parse(d),
    );
    expect(r2).toMatchObject({ cityId: a.cityId, visitFile: f3, updated: false });
    expect(server.database.verifiedFiles.has(f3)).toBe(true);

    expect(await server.app.city.beginCityEnd(a.cityId, 'player_ended')).toBe(true);
    const f4 = `cloud://env-1.bucket-1/visit/${a.cityId}/4.bin.gz`;
    server.database.verifiedFiles.set(f4, new Uint8Array([4]));
    const r4 = mustOk(
      await server.call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          visitFile: f4,
          syncSeq: 4,
        },
        'visit-a',
      ),
      (d) => cityRegisterVisitResultSchema.parse(d),
    );
    expect(r4).toMatchObject({ cityId: a.cityId, visitFile: f4, updated: true });
    expect(server.database.verifiedFiles.has(f3)).toBe(false);
    expect(server.database.verifiedFiles.has(f4)).toBe(true);

    await server.app.city.runCityEnd(a.cityId, 'player_ended');
    const f5 = `visit/${a.cityId}/5.bin.gz`;
    server.database.verifiedFiles.set(f5, new Uint8Array([5]));
    const r5 = mustOk(
      await server.call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          visitFile: f5,
          syncSeq: 5,
        },
        'visit-a',
      ),
      (d) => cityRegisterVisitResultSchema.parse(d),
    );
    expect(r5).toMatchObject({ cityId: a.cityId, visitFile: f5, updated: true });
    expect(server.database.verifiedFiles.has(f4)).toBe(false);
    expect(server.database.verifiedFiles.has(f5)).toBe(true);
  });

  it('city.list 历史城市列表按结束时间倒序截断至最新 200 座', async () => {
    const nowMs = Date.UTC(2026, 11, 7, 8, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createCityForPlayer(server, 'many-hist-player', '当前城');
    const templateCity = mustPresent(server.database.cities.get(a.cityId), 'templateCity');

    const totalHistory = MAX_LISTED_HISTORY_CITIES + 15;
    for (let i = 0; i < totalHistory; i += 1) {
      const id = `hist_${String(i).padStart(3, '0')}`;
      server.database.cities.set(id, {
        ...templateCity,
        id,
        name: `历史城${String(i)}`,
        status: 'history',
        end_reason: 'player_ended',
        ended_at: nowMs - (totalHistory - i) * 1_000,
        population: 100 + i,
      });
    }

    const listed = mustOk(
      await server.call(
        { action: 'city.list', protocolVersion: PROTOCOL_VERSION },
        'many-hist-player',
      ),
      (d) => cityListResultSchema.parse(d),
    );
    expect(listed.activeCity?.cityId).toBe(a.cityId);
    expect(listed.historyCities).toHaveLength(MAX_LISTED_HISTORY_CITIES);
    expect(listed.historyCities[0]?.cityId).toBe(
      `hist_${String(totalHistory - 1).padStart(3, '0')}`,
    );
    expect(listed.historyCities[MAX_LISTED_HISTORY_CITIES - 1]?.cityId).toBe('hist_015');
  });
});
