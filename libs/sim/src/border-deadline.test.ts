import { describe, expect, it } from 'vitest';
import {
  checkConnectBorderAllowed,
  computeDeadlineStartAt,
  computeFreezeState,
  computeInitialDeadline,
  computeNextDueAtForPair,
  computeNextDueAtForPort,
  computeSavedRemainingOnConnect,
  computeUnfreezeDeadline,
  getRequiredConnectLevel,
  isConnectHeadAllowedForNeighbor,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  resolveCancelStubAction,
} from './border-deadline';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

describe('border-deadline: 所需等级与是否构成对着本侧的请求', () => {
  it('按通道类型与对侧线头形态返回 1 / 3 / 7 级', () => {
    expect(getRequiredConnectLevel('highway', 'highway')).toBe(1);
    expect(getRequiredConnectLevel('highway', 'ramp')).toBe(7);
    expect(getRequiredConnectLevel('rail', 'rail')).toBe(3);
    expect(getRequiredConnectLevel('rail', 'freight_station')).toBe(3);
  });

  it('isConnectHeadAllowedForNeighbor 禁止匝道接匝道与货运站接货运站', () => {
    expect(isConnectHeadAllowedForNeighbor('highway', 'ramp', 'highway')).toBe(true);
    expect(isConnectHeadAllowedForNeighbor('highway', 'highway', 'highway')).toBe(true);
    expect(isConnectHeadAllowedForNeighbor('highway', 'highway', 'ramp')).toBe(true);
    expect(isConnectHeadAllowedForNeighbor('highway', 'ramp', 'ramp')).toBe(false);
    expect(isConnectHeadAllowedForNeighbor('highway', 'ramp', 'none')).toBe(false);

    expect(isConnectHeadAllowedForNeighbor('rail', 'freight_station', 'rail')).toBe(true);
    expect(isConnectHeadAllowedForNeighbor('rail', 'rail', 'rail')).toBe(true);
    expect(isConnectHeadAllowedForNeighbor('rail', 'rail', 'freight_station')).toBe(true);
    expect(isConnectHeadAllowedForNeighbor('rail', 'freight_station', 'freight_station')).toBe(
      false,
    );
    expect(isConnectHeadAllowedForNeighbor('rail', 'freight_station', 'none')).toBe(false);
  });

  it('正确区分空白城市、线头请求、曾接好后的匝道/货运站请求与非请求', () => {
    expect(
      isNeighborRequestingUs({
        hasNeighborCity: false,
        neighborHead: 'highway',
        everConnected: true,
      }),
    ).toBe(false);
    expect(
      isNeighborRequestingUs({
        hasNeighborCity: true,
        neighborHead: 'highway',
        everConnected: false,
      }),
    ).toBe(true);
    expect(
      isNeighborRequestingUs({ hasNeighborCity: true, neighborHead: 'rail', everConnected: false }),
    ).toBe(true);
    expect(
      isNeighborRequestingUs({ hasNeighborCity: true, neighborHead: 'ramp', everConnected: false }),
    ).toBe(false);
    expect(
      isNeighborRequestingUs({ hasNeighborCity: true, neighborHead: 'ramp', everConnected: true }),
    ).toBe(true);
    expect(
      isNeighborRequestingUs({
        hasNeighborCity: true,
        neighborHead: 'freight_station',
        everConnected: false,
      }),
    ).toBe(false);
    expect(
      isNeighborRequestingUs({
        hasNeighborCity: true,
        neighborHead: 'freight_station',
        everConnected: true,
      }),
    ).toBe(true);
    expect(
      isNeighborRequestingUs({ hasNeighborCity: true, neighborHead: 'none', everConnected: true }),
    ).toBe(false);
  });
});

describe('border-deadline: 4 时刻期限起点与等待/排队状态', () => {
  const baseInput = {
    kind: 'rail' as const,
    neighborHead: 'rail' as const,
    since: 10 * DAY_MS,
    neighborHeadSince: 10 * DAY_MS,
    cityCreatedAt: 1 * DAY_MS,
    protectedUntil: 4 * DAY_MS,
    xpLevelAt: [1 * DAY_MS, 2 * DAY_MS, 6 * DAY_MS, 0, 0, 0, 0, 0, 0, 0],
    prevDeadlineClearedAt: null as number | null,
    hasOtherRunningPort: false,
    nowMs: 12 * DAY_MS,
  };

  it('缺少 3 级或 7 级经验里程碑时返回 waiting(level_3/level_7) 且 nextKnownAt 为 null', () => {
    expect(
      computeDeadlineStartAt({
        ...baseInput,
        xpLevelAt: [1 * DAY_MS, 2 * DAY_MS, 0, 0, 0, 0, 0, 0, 0, 0],
      }),
    ).toEqual({
      ready: false,
      state: 'waiting',
      startAt: null,
      requiredLevel: 3,
      waitingReason: 'level_3',
      nextKnownAt: null,
    });

    expect(
      computeDeadlineStartAt({
        ...baseInput,
        kind: 'highway',
        neighborHead: 'ramp',
      }),
    ).toEqual({
      ready: false,
      state: 'waiting',
      startAt: null,
      requiredLevel: 7,
      waitingReason: 'level_7',
      nextKnownAt: null,
    });
  });

  it('对侧线头施工中返回 stub_constructing，保护期内返回 protection，另有 running_port 返回 queued', () => {
    expect(
      computeDeadlineStartAt({
        ...baseInput,
        neighborHeadSince: 13 * DAY_MS,
        protectedUntil: 15 * DAY_MS,
      }),
    ).toEqual({
      ready: false,
      state: 'waiting',
      startAt: null,
      requiredLevel: 3,
      waitingReason: 'stub_constructing',
      nextKnownAt: 15 * DAY_MS,
    });

    expect(
      computeDeadlineStartAt({
        ...baseInput,
        protectedUntil: 14 * DAY_MS,
      }),
    ).toEqual({
      ready: false,
      state: 'waiting',
      startAt: null,
      requiredLevel: 3,
      waitingReason: 'protection',
      nextKnownAt: 14 * DAY_MS,
    });

    expect(
      computeDeadlineStartAt({
        ...baseInput,
        hasOtherRunningPort: true,
      }),
    ).toEqual({
      ready: false,
      state: 'queued',
      startAt: null,
      requiredLevel: 3,
      waitingReason: 'queued',
      nextKnownAt: null,
    });
  });

  it('4 项均满足时取 max(since, neighborHeadSince, protectedUntil, levelReachedAt, prevDeadlineClearedAt)', () => {
    // 1 级高速取 cityCreatedAt
    expect(
      computeDeadlineStartAt({
        ...baseInput,
        kind: 'highway',
        neighborHead: 'highway',
        since: 2 * DAY_MS,
        neighborHeadSince: 3 * DAY_MS,
        cityCreatedAt: 5 * DAY_MS,
        protectedUntil: 4 * DAY_MS,
        prevDeadlineClearedAt: null,
      }),
    ).toEqual({
      ready: true,
      state: 'running',
      startAt: 5 * DAY_MS,
      requiredLevel: 1,
      waitingReason: null,
      nextKnownAt: null,
    });

    // prevDeadlineClearedAt 最晚时取它
    expect(
      computeDeadlineStartAt({
        ...baseInput,
        prevDeadlineClearedAt: 11 * DAY_MS + 5 * HOUR_MS,
      }),
    ).toEqual({
      ready: true,
      state: 'running',
      startAt: 11 * DAY_MS + 5 * HOUR_MS,
      requiredLevel: 3,
      waitingReason: null,
      nextKnownAt: null,
    });
  });
});

describe('border-deadline: 7 天期限、1 天内再断沿用剩余、冻结、宽限与 next_due_at', () => {
  it('正常给 7 天；1 天内再断且有 lastRemaining 时沿用剩余；无 lastRemaining 或超 1 天仍给 7 天', () => {
    expect(
      computeInitialDeadline({
        startAt: 10 * DAY_MS,
        since: 10 * DAY_MS,
        lastMatchedAt: null,
        lastRemaining: null,
      }),
    ).toEqual({
      deadline: 17 * DAY_MS,
      durationMs: 7 * DAY_MS,
      reusedLastRemaining: false,
    });

    // 恰好 1 天内再断且有 lastRemaining → 沿用剩余
    expect(
      computeInitialDeadline({
        startAt: 11 * DAY_MS,
        since: 11 * DAY_MS,
        lastMatchedAt: 10 * DAY_MS,
        lastRemaining: 3 * DAY_MS + 12 * HOUR_MS,
      }),
    ).toEqual({
      deadline: 14 * DAY_MS + 12 * HOUR_MS,
      durationMs: 3 * DAY_MS + 12 * HOUR_MS,
      reusedLastRemaining: true,
    });

    // 1 天内再断但上次从未走过期限（lastRemaining === null）→ 给完整 7 天
    expect(
      computeInitialDeadline({
        startAt: 11 * DAY_MS,
        since: 11 * DAY_MS,
        lastMatchedAt: 10 * DAY_MS + 12 * HOUR_MS,
        lastRemaining: null,
      }),
    ).toEqual({
      deadline: 18 * DAY_MS,
      durationMs: 7 * DAY_MS,
      reusedLastRemaining: false,
    });

    // 超过 1 天（+1ms）再断 → 给完整 7 天
    expect(
      computeInitialDeadline({
        startAt: 11 * DAY_MS + 1,
        since: 11 * DAY_MS + 1,
        lastMatchedAt: 10 * DAY_MS,
        lastRemaining: 2 * DAY_MS,
      }),
    ).toEqual({
      deadline: 18 * DAY_MS + 1,
      durationMs: 7 * DAY_MS,
      reusedLastRemaining: false,
    });
  });

  it('冻结状态、取消恢复、接好记录 lastRemaining 与 1 小时宽限到期计算精确', () => {
    const runningFreeze = computeFreezeState({
      currentState: 'running',
      deadline: 17 * DAY_MS,
      connectFinish: 12 * DAY_MS + 600_000,
      nowMs: 12 * DAY_MS,
    });
    expect(runningFreeze).toEqual({
      state: 'frozen',
      remaining: 5 * DAY_MS,
      freezeUntil: 12 * DAY_MS + 600_000 + HOUR_MS,
      nextDueAt: 12 * DAY_MS + 600_000,
    });

    // 保护期提前接（原态 waiting）→ remaining 为 null
    const waitingFreeze = computeFreezeState({
      currentState: 'waiting',
      deadline: null,
      connectFinish: 2 * DAY_MS + 600_000,
      nowMs: 2 * DAY_MS,
    });
    expect(waitingFreeze.remaining).toBeNull();
    expect(waitingFreeze.freezeUntil).toBe(2 * DAY_MS + 600_000 + HOUR_MS);

    expect(computeUnfreezeDeadline(runningFreeze.remaining, 13 * DAY_MS)).toBe(18 * DAY_MS);
    expect(computeUnfreezeDeadline(null, 13 * DAY_MS)).toBe(20 * DAY_MS);

    expect(computeSavedRemainingOnConnect('running', 17 * DAY_MS, null, 15 * DAY_MS)).toBe(
      2 * DAY_MS,
    );
    expect(computeSavedRemainingOnConnect('frozen', null, 5 * DAY_MS, 15 * DAY_MS)).toBe(
      5 * DAY_MS,
    );
    expect(computeSavedRemainingOnConnect('waiting', null, null, 15 * DAY_MS)).toBeNull();

    expect(isDeadlineExpiredAfterGrace(17 * DAY_MS, 17 * DAY_MS + HOUR_MS - 1)).toBe(false);
    expect(isDeadlineExpiredAfterGrace(17 * DAY_MS, 17 * DAY_MS + HOUR_MS)).toBe(true);
  });

  it('正确计算单侧与整对 border_pair 的 next_due_at，以及撤销线头和接线允许判定', () => {
    expect(
      computeNextDueAtForPort({
        state: 'waiting',
        deadline: null,
        freezeUntil: null,
        connectFinish: null,
        waitingNextKnownAt: 5 * DAY_MS,
      }),
    ).toBe(5 * DAY_MS);
    expect(
      computeNextDueAtForPort({
        state: 'running',
        deadline: 10 * DAY_MS,
        freezeUntil: null,
        connectFinish: null,
      }),
    ).toBe(10 * DAY_MS + HOUR_MS);
    expect(
      computeNextDueAtForPort({
        state: 'frozen',
        deadline: null,
        freezeUntil: 8 * DAY_MS + HOUR_MS,
        connectFinish: 8 * DAY_MS,
      }),
    ).toBe(8 * DAY_MS);
    expect(
      computeNextDueAtForPort({
        state: 'queued',
        deadline: null,
        freezeUntil: null,
        connectFinish: null,
      }),
    ).toBeNull();

    expect(
      computeNextDueAtForPair({
        highway: {
          sideA: {
            state: 'running',
            deadline: 10 * DAY_MS,
            freezeUntil: null,
            connectFinish: null,
          },
          sideB: { state: 'connected', deadline: null, freezeUntil: null, connectFinish: null },
        },
        rail: {
          sideA: {
            state: 'frozen',
            deadline: null,
            freezeUntil: 7 * DAY_MS + HOUR_MS,
            connectFinish: 7 * DAY_MS,
          },
          sideB: { state: 'none', deadline: null, freezeUntil: null, connectFinish: null },
        },
      }),
    ).toBe(7 * DAY_MS);

    expect(computeNextDueAtForPair({})).toBeNull();

    expect(resolveCancelStubAction(null)).toBe('cancel_with_cooldown');
    expect(resolveCancelStubAction({ head: 'none', connectConstruction: null })).toBe(
      'cancel_with_cooldown',
    );
    expect(resolveCancelStubAction({ head: 'none', connectConstruction: 99 })).toBe('demolish');
    expect(resolveCancelStubAction({ head: 'ramp', connectConstruction: null })).toBe('demolish');

    expect(checkConnectBorderAllowed('running', null)).toBeNull();
    expect(checkConnectBorderAllowed('waiting', 'protection')).toBeNull();
    expect(checkConnectBorderAllowed('waiting', 'stub_constructing')).toBeNull();
    expect(checkConnectBorderAllowed('waiting', 'level_3')).toBe('LEVEL_REQUIRED');
    expect(checkConnectBorderAllowed('waiting', 'level_7')).toBe('LEVEL_REQUIRED');
    expect(checkConnectBorderAllowed('queued', 'queued')).toBe('QUEUED_CANNOT_CONNECT');
  });
});
