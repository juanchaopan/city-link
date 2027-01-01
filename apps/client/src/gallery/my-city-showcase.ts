/** 我的城市、城市结束与账号效果页场景（K1、K2/K2-free、J1/J1-empty、I3b、J2/J2-paid、J3/J3-delete、J4、S2）。 */

import type { HistoryCitySummary, MyCitySummary } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  VISIT_SNAPSHOT_GRID_SIZE,
  type VisitBuildingRecord,
  type VisitFacilityRecord,
  type VisitRoadRecord,
  type VisitSnapshotData,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import type { CityEndedScreenState } from '../game/start-flow';
import { createAccountScreen } from '../ui/screens/account-screen';
import { createCityEndConfirmScreen } from '../ui/screens/city-end-confirm-screen';
import { createCityEndedScreen } from '../ui/screens/city-ended-screen';
import { createHelpScreen } from '../ui/screens/help-screen';
import { createHistoryVisitScreen } from '../ui/screens/history-visit-screen';
import { createMyCitiesScreen } from '../ui/screens/my-cities-screen';
import { createSettingsScreen } from '../ui/screens/settings-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { createEconomyShowcaseContext } from './economy-showcase';
import { createZoneShowcaseTerrain } from './zone-showcase';

export const MY_CITY_GALLERY_SCREENS = [
  'K1',
  'K2',
  'K2-free',
  'J1',
  'J1-empty',
  'I3b',
  'J2',
  'J2-paid',
  'J3',
  'J3-delete',
  'J4',
  'S2',
] as const;

export type MyCityGalleryScreenId = (typeof MY_CITY_GALLERY_SCREENS)[number];

const SHOWCASE_CITY_MONEY_FEN = 4_820_300;
const SHOWCASE_POPULATION = 8_450;
// 北京时间 2026-11-10 / 2026-09-12 / 2026-07-30 中午 12:00（UTC 04:00）
const ENDED_AT_QINGCHUAN_MS = Date.UTC(2026, 10, 10, 4, 0, 0);
const ENDED_AT_NANYU_MS = Date.UTC(2026, 8, 12, 4, 0, 0);
const ENDED_AT_SHIWAN_MS = Date.UTC(2026, 6, 30, 4, 0, 0);

const ACTIVE_CITY_SUMMARY: MyCitySummary = {
  cityId: 'city-qingchuan',
  name: '青川市',
  nameStatus: 'approved',
  nameChangedAt: null,
  level: 4,
  population: SHOWCASE_POPULATION,
  regionName: '临江地区',
  climate: 'temperate',
  terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
  terrainCacheKey: 'c_1_1_1_v1',
  terrainVersion: 1,
};

const HISTORY_NANYU: HistoryCitySummary = {
  cityId: 'city-nanyu',
  name: '南屿',
  nameStatus: 'approved',
  nameChangedAt: null,
  level: 3,
  population: 4_620,
  regionName: '临江地区',
  climate: 'temperate',
  terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
  terrainCacheKey: 'c_1_1_1_v1',
  terrainVersion: 1,
  endedAt: ENDED_AT_NANYU_MS,
  endReason: 'inactive',
};

const HISTORY_SHIWAN: HistoryCitySummary = {
  cityId: 'city-shiwan',
  name: '石湾',
  nameStatus: 'approved',
  nameChangedAt: null,
  level: 2,
  population: 1_980,
  regionName: '临江地区',
  climate: 'temperate',
  terrainFileId: 'memory://terrain/c1/v1/c_1_1_1.bin.gz',
  terrainCacheKey: 'c_1_1_1_v1',
  terrainVersion: 1,
  endedAt: ENDED_AT_SHIWAN_MS,
  endReason: 'player_ended',
};

function makeTileLine(x0: number, y0: number, x1: number, y1: number): number[] {
  const tiles: number[] = [];
  const dx = Math.sign(x1 - x0);
  const dy = Math.sign(y1 - y0);
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  for (let i = 0; i <= steps; i += 1) {
    tiles.push((y0 + dy * i) * VISIT_SNAPSHOT_GRID_SIZE + (x0 + dx * i));
  }
  return tiles;
}

function buildShowcaseRoads(cx: number, cy: number): VisitRoadRecord[] {
  const roads: VisitRoadRecord[] = [];
  let id = 1;
  for (let d = -40; d <= 40; d += 8) {
    const grade = d === 0 || Math.abs(d) === 24 ? 'four_lane' : 'two_lane';
    roads.push({
      id: id++,
      grade,
      elevated: false,
      tiles: makeTileLine(cx - 42, cy + d, cx + 42, cy + d),
    });
    roads.push({
      id: id++,
      grade,
      elevated: false,
      tiles: makeTileLine(cx + d, cy - 42, cx + d, cy + 42),
    });
  }
  roads.push({
    id,
    grade: 'highway',
    elevated: true,
    tiles: makeTileLine(cx - 46, cy - 20, cx + 46, cy - 20),
  });
  return roads;
}

function fillZoneRect(
  zones: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  code: number,
): void {
  for (let ty = rect.y; ty < rect.y + rect.h; ty += 1) {
    for (let tx = rect.x; tx < rect.x + rect.w; tx += 1) {
      zones[ty * VISIT_SNAPSHOT_GRID_SIZE + tx] = code;
    }
  }
}

const SHOWCASE_TYPES = ['residential', 'commercial', 'industrial', 'residential'] as const;
const SHOWCASE_CATEGORIES = ['residential', 'retail', 'consumerGood', 'residential'] as const;
const SHOWCASE_ZONE_CODES = [1, 2, 3, 1] as const;
const SHOWCASE_DENSITIES = ['low', 'medium', 'high'] as const;
const SHOWCASE_FOOTPRINTS: readonly [number, number][] = [
  [3, 3],
  [3, 2],
  [2, 3],
  [2, 2],
];

function appendBlockBuildings(
  buildings: VisitBuildingRecord[],
  nextIdRef: { value: number },
  spec: {
    readonly originX: number;
    readonly originY: number;
    readonly hash: number;
    readonly isCore: boolean;
  },
): void {
  const { originX, originY, hash, isCore } = spec;
  const kindIdx = hash % SHOWCASE_TYPES.length;
  const nextKindIdx = (kindIdx + 1) % SHOWCASE_TYPES.length;
  const density = SHOWCASE_DENSITIES[isCore ? 2 : hash % 3] ?? 'medium';
  const stars = isCore ? 3 : 1 + (hash % 3);
  const [w1, h1] = SHOWCASE_FOOTPRINTS[hash % SHOWCASE_FOOTPRINTS.length] ?? [3, 3];
  buildings.push(
    {
      id: nextIdRef.value++,
      type: SHOWCASE_TYPES[kindIdx] ?? 'residential',
      category: SHOWCASE_CATEGORIES[kindIdx] ?? 'residential',
      variant: hash % 3,
      styleSeed: hash % 16,
      anchorX: originX,
      anchorY: originY,
      width: w1,
      height: h1,
      stars,
      density,
      residentsOrJobs: 80 + stars * 65,
    },
    {
      id: nextIdRef.value++,
      type: SHOWCASE_TYPES[nextKindIdx] ?? 'residential',
      category: SHOWCASE_CATEGORIES[nextKindIdx] ?? 'residential',
      variant: (hash + 1) % 3,
      styleSeed: (hash + 3) % 16,
      anchorX: originX + 3,
      anchorY: originY + 3,
      width: 2 + (hash % 2),
      height: 2 + ((hash + 1) % 2),
      stars: Math.max(1, stars - 1),
      density: isCore ? 'medium' : 'low',
      residentsOrJobs: 60 + stars * 40,
    },
  );
}

function buildShowcaseBlocks(
  cx: number,
  cy: number,
  variantOffset: number,
): { readonly zones: Uint8Array; readonly buildings: VisitBuildingRecord[] } {
  const zones = new Uint8Array(VISIT_SNAPSHOT_GRID_SIZE * VISIT_SNAPSHOT_GRID_SIZE);
  // 把最中心的高层建筑放在首项，确保 I3b 镜头默认落在城市核心区
  const buildings: VisitBuildingRecord[] = [
    {
      id: 1,
      type: 'commercial',
      category: 'businessService',
      variant: 0,
      styleSeed: 7,
      anchorX: cx + 1,
      anchorY: cy + 1,
      width: 3,
      height: 3,
      stars: 3,
      density: 'high',
      residentsOrJobs: 320,
    },
  ];
  const nextIdRef = { value: 2 };
  for (let by = -5; by <= 4; by += 1) {
    for (let bx = -5; bx <= 4; bx += 1) {
      const originX = cx + bx * 8 + 1;
      const originY = cy + by * 8 + 1;
      const hash = ((bx + 7) * 13 + (by + 7) * 7 + variantOffset * 5) >>> 0;
      const zoneCode = SHOWCASE_ZONE_CODES[hash % SHOWCASE_ZONE_CODES.length] ?? 1;
      fillZoneRect(zones, { x: originX, y: originY, w: 6, h: 6 }, zoneCode);
      if (bx === 0 && by === 0) continue;
      appendBlockBuildings(buildings, nextIdRef, {
        originX,
        originY,
        hash,
        isCore: Math.abs(bx) <= 1 && Math.abs(by) <= 1,
      });
    }
  }
  return { zones, buildings };
}

function buildShowcaseFacilities(cx: number, cy: number): VisitFacilityRecord[] {
  return [
    {
      id: 901,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: cx - 7,
      anchorY: cy + 1,
      width: 3,
      height: 3,
    },
    {
      id: 902,
      kind: 'public_service',
      subtype: 'hospital',
      level: 1,
      anchorX: cx + 9,
      anchorY: cy - 7,
      width: 3,
      height: 3,
    },
    {
      id: 903,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      anchorX: cx - 15,
      anchorY: cy + 9,
      width: 4,
      height: 2,
    },
  ];
}

/** 构造确定性 CTVS v1 城市参观快照（供我的城市与社交参观效果页共用）。 */
export function buildShowcaseVisitSnapshot(
  level: number,
  population: number,
  variantOffset: number,
): VisitSnapshotData {
  const cx = 128;
  const cy = 128;
  const { zones, buildings } = buildShowcaseBlocks(cx, cy, variantOffset);
  return {
    gridSize: VISIT_SNAPSHOT_GRID_SIZE,
    level,
    population,
    satisfactionTier: 3,
    simTime: 24 * 60 * 14,
    climate: 'temperate',
    zones,
    densityCaps: new Uint8Array(VISIT_SNAPSHOT_GRID_SIZE * VISIT_SNAPSHOT_GRID_SIZE),
    clearedForest: new Uint8Array(
      Math.ceil((VISIT_SNAPSHOT_GRID_SIZE * VISIT_SNAPSHOT_GRID_SIZE) / 8),
    ),
    buildings,
    farms: [
      {
        id: 701,
        category: 'grain',
        variant: 0,
        anchorX: cx + 17,
        anchorY: cy + 17,
        width: 5,
        height: 5,
        stars: 2,
      },
    ],
    roads: buildShowcaseRoads(cx, cy),
    junctions: [],
    rails: [{ id: 1, tiles: makeTileLine(cx - 28, cy + 12, cx + 28, cy + 12) }],
    facilities: buildShowcaseFacilities(cx, cy),
    areas: [
      { kind: 'park', variant: 'small_park', tiles: makeTileLine(cx + 1, cy - 7, cx + 5, cy - 7) },
    ],
  };
}

function buildK1Scene(metrics: UiLayoutMetrics, terrain: TerrainData): Container {
  const snapshot = buildShowcaseVisitSnapshot(4, SHOWCASE_POPULATION, 0);
  const state: CityEndedScreenState = {
    screen: 'city_ended',
    endedCity: {
      cityId: ACTIVE_CITY_SUMMARY.cityId,
      name: ACTIVE_CITY_SUMMARY.name,
      endedAt: ENDED_AT_QINGCHUAN_MS,
      endReason: 'border_deadline',
      level: 4,
      population: SHOWCASE_POPULATION,
      regionName: ACTIVE_CITY_SUMMARY.regionName,
      climate: 'temperate',
    },
    loadingNewCity: false,
    errorText: null,
    visitSnapshot: snapshot,
    terrain,
  };
  return createCityEndedScreen(metrics, state, {
    onStartNewCity: () => undefined,
    onOpenHistoryCities: () => undefined,
  }).view;
}

function buildK2Scene(
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
  adAvailable: boolean,
): Container {
  const snapshot = buildShowcaseVisitSnapshot(4, SHOWCASE_POPULATION, 0);
  return createCityEndConfirmScreen({
    metrics,
    cityName: ACTIVE_CITY_SUMMARY.name,
    level: ACTIVE_CITY_SUMMARY.level,
    population: SHOWCASE_POPULATION,
    isOnline: true,
    adAvailable,
    visitSnapshot: snapshot,
    terrain,
    initialHoldProgress: adAvailable ? 0.45 : 0,
    onBack: () => undefined,
    onConfirmEnd: () => Promise.resolve({ status: 'dismissed' }),
  }).view;
}

function buildJ1Scene(
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
  emptyHistory: boolean,
): Container {
  const activeSnap = buildShowcaseVisitSnapshot(4, SHOWCASE_POPULATION, 0);
  const nanyuSnap = buildShowcaseVisitSnapshot(3, HISTORY_NANYU.population, 1);
  const shiwanSnap = buildShowcaseVisitSnapshot(2, HISTORY_SHIWAN.population, 2);
  const historyMedia = new Map([
    [HISTORY_NANYU.cityId, { visitSnapshot: nanyuSnap, terrain }],
    [HISTORY_SHIWAN.cityId, { visitSnapshot: shiwanSnap, terrain }],
  ]);
  return createMyCitiesScreen({
    metrics,
    initialState: {
      activeCity: ACTIVE_CITY_SUMMARY,
      activeCityDisplayName: ACTIVE_CITY_SUMMARY.name,
      activeCityMedia: { visitSnapshot: activeSnap, terrain },
      historyCities: emptyHistory ? [] : [HISTORY_NANYU, HISTORY_SHIWAN],
      historyMediaByCityId: emptyHistory ? undefined : historyMedia,
      isOnline: true,
      loading: false,
      errorText: null,
    },
    onBack: () => undefined,
    onReturnToMap: () => undefined,
    onVisitHistory: () => undefined,
    onDeleteHistory: () => Promise.resolve(),
    onOpenSettings: () => undefined,
    onRetry: () => undefined,
  }).view;
}

function buildI3bScene(metrics: UiLayoutMetrics): Container {
  const snapshot = buildShowcaseVisitSnapshot(3, HISTORY_NANYU.population, 1);
  const flatRiverTerrain = createZoneShowcaseTerrain(false);
  return createHistoryVisitScreen({
    metrics,
    summary: HISTORY_NANYU,
    visitSnapshot: snapshot,
    terrain: flatRiverTerrain,
    instant: true,
    onBack: () => undefined,
  }).view;
}

function buildJ2Scene(metrics: UiLayoutMetrics, paidRename: boolean): Container {
  return createSettingsScreen({
    metrics,
    initialState: {
      settings: {
        musicEnabled: true,
        ambientEnabled: true,
        sfxEnabled: false,
        graphicsQuality: 'smooth',
      },
      isOnline: true,
      hasActiveCity: true,
      displayCityName: ACTIVE_CITY_SUMMARY.name,
      renameFeeInfo: paidRename
        ? { isFree: false, fee: BALANCE_CONFIG_V1.money.renameCityFee, daysUntilFree: 18 }
        : { isFree: true, fee: 0, daysUntilFree: 0 },
    },
    onBack: () => undefined,
    onToggleMusic: () => undefined,
    onToggleAmbient: () => undefined,
    onToggleSfx: () => undefined,
    onChangeQuality: () => undefined,
    onReauthSubscribe: () => Promise.resolve(),
    onSubmitCityRename: () => Promise.resolve({ ok: true }),
    onOpenTutorialDemo: () => undefined,
    onOpenHelp: () => undefined,
    onOpenAccount: () => undefined,
    onOpenEndCityConfirm: () => undefined,
  }).view;
}

function buildJ3Scene(metrics: UiLayoutMetrics, openDeleteModal: boolean): Container {
  const handle = createAccountScreen({
    metrics,
    initialState: {
      displayNickname: ACTIVE_CITY_SUMMARY.name,
      avatarId: 1,
      isOnline: true,
    },
    onBack: () => undefined,
    onSubmitNickname: () => Promise.resolve({ ok: true }),
    onSelectAvatar: () => Promise.resolve(),
    onConfirmDeleteAccount: () => Promise.resolve(),
  });
  if (openDeleteModal) handle.openDeleteConfirm();
  return handle.view;
}

function buildJ4Scene(metrics: UiLayoutMetrics): Container {
  return createHelpScreen({
    metrics,
    initialPageId: 'rail',
    showPageTabs: true,
    onBack: () => undefined,
  }).view;
}

function buildS2Scene(metrics: UiLayoutMetrics): Container {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: SHOWCASE_CITY_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
    pendingMailCount: 3,
    displayCityName: '考拉的城市',
    forcedRenameTarget: 'city',
    populationOverride: SHOWCASE_POPULATION,
  });
  return ctx.mount().view;
}

/** 构造我的城市、城市结束与账号 12 张效果页场景。 */
export function buildMyCityGalleryShowcase(
  screenId: MyCityGalleryScreenId,
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
): Container {
  const builders: Record<MyCityGalleryScreenId, () => Container> = {
    K1: () => buildK1Scene(metrics, terrain),
    K2: () => buildK2Scene(metrics, terrain, true),
    'K2-free': () => buildK2Scene(metrics, terrain, false),
    J1: () => buildJ1Scene(metrics, terrain, false),
    'J1-empty': () => buildJ1Scene(metrics, terrain, true),
    I3b: () => buildI3bScene(metrics),
    J2: () => buildJ2Scene(metrics, false),
    'J2-paid': () => buildJ2Scene(metrics, true),
    J3: () => buildJ3Scene(metrics, false),
    'J3-delete': () => buildJ3Scene(metrics, true),
    J4: () => buildJ4Scene(metrics),
    S2: () => buildS2Scene(metrics),
  };
  const view = builders[screenId]();
  view.label = `gallery-screen-${screenId}`;
  return view;
}
