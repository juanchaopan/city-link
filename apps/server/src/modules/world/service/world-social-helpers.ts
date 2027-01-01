import {
  buildViolatedCityDisplayName,
  buildViolatedNicknameDisplayName,
  type CityEndReason,
  type CrossRegionDirection,
  type EdgeDirection,
  type FriendRelationStatus,
  type NameStatus,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import {
  AppError,
  DAY_MS,
  generateInviteCodeFromBytes,
  readWebCryptoRandomBytes,
  type IdGenerator,
  type ServerMailDoc,
} from '../../shared';
import type {
  BorderPortSideView,
  CountryDoc,
  FriendshipDoc,
  RegionDoc,
  SlotDoc,
  WorldRepository,
} from '../repository/world-repository';

/** 邀请卡片留位有效时长（毫秒，默认 3 天）。 */
export const INVITE_TTL_MS = BALANCE_CONFIG_V1.time.inviteCardTtlSec * 1_000;

/** 好友申请被拒绝后的冷却时长（毫秒，默认 7 天）。 */
export const FRIEND_COOLDOWN_MS = BALANCE_CONFIG_V1.time.friendRejectCooldownDays * DAY_MS;

/** 默认 12 位安全随机邀请码生成器（Web Crypto 无模偏差，兼容浏览器与 Node）。 */
export function generateDefaultInviteCode(): string {
  return generateInviteCodeFromBytes(readWebCryptoRandomBytes);
}

/** world 社交与地图服务所需的最小玩家视图。 */
export interface WorldSocialPlayerRecord {
  id: string;
  nickname: string;
  avatar_id: number;
  name_status: NameStatus;
  status: 'active' | 'restricted' | 'deleting';
  city_id: string | null;
  city_count: number;
}

/** world 社交与地图服务所需的最小城市视图（绝不含资金/库存/账本）。 */
export interface WorldSocialCityRecord {
  id: string;
  player_id: string;
  slot_id: string;
  region_id: string;
  country_id: string;
  name: string;
  name_status: NameStatus;
  level: number;
  population?: number;
  status: 'active' | 'ending' | 'history';
  protected_until: number;
  sync_seq: number;
  visit_file?: string | null;
  ended_at: number | null;
  end_reason: string | null;
  last_sync_at: number;
}

/** world 地区地图所需的最小城市快照视图。 */
export interface WorldSocialSnapshotRecord {
  city_id: string;
  avatar_id: number;
  name: string;
  level: number;
  protected_until: number;
  sync_seq: number;
}

/** world 地区地图所需的最小边界接口视图。 */
export interface WorldSocialBorderPairRecord {
  id: string;
  slot_a: string;
  slot_b: string;
  city_a: string | null;
  city_b: string | null;
  ports: {
    highway?: { side_a: BorderPortSideView; side_b: BorderPortSideView };
    rail?: { side_a: BorderPortSideView; side_b: BorderPortSideView };
  };
}

/** 由 app.ts 注入给 world 社交与地图服务的跨模块只读/发信端口。 */
export interface WorldSocialPorts {
  findPlayerById(playerId: string): Promise<WorldSocialPlayerRecord | null>;
  findPlayersByIds(playerIds: readonly string[]): Promise<WorldSocialPlayerRecord[]>;
  findCityById(cityId: string): Promise<WorldSocialCityRecord | null>;
  listCitiesByRegion(regionId: string): Promise<WorldSocialCityRecord[]>;
  listCitiesByPlayerIds(playerIds: readonly string[]): Promise<WorldSocialCityRecord[]>;
  listCitySnapshotsByRegion(regionId: string): Promise<WorldSocialSnapshotRecord[]>;
  listBorderPairsByRegion(regionId: string): Promise<WorldSocialBorderPairRecord[]>;
  upsertFriendRequestMail(doc: ServerMailDoc): Promise<unknown>;
  resolveMailById(
    mailId: string,
    playerId: string,
    resolvedAt: number,
    expiresAt: number,
  ): Promise<boolean>;
  bumpPlayerMailVersion(cityId: string | null): Promise<number>;
  getPlayerMailVersion(cityId: string | null): Promise<number>;
}

/** 好友关系面向单侧玩家的展示状态与剩余冷却天数。 */
export interface FriendRelationView {
  friendStatus: FriendRelationStatus;
  friendCooldownDaysLeft?: number;
}

/** 槽位所属地区与国家上下文。 */
export interface LoadedSlotContext {
  slot: SlotDoc;
  region: RegionDoc;
  country: CountryDoc;
}

/** 跨区口岸紧挨候选格。 */
export interface CrossRegionAdjacentSlot {
  slot: SlotDoc;
  region: RegionDoc;
  direction: CrossRegionDirection;
}

/** 当前城市全部紧挨候选位置集合（本区八邻 + 跨区已开放口岸）。 */
export interface AdjacentSlotCandidates {
  sameRegionSlots: SlotDoc[];
  crossRegionEntries: CrossRegionAdjacentSlot[];
  allAdjacentSlots: SlotDoc[];
}

/** 校验调用者账号处于 active 状态。 */
export function assertActiveSocialPlayer(player: Pick<WorldSocialPlayerRecord, 'status'>): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
}

/** 将内部结束原因收敛为协议枚举值。 */
export function normalizeWorldCityEndReason(raw: string | null): CityEndReason {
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

/** 计算城市公开展示名（违规态降级为 `<头像动物名>的城市`）。 */
export function resolvePublicDisplayCityName(
  city: Pick<WorldSocialCityRecord, 'name' | 'name_status'>,
  avatarId: number,
): string {
  return city.name_status === 'violated' ? buildViolatedCityDisplayName(avatarId) : city.name;
}

/** 计算玩家公开展示昵称（违规态降级为 `<头像动物名>市长`，空串返回 null）。 */
export function resolvePublicNickname(
  player: Pick<WorldSocialPlayerRecord, 'nickname' | 'name_status' | 'avatar_id'>,
): string | null {
  if (player.name_status === 'violated') {
    return buildViolatedNicknameDisplayName(player.avatar_id);
  }
  return player.nickname.length > 0 ? player.nickname : null;
}

/** 计算邀请人公开展示名（优先在用城名，无城时降级为昵称或系统动物名，绝不泄露违规名）。 */
export function resolveInviterDisplayName(
  player: Pick<WorldSocialPlayerRecord, 'nickname' | 'name_status' | 'avatar_id'>,
  city: Pick<WorldSocialCityRecord, 'name' | 'name_status'> | null,
): string {
  if (city) return resolvePublicDisplayCityName(city, player.avatar_id);
  return resolvePublicNickname(player) ?? buildViolatedNicknameDisplayName(player.avatar_id);
}

/** 根据 friendship 文档与调用者身份推导协议 FriendRelationStatus 与冷却剩余天数。 */
export function resolveFriendRelationView(
  selfId: string,
  doc: FriendshipDoc | null,
  nowMs: number,
): FriendRelationView {
  if (!doc) return { friendStatus: 'none' };
  if (doc.status === 'accepted') return { friendStatus: 'accepted' };
  if (doc.status === 'pending') {
    return {
      friendStatus: doc.requested_by === selfId ? 'pending_sent' : 'pending_received',
    };
  }
  if (doc.requested_by === selfId && (doc.cooldown_until ?? 0) > nowMs) {
    const remaining = (doc.cooldown_until ?? 0) - nowMs;
    return {
      friendStatus: 'cooldown',
      friendCooldownDaysLeft: Math.max(1, Math.ceil(remaining / DAY_MS)),
    };
  }
  return { friendStatus: 'none' };
}

/** 将四向边界字母转换为跨区口岸方向枚举。 */
export function edgeToCrossDirection(edge: EdgeDirection): CrossRegionDirection {
  if (edge === 'N') return 'north';
  if (edge === 'E') return 'east';
  if (edge === 'S') return 'south';
  return 'west';
}

/** 计算全局相邻两格的相对方向。 */
export function resolveSlotEdgeDirection(slot: SlotDoc, neighbor: SlotDoc): EdgeDirection | null {
  if (slot.country_id !== neighbor.country_id) return null;
  const dx = neighbor.gx - slot.gx;
  const dy = neighbor.gy - slot.gy;
  if (dx === 0 && dy === -1) return 'N';
  if (dx === 1 && dy === 0) return 'E';
  if (dx === 0 && dy === 1) return 'S';
  if (dx === -1 && dy === 0) return 'W';
  return null;
}

/** 判断边界接口单侧是否处于已接通态。 */
export function isBorderPortSideConnected(side: BorderPortSideView): boolean {
  if (side.head === 'none') return false;
  return side.matched === true || side.state === 'connected';
}

/** 判断空位是否被其他玩家有效留位占用。 */
export function isSlotHeldByOther(slot: SlotDoc, selfPlayerId: string, nowMs: number): boolean {
  return slot.held_by !== null && slot.held_by !== selfPlayerId && (slot.held_until ?? 0) > nowMs;
}

/** 批量加载一组槽位对应的 region 与 country 上下文（杜绝 N+1）。 */
export async function loadSlotContextsMap(
  repository: WorldRepository,
  slotIds: readonly string[],
): Promise<Map<string, LoadedSlotContext>> {
  const uniqueIds = Array.from(new Set(slotIds));
  if (uniqueIds.length === 0) return new Map();
  const slots = await repository.findSlotsByIds(uniqueIds);
  if (slots.length === 0) return new Map();

  const regionIds = Array.from(new Set(slots.map((s) => s.region_id)));
  const countryIds = Array.from(new Set(slots.map((s) => s.country_id)));
  const [regions, countries] = await Promise.all([
    repository.findRegionsByIds(regionIds),
    repository.findCountriesByIds(countryIds),
  ]);
  const regionById = new Map<string, RegionDoc>(regions.map((r) => [r.id, r]));
  const countryById = new Map<string, CountryDoc>(countries.map((c) => [c.id, c]));

  const out = new Map<string, LoadedSlotContext>();
  for (const slot of slots) {
    const region = regionById.get(slot.region_id);
    const country = countryById.get(slot.country_id);
    if (region && country) out.set(slot.id, { slot, region, country });
  }
  return out;
}

/** 计算指定位置全部紧挨候选格（本地区 4×4 八邻 + 跨区已开放口岸对面格）。 */
export async function computeAdjacentSlotCandidates(
  repository: WorldRepository,
  selfSlot: SlotDoc,
): Promise<AdjacentSlotCandidates> {
  const [regionSlots, gateways] = await Promise.all([
    repository.listSlotsByRegion(selfSlot.region_id),
    repository.findGatewaysBySlotId(selfSlot.id),
  ]);

  const sameRegionSlots = regionSlots.filter(
    (s) => Math.max(Math.abs(s.x - selfSlot.x), Math.abs(s.y - selfSlot.y)) === 1,
  );

  const crossRegionEntries: CrossRegionAdjacentSlot[] = [];
  if (gateways.length > 0) {
    const otherSlotIds = gateways.map((gw) => (gw.slot_a === selfSlot.id ? gw.slot_b : gw.slot_a));
    const otherSlots = await repository.findSlotsByIds(otherSlotIds);
    const otherRegions = await repository.findRegionsByIds(otherSlots.map((s) => s.region_id));
    const regionById = new Map<string, RegionDoc>(otherRegions.map((r) => [r.id, r]));

    for (const otherSlot of otherSlots) {
      const otherRegion = regionById.get(otherSlot.region_id);
      if (!otherRegion || otherRegion.state === 'generating') continue;
      const edge = resolveSlotEdgeDirection(selfSlot, otherSlot);
      if (!edge) continue;
      crossRegionEntries.push({
        slot: otherSlot,
        region: otherRegion,
        direction: edgeToCrossDirection(edge),
      });
    }
  }

  return {
    sameRegionSlots,
    crossRegionEntries,
    allAdjacentSlots: [...sameRegionSlots, ...crossRegionEntries.map((entry) => entry.slot)],
  };
}

/** 解析城市地形文件标识（兜底按国家序号与地形版本拼装标准路径）。 */
export function resolveSlotTerrainFileId(ctx: LoadedSlotContext): string {
  if (ctx.slot.terrain_file_id) return ctx.slot.terrain_file_id;
  return `terrain/c${String(ctx.country.seq)}/v${String(ctx.slot.terrain_version)}/${ctx.slot.id}.bin.gz`;
}

/** 未注入社交端口时的空实现兜底（仅用于不涉及社交功能的单元测试）。 */
export function createNoopWorldSocialPorts(): WorldSocialPorts {
  return {
    findPlayerById: () => Promise.resolve(null),
    findPlayersByIds: () => Promise.resolve([]),
    findCityById: () => Promise.resolve(null),
    listCitiesByRegion: () => Promise.resolve([]),
    listCitiesByPlayerIds: () => Promise.resolve([]),
    listCitySnapshotsByRegion: () => Promise.resolve([]),
    listBorderPairsByRegion: () => Promise.resolve([]),
    upsertFriendRequestMail: () => Promise.resolve(null),
    resolveMailById: () => Promise.resolve(false),
    bumpPlayerMailVersion: () => Promise.resolve(0),
    getPlayerMailVersion: () => Promise.resolve(0),
  };
}

/** 构造可供 world-invite/world-friends/world-maps 共用的依赖包类型。 */
export interface WorldSocialServiceDeps {
  repository: WorldRepository;
  ports: WorldSocialPorts;
  generateInviteCode: IdGenerator;
  now: () => number;
}
