import type { BorderPortHead, BorderPortKind, EdgeDirection } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, isNeighborRequestingUs } from '@city-link/sim';
import { DAY_MS } from '../../shared';
import type {
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  BorderPortSideState,
  CityDoc,
  RunningPortRef,
} from '../repository/city-repository';
import {
  applyPortSideUnfrozen,
  buildNoticeMail,
  EMPTY_BORDER_EFFECTS,
  getSideDoc,
  isSameRunningPortRef,
  makeLineHeadMailId,
  otherSideOf,
  resolveSideHeadReadyAt,
  startSideDeadlineIfReady,
  type BorderSideEffects,
} from './city-border-helpers';

const DEADLINE_STATES = new Set(['waiting', 'queued', 'running', 'frozen']);
const UNCONNECTED_DEADLINE_STATES = new Set<BorderPortSideState>(['waiting', 'queued', 'running']);

interface RunningClearEffects {
  resolveLineHeadMail: BorderSideEffects['resolveLineHeadMail'];
  runningPortUpdate: BorderSideEffects['runningPortUpdate'];
  promoteCityId: string | null;
}

const EMPTY_RUNNING_CLEAR: RunningClearEffects = {
  resolveLineHeadMail: null,
  runningPortUpdate: null,
  promoteCityId: null,
};

/** 判断单个接口对象双侧均已清空、无待取消退款且无生效冷却时可从 `border_pair.ports` 裁剪。 */
export function shouldPrunePortDoc(port: BorderPortDoc, nowMs: number): boolean {
  const a = port.side_a;
  const b = port.side_b;
  if (a.head !== 'none' || b.head !== 'none') return false;
  if (a.cancelled_construction != null || b.cancelled_construction != null) return false;
  if ((a.cooldown_until ?? 0) > nowMs || (b.cooldown_until ?? 0) > nowMs) return false;
  return true;
}

/** 清理单侧接口期限状态；`clearConnectedResidue` 为真时一并清理残留接线工程与 `last_remaining`。 */
export function clearSideDeadlineFields(
  sideDoc: BorderPortSideDoc,
  clearConnectedResidue = false,
): void {
  sideDoc.state = 'none';
  sideDoc.since = null;
  sideDoc.deadline = null;
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.notified = 0;
  if (clearConnectedResidue) {
    sideDoc.last_remaining = null;
    sideDoc.connect_construction = null;
    sideDoc.connect_finish = null;
  }
}

/** 清理单侧接口线头与在建接线字段。 */
export function clearSideHeadFields(sideDoc: BorderPortSideDoc): void {
  sideDoc.head = 'none';
  sideDoc.head_since = null;
  sideDoc.matched = false;
  sideDoc.connect_construction = null;
  sideDoc.connect_finish = null;
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.split_strikes = 0;
}

/** 撤销对方尚未开工接的在建线头：清空双侧期限、写本侧 3 天冷却并释放邻居 `running_port`。 */
export function applyCancelStubWithCooldown(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, port, neighborCity, nowMs } = params;
  const ourDoc = getSideDoc(port, side);
  const otherSide = otherSideOf(side);
  const otherDoc = getSideDoc(port, otherSide);

  clearSideHeadFields(ourDoc);
  clearSideDeadlineFields(ourDoc);
  ourDoc.cooldown_until = nowMs + BALANCE_CONFIG_V1.map.worldRules.borderStubCooldownDays * DAY_MS;

  clearSideDeadlineFields(otherDoc, true);
  const neighborRef: RunningPortRef = { pairId, kind, side: otherSide };
  const clearNeighborRunning =
    neighborCity?.status === 'active' &&
    isSameRunningPortRef(neighborCity.running_port, neighborRef);

  return {
    lineHeadMail: null,
    resolveLineHeadMail:
      neighborCity?.status === 'active'
        ? {
            mailId: makeLineHeadMailId(pairId, otherSide, kind),
            cityId: neighborCity.id,
            nowMs,
          }
        : null,
    noticeMail: null,
    runningPortUpdate: clearNeighborRunning
      ? {
          targetCityId: neighborCity.id,
          expectedRunningPort: neighborCity.running_port,
          nextRunningPort: null,
        }
      : null,
    promoteCityId: clearNeighborRunning ? neighborCity.id : null,
  };
}

function shouldClearNeighborDeadlineOnDemolish(otherDoc: BorderPortSideDoc): boolean {
  if (otherDoc.state === 'frozen') return false;
  return !otherDoc.matched && otherDoc.state !== undefined && DEADLINE_STATES.has(otherDoc.state);
}

/** 拆除/降级发起侧干线后，清理尚未接线且未冻结的邻居期限、线头信与 `running_port`。 */
export function clearOtherSideDeadlineOnDemolish(params: {
  pairId: string;
  kind: BorderPortKind;
  otherSide: 'a' | 'b';
  otherDoc: BorderPortSideDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): RunningClearEffects {
  const { pairId, kind, otherSide, otherDoc, neighborCity, nowMs } = params;
  if (!shouldClearNeighborDeadlineOnDemolish(otherDoc)) return EMPTY_RUNNING_CLEAR;
  clearSideDeadlineFields(otherDoc, true);
  if (neighborCity?.status !== 'active') return EMPTY_RUNNING_CLEAR;

  const neighborRef: RunningPortRef = { pairId, kind, side: otherSide };
  const clearNeighborRunning = isSameRunningPortRef(neighborCity.running_port, neighborRef);
  return {
    resolveLineHeadMail: {
      mailId: makeLineHeadMailId(pairId, otherSide, kind),
      cityId: neighborCity.id,
      nowMs,
    },
    runningPortUpdate: clearNeighborRunning
      ? {
          targetCityId: neighborCity.id,
          expectedRunningPort: neighborCity.running_port,
          nextRunningPort: null,
        }
      : null,
    promoteCityId: clearNeighborRunning ? neighborCity.id : null,
  };
}

function mergeTwoRunningUpdates(
  first: BorderSideEffects['runningPortUpdate'],
  second: BorderSideEffects['runningPortUpdate'],
): {
  runningPortUpdate: BorderSideEffects['runningPortUpdate'];
  secondaryRunningPortUpdate: BorderSideEffects['runningPortUpdate'];
} {
  if (first && second) return { runningPortUpdate: first, secondaryRunningPortUpdate: second };
  return { runningPortUpdate: first ?? second ?? null, secondaryRunningPortUpdate: null };
}

function applyUnclaimedStubCooldown(
  ourPrevHead: BorderPortHead,
  ourDoc: BorderPortSideDoc,
  otherDoc: BorderPortSideDoc,
  nowMs: number,
): void {
  const wasStub = ourPrevHead === 'highway' || ourPrevHead === 'rail';
  if (
    wasStub &&
    otherDoc.head === 'none' &&
    otherDoc.state !== 'frozen' &&
    otherDoc.connect_construction == null
  ) {
    ourDoc.cooldown_until =
      nowMs + BALANCE_CONFIG_V1.map.worldRules.borderStubCooldownDays * DAY_MS;
  }
}

function buildOurRunningClearOnDemolish(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  city: CityDoc;
  nowMs: number;
}): RunningClearEffects {
  const ourRef: RunningPortRef = { pairId: params.pairId, kind: params.kind, side: params.side };
  if (!isSameRunningPortRef(params.city.running_port, ourRef)) return EMPTY_RUNNING_CLEAR;
  return {
    resolveLineHeadMail: {
      mailId: makeLineHeadMailId(params.pairId, params.side, params.kind),
      cityId: params.city.id,
      nowMs: params.nowMs,
    },
    runningPortUpdate: {
      targetCityId: params.city.id,
      expectedRunningPort: params.city.running_port,
      nextRunningPort: null,
    },
    promoteCityId: params.city.id,
  };
}

function clearNoRequestAfterDemolish(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  ourPrevHead: BorderPortHead;
  nextPair: BorderPairDoc;
  port: BorderPortDoc;
  city: CityDoc;
  neighborCleared: RunningClearEffects;
  noticeMail: BorderSideEffects['noticeMail'];
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, ourPrevHead, nextPair, port, city, neighborCleared, noticeMail } =
    params;
  const ourDoc = getSideDoc(port, side);
  const otherDoc = getSideDoc(port, otherSideOf(side));
  clearSideDeadlineFields(ourDoc);
  applyUnclaimedStubCooldown(ourPrevHead, ourDoc, otherDoc, params.nowMs);

  const ourCleared = buildOurRunningClearOnDemolish({
    pairId,
    kind,
    side,
    city,
    nowMs: params.nowMs,
  });
  if (shouldPrunePortDoc(port, params.nowMs)) Reflect.deleteProperty(nextPair.ports, kind);

  const runningUpdates = mergeTwoRunningUpdates(
    neighborCleared.runningPortUpdate,
    ourCleared.runningPortUpdate,
  );
  return {
    lineHeadMail: null,
    resolveLineHeadMail: neighborCleared.resolveLineHeadMail ?? ourCleared.resolveLineHeadMail,
    noticeMail,
    ...runningUpdates,
    promoteCityId: neighborCleared.promoteCityId ?? ourCleared.promoteCityId,
    secondaryPromoteCityId:
      neighborCleared.promoteCityId && ourCleared.promoteCityId ? ourCleared.promoteCityId : null,
  };
}

function buildDemolishNoticeMail(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  cell: number;
  neighborEdge: EdgeDirection | null;
  city: CityDoc;
  neighborCity: CityDoc | null;
  noticeSuffix: string;
  nowMs: number;
}): BorderSideEffects['noticeMail'] {
  const { pairId, kind, side, cell, neighborEdge, city, neighborCity, noticeSuffix, nowMs } =
    params;
  if (neighborCity?.status !== 'active') return null;
  return {
    mail: buildNoticeMail({
      id: `neighbor_removed_${pairId}_${side}_${kind}_${noticeSuffix}`,
      recipientCity: neighborCity,
      kind: 'neighbor_removed',
      payload: {
        pairId,
        kind,
        cell,
        cityId: city.id,
        ...(neighborEdge ? { edge: neighborEdge } : {}),
      },
      nowMs,
    }),
    recipientCityId: neighborCity.id,
  };
}

function startOurDeadlineAfterDemolish(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  ourDoc: BorderPortSideDoc;
  otherDoc: BorderPortSideDoc;
  city: CityDoc;
  neighborCleared: RunningClearEffects;
  noticeMail: BorderSideEffects['noticeMail'];
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, port, ourDoc, otherDoc, city, neighborCleared, noticeMail, nowMs } =
    params;
  ourDoc.since = Math.max(nowMs, resolveSideHeadReadyAt(otherDoc) ?? 0);
  const started = startSideDeadlineIfReady({
    pairId,
    kind,
    targetSide: side,
    cell: port.cell,
    targetDoc: ourDoc,
    requesterDoc: otherDoc,
    targetCity: city,
    nowMs,
  });
  return {
    lineHeadMail: started.lineHeadMail,
    resolveLineHeadMail: neighborCleared.resolveLineHeadMail,
    noticeMail,
    ...mergeTwoRunningUpdates(started.runningPortUpdate, neighborCleared.runningPortUpdate),
    promoteCityId: neighborCleared.promoteCityId,
    secondaryPromoteCityId: null,
  };
}

function preserveExistingDeadlineAfterDemolish(
  neighborCleared: RunningClearEffects,
): BorderSideEffects {
  return {
    lineHeadMail: null,
    resolveLineHeadMail: neighborCleared.resolveLineHeadMail,
    noticeMail: null,
    runningPortUpdate: neighborCleared.runningPortUpdate,
    secondaryRunningPortUpdate: null,
    promoteCityId: neighborCleared.promoteCityId,
    secondaryPromoteCityId: null,
  };
}

function resolveDemolishFollowup(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  ourPrevHead: BorderPortHead;
  ourPrevState: BorderPortSideState;
  nextPair: BorderPairDoc;
  port: BorderPortDoc;
  ourDoc: BorderPortSideDoc;
  otherDoc: BorderPortSideDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  neighborCleared: RunningClearEffects;
  noticeMail: BorderSideEffects['noticeMail'];
  nowMs: number;
}): BorderSideEffects {
  const neighborRequestsUs = isNeighborRequestingUs({
    hasNeighborCity: params.neighborCity?.status === 'active',
    neighborHead: params.otherDoc.head,
    everConnected: Boolean(params.port.ever_connected),
  });
  if (!neighborRequestsUs) return clearNoRequestAfterDemolish(params);
  if (UNCONNECTED_DEADLINE_STATES.has(params.ourPrevState)) {
    return preserveExistingDeadlineAfterDemolish(params.neighborCleared);
  }
  return startOurDeadlineAfterDemolish(params);
}

function unfreezeFrozenSideOnDemolish(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  nextPair: BorderPairDoc;
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderSideEffects {
  const unfrozen = applyPortSideUnfrozen({
    pairId: params.pairId,
    kind: params.kind,
    side: params.side,
    port: params.port,
    city: params.city,
    neighborCity: params.neighborCity,
    nowMs: params.nowMs,
    clearHead: true,
  });
  if (shouldPrunePortDoc(params.port, params.nowMs)) {
    Reflect.deleteProperty(params.nextPair.ports, params.kind);
  }
  return unfrozen.effects;
}

function applyNonFrozenDemolishToPair(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  nextPair: BorderPairDoc;
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  neighborEdge: EdgeDirection | null;
  noticeSuffix: string;
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, nextPair, port, city, neighborCity, neighborEdge, noticeSuffix } =
    params;
  const ourDoc = getSideDoc(port, side);
  const otherSide = otherSideOf(side);
  const otherDoc = getSideDoc(port, otherSide);
  const ourPrevHead = ourDoc.head;
  const ourPrevState: BorderPortSideState = ourDoc.state ?? 'none';
  clearSideHeadFields(ourDoc);
  if (otherDoc.state === 'frozen' || otherDoc.connect_construction != null) {
    port.ever_connected = true;
  }

  const neighborCleared = clearOtherSideDeadlineOnDemolish({
    pairId,
    kind,
    otherSide,
    otherDoc,
    neighborCity,
    nowMs: params.nowMs,
  });
  const noticeMail = buildDemolishNoticeMail({
    pairId,
    kind,
    side,
    cell: port.cell,
    neighborEdge,
    city,
    neighborCity,
    noticeSuffix,
    nowMs: params.nowMs,
  });
  return resolveDemolishFollowup({
    ...params,
    ourPrevHead,
    ourPrevState,
    nextPair,
    ourDoc,
    otherDoc,
    neighborCleared,
    noticeMail,
  });
}

/**
 * 统一的边界段拆除清理逻辑（供 `demolish_border` 与同步重判检测到物理拆除干线共用）：
 * - 冻结态拆除一律走解冻恢复剩期，绝不清空 `remaining` 重发 7 天期限；
 * - 未接通且已有倒计时/等待态（如 G2d 孤立设施）拆除只清线头，绝不覆写既有 `deadline`/`state`；
 * - 其余情形清理本侧线头、按需写入 3 天冷却、清理未接线邻居的期限/线头信/`running_port` 并补发通知信。
 */
export function applyBorderSideDemolishToPair(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  nextPair: BorderPairDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  neighborEdge: EdgeDirection | null;
  noticeSuffix: string;
  nowMs: number;
}): BorderSideEffects {
  const port = params.nextPair.ports[params.kind];
  if (!port) return EMPTY_BORDER_EFFECTS;
  const ourDoc = getSideDoc(port, params.side);
  if (ourDoc.state === 'frozen') {
    return unfreezeFrozenSideOnDemolish({ ...params, port });
  }
  return applyNonFrozenDemolishToPair({ ...params, port });
}
