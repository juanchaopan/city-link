import { describe, expect, it, vi } from 'vitest';
import { createMemoryServer } from '../../apps/server/src/memory';
import {
  buildAdminSigningString as serverBuildAdminSigningString,
  canonicalJsonStringify as serverCanonicalJsonStringify,
  signAdminRequest as serverSignAdminRequest,
} from '../../apps/server/src/modules/shared/hmac';
import { formatOpsOutput, parseOpsCliArgs, runOpsCli } from './cli.mjs';
import { buildAdminSigningString, canonicalJsonStringify, signAdminRequest } from './sign.mjs';
import { resolveOpsEndpointUrl, sendOpsRequest } from './transport.mjs';

const TEST_SECRET = 'ops-cli-test-secret-0123456789abcdef';
const FIXED_NOW_MS = Date.UTC(2027, 0, 1, 1, 0, 0); // 2027-01-01 09:00:00 CST

function createSilentDeps(extra = {}) {
  return {
    stdout: vi.fn(),
    stderr: vi.fn(),
    ...extra,
  };
}

function createMemoryDeps(server, extra = {}) {
  return createSilentDeps({
    memorySecret: TEST_SECRET,
    memoryInvoke: (signed) => server.callAdmin(signed),
    now: () => FIXED_NOW_MS,
    ...extra,
  });
}

describe('tools/ops/sign.mjs 与服务端 hmac.ts 逐字节一致', () => {
  it('canonicalJsonStringify、签名原串与签名结果完全一致', () => {
    const payload = {
      protocolVersion: 17,
      action: 'ops.setSwitch',
      value: {
        z: 1,
        a: ['中文', undefined, { b: true, a: null }],
        ignored: undefined,
      },
      key: 'maintenance',
    };
    const params = {
      actor: 'admin',
      timestamp: FIXED_NOW_MS,
      nonce: 'nonce-12345678',
      action: payload.action,
    };

    expect(canonicalJsonStringify(payload)).toBe(serverCanonicalJsonStringify(payload));
    expect(buildAdminSigningString(payload, params)).toBe(
      serverBuildAdminSigningString(payload, params),
    );
    expect(
      signAdminRequest(payload, {
        secret: TEST_SECRET,
        actor: 'admin',
        timestamp: FIXED_NOW_MS,
        nonce: 'nonce-12345678',
      }),
    ).toEqual(
      serverSignAdminRequest(payload, {
        secret: TEST_SECRET,
        actor: 'admin',
        timestamp: FIXED_NOW_MS,
        nonce: 'nonce-12345678',
      }),
    );
  });

  it('顶层 __proto__ 属性参与规范签名且与服务端逐字节一致，注入 __proto__ 会导致服务端拒绝', async () => {
    const base = JSON.parse('{"protocolVersion":17,"action":"ops.getStatus"}');
    const withNullProto = JSON.parse(
      '{"__proto__":null,"protocolVersion":17,"action":"ops.getStatus"}',
    );
    const withEvilProto = JSON.parse(
      '{"__proto__":{"evil":true},"protocolVersion":17,"action":"ops.getStatus"}',
    );
    const params = {
      actor: 'admin',
      timestamp: FIXED_NOW_MS,
      nonce: 'nonce-proto-0001',
      action: 'ops.getStatus',
    };

    expect(buildAdminSigningString(withNullProto, params)).toBe(
      serverBuildAdminSigningString(withNullProto, params),
    );
    expect(buildAdminSigningString(withEvilProto, params)).toBe(
      serverBuildAdminSigningString(withEvilProto, params),
    );
    expect(buildAdminSigningString(withNullProto, params)).not.toBe(
      buildAdminSigningString(base, params),
    );
    expect(buildAdminSigningString(withEvilProto, params)).not.toBe(
      buildAdminSigningString(base, params),
    );

    const server = createMemoryServer({
      now: () => FIXED_NOW_MS,
      pregenerateInitialRegion: false,
      adminHmacSecret: TEST_SECRET,
    });
    const signed = signAdminRequest(base, {
      secret: TEST_SECRET,
      timestamp: FIXED_NOW_MS,
      nonce: 'nonce-proto-0002',
    });
    const tampered = JSON.parse(JSON.stringify(signed).replace('{', '{"__proto__":{"evil":true},'));
    expect(await server.callAdmin(tampered)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
  });

  it('缺少或空白 secret 时抛错且不泄露密钥', () => {
    expect(() =>
      signAdminRequest({ protocolVersion: 17, action: 'ops.getStatus' }, { secret: '   ' }),
    ).toThrow('ADMIN_HMAC_SECRET');
    expect(() => signAdminRequest({ protocolVersion: 17, action: 'ops.getStatus' }, {})).toThrow(
      'ADMIN_HMAC_SECRET',
    );
  });
});

describe('tools/ops/cli.mjs 全 7 条子命令端到端测试（内存后端）', () => {
  it('status、set-switch、set-budget、set-free-env、run-cost-check、ack-alerts、retry-job 全部可用', async () => {
    const server = createMemoryServer({
      now: () => FIXED_NOW_MS,
      pregenerateInitialRegion: false,
      adminHmacSecret: TEST_SECRET,
    });
    const deps = createMemoryDeps(server);

    // 1. set-switch（覆盖布尔、整数、null 与 JSON 值）
    const swBool = await runOpsCli(['--memory', 'set-switch', 'invite_enabled', 'false'], deps);
    expect(swBool.exitCode).toBe(0);
    expect(swBool.stdout).toContain('invite_enabled = false');

    const swInt = await runOpsCli(['set-switch', 'sync_interval_sec', '300', '--memory'], deps);
    expect(swInt.exitCode).toBe(0);
    expect(swInt.stdout).toContain('sync_interval_sec = 300');

    const swNull = await runOpsCli(['--memory', 'set-switch', 'min_client_version', 'null'], deps);
    expect(swNull.exitCode).toBe(0);

    const swMaint = await runOpsCli(
      ['--memory', 'set-switch', 'maintenance', '{"active":true,"until":"05:00"}'],
      deps,
    );
    expect(swMaint.exitCode).toBe(0);

    const swLimits = await runOpsCli(
      ['--memory', 'set-switch', 'ad_free_grant_limits', '{"video_money":3}'],
      deps,
    );
    expect(swLimits.exitCode).toBe(0);

    const swPurposes = await runOpsCli(
      ['--memory', 'set-switch', 'ad_disabled_purposes', '["video_money"]'],
      deps,
    );
    expect(swPurposes.exitCode).toBe(0);

    const swBorder = await runOpsCli(
      ['--memory', 'set-switch', 'pause_border_deadlines', 'true'],
      deps,
    );
    expect(swBorder.exitCode).toBe(0);

    // 2. set-budget（录入广告收入、手动上限与取消手动上限）
    const budget1 = await runOpsCli(
      ['--memory', 'set-budget', '--month', '2026-12', '--ad-revenue', '260.50'],
      deps,
    );
    expect(budget1.exitCode).toBe(0);
    expect(budget1.stdout).toContain('260.50 元');

    const budget2 = await runOpsCli(
      ['--memory', '--json', 'set-budget', '--manual-cap', '300'],
      deps,
    );
    expect(budget2.exitCode).toBe(0);
    expect(JSON.parse(budget2.stdout).budget.manualCapOverrideFen).toBe(30_000);

    const budget3 = await runOpsCli(
      ['--memory', '--json', 'set-budget', '--manual-cap', 'none'],
      deps,
    );
    expect(budget3.exitCode).toBe(0);
    expect(JSON.parse(budget3.stdout).budget.manualCapOverrideFen).toBeNull();

    // 3. set-free-env（设为 2027-01-05 到期，在 2027-01-01 09:00 CST 为剩余 4 天）
    const freeEnv = await runOpsCli(
      [
        '--memory',
        'set-free-env',
        '--plan',
        'free',
        '--expires',
        '2027-01-05',
        '--remind-days',
        '7',
      ],
      deps,
    );
    expect(freeEnv.exitCode).toBe(0);
    expect(freeEnv.stdout).toContain('2027-01-05');
    expect(freeEnv.stdout).toContain('剩余 4 天');

    // 4. run-cost-check（触发免费环境到期告警）
    const costCheck = await runOpsCli(
      ['--memory', 'run-cost-check', '--date', '2026-12-31', '--force'],
      deps,
    );
    expect(costCheck.exitCode).toBe(0);
    expect(costCheck.stdout).toContain('2026-12-31');
    expect(costCheck.stdout).toContain('free_env_expiring:2027-01-01');

    // 5. 构造一个失败任务并验证 status 中文输出与 --json 输出
    server.database.jobs.set('daily_maint_20270101', {
      id: 'daily_maint_20270101',
      kind: 'daily_maintenance',
      key: '20270101',
      state: 'failed',
      owner: null,
      lease_until: 0,
      step: 2,
      cursor: {},
      retries: 5,
      created_at: FIXED_NOW_MS - 60_000,
      updated_at: FIXED_NOW_MS - 30_000,
    });

    const statusText = await runOpsCli(['--memory', 'status'], deps);
    expect(statusText.exitCode).toBe(0);
    expect(statusText.stdout).toContain('2027-01-01 09:00 CST');
    expect(statusText.stdout).toContain('[预算与费用]');
    expect(statusText.stdout).toContain('[免费环境] 套餐=free | 到期日=2027-01-05 (剩余 4 天)');
    expect(statusText.stdout).toContain('invite_enabled=false');
    expect(statusText.stdout).toContain('sync_interval_sec=300');
    expect(statusText.stdout).toContain('[结算延迟]');
    expect(statusText.stdout).toContain('failed=1');
    expect(statusText.stdout).toContain('daily_maint_20270101');
    expect(statusText.stdout).toContain('free_env_expiring:2027-01-01');

    const statusJson = await runOpsCli(['status', '--memory', '--json'], deps);
    expect(statusJson.exitCode).toBe(0);
    const parsedStatus = JSON.parse(statusJson.stdout);
    expect(parsedStatus.switches.invite_enabled).toBe(false);
    expect(parsedStatus.switches.sync_interval_sec).toBe(300);
    expect(parsedStatus.jobs.failedCount).toBe(1);

    // 6. ack-alerts（按 ID 与 --all）
    const ackOne = await runOpsCli(
      ['--memory', 'ack-alerts', '--ids', 'free_env_expiring:2027-01-01'],
      deps,
    );
    expect(ackOne.exitCode).toBe(0);
    expect(ackOne.stdout).toContain('已确认 1 条告警');

    const ackAll = await runOpsCli(['--memory', 'ack-alerts', '--all'], deps);
    expect(ackAll.exitCode).toBe(0);

    // 7. retry-job（重置失败任务为 pending）
    const retry = await runOpsCli(
      ['--memory', 'retry-job', '--job-id', 'daily_maint_20270101'],
      deps,
    );
    expect(retry.exitCode).toBe(0);
    expect(retry.stdout).toContain('daily_maint_20270101');
    expect(retry.stdout).toContain('pending');
    expect(server.database.jobs.get('daily_maint_20270101')?.state).toBe('pending');

    // 切换为 paid 后清除免费环境告警
    const paid = await runOpsCli(['--memory', 'set-free-env', '--plan', 'paid'], deps);
    expect(paid.exitCode).toBe(0);
    expect(paid.stdout).toContain('套餐=paid');
  });

  it('服务端返回业务错误（如 NOT_FOUND）时返回非零退出码且支持 --json', async () => {
    const server = createMemoryServer({
      now: () => FIXED_NOW_MS,
      pregenerateInitialRegion: false,
      adminHmacSecret: TEST_SECRET,
    });
    const deps = createMemoryDeps(server);

    const textErr = await runOpsCli(['--memory', 'retry-job', '--job-id', 'missing_job'], deps);
    expect(textErr.exitCode).toBe(1);
    expect(textErr.stderr).toContain('NOT_FOUND');

    const jsonErr = await runOpsCli(
      ['--memory', '--json', 'retry-job', '--job-id', 'missing_job'],
      deps,
    );
    expect(jsonErr.exitCode).toBe(1);
    expect(JSON.parse(jsonErr.stdout)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });
});

describe('HTTP 通道（OPS_ENDPOINT_URL）与安全脱敏', () => {
  it('自动补全 /ops 路径、支持本机回环 http，拒绝非回环明文 http 与非法协议', () => {
    expect(resolveOpsEndpointUrl('https://ops.example.com')).toBe('https://ops.example.com/ops');
    expect(resolveOpsEndpointUrl('https://ops.example.com/api/')).toBe(
      'https://ops.example.com/api/ops',
    );
    expect(resolveOpsEndpointUrl('https://ops.example.com/ops')).toBe(
      'https://ops.example.com/ops',
    );
    expect(resolveOpsEndpointUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/ops');
    expect(resolveOpsEndpointUrl('http://localhost:3000/ops')).toBe('http://localhost:3000/ops');
    expect(resolveOpsEndpointUrl('http://[::1]:8080')).toBe('http://[::1]:8080/ops');
    expect(() => resolveOpsEndpointUrl('http://ops.example.com/ops')).toThrow('必须使用 https');
    expect(() => resolveOpsEndpointUrl('http://10.0.0.1:8080/ops')).toThrow('必须使用 https');
    expect(() => resolveOpsEndpointUrl('ftp://ops.example.com')).toThrow('http 或 https');
    expect(() => resolveOpsEndpointUrl('not-a-url')).toThrow('OPS_ENDPOINT_URL');
  });

  it('发送 HMAC 签名 JSON（显式 redirect=error）并与服务端 handleAdminHttp 完整互通', async () => {
    const server = createMemoryServer({
      now: () => FIXED_NOW_MS,
      pregenerateInitialRegion: false,
      adminHmacSecret: TEST_SECRET,
    });
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      const httpRes = await server.handleAdminHttp({
        httpMethod: init.method,
        path: new URL(url).pathname,
        body: init.body,
      });
      return {
        ok: httpRes.statusCode >= 200 && httpRes.statusCode < 300,
        status: httpRes.statusCode,
        text: () => Promise.resolve(httpRes.body),
      };
    });

    const result = await runOpsCli(
      ['status'],
      createSilentDeps({
        env: {
          ADMIN_HMAC_SECRET: TEST_SECRET,
          OPS_ENDPOINT_URL: 'https://ops.example.com/v1',
        },
        fetchImpl,
        now: () => FIXED_NOW_MS,
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(calls[0].url).toBe('https://ops.example.com/v1/ops');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.redirect).toBe('error');
    expect(result.stdout).toContain('=== CityLink 运营状态');
  });

  it('超时、非 2xx HTTP 状态、非法 JSON 与网络报错均不泄露密钥、签名、URL 密码或查询令牌', async () => {
    const urlPassword = 'url-secret-pass-999';
    const urlToken = 'url-query-token-888';
    const env = {
      ADMIN_HMAC_SECRET: TEST_SECRET,
      OPS_ENDPOINT_URL: `https://opsuser:${urlPassword}@ops.example.com/ops?token=${urlToken}`,
    };

    const timeoutFetch = vi.fn(() => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      return Promise.reject(err);
    });
    await expect(
      sendOpsRequest(
        { protocolVersion: 17, action: 'ops.getStatus' },
        { env, fetchImpl: timeoutFetch },
      ),
    ).rejects.toThrow('超时');

    const http502Fetch = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 502,
        text: () => Promise.resolve(`Bad Gateway ${TEST_SECRET}`),
      }),
    );
    const err502 = await sendOpsRequest(
      { protocolVersion: 17, action: 'ops.getStatus' },
      { env, fetchImpl: http502Fetch },
    ).catch((reason) => reason);
    expect(err502.message).toContain('HTTP 502');
    expect(err502.message).not.toContain(TEST_SECRET);

    const badJsonFetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(`<html>${TEST_SECRET}</html>`),
      }),
    );
    const errBadJson = await sendOpsRequest(
      { protocolVersion: 17, action: 'ops.getStatus' },
      { env, fetchImpl: badJsonFetch },
    ).catch((reason) => reason);
    expect(errBadJson.message).toContain('非法的 JSON');
    expect(errBadJson.message).not.toContain(TEST_SECRET);

    const leakyFetch = vi.fn((url, init) => {
      const parsed = JSON.parse(init.body);
      return Promise.reject(
        new Error(
          `ECONNREFUSED url=${url} secret=${TEST_SECRET} sig=${parsed.adminAuth.signature}`,
        ),
      );
    });
    const errLeaky = await sendOpsRequest(
      { protocolVersion: 17, action: 'ops.getStatus' },
      { env, fetchImpl: leakyFetch },
    ).catch((reason) => reason);
    expect(errLeaky.message).not.toContain(TEST_SECRET);
    expect(errLeaky.message).not.toContain(urlPassword);
    expect(errLeaky.message).not.toContain(urlToken);
    expect(errLeaky.message).toContain('[REDACTED]');
  });
});

describe('默认云函数直调通道', () => {
  it('使用 connectWechat().gameFunction.api.invokeFunction 发送签名请求', async () => {
    const invokeFunction = vi.fn((signed) => {
      expect(signed.adminAuth.actor).toBe('admin');
      expect(signed.adminAuth.signature).toMatch(/^[0-9a-f]{64}$/);
      return Promise.resolve({
        ok: true,
        requestId: 'cloud-req-1',
        data: { key: 'invite_enabled', value: false, updatedAt: FIXED_NOW_MS },
      });
    });
    const connectWechat = vi.fn(() =>
      Promise.resolve({ gameFunction: { api: { invokeFunction } } }),
    );

    const result = await runOpsCli(
      ['set-switch', 'invite_enabled', 'false'],
      createSilentDeps({
        env: { ADMIN_HMAC_SECRET: TEST_SECRET },
        connectWechat,
        now: () => FIXED_NOW_MS,
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(connectWechat).toHaveBeenCalledTimes(1);
    expect(invokeFunction).toHaveBeenCalledTimes(1);
    expect(result.stdout).toContain('invite_enabled = false');
  });

  it('缺少 ADMIN_HMAC_SECRET 时立即失败，不尝试连接微信云端', async () => {
    const connectWechat = vi.fn();
    const result = await runOpsCli(['status'], createSilentDeps({ env: {}, connectWechat }));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('ADMIN_HMAC_SECRET');
    expect(connectWechat).not.toHaveBeenCalled();
  });

  it('云函数通道异常时脱敏 secret 与 signature', async () => {
    const connectWechat = vi.fn(() =>
      Promise.resolve({
        gameFunction: {
          api: {
            invokeFunction: (signed) =>
              Promise.reject(new Error(`boom ${TEST_SECRET} ${signed.adminAuth.signature}`)),
          },
        },
      }),
    );

    const result = await runOpsCli(
      ['status'],
      createSilentDeps({ env: { ADMIN_HMAC_SECRET: TEST_SECRET }, connectWechat }),
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(TEST_SECRET);
    expect(result.stderr).toContain('[REDACTED]');
  });
});

describe('参数校验、帮助输出与格式化', () => {
  it('--help / -h 返回退出码 0 并打印全部子命令帮助', async () => {
    const res = await runOpsCli(['--help'], createSilentDeps());
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('set-switch');
    expect(res.stdout).toContain('set-budget');
    expect(res.stdout).toContain('set-free-env');
    expect(res.stdout).toContain('ack-alerts');
    expect(res.stdout).toContain('run-cost-check');
    expect(res.stdout).toContain('retry-job');
  });

  it('拒绝非法参数、未知命令、非法金额与非法日期', () => {
    expect(() => parseOpsCliArgs([])).toThrow('缺少子命令');
    expect(() => parseOpsCliArgs(['retention'])).toThrow('未知子命令');
    expect(() => parseOpsCliArgs(['status', 'extra'])).toThrow('额外参数');
    expect(() => parseOpsCliArgs(['set-switch', 'unknown_key', 'true'])).toThrow('未知的运营开关');
    expect(() => parseOpsCliArgs(['set-switch', 'maintenance', '{bad-json'])).toThrow('合法 JSON');
    expect(() => parseOpsCliArgs(['set-budget'])).toThrow('至少需提供');
    expect(() => parseOpsCliArgs(['set-budget', '--month', '2026-12'])).toThrow('成对提供');
    expect(() =>
      parseOpsCliArgs(['set-budget', '--month', '2026-13', '--ad-revenue', '10']),
    ).toThrow('YYYY-MM');
    expect(() =>
      parseOpsCliArgs(['set-budget', '--month', '2026-12', '--ad-revenue', '-5']),
    ).toThrow('非负金额');
    expect(() =>
      parseOpsCliArgs(['set-budget', '--month', '2026-12', '--ad-revenue', '12.345']),
    ).toThrow('非负金额');
    expect(() => parseOpsCliArgs(['set-budget', '--manual-cap', '99.99'])).toThrow('100 元');
    expect(() => parseOpsCliArgs(['set-free-env', '--plan', 'free'])).toThrow('--expires');
    expect(() =>
      parseOpsCliArgs(['set-free-env', '--plan', 'free', '--expires', '2027-02-30']),
    ).toThrow('日历日期');
    expect(() =>
      parseOpsCliArgs(['set-free-env', '--plan', 'paid', '--remind-days', '40']),
    ).toThrow('1..30');
    expect(() => parseOpsCliArgs(['ack-alerts'])).toThrow('--all');
    expect(() => parseOpsCliArgs(['ack-alerts', '--all', '--ids', 'a'])).toThrow('不能同时使用');
    expect(() => parseOpsCliArgs(['run-cost-check', '--date', '2027-02-29'])).toThrow('日历日期');
    expect(() => parseOpsCliArgs(['retry-job'])).toThrow('--job-id');
  });

  it('formatOpsOutput 支持已确认与 critical 告警显示', () => {
    const out = formatOpsOutput('ops.ackAlerts', {
      acknowledgedCount: 2,
      activeAlerts: [
        {
          id: 'cost_limit_exceeded:2027-01',
          kind: 'cost_limit_exceeded',
          severity: 'critical',
          message: '已超限',
          firstSeenAt: FIXED_NOW_MS,
          lastSeenAt: FIXED_NOW_MS,
          count: 1,
          acknowledgedAt: FIXED_NOW_MS,
        },
      ],
    });
    expect(out).toContain('已确认 2 条告警');
    expect(out).toContain('共 1 条');
  });
});
