import type {
  CountryMapGateway,
  CountryMapRegion,
  CountryMapRiverSegment,
  CrossRegionInviteSlot,
  EdgeDirection,
  RegionMapInviteHold,
  RegionMapLink,
  RegionMapSlot,
  RegionMapSlotCity,
  WorldCountryMapResult,
  WorldRegionMapResult,
} from '@city-link/protocol';
import { createCountry, DIRS, type CountryLayout } from '@city-link/terrain';
import { AppError, makeOrderedPairId } from '../../shared';
import type {
  CountryDoc,
  GatewayDoc,
  InvitationDoc,
  RegionDoc,
  RiverNetworkDoc,
  SlotDoc,
} from '../repository/world-repository';
import { executeFriendList, loadFriendRelationsMap } from './world-friends';
import { countActivePlayerHolds } from './world-preview';
import {
  assertActiveSocialPlayer,
  computeAdjacentSlotCandidates,
  isBorderPortSideConnected,
  isSlotHeldByOther,
  resolvePublicDisplayCityName,
  resolvePublicNickname,
  resolveSlotEdgeDirection,
  type AdjacentSlotCandidates,
  type FriendRelationView,
  type WorldSocialBorderPairRecord,
  type WorldSocialCityRecord,
  type WorldSocialPlayerRecord,
  type WorldSocialServiceDeps,
  type WorldSocialSnapshotRecord,
} from './world-social-helpers';

interface RegionMapBuildData {
  player: WorldSocialPlayerRecord;
  selfCity: WorldSocialCityRecord | null;
  selfSlot: SlotDoc | null;
  regionSlots: readonly SlotDoc[];
  activeCityById: ReadonlyMap<string, WorldSocialCityRecord>;
  snapshotByCityId: ReadonlyMap<string, WorldSocialSnapshotRecord>;
  playerById: ReadonlyMap<string, WorldSocialPlayerRecord>;
  relationByPlayerId: ReadonlyMap<string, FriendRelationView>;
  activeInviteBySlotId: ReadonlyMap<string, InvitationDoc>;
  adjacentSlotIds: ReadonlySet<string>;
  nowMs: number;
}

function buildRegionMapSlotCity(
  activeCity: WorldSocialCityRecord,
  data: RegionMapBuildData,
): RegionMapSlotCity {
  const owner =
    activeCity.player_id === data.player.id
      ? data.player
      : data.playerById.get(activeCity.player_id);
  const snapshot = data.snapshotByCityId.get(activeCity.id);
  const avatarId = owner?.avatar_id ?? snapshot?.avatar_id ?? 1;
  const relation: FriendRelationView =
    activeCity.player_id === data.player.id
      ? { friendStatus: 'none' }
      : (data.relationByPlayerId.get(activeCity.player_id) ?? { friendStatus: 'none' });
  return {
    cityId: activeCity.id,
    playerId: activeCity.player_id,
    name: resolvePublicDisplayCityName(activeCity, avatarId),
    nameStatus: activeCity.name_status,
    ownerNickname: owner ? resolvePublicNickname(owner) : null,
    avatarId,
    level: activeCity.level,
    protectedUntil: activeCity.protected_until,
    friendStatus: relation.friendStatus,
    ...(relation.friendCooldownDaysLeft !== undefined
      ? { friendCooldownDaysLeft: relation.friendCooldownDaysLeft }
      : {}),
  };
}

function buildSlotInviteHold(
  slot: SlotDoc,
  playerId: string,
  activeInviteBySlotId: ReadonlyMap<string, InvitationDoc>,
  nowMs: number,
): RegionMapInviteHold | undefined {
  if (!slot.free || slot.city_id !== null) return undefined;
  const heldUntil = slot.held_until ?? 0;
  if (heldUntil <= nowMs || slot.held_by === null) return undefined;

  const inv = activeInviteBySlotId.get(slot.id);
  if (inv?.inviter_player_id === slot.held_by) {
    const isSelf = inv.inviter_player_id === playerId;
    return isSelf
      ? { isSelf: true, expiresAt: inv.expires_at, code: inv.code }
      : { isSelf: false, expiresAt: inv.expires_at };
  }
  if (slot.held_for === 'invite') {
    return { isSelf: slot.held_by === playerId, expiresAt: heldUntil };
  }
  return undefined;
}

function isSelfSlot(
  slot: SlotDoc,
  activeCity: WorldSocialCityRecord | undefined,
  data: RegionMapBuildData,
): boolean {
  if (data.selfSlot?.id === slot.id) return true;
  return data.selfCity !== null && activeCity?.id === data.selfCity.id;
}

function buildSingleRegionMapSlot(slot: SlotDoc, data: RegionMapBuildData): RegionMapSlot {
  const activeCity = slot.city_id ? data.activeCityById.get(slot.city_id) : undefined;
  const inviteHold = activeCity
    ? undefined
    : buildSlotInviteHold(slot, data.player.id, data.activeInviteBySlotId, data.nowMs);
  const canInvite =
    !activeCity &&
    slot.free &&
    inviteHold === undefined &&
    data.adjacentSlotIds.has(slot.id) &&
    !isSlotHeldByOther(slot, data.player.id, data.nowMs);
  return {
    slotId: slot.id,
    x: slot.x,
    y: slot.y,
    seq: slot.seq,
    coastal: slot.coastal,
    gateway: slot.gateway,
    edge: [...slot.edge],
    riverEdges: [...slot.river_edges],
    terrainScore: slot.terrain_score,
    hasMountain: slot.has_mountain,
    hasForest: slot.has_forest,
    hasNavigableRiver: slot.has_navigable_river,
    ...(activeCity ? { city: buildRegionMapSlotCity(activeCity, data) } : {}),
    ...(inviteHold ? { inviteHold } : {}),
    canInvite,
    isSelf: isSelfSlot(slot, activeCity, data),
  };
}

function buildRegionMapSlots(data: RegionMapBuildData): RegionMapSlot[] {
  const ordered = [...data.regionSlots].sort((a, b) => a.y * 4 + a.x - (b.y * 4 + b.x));
  return ordered.map((slot) => buildSingleRegionMapSlot(slot, data));
}

function buildCrossRegionInviteSlots(params: {
  selfSlot: SlotDoc | null;
  regionId: string;
  adjacent: AdjacentSlotCandidates | null;
  playerId: string;
  activeInviteBySlotId: ReadonlyMap<string, InvitationDoc>;
  nowMs: number;
}): CrossRegionInviteSlot[] {
  const { selfSlot, regionId, adjacent, playerId, activeInviteBySlotId, nowMs } = params;
  if (selfSlot?.region_id !== regionId || !adjacent) return [];

  const result: CrossRegionInviteSlot[] = [];
  for (const entry of adjacent.crossRegionEntries) {
    const { slot, region, direction } = entry;
    if (!slot.free || slot.city_id !== null) continue;
    if (isSlotHeldByOther(slot, playerId, nowMs)) continue;
    const inviteHold = buildSlotInviteHold(slot, playerId, activeInviteBySlotId, nowMs);
    result.push({
      direction,
      slotId: slot.id,
      regionId: region.id,
      regionName: region.name,
      anchorSlotId: selfSlot.id,
      canInvite: inviteHold === undefined,
      ...(inviteHold ? { inviteHold } : {}),
    });
  }
  return result;
}

function appendBorderTransportLinks(
  links: RegionMapLink[],
  borderPairs: readonly WorldSocialBorderPairRecord[],
  regionSlotIds: ReadonlySet<string>,
  activeCityBySlotId: ReadonlyMap<string, WorldSocialCityRecord>,
): void {
  for (const pair of borderPairs) {
    if (!regionSlotIds.has(pair.slot_a) || !regionSlotIds.has(pair.slot_b)) continue;
    if (!activeCityBySlotId.has(pair.slot_a) || !activeCityBySlotId.has(pair.slot_b)) continue;
    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      if (!port) continue;
      if (isBorderPortSideConnected(port.side_a) && isBorderPortSideConnected(port.side_b)) {
        links.push({ kind, fromSlotId: pair.slot_a, toSlotId: pair.slot_b });
      }
    }
  }
}

function appendRegionRiverLinks(
  links: RegionMapLink[],
  riverNetwork: RiverNetworkDoc | null,
  regionSlots: readonly SlotDoc[],
): void {
  if (!riverNetwork) return;
  const slotByLayoutId = new Map<number, SlotDoc>(regionSlots.map((s) => [s.layout_slot_id, s]));
  const seenPairs = new Set<string>();
  const addEdge = (layoutA: number, layoutB: number) => {
    const slotA = slotByLayoutId.get(layoutA);
    const slotB = slotByLayoutId.get(layoutB);
    if (!slotA || !slotB || slotA.id === slotB.id) return;
    const key = makeOrderedPairId(slotA.id, slotB.id);
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    links.push({ kind: 'river', fromSlotId: slotA.id, toSlotId: slotB.id });
  };

  for (const edge of riverNetwork.paths) addEdge(edge.a, edge.b);
  for (const record of riverNetwork.slot_entries) {
    for (const entry of record.entries) addEdge(record.slotId, entry.neighborId);
  }
}

async function loadSelfActiveCityAndSlot(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  player: WorldSocialPlayerRecord,
): Promise<{ selfCity: WorldSocialCityRecord | null; selfSlot: SlotDoc | null }> {
  const rawSelfCity = player.city_id ? await deps.ports.findCityById(player.city_id) : null;
  const selfCity = rawSelfCity?.status === 'active' ? rawSelfCity : null;
  const selfSlot = selfCity ? await deps.repository.findSlotById(selfCity.slot_id) : null;
  return { selfCity, selfSlot };
}

async function resolveTargetRegionAndSelf(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  player: WorldSocialPlayerRecord,
  requestedRegionId?: string,
): Promise<{
  selfCity: WorldSocialCityRecord | null;
  selfSlot: SlotDoc | null;
  region: RegionDoc;
  country: CountryDoc;
}> {
  const { selfCity, selfSlot } = await loadSelfActiveCityAndSlot(deps, player);
  const targetRegionId = requestedRegionId ?? selfSlot?.region_id ?? null;
  if (!targetRegionId) {
    throw new AppError('NOT_FOUND', '未找到目标地区');
  }
  const region = await deps.repository.findRegionById(targetRegionId);
  if (!region || region.state === 'generating') {
    throw new AppError('NOT_FOUND', '目标地区不存在或尚未开放');
  }
  const country = await deps.repository.findCountryById(region.country_id);
  if (!country) {
    throw new AppError('NOT_FOUND', '目标地区所属国家不存在');
  }
  return { selfCity, selfSlot, region, country };
}

function indexActiveInvitesBySlot(
  invitations: readonly InvitationDoc[],
): Map<string, InvitationDoc> {
  const map = new Map<string, InvitationDoc>();
  for (const inv of invitations) {
    if (!map.has(inv.target_slot_id)) {
      map.set(inv.target_slot_id, inv);
    }
  }
  return map;
}

async function loadRegionMapPrimaryBatch(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  region: RegionDoc,
  selfSlot: SlotDoc | null,
) {
  const [regionSlots, regionCities, regionSnapshots, borderPairs, riverNetwork, adjacent] =
    await Promise.all([
      deps.repository.listSlotsByRegion(region.id),
      deps.ports.listCitiesByRegion(region.id),
      deps.ports.listCitySnapshotsByRegion(region.id),
      deps.ports.listBorderPairsByRegion(region.id),
      deps.repository.findRiverNetworkByCountry(region.country_id),
      selfSlot ? computeAdjacentSlotCandidates(deps.repository, selfSlot) : Promise.resolve(null),
    ]);
  return { regionSlots, regionCities, regionSnapshots, borderPairs, riverNetwork, adjacent };
}

function buildRegionMapLinks(
  regionSlots: readonly SlotDoc[],
  borderPairs: readonly WorldSocialBorderPairRecord[],
  riverNetwork: RiverNetworkDoc | null,
  activeCityBySlotId: ReadonlyMap<string, WorldSocialCityRecord>,
): RegionMapLink[] {
  const links: RegionMapLink[] = [];
  appendBorderTransportLinks(
    links,
    borderPairs,
    new Set(regionSlots.map((s) => s.id)),
    activeCityBySlotId,
  );
  appendRegionRiverLinks(links, riverNetwork, regionSlots);
  return links;
}

async function loadRegionMapSecondaryBatch(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  params: {
    player: WorldSocialPlayerRecord;
    regionSlots: readonly SlotDoc[];
    activeRegionCities: readonly WorldSocialCityRecord[];
    adjacent: AdjacentSlotCandidates | null;
    nowMs: number;
  },
) {
  const otherPlayerIds = Array.from(
    new Set(
      params.activeRegionCities.map((c) => c.player_id).filter((id) => id !== params.player.id),
    ),
  );
  const inviteQuerySlotIds = [
    ...params.regionSlots.map((s) => s.id),
    ...(params.adjacent ? params.adjacent.crossRegionEntries.map((e) => e.slot.id) : []),
  ];
  const [activeInvites, regionPlayers, relationByPlayerId, friendListRes, holds] =
    await Promise.all([
      deps.repository.listActiveInvitationsByRegionSlots(inviteQuerySlotIds, params.nowMs),
      otherPlayerIds.length > 0 ? deps.ports.findPlayersByIds(otherPlayerIds) : Promise.resolve([]),
      loadFriendRelationsMap(deps.repository, params.player.id, otherPlayerIds, params.nowMs),
      executeFriendList(deps, params.player),
      countActivePlayerHolds(deps.repository, params.player.id, params.nowMs),
    ]);
  return { activeInvites, regionPlayers, relationByPlayerId, friendListRes, holds };
}

interface AssembleRegionMapParams {
  nowMs: number;
  player: WorldSocialPlayerRecord;
  selfCity: WorldSocialCityRecord | null;
  selfSlot: SlotDoc | null;
  region: RegionDoc;
  country: CountryDoc;
  primary: Awaited<ReturnType<typeof loadRegionMapPrimaryBatch>>;
  activeRegionCities: readonly WorldSocialCityRecord[];
  secondary: Awaited<ReturnType<typeof loadRegionMapSecondaryBatch>>;
}

function assembleRegionMapResult(params: AssembleRegionMapParams): WorldRegionMapResult {
  const {
    nowMs,
    player,
    selfCity,
    selfSlot,
    region,
    country,
    primary,
    activeRegionCities,
    secondary,
  } = params;
  const activeCityBySlotId = new Map(activeRegionCities.map((c) => [c.slot_id, c]));
  const activeInviteBySlotId = indexActiveInvitesBySlot(secondary.activeInvites);
  return {
    serverTime: nowMs,
    region: {
      id: region.id,
      name: region.name,
      climate: region.climate,
      countryId: country.id,
      countryName: country.name,
    },
    slots: buildRegionMapSlots({
      player,
      selfCity,
      selfSlot,
      regionSlots: primary.regionSlots,
      activeCityById: new Map(activeRegionCities.map((c) => [c.id, c])),
      snapshotByCityId: new Map(primary.regionSnapshots.map((s) => [s.city_id, s])),
      playerById: new Map(secondary.regionPlayers.map((p) => [p.id, p])),
      relationByPlayerId: secondary.relationByPlayerId,
      activeInviteBySlotId,
      adjacentSlotIds: new Set(primary.adjacent?.allAdjacentSlots.map((s) => s.id) ?? []),
      nowMs,
    }),
    crossRegionInviteSlots: buildCrossRegionInviteSlots({
      selfSlot,
      regionId: region.id,
      adjacent: primary.adjacent,
      playerId: player.id,
      activeInviteBySlotId,
      nowMs,
    }),
    links: buildRegionMapLinks(
      primary.regionSlots,
      primary.borderPairs,
      primary.riverNetwork,
      activeCityBySlotId,
    ),
    activeHoldCount: secondary.holds.totalCount,
    maxHoldCount: secondary.holds.maxHolds,
    friends: secondary.friendListRes.friends,
  };
}

/** 查询地区地图完整数据：16 格状态、跨区口岸可邀请空位、双向接通连线、河网、留位计数与好友列表。 */
export async function executeGetRegionMap(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  player: WorldSocialPlayerRecord,
  input: { regionId?: string },
): Promise<WorldRegionMapResult> {
  assertActiveSocialPlayer(player);
  const nowMs = deps.now();
  const { selfCity, selfSlot, region, country } = await resolveTargetRegionAndSelf(
    deps,
    player,
    input.regionId,
  );
  const primary = await loadRegionMapPrimaryBatch(deps, region, selfSlot);
  const activeRegionCities = primary.regionCities.filter((c) => c.status === 'active');
  const secondary = await loadRegionMapSecondaryBatch(deps, {
    player,
    regionSlots: primary.regionSlots,
    activeRegionCities,
    adjacent: primary.adjacent,
    nowMs,
  });
  return assembleRegionMapResult({
    nowMs,
    player,
    selfCity,
    selfSlot,
    region,
    country,
    primary,
    activeRegionCities,
    secondary,
  });
}

function collectFallbackCoastalEdges(regionSlots: readonly SlotDoc[]): EdgeDirection[] {
  const edgeChecks: readonly { dir: EdgeDirection; match: (s: SlotDoc) => boolean }[] = [
    { dir: 'N', match: (s) => s.y === 0 },
    { dir: 'E', match: (s) => s.x === 3 },
    { dir: 'S', match: (s) => s.y === 3 },
    { dir: 'W', match: (s) => s.x === 0 },
  ];
  return edgeChecks
    .filter(({ dir, match }) =>
      regionSlots.some((slot) => slot.coastal && match(slot) && slot.edge.includes(dir)),
    )
    .map(({ dir }) => dir);
}

function resolveRegionCoastalEdges(
  region: RegionDoc,
  layout: CountryLayout | null,
  regionSlots: readonly SlotDoc[],
): EdgeDirection[] {
  const layoutRegion = layout?.regions[region.layout_region_id];
  if (layoutRegion) {
    return DIRS.filter((dir) => layoutRegion.outerSides[dir] === 'coast');
  }
  return collectFallbackCoastalEdges(regionSlots);
}

function buildCountryMapGateways(
  gateways: readonly GatewayDoc[],
  openRegionById: ReadonlyMap<string, RegionDoc>,
  slotById: ReadonlyMap<string, SlotDoc>,
): CountryMapGateway[] {
  const seenPairs = new Set<string>();
  const out: CountryMapGateway[] = [];
  for (const gw of gateways) {
    const slotA = slotById.get(gw.slot_a);
    const slotB = slotById.get(gw.slot_b);
    if (!slotA || !slotB) continue;
    const regA = openRegionById.get(slotA.region_id);
    const regB = openRegionById.get(slotB.region_id);
    if (!regA || !regB || regA.id === regB.id) continue;
    const pairKey = makeOrderedPairId(regA.id, regB.id);
    if (seenPairs.has(pairKey)) continue;
    const edge = resolveSlotEdgeDirection(slotA, slotB);
    if (!edge) continue;
    seenPairs.add(pairKey);
    out.push({
      fromRegionId: regA.id,
      toRegionId: regB.id,
      edge,
      fromGridX: regA.grid_x,
      fromGridY: regA.grid_y,
      toGridX: regB.grid_x,
      toGridY: regB.grid_y,
    });
  }
  return out;
}

function buildCountryMapRiverPaths(
  riverNetwork: RiverNetworkDoc | null,
  openRegionById: ReadonlyMap<string, RegionDoc>,
  countrySlots: readonly SlotDoc[],
): CountryMapRiverSegment[] {
  if (!riverNetwork) return [];
  const slotByLayoutId = new Map<number, SlotDoc>(countrySlots.map((s) => [s.layout_slot_id, s]));
  const seenPairs = new Set<string>();
  const out: CountryMapRiverSegment[] = [];

  for (const edge of riverNetwork.paths) {
    const slotA = slotByLayoutId.get(edge.a);
    const slotB = slotByLayoutId.get(edge.b);
    if (!slotA || !slotB) continue;
    const regA = openRegionById.get(slotA.region_id);
    const regB = openRegionById.get(slotB.region_id);
    if (!regA || !regB) continue;
    const key = makeOrderedPairId(slotA.id, slotB.id);
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    out.push({
      fromX: regA.grid_x + (slotA.x + 0.5) / 4,
      fromY: regA.grid_y + (slotA.y + 0.5) / 4,
      toX: regB.grid_x + (slotB.x + 0.5) / 4,
      toY: regB.grid_y + (slotB.y + 0.5) / 4,
      fromRegionId: regA.id,
      toRegionId: regB.id,
    });
  }
  return out;
}

async function resolveCountryMapTarget(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports'>,
  player: WorldSocialPlayerRecord,
): Promise<{ country: CountryDoc; selfRegionId: string | null }> {
  const rawCity = player.city_id ? await deps.ports.findCityById(player.city_id) : null;
  const activeCity = rawCity?.status === 'active' ? rawCity : null;
  if (activeCity) {
    const country = await deps.repository.findCountryById(activeCity.country_id);
    if (country) return { country, selfRegionId: activeCity.region_id };
  }
  const countries = await deps.repository.listCountries();
  const fallback = countries[0] ?? (await deps.repository.findCountryById('c_1'));
  if (!fallback) {
    throw new AppError('NOT_FOUND', '未找到国家数据');
  }
  return { country: fallback, selfRegionId: null };
}

/** 查询全国地图：已开放地区、精确海岸边、跨区口岸与已开放区域河网。 */
export async function executeGetCountryMap(
  deps: Pick<WorldSocialServiceDeps, 'repository' | 'ports' | 'now'>,
  player: WorldSocialPlayerRecord,
): Promise<WorldCountryMapResult> {
  assertActiveSocialPlayer(player);
  const nowMs = deps.now();
  const { country, selfRegionId } = await resolveCountryMapTarget(deps, player);

  const [openRegions, gateways, riverNetwork, countrySlots] = await Promise.all([
    deps.repository.listOpenRegionsByCountry(country.id),
    deps.repository.listGatewaysByCountry(country.id),
    deps.repository.findRiverNetworkByCountry(country.id),
    deps.repository.listSlotsByCountry(country.id),
  ]);

  let layout: CountryLayout | null = null;
  try {
    layout = createCountry(country.seed);
  } catch {
    layout = null;
  }

  const slotsByRegion = new Map<string, SlotDoc[]>();
  for (const slot of countrySlots) {
    const list = slotsByRegion.get(slot.region_id) ?? [];
    list.push(slot);
    slotsByRegion.set(slot.region_id, list);
  }

  const regions: CountryMapRegion[] = openRegions.map((reg) => ({
    id: reg.id,
    seq: reg.seq,
    name: reg.name,
    climate: reg.climate,
    gridX: reg.grid_x,
    gridY: reg.grid_y,
    cityCount: reg.city_count,
    isSelfRegion: reg.id === selfRegionId,
    coastalEdges: resolveRegionCoastalEdges(reg, layout, slotsByRegion.get(reg.id) ?? []),
  }));

  const openRegionById = new Map<string, RegionDoc>(openRegions.map((r) => [r.id, r]));
  const slotById = new Map<string, SlotDoc>(countrySlots.map((s) => [s.id, s]));

  return {
    serverTime: nowMs,
    country: { id: country.id, seq: country.seq, name: country.name },
    regions,
    gateways: buildCountryMapGateways(gateways, openRegionById, slotById),
    riverPaths: buildCountryMapRiverPaths(riverNetwork, openRegionById, countrySlots),
    hasCoast: regions.some((r) => r.coastalEdges.length > 0),
  };
}
