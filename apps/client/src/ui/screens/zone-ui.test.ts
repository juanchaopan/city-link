import type { SyncBuilding } from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  type CityPopulationSummary,
  createGoldenTestTerrain,
  type EmptyZoneTileDiagnosis,
  rebuildRoadGridAndGraph,
  recomputeUtilities,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import { Graphics } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBuildController } from '../../game/build-controller';
import { createCitySimSession, type ReadonlyBuildingRenderItem } from '../../game/city-sim-bridge';
import type { CityScreenState } from '../../game/start-flow';
import { MINUS_SIGN } from '../format';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createDemolishBubbleContent, resolveDemolishBubbleTitle } from './build-bubbles';
import { createBuildModeUi, formatPriceBubbleModel } from './build-mode-ui';
import {
  createEmptyZoneBubbleContent,
  createFarmBubbleContent,
  createResidentialBubbleContent,
  createWorkplaceBubbleContent,
} from './building-bubbles';
import { createCityScreen } from './city-screen';
import { createPopulationMiniCard, formatPopulationDelta1h } from './population-card';
import { createPopulationViewUi } from './population-view';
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

const BASE_TIME = 1_730_000_000_000;

function makeTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 310,
      salt: 0,
      terrainScore: 85,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeCityState(terrain: TerrainData, level = 4, money = 5_000_000): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'city-zone-test',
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
      terrainFileId: 't1',
      terrainCacheKey: 'k1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
    },
    sessionId: 'sess-zone',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money,
    displayMoney: money,
    logicalMoney: money,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    pendingBatchCount: 0,
    isSyncing: false,
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 0,
    satisfactionTier: 'normal',
    xpForNextLevel: 500,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: BASE_TIME,
    updateOverlay: 'none',
  };
}

function makeBuildingItem(
  overrides: Partial<ReadonlyBuildingRenderItem>,
): ReadonlyBuildingRenderItem {
  return {
    id: 101,
    type: 'residential',
    category: 'residential',
    variant: 0,
    variantName: '多层公寓',
    styleSeed: 1,
    anchorX: 22,
    anchorY: 49,
    width: 2,
    depth: 2,
    doorDir: 0,
    density: 'medium',
    stars: 2,
    solidStars: 2,
    visualStars: 2,
    status: 'active',
    statusSince: 0,
    residentsByEdu: [6, 20, 14, 6],
    jobsByStars: [0, 0, 0, 0],
    totalResidents: 46,
    totalJobs: 0,
    filledJobs: 0,
    unemployedResidents: 2,
    satisfaction: 790,
    satisfactionTier: 3,
    hasWater: true,
    hasPower: true,
    hasNearbyMall: true,
    envAvg: 10,
    missingChannel: null,
    sellDestinationText: '',
    pollutionTier: 'none',
    dailyOutput: 0,
    ...overrides,
  };
}

function makeSampleSummary(overrides?: Partial<CityPopulationSummary>): CityPopulationSummary {
  return {
    totalPopulation: 8_450,
    populationDelta1h: 32,
    residentsByEdu: [1_000, 3_600, 2_850, 1_000],
    starCap: 2,
    byStar: [
      { star: 1, eduResidents: 4_800, jobs: 4_400 },
      { star: 2, eduResidents: 3_650, jobs: 3_930 },
    ],
    totalJobs: 8_330,
    filledJobs: 8_330,
    emptyJobs: 0,
    unemployedCount: 120,
    ...overrides,
  };
}

function makeRawBuilding(
  id: number,
  type: SyncBuilding['type'],
  category: string,
  x: number,
  y: number,
): SyncBuilding {
  return {
    id,
    type,
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category,
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: type === 'residential' ? [10, 20, 10, 0] : [0, 0, 0, 0],
    jobsByStars: type === 'residential' ? [0, 0, 0, 0] : [40, 30, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

describe('D5 / D9 / E1 / E2 / E6 / E12 / C3 / F4 界面与交互', () => {
  let cleanupCanvas: () => void;

  beforeAll(() => {
    cleanupCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    cleanupCanvas();
  });

  it('D5 划区模式渲染第三行密度锁、右侧四根需求条，农业隐藏密度排，并正确生成征收/不退款/差额气泡', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({
      terrain,
      level: 4,
      money: 5_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();
    const roadTiles: number[] = [];
    for (let x = 20; x <= 32; x += 1) roadTiles.push(tileIndexOf(x, 50, SIM_MAP_SIZE));
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: roadTiles,
      status: 'active',
    });
    upsertBuilding(state, makeRawBuilding(801, 'commercial', 'retail', 24, 51));
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const controller = createBuildController({ session, nowMs: () => BASE_TIME });
    const onSelectZoneDensity = vi.fn((tier: 'low' | 'medium' | 'high') => {
      controller.setZoneDensityCap(tier);
    });
    const ui = createBuildModeUi(METRICS, {
      onBack: vi.fn(),
      onPressToolPill: vi.fn(),
      onSelectHighwayElevated: vi.fn(),
      onSelectInterchangeTemplate: vi.fn(),
      onSelectZoneDensity,
      onCancelPreview: vi.fn(),
      onConfirmPreview: vi.fn(),
    });

    controller.selectTool('zone_residential');
    controller.setZoneDensityCap('medium');
    controller.beginStroke(23, 51);
    controller.updateStroke(27, 53);
    controller.endStroke();

    const snap = controller.getSnapshot(BASE_TIME);
    const model = formatPriceBubbleModel(snap);
    expect(model).not.toBeNull();
    expect(model?.expropriatedCount).toBe(1);
    expect(model?.expropriatedPopulation).toBe(70);
    expect(model?.canConfirm).toBe(true);

    ui.update({
      snapshot: snap,
      moneyFen: 5_000_000,
      disconnected: false,
      previewAnchor: { x: 195, y: 420 },
      level: 4,
      demandBars: [8_000, 5_000, 3_000, 6_000],
    });
    expect(findByLabel(ui.view, 'build-zone-density-row')).not.toBeNull();
    expect(findByLabel(ui.view, 'build-zone-demand-card')).not.toBeNull();

    // 点击高密度（Lv4 未解锁）触发回调，控制器返回 Lv6 锁
    const highBtn = findByLabel(ui.view, 'build-zone-density-high') as ButtonContainer;
    pressButton(highBtn);
    expect(onSelectZoneDensity).toHaveBeenCalledWith('high');
    expect(controller.setZoneDensityCap('high')).toEqual({
      ok: false,
      locked: true,
      unlockLevel: 6,
    });

    // 农业隐藏密度排但保留右侧需求条
    controller.selectTool('zone_agriculture');
    ui.update({
      snapshot: controller.getSnapshot(BASE_TIME),
      moneyFen: 5_000_000,
      disconnected: false,
      previewAnchor: null,
      level: 4,
      demandBars: [8_000, 5_000, 3_000, 6_000],
    });
    expect(findByLabel(ui.view, 'build-zone-density-row')).toBeNull();
    expect(findByLabel(ui.view, 'build-zone-demand-card')).not.toBeNull();

    // 降密预览写「不退款」；资金不足写「差 ¥...」并置灰确认按钮
    controller.selectTool('zone_residential');
    controller.setZoneDensityCap('medium');
    controller.beginStroke(22, 48);
    controller.updateStroke(25, 49);
    controller.endStroke();
    controller.confirmPreview(BASE_TIME);

    controller.setZoneDensityCap('low');
    controller.beginStroke(22, 48);
    controller.updateStroke(25, 49);
    controller.endStroke();
    const downModel = formatPriceBubbleModel(controller.getSnapshot(BASE_TIME));
    expect(downModel?.primaryLine).toBe('不退款');
    expect(downModel?.canConfirm).toBe(true);

    session.setMoney(0);
    controller.setZoneDensityCap('medium');
    controller.beginStroke(28, 48);
    controller.updateStroke(30, 49);
    controller.endStroke();
    const poorModel = formatPriceBubbleModel(controller.getSnapshot(BASE_TIME));
    expect(poorModel?.shortfallText).toContain('差 ¥');
    expect(poorModel?.canConfirm).toBe(false);

    ui.destroy();
  });

  it('D9 / D9b 拆除气泡正确展示单栋「住宅/商业/工业/农业 + 分区」、批量框选与取消空分区', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, enableHourlyPipeline: false });
    const state = session.getState();
    upsertBuilding(state, makeRawBuilding(1, 'residential', 'residential', 20, 20));
    upsertBuilding(state, makeRawBuilding(2, 'commercial', 'retail', 24, 20));
    upsertBuilding(state, makeRawBuilding(3, 'industrial', 'consumerGood', 28, 20));
    upsertBuilding(state, makeRawBuilding(4, 'agricultural', 'grain', 32, 20));
    session.notifyStateMutated();
    const simSnap = session.getRenderSnapshot(BASE_TIME);

    const emptyBase = {
      valid: true,
      canAfford: true,
      canConfirm: true,
      totalCost: 0,
      shortfall: 0,
      undoWindowSec: 10,
      roadSegmentIds: [],
      facilityIds: [],
      buildingIds: [],
      disconnectedBuildingIds: [],
      disconnectedBuildingCount: 0,
      disconnectedPopulation: 0,
      demolishedBuildingPopulation: 0,
      totalAffectedPopulation: 0,
    } as const;

    const types: readonly [number, string][] = [
      [1, '住宅 + 分区'],
      [2, '商业 + 分区'],
      [3, '工业 + 分区'],
      [4, '农业 + 分区'],
    ];
    for (const [id, expectedTitle] of types) {
      expect(
        resolveDemolishBubbleTitle(emptyBase, simSnap, {
          valid: true,
          canAfford: true,
          canConfirm: true,
          totalCost: 0,
          shortfall: 0,
          undoWindowSec: 10,
          buildingIds: [id],
          zoneTiles: [1, 2, 3, 4],
          affectedCount: 40,
        }),
      ).toBe(expectedTitle);
    }

    const batchTitle = resolveDemolishBubbleTitle(emptyBase, simSnap, {
      valid: true,
      canAfford: true,
      canConfirm: true,
      totalCost: 0,
      shortfall: 0,
      undoWindowSec: 10,
      buildingIds: [1, 2],
      zoneTiles: [1, 2, 3, 4, 5, 6],
      affectedCount: 110,
    });
    expect(batchTitle).toBe('已选 2 栋楼 · 6 格分区');

    const emptyZoneTitle = resolveDemolishBubbleTitle(emptyBase, simSnap, {
      valid: true,
      canAfford: true,
      canConfirm: true,
      totalCost: 0,
      shortfall: 0,
      undoWindowSec: 10,
      buildingIds: [],
      zoneTiles: [10, 11, 12],
      affectedCount: 0,
    });
    expect(emptyZoneTitle).toBe('取消分区 · 3 格');

    const onConfirm = vi.fn();
    const bubble = createDemolishBubbleContent(emptyBase, simSnap, onConfirm, {
      zonePreview: {
        valid: true,
        canAfford: true,
        canConfirm: true,
        totalCost: 0,
        shortfall: 0,
        undoWindowSec: 10,
        buildingIds: [1],
        zoneTiles: [1, 2, 3, 4],
        affectedCount: 40,
      },
    });
    expect(collectTexts(bubble.content)).toContain('住宅 + 分区');
    pressButton(findByLabel(bubble.content, 'demolish-confirm-button') as ButtonContainer);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    bubble.content.destroy({ children: true });
  });

  it('E1 / E2 / E6 / E12 气泡渲染完整信息并响应车流路线与缺通道点击回调', () => {
    const onTraffic = vi.fn();
    const e1 = createResidentialBubbleContent(makeBuildingItem({}), {
      onTrafficInspect: onTraffic,
    });
    expect(collectTexts(e1.content)).toEqual(expect.arrayContaining(['多层公寓', '46']));
    pressButton(findByLabel(e1.content, 'building-inspect-traffic-button') as ButtonContainer);
    expect(onTraffic).toHaveBeenCalledWith(101);
    e1.content.destroy({ children: true });

    const onChannel = vi.fn();
    const e2 = createWorkplaceBubbleContent(
      makeBuildingItem({
        id: 202,
        type: 'industrial',
        category: 'consumerGood',
        variantName: '食品厂',
        stars: 2,
        solidStars: 1,
        filledJobs: 112,
        totalJobs: 130,
        missingChannel: 'riverPort',
        sellDestinationText: '销往本城',
        pollutionTier: 'light',
      }),
      { onTrafficInspect: onTraffic, onOpenChannelTool: onChannel },
    );
    expect(collectTexts(e2.content)).toEqual(
      expect.arrayContaining(['食品厂', '112 / 130', '销往本城']),
    );
    pressButton(findByLabel(e2.content, 'building-missing-channel-button') as ButtonContainer);
    expect(onChannel).toHaveBeenCalledWith('riverPort');
    e2.content.destroy({ children: true });

    const e6 = createFarmBubbleContent(
      makeBuildingItem({
        id: 303,
        type: 'agricultural',
        category: 'grain',
        variantName: '稻田',
        stars: 1,
        dailyOutput: 120,
      }),
    );
    expect(collectTexts(e6.content)).toEqual(expect.arrayContaining(['稻田', '每天 120']));
    expect(findByLabel(e6.content, 'building-inspect-traffic-button')).toBeNull();
    e6.content.destroy({ children: true });

    const diag: EmptyZoneTileDiagnosis = {
      tileIndex: 100,
      zone: 'residential',
      densityCap: 'low',
      isEmptyZone: true,
      missingRoad: false,
      missingWater: true,
      missingPower: true,
      lowDemand: true,
      onSlope: false,
      ready: false,
      reasons: ['missingWater', 'missingPower', 'lowDemand'],
      primaryReason: 'missingWater',
    };
    const e12 = createEmptyZoneBubbleContent(diag);
    expect(collectTexts(e12.content)).toContain('住宅用地');
    e12.content.destroy({ children: true });
  });

  it('C3 人口小卡与 F4/F4a/F4b 视图完整支持分项切换、图例切换与返回层叠', () => {
    expect(formatPopulationDelta1h(32)).toBe('+32/小时');
    expect(formatPopulationDelta1h(-10)).toBe(`${MINUS_SIGN}10/小时`);

    const onViewMap = vi.fn();
    const c3 = createPopulationMiniCard({
      summary: makeSampleSummary(),
      anchorY: 130,
      viewportWidth: METRICS.width,
      instant: true,
      onViewMap,
    });
    expect(collectTexts(c3.view)).toEqual(
      expect.arrayContaining(['8,450', '+32/小时', '120', '看地图 ›']),
    );
    pressButton(findByLabel(c3.view, 'population-card-view-map') as ButtonContainer);
    expect(onViewMap).toHaveBeenCalledTimes(1);
    c3.destroy();

    const onSelectMode = vi.fn();
    const onBack = vi.fn();
    const f4 = createPopulationViewUi(METRICS, {
      onBack,
      onPressTitlePill: vi.fn(),
      onSelectMode,
    });
    const summary = makeSampleSummary();

    f4.update({ mode: 'population', summary });
    expect(findByLabel(f4.view, 'population-view-compact-card')).not.toBeNull();
    expect(findByLabel(f4.view, 'population-view-edu-legend')).toBeNull();
    expect(findByLabel(f4.view, 'population-view-mall-legend')).toBeNull();

    pressButton(findByLabel(f4.view, 'population-tab-education') as ButtonContainer);
    expect(onSelectMode).toHaveBeenCalledWith('education');

    f4.update({ mode: 'education', summary });
    expect(findByLabel(f4.view, 'population-view-edu-legend')).not.toBeNull();

    f4.update({ mode: 'mall', summary });
    expect(findByLabel(f4.view, 'population-view-mall-legend')).not.toBeNull();

    pressButton(findByLabel(f4.view, 'population-view-back') as ButtonContainer);
    expect(onBack).toHaveBeenCalledTimes(1);
    f4.destroy();
  });

  it('主界面完整串通：C3 → F4 → 返回 C3、F0 视图托盘 → F4 → 返回 F0，以及 E2 缺通道跳转建造托盘', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({
      terrain,
      level: 4,
      money: 5_000_000,
      enableHourlyPipeline: false,
    });
    const state = session.getState();
    const roadTiles: number[] = [];
    for (let x = 20; x <= 32; x += 1) roadTiles.push(tileIndexOf(x, 50, SIM_MAP_SIZE));
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: roadTiles,
      status: 'active',
    });
    upsertFacility(state, {
      id: 501,
      kind: 'utility_plant',
      subtype: 'water_plant',
      level: 1,
      anchorX: 20,
      anchorY: 48,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertBuilding(state, makeRawBuilding(901, 'industrial', 'consumerGood', 24, 51));
    state.localMarketSnapshot.buildingSolidStars.set(901, 1);
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
    recomputeUtilities(state, BALANCE_CONFIG_V1);
    session.notifyStateMutated();

    const controller = createBuildController({ session, nowMs: () => BASE_TIME });
    const screen = createCityScreen(METRICS, makeCityState(terrain, 4), {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: controller,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    // 1. 点顶部人口胶囊展开 C3 → 点「看地图 ›」进入 F4 → 点返回回到 C3
    pressButton(findByLabel(screen.view, 'city-population-pill') as ButtonContainer);
    expect(findByLabel(screen.view, 'population-mini-card')).not.toBeNull();

    pressButton(findByLabel(screen.view, 'population-card-view-map') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('population');
    expect(findByLabel(screen.view, 'population-view-root')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-hud-layer')?.visible).toBe(false);

    pressButton(findByLabel(screen.view, 'population-tab-mall') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('mall');

    pressButton(findByLabel(screen.view, 'population-view-back') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('off');
    expect(findByLabel(screen.view, 'population-mini-card')).not.toBeNull();
    expect(findByLabel(screen.view, 'city-hud-layer')?.visible).toBe(true);

    // 2. 点底部视图按钮打开 F0 → 点「人口岗位」进入 F4 → 点返回回到 F0
    pressButton(findByLabel(screen.view, 'city-dock-view') as ButtonContainer);
    expect(findByLabel(screen.view, 'view-tray-population')).not.toBeNull();

    pressButton(findByLabel(screen.view, 'view-tray-population') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('population');

    pressButton(findByLabel(screen.view, 'population-view-back') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('off');
    expect(findByLabel(screen.view, 'view-tray-population')).not.toBeNull();

    // 3. 点 2★ 食品厂打开 E2 气泡 → 点缺码头图标打开建造托盘并切至港口机场分类
    const opened = screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(24, 51, SIM_MAP_SIZE));
    expect(opened).toBe(true);
    const channelBtn = findByLabel(
      screen.view,
      'building-missing-channel-button',
    ) as ButtonContainer;
    expect(channelBtn).not.toBeNull();
    pressButton(channelBtn);
    expect(controller.getMode()).toBe('tray');
    expect(controller.getSnapshot(BASE_TIME).selectedCategory).toBe('hubs');

    screen.destroy();
  });

  it('CityBuildHost 整点无分块变更时刷新 HUD/人口/税收并入队 SyncSink，活跃施工楼每 500 ms 节流刷新进度环', () => {
    const terrain = makeTerrain();
    let nowMs = BASE_TIME;
    const session = createCitySimSession({
      terrain,
      money: 1_000_000,
      level: 3,
      clockOriginMs: BASE_TIME,
      frameBudgetMs: 1_000,
    });
    const st = session.getState();
    addRoadSegment(st, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(20 + i, 50, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(st, {
      id: 501,
      kind: 'utility_plant',
      subtype: 'water_plant',
      level: 1,
      anchorX: 20,
      anchorY: 48,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(st, {
      id: 502,
      kind: 'utility_plant',
      subtype: 'thermal_power_plant',
      level: 1,
      anchorX: 23,
      anchorY: 48,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertBuilding(st, makeRawBuilding(601, 'residential', 'residential', 20, 51));
    upsertBuilding(st, makeRawBuilding(602, 'commercial', 'retail', 24, 51));
    rebuildRoadGridAndGraph(st, BALANCE_CONFIG_V1);
    recomputeUtilities(st, BALANCE_CONFIG_V1);
    session.notifyStateMutated(undefined, nowMs);

    const enqueued: {
      moneyDelta?: number;
      taxReportedByClass?: unknown;
      expenseReported?: number;
      changes?: unknown;
    }[] = [];
    let logicalMoney = 1_000_000;
    const syncSink = {
      enqueueLocalChanges: vi.fn(
        (input: {
          moneyDelta?: number;
          taxReportedByClass?: unknown;
          expenseReported?: number;
          changes?: unknown;
        }) => {
          enqueued.push(input);
          if (input.moneyDelta) logicalMoney += input.moneyDelta;
        },
      ),
      saveManager: { markDirty: vi.fn() },
    };

    const liveState: CityScreenState = {
      ...makeCityState(terrain, 3),
      clockNowMs: undefined,
      money: 1_000_000,
      displayMoney: 1_000_000,
      logicalMoney: 1_000_000,
    };
    const screen = createCityScreen(METRICS, liveState, {
      onRetryTerrain: () => undefined,
      simSession: session,
      getBuildSyncSink: () => syncSink,
      frozenSim: false,
      now: () => nowMs,
    });

    // 1. 跨过 2 个游戏小时（第 1 小时完成就业匹配与维护扣费，第 2 小时产出本城市场税收与维护扣费），入队 SyncSink 且外部状态同步不抹零
    nowMs = BASE_TIME + 60_000;
    screen.tickFrame(16);
    nowMs = BASE_TIME + 120_000;
    screen.tickFrame(16);
    const taxedEntry = enqueued.find((item) => (item.moneyDelta ?? 0) > 0);
    const maintEntry = enqueued.find((item) => (item.expenseReported ?? 0) > 0);
    expect(taxedEntry).toBeDefined();
    expect(taxedEntry?.taxReportedByClass).toBeDefined();
    expect(maintEntry).toBeDefined();
    expect(maintEntry?.moneyDelta).toBe(-(maintEntry?.expenseReported ?? 0));
    expect(logicalMoney).toBe(session.getState().money);

    // 模拟 SyncController 推回最新 logicalMoney：绝不将整点税收覆盖清零
    screen.updateHud({
      ...liveState,
      money: logicalMoney,
      displayMoney: logicalMoney,
      logicalMoney,
    });
    expect(session.getState().money).toBe(logicalMoney);

    // 2. 存在 constructing 活跃施工楼时每 500 ms 节流刷新一次，无施工楼时不空转
    upsertBuilding(st, {
      ...makeRawBuilding(699, 'residential', 'residential', 27, 51),
      status: 'constructing',
      statusSince: nowMs,
    });
    session.notifyStateMutated(undefined, nowMs);
    const clearSpy = vi.spyOn(Graphics.prototype, 'clear');
    clearSpy.mockClear();

    nowMs += 100;
    screen.tickFrame(100);
    const clearsAt100 = clearSpy.mock.calls.length;

    nowMs += 500;
    screen.tickFrame(500);
    const clearsAt600 = clearSpy.mock.calls.length;
    expect(clearsAt600).toBeGreaterThan(clearsAt100);

    clearSpy.mockRestore();
    screen.destroy();
  });
});
