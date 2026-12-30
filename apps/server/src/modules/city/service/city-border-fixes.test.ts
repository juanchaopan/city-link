import {
  borderCheckEdgeResultSchema,
  borderListResultSchema,
  PROTOCOL_VERSION,
  type BorderPortKind,
  type EdgeDirection,
  type SyncConstruction,
  type SyncFacilityObject,
  type SyncRoadSegment,
} from '@city-link/protocol';
import {
  CONFIG_VERSION,
  createEmptyVerifiedState,
  decodeVerifiedState,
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
import {
  callOk,
  callSyncOk,
  createTestCity,
  makeSyncChanges,
  mustGet,
} from '../../../testing/sync-test-helpers';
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

const BUILD_MS = 180_000;
const UNDO_MS = 10_000;

function sideOfSlot(
  ourSlotId: string,
  otherSlotId: string,
): { ours: 'a' | 'b'; theirs: 'a' | 'b' } {
  return ourSlotId < otherSlotId ? { ours: 'a', theirs: 'b' } : { ours: 'b', theirs: 'a' };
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

/** 刚开工、三分钟完工的 1 级建造工程。 */
function makeBuildWork(
  id: number,
  objectId: number,
  paid: number,
  nowMs: number,
): SyncConstruction {
  return {
    id,
    objectId,
    kind: 'build',
    fromLevel: 0,
    toLevel: 1,
    paid,
    startedAt: nowMs,
    finishAt: nowMs + BUILD_MS,
    undoUntil: nowMs + UNDO_MS,
  };
}

function cancelWorks(cancelledIds: number[]) {
  return makeSyncChanges({
    constructionsCancel: { cancelledIds, clientCancelledBorderConstructionIds: [] },
  });
}

function advancePastProtection(
  server: MemoryServer,
  cityIds: readonly string[],
  nowMs: number,
  level = 7,
): number {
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
  return nowMs + 4 * DAY_MS;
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

function findFlatBorderStationCell(server: MemoryServer, fromSlotId: string, toSlotId: string) {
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
      if (validateFacilityTerrain(view, rect, 'flat_land').ok) return { ...base, cell };
    }
  }
  return base;
}

/** 给一对邻城找好互不冲突的高速和铁路接口位置。 */
function findHighwayAndRailBorders(server: MemoryServer, slotA: string, slotB: string) {
  const hwBorder = findDryBuildableBorderCell(server, slotA, slotB, undefined, 'highway');
  const railBorder = findDryBuildableBorderCell(server, slotA, slotB, hwBorder.cell, 'rail');
  return { hwBorder, railBorder };
}

/** 一批同步里同时修出高速和铁路线头。 */
function buildBothStubs(params: {
  borders: ReturnType<typeof findHighwayAndRailBorders>;
  pairId: string;
  nowMs: number;
  highwayIdBase: number;
  railIdBase: number;
}) {
  const { borders, pairId, nowMs, highwayIdBase, railIdBase } = params;
  const { hwBorder, railBorder } = borders;
  const highway = buildConnectedBorderChanges({
    edge: hwBorder.ourEdge,
    cell: hwBorder.cell,
    kind: 'highway',
    nowMs,
    idBase: highwayIdBase,
  });
  const rail = buildConnectedBorderChanges({
    edge: railBorder.ourEdge,
    cell: railBorder.cell,
    kind: 'rail',
    nowMs,
    idBase: railIdBase,
    stationDepth: railBorder.stationDepth,
    roadSideOffset: railBorder.roadSideOffset,
  });
  return {
    changes: makeSyncChanges({
      roadsUpsert: [...highway.roadsUpsert, ...rail.roadsUpsert],
      railsUpsert: rail.railsUpsert,
      objectsUpsert: [...highway.objectsUpsert, ...rail.objectsUpsert],
    }),
    immediateOps: [
      {
        opId: 'op-build-hw',
        type: 'build_border' as const,
        pairId,
        kind: 'highway' as const,
        cell: hwBorder.cell,
      },
      {
        opId: 'op-build-rail',
        type: 'build_border' as const,
        pairId,
        kind: 'rail' as const,
        cell: railBorder.cell,
      },
    ],
  };
}

describe('边界接口正确性修复回归测试（#35 审查修复 A）', () => {
  it('缺陷 #1：服务端同步豁免紧贴邻居铁路线头的独立 4×2 货运站（无城内铁轨），同时拒绝非线头独立货运站与贴边客运站', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createTestCity(server, 'openid-fix1-a', '铁甲');
    const b = await createTestCity(server, 'openid-fix1-b', '铁乙');
    const border = findFlatBorderStationCell(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 5);

    // 清除两城地形以便聚焦核验规则（平地由 terrain 视图或无地形校验）
    mustGet(server.database.slots.get(a.slotId), 'aSlot').terrain_file_id = null;
    mustGet(server.database.slots.get(b.slotId), 'bSlot').terrain_file_id = null;

    // A 修出铁路线头到 B
    await callSyncOk(
      server,
      a,
      { batchId: 'f1-a-build', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges(
          buildConnectedBorderChanges({
            edge: border.ourEdge,
            cell: border.cell,
            kind: 'rail',
            nowMs,
            idBase: 2000,
            stationDepth: border.stationDepth,
            roadSideOffset: border.roadSideOffset,
          }),
        ),
        immediateOps: [
          { opId: 'op-f1-a', type: 'build_border', pairId, kind: 'rail', cell: border.cell },
        ],
      },
    );

    // B 零城内铁轨，直接放紧贴邻居铁路线头的 4×2 独立货运站 + 贴站两车道，并附一个远离线头的独立货运站与一个贴边客运站
    const okRect = buildStandaloneBorderFreightRect(border.neighborEdge, border.cell);
    const awayRect = buildStandaloneBorderFreightRect(
      border.neighborEdge,
      border.cell > 30 ? border.cell - 20 : border.cell + 20,
    );
    const okStation: SyncFacilityObject = {
      id: 2101,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      ...okRect,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + BUILD_MS,
    };
    const awayStation: SyncFacilityObject = { ...okStation, id: 2102, ...awayRect };
    const passengerAtBorder: SyncFacilityObject = {
      ...okStation,
      id: 2103,
      subtype: 'rail_passenger_station',
      anchorX: awayRect.anchorX,
      anchorY: awayRect.anchorY + 6,
    };
    const syncB = await callSyncOk(
      server,
      b,
      { batchId: 'f1-b-connect', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({
          roadsUpsert: [
            {
              id: 2100,
              grade: 'two_lane',
              elevated: false,
              tiles: [
                getBorderInwardTileIndex(border.neighborEdge, border.cell + 2, 0),
                getBorderInwardTileIndex(border.neighborEdge, border.cell + 2, 1),
              ],
              length: 2,
            },
          ],
          objectsUpsert: [okStation, awayStation, passengerAtBorder],
          constructionsUpsert: [makeBuildWork(2110, 2101, 100_000, nowMs)],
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
    );
    expect(syncB.immediateOpResults[0]).toMatchObject({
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
    expect(decodeVerifiedState(verifiedBytes).objects.map((o) => o.id)).toEqual([2101]);
  });

  it('缺陷 #2：取消冻结接线工程立即解冻并防白嫖；保护期冻结取消回到 waiting/queued；cancel_stub 冻结态恢复剩期且不发 neighbor_removed', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createTestCity(server, 'openid-fix2-a', '冻甲');
    const b = await createTestCity(server, 'openid-fix2-b', '冻乙');
    const borders = findHighwayAndRailBorders(server, a.slotId, b.slotId);
    const { hwBorder } = borders;
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const bHighway = () => getPortSideDoc(server, pairId, 'highway', sides.theirs);
    const countRemovedMails = () =>
      [...server.database.mails.values()].filter(
        (m) => m.kind === 'neighbor_removed' && m.city_id === a.cityId,
      ).length;
    /** B 开工接高速匝道，匝道设施编号是 `idBase + 1`。 */
    const startRamp = (batchId: string, syncSeq: number, idBase: number, workId: number) =>
      callSyncOk(
        server,
        b,
        { batchId, syncSeq, clientSentAt: nowMs },
        {
          changes: makeSyncChanges({
            ...buildConnectBorderChanges({
              edge: hwBorder.neighborEdge,
              cell: hwBorder.cell,
              kind: 'highway',
              nowMs,
              idBase,
              status: 'constructing',
            }),
            constructionsUpsert: [makeBuildWork(workId, idBase + 1, 1_000, nowMs)],
          }),
          immediateOps: [
            {
              opId: `op-${batchId}`,
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
              constructionId: workId,
            },
          ],
        },
      );
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // A 修出高速与铁路线头
    await callSyncOk(
      server,
      a,
      { batchId: 'f2-a-build', syncSeq: 0, clientSentAt: nowMs },
      buildBothStubs({ borders, pairId, nowMs, highwayIdBase: 2200, railIdBase: 2250 }),
    );

    // 过 2 天，B 开工接高速（附真实 SyncConstruction id=2310）-> frozen，remaining = 5 天
    nowMs += 2 * DAY_MS;
    await startRamp('f2-b-conn', 0, 2300, 2310);
    // 缺陷 #7：frozen 开工时 head_since 为开工时刻 nowMs < connect_finish
    expect(bHighway()).toMatchObject({
      state: 'frozen',
      remaining: 5 * DAY_MS,
      head_since: nowMs,
    });
    expect(mustGet(bHighway().connect_finish, 'connect_finish')).toBeGreaterThan(nowMs);

    // 推进超过 connect_finish 同时取消工程 2310 -> 必须立即解冻恢复 nowMs + 5d，绝不可白嫖 connected！
    nowMs += 200_000;
    await callSyncOk(
      server,
      b,
      { batchId: 'f2-b-cancel', syncSeq: 1, clientSentAt: nowMs },
      { changes: cancelWorks([2310]) },
    );
    expect(bHighway()).toMatchObject({
      state: 'running',
      deadline: nowMs + 5 * DAY_MS,
      connect_construction: null,
      head: 'none',
    });

    // 再过 1 天（剩 4 天），重新 connect_border 冻结后，用 cancel_stub 取消 -> 恢复 nowMs + 4d，不重置为 7 天，也不发 neighbor_removed
    nowMs += DAY_MS;
    await startRamp('f2-b-conn2', 2, 2320, 2330);
    const removedMailsBefore = countRemovedMails();
    nowMs += 5_000;
    await callSyncOk(
      server,
      b,
      { batchId: 'f2-b-cancel-stub', syncSeq: 3, clientSentAt: nowMs },
      {
        changes: cancelWorks([2330]),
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
    );
    expect(bHighway()).toMatchObject({ state: 'running', deadline: nowMs + 4 * DAY_MS });
    expect(countRemovedMails()).toBe(removedMailsBefore);

    // 保护期提前接冻结（remaining === null）取消 -> 回到 waiting（不破坏保护期、不写 running+7d）
    const bCityDoc = mustGet(server.database.cities.get(b.cityId), 'bCityDoc');
    bCityDoc.protected_until = nowMs + 2 * DAY_MS;
    bCityDoc.running_port = null;
    const hwSideForProt = bHighway();
    hwSideForProt.state = 'waiting';
    hwSideForProt.deadline = null;
    await startRamp('f2-b-prot-conn', 4, 2340, 2350);
    expect(bHighway().remaining).toBeNull();
    nowMs += 5_000;
    await callSyncOk(
      server,
      b,
      { batchId: 'f2-b-prot-cancel', syncSeq: 5, clientSentAt: nowMs },
      { changes: cancelWorks([2350]) },
    );
    expect(bHighway()).toMatchObject({ state: 'waiting', deadline: null });
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
  });

  it('缺陷 #3：demolish_border 清对侧 G2d 匝道期限并推进排队、拆无人接线头记 3 天冷却、对方在建匝道时保留端口完工后我方进入 7 天期限', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createTestCity(server, 'openid-fix3-a', '拆甲');
    const b = await createTestCity(server, 'openid-fix3-b', '拆乙');
    const borders = findHighwayAndRailBorders(server, a.slotId, b.slotId);
    const { hwBorder, railBorder } = borders;
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 1. A 修高速 + 铁路线头 -> B 高速 running，铁路 queued
    await callSyncOk(
      server,
      a,
      { batchId: 'f3-a-build', syncSeq: 0, clientSentAt: nowMs },
      buildBothStubs({ borders, pairId, nowMs, highwayIdBase: 2400, railIdBase: 2450 }),
    );

    // B 走 G2d 放未连主路网匝道（otherDoc.head = 'ramp', state 仍为 'running'）
    await callSyncOk(
      server,
      b,
      { batchId: 'f3-b-g2d', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges(
          buildConnectBorderChanges({
            edge: hwBorder.neighborEdge,
            cell: hwBorder.cell,
            kind: 'highway',
            nowMs,
            idBase: 2500,
            connectedToMain: false,
            status: 'active',
          }),
        ),
        immediateOps: [
          { opId: 'op-f3-g2d', type: 'connect_border', pairId, kind: 'highway', head: 'ramp' },
        ],
      },
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      head: 'ramp',
      state: 'running',
    });

    // A 对高速执行 demolish_border -> 即使 B.head === 'ramp' 也必须清 B 期限、解线头信、推进 B 的排队铁路为 running，并保留 B.head='ramp'
    nowMs += 5_000;
    await callSyncOk(
      server,
      a,
      { batchId: 'f3-a-demo-hw', syncSeq: 1, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({ roadsRemove: [2402] }),
        immediateOps: [{ opId: 'op-f3-demo-hw', type: 'demolish_border', pairId, kind: 'highway' }],
      },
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
    await callSyncOk(
      server,
      a,
      { batchId: 'f3-a-demo-rail', syncSeq: 2, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({ railsRemove: [2452] }),
        immediateOps: [{ opId: 'op-f3-demo-rail', type: 'demolish_border', pairId, kind: 'rail' }],
      },
    );
    expect(getPortSideDoc(server, pairId, 'rail', sides.ours).cooldown_until).toBe(
      nowMs + 3 * DAY_MS,
    );
    const checkCooldown = await callOk(
      server,
      a.openid,
      {
        action: 'border.checkEdge',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        edge: railBorder.ourEdge,
        kind: 'rail',
      },
      borderCheckEdgeResultSchema,
    );
    expect(checkCooldown).toMatchObject({
      allowed: false,
      blockReason: 'COOLDOWN',
      cooldownDaysLeft: 3,
    });

    // 3. 另一对城市：D 正在开工接匝道（connect_construction != null, head = 'ramp'），C 拆掉高速线头 -> 保留端口且完工后 C 进入 7 天接回期限
    const c = await createTestCity(server, 'openid-fix3-c', '拆丙');
    const d = await createTestCity(server, 'openid-fix3-d', '拆丁');
    const cdBorder = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'highway');
    const cdPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdSides = sideOfSlot(c.slotId, d.slotId);
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);

    await callSyncOk(
      server,
      c,
      { batchId: 'f3-c-build', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges(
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
    );
    await callSyncOk(
      server,
      d,
      { batchId: 'f3-d-conn', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({
          ...buildConnectBorderChanges({
            edge: cdBorder.neighborEdge,
            cell: cdBorder.cell,
            kind: 'highway',
            nowMs,
            idBase: 2650,
            status: 'constructing',
          }),
          constructionsUpsert: [makeBuildWork(2660, 2651, 15_000, nowMs)],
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
    );
    const dFinish = mustGet(
      getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs).connect_finish,
      'dFinish',
    );
    nowMs += 5_000;
    await callSyncOk(
      server,
      c,
      { batchId: 'f3-c-demo', syncSeq: 1, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({ roadsRemove: [2602] }),
        immediateOps: [
          { opId: 'op-f3-c-demo', type: 'demolish_border', pairId: cdPairId, kind: 'highway' },
        ],
      },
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
    const a = await createTestCity(server, 'openid-cor-a', '廊甲');
    const b = await createTestCity(server, 'openid-cor-b', '廊乙');
    const c = await createTestCity(server, 'openid-cor-c', '廊丙');
    // 三城在同一行相邻 (0,0)-(1,0)-(2,0) 且全边可建、无地形阻碍
    const wholeEdge = [{ start: 4, end: 251 }];
    for (const [gx, city] of [a, b, c].entries()) {
      Object.assign(mustGet(server.database.slots.get(city.slotId), 'slot'), {
        gx,
        gy: 0,
        terrain_file_id: null,
        edge_buildable: { N: wholeEdge, E: wholeEdge, S: wholeEdge, W: wholeEdge },
      });
    }
    nowMs = advancePastProtection(server, [a.cityId, b.cityId, c.cityId], nowMs, 7);

    const cell = 100;
    const pairAB = makeOrderedPairId(a.slotId, b.slotId);
    const pairBC = makeOrderedPairId(b.slotId, c.slotId);

    // 1. A 修东边高速线头到 B（A 城内连主路网 -> A.matched = true）
    await callSyncOk(
      server,
      a,
      { batchId: 'cor-a-build', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges(
          buildConnectedBorderChanges({ edge: 'E', cell, kind: 'highway', nowMs, idBase: 2700 }),
        ),
        immediateOps: [
          { opId: 'op-cor-a', type: 'build_border', pairId: pairAB, kind: 'highway', cell },
        ],
      },
    );

    // 2. B 全城无任何普通路和匝道，只修一条从西边 (0,100) 贯通到东边 (255,100) 的高速干线：
    // 先向 C 发起 build_border（穿城走廊直连西边 A 已接通接口）-> 必须 accepted！
    const corridorHighway: SyncRoadSegment = {
      id: 2750,
      grade: 'highway',
      elevated: false,
      tiles: Array.from({ length: 256 }, (_, x) => cell * 256 + x),
      length: 256,
    };
    const buildBC = await callSyncOk(
      server,
      b,
      { batchId: 'cor-b-build-bc', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({ roadsUpsert: [corridorHighway] }),
        immediateOps: [
          { opId: 'op-cor-bc', type: 'build_border', pairId: pairBC, kind: 'highway', cell },
        ],
      },
    );
    expect(buildBC.immediateOpResults[0]).toMatchObject({ opId: 'op-cor-bc', status: 'accepted' });

    // 3. C 接上 BC 线头 -> C.matched = true；然后 B 用纯穿城走廊接上 AB 线头 -> freezesDeadline 必须为 true！
    await callSyncOk(
      server,
      c,
      { batchId: 'cor-c-conn', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges(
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
    );
    nowMs += 200_000;
    await server.runTick();

    const connectAB = await callSyncOk(
      server,
      b,
      { batchId: 'cor-b-conn-ab', syncSeq: 1, clientSentAt: nowMs },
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
    );
    expect(connectAB.immediateOpResults[0]).toMatchObject({
      opId: 'op-cor-b-ab',
      status: 'accepted',
      freezesDeadline: true,
    });
  });

  it('缺陷 #5：重判前置态守卫防并发重复写入；补做已取消工程返回真实 cancelled 与退款额而非 accepted', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await createTestCity(server, 'openid-fix5-a', '守甲');
    const b = await createTestCity(server, 'openid-fix5-b', '守乙');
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
    const pairAlreadyRunning: BorderPairDoc = {
      ...pairConnected,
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
    const target = { pairId, kind: 'highway', side: 'b' } as const;
    const guard = { city: cityB, neighborCity: cityA, expectedSyncSeq: 1, nowMs };
    expect(
      buildPlannedRecheckMutationTx({
        existingPair: pairConnected,
        mutation: { ...target, action: 'complete_frozen' },
        ...guard,
      }),
    ).toBeNull();
    expect(
      buildPlannedRecheckMutationTx({
        existingPair: pairConnected,
        mutation: { ...target, action: 'connect_from_net', detectedHead: 'ramp' },
        ...guard,
      }),
    ).toBeNull();
    expect(
      buildPlannedRecheckMutationTx({
        existingPair: pairAlreadyRunning,
        mutation: { ...target, action: 'start_waiting' },
        ...guard,
      }),
    ).toBeNull();

    // 2. 并发补做已将工程标为 cancelled_construction + last_batch_result.status='cancelled' 时，原同步调用方收到真实 cancelled
    const ourSide = sideOfSlot(a.slotId, b.slotId).ours;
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
    const [first, second] = ourSide === 'a' ? [a, b] : [b, a];
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: first.slotId,
      slot_b: second.slotId,
      city_a: first.cityId,
      city_b: second.cityId,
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
    const verifiedState = createEmptyVerifiedState(CONFIG_VERSION);
    verifiedState.syncSeq = 5;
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
        verifiedState,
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
    const a = await createTestCity(server, 'openid-fix6-a', '配甲');
    const b = await createTestCity(server, 'openid-fix6-b', '配乙');
    const { hwBorder, railBorder } = findHighwayAndRailBorders(server, a.slotId, b.slotId);
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 构造对侧已留有 ramp 与 freight_station（ever_connected = true）的端口
    const [first, second] = sides.ours === 'a' ? [a, b] : [b, a];
    const placeSides = (ourSide: BorderPortSideDoc, theirSide: BorderPortSideDoc) =>
      sides.ours === 'a'
        ? { side_a: ourSide, side_b: theirSide }
        : { side_a: theirSide, side_b: ourSide };
    server.database.borderPairs.set(pairId, {
      id: pairId,
      slot_a: first.slotId,
      slot_b: second.slotId,
      city_a: first.cityId,
      city_b: second.cityId,
      version: 1,
      ports: {
        highway: {
          cell: hwBorder.cell,
          ever_connected: true,
          ...placeSides(
            { head: 'none', state: 'running', matched: false, deadline: nowMs + 7 * DAY_MS },
            { head: 'ramp', state: 'connected', matched: true },
          ),
        },
        rail: {
          cell: railBorder.cell,
          ever_connected: true,
          ...placeSides(
            { head: 'none', state: 'waiting', matched: false },
            { head: 'freight_station', state: 'connected', matched: true },
          ),
        },
      },
    });

    // 1. 尝试 ramp 接 ramp -> 拒绝 CELL_UNBUILDABLE，且路网重判也不会把 ramp 接通为 connected
    const rampOnRamp = await callSyncOk(
      server,
      a,
      { batchId: 'f6-ramp-on-ramp', syncSeq: 0, clientSentAt: nowMs },
      {
        changes: makeSyncChanges(
          buildConnectBorderChanges({
            edge: hwBorder.ourEdge,
            cell: hwBorder.cell,
            kind: 'highway',
            nowMs,
            idBase: 2900,
            status: 'active',
          }),
        ),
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
    );
    expect(rampOnRamp.immediateOpResults).toMatchObject([
      { opId: 'op-f6-rr', status: 'rejected', reasonCode: 'CELL_UNBUILDABLE' },
      { opId: 'op-f6-ff', status: 'rejected', reasonCode: 'CELL_UNBUILDABLE' },
    ]);
    // 重判也不应把 ramp-on-ramp 误转成 connected
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).state).toBe('running');

    // 2. 用 highway 正交接对侧 ramp -> 合法，frozen 时 border.list 返回 headSince === nowMs < connectFinish
    const hwOnRamp = await callSyncOk(
      server,
      a,
      { batchId: 'f6-hw-on-ramp', syncSeq: 1, clientSentAt: nowMs },
      {
        changes: makeSyncChanges({
          ...buildConnectedBorderChanges({
            edge: hwBorder.ourEdge,
            cell: hwBorder.cell,
            kind: 'highway',
            nowMs,
            idBase: 2950,
          }),
          objectsRemove: [2901],
          constructionsUpsert: [makeBuildWork(2952, 2952, 105_000, nowMs)],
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
    );
    expect(hwOnRamp.immediateOpResults[0]).toMatchObject({
      opId: 'op-f6-hr',
      status: 'accepted',
      freezesDeadline: true,
    });
    const listView = await callOk(
      server,
      a.openid,
      { action: 'border.list', protocolVersion: PROTOCOL_VERSION, cityId: a.cityId },
      borderListResultSchema,
    );
    const hwView = mustGet(listView.pairs[0]?.ports.highway, 'hwView');
    expect(hwView.ourSide.state).toBe('frozen');
    expect(hwView.ourSide.headSince).toBe(nowMs);
    expect(mustGet(hwView.ourSide.connectFinish, 'connectFinish')).toBeGreaterThan(nowMs);

    // 3. 缺陷 #7：applyPortSideConnected 未走期限（state='waiting'）接通时把旧周期 last_remaining 归零为 null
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
      city: mustGet(server.database.cities.get(a.cityId), 'cityA'),
      neighborCity: mustGet(server.database.cities.get(b.cityId), 'cityB'),
      noticeSuffix: 'reset-test',
      nowMs,
    });
    expect(portForReset.side_a.last_remaining).toBeNull();
  });
});
