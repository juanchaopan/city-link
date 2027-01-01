import {
  buildViolatedCityDisplayName,
  buildViolatedNicknameDisplayName,
  cityCreateResultSchema,
  cityNeighborsResultSchema,
  cityVisitResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  type GameResponse,
} from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import { DAY_MS } from '../../shared';

const BASE_TIME = 1_700_000_000_000;

function unwrapOk(res: GameResponse): unknown {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`expected ok, got ${res.code}`);
  return res.data;
}

function openRegionInMemory(server: MemoryServer, regionId: string, nowMs: number) {
  const region = server.database.regions.get(regionId);
  if (!region) throw new Error(`missing region ${regionId}`);
  region.state = 'open';
  region.opened_at = nowMs;
  for (const slot of server.database.slots.values()) {
    if (slot.region_id === regionId) {
      slot.terrain_ready = true;
      slot.terrain_file_id = `terrain/c1/v1/${slot.id}.bin.gz`;
      slot.free = slot.city_id === null;
    }
  }
}

async function createCityAtSlot(
  server: MemoryServer,
  openid: string,
  slotId: string,
  cityName: string,
) {
  const enterData = enterResultSchema.parse(
    unwrapOk(await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid)),
  );
  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const slot = server.database.slots.get(slotId);
  if (!slot) throw new Error(`missing slot ${slotId}`);
  slot.free = true;
  slot.held_by = enterData.playerId;
  slot.held_until = BASE_TIME + 1_800_000;
  slot.held_for = 'start';
  server.database.slotOffers.set(`offer_${enterData.playerId}_${slotId}`, {
    id: `offer_${enterData.playerId}_${slotId}`,
    player_id: enterData.playerId,
    slot_id: slotId,
    offered_at: BASE_TIME,
    expires_at: BASE_TIME + 1_800_000,
    via_ad_grant_id: null,
    chosen: false,
    invalidated: false,
    replaced_taken: false,
  });
  const created = cityCreateResultSchema.parse(
    unwrapOk(
      await server.call(
        { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: cityName },
        openid,
      ),
    ),
  );
  return { openid, playerId: enterData.playerId, cityId: created.city.cityId, slotId };
}

function findRegionSlot(server: MemoryServer, regionId: string, x: number, y: number) {
  for (const slot of server.database.slots.values()) {
    if (slot.region_id === regionId && slot.x === x && slot.y === y) return slot;
  }
  throw new Error(`missing slot (${String(x)},${String(y)}) in ${regionId}`);
}

function findRegionOneGatewayPair(server: MemoryServer) {
  for (const gw of server.database.gateways.values()) {
    const sa = server.database.slots.get(gw.slot_a);
    const sb = server.database.slots.get(gw.slot_b);
    if (!sa || !sb || sa.region_id === sb.region_id) continue;
    if (sa.region_id === 'c_1_1') return { mySlot: sa, crossNeighborSlot: sb };
    if (sb.region_id === 'c_1_1') return { mySlot: sb, crossNeighborSlot: sa };
  }
  throw new Error('missing gateway from c_1_1');
}

async function makeFriends(
  server: MemoryServer,
  a: { openid: string; playerId: string },
  b: { openid: string; playerId: string },
) {
  unwrapOk(
    await server.call(
      { action: 'friend.request', protocolVersion: PROTOCOL_VERSION, targetPlayerId: b.playerId },
      a.openid,
    ),
  );
  unwrapOk(
    await server.call(
      {
        action: 'friend.respond',
        protocolVersion: PROTOCOL_VERSION,
        requesterPlayerId: a.playerId,
        accept: true,
      },
      b.openid,
    ),
  );
}

async function setupVisitScenario(server: MemoryServer, nowMs: number) {
  for (const rId of ['c_1_2', 'c_1_3', 'c_1_4']) openRegionInMemory(server, rId, nowMs);
  const { mySlot, crossNeighborSlot } = findRegionOneGatewayPair(server);
  const sameRegionOtherSlot = Array.from(server.database.slots.values()).find(
    (s) => s.region_id === 'c_1_1' && s.id !== mySlot.id,
  );
  const farRegionSlot = Array.from(server.database.slots.values()).find(
    (s) => s.region_id === crossNeighborSlot.region_id && s.id !== crossNeighborSlot.id,
  );
  if (!sameRegionOtherSlot || !farRegionSlot) throw new Error('missing slots');

  const self = await createCityAtSlot(server, 'wx-v-self', mySlot.id, '本城');
  const sameRegCity = await createCityAtSlot(server, 'wx-v-same', sameRegionOtherSlot.id, '同区城');
  const crossGwCity = await createCityAtSlot(server, 'wx-v-gw', crossNeighborSlot.id, '口岸邻城');
  const farCity = await createCityAtSlot(server, 'wx-v-far', farRegionSlot.id, '远区城');

  const visitFilePath = `visit/${sameRegCity.cityId}/1.bin.gz`;
  await server.uploadCloudFile(visitFilePath, new Uint8Array([1, 2, 3, 4]));
  const sameCityDoc = server.database.cities.get(sameRegCity.cityId);
  if (!sameCityDoc) throw new Error('missing sameCityDoc');
  sameCityDoc.visit_file = visitFilePath;
  sameCityDoc.money = 9_999_999;
  const snap = server.database.citySnapshots.get(sameRegCity.cityId);
  if (snap) {
    snap.trunk_lines = [
      {
        kind: 'highway',
        points: [
          { x: 10, y: 10 },
          { x: 20, y: 10 },
        ],
      },
    ];
  }
  return { self, sameRegCity, crossGwCity, farCity, visitFilePath, sameCityDoc };
}

describe('city.visit 鉴权与 city.neighbors 好友状态（#40）', () => {
  it('grey 放行同区与跨区口岸四邻、拒绝跨区非邻居且绝不返回快照链接；full 严格核验好友关系且绝不含资金', async () => {
    const nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });
    const { self, sameRegCity, crossGwCity, farCity, visitFilePath } = await setupVisitScenario(
      server,
      nowMs,
    );

    const greySame = cityVisitResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'city.visit',
            protocolVersion: PROTOCOL_VERSION,
            cityId: sameRegCity.cityId,
            mode: 'grey',
          },
          self.openid,
        ),
      ),
    );
    expect(greySame.trunkLines).toHaveLength(1);
    expect(greySame.visitSnapshotUrl).toBeUndefined();
    expect(JSON.stringify(greySame)).not.toContain('9999999');

    unwrapOk(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: crossGwCity.cityId,
          mode: 'grey',
        },
        self.openid,
      ),
    );
    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: farCity.cityId,
          mode: 'grey',
        },
        self.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 非好友 full 拒绝，加好友后 full 放行并签发临时链接
    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: sameRegCity.cityId,
          mode: 'full',
        },
        self.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    await makeFriends(server, self, sameRegCity);
    const fullOk = cityVisitResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'city.visit',
            protocolVersion: PROTOCOL_VERSION,
            cityId: sameRegCity.cityId,
            mode: 'full',
          },
          self.openid,
        ),
      ),
    );
    expect(fullOk.visitSnapshotUrl).toBe(visitFilePath);
    expect(fullOk.friendStatus).toBe('accepted');
    expect(fullOk.trunkLines).toBeUndefined();
    expect(JSON.stringify(fullOk)).not.toContain('9999999');

    // 在用城不能走 history 模式 -> FORBIDDEN
    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: sameRegCity.cityId,
          mode: 'history',
        },
        self.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('history 仅好友与本人可看、拒绝非好友与 grey/full 模式、违规名降级、删城报 NOT_FOUND', async () => {
    const nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });
    const { self, sameRegCity, farCity, visitFilePath, sameCityDoc } = await setupVisitScenario(
      server,
      nowMs,
    );
    await makeFriends(server, self, sameRegCity);

    sameCityDoc.status = 'history';
    sameCityDoc.ended_at = nowMs + 1_000;
    sameCityDoc.end_reason = 'bankrupt';
    sameCityDoc.name_status = 'violated';
    const ownerDoc = server.database.players.get(sameRegCity.playerId);
    if (!ownerDoc) throw new Error('missing ownerDoc');
    ownerDoc.name_status = 'violated';

    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: sameRegCity.cityId,
          mode: 'grey',
        },
        self.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: sameRegCity.cityId,
          mode: 'full',
        },
        self.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: sameRegCity.cityId,
          mode: 'history',
        },
        farCity.openid,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const histOk = cityVisitResultSchema.parse(
      unwrapOk(
        await server.call(
          {
            action: 'city.visit',
            protocolVersion: PROTOCOL_VERSION,
            cityId: sameRegCity.cityId,
            mode: 'history',
          },
          self.openid,
        ),
      ),
    );
    expect(histOk.endedAt).toBe(nowMs + 1_000);
    expect(histOk.endReason).toBe('bankrupt');
    expect(histOk.visitSnapshotUrl).toBe(visitFilePath);
    expect(histOk.cityName).toBe(buildViolatedCityDisplayName(ownerDoc.avatar_id));
    expect(histOk.ownerNickname).toBe(buildViolatedNicknameDisplayName(ownerDoc.avatar_id));

    server.database.cities.delete(sameRegCity.cityId);
    expect(
      await server.call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: sameRegCity.cityId,
          mode: 'history',
        },
        self.openid,
      ),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('city.neighbors 批量返回四邻的 playerId、friendStatus 与 friendCooldownDaysLeft', async () => {
    let nowMs = BASE_TIME;
    const server = createMemoryServer({ now: () => nowMs });

    const center = await createCityAtSlot(
      server,
      'wx-nb-center',
      findRegionSlot(server, 'c_1_1', 1, 1).id,
      '中心城',
    );
    const north = await createCityAtSlot(
      server,
      'wx-nb-n',
      findRegionSlot(server, 'c_1_1', 1, 0).id,
      '北城',
    );
    const east = await createCityAtSlot(
      server,
      'wx-nb-e',
      findRegionSlot(server, 'c_1_1', 2, 1).id,
      '东城',
    );
    const south = await createCityAtSlot(
      server,
      'wx-nb-s',
      findRegionSlot(server, 'c_1_1', 1, 2).id,
      '南城',
    );

    await makeFriends(server, center, north);
    unwrapOk(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: east.playerId,
        },
        center.openid,
      ),
    );
    unwrapOk(
      await server.call(
        {
          action: 'friend.request',
          protocolVersion: PROTOCOL_VERSION,
          targetPlayerId: south.playerId,
        },
        center.openid,
      ),
    );
    unwrapOk(
      await server.call(
        {
          action: 'friend.respond',
          protocolVersion: PROTOCOL_VERSION,
          requesterPlayerId: center.playerId,
          accept: false,
        },
        south.openid,
      ),
    );
    nowMs += 2 * DAY_MS;

    const parsed = cityNeighborsResultSchema.parse(
      unwrapOk(
        await server.call(
          { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: center.cityId },
          center.openid,
        ),
      ),
    );
    const byEdge = new Map(parsed.neighbors.map((n) => [n.edge, n]));

    expect(byEdge.get('N')?.city).toMatchObject({
      playerId: north.playerId,
      friendStatus: 'accepted',
    });
    expect(byEdge.get('E')?.city).toMatchObject({
      playerId: east.playerId,
      friendStatus: 'pending_sent',
    });
    expect(byEdge.get('S')?.city).toMatchObject({
      playerId: south.playerId,
      friendStatus: 'cooldown',
      friendCooldownDaysLeft: 5,
    });
  });
});
