/** 人才池：全城没有对口岗位的人，升星和加密度新增的岗位要先从这里找到人。 */

import type { SyncBuilding } from '@city-link/protocol';
import { clampInt } from './fixed-math';
import { atZero, lookupBuildingDenseSlot } from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import type { CitySimState } from './sim-state';

/** 四个学历或四个星级各一个数。 */
export type StarTuple = [number, number, number, number];

/** 一次抽取的要求：每个星级新增几个岗位，高中的人能不能做三星岗位。 */
export interface TalentRequest {
  readonly addedJobsByStar: Readonly<StarTuple>;
  readonly allowVocational: boolean;
}

const hasSettledResidents = (home: SyncBuilding | undefined): home is SyncBuilding =>
  home !== undefined && home.status !== 'constructing' && home.status !== 'vacating';

/** 全城各学历的人减去已经在对口岗位上的人。 */
export function countSurplusTalent(state: CitySimState, index: BuildingDenseIndex): StarTuple {
  const pool: StarTuple = [0, 0, 0, 0];
  for (const { residentsByEdu } of index.residentials.filter(hasSettledResidents)) {
    for (let edu = 0; edu < 4; edu++) pool[edu] = atZero(pool, edu) + atZero(residentsByEdu, edu);
  }
  for (const { residentialId, employerId, edu, count } of state.jobAssignments) {
    const home = index.all[lookupBuildingDenseSlot(index, residentialId)];
    const employer = index.all[lookupBuildingDenseSlot(index, employerId)];
    if (count <= 0 || !hasSettledResidents(home) || !employer || edu >= employer.stars) continue;
    const eduIdx = clampInt(edu, 0, 3);
    pool[eduIdx] = Math.max(0, atZero(pool, eduIdx) - count);
  }
  return pool;
}

/** 从人才池里取 `need` 个能做这一档岗位的人，返回还差多少。 */
function drawTalent(
  pool: StarTuple,
  starIdx: number,
  need: number,
  allowVocational: boolean,
): number {
  const eduOrder = [0, 1, 2, 3].filter((edu) => edu >= starIdx);
  if (allowVocational) eduOrder.push(1, 0);
  let missing = need;
  for (const edu of eduOrder) {
    const take = Math.min(missing, atZero(pool, edu));
    pool[edu] = atZero(pool, edu) - take;
    missing -= take;
  }
  return missing;
}

/** 从高星到低星给新增的岗位找人，返回取走以后的人才池；不够时返回 null。 */
export function takeTalent(
  pool: Readonly<StarTuple>,
  { addedJobsByStar, allowVocational }: TalentRequest,
): StarTuple | null {
  const left: StarTuple = [...pool];
  for (let star = 3; star >= 0; star--) {
    const need = atZero(addedJobsByStar, star);
    if (need > 0 && drawTalent(left, star, need, allowVocational && star === 2) > 0) return null;
  }
  return left;
}
