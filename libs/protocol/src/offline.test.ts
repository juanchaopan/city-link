import { describe, expect, it } from 'vitest';
import {
  citySyncRequestSchema,
  enterResultSchema,
  gameRequestSchema,
  MIN_PROTOCOL_VERSION,
  offlineCollectRequestSchema,
  offlineCollectResultSchema,
  PROTOCOL_VERSION,
  sessionResumeResultSchema,
  type CitySyncRequest,
  type OfflineClaimSummary,
} from './index';

const CLAIM: OfflineClaimSummary = {
  id: 'p_1_1_1700000000000',
  fromTime: 1_700_000_000_000,
  toTime: 1_700_034_200_000,
  capHours: 480,
  extraHours: 90,
  taxByClass: { residential: 100, commercial: 200, industrial: 300, agricultural: 400 },
  maintenance: 250,
  tollsShown: 30,
  doubled: false,
  extended: true,
};

function buildSyncRequest(overrides: Partial<CitySyncRequest> = {}): CitySyncRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    action: 'city.sync',
    cityId: 'p_1_1',
    batchId: 'batch_1',
    partIndex: 1,
    partCount: 1,
    sessionId: 'sess_1',
    syncSeq: 0,
    configVersion: 1,
    clientSentAt: 1_700_000_000_000,
    moneyDelta: -500,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 500,
    xpDelta: 0,
    creditsApplied: 0,
    changes: {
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
    },
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

describe('离线回来协议 v13', () => {
  it('维护费单列上报，不能大于总支出、不能是负数或小数', () => {
    for (const maintenanceReported of [0, 499, 500]) {
      const request = buildSyncRequest({ maintenanceReported });
      expect(citySyncRequestSchema.parse(request)).toEqual(request);
      expect(gameRequestSchema.parse(request)).toEqual(request);
    }
    for (const maintenanceReported of [501, -1, 0.5]) {
      const request = buildSyncRequest({ maintenanceReported });
      expect(citySyncRequestSchema.safeParse(request).success).toBe(false);
      expect(gameRequestSchema.safeParse(request).success).toBe(false);
    }
  });

  it('v12 客户端不带维护费和离线记录也能通过', () => {
    const request = buildSyncRequest({ protocolVersion: MIN_PROTOCOL_VERSION });
    const parsed = citySyncRequestSchema.parse(request);
    expect(parsed).toEqual(request);
    expect(parsed.maintenanceReported).toBeUndefined();
    expect(
      sessionResumeResultSchema.parse({ serverTime: 1, sessionId: 'sess_1' }).offlineClaim,
    ).toBeUndefined();
  });

  it('进入城市的两种响应都能带回还没收下的离线记录，记录不完整时拒绝', () => {
    const enter = {
      playerId: 'p_1',
      serverTime: 1_700_034_200_000,
      configVersion: 1,
      requiredPrivacyVersion: 1,
      privacyVersion: 1,
      avatarId: 5,
      nickname: null,
      newPlayerPaused: false,
      state: 'active_city',
      offlineClaim: CLAIM,
    };
    const resume = { serverTime: 1_700_034_200_000, sessionId: 'sess_1', offlineClaim: CLAIM };
    expect(enterResultSchema.parse(enter)).toEqual(enter);
    expect(sessionResumeResultSchema.parse(resume)).toEqual(resume);

    const broken = { ...CLAIM, maintenance: -1 };
    expect(enterResultSchema.safeParse({ ...enter, offlineClaim: broken }).success).toBe(false);
    expect(sessionResumeResultSchema.safeParse({ ...resume, offlineClaim: broken }).success).toBe(
      false,
    );
  });

  it('offline.collect 要写明城市和离线记录，成功时返回 collected: true', () => {
    const request = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'offline.collect',
      cityId: 'p_1_1',
      offlineClaimId: CLAIM.id,
    };
    expect(offlineCollectRequestSchema.parse(request)).toEqual(request);
    expect(gameRequestSchema.parse(request)).toEqual(request);
    for (const broken of [
      { ...request, cityId: '' },
      { ...request, offlineClaimId: '' },
      { ...request, offlineClaimId: 'x'.repeat(129) },
      { ...request, offlineClaimId: undefined },
    ]) {
      expect(gameRequestSchema.safeParse(broken).success).toBe(false);
    }

    const result = { serverTime: 1_700_034_200_000, collected: true };
    expect(offlineCollectResultSchema.parse(result)).toEqual(result);
    expect(offlineCollectResultSchema.safeParse({ ...result, collected: false }).success).toBe(
      false,
    );
    expect(offlineCollectResultSchema.safeParse({ ...result, serverTime: -1 }).success).toBe(false);
  });
});
