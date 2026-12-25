/** 列表重建后内容没变时沿用原来的那一份，按引用判断要不要重画的图层就不用重画。 */

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只含数字、字符串、布尔、数组和普通对象的数据，内容是否逐项相同。 */
function hasSameContent(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => hasSameContent(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((key) => hasSameContent(a[key], b[key]))
  );
}

/** 内容和上一份相同时返回上一份，否则返回新的一份。 */
export function reuseIfUnchanged<T>(
  previous: readonly T[] | undefined,
  next: readonly T[],
): readonly T[] {
  return previous && hasSameContent(previous, next) ? previous : next;
}
