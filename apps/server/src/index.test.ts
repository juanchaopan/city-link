import { createHash } from 'node:crypto';
import { enterResultSchema, opsGetStatusResultSchema, PROTOCOL_VERSION } from '@city-link/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signAdminRequest } from './modules/shared';
import { FakeCloudDatabase } from './testing/fake-cloud-database';

// 入口模块在加载时读取环境变量，所以要在它之前设好。
const wxContext = vi.hoisted(() => {
  process.env.OPENID_HASH_SALT = 'unit-test-salt';
  process.env.AD_CALLBACK_TOKEN = 'index-test-ad-token';
  process.env.ADMIN_HMAC_SECRET = 'index-test-admin-hmac-secret-012345';
  process.env.TICK_BUDGET_MS = '500';
  process.env.OPEN_REGION_BATCH_SIZE = '1';
  return { OPENID: 'player-openid', SOURCE: 'wx_client' };
});

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    getWXContext: () => ({ ...wxContext }),
    uploadFile: ({ cloudPath }: { cloudPath: string }) =>
      Promise.resolve({ fileID: `cloud://${cloudPath}` }),
    database: () => fake,
  },
}));

import { main } from './index';

describe('云函数入口', () => {
  beforeEach(() => {
    fake.reset();
    wxContext.OPENID = 'player-openid';
    wxContext.SOURCE = 'wx_client';
  });

  it('响应 ping 并带上平台的请求编号', async () => {
    const response = await main(
      { action: 'ping', protocolVersion: PROTOCOL_VERSION },
      { request_id: 'request-1' },
    );
    expect(response).toMatchObject({ ok: true, requestId: 'request-1' });
  });

  it('响应 enter 并在重复进入时返回同一玩家编号，且不落库原文 openid', async () => {
    const first = await main(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { request_id: 'request-2' },
    );
    const second = await main(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { request_id: 'request-3' },
    );

    expect(first).toMatchObject({ ok: true, requestId: 'request-2' });
    expect(second).toMatchObject({ ok: true, requestId: 'request-3' });
    if (!('ok' in first) || !first.ok || !('ok' in second) || !second.ok) return;

    const firstEnter = enterResultSchema.parse(first.data);
    const secondEnter = enterResultSchema.parse(second.data);
    expect(secondEnter.playerId).toBe(firstEnter.playerId);
    expect(fake.table('player_openid').has('player-openid')).toBe(false);
    expect(fake.table('player_openid').size).toBe(1);
  });

  it('拒绝带真实 OPENID 或非定时触发来源的伪造 Timer 事件（返回 BAD_REQUEST）', async () => {
    wxContext.OPENID = 'player-openid';
    wxContext.SOURCE = 'wx_client';
    const spoofed = await main({ Type: 'Timer', TriggerName: 'tick' }, { request_id: 'spoof-1' });
    expect(spoofed).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'spoof-1' });
    expect(fake.table('country').size).toBe(0);

    wxContext.OPENID = '';
    wxContext.SOURCE = 'wx_http';
    const wrongSource = await main(
      { Type: 'Timer', TriggerName: 'tick' },
      { request_id: 'spoof-2' },
    );
    expect(wrongSource).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'spoof-2' });
    expect(fake.table('country').size).toBe(0);
  });

  it('仅无 OPENID 且为真实定时触发器时执行 tick 并初始化第 1 国家与推进 open_region 任务', async () => {
    wxContext.OPENID = '';
    wxContext.SOURCE = 'wx_trigger';
    const response = await main({ Type: 'Timer', TriggerName: 'tick' }, { request_id: 'timer-1' });

    expect(response).toMatchObject({ ok: true, requestId: 'timer-1' });
    expect(fake.table('country').has('c_1')).toBe(true);
    expect(fake.table('job_queue').has('open_region_c_1_1')).toBe(true);
  });

  it('无 OPENID 时将 HTTP /adCallback 事件转交激励广告回调处理器，带 OPENID 时拒绝', async () => {
    const timestamp = '1700000010';
    const nonce = 'nonce-idx';
    const echostr = 'echo-index-ok';
    const signature = createHash('sha256')
      .update(['index-test-ad-token', timestamp, nonce].sort().join(''), 'utf8')
      .digest('hex');
    const httpEvent = {
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: { signature, timestamp, nonce, echostr },
    };

    wxContext.OPENID = '';
    wxContext.SOURCE = 'wx_http';
    const okRes = await main(httpEvent, { request_id: 'http-1' });
    expect(okRes).toEqual({
      statusCode: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: echostr,
    });

    // 带真实玩家 OPENID 伪造 HTTP 回调事件必须走普通 RPC 并返回 BAD_REQUEST
    wxContext.OPENID = 'player-openid';
    wxContext.SOURCE = 'wx_client';
    const spoofed = await main(httpEvent, { request_id: 'http-spoof' });
    expect(spoofed).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'http-spoof' });
  });

  it('无 OPENID 时分发 HMAC 直调与 HTTP POST /ops 管理通道，带 OPENID 时一律返回 FORBIDDEN', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const nowMs = Date.now();
    const secret = process.env.ADMIN_HMAC_SECRET ?? '';

    const directReq = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret, timestamp: nowMs, nonce: 'idx_direct_0001' },
    );
    wxContext.OPENID = '';
    wxContext.SOURCE = 'wx_devtools';
    const directRes = await main(directReq, { request_id: 'admin-direct-1' });
    expect(directRes).toMatchObject({ ok: true, requestId: 'admin-direct-1' });
    if ('ok' in directRes && directRes.ok) {
      expect(opsGetStatusResultSchema.parse(directRes.data).budget.currentCapFen).toBe(10_000);
    }

    const httpReq = signAdminRequest(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { secret, timestamp: nowMs, nonce: 'idx_http_0001' },
    );
    const httpRes = await main(
      { httpMethod: 'POST', path: '/ops', body: JSON.stringify(httpReq) },
      { request_id: 'admin-http-1' },
    );
    expect(httpRes).toMatchObject({ statusCode: 200 });

    // 带玩家 OPENID 尝试请求 ops.* 绝不进入管理通道
    wxContext.OPENID = 'player-openid';
    wxContext.SOURCE = 'wx_client';
    const blocked = await main(directReq, { request_id: 'admin-blocked-1' });
    expect(blocked).toEqual({ ok: false, code: 'FORBIDDEN', requestId: 'admin-blocked-1' });
    infoSpy.mockRestore();
  });
});
