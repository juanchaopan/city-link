// Vitest 的 globalSetup：整套测试只生成一次第 1 地区的地形，分给每个测试进程。
import type { TestProject } from 'vitest/node';
import { generateInitialRegionTerrains } from '../memory-initial-region';
import type { InitialSlotTerrain } from '../memory-terrain-cache';

declare module 'vitest' {
  interface ProvidedContext {
    initialRegionTerrains: InitialSlotTerrain[];
  }
}

export default function setup(project: TestProject): void {
  project.provide('initialRegionTerrains', generateInitialRegionTerrains());
}
