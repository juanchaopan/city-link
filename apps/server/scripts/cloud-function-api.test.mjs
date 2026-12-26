// 用真实的 miniprogram-ci 模块加假的 request：升级后内部接口改名、换路径或换字段时，这里会失败。
import { createRequire } from 'node:module';
import ci from 'miniprogram-ci';
import cloudClient from 'miniprogram-ci/dist/ci/cloud/cloudapi.js';
import cloudApi from 'miniprogram-ci/dist/common/cloud-api/index.js';
import { describe, expect, it } from 'vitest';
import { PLACEHOLDER_ZIP, createCloudFunctionApi } from './cloud-function-api.mjs';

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
  Environment: { Variables: [{ Key: 'NAME', Value: 'value' }] },
  PublicNetConfig: { EipConfig: { EipStatus: 'DISABLE' } },
  Triggers: [TICK],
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
