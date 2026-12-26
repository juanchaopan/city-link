import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkFunction, prepareFunction, syncTriggers } from './function-deploy.mjs';

const SALT_VALUE = 'existing-salt-value';
// 固定的期望值：这里测的是核对逻辑，仓库里的真实配置由 expected-function.test.mjs 核对。
const expected = {
  runtime: 'Nodejs16.13',
  timeout: 3,
  triggers: [{ name: 'tick', type: 'timer', cron: '0 * * * * * *' }],
};
const TICK = { ...expected.triggers[0], enabled: true };
const EXTRA_TIMER = { name: 'old', type: 'timer', cron: '0 0 * * * * *', enabled: true };
const noWait = () => Promise.resolve();

function cloudFunction(overrides = {}) {
  return {
    runtime: expected.runtime,
    timeout: expected.timeout,
    status: 'Active',
    variables: [{ key: 'OPENID_HASH_SALT', value: SALT_VALUE }],
    triggers: [TICK],
    ...overrides,
  };
}

let logs;
beforeEach(() => {
  logs = [];
});

/** 依次返回 reads 里的读取结果，用完后重复最后一个。 */
function createTarget(...reads) {
  const queue = [...reads];
  const api = {
    readFunction: vi.fn(() => Promise.resolve(queue.length > 1 ? queue.shift() : queue[0])),
    createFunction: vi.fn(() => Promise.resolve()),
    setTriggers: vi.fn(() => Promise.resolve()),
  };
  return { api, expected, log: (message) => logs.push(message) };
}

function expectNoWrites({ api }) {
  expect(api.createFunction).not.toHaveBeenCalled();
  expect(api.setTriggers).not.toHaveBeenCalled();
}

async function captureError(promise) {
  const error = await promise.then(
    () => undefined,
    (reason) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  return error;
}

describe('上传前：已有的函数', () => {
  it('设置都对时通过，不写云端', async () => {
    const target = createTarget(cloudFunction());

    await prepareFunction(target);

    expectNoWrites(target);
  });

  it.each([
    ['Node 版本不对', { runtime: 'Nodejs8.9' }, ['Nodejs16.13', 'Nodejs8.9', '删除函数']],
    [
      '超时不对',
      { timeout: 60 },
      ['期望 3 秒', '云端是 60 秒', '控制台', 'TICK_BUDGET_MS', 'OPEN_REGION_BATCH_SIZE'],
    ],
    ['没有盐值', { variables: [] }, ['OPENID_HASH_SALT', '控制台添加']],
    [
      '盐值是空白',
      { variables: [{ key: 'OPENID_HASH_SALT', value: '  ' }] },
      ['OPENID_HASH_SALT', '控制台添加'],
    ],
  ])('%s时停下并说明怎么处理', async (_name, overrides, parts) => {
    const target = createTarget(cloudFunction(overrides));

    const { message } = await captureError(prepareFunction(target));

    for (const part of parts) expect(message).toContain(part);
    expect(message.match(/^- /gm)).toHaveLength(1);
    expectNoWrites(target);
  });

  it('一次列出全部问题', async () => {
    const target = createTarget(
      cloudFunction({ runtime: 'Nodejs8.9', timeout: 20, variables: [] }),
    );

    const { message } = await captureError(prepareFunction(target));

    expect(message.match(/^- /gm)).toHaveLength(3);
  });

  it('日志和报错不含环境变量的值', async () => {
    const { message } = await captureError(
      prepareFunction(createTarget(cloudFunction({ timeout: 20 }))),
    );
    await prepareFunction(createTarget(cloudFunction()));

    expect([message, ...logs].join('\n')).not.toContain(SALT_VALUE);
  });

  it('读取失败时原样抛出，不当成函数不存在', async () => {
    const target = createTarget();
    const failure = new Error('没有权限');
    target.api.readFunction.mockRejectedValue(failure);

    await expect(prepareFunction(target)).rejects.toBe(failure);
    expectNoWrites(target);
  });
});

describe('上传前：函数不存在', () => {
  it('按期望的设置新建，盐值随机且不出现在日志里', async () => {
    const creating = cloudFunction({ status: 'Creating', runtime: undefined });
    const targets = [1, 2].map(() => createTarget(null, null, creating, cloudFunction()));

    for (const target of targets) await prepareFunction(target, noWait);

    const salts = targets.map(({ api }) => {
      expect(api.createFunction).toHaveBeenCalledTimes(1);
      const [{ runtime, timeout, variables }] = api.createFunction.mock.calls[0];
      expect({ runtime, timeout }).toEqual({ runtime: 'Nodejs16.13', timeout: 3 });
      expect(variables).toEqual([
        { key: 'OPENID_HASH_SALT', value: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ]);
      return variables[0].value;
    });
    expect(salts[0]).not.toBe(salts[1]);
    expect(logs.length).toBeGreaterThan(0);
    for (const salt of salts) expect(logs.join('\n')).not.toContain(salt);
  });

  it.each([
    ['读回的设置不对', { runtime: 'Nodejs8.9' }, 'Nodejs8.9'],
    ['云端报告新建失败', { status: 'CreateFailed' }, '新建失败'],
    ['一直处于创建中', { status: 'Creating' }, '仍未就绪'],
  ])('新建后%s时报错，盐值提示已经打印', async (_name, overrides, reason) => {
    const target = createTarget(null, cloudFunction(overrides));

    const { message } = await captureError(prepareFunction(target, noWait));

    expect(message).toContain(reason);
    expect(logs).toEqual([
      expect.stringMatching(/新建.*随机生成了 OPENID_HASH_SALT.*换回原来的盐值/),
    ]);
    const [{ variables }] = target.api.createFunction.mock.calls[0];
    expect([message, ...logs].join('\n')).not.toContain(variables[0].value);
  });

  it('新建接口报错时原样抛出，不提示已新建', async () => {
    const target = createTarget(null);
    const failure = new Error('没有权限');
    target.api.createFunction.mockRejectedValue(failure);

    await expect(prepareFunction(target, noWait)).rejects.toBe(failure);
    expect(logs).toEqual([]);
  });
});

describe('上传后：定时触发器', () => {
  it('已经一致时不重复设置', async () => {
    const target = createTarget(cloudFunction());

    await syncTriggers(target);

    expectNoWrites(target);
  });

  it.each([
    ['缺失', []],
    ['cron 不同', [{ ...TICK, cron: '0 0 * * * * *' }]],
    ['类型不同', [{ ...TICK, type: 'http' }]],
    ['停用', [{ ...TICK, enabled: false }]],
    ['多出一个', [TICK, EXTRA_TIMER]],
  ])('%s时设置并读回确认', async (_name, triggers) => {
    const target = createTarget(cloudFunction({ triggers }), cloudFunction());

    await syncTriggers(target);

    expect(target.api.setTriggers).toHaveBeenCalledExactlyOnceWith(expected.triggers);
    expect(target.api.readFunction).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['仍然缺失', [], '没有这个触发器'],
    ['仍然停用', [{ ...TICK, enabled: false }], '停用'],
    ['仍有多余的定时触发器', [TICK, EXTRA_TIMER], '控制台删除'],
  ])('设置后%s时报错', async (_name, triggers, reason) => {
    const target = createTarget(cloudFunction({ triggers }));

    await expect(syncTriggers(target)).rejects.toThrow(reason);
    expect(target.api.setTriggers).toHaveBeenCalledTimes(1);
  });

  it('设置接口报错时原样抛出', async () => {
    const target = createTarget(cloudFunction({ triggers: [] }));
    const failure = new Error('没有权限');
    target.api.setTriggers.mockRejectedValue(failure);

    await expect(syncTriggers(target)).rejects.toBe(failure);
  });
});

describe('只核对', () => {
  it('全部一致时通过', async () => {
    const target = createTarget(cloudFunction());

    await checkFunction(target);

    expectNoWrites(target);
  });

  it('函数不存在时失败，不新建', async () => {
    const target = createTarget(null);

    await expect(checkFunction(target)).rejects.toThrow('没有这个云函数');
    expectNoWrites(target);
  });

  it('同时列出设置和触发器的问题，不修改', async () => {
    const target = createTarget(cloudFunction({ timeout: 20, triggers: [] }));

    const { message } = await captureError(checkFunction(target));

    expect(message).toContain('超时');
    expect(message).toContain('触发器 tick');
    expectNoWrites(target);
  });
});
