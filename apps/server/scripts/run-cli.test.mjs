// 退出码、输出是否写完和退出快慢只有在真实进程里才看得到，所以每个用例都启动一个子进程。
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const RUN_CLI_URL = new URL('./run-cli.mjs', import.meta.url).href;

/** 在子进程里用 runCli 运行 body。10 秒内没有退出会被结束，status 为 null。 */
function runInProcess(body) {
  const code = `import { runCli } from ${JSON.stringify(RUN_CLI_URL)};
    await runCli(async () => { ${body} });`;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

describe('命令行入口的错误处理', () => {
  it('失败时只打印错误信息和错误码，以 1 退出', () => {
    const { status, stderr } = runInProcess(
      `throw Object.assign(new Error('没有权限'), { code: 'AuthFailure' });`,
    );

    expect(status).toBe(1);
    expect(stderr).toBe('失败：没有权限（错误码 AuthFailure）\n');
  });

  it('没有错误码时只打印错误信息', () => {
    const { status, stderr } = runInProcess(`throw new Error('缺少环境变量');`);

    expect(status).toBe(1);
    expect(stderr).toBe('失败：缺少环境变量\n');
  });

  it('还有没清除的定时器时也马上退出，已打印的内容不丢', () => {
    const { status, stdout, stderr } = runInProcess(
      `setTimeout(() => {}, 900_000);
       console.log('x'.repeat(1_000_000) + '结尾');
       throw new Error('上传失败');`,
    );

    expect(status).toBe(1);
    expect(stdout).toHaveLength(1_000_003);
    expect(stdout.endsWith('结尾\n')).toBe(true);
    expect(stderr).toBe('失败：上传失败\n');
  });

  it('成功时以 0 退出，不打印错误', () => {
    const { status, stdout, stderr } = runInProcess(`console.log('完成');`);

    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: '完成\n', stderr: '' });
  });
});
