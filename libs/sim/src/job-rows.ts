/** 就业分配表的行：同一栋住宅、同一家公司、同一学历的合成一行，按固定顺序排列。 */

import type { JobAssignmentRow } from './codec-sections';
import { floorDiv } from './fixed-math';
import { addToGroup } from './grouping';

/** 按键分好组的行，组里保持原来的先后。 */
export type JobRowGroups = Map<number, JobAssignmentRow[]>;

/** 把还有人的行按 `keyOf` 给的键分组；键是 undefined 的不要。 */
export function groupJobRows(
  rows: readonly JobAssignmentRow[],
  keyOf: (row: JobAssignmentRow) => number | undefined,
): JobRowGroups {
  const groups: JobRowGroups = new Map();
  for (const row of rows) {
    const key = row.count > 0 ? keyOf(row) : undefined;
    if (key !== undefined) addToGroup(groups, key, row);
  }
  return groups;
}

function compareRows(a: JobAssignmentRow, b: JobAssignmentRow): number {
  return a.residentialId - b.residentialId || a.employerId - b.employerId || a.edu - b.edu;
}

/** 把 `row` 的人并进 `target`，坐车比例和通勤时间按人数取平均。 */
function absorbRow(target: JobAssignmentRow, row: JobAssignmentRow): void {
  const total = target.count + row.count;
  target.transitRatioBps = floorDiv(
    target.transitRatioBps * target.count + row.transitRatioBps * row.count,
    total,
  );
  target.commuteMinutes = floorDiv(
    target.commuteMinutes * target.count + row.commuteMinutes * row.count,
    total,
  );
  target.count = total;
}

/**
 * 合并同 `(residentialId, employerId, edu)` 的就业分配行、移除空行并按确定性顺序排序。
 *
 * 表里大部分已经排好，新的行都在末尾，先排序再合并相邻的行最省时间；
 * 排序是稳定的，同样的行仍按原来的先后合并。
 */
export function mergeAndSortJobAssignments(rows: readonly JobAssignmentRow[]): JobAssignmentRow[] {
  const merged: JobAssignmentRow[] = [];
  let last: JobAssignmentRow | undefined;
  for (const row of rows.filter(({ count }) => count > 0).sort(compareRows)) {
    if (last && compareRows(last, row) === 0) {
      absorbRow(last, row);
      continue;
    }
    last = { ...row };
    merged.push(last);
  }
  return merged;
}
