import type { MailItem } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  createGoldenTestTerrain,
  listUnlocksAtLevel,
  SIM_MAP_SIZE,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBuildController } from '../../game/build-controller';
import { createCitySimSession } from '../../game/city-sim-bridge';
import { createLevelController } from '../../game/level-controller';
import { appendUniqueLocalMail, createBuildCompleteLocalMail } from '../../game/local-mail-helper';
import { createMailController } from '../../game/mail-controller';
import type { CityScreenState } from '../../game/start-flow';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { createBuildTray } from './build-tray';
import { computeBadgeProgress, computeLevelBadgeGlowIntensity } from './city-hud';
import { createCityScreen } from './city-screen';
import { createLevelMiniCard } from './level-card';
import { createLevelUpRitual } from './level-up-ritual';
import { createMailScreenContent } from './mail-screen';
import type { UiLayoutMetrics } from './types';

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

const BASE_TIME = 1_730_000_000_000;

function makeTerrain(coastal = false): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 303,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal, gateway: false, confluence: false, inland: !coastal },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

function makeCityState(
  terrain: TerrainData,
  overrides: Partial<CityScreenState> = {},
): CityScreenState {
  const level = overrides.city?.level ?? 4;
  return {
    screen: 'city',
    city: {
      cityId: 'city-lm-1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '临江地区',
      countryId: 'c_1',
      countryName: '青川联邦',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level,
      xp: 0,
      money: 2_000_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 0,
      createdAt: BASE_TIME,
      clockOrigin: BASE_TIME,
      syncSeq: 0,
      terrainFileId: 't-1',
      terrainCacheKey: 'k-1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 1,
      ...overrides.city,
    },
    sessionId: 'sess-lm',
    terrainStatus: 'ready',
    terrain,
    terrainError: null,
    money: 2_000_000,
    displayMoney: 2_000_000,
    logicalMoney: 2_000_000,
    usedDefaultName: false,
    offline: false,
    connectionStatus: 'online',
    serverTimeOffsetMs: 0,
    protectionDaysLeft: 0,
    population: 600,
    satisfactionTier: 'good',
    xpForNextLevel: BALANCE_CONFIG_V1.experience.levelThresholds[level] ?? 0,
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: true,
    neighbors: [],
    neighborsStatus: 'idle',
    clockNowMs: BASE_TIME,
    ...overrides,
  };
}

function requireNode(root: Container, label: string): Container {
  const node = findByLabel(root, label);
  if (!node) throw new Error(`missing node: ${label}`);
  return node;
}

describe('顶栏徽章与信封、C5 等级小卡、B3/B3b 升级仪式、H1/H2 站内信与托盘解锁/新标签', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('顶栏徽章可升级时脉冲发光（峰值 50%）且断网置灰拦截升级；信封红点仅计 H1 待处理数', async () => {
    expect(computeLevelBadgeGlowIntensity(0.5)).toBeCloseTo(1, 5);
    expect(computeLevelBadgeGlowIntensity(0)).toBeCloseTo(0, 5);

    const terrain = makeTerrain();
    const lv4Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[4];
    const session = createCitySimSession({ terrain, level: 4, money: 2_000_000 });
    session.getState().xpTotal = lv4Threshold + 100;
    session.getState().xp = lv4Threshold + 100;

    let isOnline = false;
    const levelUpSpy = vi.fn().mockResolvedValue({
      serverTime: BASE_TIME + 1_000,
      level: 5,
      xp: lv4Threshold + 100,
      xpTotal: lv4Threshold + 100,
      rewardGranted: true,
      rewardMoney: 1_000_000,
      rewardMailId: 'level_reward_p1_5',
      mailVersion: 2,
    });
    const levelCtrl = createLevelController({
      session,
      client: { levelUp: levelUpSpy },
      getContext: () => ({ cityId: 'city-lm-1', sessionId: 'sess-lm', isOnline, coastal: false }),
      now: () => BASE_TIME,
    });

    // 断网状态：徽章带断网标，点击不发请求
    const offlineScreen = createCityScreen(
      METRICS,
      makeCityState(terrain, {
        offline: true,
        connectionStatus: 'offline',
        canLevelUp: true,
      }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        levelController: levelCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );
    expect(findByLabel(offlineScreen.view, 'city-level-offline-badge')).not.toBeNull();
    expect(findByLabel(offlineScreen.view, 'city-mail-offline-badge')).not.toBeNull();
    pressButton(findByLabel(offlineScreen.view, 'city-level-badge') as ButtonContainer);
    expect(levelUpSpy).not.toHaveBeenCalled();
    offlineScreen.destroy();

    // 在线状态：徽章金色脉冲发光，点击触发联网升级并弹出 B3 升级仪式
    isOnline = true;
    const onlineScreen = createCityScreen(
      METRICS,
      makeCityState(terrain, {
        canLevelUp: true,
        badgeGlowFrozenPhase: 0.5,
        pendingMailCount: 2,
      }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        levelController: levelCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );
    const glow = findByLabel(onlineScreen.view, 'city-level-badge-glow');
    expect(glow).not.toBeNull();
    expect(glow?.alpha).toBeCloseTo(1, 2);
    expect(collectTexts(requireNode(onlineScreen.view, 'city-mail-badge'))).toContain('2');

    pressButton(findByLabel(onlineScreen.view, 'city-level-badge') as ButtonContainer);
    await vi.waitFor(() => {
      expect(levelUpSpy).toHaveBeenCalledTimes(1);
      expect(findByLabel(onlineScreen.view, 'level-up-ritual-b3')).not.toBeNull();
    });
    onlineScreen.destroy();
  });

  it('C5 等级小卡展示经验溢出、未满级灰标点出名字小签与 ?，满级 10 级展示彩标（内陆无国际港）和开新城占位', () => {
    const terrain = makeTerrain(false);
    const session = createCitySimSession({ terrain, level: 4, money: 2_000_000 });
    const lv5Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[4];
    session.getState().xpTotal = lv5Threshold + 500;
    session.getState().xp = lv5Threshold + 500;

    const levelCtrl = createLevelController({
      session,
      client: { levelUp: vi.fn() },
      getContext: () => ({
        cityId: 'city-lm-1',
        sessionId: 'sess-lm',
        isOnline: true,
        coastal: false,
      }),
      now: () => BASE_TIME,
    });
    const onHelp = vi.fn();
    const c5Mid = createLevelMiniCard({
      viewModel: levelCtrl.getLevelViewModel(),
      anchorY: 120,
      viewportWidth: 390,
      instant: true,
      onRequestLevelUp: () => undefined,
      onPressHelp: onHelp,
      onPressNewCity: () => undefined,
    });
    expect(findByLabel(c5Mid.view, 'level-card-xp-overflow')).not.toBeNull();
    expect(findByLabel(c5Mid.view, 'level-next-unlocks-row')).not.toBeNull();
    expect(findByLabel(c5Mid.view, 'level-new-city-btn')).toBeNull();

    const nextFirst = levelCtrl.getLevelViewModel().nextUnlocks[0];
    if (!nextFirst) throw new Error('expected next unlock');
    pressButton(findByLabel(c5Mid.view, `level-unlock-item-${nextFirst.id}`) as ButtonContainer);
    expect(findByLabel(c5Mid.view, 'level-unlock-tooltip')).not.toBeNull();
    expect(collectTexts(c5Mid.view)).toContain(nextFirst.name);
    pressButton(findByLabel(c5Mid.view, 'level-unlock-help-btn') as ButtonContainer);
    expect(onHelp).toHaveBeenCalledWith(nextFirst);
    c5Mid.destroy();

    // 10 级满级内陆城：彩色已解锁图标且无国际港，显示青色“开新城”
    const maxSession = createCitySimSession({ terrain, level: 10, money: 2_000_000 });
    const maxCtrl = createLevelController({
      session: maxSession,
      client: { levelUp: vi.fn() },
      getContext: () => ({
        cityId: 'city-lm-1',
        sessionId: 'sess-lm',
        isOnline: true,
        coastal: false,
      }),
      now: () => BASE_TIME,
    });
    const onNewCity = vi.fn();
    const c5Max = createLevelMiniCard({
      viewModel: maxCtrl.getLevelViewModel(),
      anchorY: 120,
      viewportWidth: 390,
      instant: true,
      onRequestLevelUp: () => undefined,
      onPressHelp: () => undefined,
      onPressNewCity: onNewCity,
    });
    expect(collectTexts(c5Max.view).join('')).toContain('Lv10 · 已满级');
    expect(findByLabel(c5Max.view, 'level-max-unlocks-row')).not.toBeNull();
    expect(findByLabel(c5Max.view, 'level-unlock-item-international_port')).toBeNull();
    pressButton(findByLabel(c5Max.view, 'level-new-city-btn') as ButtonContainer);
    expect(onNewCity).toHaveBeenCalledTimes(1);
    c5Max.destroy();
  });

  it('B3 与 B3b 升级仪式精准支持 0 / 0.45 / 0.8 / 1.0 关键帧定格与无奖励说明文案', () => {
    const lv5Unlocks = listUnlocksAtLevel(5, {
      climate: 'temperate',
      coastal: false,
      ritualOnly: true,
    });
    const onClose = vi.fn();
    const b3 = createLevelUpRitual({
      metrics: METRICS,
      level: 5,
      ritualUnlocks: lv5Unlocks,
      rewardGranted: true,
      pendingMailCountBefore: 3,
      initialProgress: 0,
      paused: true,
      onClose,
    });

    // t = 0: 刚进入，未飞信封，红点仍为 3
    expect(b3.getProgress()).toBe(0);
    expect(findByLabel(b3.view, 'ritual-flying-reward')?.visible).toBe(false);
    expect(collectTexts(requireNode(b3.view, 'ritual-mail-badge'))).toContain('3');

    // t = 0.45: 解锁卡片点亮，星级上限图标开始飞向徽章
    b3.setProgress(0.45);
    expect(findByLabel(b3.view, 'ritual-flying-star')?.visible).toBe(true);
    expect(collectTexts(requireNode(b3.view, 'ritual-mail-badge'))).toContain('3');

    // t = 0.8: 奖励信封飞行中，红点 +1 变为 4
    b3.setProgress(0.8);
    expect(findByLabel(b3.view, 'ritual-flying-reward')?.visible).toBe(true);
    expect(collectTexts(requireNode(b3.view, 'ritual-mail-badge'))).toContain('4');

    // t = 1.0: 稳态展示，点任意处关闭
    b3.setProgress(1);
    expect(findByLabel(b3.view, 'ritual-flying-reward')?.visible).toBe(false);
    b3.view.emit('pointerup', { stopPropagation: vi.fn() } as unknown as FederatedPointerEvent);
    expect(onClose).toHaveBeenCalledTimes(1);
    b3.destroy();

    // B3b 无奖励：不飞信封、红点不加、显示固定说明文案
    const lv3Unlocks = listUnlocksAtLevel(3, {
      climate: 'temperate',
      coastal: false,
      ritualOnly: true,
    });
    const b3b = createLevelUpRitual({
      metrics: METRICS,
      level: 3,
      ritualUnlocks: lv3Unlocks,
      rewardGranted: false,
      pendingMailCountBefore: 1,
      initialProgress: 1,
      paused: true,
      onClose: () => undefined,
    });
    expect(findByLabel(b3b.view, 'ritual-flying-reward')).toBeNull();
    expect(findByLabel(b3b.view, 'ritual-card-reward')).toBeNull();
    expect(collectTexts(requireNode(b3b.view, 'ritual-mail-badge'))).toContain('1');
    expect(collectTexts(b3b.view)).toContain('升级奖励在第一座城市领过了');
    b3b.destroy();
  });

  it('H1 / H2 站内信支持页签切换、领奖防连点与移到底部变灰、未读点、公告展开、坐标飞镜头与空箱态', async () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 4, money: 1_000_000 });
    const localBuildMail = createBuildCompleteLocalMail({
      constructionId: 1,
      objectName: '铁路线',
      targetX: 80,
      targetY: 90,
      createdAt: BASE_TIME - 3_600_000,
    });
    appendUniqueLocalMail(session.getState(), localBuildMail);

    const serverMails: MailItem[] = [
      {
        id: 'level_reward_p1_4',
        category: 'pending',
        kind: 'level_reward',
        payload: { level: 4, money: 500_000 },
        createdAt: BASE_TIME - 600_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
        rewardClaimed: false,
      },
      {
        id: 'stub_1',
        category: 'pending',
        kind: 'border_stub',
        payload: { title: '云港市的铁路对着你', daysLeft: 5, targetX: 0, targetY: 40 },
        createdAt: BASE_TIME - 900_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'friend_1',
        category: 'pending',
        kind: 'friend_request',
        payload: { title: '桃溪想加你为好友' },
        createdAt: BASE_TIME - 1_200_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: null,
      },
      {
        id: 'notice_ann_1',
        category: 'notice',
        kind: 'announcement',
        payload: { title: '系统公告：维护通知', body: '11 月 15 日 2:00 到 3:00 停服维护。' },
        createdAt: BASE_TIME - 7_200_000,
        readAt: null,
        resolvedAt: null,
        expiresAt: BASE_TIME + 86_400_000,
      },
    ];

    const rewardMail = serverMails[0];
    if (!rewardMail) throw new Error('expected reward mail');
    let resolveClaim: (() => void) | null = null;
    const mailCtrl = createMailController({
      session,
      client: {
        listMails: vi.fn().mockResolvedValue({
          serverTime: BASE_TIME,
          items: serverMails,
          pendingCount: 3,
          unreadNoticeCount: 1,
          mailVersion: 1,
        }),
        markMailsRead: vi.fn().mockResolvedValue({
          serverTime: BASE_TIME,
          updatedIds: ['notice_ann_1'],
          mailVersion: 2,
        }),
        claimMailReward: vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveClaim = () => {
                resolve({
                  serverTime: BASE_TIME,
                  alreadyClaimed: false,
                  credit: {
                    seq: 1,
                    source: 'level_reward',
                    sourceId: 'level_reward_p1_4',
                    amount: 500_000,
                    createdAt: BASE_TIME,
                  },
                  mail: {
                    ...rewardMail,
                    readAt: BASE_TIME,
                    resolvedAt: BASE_TIME,
                    rewardClaimed: true,
                  },
                  mailVersion: 3,
                });
              };
            }),
        ),
      },
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    await mailCtrl.openMailbox(BASE_TIME);

    const onPressNotice = vi.fn();
    const screenUi = createMailScreenContent(
      METRICS,
      mailCtrl.getMailViewModel(BASE_TIME),
      {
        onClaimReward: (id) => {
          void mailCtrl.claimLevelReward(id);
        },
        onPressDoubleReward: () => undefined,
        onPressBorderStub: () => undefined,
        onRespondFriendRequest: () => undefined,
        onPressNotice,
        onRetry: () => undefined,
      },
      BASE_TIME,
    );
    const unsub = mailCtrl.store.subscribe((vm) => {
      screenUi.update(vm, BASE_TIME);
    });

    // H1 展示 3 种待处理卡，且不标玩家城市名“青川市”
    const h1Texts = collectTexts(screenUi.view).join(' ');
    expect(h1Texts).toContain('待处理 3');
    expect(h1Texts).toContain('升到 4 级的奖励');
    expect(h1Texts).toContain('云港市的铁路对着你');
    expect(h1Texts).toContain('桃溪想加你为好友');
    expect(h1Texts).not.toContain('青川市');
    expect(findByLabel(screenUi.view, 'mail-tab-notice-unread-dot')).not.toBeNull();

    // 领奖中防连点，领完移至底部变灰显示“已领取”
    const claimBtn = findByLabel(
      screenUi.view,
      'mail-reward-claim-level_reward_p1_4',
    ) as ButtonContainer;
    pressButton(claimBtn);
    const claimingBtn = findByLabel(
      screenUi.view,
      'mail-reward-claim-level_reward_p1_4',
    ) as ButtonContainer;
    expect(claimingBtn.enabled).toBe(false);
    const triggerClaim = resolveClaim as (() => void) | null;
    triggerClaim?.();
    await vi.waitFor(() => {
      expect(findByLabel(screenUi.view, 'mail-reward-claimed-level_reward_p1_4')).not.toBeNull();
    });
    expect(collectTexts(screenUi.view).join(' ')).toContain('待处理 2');

    // 切至 H2 通知：含本地完工信与服务端公告，点公告原地展开全文
    pressButton(findByLabel(screenUi.view, 'mail-tab-notice') as ButtonContainer);
    expect(screenUi.getActiveTab()).toBe('notice');
    expect(
      findByLabel(screenUi.view, `mail-notice-unread-dot-${localBuildMail.id}`),
    ).not.toBeNull();
    expect(findByLabel(screenUi.view, 'mail-announcement-body-notice_ann_1')).toBeNull();
    pressButton(findByLabel(screenUi.view, 'mail-notice-btn-notice_ann_1') as ButtonContainer);
    expect(findByLabel(screenUi.view, 'mail-announcement-body-notice_ann_1')).not.toBeNull();
    expect(collectTexts(screenUi.view).join(' ')).toContain('停服维护');
    expect(onPressNotice).toHaveBeenCalled();

    unsub();
    screenUi.destroy();
    mailCtrl.dispose();

    // 空箱展示空状态插画
    const emptyUi = createMailScreenContent(
      METRICS,
      {
        pendingItems: [],
        noticeItems: [],
        pendingCount: 0,
        unreadNoticeCount: 0,
        isLoading: false,
        claimingMailIds: [],
        isOffline: false,
        mailVersion: 0,
        errorMessage: null,
      },
      {
        onClaimReward: () => undefined,
        onPressDoubleReward: () => undefined,
        onPressBorderStub: () => undefined,
        onRespondFriendRequest: () => undefined,
        onPressNotice: () => undefined,
        onRetry: () => undefined,
      },
      BASE_TIME,
    );
    expect(collectTexts(emptyUi.view).join(' ')).toContain('信都处理完了');
    emptyUi.destroy();
  });

  it('建造托盘严格按十级解锁锁住未解锁卡片（带 LvN 解锁），3 级起卡片带“新”并通过 levelController 消除', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 3, money: 2_000_000 });
    const levelCtrl = createLevelController({
      session,
      client: { levelUp: vi.fn() },
      getContext: () => ({
        cityId: 'city-lm-1',
        sessionId: 'sess-lm',
        isOnline: true,
        coastal: false,
      }),
      now: () => BASE_TIME,
    });
    const buildCtrl = createBuildController({ session, nowMs: () => BASE_TIME });
    buildCtrl.openTray('services');

    const tray = createBuildTray(METRICS, buildCtrl.getSnapshot(BASE_TIME), {
      onSelectCategory: (cat) => {
        buildCtrl.selectCategory(cat);
      },
      onSelectCard: (item) => {
        levelCtrl.markItemNewTagSeen(item.id);
        buildCtrl.markToolSeen(item.newTag);
      },
      onPressDemolish: () => undefined,
    });

    // Lv3 时：小学/派出所（Lv2）不带“新”；消防站/中学（Lv3）带“新”；医院（Lv4）锁定写 Lv4 解锁
    expect(findByLabel(tray.view, 'build-card-new-police_station')).toBeNull();
    expect(findByLabel(tray.view, 'build-card-new-fire_station')).not.toBeNull();
    expect(findByLabel(tray.view, 'build-tray-cat-dot-services')).not.toBeNull();
    expect(collectTexts(requireNode(tray.view, 'build-card-hospital'))).toContain('Lv4 解锁');

    // 通过 levelController 标记消防站与中学已看后，分类金点与“新”角标消失
    levelCtrl.markItemNewTagSeen('fire_station');
    levelCtrl.markItemNewTagSeen('middle_school');
    tray.update(buildCtrl.getSnapshot(BASE_TIME));
    expect(findByLabel(tray.view, 'build-card-new-fire_station')).toBeNull();
    expect(findByLabel(tray.view, 'build-tray-cat-dot-services')).toBeNull();
    expect(levelCtrl.hasCategoryUnseenNewTag('services')).toBe(false);
    tray.destroy();
  });

  it('computeBadgeProgress 按本级区间计算（2 级刚升级为 0，中点为 0.5，10 级为 1）', () => {
    const thresholds = BALANCE_CONFIG_V1.experience.levelThresholds;
    expect(computeBadgeProgress(1, 0, false)).toBe(0);
    expect(computeBadgeProgress(1, 55, false)).toBeCloseTo(0.5, 5);
    expect(computeBadgeProgress(2, thresholds[1], false)).toBe(0);
    expect(computeBadgeProgress(2, (thresholds[1] + thresholds[2]) / 2, false)).toBeCloseTo(0.5, 5);
    expect(computeBadgeProgress(4, thresholds[3], false)).toBe(0);
    expect(computeBadgeProgress(4, thresholds[3] - 100, false)).toBe(0);
    expect(computeBadgeProgress(4, thresholds[4], true)).toBe(1);
    expect(computeBadgeProgress(10, 0, false)).toBe(1);
  });

  it('C5 升级按钮在请求在途时进入加载禁用态、失败后立即恢复可点，且断网/连网实时更新按钮状态', async () => {
    const terrain = makeTerrain();
    const lv5Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[4];
    const session = createCitySimSession({
      terrain,
      level: 4,
      xp: lv5Threshold + 100,
      xpTotal: lv5Threshold + 100,
      money: 2_000_000,
    });

    let isOnline = true;
    let rejectLevelUp: ((err: Error) => void) | null = null;
    const levelUpSpy = vi.fn().mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLevelUp = reject;
        }),
    );
    const levelCtrl = createLevelController({
      session,
      client: { levelUp: levelUpSpy },
      getContext: () => ({ cityId: 'city-lm-1', sessionId: 'sess-lm', isOnline, coastal: false }),
      now: () => BASE_TIME,
    });

    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, {
        canLevelUp: true,
        city: { ...makeCityState(terrain).city, level: 4, xp: lv5Threshold + 100 },
      }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        levelController: levelCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );

    screen.openLevelCard();
    const upgradeBtnBefore = findByLabel(screen.view, 'level-card-upgrade-btn') as ButtonContainer;
    expect(upgradeBtnBefore.enabled).toBe(true);

    // 点击升级：在途进入加载禁用态
    pressButton(upgradeBtnBefore);
    const upgradeBtnInFlight = findByLabel(
      screen.view,
      'level-card-upgrade-btn',
    ) as ButtonContainer;
    expect(upgradeBtnInFlight.enabled).toBe(false);

    // 请求失败后按钮立即恢复可点
    (rejectLevelUp as ((err: Error) => void) | null)?.(new Error('network error'));
    await vi.waitFor(() => {
      const btn = findByLabel(screen.view, 'level-card-upgrade-btn') as ButtonContainer;
      expect(btn.enabled).toBe(true);
    });

    // 断网后已打开的 C5 自动置灰并带断网图标；连网恢复后重新可点
    isOnline = false;
    screen.updateHud(
      makeCityState(terrain, {
        offline: true,
        connectionStatus: 'offline',
        canLevelUp: true,
        city: { ...makeCityState(terrain).city, level: 4, xp: lv5Threshold + 100 },
      }),
    );
    expect(findByLabel(screen.view, 'level-card-upgrade-offline')).not.toBeNull();
    expect((findByLabel(screen.view, 'level-card-upgrade-btn') as ButtonContainer).enabled).toBe(
      false,
    );

    isOnline = true;
    screen.updateHud(
      makeCityState(terrain, {
        offline: false,
        connectionStatus: 'online',
        canLevelUp: true,
        city: { ...makeCityState(terrain).city, level: 4, xp: lv5Threshold + 100 },
      }),
    );
    expect(findByLabel(screen.view, 'level-card-upgrade-offline')).toBeNull();
    expect((findByLabel(screen.view, 'level-card-upgrade-btn') as ButtonContainer).enabled).toBe(
      true,
    );
    screen.destroy();
  });

  it('dispose 后在途的 level.up 与 claimReward 完成或拒绝时不碰已销毁容器且不泄漏升级仪式', async () => {
    const terrain = makeTerrain();
    const lv5Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[4];
    const session = createCitySimSession({
      terrain,
      level: 4,
      xp: lv5Threshold + 100,
      xpTotal: lv5Threshold + 100,
      money: 2_000_000,
    });

    let resolveLevelUp: ((val: unknown) => void) | null = null;
    let rejectClaim: ((err: Error) => void) | null = null;
    const rewardMail: MailItem = {
      id: 'level_reward_p1_4',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 4, money: 500_000 },
      createdAt: BASE_TIME,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };

    const levelCtrl = createLevelController({
      session,
      client: {
        levelUp: vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveLevelUp = resolve;
            }),
        ),
      },
      getContext: () => ({
        cityId: 'city-lm-1',
        sessionId: 'sess-lm',
        isOnline: true,
        coastal: false,
      }),
      now: () => BASE_TIME,
    });
    const mailCtrl = createMailController({
      session,
      client: {
        listMails: vi.fn().mockResolvedValue({
          serverTime: BASE_TIME,
          items: [rewardMail],
          pendingCount: 1,
          unreadNoticeCount: 0,
          mailVersion: 1,
        }),
        markMailsRead: vi.fn(),
        claimMailReward: vi.fn().mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              rejectClaim = reject;
            }),
        ),
      },
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    await mailCtrl.openMailbox(BASE_TIME);

    const screen = createCityScreen(
      METRICS,
      makeCityState(terrain, { canLevelUp: true, pendingMailCount: 1 }),
      {
        onRetryTerrain: () => undefined,
        simSession: session,
        levelController: levelCtrl,
        mailController: mailCtrl,
        frozenSim: true,
        now: () => BASE_TIME,
      },
    );

    // 同时发起在途 level.up 与 claimReward，随后销毁 screen
    pressButton(findByLabel(screen.view, 'city-level-badge') as ButtonContainer);
    screen.openMailScreen('pending');
    pressButton(findByLabel(screen.view, 'mail-reward-claim-level_reward_p1_4') as ButtonContainer);

    const ritualLayer = findByLabel(screen.view, 'city-level-up-ritual-layer');
    screen.destroy();

    // 在途请求随后 resolve / reject：不抛错，且 ritualLayer 仍为空（无泄漏）
    (resolveLevelUp as ((val: unknown) => void) | null)?.({
      serverTime: BASE_TIME + 1_000,
      level: 5,
      xp: lv5Threshold + 100,
      xpTotal: lv5Threshold + 100,
      rewardGranted: true,
      rewardMoney: 1_000_000,
      rewardMailId: 'level_reward_p1_5',
      mailVersion: 2,
    });
    (rejectClaim as ((err: Error) => void) | null)?.(new Error('timeout'));
    await Promise.resolve();
    await Promise.resolve();

    expect(ritualLayer?.children.length ?? 0).toBe(0);
    mailCtrl.dispose();
  });

  it('H1 / H2 站内信有缓存列表且遇拉取失败时在顶部展示轻量错误重试条并触发 onRetry', () => {
    const onRetry = vi.fn();
    const ui = createMailScreenContent(
      METRICS,
      {
        pendingItems: [
          {
            id: 'level_reward_p1_4',
            source: 'server',
            kind: 'level_reward',
            payload: { level: 4, money: 500_000 },
            createdAt: BASE_TIME,
            readAt: null,
            resolvedAt: null,
            expiresAt: null,
            isResolved: false,
            isClaimed: false,
            isClaiming: false,
            rewardLevel: 4,
            rewardMoney: 500_000,
          },
        ],
        noticeItems: [
          {
            id: 'local_neg_1',
            source: 'local',
            kind: 'money_negative',
            title: '城市资金已为负',
            createdAt: BASE_TIME,
            readAt: null,
            expiresAt: BASE_TIME + 86_400_000,
            isUnread: true,
          },
        ],
        pendingCount: 1,
        unreadNoticeCount: 1,
        isLoading: false,
        claimingMailIds: [],
        isOffline: false,
        mailVersion: 1,
        errorMessage: '网络超时，暂时显示已缓存的信件',
      },
      {
        onClaimReward: () => undefined,
        onPressDoubleReward: () => undefined,
        onPressBorderStub: () => undefined,
        onRespondFriendRequest: () => undefined,
        onPressNotice: () => undefined,
        onRetry,
      },
      BASE_TIME,
    );

    // H1 顶部出现错误重试条且下方保留缓存卡片
    expect(findByLabel(ui.view, 'mail-inline-error-bar')).not.toBeNull();
    expect(findByLabel(ui.view, 'mail-pending-card-level_reward_p1_4')).not.toBeNull();
    expect(collectTexts(ui.view).join(' ')).toContain('网络超时，暂时显示已缓存的信件');
    pressButton(findByLabel(ui.view, 'mail-inline-retry-btn') as ButtonContainer);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // 切到 H2 同样展示轻量重试条并保留本地缓存通知
    ui.setActiveTab('notice');
    expect(findByLabel(ui.view, 'mail-inline-error-bar')).not.toBeNull();
    expect(findByLabel(ui.view, 'mail-notice-card-local_neg_1')).not.toBeNull();
    pressButton(findByLabel(ui.view, 'mail-inline-retry-btn') as ButtonContainer);
    expect(onRetry).toHaveBeenCalledTimes(2);

    ui.destroy();
  });
});
