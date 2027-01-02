import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { PROTOCOL_VERSION, type OpsAlertItem } from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createCloudbaseAlertNotifier } from '../../../adapters/cloudbase/alert-notifier';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import {
  createMemoryJobQueueRepository,
  createMemoryOpsSwitchRepository,
} from '../../../adapters/memory/ops-repository';
import { createMemoryDatabase } from '../../../adapters/memory/store';
import { collectDailyHumanCostMetrics } from '../../../app-ops-collectors';
import { createMemoryServer } from '../../../memory';
import { DAY_MS } from '../../shared';
import { createCityForPlayer, mustPresent } from '../../../testing/account-city-test-helpers';
import { OPS_ALERTS_STATE_KEY } from './ops-alerts';
import { computeDailyCostSnapshot, FREE_ENV_CONFIG_KEY } from './ops-cost-monitor';
import { createOpsService, type TickHandlers } from './ops-service';

function makeSilentHandlers(overrides: Partial<TickHandlers> = {}): TickHandlers {
  return {
    ensureInitialCountry: () => Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
    runCityMoveIn: () => Promise.resolve(),
    runPrepareCountry: () => Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
    runOpenRegionBatch: () =>
      Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
    ...overrides,
  };
}

describe('运营成本估算、预算保护、免费环境与告警监控', () => {
  it('严格按设计 §5.2 整数分公式估算费用（全 0 返回 0、1000 DAU 对标 ~491 分/天、无审计时按在线 20 分钟推算）', () => {
    const zero = computeDailyCostSnapshot({
      beijingDate: '2027-01-10',
      metrics: { humanDau: 0, humanActiveCities: 0, humanSyncCount: 0, activeRegions: 0 },
      syncIntervalSec: 120,
      settlementCycleSec: 1_440,
      evaluatedAt: 1_000,
    });
    expect(zero.dailyTotalFen).toBe(0);
    expect(zero.syncFen).toBe(0);

    const bench = computeDailyCostSnapshot({
      beijingDate: '2027-01-10',
      metrics: {
        humanDau: 1_000,
        humanActiveCities: 1_000,
        humanSyncCount: 10_000,
        activeRegions: 200,
      },
      syncIntervalSec: 120,
      settlementCycleSec: 1_440,
      evaluatedAt: 1_000,
    });
    expect(bench).toMatchObject({
      regionSettlements: 12_000,
      syncFen: 114,
      settlementFen: 167,
      dauFen: 170,
      cdnFen: 30,
      storageFen: 10,
      dailyTotalFen: 491,
    });

    const fallbackSync = computeDailyCostSnapshot({
      beijingDate: '2027-01-10',
      metrics: { humanDau: 50, humanActiveCities: 50, humanSyncCount: 0, activeRegions: 5 },
      syncIntervalSec: 120,
      settlementCycleSec: 1_440,
      evaluatedAt: 1_000,
    });
    expect(fallbackSync.humanSyncCount).toBe(500);
  });

  it('真实指标收集严格排除 kind === bot 的玩家、城市与同步审计记录', async () => {
    // 北京时间 2027-01-11 04:05 = UTC 2027-01-10 20:05，昨日为 2027-01-10
    const nowMs = Date.UTC(2027, 0, 10, 20, 5, 0);
    const yesterdayNoonMs = Date.UTC(2027, 0, 10, 4, 0, 0);
    const server = createMemoryServer({ now: () => nowMs });

    const human = await createCityForPlayer(server, 'human-cost-1', '真人城');
    const bot = await createCityForPlayer(server, 'bot-cost-1', '机器人城');

    const humanPlayer = mustPresent(server.database.players.get(human.playerId), 'humanPlayer');
    humanPlayer.last_online_at = yesterdayNoonMs;

    const botPlayer = mustPresent(server.database.players.get(bot.playerId), 'botPlayer');
    botPlayer.kind = 'bot';
    botPlayer.last_online_at = yesterdayNoonMs;

    server.database.syncAudits.set(`${human.cityId}_1`, {
      id: `${human.cityId}_1`,
      city_id: human.cityId,
      game_date: 1,
      checks: 120,
      clips: 0,
      clipped_money: 0,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: [],
      updated_at: yesterdayNoonMs,
    });
    server.database.syncAudits.set(`${bot.cityId}_1`, {
      id: `${bot.cityId}_1`,
      city_id: bot.cityId,
      game_date: 1,
      checks: 99_999,
      clips: 0,
      clipped_money: 0,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: [],
      updated_at: yesterdayNoonMs,
    });

    const result = await server.app.ops.runManualCostCheck({
      beijingDate: '2027-01-10',
      force: true,
    });
    expect(result.snapshot).toMatchObject({
      beijingDate: '2027-01-10',
      humanDau: 1,
      humanActiveCities: 1,
      humanSyncCount: 120,
      activeRegions: 1,
    });
  });

  it('跨月预算结转：默认 100 元、取 max(100 元, 上月收入)、缺收入沿用上月并发 ad_revenue_missing，手动录入后自动清除', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    // 2027-01-20 04:05 北京时间
    let nowMs = Date.UTC(2027, 0, 19, 20, 5, 0);
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      loadDailyHumanCostMetrics: () =>
        Promise.resolve({
          humanDau: 100,
          humanActiveCities: 100,
          humanSyncCount: 1_000,
          activeRegions: 10,
        }),
    });

    // 1. 首次运行 -> 默认上限 10,000 分（100 元）
    const janRun = await ops.runDailyCostMonitor();
    expect(janRun.budget.currentMonth).toBe('2027-01');
    expect(janRun.budget.currentCapFen).toBe(10_000);

    // 2. 录入 2027-01 收入 35,000 分 -> 跨到 2027-02 自动生效为 35,000 分
    await ops.setBudgetConfig({ month: '2027-01', adRevenueFen: 35_000 });
    nowMs = Date.UTC(2027, 1, 1, 20, 5, 0); // 2027-02-02 04:05 CST
    const febRun = await ops.runDailyCostMonitor();
    expect(febRun.budget.currentMonth).toBe('2027-02');
    expect(febRun.budget.currentCapFen).toBe(35_000);
    expect(febRun.cost.daysEvaluated).toBe(1);

    // 3. 跨到 2027-03 且未录入 2027-02 收入 -> 沿用 35,000 分并发 ad_revenue_missing:2027-02
    nowMs = Date.UTC(2027, 2, 1, 20, 5, 0); // 2027-03-02 04:05 CST
    const marRun = await ops.runDailyCostMonitor();
    expect(marRun.budget.currentMonth).toBe('2027-03');
    expect(marRun.budget.currentCapFen).toBe(35_000);
    expect(marRun.triggeredAlerts.some((a) => a.id === 'ad_revenue_missing:2027-02')).toBe(true);

    // 4. 手动补录 2027-02 收入 8,000 分（低于 100 元下限）-> 上限保底 10,000 分并自动清除缺失告警
    const updated = await ops.setBudgetConfig({ month: '2027-02', adRevenueFen: 8_000 });
    expect(updated.budget.currentCapFen).toBe(10_000);
    const status = await ops.getAdminStatus();
    expect(status.activeAlerts.some((a) => a.id === 'ad_revenue_missing:2027-02')).toBe(false);

    warnSpy.mockRestore();
  });

  it('80% 预警不关停新；100% 累计自动开启 new_player_paused 拦首城新玩家但不影响老玩家；同日幂等不覆盖手动解锁', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // 2027-01-03 04:05 北京时间
    let nowMs = Date.UTC(2027, 0, 2, 20, 5, 0);
    const server = createMemoryServer({ now: () => nowMs });

    // 先建一个已有玩家（city_count = 1）并结束旧城，使其后续可以重开新城
    const veteran = await createCityForPlayer(server, 'veteran-cost-p1', '老兵城');
    await server.app.city.beginCityEnd(veteran.cityId, 'player_ended');
    await server.app.city.runCityEnd(veteran.cityId, 'player_ended');

    // 用可控指标直接测 80% 与 100% 阈值（复用同一内存 switchRepository 验证 new_player_paused 联动）
    const switchRepo = createMemoryOpsSwitchRepository(server.database);
    let currentMetrics = {
      humanDau: 2_000, // dauFen=340, cdnFen=60 -> 400 分/天 * 31 = 12,400 >= 8,000 (80%)
      humanActiveCities: 0,
      humanSyncCount: 0,
      activeRegions: 0,
    };
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      loadDailyHumanCostMetrics: () => Promise.resolve(currentMetrics),
    });

    // 1. 预测费用达 80% 但累计未满 100% -> 触发 cost_near_limit，不开启 new_player_paused
    const day1 = await ops.runDailyCostMonitor();
    expect(day1.cost.projectedMonthlyFen).toBeGreaterThanOrEqual(8_000);
    expect(day1.cost.monthToDateFen).toBeLessThan(10_000);
    expect(day1.triggeredAlerts.some((a) => a.id === 'cost_near_limit:2027-01')).toBe(true);
    expect(await ops.isNewPlayerPaused()).toBe(false);

    // 2. 次日高费用使本月累计 >= 10,000 分 -> 自动开启 new_player_paused = true 并升级为 cost_limit_exceeded
    nowMs = Date.UTC(2027, 0, 3, 20, 5, 0); // 2027-01-04 04:05 CST
    currentMetrics = {
      humanDau: 50_000, // dauFen=8500, cdnFen=1500 -> >= 10,000 分
      humanActiveCities: 0,
      humanSyncCount: 0,
      activeRegions: 0,
    };
    const day2 = await ops.runDailyCostMonitor();
    expect(day2.cost.monthToDateFen).toBeGreaterThanOrEqual(10_000);
    expect(day2.triggeredAlerts.some((a) => a.id === 'cost_limit_exceeded:2027-01')).toBe(true);
    expect(await ops.isNewPlayerPaused()).toBe(true);
    server.app.ops.invalidateSwitchCache();

    // 验证首城新玩家被 NEW_PLAYER_PAUSED 拦截，而老玩家（city_count=1）仍可正常 previewSlot 重开新城
    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'brand-new-player');
    await server.call(
      { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version: 1 },
      'brand-new-player',
    );
    expect(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'brand-new-player',
      ),
    ).toMatchObject({ ok: false, code: 'NEW_PLAYER_PAUSED' });
    expect(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'veteran-cost-p1',
      ),
    ).toMatchObject({ ok: true });

    // 3. 维护者当日手动解锁 new_player_paused = false；同日重跑 runDailyCostMonitor 必须幂等跳过，不覆盖解锁
    await ops.setOpsSwitch('new_player_paused', false);
    const repeatSameDay = await ops.runDailyCostMonitor();
    expect(repeatSameDay.evaluated).toBe(false);
    expect(await ops.isNewPlayerPaused()).toBe(false);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('免费环境到期提醒（7/3/1/0 天与过期升级 critical）及切换 paid 自动清除', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notified: OpsAlertItem[] = [];
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    // 到期日：2027-01-10 00:00 CST
    const expiresAt = Date.UTC(2027, 0, 9, 16, 0, 0);
    let nowMs = expiresAt - 7 * DAY_MS;

    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      alertNotifier: {
        notify: (alert) => {
          notified.push(alert);
          return Promise.resolve();
        },
      },
    });

    // 1. 剩 7 天：触发 warn 通知
    await ops.setFreeEnvConfig({ plan: 'free', expiresAt, remindDaysBefore: 7 });
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ kind: 'free_env_expiring', severity: 'warn' });

    // 同日重复检查：去重不重复通知
    await ops.runDailyCostMonitor();
    expect(notified).toHaveLength(1);

    // 2. 剩 5 天（非里程碑）：更新告警不刷屏通知
    nowMs = expiresAt - 5 * DAY_MS;
    await ops.runDailyCostMonitor();
    expect(notified).toHaveLength(1);

    // 3. 剩 3 天（里程碑）：触发通知
    nowMs = expiresAt - 3 * DAY_MS;
    await ops.runDailyCostMonitor();
    expect(notified).toHaveLength(2);

    // 4. 剩 1 天（里程碑）：触发通知
    nowMs = expiresAt - 1 * DAY_MS;
    await ops.runDailyCostMonitor();
    expect(notified).toHaveLength(3);

    // 5. 当天到期（0 天）：升级 critical 并通知
    nowMs = expiresAt;
    await ops.runDailyCostMonitor();
    expect(notified).toHaveLength(4);
    expect(notified[3]?.severity).toBe('critical');

    // 6. 切为 paid：立即清除全部 free_env_expiring 告警
    await ops.setFreeEnvConfig({ plan: 'paid' });
    const status = await ops.getAdminStatus();
    expect(status.activeAlerts.filter((a) => a.kind === 'free_env_expiring')).toHaveLength(0);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('地区结算延迟告警：10 分钟节流、settlement_enabled=false 跳过、追平后自动清除', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    let nowMs = Date.UTC(2027, 0, 10, 4, 0, 0);
    let overdueList = [{ regionId: 'c_1_1', nextSettleAt: nowMs - 4_000_000 }];
    const loaderSpy = vi.fn(() => Promise.resolve(overdueList));

    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      loadOverdueRegionsForAlert: loaderSpy,
    });

    // 1. 首次 tick 触发结算延迟检查 -> 写入 settlement_delay 告警
    await ops.runTick({ budgetMs: 2_000 }, makeSilentHandlers());
    expect(loaderSpy).toHaveBeenCalledTimes(1);
    expect(
      (await ops.getAdminStatus()).activeAlerts.some((a) => a.kind === 'settlement_delay'),
    ).toBe(true);

    // 2. 5 分钟后再 tick -> 命中 10 分钟节流，零额外查询
    nowMs += 300_000;
    await ops.runTick({ budgetMs: 2_000 }, makeSilentHandlers());
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    // 3. 11 分钟后但 settlement_enabled=false -> 跳过检查不误报
    nowMs += 360_000;
    await ops.setOpsSwitch('settlement_enabled', false);
    await ops.runTick({ budgetMs: 2_000 }, makeSilentHandlers());
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    // 4. 重新开启且地区已追平 -> 自动清除 settlement_delay 告警
    await ops.setOpsSwitch('settlement_enabled', true);
    overdueList = [];
    await ops.runTick({ budgetMs: 2_000 }, makeSilentHandlers());
    expect(loaderSpy).toHaveBeenCalledTimes(2);
    expect(
      (await ops.getAdminStatus()).activeAlerts.some((a) => a.kind === 'settlement_delay'),
    ).toBe(false);

    warnSpy.mockRestore();
  });

  it('后台任务重试 >= 3 发 warn、5 次 failed 升级 critical；ops.retryJob 重置并清告警；04:00 每日维护防重且执行 cost_monitor', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notified: OpsAlertItem[] = [];
    const db = createMemoryDatabase();
    const jobRepo = createMemoryJobQueueRepository(db);
    const switchRepo = createMemoryOpsSwitchRepository(db);
    let nowMs = Date.UTC(2027, 0, 10, 20, 5, 0); // 2027-01-11 04:05 CST

    const ops = createOpsService({
      now: () => nowMs,
      jobRepository: jobRepo,
      switchRepository: switchRepo,
      generateId: createMemoryIdGenerator('ops-job-alert'),
      alertNotifier: {
        notify: (alert) => {
          notified.push(alert);
          return Promise.resolve();
        },
      },
    });

    await ops.enqueueJob('city_move_in', 'fail_target', {});
    const failHandlers = makeSilentHandlers({
      runCityMoveIn: () => Promise.reject(new Error('db_down')),
    });

    // 连续失败 5 次：第 3 次触发 warn，第 4 次去重不重复通知，第 5 次升级 critical
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await ops.runTick({ budgetMs: 5_000 }, failHandlers);
      nowMs += 2_000_000;
    }
    expect(db.jobs.get('city_move_in_fail_target')?.state).toBe('failed');
    expect(notified.map((a) => `${a.id}:${a.severity}`)).toEqual([
      'job_failure:city_move_in_fail_target:warn',
      'job_failure:city_move_in_fail_target:critical',
    ]);

    // ops.retryJob 重置任务并清除 job_failure 告警
    await ops.retryFailedJob('city_move_in_fail_target');
    expect(db.jobs.get('city_move_in_fail_target')).toMatchObject({ state: 'pending', retries: 0 });
    expect((await ops.getAdminStatus()).activeAlerts).toHaveLength(0);

    // 每日 04:00 重复触发建任务防重，且完整维护会执行 cost_monitor 阶段
    const maintNowMs = Date.UTC(2027, 0, 11, 20, 5, 0); // 2027-01-12 04:05 CST
    const server = createMemoryServer({ now: () => maintNowMs });
    await server.runTick({ budgetMs: 5_000 });
    await server.runTick({ budgetMs: 5_000 });
    const maintJobs = Array.from(server.database.jobs.values()).filter(
      (j) => j.kind === 'daily_maintenance',
    );
    expect(maintJobs).toHaveLength(1);
    expect(maintJobs[0]?.id).toBe('daily_maint_20270112');
    expect(maintJobs[0]?.state).toBe('done');
    const postMaintStatus = await server.app.ops.getAdminStatus();
    expect(postMaintStatus.cost.lastEvaluatedDate).toBe('2027-01-11');

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('Webhook 推送超时或异常安全降级（<=500ms）且日志不泄露 URL 令牌或查询串，绝不阻塞 tick', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const receivedBodies: string[] = [];
    let mode: 'ok' | 'hang' | 'error' = 'ok';
    const openResponses: ServerResponse[] = [];

    const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        receivedBodies.push(body);
        if (mode === 'hang') {
          openResponses.push(res);
          return;
        }
        res.statusCode = mode === 'error' ? 500 : 200;
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const secretToken = 'secret-webhook-token-xyz987';
    const webhookUrl = `http://127.0.0.1:${String(port)}/hook/send?key=${secretToken}`;

    const sampleAlert: OpsAlertItem = {
      id: 'cost_near_limit:2027-01',
      kind: 'cost_near_limit',
      severity: 'warn',
      message: '费用接近上限',
      firstSeenAt: 1_000,
      lastSeenAt: 1_000,
      count: 1,
      acknowledgedAt: null,
    };

    try {
      const notifier = createCloudbaseAlertNotifier({
        getWebhookUrl: () => webhookUrl,
        timeoutMs: 120,
      });

      // 1. 正常 200 推送
      await notifier.notify(sampleAlert);
      expect(receivedBodies).toHaveLength(1);
      expect(JSON.parse(receivedBodies[0] ?? '{}')).toMatchObject({
        msgtype: 'text',
        alert: { id: 'cost_near_limit:2027-01' },
      });

      // 2. HTTP 500 降级不抛错且日志不含查询串令牌
      mode = 'error';
      await expect(notifier.notify(sampleAlert)).resolves.toBeUndefined();

      // 3. 超时（<= 120ms）安全中断不挂起
      mode = 'hang';
      const start = Date.now();
      await expect(notifier.notify(sampleAlert)).resolves.toBeUndefined();
      expect(Date.now() - start).toBeLessThan(1_000);

      for (const call of warnSpy.mock.calls) {
        const line = String(call[0]);
        expect(line).not.toContain(secretToken);
        expect(line).not.toContain('/hook/send');
      }
    } finally {
      for (const res of openResponses) res.destroy();
      await new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve();
        });
      });
      warnSpy.mockRestore();
    }
  });

  it('告警状态按操作合并为单次 CAS 写入且 setFreeEnv 不回读刚写入的配置；成本采集仅批量查一次城市', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const casSpy = vi.spyOn(switchRepo, 'compareAndSetSwitch');
    const getSpy = vi.spyOn(switchRepo, 'getSwitch');
    const nowMs = Date.UTC(2027, 0, 10, 4, 0, 0);
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      loadOverdueRegionsForAlert: () =>
        Promise.resolve([{ regionId: 'c_1_1', nextSettleAt: nowMs - 4_000_000 }]),
    });

    // 1. setFreeEnvConfig：零回读 free_env_config 且仅 1 次 ops_alerts_state CAS
    casSpy.mockClear();
    getSpy.mockClear();
    await ops.setFreeEnvConfig({
      plan: 'free',
      expiresAt: nowMs + 3 * DAY_MS,
      remindDaysBefore: 7,
    });
    expect(getSpy.mock.calls.filter(([k]) => k === FREE_ENV_CONFIG_KEY)).toHaveLength(0);
    expect(casSpy.mock.calls.filter(([k]) => k === OPS_ALERTS_STATE_KEY)).toHaveLength(1);

    // 2. 结算延迟检查：记录元数据 + 清旧前缀 + 写新告警合并为 1 次 CAS
    casSpy.mockClear();
    await ops.runTick({ budgetMs: 2_000 }, makeSilentHandlers());
    expect(casSpy.mock.calls.filter(([k]) => k === OPS_ALERTS_STATE_KEY)).toHaveLength(1);

    // 3. collectDailyHumanCostMetrics：同时存在活跃真人城与未知审计城市时，仅调用 1 次 findCitiesByIds
    const server = createMemoryServer({ now: () => nowMs });
    const human = await createCityForPlayer(server, 'human-batch-1', '批量城');
    const bot = await createCityForPlayer(server, 'bot-batch-1', '机器批量城');
    mustPresent(server.database.players.get(human.playerId), 'human').last_online_at = nowMs;
    const botPlayer = mustPresent(server.database.players.get(bot.playerId), 'bot');
    botPlayer.kind = 'bot';
    botPlayer.last_online_at = nowMs;
    server.database.syncAudits.set(`${bot.cityId}_1`, {
      id: `${bot.cityId}_1`,
      city_id: bot.cityId,
      game_date: 1,
      checks: 42,
      clips: 0,
      clipped_money: 0,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: [],
      updated_at: nowMs,
    });
    const findCitiesSpy = vi.spyOn(server.app.city, 'findCitiesByIds');
    const metrics = await collectDailyHumanCostMetrics(
      { identity: server.app.identity, city: server.app.city },
      { dayStartMs: nowMs - 1_000, dayEndMs: nowMs + 1_000 },
    );
    expect(findCitiesSpy).toHaveBeenCalledTimes(1);
    expect(metrics).toMatchObject({ humanDau: 1, humanActiveCities: 1, activeRegions: 1 });

    warnSpy.mockRestore();
  });
});
