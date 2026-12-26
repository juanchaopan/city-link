/** 邻居和线头效果页（#35）共用地形、四邻灰底、城市布局与接口数据夹具。 */

import type {
  BorderCheckEdgeResult,
  BorderPairView,
  BorderPortKind,
  EdgeDirection,
  NeighborTrunkLine,
  RunningPortRef,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  type CitySimState,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeServiceCoverage,
  recomputeUtilities,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { type BorderController, createBorderController } from '../game/border-controller';
import {
  makeMemoryTestStorage,
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
} from '../game/border-test-helpers';
import { createBuildController } from '../game/build-controller';
import { type CitySimSession, createCitySimSession } from '../game/city-sim-bridge';
import type { MailController, MailViewModel, PendingMailViewItem } from '../game/mail-controller';
import { downsampleTerrain4x, type NeighborMapEntry } from '../game/neighbor-loader';
import { type CityScreenState, computeXpForNextLevel } from '../game/start-flow';
import { createStore } from '../game/store';
import { MAX_BAKE_PER_FRAME } from '../render/chunk-atlas';
import { tileToWorld, TOTAL_CHUNKS } from '../render/map-camera';
import { type CityScreenView, createCityScreen } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';
import {
  addRoadLine,
  type BuildingSeedSpec,
  createZoneShowcaseTerrain,
  seedBuilding,
} from './zone-showcase';

export const BORDER_DAY_MS = 86_400_000;
export const BORDER_HOUR_MS = 3_600_000;
export const BORDER_DEFAULT_MONEY = 4_820_300;
export const BORDER_G1_PULSE_PHASE = 0.5;

const NEIGHBOR_SPECS = {
  N: {
    slotId: 'c_1_1_2',
    slotX: 1,
    slotY: 0,
    cityId: 'city_yungang',
    name: '云港市',
    avatarId: 3,
    level: 5,
  },
  E: {
    slotId: 'c_1_1_7',
    slotX: 2,
    slotY: 1,
    cityId: 'city_beiling',
    name: '北岭',
    avatarId: 1,
    level: 8,
  },
  S: {
    slotId: 'c_1_1_10',
    slotX: 1,
    slotY: 2,
    cityId: 'city_jiangyu',
    name: '江屿市',
    avatarId: 2,
    level: 6,
  },
  W: {
    slotId: 'c_1_1_5',
    slotX: 0,
    slotY: 1,
    cityId: 'city_taoxi',
    name: '桃溪',
    avatarId: 4,
    level: 4,
  },
} as const;

const TRUNK_LINES_BY_EDGE: Readonly<
  Record<
    EdgeDirection,
    readonly {
      readonly kind: BorderPortKind;
      readonly pts: readonly (readonly [number, number])[];
    }[]
  >
> = {
  N: [
    {
      kind: 'rail',
      pts: [
        [128, 255],
        [128, 180],
        [160, 120],
      ],
    },
    {
      kind: 'highway',
      pts: [
        [185, 255],
        [185, 160],
      ],
    },
  ],
  E: [
    {
      kind: 'highway',
      pts: [
        [0, 128],
        [84, 128],
        [140, 96],
      ],
    },
    {
      kind: 'rail',
      pts: [
        [0, 175],
        [96, 175],
      ],
    },
  ],
  S: [
    {
      kind: 'highway',
      pts: [
        [128, 0],
        [128, 96],
        [170, 140],
      ],
    },
    {
      kind: 'rail',
      pts: [
        [185, 0],
        [185, 110],
      ],
    },
  ],
  W: [
    {
      kind: 'rail',
      pts: [
        [255, 128],
        [176, 128],
      ],
    },
  ],
};

const DISTRICT_BUILDING_LAYOUT: readonly (Omit<BuildingSeedSpec, 'id' | 'x' | 'y'> & {
  readonly dx: number;
  readonly dy: number;
})[] = [
  {
    dx: 1,
    dy: 1,
    type: 'residential',
    category: 'residential',
    variant: 0,
    w: 2,
    d: 2,
    density: 'high',
    stars: 3,
    residentsByEdu: [40, 80, 60, 40],
  },
  {
    dx: 5,
    dy: 1,
    type: 'residential',
    category: 'residential',
    variant: 1,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    residentsByEdu: [30, 50, 20, 0],
  },
  {
    dx: 7,
    dy: 1,
    type: 'commercial',
    category: 'retail',
    variant: 0,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    jobsByStars: [70, 60, 0, 0],
  },
  {
    dx: 5,
    dy: 3,
    type: 'residential',
    category: 'residential',
    variant: 2,
    w: 2,
    d: 2,
    density: 'medium',
    stars: 2,
    residentsByEdu: [24, 36, 16, 0],
  },
];

export function createBorderShowcaseTerrain(): TerrainData {
  const terrain = createZoneShowcaseTerrain(false);
  terrain.edgeBuildableBits.fill(0xff);
  return terrain;
}

function makeTrunkLines(edge: EdgeDirection): NeighborTrunkLine[] {
  return TRUNK_LINES_BY_EDGE[edge].map((line) => ({
    kind: line.kind,
    points: line.pts.map(([x, y]) => ({ x, y })),
  }));
}

export function buildNeighborEntries(
  terrain: TerrainData,
  options: { readonly emptyWest?: boolean; readonly protectedEastDays?: number } = {},
): readonly NeighborMapEntry[] {
  const downsampled = downsampleTerrain4x(terrain);
  const edges: readonly EdgeDirection[] = ['N', 'E', 'S', 'W'];
  return edges.map((edge) => {
    const spec = NEIGHBOR_SPECS[edge];
    if (edge === 'W' && options.emptyWest) {
      return {
        edge,
        slotId: spec.slotId,
        slotX: spec.slotX,
        slotY: spec.slotY,
        status: 'empty',
        terrain: downsampled,
        terrainStatus: 'ready',
      };
    }
    const protectedUntil =
      edge === 'E' && options.protectedEastDays
        ? GALLERY_FIXED_TIME + options.protectedEastDays * BORDER_DAY_MS
        : 0;
    return {
      edge,
      slotId: spec.slotId,
      slotX: spec.slotX,
      slotY: spec.slotY,
      status: 'occupied',
      city: {
        cityId: spec.cityId,
        name: spec.name,
        level: spec.level,
        avatarId: spec.avatarId,
        protectedUntil,
        trunkLines: makeTrunkLines(edge),
      },
      terrain: downsampled,
      terrainStatus: 'ready',
    };
  });
}

export function makeBorderPairFixture(
  edge: EdgeDirection,
  overrides: Partial<BorderPairView> = {},
): BorderPairView {
  const spec = NEIGHBOR_SPECS[edge];
  return makeTestBorderPair({
    pairId: `pair_${edge}`,
    edge,
    neighborSlotId: spec.slotId,
    neighborCityId: spec.cityId,
    neighborName: spec.name,
    neighborAvatarId: spec.avatarId,
    neighborProtectedUntil: 0,
    ports: {},
    ...overrides,
  });
}

export function seedBorderDistrict(
  state: CitySimState,
  origin: { readonly x: number; readonly y: number },
  baseId: number,
): void {
  const { x, y } = origin;
  addRoadLine(state, { x0: x, y0: y, x1: x + 14, y1: y }, 'four_lane');
  addRoadLine(state, { x0: x, y0: y + 6, x1: x + 14, y1: y + 6 }, 'two_lane');
  addRoadLine(state, { x0: x + 4, y0: y - 2, x1: x + 4, y1: y + 8 }, 'two_lane');
  addRoadLine(state, { x0: x + 10, y0: y - 2, x1: x + 10, y1: y + 8 }, 'two_lane');
  DISTRICT_BUILDING_LAYOUT.forEach((item, idx) => {
    const { dx, dy, ...rest } = item;
    seedBuilding(state, { ...rest, id: baseId + idx, x: x + dx, y: y + dy });
  });
}

export function addHighwayLine(
  state: CitySimState,
  coords: readonly (readonly [number, number])[],
): number {
  const tiles = coords.map(([x, y]) => tileIndexOf(x, y, SIM_MAP_SIZE));
  return addRoadSegment(state, { grade: 'highway', elevated: false, tiles, status: 'active' });
}

export function addActiveRailLine(
  state: CitySimState,
  id: number,
  coords: readonly (readonly [number, number])[],
): void {
  const tiles = coords.map(([x, y]) => tileIndexOf(x, y, SIM_MAP_SIZE));
  upsertRailSegment(state, { id, tiles, length: tiles.length });
}

export function addFreightStation(
  state: CitySimState,
  params: {
    readonly id: number;
    readonly x: number;
    readonly y: number;
    readonly w?: number;
    readonly d?: number;
    readonly status?: SyncFacilityObject['status'];
    readonly startedAt?: number;
    readonly finishAt?: number;
  },
): void {
  const status = params.status ?? 'active';
  upsertFacility(state, {
    id: params.id,
    kind: 'transport_facility',
    subtype: 'rail_freight_station',
    level: 1,
    anchorX: params.x,
    anchorY: params.y,
    width: params.w ?? 4,
    depth: params.d ?? 2,
    status,
    startedAt: params.startedAt ?? 0,
    finishAt: params.finishAt ?? 0,
  });
  if (
    status === 'constructing' &&
    params.startedAt !== undefined &&
    params.finishAt !== undefined
  ) {
    upsertConstruction(state, {
      id: params.id,
      objectId: params.id,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 180_000,
      startedAt: params.startedAt,
      finishAt: params.finishAt,
      undoUntil: params.startedAt + 10_000,
    });
  }
}

function makeB5PendingItem(
  spec: Pick<PendingMailViewItem, 'id' | 'kind' | 'payload'> & {
    readonly ageMs: number;
    readonly claimed?: boolean;
    readonly rewardLevel?: number;
    readonly rewardMoney?: number;
  },
): PendingMailViewItem {
  const createdAt = GALLERY_FIXED_TIME - spec.ageMs;
  const claimed = Boolean(spec.claimed);
  return {
    id: spec.id,
    source: 'server',
    kind: spec.kind,
    payload: spec.payload,
    createdAt,
    readAt: claimed ? createdAt : null,
    resolvedAt: claimed ? createdAt : null,
    expiresAt: claimed ? createdAt + 30 * BORDER_DAY_MS : null,
    isResolved: claimed,
    isClaimed: claimed,
    isClaiming: false,
    ...(spec.rewardLevel !== undefined ? { rewardLevel: spec.rewardLevel } : {}),
    ...(spec.rewardMoney !== undefined ? { rewardMoney: spec.rewardMoney } : {}),
  };
}

export function buildB5PendingMailViewModel(): MailViewModel {
  return {
    pendingItems: [
      makeB5PendingItem({
        id: 'b5_stub_1',
        kind: 'border_stub',
        payload: { title: '云港市的铁路对着你', daysLeft: 5, targetX: 128, targetY: 0 },
        ageMs: 15 * 60_000,
      }),
      makeB5PendingItem({
        id: 'b5_friend_1',
        kind: 'friend_request',
        payload: { title: '桃溪想加你为好友' },
        ageMs: 45 * 60_000,
      }),
      makeB5PendingItem({
        id: 'b5_reward_4',
        kind: 'level_reward',
        payload: { level: 4, money: 500_000 },
        ageMs: BORDER_HOUR_MS,
        rewardLevel: 4,
        rewardMoney: 500_000,
      }),
      makeB5PendingItem({
        id: 'b5_reward_3',
        kind: 'level_reward',
        payload: { level: 3, money: 300_000 },
        ageMs: 2 * BORDER_DAY_MS,
        claimed: true,
        rewardLevel: 3,
        rewardMoney: 300_000,
      }),
    ],
    noticeItems: [],
    pendingCount: 3,
    unreadNoticeCount: 1,
    isLoading: false,
    claimingMailIds: [],
    isOffline: false,
    mailVersion: 2,
    errorMessage: null,
  };
}

export function createStaticBorderMailController(vm: MailViewModel): MailController {
  const store = createStore(vm);
  return {
    store,
    getMailViewModel: () => store.get(),
    observeMailVersion: () => Promise.resolve(),
    notifyOnline: () => Promise.resolve(),
    openMailbox: () => Promise.resolve(),
    refreshMails: () => Promise.resolve(),
    markNoticeRead: () => Promise.resolve({ ok: true, source: 'local', updated: false }),
    claimLevelReward: () => Promise.resolve({ ok: false, reason: 'offline', message: '只读预览' }),
    syncLocalState: () => undefined,
    dispose: () => undefined,
  };
}

export interface BorderShowcaseContextOptions {
  readonly metrics: UiLayoutMetrics;
  readonly level?: number;
  readonly money?: number;
  readonly isOnline?: boolean;
  readonly protectionDaysLeft?: number;
  readonly pairs: readonly BorderPairView[];
  readonly runningPort?: RunningPortRef | null;
  readonly neighbors?: readonly NeighborMapEntry[];
  readonly checkEdgeResult?: (edge: EdgeDirection, kind: BorderPortKind) => BorderCheckEdgeResult;
  readonly focusTile: { readonly x: number; readonly y: number };
  readonly zoom: number;
  readonly showFirstConnectGuide?: boolean;
  readonly mailController?: MailController;
  readonly seedCity?: (state: CitySimState) => void;
}

function initShowcaseSimSession(
  terrain: TerrainData,
  opts: BorderShowcaseContextOptions,
): CitySimSession {
  const session = createCitySimSession({
    terrain,
    climate: terrain.header.climate,
    money: opts.money ?? BORDER_DEFAULT_MONEY,
    level: opts.level ?? 4,
    xp: 0,
    clockOriginMs: GALLERY_FIXED_TIME - 14 * 60_000,
    enableHourlyPipeline: false,
  });
  const simState = session.getState();
  opts.seedCity?.(simState);
  rebuildRoadGridAndGraph(simState, BALANCE_CONFIG_V1);
  recomputeServiceCoverage(simState, BALANCE_CONFIG_V1);
  recomputeUtilities(simState, BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(simState, BALANCE_CONFIG_V1);
  recomputeEnvironmentField(simState, session.getTerrainView(), BALANCE_CONFIG_V1);
  session.notifyStateMutated(undefined, GALLERY_FIXED_TIME, {
    zoneChanged: true,
    refreshDerived: true,
  });
  return session;
}

function buildShowcaseCityState(
  terrain: TerrainData,
  neighbors: readonly NeighborMapEntry[],
  opts: BorderShowcaseContextOptions,
): CityScreenState {
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const level = opts.level ?? 4;
  const money = opts.money ?? BORDER_DEFAULT_MONEY;
  const isOnline = opts.isOnline ?? true;
  const protectionDaysLeft = opts.protectionDaysLeft ?? 0;
  const focus = tileToWorld(opts.focusTile.x, opts.focusTile.y, 0);
  return {
    ...base,
    city: {
      ...base.city,
      level,
      protectedUntil:
        protectionDaysLeft > 0 ? GALLERY_FIXED_TIME + protectionDaysLeft * BORDER_DAY_MS : 0,
    },
    terrain,
    money,
    displayMoney: money,
    logicalMoney: money,
    offline: !isOnline,
    connectionStatus: isOnline ? 'online' : 'offline',
    protectionDaysLeft,
    population: 8_450,
    satisfactionTier: 'good',
    xpForNextLevel: computeXpForNextLevel(level),
    pendingMailCount: 3,
    hasNewBuildCards: true,
    neighbors,
    neighborsStatus: 'ready',
    clockNowMs: GALLERY_FIXED_TIME,
    initialCamera: { worldX: focus.x, worldY: focus.y, zoom: opts.zoom },
  };
}

export async function createBorderShowcaseContext(opts: BorderShowcaseContextOptions): Promise<{
  readonly screen: CityScreenView;
  readonly borderController: BorderController;
}> {
  const terrain = createBorderShowcaseTerrain();
  const session = initShowcaseSimSession(terrain, opts);
  const storage = makeMemoryTestStorage();
  if (!opts.showFirstConnectGuide) {
    storage.set('citylink:hint:first_connect_stub:player_showcase', '1');
  }
  const neighbors = opts.neighbors ?? buildNeighborEntries(terrain);
  // 先在联网态拉取初始边界接口快照，再切换至目标在线/断网态（供 G2c 离线气泡复现）
  let onlineFlag = true;
  const borderController = createBorderController({
    cityId: 'city-demo-1',
    session,
    client: {
      listBorderPorts: () =>
        Promise.resolve({
          serverTime: GALLERY_FIXED_TIME,
          portsVersion: 1,
          runningPort: opts.runningPort ?? null,
          pairs: [...opts.pairs],
        }),
      checkBorderEdge: ({ edge, kind }) =>
        Promise.resolve(
          opts.checkEdgeResult?.(edge, kind) ?? {
            serverTime: GALLERY_FIXED_TIME,
            edge,
            kind,
            pairId: `pair_${edge}`,
            allowed: true,
            allowedCellRanges: [{ start: 4, end: 251 }],
          },
        ),
    },
    storage,
    getPlayerId: () => 'player_showcase',
    getIsOnline: () => onlineFlag,
    initialNeighbors: neighbors,
    now: () => GALLERY_FIXED_TIME,
  });
  await borderController.refreshBorderPorts();
  onlineFlag = opts.isOnline ?? true;

  const screen = createCityScreen(opts.metrics, buildShowcaseCityState(terrain, neighbors, opts), {
    onRetryTerrain: () => undefined,
    simSession: session,
    buildController: createBuildController({ session, nowMs: () => GALLERY_FIXED_TIME }),
    borderController,
    ...(opts.mailController ? { mailController: opts.mailController } : {}),
    frozenSim: true,
    now: () => GALLERY_FIXED_TIME,
  });
  screen.setBorderFrozenTime(GALLERY_FIXED_TIME, BORDER_G1_PULSE_PHASE);
  return { screen, borderController };
}

export function bakeOverviewChunks(screen: CityScreenView): void {
  screen.tickFrame(1_200);
  for (let baked = 0; baked < TOTAL_CHUNKS; baked += MAX_BAKE_PER_FRAME) {
    screen.tickFrame(16);
  }
}

export { makeTestBorderPort, makeTestBorderSide };
