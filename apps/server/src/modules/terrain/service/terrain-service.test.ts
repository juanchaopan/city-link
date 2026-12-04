import { describe, expect, it, vi } from 'vitest';
import type { CountryLayout, CountrySlot } from '@city-link/terrain';
import type { TerrainStorage } from '../repository/terrain-storage';

const mockGenerateSlot = vi.hoisted(() => vi.fn());

vi.mock('@city-link/terrain', async (importOriginal) => {
  const original = await importOriginal<typeof import('@city-link/terrain')>();
  return {
    ...original,
    generateSlot: mockGenerateSlot,
  };
});

import { createTerrainService } from './terrain-service';

describe('地形服务（terrain-service）', () => {
  it('generateSlot 验收报告 ok=false 时必须抛错且绝不上传地形文件', async () => {
    mockGenerateSlot.mockReturnValueOnce({
      report: { ok: false, failures: ['min_buildable_ratio', 'bridge_span'] },
      terrain: { header: { terrainVersion: 1 } },
      encoded: new Uint8Array([1, 2, 3]),
      terrainScore: 0,
      mineralArea: 0,
      edgeBuildable: { N: [], E: [], S: [], W: [] },
      hasMountain: false,
      hasForest: false,
      hasNavigableRiver: false,
    });

    const putTerrainFile = vi.fn();
    const storage: TerrainStorage = {
      putTerrainFile,
      getTerrainFile: vi.fn(),
    };
    const service = createTerrainService(storage);

    await expect(
      service.generateAndStoreSlotTerrain({
        countrySeq: 1,
        slotId: 'c_1_1_1',
        countryLayout: {} as CountryLayout,
        countrySlot: {} as CountrySlot,
      }),
    ).rejects.toThrow('min_buildable_ratio');

    expect(putTerrainFile).not.toHaveBeenCalled();
  });
});
