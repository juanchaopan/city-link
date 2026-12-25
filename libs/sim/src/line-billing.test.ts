import { describe, expect, it } from 'vitest';
import { chargeTiles } from './line-billing';
import type { TilePrice } from './line-billing';

const NEW_TILE: TilePrice = { unitCost: 100, prior: 0, isPriorRemoved: false, wasHeld: false };
/** 每一格有两条移除的旧线可以抵。 */
const REMOVED_LINES_PER_TILE = 2;

describe('重复经过的格子', () => {
  it('新修的格子只在第一次经过时付钱', () => {
    const amounts = chargeTiles([1, 2, 3, 1], () => NEW_TILE).map(({ amount }) => amount);
    expect(amounts).toEqual([100, 100, 100, 0]);
  });

  it('移除的旧线抵过的格子，再次经过时免费，也只用掉一条旧线', () => {
    const removedLeft = new Map([1, 2, 3].map((tile) => [tile, REMOVED_LINES_PER_TILE]));
    const charges = chargeTiles([1, 2, 3, 1], (tile) => {
      removedLeft.set(tile, (removedLeft.get(tile) ?? 0) - 1);
      return { ...NEW_TILE, prior: 40, isPriorRemoved: true };
    });
    expect(charges.map(({ amount }) => amount)).toEqual([60, 60, 60, 0]);
    expect(charges.map(({ restorable }) => restorable)).toEqual([40, 40, 40, 0]);
    expect([...removedLeft.values()]).toEqual([1, 1, 1]);
  });

  it('移除的旧线抵掉了全价，再次经过时也免费', () => {
    let removedLeft = 1;
    const charges = chargeTiles([1, 1], () => {
      const prior = removedLeft > 0 ? 100 : 0;
      removedLeft -= 1;
      return { ...NEW_TILE, prior, isPriorRemoved: prior > 0 };
    });
    expect(charges.map(({ amount }) => amount)).toEqual([0, 0]);
  });

  it('只靠还在的旧线抵掉的格子，每次经过各自核价', () => {
    const priors = [100, 0];
    const charges = chargeTiles([1, 1], (_, index) => ({
      ...NEW_TILE,
      prior: priors[index] ?? 0,
      wasHeld: true,
    }));
    expect(charges.map(({ amount }) => amount)).toEqual([0, 100]);
  });
});
