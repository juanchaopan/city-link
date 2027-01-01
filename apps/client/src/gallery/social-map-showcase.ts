/**
 * 邀请、好友、地区地图、全国地图与参观模式效果页场景（#40）：
 * S3、I1、I1-friend、I1b、I2、I3、I3a、I3c、G4b。
 */

import type {
  CityVisitResult,
  FriendSummary,
  NeighborTrunkLine,
  RegionMapSlot,
  WorldCountryMapResult,
  WorldRegionMapResult,
} from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { SocialMapViewModel, VisitViewState } from '../game/social-map-types';
import { buildNamingState } from '../game/start-flow-types';
import { createOverlayStack } from '../ui/overlay';
import { createCityOverlayHost } from '../ui/screens/city-overlays';
import { createCountryMapScreen } from '../ui/screens/country-map-screen';
import { createNamingScreen } from '../ui/screens/naming-screen';
import { createRegionMapScreen } from '../ui/screens/region-map-screen';
import { createFriendProfileBubbleContent } from '../ui/screens/social-map-shared';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { createVisitModeScreen } from '../ui/screens/visit-mode-screen';
import { GALLERY_FIXED_TIME } from './fixtures';
import { buildShowcaseVisitSnapshot } from './my-city-showcase';
import { createZoneShowcaseTerrain } from './zone-showcase';

export const SOCIAL_MAP_GALLERY_SCREENS = [
  'S3',
  'I1',
  'I1-friend',
  'I1b',
  'I2',
  'I3',
  'I3a',
  'I3c',
  'G4b',
] as const;

export type SocialMapGalleryScreenId = (typeof SOCIAL_MAP_GALLERY_SCREENS)[number];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const SHOWCASE_FRIENDS: readonly FriendSummary[] = [
  {
    playerId: 'p-beiling',
    nickname: '北岭',
    avatarId: 2,
    currentCity: {
      cityId: 'city-beiling',
      name: '北岭',
      nameStatus: 'approved',
      level: 8,
      population: 32_400,
      regionId: 'r-linjiang',
      regionName: '临江地区',
      climate: 'temperate',
      syncSeq: 12,
      hasVisitSnapshot: true,
      terrainFileId: 't-beiling',
      terrainCacheKey: 'k-beiling',
      terrainVersion: 1,
    },
    historyCities: [
      {
        cityId: 'city-nanwan',
        name: '南湾',
        nameStatus: 'approved',
        level: 3,
        population: 4_120,
        endedAt: Date.UTC(2026, 8, 12, 4, 0, 0),
        endReason: 'player_ended',
        regionName: '临江地区',
        climate: 'temperate',
        syncSeq: 5,
        hasVisitSnapshot: true,
        terrainFileId: 't-nanwan',
        terrainCacheKey: 'k-nanwan',
        terrainVersion: 1,
      },
    ],
  },
  { playerId: 'p-luming', nickname: '鹿鸣', avatarId: 5, historyCities: [] },
  { playerId: 'p-lizi', nickname: '栗子', avatarId: 8, historyCities: [] },
  { playerId: 'p-haisheng', nickname: '海生', avatarId: 12, historyCities: [] },
];

const SHOWCASE_CITY_PLACEMENTS: readonly {
  readonly x: number;
  readonly y: number;
  readonly isSelf?: boolean;
  readonly city: NonNullable<RegionMapSlot['city']>;
}[] = [
  {
    x: 1,
    y: 1,
    isSelf: true,
    city: {
      cityId: 'city-self',
      playerId: 'p-self',
      name: '青川市',
      nameStatus: 'approved',
      ownerNickname: '青川',
      avatarId: 1,
      level: 4,
      protectedUntil: 0,
      friendStatus: 'none',
    },
  },
  {
    x: 1,
    y: 0,
    city: {
      cityId: 'city-taoxi',
      playerId: 'p-taoxi',
      name: '桃溪',
      nameStatus: 'approved',
      ownerNickname: '桃溪',
      avatarId: 7,
      level: 3,
      protectedUntil: GALLERY_FIXED_TIME + 2 * DAY_MS,
      friendStatus: 'none',
    },
  },
  {
    x: 2,
    y: 0,
    city: {
      cityId: 'city-yungang',
      playerId: 'p-yungang',
      name: '云港市',
      nameStatus: 'approved',
      ownerNickname: '云港',
      avatarId: 4,
      level: 5,
      protectedUntil: 0,
      friendStatus: 'none',
    },
  },
  {
    x: 2,
    y: 1,
    city: {
      cityId: 'city-beiling',
      playerId: 'p-beiling',
      name: '北岭',
      nameStatus: 'approved',
      ownerNickname: '北岭',
      avatarId: 2,
      level: 8,
      protectedUntil: 0,
      friendStatus: 'accepted',
    },
  },
  {
    x: 0,
    y: 2,
    city: {
      cityId: 'city-jiangyu',
      playerId: 'p-jiangyu',
      name: '江屿市',
      nameStatus: 'approved',
      ownerNickname: '江屿',
      avatarId: 5,
      level: 4,
      protectedUntil: 0,
      friendStatus: 'accepted',
    },
  },
  {
    x: 1,
    y: 3,
    city: {
      cityId: 'city-luming',
      playerId: 'p-luming',
      name: '鹿鸣',
      nameStatus: 'approved',
      ownerNickname: '鹿鸣',
      avatarId: 11,
      level: 2,
      protectedUntil: 0,
      friendStatus: 'none',
    },
  },
  {
    x: 2,
    y: 3,
    city: {
      cityId: 'city-liuan',
      playerId: 'p-liuan',
      name: '柳岸',
      nameStatus: 'approved',
      ownerNickname: '柳岸',
      avatarId: 6,
      level: 3,
      protectedUntil: 0,
      friendStatus: 'none',
    },
  },
  {
    x: 3,
    y: 2,
    city: {
      cityId: 'city-baisha',
      playerId: 'p-baisha',
      name: '白沙',
      nameStatus: 'approved',
      ownerNickname: '白沙',
      avatarId: 3,
      level: 2,
      protectedUntil: 0,
      friendStatus: 'none',
    },
  },
];

function applyShowcaseInviteSlots(slots: RegionMapSlot[], withHolds: boolean): void {
  const patch = (x: number, y: number, delta: Partial<RegionMapSlot>) => {
    const idx = y * 4 + x;
    const cur = slots[idx];
    if (cur) slots[idx] = { ...cur, ...delta };
  };
  if (withHolds) {
    patch(0, 0, {
      inviteHold: { isSelf: true, expiresAt: GALLERY_FIXED_TIME + 3 * DAY_MS, code: 'INVHOLD001' },
    });
    patch(2, 2, {
      inviteHold: { isSelf: true, expiresAt: GALLERY_FIXED_TIME + 2 * DAY_MS, code: 'INVHOLD002' },
    });
    patch(1, 2, {
      inviteHold: {
        isSelf: true,
        expiresAt: GALLERY_FIXED_TIME + 12 * HOUR_MS,
        code: 'INVHOLD003',
      },
    });
    patch(0, 1, { canInvite: true });
    return;
  }
  for (const [x, y] of [
    [0, 0],
    [0, 1],
    [1, 2],
    [2, 2],
  ] as const) {
    patch(x, y, { canInvite: true });
  }
}

function makeEmptyRegionSlot(x: number, y: number): RegionMapSlot {
  const isRiver = x === y;
  return {
    slotId: `slot_${String(x)}_${String(y)}`,
    x,
    y,
    seq: y * 4 + x + 1,
    coastal: false,
    gateway: x === 0 || y === 0 || x === 3 || y === 3,
    edge: [],
    riverEdges: isRiver ? ['W', 'E'] : [],
    terrainScore: 82,
    hasForest: (x + y) % 3 === 0,
    hasMountain: x === 0 && y === 2,
    hasNavigableRiver: isRiver,
    canInvite: false,
    isSelf: x === 1 && y === 1,
  };
}

function makeBaseRegionSlots(withHolds: boolean): RegionMapSlot[] {
  const slots: RegionMapSlot[] = [];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      slots.push(makeEmptyRegionSlot(x, y));
    }
  }
  for (const p of SHOWCASE_CITY_PLACEMENTS) {
    const idx = p.y * 4 + p.x;
    const cur = slots[idx];
    if (cur) slots[idx] = { ...cur, isSelf: Boolean(p.isSelf), city: p.city };
  }
  applyShowcaseInviteSlots(slots, withHolds);
  return slots;
}

function buildShowcaseRegionMap(withHolds: boolean): WorldRegionMapResult {
  return {
    serverTime: GALLERY_FIXED_TIME,
    region: {
      id: 'r-linjiang',
      name: '临江地区',
      climate: 'temperate',
      countryId: 'c-1',
      countryName: '华夏国',
    },
    slots: makeBaseRegionSlots(withHolds),
    crossRegionInviteSlots: [],
    links: [
      { kind: 'river', fromSlotId: 'slot_0_0', toSlotId: 'slot_1_1' },
      { kind: 'river', fromSlotId: 'slot_1_1', toSlotId: 'slot_2_2' },
      { kind: 'river', fromSlotId: 'slot_2_2', toSlotId: 'slot_3_3' },
      { kind: 'highway', fromSlotId: 'slot_1_1', toSlotId: 'slot_2_1' },
      { kind: 'rail', fromSlotId: 'slot_2_1', toSlotId: 'slot_3_2' },
      { kind: 'highway', fromSlotId: 'slot_1_1', toSlotId: 'slot_1_0' },
    ],
    activeHoldCount: withHolds ? 3 : 0,
    maxHoldCount: 3,
    friends: [...SHOWCASE_FRIENDS],
  };
}

const SHOWCASE_COUNTRY_MAP: WorldCountryMapResult = {
  serverTime: GALLERY_FIXED_TIME,
  country: { id: 'c-1', seq: 1, name: '华夏国' },
  regions: [
    {
      id: 'r-beiyuan',
      seq: 1,
      name: '北原地区',
      climate: 'cold',
      gridX: 0,
      gridY: 0,
      cityCount: 14,
      isSelfRegion: false,
      coastalEdges: [],
    },
    {
      id: 'r-songyuan',
      seq: 2,
      name: '松原地区',
      climate: 'cold',
      gridX: 1,
      gridY: 0,
      cityCount: 16,
      isSelfRegion: false,
      coastalEdges: [],
    },
    {
      id: 'r-linjiang',
      seq: 3,
      name: '临江地区',
      climate: 'temperate',
      gridX: 0,
      gridY: 1,
      cityCount: 11,
      isSelfRegion: true,
      coastalEdges: [],
    },
    {
      id: 'r-yunchuan',
      seq: 4,
      name: '云川地区',
      climate: 'temperate',
      gridX: 1,
      gridY: 1,
      cityCount: 9,
      isSelfRegion: false,
      coastalEdges: [],
    },
    {
      id: 'r-nanbin',
      seq: 5,
      name: '南滨地区',
      climate: 'hot',
      gridX: 0,
      gridY: 2,
      cityCount: 7,
      isSelfRegion: false,
      coastalEdges: ['S'],
    },
    {
      id: 'r-haimen',
      seq: 6,
      name: '海门地区',
      climate: 'hot',
      gridX: 1,
      gridY: 2,
      cityCount: 12,
      isSelfRegion: false,
      coastalEdges: ['S', 'E'],
    },
  ],
  gateways: [
    {
      fromRegionId: 'r-beiyuan',
      toRegionId: 'r-linjiang',
      edge: 'S',
      fromGridX: 0,
      fromGridY: 0,
      toGridX: 0,
      toGridY: 1,
    },
    {
      fromRegionId: 'r-linjiang',
      toRegionId: 'r-yunchuan',
      edge: 'E',
      fromGridX: 0,
      fromGridY: 1,
      toGridX: 1,
      toGridY: 1,
    },
    {
      fromRegionId: 'r-linjiang',
      toRegionId: 'r-nanbin',
      edge: 'S',
      fromGridX: 0,
      fromGridY: 1,
      toGridX: 0,
      toGridY: 2,
    },
    {
      fromRegionId: 'r-yunchuan',
      toRegionId: 'r-haimen',
      edge: 'S',
      fromGridX: 1,
      fromGridY: 1,
      toGridX: 1,
      toGridY: 2,
    },
    {
      fromRegionId: 'r-nanbin',
      toRegionId: 'r-haimen',
      edge: 'E',
      fromGridX: 0,
      fromGridY: 2,
      toGridX: 1,
      toGridY: 2,
    },
  ],
  riverPaths: [
    { fromX: 0.5, fromY: 0.5, toX: 0.5, toY: 1.5 },
    { fromX: 0.5, fromY: 1.5, toX: 0.5, toY: 2.5 },
    { fromX: 1.5, fromY: 0.5, toX: 1.5, toY: 1.5 },
    { fromX: 1.5, fromY: 1.5, toX: 1.5, toY: 2.5 },
    { fromX: 0.5, fromY: 1.5, toX: 1.5, toY: 1.5 },
  ],
  hasCoast: true,
};

function buildShowcaseCountryMap(): WorldCountryMapResult {
  return SHOWCASE_COUNTRY_MAP;
}

function makeEmptyVm(overrides: Partial<SocialMapViewModel>): SocialMapViewModel {
  return {
    activeView: 'region',
    regionMap: null,
    regionMapLoading: false,
    regionMapError: null,
    regionMapOffline: false,
    selection: { kind: 'none' },
    holdLimitHintVisible: false,
    invitingSlotId: null,
    lastShareFeedback: null,
    countryMap: null,
    countryMapLoading: false,
    countryMapError: null,
    selectedCountryRegionId: null,
    friends: [...SHOWCASE_FRIENDS],
    friendPreviews: {},
    friendActionInFlightIds: [],
    visit: null,
    notice: null,
    ...overrides,
  };
}

const NOOP_REGION_CALLBACKS = {
  onBack: () => undefined,
  onRetry: () => undefined,
  onSelectCity: () => undefined,
  onSelectHold: () => undefined,
  onSelectFriend: () => undefined,
  onClearSelection: () => undefined,
  onInviteSlot: () => undefined,
  onSendFriendRequest: () => undefined,
  onAcceptFriendRequest: () => undefined,
  onOpenVisit: () => undefined,
  onOpenCountryMap: () => undefined,
};

function buildS3Scene(metrics: UiLayoutMetrics): Container {
  const state = buildNamingState({
    slotId: 'slot_0_1',
    regionName: '临江地区',
    countryName: '华夏国',
    inputText: '小兔镇',
    invitedBy: { displayName: '青川市', avatarId: 1, inviteCode: 'INV001' },
    canBackToPreview: false,
  });
  return createNamingScreen(metrics, state, {
    onBackToPreview: () => undefined,
    onRequestNameInput: () => undefined,
    onRollRandomName: () => undefined,
    onSubmitName: () => undefined,
  }).view;
}

function buildI1Scene(
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
  mode: 'city_bubble' | 'friend_popover' | 'holds',
): Container {
  const regionMap = buildShowcaseRegionMap(mode === 'holds');
  const yungangSlot = regionMap.slots.find((s) => s.city?.cityId === 'city-yungang');
  const beilingSnap = buildShowcaseVisitSnapshot(8, 32_400, 0);
  const nanwanSnap = buildShowcaseVisitSnapshot(3, 4_120, 2);

  const vm = makeEmptyVm({
    activeView: 'region',
    regionMap,
    selection:
      mode === 'city_bubble' && yungangSlot?.city
        ? { kind: 'city', slotId: yungangSlot.slotId, city: yungangSlot.city }
        : mode === 'friend_popover'
          ? { kind: 'friend', playerId: 'p-beiling' }
          : { kind: 'none' },
    holdLimitHintVisible: mode === 'holds',
    friendPreviews:
      mode === 'friend_popover'
        ? {
            'city-beiling': {
              cityId: 'city-beiling',
              syncSeq: 12,
              mode: 'full',
              status: 'ready',
              snapshot: beilingSnap,
              terrain,
              error: null,
            },
            'city-nanwan': {
              cityId: 'city-nanwan',
              syncSeq: 5,
              mode: 'history',
              status: 'ready',
              snapshot: nanwanSnap,
              terrain,
              error: null,
            },
          }
        : {},
  });

  return createRegionMapScreen({
    metrics,
    initialViewModel: vm,
    isOnline: () => true,
    callbacks: NOOP_REGION_CALLBACKS,
    now: () => GALLERY_FIXED_TIME,
    instant: true,
  }).view;
}

function buildI2Scene(metrics: UiLayoutMetrics): Container {
  const vm = makeEmptyVm({
    activeView: 'country',
    countryMap: buildShowcaseCountryMap(),
    selectedCountryRegionId: 'r-songyuan',
  });
  return createCountryMapScreen({
    metrics,
    initialViewModel: vm,
    callbacks: {
      onBack: () => undefined,
      onRetry: () => undefined,
      onSelectRegion: () => undefined,
    },
  }).view;
}

const SAMPLE_TRUNK_LINES: readonly NeighborTrunkLine[] = [
  {
    kind: 'rail',
    points: [
      { x: 128, y: 12 },
      { x: 128, y: 128 },
      { x: 24, y: 204 },
    ],
  },
  {
    kind: 'highway',
    points: [
      { x: 20, y: 190 },
      { x: 132, y: 244 },
    ],
  },
];

function buildVisitMeta(mode: 'full' | 'grey', openPopover: boolean): CityVisitResult {
  const isFull = mode === 'full';
  return {
    serverTime: GALLERY_FIXED_TIME,
    mode,
    cityId: isFull ? 'city-beiling' : 'city-yungang',
    playerId: isFull ? 'p-beiling' : 'p-yungang',
    cityName: isFull ? '北岭' : '云港市',
    cityNameStatus: 'approved',
    ownerNickname: isFull ? '北岭' : '云港',
    ownerAvatarId: isFull ? 2 : 4,
    level: isFull ? 8 : 5,
    regionId: 'r-linjiang',
    regionName: '临江地区',
    climate: 'temperate',
    syncSeq: 12,
    terrainFileId: 't-visit',
    terrainCacheKey: 'k-visit',
    terrainVersion: 1,
    friendStatus: isFull ? 'accepted' : openPopover ? 'none' : 'none',
    ...(mode === 'grey' ? { trunkLines: [...SAMPLE_TRUNK_LINES] } : {}),
  };
}

function buildVisitScene(
  metrics: UiLayoutMetrics,
  mode: 'full' | 'grey',
  options: { readonly openPopover: boolean; readonly openInspectBubble: boolean },
): Container {
  const flatTerrain = createZoneShowcaseTerrain(false);
  const snapshot = mode === 'full' ? buildShowcaseVisitSnapshot(8, 32_400, 0) : null;
  const visit: VisitViewState = {
    cityId: mode === 'full' ? 'city-beiling' : 'city-yungang',
    mode,
    returnTarget: 'region',
    loading: false,
    error: null,
    meta: buildVisitMeta(mode, options.openPopover),
    terrain: flatTerrain,
    visitSnapshot: snapshot,
    profilePopoverOpen: options.openPopover,
  };
  const screen = createVisitModeScreen({
    metrics,
    initialVisit: visit,
    friendActionInFlightIds: [],
    notice: null,
    isOnline: () => true,
    instant: true,
    callbacks: {
      onBack: () => undefined,
      onRetry: () => undefined,
      onToggleProfilePopover: () => undefined,
      onSendFriendRequest: () => undefined,
      onAcceptFriendRequest: () => undefined,
      onSwitchToFull: () => undefined,
    },
  });
  if (options.openInspectBubble) {
    screen.showInspectTarget({
      kind: 'building',
      title: '住宅建筑',
      category: 'residential',
      stars: 2,
      populationOrJobs: 52,
      isResidential: true,
      satisfactionMood: 3,
      worldX: 0,
      worldY: 0,
      screenX: Math.round(metrics.width * 0.44),
      screenY: Math.round(metrics.height * 0.42),
    });
  }
  return screen.view;
}

function buildG4bScene(metrics: UiLayoutMetrics): Container {
  const root = new Container();
  root.addChild(new Graphics().rect(0, 0, metrics.width, metrics.height).fill(0x88999e));
  const stack = createOverlayStack();
  const host = createCityOverlayHost(metrics, stack, { instant: true });
  root.addChild(host.primaryLayer);

  const states: readonly {
    readonly name: string;
    readonly level: number;
    readonly avatarId: number;
    readonly status: 'accepted' | 'none' | 'pending_sent' | 'cooldown';
    readonly cooldownDaysLeft?: number;
    readonly y: number;
  }[] = [
    { name: '北岭', level: 8, avatarId: 2, status: 'accepted', y: 120 },
    { name: '云港市', level: 5, avatarId: 4, status: 'none', y: 260 },
    { name: '桃溪', level: 3, avatarId: 7, status: 'pending_sent', y: 400 },
    { name: '石门', level: 4, avatarId: 9, status: 'cooldown', cooldownDaysLeft: 6, y: 540 },
  ];

  for (const item of states) {
    const cardW = 248;
    const built = createFriendProfileBubbleContent({
      avatarId: item.avatarId,
      cityName: item.name,
      level: item.level,
      friendStatus: item.status,
      cooldownDaysLeft: item.cooldownDaysLeft,
      width: cardW,
      labelPrefix: `g4b-${item.status}`,
    });
    const card = new Container();
    card.position.set(Math.round((metrics.width - cardW) / 2), item.y);
    card.addChild(
      new Graphics()
        .roundRect(0, 2, cardW, built.height, 14)
        .fill({ color: 0x061014, alpha: 0.25 })
        .roundRect(0, 0, cardW, built.height, 14)
        .fill(0xfbf2da)
        .stroke({ color: 0xe9c46a, width: 2.2 }),
      built.content,
    );
    root.addChild(card);
  }
  return root;
}

/** 构造邀请、好友、地区地图、全国地图与参观模式 9 张效果页场景。 */
export function buildSocialMapGalleryShowcase(
  screenId: SocialMapGalleryScreenId,
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
): Container {
  const builders: Record<SocialMapGalleryScreenId, () => Container> = {
    S3: () => buildS3Scene(metrics),
    I1: () => buildI1Scene(metrics, terrain, 'city_bubble'),
    'I1-friend': () => buildI1Scene(metrics, terrain, 'friend_popover'),
    I1b: () => buildI1Scene(metrics, terrain, 'holds'),
    I2: () => buildI2Scene(metrics),
    I3: () => buildVisitScene(metrics, 'full', { openPopover: false, openInspectBubble: true }),
    I3a: () => buildVisitScene(metrics, 'grey', { openPopover: false, openInspectBubble: false }),
    I3c: () => buildVisitScene(metrics, 'grey', { openPopover: true, openInspectBubble: false }),
    G4b: () => buildG4bScene(metrics),
  };
  const view = builders[screenId]();
  view.label = `gallery-screen-${screenId}`;
  return view;
}
