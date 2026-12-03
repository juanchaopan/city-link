import { LayoutContainer } from '@pixi/layout/components';
import { formatBeijingTime } from '../game/connection';
import { createText } from './text';
import { tokens } from './tokens';

const { color, fontSize, radius, space } = tokens;

export interface BootInfoData {
  playerId: string;
  serverTime: number;
}

export interface BootInfo {
  readonly view: LayoutContainer;
  show(data: BootInfoData | null): void;
}

/** 启动页在线信息块：展示服务端返回的玩家编号与北京时间。 */
export function createBootInfo(initial: BootInfoData | null): BootInfo {
  const view = new LayoutContainer();
  const playerLabel = createText('', { fill: color.textPrimary, fontSize: fontSize.caption });
  const timeLabel = createText('', { fill: color.textSecondary, fontSize: fontSize.caption });
  view.addChild(playerLabel, timeLabel);

  const show = (data: BootInfoData | null) => {
    if (!data) {
      view.visible = false;
      view.layout = { display: 'none' };
      return;
    }
    playerLabel.text = `玩家编号：${data.playerId}`;
    timeLabel.text = `服务端时间：${formatBeijingTime(data.serverTime)}（北京时间）`;
    view.visible = true;
    view.layout = {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
      gap: space.xs,
      paddingLeft: space.m,
      paddingRight: space.m,
      paddingTop: space.s,
      paddingBottom: space.s,
      borderRadius: radius.s,
      backgroundColor: color.surface,
    };
  };

  show(initial);
  return { view, show };
}
