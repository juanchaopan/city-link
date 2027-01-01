import {
  buildViolatedCityDisplayName,
  buildViolatedNicknameDisplayName,
  type CityVisitRequest,
  type CityVisitResult,
} from '@city-link/protocol';
import type { IdentityService, PlayerDoc } from '../../identity';
import { AppError } from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type { FriendRelationView, SlotContext, WorldService } from '../../world';
import type { CityDoc, CityRepository, VerifiedDataStorage } from '../repository/city-repository';
import { normalizeCityEndReason } from './city-my-city';
import { capSnapshotTrunkLines } from './city-snapshot';

export interface VisitCityDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  identity: IdentityService;
  world: WorldService;
  now: () => number;
}

function resolveVisitTerrainFileId(slotCtx: SlotContext): string {
  if (slotCtx.slot.terrain_file_id) return slotCtx.slot.terrain_file_id;
  return `terrain/c${String(slotCtx.country.seq)}/v${String(slotCtx.slot.terrain_version)}/${slotCtx.slot.id}.bin.gz`;
}

function resolveVisitOwnerNickname(
  owner: Pick<PlayerDoc, 'nickname' | 'name_status' | 'avatar_id'>,
): string | null {
  if (owner.name_status === 'violated') {
    return buildViolatedNicknameDisplayName(owner.avatar_id);
  }
  return owner.nickname.length > 0 ? owner.nickname : null;
}

async function assertGreyVisitPermission(
  deps: Pick<VisitCityDeps, 'repository' | 'world'>,
  caller: Pick<PlayerDoc, 'id' | 'city_id'>,
  targetCity: CityDoc,
): Promise<void> {
  if (targetCity.status !== 'active') {
    throw new AppError('FORBIDDEN', '该城市当前无法灰色浏览');
  }
  if (targetCity.player_id === caller.id) return;
  if (!caller.city_id) {
    throw new AppError('FORBIDDEN', '仅支持灰色浏览本地区或相邻城市');
  }
  const callerCity = await deps.repository.findCityById(caller.city_id);
  if (callerCity?.status !== 'active') {
    throw new AppError('FORBIDDEN', '仅支持灰色浏览本地区或相邻城市');
  }
  if (callerCity.region_id === targetCity.region_id) return;

  const neighbors = await deps.world.getRegionNeighborSlots(callerCity.slot_id);
  const isFourNeighbor = neighbors.some((entry) => entry.slot.id === targetCity.slot_id);
  if (!isFourNeighbor) {
    throw new AppError('FORBIDDEN', '仅支持灰色浏览本地区或相邻城市');
  }
}

function assertFullOrHistoryPermission(params: {
  mode: 'full' | 'history';
  isSelf: boolean;
  targetCity: CityDoc;
  relation: FriendRelationView;
}): void {
  const expectedStatus = params.mode === 'full' ? 'active' : 'history';
  if (params.targetCity.status !== expectedStatus) {
    throw new AppError('FORBIDDEN', '城市当前状态不支持该参观模式');
  }
  if (!params.isSelf && params.relation.friendStatus !== 'accepted') {
    throw new AppError('FORBIDDEN', '仅好友或本人可实地参观该城市');
  }
}

function buildVisitBaseResult(params: {
  nowMs: number;
  mode: CityVisitRequest['mode'];
  targetCity: CityDoc;
  slotCtx: SlotContext;
  owner: PlayerDoc;
  relation: FriendRelationView;
}): Omit<
  CityVisitResult,
  'trunkLines' | 'visitSnapshotUrl' | 'endedAt' | 'endReason' | 'protectedUntil'
> {
  const { nowMs, mode, targetCity, slotCtx, owner, relation } = params;
  const cityName =
    targetCity.name_status === 'violated'
      ? buildViolatedCityDisplayName(owner.avatar_id)
      : targetCity.name;
  return {
    serverTime: nowMs,
    mode,
    cityId: targetCity.id,
    playerId: targetCity.player_id,
    cityName,
    cityNameStatus: targetCity.name_status,
    ownerNickname: resolveVisitOwnerNickname(owner),
    ownerAvatarId: owner.avatar_id,
    level: targetCity.level,
    regionId: slotCtx.region.id,
    regionName: slotCtx.region.name,
    climate: slotCtx.region.climate,
    syncSeq: targetCity.sync_seq,
    terrainFileId: resolveVisitTerrainFileId(slotCtx),
    terrainCacheKey: buildTerrainCacheKey(
      slotCtx.country.seq,
      slotCtx.slot.terrain_version,
      slotCtx.slot.id,
    ),
    terrainVersion: slotCtx.slot.terrain_version,
    friendStatus: relation.friendStatus,
    ...(relation.friendCooldownDaysLeft !== undefined
      ? { friendCooldownDaysLeft: relation.friendCooldownDaysLeft }
      : {}),
  };
}

async function buildVisitModePayload(
  deps: VisitCityDeps,
  params: {
    player: Pick<PlayerDoc, 'id' | 'city_id'>;
    mode: CityVisitRequest['mode'];
    isSelf: boolean;
    targetCity: CityDoc;
    relation: FriendRelationView;
    base: Omit<
      CityVisitResult,
      'trunkLines' | 'visitSnapshotUrl' | 'endedAt' | 'endReason' | 'protectedUntil'
    >;
  },
): Promise<CityVisitResult> {
  const { player, mode, isSelf, targetCity, relation, base } = params;
  if (mode === 'grey') {
    await assertGreyVisitPermission(deps, player, targetCity);
    const [snapshot] = await deps.repository.findCitySnapshotsByIds([targetCity.id]);
    return {
      ...base,
      protectedUntil: targetCity.protected_until,
      trunkLines: snapshot ? capSnapshotTrunkLines(snapshot.trunk_lines) : [],
    };
  }

  assertFullOrHistoryPermission({ mode, isSelf, targetCity, relation });
  const visitSnapshotUrl = targetCity.visit_file
    ? await deps.verifiedStorage.getTempFileUrl(targetCity.visit_file)
    : null;

  if (mode === 'full') {
    return { ...base, protectedUntil: targetCity.protected_until, visitSnapshotUrl };
  }
  return {
    ...base,
    endedAt: targetCity.ended_at ?? targetCity.last_sync_at,
    endReason: normalizeCityEndReason(targetCity.end_reason),
    visitSnapshotUrl,
  };
}

/**
 * 参观指定城市（grey / full / history）：
 * - grey：仅允许本地区在用城与四邻（含跨区口岸），仅返干线与公开元数据，绝不返快照链接；
 * - full / history：严格核验本人或 accepted 好友后签发 visit_file 限时临时链接，绝不返资金/库存/账本。
 */
export async function executeVisitCity(
  deps: VisitCityDeps,
  player: Pick<PlayerDoc, 'id' | 'status' | 'city_id'>,
  request: Pick<CityVisitRequest, 'cityId' | 'mode'>,
): Promise<CityVisitResult> {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }

  const targetCity = await deps.repository.findCityById(request.cityId);
  if (!targetCity) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }

  const nowMs = deps.now();
  const isSelf = targetCity.player_id === player.id;
  const [slotCtx, owner, relation] = await Promise.all([
    deps.world.getSlotContext(targetCity.slot_id),
    deps.identity.findPlayerById(targetCity.player_id),
    isSelf
      ? Promise.resolve<FriendRelationView>({ friendStatus: 'none' })
      : deps.world.getFriendRelation(player.id, targetCity.player_id, nowMs),
  ]);
  if (!slotCtx || owner?.status === 'deleting' || !owner) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }

  const base = buildVisitBaseResult({
    nowMs,
    mode: request.mode,
    targetCity,
    slotCtx,
    owner,
    relation,
  });
  return buildVisitModePayload(deps, {
    player,
    mode: request.mode,
    isSelf,
    targetCity,
    relation,
    base,
  });
}
