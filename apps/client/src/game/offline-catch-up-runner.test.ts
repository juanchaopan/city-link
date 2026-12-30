import type { CitySyncResult, OfflineClaimSummary, PendingCredit } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, computeCreditXp, computeOfflinePopulationXp } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import type { SyncCityInput } from '../net/game-client';
import { applyCreditsXpOnly } from './ad-effects';
import { createCitySimSession } from './city-sim-bridge';
import { createEconomyController } from './economy-controller';
import { createForestTerrain, makeHouse } from './honest-player-test-kit';
import {
  computeAwaySeconds,
  createOfflineCatchUpRunner,
  exceedsOfflineCatchUpThreshold,
} from './offline-catch-up-runner';
import { createSyncController } from './sync-controller';

const BASE_MS = 1_700_000_000_000;

function createMemoryKv() {
  const map = new Map<string, string>();
  return {
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
    remove: (k: string) => {
      map.delete(k);
    },
  };
}

function makeOfflineClaim(overrides: Partial<OfflineClaimSummary> = {}): OfflineClaimSummary {
  return {
    id: 'p1_1_1700000000000',
    fromTime: BASE_MS,
    toTime: BASE_MS + 3_600_000,
    capHours: 480,
    extraHours: 0,
    taxByClass: { residential: 12_000, commercial: 3_000, industrial: 0, agricultural: 0 },
    maintenance: 4_000,
    tollsShown: 1_500,
    doubled: false,
    extended: false,
    ...overrides,
  };
}

function makeSyncRes(overrides: Partial<CitySyncResult> = {}): CitySyncResult {
  return {
    serverTime: BASE_MS + 3_600_000,
    syncSeq: 1,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: { creditSeq: 1, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 },
    newCredits: [],
    adResults: [],
    freeGrantRemaining: {},
    gameDate: 2,
    immediateOpResults: [],
    syncIntervalSec: 120,
    ...overrides,
  };
}

describe('离线补算运行器与离线段结算', () => {
  it('离开 9 分钟不进补算，离开 11 分钟超过门槛进入分片补算', () => {
    expect(
      exceedsOfflineCatchUpThreshold(computeAwaySeconds(0, BASE_MS + 9 * 60_000, BASE_MS)),
    ).toBe(false);
    expect(
      exceedsOfflineCatchUpThreshold(computeAwaySeconds(0, BASE_MS + 10 * 60_000, BASE_MS)),
    ).toBe(false);
    expect(
      exceedsOfflineCatchUpThreshold(computeAwaySeconds(0, BASE_MS + 11 * 60_000, BASE_MS)),
    ).toBe(true);

    const session = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    let serverNowMs = BASE_MS + 9 * 60_000;
    const runner = createOfflineCatchUpRunner({
      session,
      clockOriginMs: BASE_MS,
      getServerNowMs: () => serverNowMs,
    });

    expect(runner.start(session.exportSave())).toBe(false);
    expect(runner.isRunning()).toBe(false);

    serverNowMs = BASE_MS + 11 * 60_000;
    expect(runner.start(session.exportSave())).toBe(true);
    expect(runner.isRunning()).toBe(true);
    expect(runner.getState().active).toBe(true);

    let outcome = null;
    for (let i = 0; i < 200 && !outcome; i += 1) {
      outcome = runner.stepFrame();
    }
    expect(outcome?.status).toBe('completed');
    expect(outcome?.elapsedGameHours).toBe(11);
    expect(runner.isRunning()).toBe(false);
    expect(runner.getState().progress).toBe(100);
    expect(session.getState().simTime).toBe(11 * 60);
  });

  it('补算途中切后台暂停、回来接着补，补完又超门槛时续补且进度条不回退', () => {
    const session = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    let serverNowMs = BASE_MS + 120 * 60_000;
    let fakePerf = 0;
    const runner = createOfflineCatchUpRunner({
      session,
      clockOriginMs: BASE_MS,
      getServerNowMs: () => serverNowMs,
      frameBudgetMs: 1,
      perfNow: () => {
        fakePerf += 2;
        return fakePerf;
      },
    });

    expect(runner.start(session.exportSave())).toBe(true);
    runner.pause();
    expect(runner.stepFrame()).toBeNull();
    runner.resume();

    let lastProgress = 0;
    let advancedOnce = false;
    let jumpedDuringRun = false;
    let outcome = null;

    for (let i = 0; i < 2_000 && !outcome; i += 1) {
      if (!jumpedDuringRun && runner.getState().progress > 20) {
        jumpedDuringRun = true;
        serverNowMs += 30 * 60_000;
      }
      outcome = runner.stepFrame();
      const curProgress = runner.getState().progress;
      expect(curProgress).toBeGreaterThanOrEqual(lastProgress);
      lastProgress = curProgress;
      if (curProgress > 0 && curProgress < 100) advancedOnce = true;
    }

    expect(advancedOnce).toBe(true);
    expect(jumpedDuringRun).toBe(true);
    expect(outcome?.status).toBe('completed');
    expect(outcome?.elapsedGameHours).toBe(150);
    expect(session.getState().simTime).toBe(150 * 60);
  });

  it('补算抛异常时回滚到离开时存档、跳过补算并写不含敏感信息的错误日志', () => {
    const session = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    const house = makeHouse(10, [10, 10]);
    session.getState().buildings.set(house.id, house);
    const departureSave = session.exportSave();
    const errors: { event: string; message: string }[] = [];

    const origCreate = session.createOfflineCatchUp.bind(session);
    vi.spyOn(session, 'createOfflineCatchUp').mockImplementation((target) => {
      const catchUp = origCreate(target);
      vi.spyOn(catchUp, 'run').mockImplementation(() => {
        // 先污染内存状态，验证异常时能彻底回滚回离开时存档
        session.getState().buildings.clear();
        throw new Error('模拟补算故障');
      });
      return catchUp;
    });

    const runner = createOfflineCatchUpRunner({
      session,
      clockOriginMs: BASE_MS,
      getServerNowMs: () => BASE_MS + 30 * 60_000,
      onError: (entry) => {
        errors.push(entry);
      },
    });

    expect(runner.start(departureSave)).toBe(true);
    const outcome = runner.stepFrame();
    expect(outcome?.status).toBe('fallback');
    expect(session.getState().buildings.has(10)).toBe(true);
    expect(session.getState().simTime).toBe(30 * 60);
    expect(errors).toEqual([{ event: 'offline_catch_up_failed', message: '模拟补算故障' }]);
  });

  it('离线人口经验按离开时数值计算，且没网玩的那段受 480 小时上限约束不重复加', () => {
    const session = createCitySimSession({
      terrain: createForestTerrain(),
      clockOriginMs: BASE_MS,
      level: 3,
      money: 500_000,
    });
    const expectedPopXp = computeOfflinePopulationXp(
      { population: 100, satisfactionTier: 'neutral', money: 500_000 },
      600,
      BALANCE_CONFIG_V1,
    );
    expect(expectedPopXp).toBe(
      computeOfflinePopulationXp(
        { population: 100, satisfactionTier: 'neutral', money: 500_000 },
        480,
        BALANCE_CONFIG_V1,
      ),
    );

    // 挂起破产判定与零剩余人口经验额度时：不判破产，整点不额外加人口经验
    session.setBankruptcyCheckSuspended(true);
    session.setMoney(-9_999_999);
    const stepSuspended = session.stepFrame(BASE_MS + 60_000);
    expect(stepSuspended.bankruptcyEvent).toBe('none');
    expect(session.getState().bankruptSince).toBeNull();

    session.setBankruptcyCheckSuspended(false);
    const ev = session.evaluateBankruptcyNow(BASE_MS + 60_000);
    expect(ev).toBe('entered');
    expect(session.getState().bankruptSince).toBe(BASE_MS + 60_000);
  });

  it('同步离线段扣维护费、冻结顶部显示资金、所有入账换经验并防重', async () => {
    const kv = createMemoryKv();
    const sent: SyncCityInput[] = [];
    const offlineCredit: PendingCredit = {
      id: 'off:p1_1',
      seq: 2,
      source: 'offline',
      sourceId: 'p1_1_1700000000000',
      amount: 15_000,
      gameDate: 2,
      createdAt: BASE_MS + 3_600_000,
    };
    const tollCredit: PendingCredit = {
      id: 'toll:p1_1',
      seq: 3,
      source: 'toll',
      sourceId: '2',
      amount: 1_500,
      gameDate: 2,
      createdAt: BASE_MS + 3_600_000,
    };
    const claim = makeOfflineClaim();
    const appliedFromSync: PendingCredit[] = [];

    const sync = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 100_000,
      creditsApplied: 1,
      kvStorage: kv,
      now: () => BASE_MS + 3_600_000,
      client: {
        syncCity: (input) => {
          sent.push(input);
          return Promise.resolve(
            makeSyncRes({
              syncSeq: sent.length,
              adjustDelta: -5_000 + 2_000, // 撤掉本地临时税 5000 与维护费 2000
              newCredits: [offlineCredit, tollCredit],
              offlineClaim: claim,
              xpTotal: 500,
            }),
          );
        },
        listCredits: () =>
          Promise.resolve({ serverTime: BASE_MS + 3_600_000, credits: [], latestSeq: 3 }),
      },
      onSyncResult: (_res, _batch, newlyApplied) => {
        appliedFromSync.push(...newlyApplied);
      },
    });

    // 暂停同步期间不发请求
    sync.setSyncPaused(true);
    sync.recordLocalTaxAccrual({
      moneyDelta: 5_000,
      taxByClass: { residential: 5_000, commercial: 0, industrial: 0, agricultural: 0 },
    });
    sync.recordLocalMaintenanceAccrual({ moneyDelta: -2_000, expenseReported: 2_000 });
    await sync.syncNow();
    expect(sent).toHaveLength(0);

    // 恢复后立即同步，带 maintenanceReported
    sync.setSyncPaused(false);
    await sync.syncNow(undefined, { gatherForOfflineGap: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.maintenanceReported).toBe(2_000);
    expect(sent[0]?.expenseReported).toBe(2_000);

    // 卡片开着时显示资金停在收到离线响应前的数（103_000），内部资金已结算：103_000 - 3_000 + 16_500 - 4_000 = 112_500
    const snap = sync.getStatus();
    expect(snap.displayMoney).toBe(103_000);
    expect(snap.money).toBe(112_500);
    expect(sync.getFrozenDisplayMoney()).toBe(103_000);

    // 经济控制器也尊重显示冻结
    const session = createCitySimSession({
      terrain: createForestTerrain(),
      level: 2,
      money: snap.money,
      xpTotal: 500,
    });
    const economy = createEconomyController({
      session,
      syncController: sync,
      getFrozenDisplayMoney: () => sync.getFrozenDisplayMoney(),
      now: () => BASE_MS + 3_600_000,
    });
    expect(economy.getHudSnapshot(BASE_MS + 3_600_000).displayMoney).toBe(103_000);

    // 所有新入账按 computeCreditXp 换算经验并防重
    const xpSeqs = new Set<number>();
    const expectedXp =
      computeCreditXp(offlineCredit, 2, BALANCE_CONFIG_V1) +
      computeCreditXp(tollCredit, 2, BALANCE_CONFIG_V1);
    const added1 = applyCreditsXpOnly({
      credits: appliedFromSync,
      cityId: 'p1_1',
      session,
      syncController: sync,
      appliedXpSeqs: xpSeqs,
      nowMs: BASE_MS + 3_600_000,
    });
    const added2 = applyCreditsXpOnly({
      credits: appliedFromSync,
      cityId: 'p1_1',
      session,
      syncController: sync,
      appliedXpSeqs: xpSeqs,
      nowMs: BASE_MS + 3_600_000,
    });
    expect(added1).toBe(expectedXp);
    expect(added2).toBe(0);
    expect(session.getState().xpTotal).toBe(500 + expectedXp);

    // 收下解冻后，显示资金放开并平滑收敛到最新内部资金
    sync.unfreezeDisplayMoney({ smooth: false });
    expect(sync.getStatus().displayMoney).toBe(112_500);
    expect(economy.getHudSnapshot(BASE_MS + 3_600_000).displayMoney).toBe(103_000);
    expect(economy.getHudSnapshot(BASE_MS + 3_603_000).displayMoney).toBe(112_500);
  });
});
