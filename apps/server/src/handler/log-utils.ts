const SAFE_LOG_ACTION_PATTERN = /^[a-zA-Z0-9._-]{1,48}$/;

/** 过滤请求中的 action 名称，防止不可信字符污染结构化日志。 */
export function toSafeLogAction(rawAction: string): string {
  return SAFE_LOG_ACTION_PATTERN.test(rawAction) ? rawAction : 'unknown';
}
