import {
  buildViolatedNicknameDisplayName,
  type CityEndReason,
  type NameStatus,
} from '@city-link/protocol';

/** 将内部城市结束原因收敛为协议标准枚举值。 */
export function normalizeCityEndReason(raw: string | null): CityEndReason {
  if (
    raw === 'inactive' ||
    raw === 'border_deadline' ||
    raw === 'bankrupt' ||
    raw === 'player_ended'
  ) {
    return raw;
  }
  return 'player_ended';
}

/** 计算玩家公开展示昵称（违规态降级为 `<头像动物名>市长`，空串返回 null）。 */
export function resolvePublicNickname(player: {
  nickname: string;
  name_status: NameStatus;
  avatar_id: number;
}): string | null {
  if (player.name_status === 'violated') {
    return buildViolatedNicknameDisplayName(player.avatar_id);
  }
  return player.nickname.length > 0 ? player.nickname : null;
}
