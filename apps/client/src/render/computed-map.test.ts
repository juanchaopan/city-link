import { describe, expect, it, vi } from 'vitest';
import { ComputedMap } from './computed-map';

const listKeys = (): number[] => [1, 2, 3];

describe('用到才算的表', () => {
  it('只算查到的那一项', () => {
    const find = vi.fn((key: number) => key * 10);
    const map = new ComputedMap(find, listKeys);
    expect(find).not.toHaveBeenCalled();
    expect(map.get(2)).toBe(20);
    expect(find.mock.calls).toEqual([[2]]);
  });

  it('没有值的键不算在表里', () => {
    const map = new ComputedMap((key: number) => (key === 2 ? undefined : key * 10), listKeys);
    expect(map.size).toBe(2);
    expect(map.has(2)).toBe(false);
    expect([...map]).toEqual([
      [1, 10],
      [3, 30],
    ]);
    expect([...map.keys()]).toEqual([1, 3]);
    expect([...map.values()]).toEqual([10, 30]);
    const visited: number[] = [];
    map.forEach((value, key) => visited.push(key, value));
    expect(visited).toEqual([1, 10, 3, 30]);
  });
});
