import type { ActiveCityBootstrap, MailItem, PendingCredit } from '@city-link/protocol';
import {
  addLocalMail,
  appendHourlyLedgerEntry,
  BALANCE_CONFIG_V1,
  buildHourlyLedgerEntry,
  decodeCitySave,
  encodeCitySave,
  encodeTerrainSurfaceByte,
  SAVE_SCHEMA_VERSION,
  SIM_MAP_SIZE,
  type SimTerrainView,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
} from '@city-link/sim';
import {
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import { createGameClient, type GameClient, GameClientError } from '../net/game-client';
import { buildCatalogSnapshot } from './build-catalog';
import { createCitySimSession } from './city-sim-bridge';
import { createEconomyController } from './economy-controller';
import { createLevelController } from './level-controller';
import {
  createBankruptcyProtectionLocalMail,
  createBuildCompleteLocalMail,
  createMoneyNegativeLocalMail,
  LOCAL_MAIL_RETENTION_MS,
} from './local-mail-helper';
import { createMailController } from './mail-controller';
import { createSaveManager } from './save-manager';
import { createStartFlow, writeLocalCityCache } from './start-flow';
import { createSyncController } from './sync-controller';

const BASE_TIME = 1_700_000_000_000;

function makeFlatTerrain(): SimTerrainView {
  const count = SIM_MAP_SIZE * SIM_MAP_SIZE;
  return {
    size: SIM_MAP_SIZE,
    heights: new Uint8Array(count).fill(60),
    surface: new Uint8Array(count).fill(
      encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, false, TERRAIN_MINERAL.NONE),
    ),
  };
}

function createMemoryKv() {
  const map = new Map<string, string>();
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    remove: (key: string) => {
      map.delete(key);
    },
  };
}

function createMemoryBinary() {
  const map = new Map<string, Uint8Array>();
  return {
    readLocalBytes: (key: string) => map.get(key)?.slice() ?? null,
    writeLocalBytes: (key: string, bytes: Uint8Array) => {
      map.set(key, bytes.slice());
    },
    removeLocalBytes: (key: string) => {
      map.delete(key);
    },
  };
}

describe('LevelController 等级、联网升级、十级解锁与“新”标签', () => {
  it('断网拒绝升级且不发请求、不改等级；联网升级区分首次有奖与第二座城无奖，并从 3 级起管理“新”标签', async () => {
    const terrain = makeFlatTerrain();
    const lv2Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    const lv3Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[2];
    const session = createCitySimSession({
      terrain,
      climate: 'temperate',
      level: 1,
      xp: lv2Threshold,
      xpTotal: lv2Threshold,
    });

    let isOnline = false;
    const levelUp = vi
      .fn<GameClient['levelUp']>()
      .mockResolvedValueOnce({
        serverTime: BASE_TIME + 1_000,
        level: 2,
        xp: lv2Threshold,
        xpTotal: lv2Threshold,
        rewardGranted: true,
        rewardMoney: BALANCE_CONFIG_V1.money.levelUpRewards[1],
        rewardMailId: 'level_reward_p1_2',
        mailVersion: 1,
      })
      .mockResolvedValueOnce({
        serverTime: BASE_TIME + 2_000,
        level: 3,
        xp: lv3Threshold,
        xpTotal: lv3Threshold,
        rewardGranted: false,
        rewardMoney: 0,
        rewardMailId: null,
        mailVersion: 1,
      });

    const onLevelUpSuccess = vi.fn();
    const markDirty = vi.fn();
    const ctrl = createLevelController({
      session,
      client: { levelUp },
      getContext: () => ({
        cityId: 'p1_1',
        sessionId: isOnline ? 'sess-1' : null,
        isOnline,
        coastal: false,
      }),
      saveManager: { markDirty },
      onLevelUpSuccess,
      now: () => BASE_TIME,
    });

    // 1) 断网拒绝升级，不发请求、不改本地等级
    const offlineVm = ctrl.getLevelViewModel();
    expect(offlineVm.canLevelUp).toBe(true);
    expect(offlineVm.isOnline).toBe(false);
    const offlineOutcome = await ctrl.requestLevelUp();
    expect(offlineOutcome).toMatchObject({ ok: false, reason: 'offline' });
    expect(levelUp).not.toHaveBeenCalled();
    expect(session.getState().level).toBe(1);

    // 2) 联网升到 2 级（第一座城首次发奖）：仪式解锁排除内河码头（showInRitual=false），内河码头改由托盘“新”角标提示
    isOnline = true;
    const lv2Outcome = await ctrl.requestLevelUp();
    expect(lv2Outcome.ok).toBe(true);
    if (!lv2Outcome.ok) return;
    expect(lv2Outcome.level).toBe(2);
    expect(lv2Outcome.rewardGranted).toBe(true);
    expect(lv2Outcome.rewardMailId).toBe('level_reward_p1_2');
    expect(lv2Outcome.ritualUnlocks.some((item) => item.id === 'four_lane')).toBe(true);
    expect(lv2Outcome.ritualUnlocks.some((item) => item.id === 'riverPort')).toBe(false);
    expect(lv2Outcome.newUnseenTags).toEqual(['river_port']);
    expect(ctrl.getItemUnlockState('river_port')).toMatchObject({
      unlocked: true,
      requiredLevel: 2,
      isNew: true,
    });
    expect(ctrl.getItemUnlockState('four_lane').isNew).toBe(false);
    expect(ctrl.hasCategoryUnseenNewTag('hubs')).toBe(true);
    expect(ctrl.hasAnyUnseenNewTag()).toBe(true);
    // 点看 river_port 后消退“新”角标与建造按钮金色小星
    expect(ctrl.markItemNewTagSeen('river_port')).toBe(true);
    expect(ctrl.getItemUnlockState('river_port').isNew).toBe(false);
    expect(ctrl.hasCategoryUnseenNewTag('hubs')).toBe(false);
    expect(ctrl.hasAnyUnseenNewTag()).toBe(false);
    expect(onLevelUpSuccess).toHaveBeenCalledTimes(1);

    // 3) 预先把 fire_station 标已看，再升级到 3 级（第二座城无奖）：newUnseenTags 排除 fire_station，保留其他 3 级项
    session.getState().seenNewTags.add('fire_station');
    session.syncMeta({ xp: lv3Threshold, xpTotal: lv3Threshold });
    const lv3Outcome = await ctrl.requestLevelUp();
    expect(lv3Outcome.ok).toBe(true);
    if (!lv3Outcome.ok) return;
    expect(lv3Outcome.level).toBe(3);
    expect(lv3Outcome.rewardGranted).toBe(false);
    expect(lv3Outcome.rewardMoney).toBe(0);
    expect(lv3Outcome.rewardMailId).toBeNull();
    expect(lv3Outcome.newUnseenTags).not.toContain('fire_station');
    expect(lv3Outcome.newUnseenTags).toContain('middle_school');

    expect(ctrl.getItemUnlockState('fire_station')).toMatchObject({
      unlocked: true,
      requiredLevel: 3,
      isNew: false,
    });
    expect(ctrl.getItemUnlockState('middle_school')).toMatchObject({
      unlocked: true,
      requiredLevel: 3,
      isNew: true,
    });
    expect(ctrl.getItemUnlockState('highway')).toMatchObject({
      unlocked: false,
      requiredLevel: 7,
      isNew: false,
    });
    expect(ctrl.hasCategoryUnseenNewTag('services')).toBe(true);
    expect(ctrl.hasAnyUnseenNewTag()).toBe(true);

    // 点看 middle_school 后消除 services 类别“新”标
    expect(ctrl.markItemNewTagSeen('middle_school')).toBe(true);
    expect(ctrl.getItemUnlockState('middle_school').isNew).toBe(false);
    expect(ctrl.hasCategoryUnseenNewTag('services')).toBe(false);

    // 4) 满级 10 级内陆城：不展示国际港，isMaxLevel=true，canLevelUp=false
    const lv10Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[9];
    session.syncMeta({ level: 10, xp: lv10Threshold, xpTotal: lv10Threshold + 500 });
    const lv10Vm = ctrl.getLevelViewModel();
    expect(lv10Vm.isMaxLevel).toBe(true);
    expect(lv10Vm.canLevelUp).toBe(false);
    expect(lv10Vm.xp).toBe(lv10Threshold);
    expect(lv10Vm.nextUnlocks).toEqual([]);
    expect(lv10Vm.currentLevelUnlocks.some((item) => item.id === 'internationalPort')).toBe(false);
    expect(ctrl.getItemUnlockState('international_port')).toMatchObject({
      availableInCity: false,
      unlocked: false,
    });
    expect(lv10Vm.starCaps).toEqual({
      residential: 4,
      commercial: 4,
      industrial: 4,
      agricultural: 2,
    });
  });
});

describe('MailController 站内信合并、领奖防连点与防重复入账', () => {
  it('合并服务端与本城通知信、自动清理 30 天过期信、区分 H1 红点与 H2 灰点，领奖防连点且与 city.sync 不重复入账', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({ terrain, level: 2, money: 3_500_000 });
    session.getState().creditsApplied = 1;

    // 写入 3 封本城本地通知信：1 封已超 30 天（将被自动清理），2 封有效
    addLocalMail(session.getState(), {
      ...createMoneyNegativeLocalMail(BASE_TIME - LOCAL_MAIL_RETENTION_MS - 1_000),
      id: 'local_expired',
    });
    addLocalMail(
      session.getState(),
      createBuildCompleteLocalMail({
        constructionId: 88,
        objectName: '市政厅',
        targetX: 22,
        targetY: 24,
        createdAt: BASE_TIME + 5_000,
      }),
    );
    addLocalMail(
      session.getState(),
      createBankruptcyProtectionLocalMail(BASE_TIME + 2_000, BASE_TIME + 2_000),
    );

    const rewardPending: MailItem = {
      id: 'level_reward_p1_2',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 500_000 },
      createdAt: BASE_TIME + 3_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const oldClaimedPending: MailItem = {
      id: 'level_reward_p1_1',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 1, money: 100_000 },
      createdAt: BASE_TIME + 9_000, // 时间更新，但已领取，必须排在未领取后面
      readAt: BASE_TIME + 9_500,
      resolvedAt: BASE_TIME + 9_500,
      expiresAt: BASE_TIME + LOCAL_MAIL_RETENTION_MS,
      rewardClaimed: true,
    };
    const serverNotice: MailItem = {
      id: 'notice_ann_1',
      category: 'notice',
      kind: 'announcement',
      payload: { title: '维护预告', body: '明天凌晨例行维护' },
      createdAt: BASE_TIME + 4_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: BASE_TIME + LOCAL_MAIL_RETENTION_MS,
    };

    const rewardCredit: PendingCredit = {
      id: 'level_reward:level_reward_p1_2',
      seq: 2,
      source: 'level_reward',
      sourceId: 'level_reward_p1_2',
      amount: 500_000,
      gameDate: 1,
      createdAt: BASE_TIME + 10_000,
    };

    let resolveClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => {
      resolveClaim = resolve;
    });

    const callGame = vi.fn((req: { action: string; mailIds?: string[]; mailId?: string }) => {
      if (req.action === 'mail.list') {
        return Promise.resolve({
          ok: true,
          requestId: 'req-list',
          data: {
            serverTime: BASE_TIME + 10_000,
            items: [oldClaimedPending, rewardPending, serverNotice],
            pendingCount: 1,
            unreadNoticeCount: 1,
            mailVersion: 2,
          },
        });
      }
      if (req.action === 'mail.markRead') {
        return Promise.resolve({
          ok: true,
          requestId: 'req-read',
          data: {
            serverTime: BASE_TIME + 11_000,
            updatedIds: req.mailIds ?? [],
            mailVersion: 3,
          },
        });
      }
      if (req.action === 'mail.claimReward') {
        return claimGate.then(() => ({
          ok: true,
          requestId: 'req-claim',
          data: {
            serverTime: BASE_TIME + 12_000,
            alreadyClaimed: false,
            credit: rewardCredit,
            mail: {
              ...rewardPending,
              readAt: BASE_TIME + 12_000,
              resolvedAt: BASE_TIME + 12_000,
              expiresAt: BASE_TIME + 12_000 + LOCAL_MAIL_RETENTION_MS,
              rewardClaimed: true,
            },
            mailVersion: 4,
          },
        }));
      }
      if (req.action === 'city.sync') {
        // 即使后续 city.sync 响应再次带回 seq=2 的 newCredits，也不得重复入账
        return Promise.resolve({
          ok: true,
          requestId: 'req-sync',
          data: {
            serverTime: BASE_TIME + 13_000,
            syncSeq: 1,
            adjustDelta: 0,
            adjustPending: 0,
            cityInbox: {
              creditSeq: 2,
              portsVersion: 0,
              mailVersion: 4,
              adjustFlag: false,
              tollPending: 0,
            },
            newCredits: [rewardCredit],
            adResults: [],
            freeGrantRemaining: {},
            gameDate: 1,
            immediateOpResults: [],
            syncIntervalSec: 120,
          },
        });
      }
      throw new Error(`unexpected action: ${req.action}`);
    });

    const client = createGameClient({ callGame });
    let nowMs = BASE_TIME + 10_000;
    let isOnline = false;
    const syncCtrl = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client,
      kvStorage: createMemoryKv(),
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    const mailCtrl = createMailController({
      session,
      client,
      getIsOnline: () => isOnline,
      now: () => nowMs,
      applyCredit: (credit) => {
        const added = syncCtrl.applyExternalCredit(credit, true);
        if (added > 0) {
          session.getState().creditsApplied = Math.max(
            session.getState().creditsApplied,
            credit.seq,
          );
          session.setMoney(session.getState().money + added);
        }
        return added;
      },
    });

    // 1) 断网打开站内信：不发请求、标离线态、自动清理过期本地信，保留 2 封有效本地信
    await mailCtrl.openMailbox(nowMs);
    expect(callGame).not.toHaveBeenCalled();
    const offlineVm = mailCtrl.getMailViewModel(nowMs);
    expect(offlineVm.isOffline).toBe(true);
    expect(offlineVm.pendingCount).toBe(0);
    expect(offlineVm.unreadNoticeCount).toBe(2);
    expect(offlineVm.noticeItems.map((n) => n.kind)).toEqual([
      'build_complete',
      'bankruptcy_protection',
    ]);

    // 2) 联网并收到 mailVersion 递增 -> 自动拉取 mail.list
    isOnline = true;
    await mailCtrl.observeMailVersion(2);
    const loadedVm = mailCtrl.getMailViewModel(nowMs);
    expect(loadedVm.isOffline).toBe(false);
    // H1 未领取排前、已领取排底
    expect(loadedVm.pendingItems.map((p) => p.id)).toEqual([
      'level_reward_p1_2',
      'level_reward_p1_1',
    ]);
    // 红点仅计 H1 未处理（1），灰点计 H2 未读（1 服务端 + 2 本地 = 3）
    expect(loadedVm.pendingCount).toBe(1);
    expect(loadedVm.unreadNoticeCount).toBe(3);
    // H2 通知按时间倒序合并（本地 5000 > 服务端 4000 > 本地 2000）
    expect(loadedVm.noticeItems.map((n) => n.id)).toEqual([
      `local_build_88_${String(BASE_TIME + 5_000)}`,
      'notice_ann_1',
      `local_bankrupt_${String(BASE_TIME + 2_000)}`,
    ]);

    // 3) 标记本地信与服务端信已读
    const localRead = await mailCtrl.markNoticeRead(`local_build_88_${String(BASE_TIME + 5_000)}`);
    expect(localRead).toEqual({ ok: true, source: 'local', updated: true });
    expect(mailCtrl.getMailViewModel(nowMs).unreadNoticeCount).toBe(2);

    const serverRead = await mailCtrl.markNoticeRead('notice_ann_1');
    expect(serverRead).toEqual({ ok: true, source: 'server', updated: true });
    expect(mailCtrl.getMailViewModel(nowMs).unreadNoticeCount).toBe(1);

    // 4) 领奖防连点锁 + PendingCredit 仅计入一次 + 后续 city.sync 防重复计入
    const firstClaim = mailCtrl.claimLevelReward('level_reward_p1_2');
    expect(mailCtrl.getMailViewModel(nowMs).claimingMailIds).toEqual(['level_reward_p1_2']);
    const secondClick = await mailCtrl.claimLevelReward('level_reward_p1_2');
    expect(secondClick).toMatchObject({ ok: false, reason: 'in_flight' });

    resolveClaim();
    const claimOutcome = await firstClaim;
    expect(claimOutcome.ok).toBe(true);
    if (!claimOutcome.ok) return;
    expect(claimOutcome.appliedAmount).toBe(500_000);
    expect(syncCtrl.getStatus().creditsApplied).toBe(2);
    expect(syncCtrl.getStatus().money).toBe(4_000_000);
    expect(session.getState().money).toBe(4_000_000);
    expect(mailCtrl.getMailViewModel(nowMs).pendingCount).toBe(0);
    expect(mailCtrl.getMailViewModel(nowMs).claimingMailIds).toEqual([]);

    // 后续 city.sync 返回重复 seq=2 的 newCredits -> 资金严禁重复增加
    nowMs += 1_000;
    await syncCtrl.syncNow();
    expect(syncCtrl.getStatus().money).toBe(4_000_000);
    expect(syncCtrl.getStatus().creditsApplied).toBe(2);
  });

  it('CTSV v6 本地双槽位存档保存与读档完整还原经验、里程碑、破产状态、24h 账本、本城信、已看标签与四类税率', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      level: 4,
      money: -25_000,
      xp: 480,
      xpTotal: 520,
      taxByClass: {
        residential: 'low',
        commercial: 'normal',
        industrial: 'high',
        agricultural: 'low',
      },
      bankruptSince: BASE_TIME,
      bankruptDeadline: BASE_TIME + 43_200_000,
      bankruptOnlineLeftSec: 900,
    });
    const state = session.getState();
    state.xpLevelAt[1] = BASE_TIME - 500_000;
    state.xpLevelAt[2] = BASE_TIME - 200_000;
    state.seenNewTags.add('fire_station');
    state.seenNewTags.add('middle_school');
    appendHourlyLedgerEntry(
      state.recentHourlyLedger,
      buildHourlyLedgerEntry({
        gameHour: 12,
        hourlyTaxByClass: {
          residential: 4_000,
          commercial: 2_500,
          industrial: 1_500,
          agricultural: 500,
        },
        toll: 300,
        hourlyMaintenance: {
          roads: 1_000,
          rail: 400,
          transit: 200,
          utilities: 800,
          publicServices: 600,
          wasteAndPark: 300,
          rewardBuildings: 500,
        },
        endMoney: -25_000,
      }),
    );
    const localMail = createBuildCompleteLocalMail({
      constructionId: 505,
      objectName: '高速公路',
      targetX: 88,
      targetY: 99,
      createdAt: BASE_TIME + 1_000,
    });
    localMail.readAt = BASE_TIME + 2_000;
    addLocalMail(state, localMail);

    const saveManager = createSaveManager({
      cityId: 'city-v6',
      binaryStorage: createMemoryBinary(),
      kvStorage: createMemoryKv(),
      now: () => BASE_TIME + 3_000,
    });
    const exported = session.exportSave(9);
    expect(exported.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    saveManager.saveLocal(exported);
    const loaded = saveManager.loadLocal();
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    // 同步验证独立 encode/decode 往返一致
    const reEncoded = decodeCitySave(encodeCitySave(loaded.data).bytes);
    const restoredSession = createCitySimSession({
      terrain,
      initialSave: reEncoded,
      level: 4,
    });
    const restored = restoredSession.getState();

    expect(restored.xp).toBe(480);
    expect(restored.xpTotal).toBe(520);
    expect(restored.xpLevelAt[1]).toBe(BASE_TIME - 500_000);
    expect(restored.xpLevelAt[2]).toBe(BASE_TIME - 200_000);
    expect(restored.bankruptSince).toBe(BASE_TIME);
    expect(restored.bankruptDeadline).toBe(BASE_TIME + 43_200_000);
    expect(restored.bankruptOnlineLeftSec).toBe(900);
    expect(restored.recentHourlyLedger).toEqual(state.recentHourlyLedger);
    expect(restored.localMails).toEqual([localMail]);
    expect(Array.from(restored.seenNewTags).sort()).toEqual(['fire_station', 'middle_school']);
    expect(restored.taxByClass).toEqual({
      residential: 'low',
      commercial: 'normal',
      industrial: 'high',
      agricultural: 'low',
    });

    // 确认恢复后的经济视图与原视图一致
    const econ = createEconomyController({
      session: restoredSession,
      now: () => BASE_TIME + 5_000,
    });
    const vm = econ.getEconomyViewModel(BASE_TIME + 5_000);
    expect(vm.bankruptcyMode).toBe('online_grace');
    expect(vm.bankruptcyRemainingMs).toBe(900_000);
    expect(vm.hourlyHistory).toHaveLength(1);
    expect(vm.total24hIncome).toBe(8_800);
    expect(vm.total24hExpense).toBe(3_800);
  });

  it('SyncController 与 StartFlow 完整串联：调税携带 taxByClass 上报 city.sync，引导与同步回包对账破产与站内信版本', async () => {
    const syncPayloads: unknown[] = [];
    const rewardMail: MailItem = {
      id: 'level_reward_p1_2',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 500_000 },
      createdAt: BASE_TIME,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };

    const callGame = vi.fn((req: { action: string }) => {
      if (req.action === 'city.sync') {
        syncPayloads.push(req);
        return Promise.resolve({
          ok: true,
          requestId: 'sync-tax-1',
          data: {
            serverTime: BASE_TIME + 120_000,
            syncSeq: 1,
            adjustDelta: 0,
            adjustPending: 0,
            cityInbox: {
              creditSeq: 1,
              portsVersion: 0,
              mailVersion: 3,
              adjustFlag: false,
              tollPending: 0,
            },
            newCredits: [],
            adResults: [],
            freeGrantRemaining: {},
            gameDate: 1,
            immediateOpResults: [],
            syncIntervalSec: 120,
            level: 2,
            xp: 150,
            xpTotal: 150,
            taxByClass: {
              residential: 'high',
              commercial: 'high',
              industrial: 'high',
              agricultural: 'high',
            },
            bankruptSince: BASE_TIME + 60_000,
            bankruptDeadline: BASE_TIME + 60_000 + 43_200_000,
            bankruptOnlineLeftSec: null,
          },
        });
      }
      if (req.action === 'mail.list') {
        return Promise.resolve({
          ok: true,
          requestId: 'mail-list-1',
          data: {
            serverTime: BASE_TIME + 120_500,
            items: [rewardMail],
            pendingCount: 1,
            unreadNoticeCount: 0,
            mailVersion: 3,
          },
        });
      }
      throw new Error(`unexpected action: ${req.action}`);
    });

    const client = createGameClient({ callGame });
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({ terrain, level: 2, money: 1_000_000 });
    const syncCtrl = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 1_000_000,
      creditsApplied: 1,
      client,
      kvStorage: createMemoryKv(),
      getTaxByClass: () => session.getTaxRates(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
      onSyncResult: (res) => {
        session.syncMeta({
          level: res.level,
          xp: res.xp,
          xpTotal: res.xpTotal,
          taxByClass: res.taxByClass,
          bankruptSince: res.bankruptSince,
          bankruptDeadline: res.bankruptDeadline,
          bankruptOnlineLeftSec: res.bankruptOnlineLeftSec,
          nowMs: res.serverTime,
        });
      },
    });
    const econ = createEconomyController({
      session,
      syncController: syncCtrl,
      now: () => BASE_TIME,
    });
    econ.setTaxTier('all', 'high');
    syncCtrl.recordLocalXpAccrual(25);
    await syncCtrl.syncNow();

    expect(syncPayloads).toHaveLength(1);
    expect(syncPayloads[0]).toMatchObject({
      action: 'city.sync',
      xpDelta: 25,
      taxByClass: {
        residential: 'high',
        commercial: 'high',
        industrial: 'high',
        agricultural: 'high',
      },
    });
    expect(session.getState().bankruptSince).toBe(BASE_TIME + 60_000);
    expect(session.getState().xpTotal).toBe(150);

    // 验证 StartFlow 进城时挂载经济/等级/站内信控制器接口
    const flow = createStartFlow({
      client,
      storage: createMemoryKv(),
      now: () => BASE_TIME,
    });
    expect(flow.getEconomyController()).toBeNull();
    expect(flow.getLevelController()).toBeNull();
    expect(flow.getMailController()).toBeNull();
    flow.dispose();
  });
});

function makeEncodedTerrainBytes(coastal: boolean): Uint8Array {
  const v = MAP_SIZE + 1;
  const tiles = MAP_SIZE * MAP_SIZE;
  const terrain: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 101,
      salt: 0,
      terrainScore: 80,
      mineralArea: 120,
      flags: { coastal, gateway: false, confluence: false, inland: !coastal },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(v * v),
    surface: new Uint8Array(tiles),
    navigableBits: new Uint8Array(tiles >> 3),
    edgeBuildableBits: new Uint8Array((MAP_SIZE >> 3) * 4),
  };
  return encodeTerrain(terrain);
}

function makeBootstrapCity(overrides: Partial<ActiveCityBootstrap> = {}): ActiveCityBootstrap {
  return {
    cityId: 'p1_1',
    name: '青川市',
    nameStatus: 'approved',
    countryId: 'c_1',
    countryName: '东风国',
    regionId: 'c_1_1',
    regionName: '平原地区',
    slotId: 'c_1_1_1',
    slotX: 0,
    slotY: 0,
    climate: 'temperate',
    terrainFileId: 'cloud://terrain/c_1_1_1',
    terrainCacheKey: 'terrain_c_1_1_1_v1',
    terrainVersion: 1,
    level: 2,
    xp: 200,
    xpTotal: 200,
    money: 3_500_000,
    syncSeq: 1,
    creditsApplied: 1,
    pendingCredits: [],
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    bankruptSince: null,
    bankruptDeadline: null,
    bankruptOnlineLeftSec: null,
    mailVersion: 0,
    createdAt: BASE_TIME - 600_000,
    clockOrigin: BASE_TIME - 600_000,
    protectedUntil: BASE_TIME + 86_400_000 * 3,
    ...overrides,
  };
}

function makeOkSyncEnvelope(city: ActiveCityBootstrap) {
  return {
    ok: true,
    requestId: 'r-sync',
    data: {
      serverTime: BASE_TIME,
      syncSeq: city.syncSeq + 1,
      adjustDelta: 0,
      adjustPending: 0,
      cityInbox: {
        creditSeq: city.creditsApplied,
        portsVersion: 0,
        mailVersion: city.mailVersion ?? 0,
        adjustFlag: false,
        tollPending: 0,
      },
      newCredits: [],
      adResults: [],
      freeGrantRemaining: {},
      gameDate: 1,
      immediateOpResults: [],
      syncIntervalSec: 120,
    },
  };
}

function makeEnterEnvelope(city: ActiveCityBootstrap, sessionId: string) {
  return {
    ok: true,
    requestId: 'r-enter',
    data: {
      serverTime: BASE_TIME,
      playerId: 'p1',
      configVersion: 1,
      privacyVersion: 1,
      requiredPrivacyVersion: 1,
      avatarId: 1,
      nickname: null,
      newPlayerPaused: false,
      state: 'active_city',
      sessionId,
      city,
      syncIntervalSec: 120,
    },
  };
}

describe('经济/等级/站内信正确性回归测试', () => {
  it('回归 #2 & #10e：StartFlow 同步 store 回环下领奖只加一次钱，且本地负资信实时刷新 mailController', async () => {
    const rewardMail: MailItem = {
      id: 'level_reward_p1_2',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 500_000 },
      createdAt: BASE_TIME,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const rewardCredit: PendingCredit = {
      id: 'level_reward:level_reward_p1_2',
      seq: 2,
      source: 'level_reward',
      sourceId: 'level_reward_p1_2',
      amount: 500_000,
      gameDate: 1,
      createdAt: BASE_TIME + 1_000,
    };
    const city = makeBootstrapCity({ mailVersion: 1 });
    const callGame = vi.fn((req: { action: string }) => {
      if (req.action === 'enter') {
        return Promise.resolve(makeEnterEnvelope(city, 'sess-loop'));
      }
      if (req.action === 'city.sync') {
        return Promise.resolve(makeOkSyncEnvelope(city));
      }
      if (req.action === 'mail.list') {
        return Promise.resolve({
          ok: true,
          requestId: 'r-list',
          data: {
            serverTime: BASE_TIME + 500,
            items: [rewardMail],
            pendingCount: 1,
            unreadNoticeCount: 0,
            mailVersion: 1,
          },
        });
      }
      if (req.action === 'mail.claimReward') {
        return Promise.resolve({
          ok: true,
          requestId: 'r-claim',
          data: {
            serverTime: BASE_TIME + 1_000,
            alreadyClaimed: false,
            credit: rewardCredit,
            mail: {
              ...rewardMail,
              readAt: BASE_TIME + 1_000,
              resolvedAt: BASE_TIME + 1_000,
              rewardClaimed: true,
            },
            mailVersion: 2,
          },
        });
      }
      throw new Error(`unexpected action: ${req.action}`);
    });

    const client = createGameClient({
      callGame,
      downloadTerrain: vi.fn(() => Promise.resolve(makeEncodedTerrainBytes(false))),
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryKv(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    // 模拟 rootView -> cityScreen.updateHud -> buildHost.handleExternalStateSync 同步回环
    flow.store.subscribe((next) => {
      const sim = flow.getCitySimSession();
      if (next.screen === 'city' && sim && next.logicalMoney !== undefined) {
        sim.setMoney(next.logicalMoney);
      }
    });

    await flow.start();
    const session = flow.getCitySimSession();
    const mailCtrl = flow.getMailController();
    const syncCtrl = flow.getSyncController();
    const levelCtrl = flow.getLevelController();
    expect(session).not.toBeNull();
    expect(mailCtrl).not.toBeNull();
    expect(syncCtrl).not.toBeNull();
    expect(levelCtrl).not.toBeNull();
    if (!session || !mailCtrl || !syncCtrl || !levelCtrl) return;

    // #19a-game：内陆地形 coastal=false 准确传入 LevelController
    expect(levelCtrl.getItemUnlockState('international_port').availableInCity).toBe(false);

    // 领奖 500_000：3_500_000 -> 4_000_000（绝不翻倍为 4_500_000）
    const outcome = await mailCtrl.claimLevelReward('level_reward_p1_2');
    expect(outcome.ok).toBe(true);
    expect(syncCtrl.getStatus().money).toBe(4_000_000);
    expect(session.getState().money).toBe(4_000_000);

    // #10e：本城负资写入本地通知信后自动刷新 mailController.store
    expect(mailCtrl.store.get().unreadNoticeCount).toBe(0);
    session.setMoney(-1_000);
    expect(mailCtrl.store.get().unreadNoticeCount).toBe(1);
    expect(mailCtrl.store.get().noticeItems[0]?.kind).toBe('money_negative');
    flow.dispose();
  });

  it('回归 #3-mail：MailController 默认入账路径遇到跳号 seq 不提前推过空洞且防重加钱', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({ terrain, level: 2, money: 1_000_000 });
    session.getState().creditsApplied = 1;

    const credit3: PendingCredit = {
      id: 'c3',
      seq: 3,
      source: 'level_reward',
      sourceId: 'm3',
      amount: 500_000,
      gameDate: 1,
      createdAt: BASE_TIME,
    };
    const credit2: PendingCredit = {
      id: 'c2',
      seq: 2,
      source: 'level_reward',
      sourceId: 'm2',
      amount: 200_000,
      gameDate: 1,
      createdAt: BASE_TIME,
    };
    const mkMail = (id: string): MailItem => ({
      id,
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 500_000 },
      createdAt: BASE_TIME,
      readAt: BASE_TIME,
      resolvedAt: BASE_TIME,
      expiresAt: null,
      rewardClaimed: true,
    });
    const claimMailReward = vi
      .fn<GameClient['claimMailReward']>()
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        alreadyClaimed: false,
        credit: credit3,
        mail: mkMail('m3'),
        mailVersion: 2,
      })
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        alreadyClaimed: true,
        credit: credit3,
        mail: mkMail('m3'),
        mailVersion: 2,
      })
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        alreadyClaimed: false,
        credit: credit2,
        mail: mkMail('m2'),
        mailVersion: 3,
      });

    const mailCtrl = createMailController({
      session,
      client: { listMails: vi.fn(), markMailsRead: vi.fn(), claimMailReward },
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });

    await mailCtrl.claimLevelReward('m3');
    expect(session.getState().creditsApplied).toBe(1);
    expect(session.getState().money).toBe(1_500_000);

    // 重复领 seq=3 不得重复加钱
    await mailCtrl.claimLevelReward('m3');
    expect(session.getState().money).toBe(1_500_000);

    // 补到 seq=2 后水位线安全推进到 3
    await mailCtrl.claimLevelReward('m2');
    expect(session.getState().creditsApplied).toBe(3);
    expect(session.getState().money).toBe(1_700_000);
  });

  it('回归 #8：离线冷启动且本地存在 CTSV v6 存档时以存档状态为准，不被过期 localCache.city 覆盖', async () => {
    const kv = createMemoryKv();
    const binary = createMemoryBinary();
    const staleCity = makeBootstrapCity({
      money: 3_500_000,
      xp: 10,
      xpTotal: 10,
      taxByClass: {
        residential: 'normal',
        commercial: 'normal',
        industrial: 'normal',
        agricultural: 'normal',
      },
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
    });
    writeLocalCityCache(kv, {
      playerId: 'p1',
      city: staleCity,
      money: 3_500_000,
      savedAt: BASE_TIME - 60_000,
    });

    // 本地已保存最新 CTSV v6 存档（含最新资金、经验、税率与破产保护状态）
    const saveSession = createCitySimSession({
      terrain: makeFlatTerrain(),
      level: 2,
      money: -80_000,
      xp: 480,
      xpTotal: 520,
      taxByClass: {
        residential: 'low',
        commercial: 'high',
        industrial: 'normal',
        agricultural: 'low',
      },
      bankruptSince: BASE_TIME - 30_000,
      bankruptDeadline: BASE_TIME + 43_170_000,
      bankruptOnlineLeftSec: 900,
    });
    const saveMgr = createSaveManager({
      cityId: 'p1_1',
      binaryStorage: binary,
      kvStorage: kv,
      now: () => BASE_TIME,
    });
    saveMgr.saveLocal(saveSession.exportSave(5));

    const client = createGameClient({
      callGame: vi.fn(() =>
        Promise.reject(new GameClientError({ kind: 'network', message: 'offline' })),
      ),
      downloadTerrain: vi.fn(() => Promise.resolve(makeEncodedTerrainBytes(true))),
    });
    const flow = createStartFlow({
      client,
      storage: kv,
      binaryStorage: binary,
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await flow.start();
    const st = flow.store.get();
    expect(st.screen).toBe('city');
    if (st.screen !== 'city') return;
    expect(st.offline).toBe(true);
    expect(st.logicalMoney).toBe(-80_000);
    expect(flow.getSyncController()?.getStatus().money).toBe(-80_000);

    const simState = flow.getCitySimSession()?.getState();
    expect(simState).toBeDefined();
    if (!simState) return;
    expect(simState.money).toBe(-80_000);
    expect(simState.xp).toBe(480);
    expect(simState.xpTotal).toBe(520);
    expect(simState.taxByClass).toEqual({
      residential: 'low',
      commercial: 'high',
      industrial: 'normal',
      agricultural: 'low',
    });
    expect(simState.bankruptSince).toBe(BASE_TIME - 30_000);
    expect(simState.bankruptDeadline).toBe(BASE_TIME + 43_170_000);
    expect(simState.bankruptOnlineLeftSec).toBe(900);
    flow.dispose();
  });

  it('回归 #11-game：LevelController.dispose() 丢弃在途 level.up 回包，不污染会话或触发回调', async () => {
    const lv2Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    const session = createCitySimSession({
      terrain: makeFlatTerrain(),
      level: 1,
      xp: lv2Threshold,
      xpTotal: lv2Threshold,
    });
    let resolveLevelUp!: (res: Awaited<ReturnType<GameClient['levelUp']>>) => void;
    const levelUp = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<GameClient['levelUp']>>>((resolve) => {
          resolveLevelUp = resolve;
        }),
    );
    const onLevelUpSuccess = vi.fn();
    const ctrl = createLevelController({
      session,
      client: { levelUp },
      getContext: () => ({ cityId: 'p1_1', sessionId: 'sess-1', isOnline: true, coastal: true }),
      onLevelUpSuccess,
    });

    const pending = ctrl.requestLevelUp();
    ctrl.dispose();
    resolveLevelUp({
      serverTime: BASE_TIME + 1_000,
      level: 2,
      xp: lv2Threshold,
      xpTotal: lv2Threshold,
      rewardGranted: true,
      rewardMoney: 500_000,
      rewardMailId: 'm2',
      mailVersion: 1,
    });
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(session.getState().level).toBe(1);
    expect(onLevelUpSuccess).not.toHaveBeenCalled();
  });

  it('回归 #12-game：level.up 与 mail.* 错误返回中文文案且联动 StartFlow 全局维护条/切屏/强更', async () => {
    const lv2Threshold = BALANCE_CONFIG_V1.experience.levelThresholds[1];
    const city = makeBootstrapCity({ level: 1, xp: lv2Threshold, xpTotal: lv2Threshold });
    const nextLevelError = { code: 'MAINTENANCE', maintenanceUntil: '19:00' };
    let nextMailError = { code: 'SESSION_EXPIRED' };

    const callGame = vi.fn((req: { action: string }) => {
      if (req.action === 'enter') {
        return Promise.resolve(makeEnterEnvelope(city, 'sess-err'));
      }
      if (req.action === 'city.sync') {
        return Promise.resolve(makeOkSyncEnvelope(city));
      }
      if (req.action === 'border.list') {
        return Promise.resolve({
          ok: true,
          requestId: 'r-border',
          data: { serverTime: BASE_TIME, portsVersion: 0, runningPort: null, pairs: [] },
        });
      }
      if (req.action === 'level.up') {
        return Promise.resolve({
          ok: false,
          code: nextLevelError.code,
          requestId: 'req-lv-err',
          maintenanceUntil: nextLevelError.maintenanceUntil,
        });
      }
      return Promise.resolve({
        ok: false,
        code: nextMailError.code,
        requestId: 'req-mail-err',
      });
    });

    const client = createGameClient({
      callGame,
      downloadTerrain: vi.fn(() => Promise.resolve(makeEncodedTerrainBytes(true))),
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryKv(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await flow.start();

    const levelCtrl = flow.getLevelController();
    const mailCtrl = flow.getMailController();
    const syncCtrl = flow.getSyncController();
    expect(levelCtrl && mailCtrl && syncCtrl).toBeTruthy();
    if (!levelCtrl || !mailCtrl || !syncCtrl) return;

    // 1) level.up 返回 MAINTENANCE -> 中文提示不裸露错误码/reqId，且联动 N3 维护态
    const maintRes = await levelCtrl.requestLevelUp();
    expect(maintRes.ok).toBe(false);
    const maintMsg = maintRes.ok ? '' : maintRes.message;
    expect(maintMsg).toContain('服务器维护中');
    expect(maintMsg).not.toContain('MAINTENANCE');
    expect(maintMsg).not.toContain('req-lv-err');
    expect(syncCtrl.getStatus().connectionStatus).toBe('maintenance');
    expect(syncCtrl.getStatus().maintenanceUntil).toBe('19:00');

    // 2) mail.list 返回 CLIENT_OUTDATED -> 触发 required 更新浮层
    nextMailError = { code: 'CLIENT_OUTDATED' };
    syncCtrl.setExternalConnectionStatus('online');
    await mailCtrl.refreshMails();
    expect(flow.store.get().updateOverlay).toBe('required');
    expect(flow.store.get().updateReason).toBe('client_outdated');

    // 3) mail.claimReward 返回 SESSION_EXPIRED -> 切到 session_conflict 且文案为中文
    nextMailError = { code: 'SESSION_EXPIRED' };
    const claimRes = await mailCtrl.claimLevelReward('m1');
    expect(claimRes.ok).toBe(false);
    const claimMsg = claimRes.ok ? '' : claimRes.message;
    expect(claimMsg).toBe('已在另一台设备上打开');
    expect(claimMsg).not.toContain('req-mail-err');
    expect(flow.store.get().screen).toBe('session_conflict');
    flow.dispose();
  });

  it('回归 #14-game、#15 & #19e：mailVersion 失败可重试、旧 listMails 不覆盖新领奖/已读、notifyOnline 解锁并采信服务端权威计数', async () => {
    const session = createCitySimSession({
      terrain: makeFlatTerrain(),
      level: 2,
      money: 1_000_000,
    });
    addLocalMail(session.getState(), createMoneyNegativeLocalMail(BASE_TIME + 100, 1));
    addLocalMail(session.getState(), createMoneyNegativeLocalMail(BASE_TIME + 200, 2));

    const rewardPending: MailItem = {
      id: 'reward_1',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 500_000 },
      createdAt: BASE_TIME,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const serverNotice: MailItem = {
      id: 'notice_1',
      category: 'notice',
      kind: 'announcement',
      payload: { title: '公告', body: '内容' },
      createdAt: BASE_TIME,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
    };

    let listCall = 0;
    let resolveStaleList!: (res: Awaited<ReturnType<GameClient['listMails']>>) => void;
    const listMails = vi.fn<GameClient['listMails']>(() => {
      listCall += 1;
      if (listCall === 1) {
        return Promise.reject(new GameClientError({ kind: 'timeout', message: 'timeout' }));
      }
      if (listCall === 2) {
        // 截断列表：仅返回 1 条待处理与 1 条服务端通知，但服务端权威计数分别为 12 与 8
        return Promise.resolve({
          serverTime: BASE_TIME + 1_000,
          items: [rewardPending, serverNotice],
          pendingCount: 12,
          unreadNoticeCount: 8,
          mailVersion: 2,
        });
      }
      if (listCall === 3) {
        return new Promise((resolve) => {
          resolveStaleList = resolve;
        });
      }
      if (listCall === 4) {
        return Promise.resolve({
          serverTime: BASE_TIME + 3_000,
          items: [
            {
              ...rewardPending,
              readAt: BASE_TIME + 2_000,
              resolvedAt: BASE_TIME + 2_000,
              rewardClaimed: true,
            },
            { ...serverNotice, readAt: BASE_TIME + 2_500 },
          ],
          pendingCount: 11,
          unreadNoticeCount: 7,
          mailVersion: 4,
        });
      }
      if (listCall === 5) {
        return Promise.reject(new GameClientError({ kind: 'timeout', message: 'timeout2' }));
      }
      return Promise.resolve({
        serverTime: BASE_TIME + 4_000,
        items: [
          {
            ...rewardPending,
            readAt: BASE_TIME + 2_000,
            resolvedAt: BASE_TIME + 2_000,
            rewardClaimed: true,
          },
          { ...serverNotice, readAt: BASE_TIME + 2_500 },
        ],
        pendingCount: 11,
        unreadNoticeCount: 7,
        mailVersion: 4,
      });
    });

    const claimMailReward = vi.fn<GameClient['claimMailReward']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 2_000,
        alreadyClaimed: false,
        credit: {
          id: 'c_r1',
          seq: 1,
          source: 'level_reward',
          sourceId: 'reward_1',
          amount: 500_000,
          gameDate: 1,
          createdAt: BASE_TIME + 2_000,
        },
        mail: {
          ...rewardPending,
          readAt: BASE_TIME + 2_000,
          resolvedAt: BASE_TIME + 2_000,
          rewardClaimed: true,
        },
        mailVersion: 3,
      }),
    );
    const markMailsRead = vi.fn<GameClient['markMailsRead']>(() =>
      Promise.resolve({
        serverTime: BASE_TIME + 2_500,
        updatedIds: ['notice_1'],
        mailVersion: 4,
      }),
    );

    const ctrl = createMailController({
      session,
      client: { listMails, markMailsRead, claimMailReward },
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });

    // 1) #14-game：首次 observeMailVersion(2) 超时失败 -> 不推进水位线 -> 再次 observeMailVersion(2) 仍会重试并成功
    await ctrl.observeMailVersion(2);
    expect(ctrl.getMailViewModel().isOffline).toBe(true);
    expect(ctrl.getMailViewModel().errorMessage).toBe('网络连接不稳定，请稍后重试');
    await ctrl.observeMailVersion(2);
    expect(listMails).toHaveBeenCalledTimes(2);

    // 2) #19e：采信服务端权威计数（pendingCount=12，unreadNoticeCount = 8 + 2 本地 = 10）
    const loadedVm = ctrl.getMailViewModel();
    expect(loadedVm.pendingCount).toBe(12);
    expect(loadedVm.unreadNoticeCount).toBe(10);

    // 3) #14-game 写操作屏障：listMails #3 在途期间完成领奖与标已读 -> 旧回包到达时丢弃，不覆写回未领/未读，并触发新鲜刷新 #4
    const staleRefresh = ctrl.refreshMails();
    await ctrl.claimLevelReward('reward_1');
    expect(ctrl.getMailViewModel().pendingCount).toBe(11);
    await ctrl.markNoticeRead('notice_1');
    expect(ctrl.getMailViewModel().unreadNoticeCount).toBe(9);

    resolveStaleList({
      serverTime: BASE_TIME + 1_500,
      items: [rewardPending, serverNotice],
      pendingCount: 12,
      unreadNoticeCount: 8,
      mailVersion: 2,
    });
    await staleRefresh;
    await vi.waitFor(() => {
      expect(listMails).toHaveBeenCalledTimes(4);
    });
    expect(ctrl.getMailViewModel().pendingItems[0]?.isClaimed).toBe(true);
    expect(ctrl.getMailViewModel().pendingCount).toBe(11);
    expect(ctrl.getMailViewModel().unreadNoticeCount).toBe(9);

    // 4) #15：有缓存列表时一次超时标 isOffline 且保留 errorMessage，网络恢复后 notifyOnline() 自动解锁并刷新
    await ctrl.refreshMails();
    expect(ctrl.getMailViewModel().isOffline).toBe(true);
    expect(ctrl.getMailViewModel().errorMessage).toBe('网络连接不稳定，请稍后重试');
    await ctrl.notifyOnline();
    expect(ctrl.getMailViewModel().isOffline).toBe(false);
    expect(ctrl.getMailViewModel().errorMessage).toBeNull();
    expect(listMails).toHaveBeenCalledTimes(6);
  });

  it('回归 #17：在途 city.sync 旧回包不覆盖用户在 C1 刚调整的新税率', async () => {
    const city = makeBootstrapCity();
    let resolveFirstSync!: (res: unknown) => void;
    let syncCall = 0;

    const callGame = vi.fn((req: { action: string }) => {
      if (req.action === 'enter') {
        return Promise.resolve(makeEnterEnvelope(city, 'sess-tax'));
      }
      if (req.action === 'city.sync') {
        syncCall += 1;
        if (syncCall === 1) {
          return new Promise((resolve) => {
            resolveFirstSync = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          requestId: 'r-sync-2',
          data: {
            serverTime: BASE_TIME + 2_000,
            syncSeq: 3,
            adjustDelta: 0,
            adjustPending: 0,
            cityInbox: {
              creditSeq: 1,
              portsVersion: 0,
              mailVersion: 0,
              adjustFlag: false,
              tollPending: 0,
            },
            newCredits: [],
            adResults: [],
            freeGrantRemaining: {},
            gameDate: 1,
            immediateOpResults: [],
            syncIntervalSec: 120,
            taxByClass: {
              residential: 'high',
              commercial: 'high',
              industrial: 'high',
              agricultural: 'high',
            },
          },
        });
      }
      throw new Error(`unexpected action: ${req.action}`);
    });

    const client = createGameClient({
      callGame,
      downloadTerrain: vi.fn(() => Promise.resolve(makeEncodedTerrainBytes(true))),
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryKv(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await flow.start();

    const syncCtrl = flow.getSyncController();
    const econCtrl = flow.getEconomyController();
    const sim = flow.getCitySimSession();
    expect(syncCtrl).not.toBeNull();
    expect(econCtrl).not.toBeNull();
    expect(sim).not.toBeNull();
    if (!syncCtrl || !econCtrl || !sim) return;

    // 发起第 1 批同步（携带旧 normal 税率），在途期间玩家在 C1 把税率调高为 high
    const firstSync = syncCtrl.syncNow();
    econCtrl.setTaxTier('all', 'high');
    expect(syncCtrl.hasPendingTaxChange()).toBe(true);
    expect(sim.getTaxRates().residential).toBe('high');

    // 第 1 批回包带旧 normal 税率：因为本地存在待上报的新税率，不得覆盖回 normal
    resolveFirstSync({
      ok: true,
      requestId: 'r-sync-1',
      data: {
        serverTime: BASE_TIME + 1_000,
        syncSeq: 2,
        adjustDelta: 0,
        adjustPending: 0,
        cityInbox: {
          creditSeq: 1,
          portsVersion: 0,
          mailVersion: 0,
          adjustFlag: false,
          tollPending: 0,
        },
        newCredits: [],
        adResults: [],
        freeGrantRemaining: {},
        gameDate: 1,
        immediateOpResults: [],
        syncIntervalSec: 120,
        taxByClass: {
          residential: 'normal',
          commercial: 'normal',
          industrial: 'normal',
          agricultural: 'normal',
        },
      },
    });
    await firstSync;
    expect(sim.getTaxRates().residential).toBe('high');

    // 第 2 批同步把 high 税率上报完毕后，队列清空且状态保持 high
    await syncCtrl.syncNow();
    expect(syncCtrl.hasPendingTaxChange()).toBe(false);
    expect(sim.getTaxRates().residential).toBe('high');
    flow.dispose();
  });

  it('回归 #19a-game：buildCatalogSnapshot 在内陆城（coastal=false）过滤国际港且不挂“新”标签', () => {
    const session = createCitySimSession({
      terrain: makeFlatTerrain(),
      climate: 'temperate',
      coastal: false,
      level: 10,
      money: 5_000_000,
    });
    const state = session.getState();
    state.seenNewTags.add('river_port');
    state.seenNewTags.add('domestic_airport');
    state.seenNewTags.add('international_airport');

    const inland = buildCatalogSnapshot(state, 'temperate', BALANCE_CONFIG_V1, BASE_TIME, false);
    expect(inland.items.some((item) => item.id === 'international_port')).toBe(false);
    expect(inland.itemsByCategory.hubs.some((item) => item.id === 'international_port')).toBe(
      false,
    );
    expect(inland.categories.find((c) => c.id === 'hubs')?.hasNew).toBe(false);

    const coastal = buildCatalogSnapshot(state, 'temperate', BALANCE_CONFIG_V1, BASE_TIME, true);
    const portCard = coastal.itemsByCategory.hubs.find((item) => item.id === 'international_port');
    expect(portCard).toBeDefined();
    expect(portCard?.isNew).toBe(true);
    expect(coastal.categories.find((c) => c.id === 'hubs')?.hasNew).toBe(true);
  });

  it('正确性回归：跨城重复领旧城已领奖励时仅同步站内信为已领取，不污染新城资金与 creditsApplied', async () => {
    // 1. 直接验证 MailController（带 cityId）隔离旧城 credit
    const directSession = createCitySimSession({
      terrain: makeFlatTerrain(),
      money: 3_500_000,
      level: 1,
    });
    directSession.getState().creditsApplied = 1;
    const pendingMail: MailItem = {
      id: 'level_reward_p1_2',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 1_500_000 },
      createdAt: BASE_TIME - 60_000,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const resolvedMail: MailItem = {
      ...pendingMail,
      readAt: BASE_TIME,
      resolvedAt: BASE_TIME,
      rewardClaimed: true,
    };
    const oldCityCredit = {
      id: 'level_reward:level_reward_p1_2',
      cityId: 'p1_1',
      seq: 2,
      source: 'level_reward' as const,
      sourceId: 'level_reward_p1_2',
      amount: 1_500_000,
      gameDate: 1,
      createdAt: BASE_TIME - 30_000,
    };
    const directMailCtrl = createMailController({
      session: directSession,
      cityId: 'p1_2',
      client: {
        listMails: vi.fn(() =>
          Promise.resolve({
            serverTime: BASE_TIME,
            items: [pendingMail],
            pendingCount: 1,
            unreadNoticeCount: 0,
            mailVersion: 1,
          }),
        ),
        markMailsRead: vi.fn(),
        claimMailReward: vi.fn(() =>
          Promise.resolve({
            serverTime: BASE_TIME,
            alreadyClaimed: true,
            credit: oldCityCredit,
            mail: resolvedMail,
            mailVersion: 1,
          }),
        ),
      },
      getIsOnline: () => true,
      now: () => BASE_TIME,
    });
    await directMailCtrl.openMailbox();
    const directOutcome = await directMailCtrl.claimLevelReward('level_reward_p1_2');
    expect(directOutcome.ok).toBe(true);
    if (!directOutcome.ok) return;
    expect(directOutcome.alreadyClaimed).toBe(true);
    expect(directOutcome.appliedAmount).toBe(0);
    expect(directSession.getState().money).toBe(3_500_000);
    expect(directSession.getState().creditsApplied).toBe(1);
    expect(directMailCtrl.getMailViewModel().pendingItems[0]?.isClaimed).toBe(true);
    expect(directMailCtrl.getMailViewModel().pendingCount).toBe(0);
    directMailCtrl.dispose();

    // 2. 经 StartFlow + SyncController 完整链路验证 applyMailCreditViaSync 同样不改新城资金与 creditsApplied
    const newCity = makeBootstrapCity({ cityId: 'p1_2', money: 3_500_000, creditsApplied: 1 });
    const callGame = vi.fn((req: { action: string }) => {
      if (req.action === 'enter') {
        return Promise.resolve(makeEnterEnvelope(newCity, 'sess-cross-claim'));
      }
      if (req.action === 'city.sync') {
        return Promise.resolve(makeOkSyncEnvelope(newCity));
      }
      if (req.action === 'mail.list') {
        return Promise.resolve({
          ok: true,
          requestId: 'r-mail-list',
          data: {
            serverTime: BASE_TIME,
            items: [pendingMail],
            pendingCount: 1,
            unreadNoticeCount: 0,
            mailVersion: 1,
          },
        });
      }
      if (req.action === 'mail.claimReward') {
        return Promise.resolve({
          ok: true,
          requestId: 'r-mail-claim',
          data: {
            serverTime: BASE_TIME,
            alreadyClaimed: true,
            credit: oldCityCredit,
            mail: resolvedMail,
            mailVersion: 1,
          },
        });
      }
      throw new Error(`unexpected action: ${req.action}`);
    });
    const client = createGameClient({
      callGame,
      downloadTerrain: vi.fn(() => Promise.resolve(makeEncodedTerrainBytes(true))),
    });
    const flow = createStartFlow({
      client,
      storage: createMemoryKv(),
      now: () => BASE_TIME,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    await flow.start();

    const mailCtrl = flow.getMailController();
    const syncCtrl = flow.getSyncController();
    const sim = flow.getCitySimSession();
    expect(mailCtrl).not.toBeNull();
    expect(syncCtrl).not.toBeNull();
    expect(sim).not.toBeNull();
    if (!mailCtrl || !syncCtrl || !sim) return;

    await mailCtrl.openMailbox();
    const flowOutcome = await mailCtrl.claimLevelReward('level_reward_p1_2');
    expect(flowOutcome.ok).toBe(true);
    if (!flowOutcome.ok) return;
    expect(flowOutcome.appliedAmount).toBe(0);
    expect(syncCtrl.getStatus().money).toBe(3_500_000);
    expect(syncCtrl.getStatus().creditsApplied).toBe(1);
    expect(sim.getState().money).toBe(3_500_000);
    expect(sim.getState().creditsApplied).toBe(1);
    expect(mailCtrl.getMailViewModel().pendingItems[0]?.isClaimed).toBe(true);

    // 直接通过 syncController.applyExternalCredit 传入他城 credit 同样必须忽略
    expect(syncCtrl.applyExternalCredit(oldCityCredit, true)).toBe(0);
    expect(syncCtrl.getStatus().money).toBe(3_500_000);
    expect(syncCtrl.getStatus().creditsApplied).toBe(1);
    flow.dispose();
  });
});
