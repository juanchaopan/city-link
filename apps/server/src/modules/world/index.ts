export type {
  BorderPortSideView,
  BorderPortView,
  CountryDoc,
  GatewayDoc,
  NewCountryBundle,
  RegionDoc,
  RegionState,
  RiverNetworkDoc,
  SlotDoc,
  SlotHoldReason,
  SlotOfferDoc,
  SlotTerrainUpdate,
  WorldBorderPairView,
  WorldRepository,
} from './repository/world-repository';
export { buildCountryBundle, computeNextRegionSettleAt } from './service/world-country';
export type {
  NeighborCityInfo,
  NeighborCityLookup,
  ValidOfferEntry,
} from './service/world-preview';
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
