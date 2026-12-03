/** 玩家账号类型：真人玩家或内测机器人。 */
export type PlayerKind = 'human' | 'bot';

/** 玩家昵称审核状态。 */
export type PlayerNameStatus = 'default' | 'pending' | 'approved';

/** 玩家账号状态。 */
export type PlayerStatus = 'active' | 'restricted' | 'deleting';

/** player 集合的领域文档。 */
export interface PlayerDoc {
  id: string;
  kind: PlayerKind;
  nickname: string;
  avatar_id: number;
  name_status: PlayerNameStatus;
  created_at: number;
  last_online_at: number;
  status: PlayerStatus;
  city_id: string | null;
  city_count: number;
  levels_rewarded: number[];
  guide_connect_done: boolean;
}

/** 首次建档时写入 player 集合的初始字段。 */
export type NewPlayerRecord = Omit<PlayerDoc, 'id'>;

/** 事务创建玩家与 openid 映射的结果。 */
export type CreatePlayerResult =
  { created: true; player: PlayerDoc } | { created: false; reason: 'openid_exists' };

/** 将微信 openid 转为可落库的加盐哈希。 */
export type OpenidHasher = (openid: string) => string;

/** identity 模块的数据访问接口。 */
export interface IdentityRepository {
  findPlayerByOpenidHash(openidHash: string): Promise<PlayerDoc | null>;
  createPlayerWithOpenid(openidHash: string, player: NewPlayerRecord): Promise<CreatePlayerResult>;
  updateLastOnlineAt(playerId: string, lastOnlineAt: number): Promise<void>;
}
