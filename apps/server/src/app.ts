import {
  runAccountDeleteFastPath,
  runAccountDeleteJob,
  type AccountDeleteOrchestratorDeps,
} from './app-account-delete';
import { runDailyMaintenanceJob } from './app-maintenance';
import { collectDailyHumanCostMetrics, collectOverdueRegionsForAlert } from './app-ops-collectors';
import type { AdCallbackHandler } from './handler/ad-callback';
import { createAdminAuthVerifier } from './handler/admin-auth';
import {
  createAdminRouter,
  type AdminHandler,
  type AdminHttpHandler,
} from './handler/admin-router';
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
  type AlertNotifier,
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
import {
  createWorldService,
  type WorldRepository,
  type WorldService,
  type WorldSocialPorts,
} from './modules/world';

export interface AppDependencies {
  now: () => number;
  generateId: IdGenerator;
  generateInviteCode?: IdGenerator;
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
  alertNotifier?: AlertNotifier;
  getAdminHmacSecret?: () => string;
  openidCipher?: OpenidCipher;
  rateLimiter?: RateLimiter;
  conflictRetryDelayMs?: number;
  createAdCallback?: (deps: { trade: TradeService; now: () => number }) => AdCallbackHandler;
}

export interface GameApp {
  handle: GameHandler;
  handleAdmin: AdminHandler;
  handleAdminHttp: AdminHttpHandler;
  handleAdCallback: AdCallbackHandler;
  runTick: (options?: TickOptions) => Promise<TickResult>;
  ops: OpsService;
  identity: IdentityService;
  terrain: TerrainService;
  world: WorldService;
  trade: TradeService;
  city: CityService;
}

function buildTickRunner(deps: AccountDeleteOrchestratorDeps): GameApp['runTick'] {
  const { ops, world, city, trade } = deps;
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
      runDailyMaintenance: (input) => runDailyMaintenanceJob(deps, input),
      runDailyMaintenanceTrade: (input) => trade.runDailyMaintenanceTrade(input),
      runCityEnd: (cityId, endReason, budgetDeadlineMs) =>
        city.runCityEnd(cityId, endReason, budgetDeadlineMs),
      runAccountDelete: (input) => runAccountDeleteJob(deps, input),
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

function buildOpsService(
  deps: AppDependencies,
  getCity: () => CityService | null,
  getIdentity: () => IdentityService | null,
  getWorld: () => WorldService | null,
): OpsService {
  return createOpsService({
    now: deps.now,
    jobRepository: deps.jobRepository,
    switchRepository: deps.switchRepository,
    mailRepository: deps.mailRepository,
    notifyQuotaRepository: deps.notifyQuotaRepository,
    subscribeSender: deps.subscribeSender,
    alertNotifier: deps.alertNotifier,
    openidCipher: deps.openidCipher,
    generateId: deps.generateId,
    getPlayerMailVersion: (cityId) => getCity()?.getPlayerMailVersion(cityId) ?? Promise.resolve(0),
    bumpPlayerMailVersion: (cityId) =>
      getCity()?.bumpPlayerMailVersion(cityId) ?? Promise.resolve(0),
    loadDailyHumanCostMetrics: (input) => {
      const identity = getIdentity();
      const city = getCity();
      if (!identity || !city) {
        return Promise.resolve({
          humanDau: 0,
          humanActiveCities: 0,
          humanSyncCount: 0,
          activeRegions: 0,
        });
      }
      return collectDailyHumanCostMetrics({ identity, city }, input);
    },
    loadOverdueRegionsForAlert: (input) => {
      const world = getWorld();
      const city = getCity();
      if (!world || !city) return Promise.resolve([]);
      return collectOverdueRegionsForAlert({ world, city }, input);
    },
  });
}

function buildIdentityService(
  deps: AppDependencies,
  getCity: () => CityService | null,
  getOrchestrator: () => AccountDeleteOrchestratorDeps | null,
): IdentityService {
  return createIdentityService({
    repository: deps.identityRepository,
    hashOpenid: deps.hashOpenid,
    moderator: deps.moderator,
    generateId: deps.generateId,
    now: deps.now,
    onAvatarUpdated: (cityId, avatarId) =>
      getCity()?.updateCitySnapshotAvatar(cityId, avatarId) ?? Promise.resolve(),
    onAccountDeleteStarted: (input) => {
      const orchestrator = getOrchestrator();
      return orchestrator ? runAccountDeleteFastPath(orchestrator, input) : Promise.resolve();
    },
  });
}

function buildWorldSocialPorts(
  identity: IdentityService,
  ops: OpsService,
  getCity: () => CityService | null,
): WorldSocialPorts {
  return {
    findPlayerById: (playerId) => identity.findPlayerById(playerId),
    findPlayersByIds: (playerIds) => identity.findPlayersByIds(playerIds),
    findCityById: (cityId) => getCity()?.findCityById(cityId) ?? Promise.resolve(null),
    listCitiesByRegion: (regionId) =>
      getCity()?.listCitiesByRegion(regionId) ?? Promise.resolve([]),
    listCitiesByPlayerIds: (playerIds) =>
      getCity()?.listCitiesByPlayerIds(playerIds) ?? Promise.resolve([]),
    listBorderPairsByRegion: (regionId) =>
      getCity()?.listBorderPairsByRegion(regionId) ?? Promise.resolve([]),
    upsertFriendRequestMail: (doc) => ops.upsertFriendRequestMail(doc),
    resolveMailById: (mailId, playerId, resolvedAt, expiresAt, options) =>
      ops.resolveMailById(mailId, playerId, resolvedAt, expiresAt, options),
    bumpPlayerMailVersion: (cityId) =>
      getCity()?.bumpPlayerMailVersion(cityId) ?? Promise.resolve(0),
    getPlayerMailVersion: (cityId) => getCity()?.getPlayerMailVersion(cityId) ?? Promise.resolve(0),
  };
}

function buildDomainServices(
  deps: AppDependencies,
  getCity: () => CityService | null,
  getOrchestrator: () => AccountDeleteOrchestratorDeps | null,
) {
  let identityRef: IdentityService | null = null;
  let worldRef: WorldService | null = null;
  const ops = buildOpsService(
    deps,
    getCity,
    () => identityRef,
    () => worldRef,
  );
  const identity = buildIdentityService(deps, getCity, getOrchestrator);
  identityRef = identity;
  const terrain = createTerrainService(deps.terrainStorage);
  const world = createWorldService({
    repository: deps.worldRepository,
    terrain,
    generateId: deps.generateId,
    generateInviteCode: deps.generateInviteCode,
    now: deps.now,
    lookupNeighbors: (cityIds) =>
      getCity()?.getNeighborCitySummaries(cityIds) ?? Promise.resolve(new Map()),
    socialPorts: buildWorldSocialPorts(identity, ops, getCity),
  });
  worldRef = world;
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
  return { ops, identity, terrain, world, trade, city };
}

/** 组装全部领域模块与定时任务入口。云函数和内存后端共用这里，仅注入不同适配器。 */
export function createGameApp(deps: AppDependencies): GameApp {
  let cityRef: CityService | null = null;
  let orchestratorRef: AccountDeleteOrchestratorDeps | null = null;
  const services = buildDomainServices(
    deps,
    () => cityRef,
    () => orchestratorRef,
  );
  cityRef = services.city;
  const orchestratorDeps: AccountDeleteOrchestratorDeps = {
    identity: services.identity,
    city: services.city,
    world: services.world,
    trade: services.trade,
    ops: services.ops,
    now: deps.now,
  };
  orchestratorRef = orchestratorDeps;
  const adminRouter = createAdminRouter({
    ops: services.ops,
    verifier: createAdminAuthVerifier({
      getSecret: deps.getAdminHmacSecret ?? (() => ''),
    }),
    now: deps.now,
  });
  return {
    handle: createRouter({
      ops: services.ops,
      identity: services.identity,
      world: services.world,
      city: services.city,
      trade: services.trade,
      rateLimiter: deps.rateLimiter,
    }),
    handleAdmin: adminRouter.handleAdmin,
    handleAdminHttp: adminRouter.handleAdminHttp,
    handleAdCallback: deps.createAdCallback
      ? deps.createAdCallback({ trade: services.trade, now: deps.now })
      : unconfiguredAdCallback,
    runTick: buildTickRunner(orchestratorDeps),
    ...services,
  };
}
