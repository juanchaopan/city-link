/**
 * 金标准套件的边界接口与线头规则用例：
 * 5×4 净空裁剪与 6 项前置检查、主片连通与纯穿城走廊、人口换片两连击、
 * 4 时刻期限起点、1 天内再断沿用剩余与首次 7 天、冻结与宽限计算。
 */

import {
  evaluateBorderPortMatch,
  evaluateSplitStrikes,
  isBorderUpgradeNotDemolish,
} from './border-connectivity';
import type {
  BorderBuildingInput,
  BorderFacilityInput,
  BorderPortConnectivityQuery,
  BorderRoadSegmentInput,
} from './border-connectivity';
import {
  checkConnectBorderAllowed,
  computeDeadlineStartAt,
  computeFreezeState,
  computeInitialDeadline,
  computeNextDueAtForPair,
  computeSavedRemainingOnConnect,
  computeUnfreezeDeadline,
  getRequiredConnectLevel,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  resolveCancelStubAction,
} from './border-deadline';
import {
  collectTrunkTilesFromSegments,
  computeAllowedBorderCellRanges,
  computeCooldownDaysLeft,
  evaluateBuildBorderPrecheck,
  extractOrthogonalBorderEntries,
  isNeighborBorderCellClear,
  isOrthogonalBorderEntry,
  oppositeEdge,
} from './border-rules';
import { tileIndexOf } from './terrain-view';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function makeRes(
  anchorX: number,
  anchorY: number,
  doorRoadId: number,
  residents: number,
): BorderBuildingInput {
  return {
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId,
    residentsByEdu: [residents, 0, 0, 0],
    status: 'active',
  };
}

function makeFac(
  id: number,
  subtype: string,
  rect: readonly [number, number, number, number],
): BorderFacilityInput {
  const [anchorX, anchorY, width, depth] = rect;
  return {
    id,
    kind: 'transport_facility',
    subtype,
    anchorX,
    anchorY,
    width,
    depth,
    status: 'active',
  };
}

function runPrecheckCodes(ranges: ReturnType<typeof computeAllowedBorderCellRanges>) {
  const basePrecheck = {
    hasNeighborCity: true,
    neighborProtectedUntil: null,
    ourHead: 'none' as const,
    neighborHead: 'none' as const,
    cooldownUntil: null,
    nowMs: 10 * DAY_MS,
    cell: 30,
    allowedCellRanges: ranges,
    otherKindCell: 20,
    orthogonalEntry: true,
    connectedToMainNet: true,
  };
  return [
    evaluateBuildBorderPrecheck({ ...basePrecheck, hasNeighborCity: false }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, neighborProtectedUntil: 11 * DAY_MS }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, ourHead: 'highway' }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, neighborHead: 'highway' }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, cooldownUntil: 12 * DAY_MS + 1 }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, cell: 25 }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, cell: 40 }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, orthogonalEntry: false }),
    evaluateBuildBorderPrecheck({ ...basePrecheck, connectedToMainNet: false }),
    evaluateBuildBorderPrecheck(basePrecheck),
  ];
}

function runClearanceAndPrecheckSubcase(): Record<string, unknown> {
  const neighborEdge = oppositeEdge('N');
  const neighborObjects = [
    { anchorX: 40, anchorY: 252, width: 2, depth: 2 },
    { anchorX: 90, anchorY: 249, width: 2, depth: 2 },
  ];
  const neighborTrunkTiles = collectTrunkTilesFromSegments(
    [{ grade: 'highway', tiles: [tileIndexOf(60, 251), tileIndexOf(60, 252)] }],
    [{ tiles: [tileIndexOf(110, 255), tileIndexOf(110, 254)] }],
  );
  const ranges = computeAllowedBorderCellRanges({
    neighborEdge,
    edgeBuildableRanges: [
      { start: 0, end: 130 },
      { start: 245, end: 255 },
    ],
    neighborObjects,
    neighborTrunkTiles,
    neighborExistingEdgePortCells: [125],
    otherKindCell: 20,
  });

  const orthoTiles = [tileIndexOf(30, 2), tileIndexOf(30, 1), tileIndexOf(30, 0)];
  const diagTiles = [tileIndexOf(29, 1), tileIndexOf(30, 0)];
  const extracted = extractOrthogonalBorderEntries({
    roads: [
      { grade: 'highway', tiles: orthoTiles },
      { grade: 'highway', tiles: diagTiles },
    ],
    rails: [{ tiles: [tileIndexOf(75, 254), tileIndexOf(75, 255)] }],
  });

  return {
    ranges,
    clearChecks: [37, 38, 43, 44, 56, 57, 63, 64, 90].map((c) =>
      isNeighborBorderCellClear(c, {
        neighborEdge,
        neighborObjects,
        neighborTrunkTiles,
        neighborExistingEdgePortCells: [125],
      }),
    ),
    orthoOk: isOrthogonalBorderEntry('N', 30, orthoTiles),
    diagOk: isOrthogonalBorderEntry('N', 30, diagTiles),
    extracted,
    precheckCodes: runPrecheckCodes(ranges),
    cooldownDays: computeCooldownDaysLeft(12 * DAY_MS + 1, 10 * DAY_MS),
  };
}

function buildConnectivitySampleRoads(): BorderRoadSegmentInput[] {
  return [
    {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(20, 10), tileIndexOf(21, 10), tileIndexOf(22, 10)],
      status: 'active',
    },
    {
      id: 2,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(80, 10), tileIndexOf(81, 10)],
      status: 'active',
    },
    {
      id: 3,
      grade: 'highway',
      elevated: false,
      tiles: Array.from({ length: 11 }, (_, i) => tileIndexOf(20, i)),
      status: 'active',
    },
    {
      id: 4,
      grade: 'highway',
      elevated: false,
      tiles: Array.from({ length: 256 }, (_, y) => tileIndexOf(120, y)),
      status: 'active',
    },
    {
      id: 5,
      grade: 'highway',
      elevated: false,
      tiles: Array.from({ length: 256 }, (_, y) => tileIndexOf(160, y)),
      status: 'active',
    },
  ];
}

function runSplitStrikeChecks() {
  const strikesCompPop = new Map<number, number>([
    [1, 100],
    [2, 121],
  ]);
  const s1 = evaluateSplitStrikes({
    prevMatched: true,
    prevSplitStrikes: 0,
    currentlyMatched: false,
    connectedNormalComponentIds: [1],
    componentPopulation: strikesCompPop,
    maxPopulation: 121,
  });
  const s2 = evaluateSplitStrikes({
    prevMatched: s1.matched,
    prevSplitStrikes: s1.splitStrikes,
    currentlyMatched: false,
    connectedNormalComponentIds: [1],
    componentPopulation: strikesCompPop,
    maxPopulation: 121,
  });
  const sReset = evaluateSplitStrikes({
    prevMatched: true,
    prevSplitStrikes: 1,
    currentlyMatched: false,
    connectedNormalComponentIds: [1],
    componentPopulation: new Map([
      [1, 100],
      [2, 120],
    ]),
    maxPopulation: 120,
  });
  const sDemolish = evaluateSplitStrikes({
    prevMatched: true,
    prevSplitStrikes: 0,
    currentlyMatched: false,
    connectedNormalComponentIds: [],
    componentPopulation: strikesCompPop,
    maxPopulation: 121,
  });
  return [s1, s2, sReset, sDemolish];
}

function makePort(
  pairId: string,
  edge: BorderPortConnectivityQuery['edge'],
  cell: number,
  kind: BorderPortConnectivityQuery['kind'],
  neighborState: readonly [hasHead: boolean, matched: boolean],
): BorderPortConnectivityQuery {
  return {
    pairId,
    edge,
    cell,
    kind,
    neighborHasHead: neighborState[0],
    neighborMatched: neighborState[1],
  };
}

function buildConnectivitySamplePorts(): BorderPortConnectivityQuery[] {
  return [
    makePort('p_main_hw', 'N', 20, 'highway', [true, true]),
    makePort('p_corr_n', 'N', 120, 'highway', [true, true]),
    makePort('p_corr_s', 'S', 120, 'highway', [true, true]),
    makePort('p_iso_n', 'N', 160, 'highway', [true, false]),
    makePort('p_iso_s', 'S', 160, 'highway', [false, false]),
    makePort('p_rail_n', 'N', 22, 'rail', [true, true]),
    makePort('p_rail_small', 'N', 81, 'rail', [true, true]),
  ];
}

function runConnectivityAndCorridorSubcase(): Record<string, unknown> {
  const evalResult = evaluateBorderPortMatch({
    roads: buildConnectivitySampleRoads(),
    rails: [],
    objects: [
      makeFac(10, 'ramp', [20, 9, 1, 1]),
      makeFac(11, 'rail_freight_station', [21, 0, 4, 2]),
      makeFac(12, 'rail_freight_station', [80, 0, 4, 2]),
    ],
    buildings: [makeRes(20, 11, 1, 100), makeRes(80, 11, 2, 40)],
    ports: buildConnectivitySamplePorts(),
  });

  return {
    mainTiles: evalResult.mainRoadComponents.mainComponentTiles,
    ports: evalResult.ports,
    upgrades: [
      isBorderUpgradeNotDemolish('ramp', 'highway'),
      isBorderUpgradeNotDemolish('freight_station', 'rail'),
      isBorderUpgradeNotDemolish('highway', 'highway'),
      isBorderUpgradeNotDemolish('highway', 'ramp'),
      isBorderUpgradeNotDemolish('highway', 'none'),
    ],
    strikes: runSplitStrikeChecks(),
  };
}

function runDeadlineStartsAndInitials() {
  const baseStart = {
    kind: 'rail' as const,
    neighborHead: 'rail' as const,
    since: 10 * DAY_MS,
    neighborHeadSince: 10 * DAY_MS,
    cityCreatedAt: 1 * DAY_MS,
    protectedUntil: 4 * DAY_MS,
    xpLevelAt: [1 * DAY_MS, 2 * DAY_MS, 5 * DAY_MS, 0, 0, 0, 0, 0, 0, 0],
    prevDeadlineClearedAt: 11 * DAY_MS,
    hasOtherRunningPort: false,
    nowMs: 12 * DAY_MS,
  };
  const starts = [
    computeDeadlineStartAt({
      ...baseStart,
      xpLevelAt: [1 * DAY_MS, 2 * DAY_MS, 0, 0, 0, 0, 0, 0, 0, 0],
    }),
    computeDeadlineStartAt({ ...baseStart, kind: 'highway', neighborHead: 'ramp' }),
    computeDeadlineStartAt({ ...baseStart, neighborHeadSince: 13 * DAY_MS }),
    computeDeadlineStartAt({ ...baseStart, protectedUntil: 14 * DAY_MS }),
    computeDeadlineStartAt({ ...baseStart, hasOtherRunningPort: true }),
    computeDeadlineStartAt(baseStart),
  ];
  const deadlines = [
    computeInitialDeadline({
      startAt: 11 * DAY_MS,
      since: 11 * DAY_MS,
      lastMatchedAt: null,
      lastRemaining: null,
    }),
    computeInitialDeadline({
      startAt: 12 * DAY_MS,
      since: 12 * DAY_MS,
      lastMatchedAt: 11 * DAY_MS + 6 * HOUR_MS,
      lastRemaining: 2 * DAY_MS,
    }),
    computeInitialDeadline({
      startAt: 12 * DAY_MS,
      since: 12 * DAY_MS,
      lastMatchedAt: 11 * DAY_MS + 6 * HOUR_MS,
      lastRemaining: null,
    }),
    computeInitialDeadline({
      startAt: 13 * DAY_MS,
      since: 13 * DAY_MS,
      lastMatchedAt: 11 * DAY_MS,
      lastRemaining: 2 * DAY_MS,
    }),
  ];
  return { starts, deadlines };
}

function runFreezeAndDueSubcase() {
  const freeze = computeFreezeState({
    currentState: 'running',
    deadline: 18 * DAY_MS,
    connectFinish: 15 * DAY_MS + 600_000,
    nowMs: 15 * DAY_MS,
  });
  const pairDue = computeNextDueAtForPair({
    highway: {
      sideA: { state: 'running', deadline: 18 * DAY_MS, freezeUntil: null, connectFinish: null },
      sideB: {
        state: 'frozen',
        deadline: null,
        freezeUntil: freeze.freezeUntil,
        connectFinish: 15 * DAY_MS + 600_000,
      },
    },
    rail: {
      sideA: {
        state: 'waiting',
        deadline: null,
        freezeUntil: null,
        connectFinish: null,
        waitingNextKnownAt: 14 * DAY_MS,
      },
      sideB: { state: 'connected', deadline: null, freezeUntil: null, connectFinish: null },
    },
  });
  return {
    freeze,
    savedRem: computeSavedRemainingOnConnect('frozen', null, freeze.remaining, 15 * DAY_MS),
    restored: computeUnfreezeDeadline(freeze.remaining, 16 * DAY_MS),
    graceChecks: [
      isDeadlineExpiredAfterGrace(18 * DAY_MS, 18 * DAY_MS + HOUR_MS - 1),
      isDeadlineExpiredAfterGrace(18 * DAY_MS, 18 * DAY_MS + HOUR_MS),
    ],
    pairDue,
  };
}

function runDeadlineStateMachineSubcase(): Record<string, unknown> {
  return {
    reqLevels: [
      getRequiredConnectLevel('highway', 'highway'),
      getRequiredConnectLevel('highway', 'ramp'),
      getRequiredConnectLevel('rail', 'rail'),
      getRequiredConnectLevel('rail', 'freight_station'),
    ],
    requesting: [
      isNeighborRequestingUs({
        hasNeighborCity: false,
        neighborHead: 'highway',
        everConnected: true,
      }),
      isNeighborRequestingUs({
        hasNeighborCity: true,
        neighborHead: 'highway',
        everConnected: false,
      }),
      isNeighborRequestingUs({ hasNeighborCity: true, neighborHead: 'ramp', everConnected: false }),
      isNeighborRequestingUs({ hasNeighborCity: true, neighborHead: 'ramp', everConnected: true }),
    ],
    ...runDeadlineStartsAndInitials(),
    ...runFreezeAndDueSubcase(),
    cancelActions: [
      resolveCancelStubAction({ head: 'none', connectConstruction: null }),
      resolveCancelStubAction({ head: 'none', connectConstruction: 42 }),
      resolveCancelStubAction({ head: 'ramp', connectConstruction: null }),
    ],
    connectChecks: [
      checkConnectBorderAllowed('running', null),
      checkConnectBorderAllowed('waiting', 'protection'),
      checkConnectBorderAllowed('waiting', 'level_3'),
      checkConnectBorderAllowed('waiting', 'level_7'),
      checkConnectBorderAllowed('queued', 'queued'),
    ],
  };
}

/** 运行边界接口共用规则与期限状态机跨引擎金标准用例。 */
export function runGoldenBorderScenario(): Record<string, unknown> {
  return {
    clearanceAndPrecheck: runClearanceAndPrecheckSubcase(),
    connectivityAndCorridor: runConnectivityAndCorridorSubcase(),
    deadlineStateMachine: runDeadlineStateMachineSubcase(),
  };
}
