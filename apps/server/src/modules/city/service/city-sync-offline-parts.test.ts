import type { CitySyncRequest, SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer } from '../../../memory';
import {
  callSyncOk,
  createTestCity,
  makeSyncChanges,
  mustGet,
} from '../../../testing/sync-test-helpers';

const LEFT_AT = 1_700_000_000_000;
/** 1 游戏小时是现实 1 分钟。 */
const GAME_HOUR_MS = 60_000;
const AWAY_HOURS = 30;
const START_MONEY = 5_000_000;
const { money: MONEY, time: TIME } = BALANCE_CONFIG_V1;
const STATION = MONEY.publicServices.policeStation;
const STATION_HOURLY = STATION.fixedDailyMaintenance / TIME.calendar.gameHoursPerDay;
/** 新建一座警察局，再给一栋 2×2 的住宅划区。 */
const NEW_BLOCK_COST = STATION.buildCost + 4 * MONEY.zoning.residentialBuildCost.low;
/** 离开期间按离开时的设施应付的维护费。 */
const DEPARTURE_MAINTENANCE = AWAY_HOURS * STATION_HOURLY;
/** 远远超过各项上限的上报数，核对后剩下的就是上限本身。 */
const OVER_CAP = 3_000_000;
const SAVE_HASH = 'a'.repeat(64);

type Part = Partial<CitySyncRequest>;

function makeStation(id: number, anchorX: number): SyncFacilityObject {
  return {
    id,
    kind: 'public_service',
    subtype: 'policeStation',
    level: 1,
    anchorX,
    anchorY: 60,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: LEFT_AT,
    finishAt: LEFT_AT + GAME_HOUR_MS,
  };
}

function makeHome(id: number, anchorX: number): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY: 10,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [8, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: LEFT_AT,
  };
}

const EMPTY: Part = {};
const DEMOLISH: Part = {
  changes: makeSyncChanges({ objectsRemove: [50], buildingsRemove: [1] }),
};
const BUILD_CHANGES = makeSyncChanges({
  objectsUpsert: [makeStation(51, 70)],
  zonePatches: [
    { start: 10 * 256 + 20, count: 2, zone: 'residential', densityCap: 'low' },
    { start: 11 * 256 + 20, count: 2, zone: 'residential', densityCap: 'low' },
  ],
  buildingsUpsert: [makeHome(2, 20)],
});
const BUILD: Part = {
  moneyDelta: -NEW_BLOCK_COST,
  expenseReported: NEW_BLOCK_COST,
  changes: BUILD_CHANGES,
};
const DEMOLISH_NEW: Part = {
  changes: makeSyncChanges({ objectsRemove: [51], buildingsRemove: [2] }),
};
/** 最后一片：维护费和经验都报得超过上限。 */
const OVER_REPORT: Part = {
  moneyDelta: -OVER_CAP,
  expenseReported: OVER_CAP,
  maintenanceReported: OVER_CAP,
  xpDelta: OVER_CAP,
};

/** 离开时有一座警察局和一栋住宅的城市，时间已经走到 `AWAY_HOURS` 以后。 */
async function startReturn(money = START_MONEY) {
  const clock = { now: LEFT_AT };
  const server = createMemoryServer({ now: () => clock.now, conflictRetryDelayMs: 1 });
  const city = await createTestCity(server, 'openid-parts', '分片城');
  mustGet(server.database.slots.get(city.slotId), 'slot').terrain_file_id = null;

  const verified = createEmptyVerifiedState(CONFIG_VERSION);
  verified.objects = [makeStation(50, 60)];
  verified.buildings = [makeHome(1, 10)];
  verified.totals.hourlyMaintenanceFloor = STATION_HOURLY;
  verified.totals.residentsByEdu = [8, 0, 0, 0];
  verified.totals.totalPopulation = 8;
  const verifiedFile = `verified/${city.cityId}/0_seed.ctvf.gz`;
  server.database.verifiedFiles.set(verifiedFile, encodeVerifiedState(verified));

  const doc = () => mustGet(server.database.cities.get(city.cityId), 'city');
  Object.assign(doc(), {
    level: 3,
    credits_applied: 1,
    money,
    verified_file: verifiedFile,
    last_sync_at: LEFT_AT,
    save_hash: SAVE_HASH,
    save_money: money,
    save_credits_applied: 1,
  });
  clock.now += AWAY_HOURS * GAME_HOUR_MS;

  const send = (batchId: string, part: Part) =>
    callSyncOk(server, city, { batchId, syncSeq: doc().sync_seq, clientSentAt: clock.now }, part);
  /** 依次发一批的各片；`partCount` 比片数大时，这一批没有发完就停下。 */
  const sendParts = async (batchId: string, parts: readonly Part[], partCount = parts.length) => {
    const results = [];
    for (const [index, part] of parts.entries()) {
      const partIndex = index + 1;
      results.push(
        await send(`${batchId}:p${String(partIndex)}`, { ...part, partIndex, partCount }),
      );
    }
    return mustGet(results.at(-1), 'last part');
  };
  /** 发完一批，取出离线段的结算结果。 */
  const settle = async (batchId: string, parts: readonly Part[]) => {
    const { offlineClaim, adjustDelta } = await sendParts(batchId, parts);
    return {
      maintenance: mustGet(offlineClaim, 'offlineClaim').maintenance,
      withdrawn: adjustDelta,
      xpTotal: doc().xp_total,
      money: doc().money,
    };
  };
  const totals = () => {
    const file = mustGet(doc().verified_file, 'verified_file');
    return decodeVerifiedState(mustGet(server.database.verifiedFiles.get(file), 'bytes')).totals;
  };
  return { clock, doc, send, sendParts, settle, totals };
}

async function settleInParts(parts: readonly Part[], money?: number) {
  return (await startReturn(money)).settle('batch-return', parts);
}

describe('分成几片上报的离线段', () => {
  it('前面的分片拆掉设施和住宅，离线维护费、撤回上限和经验上限都和一片上报时一样', async () => {
    const whole = await settleInParts([{ ...OVER_REPORT, ...DEMOLISH }]);
    expect(whole.maintenance).toBe(DEPARTURE_MAINTENANCE);
    expect(whole.withdrawn).toBe(DEPARTURE_MAINTENANCE);
    expect(whole.xpTotal).toBeGreaterThan(0);

    expect(await settleInParts([DEMOLISH, OVER_REPORT])).toEqual(whole);
    expect(await settleInParts([DEMOLISH, EMPTY, OVER_REPORT])).toEqual(whole);
    expect(await settleInParts([EMPTY, DEMOLISH, OVER_REPORT])).toEqual(whole);
  });

  it('前面的分片造好设施、搬进住户，结果也和一片上报时一样', async () => {
    const whole = await settleInParts([
      {
        ...OVER_REPORT,
        moneyDelta: -OVER_CAP - NEW_BLOCK_COST,
        expenseReported: OVER_CAP + NEW_BLOCK_COST,
        changes: BUILD_CHANGES,
      },
    ]);
    expect(whole.maintenance).toBe(DEPARTURE_MAINTENANCE);
    expect(whole.withdrawn).toBe(2 * DEPARTURE_MAINTENANCE);

    expect(await settleInParts([BUILD, OVER_REPORT])).toEqual(whole);
    expect(await settleInParts([BUILD, EMPTY, OVER_REPORT])).toEqual(whole);
  });

  it('先造好再拆掉，中间多出来的维护费和人口不抬高任何上限', async () => {
    const probe = await startReturn();
    await probe.sendParts('batch-probe', [BUILD], 3);
    expect(probe.totals()).toMatchObject({
      totalPopulation: 16,
      hourlyMaintenanceFloor: 2 * STATION_HOURLY,
    });

    const unchanged = await settleInParts([OVER_REPORT]);
    const expected = { ...unchanged, money: unchanged.money - NEW_BLOCK_COST };
    expect(await settleInParts([BUILD, DEMOLISH_NEW, OVER_REPORT])).toEqual(expected);
    expect(await settleInParts([BUILD, { ...OVER_REPORT, ...DEMOLISH_NEW }])).toEqual(expected);
  });

  it('前面的分片把钱花成负数，离开时没有欠债的人口经验照样放行', async () => {
    const money = 100_000;
    const whole = await settleInParts([{ ...BUILD, xpDelta: OVER_CAP }], money);
    expect(whole.xpTotal).toBeGreaterThan(0);
    expect(whole.money).toBeLessThan(0);
    expect(await settleInParts([BUILD, { xpDelta: OVER_CAP }], money)).toEqual(whole);
  });

  it('重放前面的分片不改变离开时的数', async () => {
    const { doc, sendParts, send } = await startReturn();
    const departure = {
      hourlyMaintenance: STATION_HOURLY,
      population: 8,
      money: START_MONEY,
    };
    for (let i = 0; i < 2; i += 1) {
      await sendParts('batch-return', [DEMOLISH], 2);
      expect(doc().last_batch_result?.departure).toEqual(departure);
    }
    expect(doc().sync_seq).toBe(1);

    const last = await send('batch-return:p2', { partIndex: 2, partCount: 2 });
    expect(last.offlineClaim?.maintenance).toBe(DEPARTURE_MAINTENANCE);
  });

  it('发了几片就放弃、换一批重新上报，仍按离开时的数结，压不低维护费也抬不高经验', async () => {
    const restart = async (abandoned: readonly Part[], next: readonly Part[]) => {
      const { sendParts, settle } = await startReturn();
      await sendParts('batch-abandoned', abandoned, 9);
      return settle('batch-new', next);
    };
    const straight = await settleInParts([{ ...OVER_REPORT, ...DEMOLISH }]);

    expect(await restart([DEMOLISH], [OVER_REPORT])).toEqual(straight);
    expect(await restart([DEMOLISH], [EMPTY, OVER_REPORT])).toEqual(straight);
    expect(await restart([BUILD, DEMOLISH_NEW], [{ ...OVER_REPORT, ...DEMOLISH }])).toEqual({
      ...straight,
      money: straight.money - NEW_BLOCK_COST,
    });
  });

  it('结完一段以后再离开，按新的离开时刻算，不用上一段记下的数', async () => {
    const { clock, doc, sendParts } = await startReturn();
    await sendParts('batch-abandoned', [EMPTY], 9);
    await sendParts('batch-return', [DEMOLISH, EMPTY]);
    expect(doc().last_batch_result?.departure).toBeNull();

    clock.now += AWAY_HOURS * GAME_HOUR_MS;
    const next = await sendParts('batch-next', [BUILD, EMPTY]);
    expect(next.offlineClaim).toMatchObject({
      fromTime: LEFT_AT + AWAY_HOURS * GAME_HOUR_MS,
      maintenance: 0,
    });
  });

  it('中间分片的旧文档没有记离开时的数，就按最后一片核对之前的数算', async () => {
    const { doc, sendParts, send } = await startReturn();
    await sendParts('batch-return', [DEMOLISH], 2);
    delete mustGet(doc().last_batch_result, 'last_batch_result').departure;
    const last = await send('batch-return:p2', { partIndex: 2, partCount: 2 });
    expect(last.offlineClaim?.maintenance).toBe(0);
  });

  it('分片里带重建基线时，离线维护费也按离开时的数扣', async () => {
    const rebuild: Part = {
      baselineRebuild: { saveHash: SAVE_HASH, creditsApplied: 1, fullChanges: makeSyncChanges() },
    };
    for (const parts of [[rebuild], [rebuild, EMPTY], [DEMOLISH, rebuild]]) {
      const { maintenance, money } = await settleInParts(parts);
      expect(maintenance).toBe(DEPARTURE_MAINTENANCE);
      expect(money).toBe(START_MONEY - DEPARTURE_MAINTENANCE);
    }
  });
});
