import {
  borderCheckEdgeResultSchema,
  cityCreateResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type BorderPortKind,
  type CitySyncRequest,
  type EdgeDirection,
  type GameResponse,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  createEmptyVerifiedState,
  encodeVerifiedState,
  oppositeEdge,
  XP_LEVEL_MILESTONE_COUNT,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  buildConnectBorderChanges,
  buildConnectedBorderChanges,
  findDryBuildableBorderCell,
} from '../../../testing/border-test-helpers';
import { createOpsService } from '../../ops';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import { resolveAdjacentSlotEdge } from '../../world';
import type { BorderPairDoc, BorderPortSideDoc } from '../repository/city-repository';
import { makeLineHeadMailId } from './city-border';

const HOUR_MS = 3_600_000;

function mustGet<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${label}`);
  return value;
}

function expectOkData(res: GameResponse): unknown {
  expect(res).toMatchObject({ ok: true });
  if (!res.ok) throw new Error(`unexpected error response: ${JSON.stringify(res)}`);
  return res.data;
}

function sideOfSlot(
  ourSlotId: string,
  otherSlotId: string,
): { ours: 'a' | 'b'; theirs: 'a' | 'b' } {
  const ours: 'a' | 'b' = ourSlotId < otherSlotId ? 'a' : 'b';
  return { ours, theirs: ours === 'a' ? 'b' : 'a' };
}

function getPortSideDoc(
  server: MemoryServer,
  pairId: string,
  kind: BorderPortKind,
  side: 'a' | 'b',
): BorderPortSideDoc {
  const pair = mustGet(server.database.borderPairs.get(pairId), `pair:${pairId}`);
  const port = mustGet(pair.ports[kind], `port:${pairId}:${kind}`);
  return side === 'a' ? port.side_a : port.side_b;
}

function makeEmptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncRequest(
  base: {
    cityId: string;
    sessionId: string;
    batchId: string;
    syncSeq: number;
    clientSentAt: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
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
    changes: makeEmptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

async function setupCity(server: MemoryServer, openid: string, name: string) {
  const enterData = expectOkData(
    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
  );
  const playerId = enterResultSchema.parse(enterData).playerId;
  expectOkData(
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      openid,
    ),
  );
  const previewData = expectOkData(
    await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
  );
  const slotId = slotPreviewResultSchema.parse(previewData).current.slotId;
  const createData = expectOkData(
    await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
      openid,
    ),
  );
  const created = cityCreateResultSchema.parse(createData);
  server.database.jobs.clear();
  return { playerId, slotId, cityId: created.city.cityId, sessionId: created.sessionId };
}

function advancePastProtection(
  server: MemoryServer,
  cityIds: readonly string[],
  nowMs: number,
  level = 7,
): number {
  const nextNow = nowMs + 4 * DAY_MS;
  const xpLevelAt = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) =>
    idx < level ? nowMs : 0,
  );
  for (const id of cityIds) {
    const city = mustGet(server.database.cities.get(id), `city:${id}`);
    city.level = level;
    city.protected_until = nowMs + 3 * DAY_MS;
    city.xp_level_at = xpLevelAt;
    city.money = 100_000_000;
  }
  return nextNow;
}

function makeOrderedPairBase(
  slot1: string,
  slot2: string,
  city1: string | null,
  city2: string | null,
): Pick<BorderPairDoc, 'id' | 'slot_a' | 'slot_b' | 'city_a' | 'city_b'> {
  const ordered = slot1 < slot2;
  return {
    id: makeOrderedPairId(slot1, slot2),
    slot_a: ordered ? slot1 : slot2,
    slot_b: ordered ? slot2 : slot1,
    city_a: ordered ? city1 : city2,
    city_b: ordered ? city2 : city1,
  };
}

function makePortSides(
  firstIsA: boolean,
  firstDoc: BorderPortSideDoc,
  secondDoc: BorderPortSideDoc,
): { side_a: BorderPortSideDoc; side_b: BorderPortSideDoc } {
  return firstIsA
    ? { side_a: firstDoc, side_b: secondDoc }
    : { side_a: secondDoc, side_b: firstDoc };
}

function seedCityEndComplexPair(params: {
  server: MemoryServer;
  a: { slotId: string; cityId: string };
  b: { slotId: string; cityId: string };
  nowMs: number;
}) {
  const { server, a, b, nowMs } = params;
  const sides = sideOfSlot(a.slotId, b.slotId);
  const base = makeOrderedPairBase(a.slotId, b.slotId, a.cityId, b.cityId);
  server.database.borderPairs.set(base.id, {
    ...base,
    version: 3,
    next_due_at: nowMs - 1_000,
    ports: {
      highway: {
        cell: 80,
        ever_connected: true,
        ...makePortSides(
          sides.ours === 'a',
          {
            head: 'highway',
            head_since: nowMs - DAY_MS,
            matched: true,
            last_matched_at: nowMs - 1_000,
            last_remaining: 50_000,
            split_strikes: 1,
            cooldown_until: nowMs + DAY_MS,
            notified: 3,
            state: 'connected',
          },
          {
            head: 'ramp',
            head_since: nowMs - DAY_MS,
            matched: false,
            state: 'running',
            deadline: nowMs + DAY_MS,
            since: nowMs - DAY_MS,
            notified: 1,
          },
        ),
      },
      rail: {
        cell: 120,
        ever_connected: true,
        ...makePortSides(
          sides.ours === 'a',
          {
            head: 'freight_station',
            head_since: nowMs - DAY_MS,
            matched: true,
            state: 'connected',
          },
          { head: 'rail', head_since: nowMs - DAY_MS, matched: true, state: 'connected' },
        ),
      },
    },
  });
  return { pairId: base.id, sides };
}

function createBudgetIsolationOps(
  server: MemoryServer,
  getClock: () => number,
  onSend: (playerId: string) => void,
) {
  return createOpsService({
    now: getClock,
    switchRepository: {
      getSwitch: (k) => Promise.resolve(server.database.opsSwitches.get(k) ?? null),
      setSwitch: (k, v, u) => {
        server.database.opsSwitches.set(k, { key: k, value: v, updated_at: u });
        return Promise.resolve();
      },
      compareAndSetSwitch: () => Promise.resolve(true),
    },
    notifyQuotaRepository: {
      findByPlayer: () => Promise.resolve([]),
      findByPlayers: () =>
        Promise.resolve(
          Array.from(server.database.notifyQuotas.values()).filter((q) => q.remaining > 0),
        ),
      incrementQuotas: () => Promise.resolve([]),
      claimDailyQuotaTx: ({ playerId, template, beijingDate, nowMs: ts }) => {
        const doc = server.database.notifyQuotas.get(`${playerId}_${template}`);
        if (!doc || doc.remaining <= 0 || doc.last_sent_beijing_date === beijingDate) {
          return Promise.resolve({ claimed: false as const });
        }
        const enc = doc.openid_enc;
        doc.remaining -= 1;
        doc.last_sent_beijing_date = beijingDate;
        doc.updated_at = ts;
        if (doc.remaining <= 0) doc.openid_enc = null;
        return Promise.resolve({
          claimed: true as const,
          openidEnc: enc,
          remainingAfter: doc.remaining,
        });
      },
      zeroQuotaOnFailure: () => Promise.resolve(),
      deleteByPlayer: () => Promise.resolve(0),
    },
    subscribeSender: {
      isConfigured: () => true,
      send: (input) => {
        onSend(input.playerId);
        return Promise.resolve({ ok: true });
      },
    },
  });
}

describe('服务端正确性审查修复 B 回归测试（#35）', () => {
  it('缺陷 #3：city_end 彻底清零结束侧与 stale next_due_at、清邻居 ramp/freight_station 保留干线、解双方线头信、冲突耗尽抛错、释放位置原子减 region.city_count 重入幂等', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-end3-a', '结束城');
    const b = await setupCity(server, 'openid-end3-b', '邻居城');

    // 构造满员地区以验证释放位置原子恢复 open
    const region = mustGet(server.database.regions.get('c_1_1'), 'region');
    region.city_count = 16;
    region.state = 'full';

    const { pairId, sides } = seedCityEndComplexPair({ server, a, b, nowMs });

    // b 的 running_port 正指着该高速口，且双方各有未解决线头信
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    cityB.running_port = { pairId, kind: 'highway', side: sides.theirs };
    const neighborMailId = makeLineHeadMailId(pairId, sides.theirs, 'highway');
    const endedMailId = makeLineHeadMailId(pairId, sides.ours, 'rail');
    server.database.mails.set(neighborMailId, {
      id: neighborMailId,
      player_id: b.playerId,
      city_id: b.cityId,
      category: 'action_required',
      kind: 'border_stub',
      payload: { pairId, kind: 'highway', side: sides.theirs, cell: 80, deadline: nowMs + DAY_MS },
      created_at: nowMs - DAY_MS,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    server.database.mails.set(endedMailId, {
      id: endedMailId,
      player_id: a.playerId,
      city_id: a.cityId,
      category: 'action_required',
      kind: 'border_stub',
      payload: { pairId, kind: 'rail', side: sides.ours, cell: 120, deadline: nowMs + DAY_MS },
      created_at: nowMs - DAY_MS,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    // 先测：cleanupSinglePairForCityEnd 连续冲突耗尽时必须抛错，绝不归档为 history
    expect(await server.beginCityEnd(a.cityId, 'bankrupt')).toBe(true);
    const conflictPair = mustGet(server.database.borderPairs.get(pairId), 'pair');
    const origGet = server.database.borderPairs.get.bind(server.database.borderPairs);
    let tamperCount = 0;
    const getSpy = vi.spyOn(server.database.borderPairs, 'get').mockImplementation((key) => {
      const found = origGet(key);
      if (key === pairId && found && tamperCount < 12) {
        tamperCount += 1;
        if (tamperCount % 2 === 0) found.version += 1;
      }
      return found;
    });
    await expect(server.app.city.runCityEnd(a.cityId, 'bankrupt')).rejects.toThrow(
      '并发冲突重试耗尽',
    );
    expect(server.database.cities.get(a.cityId)?.status).toBe('ending');
    expect(region.city_count).toBe(16);
    getSpy.mockRestore();

    // 恢复正常执行 city_end：完整清理
    conflictPair.version = 10;
    await server.app.city.runCityEnd(a.cityId, 'bankrupt');

    const cleanedPair = mustGet(server.database.borderPairs.get(pairId), 'cleanedPair');
    expect(cleanedPair.next_due_at).toBeNull();
    expect(cleanedPair.ports.highway).toBeUndefined();
    expect(cleanedPair.ports.rail?.ever_connected).toBe(false);
    expect(getPortSideDoc(server, pairId, 'rail', sides.ours)).toMatchObject({
      head: 'none',
      head_since: null,
      matched: false,
      since: null,
      last_matched_at: null,
      last_remaining: null,
      split_strikes: 0,
      state: 'none',
      deadline: null,
      notified: 0,
      cooldown_until: null,
    });
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs)).toMatchObject({
      head: 'rail',
      state: 'none',
    });

    expect(server.database.mails.get(neighborMailId)?.resolved_at).toBe(nowMs);
    expect(server.database.mails.get(endedMailId)?.resolved_at).toBe(nowMs);
    expect(server.database.mails.get(endedMailId)?.city_id).toBe('');
    expect(server.database.mails.get(`neighbor_ended_${a.cityId}_${b.cityId}`)).toBeDefined();
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
    expect(region.city_count).toBe(15);
    expect(region.state).toBe('open');
    expect(server.database.cities.get(a.cityId)?.status).toBe('history');

    // 模拟残留 stale next_due_at（其他字段已空）也能在 city_end 中清零写回
    const c = await setupCity(server, 'openid-end3-c', '残留城');
    const staleBase = makeOrderedPairBase(c.slotId, b.slotId, null, b.cityId);
    server.database.borderPairs.set(staleBase.id, {
      ...staleBase,
      version: 2,
      next_due_at: nowMs - 5_000,
      ports: {},
    });
    expect(await server.beginCityEnd(c.cityId, 'bankrupt')).toBe(true);
    await server.app.city.runCityEnd(c.cityId, 'bankrupt');
    expect(server.database.borderPairs.get(staleBase.id)?.next_due_at).toBeNull();
  });

  it('缺陷 #4：宽限到期 TOCTOU 复核阻止误杀已接通/已冻结城，且活跃城空跑 city_end 后未来真结束仍可重开任务', async () => {
    let nowMs = Date.UTC(2026, 5, 10, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-toctou-a', '发线甲');
    const b = await setupCity(server, 'openid-toctou-b', '宽限乙');
    const sides = sideOfSlot(a.slotId, b.slotId);
    const base = makeOrderedPairBase(a.slotId, b.slotId, a.cityId, b.cityId);
    const pairId = base.id;
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // b 处于 running 且刚过 deadline + 1h 宽限
    const expiredDeadline = nowMs - HOUR_MS - 1_000;
    server.database.borderPairs.set(pairId, {
      ...base,
      version: 1,
      next_due_at: expiredDeadline + HOUR_MS,
      ports: {
        highway: {
          cell: 88,
          ...makePortSides(
            sides.theirs === 'a',
            {
              head: 'none',
              state: 'running',
              since: expiredDeadline - 7 * DAY_MS,
              deadline: expiredDeadline,
              matched: false,
            },
            {
              head: 'highway',
              head_since: expiredDeadline - 7 * DAY_MS,
              state: 'connected',
              matched: true,
            },
          ),
        },
      },
    });
    mustGet(server.database.cities.get(b.cityId), 'cityB').running_port = {
      pairId,
      kind: 'highway',
      side: sides.theirs,
    };

    // 模拟 TOCTOU：tick 读完 duePairs 后、进入 beginCityEndTransaction 前，玩家把端口接成 frozen
    let flipped = false;
    const origEnqueue = server.app.ops.enqueueCityEndJob.bind(server.app.ops);
    const enqueueSpy = vi.spyOn(server.app.ops, 'enqueueCityEndJob');
    const origGetCity = server.database.cities.get.bind(server.database.cities);
    const getSpy = vi.spyOn(server.database.cities, 'get').mockImplementation((key: string) => {
      // beginCityEndInMemory 首次读取 b.cityId 前将端口翻为 frozen，精确复现宽限末秒 TOCTOU
      if (!flipped && key === b.cityId) {
        const liveSide = getPortSideDoc(server, pairId, 'highway', sides.theirs);
        if (liveSide.state === 'running') {
          flipped = true;
          liveSide.state = 'frozen';
          liveSide.connect_finish = nowMs + 60_000;
          liveSide.freeze_until = nowMs + HOUR_MS;
        }
      }
      return origGetCity(key);
    });

    await server.runTick();
    getSpy.mockRestore();

    // 城市 b 必须仍然活跃，绝不能被误杀！且由于先校验事务后入队，未产生多余 city_end 任务
    expect(flipped).toBe(true);
    expect(server.database.cities.get(b.cityId)?.status).toBe('active');
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(server.database.jobs.has(`city_end_${b.cityId}`)).toBe(false);
    enqueueSpy.mockRestore();

    // 即使存在历史遗留的活跃城 city_end 空任务，runTick 也安全将其标记 done 且不伤害活跃城
    await origEnqueue(b.cityId, 'border_deadline');
    await server.runTick();
    expect(server.database.cities.get(b.cityId)?.status).toBe('active');
    expect(server.database.jobs.get(`city_end_${b.cityId}`)?.state).toBe('done');

    // 未来城市 b 真破产结束时，先转 ending 再 enqueueCityEndJob 重开该 done 任务并完成清理
    expect(await server.beginCityEnd(b.cityId, 'bankrupt')).toBe(true);
    await server.app.ops.enqueueCityEndJob(b.cityId, 'bankrupt');
    expect(server.database.jobs.get(`city_end_${b.cityId}`)?.state).toBe('pending');
    await server.runTick();
    expect(server.database.cities.get(b.cityId)?.status).toBe('history');
  });

  it('缺陷 #5：running_port 为空而多个接口卡在 queued 时，city.sync 同步自愈推进最早 since 的一条', async () => {
    let nowMs = Date.UTC(2026, 5, 15, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-q5-a', '排队城');
    const b = await setupCity(server, 'openid-q5-b', '邻城');
    const sides = sideOfSlot(a.slotId, b.slotId);
    const base = makeOrderedPairBase(a.slotId, b.slotId, a.cityId, b.cityId);
    const pairId = base.id;
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 构造死锁场景：a.running_port=null，但 pair 上 highway(since 较早) 与 rail(since 较晚) 均卡在 queued 且 next_due_at=null
    const earlySince = nowMs - 2 * DAY_MS;
    const lateSince = nowMs - DAY_MS;
    server.database.borderPairs.set(pairId, {
      ...base,
      version: 2,
      next_due_at: null,
      ports: {
        highway: {
          cell: 60,
          ...makePortSides(
            sides.ours === 'a',
            { head: 'none', state: 'queued', since: earlySince, matched: false },
            { head: 'highway', head_since: earlySince, state: 'connected', matched: true },
          ),
        },
        rail: {
          cell: 140,
          ...makePortSides(
            sides.ours === 'a',
            { head: 'none', state: 'queued', since: lateSince, matched: false },
            { head: 'rail', head_since: lateSince, state: 'connected', matched: true },
          ),
        },
      },
    });
    mustGet(server.database.cityInboxes.get(a.cityId), 'inboxA').ports_version = 1;
    mustGet(server.database.cities.get(a.cityId), 'cityA').last_sync_at = nowMs - 60_000;

    expectOkData(
      await server.call(
        makeSyncRequest({
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-heal-queued',
          syncSeq: 0,
          clientSentAt: nowMs,
        }),
        'openid-q5-a',
      ),
    );

    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).state).toBe('running');
    expect(getPortSideDoc(server, pairId, 'rail', sides.ours).state).toBe('queued');
    expect(server.database.cities.get(a.cityId)?.running_port).toEqual({
      pairId,
      kind: 'highway',
      side: sides.ours,
    });
  });

  it('缺陷 #8：pause_border_deadlines 预算中断后分批续补绝不重复加时长，且 CAS 不覆写期间重开的新暂停', async () => {
    let clockMs = Date.UTC(2026, 5, 20, 2, 0, 0);
    const server = createMemoryServer({ now: () => clockMs });
    const a = await setupCity(server, 'openid-p8-a', '甲');
    const b = await setupCity(server, 'openid-p8-b', '乙');
    const c = await setupCity(server, 'openid-p8-c', '丙');
    const d = await setupCity(server, 'openid-p8-d', '丁');

    const pair1Base = makeOrderedPairBase(a.slotId, b.slotId, a.cityId, b.cityId);
    const pair2Base = makeOrderedPairBase(c.slotId, d.slotId, c.cityId, d.cityId);
    const pair1Id = pair1Base.id;
    const pair2Id = pair2Base.id;
    const baseDeadline = clockMs + 5 * DAY_MS;

    for (const pairBase of [pair1Base, pair2Base]) {
      server.database.borderPairs.set(pairBase.id, {
        ...pairBase,
        version: 1,
        next_due_at: baseDeadline + HOUR_MS,
        ports: {
          highway: {
            cell: 80,
            side_a: {
              head: 'none',
              state: 'running',
              since: clockMs - DAY_MS,
              deadline: baseDeadline,
              matched: false,
            },
            side_b: {
              head: 'highway',
              head_since: clockMs - DAY_MS,
              state: 'connected',
              matched: true,
            },
          },
        },
      });
    }

    const pausedAt = clockMs - 2 * HOUR_MS;
    server.setOpsSwitch('pause_border_deadlines', { active: false, pausedAt });

    // 模拟第 1 次 tick 写完 1 份 border_pair 后预算耗尽
    const origSet = server.database.borderPairs.set.bind(server.database.borderPairs);
    let writes = 0;
    const setSpy = vi.spyOn(server.database.borderPairs, 'set').mockImplementation((k, v) => {
      writes += 1;
      if (writes === 1) {
        clockMs += 5_000;
      }
      return origSet(k, v);
    });
    const t1 = await server.runTick({ budgetMs: 1_000 });
    setSpy.mockRestore();

    expect(t1.processedDeadlines).toBe(1);
    // 未补完：pausedAt 必须保留，不能提前清零！
    expect(server.database.opsSwitches.get('pause_border_deadlines')?.value).toEqual({
      active: false,
      pausedAt,
    });
    expect(getPortSideDoc(server, pair1Id, 'highway', 'a').deadline).toBe(
      baseDeadline + 2 * HOUR_MS,
    );
    expect(getPortSideDoc(server, pair2Id, 'highway', 'a').deadline).toBe(baseDeadline);

    // 第 2 次 tick 续跑：跳过已带 last_resume_paused_at 的 pair1，仅补 pair2，完成后 CAS 清空 pausedAt
    const t2 = await server.runTick({ budgetMs: 5_000 });
    expect(t2.processedDeadlines).toBe(1);
    expect(getPortSideDoc(server, pair1Id, 'highway', 'a').deadline).toBe(
      baseDeadline + 2 * HOUR_MS,
    );
    expect(getPortSideDoc(server, pair2Id, 'highway', 'a').deadline).toBe(
      baseDeadline + 2 * HOUR_MS + 5_000,
    );
    expect(server.database.opsSwitches.get('pause_border_deadlines')?.value).toEqual({
      active: false,
      pausedAt: null,
    });

    // CAS 保护：补回进行中维护者重新开启新暂停，tick 结束不得覆写新暂停！
    const pausedAt2 = clockMs - HOUR_MS;
    const newPauseAt = clockMs + 500;
    server.setOpsSwitch('pause_border_deadlines', { active: false, pausedAt: pausedAt2 });
    const origRun = server.app.city.runBorderDeadlinesTick.bind(server.app.city);
    const runSpy = vi
      .spyOn(server.app.city, 'runBorderDeadlinesTick')
      .mockImplementationOnce(async (input) => {
        const res = await origRun(input);
        server.setOpsSwitch('pause_border_deadlines', { active: true, pausedAt: newPauseAt });
        return res;
      });
    await server.runTick({ budgetMs: 5_000 });
    runSpy.mockRestore();
    expect(server.database.opsSwitches.get('pause_border_deadlines')?.value).toEqual({
      active: true,
      pausedAt: newPauseAt,
    });
  });

  it('缺陷 #9 与 #17：openid_enc 零明文落库与归零清空、未配模板不扣额、并发防双发与跨模板每日 1 条、预算中断不写游标、单玩家错误隔离', async () => {
    let nowMs = Date.UTC(2026, 5, 25, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-n9-a', '邻甲');
    const b = await setupCity(server, 'openid-n9-b-secret', '通乙');
    const c = await setupCity(server, 'openid-n9-c-secret', '通丙');

    // 1. notify.subscribe 仅存 openid_enc，绝不含明文 openid
    expectOkData(
      await server.call(
        {
          action: 'notify.subscribe',
          protocolVersion: PROTOCOL_VERSION,
          acceptedTemplates: ['border_deadline', 'bankrupt_deadline'],
        },
        'openid-n9-b-secret',
      ),
    );
    expectOkData(
      await server.call(
        {
          action: 'notify.subscribe',
          protocolVersion: PROTOCOL_VERSION,
          acceptedTemplates: ['bankrupt_deadline'],
        },
        'openid-n9-c-secret',
      ),
    );
    const quotaB = mustGet(
      server.database.notifyQuotas.get(`${b.playerId}_bankrupt_deadline`),
      'quotaB',
    );
    expect(quotaB.openid_enc).toBeTruthy();
    expect(quotaB.openid_enc).not.toContain('openid-n9-b-secret');
    expect('openid' in quotaB).toBe(false);

    // 2. 模板未配置（skip）时不消耗玩家额度，也不清空 openid_enc
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    cityB.bankrupt_since = nowMs - 8 * HOUR_MS;
    cityB.bankrupt_deadline = nowMs + 4 * HOUR_MS;
    const cityC = mustGet(server.database.cities.get(c.cityId), 'cityC');
    cityC.bankrupt_since = nowMs - 8 * HOUR_MS;
    cityC.bankrupt_deadline = nowMs + 5 * HOUR_MS;

    server.subscribeSender.setMode('skip');
    await server.runTick();
    expect(server.subscribeSender.sentMessages).toHaveLength(0);
    expect(server.database.notifyQuotas.get(`${b.playerId}_bankrupt_deadline`)?.remaining).toBe(1);
    expect(
      server.database.notifyQuotas.get(`${b.playerId}_bankrupt_deadline`)?.openid_enc,
    ).toBeTruthy();

    // 3. 并发两路 tick 同时抢发同一小时通知（清除游标模拟并发）：先原子预占确保 b 仅发 1 条且发完归零清 openid_enc
    server.subscribeSender.setMode('ok');
    server.database.opsSwitches.delete('hourly_notify_last_hour');
    const [r1, r2] = await Promise.all([server.runTick(), server.runTick()]);
    expect(r1.sentNotifications + r2.sentNotifications).toBe(2);
    const bSent = server.subscribeSender.sentMessages.filter((m) => m.playerId === b.playerId);
    expect(bSent).toHaveLength(1);
    expect(bSent[0]?.openid).toBe('openid-n9-b-secret');
    expect(server.database.notifyQuotas.get(`${b.playerId}_bankrupt_deadline`)).toMatchObject({
      remaining: 0,
      openid_enc: null,
    });

    // 4. 预算中断不写小时游标 + 单玩家错误隔离不阻断后续玩家
    nowMs += 25 * HOUR_MS;
    server.database.opsSwitches.delete('hourly_notify_last_hour');
    cityB.bankrupt_notified = false;
    cityB.bankrupt_deadline = nowMs + 4 * HOUR_MS;
    cityC.bankrupt_notified = false;
    cityC.bankrupt_deadline = nowMs + 5 * HOUR_MS;
    expectOkData(
      await server.call(
        {
          action: 'notify.subscribe',
          protocolVersion: PROTOCOL_VERSION,
          acceptedTemplates: ['bankrupt_deadline'],
        },
        'openid-n9-b-secret',
      ),
    );
    expectOkData(
      await server.call(
        {
          action: 'notify.subscribe',
          protocolVersion: PROTOCOL_VERSION,
          acceptedTemplates: ['bankrupt_deadline'],
        },
        'openid-n9-c-secret',
      ),
    );

    // 用独立 opsService 测预算中断不写游标与单玩家错误隔离
    let tickClock = nowMs;
    const sentForBudget: string[] = [];
    const opsIso = createBudgetIsolationOps(
      server,
      () => tickClock,
      (playerId) => {
        sentForBudget.push(playerId);
        tickClock += 5_000;
      },
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let markCall = 0;
    const budgetRes = await opsIso.runTick(
      { budgetMs: 2_000 },
      {
        ensureInitialCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runCityMoveIn: () => Promise.resolve(),
        runPrepareCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runOpenRegionBatch: () =>
          Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
        loadHourlyNotificationWork: () =>
          Promise.resolve({
            protectionEndingCities: [],
            borderCandidates: [],
            bankruptCandidates: [
              {
                playerId: b.playerId,
                cityId: b.cityId,
                cityName: '通乙',
                deadline: nowMs + 4 * HOUR_MS,
              },
              {
                playerId: c.playerId,
                cityId: c.cityId,
                cityName: '通丙',
                deadline: nowMs + 5 * HOUR_MS,
              },
            ],
            markBorderNotified: () => Promise.resolve(),
            markBankruptNotified: () => {
              markCall += 1;
              if (markCall === 1) return Promise.reject(new Error('transient conflict'));
              return Promise.resolve();
            },
          }),
      },
    );
    expect(budgetRes.sentNotifications).toBe(0);
    expect(sentForBudget).toEqual([b.playerId]);
    // 预算中断 -> 绝不写 hourly_notify_last_hour 游标！
    expect(server.database.opsSwitches.get('hourly_notify_last_hour')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();

    // 下一分钟预算充足：跳过已发过今日的 b，继续发出 c，全部跑完才写小时游标
    tickClock = nowMs + 60_000;
    const nextRes = await opsIso.runTick(
      { budgetMs: 60_000 },
      {
        ensureInitialCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runCityMoveIn: () => Promise.resolve(),
        runPrepareCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runOpenRegionBatch: () =>
          Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
        loadHourlyNotificationWork: () =>
          Promise.resolve({
            protectionEndingCities: [],
            borderCandidates: [],
            bankruptCandidates: [
              {
                playerId: b.playerId,
                cityId: b.cityId,
                cityName: '通乙',
                deadline: nowMs + 4 * HOUR_MS,
              },
              {
                playerId: c.playerId,
                cityId: c.cityId,
                cityName: '通丙',
                deadline: nowMs + 5 * HOUR_MS,
              },
            ],
            markBorderNotified: () => Promise.resolve(),
            markBankruptNotified: () => Promise.resolve(),
          }),
      },
    );
    warnSpy.mockRestore();
    expect(nextRes.sentNotifications).toBe(1);
    expect(sentForBudget).toEqual([b.playerId, c.playerId]);
    expect(server.database.opsSwitches.get('hourly_notify_last_hour')).toBeDefined();
    expect(a.cityId).toBeTruthy();
  });

  it('缺陷 #10：邻居旧 verified_file 被刚删时自动重读最新文件通过；恢复阶段邻居文件永久缺失时安全取消退款不锁死登录', async () => {
    let nowMs = Date.UTC(2026, 6, 1, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-vf10-a', '本城');
    const b = await setupCity(server, 'openid-vf10-b', '邻城');
    const border = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 1. 邻居刚完成第 14 步删旧文件并换新 verified_file：border.checkEdge 首次读旧路径缺失后自动重读最新 neighborCity 成功
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    const oldFileId = 'verified/old_deleted.ctvf.gz';
    const newFileId = 'verified/new_valid.ctvf.gz';
    cityB.sync_seq = 2;
    cityB.verified_file = oldFileId;
    server.database.verifiedFiles.set(
      newFileId,
      encodeVerifiedState(createEmptyVerifiedState(CONFIG_VERSION)),
    );
    const origRead = server.database.verifiedFiles.get.bind(server.database.verifiedFiles);
    const readSpy = vi.spyOn(server.database.verifiedFiles, 'get').mockImplementation((key) => {
      if (key === oldFileId) {
        // 读旧文件瞬间邻居数据库已切到新文件
        cityB.verified_file = newFileId;
        return undefined;
      }
      return origRead(key);
    });
    const checkRes = expectOkData(
      await server.call(
        {
          action: 'border.checkEdge',
          protocolVersion: PROTOCOL_VERSION,
          cityId: a.cityId,
          edge: border.ourEdge,
          kind: 'highway',
        },
        'openid-vf10-a',
      ),
    );
    readSpy.mockRestore();
    expect(borderCheckEdgeResultSchema.parse(checkRes).allowed).toBe(true);

    // 2. 恢复阶段（enter -> recoverPendingPostCommit）邻居 verified_file 永久缺失：安全取消该笔 build_border 退款，绝不锁死玩家登录
    cityB.verified_file = 'verified/permanently_missing.ctvf.gz';
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    const aBuild = buildConnectedBorderChanges({
      edge: border.ourEdge,
      cell: border.cell,
      kind: 'highway',
      nowMs,
      idBase: 5000,
    });
    const aState = createEmptyVerifiedState(CONFIG_VERSION);
    aState.syncSeq = 1;
    aState.roads = [...aBuild.roadsUpsert];
    aState.objects = [...aBuild.objectsUpsert];
    aState.constructions = [
      {
        id: 777,
        objectId: 5002,
        kind: 'build',
        fromLevel: 0,
        toLevel: 1,
        paid: 120_000,
        startedAt: nowMs,
        finishAt: nowMs + 180_000,
        undoUntil: nowMs + 10_000,
      },
    ];
    const aFileId = `verified/${a.cityId}/1_recovery_test.ctvf.gz`;
    server.database.verifiedFiles.set(aFileId, encodeVerifiedState(aState));
    cityA.verified_file = aFileId;
    cityA.sync_seq = 1;
    cityA.last_batch_result = {
      syncSeq: 1,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: null,
      postCommitDone: false,
      immediateOps: [
        {
          opId: 'op-stuck-build',
          type: 'build_border',
          pairId,
          kind: 'highway',
          side: sides.ours,
          cell: border.cell,
          constructionId: 777,
          schemeCost: 120_000,
          status: 'accepted',
        },
      ],
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-vf10-a',
    );
    warnSpy.mockRestore();
    expect(enterRes.ok).toBe(true);
    if (!enterRes.ok) return;
    expect(enterResultSchema.parse(enterRes.data).state).toBe('active_city');
    expect(cityA.last_batch_result.immediateOps[0]).toMatchObject({
      opId: 'op-stuck-build',
      status: 'cancelled',
      reasonCode: 'CELL_UNBUILDABLE',
      cancelledRefund: 120_000,
    });
    expect(server.database.cityInboxes.get(a.cityId)?.ports_version).toBeGreaterThanOrEqual(1);
  });

  it('缺陷 #16：city_move_in 激活旧线头支持并发冲突重试并递增新城 ports_version', async () => {
    const nowMs = Date.UTC(2026, 6, 5, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-mv16-a', '旧邻城');
    const b = await setupCity(server, 'openid-mv16-b', '新入住城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(b.slotId, a.slotId);

    // 预置旧线头（b 侧 city 为 null，a 侧已有高速旧线头）
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: a.slotId < b.slotId ? a.slotId : b.slotId,
      slot_b: a.slotId < b.slotId ? b.slotId : a.slotId,
      city_a: a.slotId < b.slotId ? a.cityId : null,
      city_b: a.slotId < b.slotId ? null : a.cityId,
      version: 1,
      ports: {
        highway: {
          cell: 80,
          side_a:
            sides.theirs === 'a'
              ? { head: 'highway', head_since: nowMs - DAY_MS, matched: true, state: 'connected' }
              : { head: 'none', state: 'none', matched: false },
          side_b:
            sides.theirs === 'b'
              ? { head: 'highway', head_since: nowMs - DAY_MS, matched: true, state: 'connected' }
              : { head: 'none', state: 'none', matched: false },
        },
      },
    });

    // 模拟首次 version_conflict，第 2 次重试成功
    const origGet = server.database.borderPairs.get.bind(server.database.borderPairs);
    let reads = 0;
    const getSpy = vi.spyOn(server.database.borderPairs, 'get').mockImplementation((key) => {
      const found = origGet(key);
      if (key === pairId && found) {
        reads += 1;
        // 第 2 次读（tx 内校验版本）把版本 +1 制造一次 version_conflict
        if (reads === 2) found.version += 1;
      }
      return found;
    });

    const prevPortsVer = mustGet(server.database.cityInboxes.get(b.cityId), 'inboxB').ports_version;
    await server.app.city.runCityMoveIn(b.cityId);
    getSpy.mockRestore();

    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).state).toBe('waiting');
    expect(server.database.cityInboxes.get(b.cityId)?.ports_version).toBe(prevPortsVer + 1);
  });

  it('缺陷 #18 服务端部分：neighbor_connected/neighbor_removed 携带接收方 edge，且 Lv3 同步启动与排队晋升统一发带 edge 的 legacy_stub_started', async () => {
    let nowMs = Date.UTC(2026, 6, 10, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-m18-a', '旧邻甲');
    const b = await setupCity(server, 'openid-m18-b', '新城乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(b.slotId, a.slotId);
    const slotA = mustGet(server.database.slots.get(a.slotId), 'slotA');
    const slotB = mustGet(server.database.slots.get(b.slotId), 'slotB');
    const bEdgeToA = mustGet<EdgeDirection>(resolveAdjacentSlotEdge(slotB, slotA), 'bEdgeToA');
    const aEdgeToB = oppositeEdge(bEdgeToA);
    const base = makeOrderedPairBase(a.slotId, b.slotId, a.cityId, b.cityId);
    // 场景 1：b 过了保护期但刚通过同步达到 Lv3 经验里程碑，对侧旧铁路线头（head_since < b.created_at）从 waiting 变为 running -> 发出带 edge 的 legacy_stub_started
    const borderCell = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    slotA.terrain_file_id = null;
    slotB.terrain_file_id = null;

    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    nowMs = cityB.protected_until + HOUR_MS;
    cityB.level = 3;
    cityB.xp_level_at = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) =>
      idx < 3 ? nowMs - 1_000 : 0,
    );
    cityB.last_sync_at = nowMs - 60_000;
    cityB.money = 100_000_000;
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    cityA.level = 7;
    cityA.money = 100_000_000;

    const railCell = borderCell.cell + 20 <= 240 ? borderCell.cell + 20 : borderCell.cell - 20;
    const legacyHeadSince = cityB.created_at - DAY_MS;

    server.database.borderPairs.set(pairId, {
      ...base,
      version: 1,
      ports: {
        rail: {
          cell: railCell,
          ...makePortSides(
            sides.ours === 'a',
            { head: 'none', state: 'waiting', since: cityB.created_at, matched: false },
            { head: 'rail', head_since: legacyHeadSince, state: 'connected', matched: true },
          ),
        },
      },
    });
    mustGet(server.database.cityInboxes.get(b.cityId), 'inboxB').ports_version = 1;

    // 同步触发 Lv3 旧铁路线头启动
    expectOkData(
      await server.call(
        makeSyncRequest({
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'batch-m18-lv3-rail',
          syncSeq: 0,
          clientSentAt: nowMs,
        }),
        'openid-m18-b',
      ),
    );
    const railLegacyMail = server.database.mails.get(
      `legacy_stub_${pairId}_${sides.ours}_rail_${b.cityId}`,
    );
    expect(railLegacyMail?.payload).toMatchObject({
      pairId,
      kind: 'rail',
      edge: bEdgeToA,
    });

    // 场景 2：在 rail 正在走期限时存在一条 queued 的旧高速线头；rail 完工后自动晋升 queued 旧高速线头，
    // 同时发 neighbor_connected(带 a 视角 edge) 与高速 legacy_stub_started(带 b 视角 edge)
    const livePair = mustGet(server.database.borderPairs.get(pairId), 'pair');
    livePair.ports.highway = {
      cell: borderCell.cell,
      ...makePortSides(
        sides.ours === 'a',
        { head: 'none', state: 'queued', since: cityB.created_at + 10_000, matched: false },
        { head: 'highway', head_since: legacyHeadSince, state: 'connected', matched: true },
      ),
    };
    const railConnChanges = buildConnectBorderChanges({
      edge: bEdgeToA,
      cell: railCell,
      kind: 'rail',
      nowMs,
      idBase: 5100,
      status: 'constructing',
      stationDepth: borderCell.stationDepth,
      roadSideOffset: borderCell.roadSideOffset,
    });
    const bState = createEmptyVerifiedState(CONFIG_VERSION);
    bState.syncSeq = cityB.sync_seq;
    bState.roads = [...railConnChanges.roadsUpsert];
    bState.rails = [...railConnChanges.railsUpsert];
    bState.objects = [...railConnChanges.objectsUpsert];
    const bFileId = `verified/${b.cityId}/${String(cityB.sync_seq)}_rail_frozen.ctvf.gz`;
    server.database.verifiedFiles.set(bFileId, encodeVerifiedState(bState));
    cityB.verified_file = bFileId;
    const railSideB = getPortSideDoc(server, pairId, 'rail', sides.ours);
    railSideB.head = 'rail';
    railSideB.state = 'frozen';
    railSideB.connect_finish = nowMs - 1_000;
    railSideB.freeze_until = nowMs + HOUR_MS;
    livePair.next_due_at = nowMs - 1_000;
    await server.runTick();

    const connectedMailForA = Array.from(server.database.mails.values()).find(
      (m) => m.kind === 'neighbor_connected' && m.city_id === a.cityId,
    );
    expect(connectedMailForA?.payload).toMatchObject({
      pairId,
      kind: 'rail',
      edge: aEdgeToB,
    });
    const hwLegacyMail = server.database.mails.get(
      `legacy_stub_${pairId}_${sides.ours}_highway_${b.cityId}`,
    );
    expect(hwLegacyMail?.payload).toMatchObject({
      pairId,
      kind: 'highway',
      edge: bEdgeToA,
    });

    // 场景 3：b 接通高速后再拆掉 -> a 收到带 a 视角 edge 的 neighbor_removed
    const connectChanges = buildConnectBorderChanges({
      edge: bEdgeToA,
      cell: borderCell.cell,
      kind: 'highway',
      nowMs,
      idBase: 4000,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'batch-m18-connect-hw',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              ...connectChanges,
              constructionsUpsert: [
                {
                  id: 4001,
                  objectId: 4001,
                  kind: 'build',
                  fromLevel: 0,
                  toLevel: 1,
                  paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
                  startedAt: nowMs,
                  finishAt: nowMs + BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000,
                  undoUntil: nowMs + 10_000,
                },
              ],
            }),
            immediateOps: [
              {
                opId: 'op-m18-conn-hw',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'ramp',
                constructionId: 4001,
              },
            ],
          },
        ),
        'openid-m18-b',
      ),
    );
    // 推进过工期完工
    nowMs += BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000 + 2_000;
    await server.runTick();
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).state).toBe('connected');

    // 拆除边界段 -> a 收到带 edge=aEdgeToB 的 neighbor_removed
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'batch-m18-demolish-hw',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsRemove: connectChanges.roadsUpsert.map((r) => r.id),
            }),
            immediateOps: [
              { opId: 'op-m18-demo-hw', type: 'demolish_border', pairId, kind: 'highway' },
            ],
          },
        ),
        'openid-m18-b',
      ),
    );
    const removedMailForA = Array.from(server.database.mails.values()).find(
      (m) => m.kind === 'neighbor_removed' && m.city_id === a.cityId,
    );
    expect(removedMailForA?.payload).toMatchObject({
      pairId,
      kind: 'highway',
      edge: aEdgeToB,
    });
  });
});
