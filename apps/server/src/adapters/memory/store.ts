import type {
  BorderPairDoc,
  CityDoc,
  CityInboxDoc,
  CitySnapshotDoc,
  CitySummaryDoc,
  MailDoc as CityMailDoc,
  SyncAuditDoc,
} from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import type {
  JobDoc,
  MailDoc as OpsMailDoc,
  NotifyQuotaDoc,
  OpsSwitchDoc,
} from '../../modules/ops/repository/ops-repository';
import type {
  AdGrantDoc,
  CreditCounterDoc,
  CreditDoc,
  ForeignMarketDoc,
  FreeGrantDoc,
  NationalDemandDoc,
  OfflineClaimDoc,
  RegionResultDoc,
  RewardDoc,
} from '../../modules/trade/repository/trade-repository';
import type {
  CountryDoc,
  GatewayDoc,
  RegionDoc,
  RiverNetworkDoc,
  SlotDoc,
  SlotOfferDoc,
} from '../../modules/world/repository/world-repository';

/** 内存库里 mail 集合兼容 ops 站内信与城际线头/入住信两种写入来源。 */
export type StoredMemoryMailDoc = OpsMailDoc | CityMailDoc;

/** 内存库中可选社交集合（friendship / invitation）的通用记录形态。 */
export interface StoredSocialRecord {
  id: string;
  player_a?: string;
  player_b?: string;
  inviter_player_id?: string;
  used_by?: string | null;
  [key: string]: unknown;
}

/** 进程内全集合存储，用于浏览器开发后端与单元测试模拟多集合原子事务。 */
export interface MemoryDatabase {
  playerOpenids: Map<string, string>;
  players: Map<string, PlayerDoc>;
  friendships: Map<string, StoredSocialRecord>;
  invitations: Map<string, StoredSocialRecord>;
  countries: Map<string, CountryDoc>;
  regions: Map<string, RegionDoc>;
  slots: Map<string, SlotDoc>;
  gateways: Map<string, GatewayDoc>;
  riverNetworks: Map<string, RiverNetworkDoc>;
  slotOffers: Map<string, SlotOfferDoc>;
  cities: Map<string, CityDoc>;
  citySummaries: Map<string, CitySummaryDoc>;
  cityInboxes: Map<string, CityInboxDoc>;
  creditCounters: Map<string, CreditCounterDoc>;
  credits: Map<string, CreditDoc>;
  rewards: Map<string, RewardDoc>;
  offlineClaims: Map<string, OfflineClaimDoc>;
  adGrants: Map<string, AdGrantDoc>;
  freeGrants: Map<string, FreeGrantDoc>;
  citySnapshots: Map<string, CitySnapshotDoc>;
  borderPairs: Map<string, BorderPairDoc>;
  mails: Map<string, StoredMemoryMailDoc>;
  syncAudits: Map<string, SyncAuditDoc>;
  regionResults: Map<string, RegionResultDoc>;
  nationalDemands: Map<string, NationalDemandDoc>;
  foreignMarkets: Map<string, ForeignMarketDoc>;
  jobs: Map<string, JobDoc>;
  opsSwitches: Map<string, OpsSwitchDoc>;
  notifyQuotas: Map<string, NotifyQuotaDoc>;
  terrainFiles: Map<string, Uint8Array>;
  verifiedFiles: Map<string, Uint8Array>;
}

/** 创建全新的隔离内存数据库实例。 */
export function createMemoryDatabase(): MemoryDatabase {
  return {
    playerOpenids: new Map(),
    players: new Map(),
    friendships: new Map(),
    invitations: new Map(),
    countries: new Map(),
    regions: new Map(),
    slots: new Map(),
    gateways: new Map(),
    riverNetworks: new Map(),
    slotOffers: new Map(),
    cities: new Map(),
    citySummaries: new Map(),
    cityInboxes: new Map(),
    creditCounters: new Map(),
    credits: new Map(),
    rewards: new Map(),
    offlineClaims: new Map(),
    adGrants: new Map(),
    freeGrants: new Map(),
    citySnapshots: new Map(),
    borderPairs: new Map(),
    mails: new Map(),
    syncAudits: new Map(),
    regionResults: new Map(),
    nationalDemands: new Map(),
    foreignMarkets: new Map(),
    jobs: new Map(),
    opsSwitches: new Map(),
    notifyQuotas: new Map(),
    terrainFiles: new Map(),
    verifiedFiles: new Map(),
  };
}

/** 深拷贝普通 JSON 文档，防止调用方意外篡改内存表内对象。 */
export function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

/** 按 UTF-16 码点确定性升序比较文档 id，与云数据库 `_id` 游标分页序一致。 */
export function compareByIdAsc(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
