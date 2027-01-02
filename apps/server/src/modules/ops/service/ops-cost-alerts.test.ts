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
import { runDailyMaintenanceJob } from '../../../app-maintenance';
import { collectDailyHumanCostMetrics } from '../../../app-ops-collectors';
import { createMemoryServer } from '../../../memory';
import { DAY_MS } from '../../shared';
import { createCityForPlayer, mustPresent } from '../../../testing/account-city-test-helpers';
import { OPS_ALERTS_STATE_KEY } from './ops-alerts';
import { computeDailyCostSnapshot, FREE_ENV_CONFIG_KEY } from './ops-cost-monitor';
import { parseDailyMaintenanceCursor } from './ops-job-runners';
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

  it('首月从未调用 ops.setBudget 时，进入次月仍正确结转月份、清空月累计、发 ad_revenue_missing 并恢复次月阈值监控', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    let nowMs = Date.UTC(2027, 0, 19, 20, 5, 0); // 2027-01-20 04:05 CST
    let currentMetrics = {
      humanDau: 50_000, // 首月触发超限告警
      humanActiveCities: 100,
      humanSyncCount: 1_000,
      activeRegions: 10,
    };
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      loadDailyHumanCostMetrics: () => Promise.resolve(currentMetrics),
    });

    // 1. 首月运行（从未调用 setBudget）：持久化 cost_budget_config 并触发 2027-01 超限告警
    const janRun = await ops.runDailyCostMonitor();
    expect(janRun.budget.currentMonth).toBe('2027-01');
    expect(janRun.cost.monthToDateFen).toBeGreaterThanOrEqual(10_000);
    expect(
      (await ops.getAdminStatus()).activeAlerts.some((a) => a.id === 'cost_limit_exceeded:2027-01'),
    ).toBe(true);

    // 维护者在首月解锁停新
    await ops.setOpsSwitch('new_player_paused', false);

    // 2. 进入次月（2027-02-02 04:05 CST）：必须结转到 2027-02、发 ad_revenue_missing:2027-01、清首月超限告警并准确累加次月费用
    nowMs = Date.UTC(2027, 1, 1, 20, 5, 0);
    currentMetrics = {
      humanDau: 1_000,
      humanActiveCities: 1_000,
      humanSyncCount: 10_000,
      activeRegions: 200,
    };
    const febDay1 = await ops.runDailyCostMonitor();
    expect(febDay1.budget.currentMonth).toBe('2027-02');
    expect(febDay1.cost.month).toBe('2027-02');
    expect(febDay1.cost.daysEvaluated).toBe(1);
    expect(febDay1.cost.monthToDateFen).toBe(491);
    expect(febDay1.triggeredAlerts.some((a) => a.id === 'ad_revenue_missing:2027-01')).toBe(true);
    const febStatus = await ops.getAdminStatus();
    expect(febStatus.activeAlerts.some((a) => a.id === 'cost_limit_exceeded:2027-01')).toBe(false);
    expect(febStatus.cost.monthToDateFen).toBe(491);

    // 3. 次月次日高费用超限 -> 自动停新与告警正常工作
    nowMs = Date.UTC(2027, 1, 2, 20, 5, 0);
    currentMetrics = {
      humanDau: 50_000,
      humanActiveCities: 100,
      humanSyncCount: 1_000,
      activeRegions: 10,
    };
    const febDay2 = await ops.runDailyCostMonitor();
    expect(febDay2.cost.monthToDateFen).toBeGreaterThanOrEqual(10_000);
    expect(await ops.isNewPlayerPaused()).toBe(true);
    expect(febDay2.triggeredAlerts.some((a) => a.id === 'cost_limit_exceeded:2027-02')).toBe(true);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('runCostCheck 拒绝当日与未来日期，且回溯过去月份或旧日期不倒退 lastEvaluatedDate、不重新锁回维护者手动解锁的 new_player_paused', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    // 2027-01-15 04:05 CST（今日 2027-01-15，昨日 2027-01-14）
    const nowMs = Date.UTC(2027, 0, 14, 20, 5, 0);
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      loadDailyHumanCostMetrics: () =>
        Promise.resolve({
          humanDau: 50_000,
          humanActiveCities: 0,
          humanSyncCount: 0,
          activeRegions: 0,
        }),
    });

    // 1. 当日（未完结）与未来日期 -> BAD_REQUEST，且不推进 lastEvaluatedDate
    await expect(ops.runManualCostCheck({ beijingDate: '2027-01-15' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(ops.runManualCostCheck({ beijingDate: '2027-01-16' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect((await ops.getAdminStatus()).cost.lastEvaluatedDate).toBeNull();

    // 2. 正常评估 2027-01-14 触发自动停新，随后维护者手动解锁 new_player_paused = false
    const jan14 = await ops.runDailyCostMonitor();
    expect(jan14.cost.lastEvaluatedDate).toBe('2027-01-14');
    expect(await ops.isNewPlayerPaused()).toBe(true);
    await ops.setOpsSwitch('new_player_paused', false);
    expect(await ops.isNewPlayerPaused()).toBe(false);

    // 2b. 再次强制请求当日日期仍被拒绝，且 lastEvaluatedDate 保持 2027-01-14
    await expect(
      ops.runManualCostCheck({ beijingDate: '2027-01-15', force: true }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect((await ops.getAdminStatus()).cost.lastEvaluatedDate).toBe('2027-01-14');

    // 3. 回溯估算上月 2026-12-31（无论是否 force）-> lastEvaluatedDate 保持 2027-01-14 且不重新锁回停新
    const dec31 = await ops.runManualCostCheck({ beijingDate: '2026-12-31', force: true });
    expect(dec31.cost.lastEvaluatedDate).toBe('2027-01-14');
    expect(await ops.isNewPlayerPaused()).toBe(false);

    // 4. 非 force 回溯当月更早日期 2027-01-10 -> lastEvaluatedDate 保持 2027-01-14 且不重新锁回停新
    const jan10 = await ops.runManualCostCheck({ beijingDate: '2027-01-10' });
    expect(jan10.cost.lastEvaluatedDate).toBe('2027-01-14');
    expect(await ops.isNewPlayerPaused()).toBe(false);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('告警恢复路径回归：调高预算自动解除成本告警、任务第 4 次重试成功自动清除 job_failure、已确认告警超 7 天自动清理', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const jobRepo = createMemoryJobQueueRepository(db);
    let nowMs = Date.UTC(2027, 0, 10, 20, 5, 0); // 2027-01-11 04:05 CST
    let currentDau = 2_000; // 400 分/天，预测 12,400 >= 8,000（80% 预警，未超 10,000）
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('ops-recovery'),
      loadDailyHumanCostMetrics: () =>
        Promise.resolve({
          humanDau: currentDau,
          humanActiveCities: 0,
          humanSyncCount: 0,
          activeRegions: 0,
        }),
    });

    // 1a. 触发 cost_near_limit 后调高预算上限 -> 自动解除 cost_near_limit
    await ops.runDailyCostMonitor();
    expect(
      (await ops.getAdminStatus()).activeAlerts.some((a) => a.id === 'cost_near_limit:2027-01'),
    ).toBe(true);
    await ops.setBudgetConfig({ manualCapOverrideFen: 30_000 });
    expect(
      (await ops.getAdminStatus()).activeAlerts.some((a) => a.id === 'cost_near_limit:2027-01'),
    ).toBe(false);

    // 1b. 次日触发 cost_limit_exceeded 后调高预算上限 -> 自动解除 cost_limit_exceeded
    nowMs += DAY_MS;
    currentDau = 120_000; // >= 30,000 分上限
    await ops.runDailyCostMonitor();
    expect(
      (await ops.getAdminStatus()).activeAlerts.some((a) => a.id === 'cost_limit_exceeded:2027-01'),
    ).toBe(true);
    await ops.setBudgetConfig({ manualCapOverrideFen: 2_000_000 });
    expect(
      (await ops.getAdminStatus()).activeAlerts.some(
        (a) => a.id === 'cost_limit_exceeded:2027-01' || a.id === 'cost_near_limit:2027-01',
      ),
    ).toBe(false);

    // 2. job_queue 任务前 3 次失败触发 warn 告警，第 4 次成功自动清除 job_failure:<jobId>
    await ops.enqueueJob('city_move_in', 'recover_on_4th', {});
    let attempts = 0;
    const flakyHandlers = makeSilentHandlers({
      runCityMoveIn: () => {
        attempts += 1;
        if (attempts <= 3) return Promise.reject(new Error('transient'));
        return Promise.resolve();
      },
    });
    for (let i = 0; i < 3; i += 1) {
      await ops.runTick({ budgetMs: 5_000 }, flakyHandlers);
      nowMs += 2_000_000;
    }
    expect(
      (await ops.getAdminStatus()).activeAlerts.some(
        (a) => a.id === 'job_failure:city_move_in_recover_on_4th' && a.severity === 'warn',
      ),
    ).toBe(true);

    await ops.runTick({ budgetMs: 5_000 }, flakyHandlers);
    expect(attempts).toBe(4);
    expect(db.jobs.get('city_move_in_recover_on_4th')?.state).toBe('done');
    expect(
      (await ops.getAdminStatus()).activeAlerts.some(
        (a) => a.id === 'job_failure:city_move_in_recover_on_4th',
      ),
    ).toBe(false);

    // 3. 已确认的不相关告警（job_failure）在 7 天内保留、超过 7 天后在下一次告警状态更新时自动清理出持久化列表
    await ops.enqueueJob('city_move_in', 'stale_ack_job', {});
    const alwaysFailHandlers = makeSilentHandlers({
      runCityMoveIn: () => Promise.reject(new Error('persistent')),
    });
    for (let i = 0; i < 3; i += 1) {
      await ops.runTick({ budgetMs: 5_000 }, alwaysFailHandlers);
      nowMs += 2_000_000;
    }
    const staleAlertId = 'job_failure:city_move_in_stale_ack_job';
    const acked = await ops.acknowledgeAlerts({ alertIds: [staleAlertId] });
    expect(acked.acknowledgedCount).toBe(1);

    // 6 天后仍在保留期内
    nowMs += 6 * DAY_MS;
    expect((await ops.getAdminStatus()).activeAlerts.some((a) => a.id === staleAlertId)).toBe(true);

    // 超过 7 天后触发另一条不相关告警写入，已确认超期告警必须自动从持久化列表清理
    nowMs += DAY_MS + 60_000;
    await ops.setFreeEnvConfig({
      plan: 'free',
      expiresAt: nowMs + 3 * DAY_MS,
      remindDaysBefore: 7,
    });
    const storedAlertsDoc = (await switchRepo.getSwitch(OPS_ALERTS_STATE_KEY))?.value as
      { alerts?: OpsAlertItem[] } | undefined;
    expect(storedAlertsDoc?.alerts?.some((a) => a.id === staleAlertId)).toBe(false);
    expect((await ops.getAdminStatus()).activeAlerts.some((a) => a.id === staleAlertId)).toBe(
      false,
    );

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('cost_monitor 阶段命中 budgetDeadlineMs 时分段暂停并保存游标，后续 tick 续跑产出与一次性采集完全一致的费用估算', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // 2027-01-11 04:05 CST，昨日为 2027-01-10
    const baseNowMs = Date.UTC(2027, 0, 10, 20, 5, 0);
    const yesterdayNoonMs = Date.UTC(2027, 0, 10, 4, 0, 0);
    let clockMs = baseNowMs;
    const server = createMemoryServer({ now: () => clockMs });

    const h1 = await createCityForPlayer(server, 'cost-resume-h1', '真人一城');
    const h2 = await createCityForPlayer(server, 'cost-resume-h2', '真人二城');
    const b1 = await createCityForPlayer(server, 'cost-resume-b1', '机器一城');
    mustPresent(server.database.players.get(h1.playerId), 'h1').last_online_at = yesterdayNoonMs;
    mustPresent(server.database.players.get(h2.playerId), 'h2').last_online_at = yesterdayNoonMs;
    const botPlayer = mustPresent(server.database.players.get(b1.playerId), 'b1');
    botPlayer.kind = 'bot';
    botPlayer.last_online_at = yesterdayNoonMs;

    server.database.syncAudits.set(`${h1.cityId}_1`, {
      id: `${h1.cityId}_1`,
      city_id: h1.cityId,
      game_date: 1,
      checks: 150,
      clips: 0,
      clipped_money: 0,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: [],
      updated_at: yesterdayNoonMs,
    });
    server.database.syncAudits.set(`${b1.cityId}_1`, {
      id: `${b1.cityId}_1`,
      city_id: b1.cityId,
      game_date: 1,
      checks: 88_888,
      clips: 0,
      clipped_money: 0,
      clipped_tax: 0,
      clipped_xp: 0,
      last_reasons: [],
      updated_at: yesterdayNoonMs,
    });

    // 先算一次性采集的基准指标
    const expectedMetrics = await collectDailyHumanCostMetrics(
      { identity: server.app.identity, city: server.app.city },
      {
        dayStartMs: Date.UTC(2027, 0, 9, 16, 0, 0),
        dayEndMs: Date.UTC(2027, 0, 10, 16, 0, 0),
      },
    );

    // 每次阶段扫描推进虚拟时钟 1,000 ms，迫使单次 1,000 ms 预算必然中途暂停并走游标续跑
    const origOnline = server.app.identity.listHumanPlayersOnlineInRange.bind(server.app.identity);
    const origActive = server.app.identity.listHumanPlayersWithActiveCity.bind(server.app.identity);
    const origAudits = server.app.city.listSyncAuditsInTimeRange.bind(server.app.city);
    const spy1 = vi
      .spyOn(server.app.identity, 'listHumanPlayersOnlineInRange')
      .mockImplementation(async (inp) => {
        const res = await origOnline(inp);
        clockMs += 1_000;
        return res;
      });
    const spy2 = vi
      .spyOn(server.app.identity, 'listHumanPlayersWithActiveCity')
      .mockImplementation(async (limit, afterId) => {
        const res = await origActive(limit, afterId);
        clockMs += 1_000;
        return res;
      });
    const spy3 = vi
      .spyOn(server.app.city, 'listSyncAuditsInTimeRange')
      .mockImplementation(async (inp) => {
        const res = await origAudits(inp);
        clockMs += 1_000;
        return res;
      });

    const deps = {
      identity: server.app.identity,
      city: server.app.city,
      world: server.app.world,
      trade: server.app.trade,
      ops: server.app.ops,
      now: () => clockMs,
    };

    let cursor = parseDailyMaintenanceCursor({ phase: 'cost_monitor' });
    let steps = 0;
    let completed = false;
    while (!completed && steps < 10) {
      steps += 1;
      const outcome = await runDailyMaintenanceJob(deps, {
        nowMs: baseNowMs,
        budgetDeadlineMs: clockMs + 1_000,
        cursor,
      });
      completed = outcome.completed;
      if (!completed) {
        expect(outcome.nextCursor?.phase).toBe('cost_monitor');
        expect(outcome.nextCursor?.costMonitor).toBeDefined();
        // 经 JSON 往返和游标解析器验证可持久化到 job_queue
        cursor = parseDailyMaintenanceCursor(JSON.parse(JSON.stringify(outcome.nextCursor)));
        expect(cursor).toEqual(outcome.nextCursor);
      }
    }

    spy1.mockRestore();
    spy2.mockRestore();
    spy3.mockRestore();
    warnSpy.mockRestore();

    expect(completed).toBe(true);
    expect(steps).toBeGreaterThan(1);
    const status = await server.app.ops.getAdminStatus();
    expect(status.cost.latestDaily).toMatchObject({
      beijingDate: '2027-01-10',
      humanDau: expectedMetrics.humanDau,
      humanActiveCities: expectedMetrics.humanActiveCities,
      humanSyncCount: expectedMetrics.humanSyncCount,
      activeRegions: expectedMetrics.activeRegions,
    });
  });

  it('月初首日（02-01 04:05 CST）评估上月尾日（01-31）超限时仅记录快照并平滑结转到新月，不误触发 new_player_paused 或瞬态旧月成本告警', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notified: OpsAlertItem[] = [];
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    // 1. 2027-01-31 04:05 CST（评估 2027-01-30）：单日费用 9,600 分（48,000 DAU -> dauFen=8160, cdnFen=1440）
    let nowMs = Date.UTC(2027, 0, 30, 20, 5, 0);
    let currentDau = 48_000;
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      alertNotifier: {
        notify: (alert) => {
          notified.push(alert);
          return Promise.resolve();
        },
      },
      loadDailyHumanCostMetrics: () =>
        Promise.resolve({
          humanDau: currentDau,
          humanActiveCities: 0,
          humanSyncCount: 1, // 显式非 0 避免按 DAU 推算同步费，精确控制费用
          activeRegions: 0,
        }),
    });

    const jan30Run = await ops.runDailyCostMonitor();
    expect(jan30Run.snapshot?.beijingDate).toBe('2027-01-30');
    expect(jan30Run.cost.month).toBe('2027-01');
    expect(jan30Run.cost.monthToDateFen).toBe(9_601);
    expect(await ops.isNewPlayerPaused()).toBe(false);
    notified.length = 0;

    // 2. 2027-02-01 04:05 CST（默认评估 2027-01-31）：单日费用 >= 500 分（3,000 DAU -> 601 分），累加若留在 1 月会超过 10,000 分
    nowMs = Date.UTC(2027, 0, 31, 20, 5, 0);
    currentDau = 3_000;
    const feb1Run = await ops.runDailyCostMonitor();

    // 2027-01-31 快照已记录
    expect(feb1Run.evaluated).toBe(true);
    expect(feb1Run.snapshot).toMatchObject({
      beijingDate: '2027-01-31',
      humanDau: 3_000,
    });
    expect(feb1Run.snapshot?.dailyTotalFen).toBeGreaterThanOrEqual(500);

    // 预算与监控状态平滑结转到 2027-02 且月累计归零
    expect(feb1Run.budget.currentMonth).toBe('2027-02');
    expect(feb1Run.cost.month).toBe('2027-02');
    expect(feb1Run.cost.monthToDateFen).toBe(0);
    expect(feb1Run.cost.daysEvaluated).toBe(0);
    expect(feb1Run.cost.lastEvaluatedDate).toBe('2027-01-31');

    // new_player_paused 保持 false，未被旧月尾日锁死新月
    expect(await ops.isNewPlayerPaused()).toBe(false);

    // 不返回、不推送任何 2027-01 的 cost_limit_exceeded / cost_near_limit 告警
    const badAlertIds = new Set(['cost_limit_exceeded:2027-01', 'cost_near_limit:2027-01']);
    expect(feb1Run.triggeredAlerts.some((a) => badAlertIds.has(a.id))).toBe(false);
    expect(notified.some((a) => badAlertIds.has(a.id))).toBe(false);

    // 未录入 1 月广告收入时正确发出 ad_revenue_missing:2027-01，且旧月 cost_near_limit:2027-01 已清除
    expect(feb1Run.triggeredAlerts.some((a) => a.id === 'ad_revenue_missing:2027-01')).toBe(true);
    expect(notified.some((a) => a.id === 'ad_revenue_missing:2027-01')).toBe(true);
    const status = await ops.getAdminStatus();
    expect(status.activeAlerts.some((a) => badAlertIds.has(a.id))).toBe(false);
    expect(status.activeAlerts.some((a) => a.id === 'ad_revenue_missing:2027-01')).toBe(true);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
