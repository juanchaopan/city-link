import { PROTOCOL_VERSION } from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createGameClient, GameRequestError } from './game-client';

describe('游戏接口客户端', () => {
  it('ping 请求带协议版本，并返回校验过的结果', async () => {
    const call = vi.fn(() =>
      Promise.resolve({ ok: true, data: { serverTime: 7 }, requestId: 'a' }),
    );

    await expect(createGameClient(call).ping()).resolves.toEqual({ serverTime: 7 });
    expect(call).toHaveBeenCalledWith({ action: 'ping', protocolVersion: PROTOCOL_VERSION });
  });

  it('enter 请求带协议版本，并返回校验过的玩家与时间', async () => {
    const call = vi.fn(() =>
      Promise.resolve({
        ok: true,
        data: { playerId: 'player-1', serverTime: 1_700_000_000_000 },
        requestId: 'e1',
      }),
    );

    await expect(createGameClient(call).enter()).resolves.toEqual({
      playerId: 'player-1',
      serverTime: 1_700_000_000_000,
    });
    expect(call).toHaveBeenCalledWith({ action: 'enter', protocolVersion: PROTOCOL_VERSION });
  });

  it('把失败响应转成带错误码的异常', async () => {
    const callOutdated = () =>
      Promise.resolve({ ok: false, code: 'CLIENT_OUTDATED', requestId: 'b' });
    const callUnauthorized = () =>
      Promise.resolve({ ok: false, code: 'UNAUTHORIZED', requestId: 'u' });

    await expect(createGameClient(callOutdated).ping()).rejects.toMatchObject({
      constructor: GameRequestError,
      code: 'CLIENT_OUTDATED',
      requestId: 'b',
    });
    await expect(createGameClient(callOutdated).enter()).rejects.toMatchObject({
      constructor: GameRequestError,
      code: 'CLIENT_OUTDATED',
      requestId: 'b',
    });
    await expect(createGameClient(callUnauthorized).enter()).rejects.toMatchObject({
      constructor: GameRequestError,
      code: 'UNAUTHORIZED',
      requestId: 'u',
    });
  });

  it('拒绝不符合协议的响应', async () => {
    await expect(createGameClient(() => Promise.resolve({})).ping()).rejects.toThrow();
    await expect(createGameClient(() => Promise.resolve({})).enter()).rejects.toThrow();
    await expect(
      createGameClient(() =>
        Promise.resolve({ ok: true, data: { playerId: '', serverTime: 1 }, requestId: 'bad' }),
      ).enter(),
    ).rejects.toThrow();
  });
});
