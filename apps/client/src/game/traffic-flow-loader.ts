/** 把车流去向的查询摊到许多帧里算，不让画面卡住。 */

import { TrafficFlowQuery, type TrafficFlowLine, type TrafficFlowTarget } from '@city-link/sim';
import type { CitySimSession } from './city-sim-types';

/** 每帧最多算多久（毫秒）。 */
const FRAME_BUDGET_MS = 2;

export class TrafficFlowLoader {
  private readonly query: TrafficFlowQuery;
  private readonly nowMs: () => number;
  private isDone = false;

  constructor(
    session: Pick<CitySimSession, 'getState' | 'getConfig'>,
    target: TrafficFlowTarget,
    nowMs: () => number = () => performance.now(),
  ) {
    this.query = new TrafficFlowQuery(session.getState(), target, session.getConfig());
    this.nowMs = nowMs;
  }

  /** 接着算一帧；刚好算完时返回结果，没算完或者早已算完时返回 null。 */
  step(): readonly TrafficFlowLine[] | null {
    const deadline = this.nowMs() + FRAME_BUDGET_MS;
    return this.runWhile(() => this.nowMs() < deadline);
  }

  /** 一口气算完；画面定格时用。 */
  finish(): readonly TrafficFlowLine[] | null {
    return this.runWhile(() => true);
  }

  private runWhile(hasTime: () => boolean): readonly TrafficFlowLine[] | null {
    if (this.isDone || !this.query.run(hasTime)) return null;
    this.isDone = true;
    return this.query.getLines();
  }
}
