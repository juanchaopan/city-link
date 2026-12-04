import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import type { UiLayoutMetrics } from './types';
import { createUpdateOverlay, getUpdateOverlaySpec } from './update-overlay';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 44,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 48,
  capsuleBottom: 80,
};

describe('N2 版本更新覆盖层（update-overlay）', () => {
  let restoreAdapter: (() => void) | null = null;

  beforeAll(() => {
    restoreAdapter = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreAdapter?.();
  });

  it('规格函数准确区分兼容新版本小卡与协议/配置不兼容整屏文案', () => {
    expect(getUpdateOverlaySpec('optional')).toEqual({
      mode: 'optional',
      title: '新版本准备好了',
      body: '重启一下就能用',
      dismissLabel: '稍后',
      restartLabel: '重启',
      dismissible: true,
    });

    expect(getUpdateOverlaySpec('required')).toEqual({
      mode: 'required',
      title: '这个版本太旧了',
      body: '重启后自动更新',
      dismissLabel: null,
      restartLabel: '重启',
      dismissible: false,
    });
  });

  it('optional 模式渲染“新版本准备好了”羊皮纸小卡，点击“稍后”与“重启”分别触发回调', () => {
    const onDismissUpdate = vi.fn();
    const onRestartUpdate = vi.fn();
    const overlay = createUpdateOverlay(METRICS, 'optional', {
      onDismissUpdate,
      onRestartUpdate,
    });

    expect(overlay.view.label).toBe('update-overlay-optional');
    const texts = collectTexts(overlay.view);
    expect(texts).toContain('新版本准备好了');
    expect(texts).toContain('重启一下就能用');
    expect(texts).toContain('稍后');
    expect(texts).toContain('重启');

    const dismissBtn = findByLabel(overlay.view, 'update-btn-dismiss') as ButtonContainer | null;
    const restartBtn = findByLabel(overlay.view, 'update-btn-restart') as ButtonContainer | null;
    expect(dismissBtn).not.toBeNull();
    expect(restartBtn).not.toBeNull();
    expect(dismissBtn?.enabled).toBe(true);
    expect(restartBtn?.enabled).toBe(true);

    pressButton(dismissBtn);
    expect(onDismissUpdate).toHaveBeenCalledTimes(1);
    expect(onRestartUpdate).not.toHaveBeenCalled();

    pressButton(restartBtn);
    expect(onRestartUpdate).toHaveBeenCalledTimes(1);

    overlay.destroy();
  });

  it('required 模式渲染深青整屏，仅保留“重启”按钮且无关闭入口', () => {
    const onDismissUpdate = vi.fn();
    const onRestartUpdate = vi.fn();
    const overlay = createUpdateOverlay(METRICS, 'required', {
      onDismissUpdate,
      onRestartUpdate,
    });

    expect(overlay.view.label).toBe('update-overlay-required');
    const texts = collectTexts(overlay.view);
    expect(texts).toContain('这个版本太旧了');
    expect(texts).toContain('重启后自动更新');
    expect(texts).toContain('重启');
    expect(texts).not.toContain('稍后');

    expect(findByLabel(overlay.view, 'update-btn-dismiss')).toBeNull();
    const restartBtn = findByLabel(overlay.view, 'update-btn-restart') as ButtonContainer | null;
    expect(restartBtn).not.toBeNull();
    expect(restartBtn?.enabled).toBe(true);

    pressButton(restartBtn);
    expect(onRestartUpdate).toHaveBeenCalledTimes(1);
    expect(onDismissUpdate).not.toHaveBeenCalled();

    overlay.destroy();
  });
});
