import type { ActiveCityBootstrap, NameStatus, PendingCredit } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { DAY_MS, deriveCitySeed } from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type { SlotContext } from '../../world';
import type {
  CityDoc,
  CityInboxDoc,
  CitySummaryDoc,
  CreateCityTxInput,
  CreditCounterDoc,
  CreditDoc,
} from '../repository/city-repository';

const INITIAL_SCHEMA_VERSION = 1;

function toPendingCredit(doc: CreditDoc): PendingCredit {
  return {
    id: doc.id,
    seq: doc.seq,
    source: doc.source,
    sourceId: doc.source_id,
    amount: doc.amount,
    gameDate: doc.game_date,
    createdAt: doc.created_at,
  };
}

/** 组装返回给客户端的在用城市启动数据（不含地形二进制，仅传 fileId 与缓存键）。 */
export function buildActiveCityBootstrap(
  city: CityDoc,
  slotCtx: SlotContext,
  pendingCredits: readonly CreditDoc[],
): ActiveCityBootstrap {
  const terrainFileId = slotCtx.slot.terrain_file_id;
  if (!terrainFileId) {
    throw new Error(`位置 ${slotCtx.slot.id} 缺少已生成的地形文件标识`);
  }

  return {
    cityId: city.id,
    slotId: slotCtx.slot.id,
    regionId: slotCtx.region.id,
    regionName: slotCtx.region.name,
    countryId: slotCtx.country.id,
    countryName: slotCtx.country.name,
    climate: slotCtx.region.climate,
    name: city.name,
    nameStatus: city.name_status,
    level: city.level,
    xp: city.xp,
    money: city.money,
    creditsApplied: city.credits_applied,
    pendingCredits: pendingCredits.map(toPendingCredit),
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
  };
}

export interface BuildCityTxParams {
  player: PlayerDoc;
  slotCtx: SlotContext;
  finalName: string;
  nameStatus: NameStatus;
  sessionId: string;
  nowMs: number;
}

function buildInitialCityDoc(params: BuildCityTxParams, cityId: string): CityDoc {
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
    name: finalName,
    name_status: nameStatus,
    name_changed_at: null,
    level: 1,
    xp: 0,
    xp_total: 0,
    money: 0,
    credits_applied: 0,
    adjust_pending: 0,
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
    syncPlayerNickname: shouldSyncNickname ? { nickname: finalName, nameStatus } : null,
    city: buildInitialCityDoc(params, cityId),
    citySummary,
    cityInbox,
    creditCounter,
    openingCredit: buildOpeningCreditDoc(cityId, nowMs),
  };
}
