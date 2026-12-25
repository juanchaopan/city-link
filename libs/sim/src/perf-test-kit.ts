/** 单调递增的毫秒时间，精确到毫秒以下。 */
export function nowMs(): number {
  return (globalThis as unknown as { performance: { now: () => number } }).performance.now();
}

export function logInfo(message: string): void {
  (globalThis as { console?: { info: (text: string) => void } }).console?.info(message);
}

/**
 * 重复做同一件事，取最快一次的毫秒数，准备的时间不算在内。
 *
 * 被垃圾回收或别的进程打断只会让个别几次变慢，代码真正变慢时每次都慢。
 */
export function fastestMs<T>(repeats: number, prepare: () => T, run: (input: T) => void): number {
  let fastest = Infinity;
  for (let i = 0; i < repeats; i++) {
    const input = prepare();
    const start = nowMs();
    run(input);
    fastest = Math.min(fastest, nowMs() - start);
  }
  return fastest;
}
