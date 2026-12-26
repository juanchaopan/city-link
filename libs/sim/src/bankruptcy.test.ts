import { describe, expect, it } from 'vitest';
import {
  applyOfflineRedlineFloor,
  canAffordCityAction,
  evaluateBankruptcyTransition,
  getBankruptcyRedline,
} from './bankruptcy';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';

const BASE_TIME = 1_700_000_000_000;
const PROTECTION_MS = BALANCE_CONFIG_V1.time.bankruptcyProtectionSec * 1_000; // 43_200_000 (12h)
const ONLINE_GRACE_SEC = BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec; // 1_440 (24m)

describe('bankruptcy: 红线、消费准入与离线红线保底', () => {
  it('1–10 级红线严格等于 -(referenceDailyMaintenance[level - 1] * bankruptcyRedlineDays)', () => {
    for (let level = 1; level <= 10; level++) {
      const expected = -(
        (BALANCE_CONFIG_V1.money.referenceDailyMaintenance[level - 1] ?? 0) *
        BALANCE_CONFIG_V1.money.bankruptcyRedlineDays
      );
      expect(getBankruptcyRedline(level)).toBe(expected);
      expect(getBankruptcyRedline(level)).toBe(
        BALANCE_CONFIG_V1.money.bankruptcyRedlines[level - 1],
      );
    }
    // 越界等级安全夹紧
    expect(getBankruptcyRedline(0)).toBe(getBankruptcyRedline(1));
    expect(getBankruptcyRedline(99)).toBe(getBankruptcyRedline(10));
  });

  it('负资禁止一切花费 > 0 的建造操作，但放行花费 <= 0 的拆除、调税、调预算和免费公交线', () => {
    expect(canAffordCityAction(-500_000, 0)).toBe(true);
    expect(canAffordCityAction(-500_000, -100)).toBe(true);
    expect(canAffordCityAction(-500_000, 1)).toBe(false);
    expect(canAffordCityAction(0, 1)).toBe(false);
    expect(canAffordCityAction(0, 0)).toBe(true);
    expect(canAffordCityAction(4_000, 4_000)).toBe(true);
    expect(canAffordCityAction(3_999, 4_000)).toBe(false);
  });

  it('离线红线保底：不跌破 min(redline, moneyBeforeOffline)，且允许离线净赚把钱拉回红线上方', () => {
    const redline1 = getBankruptcyRedline(1); // -432_000
    // 离开时高于红线，离线大亏 -> 停在红线
    expect(applyOfflineRedlineFloor(100_000, -1_000_000, 1)).toBe(redline1);
    // 离开时已在红线以下，离线继续亏 -> 停在离开时资金
    expect(applyOfflineRedlineFloor(-600_000, -1_000_000, 1)).toBe(-600_000);
    // 离开时已在红线以下，离线盈利 -> 保留较高结果
    expect(applyOfflineRedlineFloor(-600_000, -100_000, 1)).toBe(-100_000);
    // 未触及红线 -> 保留计算结果
    expect(applyOfflineRedlineFloor(100_000, -200_000, 1)).toBe(-200_000);
  });
});

describe('bankruptcy: 破产保护状态机边界条件', () => {
  const redline = getBankruptcyRedline(1); // -432_000

  it('未在破产保护中：正好等于红线不进入；严格低于红线进入 12 小时倒计时', () => {
    const atLine = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: BASE_TIME,
      elapsedOnlineSec: 0,
      isOfflineGap: false,
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
    });
    expect(atLine.inProtection).toBe(false);
    expect(atLine.event).toBe('none');
    expect(atLine.shouldEndCity).toBe(false);

    const belowLine = evaluateBankruptcyTransition({
      level: 1,
      money: redline - 1,
      nowMs: BASE_TIME,
      elapsedOnlineSec: 0,
      isOfflineGap: false,
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
    });
    expect(belowLine.inProtection).toBe(true);
    expect(belowLine.event).toBe('entered');
    expect(belowLine.bankruptSince).toBe(BASE_TIME);
    expect(belowLine.bankruptDeadline).toBe(BASE_TIME + PROTECTION_MS);
    expect(belowLine.bankruptOnlineLeftSec).toBeNull();
    expect(belowLine.shouldEndCity).toBe(false);
  });

  it('已在破产保护中：正好停在红线上不解除；严格高于红线立即解除并清空三字段', () => {
    const deadline = BASE_TIME + PROTECTION_MS;
    const exactLine = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: BASE_TIME + 60_000,
      elapsedOnlineSec: 60,
      isOfflineGap: false,
      bankruptSince: BASE_TIME,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: null,
    });
    expect(exactLine.inProtection).toBe(true);
    expect(exactLine.event).toBe('none');
    expect(exactLine.bankruptSince).toBe(BASE_TIME);
    expect(exactLine.bankruptDeadline).toBe(deadline);

    const aboveLine = evaluateBankruptcyTransition({
      level: 1,
      money: redline + 1,
      nowMs: BASE_TIME + 120_000,
      elapsedOnlineSec: 60,
      isOfflineGap: false,
      bankruptSince: BASE_TIME,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: 600,
    });
    expect(aboveLine.inProtection).toBe(false);
    expect(aboveLine.event).toBe('recovered');
    expect(aboveLine.bankruptSince).toBeNull();
    expect(aboveLine.bankruptDeadline).toBeNull();
    expect(aboveLine.bankruptOnlineLeftSec).toBeNull();
    expect(aboveLine.shouldEndCity).toBe(false);
  });

  it('在线跨过 12 小时到期且仍在红线以下/红线上时直接判到期结束城市', () => {
    const deadline = BASE_TIME + PROTECTION_MS;
    const beforeExpire = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: deadline - 1,
      elapsedOnlineSec: 120,
      isOfflineGap: false,
      bankruptSince: BASE_TIME,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: null,
    });
    expect(beforeExpire.shouldEndCity).toBe(false);
    expect(beforeExpire.event).toBe('none');

    const expired = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: deadline,
      elapsedOnlineSec: 120,
      isOfflineGap: false,
      bankruptSince: BASE_TIME,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: null,
    });
    expect(expired.shouldEndCity).toBe(true);
    expect(expired.event).toBe('expired');
  });

  it('离线跨过 12 小时到期转入 24 分钟在线缓冲，再次离线暂停扣减，在线耗尽才结束城市', () => {
    const deadline = BASE_TIME + PROTECTION_MS;
    // 离线跨过到期 -> 转入 1,440 秒在线缓冲，不立即结束
    const enteredGrace = evaluateBankruptcyTransition({
      level: 1,
      money: redline - 500,
      nowMs: deadline + 3_600_000,
      elapsedOnlineSec: 0,
      isOfflineGap: true,
      bankruptSince: BASE_TIME,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: null,
    });
    expect(enteredGrace.inProtection).toBe(true);
    expect(enteredGrace.shouldEndCity).toBe(false);
    expect(enteredGrace.event).toBe('entered_online_grace');
    expect(enteredGrace.bankruptOnlineLeftSec).toBe(ONLINE_GRACE_SEC);

    // 在线经过 600 秒 -> 剩余 840 秒
    const step1 = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: deadline + 4_200_000,
      elapsedOnlineSec: 600,
      isOfflineGap: false,
      bankruptSince: enteredGrace.bankruptSince,
      bankruptDeadline: enteredGrace.bankruptDeadline,
      bankruptOnlineLeftSec: enteredGrace.bankruptOnlineLeftSec,
    });
    expect(step1.shouldEndCity).toBe(false);
    expect(step1.event).toBe('none');
    expect(step1.bankruptOnlineLeftSec).toBe(ONLINE_GRACE_SEC - 600);

    // 期间再次离线 -> 缓冲剩余秒数冻结不变，不结束
    const offlineAgain = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: deadline + 8_000_000,
      elapsedOnlineSec: 0,
      isOfflineGap: true,
      bankruptSince: step1.bankruptSince,
      bankruptDeadline: step1.bankruptDeadline,
      bankruptOnlineLeftSec: step1.bankruptOnlineLeftSec,
    });
    expect(offlineAgain.shouldEndCity).toBe(false);
    expect(offlineAgain.event).toBe('none');
    expect(offlineAgain.bankruptOnlineLeftSec).toBe(ONLINE_GRACE_SEC - 600);

    // 回到在线并耗尽剩余 840 秒 -> 触发 expired
    const expired = evaluateBankruptcyTransition({
      level: 1,
      money: redline,
      nowMs: deadline + 8_840_000,
      elapsedOnlineSec: 900,
      isOfflineGap: false,
      bankruptSince: offlineAgain.bankruptSince,
      bankruptDeadline: offlineAgain.bankruptDeadline,
      bankruptOnlineLeftSec: offlineAgain.bankruptOnlineLeftSec,
    });
    expect(expired.shouldEndCity).toBe(true);
    expect(expired.event).toBe('expired');
    expect(expired.bankruptOnlineLeftSec).toBe(0);
  });
});
