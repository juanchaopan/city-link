import type { OpsFailedJobItem, OpsJobSummary } from '@city-link/protocol';
import type { JobDoc } from '../modules/ops/repository/ops-repository';

const MAX_FAILED_JOBS_IN_SUMMARY = 20;

/** 汇总 job_queue 运行统计与最近失败任务列表（内存与云开发双适配器共用，避免重复统计逻辑）。 */
export function summarizeJobDocs(
  jobs: readonly Pick<
    JobDoc,
    'id' | 'kind' | 'key' | 'state' | 'retries' | 'step' | 'updated_at'
  >[],
): OpsJobSummary {
  let pendingCount = 0;
  let runningCount = 0;
  let failedCount = 0;
  let retryingCount = 0;
  const failedItems: OpsFailedJobItem[] = [];

  for (const job of jobs) {
    if (job.state === 'pending') {
      pendingCount += 1;
      if (job.retries > 0) retryingCount += 1;
    } else if (job.state === 'running') {
      runningCount += 1;
      if (job.retries > 0) retryingCount += 1;
    } else if (job.state === 'failed') {
      failedCount += 1;
      failedItems.push({
        id: job.id,
        kind: job.kind,
        key: job.key,
        retries: job.retries,
        step: job.step,
        updatedAt: job.updated_at,
      });
    }
  }

  failedItems.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    pendingCount,
    runningCount,
    failedCount,
    retryingCount,
    failedJobs: failedItems.slice(0, MAX_FAILED_JOBS_IN_SUMMARY),
  };
}
