import { describe, expect, it } from 'vitest';
import {
  BORDER_CHECK_DEPTH,
  BORDER_CHECK_HALF_WIDTH,
  BORDER_DRAG_TRIGGER_DIST,
  BORDER_TRUNK_BUFFER,
  collectTrunkTilesFromSegments,
  computeAllowedBorderCellRanges,
  computeCooldownDaysLeft,
  computeProtectionDaysLeft,
  evaluateBuildBorderPrecheck,
  evaluateEdgeLevelBorderBlock,
  extractOrthogonalBorderEntries,
  extractOrthogonalBorderEntriesFromTiles,
  getBorderClearanceRect,
  getBorderInwardTileCoord,
  getBorderTileCoord,
  isCellInBorderRanges,
  isNeighborBorderCellClear,
  isOrthogonalBorderEntry,
  isValidBorderCell,
  MAX_BORDER_CELL,
  mergeBorderCellRanges,
  MIN_BORDER_CELL,
  oppositeEdge,
} from './border-rules';
import { tileIndexOf } from './terrain-view';

const DAY_MS = 86_400_000;

describe('border-rules: 几何常量、坐标与四角禁止', () => {
  it('导出约定的边界几何常量与对边映射', () => {
    expect(MIN_BORDER_CELL).toBe(4);
    expect(MAX_BORDER_CELL).toBe(251);
    expect(BORDER_CHECK_DEPTH).toBe(4);
    expect(BORDER_CHECK_HALF_WIDTH).toBe(2);
    expect(BORDER_TRUNK_BUFFER).toBe(1);
    expect(BORDER_DRAG_TRIGGER_DIST).toBe(8);

    expect(oppositeEdge('N')).toBe('S');
    expect(oppositeEdge('S')).toBe('N');
    expect(oppositeEdge('W')).toBe('E');
    expect(oppositeEdge('E')).toBe('W');
  });

  it('精确计算四边边界格坐标、向内格坐标与 5×4/7×5 净空矩形', () => {
    expect(getBorderTileCoord('N', 50)).toEqual({ x: 50, y: 0 });
    expect(getBorderTileCoord('S', 50)).toEqual({ x: 50, y: 255 });
    expect(getBorderTileCoord('W', 50)).toEqual({ x: 0, y: 50 });
    expect(getBorderTileCoord('E', 50)).toEqual({ x: 255, y: 50 });

    expect(getBorderInwardTileCoord('N', 50)).toEqual({ x: 50, y: 1 });
    expect(getBorderInwardTileCoord('S', 50)).toEqual({ x: 50, y: 254 });
    expect(getBorderInwardTileCoord('W', 50)).toEqual({ x: 1, y: 50 });
    expect(getBorderInwardTileCoord('E', 50)).toEqual({ x: 254, y: 50 });

    expect(getBorderClearanceRect('N', 50, 0)).toEqual({
      anchorX: 48,
      anchorY: 0,
      width: 5,
      depth: 4,
    });
    expect(getBorderClearanceRect('S', 50, 0)).toEqual({
      anchorX: 48,
      anchorY: 252,
      width: 5,
      depth: 4,
    });
    expect(getBorderClearanceRect('W', 50, 0)).toEqual({
      anchorX: 0,
      anchorY: 48,
      width: 4,
      depth: 5,
    });
    expect(getBorderClearanceRect('E', 50, 0)).toEqual({
      anchorX: 252,
      anchorY: 48,
      width: 4,
      depth: 5,
    });
    expect(getBorderClearanceRect('S', 50, 1)).toEqual({
      anchorX: 47,
      anchorY: 251,
      width: 7,
      depth: 5,
    });
  });

  it('严格限制 cell ∈ [4, 251] 且必须为整数，避开四角 4 格', () => {
    expect(isValidBorderCell(4)).toBe(true);
    expect(isValidBorderCell(251)).toBe(true);
    expect(isValidBorderCell(3)).toBe(false);
    expect(isValidBorderCell(0)).toBe(false);
    expect(isValidBorderCell(252)).toBe(false);
    expect(isValidBorderCell(255)).toBe(false);
    expect(isValidBorderCell(10.5)).toBe(false);
    expect(isValidBorderCell(-1)).toBe(false);
  });
});

describe('border-rules: 正交接入与贴边提取', () => {
  it('四条边正交进入（双向）通过，斜着顶边、平行贴边、单格与四角格全部拒绝', () => {
    expect(
      isOrthogonalBorderEntry('N', 20, [
        tileIndexOf(20, 2),
        tileIndexOf(20, 1),
        tileIndexOf(20, 0),
      ]),
    ).toBe(true);
    expect(
      isOrthogonalBorderEntry('N', 20, [
        tileIndexOf(20, 0),
        tileIndexOf(20, 1),
        tileIndexOf(20, 2),
      ]),
    ).toBe(true);
    expect(isOrthogonalBorderEntry('S', 30, [tileIndexOf(30, 254), tileIndexOf(30, 255)])).toBe(
      true,
    );
    expect(isOrthogonalBorderEntry('W', 40, [tileIndexOf(1, 40), tileIndexOf(0, 40)])).toBe(true);
    expect(isOrthogonalBorderEntry('E', 50, [tileIndexOf(254, 50), tileIndexOf(255, 50)])).toBe(
      true,
    );

    // 斜向顶到边界
    expect(isOrthogonalBorderEntry('N', 20, [tileIndexOf(19, 1), tileIndexOf(20, 0)])).toBe(false);
    expect(isOrthogonalBorderEntry('S', 30, [tileIndexOf(31, 254), tileIndexOf(30, 255)])).toBe(
      false,
    );
    expect(isOrthogonalBorderEntry('W', 40, [tileIndexOf(1, 41), tileIndexOf(0, 40)])).toBe(false);
    expect(isOrthogonalBorderEntry('E', 50, [tileIndexOf(254, 49), tileIndexOf(255, 50)])).toBe(
      false,
    );

    // 沿边平行贴行或转折贴边
    expect(
      isOrthogonalBorderEntry('N', 20, [
        tileIndexOf(19, 0),
        tileIndexOf(20, 0),
        tileIndexOf(21, 0),
      ]),
    ).toBe(false);
    expect(
      isOrthogonalBorderEntry('N', 20, [
        tileIndexOf(20, 1),
        tileIndexOf(20, 0),
        tileIndexOf(21, 0),
      ]),
    ).toBe(false);

    // 单格与四角区域
    expect(isOrthogonalBorderEntry('N', 20, [tileIndexOf(20, 0)])).toBe(false);
    expect(isOrthogonalBorderEntry('N', 3, [tileIndexOf(3, 1), tileIndexOf(3, 0)])).toBe(false);
  });

  it('从道路段（仅高速）与铁路段中提取去重且有序的正交贴边入口', () => {
    const entries = extractOrthogonalBorderEntries({
      roads: [
        { grade: 'two_lane', tiles: [tileIndexOf(10, 1), tileIndexOf(10, 0)] },
        { grade: 'highway', tiles: [tileIndexOf(40, 254), tileIndexOf(40, 255)] },
        { grade: 'highway', tiles: [tileIndexOf(19, 1), tileIndexOf(20, 0)] },
        { grade: 'highway', tiles: [tileIndexOf(20, 1), tileIndexOf(20, 0)] },
        { grade: 'highway', tiles: [tileIndexOf(20, 0), tileIndexOf(20, 1)] },
      ],
      rails: [
        { tiles: [tileIndexOf(254, 60), tileIndexOf(255, 60)] },
        { tiles: [tileIndexOf(1, 30), tileIndexOf(0, 30)] },
      ],
    });

    expect(entries).toEqual([
      { kind: 'highway', edge: 'N', cell: 20, tileIndex: tileIndexOf(20, 0) },
      { kind: 'highway', edge: 'S', cell: 40, tileIndex: tileIndexOf(40, 255) },
      { kind: 'rail', edge: 'E', cell: 60, tileIndex: tileIndexOf(255, 60) },
      { kind: 'rail', edge: 'W', cell: 30, tileIndex: tileIndexOf(0, 30) },
    ]);
    expect(extractOrthogonalBorderEntriesFromTiles([tileIndexOf(10, 0)])).toEqual([]);
  });
});

describe('border-rules: 5×4 净空、1 格干线缓冲与可建格区间计算', () => {
  it('覆盖四边裁剪、8 格异种间距、设施 5×4 占用、干线 1 格缓冲与已有接口冲突，并与单格检查逐格等价', () => {
    const neighborEdge = oppositeEdge('N'); // S (y = 255)
    const neighborObjects = [
      // 深度 3 (y=252) 处 2×2 设施：x∈[40,41], y∈[252,253] → 阻挡 cell ∈ [38, 43]
      { anchorX: 40, anchorY: 252, width: 2, depth: 2 },
      // 深度 4 (y=250..251) 处设施：完全在 5×4 外，不应阻挡！
      { anchorX: 80, anchorY: 250, width: 2, depth: 2 },
    ];
    const neighborTrunkTiles = collectTrunkTilesFromSegments(
      // y=251 为深度 4（在 5×4 外扩 1 格缓冲内）→ 阻挡 cell ∈ [57, 63]
      // y=250 为深度 5（在缓冲外）→ 不阻挡
      [{ grade: 'highway', tiles: [tileIndexOf(60, 251), tileIndexOf(100, 250)] }],
      // 铁路在 y=254（深度 1）→ 阻挡 cell ∈ [117, 123]
      [{ tiles: [tileIndexOf(120, 254)] }],
    );
    const input = {
      neighborEdge,
      edgeBuildableRanges: [
        { start: 0, end: 150 },
        { start: 248, end: 255 },
      ],
      neighborObjects,
      neighborTrunkTiles,
      neighborExistingEdgePortCells: [140],
      otherKindCell: 20, // 阻挡 [13, 27]
    };

    const ranges = computeAllowedBorderCellRanges(input);
    expect(ranges).toEqual([
      { start: 4, end: 12 },
      { start: 28, end: 37 },
      { start: 44, end: 56 },
      { start: 64, end: 116 },
      { start: 124, end: 136 },
      { start: 144, end: 150 },
      { start: 248, end: 251 },
    ]);

    // 校验 0..255 全格与单格检查 + 8 格间距 + edge_buildable 完全一致
    for (let c = 0; c <= 255; c++) {
      const inRange = isCellInBorderRanges(c, ranges);
      const expected =
        isValidBorderCell(c) &&
        isCellInBorderRanges(c, input.edgeBuildableRanges) &&
        Math.abs(c - 20) >= 8 &&
        isNeighborBorderCellClear(c, input);
      expect(inRange).toBe(expected);
    }
  });

  it('在 E/W 边上同样精确处理设施 5×4 与干线 1 格缓冲', () => {
    const westRanges = computeAllowedBorderCellRanges({
      neighborEdge: 'W',
      edgeBuildableRanges: [{ start: 10, end: 40 }],
      neighborObjects: [{ anchorX: 3, anchorY: 20, width: 2, depth: 2 }], // x=3 触及深度 3 → 阻挡 y ∈ [18, 23]
      neighborTrunkTiles: [tileIndexOf(4, 30)], // x=4 深度 4 在缓冲内 → 阻挡 y ∈ [27, 33]
    });
    expect(westRanges).toEqual([
      { start: 10, end: 17 },
      { start: 24, end: 26 },
      { start: 34, end: 40 },
    ]);

    const eastRanges = computeAllowedBorderCellRanges({
      neighborEdge: 'E',
      edgeBuildableRanges: [{ start: 10, end: 40 }],
      neighborObjects: [{ anchorX: 251, anchorY: 20, width: 1, depth: 2 }], // x=251 深度 4 → 不阻挡设施检查
      neighborTrunkTiles: [tileIndexOf(251, 30)], // x=251 深度 4 → 干线缓冲阻挡 [27, 33]
    });
    expect(eastRanges).toEqual([
      { start: 10, end: 26 },
      { start: 34, end: 40 },
    ]);
  });

  it('合并相邻和重叠闭区间并过滤非法区间', () => {
    expect(
      mergeBorderCellRanges([
        { start: 20, end: 30 },
        { start: 10, end: 15 },
        { start: 16, end: 22 },
        { start: 50, end: 40 },
      ]),
    ).toEqual([{ start: 10, end: 30 }]);
  });
});

describe('border-rules: 6 项修到边界前置检查与冷却/保护期天数', () => {
  const baseInput = {
    hasNeighborCity: true,
    neighborProtectedUntil: null as number | null,
    ourHead: 'none' as const,
    neighborHead: 'none' as const,
    cooldownUntil: null as number | null,
    nowMs: 10 * DAY_MS,
    cell: 60,
    allowedCellRanges: [
      { start: 10, end: 37 },
      { start: 53, end: 100 },
    ],
    otherKindCell: 45,
    orthogonalEntry: true,
    connectedToMainNet: true,
  };

  it('按优先级依次返回 6 项拒绝码并在全部满足时返回 null', () => {
    expect(evaluateBuildBorderPrecheck({ ...baseInput, hasNeighborCity: false })).toBe(
      'EMPTY_SLOT',
    );
    expect(
      evaluateBuildBorderPrecheck({
        ...baseInput,
        neighborProtectedUntil: 10 * DAY_MS + 1,
      }),
    ).toBe('NEIGHBOR_PROTECTED');
    expect(
      evaluateBuildBorderPrecheck({
        ...baseInput,
        neighborProtectedUntil: 10 * DAY_MS, // 刚好到期，允许
      }),
    ).toBeNull();
    expect(evaluateBuildBorderPrecheck({ ...baseInput, ourHead: 'highway' })).toBe(
      'ALREADY_EXISTS',
    );
    expect(evaluateBuildBorderPrecheck({ ...baseInput, neighborHead: 'highway' })).toBe(
      'TAKEN_BY_NEIGHBOR',
    );
    expect(
      evaluateBuildBorderPrecheck({
        ...baseInput,
        cooldownUntil: 10 * DAY_MS + 1,
      }),
    ).toBe('COOLDOWN');
    expect(evaluateBuildBorderPrecheck({ ...baseInput, cell: 3 })).toBe('CELL_UNBUILDABLE');
    // 与 otherKindCell=45 距离 3 < 8 → 优先返回 TOO_CLOSE 而非 CELL_UNBUILDABLE
    expect(evaluateBuildBorderPrecheck({ ...baseInput, cell: 48 })).toBe('TOO_CLOSE');
    // 距离刚好 8 (53 - 45 = 8) → 允许
    expect(evaluateBuildBorderPrecheck({ ...baseInput, cell: 53 })).toBeNull();
    // 不在 allowedCellRanges
    expect(evaluateBuildBorderPrecheck({ ...baseInput, cell: 120 })).toBe('CELL_UNBUILDABLE');
    // 非正交接入
    expect(evaluateBuildBorderPrecheck({ ...baseInput, orthogonalEntry: false })).toBe(
      'CELL_UNBUILDABLE',
    );
    // 未连到主路网
    expect(evaluateBuildBorderPrecheck({ ...baseInput, connectedToMainNet: false })).toBe(
      'NOT_CONNECTED_MAIN_NET',
    );
    // 全部通过
    expect(evaluateBuildBorderPrecheck(baseInput)).toBeNull();
  });

  it('整边前置检查与剩余天数向上取整计算精确无浮点误差', () => {
    expect(evaluateEdgeLevelBorderBlock({ ...baseInput, cooldownUntil: 13 * DAY_MS })).toBe(
      'COOLDOWN',
    );
    expect(computeCooldownDaysLeft(null, 10 * DAY_MS)).toBe(0);
    expect(computeCooldownDaysLeft(10 * DAY_MS, 10 * DAY_MS)).toBe(0);
    expect(computeCooldownDaysLeft(10 * DAY_MS + 1, 10 * DAY_MS)).toBe(1);
    expect(computeCooldownDaysLeft(11 * DAY_MS, 10 * DAY_MS)).toBe(1);
    expect(computeCooldownDaysLeft(11 * DAY_MS + 1, 10 * DAY_MS)).toBe(2);
    expect(computeProtectionDaysLeft(13 * DAY_MS, 10 * DAY_MS)).toBe(3);
  });
});
