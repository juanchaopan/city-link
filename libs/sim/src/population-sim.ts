/** 人口模拟的入口：搬进搬出、升学、找工作、换岗和人口汇总，各自的规则在自己的文件里。 */

export { stepEducationAdvance } from './education-advance';
export type { EducationAdvanceSummary } from './education-advance';
export {
  beginJobMatchingSession,
  isJobMatchingSessionValid,
  stepJobMatching,
  stepJobMatchingAssignSlice,
  stepJobMatchingTierPath,
} from './job-matching';
export type { JobMatchingSession, JobMatchingSummary } from './job-matching';
export { beginDailyJobSwitch, runJobSwitchSlice, stepDailyJobSwitch } from './job-switch';
export type { DailyJobSwitchSummary, JobSwitchSession } from './job-switch';
export { stepPopulationMoveInOut } from './population-move';
export type { MoveInOutSummary } from './population-move';
export { computeCityPopulationSummary } from './population-summary';
export type { CityPopulationSummary, StarLaborBreakdown } from './population-summary';
