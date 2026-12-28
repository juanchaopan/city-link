import {
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';

async function preparePlayer(server: MemoryServer, openid: string): Promise<void> {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(enterRes.ok).toBe(true);
  const agreeRes = await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  expect(agreeRes.ok).toBe(true);
}

function seedHeldOffer(
  server: MemoryServer,
  playerId: string,
  slotId: string,
  offeredAt: number,
  expiresAt: number,
): void {
  const slot = server.database.slots.get(slotId);
  if (slot) {
    slot.held_by = playerId;
    slot.held_until = expiresAt;
    slot.held_for = 'start';
  }
  server.database.slotOffers.set(`seed-offer-${slotId}`, {
    id: `seed-offer-${slotId}`,
    player_id: playerId,
    slot_id: slotId,
    offered_at: offeredAt,
    expires_at: expiresAt,
    via_ad_grant_id: null,
    chosen: false,
    invalidated: false,
    replaced_taken: false,
  });
}

async function prepareAndPreviewSlot(server: MemoryServer, openid: string): Promise<string> {
  await preparePlayer(server, openid);
  const res = await server.call(
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error('slot.preview failed');
  return slotPreviewResultSchema.parse(res.data).current.slotId;
}

function openRemainingRegionsWithFiveFreeInLast(server: MemoryServer): void {
  for (const regId of ['c_1_3', 'c_1_4']) {
    const reg = server.database.regions.get(regId);
    if (reg) reg.state = 'open';
  }
  for (let seq = 1; seq <= 16; seq += 1) {
    const slot = server.database.slots.get(`c_1_4_${String(seq)}`);
    if (!slot) continue;
    slot.terrain_ready = true;
    slot.terrain_file_id = `memory://terrain/c1/v1/${slot.id}.bin.gz`;
    slot.free = seq > 11;
    slot.city_id = seq <= 11 ? `bot_${String(seq)}` : null;
  }
  const reg4 = server.database.regions.get('c_1_4');
  if (reg4) reg4.city_count = 11;
}

describe('世界服务：位置分配、留位、旧线头预览与分段开地区', () => {
  it('按国家 → 地区 → 位置 1..16 顺序分配空位，并跳过他人有效留位', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    await preparePlayer(server, 'openid-a');
    await preparePlayer(server, 'openid-b');
    await preparePlayer(server, 'openid-c');

    const resA = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-a',
    );
    const resB = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-b',
    );
    const resC = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-c',
    );

    expect(resA.ok && resB.ok && resC.ok).toBe(true);
    if (!resA.ok || !resB.ok || !resC.ok) return;

    const pA = slotPreviewResultSchema.parse(resA.data);
    const pB = slotPreviewResultSchema.parse(resB.data);
    const pC = slotPreviewResultSchema.parse(resC.data);

    expect(pA.current.slotId).toBe('c_1_1_1');
    expect(pB.current.slotId).toBe('c_1_1_2');
    expect(pC.current.slotId).toBe('c_1_1_3');
    expect(pA.previousSlotTaken).toBe(false);
    expect(pB.regionMini.cells.find((c) => c.slotId === 'c_1_1_1')?.status).toBe('held');
    expect(pB.regionMini.cells.find((c) => c.slotId === 'c_1_1_2')?.status).toBe('current');
  });

  it('留位 30 分钟过期后可重新分配给其他玩家，原玩家再次预览收到 previousSlotTaken=true', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await preparePlayer(server, 'openid-hold-1');
    await preparePlayer(server, 'openid-hold-2');

    const firstA = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-hold-1',
    );
    expect(firstA.ok).toBe(true);
    if (!firstA.ok) return;
    const dataA = slotPreviewResultSchema.parse(firstA.data);
    expect(dataA.current.slotId).toBe('c_1_1_1');
    expect(dataA.current.heldUntil).toBe(nowMs + BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000);

    // 推进超过 30 分钟留位有效期
    nowMs += BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000 + 1_000;

    const firstB = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-hold-2',
    );
    expect(firstB.ok).toBe(true);
    if (!firstB.ok) return;
    const dataB = slotPreviewResultSchema.parse(firstB.data);
    expect(dataB.current.slotId).toBe('c_1_1_1');

    const retryA = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-hold-1',
    );
    expect(retryA.ok).toBe(true);
    if (!retryA.ok) return;
    const retryDataA = slotPreviewResultSchema.parse(retryA.data);
    expect(retryDataA.previousSlotTaken).toBe(true);
    expect(retryDataA.current.slotId).toBe('c_1_1_2');
  });

  it('每人最多保留 3 个有效留位，超出时释放最早一条，并支持 slot.select 免费切回', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await preparePlayer(server, 'openid-multi');

    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-multi',
    );
    expect(enterRes.ok).toBe(true);
    if (!enterRes.ok) return;
    const playerId = (enterRes.data as { playerId: string }).playerId;

    // 模拟玩家已持有 3 个最近看过的有效留位（c_1_1_1, c_1_1_2, c_1_1_3）
    const ttlMs = BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000;
    for (let i = 1; i <= 3; i += 1) {
      seedHeldOffer(server, playerId, `c_1_1_${String(i)}`, nowMs + i * 10, nowMs + ttlMs);
    }

    // 免费切回 c_1_1_1
    nowMs += 1_000;
    const selectedRes = await server.call(
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1' },
      'openid-multi',
    );
    expect(selectedRes.ok).toBe(true);
    if (!selectedRes.ok) return;
    const selected = slotPreviewResultSchema.parse(selectedRes.data);
    expect(selected.current.slotId).toBe('c_1_1_1');
    expect(selected.previousSlotTaken).toBe(false);
    expect(selected.recentOffers).toHaveLength(3);

    // 模拟第 4 条曾看过的留位 c_1_1_5 已被他人占走，切选时自动分配 c_1_1_4 并释放最旧的 c_1_1_2
    seedHeldOffer(server, playerId, 'c_1_1_5', nowMs + 50, nowMs + ttlMs);
    const slot5 = server.database.slots.get('c_1_1_5');
    if (slot5) {
      slot5.free = false;
      slot5.city_id = 'someone-else';
    }

    nowMs += 1_000;
    const selectStale = await server.call(
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_5' },
      'openid-multi',
    );
    expect(selectStale.ok).toBe(true);
    if (!selectStale.ok) return;
    const afterCap = slotPreviewResultSchema.parse(selectStale.data);
    expect(afterCap.previousSlotTaken).toBe(true);
    expect(afterCap.current.slotId).toBe('c_1_1_4');
    expect(afterCap.recentOffers).toHaveLength(3);
    // 最旧的 c_1_1_2 的留位已被释放
    expect(server.database.slots.get('c_1_1_2')?.held_by).toBeNull();
  });

  it('预览返回 4×4 地区缩略图与相邻 border_pair 旧线头（含邻居头像与名称）', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    await preparePlayer(server, 'openid-neighbor');
    await preparePlayer(server, 'openid-viewer');

    // 先让 neighbor 在 c_1_1_1 建城
    const previewN = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-neighbor',
    );
    expect(previewN.ok).toBe(true);
    if (!previewN.ok) return;
    const nSlotId = slotPreviewResultSchema.parse(previewN.data).current.slotId;

    const createN = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: nSlotId, name: '星澜港' },
      'openid-neighbor',
    );
    expect(createN.ok).toBe(true);
    if (!createN.ok) return;
    const neighborCityId = (createN.data as { city: { cityId: string } }).city.cityId;

    // 紧邻 c_1_1_1 的下一个空位是 c_1_1_2，在其共享边预埋高速和铁路旧线头
    server.seedLegacyBorderStub({
      slotId: 'c_1_1_2',
      neighborSlotId: nSlotId,
      neighborCityId,
      kind: 'highway',
      cell: 120,
    });
    server.seedLegacyBorderStub({
      slotId: 'c_1_1_2',
      neighborSlotId: nSlotId,
      neighborCityId,
      kind: 'rail',
      cell: 180,
    });

    const previewV = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-viewer',
    );
    expect(previewV.ok).toBe(true);
    if (!previewV.ok) return;
    const viewerData = slotPreviewResultSchema.parse(previewV.data);

    expect(viewerData.current.slotId).toBe('c_1_1_2');
    expect(viewerData.regionMini.cells).toHaveLength(16);
    expect(viewerData.regionMini.cells.find((c) => c.slotId === nSlotId)?.status).toBe('occupied');
    expect(viewerData.current.legacyStubs).toHaveLength(2);
    expect(viewerData.current.legacyStubs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'highway',
          cell: 120,
          neighborName: '星澜港',
        }),
        expect.objectContaining({
          kind: 'rail',
          cell: 180,
          neighborName: '星澜港',
        }),
      ]),
    );
  });

  it('open_region 分段生成（batchSize=1 与 batchSize=4）：16 块全就绪前为 generating 且预览报 WORLD_PREPARING', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({
      now: () => {
        nowMs += 100;
        return nowMs;
      },
      pregenerateInitialRegion: false,
    });
    await preparePlayer(server, 'openid-cold');

    // 世界为空时预览应返回 WORLD_PREPARING
    const beforeOpen = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-cold',
    );
    expect(beforeOpen).toMatchObject({ ok: false, code: 'WORLD_PREPARING' });

    // batchSize=1 且单次预算仅够执行 1 段，生成第 1 块后地区仍为 generating
    const tick1 = await server.runTick({ budgetMs: 1_000, openRegionBatchSize: 1 });
    expect(tick1.generatedSlots).toBe(1);
    expect(tick1.openedRegions).toBe(0);
    expect(server.database.regions.get('c_1_1')?.state).toBe('generating');

    // 仍未就绪前预览继续报 WORLD_PREPARING
    const midOpen = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-cold',
    );
    expect(midOpen).toMatchObject({ ok: false, code: 'WORLD_PREPARING' });

    // 用 batchSize=4 跑完剩余 15 块，16 块全部完成才置为 open
    let totalOpened = 0;
    for (let i = 0; i < 6; i += 1) {
      if (server.database.regions.get('c_1_1')?.state === 'open') break;
      const tickN = await server.runTick({ budgetMs: 1_000, openRegionBatchSize: 4 });
      totalOpened += tickN.openedRegions;
    }

    expect(totalOpened).toBe(1);
    expect(server.database.regions.get('c_1_1')?.state).toBe('open');
    const readySlots = Array.from(server.database.slots.values()).filter(
      (s) => s.region_id === 'c_1_1' && s.terrain_ready && s.free,
    );
    expect(readySlots).toHaveLength(16);

    const afterOpen = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-cold',
    );
    expect(afterOpen.ok).toBe(true);
  }, 15_000);

  it('地区剩余 <= 4 个空位时预生成下一地区，末地区剩 <= 4 空位时入队 prepare_country，已开放下区不连锁预生成', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });

    // 占满 c_1_1 的前 11 个位置（剩 5 个空位，尚未触发预生成）
    for (let i = 1; i <= 11; i += 1) {
      const openid = `p-r1-${String(i)}`;
      const slotId = await prepareAndPreviewSlot(server, openid);
      const created = await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId,
          name: `城一${String(i)}`,
        },
        openid,
      );
      expect(created.ok).toBe(true);
    }
    expect(server.database.jobs.has('open_region_c_1_2')).toBe(false);

    // 第 12 座城落成（剩 4 个空位 <= 4），应入队 open_region_c_1_2
    const slot12 = await prepareAndPreviewSlot(server, 'p-r1-12');
    const twelfth = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: slot12,
        name: '城一12',
      },
      'p-r1-12',
    );
    expect(twelfth.ok).toBe(true);
    expect(server.database.jobs.has('open_region_c_1_2')).toBe(true);

    // 模拟 c_1_2 已开放后，在 c_1_1 建第 13/14/15 座城不会提前触发 c_1_3、c_1_4 或 c_2
    const reg2 = server.database.regions.get('c_1_2');
    if (reg2) reg2.state = 'open';
    for (let i = 13; i <= 15; i += 1) {
      const openid = `p-r1-${String(i)}`;
      const slotId = await prepareAndPreviewSlot(server, openid);
      const created = await server.call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId,
          name: `城一${String(i)}`,
        },
        openid,
      );
      expect(created.ok).toBe(true);
    }
    expect(server.database.jobs.has('open_region_c_1_3')).toBe(false);
    expect(server.database.jobs.has('open_region_c_1_4')).toBe(false);
    expect(server.database.jobs.has('prepare_country_c_2')).toBe(false);
    expect(server.database.countries.has('c_2')).toBe(false);

    // 模拟本国其余地区已开放，且末地区 c_1_4 仅剩 5 个空位
    openRemainingRegionsWithFiveFreeInLast(server);

    await preparePlayer(server, 'p-r4-12');
    const enter4 = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'p-r4-12',
    );
    expect(enter4.ok).toBe(true);
    if (!enter4.ok) return;
    const p4Id = (enter4.data as { playerId: string }).playerId;
    seedHeldOffer(server, p4Id, 'c_1_4_12', nowMs, nowMs + 60_000);

    const countryTrigger = await server.call(
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_4_12',
        name: '末区新城',
      },
      'p-r4-12',
    );
    expect(countryTrigger.ok).toBe(true);

    // 建城请求不阻塞同步创建 c_2，而是入队幂等后台任务 prepare_country_c_2
    expect(server.database.countries.has('c_2')).toBe(false);
    expect(server.database.jobs.has('prepare_country_c_2')).toBe(true);

    // 定时 tick 执行 prepare_country_c_2 后才创建 c_2 并入队 open_region_c_2_1
    await server.runTick({ budgetMs: 2_000, openRegionBatchSize: 1 });
    expect(server.database.countries.has('c_2')).toBe(true);
    expect(server.database.jobs.has('open_region_c_2_1')).toBe(true);
  });

  it('slot.preview 正确拦截未同意隐私、受限账号、新玩家暂缓与已有在用城市', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });

    // 未同意隐私 -> BAD_REQUEST
    const enter1 = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-guard-1',
    );
    expect(enter1.ok).toBe(true);
    expect(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'openid-guard-1',
      ),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 同意隐私但开启 new_player_paused -> NEW_PLAYER_PAUSED
    await preparePlayer(server, 'openid-guard-1');
    server.setOpsSwitch('new_player_paused', true);
    expect(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'openid-guard-1',
      ),
    ).toMatchObject({ ok: false, code: 'NEW_PLAYER_PAUSED' });
    server.setOpsSwitch('new_player_paused', false);

    // 已有在用城 -> SYNC_CONFLICT
    const slotId = await prepareAndPreviewSlot(server, 'openid-guard-1');
    const created = await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: '守卫城' },
      'openid-guard-1',
    );
    expect(created.ok).toBe(true);
    expect(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'openid-guard-1',
      ),
    ).toMatchObject({ ok: false, code: 'SYNC_CONFLICT' });

    // 账号受限 -> ACCOUNT_RESTRICTED
    await preparePlayer(server, 'openid-restricted-1');
    const rEnter = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-restricted-1',
    );
    if (!rEnter.ok) return;
    const rPlayer = server.database.players.get((rEnter.data as { playerId: string }).playerId);
    if (rPlayer) rPlayer.status = 'restricted';
    expect(
      await server.call(
        { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
        'openid-restricted-1',
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
  });

  it('rerollSlot 首城按 terrain_score 加权抽选、开新城等权抽选且不受 new_player_paused 限制', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await preparePlayer(server, 'openid-reroll-1');
    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-reroll-1',
    );
    expect(enterRes.ok).toBe(true);
    if (!enterRes.ok) return;
    const playerId = (enterRes.data as { playerId: string }).playerId;
    const player = server.database.players.get(playerId);
    if (!player) throw new Error('player missing');

    // 先触发初始地区懒加载地形摘要，再覆写前 4 个候选槽位（排除 c_1_1_1 后为 c_1_1_2..5）的地形分
    const initPreview = await server.call(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      'openid-reroll-1',
    );
    expect(initPreview.ok).toBe(true);
    const scoreById: Record<string, number> = {
      c_1_1_2: 10,
      c_1_1_3: 10,
      c_1_1_4: 10,
      c_1_1_5: 170,
    };
    for (const [id, score] of Object.entries(scoreById)) {
      const slot = server.database.slots.get(id);
      if (slot) slot.terrain_score = score;
    }

    // 1. 首城（isNewCity=false）：在 [0, 1) 均匀独立采样 200 次，高分位 c_1_1_5 占比应远高于低分位 c_1_1_2
    let firstCityHighHits = 0;
    let firstCityLowHits = 0;
    for (let i = 0; i < 200; i += 1) {
      const u = (i + 0.5) / 200;
      const res = await server.app.world.rerollSlot({
        player,
        currentSlotId: 'c_1_1_1',
        newPlayerPaused: false,
        previousCityName: null,
        isNewCity: false,
        randomFloat: () => u,
      });
      expect(res.current.slotId).not.toBe('c_1_1_1');
      if (res.current.slotId === 'c_1_1_5') firstCityHighHits += 1;
      if (res.current.slotId === 'c_1_1_2') firstCityLowHits += 1;
      await server.app.world.releaseSlotOfferHold(
        playerId,
        res.current.slotId,
        res.current.offerId,
      );
    }
    // 理论权重：170/200 = 85% vs 10/200 = 5%
    expect(firstCityHighHits).toBeGreaterThan(150);
    expect(firstCityLowHits).toBeLessThan(20);

    // 首城受 new_player_paused 拦截
    await expect(
      server.app.world.rerollSlot({
        player,
        currentSlotId: 'c_1_1_1',
        newPlayerPaused: true,
        previousCityName: null,
        isNewCity: false,
      }),
    ).rejects.toMatchObject({ code: 'NEW_PLAYER_PAUSED' });

    // 2. 开新城（isNewCity=true）：等权独立抽选（4 候选各约 25%）且不受 new_player_paused 限制
    const newCityCounts = new Map<string, number>();
    for (let i = 0; i < 40; i += 1) {
      const u = (i + 0.5) / 40;
      const res = await server.app.world.rerollSlot({
        player,
        currentSlotId: 'c_1_1_1',
        newPlayerPaused: true,
        previousCityName: '旧城',
        viaAdGrantId: 'ad-r1',
        isNewCity: true,
        randomFloat: () => u,
      });
      newCityCounts.set(res.current.slotId, (newCityCounts.get(res.current.slotId) ?? 0) + 1);
      await server.app.world.releaseSlotOfferHold(
        playerId,
        res.current.slotId,
        res.current.offerId,
      );
    }
    expect(newCityCounts.get('c_1_1_2')).toBe(10);
    expect(newCityCounts.get('c_1_1_3')).toBe(10);
    expect(newCityCounts.get('c_1_1_4')).toBe(10);
    expect(newCityCounts.get('c_1_1_5')).toBe(10);
  });

  it('rerollSlot 候选池排除玩家全部有效留位，deferHoldLimit 回滚时完好保留既有 3 个留位', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await preparePlayer(server, 'openid-reroll-defer');
    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-reroll-defer',
    );
    if (!enterRes.ok) return;
    const playerId = (enterRes.data as { playerId: string }).playerId;
    const player = server.database.players.get(playerId);
    if (!player) throw new Error('player missing');

    const ttlMs = BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000;
    seedHeldOffer(server, playerId, 'c_1_1_1', nowMs + 10, nowMs + ttlMs);
    seedHeldOffer(server, playerId, 'c_1_1_2', nowMs + 20, nowMs + ttlMs);
    seedHeldOffer(server, playerId, 'c_1_1_3', nowMs + 30, nowMs + ttlMs);

    nowMs += 500;
    const deferred = await server.app.world.rerollSlot({
      player,
      currentSlotId: 'c_1_1_3',
      newPlayerPaused: false,
      previousCityName: null,
      isNewCity: true,
      deferHoldLimit: true,
      randomFloat: () => 0, // 候选 [c_1_1_4, c_1_1_5, c_1_1_6, c_1_1_7] -> 绝不抽回 c_1_1_1/2/3
    });
    expect(deferred.current.slotId).toBe('c_1_1_4');
    expect(server.database.slots.get('c_1_1_1')?.held_by).toBe(playerId);
    expect(server.database.slots.get('c_1_1_2')?.held_by).toBe(playerId);
    expect(server.database.slots.get('c_1_1_3')?.held_by).toBe(playerId);

    // 失败回滚释放新留位后，原 3 个有效留位全部完好无损
    await server.app.world.releaseSlotOfferHold(
      playerId,
      deferred.current.slotId,
      deferred.current.offerId,
    );
    expect(server.database.slots.get('c_1_1_4')?.held_by).toBeNull();
    expect(server.database.slots.get('c_1_1_1')?.held_by).toBe(playerId);
    expect(server.database.slots.get('c_1_1_2')?.held_by).toBe(playerId);
    expect(server.database.slots.get('c_1_1_3')?.held_by).toBe(playerId);
  });

  it('rerollSlot 维护 3 留位上限、支持并发抢占回退候选池并在无其他空位时抛 NO_ALTERNATIVE_SLOT', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await preparePlayer(server, 'openid-reroll-cap');
    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-reroll-cap',
    );
    if (!enterRes.ok) return;
    const playerId = (enterRes.data as { playerId: string }).playerId;
    const player = server.database.players.get(playerId);
    if (!player) throw new Error('player missing');

    // 先持有 3 个有效留位（c_1_1_1 最旧，c_1_1_2，c_1_1_3 最新）
    const ttlMs = BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000;
    seedHeldOffer(server, playerId, 'c_1_1_1', nowMs + 10, nowMs + ttlMs);
    seedHeldOffer(server, playerId, 'c_1_1_2', nowMs + 20, nowMs + ttlMs);
    seedHeldOffer(server, playerId, 'c_1_1_3', nowMs + 30, nowMs + ttlMs);

    // 正式换出第 4 个不同槽位 c_1_1_7 -> 最旧的 c_1_1_1 留位自动释放，recentOffers 维持 3 条
    nowMs += 1_000;
    const rerolled = await server.app.world.rerollSlot({
      player,
      currentSlotId: 'c_1_1_3',
      newPlayerPaused: false,
      previousCityName: null,
      isNewCity: true,
      randomFloat: () => 0.99, // 候选 [c_1_1_4, c_1_1_5, c_1_1_6, c_1_1_7] -> 命中 c_1_1_7
    });
    expect(rerolled.current.slotId).toBe('c_1_1_7');
    expect(rerolled.recentOffers).toHaveLength(3);
    expect(server.database.slots.get('c_1_1_1')?.held_by).toBeNull();

    // 测试 releaseSlotOfferHold 回滚释放
    await server.app.world.releaseSlotOfferHold(
      playerId,
      rerolled.current.slotId,
      rerolled.current.offerId,
    );
    expect(server.database.slots.get('c_1_1_7')?.held_by).toBeNull();

    // 除当前位 c_1_1_3 外把其余所有空位标记被他人占用 -> 抛 NO_ALTERNATIVE_SLOT
    for (const slot of server.database.slots.values()) {
      if (slot.id !== 'c_1_1_3' && slot.free) {
        slot.held_by = 'other-player';
        slot.held_until = nowMs + ttlMs;
      }
    }
    await expect(
      server.app.world.rerollSlot({
        player,
        currentSlotId: 'c_1_1_3',
        newPlayerPaused: false,
        previousCityName: null,
        isNewCity: false,
      }),
    ).rejects.toMatchObject({ code: 'NO_ALTERNATIVE_SLOT' });
  });

  it('rerollSlot 抽中槽位被并发抢占时自动回退候选池其余空位，全部失败抛 NO_ALTERNATIVE_SLOT', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    await preparePlayer(server, 'openid-reroll-race');
    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-reroll-race',
    );
    if (!enterRes.ok) return;
    const playerId = (enterRes.data as { playerId: string }).playerId;
    const player = server.database.players.get(playerId);
    if (!player) throw new Error('player missing');

    // 使用独立 WorldRepository 包装：第一次 tryHoldSlot 模拟并发被抢走返回 false，第二次放行
    const { createMemoryWorldRepository } =
      await import('../../../adapters/memory/world-repository');
    const { createMemoryIdGenerator } = await import('../../../adapters/memory/id-generator');
    const { createWorldService } = await import('./world-service');
    const baseRepo = createMemoryWorldRepository(server.database);
    const attemptedSlotIds: string[] = [];
    let rejectRemaining = 1;
    const racingWorld = createWorldService({
      repository: {
        ...baseRepo,
        tryHoldSlot: (input) => {
          attemptedSlotIds.push(input.slotId);
          if (rejectRemaining > 0) {
            rejectRemaining -= 1;
            return Promise.resolve(false);
          }
          return baseRepo.tryHoldSlot(input);
        },
      },
      terrain: server.app.terrain,
      generateId: createMemoryIdGenerator('race'),
      now: () => nowMs,
    });

    const res = await racingWorld.rerollSlot({
      player,
      currentSlotId: 'c_1_1_1',
      newPlayerPaused: false,
      previousCityName: null,
      isNewCity: true,
      randomFloat: () => 0, // 每次选剩余候选第一个：先试 c_1_1_2 被拒，再回退 c_1_1_3 成功
    });
    expect(attemptedSlotIds).toEqual(['c_1_1_2', 'c_1_1_3']);
    expect(res.current.slotId).toBe('c_1_1_3');

    // 全部 4 个候选都被并发抢走 -> NO_ALTERNATIVE_SLOT
    attemptedSlotIds.length = 0;
    rejectRemaining = 10;
    await expect(
      racingWorld.rerollSlot({
        player,
        currentSlotId: 'c_1_1_1',
        newPlayerPaused: false,
        previousCityName: null,
        isNewCity: true,
        randomFloat: () => 0,
      }),
    ).rejects.toMatchObject({ code: 'NO_ALTERNATIVE_SLOT' });
    expect(attemptedSlotIds).toHaveLength(4);
  });
});
