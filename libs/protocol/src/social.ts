import { z } from 'zod';
import {
  climateSchema,
  cooldownDaysLeftSchema,
  edgeDirectionSchema,
  friendRelationStatusSchema,
  MAX_REQUEST_STRING_LENGTH,
  nameStatusSchema,
  nonNegIntSchema,
  requestEnvelopeSchema,
  requestIdSchema,
  shortTextSchema,
} from './base';
import { cityEndReasonSchema } from './my-city';
import {
  MAX_NEIGHBOR_TRUNK_LINES,
  MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
  neighborTrunkLineSchema,
} from './neighbors';

/** 邀请码长度下限（字符数）。 */
export const MIN_INVITE_CODE_LENGTH = 6;

/** 邀请码长度上限（字符数）。 */
export const MAX_INVITE_CODE_LENGTH = 32;

/** 参观快照临时下载链接的最大长度上限（容纳带签名的云存储临时 URL）。 */
export const MAX_VISIT_SNAPSHOT_URL_LENGTH = 2048;

const avatarIdSchema = z.number().int().min(1).max(12);
const cityLevelSchema = z.number().int().min(1).max(10);
const slotCoordSchema = z.number().int().min(0).max(3);

/** 邀请卡片携带的 URL 安全短码（6–32 位字母数字、下划线或短横线）。 */
export const inviteCodeSchema = z
  .string()
  .min(MIN_INVITE_CODE_LENGTH)
  .max(MAX_INVITE_CODE_LENGTH)
  .regex(/^[A-Za-z0-9_-]{6,32}$/);
export type InviteCode = z.infer<typeof inviteCodeSchema>;

/** 参观模式：灰色浏览（grey）、好友彩色实地参观（full）与历史城市参观（history）。 */
export const visitModeSchema = z.enum(['grey', 'full', 'history']);
export type VisitMode = z.infer<typeof visitModeSchema>;

/** 地区地图外侧跨区口岸可邀请空位的相对方向。 */
export const crossRegionDirectionSchema = z.enum(['north', 'south', 'east', 'west']);
export type CrossRegionDirection = z.infer<typeof crossRegionDirectionSchema>;

/** 携带邀请码调用 enter 后的服务端处理结果状态。 */
export const inviteOutcomeStatusSchema = z.enum([
  'reserved',
  'slot_taken',
  'expired_or_invalid',
  'friend_requested',
  'already_friends',
  'self_invite',
  'cooldown',
]);
export type InviteOutcomeStatus = z.infer<typeof inviteOutcomeStatusSchema>;

/** 携带邀请码进入游戏时的邀请判定结果，不含微信头像昵称或私有数据。 */
export const inviteOutcomeSchema = z.object({
  status: inviteOutcomeStatusSchema,
  inviterPlayerId: shortTextSchema.optional(),
  inviterDisplayName: z.string().min(1).max(MAX_REQUEST_STRING_LENGTH).optional(),
  inviterAvatarId: avatarIdSchema.optional(),
  targetSlotId: shortTextSchema.optional(),
  inviteCode: inviteCodeSchema.optional(),
  cooldownDaysLeft: cooldownDaysLeftSchema.optional(),
});
export type InviteOutcome = z.infer<typeof inviteOutcomeSchema>;

/** 好友当前在用城市的公开摘要（不含资金、库存或微信身份信息）。 */
export const friendCurrentCitySchema = z.object({
  cityId: shortTextSchema,
  name: z.string().min(1),
  nameStatus: nameStatusSchema,
  level: cityLevelSchema,
  population: nonNegIntSchema,
  regionId: shortTextSchema,
  regionName: z.string().min(1),
  climate: climateSchema.optional(),
  syncSeq: nonNegIntSchema,
  hasVisitSnapshot: z.boolean(),
  terrainFileId: z.string().min(1),
  terrainCacheKey: z.string().min(1),
  terrainVersion: z.number().int().positive(),
});
export type FriendCurrentCity = z.infer<typeof friendCurrentCitySchema>;

/** 好友未删除历史城市的公开摘要（不含资金、库存或微信身份信息）。 */
export const friendHistoryCitySchema = z.object({
  cityId: shortTextSchema,
  name: z.string().min(1),
  nameStatus: nameStatusSchema,
  level: cityLevelSchema,
  population: nonNegIntSchema,
  endedAt: nonNegIntSchema,
  endReason: cityEndReasonSchema,
  regionName: z.string().min(1),
  climate: climateSchema,
  syncSeq: nonNegIntSchema.optional(),
  hasVisitSnapshot: z.boolean(),
  terrainFileId: z.string().min(1),
  terrainCacheKey: z.string().min(1),
  terrainVersion: z.number().int().positive(),
});
export type FriendHistoryCity = z.infer<typeof friendHistoryCitySchema>;

/** 好友列表与地区地图好友条中的单个好友公开摘要。 */
export const friendSummarySchema = z.object({
  playerId: shortTextSchema,
  nickname: z.string().nullable(),
  avatarId: avatarIdSchema,
  currentCity: friendCurrentCitySchema.optional(),
  historyCities: z.array(friendHistoryCitySchema),
});
export type FriendSummary = z.infer<typeof friendSummarySchema>;

/** 地区地图顶栏所需的地区与国家公开元数据。 */
export const regionMapMetaSchema = z.object({
  id: shortTextSchema,
  name: z.string().min(1),
  climate: climateSchema,
  countryId: shortTextSchema,
  countryName: z.string().min(1),
});
export type RegionMapMeta = z.infer<typeof regionMapMetaSchema>;

/** 地区地图单格上的城市公开展示信息与好友关系状态。 */
export const regionMapSlotCitySchema = z.object({
  cityId: shortTextSchema,
  playerId: shortTextSchema,
  name: z.string().min(1),
  nameStatus: nameStatusSchema,
  ownerNickname: z.string().nullable(),
  avatarId: avatarIdSchema,
  level: cityLevelSchema,
  protectedUntil: nonNegIntSchema,
  friendStatus: friendRelationStatusSchema,
  friendCooldownDaysLeft: cooldownDaysLeftSchema.optional(),
});
export type RegionMapSlotCity = z.infer<typeof regionMapSlotCitySchema>;

/** 地区地图空位上的邀请留位占位态；仅本人发出的留位携带可复用邀请码。 */
export const regionMapInviteHoldSchema = z.object({
  isSelf: z.boolean(),
  expiresAt: nonNegIntSchema,
  code: inviteCodeSchema.optional(),
});
export type RegionMapInviteHold = z.infer<typeof regionMapInviteHoldSchema>;

/** 地区地图 4×4 网格中的单个位置数据。 */
export const regionMapSlotSchema = z.object({
  slotId: shortTextSchema,
  x: slotCoordSchema,
  y: slotCoordSchema,
  seq: z.number().int().min(1).max(16),
  coastal: z.boolean(),
  gateway: z.boolean(),
  edge: z.array(edgeDirectionSchema),
  riverEdges: z.array(edgeDirectionSchema),
  terrainScore: nonNegIntSchema,
  hasMountain: z.boolean().optional(),
  hasForest: z.boolean().optional(),
  hasNavigableRiver: z.boolean().optional(),
  city: regionMapSlotCitySchema.optional(),
  inviteHold: regionMapInviteHoldSchema.optional(),
  canInvite: z.boolean(),
  isSelf: z.boolean(),
});
export type RegionMapSlot = z.infer<typeof regionMapSlotSchema>;

/** 玩家位于陆路口岸时，对面已开放地区口岸的可邀请或已留位跨区格。 */
export const crossRegionInviteSlotSchema = z.object({
  direction: crossRegionDirectionSchema,
  slotId: shortTextSchema,
  regionId: shortTextSchema,
  regionName: z.string().min(1).optional(),
  anchorSlotId: shortTextSchema.optional(),
  canInvite: z.boolean(),
  inviteHold: regionMapInviteHoldSchema.optional(),
});
export type CrossRegionInviteSlot = z.infer<typeof crossRegionInviteSlotSchema>;

/** 地区地图内槽位之间的连通线类型：已双侧接通的高速、铁路与穿区河网。 */
export const regionMapLinkKindSchema = z.enum(['highway', 'rail', 'river']);
export type RegionMapLinkKind = z.infer<typeof regionMapLinkKindSchema>;

/** 地区地图内一对相邻槽位的连通关系。 */
export const regionMapLinkSchema = z.object({
  kind: regionMapLinkKindSchema,
  fromSlotId: shortTextSchema,
  toSlotId: shortTextSchema,
});
export type RegionMapLink = z.infer<typeof regionMapLinkSchema>;

/** 拉取地区地图（4×4 位置、连通线、跨区邀请口岸与好友条）请求。 */
export const worldRegionMapRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('world.regionMap'),
  regionId: shortTextSchema.optional(),
});
export type WorldRegionMapRequest = z.infer<typeof worldRegionMapRequestSchema>;

/** 地区地图响应。 */
export const worldRegionMapResultSchema = z.object({
  serverTime: nonNegIntSchema,
  region: regionMapMetaSchema,
  slots: z.array(regionMapSlotSchema).length(16),
  crossRegionInviteSlots: z.array(crossRegionInviteSlotSchema).max(4),
  links: z.array(regionMapLinkSchema),
  activeHoldCount: nonNegIntSchema,
  maxHoldCount: z.number().int().positive(),
  friends: z.array(friendSummarySchema),
});
export type WorldRegionMapResult = z.infer<typeof worldRegionMapResultSchema>;

/** 全国地图顶部的国家公开元数据。 */
export const countryMapMetaSchema = z.object({
  id: shortTextSchema,
  seq: z.number().int().positive(),
  name: z.string().min(1),
});
export type CountryMapMeta = z.infer<typeof countryMapMetaSchema>;

/** 全国地图中单个已开放地区的展示信息。 */
export const countryMapRegionSchema = z.object({
  id: shortTextSchema,
  seq: z.number().int().positive(),
  name: z.string().min(1),
  climate: climateSchema,
  gridX: z.number().int(),
  gridY: z.number().int(),
  cityCount: z.number().int().min(0).max(16),
  isSelfRegion: z.boolean(),
  coastalEdges: z.array(edgeDirectionSchema),
});
export type CountryMapRegion = z.infer<typeof countryMapRegionSchema>;

/** 全国地图中两个相邻已开放地区共享边上的陆路口岸。 */
export const countryMapGatewaySchema = z.object({
  fromRegionId: shortTextSchema,
  toRegionId: shortTextSchema,
  edge: edgeDirectionSchema,
  fromGridX: z.number().int(),
  fromGridY: z.number().int(),
  toGridX: z.number().int(),
  toGridY: z.number().int(),
});
export type CountryMapGateway = z.infer<typeof countryMapGatewaySchema>;

/** 全国地图按地区坐标组织的河网线段。 */
export const countryMapRiverSegmentSchema = z.object({
  fromX: z.number(),
  fromY: z.number(),
  toX: z.number(),
  toY: z.number(),
  fromRegionId: shortTextSchema.optional(),
  toRegionId: shortTextSchema.optional(),
});
export type CountryMapRiverSegment = z.infer<typeof countryMapRiverSegmentSchema>;

/** 拉取全国地图（已开放地区、跨区口岸与河网）请求。 */
export const worldCountryMapRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('world.countryMap'),
});
export type WorldCountryMapRequest = z.infer<typeof worldCountryMapRequestSchema>;

/** 全国地图响应。 */
export const worldCountryMapResultSchema = z.object({
  serverTime: nonNegIntSchema,
  country: countryMapMetaSchema,
  regions: z.array(countryMapRegionSchema),
  gateways: z.array(countryMapGatewaySchema),
  riverPaths: z.array(countryMapRiverSegmentSchema),
  hasCoast: z.boolean(),
});
export type WorldCountryMapResult = z.infer<typeof worldCountryMapResultSchema>;

/** 为紧挨本城的指定空位（或系统按 order_key 选出的空位）创建或复用 3 天邀请留位请求。 */
export const inviteCreateRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('invite.create'),
  targetSlotId: shortTextSchema.optional(),
});
export type InviteCreateRequest = z.infer<typeof inviteCreateRequestSchema>;

/** 创建或复用邀请留位响应。 */
export const inviteCreateResultSchema = z.object({
  serverTime: nonNegIntSchema,
  code: inviteCodeSchema,
  targetSlotId: shortTextSchema,
  expiresAt: nonNegIntSchema,
  shareTitle: z.string().min(1).max(MAX_REQUEST_STRING_LENGTH),
  activeHoldCount: nonNegIntSchema,
  maxHoldCount: z.number().int().positive(),
  reused: z.boolean(),
});
export type InviteCreateResult = z.infer<typeof inviteCreateResultSchema>;

/** 向目标玩家发起好友申请请求。 */
export const friendRequestRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('friend.request'),
  targetPlayerId: shortTextSchema,
});
export type FriendRequestRequest = z.infer<typeof friendRequestRequestSchema>;

/** 发起好友申请响应（支持互发申请自动通过与幂等返回）。 */
export const friendRequestResultSchema = z.object({
  serverTime: nonNegIntSchema,
  friendStatus: friendRelationStatusSchema,
  cooldownDaysLeft: cooldownDaysLeftSchema.optional(),
});
export type FriendRequestResult = z.infer<typeof friendRequestResultSchema>;

/** 同意或拒绝好友申请请求。 */
export const friendRespondRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('friend.respond'),
  requesterPlayerId: shortTextSchema,
  accept: z.boolean(),
  mailId: requestIdSchema.optional(),
});
export type FriendRespondRequest = z.infer<typeof friendRespondRequestSchema>;

/** 审批好友申请响应。 */
export const friendRespondResultSchema = z.object({
  serverTime: nonNegIntSchema,
  friendStatus: friendRelationStatusSchema,
  mailVersion: nonNegIntSchema,
});
export type FriendRespondResult = z.infer<typeof friendRespondResultSchema>;

/** 拉取全部好友列表及其当前/历史城市公开摘要请求。 */
export const friendListRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('friend.list'),
});
export type FriendListRequest = z.infer<typeof friendListRequestSchema>;

/** 好友列表响应。 */
export const friendListResultSchema = z.object({
  serverTime: nonNegIntSchema,
  friends: z.array(friendSummarySchema),
});
export type FriendListResult = z.infer<typeof friendListResultSchema>;

/** 请求参观指定城市（灰色浏览、好友彩色实地参观或历史城参观）。 */
export const cityVisitRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.visit'),
  cityId: shortTextSchema,
  mode: visitModeSchema,
});
export type CityVisitRequest = z.infer<typeof cityVisitRequestSchema>;

/** 城市参观响应；灰色浏览仅返干线不返参观快照链接，全模式均严禁返回资金或库存。 */
export const cityVisitResultSchema = z
  .object({
    serverTime: nonNegIntSchema,
    mode: visitModeSchema,
    cityId: shortTextSchema,
    playerId: shortTextSchema,
    cityName: z.string().min(1),
    cityNameStatus: nameStatusSchema,
    ownerNickname: z.string().nullable(),
    ownerAvatarId: avatarIdSchema,
    level: cityLevelSchema,
    regionId: shortTextSchema,
    regionName: z.string().min(1),
    climate: climateSchema,
    syncSeq: nonNegIntSchema,
    terrainFileId: z.string().min(1),
    terrainCacheKey: z.string().min(1),
    terrainVersion: z.number().int().positive(),
    protectedUntil: nonNegIntSchema.optional(),
    friendStatus: friendRelationStatusSchema,
    friendCooldownDaysLeft: cooldownDaysLeftSchema.optional(),
    endedAt: nonNegIntSchema.optional(),
    endReason: cityEndReasonSchema.optional(),
    trunkLines: z.array(neighborTrunkLineSchema).max(MAX_NEIGHBOR_TRUNK_LINES).optional(),
    visitSnapshotUrl: z.string().min(1).max(MAX_VISIT_SNAPSHOT_URL_LENGTH).nullable().optional(),
  })
  .refine(
    (res) =>
      res.trunkLines === undefined ||
      res.trunkLines.reduce((total, line) => total + line.points.length, 0) <=
        MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
    {
      error: `单城干线总点数不能超过 ${String(MAX_NEIGHBOR_TRUNK_TOTAL_POINTS)}`,
    },
  )
  .refine(
    (res) =>
      res.mode !== 'grey' || res.visitSnapshotUrl === undefined || res.visitSnapshotUrl === null,
    {
      error: '灰色浏览模式不能返回参观快照临时链接',
    },
  );
export type CityVisitResult = z.infer<typeof cityVisitResultSchema>;
