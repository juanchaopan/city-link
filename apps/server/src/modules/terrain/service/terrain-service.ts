import {
  generateSlot,
  type CountryLayout,
  type CountrySlot,
  type EdgeBuildableSummary,
} from '@city-link/terrain';
import type { TerrainStorage } from '../repository/terrain-storage';

export interface GenerateSlotTerrainInput {
  countrySeq: number;
  slotId: string;
  countryLayout: CountryLayout;
  countrySlot: CountrySlot;
}

export interface StoredSlotTerrainSummary {
  terrainFileId: string;
  terrainVersion: number;
  terrainScore: number;
  mineralArea: number;
  edgeBuildable: EdgeBuildableSummary;
  hasMountain: boolean;
  hasForest: boolean;
  hasNavigableRiver: boolean;
}

export interface TerrainService {
  generateAndStoreSlotTerrain(input: GenerateSlotTerrainInput): Promise<StoredSlotTerrainSummary>;
  getTerrainFile(fileId: string): Promise<Uint8Array | null>;
}

/** 构造地形云存储路径：terrain/c{countrySeq}/v{terrainVersion}/{slotId}.bin.gz。 */
export function buildTerrainFilePath(
  countrySeq: number,
  terrainVersion: number,
  slotId: string,
): string {
  return `terrain/c${String(countrySeq)}/v${String(terrainVersion)}/${slotId}.bin.gz`;
}

/** 构造客户端本地缓存键。 */
export function buildTerrainCacheKey(
  countrySeq: number,
  terrainVersion: number,
  slotId: string,
): string {
  return `c${String(countrySeq)}_v${String(terrainVersion)}_${slotId}`;
}

/** 地形模块服务：负责生成单块 256×256 地形、gzip 压缩落存储并返回入库摘要。 */
export function createTerrainService(storage: TerrainStorage): TerrainService {
  return {
    async generateAndStoreSlotTerrain({ countrySeq, slotId, countryLayout, countrySlot }) {
      const generated = generateSlot(countryLayout, countrySlot);
      if (!generated.report.ok) {
        throw new Error(
          `位置 ${slotId} 地形验收未通过: ${generated.report.failures.join(', ') || 'unknown'}`,
        );
      }
      const terrainVersion = generated.terrain.header.terrainVersion;
      const path = buildTerrainFilePath(countrySeq, terrainVersion, slotId);
      const terrainFileId = await storage.putTerrainFile(path, generated.encoded);

      return {
        terrainFileId,
        terrainVersion,
        terrainScore: generated.terrainScore,
        mineralArea: generated.mineralArea,
        edgeBuildable: generated.edgeBuildable,
        hasMountain: generated.hasMountain,
        hasForest: generated.hasForest,
        hasNavigableRiver: generated.hasNavigableRiver,
      };
    },

    getTerrainFile: (fileId) => storage.getTerrainFile(fileId),
  };
}
