/**
 * 统一微信订阅消息授权控制器（B5 / REQ-044，无 Pixi 依赖）。
 *
 * 覆盖 4 个自动触发时刻（引导结束、领升级奖励、首次造码头/货运站、收下离线收益）与设置页手动再授权：
 * - 仅在在线且存在订阅请求器时弹出授权；
 * - 对 `first_dock_or_freight` 按玩家本地 KV 去重，确保全账号仅触发一次；
 * - 同意后上报 `notify.subscribe` 累加配额；拒绝、断网、无模板或异常均静默降级不抛错。
 */

import type { NotifyQuotas, NotifyTemplate } from '@city-link/protocol';
import type { GameClient } from '../net/game-client';
import { hasPromptedFirstPortSubscribe, markFirstPortSubscribePrompted } from './player-hints';
import type { StartFlowStorage } from './start-flow-types';

/** 微信订阅授权触发时刻（含 4 个自动触点与设置页手动再授权）。 */
export type SubscribeMoment =
  | 'guide_end'
  | 'claim_level_reward'
  | 'first_dock_or_freight'
  | 'claim_offline'
  | 'manual_settings';

/** 默认一起申请的两个紧急服务通知模板：线头期限与破产保护。 */
export const DEFAULT_SUBSCRIBE_TEMPLATES: readonly NotifyTemplate[] = [
  'border_deadline',
  'bankrupt_deadline',
];

export type SubscribeSkippedReason =
  'already_prompted' | 'offline' | 'no_requester' | 'no_accepted_templates' | 'error';

/** 单次订阅授权调用结果（静默降级，永不抛未捕获异常）。 */
export interface NotifySubscribeOutcome {
  readonly ok: boolean;
  readonly moment: SubscribeMoment;
  readonly acceptedTemplates: readonly NotifyTemplate[];
  readonly skippedReason?: SubscribeSkippedReason;
  readonly quotas?: NotifyQuotas;
}

/** 与平台层解耦的订阅消息请求函数契约（由 `app.ts` 注入 `platform.requestSubscribeMessage`）。 */
export type SubscribeMessageRequester = (
  templates: readonly NotifyTemplate[],
) => Promise<readonly NotifyTemplate[]>;

export interface NotifySubscribeControllerOptions {
  readonly requestSubscribeMessage?: SubscribeMessageRequester;
  readonly client: Pick<GameClient, 'subscribeNotify'>;
  readonly storage: StartFlowStorage;
  readonly getPlayerId: () => string | null;
  readonly getIsOnline: () => boolean;
  readonly onQuotasUpdated?: (quotas: NotifyQuotas) => void;
}

/** 统一微信订阅授权控制器（同时暴露给 #35、#38、#39、#41 复用）。 */
export interface NotifySubscribeController {
  triggerSubscribe(
    moment: SubscribeMoment,
    templates?: readonly NotifyTemplate[],
  ): Promise<NotifySubscribeOutcome>;
  hasPromptedFirstPortSubscribe(): boolean;
  getLastQuotas(): NotifyQuotas | null;
}

function isValidTemplate(value: unknown): value is NotifyTemplate {
  return value === 'border_deadline' || value === 'bankrupt_deadline';
}

function normalizeTemplates(templates: readonly NotifyTemplate[]): NotifyTemplate[] {
  const unique = new Set<NotifyTemplate>();
  for (const item of templates) {
    if (isValidTemplate(item)) unique.add(item);
  }
  return Array.from(unique);
}

function makeSkippedOutcome(
  moment: SubscribeMoment,
  skippedReason: SubscribeSkippedReason,
  acceptedTemplates: readonly NotifyTemplate[] = [],
  ok = true,
): NotifySubscribeOutcome {
  return { ok, moment, acceptedTemplates, skippedReason };
}

async function safelyRequestTemplates(
  requester: SubscribeMessageRequester,
  templates: readonly NotifyTemplate[],
): Promise<NotifyTemplate[]> {
  try {
    const raw = await requester(templates);
    return normalizeTemplates(raw);
  } catch {
    return [];
  }
}

async function reportAcceptedTemplates(
  options: NotifySubscribeControllerOptions,
  moment: SubscribeMoment,
  accepted: readonly NotifyTemplate[],
  onSuccess: (quotas: NotifyQuotas) => void,
): Promise<NotifySubscribeOutcome> {
  if (accepted.length === 0) return makeSkippedOutcome(moment, 'no_accepted_templates');
  if (!options.getIsOnline()) return makeSkippedOutcome(moment, 'offline', accepted, false);
  try {
    const res = await options.client.subscribeNotify({ acceptedTemplates: [...accepted] });
    onSuccess(res.quotas);
    options.onQuotasUpdated?.(res.quotas);
    return { ok: true, moment, acceptedTemplates: accepted, quotas: res.quotas };
  } catch {
    return makeSkippedOutcome(moment, 'error', accepted, false);
  }
}

function checkFirstPortGuard(
  options: NotifySubscribeControllerOptions,
  moment: SubscribeMoment,
): { readonly skip: boolean; readonly playerId: string | null } {
  const playerId = options.getPlayerId();
  if (moment !== 'first_dock_or_freight') return { skip: false, playerId };
  const already = playerId !== null && hasPromptedFirstPortSubscribe(options.storage, playerId);
  return { skip: already, playerId };
}

/** 创建统一微信订阅授权控制器。 */
export function createNotifySubscribeController(
  options: NotifySubscribeControllerOptions,
): NotifySubscribeController {
  let lastQuotas: NotifyQuotas | null = null;

  const triggerSubscribe = async (
    moment: SubscribeMoment,
    templates: readonly NotifyTemplate[] = DEFAULT_SUBSCRIBE_TEMPLATES,
  ): Promise<NotifySubscribeOutcome> => {
    const guard = checkFirstPortGuard(options, moment);
    if (guard.skip) return makeSkippedOutcome(moment, 'already_prompted');
    if (!options.getIsOnline()) return makeSkippedOutcome(moment, 'offline');
    const requester = options.requestSubscribeMessage;
    if (!requester) return makeSkippedOutcome(moment, 'no_requester');

    const requested = normalizeTemplates(templates);
    if (requested.length === 0) return makeSkippedOutcome(moment, 'no_accepted_templates');
    if (moment === 'first_dock_or_freight' && guard.playerId) {
      markFirstPortSubscribePrompted(options.storage, guard.playerId);
    }

    const accepted = await safelyRequestTemplates(requester, requested);
    return reportAcceptedTemplates(options, moment, accepted, (quotas) => {
      lastQuotas = quotas;
    });
  };

  return {
    triggerSubscribe,
    hasPromptedFirstPortSubscribe() {
      const playerId = options.getPlayerId();
      return playerId ? hasPromptedFirstPortSubscribe(options.storage, playerId) : false;
    },
    getLastQuotas: () => lastQuotas,
  };
}
