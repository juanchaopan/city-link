/**
 * 城市经济控制器（无 Pixi 依赖）：
 * - 每秒平滑资金显示插值（支持固定时间注入）；
 * - 四类税率调整（2 级且市政厅启用前强制统一，标脏待同步并返回受影响分区）；
 * - C1/C1a/C1b 只读经济视图模型与 C2/C2a/C2b 地图着色数据查询；
 * - 负资禁造统一费用校验（转发至 `libs/sim` 的 `canAffordCityAction`）。
 */

import type { BuildingType, PolicyTier, TaxByClass, TaxRateByClass } from '@city-link/protocol';
import {
  canAffordCityAction,
  type CitySimState,
  computeBuildingHourlyTaxContributions,
  computeDailyTollCap,
  getBankruptcyRedline,
  getHourlyLedgerEntryExpense,
  getHourlyLedgerEntryIncome,
  getHourlyLedgerEntryNet,
  hasActiveCityHall,
  listMaintenanceObjectContributions,
  MAINTENANCE_CATEGORIES,
  type MaintenanceCategory,
  mulDivFloor,
  setTaxRateByClass,
  summarizeHourlyLedger,
} from '@city-link/sim';
import type { CitySimSession } from './city-sim-types';
import { collectObjectTiles } from './city-tick-changes';
import {
  buildTollSourcesViewModel,
  type FreightBorderPortRef,
  type TollSourcesViewModel,
} from './trade-controller';

/** 顶栏资金平滑跳动的步进周期（1 秒）。 */
export const MONEY_DISPLAY_STEP_MS = 1_000;

/** 顶栏资金平滑收敛默认经历的 1 秒步数。 */
export const MONEY_DISPLAY_SMOOTH_STEPS = 3;

/** C1 分段条占比低于 5%（500 bps）的项合并进“其他”。 */
export const MIN_SEGMENT_SHARE_BPS = 500;

const BPS_FULL = 10_000;

const TAX_CLASSES: readonly (keyof TaxRateByClass)[] = [
  'residential',
  'commercial',
  'industrial',
  'agricultural',
];

/** 调税作用范围：`'all'` 表示统一总税率，其余为单类分区税。 */
export type TaxTierScope = 'all' | keyof TaxRateByClass;

/** C1 收入 5 项原始分类键。 */
export type IncomeCategoryKey =
  'residentialTax' | 'commercialTax' | 'industrialTax' | 'agriculturalTax' | 'toll';

/** C1 收入分段条键（含合并后的“其他”）。 */
export type IncomeSegmentKey = IncomeCategoryKey | 'other';

/** C1 支出分段条键（含合并后的“其他”）。 */
export type ExpenseSegmentKey = MaintenanceCategory | 'other';

/** C2/C2a/C2b 地图着色查询支持的全部分项键。 */
export type EconomyOverlayCategory = IncomeCategoryKey | MaintenanceCategory;

/** C1 分段条单项数据。 */
export interface EconomyBarSegment<K extends string, M extends string = Exclude<K, 'other'>> {
  readonly key: K;
  readonly label: string;
  readonly amount: number;
  readonly shareBps: number;
  readonly mergedKeys?: readonly M[];
}

/** C1 最近 24 游戏小时曲线单点数据。 */
export interface EconomyHistoryPoint {
  readonly gameHour: number;
  readonly income: number;
  readonly expense: number;
  readonly net: number;
  readonly endMoney: number;
}

/** 调整税率结果（供 UI 触发对应分区地图建筑头顶反馈）。 */
export interface SetTaxTierResult {
  readonly changed: boolean;
  readonly effectiveTaxByClass: TaxRateByClass;
  readonly affectedClasses: readonly (keyof TaxRateByClass)[];
  readonly splitUnlocked: boolean;
}

/** C1 / C1a / C1b 与顶栏消费的只读经济视图模型。 */
export interface EconomyViewModel {
  readonly money: number;
  readonly displayMoney: number;
  readonly isNegativeMoney: boolean;
  readonly redline: number;
  readonly inBankruptcyProtection: boolean;
  readonly bankruptcyMode: 'none' | 'protection_12h' | 'online_grace';
  readonly bankruptSince: number | null;
  readonly bankruptDeadline: number | null;
  readonly bankruptOnlineLeftSec: number | null;
  readonly bankruptcyRemainingMs: number;
  readonly hourlyNetIncome: number;
  readonly total24hIncome: number;
  readonly total24hExpense: number;
  readonly total24hNet: number;
  readonly hasChartData: boolean;
  readonly hourlyHistory: readonly EconomyHistoryPoint[];
  readonly incomeSegments: readonly EconomyBarSegment<IncomeSegmentKey>[];
  readonly expenseSegments: readonly EconomyBarSegment<ExpenseSegmentKey>[];
  readonly incomeBreakdown: Readonly<Record<IncomeCategoryKey, number>>;
  readonly expenseBreakdown: Readonly<Record<MaintenanceCategory, number>>;
  readonly hasActiveCityHall: boolean;
  readonly taxByClass: Readonly<TaxRateByClass>;
  readonly unifiedTaxTier: PolicyTier;
  readonly isLevel1EmptyView: boolean;
  readonly visibleTaxClasses: readonly (keyof TaxRateByClass)[];
  readonly dailyTollCap: number;
}

/** 顶栏每秒刷新消费的轻量资金与破产保护状态。 */
export interface EconomyHudSnapshot {
  readonly displayMoney: number;
  readonly inBankruptcyProtection: boolean;
  readonly bankruptcyRemainingSec: number;
}

/** C2 税收着色单栋楼数据。 */
export interface EconomyOverlayBuildingItem {
  readonly buildingId: number;
  readonly buildingType: BuildingType;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly hourlyAmount: number;
  readonly shareBps: number;
  readonly intensityBps: number;
}

/** C2a 维护费着色单个对象数据。 */
export interface EconomyOverlayObjectItem {
  readonly objectType: 'road' | 'rail' | 'transit_line' | 'facility';
  readonly objectId: number;
  readonly category: MaintenanceCategory;
  readonly tiles: readonly number[];
  readonly dailyAmount: number;
  readonly hourlyAmount: number;
  readonly intensityBps: number;
}

/** C2 / C2a / C2b 地图着色只读数据。 */
export interface EconomyOverlayData {
  readonly category: EconomyOverlayCategory;
  readonly kind: 'income_tax' | 'maintenance' | 'toll';
  readonly title: string;
  readonly totalHourlyAmount: number;
  readonly maxItemAmount: number;
  readonly buildings: readonly EconomyOverlayBuildingItem[];
  readonly objects: readonly EconomyOverlayObjectItem[];
  readonly tollSources?: TollSourcesViewModel;
  readonly emptyMessage: string | null;
}

/** 每秒步进平滑资金显示器。 */
export interface PerSecondMoneyDisplay {
  getDisplayMoney(): number;
  syncTarget(targetMoney: number, nowMs: number): number;
  tick(nowMs: number): number;
  snap(money: number): number;
}

export interface PerSecondMoneyDisplayOptions {
  readonly stepMs?: number;
  readonly smoothSteps?: number;
}

export interface EconomySyncSink {
  recordTaxByClassChange?(taxByClass: TaxRateByClass): void;
}

export interface EconomyControllerOptions {
  readonly session: CitySimSession;
  readonly syncController?: EconomySyncSink;
  readonly saveManager?: { markDirty(): void };
  readonly getBorderPorts?: () => readonly FreightBorderPortRef[];
  readonly getFrozenDisplayMoney?: () => number | null;
  readonly now?: () => number;
  readonly displayStepMs?: number;
  readonly displaySmoothSteps?: number;
}

export interface EconomyController {
  getEconomyViewModel(nowMs?: number): EconomyViewModel;
  getHudSnapshot(nowMs?: number): EconomyHudSnapshot;
  getEconomyOverlayData(category: EconomyOverlayCategory): EconomyOverlayData;
  setTaxTier(scope: TaxTierScope, tier: PolicyTier): SetTaxTierResult;
  canAffordAction(cost: number): boolean;
  snapDisplayMoney(): number;
  getDisplayMoney(nowMs?: number): number;
}

const INCOME_LABELS: Readonly<Record<IncomeCategoryKey, string>> = {
  residentialTax: '住宅税',
  commercialTax: '商业税',
  industrialTax: '工业税',
  agriculturalTax: '农业税',
  toll: '过路费',
};

const EXPENSE_LABELS: Readonly<Record<MaintenanceCategory, string>> = {
  roads: '道路维护',
  rail: '铁路维护',
  transit: '公交地铁',
  utilities: '水电燃气',
  publicServices: '公共服务',
  wasteAndPark: '垃圾和公园',
  rewardBuildings: '奖励建筑',
};

const INCOME_KEYS_ORDERED: readonly IncomeCategoryKey[] = [
  'residentialTax',
  'commercialTax',
  'industrialTax',
  'agriculturalTax',
  'toll',
];

const INCOME_TO_BUILDING_TYPE: Readonly<Partial<Record<EconomyOverlayCategory, BuildingType>>> = {
  residentialTax: 'residential',
  commercialTax: 'commercial',
  industrialTax: 'industrial',
  agriculturalTax: 'agricultural',
};

/** 创建每秒按步线性逼近目标资金的显示器（支持测试中注入固定时间戳）。 */
export function createPerSecondMoneyDisplay(
  initialMoney: number,
  options: PerSecondMoneyDisplayOptions = {},
): PerSecondMoneyDisplay {
  const stepMs = Math.max(1, Math.trunc(options.stepMs ?? MONEY_DISPLAY_STEP_MS));
  const smoothSteps = Math.max(1, Math.trunc(options.smoothSteps ?? MONEY_DISPLAY_SMOOTH_STEPS));
  const initial = Math.trunc(initialMoney);
  let displayMoney = initial;
  let startMoney = initial;
  let targetMoney = initial;
  let startTimeMs: number | null = null;
  let animating = false;

  const advance = (nowMs: number): number => {
    if (!animating || startTimeMs === null) return targetMoney;
    const elapsedMs = nowMs - startTimeMs;
    if (elapsedMs < stepMs) return startMoney;
    const completedSteps = Math.floor(elapsedMs / stepMs);
    if (completedSteps >= smoothSteps) {
      animating = false;
      displayMoney = targetMoney;
      return displayMoney;
    }
    displayMoney = Math.round(
      startMoney + ((targetMoney - startMoney) * completedSteps) / smoothSteps,
    );
    return displayMoney;
  };

  return {
    getDisplayMoney: () => displayMoney,
    syncTarget(nextTarget: number, nowMs: number): number {
      const next = Math.trunc(nextTarget);
      const current = advance(nowMs);
      if (next === targetMoney) return current;
      startMoney = current;
      targetMoney = next;
      startTimeMs = nowMs;
      animating = startMoney !== targetMoney;
      displayMoney = animating ? startMoney : targetMoney;
      return displayMoney;
    },
    tick: (nowMs) => advance(nowMs),
    snap(money: number): number {
      const value = Math.trunc(money);
      displayMoney = value;
      startMoney = value;
      targetMoney = value;
      startTimeMs = null;
      animating = false;
      return displayMoney;
    },
  };
}

function buildSegmentedBar<K extends string>(
  entries: readonly { readonly key: K; readonly label: string; readonly amount: number }[],
): readonly EconomyBarSegment<K | 'other', K>[] {
  const positive = entries.filter((item) => item.amount > 0);
  if (positive.length === 0) return [];
  const total = positive.reduce((sum, item) => sum + item.amount, 0);
  const major: EconomyBarSegment<K | 'other', K>[] = [];
  const small: { readonly key: K; readonly amount: number }[] = [];

  for (const item of positive) {
    const shareBps = mulDivFloor(item.amount, BPS_FULL, total);
    if (shareBps < MIN_SEGMENT_SHARE_BPS) {
      small.push({ key: item.key, amount: item.amount });
    } else {
      major.push({ key: item.key, label: item.label, amount: item.amount, shareBps });
    }
  }
  if (small.length === 0) return major;

  const otherAmount = small.reduce((sum, item) => sum + item.amount, 0);
  major.push({
    key: 'other',
    label: '其他',
    amount: otherAmount,
    shareBps: mulDivFloor(otherAmount, BPS_FULL, total),
    mergedKeys: small.map((item) => item.key),
  });
  return major;
}

function resolveBankruptcyRemainingMs(state: CitySimState, nowMs: number): number {
  if (state.bankruptOnlineLeftSec !== null) {
    return Math.max(0, state.bankruptOnlineLeftSec * 1_000);
  }
  return Math.max(0, (state.bankruptDeadline ?? nowMs) - nowMs);
}

function resolveHudDisplayMoney(
  display: PerSecondMoneyDisplay,
  money: number,
  nowMs: number,
  getFrozenDisplayMoney?: () => number | null,
): number {
  const frozen = getFrozenDisplayMoney?.() ?? null;
  if (frozen !== null) {
    display.snap(frozen);
    return frozen;
  }
  return display.syncTarget(money, nowMs);
}

function buildEconomyHudSnapshot(
  session: CitySimSession,
  display: PerSecondMoneyDisplay,
  nowMs: number,
  getFrozenDisplayMoney?: () => number | null,
): EconomyHudSnapshot {
  const state = session.getState();
  const displayMoney = resolveHudDisplayMoney(display, state.money, nowMs, getFrozenDisplayMoney);
  const inBankruptcyProtection = state.bankruptSince !== null && state.bankruptDeadline !== null;
  return {
    displayMoney,
    inBankruptcyProtection,
    bankruptcyRemainingSec: inBankruptcyProtection
      ? Math.ceil(resolveBankruptcyRemainingMs(state, nowMs) / 1_000)
      : 0,
  };
}

function resolveBankruptcyView(
  session: CitySimSession,
  nowMs: number,
): Pick<
  EconomyViewModel,
  | 'redline'
  | 'inBankruptcyProtection'
  | 'bankruptcyMode'
  | 'bankruptSince'
  | 'bankruptDeadline'
  | 'bankruptOnlineLeftSec'
  | 'bankruptcyRemainingMs'
> {
  const state = session.getState();
  const config = session.getConfig();
  const redline = getBankruptcyRedline(state.level, config);
  const inProtection = state.bankruptSince !== null && state.bankruptDeadline !== null;
  if (!inProtection) {
    return {
      redline,
      inBankruptcyProtection: false,
      bankruptcyMode: 'none',
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
      bankruptcyRemainingMs: 0,
    };
  }
  return {
    redline,
    inBankruptcyProtection: true,
    bankruptcyMode: state.bankruptOnlineLeftSec !== null ? 'online_grace' : 'protection_12h',
    bankruptSince: state.bankruptSince,
    bankruptDeadline: state.bankruptDeadline,
    bankruptOnlineLeftSec: state.bankruptOnlineLeftSec,
    bankruptcyRemainingMs: resolveBankruptcyRemainingMs(state, nowMs),
  };
}

function resolveVisibleTaxClasses(
  level: number,
  incomeBreakdown: Readonly<Record<IncomeCategoryKey, number>>,
): readonly (keyof TaxRateByClass)[] {
  if (level >= 2) return TAX_CLASSES;
  const present: (keyof TaxRateByClass)[] = [];
  if (incomeBreakdown.residentialTax > 0) present.push('residential');
  if (incomeBreakdown.commercialTax > 0) present.push('commercial');
  if (incomeBreakdown.industrialTax > 0) present.push('industrial');
  return present;
}

function buildLedgerBreakdowns(summary: ReturnType<typeof summarizeHourlyLedger>) {
  const incomeBreakdown: Record<IncomeCategoryKey, number> = {
    residentialTax: summary.residentialTax,
    commercialTax: summary.commercialTax,
    industrialTax: summary.industrialTax,
    agriculturalTax: summary.agriculturalTax,
    toll: summary.toll,
  };
  const expenseBreakdown: Record<MaintenanceCategory, number> = {
    roads: summary.roads,
    rail: summary.rail,
    transit: summary.transit,
    utilities: summary.utilities,
    publicServices: summary.publicServices,
    wasteAndPark: summary.wasteAndPark,
    rewardBuildings: summary.rewardBuildings,
  };
  const verifiedTax: TaxByClass = {
    residential: summary.residentialTax,
    commercial: summary.commercialTax,
    industrial: summary.industrialTax,
    agricultural: summary.agriculturalTax,
  };
  const incomeSegments = buildSegmentedBar(
    INCOME_KEYS_ORDERED.map((key) => ({
      key,
      label: INCOME_LABELS[key],
      amount: incomeBreakdown[key],
    })),
  );
  const expenseSegments = buildSegmentedBar(
    MAINTENANCE_CATEGORIES.map((key) => ({
      key,
      label: EXPENSE_LABELS[key],
      amount: expenseBreakdown[key],
    })),
  );
  return { incomeBreakdown, expenseBreakdown, verifiedTax, incomeSegments, expenseSegments };
}

function buildEconomyViewModel(
  session: CitySimSession,
  display: PerSecondMoneyDisplay,
  nowMs: number,
  getFrozenDisplayMoney?: () => number | null,
): EconomyViewModel {
  const state = session.getState();
  const config = session.getConfig();
  const displayMoney = resolveHudDisplayMoney(display, state.money, nowMs, getFrozenDisplayMoney);
  const summary = summarizeHourlyLedger(state.recentHourlyLedger);
  const breakdowns = buildLedgerBreakdowns(summary);
  const splitUnlocked = hasActiveCityHall(state, config);

  return {
    money: state.money,
    displayMoney,
    isNegativeMoney: state.money < 0,
    ...resolveBankruptcyView(session, nowMs),
    hourlyNetIncome: summary.latestNet,
    total24hIncome: summary.totalIncome,
    total24hExpense: summary.totalExpense,
    total24hNet: summary.totalNet,
    hasChartData: state.recentHourlyLedger.length > 0,
    hourlyHistory: state.recentHourlyLedger.map((entry) => ({
      gameHour: entry.gameHour,
      income: getHourlyLedgerEntryIncome(entry),
      expense: getHourlyLedgerEntryExpense(entry),
      net: getHourlyLedgerEntryNet(entry),
      endMoney: entry.endMoney,
    })),
    incomeSegments: breakdowns.incomeSegments,
    expenseSegments: breakdowns.expenseSegments,
    incomeBreakdown: breakdowns.incomeBreakdown,
    expenseBreakdown: breakdowns.expenseBreakdown,
    hasActiveCityHall: splitUnlocked,
    taxByClass: { ...state.taxByClass },
    unifiedTaxTier: state.taxByClass.residential,
    isLevel1EmptyView: state.level === 1 && !splitUnlocked,
    visibleTaxClasses: resolveVisibleTaxClasses(state.level, breakdowns.incomeBreakdown),
    dailyTollCap: computeDailyTollCap(breakdowns.verifiedTax, summary.hoursCount * 1_000, config),
  };
}

function buildIncomeTaxOverlay(
  session: CitySimSession,
  category: Exclude<IncomeCategoryKey, 'toll'>,
  buildingType: BuildingType,
): EconomyOverlayData {
  const state = session.getState();
  const contributions = computeBuildingHourlyTaxContributions(
    state,
    buildingType,
    session.getConfig(),
  );
  const totalHourlyAmount = contributions.reduce((sum, item) => sum + item.hourlyTax, 0);
  const maxItemAmount = contributions.reduce((max, item) => Math.max(max, item.hourlyTax), 0);
  const buildings: EconomyOverlayBuildingItem[] = [];
  for (const item of contributions) {
    const b = state.buildings.get(item.buildingId);
    if (!b) continue;
    buildings.push({
      buildingId: b.id,
      buildingType: b.type,
      anchorX: b.anchorX,
      anchorY: b.anchorY,
      width: b.width,
      depth: b.depth,
      hourlyAmount: item.hourlyTax,
      shareBps:
        totalHourlyAmount > 0 ? mulDivFloor(item.hourlyTax, BPS_FULL, totalHourlyAmount) : 0,
      intensityBps: maxItemAmount > 0 ? mulDivFloor(item.hourlyTax, BPS_FULL, maxItemAmount) : 0,
    });
  }
  return {
    category,
    kind: 'income_tax',
    title: INCOME_LABELS[category],
    totalHourlyAmount,
    maxItemAmount,
    buildings,
    objects: [],
    emptyMessage: buildings.length === 0 ? '暂无该类税收贡献' : null,
  };
}

function buildMaintenanceOverlay(
  session: CitySimSession,
  category: MaintenanceCategory,
): EconomyOverlayData {
  const state = session.getState();
  const contributions = listMaintenanceObjectContributions(state, category, session.getConfig());
  const totalHourlyAmount = contributions.reduce((sum, item) => sum + item.hourlyMaintenance, 0);
  const maxItemAmount = contributions.reduce(
    (max, item) => Math.max(max, item.dailyMaintenance),
    0,
  );
  const objects: EconomyOverlayObjectItem[] = contributions.map((item) => ({
    objectType: item.objectType,
    objectId: item.objectId,
    category: item.category,
    tiles: collectObjectTiles(state, item.objectId),
    dailyAmount: item.dailyMaintenance,
    hourlyAmount: item.hourlyMaintenance,
    intensityBps:
      maxItemAmount > 0 ? mulDivFloor(item.dailyMaintenance, BPS_FULL, maxItemAmount) : 0,
  }));
  return {
    category,
    kind: 'maintenance',
    title: EXPENSE_LABELS[category],
    totalHourlyAmount,
    maxItemAmount,
    buildings: [],
    objects,
    emptyMessage: objects.length === 0 ? '暂无该类维护费支出' : null,
  };
}

function buildTollOverlay(
  session: CitySimSession,
  borderPorts: readonly FreightBorderPortRef[],
): EconomyOverlayData {
  const tollSources = buildTollSourcesViewModel(session.getState(), borderPorts, {
    terrain: session.getTerrainView(),
    config: session.getConfig(),
  });
  return {
    category: 'toll',
    kind: 'toll',
    title: INCOME_LABELS.toll,
    totalHourlyAmount: Math.floor(tollSources.totalDailyToll / 24),
    maxItemAmount: tollSources.maxDailyToll,
    buildings: [],
    objects: [],
    tollSources,
    emptyMessage: tollSources.sources.length === 0 ? '当前暂无过路费收入' : null,
  };
}

function buildEconomyOverlay(
  session: CitySimSession,
  category: EconomyOverlayCategory,
  borderPorts: readonly FreightBorderPortRef[],
): EconomyOverlayData {
  if (category === 'toll') {
    return buildTollOverlay(session, borderPorts);
  }
  const buildingType = INCOME_TO_BUILDING_TYPE[category];
  if (buildingType) {
    return buildIncomeTaxOverlay(
      session,
      category as Exclude<IncomeCategoryKey, 'toll'>,
      buildingType,
    );
  }
  return buildMaintenanceOverlay(session, category as MaintenanceCategory);
}

function buildOverlayCacheKey(
  state: CitySimState,
  category: EconomyOverlayCategory,
  borderPortCount: number,
): string {
  const t = state.taxByClass;
  const b = state.budgetByService;
  return [
    category,
    state.level,
    state.simHourCount,
    state.buildingsVersion,
    state.buildingStatusVersion,
    state.buildingMetaVersion,
    state.facilitiesVersion,
    state.jobAssignmentsVersion,
    state.jobAssignments.length,
    state.localMarketSnapshot.buildingEffectiveStarBps.size,
    state.roads.count,
    state.roads.tilePoolUsed,
    state.railsVersion,
    state.transitLinesVersion,
    state.constructions.size,
    state.tradeDelivered.latestDeliveredGameDate,
    state.tradeDelivered.byPort.length,
    borderPortCount,
    t.residential,
    t.commercial,
    t.industrial,
    t.agricultural,
    b.police,
    b.fire,
    b.hospital,
    b.school,
  ].join('|');
}

function applyTaxTierChange(
  options: EconomyControllerOptions,
  scope: TaxTierScope,
  tier: PolicyTier,
): SetTaxTierResult {
  const { session, syncController, saveManager } = options;
  const state = session.getState();
  const config = session.getConfig();
  const splitUnlocked = hasActiveCityHall(state, config);
  const before: TaxRateByClass = { ...state.taxByClass };
  const requested: TaxRateByClass =
    !splitUnlocked || scope === 'all'
      ? { residential: tier, commercial: tier, industrial: tier, agricultural: tier }
      : { ...before, [scope]: tier };

  const effective = setTaxRateByClass(state, requested, config);
  const affectedClasses = TAX_CLASSES.filter((cls) => before[cls] !== effective[cls]);
  const changed = affectedClasses.length > 0;
  if (changed) {
    if (syncController?.recordTaxByClassChange) {
      syncController.recordTaxByClassChange(effective);
    } else {
      saveManager?.markDirty();
    }
    session.notifyStateMutated();
  }
  return { changed, effectiveTaxByClass: effective, affectedClasses, splitUnlocked };
}

/** 创建城市经济控制器（C1/C1a/C1b、C2/C2a/C2b、调税与每秒资金平滑显示）。 */
export function createEconomyController(options: EconomyControllerOptions): EconomyController {
  const now = options.now ?? (() => Date.now());
  const display = createPerSecondMoneyDisplay(options.session.getState().money, {
    stepMs: options.displayStepMs,
    smoothSteps: options.displaySmoothSteps,
  });
  let overlayCache: {
    readonly state: CitySimState;
    readonly key: string;
    readonly data: EconomyOverlayData;
  } | null = null;

  return {
    getEconomyViewModel: (nowMs) =>
      buildEconomyViewModel(
        options.session,
        display,
        nowMs ?? now(),
        options.getFrozenDisplayMoney,
      ),
    getHudSnapshot: (nowMs) =>
      buildEconomyHudSnapshot(
        options.session,
        display,
        nowMs ?? now(),
        options.getFrozenDisplayMoney,
      ),
    getEconomyOverlayData(category) {
      const state = options.session.getState();
      const borderPorts = category === 'toll' ? (options.getBorderPorts?.() ?? []) : [];
      const key = buildOverlayCacheKey(state, category, borderPorts.length);
      if (overlayCache?.state === state && overlayCache.key === key) {
        return overlayCache.data;
      }
      const data = buildEconomyOverlay(options.session, category, borderPorts);
      overlayCache = { state, key, data };
      return data;
    },
    setTaxTier: (scope, tier) => applyTaxTierChange(options, scope, tier),
    canAffordAction: (cost) => canAffordCityAction(options.session.getState().money, cost),
    snapDisplayMoney: () => {
      const frozen = options.getFrozenDisplayMoney?.() ?? null;
      return display.snap(frozen ?? options.session.getState().money);
    },
    getDisplayMoney: (nowMs) => {
      const frozen = options.getFrozenDisplayMoney?.() ?? null;
      if (frozen !== null) return frozen;
      return nowMs === undefined
        ? display.getDisplayMoney()
        : display.syncTarget(options.session.getState().money, nowMs);
    },
  };
}
