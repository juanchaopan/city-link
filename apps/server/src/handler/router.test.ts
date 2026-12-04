import {
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
} from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { CityService } from '../modules/city';
import type { IdentityService, PlayerDoc } from '../modules/identity';
import type { OpsService } from '../modules/ops';
import { AppError } from '../modules/shared';
import type { WorldService } from '../modules/world';
import { createRouter, type Services } from './router';

const caller = { openid: 'player-secret-openid', requestId: 'request-1' };

const samplePlayer: PlayerDoc = {
  id: 'player-1',
  kind: 'human',
  nickname: '',
  avatar_id: 4,
  name_status: 'default',
  privacy_version: 1,
  privacy_agreed_at: 100,
  created_at: 42,
  last_online_at: 42,
  status: 'active',
  city_id: null,
  city_count: 0,
  levels_rewarded: [],
  guide_connect_done: false,
};

function createStubServices(overrides: Partial<Services> = {}): Services {
  const ops: OpsService = {
    ping: () => ({ serverTime: 42 }),
    getConfigVersion: () => 2,
    checkConfigVersion(ver) {
      if (ver !== undefined && ver < 1) {
        throw new AppError('CONFIG_OUTDATED', '配置过旧');
      }
    },
    isNewPlayerPaused: () => Promise.resolve(false),
    invalidateSwitchCache: () => undefined,
    enqueueJob: vi.fn(),
    runTick: vi.fn(),
  };

  const identity: IdentityService = {
    resolveOrCreatePlayer: () => Promise.resolve({ player: samplePlayer, serverTime: 42 }),
    requireExistingPlayer: () => Promise.resolve(samplePlayer),
    findPlayerById: () => Promise.resolve(samplePlayer),
    agreePrivacy: (_openid, version) =>
      Promise.resolve({ privacyVersion: version, agreedAt: 42, serverTime: 42 }),
    checkText: () => Promise.resolve('pass'),
  };

  const world: WorldService = {
    ensureInitialCountry: vi.fn(),
    prepareCountry: vi.fn(),
    previewSlot: vi.fn(),
    selectSlot: vi.fn(),
    assertClaimableSlotOffer: vi.fn(),
    invalidateSlotOffer: vi.fn(),
    allocateReplacementSlot: vi.fn(),
    runOpenRegionBatch: vi.fn(),
    onCityCreated: vi.fn(),
    getSlotContext: vi.fn(),
    getAdjacentSlots: vi.fn(),
  };

  const city: CityService = {
    createCity: vi.fn(),
    enterCityBootstrap: () => Promise.resolve({ kind: 'none' }),
    resumeSession: vi.fn(),
    markEndedCitiesSeen: vi.fn(() => Promise.resolve()),
    runCityMoveIn: vi.fn(),
    getNeighborCitySummaries: () => Promise.resolve(new Map()),
    findLatestHistoryCityName: () => Promise.resolve(null),
  };

  return { ops, identity, world, city, ...overrides };
}

describe('入口路由', () => {
  it('把 ping 和 enter 路由到对应模块并兼容协议 v2 客户端', async () => {
    const handle = createRouter(createStubServices());

    const currentPing = await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller);
    const v2Ping = await handle({ action: 'ping', protocolVersion: MIN_PROTOCOL_VERSION }, caller);
    expect(currentPing).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });
    expect(v2Ping).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });

    const v2Enter = await handle(
      { action: 'enter', protocolVersion: MIN_PROTOCOL_VERSION },
      caller,
    );
    expect(v2Enter).toMatchObject({
      ok: true,
      requestId: 'request-1',
      data: {
        playerId: 'player-1',
        serverTime: 42,
        requiredPrivacyVersion: REQUIRED_PRIVACY_VERSION,
        state: 'new',
      },
    });
  });

  it('缺少 openid 或仅含空白时返回 UNAUTHORIZED', async () => {
    const services = createStubServices();
    const enterSpy = vi.spyOn(services.identity, 'resolveOrCreatePlayer');
    const handle = createRouter(services);

    await expect(
      handle(
        { action: 'enter', protocolVersion: PROTOCOL_VERSION },
        { openid: '', requestId: 'request-2' },
      ),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-2' });

    await expect(
      handle(
        { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version: 1 },
        { openid: '   ', requestId: 'request-3' },
      ),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-3' });

    expect(enterSpy).not.toHaveBeenCalled();
  });

  it('协议版本过旧返回 CLIENT_OUTDATED，配置版本过旧返回 CONFIG_OUTDATED', async () => {
    const handle = createRouter(createStubServices());
    const oldProtocol = MIN_PROTOCOL_VERSION - 1;

    await expect(
      handle({ action: 'ping', protocolVersion: oldProtocol }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'CLIENT_OUTDATED' });
    await expect(
      handle({ action: 'removed', protocolVersion: oldProtocol }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'CLIENT_OUTDATED' });

    const services = createStubServices();
    services.ops.checkConfigVersion = () => {
      throw new AppError('CONFIG_OUTDATED', '配置过旧');
    };
    const handleCfg = createRouter(services);
    await expect(
      handleCfg({ action: 'enter', protocolVersion: PROTOCOL_VERSION, configVersion: 1 }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'CONFIG_OUTDATED' });
  });

  it('把领域错误映射为对应错误码，并把未知错误收敛为 INTERNAL 且不打印 openid', async () => {
    const services = createStubServices();
    vi.spyOn(services.world, 'previewSlot').mockRejectedValue(
      new AppError('WORLD_PREPARING', '规划中'),
    );
    const handle = createRouter(services);

    await expect(
      handle({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toEqual({ ok: false, code: 'WORLD_PREPARING', requestId: 'request-1' });

    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(services.identity, 'resolveOrCreatePlayer').mockRejectedValue(
      new Error('数据库连接失败'),
    );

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
