import { type GameClient, GameRequestError } from '../net/game-client';
import type { Store } from './store';

export type ConnectionState = 'connecting' | 'online' | 'offline' | 'outdated';

export type BootState =
  | { status: 'online'; playerId: string; serverTime: number }
  | { status: 'connecting' | 'offline' | 'outdated' };

const BEIJING_OFFSET_MS = 8 * 3_600_000;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 将毫秒时间戳格式化为北京时间（YYYY-MM-DD HH:mm:ss），不依赖运行环境本地时区。 */
export function formatBeijingTime(timestampMs: number): string {
  const date = new Date(timestampMs + BEIJING_OFFSET_MS);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  const hours = pad2(date.getUTCHours());
  const minutes = pad2(date.getUTCMinutes());
  const seconds = pad2(date.getUTCSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

/** 启动时调用 enter 完成玩家身份确认并同步服务端时间。失败时保留离线状态，由界面给出提示。 */
export async function enterGame(
  client: Pick<GameClient, 'enter'>,
  store: Store<BootState>,
): Promise<void> {
  store.set({ status: 'connecting' });
  try {
    const { playerId, serverTime } = await client.enter();
    store.set({ status: 'online', playerId, serverTime });
  } catch (error) {
    console.warn('进入游戏失败', error);
    const outdated = error instanceof GameRequestError && error.code === 'CLIENT_OUTDATED';
    store.set({ status: outdated ? 'outdated' : 'offline' });
  }
}
