import { describe, expect, it } from 'vitest';
import type { JobAssignmentRow } from './codec-sections';
import { mergeAndSortJobAssignments } from './job-rows';

const row = (
  residentialId: number,
  employerId: number,
  edu: number,
  count: number,
  commuteMinutes = 10,
): JobAssignmentRow => ({
  residentialId,
  employerId,
  edu,
  count,
  transitRatioBps: 0,
  commuteMinutes,
});

describe('mergeAndSortJobAssignments', () => {
  it('同样的行按人数合并通勤时间，去掉空行，再按住宅、公司、学历排序', () => {
    const rows = [row(2, 5, 0, 10), row(1, 9, 1, 4), row(1, 9, 0, 3), row(3, 1, 0, 0)];
    const input = [...rows, row(2, 5, 0, 30, 30)];
    const merged = mergeAndSortJobAssignments(input);
    expect(merged).toEqual([row(1, 9, 0, 3), row(1, 9, 1, 4), row(2, 5, 0, 40, 25)]);
    expect(input[0]).toEqual(row(2, 5, 0, 10));
  });
});
