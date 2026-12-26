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
import { type GameClient, GameClientError } from '../net/game-client';
import { type BuildCategoryId, buildCatalogSnapshot } from './build-catalog';
import type { CitySimSession } from './city-sim-types';

/** 托盘“新”标签从 3 级解锁条目起启用（1–2 级由新手引导承载）。 */
export const NEW_TAG_MIN_UNLOCK_LEVEL = 3;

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
  readonly now?: () => number;
}

export interface LevelController {
  getLevelViewModel(): LevelViewModel;
  requestLevelUp(): Promise<RequestLevelUpOutcome>;
  getItemUnlockState(targetId: string): ItemUnlockState;
  markItemNewTagSeen(targetId: string): boolean;
  hasCategoryUnseenNewTag(category: BuildCategoryId): boolean;
  hasAnyUnseenNewTag(): boolean;
}

function normalizeTargetId(targetId: string): string {
  return targetId.startsWith('reward:') ? targetId.slice('reward:'.length) : targetId;
}

function toClientError(error: unknown): GameClientError {
  if (error instanceof GameClientError) return error;
  const message = error instanceof Error ? error.message : '升级失败，请稍后重试';
  return new GameClientError({ kind: 'network', message, cause: error });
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

function buildUnlockStateFromCatalog(params: {
  readonly rawTargetId: string;
  readonly catalogItem: {
    readonly newTag: string;
    readonly name: string;
    readonly unlockLevel: number;
  };
  readonly unlockDef: LevelUnlockItem | undefined;
  readonly level: number;
  readonly seenNewTags: ReadonlySet<string>;
  readonly climate: string;
  readonly coastal: boolean;
}): ItemUnlockState {
  const { rawTargetId, catalogItem, unlockDef, level, seenNewTags, climate, coastal } = params;
  const availableInCity = unlockDef ? isUnlockAvailableInCity(unlockDef, climate, coastal) : true;
  const unlocked = availableInCity && level >= catalogItem.unlockLevel;
  const seen =
    seenNewTags.has(catalogItem.newTag) || (unlockDef ? seenNewTags.has(unlockDef.id) : false);
  return {
    targetId: rawTargetId,
    canonicalId: catalogItem.newTag,
    name: catalogItem.name,
    requiredLevel: catalogItem.unlockLevel,
    unlocked,
    availableInCity,
    isNew: unlocked && catalogItem.unlockLevel >= NEW_TAG_MIN_UNLOCK_LEVEL && !seen,
  };
}

function buildUnlockStateFromDef(params: {
  readonly rawTargetId: string;
  readonly normalized: string;
  readonly unlockDef: LevelUnlockItem;
  readonly level: number;
  readonly seenNewTags: ReadonlySet<string>;
  readonly climate: string;
  readonly coastal: boolean;
}): ItemUnlockState {
  const { rawTargetId, normalized, unlockDef, level, seenNewTags, climate, coastal } = params;
  const availableInCity = isUnlockAvailableInCity(unlockDef, climate, coastal);
  const unlocked = availableInCity && level >= unlockDef.unlockLevel;
  const seen = seenNewTags.has(unlockDef.id) || seenNewTags.has(normalized);
  return {
    targetId: rawTargetId,
    canonicalId: unlockDef.id,
    name: unlockDef.name,
    requiredLevel: unlockDef.unlockLevel,
    unlocked,
    availableInCity,
    isNew: unlocked && unlockDef.unlockLevel >= NEW_TAG_MIN_UNLOCK_LEVEL && !seen,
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
  const catalog = buildCatalogSnapshot(state, climate, session.getConfig(), options.now?.() ?? 0);
  const catalogItem = catalog.items.find((item) => item.id === normalized);
  const unlockDef = getUnlockRequirement(normalized);

  if (catalogItem) {
    return buildUnlockStateFromCatalog({
      rawTargetId,
      catalogItem,
      unlockDef,
      level: state.level,
      seenNewTags: state.seenNewTags,
      climate,
      coastal,
    });
  }
  if (unlockDef) {
    return buildUnlockStateFromDef({
      rawTargetId,
      normalized,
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

function isCatalogItemUnseenAtLevel(params: {
  readonly item: { readonly id: string; readonly unlockLevel: number; readonly isNew: boolean };
  readonly level: number;
  readonly climate: string;
  readonly coastal: boolean;
  readonly seenNewTags: ReadonlySet<string>;
}): boolean {
  const { item, level, climate, coastal, seenNewTags } = params;
  if (item.unlockLevel !== level || !item.isNew) return false;
  const unlockDef = getUnlockRequirement(item.id);
  if (!unlockDef) return true;
  return isUnlockAvailableInCity(unlockDef, climate, coastal) && !seenNewTags.has(unlockDef.id);
}

function collectNewUnseenTagsAtLevel(
  options: LevelControllerOptions,
  level: number,
  coastal: boolean,
): readonly string[] {
  if (level < NEW_TAG_MIN_UNLOCK_LEVEL) return [];
  const { session } = options;
  const state = session.getState();
  const climate = session.getClimate();
  const catalog = buildCatalogSnapshot(state, climate, session.getConfig(), options.now?.() ?? 0);
  const tags: string[] = [];
  const added = new Set<string>();

  for (const item of catalog.items) {
    if (
      !isCatalogItemUnseenAtLevel({ item, level, climate, coastal, seenNewTags: state.seenNewTags })
    ) {
      continue;
    }
    tags.push(item.newTag);
    added.add(item.newTag);
    const unlockDef = getUnlockRequirement(item.id);
    if (unlockDef) added.add(unlockDef.id);
  }
  for (const unlock of listUnlocksAtLevel(level, { climate, coastal })) {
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
  isUpgrading: boolean,
): RequestLevelUpFailure | null {
  const ctx = options.getContext();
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
  return null;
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

async function runLevelUpRequest(
  options: LevelControllerOptions,
  stateRef: { isUpgrading: boolean },
): Promise<RequestLevelUpOutcome> {
  const preError = checkUpgradePreconditions(options, stateRef.isUpgrading);
  if (preError) return preError;

  const ctx = options.getContext();
  if (ctx.sessionId === null) {
    return { ok: false, reason: 'offline', message: '需联网才能升级' };
  }
  stateRef.isUpgrading = true;
  try {
    const result = await options.client.levelUp({ cityId: ctx.cityId, sessionId: ctx.sessionId });
    const outcome = applyLevelUpResultToSession(options, result, ctx.coastal !== false);
    options.onLevelUpSuccess?.(outcome);
    return outcome;
  } catch (rawError) {
    const error = toClientError(rawError);
    return { ok: false, reason: 'error', message: error.message, error };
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

function isCatalogItemUnseenNew(
  options: LevelControllerOptions,
  item: {
    readonly id: string;
    readonly newTag: string;
    readonly unlockLevel: number;
    readonly unlocked: boolean;
  },
): boolean {
  if (!item.unlocked || item.unlockLevel < NEW_TAG_MIN_UNLOCK_LEVEL) return false;
  const state = options.session.getState();
  if (state.seenNewTags.has(item.newTag)) return false;
  const unlockDef = getUnlockRequirement(item.id);
  if (!unlockDef) return true;
  const coastal = options.getContext().coastal !== false;
  return (
    isUnlockAvailableInCity(unlockDef, options.session.getClimate(), coastal) &&
    !state.seenNewTags.has(unlockDef.id)
  );
}

/** 创建城市等级、联网升级与十级解锁控制器。 */
export function createLevelController(options: LevelControllerOptions): LevelController {
  const stateRef = { isUpgrading: false };
  const readCatalog = () =>
    buildCatalogSnapshot(
      options.session.getState(),
      options.session.getClimate(),
      options.session.getConfig(),
      options.now?.() ?? 0,
    );

  return {
    getLevelViewModel: () => buildLevelViewModel(options, stateRef.isUpgrading),
    requestLevelUp: () => runLevelUpRequest(options, stateRef),
    getItemUnlockState: (targetId) => resolveItemUnlockState(options, targetId),
    markItemNewTagSeen: (targetId) => markNewTagSeenForOptions(options, targetId),
    hasCategoryUnseenNewTag: (category) =>
      readCatalog().itemsByCategory[category].some((item) => isCatalogItemUnseenNew(options, item)),
    hasAnyUnseenNewTag: () =>
      readCatalog().items.some((item) => isCatalogItemUnseenNew(options, item)),
  };
}
