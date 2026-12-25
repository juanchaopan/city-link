/** 把路面几何和路网写成一行行文字，和建的次序无关；两份逐行比，就知道是不是一模一样。 */

import type { RoadPlan } from './road-approach';
import type { RoadLeg } from './road-network';
import type { RoadChunk } from './road-plan-tracker';
import type { StreetCrossing, StreetMovement, StreetNetwork, StreetRun } from './street-types';

const nameOf = ({ from, direction }: RoadLeg): string => `${String(from.key)}:${String(direction)}`;

const writeLines = (lines: readonly unknown[]): string[] =>
  lines.map((line) => JSON.stringify(line)).sort();

/** 对象之间的关系换成名字，再核对指着的是不是图里最新的那个。 */
export function describePlan({ network, approaches, markStarts }: RoadPlan): string[] {
  const { nodes, junctions, innerLegs } = network;
  const lines: unknown[] = [];
  for (const { legs, junction, ...node } of nodes.values()) {
    const { kind, tileIndex, nodes: members = [] } = junction ?? {};
    const isListed = junction === null || junctions.includes(junction);
    lines.push(['node', node, kind, tileIndex, members.map(({ key }) => key), isListed]);
    for (const leg of legs) {
      const { from, to, kind: legKind, length } = leg;
      const isLinked = nodes.get(from.key) === from && nodes.get(to.key) === to;
      lines.push(['leg', nameOf(leg), to.key, legKind, length, isLinked, innerLegs.has(leg)]);
    }
  }
  for (const [leg, { path, crossing, stop, end, junction }] of approaches) {
    const points = path.points.map(({ x, y, z }) => [x, y, z]);
    const isCurrent = leg.from.legs.includes(leg) && leg.from.junction === junction;
    lines.push(['approach', nameOf(leg), points, crossing, stop, end, isCurrent]);
  }
  for (const [leg, start] of markStarts) {
    lines.push(['mark', nameOf(leg), leg.from.legs.includes(leg), String(start)]);
  }
  return writeLines(lines);
}

export function describeChunk({ nodes, works }: RoadChunk): string {
  const working = works.map(({ node, status }) => [node.key, status]);
  return JSON.stringify([nodes.map(({ key }) => key), working]);
}

function describeRun(run: StreetRun): unknown {
  const { key, reverseKey, nodeKeys, traffic, size, bounds } = run;
  const lanes = run.lanes.map(({ slot, path, bends }) => [slot, path.points, bends]);
  return ['run', key, reverseKey, nodeKeys, traffic, size, bounds, lanes, run.end?.key];
}

function describeMovement(movement: StreetMovement): unknown {
  const { from, to, turn, path, light, ring, pocketFront } = movement;
  return ['movement', from.run.key, to.run.key, turn, path.points, light, ring, pocketFront];
}

function describeCrossing(crossing: StreetCrossing): unknown[] {
  const { key, control, signature, inboundRuns } = crossing;
  const movements = inboundRuns.flatMap((run) =>
    crossing.exitsOf(run).flatMap((exit) => {
      const [from] = run.lanes;
      const [to] = exit.run.lanes;
      return from && to ? [describeMovement(crossing.movementBetween(from, to))] : [];
    }),
  );
  return [['crossing', key, control, signature], ...movements];
}

export function describeStreets(network: StreetNetwork): string[] {
  const { runs, crossings, runsByKey } = network;
  const lines = [...runs.map(describeRun), ...[...crossings.values()].flatMap(describeCrossing)];
  for (const run of runs) {
    const [from, to] = run.nodeKeys;
    const isFound = from === undefined || to === undefined || network.findRunAt(from, to) === run;
    const isAttached = run.end === null || crossings.get(run.end.key) === run.end;
    lines.push(['index', run.key, runsByKey.get(run.key) === run, isFound, isAttached]);
  }
  return writeLines(lines);
}
