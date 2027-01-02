// 用真实的 miniprogram-ci 模块加假的 request：升级后内部接口改名、换路径或换字段时，这里会失败。
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ci from 'miniprogram-ci';
import cloudClient from 'miniprogram-ci/dist/ci/cloud/cloudapi.js';
import cloudApi from 'miniprogram-ci/dist/common/cloud-api/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLACEHOLDER_ZIP,
  createCloudFunctionApi,
  uploadFunctionCode,
} from './cloud-function-api.mjs';

const ENV = 'test-env';
const TICK = { TriggerName: 'tick', Type: 'timer', TriggerDesc: '0 * * * * * *', Enable: 1 };

/** miniprogram-ci 会校验云环境响应的字段，缺一个就报错，所以这里写全。 */
function cloudEnvironment(envId, region) {
  return {
    EnvId: envId,
    Source: '',
    Alias: '',
    CreateTime: '',
    UpdateTime: '',
    Status: 'NORMAL',
    Databases: [],
    Storages: [],
    Functions: [{ Namespace: envId, Region: region }],
    LogServices: [
      { LogsetName: '', LogsetId: 'logset', TopicName: '', TopicId: 'topic', Region: region },
    ],
  };
}

const ENVIRONMENTS = {
  EnvList: [cloudEnvironment('other-env', 'ap-beijing'), cloudEnvironment(ENV, 'ap-shanghai')],
};

const FUNCTION_INFO = {
  FunctionName: 'game',
  Runtime: 'Nodejs16.13',
  Handler: 'index.main',
  MemorySize: 256,
  Timeout: 3,
  Status: 'Active',
  InstallDependency: 'FALSE',
  Environment: { Variables: [{ Key: 'NAME', Value: 'value' }] },
  PublicNetConfig: { EipConfig: { EipStatus: 'DISABLE' } },
  Triggers: [TICK],
};

const SECRET = 'salt-secret';
const SECRET_INFO = {
  ...FUNCTION_INFO,
  Environment: { Variables: [{ Key: 'OPENID_HASH_SALT', Value: SECRET }] },
};

/** 按云接口名返回预设的响应，并记下每次请求的参数和地域。 */
function createFakeRequest(responses = {}) {
  const calls = [];
  const request = ({ postdata, identity }) => {
    calls.push({
      action: identity.action,
      region: identity.region,
      input: JSON.parse(postdata),
    });
    const known = { DescribeEnvs: ENVIRONMENTS, GetFunction: FUNCTION_INFO, ...responses };
    const response = known[identity.action] ?? {};
    return Promise.resolve(JSON.stringify({ Response: { RequestId: 'request', ...response } }));
  };
  return { request, calls };
}

async function readWith(getFunctionResponse) {
  const { request } = createFakeRequest({ GetFunction: getFunctionResponse });
  const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });
  return api.readFunction();
}

/** 收集 miniprogram-ci 打印的全部内容。 */
function capturePrinted() {
  const printed = [];
  for (const method of ['log', 'debug', 'error']) {
    vi.spyOn(console, method).mockImplementation((...args) => printed.push(args.join(' ')));
  }
  return printed;
}

/**
 * 用真实的 uploadFunction 上传，第 failingRead 次读函数设置时改用 respond 的结果。
 * 返回抛出的错误（成功时为 null）、依次调用的云接口，以及打印的内容。
 */
async function upload({ failingRead, respond } = {}) {
  const { request, calls } = createFakeRequest({ GetFunction: SECRET_INFO });
  const printed = capturePrinted();
  let reads = 0;
  vi.spyOn(cloudClient, 'boundTransactRequest').mockReturnValue((input) => {
    const response = request(input);
    if (input.identity.action !== 'GetFunction') return response;
    reads += 1;
    return reads === failingRead ? response.then(respond) : response;
  });
  const project = {
    appid: 'test-app',
    getExtAppid: () => Promise.resolve(undefined),
    attr: () => Promise.resolve({}),
    getFile: () => Promise.reject(new Error('no ext.json')),
  };
  const error = await uploadFunctionCode({
    project,
    env: ENV,
    name: 'game',
    path: fileURLToPath(new URL('../cloud', import.meta.url)),
    remoteNpmInstall: false,
  }).then(
    () => null,
    (reason) => reason,
  );
  return { error, actions: calls.map(({ action }) => action), printed: printed.join('\n') };
}

describe('miniprogram-ci 里用到的接口', () => {
  it('都存在', () => {
    const used = {
      upload: ci.upload,
      uploadFunction: ci.cloud.uploadFunction,
      initCloudAPI: cloudClient.initCloudAPI,
      boundTransactRequest: cloudClient.boundTransactRequest,
      tcbGetEnvironments: cloudApi.tcbGetEnvironments,
      scfGetFunctionInfo: cloudApi.scfGetFunctionInfo,
      scfCreateFunction: cloudApi.scfCreateFunction,
      scfBatchCreateTrigger: cloudApi.scfBatchCreateTrigger,
      scfInvokeFunction: cloudApi.scfInvokeFunction,
    };

    for (const [name, value] of Object.entries(used)) {
      expect(value, name).toBeTypeOf('function');
    }
    expect(cloudApi.TransactType.IDE).toBeTypeOf('number');
  });

  it('没有构建产物时，项目也能提供连接云环境需要的 appid', async () => {
    const project = new ci.Project({
      appid: 'test-app',
      type: 'miniGame',
      projectPath: 'no-such-directory',
      privateKey: 'unused',
    });

    expect((await project.getExtAppid()) || project.appid).toBe('test-app');
    expect(cloudClient.boundTransactRequest(project)).toBeTypeOf('function');
  });
});

describe('读取云函数', () => {
  it('返回设置、环境变量和触发器，使用目标环境的地域', async () => {
    const { request, calls } = createFakeRequest();
    const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });

    expect(await api.readFunction()).toEqual({
      runtime: 'Nodejs16.13',
      timeout: 3,
      status: 'Active',
      variables: [{ key: 'NAME', value: 'value' }],
      triggers: [{ name: 'tick', type: 'timer', cron: '0 * * * * * *', enabled: true }],
    });
    expect(calls.at(-1)).toMatchObject({
      action: 'GetFunction',
      region: 'ap-shanghai',
      input: { Namespace: ENV, FunctionName: 'game' },
    });
  });

  it.each([
    ['cron 本身', { TriggerDesc: '0 0 * * * * *' }, { cron: '0 0 * * * * *', enabled: true }],
    ['JSON 描述', { TriggerDesc: '{"cron":"0 0 * * * * *"}' }, { cron: '0 0 * * * * *' }],
    ['Enable 为 0', { Enable: 0 }, { enabled: false }],
    ['Enable 为 CLOSE', { Enable: 'CLOSE' }, { enabled: false }],
  ])('认得触发器的写法：%s', async (_name, fields, expected) => {
    const actual = await readWith({ ...FUNCTION_INFO, Triggers: [{ ...TICK, ...fields }] });

    expect(actual.triggers).toEqual([expect.objectContaining(expected)]);
  });

  it('响应里没有 Triggers 时报错，不当成没有触发器', async () => {
    await expect(readWith({ ...FUNCTION_INFO, Triggers: undefined })).rejects.toThrow('Triggers');
  });

  it('函数不存在时返回 null', async () => {
    const response = { Error: { Code: 'ResourceNotFound.Function', Message: 'not found' } };

    expect(await readWith(response)).toBeNull();
  });

  it('其他错误原样抛出', async () => {
    const response = { Error: { Code: 'ResourceNotFound.Namespace', Message: 'no namespace' } };

    await expect(readWith(response)).rejects.toMatchObject({ code: 'ResourceNotFound.Namespace' });
  });

  it('找不到云环境时报错', async () => {
    const { request } = createFakeRequest();

    await expect(
      createCloudFunctionApi({ request, env: 'missing-env', functionName: 'game' }),
    ).rejects.toThrow('找不到云环境 missing-env');
  });
});

describe('响应结构不对', () => {
  it.each([
    ['最外层没有 Response', JSON.stringify(FUNCTION_INFO)],
    ['Response 不是对象', JSON.stringify({ Response: 'text', ...FUNCTION_INFO })],
    ['不是合法 JSON', 'value'],
  ])('%s时报错，不带出环境变量的值', async (_name, body) => {
    const { request } = createFakeRequest();
    const api = await createCloudFunctionApi({
      request: (input) =>
        input.identity.action === 'GetFunction' ? Promise.resolve(body) : request(input),
      env: ENV,
      functionName: 'game',
    });

    const error = await api.readFunction().catch((reason) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('GetFunction');
    expect(error.message).not.toContain('value');
  });
});

describe('修改云函数', () => {
  it('新建时带上 Node 版本、超时和环境变量', async () => {
    const { request, calls } = createFakeRequest();
    const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });

    await api.createFunction({
      runtime: 'Nodejs16.13',
      timeout: 3,
      variables: [{ key: 'NAME', value: 'value' }],
    });

    expect(calls.at(-1)).toMatchObject({
      action: 'CreateFunction',
      region: 'ap-shanghai',
      input: {
        Namespace: ENV,
        FunctionName: 'game',
        Runtime: 'Nodejs16.13',
        Timeout: 3,
        Handler: 'index.main',
        Environment: { Variables: [{ Key: 'NAME', Value: 'value' }] },
        InstallDependency: 'FALSE',
        ClsLogsetId: 'logset',
        ClsTopicId: 'topic',
      },
    });
  });

  it('占位代码包能解压出 index.js', async () => {
    const JSZip = createRequire(createRequire(import.meta.url).resolve('miniprogram-ci'))('jszip');
    const zip = await JSZip.loadAsync(PLACEHOLDER_ZIP, { base64: true, checkCRC32: true });

    expect(Object.keys(zip.files)).toEqual(['index.js']);
    expect(await zip.file('index.js').async('string')).toBe('exports.main = async () => ({});\n');
  });

  it('按名称、类型和 cron 设置触发器', async () => {
    const { request, calls } = createFakeRequest();
    const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });

    await api.setTriggers([{ name: 'tick', type: 'timer', cron: '0 * * * * * *' }]);

    const { action, input } = calls.at(-1);
    expect(action).toBe('BatchCreateTrigger');
    expect(input).toMatchObject({ Namespace: ENV, FunctionName: 'game', Count: 1 });
    expect(JSON.parse(input.Triggers)).toEqual([
      { TriggerName: 'tick', Type: 'timer', TriggerDesc: '0 * * * * * *' },
    ]);
  });
});

describe('调用云函数', () => {
  it('同步直调云函数并解析 RetMsg 中的 JSON 响应', async () => {
    const payload = { protocolVersion: 17, action: 'ops.getStatus' };
    const expected = { ok: true, data: { serverTime: 1_700_000_000_000 }, requestId: 'req-1' };
    const { request, calls } = createFakeRequest({
      Invoke: {
        Result: {
          FunctionRequestId: 'fn-req-1',
          InvokeResult: 0,
          RetMsg: JSON.stringify(expected),
          ErrMsg: '',
        },
      },
    });
    const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });

    const actual = await api.invokeFunction(payload);

    expect(actual).toEqual(expected);
    expect(calls.at(-1)).toMatchObject({
      action: 'Invoke',
      region: 'ap-shanghai',
      input: {
        Namespace: ENV,
        FunctionName: 'game',
        InvocationType: 'RequestResponse',
        ClientContext: JSON.stringify(payload),
      },
    });
  });

  it('云函数返回非零 InvokeResult 时报错', async () => {
    const { request } = createFakeRequest({
      Invoke: {
        Result: {
          FunctionRequestId: 'fn-req-2',
          InvokeResult: 1,
          RetMsg: '',
          ErrMsg: `boom ${SECRET}`,
        },
      },
    });
    const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });

    const error = await api.invokeFunction({ action: 'ops.getStatus' }).catch((reason) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('InvokeResult=1');
    expect(error.message).not.toContain(SECRET);
  });

  it('响应缺少 RetMsg 或 RetMsg 不是合法 JSON 时报错且不泄露原文', async () => {
    const { request: missingReq } = createFakeRequest({
      Invoke: { Result: { FunctionRequestId: 'fn-req-3', InvokeResult: 0 } },
    });
    const missingApi = await createCloudFunctionApi({
      request: missingReq,
      env: ENV,
      functionName: 'game',
    });
    await expect(missingApi.invokeFunction({ action: 'ops.getStatus' })).rejects.toThrow('RetMsg');

    const { request: badJsonReq } = createFakeRequest({
      Invoke: {
        Result: { FunctionRequestId: 'fn-req-4', InvokeResult: 0, RetMsg: `not-json-${SECRET}` },
      },
    });
    const badJsonApi = await createCloudFunctionApi({
      request: badJsonReq,
      env: ENV,
      functionName: 'game',
    });
    const error = await badJsonApi
      .invokeFunction({ action: 'ops.getStatus' })
      .catch((reason) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('RetMsg');
    expect(error.message).not.toContain(SECRET);
  });

  it('外层响应结构不对时拦截且不泄露敏感内容', async () => {
    const { request } = createFakeRequest();
    const api = await createCloudFunctionApi({
      request: (input) =>
        input.identity.action === 'Invoke' ? Promise.resolve(SECRET) : request(input),
      env: ENV,
      functionName: 'game',
    });

    const error = await api.invokeFunction({ action: 'ops.getStatus' }).catch((reason) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Invoke');
    expect(error.message).not.toContain(SECRET);
  });

  it('腾讯云返回错误时保留错误码', async () => {
    const { request } = createFakeRequest({
      Invoke: { Error: { Code: 'ResourceNotFound.Function', Message: 'not found' } },
    });
    const api = await createCloudFunctionApi({ request, env: ENV, functionName: 'game' });

    await expect(api.invokeFunction({ action: 'ops.getStatus' })).rejects.toMatchObject({
      code: 'ResourceNotFound.Function',
    });
  });
});

describe('上传云函数代码', () => {
  // miniprogram-ci 上传后留下 900 秒的定时器，用假的定时器，免得拖住测试进程。
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('响应正常时更新代码，日志里没有环境变量的值', async () => {
    const { error, actions, printed } = await upload();

    expect(error).toBeNull();
    expect(actions).toEqual([
      'DescribeEnvs',
      'GetFunction',
      'GetFunction',
      'UpdateFunctionCode',
      'GetFunction',
    ]);
    expect(printed).toContain('deployed');
    expect(printed).not.toContain(SECRET);
  });

  // 三次读取依次是：等函数就绪、判断函数是否存在、更新代码后等部署完成。
  describe.each([1, 2, 3])('第 %i 次读函数设置', (failingRead) => {
    it.each([
      ['最外层没有 Response', () => JSON.stringify(SECRET_INFO)],
      ['不是合法 JSON', () => SECRET],
      ['请求层解析 JSON 失败', () => JSON.parse(SECRET)],
    ])('%s时，报错和日志都没有环境变量的值', async (_name, respond) => {
      const { error, printed } = await upload({ failingRead, respond });

      expect(error.message).toContain('GetFunction');
      expect(error.stack).not.toContain(SECRET);
      expect(printed).not.toContain(SECRET);
    });

    it('腾讯云返回错误时，保留错误码和错误信息', async () => {
      const response = { Error: { Code: 'AuthFailure', Message: 'no permission' } };
      const respond = () => JSON.stringify({ Response: response });
      const { error } = await upload({ failingRead, respond });

      expect(error.code).toBe('AuthFailure');
      expect(error.message).toContain('no permission');
    });

    it('网络错误原样抛出', async () => {
      const networkError = new Error('connect ECONNREFUSED');
      const { error } = await upload({ failingRead, respond: () => Promise.reject(networkError) });

      expect(error).toBe(networkError);
    });
  });

  it('函数处于删除失败状态时，保留 miniprogram-ci 的报错', async () => {
    const response = { ...SECRET_INFO, Status: 'DeleteFailed' };
    const respond = () => JSON.stringify({ Response: response });
    const { error } = await upload({ failingRead: 2, respond });

    expect(error.message).toBe('delete failed');
  });
});
