/**
 * 边界接口与邻居汇总只读展示模型选择器（无 Pixi 依赖）。
 *
 * 为 render / ui 层（G1 / G2 / G2a / G2b / G2c / G5 / G6）提供所有状态分类、倒计时文案、
 * 按钮可用性、跨地区口岸标注与主路网淡金光高亮格集合，严禁把业务判定留给绘制或界面层。
 */

import type {
  BorderPairView,
  BorderPortHead,
  BorderPortKind,
  BorderPortSideView,
  BorderPortView,
  BorderPortWaitingReason,
  EdgeDirection,
  ImmediateOpReasonCode,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  ceilDiv,
  checkConnectBorderAllowed,
  type CitySimState,
  computeProtectionDaysLeft,
  findMainRoadComponentsFromState,
  getBorderTileIndex,
  getRequiredConnectLevel,
  isRoadGradeUnlocked,
  type MainRoadComponentsResult,
  RAIL_UNLOCK_LEVEL,
} from '@city-link/sim';
import type { NeighborMapEntry } from './neighbor-loader';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const ORDERED_EDGES: readonly EdgeDirection[] = ['N', 'E', 'S', 'W'];

/** G1 单个边界接口的 9 种界面展示态分类。 */
export type BorderPortDisplayStatus =
  | 'connected'
  | 'outgoing_waiting'
  | 'outgoing_empty'
  | 'outgoing_empty_legacy'
  | 'incoming_running'
  | 'incoming_last_day'
  | 'incoming_waiting'
  | 'incoming_frozen'
  | 'both_unmatched';

/** G2 “去接上”推荐建造工具标识。 */
export type BorderConnectTool = 'two_lane' | 'highway' | 'rail_freight_station' | 'rail_track';

/** G2 / G2a / G2b / G2c “去接上”按钮状态视图模型。 */
export interface BorderConnectButtonState {
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly recommendedTool: BorderConnectTool;
  readonly alternativeTool: BorderConnectTool | null;
  readonly requiredLevel: number;
  readonly disabledReason: ImmediateOpReasonCode | null;
  readonly label: string;
}

/** 单个边界接口供 G1 / G2 / G5 / G6 消费的完整只读展示模型。 */
export interface BorderPortDisplayItem {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly cell: number;
  readonly tileIndex: number;
  readonly displayStatus: BorderPortDisplayStatus;
  readonly countdownText: string;
  readonly shortBadgeText: string;
  readonly isUrgentOrange: boolean;
  readonly isLegacyStub: boolean;
  readonly waitingReason: BorderPortWaitingReason | null;
  /** 开工冻结或对方施工进度（0..1，仅冻结中时有值）。 */
  readonly freezeProgress: number | null;
  readonly connectButton: BorderConnectButtonState;
  readonly showFirstConnectGuide: boolean;
  readonly dailyFreight: number;
  readonly dailyToll: number;
  readonly everConnected: boolean;
  readonly ourSide: BorderPortSideView;
  readonly neighborSide: BorderPortSideView;
  readonly neighborCityId: string | null;
  readonly neighborName: string | null;
  readonly neighborAvatarId: number | null;
}

/** 单条边界（N/E/S/W）的邻居摘要、跨地区口岸标志与接口列表汇总。 */
export interface BorderEdgeSummary {
  readonly edge: EdgeDirection;
  readonly hasNeighborSlot: boolean;
  readonly neighborSlotId: string | null;
  readonly status: 'occupied' | 'empty' | 'none';
  readonly neighborCityId: string | null;
  readonly neighborName: string | null;
  readonly displayName: string;
  readonly neighborAvatarId: number | null;
  readonly neighborProtectedUntil: number | null;
  readonly protectionDaysLeft: number;
  readonly isProtected: boolean;
  readonly isCrossRegion: boolean;
  readonly gatewayId: string | null;
  readonly neighborRegionId: string | null;
  readonly neighborRegionName: string | null;
  readonly ports: readonly BorderPortDisplayItem[];
}

/** 构造边界展示模型所需上下文。 */
export interface BorderDisplayContext {
  readonly nowMs: number;
  readonly cityLevel: number;
  readonly isOnline: boolean;
  readonly hasSeenFirstConnectGuide: boolean;
}

const WAITING_REASON_TEXT: Readonly<Record<BorderPortWaitingReason, string>> = {
  protection: '保护期后',
  level_3: 'Lv3 后',
  level_7: 'Lv7 后',
  queued: '排队中',
  stub_constructing: '施工中',
};

/** 将未开始/排队原因映射为 G1 / G2a / G6 标准中文小签。 */
export function formatWaitingReasonLabel(reason: BorderPortWaitingReason): string {
  return WAITING_REASON_TEXT[reason];
}

function resolveWaitingReason(side: BorderPortSideView): BorderPortWaitingReason {
  if (side.waitingReason) return side.waitingReason;
  return side.state === 'queued' ? 'queued' : 'protection';
}

function isBothSidesUnmatched(port: BorderPortView, neighborCityId: string | null): boolean {
  const { ourSide, neighborSide } = port;
  return (
    neighborCityId !== null &&
    ourSide.head !== 'none' &&
    neighborSide.head !== 'none' &&
    !ourSide.matched &&
    !neighborSide.matched
  );
}

function classifyRunningOrWaitingStatus(
  ourSide: BorderPortSideView,
  nowMs: number,
): BorderPortDisplayStatus | null {
  if (ourSide.state === 'frozen') return 'incoming_frozen';
  if (ourSide.state === 'running') {
    const remainingMs = ourSide.deadline != null ? ourSide.deadline - nowMs : DAY_MS + 1;
    return remainingMs <= DAY_MS ? 'incoming_last_day' : 'incoming_running';
  }
  if (ourSide.state === 'waiting' || ourSide.state === 'queued') return 'incoming_waiting';
  return null;
}

/** 计算单个边界接口的 G1 状态分类（9 种状态完备划分）。 */
export function classifyBorderPortDisplayStatus(
  port: BorderPortView,
  neighborCityId: string | null,
  nowMs: number,
): BorderPortDisplayStatus {
  if (port.ourSide.matched && port.neighborSide.matched) return 'connected';
  const stateBased = classifyRunningOrWaitingStatus(port.ourSide, nowMs);
  if (stateBased) return stateBased;
  if (isBothSidesUnmatched(port, neighborCityId)) return 'both_unmatched';
  if (port.ourSide.head === 'none') return 'incoming_waiting';
  if (neighborCityId === null) {
    return port.everConnected ? 'outgoing_empty_legacy' : 'outgoing_empty';
  }
  return 'outgoing_waiting';
}

export function formatDeadlineSpan(
  deadline: number | null,
  nowMs: number,
): {
  readonly text: string;
  readonly isLastDay: boolean;
} {
  if (deadline === null) return { text: '剩 7 天', isLastDay: false };
  const remainingMs = Math.max(0, deadline - nowMs);
  if (remainingMs <= DAY_MS) {
    const hours = Math.max(1, ceilDiv(remainingMs, HOUR_MS));
    return { text: `剩 ${String(hours)} 小时`, isLastDay: true };
  }
  const days = Math.max(1, ceilDiv(remainingMs, DAY_MS));
  return { text: `剩 ${String(days)} 天`, isLastDay: false };
}

function formatOutgoingWaitingLabel(neighborSide: BorderPortSideView, nowMs: number): string {
  if (neighborSide.state === 'frozen') return '对方施工中';
  if (neighborSide.state === 'running') {
    return `对方${formatDeadlineSpan(neighborSide.deadline, nowMs).text}`;
  }
  if (neighborSide.state === 'queued' || neighborSide.state === 'waiting') {
    return formatWaitingReasonLabel(resolveWaitingReason(neighborSide));
  }
  return '等待对方接上';
}

const STATIC_COUNTDOWN_TEXT: Readonly<
  Partial<
    Record<
      BorderPortDisplayStatus,
      {
        readonly countdownText: string;
        readonly shortBadgeText: string;
        readonly isUrgentOrange: boolean;
      }
    >
  >
> = {
  connected: { countdownText: '已接通', shortBadgeText: '已接通', isUrgentOrange: false },
  incoming_frozen: { countdownText: '期限已冻结', shortBadgeText: '施工中', isUrgentOrange: false },
  outgoing_empty: {
    countdownText: '空白位置，有人入住、过了保护期后算请求',
    shortBadgeText: '对空白',
    isUrgentOrange: false,
  },
  outgoing_empty_legacy: {
    countdownText: '空白位置，有人入住、过了保护期后算请求',
    shortBadgeText: '旧线头',
    isUrgentOrange: false,
  },
  both_unmatched: {
    countdownText: '双方均未接通',
    shortBadgeText: '未接通',
    isUrgentOrange: false,
  },
};

/** 计算单个接口的倒计时 / 状态文案与短角标。 */
export function formatBorderCountdownText(
  displayStatus: BorderPortDisplayStatus,
  port: BorderPortView,
  nowMs: number,
): {
  readonly countdownText: string;
  readonly shortBadgeText: string;
  readonly isUrgentOrange: boolean;
} {
  const staticHit = STATIC_COUNTDOWN_TEXT[displayStatus];
  if (staticHit) return staticHit;
  if (displayStatus === 'incoming_running' || displayStatus === 'incoming_last_day') {
    const span = formatDeadlineSpan(port.ourSide.deadline, nowMs);
    return { countdownText: span.text, shortBadgeText: span.text, isUrgentOrange: span.isLastDay };
  }
  if (displayStatus === 'incoming_waiting') {
    const label = formatWaitingReasonLabel(resolveWaitingReason(port.ourSide));
    return { countdownText: label, shortBadgeText: label, isUrgentOrange: false };
  }
  const label = formatOutgoingWaitingLabel(port.neighborSide, nowMs);
  return { countdownText: label, shortBadgeText: '⋯', isUrgentOrange: false };
}

function resolveConnectTools(
  kind: BorderPortKind,
  neighborHead: BorderPortHead,
  cityLevel: number,
): {
  readonly recommendedTool: BorderConnectTool;
  readonly alternativeTool: BorderConnectTool | null;
  readonly requiredLevel: number;
} {
  const requiredLevel = getRequiredConnectLevel(kind, neighborHead);
  if (kind === 'highway') {
    if (neighborHead === 'ramp') {
      return { recommendedTool: 'highway', alternativeTool: null, requiredLevel };
    }
    return {
      recommendedTool: 'two_lane',
      alternativeTool: isRoadGradeUnlocked(cityLevel, 'highway') ? 'highway' : null,
      requiredLevel,
    };
  }
  if (neighborHead === 'freight_station') {
    return { recommendedTool: 'rail_track', alternativeTool: null, requiredLevel };
  }
  return {
    recommendedTool: 'rail_freight_station',
    alternativeTool: cityLevel >= RAIL_UNLOCK_LEVEL ? 'rail_track' : null,
    requiredLevel,
  };
}

export function isIncomingStatus(status: BorderPortDisplayStatus): boolean {
  return (
    status === 'incoming_running' ||
    status === 'incoming_last_day' ||
    status === 'incoming_waiting' ||
    status === 'incoming_frozen' ||
    status === 'both_unmatched'
  );
}

/** 计算 G2 / G2a / G2b / G2c “去接上”按钮状态。 */
export function selectConnectButtonState(params: {
  readonly kind: BorderPortKind;
  readonly port: BorderPortView;
  readonly displayStatus: BorderPortDisplayStatus;
  readonly cityLevel: number;
  readonly isOnline: boolean;
}): BorderConnectButtonState {
  const { kind, port, displayStatus, cityLevel, isOnline } = params;
  const tools = resolveConnectTools(kind, port.neighborSide.head, cityLevel);
  if (
    displayStatus === 'incoming_frozen' ||
    displayStatus === 'connected' ||
    !isIncomingStatus(displayStatus)
  ) {
    return { ...tools, visible: false, enabled: false, disabledReason: null, label: '去接上' };
  }
  if (!isOnline) {
    return {
      ...tools,
      visible: true,
      enabled: false,
      disabledReason: 'OFFLINE_REQUIRED',
      label: '去接上',
    };
  }
  const allowErr = checkConnectBorderAllowed(port.ourSide.state, port.ourSide.waitingReason);
  if (allowErr === 'QUEUED_CANNOT_CONNECT') {
    return { ...tools, visible: true, enabled: false, disabledReason: allowErr, label: '排队中' };
  }
  if (allowErr === 'LEVEL_REQUIRED' || cityLevel < tools.requiredLevel) {
    return {
      ...tools,
      visible: true,
      enabled: false,
      disabledReason: 'LEVEL_REQUIRED',
      label: `Lv${String(tools.requiredLevel)} 解锁`,
    };
  }
  return { ...tools, visible: true, enabled: true, disabledReason: null, label: '去接上' };
}

function resolveFallbackFreezeDurationMs(kind: BorderPortKind): number {
  const sec =
    kind === 'highway'
      ? BALANCE_CONFIG_V1.time.constructionSec.ramp
      : BALANCE_CONFIG_V1.time.constructionSec.railFreightStation;
  return Math.max(1, sec * 1_000);
}

function resolveFreezeStartMs(
  kind: BorderPortKind,
  side: BorderPortSideView,
  connectFinish: number,
): number {
  if (side.headSince !== null && side.headSince < connectFinish) {
    return side.headSince;
  }
  if (
    side.headSince === null &&
    side.since !== null &&
    side.since < connectFinish &&
    connectFinish - side.since <= HOUR_MS
  ) {
    return side.since;
  }
  return connectFinish - resolveFallbackFreezeDurationMs(kind);
}

function estimateFreezeProgress(
  kind: BorderPortKind,
  side: BorderPortSideView,
  nowMs: number,
): number | null {
  if (side.state !== 'frozen' || side.connectFinish === null) return null;
  if (nowMs >= side.connectFinish) return 1;
  const startMs = resolveFreezeStartMs(kind, side, side.connectFinish);
  const total = side.connectFinish - startMs;
  if (total <= 0) return 0;
  const elapsed = Math.max(0, nowMs - startMs);
  return Math.min(1, elapsed / total);
}

/** 将单个 `BorderPortView` 映射为只读展示模型 `BorderPortDisplayItem`。 */
export function selectBorderPortDisplayItem(
  pair: BorderPairView,
  kind: BorderPortKind,
  port: BorderPortView,
  ctx: BorderDisplayContext,
): BorderPortDisplayItem {
  const displayStatus = classifyBorderPortDisplayStatus(port, pair.neighborCityId, ctx.nowMs);
  const text = formatBorderCountdownText(displayStatus, port, ctx.nowMs);
  const connectButton = selectConnectButtonState({
    kind,
    port,
    displayStatus,
    cityLevel: ctx.cityLevel,
    isOnline: ctx.isOnline,
  });
  const waitingReason =
    port.ourSide.state === 'waiting' || port.ourSide.state === 'queued'
      ? resolveWaitingReason(port.ourSide)
      : null;

  return {
    pairId: pair.pairId,
    edge: pair.edge,
    kind,
    cell: port.cell,
    tileIndex: getBorderTileIndex(pair.edge, port.cell),
    displayStatus,
    countdownText: text.countdownText,
    shortBadgeText: text.shortBadgeText,
    isUrgentOrange: text.isUrgentOrange,
    isLegacyStub: displayStatus === 'outgoing_empty_legacy',
    waitingReason,
    freezeProgress: estimateFreezeProgress(kind, port.ourSide, ctx.nowMs),
    connectButton,
    showFirstConnectGuide:
      !ctx.hasSeenFirstConnectGuide && connectButton.visible && connectButton.enabled,
    dailyFreight: port.dailyFreight,
    dailyToll: port.dailyToll,
    everConnected: port.everConnected,
    ourSide: port.ourSide,
    neighborSide: port.neighborSide,
    neighborCityId: pair.neighborCityId,
    neighborName: pair.neighborName,
    neighborAvatarId: pair.neighborAvatarId,
  };
}

function buildEdgePorts(
  pair: BorderPairView | undefined,
  ctx: BorderDisplayContext,
): BorderPortDisplayItem[] {
  if (!pair) return [];
  const items: BorderPortDisplayItem[] = [];
  if (pair.ports.highway) {
    items.push(selectBorderPortDisplayItem(pair, 'highway', pair.ports.highway, ctx));
  }
  if (pair.ports.rail) {
    items.push(selectBorderPortDisplayItem(pair, 'rail', pair.ports.rail, ctx));
  }
  return items;
}

function coalesceNullable<T>(first: T | null | undefined, second: T | null | undefined): T | null {
  return first ?? second ?? null;
}

function readNeighborCityFields(neighbor: NeighborMapEntry | undefined) {
  if (!neighbor) {
    return { slotId: null, cityId: null, name: null, avatarId: null, protectedUntil: null };
  }
  const { city } = neighbor;
  if (!city) {
    return {
      slotId: neighbor.slotId,
      cityId: null,
      name: null,
      avatarId: null,
      protectedUntil: null,
    };
  }
  return {
    slotId: neighbor.slotId,
    cityId: city.cityId,
    name: city.name,
    avatarId: city.avatarId,
    protectedUntil: city.protectedUntil,
  };
}

function resolveEdgeNeighborFields(
  neighbor: NeighborMapEntry | undefined,
  pair: BorderPairView | undefined,
) {
  const nb = readNeighborCityFields(neighbor);
  if (!pair) {
    return {
      neighborSlotId: nb.slotId,
      neighborCityId: nb.cityId,
      neighborName: nb.name,
      neighborAvatarId: nb.avatarId,
      neighborProtectedUntil: nb.protectedUntil,
    };
  }
  return {
    neighborSlotId: pair.neighborSlotId,
    neighborCityId: pair.neighborCityId ?? nb.cityId,
    neighborName: pair.neighborName ?? nb.name,
    neighborAvatarId: pair.neighborAvatarId ?? nb.avatarId,
    neighborProtectedUntil: pair.neighborProtectedUntil ?? nb.protectedUntil,
  };
}

function resolveEdgeGatewayFields(
  neighbor: NeighborMapEntry | undefined,
  pair: BorderPairView | undefined,
) {
  const gatewayId = coalesceNullable(pair?.gatewayId, neighbor?.gatewayId);
  const neighborRegionId = coalesceNullable(pair?.neighborRegionId, neighbor?.regionId);
  const neighborRegionName = coalesceNullable(pair?.neighborRegionName, neighbor?.regionName);
  return {
    isCrossRegion: gatewayId !== null || neighborRegionName !== null,
    gatewayId,
    neighborRegionId,
    neighborRegionName,
  };
}

function resolveEdgeStatusAndDisplayName(
  hasNeighborSlot: boolean,
  neighborCityId: string | null,
  neighborName: string | null,
): { readonly status: BorderEdgeSummary['status']; readonly displayName: string } {
  if (!hasNeighborSlot) return { status: 'none', displayName: '' };
  if (neighborCityId === null) return { status: 'empty', displayName: '空白' };
  return { status: 'occupied', displayName: neighborName ?? '邻居' };
}

function buildSingleEdgeSummary(
  edge: EdgeDirection,
  neighbor: NeighborMapEntry | undefined,
  pair: BorderPairView | undefined,
  ctx: BorderDisplayContext,
): BorderEdgeSummary {
  const nb = resolveEdgeNeighborFields(neighbor, pair);
  const gw = resolveEdgeGatewayFields(neighbor, pair);
  const hasNeighborSlot = Boolean(neighbor ?? pair);
  const { status, displayName } = resolveEdgeStatusAndDisplayName(
    hasNeighborSlot,
    nb.neighborCityId,
    nb.neighborName,
  );
  const protectionDaysLeft =
    nb.neighborCityId !== null
      ? computeProtectionDaysLeft(nb.neighborProtectedUntil, ctx.nowMs)
      : 0;

  return {
    edge,
    hasNeighborSlot,
    ...nb,
    status,
    displayName,
    protectionDaysLeft,
    isProtected: protectionDaysLeft > 0,
    ...gw,
    ports: buildEdgePorts(pair, ctx),
  };
}

/** 汇总 N/E/S/W 四条边界的邻居摘要、跨地区口岸、保护期与边界接口列表（供 G1 直接渲染）。 */
export function selectEdgeSummaries(params: {
  readonly neighbors: readonly NeighborMapEntry[];
  readonly pairs: readonly BorderPairView[];
  readonly context: BorderDisplayContext;
}): readonly BorderEdgeSummary[] {
  const neighborByEdge = new Map(params.neighbors.map((n) => [n.edge, n]));
  const pairByEdge = new Map(params.pairs.map((p) => [p.edge, p]));
  return ORDERED_EDGES.map((edge) =>
    buildSingleEdgeSummary(edge, neighborByEdge.get(edge), pairByEdge.get(edge), params.context),
  );
}

/** 计算当前城市主路网高亮格集合（供 G2 / G2d / D3c 描淡金光渲染）。 */
export function selectMainRoadHighlightTiles(
  state: CitySimState,
  includeConstructingRoads = false,
): MainRoadComponentsResult {
  return findMainRoadComponentsFromState(state, includeConstructingRoads);
}
