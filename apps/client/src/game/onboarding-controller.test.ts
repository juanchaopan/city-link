import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  type CitySimState,
  createCitySimState,
  createGoldenTestTerrain,
  decodeCitySave,
  encodeCitySave,
  encodeZoneType,
  exportCitySave,
  isFlatTile,
  isWaterAt,
  loadCitySaveIntoState,
  type SimTerrainView,
  TERRAIN_SURFACE,
  tileIndexOf,
  tileXOf,
  tileYOf,
  upsertBuilding,
  upsertFacility,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import {
  createOnboardingController,
  findNavigableRiverBoatPath,
  findRecommendedRoadSegment,
  findRiverWaterPlantTiles,
  findRoadAdjacentPowerPlantTiles,
  findZoneGuideCandidate,
  TUTORIAL_STEP,
} from './onboarding-controller';

function makeFlatNoRiverTerrain(size = 32): SimTerrainView {
  return {
    size,
    heights: new Uint8Array((size + 1) * (size + 1)),
    surface: new Uint8Array(size * size),
    navigableBits: new Uint8Array(Math.ceil((size * size) / 8)),
    coastal: false,
  };
}

function makeRiverTerrain(size = 32): SimTerrainView {
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navigableBits = new Uint8Array(Math.ceil((size * size) / 8));
  for (let y = 0; y < size; y += 1) {
    for (let x = 14; x <= 16; x += 1) {
      const idx = tileIndexOf(x, y, size);
      surface[idx] = TERRAIN_SURFACE.RIVER;
      navigableBits[idx >> 3] = (navigableBits[idx >> 3] ?? 0) | (1 << (idx & 7));
    }
  }
  return { size, heights, surface, navigableBits, coastal: false };
}

function addActiveBuilding(state: CitySimState, id = 900): void {
  upsertBuilding(state, {
    id,
    type: 'residential',
    category: 'apartment',
    variant: 0,
    styleSeed: 1,
    stars: 1,
    density: 'low',
    anchorX: 10,
    anchorY: 10,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    growthCount: 1,
    status: 'active',
    statusSince: 1_000,
    residentsByEdu: [10, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
  });
}

function assertZoneGuideAdjacentAndFlat(
  terrain: SimTerrainView,
  roadTileSet: ReadonlySet<number>,
  tiles: readonly number[],
): void {
  expect(tiles.length).toBeGreaterThan(0);
  const dirs: readonly (readonly [number, number])[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  let hasAdjacent = false;
  for (const idx of tiles) {
    const x = tileXOf(idx, 32);
    const y = tileYOf(idx, 32);
    expect(isWaterAt(terrain, idx)).toBe(false);
    expect(isFlatTile(terrain, x, y)).toBe(true);
    expect(x).toBeLessThanOrEqual(11);
    expect(y).toBeGreaterThanOrEqual(20);
    if (dirs.some(([dx, dy]) => roadTileSet.has(tileIndexOf(x + dx, y + dy, 32)))) {
      hasAdjacent = true;
    }
  }
  expect(hasAdjacent).toBe(true);
}

function pushPositiveTaxLedger(state: CitySimState, amount = 500): void {
  state.recentHourlyLedger.push({
    gameHour: 1,
    residentialTax: amount,
    commercialTax: 0,
    industrialTax: 0,
    agriculturalTax: 0,
    toll: 0,
    roads: 0,
    rail: 0,
    transit: 0,
    utilities: 0,
    publicServices: 0,
    wasteAndPark: 0,
    rewardBuildings: 0,
    endMoney: state.money,
  });
}

describe('新手引导状态机与推荐几何计算（onboarding-controller）', () => {
  it('推荐路直段、沿通航河水厂格、贴路火电厂格与通航河船路径在标准地形与无河极端地形下均稳定确定', () => {
    const goldenTerrain = createGoldenTestTerrain();
    const road = findRecommendedRoadSegment(goldenTerrain);
    expect(road).not.toBeNull();
    expect(road?.tiles.length).toBeGreaterThanOrEqual(8);
    expect(road?.tiles.length).toBeLessThanOrEqual(10);
    expect(road?.nearNavigableRiver).toBe(true);

    const boatPath = findNavigableRiverBoatPath(goldenTerrain);
    expect(boatPath.length).toBeGreaterThan(2);

    // 无通航河极端地形：推荐路回退中心附近平地，河船路径返回空数组不抛错
    const dryTerrain = makeFlatNoRiverTerrain(32);
    const dryRoad = findRecommendedRoadSegment(dryTerrain);
    expect(dryRoad).not.toBeNull();
    expect(dryRoad?.tiles.length).toBe(10);
    expect(dryRoad?.nearNavigableRiver).toBe(false);
    expect(findNavigableRiverBoatPath(dryTerrain)).toEqual([]);

    // 有通航河地形：水厂与火电厂候选格复用 libs/sim 校验
    const riverTerrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const waterBeforeRoad = findRiverWaterPlantTiles(riverTerrain, state);
    expect(waterBeforeRoad.validAnchors.length).toBeGreaterThan(0);
    expect(waterBeforeRoad.highlightTiles.length).toBeGreaterThan(0);
    expect(waterBeforeRoad.recommendedAnchor).not.toBeNull();
    // 尚无道路时无可建火电厂格
    expect(findRoadAdjacentPowerPlantTiles(riverTerrain, state).validAnchors).toEqual([]);

    // 修一条两车道后贴路火电厂格立即可用
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      status: 'active',
      tiles: [
        tileIndexOf(8, 10, 32),
        tileIndexOf(9, 10, 32),
        tileIndexOf(10, 10, 32),
        tileIndexOf(11, 10, 32),
      ],
    });
    const powerCandidates = findRoadAdjacentPowerPlantTiles(riverTerrain, state);
    expect(powerCandidates.validAnchors.length).toBeGreaterThan(0);
    expect(powerCandidates.recommendedAnchor).not.toBeNull();
  });

  it('首城完整经历 5 大步（0→1→2→3→4→5→6→7→8），含 1a/1b/1c 遮罩与文案、领 2 级奖收尾及 guide_end 去重触发', () => {
    const terrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const markDirty = vi.fn();
    const onGuideEnd = vi.fn();

    const ctrl = createOnboardingController({
      terrain,
      getState: () => state,
      saveManager: { markDirty },
      onGuideEnd,
    });

    // 1a：主城遮罩挖空建造按钮
    let vm = ctrl.getViewModel();
    expect(vm.active).toBe(true);
    expect(vm.tutorialStep).toBe(TUTORIAL_STEP.ROAD);
    expect(vm.majorStep).toBe(1);
    expect(vm.maskMode).toBe('dimmed');
    expect(vm.spotlightTarget).toBe('build_button');
    expect(vm.bannerText).toContain('先修一条路');

    // 1b：打开托盘
    ctrl.setUiContext({ trayOpen: true, activeCategory: 'roads', activeTool: null });
    vm = ctrl.getViewModel();
    expect(vm.spotlightTarget).toBe('tool_two_lane');
    expect(vm.bannerText).toContain('选“两车道”开始画路');

    // 1c：进入两车道画路模式
    ctrl.setUiContext({ trayOpen: false, activeTool: 'two_lane' });
    vm = ctrl.getViewModel();
    expect(vm.maskMode).toBe('map_guided');
    expect(vm.spotlightTarget).toBe('map_road_guide');
    expect(vm.bannerText).toContain('沿着虚线拖一条路');

    // 1 -> 2：确认修路
    expect(ctrl.onRoadBuilt('two_lane')).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.WATER_PLANT);
    expect(ctrl.getViewModel().majorStep).toBe(2);

    // 2 -> 3：水厂开工
    expect(ctrl.onUtilityBuilt('thermalPowerPlant')).toBe(false);
    expect(ctrl.onUtilityBuilt('waterPlant')).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.POWER_PLANT);

    // 3 -> 4：火电厂开工
    expect(ctrl.onUtilityBuilt('thermalPowerPlant')).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.ZONE_RESIDENTIAL);
    expect(ctrl.getViewModel().majorStep).toBe(3);

    // 商业分区不推进第 3 步
    expect(ctrl.onZonePainted('commercial')).toBe(false);
    expect(ctrl.onZonePainted('residential')).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.ZONE_INDUSTRIAL);

    // 划工业区进入第 4 步（无遮罩 + 目标小签）
    expect(ctrl.onZonePainted('industrial')).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.WAIT_BUILDING_AND_TAX);
    vm = ctrl.getViewModel();
    expect(vm.majorStep).toBe(4);
    expect(vm.maskMode).toBe('none');
    expect(vm.goalChips).toEqual({
      visible: true,
      buildingGrown: false,
      firstTaxReceived: false,
      level2Reached: false,
    });

    // 长出第一栋在用楼后文案切换到等待首笔税
    addActiveBuilding(state);
    ctrl.onSimulationTick();
    vm = ctrl.getViewModel();
    expect(vm.tutorialStep).toBe(TUTORIAL_STEP.WAIT_BUILDING_AND_TAX);
    expect(vm.goalChips.buildingGrown).toBe(true);
    expect(vm.goalChips.firstTaxReceived).toBe(false);
    expect(vm.bannerText).toContain('楼长出来了');

    // 收到首笔正税后推进到第 5 步（升到 2 级）
    expect(ctrl.onPositiveTaxReceived()).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.LEVEL_UP_2);
    vm = ctrl.getViewModel();
    expect(vm.majorStep).toBe(5);
    expect(vm.goalChips.firstTaxReceived).toBe(true);
    expect(vm.bannerText).toContain('攒满经验升到 2 级');

    // 经验达到 2 级门槛（110）：在线高亮徽章，断网置灰提示
    const lv2Xp = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    state.xpTotal = lv2Xp;
    ctrl.onSimulationTick();
    expect(ctrl.getViewModel().spotlightTarget).toBe('level_badge');
    expect(ctrl.getViewModel().bannerText).toContain('经验满了，点徽章升到 2 级');

    ctrl.setOnline(false);
    vm = ctrl.getViewModel();
    expect(vm.isOnline).toBe(false);
    expect(vm.canLevelUpNow).toBe(true);
    expect(vm.spotlightTarget).toBe('none');
    expect(vm.bannerText).toContain('联网后点徽章升到 2 级');
    ctrl.setOnline(true);

    // 首城升到 2 级关闭 B3 仪式（rewardGranted=true）→ 步骤 7（等领 2 级奖）
    state.level = 2;
    expect(ctrl.onLevelUpRitualClosed(true)).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.CLAIM_LEVEL2_REWARD);
    expect(ctrl.getViewModel().spotlightTarget).toBe('mail_button');
    expect(ctrl.getViewModel().goalChips.level2Reached).toBe(true);

    // 断网时信封提示联网再领
    ctrl.setOnline(false);
    expect(ctrl.getViewModel().isOnline).toBe(false);
    expect(ctrl.getViewModel().spotlightTarget).toBe('none');
    expect(ctrl.getViewModel().bannerText).toContain('联网后打开信封领取 2 级升级奖励');
    ctrl.setOnline(true);

    // 领取 2 级升级奖励 → 步骤 8（完成）并进入结束河船收尾
    expect(ctrl.onLevel2RewardClaimed()).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.COMPLETED);
    vm = ctrl.getViewModel();
    expect(vm.active).toBe(false);
    expect(vm.outroActive).toBe(true);
    expect(vm.outroReason).toBe('completed');
    expect(vm.outroBoatPath.length).toBeGreaterThan(2);
    expect(onGuideEnd).not.toHaveBeenCalled();

    // 结束收尾只触发一次 guide_end 订阅授权
    ctrl.finishOutro();
    ctrl.finishOutro();
    expect(ctrl.getViewModel().outroActive).toBe(false);
    expect(onGuideEnd).toHaveBeenCalledTimes(1);
    expect(markDirty).toHaveBeenCalled();
  });

  it('次城起升到 2 级关闭 B3b 仪式（rewardGranted=false）直接完成，且 A3b 目标小签不依赖 firstTaxReported', () => {
    const terrain = makeFlatNoRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    // 模拟次城场景：即便 firstTaxReported 为 false（不上报）也照常打勾
    state.tutorialStep = TUTORIAL_STEP.WAIT_BUILDING_AND_TAX;
    state.firstTaxReported = false;
    addActiveBuilding(state);
    const onGuideEnd = vi.fn();
    const ctrl = createOnboardingController({
      terrain,
      getState: () => state,
      onGuideEnd,
    });

    expect(ctrl.onPositiveTaxReceived()).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.LEVEL_UP_2);
    expect(ctrl.getViewModel().goalChips.firstTaxReceived).toBe(true);

    state.level = 2;
    expect(ctrl.onLevelUpRitualClosed(false)).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.COMPLETED);
    // 无通航河极端地形仍进入收尾态（boatPath=[]），finishOutro 后正常触发 B5
    expect(ctrl.getViewModel().outroActive).toBe(true);
    expect(ctrl.getViewModel().outroBoatPath).toEqual([]);
    ctrl.finishOutro();
    expect(onGuideEnd).toHaveBeenCalledTimes(1);
  });

  it('跳过二次确认（取消继续、确认跳至 SKIPPED=9 标脏并进河船收尾）与运营开关热关不篡改存档', () => {
    const terrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    state.tutorialStep = TUTORIAL_STEP.POWER_PLANT;
    const markDirty = vi.fn();
    const onGuideEnd = vi.fn();

    const ctrl = createOnboardingController({
      terrain,
      getState: () => state,
      saveManager: { markDirty },
      onGuideEnd,
    });

    // 运营关闭：立即隐藏全部引导，但保留存档内 tutorialStep=2
    ctrl.setTutorialEnabled(false);
    expect(ctrl.getViewModel().active).toBe(false);
    expect(ctrl.getViewModel().showSkipButton).toBe(false);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.POWER_PLANT);
    expect(ctrl.confirmSkip()).toBe(false);

    // 运营重新开启后原地恢复
    ctrl.setTutorialEnabled(true);
    expect(ctrl.getViewModel().active).toBe(true);
    expect(ctrl.getViewModel().tutorialStep).toBe(TUTORIAL_STEP.POWER_PLANT);

    // 跳过二次确认：点取消关闭卡片不跳过
    ctrl.requestSkip();
    expect(ctrl.getViewModel().skipConfirmVisible).toBe(true);
    ctrl.cancelSkip();
    expect(ctrl.getViewModel().skipConfirmVisible).toBe(false);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.POWER_PLANT);

    // 确认跳过：置 9 标脏并进河船收尾
    ctrl.requestSkip();
    expect(ctrl.confirmSkip()).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.SKIPPED);
    expect(markDirty).toHaveBeenCalled();
    expect(ctrl.getViewModel().outroActive).toBe(true);
    expect(ctrl.getViewModel().outroReason).toBe('skipped');
    ctrl.finishOutro();
    expect(onGuideEnd).toHaveBeenCalledTimes(1);
  });

  it('全部 10 个 tutorialStep 中途退出经 CTSV v7 存档往返断点续接、老城 Lv2+ 兼容与已有对象自动前推', () => {
    const terrain = makeRiverTerrain(32);

    // 1) 0..9 全阶段存档往返续接
    for (let step = 0; step <= 9; step += 1) {
      const saved = createCitySimState({ level: step >= 7 ? 2 : 1, money: 3_500_000 });
      saved.tutorialStep = step;
      const bytes = encodeCitySave(exportCitySave(saved)).bytes;
      const restored = loadCitySaveIntoState(decodeCitySave(bytes), BALANCE_CONFIG_V1, 1);
      const ctrl = createOnboardingController({
        terrain,
        getState: () => restored,
        hasUnclaimedLevel2Reward: () => step === TUTORIAL_STEP.CLAIM_LEVEL2_REWARD,
      });
      expect(ctrl.getViewModel().tutorialStep).toBe(step);
      expect(ctrl.getViewModel().active).toBe(step < TUTORIAL_STEP.COMPLETED);
    }

    // 2) 老城 Lv2+ 且 tutorialStep === 0 兼容归 8（已完成）
    const legacyState = createCitySimState({ level: 3, money: 3_500_000 });
    legacyState.tutorialStep = 0;
    const legacyCtrl = createOnboardingController({ terrain, getState: () => legacyState });
    expect(legacyState.tutorialStep).toBe(TUTORIAL_STEP.COMPLETED);
    expect(legacyCtrl.getViewModel().active).toBe(false);

    // 3) Lv2 且 tutorialStep=6：首城有未领 2 级奖推 7，无未领推 8
    const lv2Unclaimed = createCitySimState({ level: 2, money: 3_500_000 });
    lv2Unclaimed.tutorialStep = TUTORIAL_STEP.LEVEL_UP_2;
    createOnboardingController({
      terrain,
      getState: () => lv2Unclaimed,
      hasUnclaimedLevel2Reward: () => true,
    });
    expect(lv2Unclaimed.tutorialStep).toBe(TUTORIAL_STEP.CLAIM_LEVEL2_REWARD);

    const lv2Claimed = createCitySimState({ level: 2, money: 3_500_000 });
    lv2Claimed.tutorialStep = TUTORIAL_STEP.LEVEL_UP_2;
    createOnboardingController({
      terrain,
      getState: () => lv2Claimed,
      hasUnclaimedLevel2Reward: () => false,
    });
    expect(lv2Claimed.tutorialStep).toBe(TUTORIAL_STEP.COMPLETED);

    // 4) 已有路/水厂/火电厂/住宅/工业/在用楼/正税但 tutorialStep 落后时连续自动前推至 6
    const caughtUp = createCitySimState({ level: 1, money: 3_500_000 });
    caughtUp.tutorialStep = TUTORIAL_STEP.ROAD;
    addRoadSegment(caughtUp, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      status: 'active',
      tiles: [tileIndexOf(5, 5, 32), tileIndexOf(6, 5, 32)],
    });
    upsertFacility(caughtUp, {
      id: 2,
      kind: 'utility_plant',
      subtype: 'waterPlant',
      level: 1,
      anchorX: 12,
      anchorY: 5,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(caughtUp, {
      id: 3,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 5,
      anchorY: 6,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    caughtUp.zoneGrid[tileIndexOf(5, 4, 32)] = encodeZoneType('residential');
    caughtUp.zoneGrid[tileIndexOf(6, 4, 32)] = encodeZoneType('industrial');
    addActiveBuilding(caughtUp);
    pushPositiveTaxLedger(caughtUp, 120);

    createOnboardingController({ terrain, getState: () => caughtUp });
    expect(caughtUp.tutorialStep).toBe(TUTORIAL_STEP.LEVEL_UP_2);
  });

  it('断网下第 1–4 步建造与推进完全照常进行', () => {
    const terrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const ctrl = createOnboardingController({
      terrain,
      getState: () => state,
      initialIsOnline: false,
    });

    expect(ctrl.onRoadBuilt('two_lane')).toBe(true);
    expect(ctrl.onUtilityBuilt('waterPlant')).toBe(true);
    expect(ctrl.onUtilityBuilt('thermalPowerPlant')).toBe(true);
    expect(ctrl.onZonePainted('residential')).toBe(true);
    expect(ctrl.onZonePainted('industrial')).toBe(true);
    addActiveBuilding(state);
    expect(ctrl.onPositiveTaxReceived()).toBe(true);
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.LEVEL_UP_2);
  });

  it('第 3 步划区引导按玩家实际已建道路与 previewZoneBrush 计算：落在玩家自选路旁、紧贴道路且不含水体', () => {
    const terrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    // 玩家在远离推荐位（河岸 x=14..16）的西侧平地 (x=3..8, y=24) 修路
    const roadTiles = [3, 4, 5, 6, 7, 8].map((x) => tileIndexOf(x, 24, 32));
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      status: 'active',
      tiles: roadTiles,
    });
    const roadTileSet = new Set(roadTiles);

    const resGuide = findZoneGuideCandidate(terrain, state, 'residential');
    expect(resGuide).not.toBeNull();
    if (!resGuide) return;
    assertZoneGuideAdjacentAndFlat(terrain, roadTileSet, resGuide.tiles);

    // 划完住宅区后，工业区自动避开已有住宅并同样紧贴玩家实际道路
    const resCode = encodeZoneType('residential');
    for (const idx of resGuide.tiles) state.zoneGrid[idx] = resCode;
    const indGuide = findZoneGuideCandidate(terrain, state, 'industrial');
    expect(indGuide).not.toBeNull();
    if (!indGuide) return;
    expect(indGuide.tiles.every((idx) => state.zoneGrid[idx] === 0)).toBe(true);
    assertZoneGuideAdjacentAndFlat(terrain, roadTileSet, indGuide.tiles);
  });

  it('站内信未首次刷新前不误终结 Lv2 首城引导，且云档为 Lv2 + step=7 已领完自动收敛为 COMPLETED', () => {
    const terrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 2, money: 3_500_000 });
    state.tutorialStep = TUTORIAL_STEP.LEVEL_UP_2;
    let mailLoaded = false;
    let hasUnclaimed = false;

    const ctrl = createOnboardingController({
      terrain,
      getState: () => state,
      isMailListLoaded: () => mailLoaded,
      hasUnclaimedLevel2Reward: () => hasUnclaimed,
    });
    // 站内信尚未拉回：保持挂起（不终结为 COMPLETED，也不弹遮罩）
    expect(state.tutorialStep).toBe(TUTORIAL_STEP.LEVEL_UP_2);
    expect(ctrl.getViewModel().active).toBe(false);

    // 站内信拉回发现存在未领 2 级奖励 → 准确进入 CLAIM_LEVEL2_REWARD (7)
    mailLoaded = true;
    hasUnclaimed = true;
    expect(ctrl.reconcile()).toBe(TUTORIAL_STEP.CLAIM_LEVEL2_REWARD);
    expect(ctrl.getViewModel().active).toBe(true);
    expect(ctrl.getViewModel().spotlightTarget).toBe('mail_button');

    // 跨设备重启云档为 level=2, tutorialStep=7：站内信未加载（或离线）保持 7 且保留断网提示
    const step7Offline = createCitySimState({ level: 2, money: 3_500_000 });
    step7Offline.tutorialStep = TUTORIAL_STEP.CLAIM_LEVEL2_REWARD;
    let step7MailLoaded = false;
    const step7Ctrl = createOnboardingController({
      terrain,
      getState: () => step7Offline,
      initialIsOnline: false,
      isMailListLoaded: () => step7MailLoaded,
      hasUnclaimedLevel2Reward: () => false,
    });
    expect(step7Offline.tutorialStep).toBe(TUTORIAL_STEP.CLAIM_LEVEL2_REWARD);
    expect(step7Ctrl.getViewModel().active).toBe(true);
    expect(step7Ctrl.getViewModel().bannerText).toContain('联网后打开信封领取 2 级升级奖励');

    // 站内信加载完成后发现 2 级奖励已领完 → 自动收敛为 COMPLETED (8)
    step7MailLoaded = true;
    expect(step7Ctrl.reconcile()).toBe(TUTORIAL_STEP.COMPLETED);
    expect(step7Offline.tutorialStep).toBe(TUTORIAL_STEP.COMPLETED);
    expect(step7Ctrl.getViewModel().active).toBe(false);
  });

  it('第 4 步（无遮罩自由建造）未收税提前升到 2 级关闭仪式不卡死：首城推 7，次城直接推 8 + outro', () => {
    const terrain = makeRiverTerrain(32);

    // 首城：尚在 WAIT_BUILDING_AND_TAX (5)，未收税即升 2 级并关闭 B3 仪式
    const firstCity = createCitySimState({ level: 1, money: 3_500_000 });
    firstCity.tutorialStep = TUTORIAL_STEP.WAIT_BUILDING_AND_TAX;
    const firstCtrl = createOnboardingController({ terrain, getState: () => firstCity });
    firstCity.level = 2;
    expect(firstCtrl.onLevelUpRitualClosed(true)).toBe(true);
    expect(firstCity.tutorialStep).toBe(TUTORIAL_STEP.CLAIM_LEVEL2_REWARD);
    expect(firstCtrl.getViewModel().spotlightTarget).toBe('mail_button');

    // 次城：尚在 WAIT_BUILDING_AND_TAX (5)，升 2 级关闭 B3b 仪式（rewardGranted=false）直接完成并启动 outro
    const secondCity = createCitySimState({ level: 1, money: 3_500_000 });
    secondCity.tutorialStep = TUTORIAL_STEP.WAIT_BUILDING_AND_TAX;
    const onGuideEnd = vi.fn();
    const secondCtrl = createOnboardingController({
      terrain,
      getState: () => secondCity,
      onGuideEnd,
    });
    secondCity.level = 2;
    expect(secondCtrl.onLevelUpRitualClosed(false)).toBe(true);
    expect(secondCity.tutorialStep).toBe(TUTORIAL_STEP.COMPLETED);
    expect(secondCtrl.getViewModel().outroActive).toBe(true);
    expect(secondCtrl.getViewModel().outroReason).toBe('completed');
    secondCtrl.finishOutro();
    expect(onGuideEnd).toHaveBeenCalledTimes(1);
  });

  it('整点模拟早退与 publish 浅层相等去重：已完成/跳过/状态未变不触发冗余 store 通知', () => {
    const terrain = makeRiverTerrain(32);
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const ctrl = createOnboardingController({ terrain, getState: () => state });

    const listener = vi.fn();
    ctrl.store.subscribe(listener);

    // 第 1 步修改 UI 上下文仅在视图变化时通知 1 次，相同值早退不重复通知
    expect(ctrl.setUiContext({ trayOpen: true, activeCategory: 'roads' })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ctrl.setUiContext({ trayOpen: true, activeCategory: 'roads' })).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    // 第 4 步状态未变时，连续 onSimulationTick 不触发冗余 store 通知
    state.tutorialStep = TUTORIAL_STEP.WAIT_BUILDING_AND_TAX;
    ctrl.onSimulationTick();
    const countAfterStep4 = listener.mock.calls.length;
    ctrl.onSimulationTick();
    ctrl.onSimulationTick();
    expect(listener).toHaveBeenCalledTimes(countAfterStep4);

    // 已完成（COMPLETED）后连续调用 onPositiveTaxReceived / onSimulationTick 均早退不通知
    state.tutorialStep = TUTORIAL_STEP.COMPLETED;
    ctrl.reconcile();
    const countAfterComplete = listener.mock.calls.length;
    expect(ctrl.onPositiveTaxReceived()).toBe(false);
    ctrl.onSimulationTick();
    ctrl.onSimulationTick();
    expect(listener).toHaveBeenCalledTimes(countAfterComplete);

    // 已跳过（SKIPPED）后同样早退不通知
    const skippedState = createCitySimState({ level: 1, money: 3_500_000 });
    skippedState.tutorialStep = TUTORIAL_STEP.SKIPPED;
    const skippedCtrl = createOnboardingController({ terrain, getState: () => skippedState });
    const skippedListener = vi.fn();
    skippedCtrl.store.subscribe(skippedListener);
    expect(skippedCtrl.onPositiveTaxReceived()).toBe(false);
    skippedCtrl.onSimulationTick();
    expect(skippedListener).not.toHaveBeenCalled();

    // 运营关闭（tutorialEnabled=false）后同样早退不通知
    const disabledState = createCitySimState({ level: 1, money: 3_500_000 });
    const disabledCtrl = createOnboardingController({
      terrain,
      getState: () => disabledState,
      initialTutorialEnabled: false,
    });
    const disabledListener = vi.fn();
    disabledCtrl.store.subscribe(disabledListener);
    expect(disabledCtrl.onPositiveTaxReceived()).toBe(false);
    disabledCtrl.onSimulationTick();
    expect(disabledListener).not.toHaveBeenCalled();
  });
});
