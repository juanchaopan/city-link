/** 服务端核对测试共用的帮手：把测试城市的变化整理成同步请求，交给服务端核对。 */

import type { CitySyncRequest, SyncChanges } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { mulDivCeil } from './fixed-math';
import { exportCitySave } from './save-codec';
import type { CitySaveData } from './save-codec';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import {
  buildBaselineChangesFromSave,
  verifyBaselineRebuild,
  verifySyncBatch,
} from './sync-verify';
import type { CityMetaForVerify, VerifySyncBatchResult } from './sync-verify';
import { advance } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';
import type { VerifiedCityState } from './verified-codec';

const SAVE_HASH = 'a'.repeat(64);

/** 一座测试城市在服务端的那一份。 */
export interface ServerCity {
  verified: VerifiedCityState;
  money: number;
  lastSyncAt: number;
  /** 上次同步时客户端的存档，用来算这次要报的变化。 */
  reported: CitySaveData;
}

function makeCityMeta(level: number, money: number, lastSyncAt: number): CityMetaForVerify {
  const noTax = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
  return {
    level,
    xp: 0,
    money,
    creditsApplied: 1,
    lastSyncAt,
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
    verifiedTaxByClass: noTax,
    verifiedHoursMilli: 0,
    isBot: false,
  };
}

/** 补全没写到的改动。 */
export function makeChanges(changes: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...changes,
  };
}

function makeRequest(changes: SyncChanges, moneyDelta: number, sentAt: number): CitySyncRequest {
  return {
    protocolVersion: 8,
    action: 'city.sync',
    cityId: 'p1_1',
    batchId: 'batch-1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess-1',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: sentAt,
    moneyDelta,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: Math.max(0, -moneyDelta),
    xpDelta: 0,
    creditsApplied: 1,
    changes,
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
  };
}

/** 核对一批改动时可以另外指定的条件。 */
export interface VerifyOptions {
  /** 这一批客户端资金的变化，支出为负。 */
  readonly moneyDelta?: number;
  readonly adSpeedups?: Readonly<Record<number, number>>;
}

/** 服务端核对一批改动，不改动 `server`。 */
export function verifyChanges(
  city: TransitTestCity,
  server: Pick<ServerCity, 'verified' | 'money' | 'lastSyncAt'>,
  changes: Partial<SyncChanges>,
  { moneyDelta = 0, adSpeedups }: VerifyOptions = {},
): VerifySyncBatchResult {
  return verifySyncBatch({
    verifiedState: server.verified,
    cityMeta: makeCityMeta(city.state.level, server.money, server.lastSyncAt),
    request: makeRequest(makeChanges(changes), moneyDelta, city.now),
    serverNow: city.now,
    newlyAppliedCredits: [],
    terrain: city.terrain,
    ...(adSpeedups ? { adSpeedupsByConstructionId: adSpeedups } : {}),
  });
}

/** 用城市当前的完整存档重建服务端数据。 */
export function rebuildVerified(city: TransitTestCity): VerifiedCityState {
  const save = exportCitySave(city.state);
  const result = verifyBaselineRebuild({
    rebuild: {
      saveHash: SAVE_HASH,
      fullChanges: buildBaselineChangesFromSave(save),
      creditsApplied: 1,
    },
    expectedSaveHash: SAVE_HASH,
    saveMoney: city.state.money,
    cityMeta: makeCityMeta(city.state.level, city.state.money, city.now),
    unappliedCredits: [],
    nextSyncSeq: 1,
    serverNow: city.now,
    terrain: city.terrain,
  });
  if (!result.ok) throw new Error(result.reason);
  if (result.audit.clipped) throw new Error(result.audit.reasons.join(','));
  return result.verifiedState;
}

/** 从城市现在的样子开始同步。 */
export function connectServer(city: TransitTestCity): ServerCity {
  return {
    verified: rebuildVerified(city),
    money: city.state.money,
    lastSyncAt: city.now,
    reported: exportCitySave(city.state),
  };
}

/** 往后推进若干秒，按时长付维护费；前后维护费不同时按高的付。 */
export function elapse(city: TransitTestCity, seconds: number): void {
  const hourly = () => computeCityMaintenanceBreakdown(city.state).totalHourlyMaintenance;
  const before = hourly();
  advance(city, seconds);
  city.state.money -= mulDivCeil(
    Math.max(before, hourly()),
    seconds,
    BALANCE_CONFIG_V1.time.calendar.secPerGameHour,
  );
}

interface Diff<T> {
  readonly upsert: T[];
  readonly remove: number[];
}

function diffById<T extends { readonly id: number }>(
  before: readonly T[] = [],
  after: readonly T[] = [],
): Diff<T> {
  const previous = new Map(before.map((item) => [item.id, JSON.stringify(item)]));
  const keptIds = new Set(after.map(({ id }) => id));
  return {
    upsert: after.filter((item) => previous.get(item.id) !== JSON.stringify(item)),
    remove: before.map(({ id }) => id).filter((id) => !keptIds.has(id)),
  };
}

/** 上次同步以来的全部变化。 */
export function collectChanges(
  city: TransitTestCity,
  { reported }: Pick<ServerCity, 'reported'>,
  cancelledIds: readonly number[] = [],
): SyncChanges {
  const save = exportCitySave(city.state);
  const roads = diffById(reported.roads, save.roads);
  const rails = diffById(reported.rails, save.rails);
  const objects = diffById(reported.objects, save.objects);
  const lines = diffById(reported.transitLines, save.transitLines);
  const forestDelta = save.localState.clearedForestTiles - reported.localState.clearedForestTiles;
  return makeChanges({
    roadsUpsert: roads.upsert,
    roadsRemove: roads.remove,
    railsUpsert: rails.upsert,
    railsRemove: rails.remove,
    objectsUpsert: objects.upsert,
    objectsRemove: objects.remove,
    transitLinesUpsert: lines.upsert,
    transitLinesRemove: lines.remove,
    constructionsUpsert: diffById(reported.constructions, save.constructions).upsert,
    constructionsCancel: {
      cancelledIds: [...cancelledIds],
      clientCancelledBorderConstructionIds: [],
    },
    clearedForestTiles: Math.max(0, forestDelta),
  });
}

/** 按上次同步以来的变化同步一次，服务端收下结果。 */
export function syncCity(
  city: TransitTestCity,
  server: ServerCity,
  cancelledIds: readonly number[] = [],
): VerifySyncBatchResult {
  const result = verifyChanges(city, server, collectChanges(city, server, cancelledIds), {
    moneyDelta: city.state.money - server.money,
  });
  server.verified = result.nextVerifiedState;
  server.money = result.nextMoney;
  server.lastSyncAt = city.now;
  server.reported = exportCitySave(city.state);
  return result;
}
