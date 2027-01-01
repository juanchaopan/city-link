/**
 * REQ-028 首笔税时长自定义事件上报协调器（无 Pixi 依赖）。
 *
 * 规则（对齐 `onboarding.md` 2.3 与 ADR-0028）：
 * - 仅当 `playerCityCount === 1`、`!state.firstTaxReported` 且本次正税收 `> 0` 时上报；
 * - 事件名固定 `'first_tax_received'`，仅携带 `{ duration_sec, env_version }` 两个匿名字段，
 *   严禁携带 openid、playerId、城市名或昵称；
 * - `duration_sec = Math.max(0, Math.floor((firstTaxServerTimeMs - cityCreatedAtMs) / 1000))`；
 * - 调用后立即置 `state.firstTaxReported = true` 并标脏存档；平台抛错时静默降级不死循环。
 */

import type { CitySimState } from '@city-link/sim';

/** 小游戏或网页运行版本类型（与平台层 `AppEnvVersion` 结构兼容，保持 game 不依赖 platform）。 */
export type FirstTaxEnvVersion = 'develop' | 'trial' | 'release' | 'web';

/** 自定义事件匿名载荷（与平台层 `AnalyticsEventData` 结构兼容）。 */
export type FirstTaxAnalyticsData = Readonly<Record<string, string | number | boolean>>;

/** REQ-028 微信自定义事件名称。 */
export const FIRST_TAX_EVENT_NAME = 'first_tax_received';

export interface FirstTaxReporterOptions {
  readonly getState: () => Pick<CitySimState, 'firstTaxReported'>;
  readonly getPlayerCityCount: () => number | null;
  readonly getCityCreatedAtMs: () => number;
  readonly getAppEnvVersion: () => FirstTaxEnvVersion;
  readonly reportAnalyticsEvent: (eventName: string, data: FirstTaxAnalyticsData) => void;
  readonly markDirty: () => void;
}

export interface ReportFirstTaxInput {
  readonly taxAmount: number;
  readonly serverTimeMs: number;
}

export interface FirstTaxReporter {
  reportIfEligible(input: ReportFirstTaxInput): boolean;
}

/** 计算从建城到首笔税入账的服务端非负整数秒。 */
export function computeFirstTaxDurationSec(
  cityCreatedAtMs: number,
  firstTaxServerTimeMs: number,
): number {
  const diffMs = firstTaxServerTimeMs - cityCreatedAtMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 0;
  return Math.floor(diffMs / 1_000);
}

/** 创建 REQ-028 首笔税时长上报协调器。 */
export function createFirstTaxReporter(options: FirstTaxReporterOptions): FirstTaxReporter {
  return {
    reportIfEligible(input: ReportFirstTaxInput): boolean {
      if (input.taxAmount <= 0) return false;
      if (options.getPlayerCityCount() !== 1) return false;
      const state = options.getState();
      if (state.firstTaxReported) return false;

      const payload: FirstTaxAnalyticsData = {
        duration_sec: computeFirstTaxDurationSec(options.getCityCreatedAtMs(), input.serverTimeMs),
        env_version: options.getAppEnvVersion(),
      };

      try {
        options.reportAnalyticsEvent(FIRST_TAX_EVENT_NAME, payload);
      } catch {
        // 平台接口异常时静默降级，仍置位 firstTaxReported 避免每小时死循环重试。
      }

      state.firstTaxReported = true;
      options.markDirty();
      return true;
    },
  };
}
