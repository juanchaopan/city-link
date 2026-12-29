import type {
  CityDoc,
  CreateCityTxInput,
  LastBatchResult,
  StampCitySyncInput,
} from '../modules/city/repository/city-repository';

const CREATED_AT = 1_700_000_000_000;
const STAMPED_AT = 1_700_000_060_000;
const ZERO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 一批没有离线段、没有过路费的批次结果。 */
export function makeBatchResult(
  syncSeq: number,
  overrides: Partial<LastBatchResult> = {},
): LastBatchResult {
  return {
    syncSeq,
    adjustDelta: 0,
    gameDate: 0,
    offlineClaimDraft: null,
    plannedTollTransfer: null,
    cityEndReason: null,
    immediateOps: [],
    postCommitDone: false,
    intermediateStampedAt: null,
    departure: null,
    ...overrides,
  };
}

/** 接着上一个同步序号盖章的输入。 */
export function makeStampInput(
  cityId: string,
  result: LastBatchResult,
  patch: Partial<StampCitySyncInput['patch']> = {},
): StampCitySyncInput {
  return {
    cityId,
    expectedSyncSeq: result.syncSeq - 1,
    expectedSessionId: 'sess-1',
    patch: {
      sync_seq: result.syncSeq,
      last_sync_at: STAMPED_AT,
      last_batch_id: `b${String(result.syncSeq)}`,
      last_batch_result: result,
      verified_file: `verified/${cityId}/${String(result.syncSeq)}.ctvf.gz`,
      verified_version: 1,
      money: 0,
      xp: 0,
      xp_total: 0,
      credits_applied: 1,
      adjust_pending: 0,
      verified_tax_by_class: { ...ZERO_TAX },
      verified_hours_milli: 0,
      ...patch,
    },
  };
}

function makeNewCity(cityId: string, playerId: string, slotId: string): CityDoc {
  return {
    id: cityId,
    player_id: playerId,
    slot_id: slotId,
    region_id: 'c_1_1',
    country_id: 'c_1',
    seed: 123,
    created_at: CREATED_AT,
    protected_until: 1_700_259_200_000,
    status: 'active',
    ended_at: null,
    end_reason: null,
    end_seen_at: null,
    session_id: 'sess-1',
    session_at: CREATED_AT,
    config_version: 1,
    schema_version: 1,
    sync_seq: 0,
    last_sync_at: CREATED_AT,
    last_batch_id: null,
    last_batch_result: null,
    verified_file: null,
    verified_version: 1,
    save_file: null,
    save_seq: 0,
    saved_at: null,
    save_hash: null,
    save_money: null,
    save_credits_applied: null,
    name: '青川市',
    name_status: 'approved',
    name_changed_at: null,
    tax_by_class: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    budget_by_service: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
    level: 1,
    xp: 0,
    xp_total: 0,
    money: 0,
    credits_applied: 0,
    adjust_pending: 0,
    verified_tax_by_class: { ...ZERO_TAX },
    verified_hours_milli: 0,
    running_port: null,
    bankrupt_since: null,
    bankrupt_deadline: null,
  };
}

/** 建城事务的输入：城市编号是 `${playerId}_1`，会话编号是 `sess-1`。 */
export function makeCreateCityInput(playerId: string, slotId: string): CreateCityTxInput {
  const cityId = `${playerId}_1`;
  return {
    slotId,
    playerId,
    nowMs: CREATED_AT,
    syncPlayerNickname: { nickname: '青川市', nameStatus: 'approved' },
    city: makeNewCity(cityId, playerId, slotId),
    citySummary: {
      id: cityId,
      city_id: cityId,
      region_id: 'c_1_1',
      sync_seq: 0,
      population: 0,
      tax_per_game_day: 0,
      online_until: 1_700_028_800_000,
      ended: false,
    },
    cityInbox: {
      id: cityId,
      city_id: cityId,
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 0,
      toll_upto: 0,
      toll_credited_at: CREATED_AT,
    },
    creditCounter: { id: cityId, city_id: cityId, next_seq: 2 },
    openingCredit: {
      id: `opening:${cityId}`,
      city_id: cityId,
      seq: 1,
      source: 'opening',
      source_id: cityId,
      amount: 3_500_000,
      game_date: 0,
      created_at: CREATED_AT,
    },
  };
}
