import { describe, expect, it } from 'vitest';
import {
  borderCellRangeSchema,
  borderCheckEdgeBlockReasonSchema,
  borderCheckEdgeRequestSchema,
  borderCheckEdgeResultSchema,
  borderListRequestSchema,
  borderListResultSchema,
  borderPairViewSchema,
  borderPortSideViewSchema,
  borderPortStateSchema,
  borderPortViewSchema,
  borderPortWaitingReasonSchema,
  borderSideSchema,
  gameRequestSchema,
  immediateOpReasonCodeSchema,
  MAX_BORDER_CELL_RANGES,
  MAX_BORDER_PAIRS,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  runningPortRefSchema,
  type BorderPairView,
  type BorderPortSideView,
  type BorderPortView,
} from './index';

function buildSideView(overrides: Partial<BorderPortSideView> = {}): BorderPortSideView {
  return {
    head: 'highway',
    headSince: 1_700_000_000_000,
    matched: true,
    since: null,
    lastMatchedAt: 1_700_000_010_000,
    state: 'connected',
    waitingReason: null,
    deadline: null,
    freezeUntil: null,
    remaining: null,
    connectConstruction: null,
    connectFinish: null,
    cancelledConstruction: null,
    cooldownUntil: null,
    ...overrides,
  };
}

function buildPortView(overrides: Partial<BorderPortView> = {}): BorderPortView {
  return {
    cell: 128,
    everConnected: true,
    ourSide: buildSideView(),
    neighborSide: buildSideView({ head: 'ramp' }),
    dailyFreight: 0,
    dailyToll: 0,
    ...overrides,
  };
}

function buildPairView(overrides: Partial<BorderPairView> = {}): BorderPairView {
  return {
    pairId: 'c_1_1_1_c_1_1_2',
    edge: 'E',
    ourSide: 'a',
    neighborSlotId: 'c_1_1_2',
    neighborCityId: 'p_2_1',
    neighborName: '临江城',
    neighborAvatarId: 3,
    neighborProtectedUntil: 1_700_259_200_000,
    gatewayId: null,
    neighborRegionId: null,
    neighborRegionName: null,
    version: 2,
    ports: {
      highway: buildPortView(),
    },
    ...overrides,
  };
}

describe('边界接口协议 v10（border.ts）', () => {
  it('导出边界枚举与上限常量并校验 runningPortRefSchema', () => {
    expect(MAX_BORDER_PAIRS).toBe(4);
    expect(MAX_BORDER_CELL_RANGES).toBe(128);
    expect(borderSideSchema.options).toEqual(['a', 'b']);
    expect(borderPortStateSchema.options).toEqual([
      'none',
      'waiting',
      'queued',
      'running',
      'frozen',
      'connected',
    ]);
    expect(borderPortWaitingReasonSchema.options).toEqual([
      'protection',
      'level_3',
      'level_7',
      'queued',
      'stub_constructing',
    ]);

    const ref = { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway' as const, side: 'a' as const };
    expect(runningPortRefSchema.parse(ref)).toEqual(ref);
    expect(runningPortRefSchema.safeParse({ ...ref, pairId: '' }).success).toBe(false);
    expect(runningPortRefSchema.safeParse({ ...ref, side: 'c' }).success).toBe(false);
    expect(runningPortRefSchema.safeParse({ ...ref, kind: 'metro' }).success).toBe(false);
  });

  it('校验 border.list 请求（含 v9 兼容与非法边界拒绝）与响应结构', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'border.list' as const,
      cityId: 'p_1_1',
    };
    expect(borderListRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse({ ...req, protocolVersion: MIN_PROTOCOL_VERSION })).toEqual({
      ...req,
      protocolVersion: MIN_PROTOCOL_VERSION,
    });

    for (const badReq of [
      { ...req, cityId: '' },
      { ...req, cityId: 'c'.repeat(129) },
      { protocolVersion: PROTOCOL_VERSION, action: 'border.list' },
    ]) {
      expect(borderListRequestSchema.safeParse(badReq).success).toBe(false);
    }

    const waitingSide = buildSideView({
      head: 'none',
      headSince: null,
      matched: false,
      since: 1_700_000_000_000,
      lastMatchedAt: null,
      state: 'waiting',
      waitingReason: 'protection',
    });
    const frozenSide = buildSideView({
      head: 'freight_station',
      matched: false,
      state: 'frozen',
      waitingReason: undefined,
      deadline: 1_700_604_800_000,
      freezeUntil: 1_700_007_200_000,
      remaining: 500_000_000,
      connectConstruction: 401,
      connectFinish: 1_700_003_600_000,
      cancelledConstruction: 399,
      cooldownUntil: 1_700_259_200_000,
    });
    expect(borderPortSideViewSchema.parse(waitingSide)).toEqual(waitingSide);
    expect(borderPortSideViewSchema.parse(frozenSide)).toEqual(frozenSide);

    // 跨地区口岸与空白邻居 pair 均可合法解析
    const gatewayPair = buildPairView({
      pairId: 'c_1_1_4_c_1_2_1',
      edge: 'E',
      ourSide: 'a',
      neighborSlotId: 'c_1_2_1',
      neighborCityId: null,
      neighborName: null,
      neighborAvatarId: null,
      neighborProtectedUntil: null,
      gatewayId: 'gw_1_2',
      neighborRegionId: 'c_1_2',
      neighborRegionName: '海湾地区',
      ports: {
        highway: buildPortView({ cell: 4, ourSide: waitingSide }),
        rail: buildPortView({ cell: 251, ourSide: frozenSide, everConnected: false }),
      },
    });
    expect(borderPairViewSchema.parse(gatewayPair)).toEqual(gatewayPair);

    const listRes = {
      serverTime: 1_700_000_000_000,
      portsVersion: 5,
      runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway' as const, side: 'a' as const },
      pairs: [buildPairView(), gatewayPair],
    };
    expect(borderListResultSchema.parse(listRes)).toEqual(listRes);
    expect(borderListResultSchema.parse({ ...listRes, runningPort: null, pairs: [] })).toEqual({
      ...listRes,
      runningPort: null,
      pairs: [],
    });

    // 非法边界拒绝：格号越界、施工单号非正整数、头像越界、pair 超过 4 个、空名称
    expect(borderPortViewSchema.safeParse(buildPortView({ cell: -1 })).success).toBe(false);
    expect(borderPortViewSchema.safeParse(buildPortView({ cell: 256 })).success).toBe(false);
    expect(borderPortViewSchema.safeParse(buildPortView({ dailyFreight: -1 })).success).toBe(false);
    expect(
      borderPortSideViewSchema.safeParse(buildSideView({ connectConstruction: 0 })).success,
    ).toBe(false);
    expect(
      borderPortSideViewSchema.safeParse(buildSideView({ cancelledConstruction: 0 })).success,
    ).toBe(false);
    expect(
      borderPortSideViewSchema.safeParse(buildSideView({ waitingReason: 'unknown' as 'queued' }))
        .success,
    ).toBe(false);
    expect(borderPairViewSchema.safeParse(buildPairView({ neighborAvatarId: 0 })).success).toBe(
      false,
    );
    expect(borderPairViewSchema.safeParse(buildPairView({ neighborAvatarId: 13 })).success).toBe(
      false,
    );
    expect(borderPairViewSchema.safeParse(buildPairView({ neighborName: '' })).success).toBe(false);
    const fivePairs = Array.from({ length: MAX_BORDER_PAIRS + 1 }, (_, i) =>
      buildPairView({ pairId: `pair_${String(i)}` }),
    );
    expect(borderListResultSchema.safeParse({ ...listRes, pairs: fivePairs }).success).toBe(false);
  });

  it('校验 border.checkEdge 请求、可建格区间与全部拒绝原因', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'border.checkEdge' as const,
      cityId: 'p_1_1',
      edge: 'N' as const,
      kind: 'rail' as const,
    };
    expect(borderCheckEdgeRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);

    for (const badReq of [
      { ...req, cityId: '' },
      { ...req, edge: 'NE' },
      { ...req, kind: 'bus' },
    ]) {
      expect(borderCheckEdgeRequestSchema.safeParse(badReq).success).toBe(false);
    }

    // 拒绝原因应包含全部 ImmediateOpReasonCode 与 NO_NEIGHBOR
    expect(borderCheckEdgeBlockReasonSchema.options).toEqual([
      ...immediateOpReasonCodeSchema.options,
      'NO_NEIGHBOR',
    ]);

    // 区间边界：单格闭区间允许，start > end 或越界 0..255 拒绝
    expect(borderCellRangeSchema.parse({ start: 4, end: 251 })).toEqual({ start: 4, end: 251 });
    expect(borderCellRangeSchema.parse({ start: 0, end: 0 })).toEqual({ start: 0, end: 0 });
    expect(borderCellRangeSchema.parse({ start: 255, end: 255 })).toEqual({ start: 255, end: 255 });
    expect(borderCellRangeSchema.safeParse({ start: 20, end: 19 }).success).toBe(false);
    expect(borderCellRangeSchema.safeParse({ start: -1, end: 10 }).success).toBe(false);
    expect(borderCellRangeSchema.safeParse({ start: 10, end: 256 }).success).toBe(false);

    const allowedRes = {
      serverTime: 1_700_000_000_000,
      edge: 'N' as const,
      kind: 'rail' as const,
      pairId: 'c_1_1_1_c_1_1_5',
      allowed: true,
      neighborProtectedUntil: null,
      allowedCellRanges: [
        { start: 4, end: 119 },
        { start: 136, end: 251 },
      ],
    };
    expect(borderCheckEdgeResultSchema.parse(allowedRes)).toEqual(allowedRes);

    const blockedRes = {
      serverTime: 1_700_000_000_000,
      edge: 'W' as const,
      kind: 'highway' as const,
      pairId: null,
      allowed: false,
      blockReason: 'NO_NEIGHBOR' as const,
      cooldownDaysLeft: 2,
      existingCell: 120,
      neighborProtectedUntil: 1_700_259_200_000,
      allowedCellRanges: [],
    };
    expect(borderCheckEdgeResultSchema.parse(blockedRes)).toEqual(blockedRes);

    expect(
      borderCheckEdgeResultSchema.safeParse({ ...blockedRes, existingCell: 256 }).success,
    ).toBe(false);
    expect(
      borderCheckEdgeResultSchema.safeParse({ ...blockedRes, cooldownDaysLeft: -1 }).success,
    ).toBe(false);
    expect(
      borderCheckEdgeResultSchema.safeParse({
        ...allowedRes,
        allowedCellRanges: Array.from({ length: MAX_BORDER_CELL_RANGES + 1 }, (_, i) => ({
          start: i,
          end: i,
        })),
      }).success,
    ).toBe(false);
  });
});
