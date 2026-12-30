import type { AdCallbackHandler } from './handler/ad-callback';
import type { RateLimiter } from './handler/rate-limiter';
import { createRouter, type GameHandler } from './handler/router';
import {
  createCityService,
  type CityRepository,
  type CityService,
  type VerifiedDataStorage,
} from './modules/city';
import {
  createIdentityService,
  type ContentModerator,
  type IdentityRepository,
  type IdentityService,
  type OpenidHasher,
} from './modules/identity';
import {
  createOpsService,
  type JobQueueRepository,
  type MailRepository,
  type NotifyQuotaRepository,
  type OpsService,
  type OpsSwitchRepository,
  type TickOptions,
  type TickResult,
  type WeChatSubscribeSender,
} from './modules/ops';
import type { IdGenerator, OpenidCipher } from './modules/shared';
import { createTerrainService, type TerrainService, type TerrainStorage } from './modules/terrain';
import {
  createTradeService,
  type TradeAdCityPort,
  type TradeRepository,
  type TradeService,
  type TradeSettlementCityPort,
} from './modules/trade';
import { createWorldService, type WorldRepository, type WorldService } from './modules/world';

export interface AppDependencies {
  now: () => number;
  generateId: IdGenerator;
  hashOpenid: OpenidHasher;
  moderator: ContentModerator;
  identityRepository: IdentityRepository;
  terrainStorage: TerrainStorage;
  verifiedStorage: VerifiedDataStorage;
  worldRepository: WorldRepository;
  cityRepository: CityRepository;
  tradeRepository: TradeRepository;
  jobRepository: JobQueueRepository;
  switchRepository: OpsSwitchRepository;
  mailRepository?: MailRepository;
  notifyQuotaRepository?: NotifyQuotaRepository;
  subscribeSender?: WeChatSubscribeSender;
  openidCipher?: OpenidCipher;
  rateLimiter?: RateLimiter;
  conflictRetryDelayMs?: number;
  createAdCallback?: (deps: { trade: TradeService; now: () => number }) => AdCallbackHandler;
}

export interface GameApp {
  handle: GameHandler;
  handleAdCallback: AdCallbackHandler;
  runTick: (options?: TickOptions) => Promise<TickResult>;
  ops: OpsService;
  identity: IdentityService;
  terrain: TerrainService;
  world: WorldService;
  trade: TradeService;
  city: CityService;
}

function buildTickRunner(
  ops: OpsService,
  world: WorldService,
  city: CityService,
  trade: TradeService,
): GameApp['runTick'] {
  return (options: TickOptions = {}): Promise<TickResult> =>
    ops.runTick(options, {
      ensureInitialCountry: () => world.ensureInitialCountry(),
      runCityMoveIn: (cityId) => city.runCityMoveIn(cityId),
      runPrepareCountry: (countrySeq) => world.prepareCountry(countrySeq),
      runOpenRegionBatch: (regionId, batchSize) => world.runOpenRegionBatch(regionId, batchSize),
      runBorderDeadlinesTick: (input) => city.runBorderDeadlinesTick(input),
      runRegionSettlementsTick: (input) => trade.runDueRegionSettlements(input),
      runNationalAggregationTick: (input) => trade.runNationalAggregation(input),
      runPendingAdGrantsTick: (input) => trade.runStaleVerifiedAdGrantsTick(input),
      runDailyMaintenanceTrade: (input) => trade.runDailyMaintenanceTrade(input),
      runCityEnd: (cityId, endReason) => city.runCityEnd(cityId, endReason),
      loadHourlyNotificationWork: (nowMs) => city.loadHourlyNotificationWork(nowMs),
    });
}

function buildTradeCityPort(getCity: () => CityService | null): TradeSettlementCityPort {
  return {
    listCitySummariesByRegion: (regionId) =>
      getCity()?.listCitySummariesByRegion(regionId) ?? Promise.resolve([]),
    listBorderPairsByRegion: (regionId) =>
      getCity()?.listBorderPairsByRegion(regionId) ?? Promise.resolve([]),
    incrementCityTollPending: (cityId, deltaAmount, gameDate) =>
      getCity()?.incrementCityTollPending(cityId, deltaAmount, gameDate) ?? Promise.resolve(),
    countActiveCitiesWithForeignGateway: (regionIds) =>
      getCity()?.countActiveCitiesWithForeignGateway(regionIds) ?? Promise.resolve(0),
  };
}

function buildTradeAdCityPort(getCity: () => CityService | null): TradeAdCityPort {
  return {
    getCityAdInfo: (cityId) => getCity()?.getCityAdInfo(cityId) ?? Promise.resolve(null),
    findLatestHistoryCityName: (playerId) =>
      getCity()?.findLatestHistoryCityName(playerId) ?? Promise.resolve(null),
    hasActiveConstruction: (cityId, constructionId) =>
      getCity()?.hasActiveConstruction(cityId, constructionId) ?? Promise.resolve(false),
    getPlayerMailVersion: (cityId) => getCity()?.getPlayerMailVersion(cityId) ?? Promise.resolve(0),
    runCityEndFastPath: (cityId, endReason) =>
      getCity()?.runCityEndFastPath(cityId, endReason) ?? Promise.resolve(),
  };
}

const unconfiguredAdCallback: AdCallbackHandler = () =>
  Promise.resolve({
    statusCode: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    body: 'forbidden',
  });

function buildOpsService(deps: AppDependencies, getCity: () => CityService | null): OpsService {
  return createOpsService({
    now: deps.now,
    jobRepository: deps.jobRepository,
    switchRepository: deps.switchRepository,
    mailRepository: deps.mailRepository,
    notifyQuotaRepository: deps.notifyQuotaRepository,
    subscribeSender: deps.subscribeSender,
    openidCipher: deps.openidCipher,
    generateId: deps.generateId,
    getPlayerMailVersion: (cityId) => getCity()?.getPlayerMailVersion(cityId) ?? Promise.resolve(0),
    bumpPlayerMailVersion: (cityId) =>
      getCity()?.bumpPlayerMailVersion(cityId) ?? Promise.resolve(0),
  });
}

/** 组装全部领域模块与定时任务入口。云函数和内存后端共用这里，仅注入不同适配器。 */
export function createGameApp(deps: AppDependencies): GameApp {
  let cityRef: CityService | null = null;
  const getCity = () => cityRef;
  const ops = buildOpsService(deps, getCity);
  const identity = createIdentityService({
    repository: deps.identityRepository,
    hashOpenid: deps.hashOpenid,
    moderator: deps.moderator,
    generateId: deps.generateId,
    now: deps.now,
  });
  const terrain = createTerrainService(deps.terrainStorage);
  const world = createWorldService({
    repository: deps.worldRepository,
    terrain,
    generateId: deps.generateId,
    now: deps.now,
    lookupNeighbors: (cityIds) =>
      getCity()?.getNeighborCitySummaries(cityIds) ?? Promise.resolve(new Map()),
  });
  const trade = createTradeService({
    repository: deps.tradeRepository,
    now: deps.now,
    generateId: deps.generateId,
    world,
    city: buildTradeCityPort(getCity),
    adCity: buildTradeAdCityPort(getCity),
    adWorld: world,
    adOps: ops,
    adIdentity: identity,
  });
  const city = createCityService({
    repository: deps.cityRepository,
    verifiedStorage: deps.verifiedStorage,
    identity,
    world,
    terrain,
    ops,
    trade,
    generateId: deps.generateId,
    now: deps.now,
    conflictRetryDelayMs: deps.conflictRetryDelayMs,
  });
  cityRef = city;

  const handle = createRouter({ ops, identity, world, city, trade, rateLimiter: deps.rateLimiter });
  const handleAdCallback = deps.createAdCallback
    ? deps.createAdCallback({ trade, now: deps.now })
    : unconfiguredAdCallback;
  return {
    handle,
    handleAdCallback,
    runTick: buildTickRunner(ops, world, city, trade),
    ops,
    identity,
    terrain,
    world,
    trade,
    city,
  };
}
