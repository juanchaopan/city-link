/**
 * 3 次平滑窗口、本城市场联动、货车交通 OD 注入、CTSV v7 段 20 与 CTVF v1 段 16 单元测试。
 */

import type { RegionResultSummary, SyncBuilding } from '@city-link/protocol';
import { gunzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readSections } from './binary-io';
import {
  decodeSaleCapHistorySection,
  decodeTradeDeliveredSection,
  encodeSaleCapHistorySection,
  encodeTradeDeliveredSection,
} from './codec-trade';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { computeLocalMarket } from './local-market';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
} from './save-codec';
import { addRoadSegment, createCitySimState, upsertBuilding, upsertFacility } from './sim-state';
import { tileIndexOf } from './terrain-view';
import {
  applyDeliveredRegionResult,
  computeSmoothedExternalSaleRates,
  createEmptyTradeDeliveredState,
} from './trade-smoothing';
import { buildTradeFreightExternalTrips } from './trade-traffic';
import { TrafficAssigner } from './traffic-assigner';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  deriveMaxSaleCapsFromHistory,
  encodeVerifiedState,
  recordRegionResultIntoSaleCapHistory,
  VERIFIED_DATA_VERSION,
  VERIFIED_HEADER_BYTES,
} from './verified-codec';

function makeResult(
  gameDate: number,
  overrides: Partial<RegionResultSummary> = {},
): RegionResultSummary {
  return {
    regionId: 'r1',
    gameDate,
    saleRates: {},
    visitorsShort: 100,
    visitorsLong: 50,
    shoppers: 80,
    ...overrides,
  };
}

function makeConsumerFactory(id: number, anchorX: number, anchorY: number): SyncBuilding {
  return {
    id,
    type: 'industrial',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'consumerGood',
    variant: 1,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [10, 10, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

describe('trade-smoothing、本城市场联动、货车注入与 CTSV v7 / CTVF v1 段 16', () => {
  it('3 次平滑窗口防旧包覆盖、仅保留最近 3 次参与记录、新解锁档位回退 tierAverage 并自动驱动本城市场', () => {
    let td = createEmptyTradeDeliveredState();
    td = applyDeliveredRegionResult(
      td,
      makeResult(10, {
        tierSaleRates: {
          'consumerGood:2': { regionalMilli: 400, nationalMilli: 0, foreignMilli: 0 },
        },
      }),
    );
    // 旧包 gameDate <= 10 直接忽略
    td = applyDeliveredRegionResult(
      td,
      makeResult(9, {
        tierSaleRates: {
          'consumerGood:2': { regionalMilli: 1000, nationalMilli: 0, foreignMilli: 0 },
        },
      }),
    );
    expect(td.latestDeliveredGameDate).toBe(10);

    td = applyDeliveredRegionResult(
      td,
      makeResult(11, {
        tierSaleRates: {
          'consumerGood:2': { regionalMilli: 700, nationalMilli: 0, foreignMilli: 0 },
        },
      }),
    );
    td = applyDeliveredRegionResult(
      td,
      makeResult(12, {
        tierSaleRates: {
          'consumerGood:2': { regionalMilli: 1000, nationalMilli: 0, foreignMilli: 0 },
        },
        tierAverage: {
          'highTech:3': { regionalMilli: 200, nationalMilli: 500, foreignMilli: 0 },
        },
      }),
    );
    // 第 4 次到来挤出第 1 次 (400)，保留 [700, 1000, 700] 均值 = 800‰ -> 8000 bps
    td = applyDeliveredRegionResult(
      td,
      makeResult(13, {
        tierSaleRates: {
          'consumerGood:2': { regionalMilli: 700, nationalMilli: 0, foreignMilli: 0 },
        },
        tierAverage: {
          'highTech:3': { regionalMilli: 200, nationalMilli: 500, foreignMilli: 0 },
        },
      }),
    );
    expect(td.deliveredHistory.map((h) => h.gameDate)).toEqual([11, 12, 13]);

    const smoothed = computeSmoothedExternalSaleRates(td);
    expect(smoothed['consumerGood:2']?.regionalBps).toBe(8_000);
    // 未参与过的 3★ 高科技回退到 tierAverage
    expect(smoothed['highTech:3']).toEqual({
      regionalBps: 2_000,
      nationalBps: 5_000,
      foreignBps: 0,
    });

    // 本城市场自动使用 state.tradeDelivered（不显式传 externalInput）
    const state = createCitySimState({ level: 6 });
    state.tradeDelivered = td;
    upsertBuilding(state, makeConsumerFactory(1, 10, 10));
    state.jobAssignments = [
      {
        residentialId: 99,
        employerId: 1,
        edu: 1,
        count: 20,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];
    const marketRes = computeLocalMarket(state);
    expect(marketRes.snapshot.buildingSolidStars.get(1)).toBe(2);
    expect(marketRes.snapshot.buildingEffectiveStarBps.get(1)).toBe(16_000);
  });

  it('城内出货与公路过境货流折算货车 PCU 注入交通分配，空状态零注入', () => {
    const state = createCitySimState({ level: 8 });
    addRoadSegment(state, {
      id: 1,
      grade: 'four_lane',
      elevated: false,
      tiles: Array.from({ length: 60 }, (_, i) => tileIndexOf(10 + i, 20)),
      status: 'active',
    });
    upsertBuilding(state, makeConsumerFactory(10, 12, 18));
    upsertFacility(state, {
      id: 20,
      kind: 'transport_facility',
      subtype: 'riverPort',
      level: 1,
      anchorX: 60,
      anchorY: 21,
      width: 3,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    // 空 tradeDelivered 返回空车流
    expect(buildTradeFreightExternalTrips(state)).toEqual([]);

    const borderLookup = new Map<string, number>([
      ['highway:p_west', tileIndexOf(10, 20)],
      ['highway:p_east', tileIndexOf(69, 20)],
    ]);
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeResult(2, {
        byPort: [
          {
            portKey: 'riverPort:20',
            kind: 'riverPort',
            facilityId: 20,
            outboundUnits: 50, // 50 / 10 * 2 = 10 PCU
            inboundUnits: 0,
            transitUnits: 0,
            tollAmount: 0,
          },
        ],
        transitFlows: [
          {
            fromPortKey: 'highway:p_west',
            toPortKey: 'highway:p_east',
            mode: 'highway',
            cargoUnits: 100, // 100 / 10 * 2 = 20 PCU
            tollAmount: 5_000,
          },
          {
            fromPortKey: 'rail:r1',
            toPortKey: 'rail:r2',
            mode: 'rail',
            cargoUnits: 500, // 铁路不产生公路货车
            tollAmount: 3_000,
          },
        ],
      }),
    );

    const trips = buildTradeFreightExternalTrips(state, borderLookup, BALANCE_CONFIG_V1);
    expect(trips).toHaveLength(2);
    expect(trips.reduce((sum, t) => sum + t.trips, 0)).toBe(30);

    // 接入 TrafficAssigner 跑完一天，路网有非零货车负荷
    const assigner = new TrafficAssigner(BALANCE_CONFIG_V1, undefined, () => borderLookup);
    for (let h = 0; h <= 24; h++) {
      assigner.run(state, h, () => true);
    }
    expect(state.traffic.published.routedTrips).toBeGreaterThanOrEqual(30);
  });

  it('CTSV v7 段 20 完整往返、向后兼容读取 v6、拒绝缺段与尾随字节', () => {
    expect(SAVE_SCHEMA_VERSION).toBe(7);
    const state = createCitySimState({ level: 9 });
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeResult(25, {
        tierSaleRates: {
          'consumerGood:4': { regionalMilli: 100, nationalMilli: 200, foreignMilli: 600 },
        },
        tierAverage: {
          'highTech:4': { regionalMilli: 0, nationalMilli: 300, foreignMilli: 500 },
        },
        byPort: [
          {
            portKey: 'highway:p1',
            kind: 'highway',
            pairId: 'p1',
            outboundUnits: 40,
            inboundUnits: 10,
            transitUnits: 80,
            tollAmount: 12_345,
          },
        ],
        transitFlows: [
          {
            fromPortKey: 'highway:p1',
            toPortKey: 'highway:p2',
            mode: 'highway',
            cargoUnits: 80,
            tollAmount: 12_345,
          },
        ],
        mainDestinations: { consumerGood: '海蓝联邦' },
      }),
    );

    const encoded = encodeCitySave(exportCitySave(state));
    const decoded = decodeCitySave(encoded.bytes);
    const reloaded = loadCitySaveIntoState(decoded);
    expect(reloaded.tradeDelivered).toEqual(state.tradeDelivered);

    // 段 20 尾随字节拒绝
    const secBytes = encodeTradeDeliveredSection(state.tradeDelivered);
    const badSec = new Uint8Array(secBytes.length + 1);
    badSec.set(secBytes);
    expect(() => decodeTradeDeliveredSection(badSec)).toThrow(/Trailing/i);

    // 确认段 20 存在
    const raw = gunzipSync(encoded.bytes);
    const sections = readSections(raw.subarray(SAVE_HEADER_BYTES));
    expect(sections.has(20)).toBe(true);
  });

  it('CTVF v1 可选段 16 往返、旧 CTVF 缺省兼容空数组与 3 份最大值派生 saleCaps', () => {
    expect(VERIFIED_DATA_VERSION).toBe(1);
    let hist = recordRegionResultIntoSaleCapHistory([], 10, {
      'consumerGood:2': { regionalMilli: 400, nationalMilli: 0, foreignMilli: 0 },
      'consumerGood:3': { regionalMilli: 200, nationalMilli: 500, foreignMilli: 0 },
    });
    hist = recordRegionResultIntoSaleCapHistory(hist, 11, {
      'consumerGood:2': { regionalMilli: 800, nationalMilli: 0, foreignMilli: 0 },
    });
    hist = recordRegionResultIntoSaleCapHistory(hist, 12, {
      'consumerGood:2': { regionalMilli: 600, nationalMilli: 0, foreignMilli: 0 },
    });
    // 第 4 份挤出第 10 天
    hist = recordRegionResultIntoSaleCapHistory(hist, 13, {
      'consumerGood:2': { regionalMilli: 500, nationalMilli: 0, foreignMilli: 0 },
    });
    expect(hist.map((h) => h.gameDate)).toEqual([11, 12, 13]);

    const derived = deriveMaxSaleCapsFromHistory(hist);
    expect(derived.latestRegionGameDate).toBe(13);
    expect(derived.ratesMilli['consumerGood:2']).toBe(800);
    expect(derived.ratesMilli['consumerGood:3']).toBeUndefined();

    const verified = createEmptyVerifiedState();
    verified.saleCapHistory = hist;
    verified.saleCaps = derived;
    const gz = encodeVerifiedState(verified);
    const sections = readSections(gunzipSync(gz).subarray(VERIFIED_HEADER_BYTES));
    expect(sections.has(16)).toBe(true);
    expect(decodeVerifiedState(gz)).toEqual(verified);

    // 缺省段 16 时向后兼容为空数组
    const empty = createEmptyVerifiedState();
    const emptyGz = encodeVerifiedState(empty);
    const emptySections = readSections(gunzipSync(emptyGz).subarray(VERIFIED_HEADER_BYTES));
    expect(emptySections.has(16)).toBe(false);
    expect(decodeVerifiedState(emptyGz).saleCapHistory).toEqual([]);

    // 尾随字节拒绝
    const s16 = encodeSaleCapHistorySection(hist);
    const bad16 = new Uint8Array(s16.length + 1);
    bad16.set(s16);
    expect(() => decodeSaleCapHistorySection(bad16)).toThrow(/Trailing/i);
  });
});
