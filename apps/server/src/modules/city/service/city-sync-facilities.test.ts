import {
  cityCreateResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type BudgetByService,
  type CitySyncRequest,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  BPS_SCALE,
  CONFIG_VERSION,
  decodeVerifiedState,
  floorDiv,
  mulDivFloor,
  TERRAIN_SURFACE,
  tileIndexOf,
} from '@city-link/sim';
import {
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
} from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { SlotClimateCache } from './terrain-cache';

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
    protocolVersion?: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: base.protocolVersion ?? PROTOCOL_VERSION,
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

function buildFacilityTestTerrainBytes(): Uint8Array {
  const stride = MAP_SIZE + 1;
  const heights = new Uint8Array(stride * stride);
  const surface = new Uint8Array(MAP_SIZE * MAP_SIZE);
  surface.fill(TERRAIN_SURFACE.LAND);

  // 丘陵 h=1：x=40..50, y=10..20（风电合法）
  for (let vy = 10; vy <= 21; vy++) {
    for (let vx = 40; vx <= 51; vx++) {
      heights[vy * stride + vx] = 1;
    }
  }
  // 河流：x=100..102, y=10..30（水厂紧邻 x=98..99 合法）
  for (let y = 10; y <= 30; y++) {
    for (let x = 100; x <= 102; x++) {
      surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.RIVER;
    }
  }
  // 湖泊：x=120..126, y=10..16（湖畔古镇紧邻 x=114..119 合法）
  for (let y = 10; y <= 16; y++) {
    for (let x = 120; x <= 126; x++) {
      surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.LAKE;
    }
  }

  const data: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 101,
      salt: 1,
      terrainScore: 8500,
      mineralArea: 100,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights,
    surface,
    navigableBits: new Uint8Array((MAP_SIZE * MAP_SIZE) / 8),
    edgeBuildableBits: new Uint8Array((MAP_SIZE * 4) / 8),
  };
  return encodeTerrain(data);
}

function mustPresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

async function createCity(server: MemoryServer, openid: string, name: string) {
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
  if (!previewRes.ok) throw new Error('slot.preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;

  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
    openid,
  );
  if (!createRes.ok) throw new Error('city.create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  const slotDoc = mustPresent(server.database.slots.get(slotId), 'slot');
  const terrainFileId = mustPresent(slotDoc.terrain_file_id, 'terrain_file_id');
  server.database.terrainFiles.set(terrainFileId, buildFacilityTestTerrainBytes());
  return { playerId, cityId: created.city.cityId, slotId, sessionId: created.sessionId };
}

describe('city.sync 设施气候地形核验、budgetByService 持久化与 city_summary 联动（#32）', () => {
  it('budgetByService 原子持久化并作用于下次同步与离线维护费；上一版协议缺省时沿用已存预算', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-budget';
    const c = await createCity(server, openid, '预算城');

    const cityDoc = mustPresent(server.database.cities.get(c.cityId), 'city');
    cityDoc.level = 4;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const roadCost = 4 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const zoneCost = 4 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low;
    const highBudget: BudgetByService = {
      police: 'high',
      fire: 'normal',
      hospital: 'low',
      school: 'high',
    };

    // 第 1 次同步：铺贴路派出所 + 住宅（16 人）并将警察预算设为 high（130%）
    nowMs += 60_000;
    const sync1 = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-budget-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -(policeCost + roadCost + zoneCost),
          expenseReported: policeCost + roadCost + zoneCost,
          budgetByService: highBudget,
          changes: emptyChanges({
            zonePatches: [
              { start: tileIndexOf(10, 13), count: 2, zone: 'residential', densityCap: 'low' },
              { start: tileIndexOf(10, 14), count: 2, zone: 'residential', densityCap: 'low' },
            ],
            roadsUpsert: [
              {
                id: 1,
                grade: 'two_lane',
                elevated: false,
                tiles: [
                  tileIndexOf(10, 12),
                  tileIndexOf(11, 12),
                  tileIndexOf(12, 12),
                  tileIndexOf(13, 12),
                ],
                length: 4,
              },
            ],
            buildingsUpsert: [
              {
                id: 10,
                type: 'residential',
                anchorX: 10,
                anchorY: 13,
                width: 2,
                depth: 2,
                doorRoadId: 1,
                category: 'residential',
                variant: 0,
                styleSeed: 1,
                growthCount: 1,
                density: 'low',
                stars: 1,
                residentsByEdu: [16, 0, 0, 0],
                jobsByStars: [0, 0, 0, 0],
                status: 'active',
                statusSince: nowMs,
              },
            ],
            objectsUpsert: [
              {
                id: 50,
                kind: 'public_service',
                subtype: 'policeStation',
                level: 1,
                anchorX: 10,
                anchorY: 10,
                width: 2,
                depth: 2,
                status: 'active',
                startedAt: nowMs - 60_000,
                finishAt: nowMs - 30_000,
              },
            ],
          }),
        },
      ),
      openid,
    );
    expect(sync1.ok).toBe(true);

    const after1 = mustPresent(server.database.cities.get(c.cityId), 'cityAfter1');
    expect(after1.budget_by_service).toEqual(highBudget);

    // 核对已核状态每小时维护费下限包含：道路 + (派出所固定费 + 16 人覆盖费) × 130%
    const vf1 = decodeVerifiedState(
      mustPresent(
        server.database.verifiedFiles.get(mustPresent(after1.verified_file, 'vf1')),
        'vf1Bytes',
      ),
    );
    const pubPolice = BALANCE_CONFIG_V1.money.publicServices.policeStation;
    const roadDaily = 4 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance;
    const policeHighDaily = mulDivFloor(
      pubPolice.fixedDailyMaintenance + 16 * pubPolice.perCoveredPopDailyMaintenance,
      BALANCE_CONFIG_V1.money.budgetMaintMultipliersBps.high,
      BPS_SCALE,
    );
    const expectedHighHourly = floorDiv(
      roadDaily + policeHighDaily,
      BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay,
    );
    expect(vf1.totals.hourlyMaintenanceFloor).toBe(expectedHighHourly);

    // 第 2 次同步（最低兼容协议版本，省略 budgetByService）：沿用已持久化 highBudget
    nowMs += 60_000;
    const sync2 = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-previous-protocol-2',
          syncSeq: 1,
          clientSentAt: nowMs,
          protocolVersion: MIN_PROTOCOL_VERSION,
        },
        {
          moneyDelta: -expectedHighHourly,
          expenseReported: expectedHighHourly,
        },
      ),
      openid,
    );
    expect(sync2.ok).toBe(true);
    const after2 = mustPresent(server.database.cities.get(c.cityId), 'cityAfter2');
    expect(after2.budget_by_service).toEqual(highBudget);

    // 第 3 次同步（跨 20 分钟离线门槛，切到 low 档预算）：
    // 离线账单严格按离开时的 high 档预算核算（不得被重连上报的新 low 预算追溯降费），
    // 新 low 档预算持久化后仅作用于本次同步后的在线阶段与后续同步。
    const lowBudget: BudgetByService = {
      police: 'low',
      fire: 'low',
      hospital: 'low',
      school: 'low',
    };
    nowMs += 20 * 60_000; // 20 游戏小时
    const sync3 = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-offline-low',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          budgetByService: lowBudget,
        },
      ),
      openid,
    );
    expect(sync3.ok).toBe(true);
    if (!sync3.ok) return;
    const res3 = citySyncResultSchema.parse(sync3.data);
    expect(res3.offlineClaim?.maintenance).toBe(expectedHighHourly * 20);
    const after3 = mustPresent(server.database.cities.get(c.cityId), 'cityAfter3');
    expect(after3.budget_by_service).toEqual(lowBudget);

    const policeLowDaily = mulDivFloor(
      pubPolice.fixedDailyMaintenance + 16 * pubPolice.perCoveredPopDailyMaintenance,
      BALANCE_CONFIG_V1.money.budgetMaintMultipliersBps.low,
      BPS_SCALE,
    );
    const expectedLowHourly = floorDiv(
      roadDaily + policeLowDaily,
      BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay,
    );
    const vf3 = decodeVerifiedState(
      mustPresent(
        server.database.verifiedFiles.get(mustPresent(after3.verified_file, 'vf3')),
        'vf3Bytes',
      ),
    );
    expect(vf3.totals.hourlyMaintenanceFloor).toBe(expectedLowHourly);

    // 第 4 次同步（再次跨 20 分钟离线）：此时离开时已持久化 lowBudget，离线账单按 low 档核算
    nowMs += 20 * 60_000;
    const sync4 = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-offline-after-low',
          syncSeq: 3,
          clientSentAt: nowMs,
        },
        {},
      ),
      openid,
    );
    expect(sync4.ok).toBe(true);
    if (!sync4.ok) return;
    const res4 = citySyncResultSchema.parse(sync4.data);
    expect(res4.offlineClaim?.maintenance).toBe(expectedLowHourly * 20);
  });

  it('服务端按 slot.climate 与地形缓存拦截错气候奖励建筑与非法地形水厂/风电/中央公园，并派生 city_summary.reward_attraction', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-fac-climate-terrain';
    const c = await createCity(server, openid, '气候地形城');

    const cityDoc = mustPresent(server.database.cities.get(c.cityId), 'city');
    cityDoc.level = 10;
    const regionDoc = mustPresent(server.database.regions.get(cityDoc.region_id), 'region');
    regionDoc.climate = 'temperate';

    // 先铺一段路在 (10, 50)，让压在上面的中央公园被判占用
    nowMs += 60_000;
    const prepRes = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-prep-road',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 1,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(10, 50), tileIndexOf(11, 50)],
                length: 2,
              },
            ],
          }),
        },
      ),
      openid,
    );
    expect(prepRes.ok).toBe(true);

    // 同批上报 4 个非法设施 + 5 个合法设施（覆盖水厂、丘陵风电、纯空地中央公园、温和气候花海公园与湖畔古镇）
    const reward5To7Ms = BALANCE_CONFIG_V1.time.constructionSec.rewardLevel5To7 * 1_000;
    const reward8To10Ms = BALANCE_CONFIG_V1.time.constructionSec.rewardLevel8To10 * 1_000;
    nowMs += reward5To7Ms;
    const syncRes = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-mixed-facilities',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            objectsUpsert: [
              // 非法 1：错气候冰雪大世界（cold != temperate）
              {
                id: 101,
                kind: 'reward_building',
                subtype: 'ice_world',
                level: 1,
                anchorX: 5,
                anchorY: 5,
                width: 4,
                depth: 4,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + reward5To7Ms,
              },
              // 非法 2：内陆不临水水厂
              {
                id: 102,
                kind: 'utility_plant',
                subtype: 'waterPlant',
                level: 1,
                anchorX: 20,
                anchorY: 20,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 60_000,
              },
              // 非法 3：低平内陆风电
              {
                id: 103,
                kind: 'utility_plant',
                subtype: 'windPowerPlant',
                level: 1,
                anchorX: 25,
                anchorY: 20,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 60_000,
              },
              // 非法 4：中央公园压已有道路 (10, 50)
              {
                id: 104,
                kind: 'reward_building',
                subtype: 'central_park',
                level: 1,
                anchorX: 10,
                anchorY: 50,
                width: 8,
                depth: 8,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 600_000,
              },
              // 合法 1：紧邻河流 x=100 的水厂 (98..99, 15..16)
              {
                id: 201,
                kind: 'utility_plant',
                subtype: 'waterPlant',
                level: 1,
                anchorX: 98,
                anchorY: 15,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 60_000,
              },
              // 合法 2：丘陵 h=1 风电 (42..43, 12..13)
              {
                id: 202,
                kind: 'utility_plant',
                subtype: 'windPowerPlant',
                level: 1,
                anchorX: 42,
                anchorY: 12,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 60_000,
              },
              // 合法 3：纯空平地中央公园 (60..67, 60..67)
              {
                id: 203,
                kind: 'reward_building',
                subtype: 'central_park',
                level: 1,
                anchorX: 60,
                anchorY: 60,
                width: 8,
                depth: 8,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 600_000,
              },
              // 合法 4：温和气候花海公园（工期 3600s 已满，550 吸引力）
              {
                id: 204,
                kind: 'reward_building',
                subtype: 'flower_sea_park',
                level: 1,
                anchorX: 20,
                anchorY: 60,
                width: 4,
                depth: 4,
                status: 'active',
                startedAt: nowMs - reward5To7Ms,
                finishAt: nowMs,
              },
              // 合法 5：温和气候 10 级湖畔古镇（紧邻 x=120 湖泊，工期 10800s 未满先降回 constructing）
              {
                id: 205,
                kind: 'reward_building',
                subtype: 'lakeside_old_town',
                level: 1,
                anchorX: 114,
                anchorY: 10,
                width: 6,
                depth: 6,
                status: 'active',
                startedAt: nowMs - reward5To7Ms,
                finishAt: nowMs,
              },
            ],
          }),
        },
      ),
      openid,
    );
    expect(syncRes.ok).toBe(true);

    const updatedCity = mustPresent(server.database.cities.get(c.cityId), 'updatedCity');
    const verified = decodeVerifiedState(
      mustPresent(
        server.database.verifiedFiles.get(mustPresent(updatedCity.verified_file, 'vf')),
        'vfBytes',
      ),
    );
    expect(verified.objects.map((o) => o.id)).toEqual([201, 202, 203, 204, 205]);

    const audits = Array.from(server.database.syncAudits.values()).filter(
      (a) => a.city_id === c.cityId,
    );
    const reasons = audits.flatMap((a) => a.last_reasons);
    expect(reasons).toContain('FACILITY_CLIMATE_INVALID');
    expect(reasons).toContain('FACILITY_TERRAIN_INVALID');

    // 仅已完工生效的 flower_sea_park (550) 计入 reward_attraction（lakeside_old_town 工期 10800s 未满被降回 constructing 不计入）
    const summary1 = mustPresent(server.database.citySummaries.get(c.cityId), 'summary1');
    expect(summary1.reward_attraction).toBe(550);
    expect(summary1.facilities).toEqual({ flower_sea_park: 1 });

    // 推进至 lakeside_old_town 10800s 工期结束后再次同步报 active：reward_attraction 变为 550 + 1200 = 1750
    nowMs += reward8To10Ms;
    const activateRes = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-activate-lakeside',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            objectsUpsert: [
              {
                id: 205,
                kind: 'reward_building',
                subtype: 'lakeside_old_town',
                level: 1,
                anchorX: 114,
                anchorY: 10,
                width: 6,
                depth: 6,
                status: 'active',
                startedAt: nowMs - reward8To10Ms,
                finishAt: nowMs,
              },
            ],
          }),
        },
      ),
      openid,
    );
    expect(activateRes.ok).toBe(true);
    const summary2 = mustPresent(server.database.citySummaries.get(c.cityId), 'summary2');
    expect(summary2.reward_attraction).toBe(1_750);
    expect(summary2.facilities).toEqual({ flower_sea_park: 1, lakeside_old_town: 1 });
  });

  it('SlotClimateCache 按有界 LRU 淘汰最久未使用条目', () => {
    const cache = new SlotClimateCache(2);
    cache.set('s1', 'cold');
    cache.set('s2', 'temperate');
    expect(cache.get('s1')).toBe('cold'); // 刷新 s1 活跃度
    cache.set('s3', 'hot'); // 淘汰 s2
    expect(cache.size).toBe(2);
    expect(cache.has('s2')).toBe(false);
    expect(cache.get('s1')).toBe('cold');
    expect(cache.get('s3')).toBe('hot');
  });

  it('封堵多批分片同步（partIndex < partCount）篡改 budgetByService 绕过离线维护费保护', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-multipart-offline-budget';
    const c = await createCity(server, openid, '分片离线城');

    const cityDoc = mustPresent(server.database.cities.get(c.cityId), 'city');
    cityDoc.level = 4;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const roadCost = 4 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const zoneCost = 4 * BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low;
    const highBudget: BudgetByService = {
      police: 'high',
      fire: 'high',
      hospital: 'high',
      school: 'high',
    };
    const lowBudget: BudgetByService = {
      police: 'low',
      fire: 'low',
      hospital: 'low',
      school: 'low',
    };

    // 离开前以 high 档预算建成贴路派出所 + 住宅
    nowMs += 60_000;
    const setupRes = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-mp-setup',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -(policeCost + roadCost + zoneCost),
          expenseReported: policeCost + roadCost + zoneCost,
          budgetByService: highBudget,
          changes: emptyChanges({
            zonePatches: [
              { start: tileIndexOf(10, 13), count: 2, zone: 'residential', densityCap: 'low' },
              { start: tileIndexOf(10, 14), count: 2, zone: 'residential', densityCap: 'low' },
            ],
            roadsUpsert: [
              {
                id: 1,
                grade: 'two_lane',
                elevated: false,
                tiles: [
                  tileIndexOf(10, 12),
                  tileIndexOf(11, 12),
                  tileIndexOf(12, 12),
                  tileIndexOf(13, 12),
                ],
                length: 4,
              },
            ],
            buildingsUpsert: [
              {
                id: 10,
                type: 'residential',
                anchorX: 10,
                anchorY: 13,
                width: 2,
                depth: 2,
                doorRoadId: 1,
                category: 'residential',
                variant: 0,
                styleSeed: 1,
                growthCount: 1,
                density: 'low',
                stars: 1,
                residentsByEdu: [16, 0, 0, 0],
                jobsByStars: [0, 0, 0, 0],
                status: 'active',
                statusSince: nowMs,
              },
            ],
            objectsUpsert: [
              {
                id: 50,
                kind: 'public_service',
                subtype: 'policeStation',
                level: 1,
                anchorX: 10,
                anchorY: 10,
                width: 2,
                depth: 2,
                status: 'active',
                startedAt: nowMs - 60_000,
                finishAt: nowMs - 30_000,
              },
            ],
          }),
        },
      ),
      openid,
    );
    expect(setupRes.ok).toBe(true);

    const cityBeforeOffline = mustPresent(server.database.cities.get(c.cityId), 'cityBefore');
    const vfBefore = decodeVerifiedState(
      mustPresent(
        server.database.verifiedFiles.get(mustPresent(cityBeforeOffline.verified_file, 'vf0')),
        'vf0Bytes',
      ),
    );
    const highHourlyFloor = vfBefore.totals.hourlyMaintenanceFloor;

    // 离线 20 分钟（20 游戏小时）后重连，攻击者先发 partIndex=1/2 携带 low 预算试图覆盖 hourlyMaintenanceFloor
    nowMs += 20 * 60_000;
    const part1Res = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-mp-attack:p1',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          partIndex: 1,
          partCount: 2,
          budgetByService: lowBudget,
        },
      ),
      openid,
    );
    expect(part1Res.ok).toBe(true);
    const cityAfterP1 = mustPresent(server.database.cities.get(c.cityId), 'cityAfterP1');
    // 中间分片严禁改写持久化预算或 hourlyMaintenanceFloor
    expect(cityAfterP1.budget_by_service).toEqual(highBudget);
    const vfAfterP1 = decodeVerifiedState(
      mustPresent(
        server.database.verifiedFiles.get(mustPresent(cityAfterP1.verified_file, 'vf1')),
        'vf1Bytes',
      ),
    );
    expect(vfAfterP1.totals.hourlyMaintenanceFloor).toBe(highHourlyFloor);

    // 再发最终分片 partIndex=2/2（携带 low 预算用于重连后）：离线账单仍严格按离开前 high 档结算！
    const part2Res = await server.call(
      makeSyncReq(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'b-mp-attack:p2',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          partIndex: 2,
          partCount: 2,
          budgetByService: lowBudget,
        },
      ),
      openid,
    );
    expect(part2Res.ok).toBe(true);
    if (!part2Res.ok) return;
    const parsedP2 = citySyncResultSchema.parse(part2Res.data);
    expect(parsedP2.offlineClaim?.maintenance).toBe(highHourlyFloor * 20);
    // 最终分片结算完离线账单后，再将新 low 档预算落库并更新后续维护基线
    const cityAfterP2 = mustPresent(server.database.cities.get(c.cityId), 'cityAfterP2');
    expect(cityAfterP2.budget_by_service).toEqual(lowBudget);
    const vfAfterP2 = decodeVerifiedState(
      mustPresent(
        server.database.verifiedFiles.get(mustPresent(cityAfterP2.verified_file, 'vf2')),
        'vf2Bytes',
      ),
    );
    expect(vfAfterP2.totals.hourlyMaintenanceFloor).toBeLessThan(highHourlyFloor);
  });
});
