/** 效果页跨场景共用的模拟刷新、全城分块烘焙、只读站内信与按钮点击辅助。 */

import {
  BALANCE_CONFIG_V1,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeServiceCoverage,
  recomputeUtilities,
} from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import type { Container } from 'pixi.js';
import type { CitySimSession } from '../game/city-sim-bridge';
import type { MailController, MailViewModel, PendingMailViewItem } from '../game/mail-controller';
import { createStore } from '../game/store';
import { MAX_BAKE_PER_FRAME } from '../render/chunk-atlas';
import { TOTAL_CHUNKS } from '../render/map-camera';
import type { CityScreenView } from '../ui/screens/city-screen';
import { GALLERY_FIXED_TIME } from './fixtures';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const OVERVIEW_TICK_MS = 1_200;

/** 触发效果页树中指定 label 的按钮点击事件。 */
export function pressButtonByLabel(root: Container, label: string): void {
  const node = root.getChildByLabel(label, true);
  if (!(node instanceof ButtonContainer)) throw new Error(`效果页找不到按钮：${label}`);
  node.onPress.emit(node.button);
}

/** 构造只读静态站内信控制器（效果页不发网络请求）。 */
export function createStaticMailController(vm: MailViewModel): MailController {
  const store = createStore(vm);
  return {
    store,
    getMailViewModel: () => store.get(),
    hasLoadedServerMails: () => true,
    observeMailVersion: () => Promise.resolve(),
    notifyOnline: () => Promise.resolve(),
    openMailbox: () => Promise.resolve(),
    refreshMails: () => Promise.resolve(),
    markNoticeRead: () => Promise.resolve({ ok: true, source: 'local', updated: false }),
    claimLevelReward: () =>
      Promise.resolve({ ok: false, reason: 'offline', message: '效果页只读' }),
    applyExternalMailUpdate: () => undefined,
    syncLocalState: () => undefined,
    dispose: () => undefined,
  };
}

/** 预烘焙全城视图所需的全部 16×16 分块图集。 */
export function bakeOverviewChunks(screen: CityScreenView): void {
  screen.tickFrame(OVERVIEW_TICK_MS);
  for (let baked = 0; baked < TOTAL_CHUNKS; baked += MAX_BAKE_PER_FRAME) {
    screen.tickFrame(16);
  }
}

/** 种完测试城市对象后统一重算路网、服务覆盖、市政管网、商圈与环境场并刷新渲染快照。 */
export function refreshShowcaseSimSession(
  session: CitySimSession,
  nowMs = GALLERY_FIXED_TIME,
): void {
  const state = session.getState();
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeServiceCoverage(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(state, BALANCE_CONFIG_V1);
  recomputeEnvironmentField(state, session.getTerrainView(), BALANCE_CONFIG_V1);
  session.notifyStateMutated(undefined, nowMs, {
    zoneChanged: true,
    refreshDerived: true,
  });
}

function makePendingMailItem(
  spec: Pick<PendingMailViewItem, 'id' | 'kind' | 'payload'> & {
    readonly ageMs: number;
    readonly claimed?: boolean;
    readonly rewardLevel?: number;
    readonly rewardMoney?: number;
  },
): PendingMailViewItem {
  const createdAt = GALLERY_FIXED_TIME - spec.ageMs;
  const claimed = Boolean(spec.claimed);
  return {
    id: spec.id,
    source: 'server',
    kind: spec.kind,
    payload: spec.payload,
    createdAt,
    readAt: claimed ? createdAt : null,
    resolvedAt: claimed ? createdAt : null,
    expiresAt: claimed ? createdAt + 30 * DAY_MS : null,
    isResolved: claimed,
    isClaimed: claimed,
    isClaiming: false,
    ...(spec.rewardLevel !== undefined ? { rewardLevel: spec.rewardLevel } : {}),
    ...(spec.rewardMoney !== undefined ? { rewardMoney: spec.rewardMoney } : {}),
  };
}

/** 构造效果页共用的 4 条待处理站内信示例（线头通知、好友申请、未领/已领升级奖励）。 */
export function buildSamplePendingMails(
  stubTarget: { readonly x: number; readonly y: number } = { x: 0, y: 40 },
): readonly PendingMailViewItem[] {
  return [
    makePendingMailItem({
      id: 'stub_1',
      kind: 'border_stub',
      payload: {
        title: '云港市的铁路对着你',
        daysLeft: 5,
        targetX: stubTarget.x,
        targetY: stubTarget.y,
      },
      ageMs: 15 * 60_000,
    }),
    makePendingMailItem({
      id: 'friend_1',
      kind: 'friend_request',
      payload: { title: '桃溪想加你为好友' },
      ageMs: 45 * 60_000,
    }),
    makePendingMailItem({
      id: 'level_reward_p1_4',
      kind: 'level_reward',
      payload: { level: 4, money: 500_000 },
      ageMs: HOUR_MS,
      rewardLevel: 4,
      rewardMoney: 500_000,
    }),
    makePendingMailItem({
      id: 'level_reward_p1_3',
      kind: 'level_reward',
      payload: { level: 3, money: 300_000 },
      ageMs: 2 * DAY_MS,
      claimed: true,
      rewardLevel: 3,
      rewardMoney: 300_000,
    }),
  ];
}
