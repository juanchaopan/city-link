// Vitest 的 setupFiles：把主进程生成好的地形放进本进程的缓存，内存后端直接取用。
import { inject } from 'vitest';
import { initialRegionTerrains } from '../memory-terrain-cache';
import type {} from './generate-initial-region';

for (const terrain of inject('initialRegionTerrains')) {
  initialRegionTerrains.set(terrain.slotId, terrain);
}
