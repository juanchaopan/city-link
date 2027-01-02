import {
  MIN_PROTOCOL_VERSION,
  opsSwitchKeySchema,
  PROTOCOL_VERSION,
  safeParseOpsSwitchValue,
  type AdGrantPurpose,
  type AdMode,
  type MaintenanceStatus,
  type OpsPauseBorderDeadlinesValue,
  type OpsSetSwitchResult,
  type OpsSwitchesSnapshot,
  type OpsSwitchKey,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import {
  ALL_AD_GRANT_PURPOSES,
  AppError,
  DEFAULT_FREE_GRANT_LIMITS,
  LIMITED_AD_GRANT_PURPOSES,
  type LimitedAdPurposeKey,
} from '../../shared';
import type { OpsSwitchRepository } from '../repository/ops-repository';
import { parsePauseBorderDeadlinesSwitch, type PauseBorderDeadlinesState } from './ops-notify';

export const SWITCH_CACHE_TTL_MS = 60_000;
export const PAUSE_BORDER_DEADLINES_KEY = 'pause_border_deadlines';

const NEW_PLAYER_PAUSED_KEY = 'new_player_paused';
const INVITE_ENABLED_KEY = 'invite_enabled';
const TUTORIAL_ENABLED_KEY = 'tutorial_enabled';
const SYNC_INTERVAL_SEC_KEY = 'sync_interval_sec';
const RATE_LIMIT_PER_MIN_KEY = 'rate_limit_per_min';
const MAINTENANCE_KEY = 'maintenance';
const MIN_CLIENT_VERSION_KEY = 'min_client_version';
const SETTLEMENT_ENABLED_KEY = 'settlement_enabled';
const SETTLEMENT_CYCLE_SEC_KEY = 'settlement_cycle_sec';
const AD_ENABLED_KEY = 'ad_enabled';
const AD_MODE_KEY = 'ad_mode';
const AD_FREE_GRANT_ENABLED_KEY = 'ad_free_grant_enabled';
const AD_FREE_GRANT_LIMITS_KEY = 'ad_free_grant_limits';
const AD_DISABLED_PURPOSES_KEY = 'ad_disabled_purposes';

const DEFAULT_SYNC_INTERVAL_SEC = BALANCE_CONFIG_V1.time.syncIntervalSec;
const MIN_SYNC_INTERVAL_SEC = 15;
const MAX_SYNC_INTERVAL_SEC = 3_600;
const DEFAULT_SETTLEMENT_CYCLE_SEC = BALANCE_CONFIG_V1.time.settlementIntervalSec;
const MIN_SETTLEMENT_CYCLE_SEC = 60;
const MAX_SETTLEMENT_CYCLE_SEC = 86_400;
const DEFAULT_RATE_LIMIT_PER_MIN = 60;
const MIN_RATE_LIMIT_PER_MIN = 10;
const MAX_RATE_LIMIT_PER_MIN = 6_000;

export interface SwitchCacheEntry {
  value: unknown;
  expiresAt: number;
}

export async function readCachedSwitch(
  repo: OpsSwitchRepository | undefined,
  cache: Map<string, SwitchCacheEntry>,
  key: string,
  nowMs: number,
): Promise<unknown> {
  if (!repo) return undefined;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > nowMs) return cached.value;
  const doc = await repo.getSwitch(key);
  const value = doc?.value;
  cache.set(key, { value, expiresAt: nowMs + SWITCH_CACHE_TTL_MS });
  return value;
}

function parseClampedPositiveInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const intVal = Math.trunc(value);
  if (intVal <= 0) return fallback;
  return Math.max(min, Math.min(max, intVal));
}

function parseMaintenanceSwitch(value: unknown): MaintenanceStatus {
  if (typeof value === 'boolean') {
    return { active: value };
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const active = Boolean(record.active);
    const until = typeof record.until === 'string' ? record.until.trim() : '';
    if (until.length > 0) {
      return { active, until };
    }
    return { active };
  }
  return { active: false };
}

function parseMinClientVersionSwitch(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const intVal = Math.trunc(value);
  if (intVal <= 0) return null;
  return Math.max(MIN_PROTOCOL_VERSION, Math.min(PROTOCOL_VERSION, intVal));
}

async function readClampedIntSwitch(
  repo: OpsSwitchRepository | undefined,
  cache: Map<string, SwitchCacheEntry>,
  params: { key: string; fallback: number; min: number; max: number; nowMs: number },
): Promise<number> {
  const raw = await readCachedSwitch(repo, cache, params.key, params.nowMs);
  return parseClampedPositiveInt(raw, params.fallback, params.min, params.max);
}

function parseAdModeSwitch(value: unknown): AdMode {
  return value === 'ssv' || value === 'fallback' ? value : 'fallback';
}

function parseAdFreeGrantLimitsSwitch(value: unknown): Record<LimitedAdPurposeKey, number> {
  const limits: Record<LimitedAdPurposeKey, number> = { ...DEFAULT_FREE_GRANT_LIMITS };
  if (typeof value !== 'object' || value === null) return limits;
  const record = value as Record<string, unknown>;
  for (const purpose of LIMITED_AD_GRANT_PURPOSES) {
    const candidate = record[purpose];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      limits[purpose] = Math.max(0, Math.trunc(candidate));
    }
  }
  return limits;
}

function parseAdDisabledPurposesSwitch(value: unknown): AdGrantPurpose[] {
  if (!Array.isArray(value)) return [];
  const valid = new Set<string>(ALL_AD_GRANT_PURPOSES);
  const seen = new Set<AdGrantPurpose>();
  const result: AdGrantPurpose[] = [];
  for (const item of value) {
    if (typeof item === 'string' && valid.has(item)) {
      const purpose = item as AdGrantPurpose;
      if (!seen.has(purpose)) {
        seen.add(purpose);
        result.push(purpose);
      }
    }
  }
  return result;
}

async function normalizePauseBorderDeadlinesInput(
  switchRepository: OpsSwitchRepository,
  value: boolean | OpsPauseBorderDeadlinesValue,
  nowMs: number,
): Promise<OpsPauseBorderDeadlinesValue> {
  if (typeof value === 'boolean') {
    const current = parsePauseBorderDeadlinesSwitch(
      (await switchRepository.getSwitch(PAUSE_BORDER_DEADLINES_KEY))?.value,
    );
    return value
      ? { active: true, pausedAt: current.pausedAt ?? nowMs }
      : { active: false, pausedAt: current.pausedAt };
  }
  if (value.active && value.pausedAt === null) {
    const current = parsePauseBorderDeadlinesSwitch(
      (await switchRepository.getSwitch(PAUSE_BORDER_DEADLINES_KEY))?.value,
    );
    return { active: true, pausedAt: current.pausedAt ?? nowMs };
  }
  return value;
}

async function normalizeFreeGrantLimitsInput(
  switchRepository: OpsSwitchRepository,
  value: Record<string, number | undefined>,
): Promise<Record<LimitedAdPurposeKey, number>> {
  const current = parseAdFreeGrantLimitsSwitch(
    (await switchRepository.getSwitch(AD_FREE_GRANT_LIMITS_KEY))?.value,
  );
  for (const purpose of LIMITED_AD_GRANT_PURPOSES) {
    const nextVal = value[purpose];
    if (nextVal !== undefined) {
      current[purpose] = nextVal;
    }
  }
  return current;
}

async function normalizeSwitchValueForStorage(
  switchRepository: OpsSwitchRepository,
  key: OpsSwitchKey,
  validated: unknown,
  nowMs: number,
): Promise<unknown> {
  if (key === PAUSE_BORDER_DEADLINES_KEY) {
    return normalizePauseBorderDeadlinesInput(
      switchRepository,
      validated as boolean | OpsPauseBorderDeadlinesValue,
      nowMs,
    );
  }
  if (key === MAINTENANCE_KEY) {
    return parseMaintenanceSwitch(validated);
  }
  if (key === AD_FREE_GRANT_LIMITS_KEY) {
    return normalizeFreeGrantLimitsInput(
      switchRepository,
      validated as Record<string, number | undefined>,
    );
  }
  if (key === AD_DISABLED_PURPOSES_KEY) {
    return Array.from(new Set(validated as AdGrantPurpose[]));
  }
  if (key === MIN_CLIENT_VERSION_KEY) {
    return parseMinClientVersionSwitch(validated);
  }
  return validated;
}

async function executeSetOpsSwitch(params: {
  switchRepository: OpsSwitchRepository | undefined;
  switchCache: Map<string, SwitchCacheEntry>;
  now: () => number;
  key: OpsSwitchKey;
  value: unknown;
}): Promise<OpsSetSwitchResult> {
  const { switchRepository, switchCache, now, key, value } = params;
  if (!switchRepository) {
    throw new AppError('INTERNAL', 'switchRepository 未配置');
  }
  const keyParsed = opsSwitchKeySchema.safeParse(key);
  if (!keyParsed.success) {
    throw new AppError('BAD_REQUEST', '未知的运营开关键名');
  }
  const valueParsed = safeParseOpsSwitchValue(keyParsed.data, value);
  if (!valueParsed.success) {
    throw new AppError('BAD_REQUEST', '运营开关取值不合法');
  }

  const nowMs = now();
  const normalized = await normalizeSwitchValueForStorage(
    switchRepository,
    keyParsed.data,
    valueParsed.data,
    nowMs,
  );
  await switchRepository.setSwitch(keyParsed.data, normalized, nowMs);
  switchCache.delete(keyParsed.data);
  return { key: keyParsed.data, value: normalized, updatedAt: nowMs };
}

function buildAdSwitchReaders(
  switchRepository: OpsSwitchRepository | undefined,
  switchCache: Map<string, SwitchCacheEntry>,
  now: () => number,
) {
  const read = (key: string) => readCachedSwitch(switchRepository, switchCache, key, now());
  return {
    isAdEnabled: async (): Promise<boolean> => {
      const raw = await read(AD_ENABLED_KEY);
      return typeof raw === 'boolean' ? raw : true;
    },
    getAdMode: async (): Promise<AdMode> => parseAdModeSwitch(await read(AD_MODE_KEY)),
    isAdFreeGrantEnabled: async (): Promise<boolean> => {
      const raw = await read(AD_FREE_GRANT_ENABLED_KEY);
      return typeof raw === 'boolean' ? raw : true;
    },
    getAdFreeGrantLimits: async (): Promise<Record<LimitedAdPurposeKey, number>> =>
      parseAdFreeGrantLimitsSwitch(await read(AD_FREE_GRANT_LIMITS_KEY)),
    getAdDisabledPurposes: async (): Promise<AdGrantPurpose[]> =>
      parseAdDisabledPurposesSwitch(await read(AD_DISABLED_PURPOSES_KEY)),
  };
}

function buildCoreSwitchReaders(
  switchRepository: OpsSwitchRepository | undefined,
  switchCache: Map<string, SwitchCacheEntry>,
  now: () => number,
) {
  const read = (key: string, at = now()) =>
    readCachedSwitch(switchRepository, switchCache, key, at);
  const getPauseBorderDeadlinesState = async (): Promise<PauseBorderDeadlinesState> =>
    parsePauseBorderDeadlinesSwitch(await read(PAUSE_BORDER_DEADLINES_KEY));
  const isSettlementEnabledAt = async (nowMs: number): Promise<boolean> => {
    const raw = await read(SETTLEMENT_ENABLED_KEY, nowMs);
    return typeof raw === 'boolean' ? raw : true;
  };
  const getSettlementCycleSecAt = (nowMs: number): Promise<number> =>
    readClampedIntSwitch(switchRepository, switchCache, {
      key: SETTLEMENT_CYCLE_SEC_KEY,
      fallback: DEFAULT_SETTLEMENT_CYCLE_SEC,
      min: MIN_SETTLEMENT_CYCLE_SEC,
      max: MAX_SETTLEMENT_CYCLE_SEC,
      nowMs,
    });
  return {
    isNewPlayerPaused: async () => Boolean(await read(NEW_PLAYER_PAUSED_KEY)),
    isInviteEnabled: async () => {
      const raw = await read(INVITE_ENABLED_KEY);
      return typeof raw === 'boolean' ? raw : true;
    },
    isTutorialEnabled: async () => (await read(TUTORIAL_ENABLED_KEY)) !== false,
    getSyncIntervalSec: () =>
      readClampedIntSwitch(switchRepository, switchCache, {
        key: SYNC_INTERVAL_SEC_KEY,
        fallback: DEFAULT_SYNC_INTERVAL_SEC,
        min: MIN_SYNC_INTERVAL_SEC,
        max: MAX_SYNC_INTERVAL_SEC,
        nowMs: now(),
      }),
    getRateLimitPerMin: () =>
      readClampedIntSwitch(switchRepository, switchCache, {
        key: RATE_LIMIT_PER_MIN_KEY,
        fallback: DEFAULT_RATE_LIMIT_PER_MIN,
        min: MIN_RATE_LIMIT_PER_MIN,
        max: MAX_RATE_LIMIT_PER_MIN,
        nowMs: now(),
      }),
    getMaintenanceStatus: async () => parseMaintenanceSwitch(await read(MAINTENANCE_KEY)),
    getMinClientVersion: async () =>
      parseMinClientVersionSwitch(await read(MIN_CLIENT_VERSION_KEY)),
    getPauseBorderDeadlinesState,
    isBorderDeadlinesPaused: async () => (await getPauseBorderDeadlinesState()).active,
    isSettlementEnabled: () => isSettlementEnabledAt(now()),
    getSettlementCycleSec: () => getSettlementCycleSecAt(now()),
    isSettlementEnabledAt,
    getSettlementCycleSecAt,
  };
}

async function loadSwitchesSnapshot(
  core: ReturnType<typeof buildCoreSwitchReaders>,
  ad: ReturnType<typeof buildAdSwitchReaders>,
): Promise<OpsSwitchesSnapshot> {
  const [
    new_player_paused,
    invite_enabled,
    settlement_enabled,
    settlement_cycle_sec,
    ad_enabled,
    ad_mode,
    ad_free_grant_enabled,
    ad_free_grant_limits,
    ad_disabled_purposes,
    pause_border_deadlines,
    sync_interval_sec,
    tutorial_enabled,
    rate_limit_per_min,
    maintenance,
    min_client_version,
  ] = await Promise.all([
    core.isNewPlayerPaused(),
    core.isInviteEnabled(),
    core.isSettlementEnabled(),
    core.getSettlementCycleSec(),
    ad.isAdEnabled(),
    ad.getAdMode(),
    ad.isAdFreeGrantEnabled(),
    ad.getAdFreeGrantLimits(),
    ad.getAdDisabledPurposes(),
    core.getPauseBorderDeadlinesState(),
    core.getSyncIntervalSec(),
    core.isTutorialEnabled(),
    core.getRateLimitPerMin(),
    core.getMaintenanceStatus(),
    core.getMinClientVersion(),
  ]);
  return {
    new_player_paused,
    invite_enabled,
    settlement_enabled,
    settlement_cycle_sec,
    ad_enabled,
    ad_mode,
    ad_free_grant_enabled,
    ad_free_grant_limits,
    ad_disabled_purposes,
    pause_border_deadlines,
    sync_interval_sec,
    tutorial_enabled,
    rate_limit_per_min,
    maintenance,
    min_client_version,
  };
}

/** 构造带 60 秒实例缓存的全部运营开关读写器。 */
export function buildSwitchReaders(
  switchRepository: OpsSwitchRepository | undefined,
  switchCache: Map<string, SwitchCacheEntry>,
  now: () => number,
) {
  const core = buildCoreSwitchReaders(switchRepository, switchCache, now);
  const ad = buildAdSwitchReaders(switchRepository, switchCache, now);

  return {
    ...core,
    ...ad,
    getSwitchesSnapshot: () => loadSwitchesSnapshot(core, ad),
    setOpsSwitch: (key: OpsSwitchKey, value: unknown) =>
      executeSetOpsSwitch({ switchRepository, switchCache, now, key, value }),
    invalidateSwitchCache: () => {
      switchCache.clear();
    },
  };
}
