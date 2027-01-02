import {
  opsAckAlertsResultSchema,
  opsGetStatusResultSchema,
  opsRetryJobResultSchema,
  opsRunCostCheckResultSchema,
  opsSetBudgetResultSchema,
  opsSetFreeEnvResultSchema,
  opsSetSwitchResultSchema,
  PROTOCOL_VERSION,
} from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryServer } from '../memory';
import { DAY_MS, signAdminRequest } from '../modules/shared';
import { createAdminAuthVerifier } from './admin-auth';
import { isAdminDirectEvent, isAdminHttpEvent, MAX_ADMIN_HTTP_BODY_BYTES } from './admin-router';

const SECRET = 'super-secret-admin-hmac-key-0123456789';

describe('无 openid HMAC 管理通道与鉴权路由', () => {
  it('正确识别直调管理事件与 HTTP POST /ops 事件', () => {
    expect(isAdminDirectEvent({ action: 'ops.getStatus', adminAuth: {} })).toBe(true);
    expect(isAdminDirectEvent({ action: 'ping' })).toBe(false);
    expect(isAdminDirectEvent(null)).toBe(false);

    expect(isAdminHttpEvent({ httpMethod: 'POST', path: '/ops' })).toBe(true);
    expect(isAdminHttpEvent({ httpMethod: 'post', path: '/v1/ops/?foo=bar' })).toBe(true);
    expect(isAdminHttpEvent({ httpMethod: 'GET', path: '/ops' })).toBe(false);
    expect(isAdminHttpEvent({ httpMethod: 'POST', path: '/adCallback' })).toBe(false);
  });

  it('缺密钥、错签名、篡改载荷、超 ±5 分钟窗、重放 nonce 均返回 UNAUTHORIZED；失败验签不污染 nonce 缓存', async () => {
    const nowMs = Date.UTC(2027, 0, 15, 2, 0, 0);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // 1. 未配置 ADMIN_HMAC_SECRET 一律拒绝
    const unconfigured = createMemoryServer({ now: () => nowMs });
    const req0 = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: nowMs, nonce: 'nonce_unconf_1' },
    );
    expect(await unconfigured.callAdmin(req0)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    const server = createMemoryServer({ now: () => nowMs, adminHmacSecret: SECRET });

    // 2. 签名错误不占用 nonce 缓存：后续同 nonce 合法签名仍应通过
    const valid = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: nowMs, nonce: 'nonce_valid_001' },
    );
    const wrongSig = {
      ...valid,
      adminAuth: { ...valid.adminAuth, signature: '0'.repeat(64) },
    };
    expect(await server.callAdmin(wrongSig)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    const okAfterWrong = await server.callAdmin(valid);
    expect(okAfterWrong.ok).toBe(true);

    // 3. 重放已成功使用的 nonce -> UNAUTHORIZED
    expect(await server.callAdmin(valid)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    // 4. 篡改请求体字段 -> UNAUTHORIZED（含注入顶层 __proto__）
    const signedSwitch = signAdminRequest(
      {
        action: 'ops.setSwitch',
        protocolVersion: PROTOCOL_VERSION,
        key: 'invite_enabled',
        value: false,
      },
      { secret: SECRET, timestamp: nowMs, nonce: 'nonce_tamper_01' },
    );
    expect(await server.callAdmin({ ...signedSwitch, value: true })).toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED',
    });

    const protoNullRaw = JSON.stringify(signedSwitch).replace('{', '{"__proto__":null,');
    const protoObjRaw = JSON.stringify(signedSwitch).replace('{', '{"__proto__":{"evil":true},');
    expect(
      await server.callAdmin(JSON.parse(protoNullRaw) as Record<string, unknown>),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(
      await server.callAdmin(JSON.parse(protoObjRaw) as Record<string, unknown>),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    const protoHttp = await server.handleAdminHttp({
      httpMethod: 'POST',
      path: '/ops',
      body: protoObjRaw,
    });
    expect(protoHttp.statusCode).toBe(200);
    expect(JSON.parse(protoHttp.body)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    // 5. 超出 ±5 分钟时间窗（过旧与过新）-> UNAUTHORIZED
    const tooOld = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: nowMs - 300_001, nonce: 'nonce_old_0001' },
    );
    const tooNew = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: nowMs + 300_001, nonce: 'nonce_new_0001' },
    );
    expect(await server.callAdmin(tooOld)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(await server.callAdmin(tooNew)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    // 6. 校验全部日志不含密钥与签名明文
    const allLogs = [...infoSpy.mock.calls, ...warnSpy.mock.calls].map((c) => String(c[0]));
    for (const line of allLogs) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(valid.adminAuth.signature);
    }

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('有界 nonce 缓存在容量满时按 FIFO 淘汰最早条目并清理过期项', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const verifier = createAdminAuthVerifier({
      getSecret: () => SECRET,
      maxNonceEntries: 2,
      windowMs: 300_000,
    });
    const baseMs = 1_750_000_000_000;
    const r1 = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: baseMs, nonce: 'nonce_cap_0001' },
    );
    const r2 = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: baseMs + 1_000, nonce: 'nonce_cap_0002' },
    );
    const r3 = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: baseMs + 2_000, nonce: 'nonce_cap_0003' },
    );
    expect(verifier.verify(r1, baseMs).ok).toBe(true);
    expect(verifier.verify(r2, baseMs + 1_000).ok).toBe(true);
    expect(verifier.verify(r3, baseMs + 2_000).ok).toBe(true);
    // r2 仍在缓存 -> 拒绝；r1 已被 FIFO 淘汰
    expect(verifier.verify(r2, baseMs + 2_000).ok).toBe(false);
    expect(verifier.verify(r1, baseMs + 2_000).ok).toBe(true);
    warnSpy.mockRestore();
  });

  it('严格执行权限隔离：bot:<id> 调 ops.*、带 openid 玩家调 ops.*、admin 调非 ops.* 一律 FORBIDDEN；HTTP 超大包返回 413', async () => {
    const nowMs = Date.UTC(2027, 0, 15, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs, adminHmacSecret: SECRET });
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // 1. bot:<id> 合法 HMAC 调 ops.getStatus -> FORBIDDEN
    const botReq = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, actor: 'bot:alpha_01', timestamp: nowMs, nonce: 'nonce_bot_0001' },
    );
    expect(await server.callAdmin(botReq)).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 2. 带 openid 调管理入口与普通玩家入口均返回 FORBIDDEN
    const adminReq = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: nowMs, nonce: 'nonce_oid_0001' },
    );
    expect(await server.callAdmin(adminReq, 'player-openid-1')).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(await server.call(adminReq, 'player-openid-1')).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(
      await server.handleAdminHttp(
        { httpMethod: 'POST', path: '/ops', body: JSON.stringify(adminReq) },
        'player-openid-1',
      ),
    ).toMatchObject({ statusCode: 403 });

    // 3. admin 调非 ops.* 动作 -> FORBIDDEN
    const nonOps = signAdminRequest(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { secret: SECRET, timestamp: nowMs, nonce: 'nonce_nonops_1' },
    );
    expect(await server.callAdmin(nonOps)).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 4. 非法 ops.* 参数 -> BAD_REQUEST
    const badBudget = signAdminRequest(
      {
        action: 'ops.setBudget',
        protocolVersion: PROTOCOL_VERSION,
        manualCapOverrideFen: 5_000,
      },
      { secret: SECRET, timestamp: nowMs, nonce: 'nonce_badbud_1' },
    );
    expect(await server.callAdmin(badBudget)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 5. HTTP POST /ops 请求体超过 64 KB（明文与 base64）-> HTTP 413；非法 base64 与非法填充 -> HTTP 400
    const hugeBody = JSON.stringify({
      action: 'ops.getStatus',
      protocolVersion: PROTOCOL_VERSION,
      pad: 'x'.repeat(MAX_ADMIN_HTTP_BODY_BYTES + 100),
    });
    const tooLarge = await server.handleAdminHttp({
      httpMethod: 'POST',
      path: '/ops',
      body: hugeBody,
    });
    expect(tooLarge.statusCode).toBe(413);
    expect(JSON.parse(tooLarge.body)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    const oversizedBase64Exact = Buffer.alloc(MAX_ADMIN_HTTP_BODY_BYTES + 1, 0x61).toString(
      'base64',
    );
    expect(
      await server.handleAdminHttp({
        httpMethod: 'POST',
        path: '/ops',
        body: oversizedBase64Exact,
        isBase64Encoded: true,
      }),
    ).toMatchObject({ statusCode: 413 });

    const invalidBase64Cases = ['not-base64!', '', 'AA=A', 'AA==AAAA', 'AAA'];
    for (const badB64 of invalidBase64Cases) {
      const res = await server.handleAdminHttp({
        httpMethod: 'POST',
        path: '/ops',
        body: badB64,
        isBase64Encoded: true,
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }

    // 6. ops.runCostCheck 传入当日（未完结）或未来北京时间日期 -> BAD_REQUEST，且不推进 lastEvaluatedDate
    const todayCheck = await server.callAdmin(
      signAdminRequest(
        {
          action: 'ops.runCostCheck',
          protocolVersion: PROTOCOL_VERSION,
          beijingDate: '2027-01-15',
        },
        { secret: SECRET, timestamp: nowMs, nonce: 'nonce_today_001' },
      ),
    );
    expect(todayCheck).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    const futureCheck = await server.callAdmin(
      signAdminRequest(
        {
          action: 'ops.runCostCheck',
          protocolVersion: PROTOCOL_VERSION,
          beijingDate: '2027-01-16',
        },
        { secret: SECRET, timestamp: nowMs, nonce: 'nonce_future_01' },
      ),
    );
    expect(futureCheck).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect((await server.app.ops.getAdminStatus()).cost.lastEvaluatedDate).toBeNull();

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('直调与 HTTP POST /ops（含 base64）端到端打通全部 7 个 ops.* 管理接口', async () => {
    const nowMs = Date.UTC(2027, 0, 15, 2, 0, 0);
    const server = createMemoryServer({ now: () => nowMs, adminHmacSecret: SECRET });
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let seq = 0;
    const nextNonce = () => {
      seq += 1;
      return `nonce_e2e_${String(seq).padStart(4, '0')}`;
    };

    // 1. ops.setSwitch（直调）
    const swRes = await server.callAdmin(
      signAdminRequest(
        {
          action: 'ops.setSwitch',
          protocolVersion: PROTOCOL_VERSION,
          key: 'invite_enabled',
          value: false,
        },
        { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
      ),
    );
    expect(swRes.ok).toBe(true);
    if (swRes.ok) {
      expect(opsSetSwitchResultSchema.parse(swRes.data)).toMatchObject({
        key: 'invite_enabled',
        value: false,
      });
    }

    // 2. ops.setBudget（HTTP POST /ops + base64 编码）
    const budgetReq = signAdminRequest(
      {
        action: 'ops.setBudget',
        protocolVersion: PROTOCOL_VERSION,
        month: '2026-12',
        adRevenueFen: 25_000,
      },
      { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
    );
    const budgetHttp = await server.handleAdminHttp({
      httpMethod: 'POST',
      path: '/ops',
      body: Buffer.from(JSON.stringify(budgetReq), 'utf8').toString('base64'),
      isBase64Encoded: true,
    });
    expect(budgetHttp.statusCode).toBe(200);
    const budgetBody = JSON.parse(budgetHttp.body) as { ok: boolean; data?: unknown };
    expect(budgetBody.ok).toBe(true);
    expect(opsSetBudgetResultSchema.parse(budgetBody.data).budget.currentCapFen).toBe(25_000);

    // 3. ops.setFreeEnv（设置 3 天后到期触发免费环境告警）
    const freeRes = await server.callAdmin(
      signAdminRequest(
        {
          action: 'ops.setFreeEnv',
          protocolVersion: PROTOCOL_VERSION,
          plan: 'free',
          expiresAt: nowMs + 3 * DAY_MS,
          remindDaysBefore: 7,
        },
        { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
      ),
    );
    expect(freeRes.ok).toBe(true);
    if (freeRes.ok) {
      expect(opsSetFreeEnvResultSchema.parse(freeRes.data).freeEnv).toMatchObject({
        plan: 'free',
        daysRemaining: 3,
      });
    }

    // 4. ops.runCostCheck
    const checkRes = await server.callAdmin(
      signAdminRequest(
        {
          action: 'ops.runCostCheck',
          protocolVersion: PROTOCOL_VERSION,
          beijingDate: '2027-01-14',
          force: true,
        },
        { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
      ),
    );
    expect(checkRes.ok).toBe(true);
    if (checkRes.ok) {
      const parsed = opsRunCostCheckResultSchema.parse(checkRes.data);
      expect(parsed.evaluated).toBe(true);
      expect(parsed.snapshot?.beijingDate).toBe('2027-01-14');
    }

    // 5. ops.ackAlerts
    const ackRes = await server.callAdmin(
      signAdminRequest(
        { action: 'ops.ackAlerts', protocolVersion: PROTOCOL_VERSION, all: true },
        { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
      ),
    );
    expect(ackRes.ok).toBe(true);
    if (ackRes.ok) {
      const parsed = opsAckAlertsResultSchema.parse(ackRes.data);
      expect(parsed.acknowledgedCount).toBeGreaterThanOrEqual(1);
    }

    // 6. ops.retryJob（先种一个 failed 任务）
    server.database.jobs.set('city_move_in_failed_1', {
      id: 'city_move_in_failed_1',
      kind: 'city_move_in',
      key: 'failed_1',
      step: 0,
      state: 'failed',
      payload: {},
      lease_until: 0,
      owner: null,
      retries: 5,
      updated_at: nowMs - 10_000,
    });
    const retryRes = await server.callAdmin(
      signAdminRequest(
        {
          action: 'ops.retryJob',
          protocolVersion: PROTOCOL_VERSION,
          jobId: 'city_move_in_failed_1',
        },
        { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
      ),
    );
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect(opsRetryJobResultSchema.parse(retryRes.data)).toMatchObject({
        jobId: 'city_move_in_failed_1',
        state: 'pending',
      });
    }
    expect(
      await server.callAdmin(
        signAdminRequest(
          {
            action: 'ops.retryJob',
            protocolVersion: PROTOCOL_VERSION,
            jobId: 'city_move_in_failed_1',
          },
          { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
        ),
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(
      await server.callAdmin(
        signAdminRequest(
          {
            action: 'ops.retryJob',
            protocolVersion: PROTOCOL_VERSION,
            jobId: 'nonexistent_job',
          },
          { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
        ),
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 7. ops.getStatus（HTTP POST /ops 明文 JSON）
    const statusHttp = await server.handleAdminHttp({
      httpMethod: 'POST',
      path: '/ops',
      body: JSON.stringify(
        signAdminRequest(
          { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
          { secret: SECRET, timestamp: nowMs, nonce: nextNonce() },
        ),
      ),
    });
    expect(statusHttp.statusCode).toBe(200);
    const statusBody = JSON.parse(statusHttp.body) as { ok: boolean; data?: unknown };
    expect(statusBody.ok).toBe(true);
    const status = opsGetStatusResultSchema.parse(statusBody.data);
    expect(status.switches.invite_enabled).toBe(false);
    expect(status.budget.currentCapFen).toBe(25_000);
    expect(status.freeEnv.plan).toBe('free');
    expect(status.jobs.pendingCount).toBeGreaterThanOrEqual(1);

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });
});
