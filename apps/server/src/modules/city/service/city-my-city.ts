import {
  buildViolatedCityDisplayName,
  validateCityName,
  type CityDeleteHistoryResult,
  type CityEndReason,
  type CityListResult,
  type CityRegisterVisitResult,
  type CityRenameResult,
  type EndedCitySummary,
  type HistoryCitySummary,
  type MyCitySummary,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { IdentityService, PlayerDoc } from '../../identity';
import { AppError, DAY_MS, isCityEndedOrEnding } from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type { SlotContext, WorldService } from '../../world';
import type {
  CityDoc,
  CityRepository,
  CitySummaryDoc,
  VerifiedDataStorage,
} from '../repository/city-repository';

export interface MyCityDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  identity: IdentityService;
  world: WorldService;
  now: () => number;
}

const RENAME_FREE_INTERVAL_MS = 30 * DAY_MS;

/** `city.list` 单次返回的历史城市最大数量（按结束时间倒序保留最新 200 座）。 */
export const MAX_LISTED_HISTORY_CITIES = 200;

const CLOUD_VISIT_FILE_RE =
  /^cloud:\/\/([a-zA-Z0-9][a-zA-Z0-9-]*\.[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?)\/(visit\/.+)$/;
const VISIT_FILENAME_RE = /^(0|[1-9][0-9]*)\.bin\.gz$/;

function assertActivePlayer(player: PlayerDoc): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
}

/** 将内部结束原因收敛为协议 v14 四种标准枚举值。 */
export function normalizeCityEndReason(raw: string | null): CityEndReason {
  if (
    raw === 'inactive' ||
    raw === 'border_deadline' ||
    raw === 'bankrupt' ||
    raw === 'player_ended'
  ) {
    return raw;
  }
  return 'player_ended';
}

function resolveTerrainFileId(slotCtx: SlotContext): string {
  if (slotCtx.slot.terrain_file_id) return slotCtx.slot.terrain_file_id;
  return `terrain/c${String(slotCtx.country.seq)}/v${String(slotCtx.slot.terrain_version)}/${slotCtx.slot.id}.bin.gz`;
}

function resolveMaskedCityName(
  city: Pick<CityDoc, 'name' | 'name_status'>,
  ownerAvatarId: number,
): string {
  return city.name_status === 'violated' ? buildViolatedCityDisplayName(ownerAvatarId) : city.name;
}

function toMyCitySummary(
  city: CityDoc,
  slotCtx: SlotContext,
  summary: CitySummaryDoc | undefined,
  ownerAvatarId: number,
): MyCitySummary {
  const result: MyCitySummary = {
    cityId: city.id,
    name: resolveMaskedCityName(city, ownerAvatarId),
    nameStatus: city.name_status,
    nameChangedAt: city.name_changed_at,
    level: city.level,
    population: city.population ?? summary?.population ?? 0,
    regionName: slotCtx.region.name,
    climate: slotCtx.region.climate,
    terrainFileId: resolveTerrainFileId(slotCtx),
    terrainCacheKey: buildTerrainCacheKey(
      slotCtx.country.seq,
      slotCtx.slot.terrain_version,
      slotCtx.slot.id,
    ),
    terrainVersion: slotCtx.slot.terrain_version,
  };
  if (city.visit_file) result.visitFile = city.visit_file;
  return result;
}

/** 构造 `enter` 返回的已结束城市摘要（补齐协议 v14 地区、地形、等级、人口与参观快照字段，违规名按头像掩码）。 */
export async function buildEndedCitySummary(
  deps: Pick<MyCityDeps, 'repository' | 'world'>,
  city: CityDoc,
  ownerAvatarId: number,
): Promise<EndedCitySummary> {
  const [slotCtx, summary] = await Promise.all([
    deps.world.getSlotContext(city.slot_id),
    city.population === undefined
      ? deps.repository.findCitySummary(city.id)
      : Promise.resolve(null),
  ]);
  const out: EndedCitySummary = {
    cityId: city.id,
    name: resolveMaskedCityName(city, ownerAvatarId),
    endReason: city.end_reason ?? 'ended',
    endedAt: city.ended_at ?? city.last_sync_at,
    level: city.level,
    population: city.population ?? summary?.population ?? 0,
  };
  if (city.visit_file) out.visitFile = city.visit_file;
  if (slotCtx) {
    out.regionName = slotCtx.region.name;
    out.climate = slotCtx.region.climate;
    out.terrainVersion = slotCtx.slot.terrain_version;
    out.terrainCacheKey = buildTerrainCacheKey(
      slotCtx.country.seq,
      slotCtx.slot.terrain_version,
      slotCtx.slot.id,
    );
    if (slotCtx.slot.terrain_file_id) out.terrainFileId = slotCtx.slot.terrain_file_id;
  }
  return out;
}

function buildHistoryCitySummaries(
  historyDocs: readonly CityDoc[],
  slotContexts: ReadonlyMap<string, SlotContext>,
  summaryById: ReadonlyMap<string, CitySummaryDoc>,
  ownerAvatarId: number,
): HistoryCitySummary[] {
  const historyCities: HistoryCitySummary[] = [];
  for (const doc of historyDocs) {
    const slotCtx = slotContexts.get(doc.slot_id);
    if (!slotCtx) continue;
    historyCities.push({
      ...toMyCitySummary(doc, slotCtx, summaryById.get(doc.id), ownerAvatarId),
      endedAt: doc.ended_at ?? doc.last_sync_at,
      endReason: normalizeCityEndReason(doc.end_reason),
    });
  }
  return historyCities;
}

/** 拉取玩家当前在用城市与全部历史城市（批量查位置与地区，避免 N+1）。 */
export async function executeListMyCities(
  deps: Pick<MyCityDeps, 'repository' | 'world' | 'now'>,
  player: PlayerDoc,
): Promise<CityListResult> {
  assertActivePlayer(player);
  const cities = await deps.repository.listCitiesByPlayer(player.id);
  const activeDoc = player.city_id
    ? (cities.find((c) => c.id === player.city_id && c.status === 'active') ?? null)
    : null;
  const historyDocs = cities
    .filter((c) => c.status === 'history' || c.status === 'ending')
    .sort((a, b) => (b.ended_at ?? b.created_at) - (a.ended_at ?? a.created_at))
    .slice(0, MAX_LISTED_HISTORY_CITIES);

  const relevant = activeDoc ? [activeDoc, ...historyDocs] : historyDocs;
  const missingPopCityIds = relevant.filter((c) => c.population === undefined).map((c) => c.id);
  const [slotContexts, summaries] = await Promise.all([
    deps.world.getSlotContextsByIds(relevant.map((c) => c.slot_id)),
    missingPopCityIds.length > 0
      ? deps.repository.findCitySummariesByIds(missingPopCityIds)
      : Promise.resolve([]),
  ]);
  const summaryById = new Map<string, CitySummaryDoc>(summaries.map((s) => [s.city_id, s]));
  const activeSlotCtx = activeDoc ? slotContexts.get(activeDoc.slot_id) : undefined;
  const activeCity =
    activeDoc && activeSlotCtx
      ? toMyCitySummary(activeDoc, activeSlotCtx, summaryById.get(activeDoc.id), player.avatar_id)
      : null;

  return {
    serverTime: deps.now(),
    activeCity,
    historyCities: buildHistoryCitySummaries(
      historyDocs,
      slotContexts,
      summaryById,
      player.avatar_id,
    ),
  };
}

async function removeStorageFileBestEffort(
  storage: VerifiedDataStorage,
  fileId: string | null | undefined,
): Promise<void> {
  if (!fileId) return;
  try {
    await storage.remove(fileId);
  } catch {
    // 清理云存储文件失败不阻断历史城市删除或快照切换。
  }
}

/** 永久清除指定历史城市的全部云存储文件与数据库记录（先验 history、先删文件与子集合、最后删主文档）。 */
export async function purgeHistoryCityAndFiles(
  deps: Pick<MyCityDeps, 'repository' | 'verifiedStorage'>,
  city: Pick<CityDoc, 'id' | 'status' | 'visit_file' | 'save_file' | 'verified_file'>,
): Promise<boolean> {
  const latest = await deps.repository.findCityById(city.id);
  if (latest?.status !== 'history') return false;
  await Promise.all([
    removeStorageFileBestEffort(deps.verifiedStorage, latest.visit_file ?? city.visit_file),
    removeStorageFileBestEffort(deps.verifiedStorage, latest.save_file ?? city.save_file),
    removeStorageFileBestEffort(deps.verifiedStorage, latest.verified_file ?? city.verified_file),
  ]);
  return deps.repository.purgeHistoryCityData(city.id);
}

/** 永久删除历史城市全部数据库记录与云存储文件（禁止删除在用或结束中的城市）。 */
export async function executeDeleteHistoryCity(
  deps: Pick<MyCityDeps, 'repository' | 'verifiedStorage' | 'now'>,
  player: PlayerDoc,
  cityId: string,
): Promise<CityDeleteHistoryResult> {
  assertActivePlayer(player);
  const city = await deps.repository.findCityById(cityId);
  if (city?.player_id !== player.id) {
    throw new AppError('NOT_FOUND', '历史城市不存在');
  }
  if (city.status !== 'history') {
    throw new AppError('BAD_REQUEST', '不能删除在用或结束中的城市');
  }
  const purged = await purgeHistoryCityAndFiles(deps, city);
  if (!purged) {
    throw new AppError('BAD_REQUEST', '不能删除在用或结束中的城市');
  }
  return { serverTime: deps.now(), cityId: city.id, deleted: true };
}

/** 城市改名：校验 12 字素与内容安全，单事务判定 30 天免费/付费直扣或违规免费（不占冷却）。 */
export async function executeRenameCity(
  deps: Pick<MyCityDeps, 'repository' | 'identity' | 'now'>,
  input: { player: PlayerDoc; openid: string; cityId: string; name: string },
): Promise<CityRenameResult> {
  assertActivePlayer(input.player);
  const validation = validateCityName(input.name);
  if (!validation.ok) {
    throw new AppError('BAD_REQUEST', '城市名称格式不合法');
  }
  const precheck = await deps.repository.findCityById(input.cityId);
  if (precheck?.player_id !== input.player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (isCityEndedOrEnding(precheck)) {
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  const moderation = await deps.identity.checkText(input.openid, validation.normalized);
  if (moderation === 'reject') {
    throw new AppError('NAME_REJECTED', '换一个名字');
  }
  if (moderation === 'unavailable') {
    throw new AppError('INTERNAL', '内容安全服务暂不可用，请稍后再试');
  }

  const serverNow = deps.now();
  const txRes = await deps.repository.renameCityTransaction({
    cityId: input.cityId,
    playerId: input.player.id,
    name: validation.normalized,
    serverNow,
    freeIntervalMs: RENAME_FREE_INTERVAL_MS,
    renameFee: BALANCE_CONFIG_V1.money.renameCityFee,
  });
  if (txRes.status === 'not_found') {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (txRes.status === 'city_ended') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  if (txRes.status === 'insufficient_money') {
    throw new AppError('BAD_REQUEST', '资金不足');
  }
  return {
    serverTime: serverNow,
    cityId: input.cityId,
    name: txRes.name,
    nameStatus: txRes.nameStatus,
    nameChangedAt: txRes.nameChangedAt,
    feeCharged: txRes.feeCharged,
    money: txRes.money,
  };
}

function hasForbiddenVisitChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[%?#\\\s]/.test(value);
}

function extractVisitRelativePath(visitFile: string): string | null {
  if (hasForbiddenVisitChars(visitFile) || visitFile.includes('..')) return null;
  if (!visitFile.startsWith('cloud://')) return visitFile;
  const match = CLOUD_VISIT_FILE_RE.exec(visitFile);
  if (!match) return null;
  const authority = match[1];
  const relative = match[2];
  if (!authority || !relative || authority.toLowerCase() === 'visit') return null;
  return relative;
}

/** 严格按白名单校验参观快照路径归属指定城市、序号匹配且无目录穿越或特殊字符。 */
export function assertValidVisitFile(cityId: string, visitFile: string, syncSeq?: number): void {
  const relative = extractVisitRelativePath(visitFile);
  const prefix = `visit/${cityId}/`;
  if (!relative?.startsWith(prefix)) {
    throw new AppError('BAD_REQUEST', '参观快照路径非法');
  }
  const filename = relative.slice(prefix.length);
  const match = VISIT_FILENAME_RE.exec(filename);
  if (!match) {
    throw new AppError('BAD_REQUEST', '参观快照路径非法');
  }
  if (syncSeq !== undefined && Number(match[1]) !== syncSeq) {
    throw new AppError('BAD_REQUEST', '参观快照路径非法');
  }
}

/** 登记参观快照路径（允许在用、结束中与历史城市调用，按 syncSeq 单调更新并清理旧快照）。 */
export async function executeRegisterCityVisit(
  deps: Pick<MyCityDeps, 'repository' | 'verifiedStorage' | 'now'>,
  player: PlayerDoc,
  input: { cityId: string; visitFile: string; syncSeq: number },
): Promise<CityRegisterVisitResult> {
  assertActivePlayer(player);
  assertValidVisitFile(input.cityId, input.visitFile, input.syncSeq);

  const txRes = await deps.repository.registerCityVisitSnapshot({
    cityId: input.cityId,
    playerId: player.id,
    visitFile: input.visitFile,
    syncSeq: input.syncSeq,
  });
  if (txRes.status === 'not_found') {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (txRes.status === 'updated' && txRes.supersededVisitFile) {
    await removeStorageFileBestEffort(deps.verifiedStorage, txRes.supersededVisitFile);
  }
  return {
    serverTime: deps.now(),
    cityId: input.cityId,
    visitFile: txRes.visitFile,
    updated: txRes.status === 'updated',
  };
}
