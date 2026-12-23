/**
 * 金标准套件的服务端核线路用例：铺轨、放站、开公交和地铁、改线、取消、拆线，每步都同步一次，
 * 再混进少报造价、谎报完工、重复编号和瞒报暂停，核对结果逐项参与哈希。
 */

import type { SyncChanges } from '@city-link/protocol';
import { addRoadSegment, createCitySimState } from './sim-state';
import { cancel, demolish, drawRail, placeFreightStation } from './sync-ops-test-kit';
import { collectChanges, connectServer, elapse, syncCity, verifyChanges } from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import type { VerifySyncBatchResult } from './sync-verify';
import type { SimTerrainView } from './terrain-view';
import { planBus, planMetro, startLine, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const METRO_ROUTE: readonly Point[] = [
  [100, 140],
  [130, 140],
];
const LONGER_ROUTE: readonly Point[] = [...METRO_ROUTE, [160, 170]];

function summarize({ audit, minExpense, nextMoney, nextVerifiedState }: VerifySyncBatchResult) {
  const { rails, objects, transitLines, constructions, totals } = nextVerifiedState;
  return {
    ...{ reasons: audit.reasons, minExpense, nextMoney },
    ...{ rails, objects, transitLines, constructions, totals },
  };
}

/** 对正常的改动动手脚，看服务端怎么纠偏。 */
function runTamperedChanges(city: TransitTestCity, server: ServerCity) {
  const changes = collectChanges(city, server);
  const lines = changes.transitLinesUpsert ?? [];
  const verifiedLines = server.verified.transitLines ?? [];
  const tampered: Partial<SyncChanges>[] = [
    changes,
    { ...changes, constructionsUpsert: [] },
    { ...changes, transitLinesUpsert: lines.map((l) => ({ ...l, status: 'active' as const })) },
    { transitLinesUpsert: verifiedLines.map((line) => ({ ...line, id: line.id + 5_000 })) },
    { transitLinesUpsert: verifiedLines.map((line) => ({ ...line, suspended: true })) },
  ];
  return tampered.map((item) => summarize(verifyChanges(city, server, item)));
}

/** 在独立的城市里跑一遍线路的同步和核对，返回参与哈希的结果。 */
export function runGoldenSyncLinesScenario(terrain: SimTerrainView): Record<string, unknown> {
  const state = createCitySimState({ level: 8, money: 200_000_000 });
  addRoadSegment(state, {
    ...{ grade: 'two_lane', elevated: false, status: 'active' },
    tiles: traceTiles([110, 110], [150, 110]),
  });
  const city: TransitTestCity = { state, terrain, now: 1_000_000 };
  const server = connectServer(city);
  const honest: ReturnType<typeof summarize>[] = [];
  const sync = (cancelledIds: readonly number[] = []): void => {
    honest.push(summarize(syncCity(city, server, cancelledIds)));
  };
  const wait = (times: number): void => {
    for (let i = 0; i < times; i++) {
      elapse(city, 300);
      sync();
    }
  };

  drawRail(city, [110, 120], [150, 120]);
  const busStops: Point[] = [
    [112, 110],
    [148, 110],
  ];
  startLine(city, planBus(city, busStops));
  const { lineId } = startLine(city, planMetro(city, METRO_ROUTE));
  sync();
  wait(3);

  placeFreightStation(city, [120, 120]);
  const edit = startLine(city, planMetro(city, LONGER_ROUTE, [], lineId));
  const tampered = runTamperedChanges(city, server);
  sync();
  wait(1);
  sync(cancel(city, edit.createdConstructionIds[0]));

  demolish(city, { transitLineIds: [lineId] });
  sync();
  wait(1);
  return { honest, tampered, money: state.money, verified: server.verified };
}
