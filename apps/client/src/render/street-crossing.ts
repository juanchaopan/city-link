/** 路口和接头：从一条路能开去哪些路、走法的曲线和冲突，都在用到时才算，算过的留着。 */

import type { ConflictFinder } from './movement-conflicts';
import type { RoadLeg, RoadNetwork, RoadNode } from './road-network';
import { type ApproachSignal, type LightWindow, planSignalCycle } from './signal-cycle';
import {
  createRingTrack,
  findInnerRoute,
  type RingTrack,
  traceCrossing,
  traceRingCrossing,
  turnBetweenLanes,
  turnBetweenLegs,
} from './street-movements';
import type { RunPort } from './street-runs';
import type {
  CrossingControl,
  MovementConflict,
  RingSpan,
  RunExit,
  StreetCrossing,
  StreetLane,
  StreetMovement,
  StreetRun,
  StreetVehicle,
  Turn,
} from './street-types';
import type { TrackPath } from './track-path';

/** 每条路接在路口的哪里。 */
type RunPorts = ReadonlyMap<StreetRun, RunPort>;

export interface CrossingRuns {
  readonly inbound: RunPorts;
  readonly outbound: RunPorts;
  /** 全城的路口共用一个。 */
  readonly finder: ConflictFinder;
}

/** 等着左转的车头停在第一处冲突前面这么远。 */
const POCKET_CLEARANCE = 0.4;
/** 车头最多开到走法的这么远去等，再往前就挡住别的方向了。 */
const POCKET_LIMIT_SHARE = 0.6;

/** 从一条路开往 `next` 该走哪条车道：四车道左转走内侧，其余走外侧。 */
export function pickLaneFor(run: StreetRun, next: StreetRun | null): StreetLane | undefined {
  const [outer, inner] = run.lanes;
  if (!inner || !next || !run.end || run.end.control === 'open') return outer;
  const exit = run.end.exitsOf(run).find((option) => option.run === next);
  return exit?.turn === 'left' ? inner : outer;
}

/** 按车道的走向判断往哪边转。 */
function turnBetweenRuns(from: StreetRun, to: StreetRun): Turn | null {
  const [fromLane] = from.lanes;
  const [toLane] = to.lanes;
  return fromLane && toLane ? turnBetweenLanes(fromLane, toLane) : null;
}

/** 一条走法的形状，由各种路口自己给出。 */
interface MovementShape {
  readonly path: TrackPath;
  readonly light: LightWindow | null;
  readonly ring: RingSpan | null;
  /** 能不能开到路口中间等。 */
  readonly canWaitInside: boolean;
}

/** 用到时算一次，之后都返回同一个结果。 */
function createLazy<T>(compute: () => T): () => T {
  let result: { readonly value: T } | null = null;
  return () => (result ??= { value: compute() }).value;
}

abstract class BaseCrossing implements StreetCrossing {
  abstract readonly control: CrossingControl;
  readonly key: string;
  readonly signature: string;
  readonly inboundRuns: readonly StreetRun[];
  readonly inside: StreetVehicle[] = [];
  opensAtMs = Number.NEGATIVE_INFINITY;
  protected readonly runs: CrossingRuns;
  private readonly exits = new Map<StreetRun, readonly RunExit[]>();
  private readonly movements = new Map<StreetLane, Map<StreetLane, StreetMovement>>();
  private readonly conflicts = new Map<
    StreetMovement,
    Map<StreetMovement, MovementConflict | null>
  >();

  constructor(key: string, signature: string, runs: CrossingRuns) {
    this.key = key;
    this.signature = signature;
    this.runs = runs;
    this.inboundRuns = [...runs.inbound.keys()];
  }

  protected abstract turnTo(from: StreetRun, to: StreetRun): Turn | null;
  protected abstract shapeOf(from: StreetLane, to: StreetLane, turn: Turn): MovementShape;

  /** 不掉头开回同一段路。 */
  exitsOf(run: StreetRun): readonly RunExit[] {
    const known = this.exits.get(run);
    if (known) return known;
    const exits = [...this.runs.outbound.keys()].flatMap((next) => {
      const turn = next.key === run.reverseKey ? null : this.turnTo(run, next);
      return turn ? [{ run: next, turn }] : [];
    });
    this.exits.set(run, exits);
    return exits;
  }

  movementBetween(from: StreetLane, to: StreetLane): StreetMovement {
    const fromLane = this.movements.get(from) ?? new Map<StreetLane, StreetMovement>();
    this.movements.set(from, fromLane);
    const movement = fromLane.get(to) ?? this.createMovement(from, to);
    fromLane.set(to, movement);
    return movement;
  }

  conflictBetween(own: StreetMovement, other: StreetMovement): MovementConflict | null {
    const known = this.conflicts.get(own) ?? new Map<StreetMovement, MovementConflict | null>();
    this.conflicts.set(own, known);
    const conflict = known.get(other);
    if (conflict !== undefined) return conflict;
    const found = this.runs.finder.find(own.path, other.path);
    known.set(other, found);
    return found;
  }

  private createMovement(from: StreetLane, to: StreetLane): StreetMovement {
    const turn = this.turnTo(from.run, to.run) ?? 'straight';
    const { canWaitInside, path, light, ring } = this.shapeOf(from, to, turn);
    const findPocket = createLazy(() => (canWaitInside ? this.findPocket(movement) : null));
    const movement: StreetMovement = {
      crossing: this,
      from,
      to,
      turn,
      path,
      light,
      ring,
      get pocketFront() {
        return findPocket();
      },
    };
    return movement;
  }

  /** 同时放行的别的进路全部走法都碰不到的最远处。 */
  private findPocket(own: StreetMovement): number {
    let limit = own.path.length * POCKET_LIMIT_SHARE;
    for (const other of this.listFacingMovements(own)) {
      const conflict = this.conflictBetween(own, other);
      if (conflict) limit = Math.min(limit, conflict.ownFront - POCKET_CLEARANCE);
    }
    return limit;
  }

  private listFacingMovements(own: StreetMovement): StreetMovement[] {
    return this.inboundRuns
      .filter((run) => run !== own.from.run)
      .flatMap((run) =>
        this.exitsOf(run).flatMap((exit) => {
          const from = pickLaneFor(run, exit.run);
          return from ? exit.run.lanes.map((to) => this.movementBetween(from, to)) : [];
        }),
      )
      .filter(({ light }) => light?.startMs === own.light?.startMs);
  }
}

/** 接头：接匝道的地方，和两车道变四车道的地方；谁先到谁先走，直行优先。 */
export class JointCrossing extends BaseCrossing {
  readonly control = 'open';

  protected turnTo(from: StreetRun, to: StreetRun): Turn | null {
    return turnBetweenRuns(from, to);
  }

  protected shapeOf(from: StreetLane, to: StreetLane): MovementShape {
    return { path: traceCrossing(from, to), light: null, ring: null, canWaitInside: false };
  }
}

/** 红绿灯路口；合并的大路口整个是一个。匝道也可以直接接在上面，从匝道来的车没有灯，等路口里空了再走。 */
export class SignalCrossing extends BaseCrossing {
  readonly control = 'signal';
  private readonly network: RoadNetwork;
  private readonly signals: ReadonlyMap<RoadLeg, ApproachSignal>;

  constructor(
    key: string,
    signature: string,
    {
      network,
      legs,
      ...runs
    }: CrossingRuns & {
      readonly network: RoadNetwork;
      /** 从路口出去的全部进路。 */
      readonly legs: readonly RoadLeg[];
    },
  ) {
    super(key, signature, runs);
    this.network = network;
    this.signals = planSignalCycle(legs);
  }

  protected turnTo(from: StreetRun, to: StreetRun): Turn | null {
    if (!this.findRoute(from, to)) return null;
    const entry = this.runs.inbound.get(from)?.leg;
    const exit = this.runs.outbound.get(to)?.leg;
    return entry && exit ? turnBetweenLegs(entry, exit) : turnBetweenRuns(from, to);
  }

  protected shapeOf(from: StreetLane, to: StreetLane, turn: Turn): MovementShape {
    const route = this.findRoute(from.run, to.run) ?? [];
    const path = traceCrossing(from, to, route);
    const entry = this.runs.inbound.get(from.run)?.leg;
    if (!entry) return { path, light: null, ring: null, canWaitInside: false };
    const signal = this.signals.get(entry);
    if (!signal) throw new Error('进路没有排进红绿灯的周期');
    if (turn === 'left' && signal.left) {
      return { path, light: signal.left, ring: null, canWaitInside: false };
    }
    // 合并的路口里不能停在连接段上，只有不经过连接段的左转车开进去等
    const canWaitInside = turn === 'left' && route.length === 0;
    return { path, light: signal.through, ring: null, canWaitInside };
  }

  /** 路口里依次经过的连接段；走不通时是 null。 */
  private findRoute(from: StreetRun, to: StreetRun): readonly RoadLeg[] | null {
    const entry = this.runs.inbound.get(from)?.node;
    const exit = this.runs.outbound.get(to)?.node;
    return entry && exit ? findInnerRoute(this.network, entry, exit) : null;
  }
}

/** 环岛。 */
export class RingCrossing extends BaseCrossing {
  readonly control = 'ring';
  private readonly ring: RingTrack;

  constructor(
    key: string,
    signature: string,
    { center, ...runs }: CrossingRuns & { readonly center: RoadNode },
  ) {
    super(key, signature, runs);
    this.ring = createRingTrack(center);
  }

  protected turnTo(from: StreetRun, to: StreetRun): Turn | null {
    const entry = this.runs.inbound.get(from)?.leg;
    const exit = this.runs.outbound.get(to)?.leg;
    return entry && exit ? turnBetweenLegs(entry, exit) : null;
  }

  protected shapeOf(from: StreetLane, to: StreetLane): MovementShape {
    const entry = this.runs.inbound.get(from.run)?.leg;
    const exit = this.runs.outbound.get(to.run)?.leg;
    if (!entry || !exit) throw new Error('环岛只接普通路');
    const { path, span } = traceRingCrossing(this.ring, [from, entry], [to, exit]);
    return { path, light: null, ring: span, canWaitInside: false };
  }
}
