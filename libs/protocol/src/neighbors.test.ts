import { describe, expect, it } from 'vitest';
import {
  cityNeighborsRequestSchema,
  cityNeighborsResultSchema,
  gameRequestSchema,
  MAX_NEIGHBOR_TRUNK_LINES,
  MAX_NEIGHBOR_TRUNK_POINTS,
  MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
  neighborCitySummarySchema,
  neighborOverviewSchema,
  neighborTrunkLineSchema,
  neighborTrunkPointSchema,
  PROTOCOL_VERSION,
  type NeighborCitySummary,
  type NeighborOverview,
} from './index';

function buildNeighborCity(overrides: Partial<NeighborCitySummary> = {}): NeighborCitySummary {
  return {
    cityId: 'p_2_1',
    name: '明月湾',
    level: 3,
    avatarId: 7,
    protectedUntil: 1_700_259_200_000,
    trunkLines: [
      {
        kind: 'highway',
        points: [
          { x: 0, y: 128 },
          { x: 255, y: 128 },
        ],
      },
      {
        kind: 'rail',
        points: [
          { x: 64, y: 0 },
          { x: 64, y: 128 },
          { x: 128, y: 255 },
        ],
      },
    ],
    ...overrides,
  };
}

function buildNeighborOverview(overrides: Partial<NeighborOverview> = {}): NeighborOverview {
  return {
    edge: 'E',
    slotId: 'c_1_1_2',
    slotX: 1,
    slotY: 0,
    terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
    terrainCacheKey: 'c1_v1_c_1_1_2',
    terrainVersion: 1,
    status: 'occupied',
    city: buildNeighborCity(),
    ...overrides,
  };
}

describe('邻居概览协议 v5（neighbors.ts）', () => {
  it('导出邻居干线与折线点数上限常量并校验 city.neighbors 请求', () => {
    expect(MAX_NEIGHBOR_TRUNK_LINES).toBe(128);
    expect(MAX_NEIGHBOR_TRUNK_POINTS).toBe(256);
    expect(MAX_NEIGHBOR_TRUNK_TOTAL_POINTS).toBe(1024);

    const validReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'city.neighbors' as const,
      cityId: 'p_1_1',
    };
    expect(cityNeighborsRequestSchema.parse(validReq)).toEqual(validReq);
    expect(gameRequestSchema.parse(validReq)).toEqual(validReq);

    expect(cityNeighborsRequestSchema.safeParse({ ...validReq, cityId: '' }).success).toBe(false);
    expect(
      cityNeighborsRequestSchema.safeParse({ ...validReq, cityId: 'x'.repeat(129) }).success,
    ).toBe(false);
    expect(
      cityNeighborsRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.neighbors',
      }).success,
    ).toBe(false);
  });

  it('校验干线点坐标（0..255）与折线点数（2..256）边界', () => {
    expect(neighborTrunkPointSchema.parse({ x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    expect(neighborTrunkPointSchema.parse({ x: 255, y: 255 })).toEqual({ x: 255, y: 255 });
    expect(neighborTrunkPointSchema.safeParse({ x: -1, y: 0 }).success).toBe(false);
    expect(neighborTrunkPointSchema.safeParse({ x: 0, y: 256 }).success).toBe(false);
    expect(neighborTrunkPointSchema.safeParse({ x: 1.5, y: 0 }).success).toBe(false);

    const maxPoints = Array.from({ length: MAX_NEIGHBOR_TRUNK_POINTS }, (_, i) => ({
      x: i % 256,
      y: Math.floor(i / 256),
    }));
    expect(neighborTrunkLineSchema.safeParse({ kind: 'highway', points: maxPoints }).success).toBe(
      true,
    );
    expect(
      neighborTrunkLineSchema.safeParse({ kind: 'rail', points: [{ x: 1, y: 1 }] }).success,
    ).toBe(false);
    expect(
      neighborTrunkLineSchema.safeParse({
        kind: 'highway',
        points: [...maxPoints, { x: 255, y: 255 }],
      }).success,
    ).toBe(false);
    expect(
      neighborTrunkLineSchema.safeParse({
        kind: 'two_lane',
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
        ],
      }).success,
    ).toBe(false);
  });

  it('校验邻居城市摘要字段及干线数量上限（128）', () => {
    const validCity = buildNeighborCity();
    expect(neighborCitySummarySchema.parse(validCity)).toEqual(validCity);

    const maxLines = Array.from({ length: MAX_NEIGHBOR_TRUNK_LINES }, (_, i) => ({
      kind: 'highway' as const,
      points: [
        { x: 0, y: i % 256 },
        { x: 10, y: i % 256 },
      ],
    }));
    expect(
      neighborCitySummarySchema.safeParse(buildNeighborCity({ trunkLines: maxLines })).success,
    ).toBe(true);
    expect(
      neighborCitySummarySchema.safeParse(
        buildNeighborCity({
          trunkLines: [
            ...maxLines,
            {
              kind: 'rail',
              points: [
                { x: 0, y: 0 },
                { x: 1, y: 0 },
              ],
            },
          ],
        }),
      ).success,
    ).toBe(false);

    expect(neighborCitySummarySchema.safeParse(buildNeighborCity({ level: 0 })).success).toBe(
      false,
    );
    expect(neighborCitySummarySchema.safeParse(buildNeighborCity({ avatarId: 0 })).success).toBe(
      false,
    );
    expect(neighborCitySummarySchema.safeParse(buildNeighborCity({ avatarId: 13 })).success).toBe(
      false,
    );
    expect(neighborCitySummarySchema.safeParse(buildNeighborCity({ name: '' })).success).toBe(
      false,
    );
    expect(
      neighborCitySummarySchema.safeParse(buildNeighborCity({ protectedUntil: -1 })).success,
    ).toBe(false);

    const withSocial = buildNeighborCity({
      playerId: 'p_2',
      friendStatus: 'cooldown',
      friendCooldownDaysLeft: 5,
    });
    expect(neighborCitySummarySchema.parse(withSocial)).toEqual(withSocial);
    expect(neighborCitySummarySchema.safeParse(buildNeighborCity({ playerId: '' })).success).toBe(
      false,
    );
    expect(
      neighborCitySummarySchema.safeParse(buildNeighborCity({ friendCooldownDaysLeft: 0 })).success,
    ).toBe(false);
    expect(
      neighborCitySummarySchema.safeParse({
        ...validCity,
        friendStatus: 'blocked',
      }).success,
    ).toBe(false);
  });

  it('校验单城全部干线折线总点数不得超过 MAX_NEIGHBOR_TRUNK_TOTAL_POINTS（1024）', () => {
    const makeLine = (len: number, yBase: number) => ({
      kind: 'highway' as const,
      points: Array.from({ length: len }, (_, i) => ({ x: i % 256, y: yBase })),
    });

    // 4 条 × 256 点 = 1024 点，刚好在预算内
    const exactlyMax = [makeLine(256, 0), makeLine(256, 1), makeLine(256, 2), makeLine(256, 3)];
    expect(
      neighborCitySummarySchema.safeParse(buildNeighborCity({ trunkLines: exactlyMax })).success,
    ).toBe(true);

    // 3×256 + 255 + 2 = 1025 点，超总点数预算必须拒绝
    const overByOne = [
      makeLine(256, 0),
      makeLine(256, 1),
      makeLine(256, 2),
      makeLine(255, 3),
      makeLine(2, 4),
    ];
    expect(
      neighborCitySummarySchema.safeParse(buildNeighborCity({ trunkLines: overByOne })).success,
    ).toBe(false);
  });

  it('校验邻居项占用/空白一致性与响应最多 4 邻约束', () => {
    const occupied = buildNeighborOverview();
    const empty: NeighborOverview = {
      edge: 'S',
      slotId: 'c_1_1_5',
      slotX: 0,
      slotY: 1,
      terrainFileId: 'terrain/c1/v1/c_1_1_5.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_5',
      terrainVersion: 1,
      status: 'empty',
    };
    expect(neighborOverviewSchema.parse(occupied)).toEqual(occupied);
    expect(neighborOverviewSchema.parse(empty)).toEqual(empty);

    // 协议 v10 跨地区口岸邻居支持可选 gatewayId、regionId、regionName，并拒绝空字符串
    const crossRegionOccupied = buildNeighborOverview({
      gatewayId: 'gw_c_1_1_c_1_2',
      regionId: 'c_1_2',
      regionName: '临海地区',
    });
    expect(neighborOverviewSchema.parse(crossRegionOccupied)).toEqual(crossRegionOccupied);
    expect(neighborOverviewSchema.safeParse(buildNeighborOverview({ gatewayId: '' })).success).toBe(
      false,
    );
    expect(neighborOverviewSchema.safeParse(buildNeighborOverview({ regionId: '' })).success).toBe(
      false,
    );
    expect(
      neighborOverviewSchema.safeParse(buildNeighborOverview({ regionName: '' })).success,
    ).toBe(false);

    // 占用态缺少 city 或空白态携带 city 均必须拒绝
    expect(neighborOverviewSchema.safeParse({ ...occupied, city: undefined }).success).toBe(false);
    expect(neighborOverviewSchema.safeParse({ ...empty, city: buildNeighborCity() }).success).toBe(
      false,
    );
    expect(neighborOverviewSchema.safeParse({ ...empty, slotX: 4 }).success).toBe(false);
    expect(neighborOverviewSchema.safeParse({ ...empty, slotY: -1 }).success).toBe(false);
    expect(neighborOverviewSchema.safeParse({ ...empty, terrainVersion: 0 }).success).toBe(false);

    const fourNeighbors = (['N', 'E', 'S', 'W'] as const).map((edge, idx) => ({
      ...empty,
      edge,
      slotId: `c_1_1_${String(idx + 1)}`,
    }));
    const validRes = { serverTime: 1_700_000_000_000, neighbors: fourNeighbors };
    expect(cityNeighborsResultSchema.parse(validRes)).toEqual(validRes);

    expect(
      cityNeighborsResultSchema.safeParse({
        serverTime: 1_700_000_000_000,
        neighbors: [...fourNeighbors, empty],
      }).success,
    ).toBe(false);
    expect(cityNeighborsResultSchema.safeParse({ serverTime: -1, neighbors: [] }).success).toBe(
      false,
    );
  });
});
