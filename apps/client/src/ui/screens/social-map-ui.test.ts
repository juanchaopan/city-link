import type {
  CityVisitResult,
  FriendRelationStatus,
  FriendSummary,
  RegionMapSlot,
  WorldCountryMapResult,
  WorldRegionMapResult,
} from '@city-link/protocol';
import { createGoldenTestTerrain, SIM_MAP_SIZE } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MailViewModel } from '../../game/mail-controller';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import { createSocialMapController } from '../../game/social-map-controller';
import type {
  SocialMapClient,
  SocialMapViewModel,
  VisitViewState,
} from '../../game/social-map-types';
import { buildNamingState, type CityScreenState, type StartFlowState } from '../../game/start-flow';
import { createStore } from '../../game/store';
import { createOverlayStack } from '../overlay';
import { createRootView } from '../root-view';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createCityOverlayHost } from './city-overlays';
import { createCityScreen } from './city-screen';
import { createCountryMapScreen } from './country-map-screen';
import { createMailScreenContent } from './mail-screen';
import { createNamingScreen } from './naming-screen';
import { createRegionMapScreen } from './region-map-screen';
import type { StartFlowUiActions, UiLayoutMetrics } from './types';
import { createVisitModeScreen } from './visit-mode-screen';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const NOW_MS = Date.UTC(2026, 10, 1, 4, 0, 0);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function makeTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 42,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeRegionSlots(friendStatus: FriendRelationStatus = 'none'): RegionMapSlot[] {
  const slots: RegionMapSlot[] = [];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      slots.push({
        slotId: `s_${String(x)}_${String(y)}`,
        x,
        y,
        seq: y * 4 + x + 1,
        coastal: false,
        gateway: x === 0 || y === 0,
        edge: [],
        riverEdges: x === y ? ['W', 'E'] : [],
        terrainScore: 80,
        canInvite: x === 0 && y === 1,
        isSelf: x === 1 && y === 1,
      });
    }
  }
  const set = (x: number, y: number, patch: Partial<RegionMapSlot>) => {
    const idx = y * 4 + x;
    const base = slots[idx];
    if (base) slots[idx] = { ...base, ...patch };
  };
  set(1, 1, {
    isSelf: true,
    city: {
      cityId: 'c-self',
      playerId: 'p-self',
      name: '青川市',
      nameStatus: 'approved',
      ownerNickname: '青川',
      avatarId: 1,
      level: 4,
      protectedUntil: 0,
      friendStatus: 'none',
    },
  });
  set(2, 0, {
    city: {
      cityId: 'c-yungang',
      playerId: 'p-yungang',
      name: '云港市',
      nameStatus: 'approved',
      ownerNickname: '云港',
      avatarId: 4,
      level: 5,
      protectedUntil: NOW_MS + 2 * DAY_MS,
      friendStatus,
      ...(friendStatus === 'cooldown' ? { friendCooldownDaysLeft: 6 } : {}),
    },
  });
  set(2, 1, {
    city: {
      cityId: 'c-beiling',
      playerId: 'p-beiling',
      name: '北岭',
      nameStatus: 'approved',
      ownerNickname: '北岭',
      avatarId: 2,
      level: 8,
      protectedUntil: 0,
      friendStatus: 'accepted',
    },
  });
  return slots;
}

const SAMPLE_FRIEND: FriendSummary = {
  playerId: 'p-beiling',
  nickname: '北岭',
  avatarId: 2,
  currentCity: {
    cityId: 'c-beiling',
    name: '北岭',
    nameStatus: 'approved',
    level: 8,
    population: 32_000,
    regionId: 'r-1',
    regionName: '临江地区',
    climate: 'temperate',
    syncSeq: 9,
    hasVisitSnapshot: true,
    terrainFileId: 't-1',
    terrainCacheKey: 'k-1',
    terrainVersion: 1,
  },
  historyCities: [
    {
      cityId: 'c-nanwan',
      name: '南湾',
      nameStatus: 'approved',
      level: 3,
      population: 4_100,
      endedAt: Date.UTC(2026, 8, 12, 4, 0, 0),
      endReason: 'player_ended',
      regionName: '临江地区',
      climate: 'temperate',
      syncSeq: 4,
      hasVisitSnapshot: true,
      terrainFileId: 't-2',
      terrainCacheKey: 'k-2',
      terrainVersion: 1,
    },
  ],
};

function makeRegionMap(overrides: Partial<WorldRegionMapResult> = {}): WorldRegionMapResult {
  return {
    serverTime: NOW_MS,
    region: {
      id: 'r-1',
      name: '临江地区',
      climate: 'temperate',
      countryId: 'co-1',
      countryName: '华夏国',
    },
    slots: makeRegionSlots(),
    crossRegionInviteSlots: [
      {
        direction: 'west',
        slotId: 'cross_west_1',
        regionId: 'r-west',
        regionName: '西川地区',
        anchorSlotId: 's_1_1',
        canInvite: true,
      },
    ],
    links: [
      { kind: 'highway', fromSlotId: 's_1_1', toSlotId: 's_2_1' },
      { kind: 'rail', fromSlotId: 's_1_1', toSlotId: 's_2_0' },
      { kind: 'river', fromSlotId: 's_0_0', toSlotId: 's_1_1' },
    ],
    activeHoldCount: 0,
    maxHoldCount: 3,
    friends: [SAMPLE_FRIEND],
    ...overrides,
  };
}

function makeSocialVm(overrides: Partial<SocialMapViewModel> = {}): SocialMapViewModel {
  return {
    activeView: 'region',
    regionMap: makeRegionMap(),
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
    friends: [SAMPLE_FRIEND],
    friendPreviews: {},
    friendActionInFlightIds: [],
    visit: null,
    notice: null,
    ...overrides,
  };
}

function makeCityState(overrides: Partial<CityScreenState> = {}): CityScreenState {
  return {
    screen: 'city',
    city: {
      cityId: 'c-self',
      slotId: 's_1_1',
      slotX: 1,
      slotY: 1,
      regionId: 'r-1',
      regionName: '临江地区',
      countryId: 'co-1',
      countryName: '华夏国',
      name: '青川市',
      nameStatus: 'approved',
      level: 4,
      xp: 120,
      money: 3_500_000,
      climate: 'temperate',
      clockOrigin: NOW_MS - 3_600_000,
      protectedUntil: 0,
      createdAt: NOW_MS - DAY_MS,
      syncSeq: 1,
      creditsApplied: 0,
      pendingCredits: [],
      terrainFileId: 't-self',
      terrainCacheKey: 'k-self',
      terrainVersion: 1,
    },
    sessionId: 'sess-1',
    terrainStatus: 'ready',
    terrain: makeTerrain(),
    terrainError: null,
    money: 3_500_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 1_200,
    satisfactionTier: 'good',
    xpForNextLevel: 500,
    netIncomeNegative: false,
    pendingMailCount: 1,
    hasNewBuildCards: false,
    neighbors: [],
    neighborsStatus: 'ready',
    clockNowMs: NOW_MS,
    ...overrides,
  };
}

function makeNoopFlowActions(overrides: Partial<StartFlowUiActions> = {}): StartFlowUiActions {
  return {
    onRetry: () => undefined,
    onReopenPrivacy: () => undefined,
    onAgreePrivacy: () => undefined,
    onDeclinePrivacy: () => undefined,
    onOpenDocument: () => undefined,
    onCloseDocument: () => undefined,
    onSelectOffer: () => undefined,
    onConfirmSlot: () => undefined,
    onRetryTerrain: () => undefined,
    onReturnToEndedCity: () => undefined,
    onRequestNameInput: () => undefined,
    onRollRandomName: () => undefined,
    onBackToPreview: () => undefined,
    onSubmitName: () => undefined,
    onTakeoverHere: () => undefined,
    onStartNewCity: () => undefined,
    onDismissUpdate: () => undefined,
    onRestartUpdate: () => undefined,
    ...overrides,
  };
}

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('A2 受邀取名页与全局轻提示条（S3）', () => {
  it('受邀态显示绿底金边胶囊“你在 <头像> <邀请人> 旁边”并隐藏顶部返回按钮', () => {
    const state = buildNamingState({
      slotId: 's_0_1',
      regionName: '临江地区',
      countryName: '华夏国',
      inputText: '小兔镇',
      invitedBy: { displayName: '青川市', avatarId: 2, inviteCode: 'INV999' },
      canBackToPreview: false,
    });
    const screen = createNamingScreen(METRICS, state, makeNoopFlowActions());
    const pill = findByLabel(screen.view, 'naming-invited-by-pill');
    expect(pill).not.toBeNull();
    expect(findByLabel(screen.view, 'system-avatar-2')).not.toBeNull();
    expect(findByLabel(screen.view, 'top-bar-back-btn')).toBeNull();
    const texts = collectTexts(screen.view);
    expect(texts).toContain('你在');
    expect(texts).toContain('青川市 旁边');
    screen.destroy();
  });

  it('普通开局 A2 保留顶部返回按钮且不展示受邀胶囊', () => {
    const state = buildNamingState({
      slotId: 's_0_1',
      regionName: '临江地区',
      countryName: '华夏国',
      inputText: '青川市',
    });
    const screen = createNamingScreen(METRICS, state, makeNoopFlowActions());
    expect(findByLabel(screen.view, 'naming-invited-by-pill')).toBeNull();
    expect(findByLabel(screen.view, 'top-bar-back-btn')).not.toBeNull();
    screen.destroy();
  });

  it('RootView 展示一次性 inviteNotice / replacedTakenNotice 并支持点击消隐', () => {
    const onDismissInviteNotice = vi.fn();
    const onDismissReplacedTakenNotice = vi.fn();
    const store = createStore<StartFlowState>(
      makeCityState({
        inviteNotice: { kind: 'friend_requested', message: '已向青川市发送好友申请' },
      }),
    );
    const root = createRootView(
      METRICS,
      store,
      makeNoopFlowActions({ onDismissInviteNotice, onDismissReplacedTakenNotice, frozenSim: true }),
    );
    const banner = findByLabel(root.view, 'root-invite-notice-banner') as ButtonContainer | null;
    expect(banner).not.toBeNull();
    expect(collectTexts(root.view)).toContain('已向青川市发送好友申请');
    pressButton(banner);
    expect(onDismissInviteNotice).toHaveBeenCalledTimes(1);

    store.set(makeCityState({ inviteNotice: null, replacedTakenNotice: '原来的位置被占了' }));
    const replaced = findByLabel(
      root.view,
      'root-replaced-taken-notice-banner',
    ) as ButtonContainer | null;
    expect(replaced).not.toBeNull();
    expect(collectTexts(root.view)).toContain('原来的位置被占了');
    pressButton(replaced);
    expect(onDismissReplacedTakenNotice).toHaveBeenCalledTimes(1);
    root.destroy();
  });
});

describe('I1 / I1b 地区地图界面与交互', () => {
  const baseCallbacks = {
    onBack: vi.fn(),
    onRetry: vi.fn(),
    onSelectCity: vi.fn(),
    onSelectHold: vi.fn(),
    onSelectFriend: vi.fn(),
    onClearSelection: vi.fn(),
    onInviteSlot: vi.fn(),
    onSendFriendRequest: vi.fn(),
    onAcceptFriendRequest: vi.fn(),
    onOpenVisit: vi.fn(),
    onOpenCountryMap: vi.fn(),
  };

  it('渲染 4×4 城市、好友头像角标、保护期嫩芽、跨区口岸“＋”与全国按钮', () => {
    const onSelectCity = vi.fn();
    const onInviteSlot = vi.fn();
    const onOpenCountryMap = vi.fn();
    const screen = createRegionMapScreen({
      metrics: METRICS,
      initialViewModel: makeSocialVm(),
      isOnline: () => true,
      callbacks: { ...baseCallbacks, onSelectCity, onInviteSlot, onOpenCountryMap },
      now: () => NOW_MS,
      instant: true,
    });

    const texts = collectTexts(screen.view);
    expect(texts).toContain('临江地区 ·');
    expect(texts).toContain('温和');
    expect(texts).toContain('青川市');
    expect(texts).toContain('云港市');
    expect(texts).toContain('北岭');
    expect(findByLabel(screen.view, 'region-slot-self-s_1_1')).not.toBeNull();
    expect(findByLabel(screen.view, 'region-city-friend-avatar-s_2_1')).not.toBeNull();
    expect(findByLabel(screen.view, 'region-city-sprout-s_2_0')).not.toBeNull();
    expect(findByLabel(screen.view, 'region-cross-invite-cross_west_1')).not.toBeNull();

    pressButton(findByLabel(screen.view, 'region-slot-city-s_2_0') as ButtonContainer | null);
    expect(onSelectCity).toHaveBeenCalledWith('s_2_0');

    pressButton(
      findByLabel(screen.view, 'region-cross-invite-cross_west_1') as ButtonContainer | null,
    );
    expect(onInviteSlot).toHaveBeenCalledWith('cross_west_1');

    pressButton(findByLabel(screen.view, 'region-open-country-btn') as ButtonContainer | null);
    expect(onOpenCountryMap).toHaveBeenCalledTimes(1);
    screen.destroy();
  });

  it('I1 城市气泡覆盖 4 种好友态与看看按钮动作', () => {
    const statuses: readonly {
      readonly status: FriendRelationStatus;
      readonly expectedLabel: string;
      readonly enabled: boolean;
    }[] = [
      { status: 'none', expectedLabel: '加好友', enabled: true },
      { status: 'pending_sent', expectedLabel: '已申请', enabled: false },
      { status: 'pending_received', expectedLabel: '同意好友', enabled: true },
      { status: 'cooldown', expectedLabel: '加好友 ⏱ 6 天', enabled: false },
      { status: 'accepted', expectedLabel: '  实地参观', enabled: true },
    ];

    for (const tc of statuses) {
      const regionMap = makeRegionMap({ slots: makeRegionSlots(tc.status) });
      const city = regionMap.slots.find((s) => s.slotId === 's_2_0')?.city;
      if (!city) throw new Error('missing s_2_0 city');
      const onOpenVisit = vi.fn();
      const onSendFriendRequest = vi.fn();
      const onAcceptFriendRequest = vi.fn();
      const screen = createRegionMapScreen({
        metrics: METRICS,
        initialViewModel: makeSocialVm({
          regionMap,
          selection: { kind: 'city', slotId: 's_2_0', city },
        }),
        isOnline: () => true,
        callbacks: {
          ...baseCallbacks,
          onOpenVisit,
          onSendFriendRequest,
          onAcceptFriendRequest,
        },
        now: () => NOW_MS,
        instant: true,
      });

      const bubble = findByLabel(screen.view, 'region-city-bubble');
      expect(bubble).not.toBeNull();
      if (bubble) expect(collectTexts(bubble)).toContain(tc.expectedLabel);
      const friendBtn = findByLabel(
        screen.view,
        'region-city-bubble-friend-btn',
      ) as ButtonContainer | null;
      expect(friendBtn?.enabled).toBe(tc.enabled);
      pressButton(friendBtn);
      if (tc.status === 'none') expect(onSendFriendRequest).toHaveBeenCalledWith('p-yungang');
      if (tc.status === 'pending_received') {
        expect(onAcceptFriendRequest).toHaveBeenCalledWith('p-yungang');
      }
      if (tc.status === 'accepted') expect(onOpenVisit).toHaveBeenCalledWith('c-yungang', 'full');

      pressButton(findByLabel(screen.view, 'region-city-bubble-look') as ButtonContainer | null);
      expect(onOpenVisit).toHaveBeenCalledWith('c-yungang', 'grey');
      screen.destroy();
    }
  });

  it('I1b 展示灰色人形占位、剩余时间小签、点击本人占位弹再次分享气泡及 3/3 提示', () => {
    const slots = makeRegionSlots();
    const s00 = slots[0];
    const s01 = slots[4];
    const s22 = slots[10];
    if (!s00 || !s01 || !s22) throw new Error('missing region slots');
    const selfHold = { isSelf: true, expiresAt: NOW_MS + 3 * DAY_MS, code: 'INV001' };
    slots[0] = { ...s00, canInvite: false, inviteHold: selfHold };
    slots[4] = {
      ...s01,
      canInvite: false,
      inviteHold: { isSelf: true, expiresAt: NOW_MS + 5 * HOUR_MS, code: 'INV002' },
    };
    slots[10] = { ...s22, canInvite: true };

    const regionMap = makeRegionMap({ slots, activeHoldCount: 3, maxHoldCount: 3 });
    const onInviteSlot = vi.fn();
    const screen = createRegionMapScreen({
      metrics: METRICS,
      initialViewModel: makeSocialVm({
        regionMap,
        holdLimitHintVisible: true,
        selection: {
          kind: 'hold',
          slotId: 's_0_0',
          isCrossRegion: false,
          hold: selfHold,
        },
      }),
      isOnline: () => true,
      callbacks: { ...baseCallbacks, onInviteSlot },
      now: () => NOW_MS,
      instant: true,
    });

    const texts = collectTexts(screen.view);
    expect(texts).toContain('剩 3 天');
    expect(texts).toContain('剩 5 小时');
    expect(texts).toContain('3/3');
    expect(texts).toContain('再次分享卡片');
    expect(findByLabel(screen.view, 'region-slot-invite-s_0_0')).toBeNull();
    const limitTag = findByLabel(screen.view, 'region-hold-limit-tag');
    expect(limitTag).not.toBeNull();

    // 验证地区地图底层（地皮/天际线）与顶层（名牌/占位/3/3 胶囊）分离且 3/3 位于 + 按钮左上方最顶层
    const world = findByLabel(screen.view, 'region-map-world');
    const terrainLayer = findByLabel(screen.view, 'region-map-terrain-layer');
    const badgeLayer = findByLabel(screen.view, 'region-map-badge-layer');
    const plusBtn = findByLabel(screen.view, 'region-slot-invite-s_2_2');
    expect(world).not.toBeNull();
    expect(terrainLayer).not.toBeNull();
    expect(badgeLayer).not.toBeNull();
    expect(plusBtn).not.toBeNull();
    if (world && terrainLayer && badgeLayer && limitTag && plusBtn) {
      expect(world.children.indexOf(terrainLayer)).toBeLessThan(world.children.indexOf(badgeLayer));
      expect(badgeLayer.children[badgeLayer.children.length - 1]).toBe(limitTag);
      expect(limitTag.x).toBeLessThan(plusBtn.x);
      expect(limitTag.y).toBeLessThan(plusBtn.y);
    }

    pressButton(findByLabel(screen.view, 'region-hold-reshare-btn') as ButtonContainer | null);
    expect(onInviteSlot).toHaveBeenCalledWith('s_0_0');
    screen.destroy();
  });

  it('无好友展示 S1 “+ 邀请好友”（断网置灰带断线标）；点好友头像弹当前/历史缩略图浮层且与城市气泡互斥', () => {
    const onInviteSlot = vi.fn();
    const emptyScreen = createRegionMapScreen({
      metrics: METRICS,
      initialViewModel: makeSocialVm({ friends: [], regionMap: makeRegionMap({ friends: [] }) }),
      isOnline: () => false,
      callbacks: { ...baseCallbacks, onInviteSlot },
      now: () => NOW_MS,
      instant: true,
    });
    const emptyBtn = findByLabel(
      emptyScreen.view,
      'region-empty-invite-btn',
    ) as ButtonContainer | null;
    expect(emptyBtn).not.toBeNull();
    expect(emptyBtn?.enabled).toBe(false);
    expect(findByLabel(emptyScreen.view, 'region-empty-invite-offline-badge')).not.toBeNull();
    expect(findByLabel(emptyScreen.view, 'region-country-offline-badge')).not.toBeNull();
    emptyScreen.destroy();

    const onOpenVisit = vi.fn();
    const friendScreen = createRegionMapScreen({
      metrics: METRICS,
      initialViewModel: makeSocialVm({
        selection: { kind: 'friend', playerId: 'p-beiling' },
      }),
      isOnline: () => true,
      callbacks: { ...baseCallbacks, onOpenVisit },
      now: () => NOW_MS,
      instant: true,
    });
    expect(findByLabel(friendScreen.view, 'region-city-bubble')).toBeNull();
    const pop = findByLabel(friendScreen.view, 'region-friend-preview-popover');
    expect(pop).not.toBeNull();
    const popTexts = pop ? collectTexts(pop) : [];
    expect(popTexts).toContain('北岭 · Lv8');
    expect(popTexts).toContain('现在');
    expect(popTexts).toContain('南湾 · Lv3');
    expect(popTexts).toContain('已结束');

    pressButton(
      findByLabel(friendScreen.view, 'friend-city-card-c-beiling') as ButtonContainer | null,
    );
    expect(onOpenVisit).toHaveBeenCalledWith('c-beiling', 'full');
    pressButton(
      findByLabel(friendScreen.view, 'friend-city-card-c-nanwan') as ButtonContainer | null,
    );
    expect(onOpenVisit).toHaveBeenCalledWith('c-nanwan', 'history');
    friendScreen.destroy();
  });
});

describe('I2 全国地图整屏', () => {
  const sampleCountry: WorldCountryMapResult = {
    serverTime: NOW_MS,
    country: { id: 'co-1', seq: 1, name: '华夏国' },
    regions: [
      {
        id: 'r-1',
        seq: 1,
        name: '临江地区',
        climate: 'temperate',
        gridX: 0,
        gridY: 0,
        cityCount: 11,
        isSelfRegion: true,
        coastalEdges: [],
      },
      {
        id: 'r-2',
        seq: 2,
        name: '松原地区',
        climate: 'cold',
        gridX: 1,
        gridY: 0,
        cityCount: 16,
        isSelfRegion: false,
        coastalEdges: ['E'],
      },
    ],
    gateways: [
      {
        fromRegionId: 'r-1',
        toRegionId: 'r-2',
        edge: 'E',
        fromGridX: 0,
        fromGridY: 0,
        toGridX: 1,
        toGridY: 0,
      },
    ],
    riverPaths: [{ fromX: 0, fromY: 0, toX: 1, toY: 0 }],
    hasCoast: true,
  };

  it('展示本地区金边、真实海岸与“外国市场 →”、以及点他区小签', () => {
    const onSelectRegion = vi.fn();
    const screen = createCountryMapScreen({
      metrics: METRICS,
      initialViewModel: makeSocialVm({
        activeView: 'country',
        countryMap: sampleCountry,
        selectedCountryRegionId: 'r-2',
      }),
      callbacks: { onBack: vi.fn(), onRetry: vi.fn(), onSelectRegion },
    });

    expect(findByLabel(screen.view, 'country-region-self-r-1')).not.toBeNull();
    expect(findByLabel(screen.view, 'country-foreign-market-label')).not.toBeNull();
    const callout = findByLabel(screen.view, 'country-region-callout');
    expect(callout).not.toBeNull();
    const calloutTexts = callout ? collectTexts(callout) : [];
    expect(calloutTexts).toContain('松原地区');
    expect(calloutTexts).toContain('寒冷 · 16 座城');

    // 验证全国地图图层顺序：海域 → 地区底色 → 河网 → 边界/金边 → 口岸菱形 → 地区名与气候图标 → 点击小签
    const world = findByLabel(screen.view, 'country-map-world');
    expect(world).not.toBeNull();
    if (world) {
      const layerIndex = (label: string) =>
        world.children.findIndex((child) => child.label === label);
      const seaIdx = layerIndex('country-map-sea');
      const fillsIdx = layerIndex('country-map-region-fills');
      const riversIdx = layerIndex('country-map-rivers');
      const bordersIdx = layerIndex('country-map-borders');
      const gatewaysIdx = layerIndex('country-map-gateways');
      const labelsIdx = layerIndex('country-map-region-labels');
      const calloutIdx = layerIndex('country-region-callout');
      expect(seaIdx).toBeGreaterThanOrEqual(0);
      expect(seaIdx).toBeLessThan(fillsIdx);
      expect(fillsIdx).toBeLessThan(riversIdx);
      expect(riversIdx).toBeLessThan(bordersIdx);
      expect(bordersIdx).toBeLessThan(gatewaysIdx);
      expect(gatewaysIdx).toBeLessThan(labelsIdx);
      expect(labelsIdx).toBeLessThan(calloutIdx);
    }

    pressButton(findByLabel(screen.view, 'country-region-r-2') as ButtonContainer | null);
    expect(onSelectRegion).toHaveBeenCalledWith(null);
    screen.destroy();
  });

  it('全国仅 1 个已开放地区时呈现 S1 雾态且无海岸时不画“外国市场 →”', () => {
    const firstRegion = sampleCountry.regions[0];
    if (!firstRegion) throw new Error('missing sample region');
    const singleRegion: WorldCountryMapResult = {
      ...sampleCountry,
      regions: [firstRegion],
      gateways: [],
      hasCoast: false,
    };
    const screen = createCountryMapScreen({
      metrics: METRICS,
      initialViewModel: makeSocialVm({ activeView: 'country', countryMap: singleRegion }),
      callbacks: { onBack: vi.fn(), onRetry: vi.fn(), onSelectRegion: vi.fn() },
    });
    expect(findByLabel(screen.view, 'country-map-single-fog')).not.toBeNull();
    expect(findByLabel(screen.view, 'country-foreign-market-label')).toBeNull();
    screen.destroy();
  });
});

describe('I3 / I3a / I3b / I3c 参观模式整屏', () => {
  const baseVisitMeta: CityVisitResult = {
    serverTime: NOW_MS,
    mode: 'full',
    cityId: 'c-beiling',
    playerId: 'p-beiling',
    cityName: '北岭',
    cityNameStatus: 'approved',
    ownerNickname: '北岭',
    ownerAvatarId: 2,
    level: 8,
    regionId: 'r-1',
    regionName: '临江地区',
    climate: 'temperate',
    syncSeq: 5,
    terrainFileId: 't-1',
    terrainCacheKey: 'k-1',
    terrainVersion: 1,
    friendStatus: 'accepted',
  };

  const baseCallbacks = {
    onBack: vi.fn(),
    onRetry: vi.fn(),
    onToggleProfilePopover: vi.fn(),
    onSendFriendRequest: vi.fn(),
    onAcceptFriendRequest: vi.fn(),
    onSwitchToFull: vi.fn(),
  };

  it('I3 彩色模式展示顶部“正在参观 <城名>”与只读无税无钱气泡', () => {
    const visit: VisitViewState = {
      cityId: 'c-beiling',
      mode: 'full',
      returnTarget: 'region',
      loading: false,
      error: null,
      meta: baseVisitMeta,
      terrain: null,
      visitSnapshot: null,
      profilePopoverOpen: false,
    };
    const screen = createVisitModeScreen({
      metrics: METRICS,
      initialVisit: visit,
      friendActionInFlightIds: [],
      notice: null,
      isOnline: () => true,
      callbacks: baseCallbacks,
      instant: true,
    });
    expect(collectTexts(screen.view)).toContain('正在参观 北岭');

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
      screenX: 180,
      screenY: 320,
    });
    const bubble = findByLabel(screen.view, 'visit-readonly-inspect-bubble');
    expect(bubble).not.toBeNull();
    const bubbleTexts = bubble ? collectTexts(bubble).join(' ') : '';
    expect(bubbleTexts).toContain('住宅');
    expect(bubbleTexts).toContain('52');
    expect(bubbleTexts).not.toMatch(/税|资金|¥|拆除|库存/);
    screen.destroy();
  });

  it('I3a 灰色模式展示“看看 <城名>”、点地图不弹气泡；I3c 点头像弹气泡可切到彩色 I3', () => {
    const onSwitchToFull = vi.fn();
    const visit: VisitViewState = {
      cityId: 'c-beiling',
      mode: 'grey',
      returnTarget: 'region',
      loading: false,
      error: null,
      meta: { ...baseVisitMeta, mode: 'grey', friendStatus: 'accepted' },
      terrain: null,
      visitSnapshot: null,
      profilePopoverOpen: true,
    };
    const screen = createVisitModeScreen({
      metrics: METRICS,
      initialVisit: visit,
      friendActionInFlightIds: [],
      notice: null,
      isOnline: () => true,
      callbacks: { ...baseCallbacks, onSwitchToFull },
      instant: true,
    });
    expect(collectTexts(screen.view)).toContain('看看 北岭');
    screen.showInspectTarget({
      kind: 'building',
      title: '住宅建筑',
      category: 'residential',
      worldX: 0,
      worldY: 0,
      screenX: 180,
      screenY: 320,
    });
    expect(findByLabel(screen.view, 'visit-readonly-inspect-bubble')).toBeNull();

    const pop = findByLabel(screen.view, 'visit-profile-popover');
    expect(pop).not.toBeNull();
    if (pop) expect(collectTexts(pop)).toContain('临江地区');
    pressButton(findByLabel(screen.view, 'visit-profile-btn') as ButtonContainer | null);
    expect(onSwitchToFull).toHaveBeenCalledTimes(1);
    screen.destroy();
  });

  it('I3b 好友历史城市展示城名等级与结束日期且严禁提供删除按钮', () => {
    const visit: VisitViewState = {
      cityId: 'c-nanwan',
      mode: 'history',
      returnTarget: 'region',
      loading: false,
      error: null,
      meta: {
        ...baseVisitMeta,
        mode: 'history',
        cityId: 'c-nanwan',
        cityName: '南湾',
        level: 3,
        endedAt: Date.UTC(2026, 8, 12, 4, 0, 0),
        endReason: 'player_ended',
      },
      terrain: null,
      visitSnapshot: null,
      profilePopoverOpen: false,
    };
    const screen = createVisitModeScreen({
      metrics: METRICS,
      initialVisit: visit,
      friendActionInFlightIds: [],
      notice: null,
      isOnline: () => true,
      callbacks: baseCallbacks,
      instant: true,
    });
    const texts = collectTexts(screen.view);
    expect(texts).toContain('南湾 · Lv3');
    expect(texts).toContain('2026-09-12');
    expect(texts.join(' ')).not.toContain('删除');
    expect(findByLabel(screen.view, 'visit-profile-avatar-btn')).toBeNull();
    screen.destroy();
  });
});

describe('G4b 邻居气泡、H1 好友申请与主城地区按钮全链路接线', () => {
  it('G4b 邻居气泡覆盖 4 种好友态及断网置灰带断线图标', () => {
    const cases: readonly {
      readonly status: FriendRelationStatus;
      readonly expected: string;
      readonly enabled: boolean;
    }[] = [
      { status: 'none', expected: '加好友', enabled: true },
      { status: 'pending_sent', expected: '已申请', enabled: false },
      { status: 'cooldown', expected: '加好友 ⏱ 6 天', enabled: false },
      { status: 'accepted', expected: '  实地参观', enabled: true },
    ];
    for (const tc of cases) {
      const neighbor: NeighborMapEntry = {
        edge: 'N',
        slotId: 's_1_0',
        slotX: 1,
        slotY: 0,
        status: 'occupied',
        city: {
          cityId: 'c-beiling',
          name: '北岭',
          level: 8,
          avatarId: 2,
          protectedUntil: 0,
          trunkLines: [],
          playerId: 'p-beiling',
          friendStatus: tc.status,
          ...(tc.status === 'cooldown' ? { friendCooldownDaysLeft: 6 } : {}),
        },
        terrain: null,
        terrainStatus: 'ready',
      };
      const stack = createOverlayStack();
      const onSendFriendRequest = vi.fn();
      const onVisitNeighborCity = vi.fn();
      const host = createCityOverlayHost(METRICS, stack, {
        onSendFriendRequest,
        onVisitNeighborCity,
        instant: true,
      });
      stack.openPrimary({
        kind: 'bubble',
        id: 'neighbor',
        meta: { anchor: { x: 180, y: 300 }, neighbor },
      });
      const st = makeCityState({ neighbors: [neighbor] });
      host.syncFromStack(
        st,
        { year: 1, month: 1, day: 1, hour: 12, minute: 0, isNight: false },
        120,
      );
      expect(collectTexts(host.primaryLayer)).toContain(tc.expected);
      const btn = findByLabel(host.primaryLayer, 'neighbor-bubble-btn') as ButtonContainer | null;
      expect(btn?.enabled).toBe(tc.enabled);
      pressButton(btn);
      if (tc.status === 'none') expect(onSendFriendRequest).toHaveBeenCalledWith('p-beiling');
      if (tc.status === 'accepted') expect(onVisitNeighborCity).toHaveBeenCalledWith('c-beiling');

      // 断网置灰带断线图标
      if (tc.status === 'none' || tc.status === 'accepted') {
        host.syncFromStack(
          makeCityState({ neighbors: [neighbor], offline: true, connectionStatus: 'offline' }),
          { year: 1, month: 1, day: 1, hour: 12, minute: 0, isNight: false },
          120,
        );
        const offBtn = findByLabel(
          host.primaryLayer,
          'neighbor-bubble-btn',
        ) as ButtonContainer | null;
        expect(offBtn?.enabled).toBe(false);
        expect(findByLabel(host.primaryLayer, 'neighbor-bubble-offline-badge')).not.toBeNull();
      }
      host.destroy();
    }
  });

  it('H1 站内信好友申请卡片支持同意/拒绝与断网置灰', () => {
    const onRespondFriendRequest = vi.fn();
    const vm: MailViewModel = {
      pendingItems: [
        {
          id: 'friend_req_p2_p1',
          source: 'server',
          kind: 'friend_request',
          payload: {
            requesterPlayerId: 'p-2',
            avatarId: 5,
            nickname: '鹿鸣',
            cityName: '鹿鸣镇',
            title: '鹿鸣 请求加你为好友',
          },
          createdAt: NOW_MS - 3_600_000,
          readAt: null,
          resolvedAt: null,
          expiresAt: null,
          isResolved: false,
          isClaimed: false,
          isClaiming: false,
        },
      ],
      noticeItems: [],
      pendingCount: 1,
      unreadNoticeCount: 0,
      isLoading: false,
      claimingMailIds: [],
      isOffline: false,
      mailVersion: 1,
      errorMessage: null,
    };
    const mail = createMailScreenContent(
      METRICS,
      vm,
      {
        onClaimReward: vi.fn(),
        onPressDoubleReward: vi.fn(),
        onPressBorderStub: vi.fn(),
        onRespondFriendRequest,
        onPressNotice: vi.fn(),
        onRetry: vi.fn(),
      },
      NOW_MS,
    );
    expect(findByLabel(mail.view, 'mail-friend-avatar-friend_req_p2_p1')).not.toBeNull();
    expect(collectTexts(mail.view)).toContain('鹿鸣 请求加你为好友');
    pressButton(
      findByLabel(mail.view, 'mail-friend-accept-friend_req_p2_p1') as ButtonContainer | null,
    );
    expect(onRespondFriendRequest).toHaveBeenCalledWith(vm.pendingItems[0], true);
    pressButton(
      findByLabel(mail.view, 'mail-friend-reject-friend_req_p2_p1') as ButtonContainer | null,
    );
    expect(onRespondFriendRequest).toHaveBeenCalledWith(vm.pendingItems[0], false);

    mail.update({ ...vm, isOffline: true }, NOW_MS);
    const acceptOff = findByLabel(
      mail.view,
      'mail-friend-accept-friend_req_p2_p1',
    ) as ButtonContainer | null;
    expect(acceptOff?.enabled).toBe(false);
    expect(findByLabel(mail.view, 'mail-friend-offline-friend_req_p2_p1')).not.toBeNull();
    mail.destroy();
  });

  it('B1 主城点底栏“地区”按钮通过 SocialMapController 挂载 I1 地区地图整屏', async () => {
    const mockClient: SocialMapClient = {
      getRegionMap: vi.fn().mockResolvedValue(makeRegionMap()),
      getCountryMap: vi.fn(),
      createInvite: vi.fn(),
      requestFriend: vi.fn(),
      respondFriend: vi.fn(),
      listFriends: vi.fn(),
      visitCity: vi.fn(),
      downloadTerrain: vi.fn(),
      evictTerrainCache: vi.fn(),
    };
    const socialCtrl = createSocialMapController({
      client: mockClient,
      getIsOnline: () => true,
      now: () => NOW_MS,
    });
    const city = createCityScreen(METRICS, makeCityState(), {
      ...makeNoopFlowActions(),
      socialMapController: socialCtrl,
      frozenSim: true,
      now: () => NOW_MS,
    });

    pressButton(findByLabel(city.view, 'city-dock-region') as ButtonContainer | null);
    await Promise.resolve();
    await Promise.resolve();

    expect(mockClient.getRegionMap).toHaveBeenCalledTimes(1);
    expect(findByLabel(city.view, 'region-map-screen')).not.toBeNull();
    city.destroy();
    socialCtrl.dispose();
  });
});
