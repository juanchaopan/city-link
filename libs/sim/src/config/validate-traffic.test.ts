import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './balance-v1';
import type { ValidationIssue } from './types';
import { validateBalanceConfig } from './validate-schema';

interface RawTraffic {
  trafficZoneSize: unknown;
  doorToDoorMaxOrigins: unknown;
  rewardBuildingDailyTrips: Record<string, unknown>;
}

function issuesAfter(mutate: (traffic: RawTraffic) => void): readonly ValidationIssue[] {
  const raw = JSON.parse(JSON.stringify(BALANCE_CONFIG_V1)) as { traffic: RawTraffic };
  mutate(raw.traffic);
  return validateBalanceConfig(raw).issues;
}

describe('交通分组校验', () => {
  it('默认配置把 256 格的地图分成 64 个大区，并给三种奖励建筑配了附加车次', () => {
    const { traffic, map } = BALANCE_CONFIG_V1;
    expect(traffic.trafficZoneSize).toBe(32);
    const zonesPerSide = map.terrain.mapSize / traffic.trafficZoneSize;
    expect(zonesPerSide * zonesPerSide).toBe(64);
    expect(traffic.rewardBuildingDailyTrips).toEqual({
      stadium: 800,
      university: 1_200,
      convention_center: 2_400,
    });
    expect(issuesAfter(() => undefined)).toEqual([]);
  });

  it('大区边长不能把地图分成 64 个大区时报错', () => {
    expect(
      issuesAfter((traffic) => {
        traffic.trafficZoneSize = 16;
      }),
    ).toContainEqual(
      expect.objectContaining({ path: 'traffic.trafficZoneSize', code: 'CONSTRAINT' }),
    );
  });

  it('逐户找路的起点数可以是 0，为负数时报错', () => {
    const issuesWith = (value: number): readonly ValidationIssue[] =>
      issuesAfter((traffic) => {
        traffic.doorToDoorMaxOrigins = value;
      });
    expect(issuesWith(0)).toEqual([]);
    expect(issuesWith(-1)).toContainEqual(
      expect.objectContaining({ path: 'traffic.doorToDoorMaxOrigins', code: 'RANGE' }),
    );
  });

  it('附加车次缺少、越界或给了没有车流副作用的建筑时报错', () => {
    expect(
      issuesAfter((traffic) => {
        delete traffic.rewardBuildingDailyTrips.stadium;
      }),
    ).toContainEqual(
      expect.objectContaining({ path: 'traffic.rewardBuildingDailyTrips.stadium', code: 'TYPE' }),
    );
    expect(
      issuesAfter((traffic) => {
        traffic.rewardBuildingDailyTrips.university = 0;
      }),
    ).toContainEqual(
      expect.objectContaining({
        path: 'traffic.rewardBuildingDailyTrips.university',
        code: 'RANGE',
      }),
    );
    expect(
      issuesAfter((traffic) => {
        traffic.rewardBuildingDailyTrips.central_park = 100;
      }),
    ).toContainEqual(
      expect.objectContaining({
        path: 'traffic.rewardBuildingDailyTrips.central_park',
        code: 'CONSTRAINT',
      }),
    );
  });
});
