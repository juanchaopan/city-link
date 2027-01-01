import type { Climate, EdgeDirection } from '@city-link/protocol';
import type { CountryRiverNetwork, EdgeBuildableSummary } from '@city-link/terrain';

/** 地区开放状态。 */
export type RegionState = 'generating' | 'open' | 'full';

/** 位置留位原因。 */
export type SlotHoldReason = 'start' | 'reroll' | 'invite';

/** country 集合文档（_id 为 `c_${seq}`）。 */
export interface CountryDoc {
  id: string;
  seq: number;
  name: string;
  seed: number;
  terrain_version: number;
  clock_origin: number;
  shape: readonly (readonly [number, number])[];
  created_at: number;
}

/** region 集合文档（_id 为 `${country_id}_${seq}`）。 */
export interface RegionDoc {
  id: string;
  country_id: string;
  country_seq: number;
  seq: number;
  layout_region_id: number;
  name: string;
  grid_x: number;
  grid_y: number;
  climate: Climate;
  settle_offset: number;
  next_settle_at: number;
  state: RegionState;
  city_count: number;
  opened_at: number | null;
}

/** slot 集合文档（_id 为 `${region_id}_${seq}`）。 */
export interface SlotDoc {
  id: string;
  country_id: string;
  country_seq: number;
  region_id: string;
  region_seq: number;
  layout_slot_id: number;
  x: number;
  y: number;
  gx: number;
  gy: number;
  seq: number;
  order_key: number;
  free: boolean;
  coastal: boolean;
  gateway: boolean;
  confluence: boolean;
  inland: boolean;
  gateway_id: string | null;
  edge: EdgeDirection[];
  river_edges: EdgeDirection[];
  terrain_ready: boolean;
  terrain_version: number;
  terrain_file_id: string | null;
  terrain_score: number;
  mineral_area: number;
  edge_buildable: EdgeBuildableSummary | null;
  has_mountain: boolean;
  has_forest: boolean;
  has_navigable_river: boolean;
  city_id: string | null;
  held_by: string | null;
  held_until: number | null;
  held_for: SlotHoldReason | null;
}

/** gateway 集合文档（_id 为 `${slot_a}_${slot_b}`，`slot_a < slot_b`）。 */
export interface GatewayDoc {
  id: string;
  country_id: string;
  slot_a: string;
  slot_b: string;
}

/** river_network 集合文档（_id 为 `country_id`）。 */
export interface RiverNetworkDoc {
  id: string;
  country_id: string;
  paths: CountryRiverNetwork['treeEdges'];
  slot_entries: CountryRiverNetwork['slotEntries'];
}

/** slot_offer 集合文档：记录玩家看过的开局或换位置留位。 */
export interface SlotOfferDoc {
  id: string;
  player_id: string;
  slot_id: string;
  offered_at: number;
  expires_at: number;
  via_ad_grant_id: string | null;
  chosen: boolean;
  invalidated: boolean;
  replaced_taken: boolean;
}

/** invitation 集合文档（_id 为邀请短码 `code`）。 */
export interface InvitationDoc {
  id: string;
  code: string;
  inviter_player_id: string;
  inviter_city_id: string;
  target_slot_id: string;
  created_at: number;
  expires_at: number;
  used_by: string | null;
  used_at: number | null;
  revoked: boolean;
}

/** 好友关系状态。 */
export type FriendshipStatus = 'pending' | 'accepted' | 'rejected';

/** 好友关系来源。 */
export type FriendshipSource = 'invite' | 'request';

/** friendship 集合文档（_id 为 `${player_a}_${player_b}` 且 `player_a < player_b`）。 */
export interface FriendshipDoc {
  id: string;
  player_a: string;
  player_b: string;
  status: FriendshipStatus;
  requested_by: string;
  source: FriendshipSource;
  requested_at: number;
  decided_at: number | null;
  cooldown_until: number | null;
}

/** 条件更新好友关系的入参。 */
export interface TryUpdateFriendshipInput {
  id: string;
  expectedStatus: FriendshipStatus;
  expectedRequestedBy?: string;
  next: Partial<Omit<FriendshipDoc, 'id' | 'player_a' | 'player_b'>>;
}

/** border_pair 集合的只读线头视图（供位置预览与地区地图连通线读取）。 */
export interface BorderPortSideView {
  head: 'highway' | 'rail' | 'ramp' | 'freight_station' | 'none';
  matched?: boolean;
  state?: 'none' | 'waiting' | 'queued' | 'running' | 'frozen' | 'connected';
}

export interface BorderPortView {
  cell: number;
  side_a: BorderPortSideView;
  side_b: BorderPortSideView;
}

export interface WorldBorderPairView {
  id: string;
  slot_a: string;
  slot_b: string;
  city_a: string | null;
  city_b: string | null;
  ports: {
    highway?: BorderPortView;
    rail?: BorderPortView;
  };
}

/** 写入单块地形摘要到 slot 的更新载荷。 */
export interface SlotTerrainUpdate {
  terrain_file_id: string;
  terrain_version: number;
  terrain_score: number;
  mineral_area: number;
  edge_buildable: EdgeBuildableSummary;
  has_mountain: boolean;
  has_forest: boolean;
  has_navigable_river: boolean;
}

/** 批量落库一个完整国家骨架的载荷。 */
export interface NewCountryBundle {
  country: CountryDoc;
  riverNetwork: RiverNetworkDoc;
  regions: RegionDoc[];
  slots: SlotDoc[];
  gateways: GatewayDoc[];
}

/** world 模块数据访问接口。 */
export interface WorldRepository {
  listCountries(): Promise<CountryDoc[]>;
  findCountryById(countryId: string): Promise<CountryDoc | null>;
  findCountriesByIds(countryIds: readonly string[]): Promise<CountryDoc[]>;
  createCountryBundleIdempotent(
    bundle: NewCountryBundle,
  ): Promise<{ created: boolean; country: CountryDoc }>;
  findRegionById(regionId: string): Promise<RegionDoc | null>;
  findRegionsByIds(regionIds: readonly string[]): Promise<RegionDoc[]>;
  listRegionsByCountry(countryId: string): Promise<RegionDoc[]>;
  listOpenRegionsByCountry(countryId: string): Promise<RegionDoc[]>;
  listDueSettlementRegions(nowMs: number, limit: number): Promise<RegionDoc[]>;
  claimRegionSettlementLease(
    regionId: string,
    expectedNextSettleAt: number,
    nextSettleAt: number,
  ): Promise<boolean>;
  findSlotById(slotId: string): Promise<SlotDoc | null>;
  findSlotsByIds(slotIds: readonly string[]): Promise<SlotDoc[]>;
  listSlotsByRegion(regionId: string): Promise<SlotDoc[]>;
  listSlotsByCountry(countryId: string): Promise<SlotDoc[]>;
  findSlotsByCountryCoords(
    countryId: string,
    coords: readonly { gx: number; gy: number }[],
  ): Promise<SlotDoc[]>;
  findFreeSlotsOrdered(limit: number, afterOrderKey?: number): Promise<SlotDoc[]>;
  tryHoldSlot(input: {
    slotId: string;
    playerId: string;
    heldUntil: number;
    heldFor: SlotHoldReason;
    nowMs: number;
  }): Promise<boolean>;
  releaseSlotHold(slotId: string, playerId: string): Promise<void>;
  saveSlotTerrainSummary(slotId: string, summary: SlotTerrainUpdate): Promise<void>;
  markRegionOpen(regionId: string, openedAt: number, nextSettleAt?: number): Promise<void>;
  incrementRegionCityCount(regionId: string): Promise<RegionDoc | null>;
  decrementRegionCityCount(regionId: string): Promise<RegionDoc | null>;
  countRegionFreeSlots(regionId: string): Promise<number>;
  findRiverNetworkByCountry(countryId: string): Promise<RiverNetworkDoc | null>;
  findGatewayById(gatewayId: string): Promise<GatewayDoc | null>;
  findGatewaysBySlotId(slotId: string): Promise<GatewayDoc[]>;
  listGatewaysByCountry(countryId: string): Promise<GatewayDoc[]>;
  createSlotOffer(offer: SlotOfferDoc): Promise<SlotOfferDoc>;
  listPlayerSlotOffers(playerId: string): Promise<SlotOfferDoc[]>;
  updateSlotOffer(
    offerId: string,
    patch: Partial<Pick<SlotOfferDoc, 'offered_at' | 'chosen' | 'invalidated' | 'replaced_taken'>>,
  ): Promise<void>;
  findBorderPairsByIds(ids: readonly string[]): Promise<WorldBorderPairView[]>;
  purgePlayerSlotsAndOffers(playerId: string): Promise<void>;
  deleteExpiredSlotOffers(
    nowMs: number,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  clearExpiredSlotHolds(
    nowMs: number,
    limit: number,
  ): Promise<{ cleared: number; hasMore: boolean }>;
  listOccupiedSlotsPaginated(limit: number, afterId?: string): Promise<SlotDoc[]>;
  findInvitationByCode(code: string): Promise<InvitationDoc | null>;
  listActiveInvitationsByInviter(playerId: string, nowMs: number): Promise<InvitationDoc[]>;
  listActiveInvitationsByRegionSlots(
    slotIds: readonly string[],
    nowMs: number,
  ): Promise<InvitationDoc[]>;
  createInvitation(doc: InvitationDoc): Promise<boolean>;
  tryConsumeInvitation(code: string, usedBy: string, usedAt: number): Promise<boolean>;
  revokeInvitation(code: string): Promise<void>;
  listExpiredInvitations(nowMs: number, limit: number): Promise<InvitationDoc[]>;
  deleteInvitationByCode(code: string): Promise<void>;
  deleteExpiredInvitationsBatch(
    nowMs: number,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  releaseExpiredInviteSlotHolds(nowMs: number, limit: number): Promise<number>;
  releasePlayerInviteHolds(playerId: string): Promise<number>;
  findFriendship(playerA: string, playerB: string): Promise<FriendshipDoc | null>;
  listFriendshipsByPlayer(playerId: string, status?: FriendshipStatus): Promise<FriendshipDoc[]>;
  listFriendshipsWithTargets(
    playerId: string,
    targetIds: readonly string[],
  ): Promise<FriendshipDoc[]>;
  tryCreateFriendship(doc: FriendshipDoc): Promise<boolean>;
  tryUpdateFriendship(input: TryUpdateFriendshipInput): Promise<boolean>;
  reconcileSlotState(input: {
    slotId: string;
    expectedCityId: string;
    release: boolean;
  }): Promise<{ released: boolean }>;
}
