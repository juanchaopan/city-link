/** 正常玩家的闭环测试共用的帮手：真实的建造控制器和同步控制器，对面直接是服务端的核对函数。 */

import {
  type CitySyncResult,
  PROTOCOL_VERSION,
  type SyncBuilding,
  type SyncConstruction,
  type SyncFacilityObject,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  createEmptyVerifiedState,
  decodeCitySave,
  encodeCitySave,
  SIM_MAP_SIZE,
  type SimTerrainView,
  type SyncClipReason,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertConstruction,
  type VerifiedCityState,
  verifySyncBatch,
} from '@city-link/sim';
import type { SyncCityInput } from '../net/game-client';
import type { ActiveBuildTool } from './build-catalog';
import { type BuildController, createBuildController } from './build-controller';
import type { BuildConfirmResult } from './build-types';
import { type CitySimSession, createCitySimSession } from './city-sim-bridge';
import { listConversionCancelInputs } from './step-sync-input';
import { createSyncController, type SyncController } from './sync-controller';

/** 格坐标。 */
export type Point = readonly [number, number];

const START_MONEY = 1_000_000_000;
const START_MS = 1_000_000;
const CITY_LEVEL = 8;
const NO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 正常玩家的钱不该触发的截断；攒着几批一起发时的时间截断不影响钱，不算在内。 */
const MONEY_CLIPS: ReadonlySet<SyncClipReason> = new Set<SyncClipReason>([
  'MONEY_DELTA_CAPPED',
  'EXPENSE_UNDERREPORTED',
  'CONSTRUCTION_PAID_CLAMPED',
]);

/** 所有维护费都是 0 的配置：两端的资金只随建造、取消和撤销变化，可以逐分比较。 */
function withoutMaintenance<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(withoutMaintenance) as T;
  const entries = Object.entries(value).map(([key, item]: [string, unknown]) => [
    key,
    typeof item === 'number' && /maintenance/i.test(key) ? 0 : withoutMaintenance(item),
  ]);
  return Object.fromEntries(entries) as T;
}

const CONFIG: BalanceConfig = withoutMaintenance(BALANCE_CONFIG_V1);

/** 平地，`forest` 里的格子是森林。 */
export function createForestTerrain(forest: readonly number[] = []): SimTerrainView {
  const surface = new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE).fill(TERRAIN_SURFACE.LAND);
  for (const tile of forest) surface[tile] = TERRAIN_SURFACE.FOREST;
  return {
    size: SIM_MAP_SIZE,
    heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)).fill(1),
    surface,
  };
}

/** 一块矩形里的全部格子，两头都算。 */
export function rectTiles([x0, y0]: Point, [x1, y1]: Point): number[] {
  const tiles: number[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) tiles.push(tileIndexOf(x, y, SIM_MAP_SIZE));
  }
  return tiles;
}

/** 一栋住了 24 人的 2×2 低密度住宅；占地是低密度住宅区时服务端才收。 */
export function makeHouse(id: number, [anchorX, anchorY]: Point): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 1,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [24, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

/** 服务端手里的城市，和它因为钱截断过的原因。 */
interface HonestServer {
  readonly terrain: SimTerrainView;
  verified: VerifiedCityState;
  money: number;
  syncSeq: number;
  lastSyncAt: number;
  /** 按工程编号记下的广告一共加速了多少秒。 */
  readonly adSpeedups: Record<number, number>;
  readonly moneyClips: Set<SyncClipReason>;
}

/** 一个正常玩家的城市，从空城开始。 */
export interface HonestCity {
  readonly session: CitySimSession;
  /** 重开游戏时换一个新的。 */
  controller: BuildController;
  readonly sync: SyncController;
  readonly server: HonestServer;
  now: number;
}

function createCityMeta({ money, lastSyncAt }: HonestServer) {
  return {
    level: CITY_LEVEL,
    xp: 0,
    money,
    creditsApplied: 1,
    lastSyncAt,
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
    verifiedTaxByClass: NO_TAX,
    verifiedHoursMilli: 0,
    isBot: false,
  } as const;
}

/** 服务端核对一批改动，记下新的城市，返回给客户端的结果。 */
function acceptBatch(server: HonestServer, input: SyncCityInput, now: number): CitySyncResult {
  const { nextVerifiedState, nextMoney, adjustDelta, audit } = verifySyncBatch({
    verifiedState: server.verified,
    cityMeta: createCityMeta(server),
    request: { action: 'city.sync', protocolVersion: PROTOCOL_VERSION, ...input },
    serverNow: now,
    newlyAppliedCredits: [],
    adSpeedupsByConstructionId: server.adSpeedups,
    terrain: server.terrain,
    config: CONFIG,
  });
  for (const reason of audit.reasons) {
    if (MONEY_CLIPS.has(reason)) server.moneyClips.add(reason);
  }
  server.verified = nextVerifiedState;
  server.money = nextMoney;
  server.syncSeq += 1;
  if (input.partIndex === input.partCount) server.lastSyncAt = now;
  return {
    syncSeq: server.syncSeq,
    adjustDelta,
    newCredits: [],
    immediateOpResults: [],
    syncIntervalSec: 120,
  } as unknown as CitySyncResult;
}

/** 客户端的同步控制器，只在测试要求时发送。 */
function createHonestSync(server: HonestServer, getNow: () => number): SyncController {
  const storage = new Map<string, string>();
  return createSyncController({
    cityId: 'p1_1',
    sessionId: 'sess-1',
    syncSeq: 0,
    money: START_MONEY,
    creditsApplied: 1,
    initialOffline: true,
    kvStorage: {
      get: (key) => storage.get(key) ?? null,
      set: (key, value) => {
        storage.set(key, value);
      },
      remove: (key) => {
        storage.delete(key);
      },
    },
    client: {
      syncCity: (input) => Promise.resolve(acceptBatch(server, input, getNow())),
      listCredits: () => Promise.reject(new Error('测试里没有入账')),
    },
    now: getNow,
  });
}

/** 建一座空城，两端从同样的资金开始。 */
export function createHonestCity(terrain: SimTerrainView = createForestTerrain()): HonestCity {
  const session = createCitySimSession({
    terrain,
    config: CONFIG,
    enableHourlyPipeline: false,
    level: CITY_LEVEL,
    money: START_MONEY,
  });
  const server: HonestServer = {
    terrain,
    verified: createEmptyVerifiedState(1),
    money: START_MONEY,
    syncSeq: 0,
    lastSyncAt: START_MS,
    adSpeedups: {},
    moneyClips: new Set(),
  };
  const getNow = (): number => city.now;
  const sync = createHonestSync(server, getNow);
  const city: HonestCity = {
    session,
    sync,
    controller: createBuildController({ session, syncController: sync, nowMs: getNow }),
    server,
    now: START_MS,
  };
  return city;
}

/** 存档后重新打开游戏：城市从存档的字节读回来，撤销记录不在存档里；还没同步的改动照样留着。 */
export function reopen(city: HonestCity): void {
  const { session, sync } = city;
  const { bytes } = encodeCitySave(session.exportSave());
  session.loadSave(decodeCitySave(bytes), { level: CITY_LEVEL });
  city.controller = createBuildController({
    session,
    syncController: sync,
    nowMs: () => city.now,
  });
}

/** 过一段时间：推进一帧，把取消的换路口工程、完工和拆除的结果依次交给同步队列。 */
export function pass(city: HonestCity, seconds: number): void {
  city.now += seconds * 1_000;
  // 一帧里完工和拆除，下一帧才整理首尾相接的线
  for (let frame = 0; frame < 2; frame++) {
    const { events, syncChanges } = city.session.stepFrame(city.now);
    for (const input of listConversionCancelInputs(events)) city.sync.enqueueLocalChanges(input);
    if (syncChanges) city.sync.enqueueLocalChanges({ changes: syncChanges });
  }
}

/** 看一次广告给还没完工的工程加速：服务端先记下加速，客户端再上报新的完工时刻。 */
export function watchAd({ session, sync, server, now }: HonestCity, constructionId: number): void {
  const state = session.getState();
  const work = state.constructions.get(constructionId);
  if (!work || work.finishAt <= now) throw new Error(`工程 ${String(constructionId)} 不能加速`);
  const { videoSpeedUpReductionSec } = CONFIG.time.operation;
  server.adSpeedups[constructionId] =
    (server.adSpeedups[constructionId] ?? 0) + videoSpeedUpReductionSec;
  const finishAt = Math.max(now, work.finishAt - videoSpeedUpReductionSec * 1_000);
  const sooner = { ...work, finishAt };
  upsertConstruction(state, sooner);
  sync.enqueueLocalChanges({ changes: { constructionsUpsert: [sooner] } });
}

/** 沿折线画一笔并确认；不能修时丢掉草稿。 */
export function draw(
  city: HonestCity,
  tool: ActiveBuildTool,
  [start, ...rest]: readonly [Point, ...Point[]],
): BuildConfirmResult {
  const { controller } = city;
  controller.selectTool(tool);
  controller.beginStroke(...start);
  const [first, ...more] = rest;
  if (first) controller.updateStroke(...first);
  controller.endStroke();
  for (const point of more) controller.appendSegmentFromEndpoint('end', ...point);
  const result = controller.confirmPreview(city.now);
  if (!result.ok) controller.discardPreview();
  return result;
}

/** 画一笔，必须修得成；返回新开的工程，按编号升序。 */
export function mustDraw(
  city: HonestCity,
  tool: ActiveBuildTool,
  points: readonly [Point, ...Point[]],
): SyncConstruction[] {
  const result = draw(city, tool, points);
  if (!result.ok) throw new Error(JSON.stringify(result));
  const { constructions } = city.session.getState();
  return result.createdConstructionIds.flatMap((id) => constructions.get(id) ?? []);
}

/** 客户端到这时为止净花的钱。 */
export function clientSpent(city: HonestCity): number {
  return START_MONEY - city.session.getState().money;
}

/** 两端净花的钱，和服务端因为钱截断过的原因。 */
export function compareBothEnds(city: HonestCity) {
  return {
    client: clientSpent(city),
    server: START_MONEY - city.server.money,
    clips: [...city.server.moneyClips],
  };
}

/** 两端一致时 `compareBothEnds` 的结果。 */
export function agreed(spent: number) {
  return { client: spent, server: spent, clips: [] };
}

/** 两座设施的占地有没有重叠。 */
export function doRectsOverlap(a: SyncFacilityObject, b: SyncFacilityObject): boolean {
  return (
    a.anchorX < b.anchorX + b.width &&
    b.anchorX < a.anchorX + a.width &&
    a.anchorY < b.anchorY + b.depth &&
    b.anchorY < a.anchorY + a.depth
  );
}
