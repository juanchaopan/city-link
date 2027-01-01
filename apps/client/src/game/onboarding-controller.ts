/**
 * 新手引导五步状态机与视图模型控制器（无 Pixi 依赖）。
 *
 * 严格对齐 `.docs/design/onboarding.md` 第 1.2、2.1、2.2、4.1、4.3 节：
 * - 管理 5 大步、10 个 `tutorialStep` 细分子阶段（0..9）的状态流转与存档标脏；
 * - 支持运营开关 `tutorialEnabled` 热关闭（静音隐藏、不篡改存档）、断点续接与老城兼容；
 * - 提供第 1–3 步遮罩挖空目标与向导文案、第 4–5 步无遮罩 A3b 目标小签与断网提示；
 * - 完成或确认跳过后进入结束河船动效态，收尾时严格只触发一次 `guide_end` 订阅授权。
 */

import type { RoadGrade, ZoneType } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type BrushZoneType,
  canCityLevelUp,
  type CitySimState,
  encodeZoneType,
  listRoadSegments,
  type SimTerrainView,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import type { ActiveBuildTool, BuildCategoryId } from './build-catalog';
import { toSimTerrainView } from './city-sim-bridge';
import {
  findNavigableRiverBoatPath,
  findRecommendedRoadSegment,
  findRiverWaterPlantTiles,
  findRoadAdjacentPowerPlantTiles,
  findZoneGuideCandidate,
  type GridPoint,
  type RecommendedRoadSegment,
  type UtilityPlacementCandidates,
  type ZoneGuideCandidate,
} from './onboarding-geometry';
import { createStore, type Store } from './store';

export {
  findNavigableRiverBoatPath,
  findRecommendedRoadSegment,
  findRiverWaterPlantTiles,
  findRoadAdjacentPowerPlantTiles,
  findZoneGuideCandidate,
  type GridPoint,
  type RecommendedRoadSegment,
  type UtilityPlacementCandidates,
  type ZoneGuideCandidate,
};

/** 新手引导细分子阶段编码（与 `CTSV v7` `localState.tutorialStep` 逐值对应）。 */
export const TUTORIAL_STEP = {
  ROAD: 0,
  WATER_PLANT: 1,
  POWER_PLANT: 2,
  ZONE_RESIDENTIAL: 3,
  ZONE_INDUSTRIAL: 4,
  WAIT_BUILDING_AND_TAX: 5,
  LEVEL_UP_2: 6,
  CLAIM_LEVEL2_REWARD: 7,
  COMPLETED: 8,
  SKIPPED: 9,
} as const;

export type TutorialStep = (typeof TUTORIAL_STEP)[keyof typeof TUTORIAL_STEP];

/** 进度条 5 大步序号（结束或隐藏时为 null）。 */
export type OnboardingMajorStep = 1 | 2 | 3 | 4 | 5 | null;

/** 遮罩交互模式：第 1–3 步为遮罩挖空态（进入地图工具操作时放行地图画布），第 4–5 步无遮罩。 */
export type OnboardingMaskMode = 'dimmed' | 'map_guided' | 'none';

/** 当前高亮/手指指向目标标识（供 UI 渲染层挖空与定位脉冲手指）。 */
export type OnboardingSpotlightTarget =
  | 'none'
  | 'build_button'
  | 'category_roads'
  | 'tool_two_lane'
  | 'map_road_guide'
  | 'category_utilities'
  | 'tool_water_plant'
  | 'map_water_plant'
  | 'tool_thermal_power_plant'
  | 'map_power_plant'
  | 'category_zones'
  | 'tool_zone_residential'
  | 'map_zone_residential'
  | 'tool_zone_industrial'
  | 'map_zone_industrial'
  | 'level_badge'
  | 'mail_button';

/** UI 同步进控制器的建造托盘与当前工具上下文。 */
export interface OnboardingUiContext {
  readonly trayOpen: boolean;
  readonly activeCategory: BuildCategoryId | null;
  readonly activeTool: ActiveBuildTool | null;
}

/** A3b 第 4–5 步徽章下方目标小签状态（与 `firstTaxReported` 独立，次城起同样正常打勾）。 */
export interface OnboardingGoalChips {
  readonly visible: boolean;
  readonly buildingGrown: boolean;
  readonly firstTaxReceived: boolean;
  readonly level2Reached: boolean;
}

/** 面向 UI 与渲染层的只读新手引导视图模型。 */
export interface OnboardingViewModel {
  readonly active: boolean;
  readonly tutorialEnabled: boolean;
  readonly tutorialStep: TutorialStep;
  readonly majorStep: OnboardingMajorStep;
  readonly totalSteps: 5;
  readonly maskMode: OnboardingMaskMode;
  readonly showSkipButton: boolean;
  readonly skipConfirmVisible: boolean;
  readonly spotlightTarget: OnboardingSpotlightTarget;
  readonly bannerText: string;
  readonly goalChips: OnboardingGoalChips;
  readonly isOnline: boolean;
  readonly canLevelUpNow: boolean;
  readonly outroActive: boolean;
  readonly outroReason: 'completed' | 'skipped' | null;
  readonly outroBoatPath: readonly GridPoint[];
}

export interface OnboardingControllerOptions {
  readonly terrain: TerrainData | SimTerrainView;
  readonly getState: () => CitySimState;
  readonly getConfig?: () => BalanceConfig;
  readonly getClimate?: () => Climate;
  readonly saveManager?: { markDirty(): void };
  readonly initialTutorialEnabled?: boolean;
  readonly initialIsOnline?: boolean;
  readonly hasUnclaimedLevel2Reward?: () => boolean;
  readonly isMailListLoaded?: () => boolean;
  readonly onGuideEnd?: () => void;
}

export interface OnboardingController {
  readonly store: Store<OnboardingViewModel>;
  getViewModel(): OnboardingViewModel;
  reconcile(opts?: {
    readonly hasUnclaimedLevel2Reward?: boolean;
    readonly isMailListLoaded?: boolean;
  }): TutorialStep;
  onRoadBuilt(grade?: RoadGrade): boolean;
  onUtilityBuilt(kind: string): boolean;
  onZonePainted(zoneType: BrushZoneType | ZoneType): boolean;
  onPositiveTaxReceived(): boolean;
  onSimulationTick(): void;
  onLevelUpRitualClosed(rewardGranted: boolean): boolean;
  onLevel2RewardClaimed(): boolean;
  requestSkip(): void;
  cancelSkip(): void;
  confirmSkip(): boolean;
  finishOutro(): void;
  setTutorialEnabled(enabled: boolean): void;
  setOnline(isOnline: boolean): void;
  setUiContext(patch: Partial<OnboardingUiContext>): boolean;
  getRecommendedRoad(): RecommendedRoadSegment | null;
  getWaterPlantCandidates(): UtilityPlacementCandidates;
  getPowerPlantCandidates(): UtilityPlacementCandidates;
  getZoneGuideCandidate(zoneType: 'residential' | 'industrial'): ZoneGuideCandidate | null;
  dispose(): void;
}

const DEFAULT_UI_CONTEXT: OnboardingUiContext = {
  trayOpen: false,
  activeCategory: null,
  activeTool: null,
};

const RESIDENTIAL_ZONE_CODE = encodeZoneType('residential');
const INDUSTRIAL_ZONE_CODE = encodeZoneType('industrial');

function normalizeTutorialStep(raw: number): TutorialStep {
  const n = Math.trunc(raw);
  if (n <= TUTORIAL_STEP.ROAD) return TUTORIAL_STEP.ROAD;
  if (n >= TUTORIAL_STEP.SKIPPED) return TUTORIAL_STEP.SKIPPED;
  return n as TutorialStep;
}

function hasAnyTwoLaneOrRoad(state: CitySimState): boolean {
  return listRoadSegments(state).some((seg) => seg.grade === 'two_lane' || seg.tiles.length > 0);
}

function hasFacilitySubtype(state: CitySimState, subtype: string): boolean {
  for (const fac of state.facilities.values()) {
    if (fac.kind === 'utility_plant' && fac.subtype === subtype) return true;
  }
  return false;
}

function hasZoneCodeInGrid(state: CitySimState, targetCode: number): boolean {
  for (const cell of state.zoneGrid) {
    if (cell === targetCode) return true;
  }
  return false;
}

function hasAnyActiveBuilding(state: CitySimState): boolean {
  for (const building of state.buildings.values()) {
    if (building.status === 'active') return true;
  }
  return false;
}

function hasLedgerPositiveTax(state: CitySimState): boolean {
  return state.recentHourlyLedger.some(
    (entry) =>
      entry.residentialTax + entry.commercialTax + entry.industrialTax + entry.agriculturalTax > 0,
  );
}

const BUILD_STEP_AUTO_ADVANCE: readonly {
  readonly from: TutorialStep;
  readonly to: TutorialStep;
  readonly satisfied: (state: CitySimState) => boolean;
}[] = [
  { from: TUTORIAL_STEP.ROAD, to: TUTORIAL_STEP.WATER_PLANT, satisfied: hasAnyTwoLaneOrRoad },
  {
    from: TUTORIAL_STEP.WATER_PLANT,
    to: TUTORIAL_STEP.POWER_PLANT,
    satisfied: (s) => hasFacilitySubtype(s, 'waterPlant'),
  },
  {
    from: TUTORIAL_STEP.POWER_PLANT,
    to: TUTORIAL_STEP.ZONE_RESIDENTIAL,
    satisfied: (s) => hasFacilitySubtype(s, 'thermalPowerPlant'),
  },
  {
    from: TUTORIAL_STEP.ZONE_RESIDENTIAL,
    to: TUTORIAL_STEP.ZONE_INDUSTRIAL,
    satisfied: (s) => hasZoneCodeInGrid(s, RESIDENTIAL_ZONE_CODE),
  },
  {
    from: TUTORIAL_STEP.ZONE_INDUSTRIAL,
    to: TUTORIAL_STEP.WAIT_BUILDING_AND_TAX,
    satisfied: (s) => hasZoneCodeInGrid(s, INDUSTRIAL_ZONE_CODE),
  },
];

function advanceBuildStepsByExistingObjects(
  state: CitySimState,
  start: TutorialStep,
): TutorialStep {
  let step: TutorialStep = start;
  for (const rule of BUILD_STEP_AUTO_ADVANCE) {
    if (step === rule.from && rule.satisfied(state)) {
      step = rule.to;
    }
  }
  return step;
}

function reconcileAtLevel2OrAbove(
  current: TutorialStep,
  hasUnclaimedLevel2Reward: boolean,
  isMailListLoaded: boolean,
): TutorialStep {
  if (current === TUTORIAL_STEP.ROAD) return TUTORIAL_STEP.COMPLETED;
  if (current <= TUTORIAL_STEP.CLAIM_LEVEL2_REWARD) {
    if (hasUnclaimedLevel2Reward) return TUTORIAL_STEP.CLAIM_LEVEL2_REWARD;
    // 站内信首次刷新完成前暂不终结为 COMPLETED，防止异步竞态跳过首城 2 级领奖引导或丢失断网提示
    return isMailListLoaded ? TUTORIAL_STEP.COMPLETED : current;
  }
  return current;
}

/**
 * 纯函数：按 `onboarding.md` 2.2 节全部 6 条规则一次性幂等对齐 `tutorialStep`（只前进不回退）。
 */
export function computeReconciledTutorialStep(params: {
  readonly state: CitySimState;
  readonly tutorialEnabled: boolean;
  readonly hasPositiveTaxInCity: boolean;
  readonly hasUnclaimedLevel2Reward: boolean;
  readonly isMailListLoaded?: boolean;
}): TutorialStep {
  const { state, tutorialEnabled, hasPositiveTaxInCity, hasUnclaimedLevel2Reward } = params;
  const current = normalizeTutorialStep(state.tutorialStep);
  if (!tutorialEnabled || current >= TUTORIAL_STEP.COMPLETED) return current;
  if (state.level >= 2) {
    return reconcileAtLevel2OrAbove(
      current,
      hasUnclaimedLevel2Reward,
      params.isMailListLoaded ?? true,
    );
  }

  const afterBuild =
    current <= TUTORIAL_STEP.ZONE_INDUSTRIAL
      ? advanceBuildStepsByExistingObjects(state, current)
      : current;
  const canAdvanceTax =
    afterBuild === TUTORIAL_STEP.WAIT_BUILDING_AND_TAX &&
    hasAnyActiveBuilding(state) &&
    (hasPositiveTaxInCity || hasLedgerPositiveTax(state));
  return canAdvanceTax ? TUTORIAL_STEP.LEVEL_UP_2 : afterBuild;
}

function resolveMajorStep(step: TutorialStep): OnboardingMajorStep {
  switch (step) {
    case TUTORIAL_STEP.ROAD:
      return 1;
    case TUTORIAL_STEP.WATER_PLANT:
    case TUTORIAL_STEP.POWER_PLANT:
      return 2;
    case TUTORIAL_STEP.ZONE_RESIDENTIAL:
    case TUTORIAL_STEP.ZONE_INDUSTRIAL:
      return 3;
    case TUTORIAL_STEP.WAIT_BUILDING_AND_TAX:
      return 4;
    case TUTORIAL_STEP.LEVEL_UP_2:
    case TUTORIAL_STEP.CLAIM_LEVEL2_REWARD:
      return 5;
    default:
      return null;
  }
}

interface StepPresentation {
  readonly maskMode: OnboardingMaskMode;
  readonly spotlightTarget: OnboardingSpotlightTarget;
  readonly bannerText: string;
}

function resolveRoadStepPresentation(ui: OnboardingUiContext): StepPresentation {
  if (ui.activeTool === 'two_lane') {
    return {
      maskMode: 'map_guided',
      spotlightTarget: 'map_road_guide',
      bannerText: '第 1 步 / 5  沿着虚线拖一条路；画到别处也算',
    };
  }
  if (ui.trayOpen) {
    const inRoads = ui.activeCategory === null || ui.activeCategory === 'roads';
    return {
      maskMode: 'dimmed',
      spotlightTarget: inRoads ? 'tool_two_lane' : 'category_roads',
      bannerText: '第 1 步 / 5  选“两车道”开始画路',
    };
  }
  return {
    maskMode: 'dimmed',
    spotlightTarget: 'build_button',
    bannerText: '第 1 步 / 5  先修一条路，楼要贴着路才长出来',
  };
}

interface GuidedToolStepConfig {
  readonly category: BuildCategoryId;
  readonly categorySpotlight: OnboardingSpotlightTarget;
  readonly tool: ActiveBuildTool;
  readonly toolSpotlight: OnboardingSpotlightTarget;
  readonly mapSpotlight: OnboardingSpotlightTarget;
  readonly bannerText: string;
}

const GUIDED_TOOL_STEP_CONFIGS: Readonly<Partial<Record<TutorialStep, GuidedToolStepConfig>>> = {
  [TUTORIAL_STEP.WATER_PLANT]: {
    category: 'utilities',
    categorySpotlight: 'category_utilities',
    tool: 'water_plant',
    toolSpotlight: 'tool_water_plant',
    mapSpotlight: 'map_water_plant',
    bannerText: '第 2 步 / 5  在河边造一座水厂，给城市供水',
  },
  [TUTORIAL_STEP.POWER_PLANT]: {
    category: 'utilities',
    categorySpotlight: 'category_utilities',
    tool: 'thermal_power_plant',
    toolSpotlight: 'tool_thermal_power_plant',
    mapSpotlight: 'map_power_plant',
    bannerText: '第 2 步 / 5  再贴着路造一座火电厂，给城市供电',
  },
  [TUTORIAL_STEP.ZONE_RESIDENTIAL]: {
    category: 'zones',
    categorySpotlight: 'category_zones',
    tool: 'zone_residential',
    toolSpotlight: 'tool_zone_residential',
    mapSpotlight: 'map_zone_residential',
    bannerText: '第 3 步 / 5  沿着路划一片绿色住宅区',
  },
  [TUTORIAL_STEP.ZONE_INDUSTRIAL]: {
    category: 'zones',
    categorySpotlight: 'category_zones',
    tool: 'zone_industrial',
    toolSpotlight: 'tool_zone_industrial',
    mapSpotlight: 'map_zone_industrial',
    bannerText: '第 3 步 / 5  再沿着路划一片黄色工业区',
  },
};

function resolveGuidedToolPresentation(
  cfg: GuidedToolStepConfig,
  ui: OnboardingUiContext,
): StepPresentation {
  if (ui.activeTool === cfg.tool) {
    return {
      maskMode: 'map_guided',
      spotlightTarget: cfg.mapSpotlight,
      bannerText: cfg.bannerText,
    };
  }
  if (!ui.trayOpen) {
    return {
      maskMode: 'dimmed',
      spotlightTarget: 'build_button',
      bannerText: cfg.bannerText,
    };
  }
  return {
    maskMode: 'dimmed',
    spotlightTarget: ui.activeCategory === cfg.category ? cfg.toolSpotlight : cfg.categorySpotlight,
    bannerText: cfg.bannerText,
  };
}

function resolveFreePlayPresentation(params: {
  readonly step: TutorialStep;
  readonly buildingGrown: boolean;
  readonly canLevelUpNow: boolean;
  readonly isOnline: boolean;
}): StepPresentation {
  const { step, buildingGrown, canLevelUpNow, isOnline } = params;
  if (step === TUTORIAL_STEP.WAIT_BUILDING_AND_TAX) {
    return {
      maskMode: 'none',
      spotlightTarget: 'none',
      bannerText: buildingGrown
        ? '第 4 步 / 5  楼长出来了！等下一整点收到第一笔税'
        : '第 4 步 / 5  有路有水电，等楼长出来并收到第一笔税',
    };
  }
  if (step === TUTORIAL_STEP.LEVEL_UP_2) {
    if (!canLevelUpNow) {
      return {
        maskMode: 'none',
        spotlightTarget: 'none',
        bannerText: '第 5 步 / 5  继续建设，攒满经验升到 2 级',
      };
    }
    return isOnline
      ? {
          maskMode: 'none',
          spotlightTarget: 'level_badge',
          bannerText: '第 5 步 / 5  经验满了，点徽章升到 2 级',
        }
      : {
          maskMode: 'none',
          spotlightTarget: 'none',
          bannerText: '第 5 步 / 5  联网后点徽章升到 2 级',
        };
  }
  if (step === TUTORIAL_STEP.CLAIM_LEVEL2_REWARD) {
    return isOnline
      ? {
          maskMode: 'none',
          spotlightTarget: 'mail_button',
          bannerText: '第 5 步 / 5  打开信封领取 2 级升级奖励',
        }
      : {
          maskMode: 'none',
          spotlightTarget: 'none',
          bannerText: '第 5 步 / 5  联网后打开信封领取 2 级升级奖励',
        };
  }
  return { maskMode: 'none', spotlightTarget: 'none', bannerText: '' };
}

interface CachedCandidate<T> {
  readonly key: string;
  readonly value: T;
}

interface OnboardingRuntime {
  readonly options: OnboardingControllerOptions;
  readonly terrainView: SimTerrainView;
  readonly store: Store<OnboardingViewModel>;
  tutorialEnabled: boolean;
  isOnline: boolean;
  uiContext: OnboardingUiContext;
  skipConfirmVisible: boolean;
  hasPositiveTaxInCity: boolean;
  outroActive: boolean;
  outroReason: 'completed' | 'skipped' | null;
  outroBoatPath: readonly GridPoint[];
  guideEndTriggered: boolean;
  cachedRecommendedRoad: RecommendedRoadSegment | null | undefined;
  cachedBoatPath: readonly GridPoint[] | null;
  cachedWaterCandidates: CachedCandidate<UtilityPlacementCandidates> | null;
  cachedPowerCandidates: CachedCandidate<UtilityPlacementCandidates> | null;
  cachedZoneCandidates: Partial<
    Record<'residential' | 'industrial', CachedCandidate<ZoneGuideCandidate | null>>
  >;
  disposed: boolean;
}

function resolveStepPresentation(
  rt: OnboardingRuntime,
  step: TutorialStep,
  buildingGrown: boolean,
  canLevelUpNow: boolean,
): StepPresentation {
  if (step === TUTORIAL_STEP.ROAD) return resolveRoadStepPresentation(rt.uiContext);
  const toolCfg = GUIDED_TOOL_STEP_CONFIGS[step];
  if (toolCfg) return resolveGuidedToolPresentation(toolCfg, rt.uiContext);
  return resolveFreePlayPresentation({
    step,
    buildingGrown,
    canLevelUpNow,
    isOnline: rt.isOnline,
  });
}

function buildGoalChips(
  rt: OnboardingRuntime,
  state: CitySimState,
  step: TutorialStep,
  active: boolean,
): OnboardingGoalChips {
  const passedStep4 = step >= TUTORIAL_STEP.LEVEL_UP_2;
  return {
    visible: active && step >= TUTORIAL_STEP.WAIT_BUILDING_AND_TAX,
    buildingGrown: passedStep4 || hasAnyActiveBuilding(state),
    firstTaxReceived: passedStep4 || rt.hasPositiveTaxInCity || hasLedgerPositiveTax(state),
    level2Reached: state.level >= 2 || step >= TUTORIAL_STEP.CLAIM_LEVEL2_REWARD,
  };
}

function isAwaitingLevel2MailReconcile(
  rt: OnboardingRuntime,
  state: CitySimState,
  step: TutorialStep,
): boolean {
  if (state.level < 2 || step < TUTORIAL_STEP.WATER_PLANT || step > TUTORIAL_STEP.LEVEL_UP_2) {
    return false;
  }
  return !(rt.options.isMailListLoaded?.() ?? true);
}

function buildViewModel(rt: OnboardingRuntime): OnboardingViewModel {
  const state = rt.options.getState();
  const config = rt.options.getConfig?.() ?? BALANCE_CONFIG_V1;
  const step = normalizeTutorialStep(state.tutorialStep);
  const active =
    rt.tutorialEnabled &&
    step < TUTORIAL_STEP.COMPLETED &&
    !isAwaitingLevel2MailReconcile(rt, state, step);
  const goalChips = buildGoalChips(rt, state, step, active);
  const canLevelUpNow = state.level === 1 && canCityLevelUp(state.level, state.xpTotal, config);
  const pres = active
    ? resolveStepPresentation(rt, step, goalChips.buildingGrown, canLevelUpNow)
    : { maskMode: 'none' as const, spotlightTarget: 'none' as const, bannerText: '' };

  return {
    active,
    tutorialEnabled: rt.tutorialEnabled,
    tutorialStep: step,
    majorStep: active ? resolveMajorStep(step) : null,
    totalSteps: 5,
    maskMode: pres.maskMode,
    showSkipButton: active,
    skipConfirmVisible: active && rt.skipConfirmVisible,
    spotlightTarget: pres.spotlightTarget,
    bannerText: pres.bannerText,
    goalChips,
    isOnline: rt.isOnline,
    canLevelUpNow,
    outroActive: rt.outroActive,
    outroReason: rt.outroReason,
    outroBoatPath: rt.outroBoatPath,
  };
}

function isGoalChipsEqual(a: OnboardingGoalChips, b: OnboardingGoalChips): boolean {
  return (
    a.visible === b.visible &&
    a.buildingGrown === b.buildingGrown &&
    a.firstTaxReceived === b.firstTaxReceived &&
    a.level2Reached === b.level2Reached
  );
}

function isViewModelCoreEqual(a: OnboardingViewModel, b: OnboardingViewModel): boolean {
  return (
    a.active === b.active &&
    a.tutorialEnabled === b.tutorialEnabled &&
    a.tutorialStep === b.tutorialStep &&
    a.majorStep === b.majorStep &&
    a.maskMode === b.maskMode &&
    a.showSkipButton === b.showSkipButton &&
    a.skipConfirmVisible === b.skipConfirmVisible
  );
}

function isViewModelStatusEqual(a: OnboardingViewModel, b: OnboardingViewModel): boolean {
  return (
    a.spotlightTarget === b.spotlightTarget &&
    a.bannerText === b.bannerText &&
    a.isOnline === b.isOnline &&
    a.canLevelUpNow === b.canLevelUpNow &&
    a.outroActive === b.outroActive &&
    a.outroReason === b.outroReason &&
    a.outroBoatPath === b.outroBoatPath
  );
}

function isViewModelEqual(a: OnboardingViewModel, b: OnboardingViewModel): boolean {
  return (
    isViewModelCoreEqual(a, b) &&
    isViewModelStatusEqual(a, b) &&
    isGoalChipsEqual(a.goalChips, b.goalChips)
  );
}

function publish(rt: OnboardingRuntime): OnboardingViewModel {
  const vm = buildViewModel(rt);
  if (!rt.disposed && !isViewModelEqual(rt.store.get(), vm)) {
    rt.store.set(vm);
  }
  return vm;
}

function setStepAndMarkDirty(rt: OnboardingRuntime, nextStep: TutorialStep): boolean {
  const state = rt.options.getState();
  if (state.tutorialStep === nextStep) return false;
  state.tutorialStep = nextStep;
  rt.options.saveManager?.markDirty();
  return true;
}

function getBoatPath(rt: OnboardingRuntime): readonly GridPoint[] {
  rt.cachedBoatPath ??= findNavigableRiverBoatPath(rt.terrainView);
  return rt.cachedBoatPath;
}

function enterOutro(rt: OnboardingRuntime, reason: 'completed' | 'skipped'): void {
  rt.skipConfirmVisible = false;
  rt.outroActive = true;
  rt.outroReason = reason;
  rt.outroBoatPath = getBoatPath(rt);
}

function tryAdvanceWaitBuildingAndTax(rt: OnboardingRuntime): boolean {
  if (!rt.tutorialEnabled) return false;
  const state = rt.options.getState();
  if (normalizeTutorialStep(state.tutorialStep) !== TUTORIAL_STEP.WAIT_BUILDING_AND_TAX) {
    return false;
  }
  const hasBuilding = hasAnyActiveBuilding(state);
  const hasTax = rt.hasPositiveTaxInCity || hasLedgerPositiveTax(state);
  if (!hasBuilding || !hasTax) return false;
  return setStepAndMarkDirty(rt, TUTORIAL_STEP.LEVEL_UP_2);
}

function normalizeUtilityKind(kind: string): 'waterPlant' | 'thermalPowerPlant' | null {
  if (kind === 'waterPlant' || kind === 'water_plant') return 'waterPlant';
  if (kind === 'thermalPowerPlant' || kind === 'thermal_power_plant') return 'thermalPowerPlant';
  return null;
}

function handleReconcile(
  rt: OnboardingRuntime,
  opts?: { readonly hasUnclaimedLevel2Reward?: boolean; readonly isMailListLoaded?: boolean },
): TutorialStep {
  const state = rt.options.getState();
  if (hasLedgerPositiveTax(state)) rt.hasPositiveTaxInCity = true;
  const next = computeReconciledTutorialStep({
    state,
    tutorialEnabled: rt.tutorialEnabled,
    hasPositiveTaxInCity: rt.hasPositiveTaxInCity,
    hasUnclaimedLevel2Reward:
      opts?.hasUnclaimedLevel2Reward ?? rt.options.hasUnclaimedLevel2Reward?.() ?? false,
    isMailListLoaded: opts?.isMailListLoaded ?? rt.options.isMailListLoaded?.() ?? true,
  });
  setStepAndMarkDirty(rt, next);
  publish(rt);
  return next;
}

function handleRoadBuilt(rt: OnboardingRuntime, grade?: RoadGrade): boolean {
  if (!rt.tutorialEnabled || (grade !== undefined && grade !== 'two_lane')) return false;
  if (normalizeTutorialStep(rt.options.getState().tutorialStep) !== TUTORIAL_STEP.ROAD)
    return false;
  setStepAndMarkDirty(rt, TUTORIAL_STEP.WATER_PLANT);
  publish(rt);
  return true;
}

function handleUtilityBuilt(rt: OnboardingRuntime, kind: string): boolean {
  if (!rt.tutorialEnabled) return false;
  const normalized = normalizeUtilityKind(kind);
  const cur = normalizeTutorialStep(rt.options.getState().tutorialStep);
  if (normalized === 'waterPlant' && cur === TUTORIAL_STEP.WATER_PLANT) {
    setStepAndMarkDirty(rt, TUTORIAL_STEP.POWER_PLANT);
    publish(rt);
    return true;
  }
  if (normalized === 'thermalPowerPlant' && cur === TUTORIAL_STEP.POWER_PLANT) {
    setStepAndMarkDirty(rt, TUTORIAL_STEP.ZONE_RESIDENTIAL);
    publish(rt);
    return true;
  }
  return false;
}

function handleZonePainted(rt: OnboardingRuntime, zoneType: BrushZoneType | ZoneType): boolean {
  if (!rt.tutorialEnabled) return false;
  const cur = normalizeTutorialStep(rt.options.getState().tutorialStep);
  if (zoneType === 'residential' && cur === TUTORIAL_STEP.ZONE_RESIDENTIAL) {
    setStepAndMarkDirty(rt, TUTORIAL_STEP.ZONE_INDUSTRIAL);
    publish(rt);
    return true;
  }
  if (zoneType === 'industrial' && cur === TUTORIAL_STEP.ZONE_INDUSTRIAL) {
    setStepAndMarkDirty(rt, TUTORIAL_STEP.WAIT_BUILDING_AND_TAX);
    tryAdvanceWaitBuildingAndTax(rt);
    publish(rt);
    return true;
  }
  return false;
}

function handleLevelUpRitualClosed(rt: OnboardingRuntime, rewardGranted: boolean): boolean {
  if (!rt.tutorialEnabled) return false;
  if (normalizeTutorialStep(rt.options.getState().tutorialStep) > TUTORIAL_STEP.LEVEL_UP_2) {
    return false;
  }
  if (rewardGranted) {
    setStepAndMarkDirty(rt, TUTORIAL_STEP.CLAIM_LEVEL2_REWARD);
  } else {
    setStepAndMarkDirty(rt, TUTORIAL_STEP.COMPLETED);
    enterOutro(rt, 'completed');
  }
  publish(rt);
  return true;
}

function handleLevel2RewardClaimed(rt: OnboardingRuntime): boolean {
  if (!rt.tutorialEnabled) return false;
  const cur = normalizeTutorialStep(rt.options.getState().tutorialStep);
  if (cur !== TUTORIAL_STEP.CLAIM_LEVEL2_REWARD) return false;
  setStepAndMarkDirty(rt, TUTORIAL_STEP.COMPLETED);
  enterOutro(rt, 'completed');
  publish(rt);
  return true;
}

function isOnboardingFinishedOrDisabled(rt: OnboardingRuntime): boolean {
  return (
    !rt.tutorialEnabled ||
    normalizeTutorialStep(rt.options.getState().tutorialStep) >= TUTORIAL_STEP.COMPLETED
  );
}

function createStepProgressionActions(rt: OnboardingRuntime) {
  return {
    onRoadBuilt: (grade?: RoadGrade) => handleRoadBuilt(rt, grade),
    onUtilityBuilt: (kind: string) => handleUtilityBuilt(rt, kind),
    onZonePainted: (zoneType: BrushZoneType | ZoneType) => handleZonePainted(rt, zoneType),
    onPositiveTaxReceived(): boolean {
      if (isOnboardingFinishedOrDisabled(rt)) return false;
      rt.hasPositiveTaxInCity = true;
      const advanced = tryAdvanceWaitBuildingAndTax(rt);
      publish(rt);
      return advanced;
    },
    onSimulationTick(): void {
      if (isOnboardingFinishedOrDisabled(rt)) return;
      if (hasLedgerPositiveTax(rt.options.getState())) rt.hasPositiveTaxInCity = true;
      tryAdvanceWaitBuildingAndTax(rt);
      publish(rt);
    },
    onLevelUpRitualClosed: (rewardGranted: boolean) => handleLevelUpRitualClosed(rt, rewardGranted),
    onLevel2RewardClaimed: () => handleLevel2RewardClaimed(rt),
  };
}

function createSkipAndOutroActions(rt: OnboardingRuntime) {
  return {
    requestSkip(): void {
      const cur = normalizeTutorialStep(rt.options.getState().tutorialStep);
      if (!rt.tutorialEnabled || cur >= TUTORIAL_STEP.COMPLETED) return;
      rt.skipConfirmVisible = true;
      publish(rt);
    },

    cancelSkip(): void {
      if (!rt.skipConfirmVisible) return;
      rt.skipConfirmVisible = false;
      publish(rt);
    },

    confirmSkip(): boolean {
      const cur = normalizeTutorialStep(rt.options.getState().tutorialStep);
      if (!rt.tutorialEnabled || cur >= TUTORIAL_STEP.COMPLETED) return false;
      setStepAndMarkDirty(rt, TUTORIAL_STEP.SKIPPED);
      enterOutro(rt, 'skipped');
      publish(rt);
      return true;
    },

    finishOutro(): void {
      if (!rt.outroActive) return;
      rt.outroActive = false;
      publish(rt);
      if (!rt.guideEndTriggered) {
        rt.guideEndTriggered = true;
        rt.options.onGuideEnd?.();
      }
    },
  };
}

function computePlacementCacheKey(state: CitySimState): string {
  return [
    state.level,
    state.tutorialStep,
    state.saveSeq,
    state.nextObjectId,
    state.roads.count,
    state.roads.tilePoolUsed,
    state.facilities.size,
    state.buildings.size,
    state.constructions.size,
    state.zonePatches.length,
    state.rails.size,
    state.pendingRails.size,
  ].join(':');
}

function getCachedWaterCandidates(rt: OnboardingRuntime): UtilityPlacementCandidates {
  const state = rt.options.getState();
  const key = computePlacementCacheKey(state);
  if (rt.cachedWaterCandidates?.key === key) return rt.cachedWaterCandidates.value;
  const value = findRiverWaterPlantTiles(
    rt.terrainView,
    state,
    rt.options.getConfig?.() ?? BALANCE_CONFIG_V1,
    rt.options.getClimate?.() ?? 'temperate',
  );
  rt.cachedWaterCandidates = { key, value };
  return value;
}

function getCachedPowerCandidates(rt: OnboardingRuntime): UtilityPlacementCandidates {
  const state = rt.options.getState();
  const key = computePlacementCacheKey(state);
  if (rt.cachedPowerCandidates?.key === key) return rt.cachedPowerCandidates.value;
  const value = findRoadAdjacentPowerPlantTiles(
    rt.terrainView,
    state,
    rt.options.getConfig?.() ?? BALANCE_CONFIG_V1,
    rt.options.getClimate?.() ?? 'temperate',
  );
  rt.cachedPowerCandidates = { key, value };
  return value;
}

function getCachedZoneGuideCandidate(
  rt: OnboardingRuntime,
  zoneType: 'residential' | 'industrial',
): ZoneGuideCandidate | null {
  const state = rt.options.getState();
  const key = computePlacementCacheKey(state);
  const existing = rt.cachedZoneCandidates[zoneType];
  if (existing?.key === key) return existing.value;
  const value = findZoneGuideCandidate(
    rt.terrainView,
    state,
    zoneType,
    rt.options.getConfig?.() ?? BALANCE_CONFIG_V1,
  );
  rt.cachedZoneCandidates[zoneType] = { key, value };
  return value;
}

function initOnboardingRuntime(options: OnboardingControllerOptions): OnboardingRuntime {
  const terrainView = toSimTerrainView(options.terrain);
  const rt: OnboardingRuntime = {
    options,
    terrainView,
    store: null as unknown as Store<OnboardingViewModel>,
    tutorialEnabled: options.initialTutorialEnabled ?? true,
    isOnline: options.initialIsOnline ?? true,
    uiContext: DEFAULT_UI_CONTEXT,
    skipConfirmVisible: false,
    hasPositiveTaxInCity: hasLedgerPositiveTax(options.getState()),
    outroActive: false,
    outroReason: null,
    outroBoatPath: [],
    guideEndTriggered: false,
    cachedRecommendedRoad: undefined,
    cachedBoatPath: null,
    cachedWaterCandidates: null,
    cachedPowerCandidates: null,
    cachedZoneCandidates: {},
    disposed: false,
  };
  (rt as { store: Store<OnboardingViewModel> }).store = createStore(buildViewModel(rt));
  return rt;
}

/** 创建新手引导五步状态机与推荐几何控制器。 */
export function createOnboardingController(
  options: OnboardingControllerOptions,
): OnboardingController {
  const rt = initOnboardingRuntime(options);
  handleReconcile(rt);

  return {
    store: rt.store,
    getViewModel: () => buildViewModel(rt),
    reconcile: (opts) => handleReconcile(rt, opts),
    ...createStepProgressionActions(rt),
    ...createSkipAndOutroActions(rt),
    setTutorialEnabled(enabled: boolean) {
      if (rt.tutorialEnabled === enabled) return;
      rt.tutorialEnabled = enabled;
      if (!enabled) rt.skipConfirmVisible = false;
      if (enabled) handleReconcile(rt);
      else publish(rt);
    },
    setOnline(isOnline: boolean) {
      if (rt.isOnline === isOnline) return;
      rt.isOnline = isOnline;
      publish(rt);
    },
    setUiContext(patch: Partial<OnboardingUiContext>): boolean {
      const next: OnboardingUiContext = { ...rt.uiContext, ...patch };
      if (
        next.trayOpen === rt.uiContext.trayOpen &&
        next.activeCategory === rt.uiContext.activeCategory &&
        next.activeTool === rt.uiContext.activeTool
      ) {
        return false;
      }
      rt.uiContext = next;
      publish(rt);
      return true;
    },
    getRecommendedRoad() {
      if (rt.cachedRecommendedRoad === undefined) {
        rt.cachedRecommendedRoad = findRecommendedRoadSegment(rt.terrainView);
      }
      return rt.cachedRecommendedRoad;
    },
    getWaterPlantCandidates: () => getCachedWaterCandidates(rt),
    getPowerPlantCandidates: () => getCachedPowerCandidates(rt),
    getZoneGuideCandidate: (zoneType) => getCachedZoneGuideCandidate(rt, zoneType),
    dispose() {
      rt.disposed = true;
    },
  };
}
