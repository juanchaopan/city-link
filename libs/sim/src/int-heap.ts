/**
 * 存放安全整数的最小堆。
 *
 * 需要带编号的条目时，把“代价 × 65536 + 格编号”合成一个整数再放进来，代价相同就先取编号小的，结果与放入顺序无关。
 */

/** 放入一个整数。 */
export function pushMin(heap: number[], value: number): void {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parentIndex = (index - 1) >> 1;
    const parent = heap[parentIndex] ?? 0;
    if (parent <= value) break;
    heap[index] = parent;
    index = parentIndex;
  }
  heap[index] = value;
}

/** 取出最小的整数；堆为空时返回 undefined。 */
export function popMin(heap: number[]): number | undefined {
  const top = heap[0];
  const moved = heap.pop();
  if (moved === undefined || heap.length === 0) return top;
  let index = 0;
  for (;;) {
    let childIndex = index * 2 + 1;
    if (childIndex >= heap.length) break;
    if ((heap[childIndex + 1] ?? Infinity) < (heap[childIndex] ?? 0)) childIndex += 1;
    const child = heap[childIndex] ?? 0;
    if (child >= moved) break;
    heap[index] = child;
    index = childIndex;
  }
  heap[index] = moved;
  return top;
}
