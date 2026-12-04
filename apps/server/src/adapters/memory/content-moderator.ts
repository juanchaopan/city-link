import type {
  ContentModerator,
  ModerationOutcome,
} from '../../modules/identity/repository/identity-repository';

/** 内存后端内置测试敏感词表。 */
export const DEFAULT_BLOCKED_WORDS: readonly string[] = ['违规测试名', '违禁词', '敏感测试'];

export type MemoryModeratorMode = 'normal' | 'unavailable';

export interface MemoryContentModerator extends ContentModerator {
  setMode(mode: MemoryModeratorMode): void;
  setBlockedWords(words: readonly string[]): void;
}

/** 内存版文本内容安全审核器：支持敏感词拒审与服务不可用降级模拟。 */
export function createMemoryContentModerator(
  initialBlockedWords: readonly string[] = DEFAULT_BLOCKED_WORDS,
): MemoryContentModerator {
  let mode: MemoryModeratorMode = 'normal';
  let blockedWords = [...initialBlockedWords];

  return {
    setMode(nextMode) {
      mode = nextMode;
    },
    setBlockedWords(words) {
      blockedWords = [...words];
    },
    checkText(_openid, text): Promise<ModerationOutcome> {
      if (mode === 'unavailable') return Promise.resolve('unavailable');
      const normalized = text.trim();
      const rejected = blockedWords.some((word) => word.length > 0 && normalized.includes(word));
      return Promise.resolve(rejected ? 'reject' : 'pass');
    },
  };
}
