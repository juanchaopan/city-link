import {
  activeCityBootstrapSchema,
  borderCheckEdgeResultSchema,
  borderListResultSchema,
  cityCreateResultSchema,
  cityNeighborsResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type BorderPortKind,
  type CitySyncRequest,
  type EdgeDirection,
  type GameResponse,
  type SyncBuilding,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  encodeVerifiedState,
  getBorderInwardTileCoord,
  getBorderInwardTileIndex,
  getBorderTileIndex,
  oppositeEdge,
  tileIndexOf,
  validateFacilityTerrain,
  XP_LEVEL_MILESTONE_COUNT,
  type VerifiedCityState,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  buildConnectBorderChanges,
  buildConnectedBorderChanges,
  findDryBuildableBorderCell,
} from '../../../testing/border-test-helpers';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import type { BorderPortSideDoc } from '../repository/city-repository';
import { makeLineHeadMailId } from './city-border';
import { decodeTerrainView } from './terrain-cache';

const HOUR_MS = 3_600_000;

function mustGet<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${label}`);
  return value;
}

function expectOkData(res: GameResponse): unknown {
  expect(res).toMatchObject({ ok: true });
  if (!res.ok) throw new Error(`unexpected error response: ${JSON.stringify(res)}`);
  return res.data;
}

function expectErrCode(res: GameResponse, expectedCode: string): void {
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error('expected error response');
  expect(res.code).toBe(expectedCode);
}

function sideOfSlot(
  ourSlotId: string,
  otherSlotId: string,
): { ours: 'a' | 'b'; theirs: 'a' | 'b' } {
  const ours: 'a' | 'b' = ourSlotId < otherSlotId ? 'a' : 'b';
  return { ours, theirs: ours === 'a' ? 'b' : 'a' };
}

function getPortSideDoc(
  server: MemoryServer,
  pairId: string,
  kind: BorderPortKind,
  side: 'a' | 'b',
): BorderPortSideDoc {
  const pair = mustGet(server.database.borderPairs.get(pairId), `pair:${pairId}`);
  const port = mustGet(pair.ports[kind], `port:${pairId}:${kind}`);
  return side === 'a' ? port.side_a : port.side_b;
}

function getImmediateOps(res: GameResponse): unknown[] {
  const data = expectOkData(res) as { immediateOpResults: unknown[] };
  return data.immediateOpResults;
}

function hasMailKindForPlayer(server: MemoryServer, playerId: string, kind: string): boolean {
  return [...server.database.mails.values()].some(
    (m) => m.kind === kind && m.player_id === playerId,
  );
}

function resolveEdgeFromDelta(dx: number, dy: number): EdgeDirection {
  const map: Readonly<Record<string, EdgeDirection>> = {
    '1,0': 'E',
    '-1,0': 'W',
    '0,1': 'S',
    '0,-1': 'N',
  };
  return mustGet(map[`${String(dx)},${String(dy)}`], 'adjacent edge');
}

function makeEmptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncRequest(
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
    changes: makeEmptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function makeResidentialBuilding(params: {
  id: number;
  x: number;
  y: number;
  doorRoadId: number;
  pop: number;
  nowMs: number;
}): SyncBuilding {
  return {
    id: params.id,
    type: 'residential',
    density: 'low',
    anchorX: params.x,
    anchorY: params.y,
    width: 1,
    depth: 1,
    doorRoadId: params.doorRoadId,
    category: 'residential',
    variant: 0,
    styleSeed: params.id,
    growthCount: 1,
    stars: 1,
    status: 'active',
    statusSince: params.nowMs - 100_000,
    residentsByEdu: [params.pop, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
  };
}

function makeSeedVerifiedState(
  syncSeq: number,
  objects: VerifiedCityState['objects'],
): VerifiedCityState {
  return {
    verifiedVersion: 1,
    configVersion: CONFIG_VERSION,
    syncSeq,
    zonePatches: [],
    roads: [],
    rails: [],
    objects,
    buildings: [],
    constructions: [],
    ports: [],
    saleCaps: { latestRegionGameDate: 0, ratesMilli: {} },
    totals: {
      totalPopulation: 0,
      residentsByEdu: [0, 0, 0, 0],
      commercialJobsByStars: [0, 0, 0, 0],
      industrialJobsByStars: [0, 0, 0, 0],
      agriculturalJobsByStars: [0, 0, 0, 0],
      agriculturalTiles: 0,
      zoneTileCounts: {
        residential: 0,
        commercial: 0,
        industrial: 0,
        agricultural: 0,
        park: 0,
        waste: 0,
      },
      hourlyMaintenanceFloor: 0,
    },
    clearedForestRuns: [],
    paidForestCredit: 0,
    zoneUndoWindows: [],
    facilityUpgradeRollbacks: [],
  };
}

async function setupCity(server: MemoryServer, openid: string, name: string) {
  const enterData = expectOkData(
    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
  );
  const playerId = enterResultSchema.parse(enterData).playerId;
  expectOkData(
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      openid,
    ),
  );
  const previewData = expectOkData(
    await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
  );
  const slotId = slotPreviewResultSchema.parse(previewData).current.slotId;
  const createData = expectOkData(
    await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
      openid,
    ),
  );
  const created = cityCreateResultSchema.parse(createData);
  return { playerId, slotId, cityId: created.city.cityId, sessionId: created.sessionId };
}

function advancePastProtection(
  server: MemoryServer,
  cityIds: readonly string[],
  nowMs: number,
  level = 7,
): number {
  const nextNow = nowMs + (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * DAY_MS;
  for (const id of cityIds) {
    const city = mustGet(server.database.cities.get(id), `city:${id}`);
    city.level = level;
    city.xp_level_at = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) => {
      if (idx === 0) return city.created_at;
      return idx < level ? nextNow - HOUR_MS : 0;
    });
    city.last_sync_at = nextNow - 60_000;
  }
  return nextNow;
}

function findFlatSpotOnSlot(
  server: MemoryServer,
  slotId: string,
  width: number,
  depth: number,
): { anchorX: number; anchorY: number } {
  const slot = mustGet(server.database.slots.get(slotId), 'slot');
  const bytes = mustGet(
    server.database.terrainFiles.get(mustGet(slot.terrain_file_id, 'terrain_file_id')),
    'terrainBytes',
  );
  const view = decodeTerrainView(bytes);
  for (let y = 10; y <= 200; y += 2) {
    for (let x = 10; x <= 200; x += 2) {
      if (validateFacilityTerrain(view, { anchorX: x, anchorY: y, width, depth }, 'flat_land').ok) {
        return { anchorX: x, anchorY: y };
      }
    }
  }
  throw new Error(`no flat spot found on ${slotId}`);
}

function seedVerifiedStateForCity(
  server: MemoryServer,
  cityId: string,
  state: VerifiedCityState,
): void {
  const city = mustGet(server.database.cities.get(cityId), 'city');
  const fileId = `memory://verified/${cityId}/seeded_${String(state.syncSeq)}.bin`;
  server.database.verifiedFiles.set(fileId, encodeVerifiedState(state));
  city.verified_file = fileId;
  city.sync_seq = Math.max(city.sync_seq, state.syncSeq);
}

function relocateCityToSlot(server: MemoryServer, cityId: string, targetSlotId: string): void {
  const city = mustGet(server.database.cities.get(cityId), 'city');
  if (city.slot_id === targetSlotId) return;
  const prevSlot = mustGet(server.database.slots.get(city.slot_id), 'prevSlot');
  const nextSlot = mustGet(server.database.slots.get(targetSlotId), 'nextSlot');
  prevSlot.city_id = null;
  prevSlot.free = true;
  nextSlot.city_id = cityId;
  nextSlot.free = false;
  city.slot_id = targetSlotId;
}

function findNonGatewayCrossRegionPair(server: MemoryServer, excludeSlotId: string) {
  const allSlots = [...server.database.slots.values()];
  for (const s of allSlots) {
    if (s.region_id !== 'c_1_1' || s.id === excludeSlotId) continue;
    const other = allSlots.find(
      (o) =>
        o.region_id !== 'c_1_1' &&
        Math.abs(o.gx - s.gx) + Math.abs(o.gy - s.gy) === 1 &&
        !server.database.gateways.has(makeOrderedPairId(s.id, o.id)),
    );
    if (other) return { ourSlot: s, otherSlot: other };
  }
  return null;
}

function seedCitySummaryForEnd(server: MemoryServer, cityId: string, nowMs: number): void {
  server.database.citySummaries.set(cityId, {
    id: cityId,
    city_id: cityId,
    region_id: 'c_1_1',
    sync_seq: 1,
    population: 10,
    tax_per_game_day: 0,
    online_until: nowMs + HOUR_MS,
    ended: false,
    unmet_demand: {},
    export_supply: {},
    verified_supply: {},
    through_routes: [],
    docks: 0,
    facilities: {},
    reward_attraction: 0,
  });
}

describe('边界接口全套服务端逻辑（#35 单元 3）', () => {
  it('跨地区口岸邻居：仅对侧 terrain_file_id 已生成时出现在 city.neighbors，且支持 border.checkEdge 与 build_border 写入 gateway_id/region_a/region_b', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const realGw = mustGet(
      [...server.database.gateways.values()].find(
        (g) => g.slot_a.startsWith('c_1_1_') !== g.slot_b.startsWith('c_1_1_'),
      ),
      'real gateway touching c_1_1',
    );
    const ourGwSlotId = realGw.slot_a.startsWith('c_1_1_') ? realGw.slot_a : realGw.slot_b;
    const otherGwSlotId = realGw.slot_a === ourGwSlotId ? realGw.slot_b : realGw.slot_a;

    const owner = await setupCity(server, 'openid-gw-1', '口岸西');
    relocateCityToSlot(server, owner.cityId, ourGwSlotId);
    const ourSlot = mustGet(server.database.slots.get(ourGwSlotId), 'ourSlot');
    const ourCity = mustGet(server.database.cities.get(owner.cityId), 'ourCity');
    await server.readTerrainFile(mustGet(ourSlot.terrain_file_id, 'ourTerrainFileId'));

    const otherSlot = mustGet(server.database.slots.get(otherGwSlotId), 'otherSlot');
    const otherRegion = mustGet(server.database.regions.get(otherSlot.region_id), 'otherRegion');
    const ourEdge = resolveEdgeFromDelta(otherSlot.gx - ourSlot.gx, otherSlot.gy - ourSlot.gy);
    const oppEdge = oppositeEdge(ourEdge);

    // 对侧 terrain_file_id 未生成时：city.neighbors 不含该跨地区口岸邻居
    otherSlot.terrain_file_id = null;
    const nbBefore = cityNeighborsResultSchema.parse(
      expectOkData(
        await server.call(
          { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: ourCity.id },
          'openid-gw-1',
        ),
      ),
    );
    expect(nbBefore.neighbors.some((n) => n.slotId === otherGwSlotId)).toBe(false);

    // 补全对侧地形与在用城市
    const ourSpans = ourSlot.edge_buildable?.[ourEdge] ?? [{ start: 20, end: 200 }];
    otherSlot.terrain_file_id = ourSlot.terrain_file_id;
    otherSlot.terrain_ready = true;
    otherSlot.edge_buildable = { N: [], S: [], E: [], W: [], [oppEdge]: ourSpans };
    const eastCityId = 'east_city_1';
    otherSlot.city_id = eastCityId;
    otherSlot.free = false;
    server.database.cities.set(eastCityId, {
      ...structuredClone(ourCity),
      id: eastCityId,
      player_id: 'player_east',
      slot_id: otherGwSlotId,
      region_id: otherRegion.id,
      name: '口岸东',
      protected_until: nowMs - 1_000,
    });
    server.database.cityInboxes.set(eastCityId, {
      id: eastCityId,
      city_id: eastCityId,
      credit_seq: 0,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 0,
      toll_upto: 0,
      toll_credited_at: 0,
    });

    const nbAfter = cityNeighborsResultSchema.parse(
      expectOkData(
        await server.call(
          { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: ourCity.id },
          'openid-gw-1',
        ),
      ),
    );
    expect(nbAfter.neighbors.find((n) => n.slotId === otherGwSlotId)).toMatchObject({
      slotId: otherGwSlotId,
      edge: ourEdge,
      city: { cityId: eastCityId, name: '口岸东' },
      gatewayId: realGw.id,
      regionId: otherRegion.id,
      regionName: otherRegion.name,
    });

    nowMs = advancePastProtection(server, [ourCity.id, eastCityId], nowMs, 7);
    const checkGwData = borderCheckEdgeResultSchema.parse(
      expectOkData(
        await server.call(
          {
            action: 'border.checkEdge',
            protocolVersion: PROTOCOL_VERSION,
            cityId: ourCity.id,
            edge: ourEdge,
            kind: 'highway',
          },
          'openid-gw-1',
        ),
      ),
    );
    expect(checkGwData.allowed).toBe(true);
    expect(checkGwData.allowedCellRanges.length).toBeGreaterThan(0);

    // 跨地区无 gateway 的相邻边界返回 NO_NEIGHBOR
    const nonGw = mustGet(findNonGatewayCrossRegionPair(server, ourGwSlotId), 'nonGw');
    const nonGwEdge = resolveEdgeFromDelta(
      nonGw.otherSlot.gx - nonGw.ourSlot.gx,
      nonGw.otherSlot.gy - nonGw.ourSlot.gy,
    );
    const probe = await setupCity(server, 'openid-nogw-probe', '无口岸城');
    mustGet(server.database.cities.get(probe.cityId), 'probeCity').slot_id = nonGw.ourSlot.id;
    const checkNoGw = borderCheckEdgeResultSchema.parse(
      expectOkData(
        await server.call(
          {
            action: 'border.checkEdge',
            protocolVersion: PROTOCOL_VERSION,
            cityId: probe.cityId,
            edge: nonGwEdge,
            kind: 'highway',
          },
          'openid-nogw-probe',
        ),
      ),
    );
    expect(checkNoGw.blockReason).toBe('NO_NEIGHBOR');

    // 通过跨地区口岸 build_border 创建 border_pair，写入 gateway_id / region_a / region_b
    const pairId = makeOrderedPairId(ourSlot.id, otherGwSlotId);
    const borderCell = findDryBuildableBorderCell(
      server,
      ourSlot.id,
      otherGwSlotId,
      undefined,
      'highway',
    );
    const hwChanges = buildConnectedBorderChanges({
      edge: borderCell.ourEdge,
      cell: borderCell.cell,
      kind: 'highway',
      nowMs,
      idBase: 8100,
    });
    const syncRes = await server.call(
      makeSyncRequest(
        {
          cityId: ourCity.id,
          sessionId: ourCity.session_id,
          batchId: 'gw-build-1',
          syncSeq: ourCity.sync_seq,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(hwChanges),
          immediateOps: [
            {
              opId: 'op-gw-hw',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: borderCell.cell,
            },
          ],
        },
      ),
      'openid-gw-1',
    );
    expect(getImmediateOps(syncRes)[0]).toMatchObject({ opId: 'op-gw-hw', status: 'accepted' });
    const createdPair = mustGet(server.database.borderPairs.get(pairId), 'gwPair');
    expect(createdPair.gateway_id).toBe(realGw.id);
    expect([createdPair.region_a, createdPair.region_b].sort()).toEqual(
      [ourSlot.region_id, otherRegion.id].sort(),
    );
  });

  it('border.checkEdge 校验空白位置/保护期/净空5x4与1格缓冲/8格间距，border.list 返回 waitingReason，enter/session.resume 含 portsVersion 与 runningPort', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-chk-a', '检查甲');
    const b = await setupCity(server, 'openid-chk-b', '检查乙');
    const border = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);

    // 1. 对侧保护期内 -> NEIGHBOR_PROTECTED
    const checkProt = borderCheckEdgeResultSchema.parse(
      expectOkData(
        await server.call(
          {
            action: 'border.checkEdge',
            protocolVersion: PROTOCOL_VERSION,
            cityId: a.cityId,
            edge: border.ourEdge,
            kind: 'highway',
          },
          'openid-chk-a',
        ),
      ),
    );
    expect(checkProt).toMatchObject({ allowed: false, blockReason: 'NEIGHBOR_PROTECTED' });

    // 2. 越过保护期，邻居 5×4 净空内放设施 -> border.cell 从 allowedCellRanges 排除
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);
    const blockerPt = getBorderInwardTileCoord(border.neighborEdge, border.cell, 1);
    seedVerifiedStateForCity(
      server,
      b.cityId,
      makeSeedVerifiedState(1, [
        {
          id: 9001,
          kind: 'public_service',
          subtype: 'policeStation',
          level: 1,
          anchorX: blockerPt.x,
          anchorY: blockerPt.y,
          width: 2,
          depth: 2,
          status: 'active',
          startedAt: nowMs - 100_000,
          finishAt: nowMs - 50_000,
        },
      ]),
    );
    const clearanceData = borderCheckEdgeResultSchema.parse(
      expectOkData(
        await server.call(
          {
            action: 'border.checkEdge',
            protocolVersion: PROTOCOL_VERSION,
            cityId: a.cityId,
            edge: border.ourEdge,
            kind: 'highway',
          },
          'openid-chk-a',
        ),
      ),
    );
    expect(clearanceData.allowed).toBe(true);
    expect(
      clearanceData.allowedCellRanges.some((r) => border.cell >= r.start && border.cell <= r.end),
    ).toBe(false);

    // 3. 清障碍、让 b 停留在 2 级、a 修铁路过去 -> b 侧 border.list 返回 waitingReason = 'level_3'
    seedVerifiedStateForCity(server, b.cityId, makeSeedVerifiedState(2, []));
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    cityB.level = 2;
    cityB.xp_level_at = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) =>
      idx === 0 ? cityB.created_at : idx === 1 ? nowMs - HOUR_MS : 0,
    );
    const railChanges = buildConnectedBorderChanges({
      edge: border.ourEdge,
      cell: border.cell,
      kind: 'rail',
      nowMs,
      idBase: 8200,
      stationDepth: border.stationDepth,
      roadSideOffset: border.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'chk-build-rail',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(railChanges),
            immediateOps: [
              {
                opId: 'op-chk-rail',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: border.cell,
              },
            ],
          },
        ),
        'openid-chk-a',
      ),
    );

    const listBData = borderListResultSchema.parse(
      expectOkData(
        await server.call(
          { action: 'border.list', protocolVersion: PROTOCOL_VERSION, cityId: b.cityId },
          'openid-chk-b',
        ),
      ),
    );
    expect(listBData.portsVersion).toBeGreaterThanOrEqual(1);
    expect(listBData.pairs[0]?.ports.rail).toMatchObject({
      cell: border.cell,
      everConnected: false,
      dailyFreight: 0,
      dailyToll: 0,
      ourSide: { waitingReason: 'level_3' },
    });

    // enter 与 session.resume 均返回 portsVersion 与 runningPort
    const enterB = enterResultSchema.parse(
      expectOkData(
        await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'openid-chk-b'),
      ),
    );
    expect(enterB).toMatchObject({
      state: 'active_city',
      city: { portsVersion: listBData.portsVersion, runningPort: null },
    });
    const resumeData = expectOkData(
      await server.call(
        {
          action: 'session.resume',
          protocolVersion: PROTOCOL_VERSION,
          cityId: b.cityId,
          forceTakeover: true,
        },
        'openid-chk-b',
      ),
    ) as { city: unknown };
    expect(activeCityBootstrapSchema.parse(resumeData.city)).toMatchObject({
      portsVersion: listBData.portsVersion,
      runningPort: null,
    });

    // 越权查他人 border.list 被拒（NOT_FOUND）
    expectErrCode(
      await server.call(
        { action: 'border.list', protocolVersion: PROTOCOL_VERSION, cityId: a.cityId },
        'openid-chk-b',
      ),
      'NOT_FOUND',
    );

    // 对侧已占同种接口 -> b 查返回 TAKEN_BY_NEIGHBOR，a 查返回 ALREADY_EXISTS
    expect(
      borderCheckEdgeResultSchema.parse(
        expectOkData(
          await server.call(
            {
              action: 'border.checkEdge',
              protocolVersion: PROTOCOL_VERSION,
              cityId: b.cityId,
              edge: border.neighborEdge,
              kind: 'rail',
            },
            'openid-chk-b',
          ),
        ),
      ),
    ).toMatchObject({
      allowed: false,
      blockReason: 'TAKEN_BY_NEIGHBOR',
      existingCell: border.cell,
    });
    expect(
      borderCheckEdgeResultSchema.parse(
        expectOkData(
          await server.call(
            {
              action: 'border.checkEdge',
              protocolVersion: PROTOCOL_VERSION,
              cityId: a.cityId,
              edge: border.ourEdge,
              kind: 'rail',
            },
            'openid-chk-a',
          ),
        ),
      ),
    ).toMatchObject({ allowed: false, blockReason: 'ALREADY_EXISTS', existingCell: border.cell });
  });

  it('build_border 完整 6 项检查、head_since 完工起点、connect_border G2d 不冻结分流、cancel_stub 冷却与 demolish_border 1天内沿用剩余期限', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-flow-a', '流程甲');
    const b = await setupCity(server, 'openid-flow-b', '流程乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 1. 未连主路网 -> NOT_CONNECTED_MAIN_NET；角部越界 -> CELL_UNBUILDABLE
    const borderTile = getBorderTileIndex(hwBorder.ourEdge, hwBorder.cell);
    const in1 = getBorderInwardTileIndex(hwBorder.ourEdge, hwBorder.cell, 1);
    const badBuild = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'flow-bad-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            roadsUpsert: [
              { id: 9001, grade: 'highway', elevated: false, tiles: [in1, borderTile], length: 2 },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-not-conn',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: hwBorder.cell,
              constructionId: 9001,
            },
            {
              opId: 'op-corner',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: 2,
              constructionId: 9002,
            },
          ],
        },
      ),
      'openid-flow-a',
    );
    expect(getImmediateOps(badBuild)).toMatchObject([
      { opId: 'op-not-conn', status: 'rejected', reasonCode: 'NOT_CONNECTED_MAIN_NET' },
      { opId: 'op-corner', status: 'rejected', reasonCode: 'CELL_UNBUILDABLE' },
    ]);

    // 2. 合法 build_border 附在建工期 -> head_since 为服务端核定完工时刻，对侧先 waiting
    const hwChanges = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 9100,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'flow-good-1',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              ...hwChanges,
              constructionsUpsert: [
                {
                  id: 9102,
                  objectId: 9102,
                  kind: 'build',
                  fromLevel: 0,
                  toLevel: 1,
                  paid: 105_000,
                  startedAt: nowMs,
                  finishAt: nowMs + 600_000,
                  undoUntil: nowMs + 10_000,
                },
              ],
            }),
            immediateOps: [
              {
                opId: 'op-good-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
                constructionId: 9102,
                schemeFinishAt: nowMs + 600_000,
              },
            ],
          },
        ),
        'openid-flow-a',
      ),
    );
    const verifiedHeadSince = mustGet(
      getPortSideDoc(server, pairId, 'highway', sides.ours).head_since,
      'head_since',
    );
    expect(verifiedHeadSince).toBeGreaterThan(nowMs);
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('waiting');

    // 异种铁路与高速间距 < 8 格 -> TOO_CLOSE
    const tooCloseCell = Math.min(251, hwBorder.cell + 3);
    const railTooClose = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: tooCloseCell,
      kind: 'rail',
      nowMs,
      idBase: 9150,
    });
    const resTooClose = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'flow-tooclose',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(railTooClose),
          immediateOps: [
            {
              opId: 'op-too-close',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: tooCloseCell,
              constructionId: 9152,
            },
          ],
        },
      ),
      'openid-flow-a',
    );
    expect(getImmediateOps(resTooClose)[0]).toMatchObject({
      opId: 'op-too-close',
      status: 'rejected',
      reasonCode: 'TOO_CLOSE',
    });

    // 3. 推进到 verifiedHeadSince 后 tick 启动 b 期限，2 天后 b 走 G2d（未连主路网）-> freezesDeadline: false
    nowMs = verifiedHeadSince + 1_000;
    await server.runTick();
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('running');
    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway')),
    ).toMatchObject({
      kind: 'border_stub',
      player_id: b.playerId,
      city_id: b.cityId,
      resolved_at: null,
    });

    nowMs += 2 * DAY_MS;
    const g2dChanges = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 9200,
      connectedToMain: false,
      status: 'active',
    });
    const g2dRes = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'flow-g2d',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(g2dChanges),
          immediateOps: [
            {
              opId: 'op-g2d',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
            },
          ],
        },
      ),
      'openid-flow-b',
    );
    expect(getImmediateOps(g2dRes)[0]).toMatchObject({
      opId: 'op-g2d',
      status: 'accepted',
      freezesDeadline: false,
    });
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      state: 'running',
      head: 'ramp',
    });

    // 4. b 补普通路连上匝道 -> 同步重判转 connected、记录 last_remaining、解线头信、发 neighbor_connected
    nowMs += 60_000;
    const bIn1 = getBorderInwardTileIndex(hwBorder.neighborEdge, hwBorder.cell, 1);
    const bIn2 = getBorderInwardTileIndex(hwBorder.neighborEdge, hwBorder.cell, 2);
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'flow-g2d-finish',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [
                { id: 9202, grade: 'two_lane', elevated: false, tiles: [bIn1, bIn2], length: 2 },
              ],
            }),
          },
        ),
        'openid-flow-b',
      ),
    );
    const bSideConn = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(server.database.borderPairs.get(pairId)?.ports.highway?.ever_connected).toBe(true);
    expect(bSideConn).toMatchObject({ state: 'connected', matched: true });
    const prevRem = mustGet(bSideConn.last_remaining, 'last_remaining');
    expect(prevRem).toBeGreaterThan(4 * DAY_MS);
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway'))?.resolved_at,
    ).not.toBeNull();
    expect(hasMailKindForPlayer(server, a.playerId, 'neighbor_connected')).toBe(true);

    // 5. b 在 1 天内 demolish_border -> 重新进入期限且沿用 last_remaining，a 收 neighbor_removed
    nowMs += HOUR_MS;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'flow-demo-b',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [9201] }),
            immediateOps: [{ opId: 'op-demo-b', type: 'demolish_border', pairId, kind: 'highway' }],
          },
        ),
        'openid-flow-b',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      state: 'running',
      deadline: nowMs + prevRem,
    });
    expect(hasMailKindForPlayer(server, a.playerId, 'neighbor_removed')).toBe(true);

    // 6. a 调 cancel_stub -> 清 a 侧 + 3 天冷却 + 清 b running_port；冷却期内 border.checkEdge 报 COOLDOWN
    nowMs += 60_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'flow-cancel-a',
            syncSeq: 3,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [9102] }),
            immediateOps: [{ opId: 'op-cancel-a', type: 'cancel_stub', pairId, kind: 'highway' }],
          },
        ),
        'openid-flow-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours)).toMatchObject({
      head: 'none',
      cooldown_until: nowMs + 3 * DAY_MS,
    });
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
    expect(
      borderCheckEdgeResultSchema.parse(
        expectOkData(
          await server.call(
            {
              action: 'border.checkEdge',
              protocolVersion: PROTOCOL_VERSION,
              cityId: a.cityId,
              edge: hwBorder.ourEdge,
              kind: 'highway',
            },
            'openid-flow-a',
          ),
        ),
      ),
    ).toMatchObject({ allowed: false, blockReason: 'COOLDOWN', cooldownDaysLeft: 3 });
  });

  it('同步重判：人口换片两连击第 1 次不断、第 2 次断开；pause_border_deadlines 暂停防超时且关闭后幂等补回；tick 触发 city_end 6 步清理与旧线头入住通知', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-tick-a', '调度甲');
    const b = await setupCity(server, 'openid-tick-b', '调度乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 1. a 修高速给 b，验证人口换片两连击
    const hwChanges = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 9300,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'tick-build-a',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(hwChanges),
            immediateOps: [
              {
                opId: 'op-tick-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
            ],
          },
        ),
        'openid-tick-a',
      ),
    );

    await server.readTerrainFile(
      mustGet(server.database.slots.get(a.slotId)?.terrain_file_id, 'aTerrainFile'),
    );
    const farSpot = findFlatSpotOnSlot(server, a.slotId, 4, 4);
    const nearLotPt = getBorderInwardTileCoord(hwBorder.ourEdge, hwBorder.cell + 1, 3);
    nowMs += 120_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'split-1',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              zonePatches: [
                {
                  start: tileIndexOf(farSpot.anchorX, farSpot.anchorY + 1),
                  count: 1,
                  zone: 'residential',
                  densityCap: 'low',
                },
                {
                  start: tileIndexOf(farSpot.anchorX + 1, farSpot.anchorY + 1),
                  count: 1,
                  zone: 'residential',
                  densityCap: 'low',
                },
                {
                  start: tileIndexOf(nearLotPt.x, nearLotPt.y),
                  count: 1,
                  zone: 'residential',
                  densityCap: 'low',
                },
              ],
              roadsUpsert: [
                {
                  id: 9390,
                  grade: 'two_lane',
                  elevated: false,
                  tiles: [
                    tileIndexOf(farSpot.anchorX, farSpot.anchorY),
                    tileIndexOf(farSpot.anchorX + 1, farSpot.anchorY),
                  ],
                  length: 2,
                },
              ],
              buildingsUpsert: [
                makeResidentialBuilding({
                  id: 9391,
                  x: farSpot.anchorX,
                  y: farSpot.anchorY + 1,
                  doorRoadId: 9390,
                  pop: 10,
                  nowMs,
                }),
                makeResidentialBuilding({
                  id: 9393,
                  x: farSpot.anchorX + 1,
                  y: farSpot.anchorY + 1,
                  doorRoadId: 9390,
                  pop: 10,
                  nowMs,
                }),
                makeResidentialBuilding({
                  id: 9392,
                  x: nearLotPt.x,
                  y: nearLotPt.y,
                  doorRoadId: 9301,
                  pop: 8,
                  nowMs,
                }),
              ],
            }),
          },
        ),
        'openid-tick-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours)).toMatchObject({
      split_strikes: 1,
      matched: true,
    });

    // 第 2 次连续换片 -> split_strikes = 2, matched = false；恢复主片后归零
    nowMs += 120_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'split-2',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              buildingsUpsert: [
                makeResidentialBuilding({
                  id: 9391,
                  x: farSpot.anchorX,
                  y: farSpot.anchorY + 1,
                  doorRoadId: 9390,
                  pop: 12,
                  nowMs,
                }),
              ],
            }),
          },
        ),
        'openid-tick-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours)).toMatchObject({
      split_strikes: 2,
      matched: false,
    });

    nowMs += 120_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'split-recover',
            syncSeq: 3,
            clientSentAt: nowMs,
          },
          { changes: makeEmptyChanges({ buildingsRemove: [9391, 9393] }) },
        ),
        'openid-tick-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).split_strikes).toBe(0);

    // 2. pause_border_deadlines 开关暂停防超时，关闭后幂等补回时长
    const pausedAt = nowMs + 200_000;
    server.setOpsSwitch('pause_border_deadlines', { active: true, pausedAt });
    const origDeadline = mustGet(
      getPortSideDoc(server, pairId, 'highway', sides.theirs).deadline,
      'origDeadline',
    );
    nowMs = pausedAt + 10 * DAY_MS;
    expect((await server.runTick()).processedDeadlines).toBe(0);
    expect(server.database.cities.get(b.cityId)?.status).toBe('active');

    server.setOpsSwitch('pause_border_deadlines', { active: false, pausedAt });
    expect((await server.runTick()).processedDeadlines).toBeGreaterThanOrEqual(1);
    const extendedDeadline = mustGet(
      getPortSideDoc(server, pairId, 'highway', sides.theirs).deadline,
      'extendedDeadline',
    );
    expect(extendedDeadline).toBe(origDeadline + 10 * DAY_MS);
    expect((await server.runTick()).processedDeadlines).toBe(0);

    // 3. 推进过补回后 deadline + 1h 宽限 -> tick 执行 city_end 完整 6 步清理
    const region = mustGet(server.database.regions.get('c_1_1'), 'region');
    region.state = 'full';
    const prevCityCount = region.city_count;
    seedCitySummaryForEnd(server, b.cityId, nowMs);
    const bVerifiedFile = 'memory://verified/b/file.bin';
    server.database.verifiedFiles.set(bVerifiedFile, new Uint8Array([1, 2, 3]));
    mustGet(server.database.cities.get(b.cityId), 'cityB').verified_file = bVerifiedFile;
    const prevPortsVersionA = mustGet(
      server.database.cityInboxes.get(a.cityId),
      'inboxA',
    ).ports_version;

    nowMs = extendedDeadline + HOUR_MS + 1_000;
    const tExpire = await server.runTick();
    expect(tExpire.processedDeadlines).toBeGreaterThanOrEqual(1);
    expect(tExpire.executedCityEnds).toBeGreaterThanOrEqual(1);

    expect(server.database.cities.get(b.cityId)).toMatchObject({
      status: 'history',
      end_reason: 'border_deadline',
    });
    expect(server.database.citySummaries.get(b.cityId)?.ended).toBe(true);
    expect(server.database.slots.get(b.slotId)).toMatchObject({ city_id: null, free: true });
    expect(server.database.players.get(b.playerId)?.city_id).toBeNull();
    expect(region).toMatchObject({ city_count: prevCityCount - 1, state: 'open' });
    expect(server.database.verifiedFiles.has(bVerifiedFile)).toBe(false);
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).head).toBe('highway');
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).head).toBe('none');
    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway'))?.resolved_at,
    ).not.toBeNull();
    expect(hasMailKindForPlayer(server, a.playerId, 'neighbor_ended')).toBe(true);
    expect(
      mustGet(server.database.cityInboxes.get(a.cityId), 'inboxA').ports_version,
    ).toBeGreaterThan(prevPortsVersionA);

    // 4. 新玩家入住旧线头槽位，保护期后 tick 原地覆写线头信并发 legacy_stub_started
    const newcomer = await setupCity(server, 'openid-newcomer', '新主城');
    expect(newcomer.slotId).toBe(b.slotId);
    await server.runTick();
    const newcomerCity = mustGet(server.database.cities.get(newcomer.cityId), 'newcomerCity');
    newcomerCity.level = 7;
    newcomerCity.xp_level_at = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) =>
      idx < 7 ? newcomerCity.created_at : 0,
    );
    nowMs = newcomerCity.protected_until + 1_000;
    await server.runTick();

    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway')),
    ).toMatchObject({
      kind: 'border_stub',
      player_id: newcomer.playerId,
      city_id: newcomer.cityId,
      resolved_at: null,
    });
    expect(hasMailKindForPlayer(server, newcomer.playerId, 'legacy_stub_started')).toBe(true);
  });

  it('frozen 接线头在 tick 中完工转 connected 并推进下一排队接口，超时退回 running', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-frz-a', '冻结甲');
    const b = await setupCity(server, 'openid-frz-b', '冻结乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const railBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, hwBorder.cell);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    const hwChanges = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 9400,
    });
    const railChanges = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 9500,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'frz-build-both',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [...hwChanges.roadsUpsert, ...railChanges.roadsUpsert],
              railsUpsert: [...railChanges.railsUpsert],
              objectsUpsert: [...hwChanges.objectsUpsert, ...railChanges.objectsUpsert],
            }),
            immediateOps: [
              {
                opId: 'op-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
              {
                opId: 'op-rail',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: railBorder.cell,
              },
            ],
          },
        ),
        'openid-frz-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('running');
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('queued');

    // 尝试接排队中的铁路 -> QUEUED_CANNOT_CONNECT
    const railConnectChanges = buildConnectBorderChanges({
      edge: railBorder.neighborEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 9600,
    });
    const resQueued = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'frz-try-queued',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(railConnectChanges),
          immediateOps: [
            {
              opId: 'op-queued-rail',
              type: 'connect_border',
              pairId,
              kind: 'rail',
              constructionId: 9601,
            },
          ],
        },
      ),
      'openid-frz-b',
    );
    expect(getImmediateOps(resQueued)[0]).toMatchObject({
      opId: 'op-queued-rail',
      status: 'rejected',
      reasonCode: 'QUEUED_CANNOT_CONNECT',
    });

    // 接正在走期限的高速 -> frozen + freezesDeadline: true
    const hwConnectChanges = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 9700,
      status: 'constructing',
    });
    const resFreeze = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'frz-hw-connect',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...hwConnectChanges,
            constructionsUpsert: [
              {
                id: 9701,
                objectId: 9701,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: 15_000,
                startedAt: nowMs,
                finishAt: nowMs + 180_000,
                undoUntil: nowMs + 10_000,
              },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-hw-conn',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
              constructionId: 9701,
            },
          ],
        },
      ),
      'openid-frz-b',
    );
    expect(getImmediateOps(resFreeze)[0]).toMatchObject({
      opId: 'op-hw-conn',
      status: 'accepted',
      freezesDeadline: true,
    });
    const finishAt = mustGet(
      getPortSideDoc(server, pairId, 'highway', sides.theirs).connect_finish,
      'connect_finish',
    );

    // tick 完结冻结高速并推进排队铁路为 running
    nowMs = finishAt + 1_000;
    await server.runTick();
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('connected');
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('running');
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId,
      kind: 'rail',
      side: sides.theirs,
    });

    // frozen 超时退回 running（deadline = now + remaining）
    const pairAfterTick = mustGet(server.database.borderPairs.get(pairId), 'pairAfterTick');
    const railSide = getPortSideDoc(server, pairId, 'rail', sides.theirs);
    railSide.state = 'frozen';
    railSide.connect_construction = 9999;
    railSide.connect_finish = nowMs + 5 * HOUR_MS;
    railSide.freeze_until = nowMs - 1_000;
    railSide.remaining = 3 * DAY_MS;
    pairAfterTick.next_due_at = nowMs - 1_000;
    await server.runTick();
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs)).toMatchObject({
      state: 'running',
      deadline: nowMs + 3 * DAY_MS,
    });
  });

  it('city_end 将邻居在建接线记入 cancelled_construction；cancel_stub 在对方已开工接时按 demolish_border 处理不记冷却', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-edge-a', '边界甲');
    const b = await setupCity(server, 'openid-edge-b', '边界乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'edge-build-a',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: hwBorder.ourEdge,
                cell: hwBorder.cell,
                kind: 'highway',
                nowMs,
                idBase: 9800,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-edge-build',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
            ],
          },
        ),
        'openid-edge-a',
      ),
    );
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'edge-conn-b',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              ...buildConnectedBorderChanges({
                edge: hwBorder.neighborEdge,
                cell: hwBorder.cell,
                kind: 'highway',
                nowMs,
                idBase: 9850,
              }),
              constructionsUpsert: [
                {
                  id: 9852,
                  objectId: 9852,
                  kind: 'build',
                  fromLevel: 0,
                  toLevel: 1,
                  paid: 105_000,
                  startedAt: nowMs,
                  finishAt: nowMs + 180_000,
                  undoUntil: nowMs + 10_000,
                },
              ],
            }),
            immediateOps: [
              {
                opId: 'op-edge-conn',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'highway',
                constructionId: 9852,
              },
            ],
          },
        ),
        'openid-edge-b',
      ),
    );

    // 1. a 调 cancel_stub 时因 b 已开工接（仍在 30s 施工期内）-> 按 demolish_border 处理，不记冷却且 a 进入期限
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'edge-cancel-a',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [9802] }),
            immediateOps: [
              { opId: 'op-edge-cancel', type: 'cancel_stub', pairId, kind: 'highway' },
            ],
          },
        ),
        'openid-edge-a',
      ),
    );
    const aSideAfterCancel = getPortSideDoc(server, pairId, 'highway', sides.ours);
    expect(aSideAfterCancel.cooldown_until ?? null).toBeNull();
    // 对方仍在 30s 施工期内，a 侧先进入 waiting（stub_constructing），不记 3 天冷却
    expect(aSideAfterCancel.state).toBe('waiting');

    // 2. a 结束城市 -> 邻居 b 的在建 connect_construction=9852 记入 cancelled_construction 且清空 b running_port
    await server.app.city.beginCityEnd(a.cityId, 'bankrupt');
    await server.app.ops.enqueueCityEndJob(a.cityId, 'bankrupt');
    await server.runTick();
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).cancelled_construction).toBe(
      9852,
    );
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
  });
});
