import {
  cityCreateResultSchema,
  cityNeighborsResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  MAX_NEIGHBOR_TRUNK_LINES,
  MAX_NEIGHBOR_TRUNK_POINTS,
  MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
  neighborCitySummarySchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type CitySyncRequest,
  type SyncChanges,
} from '@city-link/protocol';
import {
  CONFIG_VERSION,
  createEmptyVerifiedState,
  isFlatTile,
  isWaterAt,
  tileIndexOf,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryContentModerator } from '../../../adapters/memory/content-moderator';
import { memoryHashOpenid } from '../../../adapters/memory/hash-openid';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import { createMemoryIdentityRepository } from '../../../adapters/memory/identity-repository';
import {
  createMemoryJobQueueRepository,
  createMemoryOpsSwitchRepository,
} from '../../../adapters/memory/ops-repository';
import { createMemoryTerrainStorage } from '../../../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createGameApp } from '../../../app';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { buildPlannedCitySnapshot, extractTrunkLinesFromVerified } from './city-snapshot';
import { decodeTerrainView } from './terrain-cache';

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

async function createPlayerCity(
  server: MemoryServer,
  openid: string,
  name: string,
): Promise<{
  playerId: string;
  cityId: string;
  slotId: string;
  slotX: number;
  slotY: number;
  sessionId: string;
}> {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!enterRes.ok) throw new Error('enter failed');
  const playerId = enterResultSchema.parse(enterRes.data).playerId;

  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const previewRes = await server.call(
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!previewRes.ok) throw new Error('slot.preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;

  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
    openid,
  );
  if (!createRes.ok) throw new Error('city.create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  return {
    playerId,
    cityId: created.city.cityId,
    slotId: created.city.slotId,
    slotX: created.city.slotX,
    slotY: created.city.slotY,
    sessionId: created.sessionId,
  };
}

function mustFindSlot(server: MemoryServer, regionId: string, x: number, y: number) {
  const slot = Array.from(server.database.slots.values()).find(
    (s) => s.region_id === regionId && s.x === x && s.y === y,
  );
  if (!slot) throw new Error(`slot not found: ${regionId} (${String(x)},${String(y)})`);
  return slot;
}

function placeCitiesAtCoords(
  server: MemoryServer,
  placements: readonly { cityId: string; x: number; y: number }[],
) {
  for (const s of server.database.slots.values()) {
    s.city_id = null;
    s.free = true;
  }
  return placements.map(({ cityId, x, y }) => {
    const slot = mustFindSlot(server, 'c_1_1', x, y);
    slot.city_id = cityId;
    slot.free = false;
    const cityDoc = server.database.cities.get(cityId);
    if (!cityDoc) throw new Error(`city not found: ${cityId}`);
    cityDoc.slot_id = slot.id;
    return { slot, cityDoc };
  });
}

interface FlatArea {
  readonly startX: number;
  readonly startY: number;
  /** 从左上角往右 `dx`、往下 `dy` 的格子编号。 */
  readonly tileAt: (dx: number, dy: number) => number;
}

function isFlatLandArea(
  view: ReturnType<typeof decodeTerrainView>,
  start: { readonly x: number; readonly y: number },
  width: number,
  height: number,
): boolean {
  for (let y = start.y; y < start.y + height; y++) {
    for (let x = start.x; x < start.x + width; x++) {
      if (isWaterAt(view, tileIndexOf(x, y, view.size)) || !isFlatTile(view, x, y)) return false;
    }
  }
  return true;
}

/** 在城市地形里找一块不临水、没有坡的矩形地，路和铁轨放在上面都合法。 */
async function findFlatLandArea(
  server: MemoryServer,
  slotId: string,
  width: number,
  height: number,
): Promise<FlatArea> {
  const slot = server.database.slots.get(slotId);
  if (!slot?.terrain_file_id) throw new Error(`missing terrain_file_id for ${slotId}`);
  const bytes = await server.readTerrainFile(slot.terrain_file_id);
  if (!bytes) throw new Error(`missing terrain bytes for ${slotId}`);
  const view = decodeTerrainView(bytes);
  for (let y = 10; y <= view.size - 10 - height; y++) {
    for (let x = 10; x <= view.size - 10 - width; x++) {
      if (isFlatLandArea(view, { x, y }, width, height)) {
        return {
          startX: x,
          startY: y,
          tileAt: (dx, dy) => tileIndexOf(x + dx, y + dy, view.size),
        };
      }
    }
  }
  throw new Error(`no flat ${String(width)}×${String(height)} area in ${slotId}`);
}

async function callOk<T>(
  server: MemoryServer,
  request: unknown,
  openid: string,
  parse: (data: unknown) => T,
): Promise<T> {
  const res = await server.call(request, openid);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`unexpected error: ${res.code}`);
  return parse(res.data);
}

describe('city.neighbors 与 city_snapshot 服务', () => {
  it('本人查询返回同地区 N/E/S/W 固定顺序邻位，区分空位与占用态，且不泄露资金/存档/openid', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });

    const cityA = await createPlayerCity(server, 'openid-owner-a', '东港市');
    const cityB = await createPlayerCity(server, 'openid-neighbor-b', '北湾城');

    // 验证建城即写入初始 city_snapshot（sync_seq = 0）
    expect(server.database.citySnapshots.get(cityA.cityId)).toMatchObject({
      city_id: cityA.cityId,
      sync_seq: 0,
      name: '东港市',
      level: 1,
      trunk_lines: [],
    });

    // 把 cityA 放到内部格 (1,1)，把 cityB 放到其北邻 (1,0)，便于验证四方向 N/E/S/W 固定顺序
    const placed = placeCitiesAtCoords(server, [
      { cityId: cityA.cityId, x: 1, y: 1 },
      { cityId: cityB.cityId, x: 1, y: 0 },
    ]);
    const [placedA, placedB] = placed;
    if (!placedA || !placedB) throw new Error('missing placed entries');

    const parsed = await callOk(
      server,
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
      'openid-owner-a',
      (data) => cityNeighborsResultSchema.parse(data),
    );
    expect(parsed.serverTime).toBe(nowMs);
    expect(parsed.neighbors.map((n) => n.edge)).toEqual(['N', 'E', 'S', 'W']);

    const north = parsed.neighbors[0];
    expect(north).toMatchObject({
      status: 'occupied',
      slotId: placedB.slot.id,
      slotX: 1,
      slotY: 0,
      terrainVersion: 1,
      city: {
        cityId: cityB.cityId,
        name: '北湾城',
        level: 1,
        avatarId: server.database.players.get(cityB.playerId)?.avatar_id,
        protectedUntil: placedB.cityDoc.protected_until,
        trunkLines: [],
      },
    });
    expect(north?.terrainFileId).toContain(placedB.slot.id);
    expect(north?.terrainCacheKey).toContain(placedB.slot.id);

    // 不暴露资金、存档、openid 等隐私或内部字段
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain('openid-neighbor-b');
    expect(serialized).not.toContain('money');
    expect(serialized).not.toContain('saveFile');

    // E/S/W 均为空位
    expect(parsed.neighbors.slice(1).map((item) => item.status)).toEqual([
      'empty',
      'empty',
      'empty',
    ]);
    expect(parsed.neighbors.slice(1).every((item) => item.city === undefined)).toBe(true);
  });

  it('角落位置仅返回同地区 0..3 范围内的邻位，不跨地区越界', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    const cityA = await createPlayerCity(server, 'openid-corner', '角港');
    placeCitiesAtCoords(server, [{ cityId: cityA.cityId, x: 0, y: 0 }]);

    const cornerParsed = await callOk(
      server,
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
      'openid-corner',
      (data) => cityNeighborsResultSchema.parse(data),
    );
    expect(cornerParsed.neighbors.map((n) => n.edge)).toEqual(['E', 'S']);
  });

  it('拒绝非本人查询（NOT_FOUND）与已结束城市查询（CITY_ENDED），且已结束邻居按 empty 返回', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });

    const cityA = await createPlayerCity(server, 'openid-a', '青川');
    const cityB = await createPlayerCity(server, 'openid-b', '白鹭');

    await expect(
      server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
        'openid-b',
      ),
    ).resolves.toMatchObject({ ok: false, code: 'NOT_FOUND' });

    await expect(
      server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'nonexistent' },
        'openid-a',
      ),
    ).resolves.toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 把 cityB 放到 cityA 同地区东邻，随后启动 cityB 结束（status='ending'，slot.city_id 尚未清）
    placeCitiesAtCoords(server, [
      { cityId: cityA.cityId, x: 0, y: 0 },
      { cityId: cityB.cityId, x: 1, y: 0 },
    ]);
    expect(await server.beginCityEnd(cityB.cityId, 'bankrupt')).toBe(true);

    const parsedA = await callOk(
      server,
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
      'openid-a',
      (data) => cityNeighborsResultSchema.parse(data),
    );
    const east = parsedA.neighbors.find((n) => n.edge === 'E');
    expect(east?.status).toBe('empty');
    expect(east?.city).toBeUndefined();

    await expect(
      server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityB.cityId },
        'openid-b',
      ),
    ).resolves.toMatchObject({ ok: false, code: 'CITY_ENDED' });
  });

  it('city.sync 盖章后提取高速与铁路干线更新 city_snapshot，普通道路不重复写，且旧 sync_seq 不回退', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });

    const cityA = await createPlayerCity(server, 'openid-sync-a', '主城');
    const cityB = await createPlayerCity(server, 'openid-sync-b', '邻城');

    placeCitiesAtCoords(server, [
      { cityId: cityA.cityId, x: 0, y: 0 },
      { cityId: cityB.cityId, x: 1, y: 0 },
    ]);

    // 1. 仅建两车道普通路 -> 不触发 city_snapshot 更新（sync_seq 仍保持 0）
    nowMs += 60_000;
    const sync1 = await callOk(
      server,
      makeSyncReq(
        {
          cityId: cityB.cityId,
          sessionId: cityB.sessionId,
          batchId: 'b-street',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            roadsUpsert: [
              { id: 1, grade: 'two_lane', elevated: false, tiles: [10, 11, 12], length: 3 },
            ],
          }),
        },
      ),
      'openid-sync-b',
      (data) => citySyncResultSchema.parse(data),
    );
    expect(sync1.syncSeq).toBe(1);
    expect(server.database.citySnapshots.get(cityB.cityId)?.sync_seq).toBe(0);

    // 2. 7 级解锁高速后在合法平地建一条高速路（直行共线简化），隔一行再建一条 L 形铁路 -> 更新 city_snapshot 至 sync_seq = 2
    const cityBDoc = server.database.cities.get(cityB.cityId);
    if (!cityBDoc) throw new Error('missing cityBDoc');
    cityBDoc.level = 7;
    const { startX, startY, tileAt } = await findFlatLandArea(server, cityBDoc.slot_id, 3, 5);
    nowMs += 60_000;
    const sync2 = await callOk(
      server,
      makeSyncReq(
        {
          cityId: cityB.cityId,
          sessionId: cityB.sessionId,
          batchId: 'b-trunks',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 2,
                grade: 'highway',
                elevated: false,
                tiles: [tileAt(0, 0), tileAt(1, 0), tileAt(2, 0)],
                length: 3,
              },
            ],
            railsUpsert: [
              {
                id: 3,
                tiles: [tileAt(0, 2), tileAt(1, 2), tileAt(1, 3), tileAt(1, 4)],
                length: 4,
              },
            ],
          }),
        },
      ),
      'openid-sync-b',
      (data) => citySyncResultSchema.parse(data),
    );
    expect(sync2.syncSeq).toBe(2);

    const updatedSnap = server.database.citySnapshots.get(cityB.cityId);
    expect(updatedSnap?.sync_seq).toBe(2);
    expect(updatedSnap?.trunk_lines).toEqual([
      {
        kind: 'highway',
        points: [
          { x: startX, y: startY },
          { x: startX + 2, y: startY },
        ],
      },
      {
        kind: 'rail',
        points: [
          { x: startX, y: startY + 2 },
          { x: startX + 1, y: startY + 2 },
          { x: startX + 1, y: startY + 4 },
        ],
      },
    ]);

    // 3. 迟到的 city_move_in（sync_seq = 0）不得回退 sync_seq = 2 的快照
    await server.app.city.runCityMoveIn(cityB.cityId);
    expect(server.database.citySnapshots.get(cityB.cityId)?.sync_seq).toBe(2);
    expect(server.database.citySnapshots.get(cityB.cityId)?.trunk_lines).toHaveLength(2);

    // 4. cityA 调用 city.neighbors 可立即看到 cityB 的最新干线
    const parsedNeighbors = await callOk(
      server,
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
      'openid-sync-a',
      (data) => cityNeighborsResultSchema.parse(data),
    );
    const east = parsedNeighbors.neighbors.find((n) => n.edge === 'E');
    expect(east?.city?.trunkLines).toEqual(updatedSnap?.trunk_lines);
  });

  it('单次批量查库且老城市缺失 city_snapshot 时回退批量查 city + player 补齐摘要', async () => {
    const nowMs = 1_700_000_000_000;
    const baseServer = createMemoryServer({ now: () => nowMs });
    const db = baseServer.database;

    const cityCenter = await createPlayerCity(baseServer, 'openid-center', '中心城');
    const cityN = await createPlayerCity(baseServer, 'openid-n', '北邻');
    const cityE = await createPlayerCity(baseServer, 'openid-e', '东邻');
    const cityS = await createPlayerCity(baseServer, 'openid-s', '南邻');

    placeCitiesAtCoords(baseServer, [
      { cityId: cityCenter.cityId, x: 1, y: 1 },
      { cityId: cityN.cityId, x: 1, y: 0 },
      { cityId: cityE.cityId, x: 2, y: 1 },
      { cityId: cityS.cityId, x: 1, y: 2 },
    ]);

    // 删除东邻与南邻的 snapshot，模拟历史老城市缺失快照
    db.citySnapshots.delete(cityE.cityId);
    db.citySnapshots.delete(cityS.cityId);

    const cityRepo = createMemoryCityRepository(db);
    const identityRepo = createMemoryIdentityRepository(db);
    const snapBatchSpy = vi.spyOn(cityRepo, 'findCitySnapshotsByIds');
    const cityBatchSpy = vi.spyOn(cityRepo, 'findCitiesByIds');
    const citySingleSpy = vi.spyOn(cityRepo, 'findCityById');
    const playerBatchSpy = vi.spyOn(identityRepo, 'findPlayersByIds');
    const playerSingleSpy = vi.spyOn(identityRepo, 'findPlayerById');

    const instrumentedApp = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('spy'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: identityRepo,
      terrainStorage: createMemoryTerrainStorage(db),
      verifiedStorage: createMemoryVerifiedStorage(db),
      worldRepository: createMemoryWorldRepository(db),
      cityRepository: cityRepo,
      tradeRepository: createMemoryTradeRepository(db),
      jobRepository: createMemoryJobQueueRepository(db),
      switchRepository: createMemoryOpsSwitchRepository(db),
    });

    const centerPlayer = db.players.get(cityCenter.playerId);
    if (!centerPlayer) throw new Error('missing center player');
    const parsed = cityNeighborsResultSchema.parse(
      await instrumentedApp.city.getCityNeighbors(centerPlayer, {
        cityId: cityCenter.cityId,
      }),
    );

    // 查自己城市 1 次 findCityById，邻城全部走单次批量查，绝不循环逐条查库
    expect(citySingleSpy).toHaveBeenCalledTimes(1);
    expect(snapBatchSpy).toHaveBeenCalledTimes(1);
    expect(cityBatchSpy).toHaveBeenCalledTimes(1);
    expect(playerBatchSpy).toHaveBeenCalledTimes(1);
    expect(playerSingleSpy).toHaveBeenCalledTimes(0);

    expect(parsed.neighbors.map((n) => n.edge)).toEqual(['N', 'E', 'S', 'W']);
    expect(parsed.neighbors[0]?.city?.name).toBe('北邻');
    expect(parsed.neighbors[1]?.city).toEqual({
      cityId: cityE.cityId,
      name: '东邻',
      level: 1,
      avatarId: db.players.get(cityE.playerId)?.avatar_id,
      protectedUntil: db.cities.get(cityE.cityId)?.protected_until,
      trunkLines: [],
      playerId: cityE.playerId,
      friendStatus: 'none',
    });
    expect(parsed.neighbors[2]?.city?.name).toBe('南邻');
    expect(parsed.neighbors[3]?.status).toBe('empty');
  });

  it('extractTrunkLinesFromVerified 遵守 128 条干线与 256 点折线上限，并过滤普通路与单格段', () => {
    const state = createEmptyVerifiedState(CONFIG_VERSION);
    // 1 条单格高速（应跳过）+ 1 条普通两车道（应忽略）+ 1 条 300 格连续锯齿高速（应降采样至 256 点）
    const zigzagTiles: number[] = [];
    for (let i = 0; i < 300; i += 1) {
      const x = i < 256 ? i : 255 - (i - 256);
      const y = i < 256 ? 10 + (i % 2) : 12 + ((i - 256) % 2);
      zigzagTiles.push(y * 256 + x);
    }
    state.roads.push(
      { id: 1, grade: 'highway', elevated: false, tiles: [10], length: 1 },
      { id: 2, grade: 'two_lane', elevated: false, tiles: [10, 11, 12], length: 3 },
      { id: 3, grade: 'highway', elevated: false, tiles: zigzagTiles, length: zigzagTiles.length },
    );
    // 再塞 140 条铁路，总计应截断至 128 条（总点数 256 + 127*2 = 510 <= 1024）
    for (let i = 0; i < 140; i += 1) {
      state.rails.push({
        id: 100 + i,
        tiles: [i * 256 + 1, i * 256 + 2],
        length: 2,
      });
    }

    const lines = extractTrunkLinesFromVerified(state);
    expect(lines).toHaveLength(MAX_NEIGHBOR_TRUNK_LINES);
    expect(lines[0]?.kind).toBe('highway');
    expect(lines[0]?.points).toHaveLength(MAX_NEIGHBOR_TRUNK_POINTS);
    expect(lines[0]?.points[0]).toEqual({ x: 0, y: 10 });
    expect(lines[0]?.points[MAX_NEIGHBOR_TRUNK_POINTS - 1]).toEqual({ x: 212, y: 13 });
    expect(lines[1]?.kind).toBe('rail');
  });

  it('extractTrunkLinesFromVerified 拆分跨图非相邻跳变点并严守 1024 总点数预算', () => {
    const state = createEmptyVerifiedState(CONFIG_VERSION);
    // 1. 恶意跨图折返跳变 [255, 65280, 255, 65280, ...] 全部为非相邻孤点，必须全部丢弃
    const maliciousJumpTiles = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 255 : 65280));
    state.roads.push({
      id: 1,
      grade: 'highway',
      elevated: false,
      tiles: maliciousJumpTiles,
      length: maliciousJumpTiles.length,
    });
    expect(extractTrunkLinesFromVerified(state)).toEqual([]);

    // 2. 混合有效连续段与中间跳变 -> 拆成两段独立连续折线，不跨图连线
    state.roads.push({
      id: 2,
      grade: 'highway',
      elevated: false,
      tiles: [5 * 256 + 1, 5 * 256 + 2, 5 * 256 + 3, 200 * 256 + 200, 20 * 256 + 10, 20 * 256 + 11],
      length: 6,
    });
    expect(extractTrunkLinesFromVerified(state)).toEqual([
      {
        kind: 'highway',
        points: [
          { x: 1, y: 5 },
          { x: 3, y: 5 },
        ],
      },
      {
        kind: 'highway',
        points: [
          { x: 10, y: 20 },
          { x: 11, y: 20 },
        ],
      },
    ]);

    // 3. 多条长锯齿干线总点数超 1024 -> 按总预算截断/降采样且绝不超 1024 点
    const heavyState = createEmptyVerifiedState(CONFIG_VERSION);
    const makeZigzag = (baseY: number, count: number): number[] =>
      Array.from({ length: count }, (_, i) => (baseY + (i % 2)) * 256 + i);
    for (let k = 0; k < 6; k += 1) {
      const tiles = makeZigzag(k * 4, 240);
      heavyState.roads.push({
        id: k + 1,
        grade: 'highway',
        elevated: false,
        tiles,
        length: tiles.length,
      });
    }
    heavyState.rails.push({
      id: 99,
      tiles: makeZigzag(40, 100),
      length: 100,
    });

    const capped = extractTrunkLinesFromVerified(heavyState);
    const totalPoints = capped.reduce((sum, line) => sum + line.points.length, 0);
    expect(totalPoints).toBe(MAX_NEIGHBOR_TRUNK_TOTAL_POINTS);
    // 前 4 条各 240 点 = 960 点，第 5 条按剩余预算 64 点降采样并保留首尾点，第 6 条与铁路不再追加
    expect(capped).toHaveLength(5);
    expect(capped[4]?.points).toHaveLength(64);
    expect(capped[4]?.points[0]).toEqual({ x: 0, y: 16 });
    expect(capped[4]?.points[63]).toEqual({ x: 239, y: 17 });
    expect(
      neighborCitySummarySchema.safeParse({
        cityId: 'p_1_1',
        name: '预算城',
        level: 2,
        avatarId: 1,
        protectedUntil: 0,
        trunkLines: capped,
      }).success,
    ).toBe(true);
  });

  it('受限或注销中的账号调用 city.neighbors 返回 ACCOUNT_RESTRICTED', async () => {
    const server = createMemoryServer({ now: () => 1_700_000_000_000 });
    const cityA = await createPlayerCity(server, 'openid-restricted', '受限城');
    const playerA = server.database.players.get(cityA.playerId);
    if (!playerA) throw new Error('missing playerA');

    playerA.status = 'restricted';
    await expect(
      server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
        'openid-restricted',
      ),
    ).resolves.toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });

    playerA.status = 'deleting';
    await expect(
      server.call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
        'openid-restricted',
      ),
    ).resolves.toMatchObject({ ok: false, code: 'ACCOUNT_RESTRICTED' });
  });

  it('邻城改名/升级/保护期变化时 city.neighbors 立即返回最新元信息，且 city.sync 同步刷新 city_snapshot', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const cityA = await createPlayerCity(server, 'openid-meta-a', '观察城');
    const cityB = await createPlayerCity(server, 'openid-meta-b', '旧名字');

    placeCitiesAtCoords(server, [
      { cityId: cityA.cityId, x: 0, y: 0 },
      { cityId: cityB.cityId, x: 1, y: 0 },
    ]);

    // 先给 7 级邻城在合法平地写入一条干线，建立 sync_seq = 1 的快照
    const cityBDoc = server.database.cities.get(cityB.cityId);
    if (!cityBDoc) throw new Error('missing cityBDoc');
    cityBDoc.level = 7;
    const { startX, startY, tileAt } = await findFlatLandArea(server, cityBDoc.slot_id, 2, 1);
    nowMs += 60_000;
    await callOk(
      server,
      makeSyncReq(
        {
          cityId: cityB.cityId,
          sessionId: cityB.sessionId,
          batchId: 'b-init-hw',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 1,
                grade: 'highway',
                elevated: false,
                tiles: [tileAt(0, 0), tileAt(1, 0)],
                length: 2,
              },
            ],
          }),
        },
      ),
      'openid-meta-b',
      (data) => citySyncResultSchema.parse(data),
    );
    expect(server.database.citySnapshots.get(cityB.cityId)).toMatchObject({
      sync_seq: 1,
      name: '旧名字',
      level: 7,
    });

    // 模拟邻城改名、升级、保护期变化，但快照尚未刷新
    cityBDoc.name = '新港湾';
    cityBDoc.level = 8;
    cityBDoc.protected_until = nowMs + 86_400_000;

    // 1. 即使在 cityB 下一次同步前，city.neighbors 已返回 activeCity 最新名称/等级/保护期并保留干线
    const beforeSyncNeighbors = await callOk(
      server,
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: cityA.cityId },
      'openid-meta-a',
      (data) => cityNeighborsResultSchema.parse(data),
    );
    const eastBefore = beforeSyncNeighbors.neighbors.find((n) => n.edge === 'E');
    expect(eastBefore?.city).toMatchObject({
      name: '新港湾',
      level: 8,
      protectedUntil: cityBDoc.protected_until,
      trunkLines: [
        {
          kind: 'highway',
          points: [
            { x: startX, y: startY },
            { x: startX + 1, y: startY },
          ],
        },
      ],
    });

    // 2. cityB 执行一次无路网变更的普通 city.sync -> 检测到元信息较快照变化，触发 city_snapshot 更新
    nowMs += 60_000;
    await callOk(
      server,
      makeSyncReq({
        cityId: cityB.cityId,
        sessionId: cityB.sessionId,
        batchId: 'b-meta-refresh',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-meta-b',
      (data) => citySyncResultSchema.parse(data),
    );
    expect(server.database.citySnapshots.get(cityB.cityId)).toMatchObject({
      sync_seq: 2,
      name: '新港湾',
      level: 8,
      protected_until: cityBDoc.protected_until,
    });

    // 3. 元信息已对齐后再同步（无路网变化）不再重复写 city_snapshot
    nowMs += 60_000;
    await callOk(
      server,
      makeSyncReq({
        cityId: cityB.cityId,
        sessionId: cityB.sessionId,
        batchId: 'b-noop',
        syncSeq: 2,
        clientSentAt: nowMs,
      }),
      'openid-meta-b',
      (data) => citySyncResultSchema.parse(data),
    );
    expect(server.database.citySnapshots.get(cityB.cityId)?.sync_seq).toBe(2);

    // 4. buildPlannedCitySnapshot 基于 existingSnapshot 检测元信息与头像变化
    const currentSnapshot = server.database.citySnapshots.get(cityB.cityId);
    if (!currentSnapshot) throw new Error('missing cityB snapshot');
    const emptyState = createEmptyVerifiedState(CONFIG_VERSION);
    const basePlanInput = {
      city: cityBDoc,
      avatarId: currentSnapshot.avatar_id,
      request: makeSyncReq({
        cityId: cityB.cityId,
        sessionId: cityB.sessionId,
        batchId: 'b-snapshot-diff',
        syncSeq: 3,
        clientSentAt: nowMs,
      }),
      prevVerified: emptyState,
      nextVerified: emptyState,
      hadPendingPostCommit: false,
    };
    expect(buildPlannedCitySnapshot({ ...basePlanInput, existingSnapshot: currentSnapshot })).toBe(
      null,
    );
    expect(
      buildPlannedCitySnapshot({
        ...basePlanInput,
        existingSnapshot: { ...currentSnapshot, name: '旧名字', level: 7, protected_until: 0 },
      }),
    ).toMatchObject({
      name: '新港湾',
      level: 8,
      protected_until: cityBDoc.protected_until,
    });
    expect(
      buildPlannedCitySnapshot({
        ...basePlanInput,
        avatarId: currentSnapshot.avatar_id + 1,
        existingSnapshot: currentSnapshot,
      }),
    ).toMatchObject({ avatar_id: currentSnapshot.avatar_id + 1 });
    expect(buildPlannedCitySnapshot({ ...basePlanInput, existingSnapshot: null })).toMatchObject({
      name: '新港湾',
      level: 8,
    });
  });

  it('后置写入 city_snapshot 抛错时绝不将 postCommitDone 错置为 true', async () => {
    let nowMs = 1_700_000_000_000;
    const baseServer = createMemoryServer({ now: () => nowMs });
    const db = baseServer.database;
    const cityA = await createPlayerCity(baseServer, 'openid-snap-fail', '异常城');

    const cityRepo = createMemoryCityRepository(db);
    vi.spyOn(cityRepo, 'upsertCitySnapshotIfNewer').mockRejectedValueOnce(
      new Error('DATABASE_TRANSACTION_CONFLICT'),
    );
    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('fail'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(db),
      terrainStorage: createMemoryTerrainStorage(db),
      verifiedStorage: createMemoryVerifiedStorage(db),
      worldRepository: createMemoryWorldRepository(db),
      cityRepository: cityRepo,
      tradeRepository: createMemoryTradeRepository(db),
      jobRepository: createMemoryJobQueueRepository(db),
      switchRepository: createMemoryOpsSwitchRepository(db),
    });

    const player = db.players.get(cityA.playerId);
    if (!player) throw new Error('missing player');
    const cityADoc = db.cities.get(cityA.cityId);
    if (!cityADoc) throw new Error('missing cityA');
    cityADoc.level = 7;
    nowMs += 60_000;
    await expect(
      app.city.syncCity({
        player,
        request: makeSyncReq(
          {
            cityId: cityA.cityId,
            sessionId: cityA.sessionId,
            batchId: 'b-fail-snap',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: emptyChanges({
              roadsUpsert: [
                {
                  id: 1,
                  grade: 'highway',
                  elevated: false,
                  tiles: [10 * 256 + 1, 10 * 256 + 2],
                  length: 2,
                },
              ],
            }),
          },
        ),
      }),
    ).rejects.toThrow('DATABASE_TRANSACTION_CONFLICT');

    expect(db.cities.get(cityA.cityId)?.last_batch_result?.postCommitDone).toBe(false);
  });
});
