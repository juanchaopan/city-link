import type {
  AdGrantDoc,
  OfflineClaimDoc,
  RewardDoc,
  TradeRepository,
} from '../modules/trade/repository/trade-repository';

/** 契约测试操作一套 trade 仓储所需的入口：造数据、看结果，两套适配器各实现一份。 */
export interface TradeAdContractHarness {
  repo: TradeRepository;
  seedPlayerAndCity(params: {
    playerId: string;
    cityId: string;
    status?: 'active' | 'ending' | 'history';
    syncSeq?: number;
    mailVersion?: number;
    population?: number;
    summaryPopulation?: number;
    /** 城市登记的最近一张离线记录；不给时城市文档里没有这个字段。 */
    lastOfflineClaimId?: string;
  }): void;
  getCityEndSnapshot?(cityId: string): {
    status: string;
    syncSeq: number;
    endReason: string | null;
    endedAt: number | null;
    endStep: number | undefined;
    population: number | undefined;
    summaryEnded: boolean | undefined;
  } | null;
  seedRewardAndMail(params: {
    mailId: string;
    playerId: string;
    cityId: string;
    level: number;
    money: number;
    claimedAt?: number | null;
    doubled?: boolean;
  }): void;
  seedOfflineClaim(claim: OfflineClaimDoc): void;
  getCreditCount(cityId: string): number;
  getReward(mailId: string): RewardDoc | null;
  getOfflineClaim(id: string): OfflineClaimDoc | null;
  seedDoneCityEndJob(cityId: string): void;
  getJobState(jobId: string): { state: string; payload: Record<string, unknown> } | null;
}

export function makePendingGrant(overrides: Partial<AdGrantDoc> & { id: string }): AdGrantDoc {
  return {
    player_id: 'p1',
    city_id: 'p1_1',
    purpose: 'video_money',
    target_id: 'p1_1',
    state: 'pending',
    transaction_id: null,
    shown_at: 1_000,
    verified_at: null,
    executed_at: null,
    result: null,
    ...overrides,
  };
}

/** 离开 720 个游戏小时的离线记录，还能延长 240 个游戏小时。 */
export function makeOfflineClaim(overrides: Partial<OfflineClaimDoc> = {}): OfflineClaimDoc {
  const fromTime = 1_700_000_000_000;
  return {
    id: 'p1_1_1700000000000',
    city_id: 'p1_1',
    from_time: fromTime,
    to_time: fromTime + 720 * 60_000,
    cap_hours: 480,
    extra_hours: 0,
    tax_rate_by_class: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    tax_by_class: { residential: 48_000, commercial: 24_000, industrial: 12_000, agricultural: 0 },
    maintenance: 10_000,
    tolls_shown: 0,
    doubled: false,
    extended: false,
    claimed_at: null,
    ...overrides,
  };
}
