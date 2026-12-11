import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BUTTON_SHAKE_DURATION_MS,
  createAsyncActionButton,
  createAsyncScreenState,
  createEmptyStateView,
  REQUEST_TIMEOUT_MS,
  resolveAsyncViewPhase,
  SPINNER_DELAY_MS,
} from './state-views';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from './test-helpers';

describe('ui/state-views S1 空状态与 S4 等待/失败组件', () => {
  let restoreAdapter: (() => void) | null = null;

  beforeAll(() => {
    restoreAdapter = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreAdapter?.();
  });

  it('S4 resolveAsyncViewPhase 按 1 秒与 10 秒阈值划分 skeleton / spinner / error', () => {
    expect(resolveAsyncViewPhase(0, false)).toBe('skeleton');
    expect(resolveAsyncViewPhase(SPINNER_DELAY_MS - 1, false)).toBe('skeleton');
    expect(resolveAsyncViewPhase(SPINNER_DELAY_MS, false)).toBe('spinner');
    expect(resolveAsyncViewPhase(REQUEST_TIMEOUT_MS - 1, false)).toBe('spinner');
    expect(resolveAsyncViewPhase(REQUEST_TIMEOUT_MS, false)).toBe('error');
    expect(resolveAsyncViewPhase(200, true)).toBe('error');
  });

  it('S1 createEmptyStateView 正确构建四类空状态并响应邀请好友点击', () => {
    const onInviteFriend = vi.fn();
    const noFriends = createEmptyStateView({
      kind: 'no_friends',
      width: 340,
      onInviteFriend,
    });
    expect(collectTexts(noFriends)).toContain('好友');
    expect(collectTexts(noFriends)).toContain('+ 邀请好友');
    pressButton(findByLabel(noFriends, 'empty-invite-friend-btn') as ButtonContainer | null);
    expect(onInviteFriend).toHaveBeenCalledTimes(1);
    noFriends.destroy({ children: true });

    const noHistory = createEmptyStateView({ kind: 'no_history', width: 340 });
    expect(collectTexts(noHistory)).toContain('还没有结束过的城市');
    noHistory.destroy({ children: true });

    const emptyMail = createEmptyStateView({ kind: 'empty_mail', width: 340 });
    expect(collectTexts(emptyMail)).toContain('信都处理完了');
    emptyMail.destroy({ children: true });

    const emptyList = createEmptyStateView({ kind: 'empty_list', width: 340, message: '暂无记录' });
    expect(collectTexts(emptyList)).toContain('暂无记录');
    emptyList.destroy({ children: true });
  });

  it('S4 AsyncScreenState 支持骨架 -> 1秒转圈 -> 10秒失败重试状态迁移与固定转圈角度', () => {
    const onRetry = vi.fn();
    const asyncView = createAsyncScreenState({
      width: 340,
      height: 360,
      spinnerAngleRad: 0.75,
      onRetry,
    });

    const skeleton = findByLabel(asyncView.view, 'async-state-skeleton');
    const spinner = findByLabel(asyncView.view, 'async-state-spinner');
    const errorLayer = findByLabel(asyncView.view, 'async-state-error');

    expect(asyncView.getPhase()).toBe('skeleton');
    expect(skeleton?.visible).toBe(true);
    expect(spinner?.visible).toBe(false);
    expect(errorLayer?.visible).toBe(false);

    // 超过 1 秒叠出居中金色弧形转圈，且锁定角度不被 step 改动
    expect(asyncView.updateElapsed(1_200, false)).toBe('spinner');
    expect(skeleton?.visible).toBe(true);
    expect(spinner?.visible).toBe(true);
    expect(spinner?.rotation).toBe(0.75);
    asyncView.step(200);
    expect(spinner?.rotation).toBe(0.75);

    // 达到 10 秒进入失败重试态
    expect(asyncView.updateElapsed(10_000, false)).toBe('error');
    expect(errorLayer?.visible).toBe(true);
    expect(collectTexts(asyncView.view)).toContain('重试');

    pressButton(findByLabel(asyncView.view, 'async-retry-btn') as ButtonContainer | null);
    expect(onRetry).toHaveBeenCalledTimes(1);

    asyncView.destroy();
  });

  it('S4 AsyncActionButton 点击立即转圈防连点，失败后抖动 280ms 回原样并挂原因图标', () => {
    const onPress = vi.fn();
    const actionBtn = createAsyncActionButton({
      label: '领取',
      variant: 'green',
      width: 112,
      onPress,
    });

    expect(actionBtn.getState()).toBe('idle');
    expect(actionBtn.button.enabled).toBe(true);

    // 首次按下进入 loading 并禁用防连点
    pressButton(actionBtn.button);
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(actionBtn.getState()).toBe('loading');
    expect(actionBtn.button.enabled).toBe(false);

    // 再次点击被拦截
    pressButton(actionBtn.button);
    expect(onPress).toHaveBeenCalledTimes(1);

    // 失败后恢复可点击，挂载断线图标并执行 280ms 水平抖动后归零
    actionBtn.setState('error', 'offline');
    expect(actionBtn.getState()).toBe('error');
    expect(actionBtn.button.enabled).toBe(true);
    expect(findByLabel(actionBtn.view, 'async-btn-error-offline')).not.toBeNull();

    actionBtn.step(40);
    const holder = actionBtn.view.children[0];
    expect(holder).toBeDefined();
    actionBtn.step(BUTTON_SHAKE_DURATION_MS);
    expect(holder?.x).toBe(0);

    // 切换被拒原因图标
    actionBtn.setState('error', 'rejected');
    expect(findByLabel(actionBtn.view, 'async-btn-error-rejected')).not.toBeNull();

    actionBtn.destroy();
  });
});
