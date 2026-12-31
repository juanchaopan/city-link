import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import {
  adBeginResultSchema,
  adCompleteResultSchema,
  adFreeClaimResultSchema,
  adRuntimeSchema,
  adStatusResultSchema,
  cityCreateResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  slotSelectResultSchema,
  type CitySyncRequest,
  type GameResponse,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  computeVideoMoneyAmount,
  CONFIG_VERSION,
  decodeVerifiedState,
  TERRAIN_SURFACE,
  tileIndexOf,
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
import { describe, expect, it } from 'vitest';
import { createAdCallbackHandler } from './handler/ad-callback';
import { createMemoryServer, type MemoryServer } from './memory';
import { makeOfflineClaim } from './testing/trade-ad-harness';

const CALLBACK_TOKEN = 'e2e-ad-callback-token';
const CALLBACK_AES_KEY = Buffer.from(
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  'hex',
)
  .toString('base64')
  .replace(/=+$/, '');
const LEVEL_1_FLOOR = BALANCE_CONFIG_V1.money.videoMoneyFloors[0];

function mustOk<T>(res: GameResponse, parse: (data: unknown) => T): T {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`unexpected error: ${res.code}`);
  return parse(res.data);
}

function mustPresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function buildFlatLandTerrain(): Uint8Array {
  const stride = MAP_SIZE + 1;
  const surface = new Uint8Array(MAP_SIZE * MAP_SIZE);
  surface.fill(TERRAIN_SURFACE.LAND);
  const data: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 202,
      salt: 2,
      terrainScore: 8000,
      mineralArea: 100,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(stride * stride),
    surface,
    navigableBits: new Uint8Array((MAP_SIZE * MAP_SIZE) / 8),
    edgeBuildableBits: new Uint8Array((MAP_SIZE * 4) / 8),
  };
  return encodeTerrain(data);
}

function makeSignedCallbackPost(payload: Record<string, unknown>, nonce = 'e2e-nonce') {
  const keyBuf = Buffer.from(`${CALLBACK_AES_KEY}=`, 'base64');
  const iv = keyBuf.subarray(0, 16);
  const msgBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const raw = Buffer.concat([randomBytes(16), lenBuf, msgBuf, Buffer.from('wx-e2e', 'utf8')]);
  const rem = raw.length % 32;
  const padLen = rem === 0 ? 32 : 32 - rem;
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv('aes-256-cbc', keyBuf, iv);
  cipher.setAutoPadding(false);
  const encrypt = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
  const timestamp = '1700000500';
  const signature = createHash('sha256')
    .update([CALLBACK_TOKEN, timestamp, nonce, encrypt].sort().join(''), 'utf8')
    .digest('hex');
  return {
    httpMethod: 'POST',
    path: '/adCallback',
    queryStringParameters: { msg_signature: signature, timestamp, nonce },
    body: JSON.stringify({ encrypt }),
  };
}

function emptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncReq(
  base: {
    cityId: string;
    sessionId: string;
    batchId: string;
    syncSeq: number;
    clientSentAt: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId: base.cityId,
    batchId: base.batchId,
    partIndex: 1,
    partCount: 1,
    sessionId: base.sessionId,
    syncSeq: base.syncSeq,
    configVersion: CONFIG_VERSION,
    clientSentAt: base.clientSentAt,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: emptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function createE2eServer(nowRef: { value: number }): MemoryServer {
  return createMemoryServer({
    now: () => nowRef.value,
    conflictRetryDelayMs: 1,
    createAdCallback: (deps) =>
      createAdCallbackHandler({
        ...deps,
        getConfig: () => ({ token: CALLBACK_TOKEN, aesKey: CALLBACK_AES_KEY }),
      }),
  });
}

async function createActivePlayerCity(server: MemoryServer, openid: string, name: string) {
  const entered = mustOk(
    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
    (d) => enterResultSchema.parse(d),
  );
  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const preview = mustOk(
    await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
    (d) => slotPreviewResultSchema.parse(d),
  );
  const created = mustOk(
    await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: preview.current.slotId,
        name,
      },
      openid,
    ),
    (d) => cityCreateResultSchema.parse(d),
  );
  return {
    playerId: entered.playerId,
    cityId: created.city.cityId,
    slotId: preview.current.slotId,
    sessionId: created.sessionId,
  };
}

function seedLevelRewardAndMail(
  server: MemoryServer,
  playerId: string,
  cityId: string,
  nowMs: number,
): string {
  const mailId = `level_reward_${playerId}_2`;
  server.database.rewards.set(mailId, {
    id: mailId,
    mail_id: mailId,
    player_id: playerId,
    city_id: cityId,
    level: 2,
    money: 1_500_000,
    claimed_at: null,
    doubled: false,
    created_at: nowMs,
  });
  server.database.mails.set(mailId, {
    id: mailId,
    player_id: playerId,
    city_id: cityId,
    category: 'pending',
    kind: 'level_reward',
    payload: { level: 2, money: 1_500_000 },
    created_at: nowMs,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  });
  return mailId;
}

/** 造一张还没收下的离线记录，并登记成这座城最近的一张。 */
function seedLatestOfflineClaim(server: MemoryServer, cityId: string): string {
  const claimId = `${cityId}_1700000000000`;
  server.database.offlineClaims.set(
    claimId,
    makeOfflineClaim({
      id: claimId,
      city_id: cityId,
      tax_by_class: { residential: 48_000, commercial: 24_000, industrial: 0, agricultural: 0 },
      maintenance: 0,
    }),
  );
  mustPresent(server.database.cities.get(cityId), 'city').last_offline_claim_id = claimId;
  return claimId;
}

async function beginAndVerifyViaCallback(
  server: MemoryServer,
  openid: string,
  playerId: string,
  txId: string,
  nonce: string,
): Promise<string> {
  const begun = mustOk(
    await server.call(
      { action: 'ad.begin', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money' },
      openid,
    ),
    (d) => adBeginResultSchema.parse(d),
  );
  const cb = await server.handleAdCallback(
    makeSignedCallbackPost(
      { transaction_id: txId, user_id: playerId, custom_data: begun.adGrantId },
      nonce,
    ),
  );
  expect(cb.statusCode).toBe(200);
  expect(JSON.parse(cb.body)).toEqual({ is_valid: true });
  return begun.adGrantId;
}

describe('激励视频与入账端到端集成（ad-e2e）', () => {
  it('fallback 退路与高税城视频资金：按 verified_tax_by_class 算金额（高于保底），enter / slot.preview / slot.select / city.sync 均带 adRuntime', async () => {
    const nowRef = { value: 1_700_000_000_000 };
    const server = createE2eServer(nowRef);
    const openid = 'e2e-fallback-player';

    const enterNew = mustOk(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => enterResultSchema.parse(d),
    );
    expect(adRuntimeSchema.parse(enterNew.adRuntime)).toMatchObject({
      adMode: 'fallback',
      freeGrantEnabled: true,
    });

    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      openid,
    );
    const preview = mustOk(
      await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => slotPreviewResultSchema.parse(d),
    );
    expect(preview.adRuntime?.freeGrantRemaining.reroll_slot).toBe(3);

    const selected = mustOk(
      await server.call(
        {
          action: 'slot.select',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview.current.slotId,
        },
        openid,
      ),
      (d) => slotSelectResultSchema.parse(d),
    );
    expect(selected.adRuntime?.adMode).toBe('fallback');

    const created = mustOk(
      await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId: preview.current.slotId,
          name: '高税城',
        },
        openid,
      ),
      (d) => cityCreateResultSchema.parse(d),
    );

    const highTax = {
      residential: 40_000,
      commercial: 30_000,
      industrial: 20_000,
      agricultural: 10_000,
    };
    const cityDoc = mustPresent(server.database.cities.get(created.city.cityId), 'city');
    cityDoc.verified_tax_by_class = highTax;
    cityDoc.verified_hours_milli = 1_000;
    const expectedAmount = computeVideoMoneyAmount(highTax, 1_000, 1);
    expect(expectedAmount).toBeGreaterThan(LEVEL_1_FLOOR);

    const activeData = mustOk(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
      (d) => enterResultSchema.parse(d),
    );
    expect(activeData.adRuntime?.videoMoneyAmount).toBe(expectedAmount);

    const begun = mustOk(
      await server.call(
        {
          action: 'ad.begin',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'video_money',
          cityId: created.city.cityId,
        },
        openid,
      ),
      (d) => adBeginResultSchema.parse(d),
    );
    expect(begun.videoMoneyAmount).toBe(expectedAmount);

    const completed = mustOk(
      await server.call(
        { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId: begun.adGrantId },
        openid,
      ),
      (d) => adCompleteResultSchema.parse(d),
    );
    expect(completed.status).toBe('executed');
    expect(completed.credit?.amount).toBe(expectedAmount);
    expect(completed.adRuntime.freeGrantRemaining.video_money).toBe(4);

    server.setOpsSwitch('ad_free_grant_limits', { video_money: 3 });
    nowRef.value += 60_000;
    const synced = mustOk(
      await server.call(
        makeSyncReq({
          cityId: created.city.cityId,
          sessionId: activeData.sessionId ?? created.sessionId,
          batchId: 'b-ad-rt',
          syncSeq: 0,
          clientSentAt: nowRef.value,
        }),
        openid,
      ),
      (d) => citySyncResultSchema.parse(d),
    );
    expect(synced.adRuntime?.freeGrantLimits.video_money).toBe(3);
    expect(synced.adRuntime?.freeGrantRemaining.video_money).toBe(2);
    expect(synced.freeGrantRemaining).toEqual(synced.adRuntime?.freeGrantRemaining);
  });

  it('SSV 模式：ad.begin -> adCallback -> ad.status / city.sync（含高税金额） / tick 2 分钟兜底全链路', async () => {
    const nowRef = { value: 1_700_000_000_000 };
    const server = createE2eServer(nowRef);
    server.setOpsSwitch('ad_mode', 'ssv');
    const openid = 'e2e-ssv-player';
    const ctx = await createActivePlayerCity(server, openid, '回调城');

    const highTax = {
      residential: 50_000,
      commercial: 25_000,
      industrial: 15_000,
      agricultural: 10_000,
    };
    const cityDoc = mustPresent(server.database.cities.get(ctx.cityId), 'city');
    cityDoc.verified_tax_by_class = highTax;
    cityDoc.verified_hours_milli = 1_000;
    const expectedAmount = computeVideoMoneyAmount(highTax, 1_000, 1);

    // 路径 1：ad.begin -> ad.complete 仍 pending -> adCallback 确认 -> ad.status 立即执行
    const b1 = mustOk(
      await server.call(
        { action: 'ad.begin', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money' },
        openid,
      ),
      (d) => adBeginResultSchema.parse(d),
    );
    const c1 = mustOk(
      await server.call(
        { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId: b1.adGrantId },
        openid,
      ),
      (d) => adCompleteResultSchema.parse(d),
    );
    expect(c1.status).toBe('pending');

    const cb1 = await server.handleAdCallback(
      makeSignedCallbackPost(
        { transaction_id: 'ssv-tx-1', user_id: ctx.playerId, custom_data: b1.adGrantId },
        'n-1',
      ),
    );
    expect(JSON.parse(cb1.body)).toEqual({ is_valid: true });

    const s1 = mustOk(
      await server.call(
        { action: 'ad.status', protocolVersion: PROTOCOL_VERSION, adGrantId: b1.adGrantId },
        openid,
      ),
      (d) => adStatusResultSchema.parse(d),
    );
    expect(s1.status).toBe('executed');
    expect(s1.credit?.amount).toBe(expectedAmount);

    // 路径 2：ad.begin -> adCallback -> city.sync 盖章后按同步后的 verified_tax_by_class 执行
    const grant2Id = await beginAndVerifyViaCallback(
      server,
      openid,
      ctx.playerId,
      'ssv-tx-2',
      'n-2',
    );
    nowRef.value += 60_000;
    const synced = mustOk(
      await server.call(
        makeSyncReq({
          cityId: ctx.cityId,
          sessionId: ctx.sessionId,
          batchId: 'b-ssv-sync',
          syncSeq: 0,
          clientSentAt: nowRef.value,
        }),
        openid,
      ),
      (d) => citySyncResultSchema.parse(d),
    );
    expect(synced.adResults).toHaveLength(1);
    expect(synced.adResults[0]?.adGrantId).toBe(grant2Id);
    const updatedCity = mustPresent(server.database.cities.get(ctx.cityId), 'city after sync');
    const syncedExpectedAmount = computeVideoMoneyAmount(
      updatedCity.verified_tax_by_class,
      updatedCity.verified_hours_milli,
      1,
    );
    expect(syncedExpectedAmount).toBeGreaterThan(LEVEL_1_FLOOR);
    expect(server.database.credits.get(`ad_money:${grant2Id}`)?.amount).toBe(syncedExpectedAmount);

    // 路径 2b：city.sync 抢先执行 grant2Id 后，客户端再调用 ad.complete 应幂等返回 executed + 完整 credit
    const replayComplete = mustOk(
      await server.call(
        { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId: grant2Id },
        openid,
      ),
      (d) => adCompleteResultSchema.parse(d),
    );
    expect(replayComplete.status).toBe('executed');
    expect(replayComplete.credit?.id).toBe(`ad_money:${grant2Id}`);
    expect(replayComplete.credit?.amount).toBe(syncedExpectedAmount);

    // 路径 3：ad.begin -> adCallback -> 未满 2 分钟 tick 不执行，满 2 分钟 tick 兜底自动执行
    const grant3Id = await beginAndVerifyViaCallback(
      server,
      openid,
      ctx.playerId,
      'ssv-tx-3',
      'n-3',
    );
    nowRef.value += 90_000;
    const earlyTick = await server.runTick({ budgetMs: 500 });
    expect(earlyTick.executedAdGrants).toBe(0);
    expect(server.database.adGrants.get(grant3Id)?.state).toBe('verified');

    nowRef.value += 31_000;
    const dueTick = await server.runTick({ budgetMs: 500 });
    expect(dueTick.executedAdGrants).toBe(1);
    expect(server.database.adGrants.get(grant3Id)?.state).toBe('executed');
    expect(server.database.credits.get(`ad_money:${grant3Id}`)?.amount).toBe(syncedExpectedAmount);
  });

  it('ad.freeClaim 每日上限 AD_LIMIT_REACHED、end_city 不限次、升级信翻倍与离线卡翻倍/延长各只成功一次', async () => {
    const nowRef = { value: 1_700_000_000_000 };
    const server = createE2eServer(nowRef);
    const openid = 'e2e-free-player';
    const ctx = await createActivePlayerCity(server, openid, '直领城');

    // 1. 升级信翻倍只成功一次
    const mailId = seedLevelRewardAndMail(server, ctx.playerId, ctx.cityId, nowRef.value);
    const dblLvlData = mustOk(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'double_level_reward',
          targetId: mailId,
        },
        openid,
      ),
      (d) => adFreeClaimResultSchema.parse(d),
    );
    expect(dblLvlData.credit?.id).toBe(`level_reward_double:${mailId}`);
    expect(dblLvlData.extraCredit?.id).toBe(`level_reward:${mailId}`);

    const dblLvl2 = await server.call(
      {
        action: 'ad.freeClaim',
        protocolVersion: PROTOCOL_VERSION,
        purpose: 'double_level_reward',
        targetId: mailId,
      },
      openid,
    );
    expect(dblLvl2).toMatchObject({ ok: false, code: 'AD_ALREADY_CONSUMED' });

    // 2. 离线卡翻倍与延长各只成功一次（先翻倍再延长 -> 延长笔按双倍入账）
    const claimId = seedLatestOfflineClaim(server, ctx.cityId);
    const offDbl1 = mustOk(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'double_offline',
          cityId: ctx.cityId,
          targetId: claimId,
        },
        openid,
      ),
      (d) => adFreeClaimResultSchema.parse(d),
    );
    expect(offDbl1.credit?.amount).toBe(72_000);
    expect(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'double_offline',
          cityId: ctx.cityId,
          targetId: claimId,
        },
        openid,
      ),
    ).toMatchObject({ ok: false, code: 'AD_ALREADY_CONSUMED' });

    const offExt1 = mustOk(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'extend_offline',
          cityId: ctx.cityId,
          targetId: claimId,
        },
        openid,
      ),
      (d) => adFreeClaimResultSchema.parse(d),
    );
    expect(offExt1.credit?.amount).toBe(72_000);
    expect(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'extend_offline',
          cityId: ctx.cityId,
          targetId: claimId,
        },
        openid,
      ),
    ).toMatchObject({ ok: false, code: 'AD_ALREADY_CONSUMED' });

    // 3. video_money 每日上限 5 次，第 6 次返回 AD_LIMIT_REACHED
    for (let i = 0; i < 5; i += 1) {
      const ok = await server.call(
        { action: 'ad.freeClaim', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money' },
        openid,
      );
      expect(ok.ok).toBe(true);
    }
    expect(
      await server.call(
        { action: 'ad.freeClaim', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money' },
        openid,
      ),
    ).toMatchObject({ ok: false, code: 'AD_LIMIT_REACHED' });

    // 4. 关闭 ad_free_grant_enabled 后，end_city 仍可不限次执行（原子置 ending 并快速归档，可立刻开新城再结束），重复结束同一城报 CITY_ENDED
    server.setOpsSwitch('ad_free_grant_enabled', false);
    let currentCityId = ctx.cityId;
    for (let i = 0; i < 3; i += 1) {
      const endData = mustOk(
        await server.call(
          {
            action: 'ad.freeClaim',
            protocolVersion: PROTOCOL_VERSION,
            purpose: 'end_city',
            cityId: currentCityId,
          },
          openid,
        ),
        (d) => adFreeClaimResultSchema.parse(d),
      );
      expect(endData.cityEndEnqueued).toBe(true);
      expect(server.database.jobs.has(`city_end_${currentCityId}`)).toBe(true);
      expect(server.database.cities.get(currentCityId)?.status).toBe('history');

      expect(
        await server.call(
          {
            action: 'ad.freeClaim',
            protocolVersion: PROTOCOL_VERSION,
            purpose: 'end_city',
            cityId: currentCityId,
          },
          openid,
        ),
      ).toMatchObject({ ok: false, code: 'CITY_ENDED' });

      if (i < 2) {
        const nextPreview = mustOk(
          await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
          (d) => slotPreviewResultSchema.parse(d),
        );
        const nextCity = mustOk(
          await server.call(
            {
              action: 'city.create',
              protocolVersion: PROTOCOL_VERSION,
              slotId: nextPreview.current.slotId,
              name: `续建城${String(i + 2)}`,
            },
            openid,
          ),
          (d) => cityCreateResultSchema.parse(d),
        );
        currentCityId = nextCity.city.cityId;
      }
    }
  });

  it('free_grant 直接加速未同步工地后，下一次 city.sync 工期核验顺利放行不回退；服务端已取消边界工地拒绝加速', async () => {
    const baseTime = 1_700_000_000_000;
    const nowRef = { value: baseTime };
    const server = createE2eServer(nowRef);
    const openid = 'e2e-speedup-player';
    const ctx = await createActivePlayerCity(server, openid, '加速城');

    const slot = mustPresent(server.database.slots.get(ctx.slotId), 'slot');
    server.database.terrainFiles.set(
      mustPresent(slot.terrain_file_id, 'terrain_file_id'),
      buildFlatLandTerrain(),
    );
    const cityDoc = mustPresent(server.database.cities.get(ctx.cityId), 'city');
    cityDoc.level = 4;
    cityDoc.money = 10_000_000;

    // 服务端已取消的边界工地 999 应被拒绝
    server.database.borderPairs.set(`${ctx.slotId}_c_1_1_2`, {
      id: `${ctx.slotId}_c_1_1_2`,
      slot_a: ctx.slotId,
      slot_b: 'c_1_1_2',
      city_a: ctx.cityId,
      city_b: null,
      version: 1,
      ports: {
        highway: {
          cell: 40,
          side_a: { head: 'none', cancelled_construction: 999 },
          side_b: { head: 'none' },
        },
      },
    });
    expect(
      await server.call(
        {
          action: 'ad.begin',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'speed_up_construction',
          cityId: ctx.cityId,
          targetId: '999',
        },
        openid,
      ),
    ).toMatchObject({ ok: false, code: 'AD_GRANT_NOT_FOUND' });

    // 未同步进 CTVF 的新建医院工地 600 允许直接加速（free_grant 1800s）
    const freeSpeedup = mustOk(
      await server.call(
        {
          action: 'ad.freeClaim',
          protocolVersion: PROTOCOL_VERSION,
          purpose: 'speed_up_construction',
          cityId: ctx.cityId,
          targetId: '600',
        },
        openid,
      ),
      (d) => adFreeClaimResultSchema.parse(d),
    );
    expect(freeSpeedup.speedupSec).toBe(1_800);

    // 1 分钟后上报两座医院完工：600 已通过 free_grant 加速变为 active，未加速的 601 退回 constructing
    const roadCost = 8 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const hospitalCost = BALANCE_CONFIG_V1.money.publicServices.hospital.buildCost;
    nowRef.value = baseTime + 60_000;
    const parsedSync = mustOk(
      await server.call(
        makeSyncReq(
          {
            cityId: ctx.cityId,
            sessionId: ctx.sessionId,
            batchId: 'b-speedup-finish',
            syncSeq: 0,
            clientSentAt: nowRef.value,
          },
          {
            moneyDelta: -(roadCost + hospitalCost * 2),
            expenseReported: roadCost + hospitalCost * 2,
            changes: emptyChanges({
              roadsUpsert: [
                {
                  id: 1,
                  grade: 'two_lane',
                  elevated: false,
                  tiles: [
                    tileIndexOf(10, 12),
                    tileIndexOf(11, 12),
                    tileIndexOf(12, 12),
                    tileIndexOf(13, 12),
                    tileIndexOf(14, 12),
                    tileIndexOf(15, 12),
                    tileIndexOf(16, 12),
                    tileIndexOf(17, 12),
                  ],
                  length: 8,
                },
              ],
              objectsUpsert: [
                {
                  id: 60,
                  kind: 'public_service',
                  subtype: 'hospital',
                  level: 1,
                  anchorX: 10,
                  anchorY: 13,
                  width: 3,
                  depth: 3,
                  status: 'active',
                  startedAt: baseTime,
                  finishAt: baseTime + 60_000,
                },
                {
                  id: 61,
                  kind: 'public_service',
                  subtype: 'hospital',
                  level: 1,
                  anchorX: 14,
                  anchorY: 13,
                  width: 3,
                  depth: 3,
                  status: 'active',
                  startedAt: baseTime,
                  finishAt: baseTime + 60_000,
                },
              ],
              constructionsUpsert: [
                {
                  id: 600,
                  objectId: 60,
                  kind: 'build',
                  fromLevel: 0,
                  toLevel: 1,
                  paid: hospitalCost,
                  startedAt: baseTime,
                  finishAt: baseTime + 60_000,
                  undoUntil: baseTime + 10_000,
                },
                {
                  id: 601,
                  objectId: 61,
                  kind: 'build',
                  fromLevel: 0,
                  toLevel: 1,
                  paid: hospitalCost,
                  startedAt: baseTime,
                  finishAt: baseTime + 60_000,
                  undoUntil: baseTime + 10_000,
                },
              ],
            }),
          },
        ),
        openid,
      ),
      (d) => citySyncResultSchema.parse(d),
    );
    expect(parsedSync.adjustDelta).toBe(0);

    const verifiedFile = mustPresent(
      server.database.cities.get(ctx.cityId)?.verified_file,
      'verified_file',
    );
    const verifiedBytes = mustPresent(
      await server.downloadCloudFile(verifiedFile),
      'verifiedBytes',
    );
    const decoded = decodeVerifiedState(verifiedBytes);
    expect(decoded.objects.find((o) => o.id === 60)?.status).toBe('active');
    expect(decoded.objects.find((o) => o.id === 61)?.status).toBe('constructing');
  });
});
