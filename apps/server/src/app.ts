import { createRouter, type GameHandler } from './handler/router';
import {
  createIdentityService,
  type IdentityRepository,
  type OpenidHasher,
} from './modules/identity';
import { createOpsService } from './modules/ops';

export interface AppDependencies {
  now: () => number;
  identityRepository: IdentityRepository;
  hashOpenid: OpenidHasher;
}

/** 组装全部模块。云函数和内存后端共用这里，只是传入的依赖不同。 */
export function createGameHandler({
  now,
  identityRepository,
  hashOpenid,
}: AppDependencies): GameHandler {
  return createRouter({
    ops: createOpsService(now),
    identity: createIdentityService({ repository: identityRepository, hashOpenid, now }),
  });
}
