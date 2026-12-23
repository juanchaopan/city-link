/**
 * 存放安全整数的最小堆。
 *
 * 需要带编号的条目时，把“代价 × 65536 + 格编号”合成一个整数再放进来，代价相同就先取编号小的，结果与放入顺序无关。
 */

/** 从空出来的位置往上找，把一个整数放到合适的地方。 */
function siftUp(heap: number[], hole: number, value: number): void {
  let index = hole;
  while (index > 0) {
    const parentIndex = (index - 1) >> 1;
    const parent = heap[parentIndex] ?? 0;
    if (parent <= value) break;
    heap[index] = parent;
    index = parentIndex;
  }
  heap[index] = value;
}

/** 放入一个整数。 */
export function pushMin(heap: number[], value: number): void {
  heap.push(value);
  siftUp(heap, heap.length - 1, value);
}

/**
 * 取出最小的整数；堆为空时返回 undefined。
 *
 * 填补空位的是末尾的整数，它多半很大，所以先让空位一路沉到底，再往上找位置，比每层都和它比一次要快。
 */
export function popMin(heap: number[]): number | undefined {
  const moved = heap.pop();
  const count = heap.length;
  if (moved === undefined || count === 0) return moved;
  const top = heap[0];
  let hole = 0;
  for (let child = 1; child < count; child = hole * 2 + 1) {
    const sibling = child + 1;
    if (sibling < count && (heap[sibling] ?? 0) < (heap[child] ?? 0)) child = sibling;
    heap[hole] = heap[child] ?? 0;
    hole = child;
  }
  siftUp(heap, hole, moved);
  return top;
}
