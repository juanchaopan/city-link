import type {
  CitySyncResult,
  RegionResultSummary,
  SyncBuilding,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  computeLocalMarket,
  computeSmoothedExternalSaleRates,
  getFacilitySpec,
  rebuildRoadGridAndGraph,
  SAVE_SCHEMA_VERSION,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import type { SyncCityInput } from '../net/game-client';
import {
  createBuildController,
  FREIGHT_VIEW_SUB_MODES,
  getFreightViewSubModeUnlockLevel,
  isFreightViewSubModeUnlocked,
} from './build-controller';
import { createCitySimSession } from './city-sim-bridge';
import { createNotifySubscribeController } from './notify-subscribe';
import { createSaveManager } from './save-manager';
import { createSyncController } from './sync-controller';
import { getBuildingTradeDestination } from './trade-controller';

const BASE_TIME = 1_760_000_000_000;

function paintWaterColumn(
  surface: Uint8Array,
  colX: number | undefined,
  water: number,
  navFlags?: Uint8Array,
): void {
  if (colX === undefined) return;
  for (let y = 0; y < SIM_MAP_SIZE; y += 1) {
    const idx = y * SIM_MAP_SIZE + colX;
    surface[idx] = encodeSurfaceByte(water, false, MINERAL_NONE);
    if (navFlags) navFlags[idx] = 1;
  }
}

function makeHubTestTerrain(
  options: {
    readonly coastal?: boolean;
    readonly navigableRiverColX?: number;
    readonly unnavigableRiverColX?: number;
    readonly seaColX?: number;
    readonly forestTiles?: readonly number[];
  } = {},
): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navFlags = new Uint8Array(size * size);

  paintWaterColumn(surface, options.navigableRiverColX, WATER_RIVER, navFlags);
  paintWaterColumn(surface, options.unnavigableRiverColX, WATER_RIVER);
  paintWaterColumn(surface, options.seaColX, WATER_SEA);
  for (const tile of options.forestTiles ?? []) {
    surface[tile] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
  }

  const coastal = options.coastal ?? options.seaColX !== undefined;
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 3601,
      salt: 0,
      terrainScore: 900,
      mineralArea: 0,
      flags: { coastal, gateway: false, confluence: false, inland: !coastal },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(navFlags),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

function makeMemoryStorage() {
  const kv = new Map<string, string>();
  const bin = new Map<string, Uint8Array>();
  return {
    kvStorage: {
      get: (k: string) => kv.get(k) ?? null,
      set: (k: string, v: string) => {
        kv.set(k, v);
      },
      remove: (k: string) => {
        kv.delete(k);
      },
    },
    binaryStorage: {
      readLocalBytes: (k: string) => bin.get(k)?.slice() ?? null,
      writeLocalBytes: (k: string, bytes: Uint8Array) => {
        bin.set(k, bytes.slice());
      },
      removeLocalBytes: (k: string) => {
        bin.delete(k);
      },
    },
  };
}

function makeFactory(id: number, x: number, y: number, stars = 2): SyncBuilding {
  return {
    id,
    type: 'industrial',
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'industrialGood',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [0, 20, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeResidential(id: number, x: number, y: number, residents = 20): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [0, residents, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeRegionResult(
  gameDate: number,
  overrides: Partial<RegionResultSummary> = {},
): RegionResultSummary {
  return {
    regionId: 'r-1',
    gameDate,
    saleRates: { 'industrialGood:2': 600 },
    visitorsShort: 120,
    visitorsLong: 40,
    shoppers: 80,
    tierSaleRates: {
      'industrialGood:2': { regionalMilli: 600, nationalMilli: 0, foreignMilli: 0 },
    },
    tierAverage: {
      'industrialGood:2': { regionalMilli: 500, nationalMilli: 0, foreignMilli: 0 },
      'highTech:3': { regionalMilli: 300, nationalMilli: 400, foreignMilli: 0 },
    },
    byPort: [],
    transitFlows: [],
    mainDestinations: { industrialGood: '青原地区' },
    ...overrides,
  };
}

function makeSyncResult(regionResult?: RegionResultSummary, syncSeq = 1): CitySyncResult {
  return {
    serverTime: BASE_TIME + syncSeq * 60_000,
    syncSeq,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: {
      creditSeq: 0,
      portsVersion: 0,
      mailVersion: 0,
      adjustFlag: false,
      tollPending: 0,
    },
    newCredits: [],
    ...(regionResult ? { regionResult } : {}),
    adResults: [],
    freeGrantRemaining: {},
    gameDate: regionResult?.gameDate ?? syncSeq,
    immediateOpResults: [],
    syncIntervalSec: 120,
  };
}

function verifyHubCatalogCardMatchesSpec(
  cards: readonly {
    readonly id: string;
    readonly buildCost: number;
    readonly dailyMaintenance: number;
    readonly unlockLevel: number;
    readonly footprint?: { readonly width: number; readonly depth: number };
  }[],
  cardId: string,
  subtype: string,
  level: number,
): void {
  const card = cards.find((item) => item.id === cardId);
  const spec = getFacilitySpec('transport_facility', subtype, level, BALANCE_CONFIG_V1);
  expect(card).toBeDefined();
  expect(spec).toBeDefined();
  expect(card?.buildCost).toBe(spec?.buildCost);
  expect(card?.dailyMaintenance).toBe(spec?.dailyMaintenance);
  expect(card?.unlockLevel).toBe(spec?.unlockLevel);
  expect(card?.footprint).toEqual(spec?.footprint);
}

describe('Issue #36 工作单元 4：枢纽托盘/高亮/原地升级、首次码头 B5 订阅与同步平滑链路', () => {
  it('港口机场托盘 4 张卡数值全部来自配置、内陆隐藏国际港，且 F7 分项解锁等级准确', () => {
    const inlandSession = createCitySimSession({
      terrain: makeHubTestTerrain({ coastal: false }),
      level: 10,
      money: 9e8,
    });
    const coastalSession = createCitySimSession({
      terrain: makeHubTestTerrain({ coastal: true, seaColX: 10 }),
      level: 10,
      money: 9e8,
    });
    const inlandHubs = createBuildController({ session: inlandSession }).getSnapshot(BASE_TIME)
      .catalogByCategory.hubs;
    const coastalHubs = createBuildController({ session: coastalSession }).getSnapshot(BASE_TIME)
      .catalogByCategory.hubs;

    expect(inlandHubs.map((i) => i.id)).toEqual([
      'river_port',
      'domestic_airport',
      'international_airport',
    ]);
    expect(coastalHubs.map((i) => i.id)).toEqual([
      'river_port',
      'domestic_airport',
      'international_airport',
      'international_port',
    ]);
    expect(coastalHubs.every((i) => i.implemented && i.activeTool === i.id)).toBe(true);

    verifyHubCatalogCardMatchesSpec(coastalHubs, 'river_port', 'riverPort', 1);
    verifyHubCatalogCardMatchesSpec(coastalHubs, 'domestic_airport', 'domesticAirport', 1);
    verifyHubCatalogCardMatchesSpec(
      coastalHubs,
      'international_airport',
      'internationalAirport',
      2,
    );
    verifyHubCatalogCardMatchesSpec(coastalHubs, 'international_port', 'internationalPort', 1);

    expect(FREIGHT_VIEW_SUB_MODES).toEqual(['all', 'highway', 'rail', 'waterway', 'air']);
    expect(getFreightViewSubModeUnlockLevel('all')).toBe(2);
    expect(getFreightViewSubModeUnlockLevel('waterway')).toBe(2);
    expect(getFreightViewSubModeUnlockLevel('rail')).toBe(3);
    expect(getFreightViewSubModeUnlockLevel('highway')).toBe(7);
    expect(getFreightViewSubModeUnlockLevel('air')).toBe(8);
    expect(isFreightViewSubModeUnlocked('highway', 6)).toBe(false);
    expect(isFreightViewSubModeUnlocked('highway', 7)).toBe(true);
    expect(isFreightViewSubModeUnlocked('air', 7)).toBe(false);
    expect(isFreightViewSubModeUnlocked('air', 8)).toBe(true);
  });

  it('内河码头与国际港地形高亮仅含通航河/海面+贴路合法格，拒绝非法地形与超出单城 1 座上限', () => {
    const terrain = makeHubTestTerrain({
      coastal: true,
      navigableRiverColX: 15,
      unnavigableRiverColX: 25,
      seaColX: 40,
    });
    const session = createCitySimSession({ terrain, level: 10, money: 500_000_000 });
    const state = session.getState();

    for (const roadX of [19, 29, 35]) {
      addRoadSegment(state, {
        grade: 'two_lane',
        elevated: false,
        tiles: Array.from({ length: 12 }, (_, dy) => tileIndexOf(roadX, 16 + dy, SIM_MAP_SIZE)),
        status: 'active',
      });
    }
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });
    expect(ctrl.selectTool('river_port')).toEqual({ ok: true, tool: 'river_port' });

    const riverHighlights = ctrl.setFacilityHighlightViewport({
      minX: 14,
      maxX: 32,
      minY: 16,
      maxY: 26,
    });
    expect(riverHighlights.length).toBeGreaterThan(0);
    expect(
      riverHighlights.every((tile) => tile % SIM_MAP_SIZE >= 16 && tile % SIM_MAP_SIZE <= 18),
    ).toBe(true);

    expect(ctrl.setFacilityPlacementAnchor(26, 18)?.terrainErrorCode).toBe('NEEDS_NAVIGABLE_RIVER');
    expect(ctrl.setFacilityPlacementAnchor(16, 10)?.errorCode).toBe('NEEDS_ROAD_ADJACENCY');

    const validRiver = ctrl.setFacilityPlacementAnchor(16, 18);
    expect(validRiver?.valid).toBe(true);
    expect(validRiver?.totalCost).toBe(BALANCE_CONFIG_V1.money.hubs.riverPort.buildCost);
    expect(ctrl.confirmPreview(BASE_TIME).ok).toBe(true);
    expect(ctrl.setFacilityPlacementAnchor(16, 21)?.errorCode).toBe('HUB_LIMIT_REACHED');

    expect(ctrl.selectTool('international_port')).toEqual({ ok: true, tool: 'international_port' });
    const portHighlights = ctrl.setFacilityHighlightViewport({
      minX: 28,
      maxX: 41,
      minY: 16,
      maxY: 26,
    });
    expect(portHighlights.length).toBeGreaterThan(0);
    expect(
      portHighlights.every((tile) => tile % SIM_MAP_SIZE >= 36 && tile % SIM_MAP_SIZE <= 39),
    ).toBe(true);

    expect(ctrl.setFacilityPlacementAnchor(30, 18)?.terrainErrorCode).toBe('NEEDS_SEA');
    expect(ctrl.setFacilityPlacementAnchor(36, 18)?.valid).toBe(true);
    expect(ctrl.confirmPreview(BASE_TIME + 1_000).ok).toBe(true);
    expect(ctrl.setFacilityPlacementAnchor(36, 22)?.errorCode).toBe('HUB_LIMIT_REACHED');
  });

  it('内陆城市拒绝国际港放置且高亮格为空', () => {
    const inlandSession = createCitySimSession({
      terrain: makeHubTestTerrain({ coastal: false }),
      level: 10,
      money: 500_000_000,
    });
    const inlandCtrl = createBuildController({ session: inlandSession, nowMs: () => BASE_TIME });
    inlandCtrl.selectTool('international_port');
    expect(
      inlandCtrl.setFacilityHighlightViewport({ minX: 10, maxX: 30, minY: 10, maxY: 30 }),
    ).toEqual([]);
    expect(inlandCtrl.setFacilityPlacementAnchor(15, 15)?.terrainErrorCode).toBe(
      'NEEDS_COASTAL_CITY',
    );
  });

  it('9 级国际机场覆盖 8 级国内机场按差价 ¥300,000 + 清森林/征收执行，10 秒撤销恢复原国内机场', () => {
    const forestTile = tileIndexOf(28, 20, SIM_MAP_SIZE);
    const terrain = makeHubTestTerrain({ coastal: false, forestTiles: [forestTile] });
    const session = createCitySimSession({ terrain, level: 9, money: 200_000_000 });
    const state = session.getState();

    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 18 }, (_, dx) => tileIndexOf(18 + dx, 19, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state);

    const domesticId = 500;
    const domesticFac: SyncFacilityObject = {
      id: domesticId,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 8,
      depth: 6,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    };
    upsertFacility(state, domesticFac);
    upsertBuilding(state, makeResidential(600, 28, 22, 30));
    session.notifyStateMutated();

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });
    expect(ctrl.selectTool('international_airport')).toEqual({
      ok: true,
      tool: 'international_airport',
    });
    expect(ctrl.setFacilityPlacementAnchor(20, 40)?.errorCode).toBe('HUB_LIMIT_REACHED');

    const upgradePreview = ctrl.setFacilityPlacementAnchor(20, 20);
    expect(upgradePreview).toMatchObject({
      valid: true,
      mode: 'upgrade_level',
      replacedFacilityId: domesticId,
      facilityCost: 30_000_000,
      forestCost: BALANCE_CONFIG_V1.money.clearForestPerTile,
      expropriatedBuildingIds: [600],
    });

    const moneyBefore = state.money;
    expect(ctrl.confirmPreview(BASE_TIME).ok).toBe(true);
    expect(state.money).toBe(
      moneyBefore - (30_000_000 + BALANCE_CONFIG_V1.money.clearForestPerTile),
    );
    expect(state.facilities.get(domesticId)?.status).toBe('upgrading');
    expect(state.buildings.get(600)?.status).toBe('vacating');

    expect(ctrl.undoLast(BASE_TIME + 4_000).ok).toBe(true);
    expect(state.money).toBe(moneyBefore);
    expect(state.facilities.get(domesticId)).toMatchObject({
      subtype: 'domesticAirport',
      level: 1,
      width: 8,
      depth: 6,
      status: 'active',
    });
    expect(state.buildings.get(600)?.status).toBe('active');
  });

  it('首次建造内河码头触发一次 B5 订阅授权，与货运站共用按 playerId 隔离的一次性标记不重复弹窗', async () => {
    const terrain = makeHubTestTerrain({ coastal: false, navigableRiverColX: 15 });
    const session = createCitySimSession({ terrain, level: 3, money: 100_000_000 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, dy) => tileIndexOf(19, 16 + dy, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state);

    const { kvStorage } = makeMemoryStorage();
    const requestSubscribe = vi.fn().mockResolvedValue(['border_deadline']);
    const subscribeNotify = vi.fn().mockResolvedValue({
      serverTime: BASE_TIME,
      quotas: { border_deadline: 1, bankrupt_deadline: 0 },
    });
    const notifyCtrl = createNotifySubscribeController({
      requestSubscribeMessage: requestSubscribe,
      client: { subscribeNotify },
      storage: kvStorage,
      getPlayerId: () => 'player-hub-1',
      getIsOnline: () => true,
    });

    const builtEvents: string[] = [];
    const ctrl = createBuildController({
      session,
      nowMs: () => BASE_TIME,
      onTransportHubBuilt: (hubKind) => {
        builtEvents.push(hubKind);
        void notifyCtrl.triggerSubscribe('first_dock_or_freight');
      },
    });

    ctrl.selectTool('river_port');
    ctrl.setFacilityPlacementAnchor(16, 18);
    expect(ctrl.confirmPreview(BASE_TIME).ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(builtEvents).toEqual(['river_port']);
    expect(requestSubscribe).toHaveBeenCalledTimes(1);
    expect(notifyCtrl.hasPromptedFirstPortSubscribe()).toBe(true);

    // 10 秒撤销后重新建造内河码头，不应重复弹出 B5 订阅授权
    expect(ctrl.undoLast(BASE_TIME + 2_000).ok).toBe(true);
    ctrl.selectTool('river_port');
    ctrl.setFacilityPlacementAnchor(16, 18);
    expect(ctrl.confirmPreview(BASE_TIME + 3_000).ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(builtEvents).toEqual(['river_port', 'river_port']);
    expect(requestSubscribe).toHaveBeenCalledTimes(1);
  });

  it('同步上报 exportSupply / unmetDemand / throughRouteCongestion，接收 v11 regionResult 后 3 次平滑、刷新市场并 CTSV v7 往返持久', async () => {
    const terrain = makeHubTestTerrain({ coastal: false });
    const session = createCitySimSession({
      terrain,
      level: 8,
      money: 100_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();

    // 铺设东西贯穿高速 (y=12, x=0..255) 并登记两个已接好高速边界接口
    const hwTiles = Array.from({ length: SIM_MAP_SIZE }, (_, x) =>
      tileIndexOf(x, 12, SIM_MAP_SIZE),
    );
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: hwTiles,
      status: 'active',
    });
    // 铺一条普通路用于工厂和住宅
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 12 }, (_, x) => tileIndexOf(10 + x, 20, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state);

    const factory = makeFactory(701, 12, 21, 2);
    const home = makeResidential(702, 16, 21, 20);
    upsertBuilding(state, factory);
    upsertBuilding(state, home);
    state.jobAssignments.push({
      residentialId: 702,
      employerId: 701,
      edu: 1,
      count: 20,
      commuteMinutes: 10,
      transitRatioBps: 0,
    });
    computeLocalMarket(state, BALANCE_CONFIG_V1, { simNowMs: BASE_TIME });

    session.setMatchedBorderPorts([
      { pairId: 'pair-w', edge: 'W', cell: 12, kind: 'highway', matched: true },
      { pairId: 'pair-e', edge: 'E', cell: 12, kind: 'highway', matched: true },
    ]);

    const summary = session.buildSyncSummaryReport();
    expect(summary.exportSupply?.['industrialGood:2']).toBeGreaterThan(0);
    expect(Object.keys(summary.unmetDemand).length).toBeGreaterThan(0);
    expect(summary.throughRouteCongestion).toHaveLength(1);
    const congestionItem = summary.throughRouteCongestion[0];
    expect(congestionItem).toMatchObject({
      fromPairId: 'pair-e',
      toPairId: 'pair-w',
      fromKind: 'highway',
      toKind: 'highway',
    });
    expect(congestionItem?.factorMilli).toBeGreaterThanOrEqual(1_000);
    expect(congestionItem?.factorMilli).toBeLessThanOrEqual(5_000);

    const { kvStorage, binaryStorage } = makeMemoryStorage();
    const daySpecs: readonly (readonly [number, number, string])[] = [
      [1, 900, '东岭地区'],
      [2, 600, '南湖地区'],
      [3, 600, '北山地区'],
      [4, 300, '西海地区'],
    ];
    const responses = daySpecs.map(([day, rate, dest]) =>
      makeSyncResult(
        makeRegionResult(day, {
          tierSaleRates: {
            'industrialGood:2': { regionalMilli: rate, nationalMilli: 0, foreignMilli: 0 },
          },
          mainDestinations: { industrialGood: dest },
        }),
        day,
      ),
    );
    const fallbackResponse = makeSyncResult(makeRegionResult(4), 4);
    let callIdx = 0;
    const syncCity = vi.fn<(input: SyncCityInput) => Promise<CitySyncResult>>(() => {
      const next = responses[callIdx] ?? fallbackResponse;
      callIdx += 1;
      return Promise.resolve(next);
    });
    const sync = createSyncController({
      cityId: 'city-trade-1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: state.money,
      creditsApplied: 0,
      client: {
        syncCity,
        listCredits: vi
          .fn()
          .mockResolvedValue({ serverTime: BASE_TIME, credits: [], latestSeq: 0 }),
      },
      kvStorage,
      binaryStorage,
      getSummaryReport: () => session.buildSyncSummaryReport(),
      getSaveData: () => session.exportSave(),
      onSyncResult: (res) => {
        if (res.regionResult) session.applyRegionResult(res.regionResult, res.serverTime);
      },
    });

    await sync.syncNow();
    expect(syncCity).toHaveBeenCalledTimes(1);
    expect(syncCity.mock.calls[0]?.[0]?.summaryReport.throughRouteCongestion).toHaveLength(1);
    expect(state.localMarketSnapshot.buildingSolidStars.get(701)).toBe(2);
    expect(getBuildingTradeDestination(state, factory).destinationText).toBe('销往东岭地区');
    expect(session.applyRegionResult(makeRegionResult(1), BASE_TIME)).toBe(false);

    await sync.syncNow();
    await sync.syncNow();
    await sync.syncNow();

    const smoothed = computeSmoothedExternalSaleRates(state.tradeDelivered);
    expect(state.tradeDelivered.deliveredHistory.map((h) => h.gameDate)).toEqual([2, 3, 4]);
    expect(smoothed['industrialGood:2']?.regionalBps).toBe(5_000);
    expect(smoothed['highTech:3']).toEqual({
      regionalBps: 3_000,
      nationalBps: 4_000,
      foreignBps: 0,
    });
    expect(getBuildingTradeDestination(state, factory).destinationText).toBe('销往西海地区');

    const saveMgr = createSaveManager({
      cityId: 'city-trade-1',
      binaryStorage,
      kvStorage,
      now: () => BASE_TIME + 500_000,
    });
    const exported = session.exportSave(4);
    expect(exported.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    expect(exported.header.schemaVersion).toBe(7);
    saveMgr.saveLocal(exported);

    const loaded = saveMgr.loadLocal();
    expect(loaded).not.toBeNull();
    const restoredSession = createCitySimSession({
      terrain,
      level: 8,
      initialSave: loaded?.data,
      enableHourlyPipeline: false,
    });
    const restoredState = restoredSession.getState();
    expect(restoredState.tradeDelivered.latestDeliveredGameDate).toBe(4);
    expect(restoredState.tradeDelivered.deliveredHistory.map((h) => h.gameDate)).toEqual([2, 3, 4]);
    expect(
      computeSmoothedExternalSaleRates(restoredState.tradeDelivered)['industrialGood:2'],
    ).toEqual({ regionalBps: 5_000, nationalBps: 0, foreignBps: 0 });
    expect(restoredState.tradeDelivered.mainDestinations.industrialGood).toBe('西海地区');
    sync.dispose();
  });

  it('C15: 9 级国际机场覆盖升级 8 级国内机场超过 10 秒撤销期后，点机场命中 D8 工地气泡且可取消恢复原国内机场', () => {
    const terrain = makeHubTestTerrain({ coastal: false });
    const session = createCitySimSession({ terrain, level: 9, money: 200_000_000 });
    const state = session.getState();

    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 18 }, (_, dx) => tileIndexOf(18 + dx, 19, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state);

    const domesticId = 550;
    upsertFacility(state, {
      id: domesticId,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 8,
      depth: 6,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    session.notifyStateMutated();

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });
    expect(ctrl.selectTool('international_airport')).toEqual({
      ok: true,
      tool: 'international_airport',
    });
    expect(ctrl.setFacilityPlacementAnchor(20, 20)?.valid).toBe(true);
    expect(ctrl.confirmPreview(BASE_TIME).ok).toBe(true);
    expect(state.facilities.get(domesticId)?.status).toBe('upgrading');

    // 超过 10 秒撤销期后点击升级中机场：必须命中 D8 工地气泡而非屏蔽
    const afterUndoMs = BASE_TIME + 30_000;
    const airportTile = tileIndexOf(22, 22, SIM_MAP_SIZE);
    const inspected = ctrl.inspectTile(airportTile, afterUndoMs);
    expect(inspected).toMatchObject({
      kind: 'construction',
      objectId: domesticId,
      constructionKind: 'upgrade',
      canFullUndo: false,
    });
    if (inspected?.kind !== 'construction') throw new Error('expected construction inspect');

    // 通过工地取消按钮取消施工：退款并恢复原 8 级国内机场，之后再点即弹 E10 设施气泡
    const cancelRes = ctrl.cancelConstructionSite(inspected.constructionId, afterUndoMs);
    expect(cancelRes.ok).toBe(true);
    expect(state.facilities.get(domesticId)).toMatchObject({
      subtype: 'domesticAirport',
      level: 1,
      width: 8,
      depth: 6,
      status: 'active',
    });
    const afterCancelInspect = ctrl.inspectTile(airportTile, afterUndoMs);
    expect(afterCancelInspect?.kind).toBe('facility');
  });

  it('C19: 时间前进 1 秒但路网与设施未变时，枢纽落点高亮命中缓存不重算', () => {
    const terrain = makeHubTestTerrain({ coastal: false, navigableRiverColX: 15 });
    const session = createCitySimSession({
      terrain,
      level: 3,
      money: 100_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 12 }, (_, dy) => tileIndexOf(19, 16 + dy, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });
    ctrl.selectTool('river_port');
    const first = ctrl.setFacilityHighlightViewport({ minX: 14, maxX: 24, minY: 16, maxY: 26 });
    expect(first.length).toBeGreaterThan(0);

    // 推进 1 秒使 session.getVersion() 递增，但路网/设施/等级不变
    const versionBefore = session.getVersion();
    session.stepFrame(BASE_TIME);
    session.stepFrame(BASE_TIME + 1_000);
    expect(session.getVersion()).toBeGreaterThan(versionBefore);

    const second = ctrl.getSnapshot(BASE_TIME + 1_000).facilityValidHighlightTiles;
    expect(second).toBe(first);
  });
});
