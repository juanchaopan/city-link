import {
  cityCreateResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type CitySyncRequest,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  classifyRoadPath,
  CONFIG_VERSION,
  decodeVerifiedState,
  getBorderTileIndex,
  tileIndexOf,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { makeOrderedPairId } from '../../shared';
import { decodeTerrainView } from './terrain-cache';

const MS_PER_GAME_DAY =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour *
  BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay *
  1_000;

function emptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncReq(
  base: {
    cityId: string;
    sessionId: string;
    batchId: string;
    syncSeq: number;
    clientSentAt: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId: base.cityId,
    batchId: base.batchId,
    partIndex: 1,
    partCount: 1,
    sessionId: base.sessionId,
    syncSeq: base.syncSeq,
    configVersion: CONFIG_VERSION,
    clientSentAt: base.clientSentAt,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: emptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

async function setupPlayerCity(
  server: MemoryServer,
  openid: string,
  name: string,
): Promise<{ playerId: string; cityId: string; slotId: string; sessionId: string }> {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!enterRes.ok) throw new Error('enter failed');
  const playerId = enterResultSchema.parse(enterRes.data).playerId;
  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const previewRes = await server.call(
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!previewRes.ok) throw new Error('preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;
  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
    openid,
  );
  if (!createRes.ok) throw new Error('city.create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  return { playerId, cityId: created.city.cityId, slotId, sessionId: created.sessionId };
}

function buildStraightLineTiles(x0: number, y0: number, x1: number, y1: number): number[] {
  const tiles: number[] = [];
  let x = x0;
  let y = y0;
  tiles.push(tileIndexOf(x, y));
  while (x !== x1 || y !== y1) {
    if (x !== x1) x += x < x1 ? 1 : -1;
    if (y !== y1) y += y < y1 ? 1 : -1;
    tiles.push(tileIndexOf(x, y));
  }
  return tiles;
}

function buildStraightHighwaySegments(
  edgeA: 'N' | 'E' | 'S' | 'W',
  edgeB: 'N' | 'E' | 'S' | 'W',
  cellA: number,
  cellB: number,
): number[][] {
  const start = getBorderTileIndex(edgeA, cellA);
  const end = getBorderTileIndex(edgeB, cellB);
  const x0 = start % 256;
  const y0 = Math.floor(start / 256);
  const x1 = end % 256;
  const y1 = Math.floor(end / 256);
  if (x0 === x1 || y0 === y1) {
    return [buildStraightLineTiles(x0, y0, x1, y1)];
  }
  return [buildStraightLineTiles(x0, y0, x1, y0), buildStraightLineTiles(x1, y0, x1, y1)];
}

function findBuildableHighwayThroughPath(
  server: MemoryServer,
  slotId: string,
  edgeA: 'N' | 'E' | 'S' | 'W',
  edgeB: 'N' | 'E' | 'S' | 'W',
): { cellA: number; cellB: number; segments: number[][] } {
  const slot = server.database.slots.get(slotId);
  const terrainBytes = slot?.terrain_file_id
    ? server.database.terrainFiles.get(slot.terrain_file_id)
    : undefined;
  if (!terrainBytes) throw new Error('missing terrain');
  const terrain = decodeTerrainView(terrainBytes);
  for (let cellA = 10; cellA <= 245; cellA += 5) {
    for (let cellB = 10; cellB <= 245; cellB += 5) {
      const segments = buildStraightHighwaySegments(edgeA, edgeB, cellA, cellB);
      const allOk = segments.every(
        (tiles) =>
          classifyRoadPath({ tiles, grade: 'highway', elevated: false, terrain }, BALANCE_CONFIG_V1)
            .valid,
      );
      if (allOk) return { cellA, cellB, segments };
    }
  }
  throw new Error('no valid highway through path found');
}

describe('city.sync 货运完整闭环：穿城代价、settle_offset 下发 v11 与 CTVF 段 16、过路费入账', () => {
  it('按 settle_offset 推算最近结算游戏日，刷新 CTVF 段 16 最近 3 份 sale_caps 并返回完整 v11 regionResult', async () => {
    const clockOrigin = 1_700_000_000_000;
    let nowMs = clockOrigin;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupPlayerCity(server, 'openid-sync-v11', '星港市');

    // 设置本地区 settle_offset = 300s（5 分钟）
    const region = server.database.regions.get('c_1_1');
    if (region) region.settle_offset = 300;

    // 预置第 1、2、3、4 天 4 份 region_result，测试最近 3 份最大值滚动窗口
    const seedResult = (gameDate: number, regMilli: number, natMilli: number, forMilli: number) => {
      server.database.regionResults.set(`c_1_1_${String(gameDate)}`, {
        id: `c_1_1_${String(gameDate)}`,
        region_id: 'c_1_1',
        country_id: 'c_1',
        game_date: gameDate,
        per_city: {
          [a.cityId]: {
            sale_rates: { 'consumerGood:2': Math.min(1_000, regMilli + natMilli + forMilli) },
            tier_sale_rates: {
              'consumerGood:2': {
                regionalMilli: regMilli,
                nationalMilli: natMilli,
                foreignMilli: forMilli,
              },
            },
            by_port: [
              {
                portKey: 'riverPort:101',
                kind: 'riverPort',
                facilityId: 101,
                outboundUnits: 40,
                inboundUnits: 10,
                transitUnits: 5,
                tollAmount: 1_200,
              },
            ],
            transit_flows: [
              {
                fromPortKey: 'highway:p1',
                toPortKey: 'highway:p2',
                mode: 'highway',
                cargoUnits: 30,
                tollAmount: 1_200,
              },
            ],
            main_destinations: { consumerGood: '海外苍蓝国' },
            total_toll: 1_200,
            visitors_short: 120,
            visitors_long: 35,
            shoppers: 88,
          },
        },
        tier_average: {
          'consumerGood:2': { regionalMilli: 600, nationalMilli: 100, foreignMilli: 50 },
        },
        created_at: clockOrigin + gameDate * MS_PER_GAME_DAY,
      });
    };
    seedResult(1, 900, 0, 0);
    seedResult(2, 400, 100, 0);
    seedResult(3, 500, 100, 0);
    seedResult(4, 300, 100, 50);

    // 1. 第 1 天刚过 60s（尚未到本地区 settle_offset=300s）-> 不提前拉取 regionResult
    nowMs = clockOrigin + MS_PER_GAME_DAY + 60_000;
    const beforeOffset = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'b-before-offset',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
      'openid-sync-v11',
    );
    expect(beforeOffset.ok).toBe(true);
    if (!beforeOffset.ok) return;
    expect(citySyncResultSchema.parse(beforeOffset.data).regionResult).toBeUndefined();

    // 2. 跨过 settle_offset（+300s）-> 拉取第 1 天完整 v11 regionResult 并写入 CTVF 段 16
    nowMs = clockOrigin + MS_PER_GAME_DAY + 300_000;
    const syncDay1 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'b-day-1',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-sync-v11',
    );
    expect(syncDay1.ok).toBe(true);
    if (!syncDay1.ok) return;
    const d1 = citySyncResultSchema.parse(syncDay1.data);
    expect(d1.regionResult).toEqual({
      regionId: 'c_1_1',
      gameDate: 1,
      saleRates: { 'consumerGood:2': 900 },
      visitorsShort: 120,
      visitorsLong: 35,
      shoppers: 88,
      tierSaleRates: {
        'consumerGood:2': { regionalMilli: 900, nationalMilli: 0, foreignMilli: 0 },
      },
      tierAverage: {
        'consumerGood:2': { regionalMilli: 600, nationalMilli: 100, foreignMilli: 50 },
      },
      byPort: [
        {
          portKey: 'riverPort:101',
          kind: 'riverPort',
          facilityId: 101,
          outboundUnits: 40,
          inboundUnits: 10,
          transitUnits: 5,
          tollAmount: 1_200,
        },
      ],
      transitFlows: [
        {
          fromPortKey: 'highway:p1',
          toPortKey: 'highway:p2',
          mode: 'highway',
          cargoUnits: 30,
          tollAmount: 1_200,
        },
      ],
      mainDestinations: { consumerGood: '海外苍蓝国' },
    });

    // 3. 依次同步第 2、3、4 天：CTVF 段 16 只保留最近 3 份（第 2、3、4 天），
    //    第 1 天的 900 滑出窗口后 saleCaps.ratesMilli['consumerGood:2'] 应为 max(500, 600, 450) = 600
    for (const day of [2, 3, 4]) {
      nowMs = clockOrigin + day * MS_PER_GAME_DAY + 300_000;
      const syncRes = await server.call(
        makeSyncReq({
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: `b-day-${String(day)}`,
          syncSeq: day,
          clientSentAt: nowMs,
        }),
        'openid-sync-v11',
      );
      expect(syncRes.ok).toBe(true);
    }

    const verifiedFile = server.database.cities.get(a.cityId)?.verified_file;
    expect(verifiedFile).toBeTruthy();
    const verifiedBytes = verifiedFile ? await server.downloadCloudFile(verifiedFile) : null;
    expect(verifiedBytes).not.toBeNull();
    if (!verifiedBytes) return;
    const decoded = decodeVerifiedState(verifiedBytes);
    expect(decoded.saleCapHistory?.map((h) => h.gameDate)).toEqual([2, 3, 4]);
    expect(decoded.saleCaps).toEqual({
      latestRegionGameDate: 4,
      ratesMilli: { 'consumerGood:2': 600 },
    });

    // 4. C7: 同 batchId 重发（b-day-4）回放响应仍携带同一份完整 v11 regionResult
    const replayDay4 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'b-day-4',
        syncSeq: 4,
        clientSentAt: nowMs + 1_000,
      }),
      'openid-sync-v11',
    );
    expect(replayDay4.ok).toBe(true);
    if (!replayDay4.ok) return;
    const replayParsed = citySyncResultSchema.parse(replayDay4.data);
    expect(replayParsed.syncSeq).toBe(5);
    expect(replayParsed.regionResult).toEqual({
      regionId: 'c_1_1',
      gameDate: 4,
      saleRates: { 'consumerGood:2': 450 },
      visitorsShort: 120,
      visitorsLong: 35,
      shoppers: 88,
      tierSaleRates: {
        'consumerGood:2': { regionalMilli: 300, nationalMilli: 100, foreignMilli: 50 },
      },
      tierAverage: {
        'consumerGood:2': { regionalMilli: 600, nationalMilli: 100, foreignMilli: 50 },
      },
      byPort: [
        {
          portKey: 'riverPort:101',
          kind: 'riverPort',
          facilityId: 101,
          outboundUnits: 40,
          inboundUnits: 10,
          transitUnits: 5,
          tollAmount: 1_200,
        },
      ],
      transitFlows: [
        {
          fromPortKey: 'highway:p1',
          toPortKey: 'highway:p2',
          mode: 'highway',
          cargoUnits: 30,
          tollAmount: 1_200,
        },
      ],
      mainDestinations: { consumerGood: '海外苍蓝国' },
    });
  });

  it('过路费满 1 现实小时与重进游戏首次同步各触发一笔防重入账，未满 1 小时不重复入账', async () => {
    const clockOrigin = 1_700_000_000_000;
    let nowMs = clockOrigin;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupPlayerCity(server, 'openid-toll-loop', '关隘城');

    // 先做一次初始常规同步，推进 sync_seq = 1 且 last_sync_at > session_at
    nowMs += 120_000;
    const s1 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'toll-init',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
      'openid-toll-loop',
    );
    expect(s1.ok).toBe(true);

    // 20 分钟后结算写入过路费 3_500（距上次入账未满 1 小时，且非进入后首次同步）-> 暂不转入 credit
    const inbox = server.database.cityInboxes.get(a.cityId);
    if (!inbox) throw new Error('missing inbox');
    inbox.toll_pending = 3_500;
    inbox.toll_upto = 1;
    nowMs += 20 * 60_000;
    const s2 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'toll-early',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-toll-loop',
    );
    expect(s2.ok).toBe(true);
    expect(server.database.cityInboxes.get(a.cityId)?.toll_pending).toBe(3_500);
    expect(server.database.credits.has(`toll:${a.cityId}_1`)).toBe(false);

    // 再过 45 分钟（总计满 1 现实小时）-> 自动合一笔转入 credit 并清零 toll_pending
    nowMs += 45 * 60_000;
    const s3 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'toll-1h',
        syncSeq: 2,
        clientSentAt: nowMs,
      }),
      'openid-toll-loop',
    );
    expect(s3.ok).toBe(true);
    expect(server.database.cityInboxes.get(a.cityId)?.toll_pending).toBe(0);
    expect(server.database.credits.get(`toll:${a.cityId}_1`)?.amount).toBe(3_500);

    // 10 分钟后又有新一笔过路费 2_200（toll_upto = 2），玩家重进游戏（enter 更新 session_at）-> 首次同步立即入账
    inbox.toll_pending = 2_200;
    inbox.toll_upto = 2;
    nowMs += 10 * 60_000;
    const reEnter = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-toll-loop',
    );
    expect(reEnter.ok).toBe(true);
    if (!reEnter.ok) return;
    const newSessionId = enterResultSchema.parse(reEnter.data).sessionId ?? '';

    nowMs += 5_000;
    const s4 = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: newSessionId,
        batchId: 'toll-reenter',
        syncSeq: 3,
        clientSentAt: nowMs,
      }),
      'openid-toll-loop',
    );
    expect(s4.ok).toBe(true);
    expect(server.database.cityInboxes.get(a.cityId)?.toll_pending).toBe(0);
    expect(server.database.credits.get(`toll:${a.cityId}_2`)?.amount).toBe(2_200);
  });

  function seedMatchedHighwayBorderPair(
    server: ReturnType<typeof createMemoryServer>,
    slotId: string,
    cityId: string,
    neighborSlotId: string,
    cell: number,
  ): string {
    const pairId = makeOrderedPairId(slotId, neighborSlotId);
    const aIsA = slotId < neighborSlotId;
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: aIsA ? slotId : neighborSlotId,
      slot_b: aIsA ? neighborSlotId : slotId,
      region_a: 'c_1_1',
      region_b: 'c_1_1',
      city_a: aIsA ? cityId : 'neighbor_dummy',
      city_b: aIsA ? 'neighbor_dummy' : cityId,
      version: 1,
      ports: {
        highway: {
          cell,
          side_a: { head: 'highway', matched: true },
          side_b: { head: 'highway', matched: true },
        },
      },
    });
    return pairId;
  }

  function buildHighwaySyncPayload(hwSegments: readonly number[][], pair1: string, pair2: string) {
    return {
      changes: emptyChanges({
        roadsUpsert: hwSegments.map((tiles, idx) => ({
          id: 501 + idx,
          grade: 'highway' as const,
          elevated: false,
          tiles,
          length: tiles.length,
        })),
      }),
      summaryReport: {
        unmetDemand: {},
        throughRouteCongestion: [
          {
            fromPairId: pair1,
            fromKind: 'highway' as const,
            toPairId: pair2,
            toKind: 'highway' as const,
            factorMilli: 99_999,
          },
        ],
      },
    };
  }

  it('city.sync 在已核路网上计算穿城 baseCostBps 并与夹紧到 [1000, 5000] 的客户端拥堵系数合并写入 city_summary', async () => {
    const clockOrigin = 1_700_000_000_000;
    let nowMs = clockOrigin;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupPlayerCity(server, 'openid-tr-a', '中转城');

    const neighbors = await server.app.world.getRegionNeighborSlots(a.slotId);
    const [nb1, nb2] = neighbors;
    expect(nb1).toBeDefined();
    expect(nb2).toBeDefined();
    if (!nb1 || !nb2) return;

    const { cellA, cellB, segments } = findBuildableHighwayThroughPath(
      server,
      a.slotId,
      nb1.edge,
      nb2.edge,
    );
    const pair1 = seedMatchedHighwayBorderPair(server, a.slotId, a.cityId, nb1.slot.id, cellA);
    const pair2 = seedMatchedHighwayBorderPair(server, a.slotId, a.cityId, nb2.slot.id, cellB);

    const cityDoc = server.database.cities.get(a.cityId);
    if (cityDoc) {
      cityDoc.level = 7;
      cityDoc.money = 50_000_000;
    }
    nowMs += 120_000;
    const syncRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'tr-sync-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        buildHighwaySyncPayload(segments, pair1, pair2),
      ),
      'openid-tr-a',
    );
    expect(syncRes.ok).toBe(true);

    const summary = server.database.citySummaries.get(a.cityId);
    expect(summary?.through_routes).toHaveLength(1);
    const [orderedFrom, orderedTo] = pair1 < pair2 ? [pair1, pair2] : [pair2, pair1];
    const route = summary?.through_routes?.[0];
    expect(route).toMatchObject({
      fromPairId: orderedFrom,
      fromKind: 'highway',
      toPairId: orderedTo,
      toKind: 'highway',
      factorMilli: 5_000,
    });
    expect(route?.baseCostBps).toBeGreaterThanOrEqual(1_000);
    expect(route?.baseCostBps).toBeLessThanOrEqual(40_000);
  });
});
