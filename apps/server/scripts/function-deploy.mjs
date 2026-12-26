// 部署 game 云函数前后的核对：运行环境不对的函数不能上线，说明见
// .docs/decisions/0020-cloud-function-deploy-check.md。
// 每个函数都接收 { api, expected, log }：api 是 cloud-function-api.mjs 的云接口，
// expected 是 expected-function.mjs 读出的期望值。日志和报错都不包含环境变量的值。
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const SALT_NAME = 'OPENID_HASH_SALT';
const CREATE_POLL_MS = 2_000;
const CREATE_POLL_LIMIT = 60;

function hasSalt(variables) {
  return variables.some(({ key, value }) => key === SALT_NAME && (value ?? '').trim() !== '');
}

function findSettingProblems(actual, expected) {
  const problems = [];
  if (actual.runtime !== expected.runtime) {
    problems.push(
      `Node 版本：期望 ${expected.runtime}，云端是 ${actual.runtime}。已有函数不能修改 Node 版本，只能删掉重建：` +
        `先在微信云开发控制台记下全部环境变量，再删除函数，在控制台按期望的 Node 版本和超时新建同名函数，填回原来的环境变量。` +
        `${SALT_NAME} 必须和原来一样，换了以后所有玩家的身份都对不上；让部署脚本新建会生成新的盐值。`,
    );
  }
  if (actual.timeout !== expected.timeout) {
    problems.push(
      `超时：期望 ${expected.timeout} 秒，云端是 ${actual.timeout} 秒。请在微信云开发控制台修改函数的超时，` +
        `并一起调整环境变量 TICK_BUDGET_MS 和 OPEN_REGION_BATCH_SIZE：3 秒时删掉这两个变量（默认值适合 3 秒），` +
        `60 秒时的取值见 README「升级到 60 秒套餐」。`,
    );
  }
  if (!hasSalt(actual.variables)) {
    problems.push(
      `环境变量 ${SALT_NAME}：期望已设置，云端没有或是空白。请在微信云开发控制台添加：` +
        `这个环境有过玩家数据就填原来的盐值，否则填一个随机的长字符串。`,
    );
  }
  return problems;
}

function describeTrigger({ type, cron, enabled }) {
  return `${type} ${cron}（${enabled ? '启用' : '停用'}）`;
}

function findTriggerProblems(actualTriggers, expectedTriggers) {
  const problems = [];
  for (const { name, type, cron } of expectedTriggers) {
    const wanted = describeTrigger({ type, cron, enabled: true });
    const found = actualTriggers.find((trigger) => trigger.name === name);
    const actual = found ? describeTrigger(found) : '没有这个触发器';
    if (actual !== wanted) {
      problems.push(
        `触发器 ${name}：期望 ${wanted}，云端是 ${actual}。部署时会自动设置；部署后仍不对，请在微信云开发控制台修改。`,
      );
    }
  }
  const expectedNames = new Set(expectedTriggers.map(({ name }) => name));
  for (const trigger of actualTriggers) {
    if (trigger.type === 'timer' && !expectedNames.has(trigger.name)) {
      problems.push(
        `触发器 ${trigger.name}：期望没有，云端是 ${describeTrigger(trigger)}。请在微信云开发控制台删除。`,
      );
    }
  }
  return problems;
}

function throwIfAny(problems, summary) {
  if (problems.length > 0) {
    throw new Error([summary, ...problems.map((problem) => `- ${problem}`)].join('\n'));
  }
}

/** 等新建的函数离开创建中状态。刚新建时可能还读不到，也继续等。 */
async function waitUntilCreated(api, wait) {
  for (let attempt = 0; attempt < CREATE_POLL_LIMIT; attempt += 1) {
    const actual = await api.readFunction();
    if (actual?.status === 'CreateFailed') {
      throw new Error('云函数新建失败。请在微信云开发控制台查看原因，删除这个函数后重新部署。');
    }
    if (actual && actual.status !== 'Creating') return actual;
    await wait(CREATE_POLL_MS);
  }
  const seconds = (CREATE_POLL_MS * CREATE_POLL_LIMIT) / 1000;
  throw new Error(`云函数新建后等了 ${seconds} 秒仍未就绪，请稍后重新部署。`);
}

async function createFunction({ api, expected, log }, wait) {
  await api.createFunction({
    runtime: expected.runtime,
    timeout: expected.timeout,
    variables: [{ key: SALT_NAME, value: randomBytes(32).toString('hex') }],
  });
  // 等待和核对都可能失败，重新部署时函数已经存在，不会再提示盐值，所以新建后马上打印。
  log(
    `云端没有这个云函数，已按 ${expected.runtime}、超时 ${expected.timeout} 秒新建，` +
      `并随机生成了 ${SALT_NAME}。这个环境有过玩家数据时，请在微信云开发控制台换回原来的盐值。`,
  );
  const created = await waitUntilCreated(api, wait);
  throwIfAny(
    findSettingProblems(created, expected),
    '新建的云函数和期望的设置不一致，没有上传代码：',
  );
}

/** 上传代码之前调用：函数不存在就新建，已有函数的设置不对就报错。wait 用来等待新建完成。 */
export async function prepareFunction(target, wait = delay) {
  const { api, expected, log } = target;
  const actual = await api.readFunction();
  if (!actual) {
    await createFunction(target, wait);
    return;
  }
  throwIfAny(findSettingProblems(actual, expected), '云函数的设置不对，没有上传代码：');
  log('云函数的 Node 版本、超时和环境变量核对通过');
}

async function readTriggerProblems({ api, expected }) {
  const actual = await api.readFunction();
  if (!actual) throw new Error('云端没有这个云函数，无法核对定时触发器');
  return findTriggerProblems(actual.triggers, expected.triggers);
}

/** 上传代码之后调用：定时触发器和期望不一致时重新设置，再读一次确认。 */
export async function syncTriggers(target) {
  const { api, expected, log } = target;
  if ((await readTriggerProblems(target)).length === 0) {
    log('定时触发器核对通过');
    return;
  }
  await api.setTriggers(expected.triggers);
  throwIfAny(await readTriggerProblems(target), '定时触发器设置后仍不对：');
  log('定时触发器已设置并核对通过');
}

/** 只核对，不改云端。 */
export async function checkFunction({ api, expected, log }) {
  const actual = await api.readFunction();
  if (!actual) throw new Error('云端没有这个云函数，运行部署会自动新建');
  throwIfAny(
    [
      ...findSettingProblems(actual, expected),
      ...findTriggerProblems(actual.triggers, expected.triggers),
    ],
    '云函数和期望的设置不一致：',
  );
  log('云函数的 Node 版本、超时、环境变量和定时触发器核对通过');
}
