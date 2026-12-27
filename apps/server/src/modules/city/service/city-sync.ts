import {
  MAX_CREDIT_LIST_LIMIT,
  type BudgetByService,
  type CityInbox,
  type CitySyncRequest,
  type CitySyncResult,
  type Climate,
  type ExecutedAdResult,
  type ImmediateOp,
  type ImmediateOpReasonCode,
  type ImmediateOpStatus,
  type MaintenanceStatus,
  type OfflineClaimSummary,
  type PendingCredit,
  type RegionResultSummary,
  type SyncChanges,
  type TaxByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  buildBaselineChangesFromSave,
  calculateOfflineClaim,
  capDisplayXp,
  computeSaveHash,
  decodeCitySave,
  encodeVerifiedState,
  evaluateBankruptcyTransition,
  getBankruptcyRedline,
  getBorderTileIndex,
  isValidBorderCell,
  SIM_MAP_SIZE,
  updateXpLevelMilestones,
  VERIFIED_DATA_VERSION,
  verifyBaselineRebuild,
  verifySyncBatch,
  type BankruptcyTransitionResult,
  type CityMetaForVerify,
  type SimTerrainView,
  type SyncAuditClip,
  type TaxRateByClass,
  type VerifiedCityState,
} from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError, type IdGenerator } from '../../shared';
import type { TerrainService } from '../../terrain';
import type { OfflineClaimDraft, TradeService } from '../../trade';
import { resolveAdjacentSlotEdge, type SlotDoc } from '../../world';
import type {
  BorderExpiryGuard,
  BorderPairDoc,
  CityDoc,
  CityInboxDoc,
  CityRepository,
  CitySnapshotDoc,
  CitySummaryDoc,
  LastBatchImmediateOpRecord,
  LastBatchResult,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  evaluateImmediateOpCheck,
  getSideDoc,
  otherSideOf,
  parsePairSides,
  toImmediateOpResult,
} from './city-border';
import {
  recheckAllCityBorderPorts,
  type PlannedBorderRecheckMutation,
} from './city-border-recheck';
import { buildPlannedCitySnapshot } from './city-snapshot';
import { buildPlannedCitySummary } from './city-summary';
import { changesNeedTerrain, hasBaselineChangesData } from './city-sync-changes';
import {
  clearPendingFlagOnEndedCity,
  executePostCommitWrites,
  loadVerifiedStateOrEmpty,
  recoverPendingPostCommit,
  type PlannedTollTransfer,
  type PostCommitDeps,
} from './city-sync-postcommit';
import type { SlotClimateCache, TerrainViewCache } from './terrain-cache';

const DEFAULT_CONFLICT_RETRY_DELAY_MS = 50;
const MAX_CONFLICT_RETRY_DELAY_MS = 3_000;
const MAX_CREDIT_PAGES = 100;
const MS_PER_GAME_DAY =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour *
  BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay *
  1_000;

export interface SyncCityDeps extends PostCommitDeps {
  terrain?: TerrainService;
  terrainCache?: TerrainViewCache;
  climateCache?: SlotClimateCache;
  generateId: IdGenerator;
  conflictRetryDelayMs?: number;
}

export interface SyncCityInput {
  player: PlayerDoc;
  request: CitySyncRequest;
  syncIntervalSec: number;
  maintenance: MaintenanceStatus;
}

interface ComputedSyncBatch {
  nextVerifiedState: VerifiedCityState;
  adjustDelta: number;
  nextMoney: number;
  nextXp: number;
  nextXpTotal: number;
  nextXpLevelAt: number[];
  nextCreditsApplied: number;
  nextVerifiedTaxByClass: TaxByClass;
  nextVerifiedHoursMilli: number;
  effectiveTaxByClass: TaxRateByClass;
  isOfflineGap: boolean;
  audit: SyncAuditClip;
}

interface SyncPlan {
  batch: ComputedSyncBatch;
  bankruptcy: BankruptcyTransitionResult;
  effectiveBudgetByService: BudgetByService;
  gameDate: number;
  offlineClaimDraft: OfflineClaimDraft | null;
  plannedImmediateOps: LastBatchImmediateOpRecord[];
  plannedRecheckMutations: PlannedBorderRecheckMutation[];
  cityEndReason: string | null;
  expiredBorderPort: BorderExpiryGuard | null;
  plannedTollTransfer: PlannedTollTransfer | null;
  hasVerifiedAdGrants: boolean;
  regionResult: RegionResultSummary | null;
  plannedSummary: CitySummaryDoc | null;
  plannedSnapshot: CitySnapshotDoc | null;
}

/** 构造已核数据文件云存储路径（附唯一尝试 ID 避免同 sync_seq 并发请求相互覆盖或误删）。 */
export function buildVerifiedFilePath(cityId: string, syncSeq: number, attemptId?: string): string {
  const suffix = attemptId && attemptId.length > 0 ? `_${attemptId}` : '';
  return `verified/${cityId}/${String(syncSeq)}${suffix}.ctvf.gz`;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function computeGameDate(clockOrigin: number, timestampMs: number): number {
  return Math.max(0, Math.floor((timestampMs - clockOrigin) / MS_PER_GAME_DAY));
}

function toProtocolInbox(inbox: CityInboxDoc | null): CityInbox {
  if (!inbox) {
    return { creditSeq: 0, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 };
  }
  return {
    creditSeq: inbox.credit_seq,
    portsVersion: inbox.ports_version,
    mailVersion: inbox.mail_version,
    adjustFlag: inbox.adjust_flag,
    tollPending: inbox.toll_pending,
  };
}

function draftToOfflineClaimSummary(draft: OfflineClaimDraft | null): OfflineClaimSummary | null {
  if (!draft) return null;
  return {
    id: draft.id,
    fromTime: draft.from_time,
    toTime: draft.to_time,
    capHours: draft.cap_hours,
    extraHours: draft.extra_hours,
    taxByClass: draft.tax_by_class,
    maintenance: draft.maintenance,
    tollsShown: draft.tolls_shown,
    doubled: false,
    extended: false,
  };
}

function assertValidSaveHeader(cityId: string, saveFile: string): void {
  if (saveFile.includes('..') || saveFile.includes('\\')) {
    throw new AppError('BAD_REQUEST', '存档路径非法');
  }
  const expectedPath = `saves/${cityId}/full.ctsv.gz`;
  if (saveFile === expectedPath) return;
  const isCloudFileId =
    saveFile.startsWith('cloud://') &&
    saveFile.endsWith(`/${expectedPath}`) &&
    saveFile.length > 'cloud://'.length + expectedPath.length + 1;
  if (!isCloudFileId) {
    throw new AppError('BAD_REQUEST', '存档路径不归属当前城市');
  }
}

async function listCreditsAfterSeq(
  trade: TradeService,
  cityId: string,
  afterSeq: number,
  maxSeq?: number,
): Promise<PendingCredit[]> {
  const all: PendingCredit[] = [];
  let cursor = afterSeq;
  for (let pageIndex = 0; pageIndex < MAX_CREDIT_PAGES; pageIndex += 1) {
    const page = await trade.listCredits(cityId, cursor, MAX_CREDIT_LIST_LIMIT);
    if (page.credits.length === 0) break;
    for (const credit of page.credits) {
      if (maxSeq !== undefined && credit.seq > maxSeq) {
        return all;
      }
      all.push(credit);
      cursor = credit.seq;
    }
    if (page.credits.length < MAX_CREDIT_LIST_LIMIT || cursor >= page.latestSeq) {
      break;
    }
  }
  return all;
}

function hasEdgeRailTile(changes: SyncChanges): boolean {
  const maxCoord = SIM_MAP_SIZE - 1;
  return changes.railsUpsert.some((rail) =>
    rail.tiles.some((tile) => {
      const x = tile & 255;
      const y = tile >> 8;
      return x === 0 || y === 0 || x === maxCoord || y === maxCoord;
    }),
  );
}

interface SyncAttemptBorderCache {
  readonly neighborSlotCache: Map<string, SlotDoc | null>;
  readonly neighborVerifiedCache: Map<string, VerifiedCityState>;
  loadCityBorderPairs(): Promise<BorderPairDoc[]>;
}

function createSyncAttemptBorderCache(
  repository: CityRepository,
  cityId: string,
): SyncAttemptBorderCache {
  let pairsPromise: Promise<BorderPairDoc[]> | undefined;
  return {
    neighborSlotCache: new Map<string, SlotDoc | null>(),
    neighborVerifiedCache: new Map<string, VerifiedCityState>(),
    loadCityBorderPairs() {
      pairsPromise ??= repository.listBorderPairsByCity(cityId);
      return pairsPromise;
    },
  };
}

async function resolveNeighborSlotCached(
  deps: SyncCityDeps,
  slotId: string,
  cache: Map<string, SlotDoc | null>,
): Promise<SlotDoc | null> {
  if (cache.has(slotId)) return cache.get(slotId) ?? null;
  const slot = await deps.world.findSlotById(slotId);
  cache.set(slotId, slot);
  return slot;
}

async function addEdgeTileForNeighborSlot(params: {
  deps: SyncCityDeps;
  ourSlot: SlotDoc;
  neighborSlotId: string;
  cell: number;
  neighborSlotCache: Map<string, SlotDoc | null>;
  out: Set<number>;
}): Promise<void> {
  if (!isValidBorderCell(params.cell)) return;
  const neighborSlot = await resolveNeighborSlotCached(
    params.deps,
    params.neighborSlotId,
    params.neighborSlotCache,
  );
  const edge = neighborSlot ? resolveAdjacentSlotEdge(params.ourSlot, neighborSlot) : null;
  if (edge) params.out.add(getBorderTileIndex(edge, params.cell));
}

async function resolveRailOpBorderCell(
  deps: SyncCityDeps,
  op: ImmediateOp,
): Promise<number | undefined> {
  if (op.type === 'build_border') return op.cell;
  if (op.type === 'connect_border') {
    return (await deps.repository.findBorderPairById(op.pairId))?.ports.rail?.cell;
  }
  return undefined;
}

async function collectExistingRailBorderTiles(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  allowed: Set<number>;
}): Promise<void> {
  const existingPairs = await params.borderCache.loadCityBorderPairs();
  for (const pair of existingPairs) {
    if (!pair.ports.rail) continue;
    const neighborSlotId = pair.slot_a === params.ourSlot.id ? pair.slot_b : pair.slot_a;
    await addEdgeTileForNeighborSlot({
      deps: params.deps,
      ourSlot: params.ourSlot,
      neighborSlotId,
      cell: pair.ports.rail.cell,
      neighborSlotCache: params.borderCache.neighborSlotCache,
      out: params.allowed,
    });
  }
}

async function collectOpRailBorderTiles(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  immediateOps: readonly ImmediateOp[] | undefined;
  allowed: Set<number>;
}): Promise<void> {
  for (const op of params.immediateOps ?? []) {
    if (op.kind !== 'rail') continue;
    const parsed = parsePairSides(op.pairId, params.ourSlot.id);
    if (!parsed) continue;
    const cell = await resolveRailOpBorderCell(params.deps, op);
    if (cell === undefined) continue;
    await addEdgeTileForNeighborSlot({
      deps: params.deps,
      ourSlot: params.ourSlot,
      neighborSlotId: parsed.neighborSlotId,
      cell,
      neighborSlotCache: params.borderCache.neighborSlotCache,
      out: params.allowed,
    });
  }
}

async function collectAllowedBorderRailTiles(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc | null;
  changes: SyncChanges;
  immediateOps?: readonly ImmediateOp[];
}): Promise<ReadonlySet<number> | undefined> {
  const { deps, borderCache, ourSlot, changes, immediateOps } = params;
  if (!ourSlot || !hasEdgeRailTile(changes)) return undefined;
  const allowed = new Set<number>();
  await collectExistingRailBorderTiles({ deps, borderCache, ourSlot, allowed });
  await collectOpRailBorderTiles({ deps, borderCache, ourSlot, immediateOps, allowed });
  return allowed.size > 0 ? allowed : undefined;
}

function hasRailFreightStationUpsert(changes: SyncChanges): boolean {
  return changes.objectsUpsert.some(
    (obj) =>
      obj.kind === 'transport_facility' &&
      (obj.subtype === 'rail_freight_station' || obj.subtype === 'railFreightStation'),
  );
}

async function collectExistingStationBorderTiles(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  allowed: Set<number>;
}): Promise<Set<string>> {
  const { deps, borderCache, ourSlot, allowed } = params;
  const seenPairIds = new Set<string>();
  for (const pair of await borderCache.loadCityBorderPairs()) {
    seenPairIds.add(pair.id);
    const railPort = pair.ports.rail;
    if (!railPort) continue;
    const ourSide: 'a' | 'b' = pair.slot_a === ourSlot.id ? 'a' : 'b';
    const hasAllowableHead =
      getSideDoc(railPort, otherSideOf(ourSide)).head === 'rail' ||
      getSideDoc(railPort, ourSide).head === 'freight_station';
    if (!hasAllowableHead) continue;
    await addEdgeTileForNeighborSlot({
      deps,
      ourSlot,
      neighborSlotId: ourSide === 'a' ? pair.slot_b : pair.slot_a,
      cell: railPort.cell,
      neighborSlotCache: borderCache.neighborSlotCache,
      out: allowed,
    });
  }
  return seenPairIds;
}

async function collectOpStationBorderTiles(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  immediateOps: readonly ImmediateOp[] | undefined;
  seenPairIds: ReadonlySet<string>;
  allowed: Set<number>;
}): Promise<void> {
  const { deps, borderCache, ourSlot, immediateOps, seenPairIds, allowed } = params;
  for (const op of immediateOps ?? []) {
    if (op.type !== 'connect_border' || op.kind !== 'rail' || seenPairIds.has(op.pairId)) continue;
    const parsed = parsePairSides(op.pairId, ourSlot.id);
    if (!parsed) continue;
    const railPort = (await deps.repository.findBorderPairById(op.pairId))?.ports.rail;
    if (!railPort || getSideDoc(railPort, otherSideOf(parsed.ourSide)).head !== 'rail') continue;
    await addEdgeTileForNeighborSlot({
      deps,
      ourSlot,
      neighborSlotId: parsed.neighborSlotId,
      cell: railPort.cell,
      neighborSlotCache: borderCache.neighborSlotCache,
      out: allowed,
    });
  }
}

async function collectAllowedBorderStationTiles(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc | null;
  changes: SyncChanges;
  immediateOps?: readonly ImmediateOp[];
}): Promise<ReadonlySet<number> | undefined> {
  const { deps, borderCache, ourSlot, changes, immediateOps } = params;
  if (!ourSlot || !hasRailFreightStationUpsert(changes)) return undefined;
  const allowed = new Set<number>();
  const seenPairIds = await collectExistingStationBorderTiles({
    deps,
    borderCache,
    ourSlot,
    allowed,
  });
  await collectOpStationBorderTiles({
    deps,
    borderCache,
    ourSlot,
    immediateOps,
    seenPairIds,
    allowed,
  });
  return allowed.size > 0 ? allowed : undefined;
}

async function collectServerCancelledConstructionIds(
  borderCache: SyncAttemptBorderCache,
  cityId: string,
  clientIds: readonly number[],
): Promise<ReadonlySet<number>> {
  const confirmed = new Set<number>();
  if (clientIds.length === 0) return confirmed;
  const pairs = await borderCache.loadCityBorderPairs();
  for (const pair of pairs) {
    const side: 'a' | 'b' = pair.city_a === cityId ? 'a' : 'b';
    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      const cancelledId = port ? getSideDoc(port, side).cancelled_construction : null;
      if (cancelledId != null) {
        confirmed.add(cancelledId);
      }
    }
  }
  return confirmed;
}

async function readSaveBytes(
  storage: VerifiedDataStorage,
  saveFile: string,
): Promise<Uint8Array | null> {
  try {
    return await storage.read(saveFile);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INTERNAL', '云存档暂不可用，请重试');
  }
}

async function tryBuildTrustedSaveBaseline(
  storage: VerifiedDataStorage,
  city: CityDoc,
  fallbackChanges: SyncChanges,
): Promise<{
  fullChanges: SyncChanges;
  trustedCreditsApplied: number;
} | null> {
  if (!city.save_file || !city.save_hash) return null;
  const bytes = await readSaveBytes(storage, city.save_file);
  if (!bytes) {
    if (!hasBaselineChangesData(fallbackChanges)) {
      throw new AppError('INTERNAL', '云存档暂不可用，请重试');
    }
    return null;
  }
  if (computeSaveHash(bytes) !== city.save_hash) {
    throw new AppError('BAD_REQUEST', '云存档哈希与服务端登记不一致');
  }
  try {
    const decoded = decodeCitySave(bytes);
    return {
      fullChanges: buildBaselineChangesFromSave(decoded),
      trustedCreditsApplied: decoded.header.creditsApplied,
    };
  } catch {
    throw new AppError('BAD_REQUEST', '云存档内容损坏，无法重建基线');
  }
}

function resolveEffectiveBudgetByService(city: CityDoc, request: CitySyncRequest): BudgetByService {
  if (request.partIndex < request.partCount) {
    return { ...city.budget_by_service };
  }
  return request.budgetByService ? { ...request.budgetByService } : { ...city.budget_by_service };
}

function buildCityMeta(
  city: CityDoc,
  player: PlayerDoc,
  budgetByService: BudgetByService,
): CityMetaForVerify {
  return {
    level: city.level,
    xp: city.xp,
    money: city.money,
    creditsApplied: city.credits_applied,
    lastSyncAt: city.last_sync_at,
    taxByClass: city.tax_by_class,
    budgetByService,
    verifiedTaxByClass: city.verified_tax_by_class,
    verifiedHoursMilli: city.verified_hours_milli,
    isBot: player.kind === 'bot',
  };
}

function resolveRebuildCreditsApplied(
  city: CityDoc,
  inbox: CityInboxDoc | null,
  reportedCreditsApplied: number,
  trustedCreditsApplied?: number,
): number {
  if (trustedCreditsApplied !== undefined) {
    if (reportedCreditsApplied < trustedCreditsApplied) {
      throw new AppError('BAD_REQUEST', '重建基线的入账进度不能低于存档已登记值');
    }
    return inbox ? Math.min(trustedCreditsApplied, inbox.credit_seq) : trustedCreditsApplied;
  }
  const minCreditsApplied = city.save_credits_applied ?? 0;
  if (reportedCreditsApplied < minCreditsApplied) {
    throw new AppError('BAD_REQUEST', '重建基线的入账进度不能低于存档已登记值');
  }
  return inbox ? Math.min(reportedCreditsApplied, inbox.credit_seq) : reportedCreditsApplied;
}

function assertBaselineRebuildPreconditions(
  city: CityDoc,
  request: CitySyncRequest,
): { rebuild: NonNullable<CitySyncRequest['baselineRebuild']>; expectedSaveHash: string } {
  const rebuild = request.baselineRebuild;
  if (!rebuild || !city.save_hash) {
    throw new AppError('BAD_REQUEST', '服务端尚未登记完整存档哈希，无法重建基线');
  }
  if (rebuild.saveHash !== city.save_hash) {
    throw new AppError(
      'BAD_REQUEST',
      `存档哈希不匹配：上报 ${rebuild.saveHash}，服务端登记 ${city.save_hash}`,
    );
  }
  return { rebuild, expectedSaveHash: city.save_hash };
}

async function loadBaselineUnappliedCredits(params: {
  trade: TradeService;
  city: CityDoc;
  inbox: CityInboxDoc | null;
  requestCreditsApplied: number;
  rebuildCreditsApplied: number;
  trustedCreditsApplied?: number;
}): Promise<{
  saveCreditsApplied: number;
  targetClientCreditsApplied: number;
  unappliedCredits: PendingCredit[];
}> {
  const {
    trade,
    city,
    inbox,
    requestCreditsApplied,
    rebuildCreditsApplied,
    trustedCreditsApplied,
  } = params;
  const saveCreditsApplied = resolveRebuildCreditsApplied(
    city,
    inbox,
    rebuildCreditsApplied,
    trustedCreditsApplied,
  );
  const rawTarget = Math.max(saveCreditsApplied, requestCreditsApplied);
  const targetClientCreditsApplied = inbox ? Math.min(rawTarget, inbox.credit_seq) : rawTarget;
  const unappliedCredits =
    targetClientCreditsApplied > saveCreditsApplied
      ? await listCreditsAfterSeq(trade, city.id, saveCreditsApplied, targetClientCreditsApplied)
      : [];
  return { saveCreditsApplied, targetClientCreditsApplied, unappliedCredits };
}

async function loadTerrainViewIfNeeded(
  deps: SyncCityDeps,
  ourSlot: SlotDoc | null,
  changes: SyncChanges,
): Promise<SimTerrainView | undefined> {
  if (!changesNeedTerrain(changes)) {
    return undefined;
  }
  const terrainFileId = ourSlot?.terrain_file_id;
  const terrainService = deps.terrain;
  const terrainCache = deps.terrainCache;
  if (!terrainFileId || !terrainService || !terrainCache) {
    return undefined;
  }
  return terrainCache.getOrLoad(terrainFileId, (fileId) => terrainService.getTerrainFile(fileId));
}

interface BaselineRebuildBatchParams {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  player: PlayerDoc;
  inbox: CityInboxDoc | null;
  ourSlot: SlotDoc | null;
  cityClimate: Climate | undefined;
  effectiveBudgetByService: BudgetByService;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  serverNow: number;
}

function computeIsOfflineGap(
  lastSyncAt: number,
  serverNow: number,
  playerKind: PlayerDoc['kind'],
): { elapsedSec: number; isOfflineGap: boolean } {
  const offlineThresholdSec =
    playerKind === 'bot'
      ? BALANCE_CONFIG_V1.time.offlineThresholdBotSec
      : BALANCE_CONFIG_V1.time.offlineThresholdHumanSec;
  const elapsedSec = Math.max(0, Math.floor((serverNow - lastSyncAt) / 1_000));
  return { elapsedSec, isOfflineGap: elapsedSec > offlineThresholdSec };
}

function sumCreditsAfterSeq(credits: readonly PendingCredit[], afterSeq: number): number {
  let total = 0;
  for (const credit of credits) {
    if (credit.seq > afterSeq) {
      total += credit.amount;
    }
  }
  return total;
}

function toBaselineComputedBatch(
  city: CityDoc,
  player: PlayerDoc,
  rebuildRes: Extract<ReturnType<typeof verifyBaselineRebuild>, { ok: true }>,
  unappliedCredits: readonly PendingCredit[],
  serverNow: number,
): ComputedSyncBatch {
  const { isOfflineGap } = computeIsOfflineGap(city.last_sync_at, serverNow, player.kind);
  const rawMoney = rebuildRes.expectedMoneyAfterCredits;
  const maxAllowedBankruptMoney =
    city.money + sumCreditsAfterSeq(unappliedCredits, city.credits_applied);
  const clampBankruptMoney =
    city.bankrupt_since !== null &&
    (city.save_seq < city.sync_seq || rawMoney > maxAllowedBankruptMoney);
  const nextMoney = clampBankruptMoney ? Math.min(rawMoney, maxAllowedBankruptMoney) : rawMoney;
  const adjustDelta = nextMoney - rawMoney;
  const nextCreditsApplied =
    city.bankrupt_since !== null
      ? Math.max(rebuildRes.creditsApplied, city.credits_applied)
      : rebuildRes.creditsApplied;
  return {
    nextVerifiedState: rebuildRes.verifiedState,
    adjustDelta,
    nextMoney,
    nextXp: capDisplayXp(city.xp_total, city.level),
    nextXpTotal: city.xp_total,
    nextXpLevelAt: updateXpLevelMilestones(city.xp_level_at ?? [], city.xp_total, serverNow),
    nextCreditsApplied,
    nextVerifiedTaxByClass: city.verified_tax_by_class,
    nextVerifiedHoursMilli: city.verified_hours_milli,
    effectiveTaxByClass: { ...city.tax_by_class },
    isOfflineGap,
    audit: rebuildRes.audit,
  };
}

async function loadBaselineRebuildAuxInputs(params: {
  base: BaselineRebuildBatchParams;
  fullChanges: SyncChanges;
  rebuildCreditsApplied: number;
  trustedCreditsApplied: number | undefined;
}) {
  const { deps, borderCache, city, inbox, ourSlot, request } = params.base;
  const [creditsCtx, terrain, allowedBorderRailTiles, allowedBorderStationTiles] =
    await Promise.all([
      loadBaselineUnappliedCredits({
        trade: deps.trade,
        city,
        inbox,
        requestCreditsApplied: request.creditsApplied,
        rebuildCreditsApplied: params.rebuildCreditsApplied,
        trustedCreditsApplied: params.trustedCreditsApplied,
      }),
      loadTerrainViewIfNeeded(deps, ourSlot, params.fullChanges),
      collectAllowedBorderRailTiles({ deps, borderCache, ourSlot, changes: params.fullChanges }),
      collectAllowedBorderStationTiles({ deps, borderCache, ourSlot, changes: params.fullChanges }),
    ]);
  return { creditsCtx, terrain, allowedBorderRailTiles, allowedBorderStationTiles };
}

async function computeBaselineRebuildBatch(
  params: BaselineRebuildBatchParams,
): Promise<ComputedSyncBatch> {
  const { deps, city, request, prevVerified, serverNow } = params;
  const { rebuild, expectedSaveHash } = assertBaselineRebuildPreconditions(city, request);
  const [trustedBaseline, adSpeedups] = await Promise.all([
    tryBuildTrustedSaveBaseline(deps.verifiedStorage, city, rebuild.fullChanges),
    deps.trade.getConstructionAdSpeedups(city.id),
  ]);
  const fullChanges = trustedBaseline ? trustedBaseline.fullChanges : rebuild.fullChanges;
  const aux = await loadBaselineRebuildAuxInputs({
    base: params,
    fullChanges,
    rebuildCreditsApplied: rebuild.creditsApplied,
    trustedCreditsApplied: trustedBaseline?.trustedCreditsApplied,
  });

  const rebuildRes = verifyBaselineRebuild({
    rebuild: {
      saveHash: rebuild.saveHash,
      fullChanges,
      creditsApplied: aux.creditsCtx.saveCreditsApplied,
    },
    expectedSaveHash,
    saveMoney: city.save_money ?? 0,
    cityMeta: { level: city.level, budgetByService: params.effectiveBudgetByService },
    unappliedCredits: aux.creditsCtx.unappliedCredits,
    targetCreditsApplied: aux.creditsCtx.targetClientCreditsApplied,
    nextSyncSeq: city.sync_seq + 1,
    serverNow,
    existingPorts: prevVerified.ports,
    existingSaleCaps: prevVerified.saleCaps,
    existingClearedForestRuns: prevVerified.clearedForestRuns,
    existingPaidForestCredit: prevVerified.paidForestCredit,
    adSpeedups,
    allowedBorderRailTiles: aux.allowedBorderRailTiles,
    allowedBorderStationTiles: aux.allowedBorderStationTiles,
    terrain: aux.terrain,
    ...(params.cityClimate !== undefined ? { cityClimate: params.cityClimate } : {}),
  });
  if (!rebuildRes.ok) {
    throw new AppError('BAD_REQUEST', rebuildRes.reason);
  }
  return toBaselineComputedBatch(
    city,
    params.player,
    rebuildRes,
    aux.creditsCtx.unappliedCredits,
    serverNow,
  );
}

interface BatchVerificationParams {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  inbox: CityInboxDoc | null;
  ourSlot: SlotDoc | null;
  cityClimate: Climate | undefined;
  effectiveBudgetByService: BudgetByService;
  player: PlayerDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  serverNow: number;
}

async function loadBatchVerifyInputs(params: BatchVerificationParams, nextCreditsApplied: number) {
  const { deps, borderCache, city, ourSlot, request } = params;
  const [
    newlyAppliedCredits,
    adSpeedups,
    serverCancelledConstructionIds,
    terrain,
    allowedBorderRailTiles,
    allowedBorderStationTiles,
  ] = await Promise.all([
    nextCreditsApplied > city.credits_applied
      ? listCreditsAfterSeq(deps.trade, city.id, city.credits_applied, nextCreditsApplied)
      : Promise.resolve([]),
    deps.trade.getConstructionAdSpeedups(city.id),
    collectServerCancelledConstructionIds(
      borderCache,
      city.id,
      request.changes.constructionsCancel.clientCancelledBorderConstructionIds,
    ),
    loadTerrainViewIfNeeded(deps, ourSlot, request.changes),
    collectAllowedBorderRailTiles({
      deps,
      borderCache,
      ourSlot,
      changes: request.changes,
      immediateOps: request.immediateOps,
    }),
    collectAllowedBorderStationTiles({
      deps,
      borderCache,
      ourSlot,
      changes: request.changes,
      immediateOps: request.immediateOps,
    }),
  ]);
  return {
    newlyAppliedCredits,
    adSpeedups,
    serverCancelledConstructionIds,
    terrain,
    allowedBorderRailTiles,
    allowedBorderStationTiles,
  };
}

async function computeBatchVerification(
  params: BatchVerificationParams,
): Promise<ComputedSyncBatch> {
  if (params.request.baselineRebuild) {
    return computeBaselineRebuildBatch(params);
  }
  const { city, inbox, player, request, prevVerified, serverNow } = params;
  const maxCreditSeq = inbox?.credit_seq ?? 0;
  const nextCreditsApplied = Math.max(
    city.credits_applied,
    Math.min(request.creditsApplied, maxCreditSeq),
  );
  const loaded = await loadBatchVerifyInputs(params, nextCreditsApplied);
  const needClimate = request.changes.objectsUpsert.length > 0 && params.cityClimate !== undefined;
  const verifyRes = verifySyncBatch({
    verifiedState: { ...prevVerified, syncSeq: city.sync_seq },
    cityMeta: buildCityMeta(city, player, params.effectiveBudgetByService),
    request,
    serverNow,
    newlyAppliedCredits: loaded.newlyAppliedCredits,
    adSpeedupsByConstructionId: loaded.adSpeedups,
    serverCancelledConstructionIds: loaded.serverCancelledConstructionIds,
    allowedBorderRailTiles: loaded.allowedBorderRailTiles,
    allowedBorderStationTiles: loaded.allowedBorderStationTiles,
    terrain: loaded.terrain,
    ...(needClimate ? { cityClimate: params.cityClimate } : {}),
  });

  const nextXpTotal = city.xp_total + verifyRes.verifiedXpDelta;
  return {
    nextVerifiedState: verifyRes.nextVerifiedState,
    adjustDelta: verifyRes.adjustDelta,
    nextMoney: verifyRes.nextMoney,
    nextXp: capDisplayXp(nextXpTotal, city.level),
    nextXpTotal,
    nextXpLevelAt: updateXpLevelMilestones(city.xp_level_at ?? [], nextXpTotal, serverNow),
    nextCreditsApplied,
    nextVerifiedTaxByClass: verifyRes.nextVerifiedTaxByClass,
    nextVerifiedHoursMilli: verifyRes.nextVerifiedHoursMilli,
    effectiveTaxByClass: verifyRes.effectiveTaxByClass,
    isOfflineGap: verifyRes.isOfflineGap,
    audit: verifyRes.audit,
  };
}

function buildOfflineClaimDraftIfEligible(params: {
  city: CityDoc;
  player: PlayerDoc;
  prevVerified: VerifiedCityState;
  isOfflineGap: boolean;
  isBaselineRebuild: boolean;
  gameDate: number;
  serverNow: number;
}): OfflineClaimDraft | null {
  if (params.isBaselineRebuild || !params.isOfflineGap) return null;
  const calc = calculateOfflineClaim({
    cityId: params.city.id,
    fromTime: params.city.last_sync_at,
    toTime: params.serverNow,
    isBot: params.player.kind === 'bot',
    taxRateByClass: params.city.tax_by_class,
    verifiedTaxByClass: params.city.verified_tax_by_class,
    verifiedHoursMilli: params.city.verified_hours_milli,
    hourlyMaintenanceFloor: params.prevVerified.totals.hourlyMaintenanceFloor,
  });
  if (!calc) return null;
  return {
    id: calc.claim.id,
    city_id: params.city.id,
    from_time: calc.claim.fromTime,
    to_time: calc.claim.toTime,
    cap_hours: calc.claim.capHours,
    extra_hours: calc.claim.extraHours,
    tax_rate_by_class: params.city.tax_by_class,
    tax_by_class: calc.claim.taxByClass,
    maintenance: calc.claim.maintenance,
    tolls_shown: calc.claim.tollsShown,
    total_tax: calc.totalTax,
    game_date: params.gameDate,
  };
}

function buildImmediateOpRecord(params: {
  op: ImmediateOp;
  side: 'a' | 'b';
  status: ImmediateOpStatus;
  reasonCode?: ImmediateOpReasonCode;
  resolvedHead?: LastBatchImmediateOpRecord['head'];
  headSince?: number;
  freezesDeadline?: boolean;
}): LastBatchImmediateOpRecord {
  const { op, side, status, reasonCode, resolvedHead, headSince, freezesDeadline } = params;
  const record: LastBatchImmediateOpRecord = {
    opId: op.opId,
    type: op.type,
    pairId: op.pairId,
    kind: op.kind,
    side,
    status,
  };
  if (resolvedHead !== undefined) record.head = resolvedHead;
  else if (op.head !== undefined) record.head = op.head;
  if (op.cell !== undefined) record.cell = op.cell;
  if (op.constructionId !== undefined) record.constructionId = op.constructionId;
  if (op.schemeCost !== undefined) record.schemeCost = op.schemeCost;
  if (headSince !== undefined) record.schemeFinishAt = headSince;
  if (freezesDeadline !== undefined) record.freezesDeadline = freezesDeadline;
  if (reasonCode !== undefined) record.reasonCode = reasonCode;
  return record;
}

async function planSingleImmediateOp(params: {
  op: ImmediateOp;
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  nextVerifiedState: VerifiedCityState;
  cityBorderPairs: readonly BorderPairDoc[];
  ourSlot: SlotDoc | null;
  serverNow: number;
}): Promise<LastBatchImmediateOpRecord> {
  const { op, deps, borderCache, city, nextVerifiedState, cityBorderPairs, ourSlot, serverNow } =
    params;
  const existingPair = await deps.repository.findBorderPairById(op.pairId);
  const check = await evaluateImmediateOpCheck({
    op,
    city,
    verifiedState: nextVerifiedState,
    existingPair,
    cityBorderPairs,
    repository: deps.repository,
    verifiedStorage: deps.verifiedStorage,
    world: deps.world,
    nowMs: serverNow,
    ourSlot,
    neighborSlotCache: borderCache.neighborSlotCache,
    neighborVerifiedCache: borderCache.neighborVerifiedCache,
  });
  const side = check.parsed?.ourSide ?? 'a';
  if (check.reasonCode) {
    return buildImmediateOpRecord({ op, side, status: 'rejected', reasonCode: check.reasonCode });
  }
  if (
    (op.type === 'build_border' || op.type === 'connect_border') &&
    !nextVerifiedState.ports.some((p) => p.pairId === op.pairId && p.kind === op.kind)
  ) {
    nextVerifiedState.ports.push({ pairId: op.pairId, kind: op.kind, side });
  }
  return buildImmediateOpRecord({
    op,
    side,
    status: 'accepted',
    resolvedHead: check.resolvedHead,
    headSince: check.headSince,
    freezesDeadline: check.freezesDeadline,
  });
}

async function planImmediateOps(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  request: CitySyncRequest;
  nextVerifiedState: VerifiedCityState;
  ourSlot: SlotDoc | null;
  serverNow: number;
}): Promise<LastBatchImmediateOpRecord[]> {
  const ops = params.request.immediateOps ?? [];
  if (ops.length === 0) return [];
  const cityBorderPairs = await params.borderCache.loadCityBorderPairs();
  const planned: LastBatchImmediateOpRecord[] = [];
  for (const op of ops) {
    planned.push(await planSingleImmediateOp({ ...params, op, cityBorderPairs }));
  }
  return planned;
}

function hasTopologyOrPopulationChanges(changes: SyncChanges): boolean {
  const counts = [
    changes.roadsUpsert.length,
    changes.roadsRemove.length,
    changes.railsUpsert.length,
    changes.railsRemove.length,
    changes.objectsUpsert.length,
    changes.objectsRemove.length,
    changes.buildingsUpsert.length,
    changes.buildingsRemove.length,
    changes.constructionsCancel.cancelledIds.length,
    changes.constructionsCancel.clientCancelledBorderConstructionIds.length,
  ];
  return counts.some((count) => count > 0);
}

function hasXpMilestoneChanged(prevXpAt: readonly number[], nextXpAt: readonly number[]): boolean {
  for (let i = 0; i < nextXpAt.length; i += 1) {
    if ((nextXpAt[i] ?? 0) !== (prevXpAt[i] ?? 0)) return true;
  }
  return false;
}

function shouldRunFullBorderRecheck(params: {
  city: CityDoc;
  nextXpLevelAt: readonly number[];
  inbox: CityInboxDoc | null;
  changes: SyncChanges;
  hadPendingPostCommit: boolean;
  serverNow: number;
}): boolean {
  const { city, nextXpLevelAt, inbox, changes, hadPendingPostCommit, serverNow } = params;
  if (hadPendingPostCommit || city.running_port !== null) return true;
  if (hasTopologyOrPopulationChanges(changes) || (inbox?.ports_version ?? 0) > 0) return true;
  if (city.protected_until <= serverNow && city.last_sync_at < city.protected_until) return true;
  return hasXpMilestoneChanged(city.xp_level_at ?? [], nextXpLevelAt);
}

function resolveBankruptcyClockRef(city: CityDoc): number {
  return Math.max(city.last_sync_at, city.last_batch_result?.intermediateStampedAt ?? 0);
}

function evaluateCityBankruptcy(
  city: CityDoc,
  player: PlayerDoc,
  request: CitySyncRequest,
  batch: ComputedSyncBatch,
  serverNow: number,
): BankruptcyTransitionResult {
  const isIntermediatePart = request.partIndex < request.partCount;
  const redline = getBankruptcyRedline(city.level);
  if (isIntermediatePart) {
    if (city.bankrupt_since === null) {
      return {
        redline,
        inProtection: false,
        bankruptSince: null,
        bankruptDeadline: null,
        bankruptOnlineLeftSec: null,
        shouldEndCity: false,
        event: 'none',
      };
    }
    if (batch.nextMoney > redline) {
      return {
        redline,
        inProtection: true,
        bankruptSince: city.bankrupt_since,
        bankruptDeadline: city.bankrupt_deadline,
        bankruptOnlineLeftSec: city.bankrupt_online_left ?? null,
        shouldEndCity: false,
        event: 'none',
      };
    }
  }
  const clockRef = resolveBankruptcyClockRef(city);
  const { elapsedSec, isOfflineGap } = computeIsOfflineGap(clockRef, serverNow, player.kind);
  return evaluateBankruptcyTransition({
    level: city.level,
    money: batch.nextMoney,
    nowMs: serverNow,
    elapsedOnlineSec: isOfflineGap ? 0 : elapsedSec,
    isOfflineGap,
    bankruptSince: city.bankrupt_since,
    bankruptDeadline: city.bankrupt_deadline,
    bankruptOnlineLeftSec: city.bankrupt_online_left ?? null,
  });
}

function detectCityEndReason(bankruptcyShouldEnd: boolean, portExpired: boolean): string | null {
  if (bankruptcyShouldEnd) {
    return 'bankrupt';
  }
  if (portExpired) {
    return 'border_deadline';
  }
  return null;
}

function planTollTransfer(
  city: CityDoc,
  inbox: CityInboxDoc | null,
  serverNow: number,
): PlannedTollTransfer | null {
  if (!inbox || inbox.toll_pending <= 0) return null;
  const intervalMs = BALANCE_CONFIG_V1.time.tollPayoutMergeIntervalSec * 1_000;
  const firstSyncAfterEnter = city.sync_seq === 0 || city.last_sync_at <= city.session_at;
  const elapsedEnough = serverNow - inbox.toll_credited_at >= intervalMs;
  if (!firstSyncAfterEnter && !elapsedEnough) return null;
  return { amount: inbox.toll_pending, tollUpto: inbox.toll_upto };
}

const FORBIDDEN_SALE_RATE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function mergeRegionSaleRates(
  target: Record<string, number>,
  saleRates: Readonly<Record<string, number>>,
): void {
  for (const [key, rate] of Object.entries(saleRates)) {
    if (FORBIDDEN_SALE_RATE_KEYS.has(key) || Object.hasOwn(Object.prototype, key)) continue;
    const prev = Object.hasOwn(target, key) ? (target[key] ?? 0) : 0;
    target[key] = Math.max(prev, Math.min(1_000, Math.max(0, rate)));
  }
}

async function refreshRegionSaleCaps(
  trade: TradeService,
  city: CityDoc,
  nextVerifiedState: VerifiedCityState,
  gameDate: number,
): Promise<RegionResultSummary | null> {
  if (gameDate <= nextVerifiedState.saleCaps.latestRegionGameDate) {
    return null;
  }
  const latest = await trade.findLatestRegionResult(city.region_id, gameDate);
  if (!latest) return null;
  const cityEntry = Object.hasOwn(latest.per_city, city.id) ? latest.per_city[city.id] : undefined;
  if (!cityEntry) return null;

  nextVerifiedState.saleCaps.latestRegionGameDate = latest.game_date;
  mergeRegionSaleRates(nextVerifiedState.saleCaps.ratesMilli, cityEntry.sale_rates);
  return {
    regionId: latest.region_id,
    gameDate: latest.game_date,
    saleRates: { ...cityEntry.sale_rates },
    visitorsShort: cityEntry.visitors_short,
    visitorsLong: cityEntry.visitors_long,
    shoppers: cityEntry.shoppers,
  };
}

interface BuildSyncPlanParams {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  player: PlayerDoc;
  request: CitySyncRequest;
  inbox: CityInboxDoc | null;
  prevVerified: VerifiedCityState;
  existingSnapshot: CitySnapshotDoc | null;
  ourSlot: SlotDoc | null;
  cityClimate: Climate | undefined;
  clockOrigin: number;
  hadPendingPostCommit: boolean;
  serverNow: number;
}

interface AssembleSyncPlanParams {
  base: BuildSyncPlanParams;
  batch: ComputedSyncBatch;
  effectiveBudgetByService: BudgetByService;
  gameDate: number;
  prevGameDate: number;
  plannedImmediateOps: LastBatchImmediateOpRecord[];
  portRecheck: {
    portExpired: boolean;
    expiredPort: BorderExpiryGuard | null;
    mutations: PlannedBorderRecheckMutation[];
  };
  hasVerifiedAdGrants: boolean;
  regionResult: RegionResultSummary | null;
}

function assembleSyncPlan(params: AssembleSyncPlanParams): SyncPlan {
  const { base, batch, effectiveBudgetByService, gameDate, prevGameDate, plannedImmediateOps } =
    params;
  const { city, player, request, inbox, prevVerified, serverNow } = base;
  const bankruptcy = evaluateCityBankruptcy(city, player, request, batch, serverNow);
  const cityEndReason = detectCityEndReason(
    bankruptcy.shouldEndCity,
    params.portRecheck.portExpired,
  );
  const isCityEnding = cityEndReason === 'bankrupt' || cityEndReason === 'border_deadline';
  return {
    batch,
    bankruptcy,
    effectiveBudgetByService,
    gameDate,
    offlineClaimDraft: buildOfflineClaimDraftIfEligible({
      city,
      player,
      prevVerified,
      isOfflineGap: batch.isOfflineGap,
      isBaselineRebuild: request.baselineRebuild !== undefined,
      gameDate,
      serverNow,
    }),
    plannedImmediateOps,
    plannedRecheckMutations: params.portRecheck.mutations,
    cityEndReason,
    expiredBorderPort: cityEndReason === 'border_deadline' ? params.portRecheck.expiredPort : null,
    plannedTollTransfer: planTollTransfer(city, inbox, serverNow),
    hasVerifiedAdGrants: params.hasVerifiedAdGrants,
    regionResult: params.regionResult,
    plannedSummary: isCityEnding
      ? null
      : buildPlannedCitySummary({
          city,
          request,
          prevVerified,
          nextVerified: batch.nextVerifiedState,
          nextVerifiedTaxByClass: batch.nextVerifiedTaxByClass,
          nextVerifiedHoursMilli: batch.nextVerifiedHoursMilli,
          plannedImmediateOps,
          prevGameDate,
          gameDate,
          hadPendingPostCommit: base.hadPendingPostCommit,
          serverNow,
        }),
    plannedSnapshot: isCityEnding
      ? null
      : buildPlannedCitySnapshot({
          city,
          avatarId: player.avatar_id,
          request,
          prevVerified,
          nextVerified: batch.nextVerifiedState,
          hadPendingPostCommit: base.hadPendingPostCommit,
          existingSnapshot: base.existingSnapshot,
        }),
  };
}

async function runBorderRecheckIfNeeded(params: {
  base: BuildSyncPlanParams;
  batch: ComputedSyncBatch;
  plannedImmediateOps: readonly LastBatchImmediateOpRecord[];
  deadlinePaused: boolean;
}) {
  const { base, batch, plannedImmediateOps, deadlinePaused } = params;
  const needed = shouldRunFullBorderRecheck({
    city: base.city,
    nextXpLevelAt: batch.nextXpLevelAt,
    inbox: base.inbox,
    changes: base.request.changes,
    hadPendingPostCommit: base.hadPendingPostCommit,
    serverNow: base.serverNow,
  });
  if (!needed) return { portExpired: false, expiredPort: null, mutations: [] };
  const cancelledConstructionIds = new Set<number>([
    ...base.request.changes.constructionsCancel.cancelledIds,
    ...base.request.changes.constructionsCancel.clientCancelledBorderConstructionIds,
  ]);
  return recheckAllCityBorderPorts({
    repository: base.deps.repository,
    world: base.deps.world,
    city: { ...base.city, xp_level_at: batch.nextXpLevelAt },
    nextVerifiedState: batch.nextVerifiedState,
    acceptedImmediateOps: plannedImmediateOps,
    cancelledConstructionIds,
    deadlinePaused,
    serverNow: base.serverNow,
    loadCityBorderPairs: () => base.borderCache.loadCityBorderPairs(),
  });
}

async function buildSyncPlan(params: BuildSyncPlanParams): Promise<SyncPlan> {
  const { deps, borderCache, city, player, request, ourSlot, clockOrigin, serverNow } = params;
  const effectiveBudgetByService = resolveEffectiveBudgetByService(city, request);
  const gameDate = computeGameDate(clockOrigin, serverNow);
  const prevGameDate = computeGameDate(clockOrigin, city.last_sync_at);
  const batch = await computeBatchVerification({ ...params, effectiveBudgetByService });
  const [plannedImmediateOps, verifiedAdGrants, regionResult, deadlinePaused] = await Promise.all([
    planImmediateOps({
      deps,
      borderCache,
      city,
      request,
      nextVerifiedState: batch.nextVerifiedState,
      ourSlot,
      serverNow,
    }),
    deps.trade.listVerifiedAdGrants(player.id, city.id),
    refreshRegionSaleCaps(deps.trade, city, batch.nextVerifiedState, gameDate),
    deps.ops.isBorderDeadlinesPaused(),
  ]);
  const portRecheck = await runBorderRecheckIfNeeded({
    base: params,
    batch,
    plannedImmediateOps,
    deadlinePaused,
  });
  return assembleSyncPlan({
    base: params,
    batch,
    effectiveBudgetByService,
    gameDate,
    prevGameDate,
    plannedImmediateOps,
    portRecheck,
    hasVerifiedAdGrants: verifiedAdGrants.length > 0,
    regionResult,
  });
}

async function buildReplayResponse(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  input: SyncCityInput;
  lastResult: LastBatchResult;
  serverNow: number;
}): Promise<CitySyncResult> {
  const { deps, city, input, lastResult, serverNow } = params;
  const clampedAfterSeq = Math.min(input.request.creditsApplied, city.credits_applied);
  const [inbox, creditPage, freeGrantRemaining] = await Promise.all([
    deps.repository.findCityInbox(city.id),
    deps.trade.listCredits(city.id, clampedAfterSeq),
    deps.trade.getFreeGrantRemaining(input.player.id, serverNow),
  ]);
  const offlineClaim = draftToOfflineClaimSummary(lastResult.offlineClaimDraft);
  return {
    serverTime: serverNow,
    syncSeq: lastResult.syncSeq,
    adjustDelta: lastResult.adjustDelta,
    adjustPending: city.adjust_pending,
    cityInbox: toProtocolInbox(inbox),
    newCredits: creditPage.credits,
    ...(offlineClaim ? { offlineClaim } : {}),
    adResults: [],
    freeGrantRemaining,
    gameDate: lastResult.gameDate,
    immediateOpResults: lastResult.immediateOps.map(toImmediateOpResult),
    syncIntervalSec: input.syncIntervalSec,
    maintenance: input.maintenance,
    level: city.level,
    xp: city.xp,
    xpTotal: city.xp_total,
    taxByClass: { ...city.tax_by_class },
    bankruptSince: city.bankrupt_since,
    bankruptDeadline: city.bankrupt_deadline,
    bankruptOnlineLeftSec: city.bankrupt_online_left ?? null,
  };
}

function buildStampLastBatchResult(
  nextSyncSeq: number,
  plan: SyncPlan,
  hasCancelledToClear: boolean,
  intermediateStampedAt: number | null,
): LastBatchResult {
  const hasExternalWrites =
    plan.offlineClaimDraft !== null ||
    plan.plannedTollTransfer !== null ||
    plan.hasVerifiedAdGrants ||
    plan.plannedImmediateOps.some((op) => op.status === 'accepted') ||
    plan.plannedRecheckMutations.length > 0 ||
    hasCancelledToClear ||
    plan.cityEndReason !== null ||
    plan.plannedSummary !== null ||
    plan.plannedSnapshot !== null;

  return {
    syncSeq: nextSyncSeq,
    adjustDelta: plan.batch.adjustDelta,
    gameDate: plan.gameDate,
    offlineClaimDraft: plan.offlineClaimDraft,
    cityEndReason: plan.cityEndReason,
    ...(plan.expiredBorderPort ? { expiredBorderPort: plan.expiredBorderPort } : {}),
    immediateOps: plan.plannedImmediateOps,
    postCommitDone: !hasExternalWrites,
    intermediateStampedAt,
  };
}

function resolveStampedSaveSeq(
  reportedSaveSeq: number,
  minExpectedSyncSeq: number,
  prevSyncSeq: number,
  nextSyncSeq: number,
): number {
  if (reportedSaveSeq >= minExpectedSyncSeq && reportedSaveSeq <= prevSyncSeq) return nextSyncSeq;
  return Math.min(reportedSaveSeq, nextSyncSeq);
}

function buildStampPatch(params: {
  city: CityDoc;
  request: CitySyncRequest;
  plan: SyncPlan;
  nextSyncSeq: number;
  nextVerifiedFileId: string;
  lastBatchResult: LastBatchResult;
  serverNow: number;
}) {
  const { city, request, plan, nextSyncSeq, nextVerifiedFileId, lastBatchResult, serverNow } =
    params;
  const isFinalPart = request.partIndex === request.partCount;
  const saveCreditsApplied =
    request.saveHeader?.creditsApplied !== undefined
      ? Math.min(request.saveHeader.creditsApplied, plan.batch.nextCreditsApplied)
      : plan.batch.nextCreditsApplied;
  const minExpectedSyncSeq = city.last_batch_result?.syncSeq ?? 0;
  const savePatch = request.saveHeader
    ? {
        save_file: request.saveHeader.saveFile,
        save_seq: resolveStampedSaveSeq(
          request.saveHeader.saveSeq,
          minExpectedSyncSeq,
          city.sync_seq,
          nextSyncSeq,
        ),
        saved_at: serverNow,
        save_hash: request.saveHeader.saveHash,
        save_money: Math.min(request.saveHeader.saveMoney, plan.batch.nextMoney),
        save_credits_applied: saveCreditsApplied,
        schema_version: request.saveHeader.schemaVersion,
      }
    : {};
  return {
    sync_seq: nextSyncSeq,
    last_sync_at: isFinalPart ? serverNow : city.last_sync_at,
    last_batch_id: request.batchId,
    last_batch_result: lastBatchResult,
    verified_file: nextVerifiedFileId,
    verified_version: VERIFIED_DATA_VERSION,
    money: plan.batch.nextMoney,
    xp: plan.batch.nextXp,
    xp_total: plan.batch.nextXpTotal,
    xp_level_at: [...plan.batch.nextXpLevelAt],
    credits_applied: plan.batch.nextCreditsApplied,
    adjust_pending: plan.batch.adjustDelta,
    tax_by_class: { ...plan.batch.effectiveTaxByClass },
    budget_by_service: { ...plan.effectiveBudgetByService },
    verified_tax_by_class: plan.batch.nextVerifiedTaxByClass,
    verified_hours_milli: plan.batch.nextVerifiedHoursMilli,
    bankrupt_since: plan.bankruptcy.bankruptSince,
    bankrupt_deadline: plan.bankruptcy.bankruptDeadline,
    bankrupt_online_left: plan.bankruptcy.bankruptOnlineLeftSec,
    ...savePatch,
  };
}

async function removeVerifiedFileBestEffort(
  storage: VerifiedDataStorage,
  fileId: string,
): Promise<void> {
  try {
    await storage.remove(fileId);
  } catch {
    // 清理临时或旧已核数据文件失败不阻断同步主链路。
  }
}

async function runBestEffortCleanupAndAudit(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  nextVerifiedFileId: string;
  plan: SyncPlan;
  serverNow: number;
}): Promise<void> {
  if (params.city.verified_file && params.city.verified_file !== params.nextVerifiedFileId) {
    await removeVerifiedFileBestEffort(params.deps.verifiedStorage, params.city.verified_file);
  }
  try {
    await params.deps.repository.recordSyncAudit({
      cityId: params.city.id,
      gameDate: params.plan.gameDate,
      clipped: params.plan.batch.audit.clipped,
      clippedMoney: params.plan.batch.audit.clippedMoney,
      clippedTax: params.plan.batch.audit.clippedTax,
      clippedXp: params.plan.batch.audit.clippedXp,
      reasons: params.plan.batch.audit.reasons,
      nowMs: params.serverNow,
    });
  } catch {
    // 审计统计属于非关键写，失败不阻断同步主链路。
  }
}

async function classifyStampFailure(params: {
  deps: SyncCityDeps;
  cityId: string;
  sessionId: string;
}): Promise<'retry'> {
  const latest = await params.deps.repository.findCityById(params.cityId);
  if (latest?.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  if (latest.session_id !== params.sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  return 'retry';
}

async function buildSyncSuccessResponse(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  playerId: string;
  stampedSeq: number;
  plan: SyncPlan;
  adResults: ExecutedAdResult[];
  finalImmediateOps: LastBatchImmediateOpRecord[];
  input: SyncCityInput;
  serverNow: number;
}): Promise<CitySyncResult> {
  const { deps, city, playerId, stampedSeq, plan, adResults, finalImmediateOps, input, serverNow } =
    params;
  const [latestInbox, creditPage, freeGrantRemaining] = await Promise.all([
    deps.repository.findCityInbox(city.id),
    deps.trade.listCredits(city.id, plan.batch.nextCreditsApplied),
    deps.trade.getFreeGrantRemaining(playerId, serverNow),
  ]);
  const offlineClaim = draftToOfflineClaimSummary(plan.offlineClaimDraft);

  return {
    serverTime: serverNow,
    syncSeq: stampedSeq,
    adjustDelta: plan.batch.adjustDelta,
    adjustPending: plan.batch.adjustDelta,
    cityInbox: toProtocolInbox(latestInbox),
    newCredits: creditPage.credits,
    ...(offlineClaim ? { offlineClaim } : {}),
    ...(plan.regionResult ? { regionResult: plan.regionResult } : {}),
    adResults,
    freeGrantRemaining,
    gameDate: plan.gameDate,
    immediateOpResults: finalImmediateOps.map(toImmediateOpResult),
    syncIntervalSec: input.syncIntervalSec,
    maintenance: input.maintenance,
    level: city.level,
    xp: plan.batch.nextXp,
    xpTotal: plan.batch.nextXpTotal,
    taxByClass: { ...plan.batch.effectiveTaxByClass },
    bankruptSince: plan.bankruptcy.bankruptSince,
    bankruptDeadline: plan.bankruptcy.bankruptDeadline,
    bankruptOnlineLeftSec: plan.bankruptcy.bankruptOnlineLeftSec,
  };
}

async function loadAndPrepareCityForSync(
  deps: SyncCityDeps,
  input: SyncCityInput,
): Promise<{ city: CityDoc; hadPendingPostCommit: boolean }> {
  const initialCity = await deps.repository.findCityById(input.request.cityId);
  if (initialCity?.player_id !== input.player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (initialCity.status !== 'active') {
    await clearPendingFlagOnEndedCity(deps.repository, initialCity);
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  const hadPendingPostCommit = await recoverPendingPostCommit(deps, initialCity);
  const city = hadPendingPostCommit
    ? await deps.repository.findCityById(initialCity.id)
    : initialCity;
  if (city?.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  return { city, hadPendingPostCommit };
}

function assertSyncSeqValid(city: CityDoc, request: CitySyncRequest): void {
  if (request.syncSeq > city.sync_seq) {
    throw new AppError('BAD_REQUEST', '同步序号超前，请求非法');
  }
  const minExpectedSyncSeq = city.last_batch_result?.syncSeq ?? 0;
  if (request.syncSeq < minExpectedSyncSeq && !request.baselineRebuild) {
    throw new AppError('SYNC_CONFLICT', '本地同步序号已落后，请先对齐最新状态');
  }
}

async function uploadAndStampCity(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  request: CitySyncRequest;
  plan: SyncPlan;
  nextSyncSeq: number;
  lastBatchResult: LastBatchResult;
  serverNow: number;
}): Promise<{ stamped: boolean; uploadedFileId: string }> {
  const { deps, city, request, plan, nextSyncSeq, lastBatchResult, serverNow } = params;
  plan.batch.nextVerifiedState.syncSeq = nextSyncSeq;
  const nextVerifiedPath = buildVerifiedFilePath(city.id, nextSyncSeq, deps.generateId());
  const uploadedFileId = await deps.verifiedStorage.write(
    nextVerifiedPath,
    encodeVerifiedState(plan.batch.nextVerifiedState),
  );
  try {
    const stamped = await deps.repository.stampCitySync({
      cityId: city.id,
      expectedSyncSeq: city.sync_seq,
      expectedSessionId: request.sessionId,
      patch: buildStampPatch({
        city,
        request,
        plan,
        nextSyncSeq,
        nextVerifiedFileId: uploadedFileId,
        lastBatchResult,
        serverNow,
      }),
    });
    if (!stamped) {
      await removeVerifiedFileBestEffort(deps.verifiedStorage, uploadedFileId);
    }
    return { stamped, uploadedFileId };
  } catch (error) {
    await removeVerifiedFileBestEffort(deps.verifiedStorage, uploadedFileId);
    throw error;
  }
}

interface PostStampCommitParams {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc | null;
  input: SyncCityInput;
  plan: SyncPlan;
  nextSyncSeq: number;
  lastBatchResult: LastBatchResult;
  uploadedFileId: string;
  cancelledIds: readonly number[];
  serverNow: number;
}

async function runPostStampCommitAndResponse(
  params: PostStampCommitParams,
): Promise<CitySyncResult> {
  const { deps, borderCache, city, plan, nextSyncSeq, lastBatchResult } = params;
  const hasAcceptedImmediateOps = lastBatchResult.immediateOps.some(
    (op) => op.status === 'accepted',
  );
  const cityBorderPairs = hasAcceptedImmediateOps
    ? await borderCache.loadCityBorderPairs()
    : undefined;
  const postOutcome = await executePostCommitWrites(deps, {
    city: {
      ...city,
      sync_seq: nextSyncSeq,
      last_batch_result: lastBatchResult,
      budget_by_service: { ...plan.effectiveBudgetByService },
    },
    stampedSeq: nextSyncSeq,
    lastBatchResult,
    verifiedState: plan.batch.nextVerifiedState,
    plannedTollTransfer: plan.plannedTollTransfer,
    hasVerifiedAdGrants: plan.hasVerifiedAdGrants,
    clearCancelledConstructionIds: params.cancelledIds,
    plannedRecheckMutations: plan.plannedRecheckMutations,
    plannedSummary: plan.plannedSummary,
    plannedSnapshot: plan.plannedSnapshot,
    ourSlot: params.ourSlot,
    cityBorderPairs,
    neighborSlotCache: borderCache.neighborSlotCache,
    neighborVerifiedCache: borderCache.neighborVerifiedCache,
    serverNow: params.serverNow,
  });
  await runBestEffortCleanupAndAudit({
    deps,
    city,
    nextVerifiedFileId: params.uploadedFileId,
    plan,
    serverNow: params.serverNow,
  });
  if (!postOutcome.abortedByStale && postOutcome.endedCity) {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  return buildSyncSuccessResponse({
    deps,
    city,
    playerId: params.input.player.id,
    stampedSeq: nextSyncSeq,
    plan,
    adResults: postOutcome.adResults,
    finalImmediateOps: postOutcome.finalImmediateOps,
    input: params.input,
    serverNow: params.serverNow,
  });
}

async function stampAndCommitSync(params: {
  deps: SyncCityDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc | null;
  input: SyncCityInput;
  plan: SyncPlan;
  serverNow: number;
}): Promise<CitySyncResult | 'retry'> {
  const { deps, borderCache, city, ourSlot, input, plan, serverNow } = params;
  const nextSyncSeq = city.sync_seq + 1;
  const cancelledIds =
    input.request.changes.constructionsCancel.clientCancelledBorderConstructionIds;
  const isFinalPart = input.request.partIndex === input.request.partCount;
  const intermediateStampedAt = isFinalPart ? null : serverNow;
  const lastBatchResult = buildStampLastBatchResult(
    nextSyncSeq,
    plan,
    cancelledIds.length > 0,
    intermediateStampedAt,
  );
  const { stamped, uploadedFileId } = await uploadAndStampCity({
    deps,
    city,
    request: input.request,
    plan,
    nextSyncSeq,
    lastBatchResult,
    serverNow,
  });
  if (!stamped) {
    return classifyStampFailure({ deps, cityId: city.id, sessionId: input.request.sessionId });
  }
  return runPostStampCommitAndResponse({
    deps,
    borderCache,
    city,
    ourSlot,
    input,
    plan,
    nextSyncSeq,
    lastBatchResult,
    uploadedFileId,
    cancelledIds,
    serverNow,
  });
}

function resolveCachedSlotClimate(
  climateCache: SlotClimateCache | undefined,
  slotId: string,
  slotClimate: Climate | undefined,
): Climate | undefined {
  if (slotClimate !== undefined) {
    climateCache?.set(slotId, slotClimate);
    return slotClimate;
  }
  return climateCache?.get(slotId);
}

function extractSyncContextFields(
  deps: SyncCityDeps,
  city: CityDoc,
  slotCtx: Awaited<ReturnType<SyncCityDeps['world']['getSlotContext']>>,
  snapshots: readonly CitySnapshotDoc[],
) {
  return {
    existingSnapshot: snapshots[0] ?? null,
    ourSlot: slotCtx?.slot ?? null,
    cityClimate: resolveCachedSlotClimate(deps.climateCache, city.slot_id, slotCtx?.region.climate),
    clockOrigin: slotCtx?.country.clock_origin ?? city.created_at,
  };
}

async function executeSingleSyncAttempt(
  deps: SyncCityDeps,
  input: SyncCityInput,
): Promise<CitySyncResult | 'retry'> {
  const { city, hadPendingPostCommit } = await loadAndPrepareCityForSync(deps, input);
  const serverNow = deps.now();
  if (city.session_id !== input.request.sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  if (city.last_batch_id === input.request.batchId && city.last_batch_result) {
    return buildReplayResponse({
      deps,
      city,
      input,
      lastResult: city.last_batch_result,
      serverNow,
    });
  }
  assertSyncSeqValid(city, input.request);
  if (input.request.saveHeader) {
    assertValidSaveHeader(city.id, input.request.saveHeader.saveFile);
  }

  const [inbox, prevVerified, slotCtx, snapshots] = await Promise.all([
    deps.repository.findCityInbox(city.id),
    loadVerifiedStateOrEmpty(deps.verifiedStorage, city),
    deps.world.getSlotContext(city.slot_id),
    deps.repository.findCitySnapshotsByIds([city.id]),
  ]);
  const ctxFields = extractSyncContextFields(deps, city, slotCtx, snapshots);
  const borderCache = createSyncAttemptBorderCache(deps.repository, city.id);
  const plan = await buildSyncPlan({
    deps,
    borderCache,
    city,
    player: input.player,
    request: input.request,
    inbox,
    prevVerified,
    ...ctxFields,
    hadPendingPostCommit,
    serverNow,
  });
  return stampAndCommitSync({
    deps,
    borderCache,
    city,
    ourSlot: ctxFields.ourSlot,
    input,
    plan,
    serverNow,
  });
}

/**
 * 15 步盖章同步主入口：同会话盖章冲突时删临时已核文件并在 3 秒内自动重来一次，仍冲突抛 SYNC_CONFLICT。
 */
export async function executeSyncCity(
  deps: SyncCityDeps,
  input: SyncCityInput,
): Promise<CitySyncResult> {
  if (input.player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  const retryDelay = Math.max(
    0,
    Math.min(
      MAX_CONFLICT_RETRY_DELAY_MS,
      deps.conflictRetryDelayMs ?? DEFAULT_CONFLICT_RETRY_DELAY_MS,
    ),
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await executeSingleSyncAttempt(deps, input);
    if (result !== 'retry') {
      return result;
    }
    if (attempt === 0) {
      await delay(retryDelay);
    }
  }
  throw new AppError('SYNC_CONFLICT', '同步并发冲突，请重试');
}
