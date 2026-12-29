import type { SyncBuilding } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { cloneCity, createCatchUpTestCity } from './catch-up-test-kit';
import type { CatchUpTestCity } from './catch-up-test-kit';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { stepEducationAdvance } from './education-advance';
import { stepPopulationMoveInOut } from './population-move';
import { allocateObjectId, upsertBuilding } from './sim-state';

const { educationCapBps } = BALANCE_CONFIG_V1.growth;

/** 学校旁边有一栋住了 400 人的高密度住宅。 */
function createSchoolTown(residentsByEdu: SyncBuilding['residentsByEdu']): CatchUpTestCity {
  const city = createCatchUpTestCity({
    level: 5,
    rows: 8,
    columns: 20,
    zones: ['residential'],
    density: 'high',
  });
  const { state } = city;
  upsertBuilding(state, {
    id: allocateObjectId(state),
    type: 'residential',
    anchorX: 20,
    anchorY: 10,
    width: 4,
    depth: 4,
    doorRoadId: 0,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'high',
    stars: 1,
    residentsByEdu,
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
  return city;
}

const residentsOf = ({ state }: CatchUpTestCity): number[] =>
  [...state.buildings.values()].flatMap(({ residentsByEdu }) => residentsByEdu);

describe('stepEducationAdvance 一次算很多个小时', () => {
  it('0 个小时一个人也不升', () => {
    const city = createSchoolTown([400, 0, 0, 0]);
    expect(stepEducationAdvance(city.state, BALANCE_CONFIG_V1, 0)).toEqual({
      toElementary: 0,
      toMiddle: 0,
      toUniversity: 0,
    });
    expect(residentsOf(city)).toEqual([400, 0, 0, 0]);
  });

  it('1 个小时和平时的整点一步相同', () => {
    const hourly = createSchoolTown([400, 100, 0, 0]);
    const once = cloneCity(hourly);
    const summary = stepEducationAdvance(hourly.state);
    expect(summary.toElementary).toBeGreaterThan(0);
    expect(stepEducationAdvance(once.state, BALANCE_CONFIG_V1, 1)).toEqual(summary);
    expect(residentsOf(once)).toEqual(residentsOf(hourly));
  });

  it('一次算 24 个小时，每段剩下的人是逐小时比例连乘的结果', () => {
    const city = createSchoolTown([400, 0, 0, 0]);
    const rate = BALANCE_CONFIG_V1.growth.educationAdvanceRateBps.elementary / 10_000;
    const advanced = 400 * (1 - (1 - rate) ** 24);
    const { toElementary } = stepEducationAdvance(city.state, BALANCE_CONFIG_V1, 24);
    expect(Math.abs(toElementary - advanced)).toBeLessThanOrEqual(1);
  });

  it('离开再久也停在全城升学上限，后一段用前一段升完的人数，没有大学就没人上大学', () => {
    const city = createSchoolTown([400, 0, 0, 0]);
    stepEducationAdvance(city.state, BALANCE_CONFIG_V1, 10_000);
    const [none = 0, elementary = 0, middle = 0, university = 0] = residentsOf(city);
    const atLeastElementary = Math.floor((400 * educationCapBps.elementary) / 10_000);
    const atLeastMiddle = Math.floor((400 * educationCapBps.middle) / 10_000);
    expect(elementary + middle).toBe(atLeastElementary);
    expect(middle).toBe(Math.min(atLeastMiddle, atLeastElementary));
    expect(none).toBe(400 - atLeastElementary);
    expect(university).toBe(0);
  });
});

describe('stepPopulationMoveInOut 一次算很多个小时', () => {
  it.each([
    { name: '填空房', satisfaction: 500 },
    { name: '搬走', satisfaction: 100 },
  ])('$name的比例连乘，和逐小时算的人数相同', ({ satisfaction }) => {
    const hourly = createSchoolTown([200, 0, 0, 0]);
    for (const id of hourly.state.buildings.keys()) {
      const runtime = hourly.state.buildingRuntime.get(id);
      if (runtime) runtime.satisfaction = satisfaction;
    }
    const once = cloneCity(hourly);
    for (let hour = 0; hour < 5; hour++) stepPopulationMoveInOut(hourly.state, 5);
    stepPopulationMoveInOut(once.state, 5, BALANCE_CONFIG_V1, 5);
    const total = (city: CatchUpTestCity): number => residentsOf(city).reduce((a, b) => a + b, 0);
    expect(total(once)).not.toBe(200);
    expect(total(once)).toBe(total(hourly));
  });
});
