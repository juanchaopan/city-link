/** 整点记账：税收入账、扣维护费、写小时账本、涨经验；离线补算不走这里。 */

import type { HourlyLedgerEntry } from './codec-economy';
import type { BalanceConfig } from './config/types';
import {
  appendHourlyLedgerEntry,
  buildHourlyLedgerEntry,
  buildMaintenanceCategoriesFromBreakdown,
} from './economy';
import type { HourlySimPipelineDeps } from './hourly-deps';
import { capDisplayXp, computeHourlyXpGain, updateXpLevelMilestones } from './level-unlocks';
import type { HourlyXpGain } from './level-unlocks';
import type { HourlyLocalMarketTaxSummary } from './local-market';
import { getCityAverageSatisfaction } from './satisfaction-sim';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import type { CityMaintenanceBreakdown } from './service-coverage';
import type { CitySimState } from './sim-state';

/** 一个小时的税收和维护费记完账以后的结果。 */
export interface SettledHour {
  readonly maintenance: CityMaintenanceBreakdown;
  readonly ledgerEntry: HourlyLedgerEntry | null;
  /** 这个小时能换成经验的收入（分）。 */
  readonly eligibleIncomeCents: number;
}

function creditTax(state: CitySimState, totalHourlyTax: number, deps: HourlySimPipelineDeps): void {
  if (deps.creditHourlyTax === false || totalHourlyTax <= 0) return;
  state.money += totalHourlyTax;
  state.localNetSinceAck += totalHourlyTax;
  state.firstTaxReported = true;
}

function debitMaintenance(
  state: CitySimState,
  totalHourlyMaintenance: number,
  deps: HourlySimPipelineDeps,
): void {
  if (deps.debitHourlyMaintenance !== true || totalHourlyMaintenance <= 0) return;
  state.money -= totalHourlyMaintenance;
  state.localNetSinceAck -= totalHourlyMaintenance;
}

function recordLedger(
  state: CitySimState,
  gameHour: number,
  { hourlyTaxByClass }: HourlyLocalMarketTaxSummary,
  maintenance: CityMaintenanceBreakdown,
  toll: number,
): HourlyLedgerEntry {
  const entry = buildHourlyLedgerEntry({
    gameHour,
    hourlyTaxByClass,
    toll,
    hourlyMaintenance: buildMaintenanceCategoriesFromBreakdown(maintenance).hourly,
    endMoney: state.money,
  });
  appendHourlyLedgerEntry(state.recentHourlyLedger, entry);
  return entry;
}

/** 记一个小时的账：先收税，再扣维护费，最后写账本。 */
export function settleHour(
  state: CitySimState,
  gameHour: number,
  market: HourlyLocalMarketTaxSummary,
  deps: HourlySimPipelineDeps,
  config: BalanceConfig,
): SettledHour {
  creditTax(state, market.totalHourlyTax, deps);
  deps.onHourlyMarketComputed?.(market);

  const maintenance = computeCityMaintenanceBreakdown(state, config);
  debitMaintenance(state, maintenance.totalHourlyMaintenance, deps);
  deps.onHourlyMaintenanceComputed?.(maintenance);

  const toll = Math.max(0, deps.getHourlyToll?.(state) ?? 0);
  const ledgerEntry =
    deps.recordHourlyLedger === false
      ? null
      : recordLedger(state, gameHour, market, maintenance, toll);
  const eligibleTax = deps.creditHourlyTax === false ? 0 : market.totalHourlyTax;
  return { maintenance, ledgerEntry, eligibleIncomeCents: eligibleTax + toll };
}

/** 按这个小时的人口、满意度和收入涨经验。 */
export function applyHourlyXpGain(
  state: CitySimState,
  params: {
    readonly cityLevel: number;
    readonly simNowMs: number;
    readonly eligibleIncomeCents: number;
    readonly config: BalanceConfig;
  },
  deps: HourlySimPipelineDeps,
): HourlyXpGain {
  if (deps.creditHourlyXp === false) return { popXp: 0, moneyXp: 0, totalXp: 0 };
  const { cityLevel, simNowMs, eligibleIncomeCents, config } = params;
  const average = getCityAverageSatisfaction(state, config);
  const gain = computeHourlyXpGain({
    population: average.totalPopulation,
    satisfactionTier: average.tier,
    money: state.money,
    eligibleIncomeCents,
    config,
  });
  state.xpTotal += gain.totalXp;
  state.xp = capDisplayXp(state.xpTotal, cityLevel, config);
  updateXpLevelMilestones(state.xpLevelAt, state.xpTotal, simNowMs, config).forEach((at, i) => {
    state.xpLevelAt[i] = at;
  });
  return gain;
}
