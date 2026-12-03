import { enterResultSchema, PROTOCOL_VERSION } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { createMemoryBackend } from './memory';

describe('内存后端', () => {
  it('每个请求有不同的编号', async () => {
    const call = createMemoryBackend();
    const request = { action: 'ping', protocolVersion: PROTOCOL_VERSION };

    const first = await call(request);
    const second = await call(request);

    expect(first.ok).toBe(true);
    expect(first.requestId).not.toBe(second.requestId);
  });

  it('连续两次 enter 返回同一个玩家编号', async () => {
    const call = createMemoryBackend();
    const request = { action: 'enter', protocolVersion: PROTOCOL_VERSION };

    const first = await call(request);
    const second = await call(request);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const firstData = enterResultSchema.parse(first.data);
    const secondData = enterResultSchema.parse(second.data);
    expect(secondData.playerId).toBe(firstData.playerId);
    expect(secondData.serverTime).toBeGreaterThanOrEqual(firstData.serverTime);
  });
});
