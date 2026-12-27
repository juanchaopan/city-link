/**
 * 按玩家隔离的客户端本地一次性提示标记（基于 `platform.storage`，无 Pixi 依赖）。
 *
 * 承接 ADR-0022：不升存档版本，跨城不重复提示。
 */

import type { StartFlowStorage } from './start-flow-types';

const FIRST_CONNECT_STUB_GUIDE_PREFIX = 'citylink:hint:first_connect_stub:';
const FIRST_PORT_SUBSCRIBE_PREFIX = 'citylink:hint:first_port_subscribe:';
const SEEN_FLAG_VALUE = '1';

/** 构造玩家首次面对线头“去接上”一步引导的本地存储键。 */
export function buildFirstConnectStubGuideKey(playerId: string): string {
  return `${FIRST_CONNECT_STUB_GUIDE_PREFIX}${playerId}`;
}

/** 构造玩家首次造内河码头或铁路货运站订阅提示的本地存储键。 */
export function buildFirstPortSubscribeKey(playerId: string): string {
  return `${FIRST_PORT_SUBSCRIBE_PREFIX}${playerId}`;
}

/** 查询玩家是否已看过首次“去接上”一步引导（换城不重复）。 */
export function hasSeenFirstConnectStubGuide(storage: StartFlowStorage, playerId: string): boolean {
  if (!playerId) return false;
  return storage.get(buildFirstConnectStubGuideKey(playerId)) === SEEN_FLAG_VALUE;
}

/** 标记玩家已完成/关闭首次“去接上”一步引导。 */
export function markFirstConnectStubGuideSeen(storage: StartFlowStorage, playerId: string): void {
  if (!playerId) return;
  storage.set(buildFirstConnectStubGuideKey(playerId), SEEN_FLAG_VALUE);
}

/** 查询玩家是否已触发过首次造码头/货运站的订阅授权提示（换城不重复）。 */
export function hasPromptedFirstPortSubscribe(
  storage: StartFlowStorage,
  playerId: string,
): boolean {
  if (!playerId) return false;
  return storage.get(buildFirstPortSubscribeKey(playerId)) === SEEN_FLAG_VALUE;
}

/** 标记玩家已触发过首次造码头/货运站的订阅授权提示。 */
export function markFirstPortSubscribePrompted(storage: StartFlowStorage, playerId: string): void {
  if (!playerId) return;
  storage.set(buildFirstPortSubscribeKey(playerId), SEEN_FLAG_VALUE);
}
