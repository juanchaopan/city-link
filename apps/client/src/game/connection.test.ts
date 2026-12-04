import type { EnterResult } from '@city-link/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GameClientError } from '../net/game-client';
import { type BootState, enterGame, formatBeijingTime } from './connection';
import { createStore } from './store';

function makeEnterResult(overrides: Partial<EnterResult> = {}): EnterResult {
  return {
    playerId: 'player-1',
    serverTime: 1_793_505_600_000,
    configVersion: 1,
    requiredPrivacyVersion: 1,
    privacyVersion: 1,
    avatarId: 1,
    nickname: null,
    newPlayerPaused: false,
    state: 'new',
    ...overrides,
  };
}

const stateAfter = async (enter: () => Promise<EnterResult>) => {
  const store = createStore<BootState>({ status: 'offline' });
  const transitions: BootState[] = [];
  store.subscribe((state) => transitions.push(state));
  await enterGame({ enter }, store);
  return { current: store.get(), transitions };
};

describe('启动连接', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('enter 成功时进入在线状态并记录玩家编号与服务端时间', async () => {
    const { current, transitions } = await stateAfter(() => Promise.resolve(makeEnterResult()));

    expect(transitions[0]).toEqual({ status: 'connecting' });
    expect(current).toEqual({
      status: 'online',
      playerId: 'player-1',
      serverTime: 1_793_505_600_000,
    });
  });

  it('网络失败时离线，并记录原因', async () => {
    const reason = new GameClientError({ kind: 'timeout', message: '请求超时' });

    const { current } = await stateAfter(() => Promise.reject(reason));

    expect(current).toEqual({ status: 'offline' });
    expect(console.warn).toHaveBeenCalledWith('进入游戏失败', reason);
  });

  it('身份未授权时离线，并记录原因', async () => {
    const unauthorized = new GameClientError({
      kind: 'server',
      code: 'UNAUTHORIZED',
      requestId: 'u1',
      message: 'UNAUTHORIZED (u1)',
    });

    const { current } = await stateAfter(() => Promise.reject(unauthorized));

    expect(current).toEqual({ status: 'offline' });
    expect(console.warn).toHaveBeenCalledWith('进入游戏失败', unauthorized);
  });

  it('协议过旧时要求更新', async () => {
    const outdated = new GameClientError({
      kind: 'server',
      code: 'CLIENT_OUTDATED',
      requestId: 'a',
      message: 'CLIENT_OUTDATED (a)',
    });

    const { current } = await stateAfter(() => Promise.reject(outdated));

    expect(current).toEqual({ status: 'outdated' });
    expect(console.warn).toHaveBeenCalledWith('进入游戏失败', outdated);
  });
});

describe('北京时间格式化', () => {
  it('按东八区跨日输出，不依赖宿主机时区', () => {
    expect(formatBeijingTime(Date.UTC(2026, 10, 1, 16, 5, 9))).toBe('2026-11-02 00:05:09');
  });

  it('正确格式化常规时段与跨年边界', () => {
    expect(formatBeijingTime(Date.UTC(2026, 10, 1, 4, 0, 0))).toBe('2026-11-01 12:00:00');
    expect(formatBeijingTime(Date.UTC(2026, 11, 31, 16, 0, 0))).toBe('2027-01-01 00:00:00');
  });
});
