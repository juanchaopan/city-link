import type { Climate, SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  BUILDING_SERVICE_FLAG,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeServiceCoverage,
  recomputeUtilities,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildGalleryState } from '../../gallery/fixtures';
import {
  buildServiceGalleryShowcase,
  SERVICE_GALLERY_SCREENS,
} from '../../gallery/service-showcase';
import { createZoneShowcaseTerrain } from '../../gallery/zone-showcase';
import { createBuildController } from '../../game/build-controller';
import { createCitySimSession, type ReadonlyBuildingRenderItem } from '../../game/city-sim-bridge';
import type { CityScreenState } from '../../game/start-flow';
import { MINUS_SIGN } from '../format';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { tokens } from '../tokens';
import { createDemolishBubbleContent, resolveDemolishBubbleTitle } from './build-bubbles';
import { formatPriceBubbleModel } from './build-mode-ui';
import { createBuildTray } from './build-tray';
import { createResidentialBubbleContent } from './building-bubbles';
import { createCityScreen } from './city-screen';
import {
  createParkBubbleContent,
  createPublicServiceBubbleContent,
  createRewardBuildingBubbleContent,
  createUtilityPlantBubbleContent,
  createWasteSiteBubbleContent,
  isWasteSiteOverloaded,
} from './facility-bubbles';
import {
  buildFallbackSatisfactionBreakdown,
  createSatisfactionMiniCard,
  getVisibleSatisfactionFactors,
  resolveSatisfactionFactorTarget,
} from './satisfaction-card';
import { createServiceViewUi } from './service-views';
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

function makeTerrain(climate: Climate = 'temperate'): TerrainData {
  const base = createZoneShowcaseTerrain(false);
  return { ...base, header: { ...base.header, climate } };
}

function makeCityState(terrain: TerrainData, level = 4, money = 5_000_000): CityScreenState {
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('expected city state');
  return {
    ...base,
    city: { ...base.city, climate: terrain.header.climate, level, xp: 0, money },
    terrain,
    money,
    displayMoney: money,
    logicalMoney: money,
    population: 120,
    satisfactionTier: 'good',
    clockNowMs: BASE_TIME,
  };
}

function seedConnectedNeighborhood(session: ReturnType<typeof createCitySimSession>): {
  readonly hospitalTile: number;
  readonly waterPlantTile: number;
  readonly stadiumTile: number;
  readonly parkTile: number;
  readonly wasteTile: number;
  readonly residentialTile: number;
} {
  const state = session.getState();
  const roadTiles: number[] = [];
  for (let x = 20; x <= 40; x += 1) roadTiles.push(tileIndexOf(x, 48, SIM_MAP_SIZE));
  addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: roadTiles, status: 'active' });

  const makeFac = (
    id: number,
    kind: SyncFacilityObject['kind'],
    subtype: string,
    rect: { readonly x: number; readonly y: number; readonly w: number; readonly d: number },
  ): SyncFacilityObject => ({
    id,
    kind,
    subtype,
    level: 1,
    anchorX: rect.x,
    anchorY: rect.y,
    width: rect.w,
    depth: rect.d,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });

  upsertFacility(state, makeFac(101, 'public_service', 'hospital', { x: 22, y: 45, w: 3, d: 3 }));
  upsertFacility(
    state,
    makeFac(102, 'utility_plant', 'groundwaterPlant', { x: 26, y: 46, w: 2, d: 2 }),
  );
  upsertFacility(
    state,
    makeFac(103, 'utility_plant', 'thermalPowerPlant', { x: 29, y: 46, w: 2, d: 2 }),
  );
  upsertFacility(state, makeFac(104, 'utility_plant', 'gasPlant', { x: 32, y: 46, w: 2, d: 2 }));
  upsertFacility(state, makeFac(105, 'reward_building', 'stadium', { x: 35, y: 44, w: 4, d: 4 }));
  upsertFacility(state, makeFac(106, 'park', 'park', { x: 22, y: 49, w: 2, d: 2 }));
  upsertFacility(state, makeFac(107, 'waste_site', 'waste_site', { x: 25, y: 49, w: 2, d: 1 }));

  const res: SyncBuilding = {
    id: 201,
    type: 'residential',
    anchorX: 28,
    anchorY: 49,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 0,
    styleSeed: 7,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [20, 40, 20, 10],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
  upsertBuilding(state, res);
  state.buildingRuntime.set(201, {
    buildingId: 201,
    doorDir: 0,
    densitySince: 0,
    starsSince: 0,
    visualStars: 2,
    visualStarSince: 0,
    incomeDayRing: [2000, 2000, 2000],
    lowPerfDays: 0,
    flags: 0,
    satisfaction: 740,
    envAvg: 15,
  });

  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeServiceCoverage(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeEnvironmentField(state, session.getTerrainView(), BALANCE_CONFIG_V1);
  session.notifyStateMutated(undefined, BASE_TIME, { zoneChanged: true, refreshDerived: true });

  return {
    hospitalTile: tileIndexOf(23, 46, SIM_MAP_SIZE),
    waterPlantTile: tileIndexOf(26, 46, SIM_MAP_SIZE),
    stadiumTile: tileIndexOf(36, 45, SIM_MAP_SIZE),
    parkTile: tileIndexOf(22, 49, SIM_MAP_SIZE),
    wasteTile: tileIndexOf(25, 49, SIM_MAP_SIZE),
    residentialTile: tileIndexOf(28, 49, SIM_MAP_SIZE),
  };
}

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('C4 满意度小卡与九因素跳转', () => {
  it('展示中央五档固定词且不含分数，Lv4 展示全部 9 项因素，Lv1 隐藏未解锁服务与垃圾', () => {
    expect(getVisibleSatisfactionFactors(4)).toHaveLength(9);
    expect(getVisibleSatisfactionFactors(1)).toHaveLength(7);
    expect(getVisibleSatisfactionFactors(1)).not.toContain('service');
    expect(getVisibleSatisfactionFactors(1)).not.toContain('waste');

    const breakdown = buildFallbackSatisfactionBreakdown('good', 500);
    const onSelect = vi.fn();
    const card = createSatisfactionMiniCard({
      breakdown,
      cityLevel: 4,
      anchorY: 120,
      viewportWidth: 390,
      instant: true,
      onSelectFactor: onSelect,
    });
    const texts = collectTexts(card.view);
    expect(texts).toContain('满意度');
    expect(texts).toContain('好');
    expect(texts.join('')).not.toContain('500');

    // 奖励建筑不可点击
    expect(resolveSatisfactionFactorTarget('reward').kind).toBe('none');
    const rewardNode = findByLabel(card.view, 'satisfaction-factor-reward');
    expect(rewardNode).not.toBeNull();
    expect((rewardNode as ButtonContainer).onPress).toBeUndefined();

    // 其余 8 项均可触发路由
    const svcBtn = findByLabel(card.view, 'satisfaction-factor-service') as ButtonContainer | null;
    expect(svcBtn).not.toBeNull();
    pressButton(svcBtn);
    expect(onSelect).toHaveBeenCalledWith('service', {
      kind: 'data-view',
      view: 'service',
      subMode: 'police',
    });
    card.destroy();
  });

  it('在 CityScreen 中点击表情展开 C4，跳转各视图后返回准确回到 C4', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    seedConnectedNeighborhood(session);
    const screen = createCityScreen(METRICS, makeCityState(terrain, 4), {
      onRetryTerrain: () => undefined,
      simSession: session,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    // 点顶栏表情胶囊展开 C4
    const satPill = findByLabel(screen.view, 'city-satisfaction-pill') as ButtonContainer | null;
    expect(satPill).not.toBeNull();
    pressButton(satPill);
    expect(findByLabel(screen.view, 'satisfaction-mini-card')).not.toBeNull();

    // 点垃圾 → F2b
    pressButton(findByLabel(screen.view, 'satisfaction-factor-waste') as ButtonContainer);
    expect(screen.getServiceDataViewState()).toMatchObject({
      mode: 'service',
      serviceSubMode: 'waste',
    });
    expect(findByLabel(screen.view, 'service-view-waste-rate-bar')).not.toBeNull();

    // 点左上返回 → 回到 C4
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('none');
    expect(findByLabel(screen.view, 'satisfaction-mini-card')).not.toBeNull();

    // 点工作 → F4 失业分项，返回回到 C4
    pressButton(findByLabel(screen.view, 'satisfaction-factor-jobs') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('unemployed');
    pressButton(findByLabel(screen.view, 'population-view-back') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('off');
    expect(findByLabel(screen.view, 'satisfaction-mini-card')).not.toBeNull();

    // 点购物 → F4b 商场分项，点水电燃气 → F3，点环境 → F6
    pressButton(findByLabel(screen.view, 'satisfaction-factor-shopping') as ButtonContainer);
    expect(screen.getPopulationViewMode()).toBe('mall');
    pressButton(findByLabel(screen.view, 'population-view-back') as ButtonContainer);

    pressButton(findByLabel(screen.view, 'satisfaction-factor-utilities') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('utilities');
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);

    pressButton(findByLabel(screen.view, 'satisfaction-factor-environment') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('environment');
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);

    // 点通勤 → F1 交通视图，返回回到 C4
    pressButton(findByLabel(screen.view, 'satisfaction-factor-commute') as ButtonContainer);
    expect(screen.getServiceDataViewState()).toMatchObject({
      mode: 'traffic',
      trafficSubMode: 'all',
    });
    expect(findByLabel(screen.view, 'satisfaction-mini-card')).toBeNull();
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('none');
    expect(findByLabel(screen.view, 'satisfaction-mini-card')).not.toBeNull();

    // 点税率直接跳转到 C1 钱的小卡
    pressButton(findByLabel(screen.view, 'satisfaction-factor-tax') as ButtonContainer);
    expect(findByLabel(screen.view, 'economy-mini-card')).not.toBeNull();
    expect(findByLabel(screen.view, 'satisfaction-mini-card')).toBeNull();

    screen.destroy();
  });
});

describe('D2 / D2b 建造托盘与奖励建筑四态、气候过滤', () => {
  it('奖励建筑仅展示本气候可建列表，并正确渲染 locked / built / constructing / available 四态', () => {
    const coldTerrain = makeTerrain('cold');
    const session = createCitySimSession({
      terrain: coldTerrain,
      climate: 'cold',
      level: 4,
      money: 5_000_000,
    });
    const state = session.getState();
    upsertFacility(state, {
      id: 801,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 802,
      kind: 'reward_building',
      subtype: 'stadium',
      level: 1,
      anchorX: 30,
      anchorY: 20,
      width: 4,
      depth: 4,
      status: 'constructing',
      startedAt: BASE_TIME - 50_000,
      finishAt: BASE_TIME + 50_000,
    });
    upsertConstruction(state, {
      id: 901,
      objectId: 802,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: BASE_TIME - 50_000,
      finishAt: BASE_TIME + 50_000,
      undoUntil: BASE_TIME - 40_000,
      paid: 500_000,
    });

    const controller = createBuildController({ session, nowMs: () => BASE_TIME });
    controller.openTray('rewards');
    const snap = controller.getSnapshot(BASE_TIME);
    const rewardIds = snap.catalogByCategory.rewards.map((i) => i.id);
    expect(rewardIds).toContain('ice_world');
    expect(rewardIds).toContain('alpine_ski_resort');
    expect(rewardIds).not.toContain('flower_sea_park');
    expect(rewardIds).not.toContain('tropical_garden');

    const tray = createBuildTray(METRICS, snap, {
      onSelectCategory: () => undefined,
      onSelectCard: () => undefined,
      onPressDemolish: () => undefined,
    });
    expect(findByLabel(tray.view, 'build-card-built-city_hall')).not.toBeNull();
    expect(findByLabel(tray.view, 'build-card-progress-stadium')).not.toBeNull();
    expect(findByLabel(tray.view, 'build-card-zoo')).not.toBeNull();
    expect(collectTexts(tray.view)).toContain('城里已有');
    expect(collectTexts(tray.view)).toContain('Lv5 解锁');
    tray.destroy();
  });
});

describe('D6 / D15 设施放置、换厂、公园/垃圾刷子与推土机拆除提示', () => {
  it('D6 放置公共服务自动打开 F2，负资金禁建并写差额，降级写不退款且允许确认', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 5, money: 5_000_000 });
    seedConnectedNeighborhood(session);
    const controller = createBuildController({ session, nowMs: () => BASE_TIME });

    // 选医院 → 自动开 F2 医院视图
    const sel = controller.selectTool('hospital');
    expect(sel.ok).toBe(true);
    controller.setFacilityPlacementAnchor(33, 49);
    let snap = controller.getSnapshot(BASE_TIME);
    expect(snap.activeDataView).toEqual({ mode: 'service', serviceSubMode: 'hospital' });
    let bubble = formatPriceBubbleModel(snap);
    expect(bubble?.primaryLine).toContain('每天');
    expect(bubble?.canConfirm).toBe(true);

    // 资金为负时禁止花钱建造并提示差额
    session.setMoney(-20_000);
    controller.refreshPreview();
    snap = controller.getSnapshot(BASE_TIME);
    bubble = formatPriceBubbleModel(snap);
    expect(bubble?.canConfirm).toBe(false);
    expect(bubble?.shortfallText).toContain('差 ¥');

    // 0 元降级（把二级地下水厂放到三级上或一级放到二级上）允许在负资金下确认且写「不退款」
    upsertFacility(session.getState(), {
      id: 505,
      kind: 'utility_plant',
      subtype: 'groundwaterPlant',
      level: 2,
      anchorX: 35,
      anchorY: 49,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    controller.selectTool('groundwater_plant');
    controller.setFacilityPlacementAnchor(35, 49);
    snap = controller.getSnapshot(BASE_TIME);
    bubble = formatPriceBubbleModel(snap);
    expect(bubble?.primaryLine).toContain('不退款');
    expect(bubble?.canConfirm).toBe(true);

    // 退出建造后自动恢复无数据视图
    controller.exitBuildMode();
    expect(controller.getSnapshot(BASE_TIME).activeDataView.mode).toBe('none');
  });

  it('D15 公园与垃圾矩形刷子生成价格与容量预览，推土机拆设施气泡展示准确名称与受影响数', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    seedConnectedNeighborhood(session);
    const controller = createBuildController({ session, nowMs: () => BASE_TIME });

    controller.selectTool('waste_land');
    controller.beginStroke(35, 50);
    controller.updateStroke(36, 51);
    controller.endStroke();
    const snap = controller.getSnapshot(BASE_TIME);
    expect(snap.activeDataView).toEqual({ mode: 'service', serviceSubMode: 'waste' });
    const bubble = formatPriceBubbleModel(snap);
    expect(bubble?.canConfirm).toBe(true);
    expect(bubble?.detailLine).toContain('容量 +400 人');

    // 推土机选中医院预览受影响楼宇数
    controller.selectTool('demolish');
    controller.tapDemolishTile(23, 46);
    const demoSnap = controller.getSnapshot(BASE_TIME);
    expect(demoSnap.facilityDemolishPreview?.valid).toBe(true);
    const demoPreview = demoSnap.demolishPreview;
    if (!demoPreview) throw new Error('expected demolish preview');
    const title = resolveDemolishBubbleTitle(
      demoPreview,
      session.getRenderSnapshot(BASE_TIME),
      demoSnap.zoneDemolishPreview,
      demoSnap.facilityDemolishPreview,
    );
    expect(title).toBe('医院');
    const built = createDemolishBubbleContent(
      demoPreview,
      session.getRenderSnapshot(BASE_TIME),
      () => undefined,
      {
        zonePreview: demoSnap.zoneDemolishPreview,
        facilityPreview: demoSnap.facilityDemolishPreview,
      },
    );
    expect(collectTexts(built.content).join(' ')).toContain('医院');
  });
});

describe('E1 真实服务/燃气图标与 E4 / E7 / E11 / E12 设施气泡', () => {
  it('E1 住宅气泡接入真实 serviceFlags 与 hasGas，无报错渲染', () => {
    const item: ReadonlyBuildingRenderItem = {
      id: 1,
      type: 'residential',
      category: 'residential',
      variant: 0,
      variantName: '花园洋房',
      styleSeed: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      doorDir: 0,
      density: 'medium',
      stars: 2,
      solidStars: 2,
      visualStars: 2,
      status: 'active',
      statusSince: 0,
      residentsByEdu: [10, 20, 10, 5],
      jobsByStars: [0, 0, 0, 0],
      totalResidents: 45,
      totalJobs: 0,
      filledJobs: 0,
      unemployedResidents: 0,
      satisfaction: 780,
      satisfactionTier: 4,
      hasWater: true,
      hasPower: true,
      hasGas: true,
      hasNearbyMall: true,
      serviceFlags:
        BUILDING_SERVICE_FLAG.WATER |
        BUILDING_SERVICE_FLAG.POWER |
        BUILDING_SERVICE_FLAG.GAS |
        BUILDING_SERVICE_FLAG.POLICE |
        BUILDING_SERVICE_FLAG.HOSPITAL |
        BUILDING_SERVICE_FLAG.ELEMENTARY,
      schoolStatus: 'elementary_only',
      envAvg: 20,
      missingChannel: null,
      sellDestinationText: '',
      pollutionTier: 'none',
      dailyOutput: 0,
    };
    const bubble = createResidentialBubbleContent(item);
    expect(collectTexts(bubble.content)).toContain('花园洋房');
    expect(collectTexts(bubble.content)).toContain('45');
  });

  it('E4 预算三档调节在负资金下依然允许，触发全城预算更新与浮动表情事件', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: -100_000 });
    const tiles = seedConnectedNeighborhood(session);
    const screen = createCityScreen(METRICS, makeCityState(terrain, 4, -100_000), {
      onRetryTerrain: () => undefined,
      simSession: session,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    expect(screen.buildHost?.openInspectBubbleAtTile(tiles.hospitalTile)).toBe(true);
    expect(findByLabel(screen.view, 'public-service-bubble-content')).not.toBeNull();

    const highBtn = findByLabel(screen.view, 'service-budget-tier-high') as ButtonContainer | null;
    expect(highBtn).not.toBeNull();
    pressButton(highBtn);

    expect(session.getBudgetByService().hospital).toBe('high');
    expect(session.getRenderSnapshot(BASE_TIME).budgetEmojiEvents.length).toBeGreaterThan(0);

    // 校验 E7 / E11 / E12 均能通过点选气泡正常打开
    expect(screen.buildHost?.openInspectBubbleAtTile(tiles.waterPlantTile)).toBe(true);
    expect(findByLabel(screen.view, 'utility-plant-bubble-content')).not.toBeNull();

    expect(screen.buildHost?.openInspectBubbleAtTile(tiles.stadiumTile)).toBe(true);
    expect(findByLabel(screen.view, 'reward-building-bubble-content')).not.toBeNull();

    expect(screen.buildHost?.openInspectBubbleAtTile(tiles.parkTile)).toBe(true);
    expect(findByLabel(screen.view, 'park-bubble-content')).not.toBeNull();

    expect(screen.buildHost?.openInspectBubbleAtTile(tiles.wasteTile)).toBe(true);
    expect(findByLabel(screen.view, 'waste-site-bubble-content')).not.toBeNull();
    screen.destroy();
  });

  it('E4 / E7 / E11 / E12 独立气泡文案字段准确完整', () => {
    const e4 = createPublicServiceBubbleContent(
      {
        kind: 'public_service',
        facilityId: 1,
        name: '医院',
        serviceKey: 'hospital',
        budgetGroup: 'hospital',
        budgetTier: 'normal',
        connected: true,
        radius: 18,
        coveredBuildingCount: 4,
        coveredPopulation: 2140,
        dailyMaintenance: 8_000,
        fixedDailyMaintenance: 6_000,
        perCoveredPopDailyMaintenance: 2_000,
      },
      () => undefined,
    );
    expect(collectTexts(e4.content).join(' ')).toContain(`2,140 · 每天 ${MINUS_SIGN}¥80`);

    const e7 = createUtilityPlantBubbleContent({
      kind: 'utility_plant',
      facilityId: 2,
      name: '地下水厂 I',
      plantKey: 'groundwaterPlant',
      category: 'water',
      level: 1,
      connected: true,
      capacity: 200,
      usedCapacity: 120,
      suppliedBuildingIds: [201],
      dailyMaintenance: 3_000,
    });
    expect(collectTexts(e7.content)).toContain('地下水厂');
    expect(collectTexts(e7.content)).toContain('I');
    expect(collectTexts(e7.content).join(' ')).toContain(`120 / 200 · 每天 ${MINUS_SIGN}¥30`);

    const e11 = createRewardBuildingBubbleContent({
      kind: 'reward_building',
      facilityId: 3,
      name: '海洋馆',
      rewardId: 'aquarium',
      connected: true,
      dailyMaintenance: 36_000,
      dailyVisitors: 320,
      effectCircle: null,
      modifiers: [{ modifierType: 'add', target: 'long_tourist_attraction', value: 250 }],
      sideEffects: [],
    });
    expect(collectTexts(e11.content).join(' ')).toContain('每天游客 320 人');

    const e12Park = createParkBubbleContent({
      kind: 'park',
      facilityId: 4,
      name: '街心公园',
      variant: 'neighborhood_park',
      connected: true,
      tileCount: 4,
      facilityIds: [4],
      tiles: [1, 2, 3, 4],
      envBonusPerTile: 25,
      envRadius: 8,
      dailyMaintenance: 1_000,
    });
    expect(collectTexts(e12Park.content).join(' ')).toContain(`+25 · 每天 ${MINUS_SIGN}¥10`);

    const e12ParkDisconnected = createParkBubbleContent({
      kind: 'park',
      facilityId: 40,
      name: '街心公园',
      variant: 'neighborhood_park',
      connected: false,
      tileCount: 4,
      facilityIds: [40],
      tiles: [1, 2, 3, 4],
      envBonusPerTile: 25,
      envRadius: 8,
      dailyMaintenance: 1_000,
    });
    expect(findByLabel(e12ParkDisconnected.content, 'facility-disconnected-badge')).not.toBeNull();

    // 垃圾宽裕空闲（全城处理率 100%、单块利用率 80%）→ 健康绿色（非过载）
    const healthyWasteDetail = {
      kind: 'waste_site' as const,
      facilityId: 5,
      name: '垃圾处理用地',
      variant: 'landfill' as const,
      connected: true,
      tileCount: 4,
      facilityIds: [5],
      tiles: [1, 2, 3, 4],
      capacity: 4_000,
      handledPopulation: 3_200,
      utilizationBps: 8_000,
      cityHandlingRateBps: 10_000,
      cityShortfallBps: 0,
      dailyMaintenance: 2_000,
      allWasteTiles: [1, 2, 3, 4],
    };
    expect(isWasteSiteOverloaded(healthyWasteDetail)).toBe(false);
    const e12Waste = createWasteSiteBubbleContent(healthyWasteDetail);
    expect(collectTexts(e12Waste.content).join(' ')).toContain('3,200 / 4,000 人');

    // 全城垃圾超载（存在缺口 shortfallBps > 0）→ 告警琥珀色（过载）
    const overloadedWasteDetail = {
      ...healthyWasteDetail,
      handledPopulation: 4_000,
      utilizationBps: 10_000,
      cityHandlingRateBps: 7_500,
      cityShortfallBps: 2_500,
    };
    expect(isWasteSiteOverloaded(overloadedWasteDetail)).toBe(true);
    const e12WasteOverloaded = createWasteSiteBubbleContent(overloadedWasteDetail);
    expect(collectTexts(e12WasteOverloaded.content).join(' ')).toContain('4,000 / 4,000 人');
  });
});

describe('F0 视图托盘与 F2 / F2a / F2b / F3 / F5 / F6 视图切换与返回栈', () => {
  it('F0 托盘支持打开公共服务/水电燃气/满意度/环境，锁定项点击冒 LvN 解锁', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 1, money: 5_000_000 });
    const screen = createCityScreen(METRICS, makeCityState(terrain, 1), {
      onRetryTerrain: () => undefined,
      simSession: session,
      frozenSim: true,
      now: () => BASE_TIME,
    });

    screen.openViewTray();
    // F0 视图托盘锁文字字号不小于 tokens.fontSize.xs (12px)
    const lockedBtn = findByLabel(screen.view, 'view-tray-services');
    const lvTextNodes: { text: string; style?: { fontSize?: number } }[] = [];
    const walkText = (node: { children?: readonly unknown[]; text?: unknown; style?: unknown }) => {
      if (typeof node.text === 'string') {
        lvTextNodes.push(node as { text: string; style?: { fontSize?: number } });
      }
      for (const ch of node.children ?? []) {
        walkText(ch as { children?: readonly unknown[]; text?: unknown; style?: unknown });
      }
    };
    if (lockedBtn) walkText(lockedBtn);
    const lv2Label = lvTextNodes.find((t) => t.text === 'Lv2');
    expect(lv2Label?.style?.fontSize).toBe(tokens.fontSize.xs);
    // Lv1 点公共服务 → 冒 Lv2 解锁
    pressButton(findByLabel(screen.view, 'view-tray-services') as ButtonContainer);
    expect(collectTexts(screen.view).join('')).toContain('Lv2 解锁');
    expect(screen.getServiceDataViewState().mode).toBe('none');

    // Lv1 点水电燃气 → 进入 F3，点返回回到 F0 视图托盘
    pressButton(findByLabel(screen.view, 'view-tray-utilities') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('utilities');
    pressButton(findByLabel(screen.view, 'service-view-back') as ButtonContainer);
    expect(screen.getServiceDataViewState().mode).toBe('none');
    expect(findByLabel(screen.view, 'view-tray-body')).not.toBeNull();
    screen.destroy();
  });

  it('F2 分项按等级解锁并在点击锁定分项时冒 LvN 解锁，各视图图例严格匹配设计', () => {
    const onSub = vi.fn();
    const onLocked = vi.fn();
    const ui = createServiceViewUi(METRICS, {
      onBack: () => undefined,
      onPressTitlePill: () => undefined,
      onSelectServiceSubMode: onSub,
      onLockedSubMode: onLocked,
    });
    const wasteStatus = {
      totalPopulation: 500,
      totalCapacity: 400,
      handledPopulation: 400,
      unhandledPopulation: 100,
      shortfallBps: 2_000,
      handlingRateBps: 8_000,
      connectedTileCount: 4,
      totalTileCount: 4,
      clusters: [],
    };

    ui.update({ mode: 'service', serviceSubMode: 'police', cityLevel: 2, wasteStatus });
    expect(findByLabel(ui.view, 'service-view-legend-police')).not.toBeNull();
    // 脏键去重：相同参数重复 update 不销毁重建按钮实例
    const schoolTabBefore = findByLabel(ui.view, 'service-tab-school');
    ui.update({ mode: 'service', serviceSubMode: 'police', cityLevel: 2, wasteStatus });
    expect(findByLabel(ui.view, 'service-tab-school')).toBe(schoolTabBefore);
    // Lv2 点消防（Lv3 解锁）应触发 onLocked(3)
    pressButton(findByLabel(ui.view, 'service-tab-fire') as ButtonContainer);
    expect(onLocked).toHaveBeenCalledWith(3);
    // Lv2 点学校（Lv2 解锁）应触发 onSelectServiceSubMode('school')
    pressButton(findByLabel(ui.view, 'service-tab-school') as ButtonContainer);
    expect(onSub).toHaveBeenCalledWith('school');

    ui.update({ mode: 'service', serviceSubMode: 'school', cityLevel: 4, wasteStatus });
    expect(findByLabel(ui.view, 'service-view-legend-school')).not.toBeNull();

    ui.update({ mode: 'service', serviceSubMode: 'waste', cityLevel: 4, wasteStatus });
    expect(findByLabel(ui.view, 'service-view-waste-rate-bar')).not.toBeNull();

    ui.update({ mode: 'utilities', serviceSubMode: 'police', cityLevel: 4, wasteStatus });
    expect(findByLabel(ui.view, 'service-view-legend-police')).toBeNull();

    ui.update({ mode: 'satisfaction', serviceSubMode: 'police', cityLevel: 4, wasteStatus });
    expect(findByLabel(ui.view, 'service-view-legend-satisfaction')).not.toBeNull();

    ui.update({ mode: 'environment', serviceSubMode: 'police', cityLevel: 4, wasteStatus });
    expect(findByLabel(ui.view, 'service-view-legend-environment')).not.toBeNull();
    ui.destroy();
  });
});

describe('效果页新增 15 个确定性场景冒烟', () => {
  for (const id of SERVICE_GALLERY_SCREENS) {
    it(`效果页场景 ${id} 构造无异常`, () => {
      const container = buildServiceGalleryShowcase(id, METRICS);
      expect(container.label).toBe(`gallery-screen-${id}`);
      container.destroy({ children: true });
    });
  }
});
