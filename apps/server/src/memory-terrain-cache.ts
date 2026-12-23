import type { EdgeBuildableSummary } from '@city-link/terrain';

/** 内存后端第 1 地区一个位置的地形，内容和地形服务写进位置记录的一致。 */
export interface InitialSlotTerrain {
  slotId: string;
  fileId: string;
  bytes: Uint8Array;
  terrainVersion: number;
  terrainScore: number;
  mineralArea: number;
  edgeBuildable: EdgeBuildableSummary;
  hasMountain: boolean;
  hasForest: boolean;
  hasNavigableRiver: boolean;
}

/**
 * 第 1 地区已生成的地形，按位置编号存，同一进程里的内存后端共用。
 *
 * 单独成一个没有运行时依赖的文件，测试的准备文件往里放地形时不会提前加载被测模块。
 */
export const initialRegionTerrains = new Map<string, InitialSlotTerrain>();
