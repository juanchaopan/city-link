/** 每天一次：按前一天的分配结果，算每组上班的人坐不坐车、通勤要多久。 */

import type { JobAssignmentRow } from './codec-sections';
import type { TransitChoiceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { addToGroup } from './grouping';
import { atZero, u32At } from './sim-helpers';
import { countRiders, findCommuteDoors, findCommuteJourney } from './traffic-commuters';
import type { CommuteDoors, TransitService } from './traffic-commuters';
import { TRAFFIC_ZONE_COUNT, UNREACHABLE_ZONE_TIME } from './traffic-state';
import type { DirectCommute, TrafficDayProgress } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import type { TransitJourney } from './transit-journey';

const BPS = 10_000;
const CENTI = 100;
const MAX_COMMUTE_MINUTES = 0xffff;

/** 开车的时间和路程。 */
interface Drive {
  readonly time: number;
  readonly tiles: number;
}

/** 一组人这一天的结果。 */
export interface CommuteChoice {
  readonly transitRatioBps: number;
  readonly commuteMinutes: number;
  /** 其中开车的人数。 */
  readonly drivers: number;
}

/** 前一天分配里各条通勤路线开车的时间和路程。 */
export class DriveTimes {
  private readonly day: TrafficDayProgress;
  private readonly directByHome: ReadonlyMap<number, readonly DirectCommute[]>;
  private readonly doorRowByObject: ReadonlyMap<number, number>;

  constructor(
    day: TrafficDayProgress,
    directByHome: ReadonlyMap<number, readonly DirectCommute[]>,
    doorRowByObject: ReadonlyMap<number, number>,
  ) {
    this.day = day;
    this.directByHome = directByHome;
    this.doorRowByObject = doorRowByObject;
  }

  /** 查不到时返回 undefined：前一天没有路，或者前一天做完以后才找到这份工作。 */
  find({ residentialId, employerId }: JobAssignmentRow, doors: CommuteDoors): Drive | undefined {
    const direct = this.directByHome
      .get(residentialId)
      ?.find((commute) => commute.employerId === employerId);
    if (direct) return direct;
    const homeRow = this.doorRowByObject.get(residentialId);
    const workRow = this.doorRowByObject.get(employerId);
    if (homeRow === undefined || workRow === undefined) return undefined;
    const pair = doors.home.zone * TRAFFIC_ZONE_COUNT + doors.work.zone;
    return this.sumLegs(homeRow, workRow, pair);
  }

  /** 门口到代表节点、代表节点之间、代表节点到门口三段相加。 */
  private sumLegs(homeRow: number, workRow: number, pair: number): Drive | undefined {
    const { doors, zoneTimes, zoneTiles } = this.day;
    const { accessTime, accessTiles } = doors;
    const time = u32At(accessTime, homeRow) + u32At(zoneTimes, pair) + u32At(accessTime, workRow);
    if (time >= UNREACHABLE_ZONE_TIME) return undefined;
    const tiles =
      u32At(accessTiles, homeRow) + u32At(zoneTiles, pair) + u32At(accessTiles, workRow);
    return { time, tiles };
  }
}

/** 逐步把前一天的开车时间按住宅和对象编好索引。 */
export function* prepareDriveTimes(day: TrafficDayProgress): TrafficSteps<DriveTimes> {
  const { directCommutes, doors } = day;
  const directByHome = new Map<number, DirectCommute[]>();
  yield* forEachInSteps(directCommutes.length, (i) => {
    const commute = directCommutes[i];
    if (commute) addToGroup(directByHome, commute.residentialId, commute);
  });
  const doorRowByObject = new Map<number, number>();
  yield* forEachInSteps(doors.objectId.length, (row) => {
    doorRowByObject.set(u32At(doors.objectId, row), row);
  });
  return new DriveTimes(day, directByHome, doorRowByObject);
}

/** 花费折成时间：收入越低，同样的花费折得越多。 */
function costAsTime(cost: number, homeStars: number, rules: TransitChoiceConfig): number {
  return mulDivFloor(cost, atZero(rules.costToTimeByIncomeStarBps, homeStars - 1), BPS);
}

function isTransitCheaper(
  journey: TransitJourney,
  drive: Drive,
  { homeSlot, workSlot }: CommuteDoors,
  service: TransitService,
): boolean {
  const { transit: rules } = service.config.traffic;
  const { fuelPerTile, parkingFeeByDensity } = rules.virtualCost;
  const { all } = service.places.index;
  const homeStars = all[homeSlot]?.stars ?? 1;
  const parkingFee = parkingFeeByDensity[all[workSlot]?.density ?? 'low'];
  const drivingCost = fuelPerTile * drive.tiles + parkingFee;
  return (
    journey.time + costAsTime(journey.fare, homeStars, rules) <
    drive.time + costAsTime(drivingCost, homeStars, rules)
  );
}

/** 坐车比例的目标；有车可坐、却还不知道开车要多久时返回 undefined，比例先不动。 */
function chooseTargetRatio(
  doors: CommuteDoors,
  journey: TransitJourney | undefined,
  drive: Drive | undefined,
  service: TransitService,
): number | undefined {
  if (!journey) return 0;
  if (doors.home.component !== doors.work.component) return BPS;
  if (!drive) return undefined;
  return isTransitCheaper(journey, drive, doors, service) ? BPS : 0;
}

/** 按人数加权的通勤分钟数；有人开车却不知道要多久时返回 undefined。 */
function averageMinutes(
  { drivers, riders }: { readonly drivers: number; readonly riders: number },
  drive: Drive | undefined,
  journey: TransitJourney | undefined,
): number | undefined {
  const count = drivers + riders;
  if (count === 0 || (drivers > 0 && !drive)) return undefined;
  const total = drivers * (drive?.time ?? 0) + riders * (journey?.time ?? 0);
  return clampInt(floorDiv(total, count * CENTI), 1, MAX_COMMUTE_MINUTES);
}

/** 一组人新的坐车比例、通勤时间和开车人数；`driveTimes` 为空时前一天没有分配过。 */
export function chooseCommute(
  row: JobAssignmentRow,
  service: TransitService,
  driveTimes: DriveTimes | null,
): CommuteChoice {
  const { transitRatioBps: ratio, commuteMinutes, count } = row;
  const doors = findCommuteDoors(service.places, row);
  if (!doors) return { transitRatioBps: 0, commuteMinutes, drivers: count };
  const journey = findCommuteJourney(service, doors);
  const drive = driveTimes?.find(row, doors);
  const target = chooseTargetRatio(doors, journey, drive, service) ?? ratio;
  const step = service.config.traffic.transit.dailyModeShareStepBps;
  const nextRatio = clampInt(target, ratio - step, ratio + step);
  const riders = countRiders(count, nextRatio, journey);
  const drivers = count - riders;
  return {
    transitRatioBps: nextRatio,
    commuteMinutes: averageMinutes({ drivers, riders }, drive, journey) ?? commuteMinutes,
    drivers,
  };
}
