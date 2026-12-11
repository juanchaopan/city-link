import {
  type BuildController,
  type BuildSyncSink,
  createBuildController,
  type ReadonlyBuildStateSnapshot,
} from './build-controller';
import {
  type CitySimSession,
  type CitySimSessionOptions,
  createCitySimSession,
  type ReadonlyRoadRenderSnapshot,
  type SimFrameStepResult,
} from './city-sim-bridge';

export interface Store<S> {
  get(): S;
  set(next: S): void;
  subscribe(listener: (state: S) => void): () => void;
}

/** 状态容器。模拟循环控制写入频率，渲染和界面只读取或订阅。 */
export function createStore<S>(initial: S): Store<S> {
  let state = initial;
  const listeners = new Set<(state: S) => void>();

  return {
    get: () => state,
    set(next) {
      state = next;
      for (const listener of listeners) listener(state);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** 面向渲染与 UI 的主城模拟与建造统一只读快照。 */
export interface CityGameStateSnapshot {
  readonly renderSnapshot: ReadonlyRoadRenderSnapshot;
  readonly buildSnapshot: ReadonlyBuildStateSnapshot;
  readonly money: number;
  readonly level: number;
  readonly xp: number;
  readonly simTime: number;
  readonly hasNewBuildCards: boolean;
  readonly activeUndoRemainingMs: number;
}

export interface CityGameStoreOptions extends CitySimSessionOptions {
  readonly syncController?: BuildSyncSink;
  readonly saveManager?: { markDirty(): void };
  readonly nowMs?: () => number;
}

/** 聚合 `CitySimSession` 与 `BuildController` 的主城状态容器。 */
export interface CityGameStore {
  readonly store: Store<CityGameStateSnapshot>;
  readonly simSession: CitySimSession;
  readonly buildController: BuildController;
  getSnapshot(): CityGameStateSnapshot;
  subscribe(listener: (snapshot: CityGameStateSnapshot) => void): () => void;
  stepFrame(simNowMs: number, perfNowMs?: number): SimFrameStepResult;
  dispose(): void;
}

function buildCityGameSnapshot(
  simSession: CitySimSession,
  buildController: BuildController,
  nowMs: number,
): CityGameStateSnapshot {
  const renderSnapshot = simSession.getRenderSnapshot(nowMs);
  const buildSnapshot = buildController.getSnapshot(nowMs);
  return {
    renderSnapshot,
    buildSnapshot,
    money: renderSnapshot.money,
    level: renderSnapshot.level,
    xp: renderSnapshot.xp,
    simTime: renderSnapshot.simTime,
    hasNewBuildCards: buildSnapshot.hasAnyNewTag,
    activeUndoRemainingMs: buildSnapshot.activeUndo?.remainingMs ?? 0,
  };
}

/** 创建主城模拟与建造状态容器，对外暴露只读快照与订阅。 */
export function createCityGameStore(options: CityGameStoreOptions): CityGameStore {
  const nowFn = options.nowMs ?? (() => Date.now());
  const simSession = createCitySimSession(options);
  const buildController = createBuildController({
    session: simSession,
    ...(options.syncController ? { syncController: options.syncController } : {}),
    ...(options.saveManager ? { saveManager: options.saveManager } : {}),
    nowMs: nowFn,
  });

  let lastNowMs = nowFn();
  const store = createStore<CityGameStateSnapshot>(
    buildCityGameSnapshot(simSession, buildController, lastNowMs),
  );
  let disposed = false;

  const publish = (atNowMs?: number) => {
    if (disposed) return;
    if (atNowMs !== undefined) lastNowMs = atNowMs;
    store.set(buildCityGameSnapshot(simSession, buildController, lastNowMs));
  };

  const unsubSim = simSession.subscribe((snap) => {
    publish(snap.simNowMs > 0 ? snap.simNowMs : undefined);
  });
  const unsubBuild = buildController.subscribe(() => {
    publish();
  });

  return {
    store,
    simSession,
    buildController,
    getSnapshot: () => store.get(),
    subscribe: (listener) => store.subscribe(listener),
    stepFrame(simNowMs, perfNowMs) {
      lastNowMs = simNowMs;
      const beforeVersion = simSession.getVersion();
      const result = simSession.stepFrame(simNowMs, perfNowMs);
      if (
        simSession.getVersion() === beforeVersion &&
        (result.hasActiveFlashes || buildController.getUndoRemainingMs(simNowMs) > 0)
      ) {
        publish(simNowMs);
      }
      return result;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubSim();
      unsubBuild();
    },
  };
}
