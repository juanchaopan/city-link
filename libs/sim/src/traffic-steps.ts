/** 分很多小步做的工作：每次 `yield` 都可以停下，下一帧接着做，结果和一次做完相同。 */

export type TrafficSteps<Result = void> = Generator<undefined, Result>;

/** 每处理这么多项停一次，让调用方看还有没有时间。 */
const ITEMS_PER_STEP = 128;

/** 不停顿地做完，返回结果。 */
export function finishSteps<Result>(steps: TrafficSteps<Result>): Result {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** 依次处理下标 0 到 `count - 1`，每满一批停一次；单项很轻时可以把一批放大。 */
export function* forEachInSteps(
  count: number,
  visit: (index: number) => void,
  itemsPerStep = ITEMS_PER_STEP,
): TrafficSteps {
  for (let i = 0; i < count; i++) {
    visit(i);
    if (i % itemsPerStep === itemsPerStep - 1) yield;
  }
}

/** 一份工作，以及它用到的数据是不是还和城里一致。 */
interface CheckedSteps<Result> {
  readonly steps: TrafficSteps<Result>;
  readonly isCurrent: () => boolean;
}

/**
 * 做一份只读城市状态的工作，中途城里变了就从头再做。
 *
 * 返回时结果一定和当时的城市一致，调用方拿到后不停顿地写回就不会对错编号。
 */
export function* repeatUntilCurrent<Result>(
  begin: () => CheckedSteps<Result>,
): TrafficSteps<Result> {
  for (;;) {
    const { steps, isCurrent } = begin();
    let step = steps.next();
    while (!step.done) {
      yield;
      if (!isCurrent()) break;
      step = steps.next();
    }
    if (step.done) return step.value;
  }
}
