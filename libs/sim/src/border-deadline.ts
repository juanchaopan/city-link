/**
 * 边界接口期限状态机纯函数（纯整数确定性）。
 *
 * 供服务端 `city-border`、`city-sync`、`tick` 与客户端 G1/G2/G2a/G2b/D10 预测展示共用：
 * 涵盖所需等级、请求判定、4 时刻期限起点、7 天与 1 天内再断沿用剩余、开工冻结、
 * 1 小时宽限到期、`next_due_at` 计算与撤销线头归属判定。
 */

import type {
  BorderPortHead,
  BorderPortKind,
  BorderPortSideView,
  BorderPortState,
  BorderPortWaitingReason,
  ImmediateOpReasonCode,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';

const MS_PER_SECOND = 1_000;
const MS_PER_DAY = 86_400_000;

/** 判定对侧是否构成“对着我方的请求”的输入。 */
export interface NeighborRequestInput {
  /** 对面位置是否有在用城市（空白位置为 `false`）。 */
  readonly hasNeighborCity: boolean;
  /** 对侧当前线头形态。 */
  readonly neighborHead: BorderPortHead;
  /** 该接口历史上是否曾两边同时接好过。 */
  readonly everConnected: boolean;
}

/** 4 时刻期限起点判定输入。 */
export interface DeadlineStartInput {
  /** 接口通道类型（高速或铁路）。 */
  readonly kind: BorderPortKind;
  /** 对侧当前线头形态（用于判定所需等级 1 / 3 / 7）。 */
  readonly neighborHead: BorderPortHead;
  /** 本侧变为未接好的时刻（ms）。 */
  readonly since: number;
  /** 对侧线头完工时刻（ms；施工中时 > `nowMs`）。 */
  readonly neighborHeadSince: number | null;
  /** 本城建城时刻（ms；1 级达标时刻）。 */
  readonly cityCreatedAt: number;
  /** 本城保护期到期时刻（ms；null 或 <= `nowMs` 表示不在保护期）。 */
  readonly protectedUntil: number | null;
  /** 本城 1–10 级经验首次达标时刻表（下标 `level - 1`，0 或 null/undefined 表示未达标）。 */
  readonly xpLevelAt: readonly (number | null | undefined)[];
  /** 本城上一个期限接好/结束的时刻（ms，可选）。 */
  readonly prevDeadlineClearedAt?: number | null;
  /** 本城当前是否已有其他接口处于 `running` 或 `frozen`（`running_port` 非空且指向他口）。 */
  readonly hasOtherRunningPort: boolean;
  /** 当前服务端时间（ms）。 */
  readonly nowMs: number;
}

/** 4 时刻期限起点判定输出。 */
export type DeadlineStartResult =
  | {
      readonly ready: true;
      readonly state: 'running';
      readonly startAt: number;
      readonly requiredLevel: number;
      readonly waitingReason: null;
      readonly nextKnownAt: null;
    }
  | {
      readonly ready: false;
      readonly state: 'waiting' | 'queued';
      readonly startAt: null;
      readonly requiredLevel: number;
      readonly waitingReason: BorderPortWaitingReason;
      readonly nextKnownAt: number | null;
    };

/** 计算初始期限（正常 7 天或 1 天内再断沿用剩余）的输入。 */
export interface InitialDeadlineInput {
  /** 本次期限起点（ms）。 */
  readonly startAt: number;
  /** 本次变为未接好的时刻（ms）。 */
  readonly since: number;
  /** 本侧上次处于接好状态的时刻（ms，null 表示此前未接好过）。 */
  readonly lastMatchedAt: number | null;
  /** 上次接好前记录的期限剩余时长（ms，null 表示上次接好前未走过期限）。 */
  readonly lastRemaining: number | null;
  readonly config?: BalanceConfig;
}

/** 初始期限计算结果。 */
export interface InitialDeadlineResult {
  readonly deadline: number;
  readonly durationMs: number;
  readonly reusedLastRemaining: boolean;
}

/** 开工冻结计算输入。 */
export interface FreezeStateInput {
  readonly currentState: BorderPortState;
  readonly deadline: number | null;
  /** 接线工程服务端认定的完工时刻（ms）。 */
  readonly connectFinish: number;
  readonly nowMs: number;
  readonly config?: BalanceConfig;
}

/** 开工冻结计算输出。 */
export interface FreezeStateResult {
  readonly state: 'frozen';
  readonly remaining: number | null;
  readonly freezeUntil: number;
  readonly nextDueAt: number;
}

/** 单侧接口 `next_due_at` 计算输入。 */
export interface BorderPortDueInput {
  readonly state: BorderPortState;
  readonly deadline: number | null;
  readonly freezeUntil: number | null;
  readonly connectFinish: number | null;
  /** `waiting` 态下的可预知起点（如保护期到期或对侧线头完工时刻；缺等级等不可预知时为 `null`）。 */
  readonly waitingNextKnownAt?: number | null;
}

/** 单个 `kind` 双侧的 `next_due_at` 输入。 */
export interface BorderPairKindDueInput {
  readonly sideA: BorderPortDueInput;
  readonly sideB: BorderPortDueInput;
}

/** 整份 `border_pair` 的 `next_due_at` 输入。 */
export interface BorderPairDueInput {
  readonly highway?: BorderPairKindDueInput | null;
  readonly rail?: BorderPairKindDueInput | null;
}

/** 撤销在建线头的归属判定结果。 */
export type CancelStubResolution = 'demolish' | 'cancel_with_cooldown';

/**
 * 计算接上对侧线头所需的城市经验等级：
 * - 对面是 `highway` → 1 级（两车道自动出匝道）
 * - 对面是 `ramp` → 7 级（必须用高速公路接）
 * - 对面是 `rail` 或 `freight_station` → 3 级（货运站或铁路）
 */
export function getRequiredConnectLevel(
  kind: BorderPortKind,
  neighborHead: BorderPortHead,
): number {
  if (kind === 'rail') return 3;
  return neighborHead === 'ramp' ? 7 : 1;
}

/**
 * 判断本侧接线形态是否允许与对侧线头形态配对（禁止匝道接匝道、货运站接货运站）：
 * - `kind === 'highway'`：对侧为 `'ramp'` 时仅允许 `'highway'`；对侧为 `'highway'` 时允许 `'ramp' | 'highway'`；
 * - `kind === 'rail'`：对侧为 `'freight_station'` 时仅允许 `'rail'`；对侧为 `'rail'` 时允许 `'freight_station' | 'rail'`。
 */
export function isConnectHeadAllowedForNeighbor(
  kind: BorderPortKind,
  ourHead: BorderPortHead,
  neighborHead: BorderPortHead,
): boolean {
  if (kind === 'highway') {
    if (neighborHead === 'ramp') return ourHead === 'highway';
    if (neighborHead === 'highway') return ourHead === 'ramp' || ourHead === 'highway';
    return false;
  }
  if (neighborHead === 'freight_station') return ourHead === 'rail';
  if (neighborHead === 'rail') return ourHead === 'freight_station' || ourHead === 'rail';
  return false;
}

/**
 * 判断对侧当前是否构成“对着我方的请求”。
 *
 * - 对面为空白位置时恒为 `false`；
 * - 对侧 `head` 为 `highway` 或 `rail` 时为 `true`；
 * - 曾经两边同时接好过（`everConnected === true`）且对侧仍留有 `ramp` 或 `freight_station` 时为 `true`；
 * - 其余情况为 `false`。
 */
export function isNeighborRequestingUs(input: NeighborRequestInput): boolean {
  if (!input.hasNeighborCity) return false;
  if (input.neighborHead === 'highway' || input.neighborHead === 'rail') return true;
  return (
    input.everConnected &&
    (input.neighborHead === 'ramp' || input.neighborHead === 'freight_station')
  );
}

function resolveLevelReachedAt(
  requiredLevel: number,
  cityCreatedAt: number,
  xpLevelAt: readonly (number | null | undefined)[],
  nowMs: number,
): number | null {
  if (requiredLevel <= 1) return cityCreatedAt;
  const reachedAt = xpLevelAt[requiredLevel - 1];
  if (reachedAt == null || reachedAt <= 0 || reachedAt > nowMs) return null;
  return reachedAt;
}

function makeNotReadyDeadlineResult(
  state: 'waiting' | 'queued',
  requiredLevel: number,
  waitingReason: BorderPortWaitingReason,
  nextKnownAt: number | null,
): DeadlineStartResult {
  return { ready: false, state, startAt: null, requiredLevel, waitingReason, nextKnownAt };
}

/**
 * 计算单侧接口是否满足启动期限的 4 项条件，以及若满足时的精确期限起点 `startAt`。
 *
 * 起点取 4 个时刻最大值：
 * 1. `max(since, neighborHeadSince ?? 0)`（不早于对侧线头完工时刻）
 * 2. `protectedUntil`
 * 3. `xpLevelAt[requiredLevel - 1]`（1 级取 `cityCreatedAt`）
 * 4. `prevDeadlineClearedAt`（如有）
 */
export function computeDeadlineStartAt(input: DeadlineStartInput): DeadlineStartResult {
  const requiredLevel = getRequiredConnectLevel(input.kind, input.neighborHead);
  const levelReachedAt = resolveLevelReachedAt(
    requiredLevel,
    input.cityCreatedAt,
    input.xpLevelAt,
    input.nowMs,
  );
  if (levelReachedAt === null) {
    return makeNotReadyDeadlineResult(
      'waiting',
      requiredLevel,
      requiredLevel === 7 ? 'level_7' : 'level_3',
      null,
    );
  }
  const stubFinish = input.neighborHeadSince ?? 0;
  const protectEnd = input.protectedUntil ?? 0;
  if (stubFinish > input.nowMs) {
    return makeNotReadyDeadlineResult(
      'waiting',
      requiredLevel,
      'stub_constructing',
      Math.max(stubFinish, protectEnd),
    );
  }
  if (protectEnd > input.nowMs) {
    return makeNotReadyDeadlineResult('waiting', requiredLevel, 'protection', protectEnd);
  }
  if (input.hasOtherRunningPort) {
    return makeNotReadyDeadlineResult('queued', requiredLevel, 'queued', null);
  }
  const effectiveSince = Math.max(input.since, stubFinish);
  const startAt = Math.max(
    effectiveSince,
    protectEnd,
    levelReachedAt,
    input.prevDeadlineClearedAt ?? 0,
  );
  return {
    ready: true,
    state: 'running',
    startAt,
    requiredLevel,
    waitingReason: null,
    nextKnownAt: null,
  };
}

/**
 * 计算期限到期时刻：
 * - 正常给完整 `borderStubDeadlineDays`（7 天）；
 * - 接好后 `<= borderReconnectGraceDays`（1 天）内再断且上次曾记录过 `lastRemaining` 时，
 *   沿用 `startAt + max(0, lastRemaining)`；若上次接好前未走过期限（`lastRemaining == null`），仍给 7 天。
 */
export function computeInitialDeadline(input: InitialDeadlineInput): InitialDeadlineResult {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const fullDurationMs = config.time.borderStubDeadlineDays * MS_PER_DAY;
  const reconnectWindowMs = config.map.worldRules.borderReconnectGraceDays * MS_PER_DAY;
  const elapsedSinceMatched = input.lastMatchedAt != null ? input.since - input.lastMatchedAt : -1;
  const canReuse =
    input.lastMatchedAt != null &&
    elapsedSinceMatched >= 0 &&
    elapsedSinceMatched <= reconnectWindowMs &&
    input.lastRemaining != null;

  if (canReuse) {
    const durationMs = Math.max(0, input.lastRemaining);
    return {
      deadline: input.startAt + durationMs,
      durationMs,
      reusedLastRemaining: true,
    };
  }
  return {
    deadline: input.startAt + fullDurationMs,
    durationMs: fullDurationMs,
    reusedLastRemaining: false,
  };
}

/**
 * 计算接线头开工后的冻结状态参数（`remaining`、`freezeUntil` 与 `nextDueAt`）。
 */
export function computeFreezeState(input: FreezeStateInput): FreezeStateResult {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const remaining =
    input.currentState === 'running' && input.deadline != null
      ? Math.max(0, input.deadline - input.nowMs)
      : null;
  const freezeUntil = input.connectFinish + config.time.borderFreezeGraceSec * MS_PER_SECOND;
  return {
    state: 'frozen',
    remaining,
    freezeUntil,
    nextDueAt: Math.min(input.connectFinish, freezeUntil),
  };
}

/** 冻结取消或宽限到期退回 `running` 态时恢复的期限时刻。 */
export function computeUnfreezeDeadline(
  remaining: number | null,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const durationMs =
    remaining != null ? Math.max(0, remaining) : config.time.borderStubDeadlineDays * MS_PER_DAY;
  return nowMs + durationMs;
}

/** 接好时记录到本侧文档的 `last_remaining`（未走过期限时返回 `null`）。 */
export function computeSavedRemainingOnConnect(
  state: BorderPortState,
  deadline: number | null,
  frozenRemaining: number | null,
  nowMs: number,
): number | null {
  if (state === 'frozen') {
    return frozenRemaining != null ? Math.max(0, frozenRemaining) : null;
  }
  if (state === 'running' && deadline != null) {
    return Math.max(0, deadline - nowMs);
  }
  return null;
}

/** 判定 `running` 态期限是否已过 1 小时宽限（`nowMs >= deadline + borderStubGraceSec * 1000`）。 */
export function isDeadlineExpiredAfterGrace(
  deadline: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  const graceMs = config.time.borderStubGraceSec * MS_PER_SECOND;
  return nowMs >= deadline + graceMs;
}

function computeFrozenDueAt(
  connectFinish: number | null,
  freezeUntil: number | null,
): number | null {
  if (connectFinish != null && freezeUntil != null) {
    return Math.min(connectFinish, freezeUntil);
  }
  return connectFinish ?? freezeUntil ?? null;
}

/** 计算单侧接口下一次需要 `tick` 处理的最早时刻，无则返回 `null`。 */
export function computeNextDueAtForPort(
  port: BorderPortDueInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number | null {
  if (port.state === 'waiting') return port.waitingNextKnownAt ?? null;
  if (port.state === 'frozen') return computeFrozenDueAt(port.connectFinish, port.freezeUntil);
  if (port.state !== 'running' || port.deadline == null) return null;
  return port.deadline + config.time.borderStubGraceSec * MS_PER_SECOND;
}

/** 计算整份 `border_pair`（高速与铁路双侧共至多 4 个状态槽）最早需要 `tick` 处理的时刻。 */
export function computeNextDueAtForPair(
  pair: BorderPairDueInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number | null {
  const sides: BorderPortDueInput[] = [];
  if (pair.highway) {
    sides.push(pair.highway.sideA, pair.highway.sideB);
  }
  if (pair.rail) {
    sides.push(pair.rail.sideA, pair.rail.sideB);
  }
  let earliest: number | null = null;
  for (const side of sides) {
    const due = computeNextDueAtForPort(side, config);
    if (due != null && (earliest === null || due < earliest)) {
      earliest = due;
    }
  }
  return earliest;
}

/**
 * 判定撤销在建线头（`cancel_stub`）时的归属处理：
 * 若对方已经开工接（`connectConstruction != null || head !== 'none'`）按拆除处理，
 * 否则按取消线头并记本侧 3 天冷却。
 */
export function resolveCancelStubAction(
  neighborSide: Pick<BorderPortSideView, 'head' | 'connectConstruction'> | null | undefined,
): CancelStubResolution {
  if (
    neighborSide != null &&
    (neighborSide.connectConstruction != null || neighborSide.head !== 'none')
  ) {
    return 'demolish';
  }
  return 'cancel_with_cooldown';
}

/**
 * 判定当前接口状态是否允许发起 `connect_border`（G2a 与服务端共用）：
 * - `queued` → 拒绝 `QUEUED_CANNOT_CONNECT`；
 * - `waiting` 且因等级不足（`level_3` / `level_7`）→ 拒绝 `LEVEL_REQUIRED`；
 * - `running` 或保护期/对侧线头施工中且已达所需等级 → 允许（返回 `null`）。
 */
export function checkConnectBorderAllowed(
  state: BorderPortState,
  waitingReason: BorderPortWaitingReason | null | undefined,
): ImmediateOpReasonCode | null {
  if (state === 'queued') return 'QUEUED_CANNOT_CONNECT';
  if (state === 'waiting' && (waitingReason === 'level_3' || waitingReason === 'level_7')) {
    return 'LEVEL_REQUIRED';
  }
  return null;
}
