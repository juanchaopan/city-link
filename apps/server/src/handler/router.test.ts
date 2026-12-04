import { CONFIG_VERSION } from '@city-link/sim';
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
import type { TradeService } from '../modules/trade';
import type { WorldService } from '../modules/world';
import { createSlidingWindowRateLimiter } from './rate-limiter';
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
    getConfigVersion: () => CONFIG_VERSION,
    checkConfigVersion(ver) {
      if (ver !== undefined && ver < CONFIG_VERSION - 1) {
        throw new AppError('CONFIG_OUTDATED', '配置过旧');
      }
    },
    isNewPlayerPaused: () => Promise.resolve(false),
    getSyncIntervalSec: () => Promise.resolve(120),
    getRateLimitPerMin: () => Promise.resolve(60),
    getMaintenanceStatus: () => Promise.resolve({ active: false }),
    invalidateSwitchCache: () => undefined,
    enqueueJob: vi.fn(),
    enqueueCityEndJob: vi.fn(),
    runTick: vi.fn(),
  };

  const identity: IdentityService = {
    hashOpenid: (openid) => `hash_${openid}`,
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
    resumeSession: vi.fn(() => Promise.resolve({ serverTime: 42, sessionId: 'sess-1' })),
    syncCity: vi.fn(),
    assertCityOwnership: vi.fn(),
    beginCityEnd: vi.fn(() => Promise.resolve(true)),
    markEndedCitiesSeen: vi.fn(() => Promise.resolve()),
    runCityMoveIn: vi.fn(),
    getNeighborCitySummaries: () => Promise.resolve(new Map()),
    findLatestHistoryCityName: () => Promise.resolve(null),
  };

  const trade: TradeService = {
    grantCredit: vi.fn(),
    listCredits: vi.fn(() => Promise.resolve({ serverTime: 42, credits: [], latestSeq: 0 })),
    createOfflineClaimWithCredit: vi.fn(),
    transferTollToCredit: vi.fn(),
    listVerifiedAdGrants: vi.fn(() => Promise.resolve([])),
    executeConfirmedAdGrants: vi.fn(() => Promise.resolve({ results: [], aborted: false })),
    getConstructionAdSpeedups: vi.fn(() => Promise.resolve({})),
    getFreeGrantRemaining: vi.fn(() => Promise.resolve({})),
  };

  return { ops, identity, world, city, trade, ...overrides };
}

describe('入口路由与滑窗限流、维护模式', () => {
  it('把 ping 和 enter 路由到对应模块并兼容协议 v3 客户端，响应附带 syncIntervalSec 与 maintenance', async () => {
    const handle = createRouter(createStubServices());

    const currentPing = await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller);
    const v3Ping = await handle({ action: 'ping', protocolVersion: MIN_PROTOCOL_VERSION }, caller);
    expect(currentPing).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });
    expect(v3Ping).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });

    const v3Enter = await handle(
      { action: 'enter', protocolVersion: MIN_PROTOCOL_VERSION },
      caller,
    );
    expect(v3Enter).toMatchObject({
      ok: true,
      requestId: 'request-1',
      data: {
        playerId: 'player-1',
        serverTime: 42,
        requiredPrivacyVersion: REQUIRED_PRIVACY_VERSION,
        state: 'new',
        syncIntervalSec: 120,
        maintenance: { active: false },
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

  it('实例内存滑窗限流：超限返回 RATE_LIMITED，滑出 60 秒窗口恢复，ping 不限流', async () => {
    let nowMs = 100_000;
    const services = createStubServices();
    services.ops.ping = () => ({ serverTime: nowMs });
    services.ops.getRateLimitPerMin = () => Promise.resolve(3);
    const handle = createRouter(services);

    for (let i = 0; i < 3; i += 1) {
      const ok = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
      expect(ok.ok).toBe(true);
    }
    const limited = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(limited).toEqual({ ok: false, code: 'RATE_LIMITED', requestId: 'request-1' });

    // ping 不受限流影响
    const pingRes = await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(pingRes.ok).toBe(true);

    // 另一玩家不受影响
    const otherPlayer = await handle(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { openid: 'other-player', requestId: 'req-other' },
    );
    expect(otherPlayer.ok).toBe(true);

    // 超过 60 秒窗口后恢复
    nowMs += 60_001;
    const recovered = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(recovered.ok).toBe(true);
  });

  it('滑窗限流器桶满时先清过期桶再淘汰最旧桶，确保桶数不超过上限', () => {
    const limiter = createSlidingWindowRateLimiter({ windowMs: 60_000, maxBuckets: 3 });
    expect(limiter.checkAndRecord('h1', 10, 1_000)).toBe(true);
    expect(limiter.checkAndRecord('h2', 10, 2_000)).toBe(true);
    expect(limiter.checkAndRecord('h3', 10, 3_000)).toBe(true);
    expect(limiter.size()).toBe(3);

    // 窗口内新桶触发淘汰最旧桶 h1
    expect(limiter.checkAndRecord('h4', 10, 4_000)).toBe(true);
    expect(limiter.size()).toBe(3);

    // 61 秒后清理过期桶
    expect(limiter.checkAndRecord('h5', 10, 70_000)).toBe(true);
    expect(limiter.size()).toBe(1);
  });

  it('维护开启时 ping 与 enter 放行且 enter 带 maintenance，其余写动作返回 MAINTENANCE 与 maintenanceUntil', async () => {
    const services = createStubServices();
    services.ops.getMaintenanceStatus = () => Promise.resolve({ active: true, until: '06:00' });
    const handle = createRouter(services);

    expect(
      await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller),
    ).toMatchObject({ ok: true });

    const enterRes = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(enterRes).toMatchObject({
      ok: true,
      data: { maintenance: { active: true, until: '06:00' } },
    });

    const blockedActions = [
      { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version: 1 },
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1' },
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1', name: '青川' },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        forceTakeover: true,
      },
      { action: 'credit.list', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1', afterSeq: 0 },
    ];
    for (const req of blockedActions) {
      await expect(handle(req, caller)).resolves.toEqual({
        ok: false,
        code: 'MAINTENANCE',
        requestId: 'request-1',
        maintenanceUntil: '06:00',
      });
    }
  });

  it('credit.list 校验城市归属后转发至 trade.listCredits', async () => {
    const services = createStubServices();
    const ownershipSpy = vi.spyOn(services.city, 'assertCityOwnership');
    const listSpy = vi.spyOn(services.trade, 'listCredits');
    const handle = createRouter(services);

    const res = await handle(
      { action: 'credit.list', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1', afterSeq: 2 },
      caller,
    );
    expect(res).toEqual({
      ok: true,
      requestId: 'request-1',
      data: { serverTime: 42, credits: [], latestSeq: 0 },
    });
    expect(ownershipSpy).toHaveBeenCalledWith(samplePlayer, 'p1_1');
    expect(listSpy).toHaveBeenCalledWith('p1_1', 2);
  });
});
