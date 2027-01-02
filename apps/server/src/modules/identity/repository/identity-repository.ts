/** 玩家账号类型：真人玩家或内测机器人。 */
export type PlayerKind = 'human' | 'bot';

/** 玩家昵称审核状态。 */
export type PlayerNameStatus = 'default' | 'pending' | 'approved' | 'violated';

/** 玩家账号状态。 */
export type PlayerStatus = 'active' | 'restricted' | 'deleting';

/** 文本内容安全检查结果。 */
export type ModerationOutcome = 'pass' | 'reject' | 'unavailable';

/** player 集合的领域文档。 */
export interface PlayerDoc {
  id: string;
  kind: PlayerKind;
  nickname: string;
  avatar_id: number;
  name_status: PlayerNameStatus;
  privacy_version: number;
  privacy_agreed_at: number | null;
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

/** 文本内容安全审核端口（微信侧由 msgSecCheck 实现，内存侧由词表实现）。 */
export interface ContentModerator {
  checkText(openid: string, text: string): Promise<ModerationOutcome>;
}

/** 修改玩家昵称或系统动物头像的更新载荷。 */
export interface UpdatePlayerProfileInput {
  playerId: string;
  nickname?: string;
  nameStatus?: PlayerNameStatus;
  avatarId?: number;
}

/** 原子启动账号注销事务的输入。 */
export interface BeginAccountDeleteTxInput {
  openidHash: string;
  playerId: string;
  nowMs: number;
}

/** 原子启动账号注销事务的结果。 */
export interface BeginAccountDeleteTxResult {
  began: boolean;
  cityId: string | null;
  reason?: 'restricted';
}

/** 分页扫描长时间未上线玩家的条件。 */
export interface ListInactivePlayersInput {
  lastOnlineAtLte: number;
  requireActiveCity: boolean;
  limit: number;
  afterId?: string;
}

/** 按时间窗分页统计真实人类活跃玩家（排除机器人）的入参。 */
export interface ListHumanPlayersOnlineInRangeInput {
  startMs: number;
  endMs: number;
  limit: number;
  afterId?: string;
}

/** 成本估算所需的轻量玩家摘要。 */
export type HumanPlayerCostRef = Pick<PlayerDoc, 'id' | 'city_id'>;

/** identity 模块的数据访问接口。 */
export interface IdentityRepository {
  findPlayerByOpenidHash(openidHash: string): Promise<PlayerDoc | null>;
  findPlayerById(playerId: string): Promise<PlayerDoc | null>;
  findPlayersByIds(playerIds: readonly string[]): Promise<PlayerDoc[]>;
  createPlayerWithOpenid(openidHash: string, player: PlayerDoc): Promise<CreatePlayerResult>;
  updateLastOnlineAt(playerId: string, lastOnlineAt: number): Promise<void>;
  updatePrivacyAgreement(playerId: string, version: number, agreedAt: number): Promise<void>;
  markConnectGuideDone(playerId: string): Promise<void>;
  updatePlayerProfile(input: UpdatePlayerProfileInput): Promise<PlayerDoc | null>;
  beginAccountDeleteTransaction(
    input: BeginAccountDeleteTxInput,
  ): Promise<BeginAccountDeleteTxResult>;
  deleteOpenidMappingsByPlayerId(playerId: string): Promise<number>;
  deletePlayerSocialRecords(playerId: string): Promise<void>;
  deletePlayerById(playerId: string): Promise<void>;
  listInactivePlayers(input: ListInactivePlayersInput): Promise<PlayerDoc[]>;
  listPlayersWithCityId(limit: number, afterId?: string): Promise<PlayerDoc[]>;
  listHumanPlayersOnlineInRange(
    input: ListHumanPlayersOnlineInRangeInput,
  ): Promise<HumanPlayerCostRef[]>;
  listHumanPlayersWithActiveCity(limit: number, afterId?: string): Promise<HumanPlayerCostRef[]>;
  reconcilePlayerCityId(
    playerId: string,
    expectedCityId: string | null,
    nextCityId: string | null,
  ): Promise<boolean>;
}
