import {
  cityCreateResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type GameResponse,
} from '@city-link/protocol';
import { expect } from 'vitest';
import type { DailyMaintenanceOrchestratorDeps } from '../app-maintenance';
import type { MemoryServer } from '../memory';

export function mustOk<T>(res: GameResponse, parse: (data: unknown) => T): T {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`unexpected error: ${res.code}`);
  return parse(res.data);
}

export function mustPresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

export function emptySyncChanges() {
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
  };
}

export async function createCityForPlayer(server: MemoryServer, openid: string, name: string) {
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
    city: created.city,
  };
}

export function buildMaintenanceDeps(
  server: MemoryServer,
  now: () => number,
): DailyMaintenanceOrchestratorDeps {
  return {
    identity: server.app.identity,
    city: server.app.city,
    world: server.app.world,
    trade: server.app.trade,
    ops: server.app.ops,
    now,
  };
}
