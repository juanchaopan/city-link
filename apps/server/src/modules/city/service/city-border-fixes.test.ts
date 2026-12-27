import {
  borderCheckEdgeResultSchema,
  borderListResultSchema,
  cityCreateResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type BorderPortKind,
  type CitySyncRequest,
  type EdgeDirection,
  type GameResponse,
  type SyncChanges,
  type SyncConstruction,
  type SyncFacilityObject,
  type SyncRoadSegment,
} from '@city-link/protocol';
import {
  CONFIG_VERSION,
  getBorderInwardTileCoord,
  getBorderInwardTileIndex,
  getBorderTileCoord,
  validateFacilityTerrain,
  XP_LEVEL_MILESTONE_COUNT,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  buildConnectBorderChanges,
  buildConnectedBorderChanges,
  findDryBuildableBorderCell,
} from '../../../testing/border-test-helpers';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import type {
  BorderPairDoc,
  BorderPortSideDoc,
  LastBatchImmediateOpRecord,
} from '../repository/city-repository';
import { makeLineHeadMailId } from './city-border';
import { applyPortSideConnected } from './city-border-helpers';
import { buildPlannedRecheckMutationTx } from './city-border-recheck';
import { executePostCommitWrites } from './city-sync-postcommit';
import { decodeTerrainView } from './terrain-cache';

function mustGet<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${label}`);
  return value;
}

function expectOkData(res: GameResponse): unknown {
  expect(res).toMatchObject({ ok: true });
  if (!res.ok) throw new Error(`unexpected error response: ${JSON.stringify(res)}`);
  return res.data;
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
  return (expectOkData(res) as { immediateOpResults: unknown[] }).immediateOpResults;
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
  const nextNow = nowMs + 4 * DAY_MS;
  const xpLevelAt = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) =>
    idx < level ? nowMs : 0,
  );
  for (const id of cityIds) {
    const city = mustGet(server.database.cities.get(id), `city:${id}`);
    city.level = level;
    city.protected_until = nowMs + 3 * DAY_MS;
    city.xp_level_at = xpLevelAt;
    city.money = 100_000_000;
  }
  return nextNow;
}

function buildStandaloneBorderFreightRect(edge: EdgeDirection, cell: number) {
  const p0 = getBorderTileCoord(edge, cell);
  const p3 = getBorderInwardTileCoord(edge, cell, 3);
  const isHorizontal = edge === 'E' || edge === 'W';
  return {
    anchorX: Math.min(p0.x, p3.x),
    anchorY: Math.min(p0.y, p3.y),
    width: isHorizontal ? 4 : 2,
    depth: isHorizontal ? 2 : 4,
  };
}

function findFlatBorderStationCell(
  server: MemoryServer,
  fromSlotId: string,
  toSlotId: string,
): {
  ourEdge: EdgeDirection;
  neighborEdge: EdgeDirection;
  cell: number;
  stationDepth: number;
  roadSideOffset: 2 | -1;
} {
  const base = findDryBuildableBorderCell(server, fromSlotId, toSlotId, undefined, 'rail');
  const toSlot = mustGet(server.database.slots.get(toSlotId), 'toSlot');
  const terrainBytes = toSlot.terrain_file_id
    ? server.database.terrainFiles.get(toSlot.terrain_file_id)
    : undefined;
  if (!terrainBytes) return base;
  const view = decodeTerrainView(terrainBytes);
  const spans = toSlot.edge_buildable?.[base.neighborEdge] ?? [{ start: 4, end: 251 }];
  for (const span of spans) {
    for (let cell = Math.max(4, span.start); cell <= Math.min(251, span.end); cell += 1) {
      const rect = buildStandaloneBorderFreightRect(base.neighborEdge, cell);
      if (validateFacilityTerrain(view, rect, 'flat_land').ok) {
        return { ...base, cell };
      }
    }
  }
  return base;
}

describe('边界接口正确性修复回归测试（#35 审查修复 A）', () => {
  it('缺陷 #1：服务端同步豁免紧贴邻居铁路线头的独立 4×2 货运站（无城内铁轨），同时拒绝非线头独立货运站与贴边客运站', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-fix1-a', '铁甲');
    const b = await setupCity(server, 'openid-fix1-b', '铁乙');
    const border = findFlatBorderStationCell(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 5);

    // 清除 b 地形以便聚焦核验规则（平地由 terrain 视图或无地形校验）
    const bSlot = mustGet(server.database.slots.get(b.slotId), 'bSlot');
    const aSlot = mustGet(server.database.slots.get(a.slotId), 'aSlot');
    aSlot.terrain_file_id = null;
    bSlot.terrain_file_id = null;

    // A 修出铁路线头到 B
    const buildChanges = buildConnectedBorderChanges({
      edge: border.ourEdge,
      cell: border.cell,
      kind: 'rail',
      nowMs,
      idBase: 2000,
      stationDepth: border.stationDepth,
      roadSideOffset: border.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'f1-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(buildChanges),
            immediateOps: [
              {
                opId: 'op-f1-a',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: border.cell,
              },
            ],
          },
        ),
        'openid-fix1-a',
      ),
    );

    // B 零城内铁轨，直接放紧贴邻居铁路线头的 4×2 独立货运站 + 贴站两车道，并附一个远离线头的独立货运站与一个贴边客运站
    const okRect = buildStandaloneBorderFreightRect(border.neighborEdge, border.cell);
    const awayRect = buildStandaloneBorderFreightRect(
      border.neighborEdge,
      border.cell > 30 ? border.cell - 20 : border.cell + 20,
    );
    const roadTile1 = getBorderInwardTileIndex(border.neighborEdge, border.cell + 2, 0);
    const roadTile2 = getBorderInwardTileIndex(border.neighborEdge, border.cell + 2, 1);
    const okStation: SyncFacilityObject = {
      id: 2101,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      ...okRect,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
    };
    const awayStation: SyncFacilityObject = {
      id: 2102,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      ...awayRect,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
    };
    const passengerAtBorder: SyncFacilityObject = {
      id: 2103,
      kind: 'transport_facility',
      subtype: 'rail_passenger_station',
      level: 1,
      anchorX: awayRect.anchorX,
      anchorY: awayRect.anchorY + 6,
      width: okRect.width,
      depth: okRect.depth,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
    };
    const syncB = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'f1-b-connect',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            roadsUpsert: [
              {
                id: 2100,
                grade: 'two_lane',
                elevated: false,
                tiles: [roadTile1, roadTile2],
                length: 2,
              },
            ],
            objectsUpsert: [okStation, awayStation, passengerAtBorder],
            constructionsUpsert: [
              {
                id: 2110,
                objectId: 2101,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: 100_000,
                startedAt: nowMs,
                finishAt: nowMs + 180_000,
                undoUntil: nowMs + 10_000,
              },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-f1-b',
              type: 'connect_border',
              pairId,
              kind: 'rail',
              head: 'freight_station',
              constructionId: 2110,
            },
          ],
        },
      ),
      'openid-fix1-b',
    );
    expect(getImmediateOps(syncB)[0]).toMatchObject({
      opId: 'op-f1-b',
      status: 'accepted',
      freezesDeadline: true,
    });
    // 已核数据保留紧贴线头的独立货运站 2101，裁掉非线头独立货运站 2102 与客运站 2103
    const bCity = mustGet(server.database.cities.get(b.cityId), 'bCity');
    const verifiedBytes = mustGet(
      server.database.verifiedFiles.get(mustGet(bCity.verified_file, 'verified_file')),
      'verifiedBytes',
    );
    const { decodeVerifiedState } = await import('@city-link/sim');
    const verified = decodeVerifiedState(verifiedBytes);
    expect(verified.objects.map((o) => o.id)).toEqual([2101]);
  });

  it('缺陷 #2：取消冻结接线工程立即解冻并防白嫖；保护期冻结取消回到 waiting/queued；cancel_stub 冻结态恢复剩期且不发 neighbor_removed', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-fix2-a', '冻甲');
    const b = await setupCity(server, 'openid-fix2-b', '冻乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const railBorder = findDryBuildableBorderCell(
      server,
      a.slotId,
      b.slotId,
      hwBorder.cell,
      'rail',
    );
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // A 修出高速与铁路线头
    const hwBuild = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2200,
    });
    const railBuild = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 2250,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'f2-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [...hwBuild.roadsUpsert, ...railBuild.roadsUpsert],
              railsUpsert: railBuild.railsUpsert,
              objectsUpsert: [...hwBuild.objectsUpsert, ...railBuild.objectsUpsert],
            }),
            immediateOps: [
              {
                opId: 'op-f2-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
              {
                opId: 'op-f2-rail',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: railBorder.cell,
              },
            ],
          },
        ),
        'openid-fix2-a',
      ),
    );

    // 过 2 天，B 开工接高速（附真实 SyncConstruction id=2310）-> frozen，remaining = 5 天
    nowMs += 2 * DAY_MS;
    const hwConn = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2300,
      status: 'constructing',
    });
    const rampWork: SyncConstruction = {
      id: 2310,
      objectId: 2301,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
      paid: 1_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f2-b-conn',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ ...hwConn, constructionsUpsert: [rampWork] }),
            immediateOps: [
              {
                opId: 'op-f2-b-conn',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'ramp',
                constructionId: 2310,
              },
            ],
          },
        ),
        'openid-fix2-b',
      ),
    );
    const frozenSide = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(frozenSide.state).toBe('frozen');
    expect(frozenSide.remaining).toBe(5 * DAY_MS);
    // 缺陷 #7：frozen 开工时 head_since 为开工时刻 nowMs < connect_finish
    expect(frozenSide.head_since).toBe(nowMs);
    expect(mustGet(frozenSide.connect_finish, 'connect_finish')).toBeGreaterThan(nowMs);

    // 推进超过 connect_finish 同时取消工程 2310 -> 必须立即解冻恢复 nowMs + 5d，绝不可白嫖 connected！
    nowMs += 200_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f2-b-cancel',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              constructionsCancel: {
                cancelledIds: [2310],
                clientCancelledBorderConstructionIds: [],
              },
            }),
          },
        ),
        'openid-fix2-b',
      ),
    );
    const unfrozenAfterCancel = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(unfrozenAfterCancel.state).toBe('running');
    expect(unfrozenAfterCancel.deadline).toBe(nowMs + 5 * DAY_MS);
    expect(unfrozenAfterCancel.connect_construction).toBeNull();
    expect(unfrozenAfterCancel.head).toBe('none');

    // 再过 1 天（剩 4 天），重新 connect_border 冻结后，用 cancel_stub 取消 -> 恢复 nowMs + 4d，不重置为 7 天，也不发 neighbor_removed
    nowMs += 1 * DAY_MS;
    const hwConn2 = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2320,
      status: 'constructing',
    });
    const rampWork2: SyncConstruction = {
      id: 2330,
      objectId: 2321,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
      paid: 1_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f2-b-conn2',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ ...hwConn2, constructionsUpsert: [rampWork2] }),
            immediateOps: [
              {
                opId: 'op-f2-b-conn2',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'ramp',
                constructionId: 2330,
              },
            ],
          },
        ),
        'openid-fix2-b',
      ),
    );
    const removedMailsBefore = [...server.database.mails.values()].filter(
      (m) => m.kind === 'neighbor_removed' && m.city_id === a.cityId,
    ).length;
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f2-b-cancel-stub',
            syncSeq: 3,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              constructionsCancel: {
                cancelledIds: [2330],
                clientCancelledBorderConstructionIds: [],
              },
            }),
            immediateOps: [
              {
                opId: 'op-f2-cancel-stub',
                type: 'cancel_stub',
                pairId,
                kind: 'highway',
                constructionId: 2330,
              },
            ],
          },
        ),
        'openid-fix2-b',
      ),
    );
    const afterCancelStub = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterCancelStub.state).toBe('running');
    expect(afterCancelStub.deadline).toBe(nowMs + 4 * DAY_MS);
    const removedMailsAfter = [...server.database.mails.values()].filter(
      (m) => m.kind === 'neighbor_removed' && m.city_id === a.cityId,
    ).length;
    expect(removedMailsAfter).toBe(removedMailsBefore);

    // 保护期提前接冻结（remaining === null）取消 -> 回到 waiting（不破坏保护期、不写 running+7d）
    const bCityDoc = mustGet(server.database.cities.get(b.cityId), 'bCityDoc');
    bCityDoc.protected_until = nowMs + 2 * DAY_MS;
    bCityDoc.running_port = null;
    const hwSideForProt = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    hwSideForProt.state = 'waiting';
    hwSideForProt.deadline = null;
    const hwConn3 = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2340,
      status: 'constructing',
    });
    const rampWork3: SyncConstruction = {
      id: 2350,
      objectId: 2341,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
      paid: 1_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f2-b-prot-conn',
            syncSeq: 4,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ ...hwConn3, constructionsUpsert: [rampWork3] }),
            immediateOps: [
              {
                opId: 'op-f2-prot-conn',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'ramp',
                constructionId: 2350,
              },
            ],
          },
        ),
        'openid-fix2-b',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).remaining).toBeNull();
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f2-b-prot-cancel',
            syncSeq: 5,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              constructionsCancel: {
                cancelledIds: [2350],
                clientCancelledBorderConstructionIds: [],
              },
            }),
          },
        ),
        'openid-fix2-b',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      state: 'waiting',
      deadline: null,
    });
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
  });

  it('缺陷 #3：demolish_border 清对侧 G2d 匝道期限并推进排队、拆无人接线头记 3 天冷却、对方在建匝道时保留端口完工后我方进入 7 天期限', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-fix3-a', '拆甲');
    const b = await setupCity(server, 'openid-fix3-b', '拆乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const railBorder = findDryBuildableBorderCell(
      server,
      a.slotId,
      b.slotId,
      hwBorder.cell,
      'rail',
    );
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 1. A 修高速 + 铁路线头 -> B 高速 running，铁路 queued
    const hwBuild = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2400,
    });
    const railBuild = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 2450,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'f3-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [...hwBuild.roadsUpsert, ...railBuild.roadsUpsert],
              railsUpsert: railBuild.railsUpsert,
              objectsUpsert: [...hwBuild.objectsUpsert, ...railBuild.objectsUpsert],
            }),
            immediateOps: [
              {
                opId: 'op-f3-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
              {
                opId: 'op-f3-rail',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: railBorder.cell,
              },
            ],
          },
        ),
        'openid-fix3-a',
      ),
    );

    // B 走 G2d 放未连主路网匝道（otherDoc.head = 'ramp', state 仍为 'running'）
    const g2dChanges = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2500,
      connectedToMain: false,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'f3-b-g2d',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(g2dChanges),
            immediateOps: [
              { opId: 'op-f3-g2d', type: 'connect_border', pairId, kind: 'highway', head: 'ramp' },
            ],
          },
        ),
        'openid-fix3-b',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      head: 'ramp',
      state: 'running',
    });

    // A 对高速执行 demolish_border -> 即使 B.head === 'ramp' 也必须清 B 期限、解线头信、推进 B 的排队铁路为 running，并保留 B.head='ramp'
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'f3-a-demo-hw',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [2402] }),
            immediateOps: [
              { opId: 'op-f3-demo-hw', type: 'demolish_border', pairId, kind: 'highway' },
            ],
          },
        ),
        'openid-fix3-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      head: 'ramp',
      state: 'none',
      deadline: null,
    });
    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway'))?.resolved_at,
    ).not.toBeNull();
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('running');
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId,
      kind: 'rail',
      side: sides.theirs,
    });

    // 2. A 拆掉自己无人接的已完工铁路线头 -> 写 3 天冷却且保留 port，border.checkEdge 报 COOLDOWN
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'f3-a-demo-rail',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ railsRemove: [2452] }),
            immediateOps: [
              { opId: 'op-f3-demo-rail', type: 'demolish_border', pairId, kind: 'rail' },
            ],
          },
        ),
        'openid-fix3-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'rail', sides.ours).cooldown_until).toBe(
      nowMs + 3 * DAY_MS,
    );
    const checkCooldown = borderCheckEdgeResultSchema.parse(
      expectOkData(
        await server.call(
          {
            action: 'border.checkEdge',
            protocolVersion: PROTOCOL_VERSION,
            cityId: a.cityId,
            edge: railBorder.ourEdge,
            kind: 'rail',
          },
          'openid-fix3-a',
        ),
      ),
    );
    expect(checkCooldown).toMatchObject({
      allowed: false,
      blockReason: 'COOLDOWN',
      cooldownDaysLeft: 3,
    });

    // 3. 新场景：B 正在开工接匝道（otherDoc.connect_construction != null, head = 'ramp'），A 拆掉高速线头 -> 保留端口且完工后 A 进入 7 天接回期限
    const c = await setupCity(server, 'openid-fix3-c', '拆丙');
    const d = await setupCity(server, 'openid-fix3-d', '拆丁');
    const cdBorder = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'highway');
    const cdPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdSides = sideOfSlot(c.slotId, d.slotId);
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);

    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'f3-c-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: cdBorder.ourEdge,
                cell: cdBorder.cell,
                kind: 'highway',
                nowMs,
                idBase: 2600,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-f3-c-build',
                type: 'build_border',
                pairId: cdPairId,
                kind: 'highway',
                cell: cdBorder.cell,
              },
            ],
          },
        ),
        'openid-fix3-c',
      ),
    );
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: d.cityId,
            sessionId: d.sessionId,
            batchId: 'f3-d-conn',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              ...buildConnectBorderChanges({
                edge: cdBorder.neighborEdge,
                cell: cdBorder.cell,
                kind: 'highway',
                nowMs,
                idBase: 2650,
                status: 'constructing',
              }),
              constructionsUpsert: [
                {
                  id: 2660,
                  objectId: 2651,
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
                opId: 'op-f3-d-conn',
                type: 'connect_border',
                pairId: cdPairId,
                kind: 'highway',
                head: 'ramp',
                constructionId: 2660,
              },
            ],
          },
        ),
        'openid-fix3-d',
      ),
    );
    const dFinish = mustGet(
      getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs).connect_finish,
      'dFinish',
    );
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'f3-c-demo',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [2602] }),
            immediateOps: [
              { opId: 'op-f3-c-demo', type: 'demolish_border', pairId: cdPairId, kind: 'highway' },
            ],
          },
        ),
        'openid-fix3-c',
      ),
    );
    expect(server.database.borderPairs.get(cdPairId)?.ports.highway?.ever_connected).toBe(true);
    expect(getPortSideDoc(server, cdPairId, 'highway', cdSides.ours).state).toBe('waiting');

    // D 的匝道完工 -> tick 完结 D 为 connected 且启动 C 的 7 天接回期限
    nowMs = dFinish + 1_000;
    await server.runTick();
    expect(getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs).state).toBe('connected');
    expect(getPortSideDoc(server, cdPairId, 'highway', cdSides.ours).state).toBe('running');
    expect(server.database.cities.get(c.cityId)?.running_port).toEqual({
      pairId: cdPairId,
      kind: 'highway',
      side: cdSides.ours,
    });
  });

  it('缺陷 #4：纯穿城走廊（无城内普通路/匝道）在服务端 build_border 与 connect_border 均能正确判定接通', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    // 在 4×4 地区里建 3 座连续相邻城市：(0,0)=A, (1,0)=B, (2,0)=C
    const a = await setupCity(server, 'openid-cor-a', '廊甲');
    const b = await setupCity(server, 'openid-cor-b', '廊乙');
    const c = await setupCity(server, 'openid-cor-c', '廊丙');
    const slotA = mustGet(server.database.slots.get(a.slotId), 'slotA');
    const slotB = mustGet(server.database.slots.get(b.slotId), 'slotB');
    const slotC = mustGet(server.database.slots.get(c.slotId), 'slotC');
    // 保证三城在同一行相邻 (0,0)-(1,0)-(2,0) 且全边可建、无地形阻碍
    const fullBuildable = {
      N: [{ start: 4, end: 251 }],
      E: [{ start: 4, end: 251 }],
      S: [{ start: 4, end: 251 }],
      W: [{ start: 4, end: 251 }],
    };
    slotA.gx = 0;
    slotA.gy = 0;
    slotA.terrain_file_id = null;
    slotA.edge_buildable = fullBuildable;
    slotB.gx = 1;
    slotB.gy = 0;
    slotB.terrain_file_id = null;
    slotB.edge_buildable = fullBuildable;
    slotC.gx = 2;
    slotC.gy = 0;
    slotC.terrain_file_id = null;
    slotC.edge_buildable = fullBuildable;
    nowMs = advancePastProtection(server, [a.cityId, b.cityId, c.cityId], nowMs, 7);

    const cell = 100;
    const pairAB = makeOrderedPairId(a.slotId, b.slotId);
    const pairBC = makeOrderedPairId(b.slotId, c.slotId);

    // 1. A 修东边高速线头到 B（A 城内连主路网 -> A.matched = true）
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'cor-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: 'E',
                cell,
                kind: 'highway',
                nowMs,
                idBase: 2700,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-cor-a',
                type: 'build_border',
                pairId: pairAB,
                kind: 'highway',
                cell,
              },
            ],
          },
        ),
        'openid-cor-a',
      ),
    );

    // 2. B 全城无任何普通路和匝道，只修一条从西边 (0,100) 贯通到东边 (255,100) 的高速干线：
    // 先向 C 发起 build_border（穿城走廊直连西边 A 已接通接口）-> 必须 accepted！
    const acrossTiles: number[] = [];
    for (let x = 0; x <= 255; x += 1) acrossTiles.push(cell * 256 + x);
    const corridorHighway: SyncRoadSegment = {
      id: 2750,
      grade: 'highway',
      elevated: false,
      tiles: acrossTiles,
      length: acrossTiles.length,
    };
    const buildBCRes = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'cor-b-build-bc',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({ roadsUpsert: [corridorHighway] }),
          immediateOps: [
            {
              opId: 'op-cor-bc',
              type: 'build_border',
              pairId: pairBC,
              kind: 'highway',
              cell,
            },
          ],
        },
      ),
      'openid-cor-b',
    );
    expect(getImmediateOps(buildBCRes)[0]).toMatchObject({ opId: 'op-cor-bc', status: 'accepted' });

    // 3. C 接上 BC 线头 -> C.matched = true；然后 B 用纯穿城走廊接上 AB 线头 -> freezesDeadline 必须为 true！
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'cor-c-conn',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectBorderChanges({
                edge: 'W',
                cell,
                kind: 'highway',
                nowMs,
                idBase: 2800,
                status: 'active',
              }),
            ),
            immediateOps: [
              {
                opId: 'op-cor-c',
                type: 'connect_border',
                pairId: pairBC,
                kind: 'highway',
                head: 'ramp',
                schemeFinishAt: nowMs,
              },
            ],
          },
        ),
        'openid-cor-c',
      ),
    );
    nowMs += 200_000;
    await server.runTick();

    const connABRes = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'cor-b-conn-ab',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-cor-b-ab',
              type: 'connect_border',
              pairId: pairAB,
              kind: 'highway',
              head: 'highway',
            },
          ],
        },
      ),
      'openid-cor-b',
    );
    expect(getImmediateOps(connABRes)[0]).toMatchObject({
      opId: 'op-cor-b-ab',
      status: 'accepted',
      freezesDeadline: true,
    });
  });

  it('缺陷 #5：重判前置态守卫防并发重复写入；补做已取消工程返回真实 cancelled 与退款额而非 accepted', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-fix5-a', '守甲');
    const b = await setupCity(server, 'openid-fix5-b', '守乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');

    // 1. buildPlannedRecheckMutationTx 前置态守卫
    const pairConnected: BorderPairDoc = {
      id: pairId,
      slot_a: a.slotId,
      slot_b: b.slotId,
      city_a: a.cityId,
      city_b: b.cityId,
      version: 3,
      ports: {
        highway: {
          cell: 100,
          ever_connected: true,
          side_a: { head: 'highway', state: 'connected', matched: true },
          side_b: { head: 'ramp', state: 'connected', matched: true },
        },
      },
    };
    expect(
      buildPlannedRecheckMutationTx({
        existingPair: pairConnected,
        mutation: { pairId, kind: 'highway', side: 'b', action: 'complete_frozen' },
        city: cityB,
        neighborCity: cityA,
        expectedSyncSeq: 1,
        nowMs,
      }),
    ).toBeNull();
    expect(
      buildPlannedRecheckMutationTx({
        existingPair: pairConnected,
        mutation: {
          pairId,
          kind: 'highway',
          side: 'b',
          action: 'connect_from_net',
          detectedHead: 'ramp',
        },
        city: cityB,
        neighborCity: cityA,
        expectedSyncSeq: 1,
        nowMs,
      }),
    ).toBeNull();

    const pairAlreadyRunning: BorderPairDoc = {
      ...structuredClone(pairConnected),
      ports: {
        highway: {
          cell: 100,
          side_a: { head: 'highway', state: 'none', matched: true },
          side_b: {
            head: 'none',
            state: 'running',
            matched: false,
            deadline: nowMs + 5 * DAY_MS,
            notified: 3,
          },
        },
      },
    };
    expect(
      buildPlannedRecheckMutationTx({
        existingPair: pairAlreadyRunning,
        mutation: { pairId, kind: 'highway', side: 'b', action: 'start_waiting' },
        city: cityB,
        neighborCity: cityA,
        expectedSyncSeq: 1,
        nowMs,
      }),
    ).toBeNull();

    // 2. 并发补做已将工程标为 cancelled_construction + last_batch_result.status='cancelled' 时，原同步调用方收到真实 cancelled
    const ourSide: 'a' | 'b' = a.slotId < b.slotId ? 'a' : 'b';
    const cancelledOpInDb: LastBatchImmediateOpRecord = {
      opId: 'op-race-1',
      type: 'build_border',
      pairId,
      kind: 'highway',
      side: ourSide,
      cell: 100,
      constructionId: 8888,
      schemeCost: 50_000,
      status: 'cancelled',
      reasonCode: 'TAKEN_BY_NEIGHBOR',
      cancelledRefund: 50_000,
    };
    cityA.sync_seq = 5;
    cityA.last_batch_result = {
      syncSeq: 5,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: null,
      immediateOps: [cancelledOpInDb],
      postCommitDone: false,
      intermediateStampedAt: null,
    };
    const cancelledSide: BorderPortSideDoc = {
      head: 'none',
      state: 'none',
      matched: false,
      cancelled_construction: 8888,
    };
    const takenSide: BorderPortSideDoc = { head: 'highway', state: 'none', matched: true };
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: ourSide === 'a' ? a.slotId : b.slotId,
      slot_b: ourSide === 'a' ? b.slotId : a.slotId,
      city_a: ourSide === 'a' ? a.cityId : b.cityId,
      city_b: ourSide === 'a' ? b.cityId : a.cityId,
      version: 2,
      ports: {
        highway: {
          cell: 100,
          side_a: ourSide === 'a' ? cancelledSide : takenSide,
          side_b: ourSide === 'a' ? takenSide : cancelledSide,
        },
      },
    });

    const staleAcceptedCopy: LastBatchImmediateOpRecord = {
      ...cancelledOpInDb,
      status: 'accepted',
      reasonCode: undefined,
      cancelledRefund: undefined,
    };
    const postRes = await executePostCommitWrites(
      {
        repository: createMemoryCityRepository(server.database),
        verifiedStorage: createMemoryVerifiedStorage(server.database),
        world: server.app.world,
        ops: server.app.ops,
        trade: server.app.trade,
        now: () => nowMs,
      },
      {
        city: { ...cityA },
        stampedSeq: 5,
        lastBatchResult: { ...cityA.last_batch_result, immediateOps: [staleAcceptedCopy] },
        verifiedState: {
          verifiedVersion: 1,
          configVersion: CONFIG_VERSION,
          syncSeq: 5,
          zonePatches: [],
          roads: [],
          rails: [],
          objects: [],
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
        },
        plannedTollTransfer: null,
        hasVerifiedAdGrants: false,
        clearCancelledConstructionIds: [],
        plannedSummary: null,
        serverNow: nowMs,
      },
    );
    expect(postRes.finalImmediateOps[0]).toMatchObject({
      opId: 'op-race-1',
      status: 'cancelled',
      reasonCode: 'TAKEN_BY_NEIGHBOR',
      cancelledRefund: 50_000,
    });
  });

  it('缺陷 #6 & #7：禁止 ramp 接 ramp 与 freight_station 接 freight_station；last_remaining 未走期限接通时归零；frozen 进度条 headSince < connectFinish', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-fix6-a', '配甲');
    const b = await setupCity(server, 'openid-fix6-b', '配乙');
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const railBorder = findDryBuildableBorderCell(
      server,
      a.slotId,
      b.slotId,
      hwBorder.cell,
      'rail',
    );
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 构造对侧已留有 ramp 与 freight_station（ever_connected = true）的端口
    const pairDoc: BorderPairDoc = {
      id: pairId,
      slot_a: sides.ours === 'a' ? a.slotId : b.slotId,
      slot_b: sides.ours === 'a' ? b.slotId : a.slotId,
      city_a: sides.ours === 'a' ? a.cityId : b.cityId,
      city_b: sides.ours === 'a' ? b.cityId : a.cityId,
      version: 1,
      ports: {
        highway: {
          cell: hwBorder.cell,
          ever_connected: true,
          side_a:
            sides.ours === 'a'
              ? { head: 'none', state: 'running', matched: false, deadline: nowMs + 7 * DAY_MS }
              : { head: 'ramp', state: 'connected', matched: true },
          side_b:
            sides.ours === 'a'
              ? { head: 'ramp', state: 'connected', matched: true }
              : { head: 'none', state: 'running', matched: false, deadline: nowMs + 7 * DAY_MS },
        },
        rail: {
          cell: railBorder.cell,
          ever_connected: true,
          side_a:
            sides.ours === 'a'
              ? { head: 'none', state: 'waiting', matched: false }
              : { head: 'freight_station', state: 'connected', matched: true },
          side_b:
            sides.ours === 'a'
              ? { head: 'freight_station', state: 'connected', matched: true }
              : { head: 'none', state: 'waiting', matched: false },
        },
      },
    };
    server.database.borderPairs.set(pairId, pairDoc);

    // 1. 尝试 ramp 接 ramp -> 拒绝 CELL_UNBUILDABLE，且路网重判也不会把 ramp 接通为 connected
    const aRampChanges = buildConnectBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2900,
      status: 'active',
    });
    const rampOnRampRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'f6-ramp-on-ramp',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(aRampChanges),
          immediateOps: [
            { opId: 'op-f6-rr', type: 'connect_border', pairId, kind: 'highway', head: 'ramp' },
            {
              opId: 'op-f6-ff',
              type: 'connect_border',
              pairId,
              kind: 'rail',
              head: 'freight_station',
            },
          ],
        },
      ),
      'openid-fix6-a',
    );
    expect(getImmediateOps(rampOnRampRes)[0]).toMatchObject({
      opId: 'op-f6-rr',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    expect(getImmediateOps(rampOnRampRes)[1]).toMatchObject({
      opId: 'op-f6-ff',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    // 重判也不应把 ramp-on-ramp 误转成 connected
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).state).toBe('running');

    // 2. 用 highway 正交接对侧 ramp -> 合法，frozen 时 border.list 返回 headSince === nowMs < connectFinish
    const aHwChanges = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 2950,
    });
    const hwOnRampRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'f6-hw-on-ramp',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...aHwChanges,
            objectsRemove: [2901],
            constructionsUpsert: [
              {
                id: 2952,
                objectId: 2952,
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
              opId: 'op-f6-hr',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'highway',
              constructionId: 2952,
            },
          ],
        },
      ),
      'openid-fix6-a',
    );
    expect(getImmediateOps(hwOnRampRes)[0]).toMatchObject({
      opId: 'op-f6-hr',
      status: 'accepted',
      freezesDeadline: true,
    });
    const listView = borderListResultSchema.parse(
      expectOkData(
        await server.call(
          { action: 'border.list', protocolVersion: PROTOCOL_VERSION, cityId: a.cityId },
          'openid-fix6-a',
        ),
      ),
    );
    const hwView = mustGet(listView.pairs[0]?.ports.highway, 'hwView');
    expect(hwView.ourSide.state).toBe('frozen');
    expect(hwView.ourSide.headSince).toBe(nowMs);
    expect(mustGet(hwView.ourSide.connectFinish, 'connectFinish')).toBeGreaterThan(nowMs);

    // 3. 缺陷 #7：applyPortSideConnected 未走期限（state='waiting'）接通时把旧周期 last_remaining 归零为 null
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    const portForReset = {
      cell: 100,
      ever_connected: true,
      side_a: {
        head: 'highway' as const,
        state: 'waiting' as const,
        matched: false,
        last_remaining: 2 * DAY_MS,
      },
      side_b: { head: 'highway' as const, state: 'connected' as const, matched: true },
    };
    applyPortSideConnected({
      pairId,
      kind: 'highway',
      side: 'a',
      port: portForReset,
      city: cityA,
      neighborCity: cityB,
      noticeSuffix: 'reset-test',
      nowMs,
    });
    expect(portForReset.side_a.last_remaining).toBeNull();
  });
});
