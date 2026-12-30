import {
  adBeginResultSchema,
  adFreeClaimResultSchema,
  enterResultSchema,
  levelUpResultSchema,
  MIN_PROTOCOL_VERSION,
  offlineCollectResultSchema,
  PROTOCOL_VERSION,
  sessionResumeResultSchema,
  type CitySyncRequest,
  type SyncConstruction,
  type SyncFacilityObject,
  type SyncRoadSegment,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  computeCreditXp,
  CONFIG_VERSION,
  createEmptyVerifiedState,
  encodeVerifiedState,
  getBankruptcyRedline,
  tileIndexOf,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  callOk,
  callSyncOk,
  createAppOnServer,
  createTestCity,
  makeSyncChanges,
  makeSyncRequest,
  mustGet,
  type TestCity,
} from '../../../testing/sync-test-helpers';
import type { TradeRepository } from '../../trade/repository/trade-repository';
import type { CityDoc } from '../repository/city-repository';
import { resolveStampedSaveMoney } from './city-sync-offline';

const LEFT_AT = 1_700_000_000_000;
/** 1 游戏小时是现实 1 分钟。 */
const GAME_HOUR_MS = 60_000;
const START_MONEY = 1_000_000;
const HOURLY_TAX = 12_000;
const HOURLY_MAINTENANCE = 1_000;
const TOLL = 8_000;
const NO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const REDLINE = getBankruptcyRedline(1);

interface Departure {
  readonly money?: number;
  readonly hourlyTax?: number;
  readonly toll?: number;
  readonly population?: number;
}

/** 造一座离开时每小时有固定税收和维护费的城市，时间停在离开的那一刻。 */
async function startAwayCity(departure: Departure = {}) {
  const { money = START_MONEY, hourlyTax = HOURLY_TAX, toll = TOLL, population = 0 } = departure;
  const clock = { now: LEFT_AT };
  const server = createMemoryServer({ now: () => clock.now, conflictRetryDelayMs: 1 });
  const city = await createTestCity(server, 'openid-away', '归来城');

  const verified = createEmptyVerifiedState(CONFIG_VERSION);
  verified.totals.hourlyMaintenanceFloor = HOURLY_MAINTENANCE;
  verified.totals.totalPopulation = population;
  const verifiedFile = `verified/${city.cityId}/0_seed.ctvf.gz`;
  server.database.verifiedFiles.set(verifiedFile, encodeVerifiedState(verified));
  Object.assign(cityDocOf(server, city), {
    credits_applied: 1,
    money,
    verified_file: verifiedFile,
    verified_tax_by_class: { ...NO_TAX, residential: hourlyTax * 2 },
    verified_hours_milli: 2_000,
    last_sync_at: LEFT_AT,
  });
  Object.assign(inboxOf(server, city), { toll_pending: toll, toll_upto: 1 });
  return { clock, server, city };
}

function cityDocOf(server: MemoryServer, city: TestCity): CityDoc {
  return mustGet(server.database.cities.get(city.cityId), 'city');
}

function inboxOf(server: MemoryServer, city: TestCity) {
  return mustGet(server.database.cityInboxes.get(city.cityId), 'inbox');
}

/** 这座城某个来源的全部入账金额。 */
function creditAmounts(server: MemoryServer, city: TestCity, source: string): number[] {
  return [...server.database.credits.values()]
    .filter((credit) => credit.city_id === city.cityId && credit.source === source)
    .map((credit) => credit.amount);
}

/** 离开若干游戏小时以后回来，同步第一批。 */
async function returnAfter(
  hours: number,
  departure: Departure = {},
  overrides: Partial<CitySyncRequest> = {},
) {
  const setup = await startAwayCity(departure);
  setup.clock.now = LEFT_AT + hours * GAME_HOUR_MS;
  const step = { batchId: 'batch-return', syncSeq: 0, clientSentAt: setup.clock.now };
  const result = await callSyncOk(setup.server, setup.city, step, overrides);
  return { ...setup, step, result, doc: cityDocOf(setup.server, setup.city) };
}

function enterCity(server: MemoryServer, city: TestCity) {
  return callOk(
    server,
    city.openid,
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    enterResultSchema,
  );
}

function resumeCity(server: MemoryServer, city: TestCity) {
  return callOk(
    server,
    city.openid,
    {
      action: 'session.resume',
      protocolVersion: PROTOCOL_VERSION,
      cityId: city.cityId,
      forceTakeover: true,
    },
    sessionResumeResultSchema,
  );
}

describe('city.sync 结离线段', () => {
  it('撤掉临时收支、扣离线维护费，维护费不进 adjustDelta，离线税和过路费各入账一笔', async () => {
    const { server, city, result, doc, clock } = await returnAfter(
      30,
      {},
      {
        moneyDelta: 5_000 - 2_700,
        taxReportedByClass: { ...NO_TAX, residential: 5_000 },
        expenseReported: 2_700,
        maintenanceReported: 2_000,
      },
    );

    const claimId = `${city.cityId}_${String(LEFT_AT)}`;
    expect(result.offlineClaim).toEqual({
      id: claimId,
      fromTime: LEFT_AT,
      toTime: clock.now,
      capHours: 480,
      extraHours: 0,
      taxByClass: { ...NO_TAX, residential: 30 * HOURLY_TAX },
      maintenance: 30 * HOURLY_MAINTENANCE,
      tollsShown: TOLL,
      doubled: false,
      extended: false,
    });
    expect(result.adjustDelta).toBe(2_000 - 5_000);
    expect(result.xpTotal).toBe(0);
    expect(doc.money).toBe(START_MONEY - 700 - 30 * HOURLY_MAINTENANCE);
    expect(doc.last_offline_claim_id).toBe(claimId);
    expect(doc.verified_tax_by_class.residential).toBe(2 * HOURLY_TAX);
    expect(server.database.offlineClaims.get(claimId)).toMatchObject({
      maintenance: 30 * HOURLY_MAINTENANCE,
      tolls_shown: TOLL,
      claimed_at: null,
    });
    expect(creditAmounts(server, city, 'offline')).toEqual([30 * HOURLY_TAX]);
    expect(creditAmounts(server, city, 'toll')).toEqual([TOLL]);
    expect(inboxOf(server, city).toll_pending).toBe(0);
  });

  it('不到离线门槛时照常核对收支，不建离线记录也不扣离线维护费', async () => {
    const { server, city, result, doc } = await returnAfter(
      10,
      {},
      { moneyDelta: -2_000, expenseReported: 2_000, maintenanceReported: 2_000 },
    );
    expect(result.offlineClaim).toBeUndefined();
    expect(doc.money).toBe(START_MONEY - 2_000);
    expect(doc.last_offline_claim_id ?? null).toBeNull();
    expect(server.database.offlineClaims.size).toBe(0);
    expect(creditAmounts(server, city, 'toll')).toEqual([TOLL]);
  });

  it('离线税和过路费不够付维护费时少扣，刚好停在红线上且不进破产保护', async () => {
    const { result, doc } = await returnAfter(30, {
      money: REDLINE + 2_000,
      hourlyTax: 0,
      toll: TOLL,
    });
    expect(result.offlineClaim?.maintenance).toBe(2_000 + TOLL);
    expect(doc.money).toBe(REDLINE - TOLL);
    expect(result.bankruptSince).toBeNull();
  });

  it('扣完维护费低于红线、加上还没计入的离线税和过路费高于红线时，不误判破产', async () => {
    const { result, doc } = await returnAfter(30, { money: REDLINE + 1 });
    expect(doc.money).toBeLessThan(REDLINE);
    expect(result.offlineClaim?.maintenance).toBe(30 * HOURLY_MAINTENANCE);
    expect(result.bankruptSince).toBeNull();
    expect(doc.bankrupt_since).toBeNull();
  });

  it('把建造费谎报成维护费得不到好处', async () => {
    const roadCost = 8 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const road: SyncRoadSegment = {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(10 + i, 12)),
      length: 8,
    };
    const buildRoad = async (maintenanceReported: number) => {
      const { clock, server, city } = await startAwayCity();
      mustGet(server.database.slots.get(city.slotId), 'slot').terrain_file_id = null;
      clock.now += 30 * GAME_HOUR_MS;
      const step = { batchId: 'batch-road', syncSeq: 0, clientSentAt: clock.now };
      await callSyncOk(server, city, step, {
        moneyDelta: -roadCost,
        expenseReported: roadCost,
        maintenanceReported,
        changes: makeSyncChanges({ roadsUpsert: [road] }),
      });
      return cityDocOf(server, city).money;
    };

    expect(await buildRoad(0)).toBe(START_MONEY - roadCost - 30 * HOURLY_MAINTENANCE);
    expect(await buildRoad(roadCost)).toBe(START_MONEY - roadCost - 30 * HOURLY_MAINTENANCE);
  });

  it('多报的维护费最多按离开的时间撤回', async () => {
    const { doc } = await returnAfter(
      30,
      {},
      { moneyDelta: -500_000, expenseReported: 500_000, maintenanceReported: 500_000 },
    );
    expect(doc.money).toBe(START_MONEY - 500_000);
  });

  it('经验人口项按离开的时间放行，最多算 480 个游戏小时', async () => {
    const xpAfter = async (hours: number) => {
      const { result } = await returnAfter(hours, { population: 1_000 }, { xpDelta: 100_000_000 });
      return mustGet(result.xpTotal, 'xpTotal');
    };
    const xpOf30Hours = await xpAfter(30);
    expect(xpOf30Hours).toBeGreaterThan(0);
    expect(await xpAfter(480)).toBe(16 * xpOf30Hours);
    expect(await xpAfter(2_000)).toBe(16 * xpOf30Hours);
  });

  it('分片同步只在最后一片结离线段并转过路费', async () => {
    const { clock, server, city } = await startAwayCity();
    clock.now += 30 * GAME_HOUR_MS;
    const part1 = await callSyncOk(
      server,
      city,
      { batchId: 'batch-part-1', syncSeq: 0, clientSentAt: clock.now },
      { partIndex: 1, partCount: 2 },
    );
    expect(part1.offlineClaim).toBeUndefined();
    expect(cityDocOf(server, city).money).toBe(START_MONEY);
    expect(creditAmounts(server, city, 'toll')).toEqual([]);
    expect(inboxOf(server, city).toll_pending).toBe(TOLL);

    const part2 = await callSyncOk(
      server,
      city,
      { batchId: 'batch-part-2', syncSeq: 1, clientSentAt: clock.now },
      { partIndex: 2, partCount: 2 },
    );
    expect(part2.offlineClaim).toMatchObject({
      fromTime: LEFT_AT,
      tollsShown: TOLL,
      taxByClass: { ...NO_TAX, residential: 30 * HOURLY_TAX },
    });
    expect(creditAmounts(server, city, 'offline')).toEqual([30 * HOURLY_TAX]);
    expect(creditAmounts(server, city, 'toll')).toEqual([TOLL]);
  });

  it('v12 客户端不带 maintenanceReported 也能结离线段，上报的维护费按普通支出核对', async () => {
    const { result, doc } = await returnAfter(
      30,
      {},
      { protocolVersion: MIN_PROTOCOL_VERSION, moneyDelta: -2_000, expenseReported: 2_000 },
    );
    expect(result.offlineClaim?.maintenance).toBe(30 * HOURLY_MAINTENANCE);
    expect(result.adjustDelta).toBe(0);
    expect(doc.money).toBe(START_MONEY - 2_000 - 30 * HOURLY_MAINTENANCE);
  });

  it('重建基线的同步也结离线段，再重建一次不会把离线维护费退回来', async () => {
    const { clock, server, city } = await startAwayCity();
    const saveHash = 'a'.repeat(64);
    Object.assign(cityDocOf(server, city), {
      sync_seq: 3,
      save_seq: 3,
      save_hash: saveHash,
      save_money: START_MONEY,
      save_credits_applied: 1,
    });
    const rebuild = (batchId: string, syncSeq: number) =>
      callSyncOk(
        server,
        city,
        { batchId, syncSeq, clientSentAt: clock.now },
        { baselineRebuild: { saveHash, creditsApplied: 1, fullChanges: makeSyncChanges() } },
      );

    clock.now += 30 * GAME_HOUR_MS;
    const first = await rebuild('batch-rebuild-1', 0);
    expect(first.offlineClaim).toMatchObject({
      taxByClass: { ...NO_TAX, residential: 30 * HOURLY_TAX },
      maintenance: 30 * HOURLY_MAINTENANCE,
      tollsShown: TOLL,
    });
    expect(first.xpTotal).toBeDefined();
    const paid = START_MONEY - 30 * HOURLY_MAINTENANCE;
    expect(cityDocOf(server, city)).toMatchObject({ money: paid, save_money: paid });
    expect(creditAmounts(server, city, 'offline')).toEqual([30 * HOURLY_TAX]);

    clock.now += GAME_HOUR_MS;
    const second = await rebuild('batch-rebuild-2', 0);
    expect(second.offlineClaim).toBeUndefined();
    expect(cityDocOf(server, city).money).toBe(paid);
  });

  it('离线段先动工把余额压到红线以下、1 秒后撤销全额退款，仍按离开时资金扣满离线维护费', async () => {
    const { clock, server, city } = await startAwayCity({
      money: 1_000_000,
      hourlyTax: 0,
      toll: 0,
    });
    mustGet(server.database.slots.get(city.slotId), 'slot').terrain_file_id = null;
    cityDocOf(server, city).level = 3;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const buildCount = 3;
    const totalBuildCost = policeCost * buildCount;

    clock.now += 480 * GAME_HOUR_MS;
    const buildStartAt = clock.now;
    const buildFinishAt = buildStartAt + 120_000;
    const objectsUpsert: SyncFacilityObject[] = Array.from({ length: buildCount }, (_, i) => ({
      id: 100 + i,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 40 + i * 6,
      anchorY: 40,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: buildStartAt,
      finishAt: buildFinishAt,
    }));
    const constructionsUpsert: SyncConstruction[] = objectsUpsert.map((obj, i) => ({
      id: 200 + i,
      objectId: obj.id,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: policeCost,
      startedAt: buildStartAt,
      finishAt: buildFinishAt,
      undoUntil: buildStartAt + 10_000,
    }));

    // 离开时 1_000_000，离线段动工扣 1_800_000 把核对后余额压到 -800_000，但红线保底基数是离开时的 1_000_000
    const buildRes = await callSyncOk(
      server,
      city,
      { batchId: 'batch-attack-build', syncSeq: 0, clientSentAt: clock.now },
      {
        moneyDelta: -totalBuildCost,
        expenseReported: totalBuildCost,
        changes: makeSyncChanges({ objectsUpsert, constructionsUpsert }),
      },
    );
    const fullMaintenance = 480 * HOURLY_MAINTENANCE;
    expect(buildRes.offlineClaim?.maintenance).toBe(fullMaintenance);
    expect(cityDocOf(server, city).money).toBe(1_000_000 - totalBuildCost - fullMaintenance);

    // 1 秒后（10 秒撤销窗口内）撤销全部工程拿到全额退款，净资金仍是离开时资金扣满离线维护费
    clock.now += 1_000;
    await callSyncOk(
      server,
      city,
      { batchId: 'batch-attack-cancel', syncSeq: 1, clientSentAt: clock.now },
      {
        moneyDelta: totalBuildCost,
        expenseReported: 0,
        changes: makeSyncChanges({
          objectsRemove: objectsUpsert.map((o) => o.id),
          constructionsCancel: {
            cancelledIds: constructionsUpsert.map((c) => c.id),
            clientCancelledBorderConstructionIds: [],
          },
        }),
      },
    );
    expect(cityDocOf(server, city).money).toBe(1_000_000 - fullMaintenance);
  });

  it('重建基线的离线段按规则核验人口经验，欠债为 0、超上限截断，在线段重建仍忽略 xpDelta', async () => {
    const saveHash = 'c'.repeat(64);
    const setupRebuildCity = async (departure: Departure) => {
      const ctx = await startAwayCity(departure);
      Object.assign(cityDocOf(ctx.server, ctx.city), {
        sync_seq: 3,
        save_seq: 3,
        save_hash: saveHash,
        save_money: departure.money ?? START_MONEY,
        save_credits_applied: 1,
      });
      return ctx;
    };

    // 1. 离线段重建基线：合法人口经验放行，超 480 小时上限截断并记审计
    const okCtx = await setupRebuildCity({ population: 10_000 });
    okCtx.clock.now += 600 * GAME_HOUR_MS;
    const cappedRes = await callSyncOk(
      okCtx.server,
      okCtx.city,
      { batchId: 'batch-rb-xp-cap', syncSeq: 0, clientSentAt: okCtx.clock.now },
      {
        xpDelta: 100_000_000,
        baselineRebuild: { saveHash, creditsApplied: 1, fullChanges: makeSyncChanges() },
      },
    );
    const max480Xp = 480 * 150;
    expect(cappedRes.xpTotal).toBe(max480Xp);
    expect(cityDocOf(okCtx.server, okCtx.city).xp_total).toBe(max480Xp);
    expect(
      okCtx.server.database.syncAudits.get(`${okCtx.city.cityId}_${String(cappedRes.gameDate)}`)
        ?.last_reasons,
    ).toContain('XP_DELTA_CAPPED');

    // 2. 离开时欠债且本批核销 level_reward 转正：人口经验严格为 0；核销 toll 仅放行入账经验
    const debtCtx = await setupRebuildCity({ population: 10_000, money: -100, toll: 0 });
    await debtCtx.server.app.trade.grantCredit({
      cityId: debtCtx.city.cityId,
      source: 'level_reward',
      sourceId: 'lr-rb-debt',
      amount: 1_500_000,
      gameDate: 0,
      nowMs: debtCtx.clock.now,
    });
    const tollAmount = 1_000_000;
    await debtCtx.server.app.trade.grantCredit({
      cityId: debtCtx.city.cityId,
      source: 'toll',
      sourceId: 'toll-rb-debt',
      amount: tollAmount,
      gameDate: 0,
      nowMs: debtCtx.clock.now,
    });
    debtCtx.clock.now += 30 * GAME_HOUR_MS;
    const debtRes = await callSyncOk(
      debtCtx.server,
      debtCtx.city,
      { batchId: 'batch-rb-xp-debt', syncSeq: 0, clientSentAt: debtCtx.clock.now },
      {
        creditsApplied: 3,
        xpDelta: 100_000_000,
        baselineRebuild: { saveHash, creditsApplied: 1, fullChanges: makeSyncChanges() },
      },
    );
    const expectedTollXp = computeCreditXp({ source: 'toll', amount: tollAmount }, 1);
    expect(debtRes.xpTotal).toBe(expectedTollXp);

    // 3. 在线段（未超 10 分钟离线门槛）重建基线：即使上报 xpDelta 也必须忽略
    const onlineCtx = await setupRebuildCity({ population: 10_000 });
    onlineCtx.clock.now += 5 * GAME_HOUR_MS;
    const onlineRes = await callSyncOk(
      onlineCtx.server,
      onlineCtx.city,
      { batchId: 'batch-rb-xp-online', syncSeq: 0, clientSentAt: onlineCtx.clock.now },
      {
        xpDelta: 500,
        baselineRebuild: { saveHash, creditsApplied: 1, fullChanges: makeSyncChanges() },
      },
    );
    expect(onlineRes.xpTotal).toBe(0);
    expect(cityDocOf(onlineCtx.server, onlineCtx.city).xp_total).toBe(0);
  });

  it('带存档头的离线段在登记的存档资金里也扣掉维护费', () => {
    const request = makeSyncRequest(
      { cityId: 'p1_1', sessionId: 's1' },
      { batchId: 'b', syncSeq: 0, clientSentAt: LEFT_AT },
      {
        saveHeader: {
          saveFile: 'saves/p1_1/full.ctsv.gz',
          saveSeq: 1,
          saveHash: 'b'.repeat(64),
          saveMoney: 5_000,
          creditsApplied: 1,
          schemaVersion: 1,
          configVersion: CONFIG_VERSION,
        },
      },
    );
    const draft = { maintenance: 1_000 };
    const settle = (nextMoney: number, offline: boolean) =>
      resolveStampedSaveMoney({
        city: { save_money: null } as CityDoc,
        request,
        nextMoney,
        adjustDelta: -500,
        offlineClaimDraft: offline ? (draft as never) : null,
      });
    expect(settle(9_000, true)).toBe(5_000 - 500 - 1_000);
    expect(settle(3_000, true)).toBe(3_000);
    expect(settle(9_000, false)).toBe(5_000);
  });
});

describe('离线段盖章后的中断补做与重放', () => {
  it.each(['createOfflineClaimWithCredit', 'transferTollToCredit'] as const)(
    '%s 时中断，重发同一批会补做，离线税和过路费各只入账一次',
    async (failingMethod) => {
      const { clock, server, city } = await startAwayCity();
      const repository = createMemoryTradeRepository(server.database);
      const crashing: TradeRepository = {
        ...repository,
        [failingMethod]: () => Promise.reject(new Error('进程中断')),
      };
      const app = createAppOnServer(server, () => clock.now, { tradeRepository: crashing });
      clock.now += 30 * GAME_HOUR_MS;
      const step = { batchId: 'batch-crash', syncSeq: 0, clientSentAt: clock.now };
      await expect(
        app.city.syncCity({
          player: mustGet(server.database.players.get(city.playerId), 'player'),
          request: makeSyncRequest(city, step),
        }),
      ).rejects.toThrow('进程中断');
      expect(cityDocOf(server, city).last_batch_result?.postCommitDone).toBe(false);

      // 中断期间地区结算又记了一笔过路费，补做仍然只转盖章时定下的数，和离线记录上显示的一致
      Object.assign(inboxOf(server, city), { toll_pending: TOLL + 500, toll_upto: 2 });
      const replay = await callSyncOk(server, city, step);
      expect(replay.offlineClaim).toMatchObject({
        tollsShown: TOLL,
        maintenance: 30 * HOURLY_MAINTENANCE,
      });
      await callSyncOk(server, city, step);
      await enterCity(server, city);

      expect(creditAmounts(server, city, 'offline')).toEqual([30 * HOURLY_TAX]);
      expect(creditAmounts(server, city, 'toll')).toEqual([TOLL]);
      expect(inboxOf(server, city).toll_pending).toBe(500);
      expect(server.database.offlineClaims.size).toBe(1);
      expect(cityDocOf(server, city).money).toBe(START_MONEY - 30 * HOURLY_MAINTENANCE);
    },
  );

  it('并发 level.up 与离线段 city.sync 交错时，离线记录与离线/过路费入账均可靠落库，随后翻倍与收下均成功', async () => {
    const level2Xp = BALANCE_CONFIG_V1.experience.levelThresholds[1] + 50;

    // 场景 A：city.sync 盖章后、进第 13 步之前，level.up 切入（先补做离线记录和过路费再升级）
    const runWithRaceAtStamp = async (viaServiceLevelUp: boolean) => {
      const { clock, server, city } = await startAwayCity();
      cityDocOf(server, city).xp_total = level2Xp;
      const baseCityRepo = createMemoryCityRepository(server.database);
      let injected = false;
      let levelUpPromise: Promise<unknown> | null = null;
      const app = createAppOnServer(server, () => clock.now, {
        cityRepository: {
          ...baseCityRepo,
          async stampCitySync(input) {
            const ok = await baseCityRepo.stampCitySync(input);
            if (ok && !injected) {
              injected = true;
              if (viaServiceLevelUp) {
                levelUpPromise = app.city.levelUp({
                  player: mustGet(server.database.players.get(city.playerId), 'player'),
                  cityId: city.cityId,
                  sessionId: city.sessionId,
                });
                await levelUpPromise;
              } else {
                const upRes = await baseCityRepo.upgradeCityLevelTransaction({
                  cityId: city.cityId,
                  playerId: city.playerId,
                  expectedLevel: 1,
                  expectedSessionId: city.sessionId,
                  rewardMoney: BALANCE_CONFIG_V1.money.levelUpRewards[1],
                  rewardMailId: `level_reward_${city.playerId}_2`,
                  nowMs: clock.now,
                });
                expect(upRes.status).toBe('upgraded');
              }
            }
            return ok;
          },
        },
      });

      clock.now += 30 * GAME_HOUR_MS;
      const syncRes = await app.city.syncCity({
        player: mustGet(server.database.players.get(city.playerId), 'player'),
        request: makeSyncRequest(city, {
          batchId: 'batch-levelup-race',
          syncSeq: 0,
          clientSentAt: clock.now,
        }),
      });
      const claim = mustGet(syncRes.offlineClaim, 'offlineClaim');
      expect(server.database.offlineClaims.get(claim.id)).toBeDefined();
      expect(creditAmounts(server, city, 'offline')).toEqual([30 * HOURLY_TAX]);
      expect(creditAmounts(server, city, 'toll')).toEqual([TOLL]);
      expect(syncRes.newCredits.map((c) => c.source)).toEqual(
        expect.arrayContaining(['offline', 'toll']),
      );
      expect(cityDocOf(server, city).level).toBe(2);

      // 随后 ad.begin、ad.freeClaim、offline.collect 全部成功，不报 NOT_FOUND
      await callOk(
        server,
        city.openid,
        {
          action: 'ad.begin',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'double_offline',
          cityId: city.cityId,
          targetId: claim.id,
        },
        adBeginResultSchema,
      );
      await callOk(
        server,
        city.openid,
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'double_offline',
          cityId: city.cityId,
          targetId: claim.id,
        },
        adFreeClaimResultSchema,
      );
      expect(
        await callOk(
          server,
          city.openid,
          {
            action: 'offline.collect',
            protocolVersion: PROTOCOL_VERSION,
            cityId: city.cityId,
            offlineClaimId: claim.id,
          },
          offlineCollectResultSchema,
        ),
      ).toMatchObject({ collected: true });
    };

    await runWithRaceAtStamp(true);
    await runWithRaceAtStamp(false);

    // 场景 B：level.up 在 city.sync 盖章前读到 sync_seq=0，随后 city.sync 盖章 sync_seq=1，level.up 遇 expectedSyncSeq 冲突重试并先补做再升级
    const { clock, server, city } = await startAwayCity();
    cityDocOf(server, city).xp_total = level2Xp;
    const baseCityRepo = createMemoryCityRepository(server.database);
    let syncStampedDuringLevelUp = false;
    const app = createAppOnServer(server, () => clock.now, {
      cityRepository: {
        ...baseCityRepo,
        async upgradeCityLevelTransaction(input) {
          if (!syncStampedDuringLevelUp) {
            syncStampedDuringLevelUp = true;
            // 模拟 city.sync 在 level.up 读完 city 后、事务提交前完成了离线段盖章
            const stamped = await baseCityRepo.stampCitySync({
              cityId: city.cityId,
              expectedSyncSeq: 0,
              expectedSessionId: city.sessionId,
              patch: {
                sync_seq: 1,
                last_sync_at: clock.now,
                last_batch_id: 'batch-interleaved',
                last_batch_result: {
                  syncSeq: 1,
                  adjustDelta: 0,
                  gameDate: 1,
                  offlineClaimDraft: {
                    id: `${city.cityId}_${String(LEFT_AT)}`,
                    city_id: city.cityId,
                    from_time: LEFT_AT,
                    to_time: clock.now,
                    cap_hours: 480,
                    extra_hours: 0,
                    tax_rate_by_class: cityDocOf(server, city).tax_by_class,
                    tax_by_class: { ...NO_TAX, residential: 30 * HOURLY_TAX },
                    maintenance: 30 * HOURLY_MAINTENANCE,
                    tolls_shown: TOLL,
                    total_tax: 30 * HOURLY_TAX,
                    game_date: 1,
                  },
                  plannedTollTransfer: { amount: TOLL, tollUpto: 1 },
                  cityEndReason: null,
                  immediateOps: [],
                  postCommitDone: false,
                  intermediateStampedAt: null,
                  departure: null,
                },
                last_offline_claim_id: `${city.cityId}_${String(LEFT_AT)}`,
                verified_file: mustGet(cityDocOf(server, city).verified_file, 'verified_file'),
                verified_version: 1,
                money: START_MONEY - 30 * HOURLY_MAINTENANCE,
                xp: level2Xp,
                xp_total: level2Xp,
                credits_applied: 1,
                adjust_pending: 0,
                verified_tax_by_class: cityDocOf(server, city).verified_tax_by_class,
                verified_hours_milli: cityDocOf(server, city).verified_hours_milli,
              },
            });
            expect(stamped).toBe(true);
          }
          return baseCityRepo.upgradeCityLevelTransaction(input);
        },
      },
    });

    clock.now += 30 * GAME_HOUR_MS;
    const upRes = levelUpResultSchema.parse(
      await app.city.levelUp({
        player: mustGet(server.database.players.get(city.playerId), 'player'),
        cityId: city.cityId,
        sessionId: city.sessionId,
      }),
    );
    expect(upRes.level).toBe(2);
    expect(cityDocOf(server, city).sync_seq).toBe(2);
    expect(server.database.offlineClaims.has(`${city.cityId}_${String(LEFT_AT)}`)).toBe(true);
    expect(creditAmounts(server, city, 'offline')).toEqual([30 * HOURLY_TAX]);
    expect(creditAmounts(server, city, 'toll')).toEqual([TOLL]);
  });

  it('重放同一批时资金、经验和离线记录和第一次一样', async () => {
    const { server, city, step, result } = await returnAfter(
      30,
      { population: 1_000 },
      { xpDelta: 100_000_000 },
    );
    expect(result.xpTotal).toBeGreaterThan(0);
    const replay = await callSyncOk(server, city, step, { xpDelta: 100_000_000 });
    expect(replay).toEqual(result);
  });
});

describe('没收下的离线记录与 offline.collect', () => {
  it('enter 和 session.resume 带回最近一张和它的翻倍、延长状态，收下以后不带', async () => {
    const { server, city, result } = await returnAfter(540);
    const claim = mustGet(result.offlineClaim, 'offlineClaim');
    expect((await enterCity(server, city)).offlineClaim).toEqual(claim);

    for (const purpose of ['double_offline', 'extend_offline']) {
      await callOk(
        server,
        city.openid,
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose,
          cityId: city.cityId,
          targetId: claim.id,
        },
        adFreeClaimResultSchema,
      );
    }
    const upgraded = { ...claim, doubled: true, extended: true, extraHours: 60 };
    expect((await enterCity(server, city)).offlineClaim).toEqual(upgraded);
    expect((await resumeCity(server, city)).offlineClaim).toEqual(upgraded);

    const collectRequest = {
      action: 'offline.collect',
      protocolVersion: PROTOCOL_VERSION,
      cityId: city.cityId,
      offlineClaimId: claim.id,
    };
    for (let i = 0; i < 2; i += 1) {
      expect(
        await callOk(server, city.openid, collectRequest, offlineCollectResultSchema),
      ).toMatchObject({ collected: true });
    }
    expect((await enterCity(server, city)).offlineClaim).toBeUndefined();
    expect((await resumeCity(server, city)).offlineClaim).toBeUndefined();

    await createTestCity(server, 'openid-stranger', '他人城');
    expect(await server.call(collectRequest, 'openid-stranger')).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  it('再离开一次以后只带回新的一张，旧的一张不能再翻倍', async () => {
    const { clock, server, city, result } = await returnAfter(30);
    const older = mustGet(result.offlineClaim, 'older');
    clock.now += 30 * GAME_HOUR_MS;
    const second = await callSyncOk(server, city, {
      batchId: 'batch-return-2',
      syncSeq: 1,
      clientSentAt: clock.now,
    });
    const newer = mustGet(second.offlineClaim, 'newer');
    expect(newer.id).not.toBe(older.id);
    expect((await enterCity(server, city)).offlineClaim).toEqual(newer);
    expect(
      await server.call(
        {
          action: 'ad.begin',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'double_offline',
          cityId: city.cityId,
          targetId: older.id,
        },
        city.openid,
      ),
    ).toMatchObject({ ok: false, code: 'AD_ALREADY_CONSUMED' });
  });

  it('城市文档没有 last_offline_claim_id 时按没有离线记录处理', async () => {
    const { server, city } = await returnAfter(30);
    delete cityDocOf(server, city).last_offline_claim_id;
    expect((await enterCity(server, city)).offlineClaim).toBeUndefined();
    expect((await resumeCity(server, city)).offlineClaim).toBeUndefined();
  });
});
