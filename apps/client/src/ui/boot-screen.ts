import { LayoutContainer } from '@pixi/layout/components';
import type { Container } from 'pixi.js';
import type { BootState } from '../game/connection';
import type { Store } from '../game/store';
import { createBootInfo } from './boot-info';
import { createStatusPill } from './status-pill';
import { createText } from './text';
import { tokens } from './tokens';

export interface BootScreenSize {
  width: number;
  height: number;
  insetTop: number;
  insetBottom: number;
}

/** 启动画面：游戏名、服务端连接状态与在线身份信息。 */
export function createBootScreen(size: BootScreenSize, boot: Store<BootState>): Container {
  const root = new LayoutContainer({
    layout: {
      width: size.width,
      height: size.height,
      paddingTop: size.insetTop,
      paddingBottom: size.insetBottom,
      paddingLeft: tokens.space.l,
      paddingRight: tokens.space.l,
      flexDirection: 'column',
      justifyContent: 'center',
      alignItems: 'center',
      gap: tokens.space.l,
    },
  });
  const title = createText('城市首席规划师', {
    fill: tokens.color.textPrimary,
    fontSize: tokens.fontSize.display,
    fontWeight: 'bold',
  });
  const initial = boot.get();
  const status = createStatusPill(initial.status);
  const infoMaxWidth = Math.max(0, size.width - tokens.space.l * 2);
  const info = createBootInfo(initial.status === 'online' ? initial : null, infoMaxWidth);

  root.addChild(title, status.view, info.view);
  boot.subscribe((state) => {
    status.show(state.status);
    info.show(state.status === 'online' ? state : null);
  });
  return root;
}
