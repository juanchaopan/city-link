import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSecCheck = vi.hoisted(() => vi.fn());

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    openapi: {
      security: {
        msgSecCheck: mockSecCheck,
      },
    },
  },
}));

import { createCloudbaseContentModerator } from './content-moderator';

describe('云开发内容安全适配器', () => {
  beforeEach(() => {
    mockSecCheck.mockReset();
  });

  it('根据 msgSecCheck v2 返回值映射 pass、reject 与 unavailable', async () => {
    const moderator = createCloudbaseContentModerator();

    mockSecCheck.mockResolvedValueOnce({ errCode: 0, result: { suggest: 'pass' } });
    expect(await moderator.checkText('openid-1', '青川市')).toBe('pass');
    expect(mockSecCheck).toHaveBeenCalledWith({
      openid: 'openid-1',
      scene: 2,
      version: 2,
      content: '青川市',
    });

    mockSecCheck.mockResolvedValueOnce({ errCode: 0, result: { suggest: 'risky' } });
    expect(await moderator.checkText('openid-1', '违规名')).toBe('reject');

    mockSecCheck.mockResolvedValueOnce({ errCode: 87014 });
    expect(await moderator.checkText('openid-1', '违规名2')).toBe('reject');

    mockSecCheck.mockRejectedValueOnce({ errCode: 87014 });
    expect(await moderator.checkText('openid-1', '抛错违规名')).toBe('reject');

    mockSecCheck.mockRejectedValueOnce({ errcode: 87014 });
    expect(await moderator.checkText('openid-1', '小写字段抛错违规名')).toBe('reject');

    mockSecCheck.mockRejectedValueOnce(new Error('network timeout'));
    expect(await moderator.checkText('openid-1', '超时名')).toBe('unavailable');
  });
});
