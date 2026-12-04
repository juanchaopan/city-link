import { createRouter, type GameHandler } from './handler/router';
import { createCityService, type CityRepository, type CityService } from './modules/city';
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
  type OpsService,
  type OpsSwitchRepository,
  type TickOptions,
  type TickResult,
} from './modules/ops';
import type { IdGenerator } from './modules/shared';
import { createTerrainService, type TerrainService, type TerrainStorage } from './modules/terrain';
import { createWorldService, type WorldRepository, type WorldService } from './modules/world';

export interface AppDependencies {
  now: () => number;
  generateId: IdGenerator;
  hashOpenid: OpenidHasher;
  moderator: ContentModerator;
  identityRepository: IdentityRepository;
  terrainStorage: TerrainStorage;
  worldRepository: WorldRepository;
  cityRepository: CityRepository;
  jobRepository: JobQueueRepository;
  switchRepository: OpsSwitchRepository;
}

export interface GameApp {
  handle: GameHandler;
  runTick: (options?: TickOptions) => Promise<TickResult>;
  ops: OpsService;
  identity: IdentityService;
  terrain: TerrainService;
  world: WorldService;
  city: CityService;
}

/** 组装全部领域模块与定时任务入口。云函数和内存后端共用这里，仅注入不同适配器。 */
export function createGameApp(deps: AppDependencies): GameApp {
  const ops = createOpsService({
    now: deps.now,
    jobRepository: deps.jobRepository,
    switchRepository: deps.switchRepository,
    generateId: deps.generateId,
  });

  const identity = createIdentityService({
    repository: deps.identityRepository,
    hashOpenid: deps.hashOpenid,
    moderator: deps.moderator,
    generateId: deps.generateId,
    now: deps.now,
  });

  const terrain = createTerrainService(deps.terrainStorage);

  let cityRef: CityService | null = null;
  const world = createWorldService({
    repository: deps.worldRepository,
    terrain,
    generateId: deps.generateId,
    now: deps.now,
    lookupNeighbors: (cityIds) =>
      cityRef ? cityRef.getNeighborCitySummaries(cityIds) : Promise.resolve(new Map()),
  });

  const city = createCityService({
    repository: deps.cityRepository,
    identity,
    world,
    ops,
    generateId: deps.generateId,
    now: deps.now,
  });
  cityRef = city;

  const handle = createRouter({ ops, identity, world, city });

  const runTick = (options: TickOptions = {}): Promise<TickResult> =>
    ops.runTick(options, {
      ensureInitialCountry: () => world.ensureInitialCountry(),
      runCityMoveIn: (cityId) => city.runCityMoveIn(cityId),
      runOpenRegionBatch: (regionId, batchSize) => world.runOpenRegionBatch(regionId, batchSize),
    });

  return { handle, runTick, ops, identity, terrain, world, city };
}

/** 兼容入口：仅返回 RPC 路由函数。 */
export function createGameHandler(deps: AppDependencies): GameHandler {
  return createGameApp(deps).handle;
}
