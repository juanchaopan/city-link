import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_SETTINGS_STORAGE_KEY,
  createClientSettingsStore,
  type ClientSettings,
} from './client-settings';
import type { StartFlowStorage } from './start-flow-types';

function createMemoryStorage(initial: Record<string, string> = {}): StartFlowStorage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
    remove: (key) => {
      map.delete(key);
    },
  };
}

describe('客户端本地设置存储', () => {
  it('默认全部音效开启、画质默认流畅，且震动与按钮音效共用开关', () => {
    const storage = createMemoryStorage();
    const settings = createClientSettingsStore(storage);

    expect(settings.get()).toEqual({
      musicEnabled: true,
      ambientEnabled: true,
      sfxEnabled: true,
      graphicsQuality: 'smooth',
    });
    expect(settings.getVibrationEnabled()).toBe(true);

    const standardDefault = createClientSettingsStore(storage, 'standard');
    expect(standardDefault.get().graphicsQuality).toBe('standard');
  });

  it('每次改动即时持久化到 city_link_settings_v1 并通知订阅者，相同值不重复通知', () => {
    const storage = createMemoryStorage();
    const settings = createClientSettingsStore(storage);
    const changes: ClientSettings[] = [];
    const unsub = settings.store.subscribe((next) => {
      changes.push(next);
    });

    settings.setMusicEnabled(false);
    settings.setAmbientEnabled(false);
    settings.setSfxEnabled(false);
    settings.setGraphicsQuality('standard');
    // 相同值不应重复触发通知
    settings.setGraphicsQuality('standard');

    expect(changes).toHaveLength(4);
    expect(settings.getVibrationEnabled()).toBe(false);

    const persisted = storage.get(CLIENT_SETTINGS_STORAGE_KEY);
    expect(persisted).not.toBeNull();
    expect(JSON.parse(persisted ?? '{}')).toEqual({
      musicEnabled: false,
      ambientEnabled: false,
      sfxEnabled: false,
      graphicsQuality: 'standard',
    });

    // 重新创建 store 能完整读回
    const reloaded = createClientSettingsStore(storage);
    expect(reloaded.get()).toEqual(settings.get());
    expect(reloaded.getVibrationEnabled()).toBe(false);

    unsub();
  });

  it('损坏或部分非法的 JSON 安全回退到默认值且 reset 恢复默认并落盘', () => {
    const corruptStorage = createMemoryStorage({
      [CLIENT_SETTINGS_STORAGE_KEY]: '{broken json',
    });
    const fromCorrupt = createClientSettingsStore(corruptStorage);
    expect(fromCorrupt.get()).toEqual({
      musicEnabled: true,
      ambientEnabled: true,
      sfxEnabled: true,
      graphicsQuality: 'smooth',
    });

    const partialStorage = createMemoryStorage({
      [CLIENT_SETTINGS_STORAGE_KEY]: JSON.stringify({
        musicEnabled: false,
        ambientEnabled: 'yes',
        sfxEnabled: 123,
        graphicsQuality: 'ultra',
      }),
    });
    const fromPartial = createClientSettingsStore(partialStorage);
    expect(fromPartial.get()).toEqual({
      musicEnabled: false,
      ambientEnabled: true,
      sfxEnabled: true,
      graphicsQuality: 'smooth',
    });

    fromPartial.setGraphicsQuality('standard');
    fromPartial.reset();
    expect(fromPartial.get()).toEqual({
      musicEnabled: true,
      ambientEnabled: true,
      sfxEnabled: true,
      graphicsQuality: 'smooth',
    });
    expect(JSON.parse(partialStorage.get(CLIENT_SETTINGS_STORAGE_KEY) ?? '{}')).toEqual(
      fromPartial.get(),
    );
  });

  it('本地存储写入抛错时不影响内存状态更新', () => {
    const storage: StartFlowStorage = {
      get: () => null,
      set: vi.fn(() => {
        throw new Error('quota exceeded');
      }),
      remove: vi.fn(),
    };
    const settings = createClientSettingsStore(storage);
    expect(() => {
      settings.setSfxEnabled(false);
    }).not.toThrow();
    expect(settings.get().sfxEnabled).toBe(false);
    expect(settings.getVibrationEnabled()).toBe(false);
  });
});
