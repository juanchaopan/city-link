import {
  buildViolatedCityDisplayName,
  type CityNeighborsRequest,
  type CityNeighborsResult,
  type NeighborCitySummary,
  type NeighborOverview,
} from '@city-link/protocol';
import type { IdentityService, PlayerDoc } from '../../identity';
import { buildTerrainCacheKey } from '../../terrain';
import type { FriendRelationView, RegionNeighborSlot, WorldService } from '../../world';
import type { CityDoc, CityRepository, CitySnapshotDoc } from '../repository/city-repository';
import { requireOwnedActiveCity } from './city-border-helpers';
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
  relationByPlayerId: ReadonlyMap<string, FriendRelationView>;
}

async function loadNeighborBatchData(
  deps: GetCityNeighborsDeps,
  selfPlayerId: string,
  neighborSlots: readonly RegionNeighborSlot[],
  nowMs: number,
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
      relationByPlayerId: new Map(),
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
  const neighborPlayerIds: string[] = [];
  for (const neighborCity of cities) {
    if (neighborCity.status !== 'active') continue;
    activeCityById.set(neighborCity.id, neighborCity);
    neighborPlayerIds.push(neighborCity.player_id);
    if (!snapshotByCityId.has(neighborCity.id)) {
      missingPlayerIds.add(neighborCity.player_id);
    }
  }

  const [players, relationByPlayerId] = await Promise.all([
    missingPlayerIds.size > 0
      ? deps.identity.findPlayersByIds(Array.from(missingPlayerIds))
      : Promise.resolve([]),
    deps.world.getFriendRelationsWithTargets(selfPlayerId, neighborPlayerIds, nowMs),
  ]);
  const playerById = new Map<string, PlayerDoc>(players.map((player) => [player.id, player]));

  return { snapshotByCityId, activeCityById, playerById, relationByPlayerId };
}

function resolveNeighborFriendFields(
  relation: FriendRelationView | undefined,
): Pick<NeighborCitySummary, 'friendStatus' | 'friendCooldownDaysLeft'> {
  return {
    friendStatus: relation?.friendStatus ?? 'none',
    ...(relation?.friendCooldownDaysLeft !== undefined
      ? { friendCooldownDaysLeft: relation.friendCooldownDaysLeft }
      : {}),
  };
}

function buildNeighborCitySummary(
  activeCity: CityDoc,
  snapshot: CitySnapshotDoc | undefined,
  playerById: ReadonlyMap<string, PlayerDoc>,
  relationByPlayerId: ReadonlyMap<string, FriendRelationView>,
): NeighborCitySummary {
  const owner = playerById.get(activeCity.player_id);
  const avatarId = snapshot?.avatar_id ?? owner?.avatar_id ?? 1;
  const name =
    activeCity.name_status === 'violated'
      ? buildViolatedCityDisplayName(avatarId)
      : activeCity.name;
  return {
    cityId: activeCity.id,
    name,
    level: activeCity.level,
    avatarId,
    protectedUntil: activeCity.protected_until,
    trunkLines: snapshot ? capSnapshotTrunkLines(snapshot.trunk_lines) : [],
    playerId: activeCity.player_id,
    ...resolveNeighborFriendFields(relationByPlayerId.get(activeCity.player_id)),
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
      batch.relationByPlayerId,
    ),
  };
}

/** 只读查询当前城市同地区 N/E/S/W 四邻的公开概览（单次批量读快照与好友状态，不暴露隐私字段）。 */
export async function executeGetCityNeighbors(
  deps: GetCityNeighborsDeps,
  player: Pick<PlayerDoc, 'id' | 'status'>,
  request: Pick<CityNeighborsRequest, 'cityId'>,
): Promise<CityNeighborsResult> {
  const city = await requireOwnedActiveCity(deps.repository, player, request.cityId);
  const nowMs = deps.now();

  const neighborSlots = await deps.world.getRegionNeighborSlots(city.slot_id);
  const batch = await loadNeighborBatchData(deps, player.id, neighborSlots, nowMs);

  const neighbors: NeighborOverview[] = [];
  for (const entry of neighborSlots) {
    const overview = buildNeighborOverview(entry, batch);
    if (overview) neighbors.push(overview);
  }
  return { serverTime: nowMs, neighbors };
}
