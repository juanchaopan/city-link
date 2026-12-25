/** 累计一帧里各个整点的税收和维护费。 */

import type { TaxByClass } from '@city-link/protocol';
import type { CityMaintenanceBreakdown, HourlyLocalMarketTaxSummary } from '@city-link/sim';
import type { HourlyMaintenanceDelta, HourlyTaxDelta } from './city-sim-types';

const NO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 一帧里的整点收支；没有收支的一项为 null。 */
export interface HourlyMoneyLedger {
  tax: HourlyTaxDelta | null;
  maintenance: HourlyMaintenanceDelta | null;
}

/** 创建一份空的收支。 */
export function createHourlyMoneyLedger(): HourlyMoneyLedger {
  return { tax: null, maintenance: null };
}

/** 计入一个整点的税收。 */
export function addHourlyTax(
  ledger: HourlyMoneyLedger,
  { totalHourlyTax, hourlyTaxByClass: tax }: HourlyLocalMarketTaxSummary,
): void {
  if (totalHourlyTax <= 0) return;
  const { moneyDelta, taxByClass } = ledger.tax ?? { moneyDelta: 0, taxByClass: NO_TAX };
  ledger.tax = {
    moneyDelta: moneyDelta + totalHourlyTax,
    taxByClass: {
      residential: taxByClass.residential + tax.residential,
      commercial: taxByClass.commercial + tax.commercial,
      industrial: taxByClass.industrial + tax.industrial,
      agricultural: taxByClass.agricultural + tax.agricultural,
    },
  };
}

/** 计入一个整点的维护费。 */
export function addHourlyMaintenance(
  ledger: HourlyMoneyLedger,
  breakdown: CityMaintenanceBreakdown,
): void {
  const { totalHourlyMaintenance } = breakdown;
  if (totalHourlyMaintenance <= 0) return;
  const { moneyDelta, expenseReported } = ledger.maintenance ?? {
    moneyDelta: 0,
    expenseReported: 0,
  };
  ledger.maintenance = {
    moneyDelta: moneyDelta - totalHourlyMaintenance,
    expenseReported: expenseReported + totalHourlyMaintenance,
    breakdown,
  };
}
