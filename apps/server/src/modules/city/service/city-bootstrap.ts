import type { ActiveCityBootstrap, NameStatus, PendingCredit } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  createEmptyXpLevelAt,
  VERIFIED_DATA_VERSION,
} from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { DAY_MS, deriveCitySeed } from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type { CreditCounterDoc, CreditDoc } from '../../trade';
import type { SlotContext } from '../../world';
import type {
  CityDoc,
  CityInboxDoc,
  CitySummaryDoc,
  CreateCityTxInput,
} from '../repository/city-repository';

const INITIAL_SCHEMA_VERSION = 1;

const INITIAL_TAX_BY_CLASS = {
  residential: 'normal',
  commercial: 'normal',
  industrial: 'normal',
  agricultural: 'normal',
} as const;

const INITIAL_BUDGET_BY_SERVICE = {
  police: 'normal',
  fire: 'normal',
  hospital: 'normal',
  school: 'normal',
} as const;

const ZERO_VERIFIED_TAX = {
  residential: 0,
  commercial: 0,
  industrial: 0,
  agricultural: 0,
} as const;

function applyOptionalSaveBootstrapFields(bootstrap: ActiveCityBootstrap, city: CityDoc): void {
  if (city.save_file) bootstrap.saveFile = city.save_file;
  if (city.save_hash) bootstrap.saveHash = city.save_hash;
  if (city.save_money !== null) bootstrap.saveMoney = city.save_money;
  if (city.visit_file) bootstrap.visitFile = city.visit_file;
}

function computeNeedsBaselineRebuild(city: CityDoc): boolean {
  return (
    city.sync_seq > 0 && city.save_seq < city.sync_seq && Boolean(city.save_file && city.save_hash)
  );
}

export interface BootstrapVersionOptions {
  mailVersion?: number;
  portsVersion?: number;
  summaryPopulation?: number;
}

/** 组装返回给客户端的在用城市启动数据（不含地形二进制，仅传 fileId 与缓存键）。 */
export function buildActiveCityBootstrap(
  city: CityDoc,
  slotCtx: SlotContext,
  pendingCredits: readonly PendingCredit[],
  options: BootstrapVersionOptions = {},
): ActiveCityBootstrap {
  const { mailVersion = 0, portsVersion = 0, summaryPopulation } = options;
  const terrainFileId = slotCtx.slot.terrain_file_id;
  if (!terrainFileId) {
    throw new Error(`位置 ${slotCtx.slot.id} 缺少已生成的地形文件标识`);
  }

  const bootstrap: ActiveCityBootstrap = {
    cityId: city.id,
    slotId: slotCtx.slot.id,
    regionId: slotCtx.region.id,
    regionName: slotCtx.region.name,
    countryId: slotCtx.country.id,
    countryName: slotCtx.country.name,
    climate: slotCtx.region.climate,
    name: city.name,
    nameStatus: city.name_status,
    nameChangedAt: city.name_changed_at,
    level: city.level,
    population: city.population ?? summaryPopulation ?? 0,
    xp: city.xp,
    xpTotal: city.xp_total,
    money: city.money,
    creditsApplied: city.credits_applied,
    pendingCredits: [...pendingCredits],
    protectedUntil: city.protected_until,
    createdAt: city.created_at,
    clockOrigin: slotCtx.country.clock_origin,
    syncSeq: city.sync_seq,
    terrainFileId,
    terrainCacheKey: buildTerrainCacheKey(
      slotCtx.country.seq,
      slotCtx.slot.terrain_version,
      slotCtx.slot.id,
    ),
    terrainVersion: slotCtx.slot.terrain_version,
    slotX: slotCtx.slot.x,
    slotY: slotCtx.slot.y,
    saveSeq: city.save_seq,
    adjustPending: city.adjust_pending,
    needsBaselineRebuild: computeNeedsBaselineRebuild(city),
    taxByClass: { ...city.tax_by_class },
    bankruptSince: city.bankrupt_since,
    bankruptDeadline: city.bankrupt_deadline,
    bankruptOnlineLeftSec: city.bankrupt_online_left ?? null,
    mailVersion,
    portsVersion,
    runningPort: city.running_port ? { ...city.running_port } : null,
  };
  applyOptionalSaveBootstrapFields(bootstrap, city);
  return bootstrap;
}

export interface BuildCityTxParams {
  player: PlayerDoc;
  slotCtx: SlotContext;
  finalName: string;
  nameStatus: NameStatus;
  sessionId: string;
  nowMs: number;
  allowedInviteHolderPlayerId?: string;
}

/** 构造新建城市的默认 CityDoc（含全部同步校验字段的初始值）。 */
export function buildInitialCityDoc(params: BuildCityTxParams, cityId: string): CityDoc {
  const { player, slotCtx, finalName, nameStatus, sessionId, nowMs } = params;
  return {
    id: cityId,
    player_id: player.id,
    slot_id: slotCtx.slot.id,
    region_id: slotCtx.region.id,
    country_id: slotCtx.country.id,
    seed: deriveCitySeed(cityId, slotCtx.country.seed),
    created_at: nowMs,
    protected_until: nowMs + BALANCE_CONFIG_V1.time.newCityProtectionDays * DAY_MS,
    status: 'active',
    ended_at: null,
    end_reason: null,
    end_seen_at: null,
    session_id: sessionId,
    session_at: nowMs,
    config_version: CONFIG_VERSION,
    schema_version: INITIAL_SCHEMA_VERSION,
    sync_seq: 0,
    last_sync_at: nowMs,
    last_batch_id: null,
    last_batch_result: null,
    verified_file: null,
    verified_version: VERIFIED_DATA_VERSION,
    visit_file: null,
    visit_sync_seq: 0,
    population: 0,
    save_file: null,
    save_seq: 0,
    saved_at: null,
    save_hash: null,
    save_money: null,
    save_credits_applied: null,
    name: finalName,
    name_status: nameStatus,
    name_changed_at: null,
    tax_by_class: { ...INITIAL_TAX_BY_CLASS },
    budget_by_service: { ...INITIAL_BUDGET_BY_SERVICE },
    level: 1,
    xp: 0,
    xp_total: 0,
    xp_level_at: createEmptyXpLevelAt(),
    money: 0,
    credits_applied: 0,
    adjust_pending: 0,
    verified_tax_by_class: { ...ZERO_VERIFIED_TAX },
    verified_hours_milli: 0,
    running_port: null,
    bankrupt_since: null,
    bankrupt_deadline: null,
    bankrupt_online_left: null,
  };
}

function buildOpeningCreditDoc(cityId: string, nowMs: number): CreditDoc {
  return {
    id: `opening:${cityId}`,
    city_id: cityId,
    seq: 1,
    source: 'opening',
    source_id: cityId,
    amount: BALANCE_CONFIG_V1.money.startingMoney,
    game_date: 0,
    created_at: nowMs,
  };
}

/** 构建开新城 7 文档原子事务的完整写入集合。 */
export function buildCreateCityTxInput(params: BuildCityTxParams): CreateCityTxInput {
  const { player, slotCtx, finalName, nameStatus, nowMs } = params;
  const cityId = `${player.id}_${String(player.city_count + 1)}`;

  const citySummary: CitySummaryDoc = {
    id: cityId,
    city_id: cityId,
    region_id: slotCtx.region.id,
    slot_id: slotCtx.slot.id,
    sync_seq: 0,
    population: 0,
    tax_per_game_day: 0,
    online_until: nowMs + BALANCE_CONFIG_V1.time.inMarketWindowSec * 1000,
    ended: false,
  };

  const cityInbox: CityInboxDoc = {
    id: cityId,
    city_id: cityId,
    credit_seq: 1,
    ports_version: 0,
    mail_version: 0,
    adjust_flag: false,
    toll_pending: 0,
    toll_upto: 0,
    toll_credited_at: nowMs,
  };

  const creditCounter: CreditCounterDoc = {
    id: cityId,
    city_id: cityId,
    next_seq: 2,
  };

  const shouldSyncNickname = player.city_count === 0 || player.nickname.trim().length === 0;
  return {
    slotId: slotCtx.slot.id,
    playerId: player.id,
    nowMs,
    ...(params.allowedInviteHolderPlayerId !== undefined
      ? { allowedInviteHolderPlayerId: params.allowedInviteHolderPlayerId }
      : {}),
    syncPlayerNickname: shouldSyncNickname ? { nickname: finalName, nameStatus } : null,
    city: buildInitialCityDoc(params, cityId),
    citySummary,
    cityInbox,
    creditCounter,
    openingCredit: buildOpeningCreditDoc(cityId, nowMs),
  };
}
