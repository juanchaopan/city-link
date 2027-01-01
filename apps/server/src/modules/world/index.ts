export type {
  BorderPortSideView,
  BorderPortView,
  CountryDoc,
  FriendshipDoc,
  FriendshipSource,
  FriendshipStatus,
  GatewayDoc,
  InvitationDoc,
  NewCountryBundle,
  RegionDoc,
  RegionState,
  RiverNetworkDoc,
  SlotDoc,
  SlotHoldReason,
  SlotOfferDoc,
  SlotTerrainUpdate,
  TryUpdateFriendshipInput,
  WorldBorderPairView,
  WorldRepository,
} from './repository/world-repository';
export { buildCountryBundle, computeNextRegionSettleAt } from './service/world-country';
export type { EvaluateInviteOnEnterResult } from './service/world-invite';
export type {
  ActiveInviteHoldEntry,
  NeighborCityInfo,
  NeighborCityLookup,
  PlayerHoldCountSummary,
  ValidOfferEntry,
} from './service/world-preview';
export type {
  FriendRelationView,
  WorldSocialBorderPairRecord,
  WorldSocialCityRecord,
  WorldSocialPlayerRecord,
  WorldSocialPorts,
  WorldSocialSnapshotRecord,
} from './service/world-social-helpers';
export {
  createWorldService,
  resolveAdjacentSlotEdge,
  type EnsureCountryResult,
  type OnCityCreatedInput,
  type OnCityCreatedResult,
  type OpenRegionBatchResult,
  type PreviewSlotInput,
  type RegionNeighborSlot,
  type RerollSlotInput,
  type SelectSlotInput,
  type SlotContext,
  type WorldPlayerContext,
  type WorldService,
  type WorldServiceDependencies,
} from './service/world-service';
