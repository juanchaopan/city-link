// 读取、新建、上传云函数和设置定时触发器的云接口。只有这个文件使用 miniprogram-ci 没有公开的模块：
// 它们和上传代码共用同一把密钥，公开接口不能查询函数设置，设置触发器失败时也不报错。
// miniprogram-ci 锁定了精确版本，升级后要重新核对这里用到的接口，
// 见 .docs/decisions/0020-cloud-function-deploy-check.md。
import ci from 'miniprogram-ci';
import cloudClient from 'miniprogram-ci/dist/ci/cloud/cloudapi.js';
import cloudApi from 'miniprogram-ci/dist/common/cloud-api/index.js';

const FUNCTION_NOT_FOUND = 'ResourceNotFound.Function';

// 新建函数时必须带代码包。这是只含一个 index.js 的 zip（不压缩），内容是
// `exports.main = async () => ({});`，随后上传的正式代码会覆盖它。
export const PLACEHOLDER_ZIP =
  'UEsDBBQAAAAAAAAAIVqAfPWfIQAAACEAAAAIAAAAaW5kZXguanNleHBvcnRzLm1haW4gPSBhc3luYyAoKSA9PiAoe30pOwpQ' +
  'SwECFAMUAAAAAAAAACFagHz1nyEAAAAhAAAACAAAAAAAAAAAAAAApIEAAAAAaW5kZXguanNQSwUGAAAAAAEAAQA2AAAARwAA' +
  'AAAA';

/** 定时触发器的描述可能是 cron 本身，也可能是 `{"cron":"..."}` 形式的 JSON 字符串。 */
function parseCron(description) {
  try {
    const parsed = JSON.parse(description);
    if (typeof parsed?.cron === 'string') return parsed.cron;
  } catch {
    // cron 表达式不是 JSON，原样使用。
  }
  return description;
}

/** 从 GetFunction 的原始响应里读触发器：miniprogram-ci 整理过的返回值不带这个字段。 */
function parseTriggers(responseBody) {
  const { Triggers: triggers } = JSON.parse(responseBody).Response;
  if (!Array.isArray(triggers)) {
    throw new Error('云接口 GetFunction 的响应里没有 Triggers 数组，无法核对定时触发器');
  }
  return triggers.map(({ TriggerName, Type, TriggerDesc, Enable }) => ({
    name: TriggerName,
    type: Type,
    cron: parseCron(TriggerDesc),
    enabled: Enable !== 0 && Enable !== 'CLOSE',
  }));
}

/**
 * 给 request 加上响应结构检查。响应里有环境变量的值，而部署日志是公开的：
 * miniprogram-ci 遇到结构不对的响应会把内容写进报错，所以先在这里拦下，报错只写接口名。
 */
function withResponseCheck(request) {
  return async (input) => {
    let responseBody;
    let parsed;
    try {
      responseBody = await request(input);
      parsed = JSON.parse(responseBody);
    } catch (error) {
      // JSON 解析的报错会引用一段原文，不能原样抛出。
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!parsed?.Response || typeof parsed.Response !== 'object') {
      throw new Error(
        `云接口 ${input.identity.action} 的响应不是合法 JSON，或者没有 Response 对象`,
      );
    }
    return responseBody;
  };
}

async function findEnvironment(env, options) {
  const { envList } = await cloudApi.tcbGetEnvironments({}, options);
  const environment = envList.find(({ envId }) => envId === env);
  if (!environment) throw new Error(`找不到云环境 ${env}，请核对 AppID、环境 ID 和上传密钥`);
  const region = environment.functions[0]?.region;
  if (!region) throw new Error(`云环境 ${env} 没有返回云函数所在的地域`);
  return { region, logService: environment.logServices[0] };
}

async function readFunction(target, options) {
  let responseBody;
  const recordingRequest = async (input) => {
    responseBody = await options.request(input);
    return responseBody;
  };
  try {
    const info = await cloudApi.scfGetFunctionInfo(target, {
      ...options,
      request: recordingRequest,
    });
    return {
      runtime: info.runtime,
      timeout: info.timeout,
      status: info.status,
      variables: info.environment.variables,
      triggers: parseTriggers(responseBody),
    };
  } catch (error) {
    if (error?.code === FUNCTION_NOT_FOUND) return null;
    throw error;
  }
}

function parseInvokeResult(responseBody) {
  const { Result: result } = JSON.parse(responseBody).Response;
  if (!result || typeof result !== 'object') {
    throw new Error('云接口 Invoke 的响应里没有 Result 对象');
  }
  if (typeof result.InvokeResult === 'number' && result.InvokeResult !== 0) {
    throw new Error(`云函数执行失败（InvokeResult=${result.InvokeResult}）`);
  }
  if (typeof result.RetMsg !== 'string') {
    throw new Error('云接口 Invoke 的响应里没有 RetMsg 字符串');
  }
  try {
    return JSON.parse(result.RetMsg);
  } catch {
    throw new Error('云函数返回的 RetMsg 不是合法 JSON');
  }
}

async function invokeFunction(target, options, payload) {
  let responseBody;
  const recordingRequest = async (input) => {
    responseBody = await options.request(input);
    return responseBody;
  };
  await cloudApi.scfInvokeFunction(
    {
      ...target,
      invocationType: 'RequestResponse',
      clientContext: JSON.stringify(payload),
    },
    { ...options, request: recordingRequest },
  );
  return parseInvokeResult(responseBody);
}

/**
 * 用 request 访问云环境 env 里名为 functionName 的函数。
 * request 接收 miniprogram-ci 的请求对象，返回云接口响应的 JSON 字符串。
 */
export async function createCloudFunctionApi({ request, env, functionName }) {
  const options = {
    request: withResponseCheck(request),
    transactType: cloudApi.TransactType.IDE,
  };
  const { region, logService } = await findEnvironment(env, options);
  const target = { namespace: env, region, functionName };

  return {
    /** 读取函数的设置和触发器。函数不存在时返回 null，其他错误原样抛出。 */
    readFunction: () => readFunction(target, options),

    /** 同步直调云函数并解析返回的 JSON 结果（仅返回解析后的业务对象，不透出原始响应）。 */
    invokeFunction: (payload) => invokeFunction(target, options, payload),

    /** 新建函数。除了 Node 版本、超时和环境变量，其余参数和 miniprogram-ci 自动新建时一致。 */
    async createFunction({ runtime, timeout, variables }) {
      await cloudApi.scfCreateFunction(
        {
          ...target,
          code: { zipFile: PLACEHOLDER_ZIP },
          handler: 'index.main',
          description: '',
          memorySize: 256,
          timeout,
          environment: { variables },
          role: 'TCB_QcsRole',
          runtime,
          stamp: 'MINI_QCBASE',
          installDependency: false,
          clsLogsetId: logService?.logsetId,
          clsTopicId: logService?.topicId,
        },
        options,
      );
    },

    async setTriggers(triggers) {
      await cloudApi.scfBatchCreateTrigger(
        {
          ...target,
          triggers: triggers.map(({ name, type, cron }) => ({
            triggerName: name,
            type,
            triggerDesc: cron,
          })),
        },
        options,
      );
    },
  };
}

/** 用 miniprogram-ci 的项目和它的上传密钥连接云环境。 */
export async function connectCloudFunction({ project, env, functionName }) {
  cloudClient.initCloudAPI((await project.getExtAppid()) || project.appid);
  return createCloudFunctionApi({
    request: cloudClient.boundTransactRequest(project),
    env,
    functionName,
  });
}

/**
 * 上传云函数代码，参数和 ci.cloud.uploadFunction 相同。
 * 它在内部也读取函数设置，又不接受自定义的 request，只能从 cloudClient 上取：
 * 上传期间换成带响应检查的版本，环境变量的值就进不了它的报错和它自己打印的日志。
 */
export async function uploadFunctionCode(options) {
  const { boundTransactRequest } = cloudClient;
  cloudClient.boundTransactRequest = (project) => withResponseCheck(boundTransactRequest(project));
  try {
    await ci.cloud.uploadFunction(options);
  } finally {
    cloudClient.boundTransactRequest = boundTransactRequest;
  }
}
