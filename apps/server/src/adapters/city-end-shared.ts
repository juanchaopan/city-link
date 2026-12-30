import type { CityDoc, CitySummaryDoc } from '../modules/city/repository/city-repository';

/**
 * 冻结城市结束时的人口：优先保留 `city.population`，旧文档未写或尚未同步该字段时回退到 `city_summary.population`。
 */
export function resolveFrozenCityPopulation(
  city: Pick<CityDoc, 'population' | 'sync_seq'>,
  summary: Pick<CitySummaryDoc, 'population' | 'sync_seq'> | null | undefined,
): number {
  if (city.population === undefined) {
    return summary?.population ?? 0;
  }
  if (
    summary &&
    summary.sync_seq >= city.sync_seq &&
    city.population === 0 &&
    summary.population > 0
  ) {
    return summary.population;
  }
  return city.population;
}
