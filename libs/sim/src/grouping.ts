/** 把一项放进按键分的组里，组不存在时先建一个。 */
export function addToGroup<TKey, TItem>(groups: Map<TKey, TItem[]>, key: TKey, item: TItem): void {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}
