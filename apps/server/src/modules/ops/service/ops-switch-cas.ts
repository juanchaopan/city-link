import { AppError } from '../../shared';
import type { OpsSwitchRepository } from '../repository/ops-repository';

const MAX_CAS_RETRIES = 5;

export interface SwitchCasStepResult<T> {
  nextValue: unknown;
  result: T;
  /** 为 false 时短路跳过条件写入，直接返回 result。 */
  changed: boolean;
}

/** 对 `ops_switch` 文档执行带有限重试与无变更短路的 CAS 条件更新。 */
export async function mutateSwitchDocCas<T>(
  repo: OpsSwitchRepository | undefined,
  key: string,
  now: () => number,
  transform: (currentRaw: unknown, nowMs: number) => SwitchCasStepResult<T>,
): Promise<T> {
  if (!repo) {
    return transform(undefined, now()).result;
  }
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const nowMs = now();
    const doc = await repo.getSwitch(key);
    const { nextValue, result, changed } = transform(doc?.value, nowMs);
    if (!changed) return result;
    const hasDoc = doc !== null;
    const expectedJson = hasDoc ? JSON.stringify(doc.value) : undefined;
    const saved = await repo.compareAndSetSwitch(
      key,
      (latestValue) => {
        if (!hasDoc) return latestValue === undefined;
        return JSON.stringify(latestValue) === expectedJson;
      },
      nextValue,
      nowMs,
    );
    if (saved) return result;
  }
  throw new AppError('INTERNAL', `${key} 并发更新冲突，请重试`);
}
