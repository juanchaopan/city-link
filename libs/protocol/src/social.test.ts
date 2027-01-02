import { describe, expect, it } from 'vitest';
import {
  cityCreateRequestSchema,
  cityCreateResultSchema,
  cityNeighborsResultSchema,
  cityVisitRequestSchema,
  cityVisitResultSchema,
  crossRegionDirectionSchema,
  enterRequestSchema,
  enterResultSchema,
  errorCodeSchema,
  friendListRequestSchema,
  friendListResultSchema,
  friendRelationStatusSchema,
  friendRequestRequestSchema,
  friendRequestResultSchema,
  friendRespondRequestSchema,
  friendRespondResultSchema,
  gameRequestSchema,
  inviteCodeSchema,
  inviteCreateRequestSchema,
  inviteCreateResultSchema,
  inviteOutcomeSchema,
  inviteOutcomeStatusSchema,
  isSupportedProtocolVersion,
  MAX_INVITE_CODE_LENGTH,
  MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
  MAX_VISIT_SNAPSHOT_URL_LENGTH,
  MIN_INVITE_CODE_LENGTH,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RETRYABLE_ERRORS,
  visitModeSchema,
  worldCountryMapRequestSchema,
  worldCountryMapResultSchema,
  worldRegionMapRequestSchema,
  worldRegionMapResultSchema,
  type CityVisitResult,
  type FriendSummary,
  type RegionMapSlot,
  type SlotPreviewItem,
  type WorldCountryMapResult,
  type WorldRegionMapResult,
} from './index';

function buildSlotPreviewItem(): SlotPreviewItem {
  return {
    offerId: 'inv_offer_1',
    slotId: 'c_1_1_2',
    regionId: 'c_1_1',
    regionName: '青川地区',
    countryId: 'c_1',
    countryName: '东海联邦',
    slotX: 1,
    slotY: 0,
    climate: 'temperate',
    flags: { coastal: false, gateway: false, confluence: false, inland: true },
    hasMountain: false,
    hasForest: true,
    hasNavigableRiver: true,
    terrainScore: 88,
    terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
    terrainCacheKey: 'c_1_1_2_v1',
    terrainVersion: 1,
    heldUntil: 1_700_259_200_000,
    legacyStubs: [],
  };
}

function buildFriendSummary(overrides: Partial<FriendSummary> = {}): FriendSummary {
  return {
    playerId: 'p_2',
    nickname: '小水獭',
    avatarId: 3,
    currentCity: {
      cityId: 'p_2_2',
      name: '望海城',
      nameStatus: 'approved',
      level: 5,
      population: 18_500,
      regionId: 'c_1_1',
      regionName: '青川地区',
      climate: 'temperate',
      syncSeq: 42,
      hasVisitSnapshot: true,
      terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
      terrainCacheKey: 'c_1_1_2_v1',
      terrainVersion: 1,
    },
    historyCities: [
      {
        cityId: 'p_2_1',
        name: '旧港镇',
        nameStatus: 'approved',
        level: 4,
        population: 9_200,
        endedAt: 1_699_000_000_000,
        endReason: 'player_ended',
        regionName: '青川地区',
        climate: 'temperate',
        syncSeq: 19,
        hasVisitSnapshot: true,
        terrainFileId: 'terrain/c1/v1/c_1_1_3.bin.gz',
        terrainCacheKey: 'c_1_1_3_v1',
        terrainVersion: 1,
      },
    ],
    ...overrides,
  };
}

function buildRegionMapSlot(x: number, y: number): RegionMapSlot {
  const seq = y * 4 + x + 1;
  const base: RegionMapSlot = {
    slotId: `c_1_1_${String(seq)}`,
    x,
    y,
    seq,
    coastal: y === 3,
    gateway: x === 3 && y === 0,
    edge: y === 3 ? ['S'] : [],
    riverEdges: x === 1 ? ['N', 'S'] : [],
    terrainScore: 80,
    hasMountain: x === 2,
    hasForest: true,
    hasNavigableRiver: x === 1,
    canInvite: x === 1 && y === 1,
    isSelf: x === 0 && y === 0,
  };
  if (seq === 1) {
    return {
      ...base,
      city: {
        cityId: 'p_1_1',
        playerId: 'p_1',
        name: '青川市',
        nameStatus: 'approved',
        ownerNickname: '海风',
        avatarId: 1,
        level: 3,
        protectedUntil: 1_700_259_200_000,
        friendStatus: 'none',
      },
    };
  }
  if (seq === 2) {
    return {
      ...base,
      city: {
        cityId: 'p_2_2',
        playerId: 'p_2',
        name: '望海城',
        nameStatus: 'approved',
        ownerNickname: '小水獭',
        avatarId: 3,
        level: 5,
        protectedUntil: 0,
        friendStatus: 'accepted',
      },
    };
  }
  if (seq === 5) {
    return {
      ...base,
      inviteHold: { isSelf: true, expiresAt: 1_700_259_200_000, code: 'AbCd1234_x-9' },
    };
  }
  return base;
}

function buildRegionMapSlots(): RegionMapSlot[] {
  const slots: RegionMapSlot[] = [];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      slots.push(buildRegionMapSlot(x, y));
    }
  }
  return slots;
}

function buildCityVisitResult(overrides: Partial<CityVisitResult> = {}): CityVisitResult {
  return {
    serverTime: 1_700_000_000_000,
    mode: 'full',
    cityId: 'p_2_2',
    playerId: 'p_2',
    cityName: '望海城',
    cityNameStatus: 'approved',
    ownerNickname: '小水獭',
    ownerAvatarId: 3,
    level: 5,
    regionId: 'c_1_1',
    regionName: '青川地区',
    climate: 'temperate',
    syncSeq: 42,
    terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
    terrainCacheKey: 'c_1_1_2_v1',
    terrainVersion: 1,
    friendStatus: 'accepted',
    visitSnapshotUrl: 'https://env.tcb.qcloud.la/visit/p_2_2/42.bin.gz?sign=abc',
    ...overrides,
  };
}

describe('协议 v15：邀请、好友、地区全国地图与参观（social.ts）', () => {
  it('协议版本为 17、兼容 v16 并拒绝 v15，5 个新错误码均不可重试', () => {
    expect(PROTOCOL_VERSION).toBe(17);
    expect(MIN_PROTOCOL_VERSION).toBe(16);
    expect(isSupportedProtocolVersion(17)).toBe(true);
    expect(isSupportedProtocolVersion(16)).toBe(true);
    expect(isSupportedProtocolVersion(15)).toBe(false);

    const newCodes = [
      'HOLD_LIMIT_REACHED',
      'SLOT_UNAVAILABLE',
      'NO_ADJACENT_FREE_SLOT',
      'FRIEND_REQUEST_COOLDOWN',
      'FORBIDDEN',
    ] as const;

    for (const code of newCodes) {
      expect(errorCodeSchema.parse(code)).toBe(code);
      expect(RETRYABLE_ERRORS.includes(code)).toBe(false);
    }
  });

  it('校验 inviteCode、好友状态、参观模式、跨区方向与邀请结果枚举边界', () => {
    expect(MIN_INVITE_CODE_LENGTH).toBe(6);
    expect(MAX_INVITE_CODE_LENGTH).toBe(32);

    expect(inviteCodeSchema.parse('Ab12_-')).toBe('Ab12_-');
    expect(inviteCodeSchema.parse('A'.repeat(32))).toBe('A'.repeat(32));
    expect(inviteCodeSchema.safeParse('').success).toBe(false);
    expect(inviteCodeSchema.safeParse('short').success).toBe(false);
    expect(inviteCodeSchema.safeParse('A'.repeat(33)).success).toBe(false);
    expect(inviteCodeSchema.safeParse('bad!code').success).toBe(false);
    expect(inviteCodeSchema.safeParse('中文邀请码1').success).toBe(false);
    expect(inviteCodeSchema.safeParse('has space').success).toBe(false);

    expect(friendRelationStatusSchema.options).toEqual([
      'none',
      'pending_sent',
      'pending_received',
      'accepted',
      'cooldown',
    ]);
    expect(visitModeSchema.options).toEqual(['grey', 'full', 'history']);
    expect(crossRegionDirectionSchema.options).toEqual(['north', 'south', 'east', 'west']);
    expect(inviteOutcomeStatusSchema.options).toEqual([
      'reserved',
      'slot_taken',
      'expired_or_invalid',
      'friend_requested',
      'already_friends',
      'self_invite',
      'cooldown',
    ]);

    const reservedOutcome = {
      status: 'reserved' as const,
      inviterPlayerId: 'p_1',
      inviterDisplayName: '青川市',
      inviterAvatarId: 2,
      targetSlotId: 'c_1_1_2',
      inviteCode: 'AbCd1234',
    };
    expect(inviteOutcomeSchema.parse(reservedOutcome)).toEqual(reservedOutcome);
    expect(inviteOutcomeSchema.parse({ status: 'cooldown', cooldownDaysLeft: 7 })).toEqual({
      status: 'cooldown',
      cooldownDaysLeft: 7,
    });
    expect(inviteOutcomeSchema.safeParse({ status: 'cooldown', cooldownDaysLeft: 0 }).success).toBe(
      false,
    );
    expect(inviteOutcomeSchema.safeParse({ status: 'reserved', inviterAvatarId: 13 }).success).toBe(
      false,
    );
    expect(inviteOutcomeSchema.safeParse({ status: 'reserved', inviteCode: 'bad!' }).success).toBe(
      false,
    );
  });

  it('向后兼容扩展 enter、city.create 与 city.neighbors', () => {
    // enter 兼容 v14 无 inviteCode 与 v15 带 inviteCode
    const enterV14 = { protocolVersion: 14, action: 'enter' as const };
    const enterV15 = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'enter' as const,
      inviteCode: 'Invite_01',
    };
    expect(enterRequestSchema.parse(enterV14)).toEqual(enterV14);
    expect(enterRequestSchema.parse(enterV15)).toEqual(enterV15);
    expect(enterRequestSchema.safeParse({ ...enterV15, inviteCode: '12345' }).success).toBe(false);
    expect(enterRequestSchema.safeParse({ ...enterV15, inviteCode: 'bad code!' }).success).toBe(
      false,
    );

    const enterWithInvite = {
      playerId: 'p_new',
      serverTime: 1_700_000_000_000,
      configVersion: 1,
      requiredPrivacyVersion: 1,
      privacyVersion: 1,
      avatarId: 4,
      nickname: null,
      newPlayerPaused: false,
      state: 'new' as const,
      inviteOutcome: {
        status: 'reserved' as const,
        inviterPlayerId: 'p_1',
        inviterDisplayName: '青川市',
        inviterAvatarId: 1,
        targetSlotId: 'c_1_1_2',
        inviteCode: 'Invite_01',
      },
      invitedSlot: buildSlotPreviewItem(),
    };
    expect(enterResultSchema.parse(enterWithInvite)).toEqual(enterWithInvite);

    // city.create 支持可选 inviteCode 与响应 replacedTaken
    const createReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'city.create' as const,
      slotId: 'c_1_1_2',
      name: '望海城',
      inviteCode: 'Invite_01',
    };
    expect(cityCreateRequestSchema.parse(createReq)).toEqual(createReq);
    expect(cityCreateRequestSchema.safeParse({ ...createReq, inviteCode: '' }).success).toBe(false);

    const createRes = {
      serverTime: 1_700_000_000_000,
      sessionId: 'sess_1',
      alreadyCreated: false,
      usedDefaultName: false,
      replacedTaken: true,
      city: {
        cityId: 'p_new_1',
        slotId: 'c_1_1_3',
        regionId: 'c_1_1',
        regionName: '青川地区',
        countryId: 'c_1',
        countryName: '东海联邦',
        climate: 'temperate' as const,
        name: '望海城',
        nameStatus: 'approved' as const,
        level: 1,
        xp: 0,
        money: 0,
        creditsApplied: 0,
        pendingCredits: [],
        protectedUntil: 1_700_259_200_000,
        createdAt: 1_700_000_000_000,
        clockOrigin: 1_700_000_000_000,
        syncSeq: 0,
        terrainFileId: 'terrain/c1/v1/c_1_1_3.bin.gz',
        terrainCacheKey: 'c_1_1_3_v1',
        terrainVersion: 1,
        slotX: 2,
        slotY: 0,
      },
    };
    expect(cityCreateResultSchema.parse(createRes)).toEqual(createRes);

    // city.neighbors 支持可选好友元数据
    const neighborsRes = {
      serverTime: 1_700_000_000_000,
      neighbors: [
        {
          edge: 'E' as const,
          slotId: 'c_1_1_2',
          slotX: 1,
          slotY: 0,
          terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
          terrainCacheKey: 'c_1_1_2_v1',
          terrainVersion: 1,
          status: 'occupied' as const,
          city: {
            cityId: 'p_2_2',
            name: '望海城',
            level: 5,
            avatarId: 3,
            protectedUntil: 0,
            trunkLines: [],
            playerId: 'p_2',
            friendStatus: 'cooldown' as const,
            friendCooldownDaysLeft: 3,
          },
        },
      ],
    };
    expect(cityNeighborsResultSchema.parse(neighborsRes)).toEqual(neighborsRes);
  });

  it('校验 world.regionMap 请求与响应', () => {
    const reqDefault = { protocolVersion: PROTOCOL_VERSION, action: 'world.regionMap' as const };
    const reqWithRegion = { ...reqDefault, regionId: 'c_1_2' };
    expect(worldRegionMapRequestSchema.parse(reqDefault)).toEqual(reqDefault);
    expect(gameRequestSchema.parse(reqWithRegion)).toEqual(reqWithRegion);
    expect(worldRegionMapRequestSchema.safeParse({ ...reqDefault, regionId: '' }).success).toBe(
      false,
    );
    expect(
      worldRegionMapRequestSchema.safeParse({ ...reqDefault, regionId: 'r'.repeat(65) }).success,
    ).toBe(false);

    const res: WorldRegionMapResult = {
      serverTime: 1_700_000_000_000,
      region: {
        id: 'c_1_1',
        name: '青川地区',
        climate: 'temperate',
        countryId: 'c_1',
        countryName: '东海联邦',
      },
      slots: buildRegionMapSlots(),
      crossRegionInviteSlots: [
        {
          direction: 'east',
          slotId: 'c_1_2_1',
          regionId: 'c_1_2',
          regionName: '临海地区',
          anchorSlotId: 'c_1_1_4',
          canInvite: true,
        },
      ],
      links: [
        { kind: 'highway', fromSlotId: 'c_1_1_1', toSlotId: 'c_1_1_2' },
        { kind: 'rail', fromSlotId: 'c_1_1_1', toSlotId: 'c_1_1_2' },
        { kind: 'river', fromSlotId: 'c_1_1_2', toSlotId: 'c_1_1_6' },
      ],
      activeHoldCount: 1,
      maxHoldCount: 3,
      friends: [buildFriendSummary()],
    };
    expect(worldRegionMapResultSchema.parse(res)).toEqual(res);

    expect(
      worldRegionMapResultSchema.safeParse({ ...res, slots: res.slots.slice(0, 15) }).success,
    ).toBe(false);
    expect(
      worldRegionMapResultSchema.safeParse({
        ...res,
        crossRegionInviteSlots: [
          { direction: 'northeast', slotId: 'c_1_2_1', regionId: 'c_1_2', canInvite: true },
        ],
      }).success,
    ).toBe(false);
    expect(
      worldRegionMapResultSchema.safeParse({
        ...res,
        links: [{ kind: 'ferry', fromSlotId: 'c_1_1_1', toSlotId: 'c_1_1_2' }],
      }).success,
    ).toBe(false);
  });

  it('校验 world.countryMap 请求与响应', () => {
    const req = { protocolVersion: PROTOCOL_VERSION, action: 'world.countryMap' as const };
    expect(worldCountryMapRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);

    const res: WorldCountryMapResult = {
      serverTime: 1_700_000_000_000,
      country: { id: 'c_1', seq: 1, name: '东海联邦' },
      regions: [
        {
          id: 'c_1_1',
          seq: 1,
          name: '青川地区',
          climate: 'temperate',
          gridX: 0,
          gridY: 0,
          cityCount: 6,
          isSelfRegion: true,
          coastalEdges: ['S'],
        },
        {
          id: 'c_1_2',
          seq: 2,
          name: '临海地区',
          climate: 'hot',
          gridX: 1,
          gridY: 0,
          cityCount: 2,
          isSelfRegion: false,
          coastalEdges: ['E', 'S'],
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
      riverPaths: [
        {
          fromX: 0.375,
          fromY: 0.125,
          toX: 1.125,
          toY: 0.625,
          fromRegionId: 'c_1_1',
          toRegionId: 'c_1_2',
        },
      ],
      hasCoast: true,
    };
    expect(worldCountryMapResultSchema.parse(res)).toEqual(res);

    expect(
      worldCountryMapResultSchema.safeParse({
        ...res,
        regions: [{ ...res.regions[0], cityCount: 17 }],
      }).success,
    ).toBe(false);
    expect(
      worldCountryMapResultSchema.safeParse({
        ...res,
        riverPaths: [{ fromX: Number.NaN, fromY: 0, toX: 1, toY: 1 }],
      }).success,
    ).toBe(false);
  });

  it('校验 invite.create、friend.request、friend.respond 与 friend.list 请求和响应', () => {
    // invite.create
    const inviteAuto = { protocolVersion: PROTOCOL_VERSION, action: 'invite.create' as const };
    const inviteTargeted = { ...inviteAuto, targetSlotId: 'c_1_1_2' };
    expect(inviteCreateRequestSchema.parse(inviteAuto)).toEqual(inviteAuto);
    expect(gameRequestSchema.parse(inviteTargeted)).toEqual(inviteTargeted);
    expect(inviteCreateRequestSchema.safeParse({ ...inviteAuto, targetSlotId: '' }).success).toBe(
      false,
    );
    expect(
      inviteCreateRequestSchema.safeParse({ ...inviteAuto, targetSlotId: 's'.repeat(65) }).success,
    ).toBe(false);

    const inviteRes = {
      serverTime: 1_700_000_000_000,
      code: 'AbCd1234EfGh',
      targetSlotId: 'c_1_1_2',
      expiresAt: 1_700_259_200_000,
      shareTitle: '青川市邀请你来做邻居',
      activeHoldCount: 1,
      maxHoldCount: 3,
      reused: false,
    };
    expect(inviteCreateResultSchema.parse(inviteRes)).toEqual(inviteRes);
    expect(inviteCreateResultSchema.safeParse({ ...inviteRes, code: 'bad' }).success).toBe(false);
    expect(inviteCreateResultSchema.safeParse({ ...inviteRes, shareTitle: '' }).success).toBe(
      false,
    );

    // friend.request
    const friendReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'friend.request' as const,
      targetPlayerId: 'p_2',
    };
    expect(friendRequestRequestSchema.parse(friendReq)).toEqual(friendReq);
    expect(friendRequestRequestSchema.safeParse({ ...friendReq, targetPlayerId: '' }).success).toBe(
      false,
    );
    expect(
      friendRequestRequestSchema.safeParse({ ...friendReq, targetPlayerId: 'p'.repeat(65) })
        .success,
    ).toBe(false);

    expect(
      friendRequestResultSchema.parse({
        serverTime: 1_700_000_000_000,
        friendStatus: 'pending_sent',
      }),
    ).toEqual({ serverTime: 1_700_000_000_000, friendStatus: 'pending_sent' });
    expect(
      friendRequestResultSchema.parse({
        serverTime: 1_700_000_000_000,
        friendStatus: 'cooldown',
        cooldownDaysLeft: 6,
      }),
    ).toEqual({
      serverTime: 1_700_000_000_000,
      friendStatus: 'cooldown',
      cooldownDaysLeft: 6,
    });
    expect(
      friendRequestResultSchema.safeParse({
        serverTime: 1_700_000_000_000,
        friendStatus: 'cooldown',
        cooldownDaysLeft: 0,
      }).success,
    ).toBe(false);

    // friend.respond
    const respondReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'friend.respond' as const,
      requesterPlayerId: 'p_2',
      accept: true,
      mailId: 'friend_req_p_2_p_1',
    };
    expect(friendRespondRequestSchema.parse(respondReq)).toEqual(respondReq);
    expect(
      friendRespondRequestSchema.safeParse({ ...respondReq, requesterPlayerId: '' }).success,
    ).toBe(false);
    expect(friendRespondRequestSchema.safeParse({ ...respondReq, mailId: '' }).success).toBe(false);
    expect(friendRespondRequestSchema.safeParse({ ...respondReq, accept: 'yes' }).success).toBe(
      false,
    );

    const respondRes = {
      serverTime: 1_700_000_000_000,
      friendStatus: 'accepted' as const,
      mailVersion: 8,
    };
    expect(friendRespondResultSchema.parse(respondRes)).toEqual(respondRes);

    // friend.list
    const listReq = { protocolVersion: PROTOCOL_VERSION, action: 'friend.list' as const };
    expect(friendListRequestSchema.parse(listReq)).toEqual(listReq);
    const listRes = {
      serverTime: 1_700_000_000_000,
      friends: [
        buildFriendSummary(),
        buildFriendSummary({ playerId: 'p_3', nickname: null, currentCity: undefined }),
      ],
    };
    expect(friendListResultSchema.parse(listRes)).toEqual(listRes);
  });

  it('校验 city.visit 三种模式请求与响应边界（含灰态禁快照与干线点数预算）', () => {
    for (const mode of ['grey', 'full', 'history'] as const) {
      const req = {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.visit' as const,
        cityId: 'p_2_2',
        mode,
      };
      expect(cityVisitRequestSchema.parse(req)).toEqual(req);
      expect(gameRequestSchema.parse(req)).toEqual(req);
    }

    expect(
      cityVisitRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.visit',
        cityId: '',
        mode: 'full',
      }).success,
    ).toBe(false);
    expect(
      cityVisitRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.visit',
        cityId: 'c'.repeat(65),
        mode: 'full',
      }).success,
    ).toBe(false);
    expect(
      cityVisitRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.visit',
        cityId: 'p_2_2',
        mode: 'photo',
      }).success,
    ).toBe(false);

    // full 模式允许 https:// URL、内存标识或 null
    const fullHttps = buildCityVisitResult();
    expect(cityVisitResultSchema.parse(fullHttps)).toEqual(fullHttps);

    const fullMemory = buildCityVisitResult({ visitSnapshotUrl: 'visit/p_2_2/42.bin.gz' });
    expect(cityVisitResultSchema.parse(fullMemory)).toEqual(fullMemory);

    const fullNull = buildCityVisitResult({ visitSnapshotUrl: null });
    expect(cityVisitResultSchema.parse(fullNull)).toEqual(fullNull);

    // history 模式携带 endedAt 与 endReason
    const historyRes = buildCityVisitResult({
      mode: 'history',
      endedAt: 1_699_000_000_000,
      endReason: 'player_ended',
      visitSnapshotUrl: 'https://env.tcb.qcloud.la/visit/p_2_1/19.bin.gz?sign=xyz',
    });
    expect(cityVisitResultSchema.parse(historyRes)).toEqual(historyRes);

    // grey 模式携带干线，不携带 visitSnapshotUrl
    const greyRes = buildCityVisitResult({
      mode: 'grey',
      friendStatus: 'none',
      protectedUntil: 1_700_259_200_000,
      trunkLines: [
        {
          kind: 'highway',
          points: [
            { x: 0, y: 120 },
            { x: 255, y: 120 },
          ],
        },
      ],
      visitSnapshotUrl: undefined,
    });
    expect(cityVisitResultSchema.parse(greyRes)).toEqual(greyRes);

    // grey 模式禁止返回非空 visitSnapshotUrl
    expect(
      cityVisitResultSchema.safeParse({
        ...greyRes,
        visitSnapshotUrl: 'https://env.tcb.qcloud.la/visit/p_2_2/42.bin.gz',
      }).success,
    ).toBe(false);

    // 空字符串或超长 visitSnapshotUrl 必须拒绝
    expect(
      cityVisitResultSchema.safeParse(buildCityVisitResult({ visitSnapshotUrl: '' })).success,
    ).toBe(false);
    expect(
      cityVisitResultSchema.safeParse(
        buildCityVisitResult({
          visitSnapshotUrl: `https://example.com/${'a'.repeat(MAX_VISIT_SNAPSHOT_URL_LENGTH)}`,
        }),
      ).success,
    ).toBe(false);

    // 干线总点数超 MAX_NEIGHBOR_TRUNK_TOTAL_POINTS（1024）必须拒绝
    const makeLine = (len: number, y: number) => ({
      kind: 'highway' as const,
      points: Array.from({ length: len }, (_, i) => ({ x: i % 256, y })),
    });
    const overBudget = [
      makeLine(256, 0),
      makeLine(256, 1),
      makeLine(256, 2),
      makeLine(255, 3),
      makeLine(2, 4),
    ];
    expect(overBudget.reduce((sum, line) => sum + line.points.length, 0)).toBe(
      MAX_NEIGHBOR_TRUNK_TOTAL_POINTS + 1,
    );
    expect(
      cityVisitResultSchema.safeParse({
        ...greyRes,
        trunkLines: overBudget,
      }).success,
    ).toBe(false);
  });
});
