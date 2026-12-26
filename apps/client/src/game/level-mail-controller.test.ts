import type { MailItem, PendingCredit } from '@city-link/protocol';
import {
  addLocalMail,
  appendHourlyLedgerEntry,
  BALANCE_CONFIG_V1,
  buildHourlyLedgerEntry,
  decodeCitySave,
  encodeCitySave,
  encodeTerrainSurfaceByte,
  SIM_MAP_SIZE,
  type SimTerrainView,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createGameClient, type GameClient } from '../net/game-client';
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
import { createStartFlow } from './start-flow';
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

    // 2) 联网升到 2 级（第一座城首次发奖）：仪式解锁排除内河码头（showInRitual=false），且 2 级不生成“新”标签
    isOnline = true;
    const lv2Outcome = await ctrl.requestLevelUp();
    expect(lv2Outcome.ok).toBe(true);
    if (!lv2Outcome.ok) return;
    expect(lv2Outcome.level).toBe(2);
    expect(lv2Outcome.rewardGranted).toBe(true);
    expect(lv2Outcome.rewardMailId).toBe('level_reward_p1_2');
    expect(lv2Outcome.ritualUnlocks.some((item) => item.id === 'four_lane')).toBe(true);
    expect(lv2Outcome.ritualUnlocks.some((item) => item.id === 'riverPort')).toBe(false);
    expect(lv2Outcome.newUnseenTags).toEqual([]);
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
    expect(exported.header.schemaVersion).toBe(6);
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
