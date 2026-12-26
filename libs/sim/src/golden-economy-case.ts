/**
 * 金标准套件的经济、破产保护、经验解锁、CTSV v6 与服务端核验场景用例。
 *
 * 覆盖四类税与市政厅分税锁、7 类维护费与市政服务中心 -20% 折扣、过路费每日上限、
 * 红线与破产保护全状态转移、全来源经验过滤与人口项负资/很差归零、十级解锁与星级上限、
 * 整点管道账本/经验写入、CTSV v6 编解码往返及服务端 `verifySyncBatch` 核验。
 */

import type { CitySyncRequest, PendingCredit, SyncBuilding } from '@city-link/protocol';
import {
  applyOfflineRedlineFloor,
  canAffordCityAction,
  evaluateBankruptcyTransition,
  getBankruptcyRedline,
} from './bankruptcy';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  addLocalMail,
  computeBuildingHourlyTaxContributions,
  computeDailyTollCap,
  computeMaintenanceByCategory,
  hasActiveCityHall,
  listMaintenanceObjectContributions,
  normalizeTaxRateByClass,
  setTaxRateByClass,
  summarizeHourlyLedger,
} from './economy';
import { runFullHourlyTick } from './hourly-pipeline';
import {
  canCityLevelUp,
  capDisplayXp,
  computeEligibleXpMoney,
  computeHourlyXpGain,
  getStarCapForCity,
  listUnlocksAtLevel,
  updateXpLevelMilestones,
} from './level-unlocks';
import type { XpMoneySource } from './level-unlocks';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { addRoadSegment, createCitySimState, upsertBuilding, upsertFacility } from './sim-state';
import type { CitySimState } from './sim-state';
import { verifySyncBatch } from './sync-verify';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';

const BASE_TIME = 1_700_000_000_000;

function makeRoad(x0: number, y0: number, len: number): number[] {
  return Array.from({ length: len }, (_, i) => tileIndexOf(x0 + i, y0));
}

function makeBuilding(overrides: Partial<SyncBuilding> & Pick<SyncBuilding, 'id'>): SyncBuilding {
  return {
    type: 'residential',
    anchorX: 10,
    anchorY: 10,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'residential',
    variant: 0,
    styleSeed: overrides.id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [40, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
    ...overrides,
  };
}

const ECONOMY_CASE_FACILITIES = [
  { id: 2, kind: 'utility_plant' as const, subtype: 'waterPlant', level: 2, x: 10, w: 3, d: 3 },
  {
    id: 3,
    kind: 'utility_plant' as const,
    subtype: 'solarPowerPlant',
    level: 2,
    x: 14,
    w: 4,
    d: 4,
  },
  { id: 4, kind: 'public_service' as const, subtype: 'policeStation', level: 1, x: 19, w: 2, d: 2 },
  {
    id: 5,
    kind: 'reward_building' as const,
    subtype: 'civic_service_center',
    level: 1,
    x: 22,
    w: 4,
    d: 4,
  },
] as const;

function setupEconomyCity(): CitySimState {
  const s = createCitySimState({ level: 10, money: 10_000_000 });
  addRoadSegment(s, { id: 1, grade: 'four_lane', elevated: false, tiles: makeRoad(10, 20, 30) });
  for (const f of ECONOMY_CASE_FACILITIES) {
    upsertFacility(s, {
      id: f.id,
      kind: f.kind,
      subtype: f.subtype,
      level: f.level,
      anchorX: f.x,
      anchorY: 21,
      width: f.w,
      depth: f.d,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
  }
  rebuildRoadGridAndGraph(s);
  upsertBuilding(s, makeBuilding({ id: 10, anchorX: 10, anchorY: 18 }));
  upsertBuilding(
    s,
    makeBuilding({
      id: 11,
      type: 'industrial',
      anchorX: 14,
      anchorY: 18,
      category: 'mineral',
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [40, 0, 0, 0],
    }),
  );
  s.jobAssignments = [
    { residentialId: 10, employerId: 11, edu: 0, count: 40, transitRatioBps: 0, commuteMinutes: 5 },
  ];
  return s;
}

function runBankruptcyMatrix() {
  const redline1 = getBankruptcyRedline(1);
  const step = (
    money: number,
    nowMs: number,
    elapsedOnlineSec: number,
    isOfflineGap: boolean,
    prev?: {
      bankruptSince: number | null;
      bankruptDeadline: number | null;
      bankruptOnlineLeftSec: number | null;
    },
  ) =>
    evaluateBankruptcyTransition({
      level: 1,
      money,
      nowMs,
      elapsedOnlineSec,
      isOfflineGap,
      bankruptSince: prev?.bankruptSince ?? null,
      bankruptDeadline: prev?.bankruptDeadline ?? null,
      bankruptOnlineLeftSec: prev?.bankruptOnlineLeftSec ?? null,
    });
  const entered = step(redline1 - 1, BASE_TIME, 0, false);
  const deadline = entered.bankruptDeadline ?? BASE_TIME;
  const atRedline = step(redline1, BASE_TIME + 60_000, 60, false, entered);
  const offlineGrace = step(redline1 - 100, deadline + 1_000, 0, true, entered);
  const graceExpired = step(redline1, deadline + 1_441_000, 1_440, false, offlineGrace);
  const recovered = step(redline1 + 1, BASE_TIME + 120_000, 60, false, entered);
  return {
    redlines: [1, 5, 10].map((lvl) => getBankruptcyRedline(lvl)),
    afford: [
      canAffordCityAction(-100, 0),
      canAffordCityAction(-100, 1),
      canAffordCityAction(500, 500),
    ],
    offlineFloors: [
      applyOfflineRedlineFloor(100_000, -900_000, 1),
      applyOfflineRedlineFloor(-600_000, -900_000, 1),
      applyOfflineRedlineFloor(-600_000, -200_000, 1),
    ],
    transitions: [entered, atRedline, offlineGrace, graceExpired, recovered],
  };
}

function runXpAndUnlocksMatrix() {
  const sources: readonly XpMoneySource[] = [
    'tax',
    'offline',
    'offline_double',
    'offline_extend',
    'toll',
    'ad_money',
    'free_grant',
    'opening',
    'refund',
    'level_reward',
    'level_reward_double',
  ];
  const eligible = sources.map((src) => [src, computeEligibleXpMoney(src, 3_000_000, 2)]);
  const gains = [
    computeHourlyXpGain({
      population: 10_000,
      satisfactionTier: 'very_good',
      money: 100,
      eligibleIncomeCents: 1_000_000,
    }),
    computeHourlyXpGain({
      population: 10_000,
      satisfactionTier: 'very_poor',
      money: 100,
      eligibleIncomeCents: 1_000_000,
    }),
    computeHourlyXpGain({
      population: 10_000,
      satisfactionTier: 'very_good',
      money: -1,
      eligibleIncomeCents: 1_000_000,
    }),
  ];
  return {
    eligible,
    gains,
    caps: [capDisplayXp(5_000, 1), capDisplayXp(50_000_000, 9), capDisplayXp(50_000_000, 10)],
    canUp: [canCityLevelUp(1, 109), canCityLevelUp(1, 110), canCityLevelUp(10, 99_999_999)],
    milestones: updateXpLevelMilestones([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 3_000, BASE_TIME),
    lv2Ritual: listUnlocksAtLevel(2, { ritualOnly: true }).map((u) => u.id),
    lv10InlandCold: listUnlocksAtLevel(10, {
      climate: 'cold',
      coastal: false,
      ritualOnly: true,
    }).map((u) => u.id),
    lv10CoastalHot: listUnlocksAtLevel(10, {
      climate: 'hot',
      coastal: true,
      ritualOnly: true,
    }).map((u) => u.id),
    starCaps: [
      getStarCapForCity(5, 'agricultural', false),
      getStarCapForCity(5, 'agricultural', true),
      getStarCapForCity(8, 'industrial', false),
      getStarCapForCity(9, 'industrial', false),
    ],
  };
}

function makeEconomySyncRequest(): CitySyncRequest {
  return {
    protocolVersion: 9,
    action: 'city.sync',
    cityId: 'p1_1',
    batchId: 'b-econ-1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess-1',
    syncSeq: 0,
    configVersion: BALANCE_CONFIG_V1.version,
    clientSentAt: BASE_TIME + 120_000,
    moneyDelta: -500_000,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 500_000,
    xpDelta: 500,
    creditsApplied: 3,
    taxByClass: {
      residential: 'low',
      commercial: 'high',
      industrial: 'high',
      agricultural: 'high',
    },
    changes: {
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
    },
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
  };
}

function runServerVerifyEconomyCase() {
  const verified = createEmptyVerifiedState();
  verified.buildings = [makeBuilding({ id: 1, residentsByEdu: [100, 0, 0, 0] })];
  verified.totals.totalPopulation = 100;
  const credits: PendingCredit[] = [
    {
      id: 'level_reward:p1_2',
      seq: 2,
      source: 'level_reward',
      sourceId: 'p1_2',
      amount: 1_500_000,
      gameDate: 1,
      createdAt: BASE_TIME,
    },
    {
      id: 'ad_money:ad1',
      seq: 3,
      source: 'ad_money',
      sourceId: 'ad1',
      amount: 2_200_000,
      gameDate: 1,
      createdAt: BASE_TIME + 10_000,
    },
  ];
  const res = verifySyncBatch({
    verifiedState: verified,
    cityMeta: {
      level: 1,
      xp: 0,
      money: -5_000_000,
      creditsApplied: 1,
      lastSyncAt: BASE_TIME,
      taxByClass: {
        residential: 'normal',
        commercial: 'normal',
        industrial: 'normal',
        agricultural: 'normal',
      },
      budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 0,
      isBot: false,
    },
    request: makeEconomySyncRequest(),
    serverNow: BASE_TIME + 120_000,
    newlyAppliedCredits: credits,
  });
  return {
    effectiveTaxByClass: res.effectiveTaxByClass,
    maxXpDelta: res.maxXpDelta,
    verifiedXpDelta: res.verifiedXpDelta,
    nextMoney: res.nextMoney,
    reasons: res.audit.reasons,
  };
}

/** 在独立城市里运行经济、破产、经验解锁、CTSV v6 与服务端核验金标准用例。 */
export function runGoldenEconomyScenario(terrain: SimTerrainView): Record<string, unknown> {
  const s = setupEconomyCity();
  const canSplitBefore = hasActiveCityHall(s);
  const attemptedTax = setTaxRateByClass(s, {
    residential: 'low',
    commercial: 'high',
    industrial: 'high',
    agricultural: 'normal',
  });
  const normalizedWithHall = normalizeTaxRateByClass(
    { residential: 'low', commercial: 'high', industrial: 'normal', agricultural: 'low' },
    true,
  );
  const tick1 = runFullHourlyTick(
    s,
    BASE_TIME + 60_000,
    { terrain, debitHourlyMaintenance: true, getHourlyToll: () => 250 },
    1,
  );
  const maintCats = computeMaintenanceByCategory(s);
  const taxContribs = computeBuildingHourlyTaxContributions(s);
  const maintContribs = listMaintenanceObjectContributions(s);
  const tollCap = computeDailyTollCap(
    { residential: 50_000, commercial: 30_000, industrial: 20_000, agricultural: 0 },
    10_000,
  );
  addLocalMail(s, {
    id: 'local_1',
    kind: 'build_complete',
    title: '市政服务中心完工',
    targetX: 22,
    targetY: 21,
    createdAt: BASE_TIME + 60_000,
    readAt: null,
    expiresAt: BASE_TIME + 60_000 + 30 * 86_400_000,
  });
  const encoded = encodeCitySave(exportCitySave(s));
  const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes), BALANCE_CONFIG_V1, s.level);

  return {
    canSplitBefore,
    attemptedTax,
    normalizedWithHall,
    maintCats,
    taxContribs,
    maintContribsCount: maintContribs.length,
    tollCap,
    ledgerSummary: summarizeHourlyLedger(reloaded.recentHourlyLedger),
    xpAfterTick: [tick1.xpGain, reloaded.xp, reloaded.xpTotal, reloaded.xpLevelAt],
    localMails: reloaded.localMails,
    saveHash: encoded.saveHash,
    bankruptcy: runBankruptcyMatrix(),
    xpUnlocks: runXpAndUnlocksMatrix(),
    serverVerify: runServerVerifyEconomyCase(),
  };
}
