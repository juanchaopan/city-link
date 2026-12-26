import type {
  CityNeighborsRequest,
  CityNeighborsResult,
  NeighborCitySummary,
  NeighborOverview,
} from '@city-link/protocol';
import type { IdentityService, PlayerDoc } from '../../identity';
import { AppError } from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type { RegionNeighborSlot, WorldService } from '../../world';
import type { CityDoc, CityRepository, CitySnapshotDoc } from '../repository/city-repository';
import { capSnapshotTrunkLines } from './city-snapshot';

export interface GetCityNeighborsDeps {
  repository: CityRepository;
  world: WorldService;
  identity: IdentityService;
  now: () => number;
}

interface NeighborBatchData {
  snapshotByCityId: ReadonlyMap<string, CitySnapshotDoc>;
  activeCityById: ReadonlyMap<string, CityDoc>;
  playerById: ReadonlyMap<string, PlayerDoc>;
}

async function loadNeighborBatchData(
  deps: GetCityNeighborsDeps,
  neighborSlots: readonly RegionNeighborSlot[],
): Promise<NeighborBatchData> {
  const occupiedCityIds = Array.from(
    new Set(
      neighborSlots.map((item) => item.slot.city_id).filter((id): id is string => id !== null),
    ),
  );
  if (occupiedCityIds.length === 0) {
    return {
      snapshotByCityId: new Map(),
      activeCityById: new Map(),
      playerById: new Map(),
    };
  }

  const [snapshots, cities] = await Promise.all([
    deps.repository.findCitySnapshotsByIds(occupiedCityIds),
    deps.repository.findCitiesByIds(occupiedCityIds),
  ]);

  const snapshotByCityId = new Map<string, CitySnapshotDoc>(
    snapshots.map((snapshot) => [snapshot.city_id, snapshot]),
  );
  const activeCityById = new Map<string, CityDoc>();
  const missingPlayerIds = new Set<string>();
  for (const neighborCity of cities) {
    if (neighborCity.status !== 'active') continue;
    activeCityById.set(neighborCity.id, neighborCity);
    if (!snapshotByCityId.has(neighborCity.id)) {
      missingPlayerIds.add(neighborCity.player_id);
    }
  }

  const players =
    missingPlayerIds.size > 0
      ? await deps.identity.findPlayersByIds(Array.from(missingPlayerIds))
      : [];
  const playerById = new Map<string, PlayerDoc>(players.map((player) => [player.id, player]));

  return { snapshotByCityId, activeCityById, playerById };
}

function buildNeighborCitySummary(
  activeCity: CityDoc,
  snapshot: CitySnapshotDoc | undefined,
  playerById: ReadonlyMap<string, PlayerDoc>,
): NeighborCitySummary {
  const owner = playerById.get(activeCity.player_id);
  return {
    cityId: activeCity.id,
    name: activeCity.name,
    level: activeCity.level,
    avatarId: snapshot?.avatar_id ?? owner?.avatar_id ?? 1,
    protectedUntil: activeCity.protected_until,
    trunkLines: snapshot ? capSnapshotTrunkLines(snapshot.trunk_lines) : [],
  };
}

function buildNeighborOverview(
  entry: RegionNeighborSlot,
  batch: NeighborBatchData,
): NeighborOverview | null {
  const { edge, slot } = entry;
  if (!slot.terrain_file_id) return null;

  const base = {
    edge,
    slotId: slot.id,
    slotX: slot.x,
    slotY: slot.y,
    terrainFileId: slot.terrain_file_id,
    terrainCacheKey: buildTerrainCacheKey(slot.country_seq, slot.terrain_version, slot.id),
    terrainVersion: slot.terrain_version,
    ...(entry.gatewayId ? { gatewayId: entry.gatewayId } : {}),
    ...(entry.regionId ? { regionId: entry.regionId } : {}),
    ...(entry.regionName ? { regionName: entry.regionName } : {}),
  };

  const activeCity = slot.city_id ? batch.activeCityById.get(slot.city_id) : undefined;
  if (!activeCity) {
    return { ...base, status: 'empty' };
  }
  return {
    ...base,
    status: 'occupied',
    city: buildNeighborCitySummary(
      activeCity,
      batch.snapshotByCityId.get(activeCity.id),
      batch.playerById,
    ),
  };
}

/** 只读查询当前城市同地区 N/E/S/W 四邻的公开概览（单次批量读快照，不暴露隐私字段）。 */
export async function executeGetCityNeighbors(
  deps: GetCityNeighborsDeps,
  player: Pick<PlayerDoc, 'id' | 'status'>,
  request: Pick<CityNeighborsRequest, 'cityId'>,
): Promise<CityNeighborsResult> {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  const city = await deps.repository.findCityById(request.cityId);
  if (city?.player_id !== player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (city.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  const neighborSlots = await deps.world.getRegionNeighborSlots(city.slot_id);
  const batch = await loadNeighborBatchData(deps, neighborSlots);

  const neighbors: NeighborOverview[] = [];
  for (const entry of neighborSlots) {
    const overview = buildNeighborOverview(entry, batch);
    if (overview) neighbors.push(overview);
  }
  return { serverTime: deps.now(), neighbors };
}
