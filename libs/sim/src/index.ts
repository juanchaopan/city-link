import { DEFAULT_BALANCE_CONFIG } from './config/index';

export * from './config/index';

/** 客户端同步操作日志的周期（毫秒）。 */
export const SYNC_INTERVAL_MS = DEFAULT_BALANCE_CONFIG.time.syncIntervalSec * 1_000;

/** 同一座城市两次地区结算的间隔（毫秒）。 */
export const SETTLEMENT_INTERVAL_MS = DEFAULT_BALANCE_CONFIG.time.settlementIntervalSec * 1_000;
