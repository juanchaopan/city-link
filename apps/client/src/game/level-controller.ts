/**
 * 城市等级、联网升级、十级解锁与 3 级起“新”标签控制器（无 Pixi 依赖）。
 *
 * 升级必须联网调用 `net.levelUp`，断网时直接拒绝且不修改本地等级；
 * 3 级起解锁的新卡片带“新”角标并写入 `seenNewTags` 随 CTSV v6 持久化。
 */

import {
  canCityLevelUp,
  capDisplayXp,
  getStarCapForCity,
  getUnlockRequirement,
  hasStateRewardBuilding,
  type LevelUnlockItem,
  listUnlocksAtLevel,
  markSeenNewTag,
  updateXpLevelMilestones,
} from '@city-link/sim';
import {
  formatUserFacingError,
  type GameClient,
  type GameClientError,
  toGameClientError,
} from '../net/game-client';
import {
  type BuildCatalogItem,
  type BuildCategoryId,
  buildCatalogSnapshot,
  isCatalogNewTagUnseen,
  isEligibleForCatalogNewTag,
} from './build-catalog';
import type { CitySimSession } from './city-sim-types';

/** 城市四类分区当前最高星级上限。 */
export interface CityStarCaps {
  readonly residential: number;
  readonly commercial: number;
  readonly industrial: number;
  readonly agricultural: number;
}

/** 顶栏徽章与 C5 等级小卡消费的只读等级视图模型。 */
export interface LevelViewModel {
  readonly level: number;
  readonly xp: number;
  readonly xpTotal: number;
  readonly currentLevelThreshold: number;
  readonly nextLevelThreshold: number;
  readonly displayXpCap: number;
  readonly canLevelUp: boolean;
  readonly isMaxLevel: boolean;
  readonly isOnline: boolean;
  readonly isUpgrading: boolean;
  readonly nextUnlocks: readonly LevelUnlockItem[];
  readonly currentLevelUnlocks: readonly LevelUnlockItem[];
  readonly starCaps: CityStarCaps;
}

/** 联网升级成功结果（供 UI 弹出 B3 或 B3b 升级仪式）。 */
export interface RequestLevelUpSuccess {
  readonly ok: true;
  readonly level: number;
  readonly xp: number;
  readonly xpTotal: number;
  readonly rewardGranted: boolean;
  readonly rewardMoney: number;
  readonly rewardMailId: string | null;
  readonly mailVersion: number;
  readonly ritualUnlocks: readonly LevelUnlockItem[];
  readonly newUnseenTags: readonly string[];
}

/** 联网升级失败或被拒绝结果。 */
export interface RequestLevelUpFailure {
  readonly ok: false;
  readonly reason: 'offline' | 'not_eligible' | 'in_flight' | 'error';
  readonly message: string;
  readonly error?: GameClientError;
}

export type RequestLevelUpOutcome = RequestLevelUpSuccess | RequestLevelUpFailure;

/** 单个条目（工具/建筑/功能）的统一解锁与“新”标签查询结果。 */
export interface ItemUnlockState {
  readonly targetId: string;
  readonly canonicalId: string;
  readonly name: string;
  readonly requiredLevel: number;
  readonly unlocked: boolean;
  readonly availableInCity: boolean;
  readonly isNew: boolean;
}

export interface LevelContext {
  readonly cityId: string;
  readonly sessionId: string | null;
  readonly isOnline: boolean;
  readonly coastal?: boolean;
}

export interface LevelControllerOptions {
  readonly session: CitySimSession;
  readonly client: Pick<GameClient, 'levelUp'>;
  readonly getContext: () => LevelContext;
  readonly saveManager?: { markDirty(): void };
  readonly onLevelUpSuccess?: (outcome: RequestLevelUpSuccess) => void;
  readonly onServerError?: (error: GameClientError) => void;
  readonly now?: () => number;
}

export interface LevelController {
  getLevelViewModel(): LevelViewModel;
  requestLevelUp(): Promise<RequestLevelUpOutcome>;
  getItemUnlockState(targetId: string): ItemUnlockState;
  markItemNewTagSeen(targetId: string): boolean;
  hasCategoryUnseenNewTag(category: BuildCategoryId): boolean;
  hasAnyUnseenNewTag(): boolean;
  dispose(): void;
}

function normalizeTargetId(targetId: string): string {
  return targetId.startsWith('reward:') ? targetId.slice('reward:'.length) : targetId;
}

function isUnlockAvailableInCity(
  item: LevelUnlockItem,
  climate: string,
  coastal: boolean,
): boolean {
  if (item.climate !== 'all' && item.climate !== climate) return false;
  if (item.coastalOnly && !coastal) return false;
  return true;
}

function buildItemUnlockState(params: {
  readonly rawTargetId: string;
  readonly canonicalId: string;
  readonly name: string;
  readonly requiredLevel: number;
  readonly extraSeenKey?: string;
  readonly unlockDef: LevelUnlockItem | undefined;
  readonly level: number;
  readonly seenNewTags: ReadonlySet<string>;
  readonly climate: string;
  readonly coastal: boolean;
}): ItemUnlockState {
  const {
    rawTargetId,
    canonicalId,
    name,
    requiredLevel,
    extraSeenKey,
    unlockDef,
    level,
    seenNewTags,
    climate,
    coastal,
  } = params;
  const availableInCity = unlockDef ? isUnlockAvailableInCity(unlockDef, climate, coastal) : true;
  const unlocked = availableInCity && level >= requiredLevel;
  return {
    targetId: rawTargetId,
    canonicalId,
    name,
    requiredLevel,
    unlocked,
    availableInCity,
    isNew: isCatalogNewTagUnseen(canonicalId, requiredLevel, unlocked, seenNewTags, extraSeenKey),
  };
}

function resolveItemUnlockState(
  options: LevelControllerOptions,
  rawTargetId: string,
): ItemUnlockState {
  const { session, getContext } = options;
  const state = session.getState();
  const climate = session.getClimate();
  const coastal = getContext().coastal !== false;
  const normalized = normalizeTargetId(rawTargetId);
  const catalog = buildCatalogSnapshot(
    state,
    climate,
    session.getConfig(),
    options.now?.() ?? 0,
    coastal,
  );
  const catalogItem = catalog.items.find((item) => item.id === normalized);
  const unlockDef = getUnlockRequirement(normalized);

  if (catalogItem) {
    return buildItemUnlockState({
      rawTargetId,
      canonicalId: catalogItem.newTag,
      name: catalogItem.name,
      requiredLevel: catalogItem.unlockLevel,
      extraSeenKey: unlockDef?.id,
      unlockDef,
      level: state.level,
      seenNewTags: state.seenNewTags,
      climate,
      coastal,
    });
  }
  if (unlockDef) {
    return buildItemUnlockState({
      rawTargetId,
      canonicalId: unlockDef.id,
      name: unlockDef.name,
      requiredLevel: unlockDef.unlockLevel,
      extraSeenKey: normalized,
      unlockDef,
      level: state.level,
      seenNewTags: state.seenNewTags,
      climate,
      coastal,
    });
  }
  return {
    targetId: rawTargetId,
    canonicalId: normalized,
    name: normalized,
    requiredLevel: 1,
    unlocked: true,
    availableInCity: true,
    isNew: false,
  };
}

function isCatalogItemUnseen(params: {
  readonly item: Pick<BuildCatalogItem, 'id' | 'newTag' | 'unlockLevel' | 'unlocked'>;
  readonly climate: string;
  readonly coastal: boolean;
  readonly seenNewTags: ReadonlySet<string>;
  readonly exactLevel?: number;
}): boolean {
  const { item, climate, coastal, seenNewTags, exactLevel } = params;
  if (exactLevel !== undefined && item.unlockLevel !== exactLevel) return false;
  const unlockDef = getUnlockRequirement(item.id);
  if (unlockDef && !isUnlockAvailableInCity(unlockDef, climate, coastal)) return false;
  return isCatalogNewTagUnseen(
    item.newTag,
    item.unlockLevel,
    item.unlocked,
    seenNewTags,
    unlockDef?.id,
  );
}

function appendUnseenCatalogTagsForLevel(
  items: readonly BuildCatalogItem[],
  params: {
    readonly climate: string;
    readonly coastal: boolean;
    readonly seenNewTags: ReadonlySet<string>;
    readonly level: number;
  },
  tags: string[],
  added: Set<string>,
): void {
  for (const item of items) {
    if (!isCatalogItemUnseen({ item, ...params, exactLevel: params.level })) continue;
    tags.push(item.newTag);
    added.add(item.newTag);
    const unlockDef = getUnlockRequirement(item.id);
    if (unlockDef) added.add(unlockDef.id);
  }
}

function collectNewUnseenTagsAtLevel(
  options: LevelControllerOptions,
  level: number,
  coastal: boolean,
): readonly string[] {
  if (level < 2) return [];
  const { session } = options;
  const state = session.getState();
  const climate = session.getClimate();
  const catalog = buildCatalogSnapshot(
    state,
    climate,
    session.getConfig(),
    options.now?.() ?? 0,
    coastal,
  );
  const tags: string[] = [];
  const added = new Set<string>();

  appendUnseenCatalogTagsForLevel(
    catalog.items,
    { climate, coastal, seenNewTags: state.seenNewTags, level },
    tags,
    added,
  );
  for (const unlock of listUnlocksAtLevel(level, { climate, coastal })) {
    if (!isEligibleForCatalogNewTag(unlock.id, unlock.unlockLevel)) continue;
    if (added.has(unlock.id) || state.seenNewTags.has(unlock.id)) continue;
    tags.push(unlock.id);
    added.add(unlock.id);
  }
  return tags;
}

function buildLevelViewModel(
  options: LevelControllerOptions,
  isUpgrading: boolean,
): LevelViewModel {
  const { session, getContext } = options;
  const state = session.getState();
  const config = session.getConfig();
  const ctx = getContext();
  const climate = session.getClimate();
  const coastal = ctx.coastal !== false;
  const { level } = state;
  const thresholds = config.experience.levelThresholds;
  const hasTechPark = hasStateRewardBuilding(state, 'agri_tech_park', config);
  const currentLevelThreshold = thresholds[level - 1] ?? 0;
  const maxThreshold = thresholds[thresholds.length - 1] ?? 0;
  const nextLevelThreshold = level < 10 ? (thresholds[level] ?? maxThreshold) : maxThreshold;
  const displayXpCap = level < 9 ? (thresholds[level + 1] ?? maxThreshold) : maxThreshold;

  return {
    level,
    xp: capDisplayXp(state.xpTotal, level, config),
    xpTotal: state.xpTotal,
    currentLevelThreshold,
    nextLevelThreshold,
    displayXpCap,
    canLevelUp: canCityLevelUp(level, state.xpTotal, config),
    isMaxLevel: level >= 10,
    isOnline: ctx.isOnline && ctx.sessionId !== null,
    isUpgrading,
    nextUnlocks: level < 10 ? listUnlocksAtLevel(level + 1, { climate, coastal }) : [],
    currentLevelUnlocks: listUnlocksAtLevel(level, { climate, coastal }),
    starCaps: {
      residential: getStarCapForCity(level, 'residential', hasTechPark, config),
      commercial: getStarCapForCity(level, 'commercial', hasTechPark, config),
      industrial: getStarCapForCity(level, 'industrial', hasTechPark, config),
      agricultural: getStarCapForCity(level, 'agricultural', hasTechPark, config),
    },
  };
}

function checkUpgradePreconditions(
  options: LevelControllerOptions,
  ctx: LevelContext,
  isUpgrading: boolean,
): { readonly ok: true; readonly sessionId: string } | RequestLevelUpFailure {
  if (!ctx.isOnline || ctx.sessionId === null) {
    return { ok: false, reason: 'offline', message: '需联网才能升级' };
  }
  if (isUpgrading) {
    return { ok: false, reason: 'in_flight', message: '正在升级中，请稍候' };
  }
  const state = options.session.getState();
  if (!canCityLevelUp(state.level, state.xpTotal, options.session.getConfig())) {
    return { ok: false, reason: 'not_eligible', message: '当前经验未达到升级条件' };
  }
  return { ok: true, sessionId: ctx.sessionId };
}

function applyLevelUpResultToSession(
  options: LevelControllerOptions,
  result: Awaited<ReturnType<GameClient['levelUp']>>,
  coastal: boolean,
): RequestLevelUpSuccess {
  const state = options.session.getState();
  const milestones = updateXpLevelMilestones(
    state.xpLevelAt,
    result.xpTotal,
    result.serverTime,
    options.session.getConfig(),
  );
  for (let i = 0; i < milestones.length; i += 1) {
    state.xpLevelAt[i] = milestones[i] ?? 0;
  }
  options.session.syncMeta({
    level: result.level,
    xp: result.xp,
    xpTotal: result.xpTotal,
    nowMs: result.serverTime,
  });
  options.saveManager?.markDirty();

  const ritualUnlocks = listUnlocksAtLevel(result.level, {
    climate: options.session.getClimate(),
    coastal,
    ritualOnly: true,
  });
  const newUnseenTags = collectNewUnseenTagsAtLevel(options, result.level, coastal);
  return {
    ok: true,
    level: result.level,
    xp: result.xp,
    xpTotal: result.xpTotal,
    rewardGranted: result.rewardGranted,
    rewardMoney: result.rewardMoney,
    rewardMailId: result.rewardMailId,
    mailVersion: result.mailVersion,
    ritualUnlocks,
    newUnseenTags,
  };
}

function isLevelControllerDisposed(stateRef: { readonly disposed: boolean }): boolean {
  return stateRef.disposed;
}

async function runLevelUpRequest(
  options: LevelControllerOptions,
  stateRef: { isUpgrading: boolean; disposed: boolean },
): Promise<RequestLevelUpOutcome> {
  if (isLevelControllerDisposed(stateRef)) {
    return { ok: false, reason: 'error', message: '升级控制器已销毁' };
  }
  const ctx = options.getContext();
  const check = checkUpgradePreconditions(options, ctx, stateRef.isUpgrading);
  if (!check.ok) return check;

  stateRef.isUpgrading = true;
  try {
    const result = await options.client.levelUp({
      cityId: ctx.cityId,
      sessionId: check.sessionId,
    });
    if (isLevelControllerDisposed(stateRef)) {
      return { ok: false, reason: 'error', message: '升级控制器已销毁' };
    }
    const outcome = applyLevelUpResultToSession(options, result, ctx.coastal !== false);
    options.onLevelUpSuccess?.(outcome);
    return outcome;
  } catch (rawError) {
    const error = toGameClientError(rawError, '升级失败，请稍后重试');
    if (isLevelControllerDisposed(stateRef)) {
      return { ok: false, reason: 'error', message: '升级控制器已销毁' };
    }
    options.onServerError?.(error);
    return {
      ok: false,
      reason: 'error',
      message: formatUserFacingError(error, '升级失败，请稍后重试'),
      error,
    };
  } finally {
    stateRef.isUpgrading = false;
  }
}

function markNewTagSeenForOptions(options: LevelControllerOptions, targetId: string): boolean {
  const info = resolveItemUnlockState(options, targetId);
  const state = options.session.getState();
  let changed = markSeenNewTag(state, info.canonicalId);
  const unlockDef = getUnlockRequirement(normalizeTargetId(targetId));
  if (unlockDef && unlockDef.id !== info.canonicalId) {
    changed = markSeenNewTag(state, unlockDef.id) || changed;
  }
  if (changed) {
    options.saveManager?.markDirty();
    options.session.notifyStateMutated();
  }
  return changed;
}

/** 创建城市等级、联网升级与十级解锁控制器。 */
export function createLevelController(options: LevelControllerOptions): LevelController {
  const stateRef = { isUpgrading: false, disposed: false };
  const readCatalog = () =>
    buildCatalogSnapshot(
      options.session.getState(),
      options.session.getClimate(),
      options.session.getConfig(),
      options.now?.() ?? 0,
      options.getContext().coastal !== false,
    );
  const hasUnseenInItems = (items: readonly BuildCatalogItem[]): boolean => {
    const state = options.session.getState();
    const climate = options.session.getClimate();
    const coastal = options.getContext().coastal !== false;
    return items.some((item) =>
      isCatalogItemUnseen({ item, climate, coastal, seenNewTags: state.seenNewTags }),
    );
  };

  return {
    getLevelViewModel: () => buildLevelViewModel(options, stateRef.isUpgrading),
    requestLevelUp: () => runLevelUpRequest(options, stateRef),
    getItemUnlockState: (targetId) => resolveItemUnlockState(options, targetId),
    markItemNewTagSeen: (targetId) => markNewTagSeenForOptions(options, targetId),
    hasCategoryUnseenNewTag: (category) =>
      hasUnseenInItems(readCatalog().itemsByCategory[category]),
    hasAnyUnseenNewTag: () => hasUnseenInItems(readCatalog().items),
    dispose() {
      stateRef.disposed = true;
      stateRef.isUpgrading = false;
    },
  };
}
