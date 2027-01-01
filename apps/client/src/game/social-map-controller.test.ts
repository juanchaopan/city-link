import {
  type CityVisitResult,
  type FriendSummary,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  type WorldCountryMapResult,
  type WorldRegionMapResult,
} from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import {
  buildVisitSnapshotFromSave,
  createInitialCitySave,
  encodeVisitSnapshot,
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
import { createGameClient, GameClientError } from '../net/game-client';
import {
  createSocialMapController,
  formatFriendCooldownLabel,
  formatInviteRemainingTime,
  MAX_FRIEND_PREVIEW_CACHE_ENTRIES,
  type SocialMapClient,
} from './social-map-controller';
import { createStartFlow, type StartFlowStorage } from './start-flow';

const BASE_TIME = 1_700_000_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeEncodedTerrain(seed = 11): Uint8Array {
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
      seed,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(v * v),
    surface: new Uint8Array(tiles),
    navigableBits: new Uint8Array(tiles >> 3),
    edgeBuildableBits: new Uint8Array((MAP_SIZE >> 3) * 4),
  };
  return encodeTerrain(terrain);
}

function makeEncodedSnapshot(level = 4): Uint8Array {
  const save = createInitialCitySave();
  const snap = buildVisitSnapshotFromSave(save, { level, climate: 'temperate' });
  return encodeVisitSnapshot(snap);
}

const TERRAIN_BYTES = makeEncodedTerrain(31);
const SNAPSHOT_BYTES = makeEncodedSnapshot(5);

function makeFriend(overrides: Partial<FriendSummary> = {}): FriendSummary {
  return {
    playerId: 'p-friend-1',
    nickname: '松江规划师',
    avatarId: 5,
    currentCity: {
      cityId: 'c-friend-cur',
      name: '松江城',
      nameStatus: 'approved',
      level: 5,
      population: 12_000,
      regionId: 'c_1_1',
      regionName: '青川地区',
      climate: 'temperate',
      syncSeq: 7,
      hasVisitSnapshot: true,
      terrainFileId: 'memory://terrain/friend_cur.bin.gz',
      terrainCacheKey: 't_friend_cur',
      terrainVersion: 1,
    },
    historyCities: [
      {
        cityId: 'c-friend-hist',
        name: '旧松江',
        nameStatus: 'approved',
        level: 3,
        population: 4_000,
        endedAt: BASE_TIME - 10 * DAY_MS,
        endReason: 'player_ended',
        regionName: '青川地区',
        climate: 'temperate',
        syncSeq: 4,
        hasVisitSnapshot: true,
        terrainFileId: 'memory://terrain/friend_hist.bin.gz',
        terrainCacheKey: 't_friend_hist',
        terrainVersion: 1,
      },
    ],
    ...overrides,
  };
}

function makeRegionMap(overrides: Partial<WorldRegionMapResult> = {}): WorldRegionMapResult {
  const slots = Array.from({ length: 16 }, (_, idx) => {
    const x = idx % 4;
    const y = Math.floor(idx / 4);
    const slotId = `c_1_1_${String(idx + 1)}`;
    return {
      slotId,
      x,
      y,
      seq: idx + 1,
      coastal: x === 0,
      gateway: x === 3 && y === 0,
      edge: [],
      riverEdges: [],
      terrainScore: 80,
      canInvite: idx === 1 || idx === 4 || idx === 5,
      isSelf: idx === 0,
      ...(idx === 0
        ? {
            city: {
              cityId: 'c-self',
              playerId: 'p-self',
              name: '青川城',
              nameStatus: 'approved' as const,
              ownerNickname: '本城市长',
              avatarId: 1,
              level: 3,
              protectedUntil: BASE_TIME + 2 * DAY_MS,
              friendStatus: 'none' as const,
            },
          }
        : {}),
      ...(idx === 2
        ? {
            city: {
              cityId: 'c-other',
              playerId: 'p-other',
              name: '北岭城',
              nameStatus: 'approved' as const,
              ownerNickname: '北岭市长',
              avatarId: 3,
              level: 4,
              protectedUntil: 0,
              friendStatus: 'none' as const,
            },
          }
        : {}),
      ...(idx === 4
        ? {
            canInvite: false,
            inviteHold: {
              isSelf: true,
              expiresAt: BASE_TIME + 2 * DAY_MS,
              code: 'SelfHold_01',
            },
          }
        : {}),
    };
  });

  return {
    serverTime: BASE_TIME,
    region: {
      id: 'c_1_1',
      name: '青川地区',
      climate: 'temperate',
      countryId: 'c_1',
      countryName: '华夏联邦',
    },
    slots,
    crossRegionInviteSlots: [],
    links: [{ kind: 'river', fromSlotId: 'c_1_1_1', toSlotId: 'c_1_1_2' }],
    activeHoldCount: 1,
    maxHoldCount: 3,
    friends: [makeFriend()],
    ...overrides,
  };
}

function makeCountryMap(): WorldCountryMapResult {
  return {
    serverTime: BASE_TIME,
    country: { id: 'c_1', seq: 1, name: '华夏联邦' },
    regions: [
      {
        id: 'c_1_1',
        seq: 1,
        name: '青川地区',
        climate: 'temperate',
        gridX: 0,
        gridY: 0,
        cityCount: 5,
        isSelfRegion: true,
        coastalEdges: ['W'],
      },
      {
        id: 'c_1_2',
        seq: 2,
        name: '南海地区',
        climate: 'hot',
        gridX: 1,
        gridY: 0,
        cityCount: 3,
        isSelfRegion: false,
        coastalEdges: ['S'],
      },
    ],
    gateways: [
      {
        fromRegionId: 'c_1_1',
        toRegionId: 'c_1_2',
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
}

function makeVisitResult(overrides: Partial<CityVisitResult> = {}): CityVisitResult {
  return {
    serverTime: BASE_TIME,
    mode: 'full',
    cityId: 'c-friend-cur',
    playerId: 'p-friend-1',
    cityName: '松江城',
    cityNameStatus: 'approved',
    ownerNickname: '松江规划师',
    ownerAvatarId: 5,
    level: 5,
    regionId: 'c_1_1',
    regionName: '青川地区',
    climate: 'temperate',
    syncSeq: 7,
    terrainFileId: 'memory://terrain/friend_cur.bin.gz',
    terrainCacheKey: 't_friend_cur',
    terrainVersion: 1,
    friendStatus: 'accepted',
    visitSnapshotUrl: 'visit/c-friend-cur/7.bin.gz',
    ...overrides,
  };
}

function makeMockSocialClient(overrides: Partial<SocialMapClient> = {}): SocialMapClient {
  return {
    getRegionMap: vi.fn(() => Promise.resolve(makeRegionMap())),
    getCountryMap: vi.fn(() => Promise.resolve(makeCountryMap())),
    createInvite: vi.fn((targetSlotId?: string) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        code: targetSlotId === 'c_1_1_5' ? 'SelfHold_01' : 'NewInv_1234',
        targetSlotId: targetSlotId ?? 'c_1_1_2',
        expiresAt: BASE_TIME + 3 * DAY_MS,
        shareTitle: '青川城邀请你来做邻居',
        activeHoldCount: targetSlotId === 'c_1_1_5' ? 3 : 2,
        maxHoldCount: 3,
        reused: targetSlotId === 'c_1_1_5',
      }),
    ),
    requestFriend: vi.fn(() =>
      Promise.resolve({ serverTime: BASE_TIME, friendStatus: 'pending_sent' as const }),
    ),
    respondFriend: vi.fn<SocialMapClient['respondFriend']>((input) =>
      Promise.resolve({
        serverTime: BASE_TIME,
        friendStatus: input.accept ? ('accepted' as const) : ('none' as const),
        mailVersion: 5,
      }),
    ),
    listFriends: vi.fn(() => Promise.resolve({ serverTime: BASE_TIME, friends: [makeFriend()] })),
    visitCity: vi.fn<SocialMapClient['visitCity']>(({ cityId, mode }) =>
      Promise.resolve(
        makeVisitResult({
          cityId,
          mode,
          ...(mode === 'grey'
            ? {
                visitSnapshotUrl: undefined,
                trunkLines: [
                  {
                    kind: 'highway',
                    points: [
                      { x: 10, y: 0 },
                      { x: 10, y: 120 },
                    ],
                  },
                ],
              }
            : { visitSnapshotUrl: `visit/${cityId}/7.bin.gz` }),
        }),
      ),
    ),
    downloadTerrain: vi.fn(() => Promise.resolve(TERRAIN_BYTES)),
    evictTerrainCache: vi.fn(),
    downloadTempFile: vi.fn(() => Promise.resolve(SNAPSHOT_BYTES)),
    ...overrides,
  };
}

function createMemoryStorage(): StartFlowStorage {
  const data = new Map<string, string>();
  return {
    get: (k) => data.get(k) ?? null,
    set: (k, v) => {
      data.set(k, v);
    },
    remove: (k) => {
      data.delete(k);
    },
  };
}

describe('社交地图格式化纯函数', () => {
  it('formatInviteRemainingTime 与 formatFriendCooldownLabel 严格对齐设计口径', () => {
    expect(formatInviteRemainingTime(BASE_TIME + 3 * DAY_MS, BASE_TIME)).toBe('剩 3 天');
    expect(formatInviteRemainingTime(BASE_TIME + DAY_MS + 1_000, BASE_TIME)).toBe('剩 2 天');
    expect(formatInviteRemainingTime(BASE_TIME + DAY_MS, BASE_TIME)).toBe('剩 1 天');
    expect(formatInviteRemainingTime(BASE_TIME + 23 * HOUR_MS + 1, BASE_TIME)).toBe('剩 24 小时');
    expect(formatInviteRemainingTime(BASE_TIME + 2 * HOUR_MS, BASE_TIME)).toBe('剩 2 小时');
    expect(formatInviteRemainingTime(BASE_TIME + 10_000, BASE_TIME)).toBe('剩 1 小时');
    expect(formatInviteRemainingTime(BASE_TIME - 5_000, BASE_TIME)).toBe('剩 1 小时');

    expect(formatFriendCooldownLabel(7)).toBe('加好友 ⏱ 7 天');
    expect(formatFriendCooldownLabel(0.2)).toBe('加好友 ⏱ 1 天');
    expect(formatFriendCooldownLabel(0)).toBe('加好友 ⏱ 1 天');
  });
});

describe('SocialMapController 地区图、全国图、邀请与互斥浮层', () => {
  it('打开 I1 地区图不主动拉取任何好友快照，互斥维护城市气泡/留位气泡/好友浮层，并支持 I2 切换', async () => {
    const client = makeMockSocialClient();
    const ctrl = createSocialMapController({ client, getIsOnline: () => true });

    await expect(ctrl.openRegionMap()).resolves.toBe(true);
    expect(ctrl.getViewModel().activeView).toBe('region');
    expect(client.visitCity).not.toHaveBeenCalled();

    // 选中城市气泡 -> 选中已留位气泡 -> 选中好友浮层（严格互斥）
    ctrl.selectRegionCity('c_1_1_3');
    expect(ctrl.getViewModel().selection).toMatchObject({ kind: 'city', slotId: 'c_1_1_3' });

    ctrl.selectRegionHold('c_1_1_5');
    expect(ctrl.getViewModel().selection).toMatchObject({ kind: 'hold', slotId: 'c_1_1_5' });

    ctrl.selectFriend('p-friend-1');
    expect(ctrl.getViewModel().selection).toMatchObject({ kind: 'friend', playerId: 'p-friend-1' });
    // 点击好友头像后才按需拉取当前城与历史城快照
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.visitCity).toHaveBeenCalledWith({ cityId: 'c-friend-cur', mode: 'full' });
    expect(client.visitCity).toHaveBeenCalledWith({ cityId: 'c-friend-hist', mode: 'history' });
    expect(ctrl.getViewModel().friendPreviews['c-friend-cur']?.status).toBe('ready');
    expect(ctrl.getViewModel().friendPreviews['c-friend-cur']?.snapshot).not.toBeNull();

    // 切换 I2 全国地图并返回 I1
    await expect(ctrl.openCountryMap()).resolves.toBe(true);
    expect(ctrl.getViewModel().activeView).toBe('country');
    ctrl.selectCountryRegion('c_1_2');
    expect(ctrl.getViewModel().selectedCountryRegionId).toBe('c_1_2');
    ctrl.returnToRegionMap();
    expect(ctrl.getViewModel().activeView).toBe('region');
    expect(ctrl.getViewModel().selectedCountryRegionId).toBeNull();
    ctrl.dispose();
  });

  it('断网时拦截地区图、全国图、邀请、加好友、审批与参观，不发任何请求', async () => {
    const client = makeMockSocialClient();
    const ctrl = createSocialMapController({ client, getIsOnline: () => false });

    await expect(ctrl.openRegionMap()).resolves.toBe(false);
    expect(ctrl.getViewModel().regionMapOffline).toBe(true);
    await expect(ctrl.openCountryMap()).resolves.toBe(false);
    await expect(ctrl.inviteSlot('c_1_1_2')).resolves.toMatchObject({
      ok: false,
      reason: 'offline',
    });
    await expect(ctrl.sendFriendRequest('p-other')).resolves.toMatchObject({
      ok: false,
      reason: 'offline',
    });
    await expect(ctrl.respondFriendRequest('p-other', true)).resolves.toMatchObject({
      ok: false,
      reason: 'offline',
    });
    await expect(ctrl.openVisit('c-other', 'grey', 'region')).resolves.toMatchObject({
      ok: false,
      reason: 'offline',
    });

    expect(client.getRegionMap).not.toHaveBeenCalled();
    expect(client.getCountryMap).not.toHaveBeenCalled();
    expect(client.createInvite).not.toHaveBeenCalled();
    expect(client.requestFriend).not.toHaveBeenCalled();
    expect(client.respondFriend).not.toHaveBeenCalled();
    expect(client.visitCity).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('邀请创建更新槽位占位态；3/3 上限时拦截普通空位并显示 3/3，但本人已留位格仍可幂等复用再分享', async () => {
    const shareInviteCard = vi.fn((opt: { code: string; title: string }) =>
      Promise.resolve({ shared: true, query: `invite=${opt.code}` }),
    );
    const client = makeMockSocialClient({
      getRegionMap: vi.fn(() => Promise.resolve(makeRegionMap({ activeHoldCount: 2 }))),
    });
    const ctrl = createSocialMapController({
      client,
      getIsOnline: () => true,
      shareInviteCard,
    });

    await ctrl.openRegionMap();

    // 1. 正常发起第 3 个留位（服务端返回 activeHoldCount: 3）
    vi.mocked(client.createInvite).mockResolvedValueOnce({
      serverTime: BASE_TIME,
      code: 'Third_Inv_03',
      targetSlotId: 'c_1_1_2',
      expiresAt: BASE_TIME + 3 * DAY_MS,
      shareTitle: '青川城邀请你来做邻居',
      activeHoldCount: 3,
      maxHoldCount: 3,
      reused: false,
    });
    const created = await ctrl.inviteSlot('c_1_1_2');
    expect(created.ok).toBe(true);
    expect(shareInviteCard).toHaveBeenCalledWith({
      code: 'Third_Inv_03',
      title: '青川城邀请你来做邻居',
    });
    const slot2 = ctrl.getViewModel().regionMap?.slots.find((s) => s.slotId === 'c_1_1_2');
    expect(slot2?.inviteHold).toMatchObject({ isSelf: true, code: 'Third_Inv_03' });
    expect(slot2?.canInvite).toBe(false);
    expect(ctrl.getViewModel().regionMap?.activeHoldCount).toBe(3);

    // 2. 3/3 状态下点另一个普通空位 c_1_1_6 -> 本地拦截并置 holdLimitHintVisible = true
    const blocked = await ctrl.inviteSlot('c_1_1_6');
    expect(blocked).toMatchObject({ ok: false, reason: 'hold_limit', message: '3/3' });
    expect(ctrl.getViewModel().holdLimitHintVisible).toBe(true);
    expect(client.createInvite).toHaveBeenCalledTimes(1);

    // 3. 3/3 状态下点本人已有留位格 c_1_1_5 -> 仍发 invite.create 幂等复用原码并再次分享
    const reused = await ctrl.inviteSlot('c_1_1_5');
    expect(reused).toMatchObject({
      ok: true,
      invite: { code: 'SelfHold_01', reused: true },
    });
    expect(client.createInvite).toHaveBeenCalledTimes(2);
    expect(shareInviteCard).toHaveBeenLastCalledWith({
      code: 'SelfHold_01',
      title: '青川城邀请你来做邻居',
    });
    ctrl.dispose();
  });
});

describe('SocialMapController 好友状态同步、LRU 缓存与参观模式', () => {
  it('加好友更新地区图/参观态/邻居回调，支持双向自动合并、冷却期处理与审批联动站内信', async () => {
    const onFriendStatusChanged = vi.fn();
    const onMailVersionUpdated = vi.fn();
    const client = makeMockSocialClient();
    const ctrl = createSocialMapController({
      client,
      getIsOnline: () => true,
      onFriendStatusChanged,
      onMailVersionUpdated,
    });

    await ctrl.openRegionMap();
    ctrl.selectRegionCity('c_1_1_3');

    // 1. 正常发起申请 -> pending_sent
    const sent = await ctrl.sendFriendRequest('p-other');
    expect(sent).toEqual({ ok: true, friendStatus: 'pending_sent' });
    expect(onFriendStatusChanged).toHaveBeenCalledWith('p-other', 'pending_sent', undefined);
    expect(
      ctrl.getViewModel().regionMap?.slots.find((s) => s.slotId === 'c_1_1_3')?.city?.friendStatus,
    ).toBe('pending_sent');

    // 2. 遇 FRIEND_REQUEST_COOLDOWN -> 记录冷却态
    vi.mocked(client.requestFriend).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'FRIEND_REQUEST_COOLDOWN',
        requestId: 'r-cool',
        message: 'FRIEND_REQUEST_COOLDOWN',
      }),
    );
    const cool = await ctrl.sendFriendRequest('p-other');
    expect(cool).toMatchObject({ ok: false, reason: 'cooldown', cooldownDaysLeft: 7 });
    expect(onFriendStatusChanged).toHaveBeenLastCalledWith('p-other', 'cooldown', 7);

    // 3. 双向合并 accepted -> 自动刷新好友列表
    vi.mocked(client.requestFriend).mockResolvedValueOnce({
      serverTime: BASE_TIME,
      friendStatus: 'accepted',
    });
    const merged = await ctrl.sendFriendRequest('p-other');
    expect(merged).toEqual({ ok: true, friendStatus: 'accepted' });
    expect(client.listFriends).toHaveBeenCalledTimes(1);

    // 4. 审批好友申请 -> 同步刷新站内信版本号与好友列表
    const responded = await ctrl.respondFriendRequest('p-req-1', true, 'friend_req_p-req-1_p-self');
    expect(responded).toEqual({ ok: true, friendStatus: 'accepted', mailVersion: 5 });
    expect(onMailVersionUpdated).toHaveBeenCalledWith(5);
    expect(client.listFriends).toHaveBeenCalledTimes(2);
    ctrl.dispose();
  });

  it('按需缩略图 LRU 缓存上限 12 座城，命中缓存不重复拉取，已删历史城自动清理', async () => {
    const client = makeMockSocialClient();
    const ctrl = createSocialMapController({ client, getIsOnline: () => true });
    await ctrl.openRegionMap();

    // 写入 MAX + 1 座城，最早的城市应被淘汰
    for (let i = 1; i <= MAX_FRIEND_PREVIEW_CACHE_ENTRIES + 1; i += 1) {
      const cityId = `city-${String(i)}`;
      vi.mocked(client.visitCity).mockResolvedValueOnce(
        makeVisitResult({
          cityId,
          syncSeq: i,
          visitSnapshotUrl: i === 2 ? null : `visit/${cityId}/${String(i)}.bin.gz`,
        }),
      );
      const preview = await ctrl.loadFriendCityPreview(cityId, 'full', i);
      expect(preview.status).toBe('ready');
      if (i === 2) {
        // 无快照时按地形兜底
        expect(preview.snapshot).toBeNull();
        expect(preview.terrain).not.toBeNull();
      }
    }

    expect(ctrl.getCachedFriendCityPreview('city-1', 1)).toBeNull();
    expect(ctrl.getCachedFriendCityPreview('city-2', 2)).not.toBeNull();

    // 再次加载已缓存的 city-3 不会再次发请求
    const visitCallsBefore = vi.mocked(client.visitCity).mock.calls.length;
    const hit = await ctrl.loadFriendCityPreview('city-3', 'full', 3);
    expect(hit.status).toBe('ready');
    expect(vi.mocked(client.visitCity).mock.calls.length).toBe(visitCallsBefore);

    // 好友刚删除历史城返回 NOT_FOUND -> 自动从 friends 中移除该历史城
    vi.mocked(client.visitCity).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'NOT_FOUND',
        requestId: 'r-404',
        message: 'NOT_FOUND',
      }),
    );
    const missing = await ctrl.loadFriendCityPreview('c-friend-hist', 'history', 4);
    expect(missing.status).toBe('error');
    expect(ctrl.getViewModel().friends[0]?.historyCities).toEqual([]);
    ctrl.dispose();
  });

  it('I3a 灰色“看看”不下载快照、支持一键切到 I3 彩色实地参观与按来源页返回，并处理 FORBIDDEN', async () => {
    const client = makeMockSocialClient();
    const ctrl = createSocialMapController({ client, getIsOnline: () => true });
    await ctrl.openRegionMap();

    // 1. I3a 灰色参观
    const greyRes = await ctrl.openVisit('c-other', 'grey', 'region');
    expect(greyRes.ok).toBe(true);
    if (greyRes.ok) {
      expect(greyRes.visitSnapshot).toBeNull();
      expect(greyRes.terrain).not.toBeNull();
      expect(greyRes.meta.trunkLines).toHaveLength(1);
    }
    expect(client.downloadTempFile).not.toHaveBeenCalled();
    expect(ctrl.getViewModel().activeView).toBe('visit');

    // 2. 打开 I3c 对方头像浮层并一键切到 I3 彩色实地参观
    ctrl.toggleVisitProfilePopover(true);
    expect(ctrl.getViewModel().visit?.profilePopoverOpen).toBe(true);

    const fullRes = await ctrl.switchVisitToFull();
    expect(fullRes.ok).toBe(true);
    if (fullRes.ok) {
      expect(fullRes.visitSnapshot).not.toBeNull();
    }
    expect(client.downloadTempFile).toHaveBeenCalledTimes(1);

    // 3. 返回地区地图
    ctrl.closeVisit();
    expect(ctrl.getViewModel().activeView).toBe('region');
    expect(ctrl.getViewModel().visit).toBeNull();

    // 4. 从主城进入参观遇 FORBIDDEN -> 立即回退到 none、清空 visit 并展示轻提示
    vi.mocked(client.visitCity).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'FORBIDDEN',
        requestId: 'r-403',
        message: 'FORBIDDEN',
      }),
    );
    const forbidden = await ctrl.openVisit('c-stranger', 'full', 'city');
    expect(forbidden).toMatchObject({ ok: false, reason: 'forbidden' });
    expect(ctrl.getViewModel().activeView).toBe('none');
    expect(ctrl.getViewModel().visit).toBeNull();
    expect(ctrl.getViewModel().notice).toBe('暂无权参观该城市');

    // 5. 从地区图进入参观遇 NOT_FOUND -> 回退 region、清空 visit、清理缓存与好友条目并刷新好友列表
    await ctrl.openRegionMap();
    await ctrl.loadFriendCityPreview('c-friend-cur', 'full', 7);
    expect(ctrl.getCachedFriendCityPreview('c-friend-cur', 7)).not.toBeNull();
    const listCallsBefore = vi.mocked(client.listFriends).mock.calls.length;
    const listDeferred: {
      resolve?: (res: { serverTime: number; friends: FriendSummary[] }) => void;
    } = {};
    vi.mocked(client.listFriends).mockImplementationOnce(
      () =>
        new Promise<{ serverTime: number; friends: FriendSummary[] }>((resolve) => {
          listDeferred.resolve = resolve;
        }),
    );
    vi.mocked(client.visitCity).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'NOT_FOUND',
        requestId: 'r-404',
        message: 'NOT_FOUND',
      }),
    );
    const notFound = await ctrl.openVisit('c-friend-cur', 'full', 'region');
    expect(notFound).toMatchObject({ ok: false, reason: 'not_found' });
    expect(ctrl.getViewModel().activeView).toBe('region');
    expect(ctrl.getViewModel().visit).toBeNull();
    expect(ctrl.getViewModel().notice).toBe('该城市已结束或暂不可访问');
    expect(ctrl.getViewModel().friends[0]?.currentCity).toBeUndefined();
    expect(ctrl.getViewModel().regionMap?.friends[0]?.currentCity).toBeUndefined();
    expect(ctrl.getCachedFriendCityPreview('c-friend-cur', 7)).toBeNull();
    expect(vi.mocked(client.listFriends).mock.calls.length).toBe(listCallsBefore + 1);
    const updatedFriend = makeFriend();
    delete updatedFriend.currentCity;
    listDeferred.resolve?.({ serverTime: BASE_TIME, friends: [updatedFriend] });
    await Promise.resolve();
    expect(ctrl.getViewModel().friends[0]?.currentCity).toBeUndefined();

    // 6. fetchFriendCityPreview 遇 NOT_FOUND 按 full / history 区分文案
    vi.mocked(client.visitCity).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'NOT_FOUND',
        requestId: 'r-404-full',
        message: 'NOT_FOUND',
      }),
    );
    await ctrl.loadFriendCityPreview('c-ended-full', 'full', 1);
    expect(ctrl.getViewModel().notice).toBe('该城市已结束或暂不可访问');

    vi.mocked(client.visitCity).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'NOT_FOUND',
        requestId: 'r-404-hist',
        message: 'NOT_FOUND',
      }),
    );
    await ctrl.loadFriendCityPreview('c-friend-hist', 'history', 4);
    expect(ctrl.getViewModel().notice).toBe('该历史城市已被删除');
    ctrl.dispose();
  });

  it('reset / closeMap / 断网早退与代次隔离：在途旧请求绝不回写缓存或状态，刷新地区图同步清理失效选中态', async () => {
    const deferred: {
      listFriends?: (res: { serverTime: number; friends: FriendSummary[] }) => void;
      visitPreview?: (res: CityVisitResult) => void;
      regionSlow?: (res: WorldRegionMapResult) => void;
      offlineRace?: (res: WorldRegionMapResult) => void;
    } = {};
    let online = true;

    const client = makeMockSocialClient({
      listFriends: vi.fn(
        () =>
          new Promise<{ serverTime: number; friends: FriendSummary[] }>((resolve) => {
            deferred.listFriends = resolve;
          }),
      ),
      visitCity: vi.fn(
        () =>
          new Promise<CityVisitResult>((resolve) => {
            deferred.visitPreview = resolve;
          }),
      ),
      getRegionMap: vi
        .fn()
        .mockResolvedValueOnce(makeRegionMap())
        .mockImplementationOnce(
          () =>
            new Promise<WorldRegionMapResult>((resolve) => {
              deferred.regionSlow = resolve;
            }),
        ),
    });

    const ctrl = createSocialMapController({ client, getIsOnline: () => online });
    await ctrl.openRegionMap();

    // 1. 发起在途 refreshFriends 与 loadFriendCityPreview，期间 reset() -> 旧请求晚到绝不回写
    const friendsPending = ctrl.refreshFriends();
    const previewPending = ctrl.loadFriendCityPreview('c-stale', 'full', 3);
    ctrl.reset();

    deferred.listFriends?.({ serverTime: BASE_TIME, friends: [makeFriend()] });
    deferred.visitPreview?.(makeVisitResult({ cityId: 'c-stale', syncSeq: 3 }));
    await expect(friendsPending).resolves.toBe(false);
    await previewPending;
    expect(ctrl.getViewModel().friends).toEqual([]);
    expect(ctrl.getViewModel().friendPreviews).toEqual({});
    expect(ctrl.getCachedFriendCityPreview('c-stale', 3)).toBeNull();

    // 2. 在途 getRegionMap 遇到 closeMap() -> 晚到响应被 regionRequestGen 丢弃
    const slowRegionPromise = ctrl.openRegionMap();
    ctrl.closeMap();
    deferred.regionSlow?.(makeRegionMap());
    await expect(slowRegionPromise).resolves.toBe(false);
    expect(ctrl.getViewModel().activeView).toBe('none');
    expect(ctrl.getViewModel().regionMap).toBeNull();

    // 3. 刷新地区图后，若当前选中城市/留位已消失则清理 selection；仍存在则更新为最新数据
    vi.mocked(client.getRegionMap)
      .mockResolvedValueOnce(makeRegionMap())
      .mockImplementationOnce(
        () =>
          new Promise<WorldRegionMapResult>((resolve) => {
            deferred.offlineRace = resolve;
          }),
      )
      .mockResolvedValueOnce(
        makeRegionMap({
          slots: makeRegionMap().slots.map((s) =>
            s.slotId === 'c_1_1_3' ? { ...s, city: undefined } : s,
          ),
        }),
      );

    await ctrl.openRegionMap();
    ctrl.selectRegionCity('c_1_1_3');
    expect(ctrl.getViewModel().selection.kind).toBe('city');

    // 离线早退同样递增 regionRequestGen，使此前在途请求失效
    const racingRefresh = ctrl.refreshRegionMap();
    online = false;
    await expect(ctrl.refreshRegionMap()).resolves.toBe(false);
    online = true;
    deferred.offlineRace?.(makeRegionMap());
    await expect(racingRefresh).resolves.toBe(false);

    // 再次刷新：c_1_1_3 城市已消失 -> selection 自动清空为 none
    await expect(ctrl.refreshRegionMap()).resolves.toBe(true);
    expect(ctrl.getViewModel().selection).toEqual({ kind: 'none' });

    // 4. inFlightPreviews 按 cityId:mode 隔离，同城 full 与 history 并发不互相串用
    const visitDeferreds: ((res: CityVisitResult) => void)[] = [];
    vi.mocked(client.visitCity).mockImplementation(
      () =>
        new Promise<CityVisitResult>((resolve) => {
          visitDeferreds.push(resolve);
        }),
    );
    const fullP = ctrl.loadFriendCityPreview('c-same', 'full', 1);
    const histP = ctrl.loadFriendCityPreview('c-same', 'history', 1);
    expect(visitDeferreds).toHaveLength(2);
    visitDeferreds[0]?.(makeVisitResult({ cityId: 'c-same', mode: 'full', syncSeq: 1 }));
    visitDeferreds[1]?.(makeVisitResult({ cityId: 'c-same', mode: 'history', syncSeq: 1 }));
    const [fullRes, histRes] = await Promise.all([fullP, histP]);
    expect(fullRes.mode).toBe('full');
    expect(histRes.mode).toBe('history');

    ctrl.dispose();
  });
});

describe('协议 v15 客户端控制器与内存服务端端到端闭环', () => {
  it('邀请留位 -> 受邀新玩家直达 A2 建城自动成好友 -> 老玩家热切前台收邀请码保持 sessionId 同步且 city.sync 不过期', async () => {
    const nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });

    const makeClientFor = (openid: string) =>
      createGameClient({
        callGame: (req) => server.call(req, openid),
        downloadTerrain: async (fileId) => {
          const bytes = await server.readTerrainFile(fileId);
          if (!bytes) throw new Error('missing terrain');
          return bytes;
        },
        downloadTempFile: async (path) => {
          const bytes = await server.downloadCloudFile(path);
          if (!bytes) throw new Error('missing temp file');
          return bytes;
        },
      });

    // 1. 邀请人 A 建城
    const clientA = makeClientFor('openid-e2e-a');
    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'openid-e2e-a');
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      'openid-e2e-a',
    );
    const previewA = await clientA.previewSlot();
    await clientA.createCity(previewA.current.slotId, '青川主城');

    // A 通过 SocialMapController 打开地区图并邀请相邻空位
    const sharedPayloads: { code: string; title: string }[] = [];
    const socialA = createSocialMapController({
      client: clientA,
      getIsOnline: () => true,
      shareInviteCard: (opt) => {
        sharedPayloads.push({ code: opt.code, title: opt.title });
        return Promise.resolve({ shared: true, query: `invite=${opt.code}` });
      },
    });
    await expect(socialA.openRegionMap()).resolves.toBe(true);
    const inviteOutcome = await socialA.inviteSlot();
    expect(inviteOutcome.ok).toBe(true);
    if (!inviteOutcome.ok) return;
    expect(sharedPayloads).toHaveLength(1);
    const inviteCode = inviteOutcome.invite.code;

    // 2. 新玩家 B 携带 inviteCode 冷启动：先同意隐私 -> 跳过 A1 直达 A2 -> 建城并自动成为好友
    const clientB = makeClientFor('openid-e2e-b');
    const flowB = createStartFlow({
      client: clientB,
      storage: createMemoryStorage(),
      getLaunchInviteCode: () => inviteCode,
      now: () => nowMs,
    });
    await flowB.start();
    expect(flowB.store.get().screen).toBe('privacy');
    await flowB.agree();

    const namingB = flowB.store.get();
    expect(namingB).toMatchObject({
      screen: 'naming',
      slotId: inviteOutcome.invite.targetSlotId,
      canBackToPreview: false,
      invitedBy: {
        displayName: '青川主城',
        inviteCode,
      },
    });
    flowB.setInputText('新邻新城');
    await flowB.submitName();
    expect(flowB.store.get().screen).toBe('city');

    // 验证 A 与 B 自动成为好友，且 A 可对 B 进行 I3 彩色参观（无快照时地形兜底）
    await socialA.refreshFriends();
    expect(socialA.getViewModel().friends).toHaveLength(1);
    const friendCityId = socialA.getViewModel().friends[0]?.currentCity?.cityId;
    expect(friendCityId).toBeTruthy();
    if (friendCityId) {
      const visitRes = await socialA.openVisit(friendCityId, 'full', 'region');
      expect(visitRes.ok).toBe(true);
      if (visitRes.ok) {
        expect(visitRes.terrain).not.toBeNull();
      }
    }

    // 3. 老玩家 C 已有城市，热切前台收到 A 的另一张邀请码 -> 发好友申请且本地 sessionId 同步，后续 sync 成功
    const clientC = makeClientFor('openid-e2e-c');
    const flowC = createStartFlow({
      client: clientC,
      storage: createMemoryStorage(),
      now: () => nowMs,
    });
    await flowC.start();
    await flowC.agree();
    flowC.confirmSlot();
    flowC.setInputText('老城三号');
    await flowC.submitName();
    const beforeState = flowC.store.get();
    expect(beforeState.screen).toBe('city');
    const oldSessionId = beforeState.screen === 'city' ? beforeState.sessionId : null;

    // A 再发一张新邀请卡给另一个空位
    const invite2 = await socialA.inviteSlot();
    expect(invite2.ok).toBe(true);
    if (!invite2.ok) return;

    await flowC.handleReceiveInviteCode(invite2.invite.code);
    const afterHot = flowC.store.get();
    expect(afterHot).toMatchObject({
      screen: 'city',
      inviteNotice: {
        kind: 'friend_requested',
        message: '已向青川主城发送好友申请',
      },
    });
    // 热切前台走 hotInviteOnly: true，不旋转 sessionId，避免与 handleShow / city.sync 竞态
    expect(afterHot.screen === 'city' ? afterHot.sessionId : null).toBe(oldSessionId);

    // 用同步控制器提交变更：绝不报 SESSION_EXPIRED
    const syncC = flowC.getSyncController();
    await syncC?.syncNow({ moneyDelta: 0 });
    expect(flowC.store.get().screen).toBe('city');

    socialA.dispose();
    flowB.dispose();
    flowC.dispose();
  });
});
