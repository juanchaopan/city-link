import type {
  BorderPairDoc,
  CityDoc,
  CityInboxDoc,
  CitySnapshotDoc,
  CitySummaryDoc,
  MailDoc,
  RegionResultDoc,
  SyncAuditDoc,
} from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import type { JobDoc, OpsSwitchDoc } from '../../modules/ops/repository/ops-repository';
import type {
  AdGrantDoc,
  CreditCounterDoc,
  CreditDoc,
  FreeGrantDoc,
  OfflineClaimDoc,
} from '../../modules/trade/repository/trade-repository';
import type {
  CountryDoc,
  GatewayDoc,
  RegionDoc,
  RiverNetworkDoc,
  SlotDoc,
  SlotOfferDoc,
} from '../../modules/world/repository/world-repository';

/** 进程内全集合存储，用于浏览器开发后端与单元测试模拟多集合原子事务。 */
export interface MemoryDatabase {
  playerOpenids: Map<string, string>;
  players: Map<string, PlayerDoc>;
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
  offlineClaims: Map<string, OfflineClaimDoc>;
  adGrants: Map<string, AdGrantDoc>;
  freeGrants: Map<string, FreeGrantDoc>;
  citySnapshots: Map<string, CitySnapshotDoc>;
  borderPairs: Map<string, BorderPairDoc>;
  mails: Map<string, MailDoc>;
  syncAudits: Map<string, SyncAuditDoc>;
  regionResults: Map<string, RegionResultDoc>;
  jobs: Map<string, JobDoc>;
  opsSwitches: Map<string, OpsSwitchDoc>;
  terrainFiles: Map<string, Uint8Array>;
  verifiedFiles: Map<string, Uint8Array>;
}

/** 创建全新的隔离内存数据库实例。 */
export function createMemoryDatabase(): MemoryDatabase {
  return {
    playerOpenids: new Map(),
    players: new Map(),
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
    offlineClaims: new Map(),
    adGrants: new Map(),
    freeGrants: new Map(),
    citySnapshots: new Map(),
    borderPairs: new Map(),
    mails: new Map(),
    syncAudits: new Map(),
    regionResults: new Map(),
    jobs: new Map(),
    opsSwitches: new Map(),
    terrainFiles: new Map(),
    verifiedFiles: new Map(),
  };
}

/** 深拷贝普通 JSON 文档，防止调用方意外篡改内存表内对象。 */
export function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}
