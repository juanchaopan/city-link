import {
  accountCompleteConnectGuideResultSchema,
  cityCreateResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  sessionResumeResultSchema,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import { decodeTerrain, MAP_SIZE } from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { createMemoryServer } from './memory';

describe('内存后端', () => {
  it('每个请求有不同的编号，连续两次 enter 返回同一玩家编号', async () => {
    const server = createMemoryServer();
    const ping1 = await server.call({ action: 'ping', protocolVersion: PROTOCOL_VERSION });
    const ping2 = await server.call({ action: 'ping', protocolVersion: PROTOCOL_VERSION });
    expect(ping1.ok).toBe(true);
    expect(ping1.requestId).not.toBe(ping2.requestId);

    const first = await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION });
    const second = await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const firstData = enterResultSchema.parse(first.data);
    const secondData = enterResultSchema.parse(second.data);
    expect(secondData.playerId).toBe(firstData.playerId);
    expect(firstData.state).toBe('new');
  });

  it('初始化即就绪第 1 地区 16 个 256×256 地形，可零等待完成同意隐私 → 预览 → 建城闭环', async () => {
    const server = createMemoryServer();

    const agree = await server.call({
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    });
    expect(agree.ok).toBe(true);

    const previewRes = await server.call({
      action: 'slot.preview',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;
    const preview = slotPreviewResultSchema.parse(previewRes.data);
    expect(preview.regionMini.cells).toHaveLength(16);
    expect(preview.current.hasNavigableRiver).toBe(true);
    expect(preview.current.terrainScore).toBeGreaterThan(0);

    const gzBytes = await server.readTerrainFile(preview.current.terrainFileId);
    expect(gzBytes).not.toBeNull();
    if (!gzBytes) return;
    const decoded = decodeTerrain(gzBytes);
    expect(decoded.header.mapSize).toBe(MAP_SIZE);

    const createRes = await server.call({
      action: 'city.create',
      protocolVersion: PROTOCOL_VERSION,
      slotId: preview.current.slotId,
      name: '青川市',
    });
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) return;
    const created = cityCreateResultSchema.parse(createRes.data);
    expect(created.city.name).toBe('青川市');
    expect(created.city.money).toBe(0);
    expect(created.city.pendingCredits).toHaveLength(1);
  });

  it('全链路验证 account.completeConnectGuide 与 tutorial_enabled 在 enter / session.resume 中的变化', async () => {
    const server = createMemoryServer();

    const initialEnter = await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION });
    expect(initialEnter.ok).toBe(true);
    if (!initialEnter.ok) return;
    const enter0 = enterResultSchema.parse(initialEnter.data);
    expect(enter0.guideConnectDone).toBe(false);
    expect(enter0.tutorialEnabled).toBe(true);

    await server.call({
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    });
    const previewRes = await server.call({
      action: 'slot.preview',
      protocolVersion: PROTOCOL_VERSION,
    });
    if (!previewRes.ok) throw new Error('preview failed');
    const preview = slotPreviewResultSchema.parse(previewRes.data);
    const createRes = await server.call({
      action: 'city.create',
      protocolVersion: PROTOCOL_VERSION,
      slotId: preview.current.slotId,
      name: '启明市',
    });
    if (!createRes.ok) throw new Error('create failed');
    const created = cityCreateResultSchema.parse(createRes.data);

    const resumeBefore = await server.call({
      action: 'session.resume',
      protocolVersion: PROTOCOL_VERSION,
      cityId: created.city.cityId,
      sessionId: created.sessionId,
      forceTakeover: false,
    });
    expect(resumeBefore.ok).toBe(true);
    if (!resumeBefore.ok) return;
    expect(sessionResumeResultSchema.parse(resumeBefore.data)).toMatchObject({
      guideConnectDone: false,
      tutorialEnabled: true,
    });

    const complete1 = await server.call({
      action: 'account.completeConnectGuide',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(complete1.ok).toBe(true);
    if (!complete1.ok) return;
    expect(accountCompleteConnectGuideResultSchema.parse(complete1.data).guideConnectDone).toBe(
      true,
    );

    const complete2 = await server.call({
      action: 'account.completeConnectGuide',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(complete2.ok).toBe(true);

    server.setOpsSwitch('tutorial_enabled', false);

    const enterAfter = await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION });
    expect(enterAfter.ok).toBe(true);
    if (!enterAfter.ok) return;
    const parsedEnterAfter = enterResultSchema.parse(enterAfter.data);
    expect(parsedEnterAfter.state).toBe('active_city');
    expect(parsedEnterAfter.guideConnectDone).toBe(true);
    expect(parsedEnterAfter.tutorialEnabled).toBe(false);

    const resumeAfter = await server.call({
      action: 'session.resume',
      protocolVersion: PROTOCOL_VERSION,
      cityId: created.city.cityId,
      sessionId: parsedEnterAfter.sessionId,
      forceTakeover: false,
    });
    expect(resumeAfter.ok).toBe(true);
    if (!resumeAfter.ok) return;
    expect(sessionResumeResultSchema.parse(resumeAfter.data)).toMatchObject({
      guideConnectDone: true,
      tutorialEnabled: false,
    });
  });
});
