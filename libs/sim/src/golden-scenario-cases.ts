/** 金标准套件里各自用独立城市、只共用地形的场景用例，按执行顺序排列。 */

import { runGoldenBorderScenario } from './golden-border-case';
import { runGoldenEconomyScenario } from './golden-economy-case';
import { runGoldenMergeScenario } from './golden-merge-case';
import { runGoldenOfflineCatchUpScenario } from './golden-offline-catch-up-case';
import { runGoldenRailScenario } from './golden-rail-case';
import { runGoldenSyncLinesScenario } from './golden-sync-lines-case';
import { runGoldenTrafficScenario } from './golden-traffic-case';
import { runGoldenTradeScenario } from './golden-trade-case';
import { runGoldenTransitScenario } from './golden-transit-case';
import type { SimScheduler } from './scheduler';
import type { SimTerrainView } from './terrain-view';

/** 一个场景用例；返回值整体参与哈希。 */
export interface GoldenScenario {
  readonly name: string;
  readonly run: (terrain: SimTerrainView, scheduler: SimScheduler) => Record<string, unknown>;
}

export const GOLDEN_SCENARIOS: readonly GoldenScenario[] = [
  { name: 'case11_rail_crossing_station_demolish', run: runGoldenRailScenario },
  { name: 'case12_transit_lines_reroute_suspend', run: runGoldenTransitScenario },
  { name: 'case13_line_merge_section_demolish', run: runGoldenMergeScenario },
  { name: 'case14_traffic_assignment_mode_choice', run: runGoldenTrafficScenario },
  { name: 'case15_server_line_verification', run: runGoldenSyncLinesScenario },
  { name: 'case16_economy_bankruptcy_xp_unlocks_save_v6', run: runGoldenEconomyScenario },
  { name: 'case17_border_rules_connectivity_deadline', run: runGoldenBorderScenario },
  { name: 'case18_region_settlement_freight_save_v7', run: runGoldenTradeScenario },
  { name: 'case19_offline_catch_up', run: runGoldenOfflineCatchUpScenario },
];
