/**
 * 客户端本地设置（J2 设置页，存本地 Storage，不随云存档同步）。
 *
 * 键名固定为 `city_link_settings_v1`；震动与按钮音效共用 `sfxEnabled`，
 * 中端机默认画质为 `'smooth'`（流畅档）。
 */

import type { StartFlowStorage } from './start-flow-types';
import { createStore, type Store } from './store';

/** 本地设置持久化键名。 */
export const CLIENT_SETTINGS_STORAGE_KEY = 'city_link_settings_v1';

/** 画质两档：流畅（中端机默认）/ 标准。 */
export type GraphicsQuality = 'smooth' | 'standard';

/** 持久化在本地 Storage 中的设置项。 */
export interface ClientSettings {
  readonly musicEnabled: boolean;
  readonly ambientEnabled: boolean;
  readonly sfxEnabled: boolean;
  readonly graphicsQuality: GraphicsQuality;
}

/** 响应式本地设置存储接口。 */
export interface ClientSettingsStore {
  readonly store: Store<ClientSettings>;
  get(): ClientSettings;
  setMusicEnabled(enabled: boolean): void;
  setAmbientEnabled(enabled: boolean): void;
  setSfxEnabled(enabled: boolean): void;
  setGraphicsQuality(quality: GraphicsQuality): void;
  getVibrationEnabled(): boolean;
  reset(): void;
}

function buildDefaultSettings(defaultQuality: GraphicsQuality = 'smooth'): ClientSettings {
  return {
    musicEnabled: true,
    ambientEnabled: true,
    sfxEnabled: true,
    graphicsQuality: defaultQuality,
  };
}

function isGraphicsQuality(value: unknown): value is GraphicsQuality {
  return value === 'smooth' || value === 'standard';
}

function readStoredSettings(storage: StartFlowStorage, defaults: ClientSettings): ClientSettings {
  const raw = storage.get(CLIENT_SETTINGS_STORAGE_KEY);
  if (!raw) return defaults;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return defaults;
    const rec = parsed as Record<string, unknown>;
    return {
      musicEnabled:
        typeof rec.musicEnabled === 'boolean' ? rec.musicEnabled : defaults.musicEnabled,
      ambientEnabled:
        typeof rec.ambientEnabled === 'boolean' ? rec.ambientEnabled : defaults.ambientEnabled,
      sfxEnabled: typeof rec.sfxEnabled === 'boolean' ? rec.sfxEnabled : defaults.sfxEnabled,
      graphicsQuality: isGraphicsQuality(rec.graphicsQuality)
        ? rec.graphicsQuality
        : defaults.graphicsQuality,
    };
  } catch {
    return defaults;
  }
}

function persistSettings(storage: StartFlowStorage, settings: ClientSettings): void {
  try {
    storage.set(CLIENT_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 忽略受限环境下的本地存储写入异常，内存状态仍即时生效。
  }
}

/** 创建响应式客户端本地设置存储，每次改动立即落本地 Storage 并安全容忍损坏 JSON。 */
export function createClientSettingsStore(
  storage: StartFlowStorage,
  defaultQuality: GraphicsQuality = 'smooth',
): ClientSettingsStore {
  const defaults = buildDefaultSettings(defaultQuality);
  const store = createStore<ClientSettings>(readStoredSettings(storage, defaults));

  const update = (patch: Partial<ClientSettings>): void => {
    const cur = store.get();
    const next: ClientSettings = { ...cur, ...patch };
    if (
      next.musicEnabled === cur.musicEnabled &&
      next.ambientEnabled === cur.ambientEnabled &&
      next.sfxEnabled === cur.sfxEnabled &&
      next.graphicsQuality === cur.graphicsQuality
    ) {
      return;
    }
    store.set(next);
    persistSettings(storage, next);
  };

  return {
    store,
    get: () => store.get(),
    setMusicEnabled: (enabled) => {
      update({ musicEnabled: enabled });
    },
    setAmbientEnabled: (enabled) => {
      update({ ambientEnabled: enabled });
    },
    setSfxEnabled: (enabled) => {
      update({ sfxEnabled: enabled });
    },
    setGraphicsQuality: (quality) => {
      update({ graphicsQuality: quality });
    },
    getVibrationEnabled: () => store.get().sfxEnabled,
    reset() {
      store.set(defaults);
      persistSettings(storage, defaults);
    },
  };
}
