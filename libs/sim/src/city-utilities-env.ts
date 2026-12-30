/**
 * 水电燃气、环境场和就近商场的入口，各自的规则在自己的文件里。
 *
 * 严格纯整数运算与确定性遍历，无浮点/随机/Date，复用定长 TypedArray 暂存区保证 256×256 毫秒级性能。
 */

export {
  ensureEnvDynamicFresh,
  ensureEnvTerrainFresh,
  getResidentialEnvIncomeStarCap,
  getResidentialEnvIncomeStarCapForState,
  recomputeEnvironmentField,
  refreshEnvDynamicInSteps,
  refreshEnvTerrainInSteps,
  setCongestionExhaustSources,
} from './city-environment';
export type { CongestionExhaustSource } from './city-environment';
export {
  ensureUtilitiesFresh,
  getUtilityPlantUsage,
  recomputeUtilities,
  refreshUtilitiesInSteps,
} from './city-utilities';
export type { UtilitiesSummary, UtilityPlantUsageInfo } from './city-utilities';
export { ensureNearbyMallFresh, recomputeNearbyMallMask } from './nearby-mall';
export type { NearbyMallSummary } from './nearby-mall';
