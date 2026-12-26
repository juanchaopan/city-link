export type {
  CreateMailResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  JobState,
  MailDoc,
  MailRepository,
  NotifyQuotaDoc,
  NotifyQuotaRepository,
  OpsSwitchDoc,
  OpsSwitchRepository,
  SubscribeMessageSendInput,
  SubscribeMessageSendResult,
  WeChatSubscribeSender,
} from './repository/ops-repository';
export { MAIL_RETENTION_MS, toMailItem, type ListMailsOptions } from './service/ops-mail';
export {
  parsePauseBorderDeadlinesSwitch,
  resolveBorderNotifyTargetDay,
  type BankruptDeadlineNotifyCandidate,
  type BorderDeadlineNotifyCandidate,
  type HourlyNotificationOutcome,
  type HourlyNotificationWork,
  type PauseBorderDeadlinesState,
  type ProtectionEndingCandidate,
} from './service/ops-notify';
export {
  createOpsService,
  type BorderDeadlinesTickInput,
  type BorderDeadlinesTickOutcome,
  type InitialCountryOutcome,
  type OpenRegionBatchOutcome,
  type OpsService,
  type OpsServiceDependencies,
  type TickHandlers,
  type TickOptions,
  type TickResult,
} from './service/ops-service';
