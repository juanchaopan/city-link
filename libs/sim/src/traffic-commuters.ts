/** 每组上班的人从哪到哪，里面多少人坐车、多少人开车。 */

import type { JobAssignmentRow } from './codec-sections';
import type { BalanceConfig } from './config/types';
import { floorDiv } from './fixed-math';
import { i32At, lookupBuildingDenseSlot } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { getTrafficCosts } from './traffic-costs';
import type { TrafficCosts } from './traffic-costs';
import { getTrafficNetwork } from './traffic-network';
import { getTrafficPlaces } from './traffic-places';
import type { TrafficDoor, TrafficPlaces } from './traffic-places';
import { findTransitJourney } from './transit-journey';
import type { TransitJourney } from './transit-journey';
import { getTransitNetwork } from './transit-network';
import type { TransitNetwork } from './transit-network';

const BPS = 10_000;

/** 一组上班的人的家和公司：楼的槽位和门口。 */
export interface CommuteDoors {
  readonly homeSlot: number;
  readonly home: TrafficDoor;
  readonly workSlot: number;
  readonly work: TrafficDoor;
}

/** 坐车的条件：哪些线在开，坐一段要多久。 */
export interface TransitService {
  readonly places: TrafficPlaces;
  /** 没有正常运营的线路时为 null。 */
  readonly network: TransitNetwork | null;
  readonly config: BalanceConfig;
}

/** 查一组上班的人的两个门口；住宅或公司已经不在时返回 undefined。 */
export function findCommuteDoors(
  { index, doors }: TrafficPlaces,
  { residentialId, employerId }: JobAssignmentRow,
): CommuteDoors | undefined {
  const homeSlot = lookupBuildingDenseSlot(index, residentialId);
  const workSlot = lookupBuildingDenseSlot(index, employerId);
  const home = doors[homeSlot];
  const work = doors[workSlot];
  return home && work ? { homeSlot, home, workSlot, work } : undefined;
}

/** 按坐车的比例算一组人里坐车的人数；没有车可坐时都开车。 */
export function countRiders(
  count: number,
  transitRatioBps: number,
  journey: TransitJourney | undefined,
): number {
  return journey ? floorDiv(count * transitRatioBps, BPS) : 0;
}

/** 按给定的通行时间构造坐车的条件。 */
export function createTransitService(
  state: CitySimState,
  costs: TrafficCosts,
  config: BalanceConfig,
): TransitService {
  const places = getTrafficPlaces(state, config);
  return { places, network: getTransitNetwork(state, costs, config), config };
}

/** 上一次发布的负荷之下的通行时间。 */
export function getPublishedCosts(state: CitySimState, config: BalanceConfig): TrafficCosts {
  const network = getTrafficNetwork(state, config);
  return getTrafficCosts(state, network, state.traffic.published.loads, config);
}

/** 两个门口之间最快的坐法。 */
export function findCommuteJourney(
  { network, config }: TransitService,
  { home, work }: CommuteDoors,
): TransitJourney | undefined {
  if (!network || home.tile < 0 || work.tile < 0) return undefined;
  return findTransitJourney(network, home.tile, work.tile, config);
}

/** 一组人里开车的人数。 */
export function countDrivers(service: TransitService, row: JobAssignmentRow): number {
  if (row.transitRatioBps === 0) return row.count;
  const doors = findCommuteDoors(service.places, row);
  const journey = doors && findCommuteJourney(service, doors);
  return row.count - countRiders(row.count, row.transitRatioBps, journey);
}

/** 按住宅把就业分配表的行连成链，查一栋住宅的各组人不用再扫全表。 */
export class RowsByHome {
  private readonly rows: readonly JobAssignmentRow[];
  private readonly firstRow: Int32Array;
  private readonly nextRow: Int32Array;

  constructor({ index }: TrafficPlaces, rows: readonly JobAssignmentRow[]) {
    this.rows = rows;
    this.firstRow = new Int32Array(index.count).fill(-1);
    this.nextRow = new Int32Array(rows.length).fill(-1);
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const slot = row ? lookupBuildingDenseSlot(index, row.residentialId) : -1;
      if (!row || row.count <= 0 || slot < 0) continue;
      this.nextRow[i] = i32At(this.firstRow, slot);
      this.firstRow[slot] = i;
    }
  }

  /** 依次访问一栋住宅的各组人，附带它们在分配表里的行号。 */
  forEach(slot: number, visit: (row: JobAssignmentRow, rowIndex: number) => void): void {
    for (let i = i32At(this.firstRow, slot); i >= 0; i = i32At(this.nextRow, i)) {
      const row = this.rows[i];
      if (row) visit(row, i);
    }
  }
}
