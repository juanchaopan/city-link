import type { CitySyncRequest, PendingCredit } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { computeCreditXp } from './credit-xp';
import { makeChanges } from './sync-test-kit';
import { verifySyncBatch } from './sync-verify';
import type { VerifySyncBatchInput } from './sync-verify';
import { createEmptyVerifiedState } from './verified-codec';

const LEFT_AT = 1_700_000_000_000;
/** 1 游戏小时是现实 1 分钟。 */
const GAME_HOUR_MS = 60_000;
const NO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const OVER_CAP = 5_000_000;
/** 离开时的城市；前面的分片已经把设施、住户和资金都清空了。 */
const DEPARTURE = { hourlyMaintenance: 6_000, population: 10_000, money: 1_000 };

interface LastPartOptions {
  readonly money?: number;
  readonly request?: Partial<CitySyncRequest>;
  readonly newlyAppliedCredits?: readonly PendingCredit[];
}

/** 前面的分片清空城市以后，离开 `hours` 个游戏小时的最后一片，各项默认报得超过上限。 */
function verifyLastPart(
  hours: number,
  departure: VerifySyncBatchInput['departure'],
  options: LastPartOptions = {},
) {
  const serverNow = LEFT_AT + hours * GAME_HOUR_MS;
  return verifySyncBatch({
    verifiedState: createEmptyVerifiedState(),
    cityMeta: {
      level: 3,
      xp: 0,
      money: options.money ?? -OVER_CAP,
      creditsApplied: 1,
      lastSyncAt: LEFT_AT,
      taxByClass: {
        residential: 'normal',
        commercial: 'normal',
        industrial: 'normal',
        agricultural: 'normal',
      },
      budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      verifiedTaxByClass: NO_TAX,
      verifiedHoursMilli: 0,
      isBot: false,
    },
    request: {
      protocolVersion: 13,
      action: 'city.sync',
      cityId: 'p1_1',
      batchId: 'batch-1:p2',
      partIndex: 2,
      partCount: 2,
      sessionId: 'sess-1',
      syncSeq: 1,
      configVersion: 1,
      clientSentAt: serverNow,
      moneyDelta: -OVER_CAP,
      taxReportedByClass: NO_TAX,
      expenseReported: OVER_CAP,
      maintenanceReported: OVER_CAP,
      xpDelta: OVER_CAP,
      creditsApplied: 1,
      changes: makeChanges(),
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      ...options.request,
    },
    serverNow,
    newlyAppliedCredits: options.newlyAppliedCredits ?? [],
    departure,
  });
}

describe('核对最后一片时用离开时的数', () => {
  it('离线段能撤的维护费和人口经验按离开时的维护费、人口和资金放行', () => {
    const res = verifyLastPart(30, DEPARTURE);
    expect(res.adjustDelta).toBe(30 * DEPARTURE.hourlyMaintenance);
    expect(res.verifiedXpDelta).toBe(30 * 150);
  });

  it('省略时取这一片核对之前的数', () => {
    const res = verifyLastPart(30, undefined);
    expect(res.adjustDelta).toBe(0);
    expect(res.verifiedXpDelta).toBe(0);
  });

  it('离开时已经欠债的，前面的分片把资金变正且本批结束仍为正也拿不到人口经验', () => {
    const inDebt = { ...DEPARTURE, money: -1 };
    const res = verifyLastPart(30, inDebt, {
      money: 100_000,
      request: { moneyDelta: 0, expenseReported: 0, maintenanceReported: 0 },
    });
    expect(res.nextMoney).toBe(100_000);
    expect(res.verifiedXpDelta).toBe(0);
  });

  it('离开时欠债但本批核销入账使资金转正，人口经验仍严格为 0，仅放行入账应得经验', () => {
    const inDebt = { ...DEPARTURE, money: -100 };
    const noXpCredit: PendingCredit = {
      id: 'level_reward:lr-1',
      cityId: 'p1_1',
      seq: 2,
      source: 'level_reward',
      sourceId: 'lr-1',
      amount: 1_500_000,
      gameDate: 1,
      createdAt: LEFT_AT,
    };
    const rewardRes = verifyLastPart(30, inDebt, {
      money: -100,
      request: { moneyDelta: 0, expenseReported: 0, maintenanceReported: 0, creditsApplied: 2 },
      newlyAppliedCredits: [noXpCredit],
    });
    expect(rewardRes.nextMoney).toBe(1_499_900);
    expect(rewardRes.verifiedXpDelta).toBe(0);

    const tollCredit: PendingCredit = {
      id: 'toll:p1_1_1',
      cityId: 'p1_1',
      seq: 2,
      source: 'toll',
      sourceId: 'p1_1_1',
      amount: 1_000_000,
      gameDate: 1,
      createdAt: LEFT_AT,
    };
    const tollRes = verifyLastPart(30, inDebt, {
      money: -100,
      request: { moneyDelta: 0, expenseReported: 0, maintenanceReported: 0, creditsApplied: 2 },
      newlyAppliedCredits: [tollCredit],
    });
    expect(tollRes.nextMoney).toBe(999_900);
    expect(tollRes.verifiedXpDelta).toBe(computeCreditXp(tollCredit, 3));
  });

  it('在线段不看离开时的数', () => {
    const res = verifyLastPart(9, DEPARTURE);
    expect(res.isOfflineGap).toBe(false);
    expect(res.adjustDelta).toBe(0);
    expect(res.verifiedXpDelta).toBe(0);
  });
});
