import { BALANCE_CONFIG_V1, CONFIG_VERSION } from './balance-v1';
import type { BalanceConfig } from './types';
import { deepFreeze } from './validate-helpers';

const CONFIG_BY_VERSION: ReadonlyMap<number, BalanceConfig> = new Map([
  [CONFIG_VERSION, BALANCE_CONFIG_V1],
]);

/** 服务端当前支持的全部配置版本号列表。 */
export const SUPPORTED_CONFIG_VERSIONS: readonly number[] = deepFreeze([CONFIG_VERSION]);

/** 默认数值配置（当前指向 v1）。 */
export const DEFAULT_BALANCE_CONFIG: BalanceConfig = BALANCE_CONFIG_V1;

/** 按版本号获取对应的数值配置，不支持的版本返回 undefined。 */
export function getBalanceConfig(version: number): BalanceConfig | undefined {
  if (!Number.isInteger(version)) {
    return undefined;
  }
  return CONFIG_BY_VERSION.get(version);
}

/** 判断指定版本号是否在当前支持的配置版本列表中。 */
export function isSupportedConfigVersion(version: number): boolean {
  return getBalanceConfig(version) !== undefined;
}
