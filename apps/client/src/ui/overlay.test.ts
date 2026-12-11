import type { ButtonContainer } from '@pixi/ui';
import { Container } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveTopBarY } from './components';
import {
  BUBBLE_EDGE_MARGIN,
  computeBubblePosition,
  createBubbleOverlay,
  createFullScreenOverlay,
  createMiniCardOverlay,
  createOverlayStack,
  OVERLAY_TRANSITION_MS,
} from './overlay';
import type { UiLayoutMetrics } from './screens/types';
import { findByLabel, installMockCanvasAdapter, pressButton } from './test-helpers';

describe('ui/overlay 气泡定位计算与三类浮层返回栈', () => {
  const viewport = { width: 390, height: 844 };
  const cardSize = { width: 200, height: 100 };
  const safeTop = 80;

  it('computeBubblePosition 默认在锚点上方、靠近顶部自动翻转下方、左右夹紧与出屏检测', () => {
    // 常规居中位置：在锚点上方
    const normal = computeBubblePosition({ x: 195, y: 400 }, cardSize, viewport, safeTop);
    expect(normal.outOfView).toBe(false);
    expect(normal.placement).toBe('above');
    expect(normal.y + cardSize.height).toBeLessThan(400);
    expect(normal.x).toBe(95);

    // 锚点贴近顶部安全区：自动翻转到锚点下方
    const nearTop = computeBubblePosition({ x: 195, y: 120 }, cardSize, viewport, safeTop);
    expect(nearTop.outOfView).toBe(false);
    expect(nearTop.placement).toBe('below');
    expect(nearTop.y).toBeGreaterThan(120);

    // 贴近左右边界：水平夹紧在 [8, width - cardW - 8]
    const nearLeft = computeBubblePosition({ x: 10, y: 400 }, cardSize, viewport, safeTop);
    expect(nearLeft.x).toBe(BUBBLE_EDGE_MARGIN);
    const nearRight = computeBubblePosition({ x: 385, y: 400 }, cardSize, viewport, safeTop);
    expect(nearRight.x).toBe(viewport.width - cardSize.width - BUBBLE_EDGE_MARGIN);

    // 锚点移出视口矩形：返回 outOfView: true
    expect(computeBubblePosition({ x: -1, y: 400 }, cardSize, viewport, safeTop).outOfView).toBe(
      true,
    );
    expect(computeBubblePosition({ x: 391, y: 400 }, cardSize, viewport, safeTop).outOfView).toBe(
      true,
    );
    expect(computeBubblePosition({ x: 100, y: -5 }, cardSize, viewport, safeTop).outOfView).toBe(
      true,
    );
    expect(computeBubblePosition({ x: 100, y: 845 }, cardSize, viewport, safeTop).outOfView).toBe(
      true,
    );
  });

  it('createOverlayStack 保证主浮层互斥直切、点外关闭、整屏多层返回栈与跳地图清栈', () => {
    const stack = createOverlayStack();
    const listener = vi.fn();
    const unsub = stack.subscribe(listener);

    expect(stack.hasAnyOverlay()).toBe(false);

    // 打开气泡后直接切为小卡，自动替换旧主浮层
    stack.openPrimary({ kind: 'bubble', id: 'neighbor' });
    expect(stack.hasPrimary()).toBe(true);
    expect(stack.getState().primary?.id).toBe('neighbor');

    stack.openPrimary({ kind: 'mini-card', id: 'money' });
    expect(stack.getState().primary).toEqual({ kind: 'mini-card', id: 'money' });

    // togglePrimary 再次点击同一项时收起
    expect(stack.togglePrimary({ kind: 'mini-card', id: 'money' })).toBe(false);
    expect(stack.hasPrimary()).toBe(false);

    // 点外关闭主浮层
    stack.openPrimary({ kind: 'mini-card', id: 'population' });
    expect(stack.dismissPrimaryOverlay()).toBe(true);
    expect(stack.dismissPrimaryOverlay()).toBe(false);

    // 压入多层整屏自动收起主浮层，左上角返回逐层出栈
    stack.openPrimary({ kind: 'bubble', id: 'game-date' });
    stack.pushFullScreen({ id: 'my-cities', title: '我的城市' });
    expect(stack.hasPrimary()).toBe(false);
    expect(stack.hasFullScreen()).toBe(true);

    stack.pushFullScreen({ id: 'settings', title: '设置' });
    expect(stack.getState().fullScreens).toHaveLength(2);

    expect(stack.popFullScreen()?.id).toBe('settings');
    expect(stack.getState().fullScreens.map((f) => f.id)).toEqual(['my-cities']);

    // 从整屏跳地图时清空整屏栈
    stack.pushFullScreen({ id: 'account', title: '账号' });
    stack.clearFullScreens();
    expect(stack.hasFullScreen()).toBe(false);
    expect(stack.popFullScreen()).toBeNull();

    unsub();
    expect(listener.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('ui/overlay Pixi 三类浮层组件渲染与交互', () => {
  let restoreAdapter: (() => void) | null = null;

  beforeAll(() => {
    restoreAdapter = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreAdapter?.();
  });

  const metrics: UiLayoutMetrics = {
    width: 390,
    height: 844,
    top: 44,
    bottom: 34,
    capsuleRight: 95,
    capsuleTop: 48,
    capsuleBottom: 80,
  };

  it('BubbleOverlay 支持实时锚点跟随、出屏隐藏并触发 onOutOfView 回调', () => {
    const onOutOfView = vi.fn();
    const bubble = createBubbleOverlay({
      content: new Container(),
      width: 180,
      height: 80,
      anchor: { x: 200, y: 400 },
      viewport: { width: 390, height: 844 },
      safeTop: 80,
      onOutOfView,
    });

    bubble.step(OVERLAY_TRANSITION_MS);
    const flipped = bubble.updateAnchor(200, 100);
    expect(flipped.placement).toBe('below');
    expect(bubble.view.visible).toBe(true);

    const out = bubble.updateAnchor(-20, 100);
    expect(out.outOfView).toBe(true);
    expect(bubble.view.visible).toBe(false);
    expect(onOutOfView).toHaveBeenCalledTimes(1);

    bubble.destroy();
  });

  it('MiniCardOverlay 支持 instant 跳过淡入过渡，FullScreenOverlay 唯一返回按钮触发 onBack', () => {
    const mini = createMiniCardOverlay({
      title: '城市资金',
      content: new Container(),
      width: 280,
      height: 120,
      anchorEdge: 'top',
      anchorY: 130,
      viewportWidth: 390,
      instant: true,
    });
    expect(mini.view.label).toBe('mini-card-overlay');
    mini.destroy();

    const onBack = vi.fn();
    const full = createFullScreenOverlay({
      title: '站内信',
      metrics,
      content: new Container(),
      onBack,
      instant: true,
    });
    expect(full.view.alpha).toBe(1);
    expect(full.contentTop).toBeGreaterThan(metrics.capsuleBottom);

    const backBtn = findByLabel(full.view, 'fullscreen-back-button') as ButtonContainer | null;
    expect(backBtn).not.toBeNull();
    pressButton(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);

    full.destroy();
  });

  it('BubbleOverlay 初始出屏不触发同步重入 onOutOfView，isOutOfView 准确反映初始状态', () => {
    const onOutOfView = vi.fn();
    const outBubble = createBubbleOverlay({
      content: new Container(),
      width: 180,
      height: 80,
      anchor: { x: -40, y: 200 },
      viewport: { width: 390, height: 844 },
      safeTop: 80,
      onOutOfView,
    });

    expect(outBubble.isOutOfView()).toBe(true);
    expect(outBubble.view.visible).toBe(false);
    expect(onOutOfView).not.toHaveBeenCalled();

    // 仅后续 updateAnchor 移出视口才触发 onOutOfView
    outBubble.updateAnchor(200, 300);
    expect(outBubble.isOutOfView()).toBe(false);
    expect(outBubble.view.visible).toBe(true);

    outBubble.updateAnchor(-10, 300);
    expect(outBubble.isOutOfView()).toBe(true);
    expect(onOutOfView).toHaveBeenCalledTimes(1);

    outBubble.destroy();
  });

  it('灵动岛机型 safeAreaTop > capsuleTop 时 resolveTopBarY 与 FullScreenOverlay 顶栏同时避让安全区与胶囊', () => {
    const safeAreaTop = 59;
    const dynamicIslandMetrics: UiLayoutMetrics = {
      width: 393,
      height: 852,
      top: 86,
      bottom: 34,
      capsuleRight: 96,
      capsuleTop: 54,
      capsuleBottom: 86,
      safeAreaTop,
    };
    const topBarY = resolveTopBarY(dynamicIslandMetrics);
    expect(topBarY).toBeGreaterThanOrEqual(safeAreaTop + 4);
    expect(topBarY).toBeGreaterThanOrEqual(dynamicIslandMetrics.capsuleTop + 4);

    // 网页端（top=0, capsuleTop=0, safeAreaTop=0）保持原 8px 顶距不偏移
    expect(
      resolveTopBarY({
        width: 390,
        height: 844,
        top: 0,
        bottom: 0,
        capsuleRight: 0,
        capsuleTop: 0,
        capsuleBottom: 0,
        safeAreaTop: 0,
      }),
    ).toBe(8);

    const full = createFullScreenOverlay({
      title: '站内信',
      metrics: dynamicIslandMetrics,
      content: new Container(),
      onBack: vi.fn(),
      instant: true,
    });
    const backBtn = findByLabel(full.view, 'fullscreen-back-button');
    expect(backBtn?.y).toBe(topBarY);
    expect(backBtn?.y).toBeGreaterThan(safeAreaTop);
    full.destroy();
  });
});
