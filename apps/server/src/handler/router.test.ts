import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityService } from '../modules/identity';
import type { OpsService } from '../modules/ops';
import { createRouter } from './router';

const caller = { openid: 'player-secret-openid', requestId: 'request-1' };
const ops: OpsService = { ping: () => ({ serverTime: 42 }) };
const identity: IdentityService = {
  enter: (openid) => Promise.resolve({ playerId: `pid:${openid}`, serverTime: 42 }),
};

describe('入口路由', () => {
  it('把 ping 路由到 ops 模块并兼容上一版协议', async () => {
    const handle = createRouter({ ops, identity });

    const current = await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller);
    const v1 = await handle({ action: 'ping', protocolVersion: MIN_PROTOCOL_VERSION }, caller);

    expect(current).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });
    expect(v1).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });
  });

  it('把 enter 路由到 identity 模块并返回玩家信息', async () => {
    const enter = vi.fn(() => Promise.resolve({ playerId: 'player-1', serverTime: 99 }));
    const handle = createRouter({ ops, identity: { enter } });

    const response = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);

    expect(enter).toHaveBeenCalledWith(caller.openid);
    expect(response).toEqual({
      ok: true,
      data: { playerId: 'player-1', serverTime: 99 },
      requestId: 'request-1',
    });
  });

  it('enter 缺少 openid 或仅含空白时返回 UNAUTHORIZED', async () => {
    const enter = vi.fn(() => Promise.resolve({ playerId: 'player-1', serverTime: 99 }));
    const handle = createRouter({ ops, identity: { enter } });

    await expect(
      handle(
        { action: 'enter', protocolVersion: PROTOCOL_VERSION },
        { openid: '', requestId: 'request-2' },
      ),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-2' });

    await expect(
      handle(
        { action: 'enter', protocolVersion: PROTOCOL_VERSION },
        { openid: '   ', requestId: 'request-3' },
      ),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-3' });

    expect(enter).not.toHaveBeenCalled();
  });

  it('拒绝不合法的请求', async () => {
    const handle = createRouter({ ops, identity });

    await expect(handle({ action: 'ping' }, caller)).resolves.toEqual({
      ok: false,
      code: 'BAD_REQUEST',
      requestId: 'request-1',
    });
    await expect(
      handle({ action: 'unknown', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('要求过旧的客户端更新，即使它用的 action 已经不存在', async () => {
    const handle = createRouter({ ops, identity });
    const protocolVersion = MIN_PROTOCOL_VERSION - 1;

    await expect(handle({ action: 'ping', protocolVersion }, caller)).resolves.toMatchObject({
      code: 'CLIENT_OUTDATED',
    });
    await expect(handle({ action: 'removed', protocolVersion }, caller)).resolves.toMatchObject({
      code: 'CLIENT_OUTDATED',
    });
  });

  it('未知错误不把细节返回给客户端，且日志不打印 openid', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const brokenIdentity: IdentityService = {
      enter: () => Promise.reject(new Error('数据库连接失败')),
    };
    const handle = createRouter({ ops, identity: brokenIdentity });

    const response = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);

    expect(response).toEqual({ ok: false, code: 'INTERNAL', requestId: 'request-1' });
    expect(log).toHaveBeenCalledOnce();
    const logged = String(log.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('request-1');
    expect(logged).toContain('enter');
    expect(logged).not.toContain(caller.openid);
    log.mockRestore();
  });
});
