import type { MailCategory, MailKind } from '@city-link/protocol';

/** 兼容旧版 `action_required` 分类并归一化为协议 `MailCategory`。 */
export function normalizeMailCategory(raw: MailCategory | 'action_required'): MailCategory {
  return raw === 'action_required' ? 'pending' : raw;
}

/** 兼容旧版 `border_port_deadline` 类型并归一化为协议 `MailKind`。 */
export function normalizeMailKind(raw: string): MailKind {
  return (raw === 'border_port_deadline' ? 'border_stub' : raw) as MailKind;
}

/**
 * 判断站内信是否已到期：未解决的待处理信（`pending` / 旧版 `action_required`）永不过期，
 * 其余信件在 `expires_at !== null && expires_at <= nowMs` 时视为过期。
 */
export function isMailDocExpired(
  doc: {
    readonly category: MailCategory | 'action_required';
    readonly resolved_at: number | null;
    readonly expires_at: number | null;
  },
  nowMs: number,
): boolean {
  if (normalizeMailCategory(doc.category) === 'pending' && doc.resolved_at === null) {
    return false;
  }
  return doc.expires_at !== null && doc.expires_at <= nowMs;
}
