import type {
  ActiveCityBootstrap,
  NeighborTrunkLine,
  RecentOfferSummary,
  RegionMiniCell,
  RegionMiniMap,
  SlotPreviewItem,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { downsampleTerrain4x, type NeighborMapEntry } from '../game/neighbor-loader';
import {
  buildNamingState,
  type CityScreenState,
  computeXpForNextLevel,
  makeLoadingState,
  type PreviewScreenState,
  type StartFlowState,
} from '../game/start-flow';
import { tileToWorld } from '../render/map-camera';
import { summarizeTerrain } from '../render/terrain-raster';

export type StateGalleryScreenId =
  | 'L1'
  | 'L1-offline'
  | 'L2'
  | 'L2-declined'
  | 'A1'
  | 'A1b'
  | 'A2'
  | 'A2-error'
  | 'N1'
  | 'city'
  | 'G4'
  | 'n2-optional'
  | 'n2-required'
  | 'n3-maintenance'
  | 'city-sync-pending';

export type ComponentGalleryScreenId = 'S1' | 'S4';

export type GalleryScreenId = StateGalleryScreenId | ComponentGalleryScreenId;

export const GALLERY_FIXED_TIME = Date.UTC(2026, 10, 1, 4, 0, 0);

const DAY_MS = 86_400_000;
const GALLERY_CLOCK_14_00_OFFSET_MS = 14 * 60 * 1_000;
const OPENING_MONEY_FEN = BALANCE_CONFIG_V1.money.startingMoney;

function buildSampleMiniCell(
  x: number,
  y: number,
  currentX: number,
  currentY: number,
): RegionMiniCell {
  const isCurrent = x === currentX && y === currentY;
  const isOccupied = !isCurrent && (x + y === 2 || (x === 0 && y === 0));
  const riverEdges: RegionMiniCell['riverEdges'] = [];
  if (x === 1) riverEdges.push('N', 'S');
  if (y === 2) riverEdges.push('W', 'E');

  return {
    slotId: `c_1_1_${String(y * 4 + x + 1)}`,
    x,
    y,
    status: isCurrent ? 'current' : isOccupied ? 'occupied' : 'empty',
    coastal: y === 3,
    gateway: x === 0 && y === 0,
    hasRiver: riverEdges.length > 0,
    riverEdges,
  };
}

export function buildSampleRegionMini(currentX: number, currentY: number): RegionMiniMap {
  const cells: RegionMiniCell[] = [];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      cells.push(buildSampleMiniCell(x, y, currentX, currentY));
    }
  }
  return {
    regionId: 'c_1_1',
    regionName: '临江地区',
    countryName: '青川联邦',
    climate: 'temperate',
    currentX,
    currentY,
    cells,
  };
}

function buildSampleSlot(
  terrain: TerrainData,
  slotId: string,
  x: number,
  y: number,
  holdSec: number,
): SlotPreviewItem {
  const summary = summarizeTerrain(terrain);
  return {
    offerId: `offer-${slotId}`,
    slotId,
    regionId: 'c_1_1',
    regionName: '临江地区',
    countryId: 'c_1',
    countryName: '青川联邦',
    slotX: x,
    slotY: y,
    climate: terrain.header.climate,
    flags: { ...terrain.header.flags },
    hasMountain: summary.hasMountain,
    hasForest: summary.hasForest,
    hasNavigableRiver: summary.hasNavigableRiver,
    terrainScore: summary.terrainScore,
    terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c_1_1_1:v1',
    terrainVersion: terrain.header.terrainVersion,
    heldUntil: GALLERY_FIXED_TIME + holdSec * 1_000,
    legacyStubs: [
      {
        edge: 'E',
        cell: 44,
        kind: 'highway',
        neighborAvatarId: 5,
        neighborName: '北岭',
      },
    ],
  };
}

function buildPreviewFixture(terrain: TerrainData, variant: 'A1' | 'A1b'): PreviewScreenState {
  const holdSec = 29 * 60 + 12;
  const current =
    variant === 'A1'
      ? buildSampleSlot(terrain, 'c_1_1_6', 1, 1, holdSec)
      : { ...buildSampleSlot(terrain, 'c_1_1_11', 2, 2, 28 * 60), legacyStubs: [] };

  const baseOffers: RecentOfferSummary[] = [
    {
      offerId: current.offerId,
      slotId: current.slotId,
      regionName: current.regionName,
      slotX: current.slotX,
      slotY: current.slotY,
      climate: current.climate,
      flags: current.flags,
      heldUntil: current.heldUntil,
    },
  ];
  if (variant === 'A1b') {
    baseOffers.push(
      {
        offerId: 'offer-2',
        slotId: 'c_1_1_7',
        regionName: '临江地区',
        slotX: 2,
        slotY: 1,
        climate: 'temperate',
        flags: { coastal: false, gateway: false, confluence: false, inland: true },
        heldUntil: GALLERY_FIXED_TIME + 24 * 60 * 1_000,
      },
      {
        offerId: 'offer-3',
        slotId: 'c_1_1_10',
        regionName: '临江地区',
        slotX: 1,
        slotY: 2,
        climate: 'cold',
        flags: { coastal: true, gateway: false, confluence: false, inland: false },
        heldUntil: GALLERY_FIXED_TIME + 11 * 60 * 1_000,
      },
    );
  }

  return {
    screen: 'preview',
    current,
    recentOffers: baseOffers,
    regionMini: buildSampleRegionMini(current.slotX, current.slotY),
    previousSlotTaken: variant === 'A1b',
    previousCityName: variant === 'A1b' ? '青川市' : null,
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    selectError: null,
    selectingSlotId: null,
    canReturnToEnded: variant === 'A1b',
    holdRemainingSec: variant === 'A1' ? holdSec : 28 * 60,
    serverTimeOffsetMs: 0,
  };
}

function buildSampleCityBootstrap(terrain: TerrainData): ActiveCityBootstrap {
  return {
    cityId: 'city-demo-1',
    slotId: 'c_1_1_1',
    regionId: 'c_1_1',
    regionName: '临江地区',
    countryId: 'c_1',
    countryName: '青川联邦',
    climate: terrain.header.climate,
    name: '青川市',
    nameStatus: 'approved',
    level: 1,
    xp: 0,
    money: 0,
    creditsApplied: 0,
    pendingCredits: [
      {
        id: 'opening:city-demo-1',
        seq: 1,
        source: 'opening',
        sourceId: 'city-demo-1',
        amount: OPENING_MONEY_FEN,
        gameDate: 0,
        createdAt: GALLERY_FIXED_TIME,
      },
    ],
    protectedUntil: GALLERY_FIXED_TIME + BALANCE_CONFIG_V1.time.newCityProtectionDays * DAY_MS,
    createdAt: GALLERY_FIXED_TIME,
    clockOrigin: GALLERY_FIXED_TIME - GALLERY_CLOCK_14_00_OFFSET_MS,
    syncSeq: 0,
    terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c_1_1_1:v1',
    terrainVersion: terrain.header.terrainVersion,
    slotX: 0,
    slotY: 0,
  };
}

function buildCityFixture(
  terrain: TerrainData,
  overrides?: Partial<CityScreenState>,
): CityScreenState {
  const city = buildSampleCityBootstrap(terrain);

  return {
    screen: 'city',
    city,
    sessionId: 'sess-demo',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money: OPENING_MONEY_FEN,
    displayMoney: OPENING_MONEY_FEN,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    pendingBatchCount: 0,
    isSyncing: false,
    serverTimeOffsetMs: 0,
    protectionDaysLeft: BALANCE_CONFIG_V1.time.newCityProtectionDays,
    population: 0,
    satisfactionTier: 'normal',
    xpForNextLevel: computeXpForNextLevel(city.level),
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: true,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: GALLERY_FIXED_TIME,
    updateOverlay: 'none',
    ...overrides,
  };
}

const G4_NEIGHBOR_TRUNK_LINES: readonly NeighborTrunkLine[] = [
  {
    kind: 'highway',
    points: [
      { x: 0, y: 74 },
      { x: 184, y: 74 },
    ],
  },
  {
    kind: 'highway',
    points: [
      { x: 64, y: 12 },
      { x: 64, y: 244 },
    ],
  },
  {
    kind: 'rail',
    points: [
      { x: 112, y: 150 },
      { x: 174, y: 164 },
      { x: 132, y: 206 },
    ],
  },
];

function buildNeighborShowcaseFixture(
  terrain: TerrainData,
  neighborTerrain?: TerrainData,
): CityScreenState {
  const level = 4;
  const xpForNextLevel = computeXpForNextLevel(level);
  const city: ActiveCityBootstrap = {
    ...buildSampleCityBootstrap(terrain),
    level,
    xp: xpForNextLevel,
    protectedUntil: 0,
  };
  const eastNeighbor: NeighborMapEntry = {
    edge: 'E',
    slotId: 'c_1_1_2',
    slotX: 1,
    slotY: 0,
    status: 'occupied',
    city: {
      cityId: 'city-neighbor-beiling',
      name: '北岭',
      level: 8,
      avatarId: 1,
      protectedUntil: 0,
      trunkLines: [...G4_NEIGHBOR_TRUNK_LINES],
    },
    terrain: downsampleTerrain4x(neighborTerrain ?? terrain),
    terrainStatus: 'ready',
  };
  const cameraCenter = tileToWorld(346, 98, 0);

  return buildCityFixture(terrain, {
    city,
    money: 4_820_300,
    displayMoney: 4_820_300,
    protectionDaysLeft: 0,
    population: 8_450,
    satisfactionTier: 'good',
    xpForNextLevel,
    pendingMailCount: 3,
    hasNewBuildCards: true,
    neighbors: [eastNeighbor],
    neighborsStatus: 'ready',
    initialCamera: {
      worldX: cameraCenter.x,
      worldY: cameraCenter.y,
      zoom: 0.18,
    },
  });
}

const GALLERY_BUILDERS: Record<
  StateGalleryScreenId,
  (terrain: TerrainData, neighborTerrain?: TerrainData) => StartFlowState
> = {
  L1: () => makeLoadingState('restoring', 68, '正在恢复你的城市'),
  'L1-offline': () =>
    makeLoadingState('offline_no_save', 0, '连不上服务器，需要联网才能生成城市', '重试'),
  L2: () => ({
    screen: 'privacy',
    requiredVersion: 1,
    submitting: false,
    errorText: null,
    activeDocument: null,
  }),
  'L2-declined': () => makeLoadingState('privacy_declined', 0, '要同意才能进游戏', '再看一次'),
  A1: (terrain) => buildPreviewFixture(terrain, 'A1'),
  A1b: (terrain) => buildPreviewFixture(terrain, 'A1b'),
  A2: () =>
    buildNamingState({
      slotId: 'c_1_1_6',
      regionName: '临江地区',
      countryName: '青川联邦',
      inputText: '青川市🌸',
    }),
  'A2-error': () =>
    buildNamingState({
      slotId: 'c_1_1_6',
      regionName: '临江地区',
      countryName: '青川联邦',
      inputText: '违规测试名',
      errorText: '换一个名字',
    }),
  N1: () => ({
    screen: 'session_conflict',
    cityId: 'city-demo-1',
    cityName: '青川市',
    takingOver: false,
    errorText: null,
  }),
  city: (terrain) => buildCityFixture(terrain),
  G4: (terrain, neighborTerrain) => buildNeighborShowcaseFixture(terrain, neighborTerrain),
  'n2-optional': (terrain) =>
    buildCityFixture(terrain, {
      updateOverlay: 'optional',
      updateReason: 'app_update',
    }),
  'n2-required': (terrain) =>
    buildCityFixture(terrain, {
      updateOverlay: 'required',
      updateReason: 'client_outdated',
    }),
  'n3-maintenance': (terrain) =>
    buildCityFixture(terrain, {
      offline: true,
      connectionStatus: 'maintenance',
      maintenanceUntil: '03:00',
      pendingBatchCount: 1,
      isSyncing: false,
    }),
  'city-sync-pending': (terrain) =>
    buildCityFixture(terrain, {
      offline: false,
      connectionStatus: 'online',
      pendingBatchCount: 2,
      isSyncing: true,
      money: 4_820_300,
      displayMoney: 4_685_000,
    }),
};

/** 按 screen 参数生成确定性效果页状态，覆盖全部效果图、1 级空城、G4 邻居画面与 N2/N3 同步状态。 */
export function buildGalleryState(
  screen: StateGalleryScreenId,
  terrain: TerrainData,
  neighborTerrain?: TerrainData,
): StartFlowState {
  return GALLERY_BUILDERS[screen](terrain, neighborTerrain);
}
