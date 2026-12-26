export type {
  CreateMailResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  JobState,
  MailDoc,
  MailRepository,
  OpsSwitchDoc,
  OpsSwitchRepository,
} from './repository/ops-repository';
export {
  MAIL_RETENTION_MS,
  toMailItem,
  type ListMailsOptions,
  type ListMailsOutcome,
  type MarkMailsReadOutcome,
} from './service/ops-mail';
export {
  createOpsService,
  type InitialCountryOutcome,
  type OpenRegionBatchOutcome,
  type OpsService,
  type OpsServiceDependencies,
  type TickHandlers,
  type TickOptions,
  type TickResult,
} from './service/ops-service';
