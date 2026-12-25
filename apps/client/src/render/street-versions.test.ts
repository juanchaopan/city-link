import { describe, expect, it } from 'vitest';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { linkRoadEndpoints } from './road-endpoint-links';
import { RoadPlanTracker } from './road-plan-tracker';
import { createFlatTerrain } from './road-test-kit';
import { StreetNetworkBuilder } from './street-network';
import { listLoadedLinks, snapshotGrid } from './street-test-kit';
import type { StreetNetwork } from './street-types';

const GRID = snapshotGrid(4, 8);
const EDITED = snapshotGrid(4, 8, [[8, 8]]);

/** 先后换上几份道路，返回每次的路网；中间不去读，路和路口都还没算。 */
function follow(snapshots: readonly ReadonlyRoadRenderSnapshot[]): StreetNetwork[] {
  const tracker = new RoadPlanTracker(createFlatTerrain());
  const builder = new StreetNetworkBuilder();
  return snapshots.map((snapshot) => {
    tracker.sync(snapshot, linkRoadEndpoints(snapshot.roads));
    const links = listLoadedLinks(snapshot, 500);
    return builder.update({ plan: tracker.plan, links, services: [] });
  });
}

/** 每个路口接着哪些路、怎么放行，按名字排。 */
const listSignatures = ({ crossings }: StreetNetwork): string[] =>
  Array.from(crossings, ([key, { signature }]) => `${key} ${signature}`).sort();

describe('改路前后的两份路网', () => {
  it('改路以后才去读，原来的路网也还是原来的路口', () => {
    const [before, after] = follow([GRID, EDITED]);
    const [untouched] = follow([GRID]);
    if (!before || !after || !untouched) throw new Error('没有路网');
    expect(listSignatures(before)).toEqual(listSignatures(untouched));
    expect(listSignatures(after)).not.toEqual(listSignatures(before));
  });

  it('只报上来改动附近的路口', () => {
    const [before, after] = follow([GRID, EDITED]);
    if (!before || !after) throw new Error('没有路网');
    const old = new Set(listSignatures(before));
    const changed = new Set(after.changedCrossingKeys);
    const isListed = Array.from(after.crossings, ([key, { signature }]) => {
      return old.has(`${key} ${signature}`) || changed.has(key);
    });
    expect(isListed.every(Boolean)).toBe(true);
  });

  it('没有车用过的路口不算，用过的才列出来', () => {
    const [network] = follow([GRID]);
    if (!network) throw new Error('没有路网');
    expect(network.listUsedCrossings()).toEqual([]);
    const used = network.runs.find(({ end }) => end)?.end;
    expect(used).toBeDefined();
    expect(network.listUsedCrossings()).toContain(used);
  });
});
