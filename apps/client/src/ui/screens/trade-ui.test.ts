import type { BorderPairView, RegionResultSummary, SyncBuilding } from '@city-link/protocol';
import {
  addRoadSegment,
  applyDeliveredRegionResult,
  BALANCE_CONFIG_V1,
  computeLocalMarket,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBorderController } from '../../game/border-controller';
import { createBuildController } from '../../game/build-controller';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createEconomyController } from '../../game/economy-controller';
import { createNotifySubscribeController } from '../../game/notify-subscribe';
import type { CityScreenState } from '../../game/start-flow';
import {
  extractFreightBorderPortsFromPairs,
  getBorderPortTradeInfo,
  getBuildingTradeDestination,
  getHubBubbleInfo,
} from '../../game/trade-controller';
import * as tradeControllerModule from '../../game/trade-controller';
import { formatCardMoney } from '../format';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createBorderPortBubbleContent } from './border-bubbles';
import { createCityScreen } from './city-screen';
import { formatPriceBubbleModel } from './price-bubble-model';
import { createHubBubbleContent } from './trade-bubbles';
import type { UiLayoutMetrics } from './types';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const BASE_TIME = 1_760_000_000_000;

function makeTerrain(
  opts: {
    readonly coastal?: boolean;
    readonly navigableRiverColX?: number;
    readonly seaColX?: number;
  } = {},
): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navFlags = new Uint8Array(size * size);
  if (opts.navigableRiverColX !== undefined) {
    for (let y = 0; y < size; y += 1) {
      const idx = y * size + opts.navigableRiverColX;
      surface[idx] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
      navFlags[idx] = 1;
    }
  }
  if (opts.seaColX !== undefined) {
    for (let y = 0; y < size; y += 1) {
      const idx = y * size + opts.seaColX;
      surface[idx] = encodeSurfaceByte(WATER_SEA, false, MINERAL_NONE);
    }
  }
  const coastal = opts.coastal ?? opts.seaColX !== undefined;
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 3650,
      salt: 0,
      terrainScore: 860,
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

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  const level = overrides.city?.level ?? 8;
  const money = overrides.money ?? 500_000_000;
  return {
    screen: 'city',
    city: {
      cityId: 'city-trade-ui',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level,
      xp: 0,
      money,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: BASE_TIME,
      clockOrigin: BASE_TIME,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
      ...overrides.city,
    },
    sessionId: 'sess-trade-ui',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money,
    displayMoney: money,
    logicalMoney: money,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 800,
    satisfactionTier: 'good',
    xpForNextLevel: 5_000,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [
      {
        edge: 'E',
        slotId: 'c_1_1_2',
        slotX: 2,
        slotY: 1,
        status: 'occupied',
        regionId: 'c_1_1',
        terrainStatus: 'idle',
        terrain: null,
        city: {
          cityId: 'city-beiling',
          name: '北岭',
          level: 6,
          avatarId: 2,
          protectedUntil: 0,
          trunkLines: [],
        },
      },
    ],
    neighborsStatus: 'ready',
    clockNowMs: BASE_TIME,
    ...overrides,
  };
}

function makeConnectedSide(kind: 'highway' | 'rail') {
  return {
    head: kind,
    headSince: BASE_TIME - 10_000,
    matched: true,
    since: null,
    lastMatchedAt: BASE_TIME - 5_000,
    state: 'connected' as const,
    waitingReason: null,
    deadline: null,
    freezeUntil: null,
    remaining: null,
    connectConstruction: null,
    connectFinish: null,
    cancelledConstruction: null,
    cooldownUntil: null,
  };
}

function makeBorderPair(pairId: string, edge: 'E' | 'W', cell: number): BorderPairView {
  return {
    pairId,
    edge,
    ourSide: 'a',
    neighborSlotId: `slot-${edge}`,
    neighborCityId: `city-${edge}`,
    neighborName: edge === 'E' ? '北岭' : '江屿市',
    neighborAvatarId: edge === 'E' ? 2 : 3,
    neighborProtectedUntil: null,
    gatewayId: null,
    neighborRegionId: null,
    neighborRegionName: null,
    version: 1,
    ports: {
      highway: {
        cell,
        everConnected: true,
        ourSide: makeConnectedSide('highway'),
        neighborSide: makeConnectedSide('highway'),
        dailyFreight: 0,
        dailyToll: 0,
      },
    },
  };
}

function makeMemoryKvStorage() {
  const map = new Map<string, string>();
  return {
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
    remove: (k: string) => {
      map.delete(k);
    },
  };
}

function countButtons(node: {
  readonly children?: readonly unknown[];
  readonly onPress?: unknown;
}): number {
  let count = node.onPress ? 1 : 0;
  for (const ch of node.children ?? []) {
    count += countButtons(
      ch as { readonly children?: readonly unknown[]; readonly onPress?: unknown },
    );
  }
  return count;
}

function makeSampleRegionResult(): RegionResultSummary {
  return {
    regionId: 'c_1_1',
    gameDate: 6,
    saleRates: { 'consumerGood:2': 850, 'officeService:3': 0 },
    visitorsShort: 140,
    visitorsLong: 60,
    shoppers: 90,
    tierSaleRates: {
      'consumerGood:2': { regionalMilli: 850, nationalMilli: 0, foreignMilli: 0 },
    },
    byPort: [
      {
        portKey: 'highway:pair-e',
        kind: 'highway',
        pairId: 'pair-e',
        outboundUnits: 260,
        inboundUnits: 30,
        transitUnits: 50,
        tollAmount: 29_000,
      },
      {
        portKey: 'riverPort:101',
        kind: 'riverPort',
        facilityId: 101,
        outboundUnits: 120,
        inboundUnits: 45,
        transitUnits: 20,
        tollAmount: 9_500,
      },
      {
        portKey: 'domesticAirport:102',
        kind: 'domesticAirport',
        facilityId: 102,
        outboundUnits: 80,
        inboundUnits: 15,
        transitUnits: 0,
        tollAmount: 0,
      },
    ],
    transitFlows: [
      {
        fromPortKey: 'highway:pair-w',
        toPortKey: 'highway:pair-e',
        mode: 'highway',
        cargoUnits: 50,
        tollAmount: 29_000,
      },
      {
        fromPortKey: 'riverPort:101',
        toPortKey: 'waterway:river',
        mode: 'waterway',
        cargoUnits: 20,
        tollAmount: 9_500,
      },
    ],
    mainDestinations: {
      consumerGood: '北岭',
      highTech: '东海地区',
    },
  };
}

function makeWorkplaceBuilding(params: {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly type: 'industrial' | 'commercial';
  readonly category: string;
  readonly stars: number;
}): SyncBuilding {
  return {
    id: params.id,
    type: params.type,
    anchorX: params.x,
    anchorY: params.y,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: params.category,
    variant: 0,
    styleSeed: params.id,
    growthCount: 1,
    density: 'low',
    stars: params.stars,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [20, 20, 20, 0],
    status: 'active',
    statusSince: 0,
  };
}

describe('单元 5 UI 完整测试：E10 / E2 / G5 气泡、F7 货运视图、C2b 过路费视图与 D15 枢纽落点', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('E10 气泡展示设施名、进/出货量与过路费、无操作按钮；在用弹 E10 并高亮货流，升级中与施工中均弹 D8 工地气泡', () => {
    const terrain = makeTerrain({ coastal: true, navigableRiverColX: 15, seaColX: 50 });
    const session = createCitySimSession({ terrain, level: 10, money: 500_000_000 });
    const state = session.getState();

    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 24 }, (_, dy) => tileIndexOf(19, 16 + dy, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, {
      id: 101,
      kind: 'transport_facility',
      subtype: 'riverPort',
      level: 1,
      anchorX: 16,
      anchorY: 18,
      width: 3,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 102,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 20,
      anchorY: 18,
      width: 8,
      depth: 6,
      status: 'upgrading',
      startedAt: BASE_TIME - 10_000,
      finishAt: BASE_TIME + 60_000,
    });
    upsertConstruction(state, {
      id: 901,
      objectId: 102,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      startedAt: BASE_TIME - 10_000,
      finishAt: BASE_TIME + 60_000,
      undoUntil: BASE_TIME,
      paid: 30_000_000,
    });
    upsertFacility(state, {
      id: 104,
      kind: 'transport_facility',
      subtype: 'internationalPort',
      level: 1,
      anchorX: 46,
      anchorY: 18,
      width: 4,
      depth: 4,
      status: 'constructing',
      startedAt: BASE_TIME - 5_000,
      finishAt: BASE_TIME + 60_000,
    });
    upsertConstruction(state, {
      id: 902,
      objectId: 104,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: BASE_TIME - 5_000,
      finishAt: BASE_TIME + 60_000,
      undoUntil: BASE_TIME + 5_000,
      paid: 55_000_000,
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeSampleRegionResult(),
      3,
    );
    session.notifyStateMutated();

    // 独立 E10 气泡字段与无按钮断言（含无过路费弱化态）
    const riverInfo = getHubBubbleInfo(state, 101);
    expect(riverInfo).not.toBeNull();
    if (!riverInfo) throw new Error('expected riverInfo');
    const e10River = createHubBubbleContent(riverInfo);
    expect(countButtons(e10River.content)).toBe(0);
    const riverTexts = collectTexts(e10River.content);
    expect(riverTexts).toEqual(
      expect.arrayContaining(['内河码头', '120', '45', '货/天', '过路', '+¥95/天']),
    );
    e10River.content.destroy({ children: true });

    const airportInfo = getHubBubbleInfo(state, 102);
    expect(airportInfo).not.toBeNull();
    if (!airportInfo) throw new Error('expected airportInfo');
    const e10Airport = createHubBubbleContent(airportInfo);
    expect(collectTexts(e10Airport.content)).toEqual(
      expect.arrayContaining(['国内机场', '80', '15', '+¥0/天']),
    );
    e10Airport.content.destroy({ children: true });

    // 在 CityScreen 中点选：在用码头弹 E10 + 高亮货流、升级中机场弹 E10、施工中国际港弹 D8
    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, { city: { ...makeCityState(terrain).city, level: 10 } }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );

    expect(screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(16, 18, SIM_MAP_SIZE))).toBe(true);
    expect(findByLabel(screen.view, 'hub-bubble-content')).not.toBeNull();
    expect(screen.getFreightOverlayStats()?.hubHighlightFacilityId).toBe(101);
    expect(screen.getFreightOverlayStats()?.hubHighlightFlowCount).toBeGreaterThan(0);

    // 关闭气泡后同步清除货流高亮
    screen.buildHost?.dismissOverlay();
    expect(screen.getFreightOverlayStats()?.hubHighlightFacilityId).toBeNull();

    // C15: 升级中机场弹 D8 工地气泡（可查看进度/加速/取消恢复原国内机场）
    expect(screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(22, 19, SIM_MAP_SIZE))).toBe(true);
    expect(findByLabel(screen.view, 'hub-bubble-content')).toBeNull();
    expect(findByLabel(screen.view, 'construction-bubble-content')).not.toBeNull();

    // 施工中国际港弹 D8 工地气泡
    expect(screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(47, 19, SIM_MAP_SIZE))).toBe(true);
    expect(findByLabel(screen.view, 'hub-bubble-content')).toBeNull();
    expect(findByLabel(screen.view, 'construction-bubble-content')).not.toBeNull();

    screen.destroy();
  });

  it('E2 气泡展示真实实心/空心星与去向文案；点首缺通道打开对应托盘卡片；通道齐备点邻居头像进 F7 并支持返回回 E2', () => {
    const terrain = makeTerrain({ coastal: false, navigableRiverColX: 15 });
    const session = createCitySimSession({
      terrain,
      level: 8,
      money: 500_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();

    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 24 }, (_, dx) => tileIndexOf(16 + dx, 25, SIM_MAP_SIZE)),
      status: 'active',
    });
    // 1. 2★ 食品厂（soldExternally -> 销往北岭）
    const soldFactory = makeWorkplaceBuilding({
      id: 301,
      x: 20,
      y: 26,
      type: 'industrial',
      category: 'consumerGood',
      stars: 2,
    });
    // 2. 2★ 办公楼（无码头且未卖出 -> 只卖本市，首缺 riverPort -> 打开 hubs/river_port）
    const officeMissingPort = makeWorkplaceBuilding({
      id: 302,
      x: 24,
      y: 26,
      type: 'commercial',
      category: 'businessService',
      stars: 2,
    });
    // 3. 3★ 办公楼（稍后补齐码头+铁路+机场但仍空心 -> neighbor 邻居头像进 F7，返回回 E2）
    const officeNeedNeighbor = makeWorkplaceBuilding({
      id: 303,
      x: 28,
      y: 26,
      type: 'commercial',
      category: 'businessService',
      stars: 3,
    });

    upsertBuilding(state, soldFactory);
    upsertBuilding(state, officeMissingPort);
    upsertBuilding(state, officeNeedNeighbor);
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeSampleRegionResult(),
      3,
    );
    computeLocalMarket(state, BALANCE_CONFIG_V1, { simNowMs: BASE_TIME });
    state.localMarketSnapshot.buildingSolidStars.set(301, 2);
    state.localMarketSnapshot.buildingSolidStars.set(302, 1);
    state.localMarketSnapshot.buildingSolidStars.set(303, 1);
    session.notifyStateMutated();

    expect(getBuildingTradeDestination(state, soldFactory).destinationText).toBe('销往北岭');
    expect(getBuildingTradeDestination(state, officeMissingPort)).toMatchObject({
      solidStars: 1,
      hollowStars: 1,
      missingChannel: 'riverPort',
      destinationText: '只卖本市',
    });

    const buildCtrl = createBuildController({ session, nowMs: () => BASE_TIME });
    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: buildCtrl,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    // 点已外销的食品厂：底部显示“销往北岭”，且无缺失通道按钮
    expect(screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(20, 26, SIM_MAP_SIZE))).toBe(true);
    expect(collectTexts(screen.view)).toContain('销往北岭');
    expect(findByLabel(screen.view, 'building-missing-channel-button')).toBeNull();

    // 点未外销且缺码头的办公楼：底部显示“只卖本市”，点首缺通道打开建造托盘 hubs 并聚焦 river_port
    expect(screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 26, SIM_MAP_SIZE))).toBe(true);
    expect(collectTexts(screen.view)).toContain('只卖本市');
    const missingBtn = findByLabel(
      screen.view,
      'building-missing-channel-button',
    ) as ButtonContainer | null;
    expect(missingBtn).not.toBeNull();
    pressButton(missingBtn);
    expect(buildCtrl.getMode()).toBe('tray');
    expect(buildCtrl.getSnapshot(BASE_TIME)).toMatchObject({
      selectedCategory: 'hubs',
      focusedCatalogItemId: 'river_port',
    });
    expect(findByLabel(screen.view, 'build-card-focus-river_port')).not.toBeNull();
    buildCtrl.closeTray();

    // 补齐码头 + 货运站 + 国内机场，仍空心 -> 缺失通道变为 neighbor（邻居头像）
    upsertFacility(state, {
      id: 401,
      kind: 'transport_facility',
      subtype: 'riverPort',
      level: 1,
      anchorX: 16,
      anchorY: 18,
      width: 3,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 402,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      anchorX: 20,
      anchorY: 18,
      width: 4,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 403,
      kind: 'transport_facility',
      subtype: 'domesticAirport',
      level: 1,
      anchorX: 30,
      anchorY: 18,
      width: 8,
      depth: 6,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    session.notifyStateMutated();

    expect(getBuildingTradeDestination(state, officeNeedNeighbor).missingChannel).toBe('neighbor');
    const officeTile = tileIndexOf(28, 26, SIM_MAP_SIZE);
    expect(screen.buildHost?.openInspectBubbleAtTile(officeTile)).toBe(true);
    const neighborBtn = findByLabel(
      screen.view,
      'building-missing-channel-button',
    ) as ButtonContainer | null;
    expect(neighborBtn).not.toBeNull();
    pressButton(neighborBtn);

    // 直接进入 F7 货运视图
    expect(screen.getServiceDataViewState()).toMatchObject({
      mode: 'freight',
      freightSubMode: 'all',
    });
    expect(findByLabel(screen.view, 'freight-tab-all')).not.toBeNull();

    // 点左上返回能回到原 E2 气泡
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('none');
    expect(findByLabel(screen.view, 'workplace-bubble-content')).not.toBeNull();
    expect(collectTexts(screen.view)).toContain('只卖本市');

    screen.destroy();
  });

  it('G5 气泡消费 getBorderPortTradeInfo 展示真实“每天 N”与“过路 +¥N/天”且无断开按钮', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 8, money: 500_000_000 });
    const state = session.getState();
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeSampleRegionResult(),
      3,
    );

    const tradeInfo = getBorderPortTradeInfo(state, 'pair-e', 'highway');
    expect(tradeInfo).toMatchObject({ dailyCargoUnits: 340, tollAmount: 29_000 });

    const pair = makeBorderPair('pair-e', 'E', 120);
    const hwPort = pair.ports.highway;
    if (!hwPort) throw new Error('expected highway port');
    const built = createBorderPortBubbleContent(
      {
        pairId: pair.pairId,
        edge: pair.edge,
        kind: 'highway',
        cell: 120,
        tileIndex: tileIndexOf(255, 120, SIM_MAP_SIZE),
        displayStatus: 'connected',
        countdownText: '已接通',
        shortBadgeText: '已接通',
        isUrgentOrange: false,
        isLegacyStub: false,
        waitingReason: null,
        freezeProgress: null,
        connectButton: {
          visible: false,
          enabled: false,
          recommendedTool: 'two_lane',
          alternativeTool: null,
          requiredLevel: 1,
          disabledReason: null,
          label: '去接上',
        },
        showFirstConnectGuide: false,
        dailyFreight: 0,
        dailyToll: 0,
        everConnected: true,
        ourSide: hwPort.ourSide,
        neighborSide: hwPort.neighborSide,
        neighborCityId: pair.neighborCityId,
        neighborName: pair.neighborName,
        neighborAvatarId: pair.neighborAvatarId,
      },
      {},
      { nowMs: BASE_TIME, tradeInfo },
    );
    expect(built.content.label).toBe('border-bubble-g5');
    expect(collectTexts(built.content)).toEqual(
      expect.arrayContaining(['北岭 ·', '高速', '每天 340', '过路 +¥290/天']),
    );
    expect(countButtons(built.content)).toBe(0);
    built.content.destroy({ children: true });
  });

  it('F7 货运视图：F0 托盘 2 级解锁带“新”标、5 分项切换与未解锁提示、稳态相位控制与返回回 F0', async () => {
    const terrain = makeTerrain({ coastal: true, navigableRiverColX: 15, seaColX: 50 });
    // 先测 Lv1 锁态
    const lv1Session = createCitySimSession({ terrain, level: 1, money: 500_000 });
    const lv1Screen = createCityScreen(
      METRICS,
      makeCityState(terrain, { city: { ...makeCityState(terrain).city, level: 1 } }),
      {
        onRetryTerrain: () => undefined,
        simSession: lv1Session,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );
    lv1Screen.openViewTray();
    pressButton(findByLabel(lv1Screen.view, 'view-tray-freight') as ButtonContainer);
    expect(lv1Screen.getServiceDataViewState().mode).toBe('none');
    expect(collectTexts(lv1Screen.view).join(' ')).toContain('Lv2 解锁');
    lv1Screen.destroy();

    // Lv3：全部/水运/铁路解锁，公路（Lv7）与航空（Lv8）锁住
    const session = createCitySimSession({ terrain, level: 3, money: 500_000_000 });
    const state = session.getState();
    upsertFacility(state, {
      id: 101,
      kind: 'transport_facility',
      subtype: 'riverPort',
      level: 1,
      anchorX: 16,
      anchorY: 18,
      width: 3,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeSampleRegionResult(),
      3,
    );
    session.notifyStateMutated();

    const pairE = makeBorderPair('pair-e', 'E', 120);
    const pairW = makeBorderPair('pair-w', 'W', 120);
    const borderCtrl = createBorderController({
      cityId: 'city-trade-ui',
      session,
      client: {
        listBorderPorts: vi.fn().mockResolvedValue({
          serverTime: BASE_TIME,
          portsVersion: 1,
          runningPort: null,
          pairs: [pairE, pairW],
        }),
        checkBorderEdge: vi.fn(),
      },
      storage: makeMemoryKvStorage(),
      getPlayerId: () => 'p-1',
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    await borderCtrl.refreshBorderPorts();

    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, { city: { ...makeCityState(terrain).city, level: 3 } }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        borderController: borderCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );

    // 打开 F0 视图托盘：Lv3 下货运按钮带“新”标签
    screen.openViewTray();
    expect(findByLabel(screen.view, 'view-tray-new-freight')).not.toBeNull();
    pressButton(findByLabel(screen.view, 'view-tray-freight') as ButtonContainer);
    expect(screen.getServiceDataViewState()).toMatchObject({
      mode: 'freight',
      freightSubMode: 'all',
    });
    expect(state.seenNewTags.has('view:freight')).toBe(true);

    // 5 个分项全部渲染；点未解锁公路（Lv7）弹出 Lv7 解锁，不切换分项
    expect(findByLabel(screen.view, 'freight-tab-all')).not.toBeNull();
    expect(findByLabel(screen.view, 'freight-tab-highway')).not.toBeNull();
    expect(findByLabel(screen.view, 'freight-tab-rail')).not.toBeNull();
    expect(findByLabel(screen.view, 'freight-tab-waterway')).not.toBeNull();
    expect(findByLabel(screen.view, 'freight-tab-air')).not.toBeNull();

    pressButton(findByLabel(screen.view, 'freight-tab-highway') as ButtonContainer);
    expect(screen.getServiceDataViewState().freightSubMode).toBe('all');
    expect(collectTexts(screen.view).join(' ')).toContain('Lv7 解锁');

    // 点已解锁水运分项：切换并更新货运渲染层
    pressButton(findByLabel(screen.view, 'freight-tab-waterway') as ButtonContainer);
    expect(screen.getServiceDataViewState().freightSubMode).toBe('waterway');
    screen.setFreightAnimationPhase(0.5);
    expect(screen.getFreightOverlayStats()).toMatchObject({
      active: true,
      subMode: 'waterway',
      frozenPhase: 0.5,
    });
    expect(screen.getFreightOverlayStats()?.flowCount).toBeGreaterThan(0);
    expect(screen.getFreightOverlayStats()?.tollBadgeCount).toBeGreaterThan(0);

    // 点返回回到 F0 视图托盘，且“新”角标已消失
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('none');
    expect(findByLabel(screen.view, 'view-tray-body')).not.toBeNull();
    expect(findByLabel(screen.view, 'view-tray-new-freight')).toBeNull();

    borderCtrl.dispose();
    screen.destroy();
  });

  it('C19: F7 货运视图下仅推进时间或触发闪光时命中缓存，不重复重建货运视图模型', () => {
    const terrain = makeTerrain({ coastal: false, navigableRiverColX: 15 });
    const session = createCitySimSession({
      terrain,
      level: 8,
      money: 500_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();
    upsertFacility(state, {
      id: 101,
      kind: 'transport_facility',
      subtype: 'riverPort',
      level: 1,
      anchorX: 16,
      anchorY: 18,
      width: 3,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeSampleRegionResult(),
      3,
    );
    session.notifyStateMutated();

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    const buildVmSpy = vi.spyOn(tradeControllerModule, 'buildFreightViewModel');
    screen.openServiceDataView('freight', { freightSubMode: 'all' });
    expect(buildVmSpy).toHaveBeenCalledTimes(1);

    // 连续推进时间仅递增 simTime / session.version（货流与建筑未变），应命中缓存不重建
    session.stepFrame(BASE_TIME + 1_000);
    session.stepFrame(BASE_TIME + 2_000);
    expect(buildVmSpy).toHaveBeenCalledTimes(1);

    // 切换分项后才重建一次
    pressButton(findByLabel(screen.view, 'freight-tab-waterway') as ButtonContainer);
    expect(buildVmSpy).toHaveBeenCalledTimes(2);

    buildVmSpy.mockRestore();
    screen.destroy();
  });

  it('C2b 过路费来源视图：从 C1 进入、全城高亮与“每天 +¥N”标题、点高亮边界接口弹 G5、返回回 C1', async () => {
    const terrain = makeTerrain({ coastal: false, navigableRiverColX: 15 });
    const session = createCitySimSession({ terrain, level: 8, money: 500_000_000 });
    const state = session.getState();
    upsertFacility(state, {
      id: 101,
      kind: 'transport_facility',
      subtype: 'riverPort',
      level: 1,
      anchorX: 16,
      anchorY: 18,
      width: 3,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    state.recentHourlyLedger.push({
      gameHour: 12,
      residentialTax: 4_000,
      commercialTax: 2_000,
      industrialTax: 1_000,
      agriculturalTax: 0,
      toll: 1_600,
      roads: 800,
      rail: 0,
      transit: 0,
      utilities: 0,
      publicServices: 0,
      wasteAndPark: 0,
      rewardBuildings: 0,
      endMoney: state.money,
    });
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeSampleRegionResult(),
      3,
    );
    session.notifyStateMutated();

    const pairE = makeBorderPair('pair-e', 'E', 120);
    const pairW = makeBorderPair('pair-w', 'W', 120);
    const borderCtrl = createBorderController({
      cityId: 'city-trade-ui',
      session,
      client: {
        listBorderPorts: vi.fn().mockResolvedValue({
          serverTime: BASE_TIME,
          portsVersion: 1,
          runningPort: null,
          pairs: [pairE, pairW],
        }),
        checkBorderEdge: vi.fn(),
      },
      storage: makeMemoryKvStorage(),
      getPlayerId: () => 'p-1',
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    await borderCtrl.refreshBorderPorts();

    const econCtrl = createEconomyController({
      session,
      getBorderPorts: () => extractFreightBorderPortsFromPairs(borderCtrl.store.get().pairs),
      now: () => BASE_TIME,
    });

    const screen = createCityScreen(METRICS, makeCityState(terrain), {
      onRetryTerrain: () => undefined,
      simSession: session,
      borderController: borderCtrl,
      economyController: econCtrl,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    // 从 C1 钱的小卡点“过路费”进入 C2b
    screen.openEconomyCard();
    const tollBtn = findByLabel(screen.view, 'economy-pill-toll') as ButtonContainer | null;
    expect(tollBtn).not.toBeNull();
    pressButton(tollBtn);

    expect(screen.getEconomyViewCategory()).toBe('toll');
    expect(findByLabel(screen.view, 'economy-view-legend')).not.toBeNull();
    expect(findByLabel(screen.view, 'economy-view-empty-hint')).toBeNull();
    // 总过路费 = 29,000 + 9,500 = 38,500 分 = ¥385/天
    expect(collectTexts(screen.view).join(' ')).toContain('过路费 · 每天 +¥385');

    // 点击高亮的高速接口格 (255, 120) 弹出 G5 气泡并显示真实货量与过路费
    const tollOverlay = econCtrl.getEconomyOverlayData('toll');
    const tapped = screen.buildHost?.handleEconomyMapTap(
      {
        tileX: 255,
        tileY: 120,
        screenX: 0,
        screenY: 0,
        worldX: 0,
        worldY: 0,
        inEdgeGuardZone: false,
      },
      tollOverlay,
    );
    expect(tapped).toBe(true);
    expect(findByLabel(screen.view, 'border-bubble-g5')).not.toBeNull();
    expect(collectTexts(screen.view)).toEqual(
      expect.arrayContaining(['每天 340', '过路 +¥290/天']),
    );

    // 点左上返回回到 C1 钱的小卡
    pressButton(findByLabel(screen.view, 'economy-view-back') as ButtonContainer);
    expect(screen.getEconomyViewCategory()).toBeNull();
    expect(findByLabel(screen.view, 'economy-mini-card')).not.toBeNull();

    borderCtrl.dispose();
    screen.destroy();
  });

  it('D15 枢纽托盘（内陆隐藏国际港）、放置高亮、国际机场差价 ¥300,000 升级预览与首次建码头触发 B5 订阅', async () => {
    // 1. 内陆城市托盘隐藏国际港
    const inlandTerrain = makeTerrain({ coastal: false, navigableRiverColX: 15 });
    const inlandSession = createCitySimSession({
      terrain: inlandTerrain,
      level: 10,
      money: 500_000_000,
    });
    const inlandScreen = createCityScreen(
      METRICS,
      makeCityState(inlandTerrain, { city: { ...makeCityState(inlandTerrain).city, level: 10 } }),
      {
        onRetryTerrain: () => undefined,
        simSession: inlandSession,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );
    inlandScreen.buildHost?.openTray('hubs');
    expect(findByLabel(inlandScreen.view, 'build-card-river_port')).not.toBeNull();
    expect(findByLabel(inlandScreen.view, 'build-card-domestic_airport')).not.toBeNull();
    expect(findByLabel(inlandScreen.view, 'build-card-international_airport')).not.toBeNull();
    expect(findByLabel(inlandScreen.view, 'build-card-international_port')).toBeNull();
    inlandScreen.destroy();

    // 2. 沿海城市展示 4 张卡，选内河码头后合法格高亮非空，首次建造触发 B5，9 级国际机场原地升级显示差价 ¥300,000
    const coastalTerrain = makeTerrain({ coastal: true, navigableRiverColX: 15, seaColX: 40 });
    const session = createCitySimSession({
      terrain: coastalTerrain,
      level: 10,
      money: 500_000_000,
    });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 20 }, (_, dy) => tileIndexOf(19, 14 + dy, SIM_MAP_SIZE)),
      status: 'active',
    });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 18 }, (_, dx) => tileIndexOf(20 + dx, 19, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, {
      id: 501,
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
    upsertBuilding(state, {
      id: 601,
      type: 'residential',
      anchorX: 28,
      anchorY: 22,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [20, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
    session.notifyStateMutated();

    const requestSubscribe = vi.fn().mockResolvedValue(['border_deadline']);
    const notifyCtrl = createNotifySubscribeController({
      requestSubscribeMessage: requestSubscribe,
      client: {
        subscribeNotify: vi.fn().mockResolvedValue({
          serverTime: BASE_TIME,
          quotas: { border_deadline: 1, bankrupt_deadline: 0 },
        }),
      },
      storage: makeMemoryKvStorage(),
      getPlayerId: () => 'player-ui-hub',
      getIsOnline: () => true,
    });

    const screen = createCityScreen(
      METRICS,
      makeCityState(coastalTerrain, { city: { ...makeCityState(coastalTerrain).city, level: 10 } }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        notifySubscribeController: notifyCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );
    const buildHost = screen.buildHost;
    expect(buildHost).not.toBeNull();
    if (!buildHost) throw new Error('expected buildHost');
    const buildCtrl = buildHost.buildController;

    buildHost.openTray('hubs');
    expect(findByLabel(screen.view, 'build-card-international_port')).not.toBeNull();

    // 选内河码头并确认建造 -> 触发 B5 订阅授权
    expect(buildCtrl.selectTool('river_port')).toEqual({ ok: true, tool: 'river_port' });
    const riverHighlights = buildCtrl.setFacilityHighlightViewport({
      minX: 14,
      maxX: 24,
      minY: 14,
      maxY: 28,
    });
    expect(riverHighlights.length).toBeGreaterThan(0);
    buildCtrl.setFacilityPlacementAnchor(16, 18);
    expect(buildCtrl.confirmPreview(BASE_TIME).ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(requestSubscribe).toHaveBeenCalledTimes(1);

    // 9 级国际机场覆盖国内机场：价格气泡显示“升级差价 ¥300,000”，且多出格旧楼进入征收列表
    expect(buildCtrl.selectTool('international_airport')).toEqual({
      ok: true,
      tool: 'international_airport',
    });
    buildCtrl.setFacilityPlacementAnchor(20, 20);
    const upgradeSnap = buildCtrl.getSnapshot(BASE_TIME);
    const priceModel = formatPriceBubbleModel(upgradeSnap);
    expect(upgradeSnap.facilityPlacePreview?.facilityCost).toBe(30_000_000);
    expect(priceModel?.primaryLine).toContain(`升级差价 ${formatCardMoney(30_000_000)}`);
    expect(priceModel?.expropriatedCount).toBe(1);
    expect(upgradeSnap.facilityPlacePreview?.expropriatedBuildingIds).toEqual([601]);

    screen.destroy();
  });
});
