/** 值在查到时才算的只读表：全城有几千项，画一屏只用得到几十项。 */
export class ComputedMap<K, V> implements ReadonlyMap<K, V> {
  private readonly find: (key: K) => V | undefined;
  private readonly listKeys: () => Iterable<K>;

  /** `find` 自己记住算过的结果；`listKeys` 可以多列，没有值的键遍历时跳过。 */
  constructor(find: (key: K) => V | undefined, listKeys: () => Iterable<K>) {
    this.find = find;
    this.listKeys = listKeys;
  }

  get size(): number {
    return [...this.entries()].length;
  }

  get(key: K): V | undefined {
    return this.find(key);
  }

  has(key: K): boolean {
    return this.find(key) !== undefined;
  }

  *entries(): MapIterator<[K, V]> {
    for (const key of this.listKeys()) {
      const value = this.find(key);
      if (value !== undefined) yield [key, value];
    }
  }

  *keys(): MapIterator<K> {
    for (const [key] of this.entries()) yield key;
  }

  *values(): MapIterator<V> {
    for (const [, value] of this.entries()) yield value;
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  forEach(visit: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void {
    for (const [key, value] of this.entries()) visit(value, key, this);
  }
}
